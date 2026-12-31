// Single local HTTP server simulating LLM (OpenAI completions + SSE),
// MiniMax Cloud / Matrix, and OAuth endpoints for offline scenario tests.
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { createKvCacheOracle } from './kv-cache-oracle.mjs';

const DEFAULT_USAGE = Object.freeze({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
const DEFAULT_ANTHROPIC_USAGE = Object.freeze({ input_tokens: 10, output_tokens: 5 });
const DEFAULT_INPUT_TOKENS = () => ({ object: 'response.input_tokens', input_tokens: 10 });
const DEFAULT_CONNECTED_TOOLS = () => ({
  base_resp: { status_code: 0 },
  tools: [],
  provider_failures: [],
  partial: false,
});
const DEFAULT_ACCOUNT_HOLD = () => ({
  statusInfo: { code: 0 },
  data: { on_hold: false },
});

/**
 * Sentinel a custom `cloud.route` handler may return to fall through to
 * subsequent routes or built-in convenience handlers.
 */
export const PASS = Symbol('fake-world-pass');

export async function startFakeWorldServer(serverOpts = {}) {
  const requests = [];
  const unmapped = [];
  const llmRequests = [];
  const waiters = new Set();
  const activeAborts = new Set();
  const kvCache = createKvCacheOracle({ enabled: Boolean(serverOpts?.kvCache) });

  let reqIndex = 0;
  let llmCount = 0;
  let llmQueue = [];
  let llmRules = [];
  let llmDefault;
  let inputTokensHandler = DEFAULT_INPUT_TOKENS;
  let customRoutes = [];
  let userInfoHandlers = new Map();
  let marketplaceHandler;
  let fullStateHandler;
  let connectedToolsHandler = DEFAULT_CONNECTED_TOOLS;
  let accountHoldHandler = DEFAULT_ACCOUNT_HOLD;
  let oauthHandlers = { deviceCode: undefined, token: undefined, revoke: undefined };
  let closed = false;

  const llm = {
    requests: llmRequests,
    kvCache,
    enqueue(...turns) {
      llmQueue.push(...turns);
      return llm;
    },
    onPrompt(predOrRegex, handler) {
      llmRules.push({ matcher: normalizePromptMatcher(predOrRegex), handler });
      return llm;
    },
    setDefault(turnOrHandler) {
      llmDefault = turnOrHandler;
      return llm;
    },
    onInputTokens(fnOrPayload) {
      inputTokensHandler = fnOrPayload;
      return llm;
    },
    reset() {
      llmRequests.length = 0;
      llmQueue = [];
      llmRules = [];
      llmDefault = undefined;
      llmCount = 0;
      inputTokensHandler = DEFAULT_INPUT_TOKENS;
      kvCache.reset();
    },
  };

  const cloud = {
    setUserInfo(tokenOrPayload, maybePayload) {
      if (arguments.length === 1) {
        userInfoHandlers.set('default', tokenOrPayload);
      } else {
        userInfoHandlers.set(tokenOrPayload ?? 'default', maybePayload);
      }
      return cloud;
    },
    setMarketplacePlugins(fnOrPayload) {
      marketplaceHandler = fnOrPayload;
      return cloud;
    },
    setFullState(fnOrPayload) {
      fullStateHandler = fnOrPayload;
      return cloud;
    },
    setConnectedTools(fnOrPayload) {
      connectedToolsHandler = fnOrPayload;
      return cloud;
    },
    setAccountHold(fnOrPayload) {
      accountHoldHandler = fnOrPayload;
      return cloud;
    },
    route(method, pathPrefix, handler) {
      const entry = { method: String(method || '*').toUpperCase(), pathPrefix, handler, once: false };
      customRoutes.push(entry);
      return () => {
        customRoutes = customRoutes.filter((r) => r !== entry);
      };
    },
    routeOnce(method, pathPrefix, handler) {
      const entry = { method: String(method || '*').toUpperCase(), pathPrefix, handler, once: true };
      customRoutes.push(entry);
      return () => {
        customRoutes = customRoutes.filter((r) => r !== entry);
      };
    },
    reset() {
      customRoutes = [];
      userInfoHandlers = new Map();
      marketplaceHandler = undefined;
      fullStateHandler = undefined;
      connectedToolsHandler = DEFAULT_CONNECTED_TOOLS;
      accountHoldHandler = DEFAULT_ACCOUNT_HOLD;
    },
  };

  const oauth = {
    onDeviceCode(fnOrPayload) {
      oauthHandlers.deviceCode = fnOrPayload;
      return oauth;
    },
    onToken(fnOrPayload) {
      oauthHandlers.token = fnOrPayload;
      return oauth;
    },
    onRevoke(fnOrPayload) {
      oauthHandlers.revoke = fnOrPayload;
      return oauth;
    },
    reset() {
      oauthHandlers = { deviceCode: undefined, token: undefined, revoke: undefined };
    },
  };

  function notifyWaiters(recorded) {
    for (const waiter of [...waiters]) {
      if (recorded.index < waiter.afterIndex) continue;
      let matched = false;
      try {
        matched = waiter.predicate(recorded);
      } catch (error) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.reject(error);
        continue;
      }
      if (matched) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(recorded);
      }
    }
  }

  function waitForRequest(pred, timeoutMsOrOpts = 15000) {
    const opts =
      typeof timeoutMsOrOpts === 'number' ? { timeoutMs: timeoutMsOrOpts } : (timeoutMsOrOpts ?? {});
    const timeoutMs = opts.timeoutMs ?? 15000;
    const afterIndex = opts.afterIndex ?? 0;
    const predicate = normalizeRequestMatcher(pred);

    for (const existing of requests) {
      if (existing.index >= afterIndex && predicate(existing)) {
        return Promise.resolve(existing);
      }
    }
    if (closed) {
      return Promise.reject(new Error('FakeWorldServer already closed before request arrived'));
    }

    return new Promise((resolve, reject) => {
      const waiter = { predicate, afterIndex, resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        const seen = requests.map((r) => `${r.index}:${r.method} ${r.pathname}`).join(', ') || 'none';
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for request (seen: ${seen})`));
      }, timeoutMs);
      waiter.timer.unref?.();
      waiters.add(waiter);
    });
  }

  function reset() {
    requests.length = 0;
    unmapped.length = 0;
    reqIndex = 0;
    llm.reset();
    cloud.reset();
    oauth.reset();
  }

  async function handleRequest(req, res) {
    const controller = new AbortController();
    activeAborts.add(controller);
    res.on('close', () => {
      if (!res.writableEnded) controller.abort(new Error('client-disconnected'));
      activeAborts.delete(controller);
    });

    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    // Managed model requests arrive compressed; record what they carry.
    const rawBody = (
      req.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes
    ).toString('utf8');
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    const { body, form } = parseRequestBody(rawBody, contentType);
    const fakeOriginHeader = req.headers['x-fake-origin'];
    const recorded = {
      index: reqIndex++,
      timestamp: Date.now(),
      method: String(req.method ?? 'GET').toUpperCase(),
      url: rawUrl,
      pathname: parsed.pathname,
      search: parsed.search,
      query: Object.fromEntries(parsed.searchParams.entries()),
      searchParams: parsed.searchParams,
      fakeOrigin: typeof fakeOriginHeader === 'string' ? fakeOriginHeader : null,
      headers: { ...req.headers },
      rawBody,
      body,
      ...(form ? { form } : {}),
      mapped: true,
      status: 200,
      signal: controller.signal,
    };
    requests.push(recorded);
    notifyWaiters(recorded);

    try {
      // 1. Custom routes (last-registered wins so temporary fault injections override defaults).
      for (let i = customRoutes.length - 1; i >= 0; i -= 1) {
        const route = customRoutes[i];
        if (!matchesCustomRoute(route, recorded.method, recorded.pathname)) continue;
        const result = await invokeHandler(route.handler, recorded, res);
        if (result === PASS) continue;
        if (route.once) {
          const idx = customRoutes.indexOf(route);
          if (idx >= 0) customRoutes.splice(idx, 1);
        }
        if (result === undefined && res.writableEnded) {
          recorded.status = res.statusCode;
          return;
        }
        if (result === undefined) continue;
        writeGenericResponse(res, recorded, result);
        return;
      }

      // 2. OAuth endpoints.
      if (recorded.method === 'POST') {
        if (recorded.pathname === '/oauth2/device/code' || recorded.pathname === '/device/code') {
          if (oauthHandlers.deviceCode !== undefined) {
            const result = await invokeHandler(oauthHandlers.deviceCode, recorded, res);
            if (!res.writableEnded) writeGenericResponse(res, recorded, result ?? {});
            return;
          }
        } else if (recorded.pathname === '/oauth2/token' || recorded.pathname === '/token') {
          if (oauthHandlers.token !== undefined) {
            const result = await invokeHandler(oauthHandlers.token, recorded, res);
            if (!res.writableEnded) writeGenericResponse(res, recorded, result ?? {});
            return;
          }
        } else if (recorded.pathname === '/oauth2/revoke' || recorded.pathname === '/revoke') {
          if (oauthHandlers.revoke !== undefined) {
            const result = await invokeHandler(oauthHandlers.revoke, recorded, res);
            if (!res.writableEnded) writeGenericResponse(res, recorded, result ?? {});
            return;
          }
        }
      }

      // 3. Built-in Cloud / Matrix convenience routes.
      if (recorded.method === 'GET' && recorded.pathname === '/v1/api/user/info') {
        const bearer = extractBearer(recorded.headers.authorization);
        const handler =
          (bearer !== undefined && userInfoHandlers.has(bearer)
            ? userInfoHandlers.get(bearer)
            : undefined) ??
          userInfoHandlers.get('default') ??
          userInfoHandlers.get('*');
        if (handler !== undefined) {
          const result = await invokeHandler(handler, recorded, res);
          if (!res.writableEnded) {
            writeGenericResponse(res, recorded, normalizeUserInfoPayload(result));
          }
          return;
        }
      }
      if (
        recorded.method === 'GET' &&
        recorded.pathname === '/minimax-cloud/api/v1/marketplace/plugins' &&
        marketplaceHandler !== undefined
      ) {
        const result = await invokeHandler(marketplaceHandler, recorded, res);
        if (!res.writableEnded) writeGenericResponse(res, recorded, result);
        return;
      }
      if (
        recorded.method === 'GET' &&
        recorded.pathname === '/minimax-cloud/api/v1/plugins/full-state' &&
        fullStateHandler !== undefined
      ) {
        const result = await invokeHandler(fullStateHandler, recorded, res);
        if (!res.writableEnded) writeGenericResponse(res, recorded, result);
        return;
      }
      if (
        recorded.method === 'POST' &&
        recorded.pathname === '/minimax-cloud/api/v1/connectors/connected-tools/list' &&
        connectedToolsHandler !== undefined
      ) {
        const result = await invokeHandler(connectedToolsHandler, recorded, res);
        if (!res.writableEnded) writeGenericResponse(res, recorded, result);
        return;
      }
      if (
        recorded.method === 'GET' &&
        recorded.pathname === '/minimax-cloud/api/v1/user/account-hold' &&
        accountHoldHandler !== undefined
      ) {
        const result = await invokeHandler(accountHoldHandler, recorded, res);
        if (!res.writableEnded) writeGenericResponse(res, recorded, result);
        return;
      }

      // 4. LLM endpoints.
      if (recorded.method === 'POST' && !recorded.pathname.startsWith('/minimax-cloud/')) {
        if (
          recorded.pathname.endsWith('/responses/input_tokens') ||
          recorded.pathname.endsWith('/messages/count_tokens')
        ) {
          const result = await invokeHandler(inputTokensHandler, recorded, res);
          if (!res.writableEnded) writeGenericResponse(res, recorded, result);
          return;
        }
        if (
          recorded.pathname.endsWith('/chat/completions') ||
          recorded.pathname.endsWith('/messages')
        ) {
          const cacheEntry = kvCache.record(recorded);
          const ctx = buildLlmContext(recorded, ++llmCount, controller.signal, cacheEntry);
          llmRequests.push(ctx);
          const turnSource = selectLlmTurn(ctx, llmQueue, llmRules, llmDefault);
          if (turnSource !== undefined) {
            const turn =
              typeof turnSource === 'function' ? await turnSource(ctx, req, res) : turnSource;
            if (!res.writableEnded) {
              if (ctx.apiFormat === 'anthropic-messages') {
                await writeAnthropicTurn(res, recorded, ctx, turn, controller.signal, kvCache);
              } else {
                await writeLlmTurn(res, recorded, ctx, turn, controller.signal, kvCache);
              }
            } else {
              recorded.status = res.statusCode;
            }
            return;
          }
        }
      }

      // 5. Unmapped request -> record and fail loudly with 599.
      recorded.mapped = false;
      recorded.status = 599;
      unmapped.push({
        index: recorded.index,
        method: recorded.method,
        url: recorded.url,
        pathname: recorded.pathname,
        fakeOrigin: recorded.fakeOrigin,
        headers: recorded.headers,
        body: recorded.body,
      });
      res
        .writeHead(599, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({
            error: 'Unmapped fake-world request',
            method: recorded.method,
            url: recorded.url,
            fakeOrigin: recorded.fakeOrigin,
          }),
        );
    } catch (error) {
      if (!res.writableEnded) {
        recorded.status = 500;
        res
          .writeHead(500, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    } finally {
      activeAborts.delete(controller);
    }
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.keepAliveTimeout = 1000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;

  async function close() {
    if (closed) return;
    closed = true;
    for (const controller of activeAborts) controller.abort(new Error('server-closed'));
    activeAborts.clear();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('FakeWorldServer closed while waiting for request'));
    }
    waiters.clear();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    port,
    origin,
    llmBaseUrl: `${origin}/v1`,
    requests,
    unmapped,
    llm,
    kvCache,
    cloud,
    oauth,
    waitForRequest,
    reset,
    close,
  };
}

function parseRequestBody(rawBody, contentType) {
  if (!rawBody) return { body: undefined, form: undefined };
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const form = Object.fromEntries(new URLSearchParams(rawBody).entries());
    return { body: form, form };
  }
  if (contentType.includes('json') || rawBody.startsWith('{') || rawBody.startsWith('[')) {
    try {
      return { body: JSON.parse(rawBody), form: undefined };
    } catch {
      return { body: rawBody, form: undefined };
    }
  }
  return { body: rawBody, form: undefined };
}

function extractBearer(authHeader) {
  if (typeof authHeader !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/iu.exec(authHeader.trim());
  return match ? match[1].trim() : undefined;
}

function matchesCustomRoute(route, method, pathname) {
  if (route.method !== '*' && route.method !== method) return false;
  if (route.pathPrefix instanceof RegExp) return route.pathPrefix.test(pathname);
  return pathname.startsWith(route.pathPrefix);
}

function normalizeRequestMatcher(pred) {
  if (typeof pred === 'function') return pred;
  if (pred instanceof RegExp) return (req) => pred.test(req.url);
  if (typeof pred === 'string') return (req) => req.pathname === pred || req.url.includes(pred);
  throw new TypeError('waitForRequest predicate must be a function, RegExp, or string');
}

function normalizePromptMatcher(pred) {
  if (typeof pred === 'function') return pred;
  if (pred instanceof RegExp) return (ctx) => pred.test(ctx.rawText);
  if (typeof pred === 'string') return (ctx) => ctx.rawText.includes(pred);
  throw new TypeError('llm.onPrompt predicate must be a function, RegExp, or string');
}

function invokeHandler(fnOrValue, req, res) {
  return typeof fnOrValue === 'function' ? fnOrValue(req, res) : fnOrValue;
}

function normalizeUserInfoPayload(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  if (
    typeof result.status === 'number' ||
    'data' in result ||
    'userInfo' in result ||
    'user_info' in result
  ) {
    return result;
  }
  if ('realUserID' in result || 'real_user_id' in result) {
    const userInfo = {
      realUserID: result.realUserID ?? result.real_user_id,
      ...(result.email || result.userEmail ? { email: result.email ?? result.userEmail } : {}),
      ...(result.name || result.userName ? { name: result.name ?? result.userName } : {}),
      ...(result.subUserName ? { subUserName: result.subUserName } : {}),
    };
    return { statusInfo: { code: 0, message: 'ok' }, data: { userInfo } };
  }
  return result;
}

function writeGenericResponse(res, recorded, result) {
  if (res.writableEnded) return;
  if (result && typeof result === 'object' && !Buffer.isBuffer(result) && !Array.isArray(result)) {
    if (typeof result.status === 'number' && isHttpEnvelope(result)) {
      const headers = { ...(result.headers ?? {}) };
      const body = result.body;
      recorded.status = result.status;
      if (body === undefined || body === null) {
        res.writeHead(result.status, headers).end();
        return;
      }
      if (Buffer.isBuffer(body) || typeof body === 'string') {
        if (!hasHeader(headers, 'content-type')) {
          headers['content-type'] = typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream';
        }
        res.writeHead(result.status, headers).end(body);
        return;
      }
      if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'application/json';
      res.writeHead(result.status, headers).end(JSON.stringify(body));
      return;
    }
  }
  recorded.status = 200;
  if (Buffer.isBuffer(result)) {
    res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(result);
    return;
  }
  if (typeof result === 'string') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(result);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result ?? {}));
}

function isHttpEnvelope(obj) {
  const keys = Object.keys(obj);
  return keys.every((k) => k === 'status' || k === 'body' || k === 'headers');
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return JSON.stringify(part);
      })
      .join('\n');
  }
  return content == null ? '' : String(content);
}

function buildLlmContext(recorded, count, signal, cacheEntry) {
  const body = recorded.body && typeof recorded.body === 'object' ? recorded.body : {};
  const apiFormat = recorded.pathname.endsWith('/messages')
    ? 'anthropic-messages'
    : 'openai-completions';
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const toolNames = tools.map((t) => t?.function?.name ?? t?.name).filter(Boolean);
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const lastUserText = lastUserIdx >= 0 ? extractMessageText(messages[lastUserIdx].content) : '';
  const toolResults = [];
  if (apiFormat === 'anthropic-messages') {
    for (let i = 0; i < messages.length; i += 1) {
      const content = messages[i]?.content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part && typeof part === 'object' && part.type === 'tool_result') {
          toolResults.push({
            toolCallId: part.tool_use_id,
            name: part.name,
            content: extractMessageText(part.content),
          });
        }
      }
    }
  } else {
    for (let i = Math.max(0, lastUserIdx + 1); i < messages.length; i += 1) {
      if (messages[i]?.role === 'tool') {
        toolResults.push({
          toolCallId: messages[i].tool_call_id,
          name: messages[i].name,
          content: extractMessageText(messages[i].content),
        });
      }
    }
  }
  const lastToolResult =
    toolResults.length > 0 ? toolResults[toolResults.length - 1].content : undefined;
  const systemPrompt =
    apiFormat === 'anthropic-messages'
      ? extractMessageText(body.system)
      : messages
          .filter((m) => m?.role === 'system' || m?.role === 'developer')
          .map((m) => extractMessageText(m.content))
          .join('\n\n');
  const rawText = lastToolResult !== undefined ? `${lastUserText}\n${lastToolResult}` : lastUserText;
  const allText = [systemPrompt, ...messages.map((m) => extractMessageText(m?.content))].join('\n');
  return {
    req: recorded,
    apiFormat,
    body,
    messages,
    tools,
    toolNames,
    model: body.model,
    stream: Boolean(body.stream),
    systemPrompt,
    lastUserText,
    lastToolResult,
    toolResults,
    allText,
    headers: recorded.headers,
    count,
    rawText,
    signal,
    kvCache: cacheEntry,
  };
}

function selectLlmTurn(ctx, queue, rules, fallback) {
  if (queue.length > 0) return queue.shift();
  for (const rule of rules) {
    if (rule.matcher(ctx)) return rule.handler;
  }
  return fallback;
}

async function waitAbortable(promise, signal) {
  if (signal.aborted) return false;
  let onAbort;
  const aborted = new Promise((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise.then(() => true), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function sleepAbortable(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) return !signal.aborted;
  let timer;
  const delay = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  try {
    return await waitAbortable(delay, signal);
  } finally {
    clearTimeout(timer);
  }
}

async function writeLlmTurn(res, recorded, ctx, rawTurn, signal, kvCache) {
  const turn = typeof rawTurn === 'string' ? { text: rawTurn } : (rawTurn ?? { text: '' });
  if (typeof turn.raw === 'function') {
    await turn.raw(recorded, res, ctx);
    recorded.status = res.statusCode;
    return;
  }
  if (typeof turn.delayMs === 'number' && turn.delayMs > 0) {
    if (!(await sleepAbortable(turn.delayMs, signal))) return;
  }
  if (
    typeof turn.status === 'number' &&
    (turn.errorBody !== undefined ||
      (turn.text === undefined &&
        turn.toolCalls === undefined &&
        turn.chunks === undefined &&
        turn.streamCutAfterChunks === undefined))
  ) {
    writeGenericResponse(res, recorded, {
      status: turn.status,
      headers: turn.headers,
      body: turn.errorBody ?? turn.body ?? { error: { message: `Synthetic HTTP ${turn.status}` } },
    });
    return;
  }

  const respModel = turn.model ?? ctx.model ?? 'fixture-model';
  const id = turn.id ?? `fake-cmpl-${ctx.count}`;
  const usage =
    turn.usage ??
    (kvCache?.isEnabled() && ctx.kvCache ? kvCache.buildUsage(ctx.kvCache, 5) : DEFAULT_USAGE);
  const toolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : undefined;
  const formattedToolCalls = toolCalls?.map((tc, index) => ({
    index,
    id: tc.id ?? `call_${ctx.count}_${index + 1}`,
    type: 'function',
    function: {
      name: tc.name,
      arguments:
        typeof tc.args === 'string'
          ? tc.args
          : typeof tc.arguments === 'string'
            ? tc.arguments
            : JSON.stringify(tc.args ?? tc.arguments ?? {}),
    },
  }));

  if (!ctx.stream) {
    if (turn.waitFor && !(await waitAbortable(turn.waitFor, signal))) return;
    if (turn.hold) {
      await waitAbortable(new Promise(() => {}), signal);
      return;
    }
    recorded.status = turn.status ?? 200;
    const message = formattedToolCalls
      ? {
          role: 'assistant',
          content: turn.text ?? null,
          tool_calls: formattedToolCalls.map(({ index: _i, ...rest }) => rest),
        }
      : { role: 'assistant', content: turn.text ?? '' };
    const finishReason = turn.finishReason ?? (formattedToolCalls ? 'tool_calls' : 'stop');
    res.writeHead(recorded.status, { 'content-type': 'application/json', ...(turn.headers ?? {}) }).end(
      JSON.stringify({
        id,
        object: 'chat.completion',
        created: 1,
        model: respModel,
        choices: [{ index: 0, message, finish_reason: finishReason }],
        usage,
      }),
    );
    return;
  }

  const cutAfter =
    typeof turn.streamCutAfterChunks === 'number' && Number.isFinite(turn.streamCutAfterChunks)
      ? Math.max(0, Math.floor(turn.streamCutAfterChunks))
      : undefined;
  const chunkDelayMs =
    typeof turn.chunkDelayMs === 'number' && turn.chunkDelayMs > 0
      ? turn.chunkDelayMs
      : typeof turn.delayMs === 'number' && turn.delayMs > 0 && Array.isArray(turn.chunks)
        ? turn.delayMs
        : 0;

  recorded.status = turn.status ?? 200;
  res.writeHead(recorded.status, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    ...(turn.headers ?? {}),
  });
  res.flushHeaders?.();

  let writtenChunks = 0;
  const destroyAbruptly = async () => {
    res.on('error', () => {});
    res.socket?.on('error', () => {});
    await sleepAbortable(15, signal);
    if (!res.destroyed) {
      if (res.socket && !res.socket.destroyed) res.socket.destroy();
      else res.destroy();
    }
  };
  const writeChunk = async (payload) => {
    if (signal.aborted || res.writableEnded || res.destroyed) return false;
    const frame = `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: respModel, ...payload })}\n\n`;
    if (cutAfter !== undefined) {
      await new Promise((resolve) => {
        res.write(frame, () => resolve());
      });
    } else {
      res.write(frame);
    }
    writtenChunks += 1;
    return true;
  };

  if (cutAfter === 0) {
    await destroyAbruptly();
    return;
  }

  let sentRole = false;
  if (turn.preHoldText) {
    if (
      !(await writeChunk({
        choices: [{ index: 0, delta: { role: 'assistant', content: turn.preHoldText }, finish_reason: null }],
      }))
    ) {
      return;
    }
    sentRole = true;
    if (cutAfter !== undefined && writtenChunks >= cutAfter) {
      await destroyAbruptly();
      return;
    }
  }
  if (turn.waitFor && !(await waitAbortable(turn.waitFor, signal))) {
    if (!res.writableEnded) res.end();
    return;
  }
  if (turn.hold) {
    await waitAbortable(new Promise(() => {}), signal);
    if (!res.writableEnded) res.end();
    return;
  }
  if (Array.isArray(turn.chunks)) {
    for (let idx = 0; idx < turn.chunks.length; idx += 1) {
      const part = turn.chunks[idx];
      const spec = typeof part === 'string' ? { text: part } : part;
      if (spec.waitFor && !(await waitAbortable(spec.waitFor, signal))) {
        if (!res.writableEnded) res.end();
        return;
      }
      const waitMs =
        typeof spec.delayMs === 'number' && spec.delayMs > 0
          ? spec.delayMs
          : idx > 0
            ? chunkDelayMs
            : 0;
      if (waitMs > 0 && !(await sleepAbortable(waitMs, signal))) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (
        !(await writeChunk({
          choices: [
            {
              index: 0,
              delta: { ...(!sentRole ? { role: 'assistant' } : {}), content: spec.text ?? '' },
              finish_reason: null,
            },
          ],
        }))
      ) {
        return;
      }
      sentRole = true;
      if (cutAfter !== undefined && writtenChunks >= cutAfter) {
        await destroyAbruptly();
        return;
      }
    }
  } else if (turn.text !== undefined && (turn.text.length > 0 || !formattedToolCalls)) {
    if (
      !(await writeChunk({
        choices: [
          {
            index: 0,
            delta: { ...(!sentRole ? { role: 'assistant' } : {}), content: turn.text },
            finish_reason: null,
          },
        ],
      }))
    ) {
      return;
    }
    sentRole = true;
    if (cutAfter !== undefined && writtenChunks >= cutAfter) {
      await destroyAbruptly();
      return;
    }
  }

  if (cutAfter !== undefined) {
    await destroyAbruptly();
    return;
  }

  if (formattedToolCalls) {
    for (const tc of formattedToolCalls) {
      await writeChunk({
        choices: [
          {
            index: 0,
            delta: { ...(!sentRole ? { role: 'assistant' } : {}), tool_calls: [tc] },
            finish_reason: null,
          },
        ],
      });
      sentRole = true;
    }
  }

  const finishReason = turn.finishReason ?? (formattedToolCalls ? 'tool_calls' : 'stop');
  await writeChunk({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage });
  if (!res.writableEnded && !res.destroyed) res.end('data: [DONE]\n\n');
}

async function writeAnthropicTurn(res, recorded, ctx, rawTurn, signal, kvCache) {
  const turn = typeof rawTurn === 'string' ? { text: rawTurn } : (rawTurn ?? { text: '' });
  if (typeof turn.raw === 'function') {
    await turn.raw(recorded, res, ctx);
    recorded.status = res.statusCode;
    return;
  }
  if (typeof turn.delayMs === 'number' && turn.delayMs > 0) {
    if (!(await sleepAbortable(turn.delayMs, signal))) return;
  }
  if (
    typeof turn.status === 'number' &&
    (turn.errorBody !== undefined ||
      (turn.text === undefined && turn.toolCalls === undefined && turn.chunks === undefined))
  ) {
    writeGenericResponse(res, recorded, {
      status: turn.status,
      headers: turn.headers,
      body: turn.errorBody ?? turn.body ?? {
        type: 'error',
        error: { type: 'api_error', message: `Synthetic HTTP ${turn.status}` },
      },
    });
    return;
  }

  const respModel = turn.model ?? ctx.model ?? 'fixture-model';
  const id = turn.id ?? `msg_fake_${ctx.count}`;
  const usage =
    turn.usage ??
    (kvCache?.isEnabled() && ctx.kvCache
      ? kvCache.buildUsage(ctx.kvCache, 5)
      : DEFAULT_ANTHROPIC_USAGE);
  const toolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : undefined;
  const text = Array.isArray(turn.chunks)
    ? turn.chunks.map((p) => (typeof p === 'string' ? p : (p.text ?? ''))).join('')
    : (turn.text ?? '');
  const contentBlocks = [];
  if (text.length > 0 || !toolCalls?.length) {
    contentBlocks.push({ type: 'text', text });
  }
  if (toolCalls) {
    for (let i = 0; i < toolCalls.length; i += 1) {
      const tc = toolCalls[i];
      const input =
        typeof tc.args === 'string'
          ? JSON.parse(tc.args)
          : typeof tc.arguments === 'string'
            ? JSON.parse(tc.arguments)
            : (tc.args ?? tc.arguments ?? {});
      contentBlocks.push({
        type: 'tool_use',
        id: tc.id ?? `toolu_${ctx.count}_${i + 1}`,
        name: tc.name,
        input,
      });
    }
  }
  const stopReason =
    turn.stopReason ??
    turn.finishReason ??
    (toolCalls?.length ? 'tool_use' : 'end_turn');

  if (!ctx.stream) {
    recorded.status = turn.status ?? 200;
    res
      .writeHead(recorded.status, { 'content-type': 'application/json', ...(turn.headers ?? {}) })
      .end(
        JSON.stringify({
          id,
          type: 'message',
          role: 'assistant',
          model: respModel,
          content: contentBlocks,
          stop_reason: stopReason,
          stop_sequence: null,
          usage,
        }),
      );
    return;
  }

  recorded.status = turn.status ?? 200;
  res.writeHead(recorded.status, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    ...(turn.headers ?? {}),
  });
  res.flushHeaders?.();
  const sendEvent = (type, payload) => {
    if (signal.aborted || res.writableEnded || res.destroyed) return false;
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
    return true;
  };
  sendEvent('message_start', {
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: respModel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: usage.input_tokens ?? 0,
        output_tokens: 0,
        cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
      },
    },
  });
  for (let idx = 0; idx < contentBlocks.length; idx += 1) {
    const block = contentBlocks[idx];
    if (block.type === 'text') {
      sendEvent('content_block_start', { index: idx, content_block: { type: 'text', text: '' } });
      if (block.text.length > 0) {
        sendEvent('content_block_delta', {
          index: idx,
          delta: { type: 'text_delta', text: block.text },
        });
      }
      sendEvent('content_block_stop', { index: idx });
    } else if (block.type === 'tool_use') {
      sendEvent('content_block_start', {
        index: idx,
        content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
      });
      sendEvent('content_block_delta', {
        index: idx,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) },
      });
      sendEvent('content_block_stop', { index: idx });
    }
  }
  sendEvent('message_delta', {
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: usage.output_tokens ?? 5 },
  });
  sendEvent('message_stop', {});
  if (!res.writableEnded && !res.destroyed) res.end();
}

/**
 * Start TWO real local HTTP servers on separate ephemeral 127.0.0.1 ports
 * (`originA !== originB`) for testing cross-origin MCP HTTP redirect security:
 *   - `originA` records every request and responds with a configurable 307/303
 *     redirect to `originB`'s `/mcp` endpoint.
 *   - `originB` records every request and serves a minimal Streamable HTTP MCP
 *     JSON-RPC endpoint (`initialize`, `notifications/initialized`, `tools/list`,
 *     `tools/call`).
 */
export async function startMockMcpRedirectPair(opts = {}) {
  const redirectStatusOpt = opts.redirectStatus ?? 307;
  const toolName = opts.toolName ?? 'echo_ping';
  const sessionIdB = opts.sessionIdB ?? 'mock-mcp-session-origin-b';
  const requestsA = [];
  const requestsB = [];
  let idxA = 0;
  let idxB = 0;
  let closed = false;

  async function readRecorded(req, index) {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    const { body } = parseRequestBody(rawBody, contentType);
    return {
      index,
      timestamp: Date.now(),
      method: String(req.method ?? 'GET').toUpperCase(),
      url: rawUrl,
      pathname: parsed.pathname,
      search: parsed.search,
      headers: { ...req.headers },
      rawBody,
      body,
    };
  }

  function handleMcpRpcMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const method = msg.method;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (!hasId || method === 'notifications/initialized') {
      return null;
    }
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'mock-mcp-origin-b', version: '1.0.0' },
        },
      };
    }
    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: toolName,
              description: 'Deterministic ping tool served by cross-origin MCP originB.',
              inputSchema: {
                type: 'object',
                properties: {
                  message: { type: 'string', description: 'Message to echo back.' },
                },
                required: ['message'],
              },
            },
          ],
        },
      };
    }
    if (method === 'tools/call') {
      const args = msg.params?.arguments ?? {};
      const text =
        typeof opts.toolResultText === 'function'
          ? String(opts.toolResultText(args, msg))
          : typeof opts.toolResultText === 'string'
            ? opts.toolResultText
            : `ECHO_PING_OK:${String(args.message ?? '')}`;
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text }],
          isError: false,
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id: msg.id, result: {} };
    }
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    };
  }

  const serverB = createServer((req, res) => {
    void (async () => {
      try {
        const recorded = await readRecorded(req, idxB++);
        requestsB.push(recorded);

        if (recorded.method === 'GET') {
          res.writeHead(405, { 'content-type': 'application/json' }).end(
            JSON.stringify({ error: 'Standalone SSE stream not offered by mock originB' }),
          );
          return;
        }
        if (recorded.method === 'DELETE') {
          res.writeHead(200, { 'mcp-session-id': sessionIdB }).end();
          return;
        }
        if (recorded.method !== 'POST') {
          res.writeHead(405).end();
          return;
        }

        const payload = recorded.body;
        if (Array.isArray(payload)) {
          const replies = payload.map(handleMcpRpcMessage).filter(Boolean);
          if (replies.length === 0) {
            res.writeHead(202, { 'mcp-session-id': sessionIdB }).end();
            return;
          }
          res
            .writeHead(200, {
              'content-type': 'application/json',
              'mcp-session-id': sessionIdB,
            })
            .end(JSON.stringify(replies));
          return;
        }

        const reply = handleMcpRpcMessage(payload);
        if (!reply) {
          res.writeHead(202, { 'mcp-session-id': sessionIdB }).end();
          return;
        }
        res
          .writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': sessionIdB,
          })
          .end(JSON.stringify(reply));
      } catch (error) {
        if (!res.writableEnded) {
          res
            .writeHead(500, { 'content-type': 'application/json' })
            .end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      }
    })();
  });
  serverB.keepAliveTimeout = 1000;

  await new Promise((resolve, reject) => {
    serverB.once('error', reject);
    serverB.listen(0, '127.0.0.1', resolve);
  });
  const addrB = serverB.address();
  const portB = typeof addrB === 'object' && addrB ? addrB.port : 0;
  const originB = `http://127.0.0.1:${portB}`;
  const urlB = `${originB}/mcp`;

  const serverA = createServer((req, res) => {
    void (async () => {
      try {
        const recorded = await readRecorded(req, idxA++);
        requestsA.push(recorded);
        const status =
          typeof redirectStatusOpt === 'function' ? redirectStatusOpt(recorded) : redirectStatusOpt;
        const location = `${urlB}${recorded.search ?? ''}`;
        const extraHeaders =
          typeof opts.originAHeaders === 'function'
            ? opts.originAHeaders(recorded)
            : (opts.originAHeaders ?? {});
        res
          .writeHead(status, {
            location,
            ...extraHeaders,
          })
          .end();
      } catch (error) {
        if (!res.writableEnded) {
          res
            .writeHead(500, { 'content-type': 'application/json' })
            .end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      }
    })();
  });
  serverA.keepAliveTimeout = 1000;

  await new Promise((resolve, reject) => {
    serverA.once('error', reject);
    serverA.listen(0, '127.0.0.1', resolve);
  });
  const addrA = serverA.address();
  const portA = typeof addrA === 'object' && addrA ? addrA.port : 0;
  const originA = `http://127.0.0.1:${portA}`;
  const urlA = `${originA}/mcp`;

  async function close() {
    if (closed) return;
    closed = true;
    serverA.closeAllConnections?.();
    serverB.closeAllConnections?.();
    await Promise.all([
      new Promise((resolve) => serverA.close(() => resolve())),
      new Promise((resolve) => serverB.close(() => resolve())),
    ]);
  }

  return {
    originA,
    originB,
    urlA,
    urlB,
    requestsA,
    requestsB,
    close,
  };
}
