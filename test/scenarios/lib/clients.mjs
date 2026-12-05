// Real-binary CLI runner and persistent newline-delimited JSON-RPC ACP client.
import { spawn } from 'node:child_process';
import { mergeEnv } from './world.mjs';

export class AcpRpcError extends Error {
  constructor(rpcError, method, response) {
    super(
      `ACP RPC error on ${method} (code ${rpcError?.code ?? 'unknown'}): ${rpcError?.message ?? JSON.stringify(rpcError)}`,
    );
    this.name = 'AcpRpcError';
    this.code = rpcError?.code;
    this.data = rpcError?.data;
    this.rpcError = rpcError;
    this.method = method;
    this.response = response;
  }
}

export function runCli(world, args, opts = {}) {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? 20000;
  const cwd = opts.cwd ?? world.workspace;
  const env = mergeEnv(world.env, opts.env);
  const hasInput = opts.input !== undefined;

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [world.cliPath, ...args], {
      cwd,
      env,
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const unregister = world._registerChild?.(child);
    let stdout = '';
    let stderr = '';
    let timeoutError;

    const timer = setTimeout(() => {
      timeoutError = new Error(
        `CLI timed out after ${Date.now() - startedAt}ms: ncode ${args.join(' ')}\n` +
          `stdout (tail): ${stdout.slice(-4000)}\nstderr (tail): ${stderr.slice(-4000)}`,
      );
      child.kill(opts.killSignal ?? 'SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    if (hasInput) {
      child.stdin.on('error', () => {});
      child.stdin.end(opts.input);
    }

    child.once('error', (error) => {
      clearTimeout(timer);
      unregister?.();
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      unregister?.();
      if (timeoutError) {
        reject(timeoutError);
        return;
      }
      resolve({ code, signal, stdout, stderr, durationMs: Date.now() - startedAt });
    });
  });
}

export async function spawnAcp(world, args = [], opts = {}) {
  const cwd = opts.cwd ?? world.workspace;
  const env = mergeEnv(world.env, opts.env);
  const child = spawn(process.execPath, [world.cliPath, 'acp', ...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const unregisterChild = world._registerChild?.(child);

  let nextId = 1;
  let stderr = '';
  let stdoutBuffer = '';
  let notifIndex = 0;
  let permIndex = 0;
  let exited = false;
  let exitInfo = null;
  let closed = false;

  const pending = new Map();
  const notifications = [];
  const permissionRequests = [];
  const nonJsonLines = [];
  const notifWaiters = new Set();
  const permWaiters = new Set();

  let permissionResponder = () => ({ outcome: { outcome: 'selected', optionId: 'deny' } });
  let serverRequestHandler = opts.onServerRequest;

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      unregisterChild?.();
      const err = new Error(
        `ACP process exited (code=${code}, signal=${signal}): ${stderr.slice(-4000)}`,
      );
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
      for (const waiter of notifWaiters) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      notifWaiters.clear();
      for (const waiter of permWaiters) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      permWaiters.clear();
      resolve(exitInfo);
    });
  });

  child.once('error', (error) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  });

  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk;
    while (stdoutBuffer.includes('\n')) {
      const nl = stdoutBuffer.indexOf('\n');
      const line = stdoutBuffer.slice(0, nl).replace(/\r$/u, '');
      stdoutBuffer = stdoutBuffer.slice(nl + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        nonJsonLines.push(line);
        continue;
      }
      handleMessage(message);
    }
  });

  function sendRaw(payload) {
    if (exited || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error(`Cannot write to closed ACP stdin (stderr: ${stderr.slice(-2000)})`);
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function handleMessage(message) {
    if (!message || typeof message !== 'object') return;

    // JSON-RPC response to our request
    if (message.id !== undefined && message.method === undefined) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error !== undefined) {
        entry.reject(new AcpRpcError(message.error, entry.method, message));
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    // Server-to-client JSON-RPC request
    if (message.id !== undefined && typeof message.method === 'string') {
      if (message.method === 'session/request_permission') {
        const record = {
          index: permIndex++,
          id: message.id,
          method: message.method,
          params: message.params,
          timestamp: Date.now(),
        };
        permissionRequests.push(record);
        wakeWaiters(permWaiters, record);
        void Promise.resolve()
          .then(() => permissionResponder(message.params, message))
          .then(
            (decision) => {
              if (!exited && child.stdin.writable) {
                sendRaw({
                  jsonrpc: '2.0',
                  id: message.id,
                  result: normalizePermissionDecision(decision),
                });
              }
            },
            (error) => {
              if (!exited && child.stdin.writable) {
                sendRaw({
                  jsonrpc: '2.0',
                  id: message.id,
                  error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
                });
              }
            },
          );
        return;
      }
      if (typeof serverRequestHandler === 'function') {
        void Promise.resolve()
          .then(() => serverRequestHandler(message.method, message.params, message))
          .then(
            (result) => {
              if (!exited && child.stdin.writable) {
                sendRaw({ jsonrpc: '2.0', id: message.id, result: result ?? null });
              }
            },
            (error) => {
              if (!exited && child.stdin.writable) {
                sendRaw({
                  jsonrpc: '2.0',
                  id: message.id,
                  error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
                });
              }
            },
          );
        return;
      }
      if (!exited && child.stdin.writable) {
        sendRaw({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Unhandled ACP client method: ${message.method}` },
        });
      }
      return;
    }

    // JSON-RPC notification
    if (typeof message.method === 'string') {
      const record = {
        index: notifIndex++,
        method: message.method,
        params: message.params,
        timestamp: Date.now(),
      };
      notifications.push(record);
      wakeWaiters(notifWaiters, record);
    }
  }

  function request(method, params, timeoutMs = 20000) {
    if (exited) {
      return Promise.reject(
        new Error(`ACP process already exited before ${method}: ${stderr.slice(-2000)}`),
      );
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `ACP request ${method} (id=${id}) timed out after ${timeoutMs}ms\nstderr (tail): ${stderr.slice(-4000)}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { method, resolve, reject, timer });
      try {
        sendRaw({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  function notify(method, params) {
    sendRaw({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  function waitForNotification(pred, timeoutMsOrOpts = 15000) {
    return waitForEvent(notifications, notifWaiters, pred, timeoutMsOrOpts, () => exited, 'notification', () => stderr);
  }

  function waitForPermissionRequest(pred, timeoutMsOrOpts = 15000) {
    return waitForEvent(permissionRequests, permWaiters, pred, timeoutMsOrOpts, () => exited, 'permission request', () => stderr);
  }

  async function close(timeoutMs = 5000) {
    if (closed) return exitInfo ? { ...exitInfo, stderr } : { code: child.exitCode, signal: child.signalCode, stderr };
    closed = true;
    unregisterCloser?.();
    if (!exited) {
      try {
        child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      const graceful = await raceTimeout(exitPromise, timeoutMs);
      if (!graceful && !exited) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
        const termed = await raceTimeout(exitPromise, 1500);
        if (!termed && !exited) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore.
          }
          await raceTimeout(exitPromise, 1000);
        }
      }
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    return { code: exitInfo?.code ?? child.exitCode, signal: exitInfo?.signal ?? child.signalCode, stderr };
  }

  const client = {
    child,
    pid: child.pid,
    get stderr() {
      return stderr;
    },
    notifications,
    permissionRequests,
    nonJsonLines,
    request,
    notify,
    initialize(params = {}, timeoutMs = 25000) {
      return request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: { _meta: { 'terminal-auth': true } },
          clientInfo: { name: 'ncode-scenario-harness', version: '1' },
          ...params,
        },
        timeoutMs,
      );
    },
    sessionNew(params = {}, timeoutMs = 20000) {
      return request('session/new', { cwd, mcpServers: [], ...params }, timeoutMs);
    },
    sessionLoad(params, timeoutMs = 20000) {
      return request('session/load', { cwd, mcpServers: [], ...params }, timeoutMs);
    },
    sessionResume(params, timeoutMs = 20000) {
      return request('session/resume', { cwd, mcpServers: [], ...params }, timeoutMs);
    },
    sessionFork(params, timeoutMs = 20000) {
      return request('session/fork', { cwd, mcpServers: [], ...params }, timeoutMs);
    },
    setModel(sessionId, modelId, snakeCase = false, timeoutMs = 20000) {
      return request(
        'session/set_model',
        snakeCase ? { session_id: sessionId, model_id: modelId } : { sessionId, modelId },
        timeoutMs,
      );
    },
    setConfigOption(sessionId, configId, value, timeoutMs = 20000) {
      return request('session/set_config_option', { sessionId, configId, value }, timeoutMs);
    },
    prompt(sessionId, textOrBlocks, extraParams, timeoutMs = 25000) {
      const prompt = Array.isArray(textOrBlocks)
        ? textOrBlocks
        : [{ type: 'text', text: String(textOrBlocks) }];
      return request('session/prompt', { sessionId, prompt, ...(extraParams ?? {}) }, timeoutMs);
    },
    cancel(sessionId) {
      notify('session/cancel', { sessionId });
      return Promise.resolve();
    },
    steer(sessionId, text, extraParams, timeoutMs = 15000) {
      return request('mcode/session/steer', { sessionId, text, ...(extraParams ?? {}) }, timeoutMs);
    },
    setPermissionResponder(fn) {
      permissionResponder = fn;
    },
    setServerRequestHandler(fn) {
      serverRequestHandler = fn;
    },
    waitForNotification,
    waitForPermissionRequest,
    close,
  };

  const unregisterCloser = world._registerCloser?.(() => client.close(2000));
  return client;
}

function normalizePermissionDecision(decision) {
  if (typeof decision === 'string') {
    if (decision === 'cancelled') return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: decision } };
  }
  if (decision && typeof decision === 'object' && 'outcome' in decision) {
    return decision;
  }
  return { outcome: { outcome: 'selected', optionId: 'deny' } };
}

function wakeWaiters(waiters, record) {
  for (const waiter of [...waiters]) {
    if (record.index < waiter.afterIndex) continue;
    let matched = false;
    try {
      matched = waiter.predicate(record);
    } catch (error) {
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.reject(error);
      continue;
    }
    if (matched) {
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(record);
    }
  }
}

function waitForEvent(list, waiters, pred, timeoutMsOrOpts, isExited, label, getStderr) {
  const opts =
    typeof timeoutMsOrOpts === 'number' ? { timeoutMs: timeoutMsOrOpts } : (timeoutMsOrOpts ?? {});
  const timeoutMs = opts.timeoutMs ?? 15000;
  const afterIndex = opts.afterIndex ?? 0;
  const predicate =
    typeof pred === 'function'
      ? pred
      : typeof pred === 'string'
        ? (item) => item.method === pred || item.params?.update?.sessionUpdate === pred
        : (item) => pred.test(JSON.stringify(item));

  for (const existing of list) {
    if (existing.index >= afterIndex && predicate(existing)) {
      return Promise.resolve(existing);
    }
  }
  if (isExited()) {
    return Promise.reject(new Error(`ACP exited before matching ${label} arrived`));
  }
  return new Promise((resolve, reject) => {
    const waiter = { predicate, afterIndex, resolve, reject, timer: undefined };
    waiter.timer = setTimeout(() => {
      waiters.delete(waiter);
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for ACP ${label} (received ${list.length})\n` +
            `stderr (tail): ${getStderr().slice(-2000)}`,
        ),
      );
    }, timeoutMs);
    waiter.timer.unref?.();
    waiters.add(waiter);
  });
}

function raceTimeout(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}
