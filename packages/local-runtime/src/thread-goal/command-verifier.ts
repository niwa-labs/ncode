import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import {
  createCasToolOutputSpill,
  type LocalSandboxBashOperationsFactory,
} from '@mavis/agent-tools/desktop';
import { openCas } from '@mavis/cas';
import { resolveCasRootForDataDir } from '@mavis/config';
import type { GoalCommandCheck } from '@mavis/goal';

import type { DataDirInput } from '../persistence/db.js';

export const DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS = 120;
export const GOAL_COMMAND_EXCERPT_MAX_BYTES = 4_096;
const MAX_CAPTURED_OUTPUT_BYTES = 16 * 1024 * 1024;
const PROCESS_KILL_GRACE_MS = 500;
const TRUNCATION_MARKER = '\n... [truncated] ...\n';

export interface GoalCommandVerifyInput {
  readonly sessionId: string;
  readonly goalId: string;
  readonly turnId: string;
  readonly command: string;
  readonly timeoutSeconds: number;
  readonly signal: AbortSignal;
}

export type GoalCommandVerifyOutcome =
  | {
      readonly kind: 'passed';
      readonly commandCheck: GoalCommandCheck;
    }
  | {
      readonly kind: 'failed';
      readonly commandCheck: GoalCommandCheck;
    }
  | {
      readonly kind: 'timeout';
      readonly commandCheck: GoalCommandCheck;
    }
  | {
      readonly kind: 'runtime_error';
      readonly reason: string;
      readonly commandCheck: GoalCommandCheck;
    }
  | {
      readonly kind: 'aborted';
    };

export interface GoalCommandVerifier {
  run(input: GoalCommandVerifyInput): Promise<GoalCommandVerifyOutcome>;
}

export interface LocalGoalCommandVerifierDeps {
  readonly dataDir: DataDirInput;
  readonly resolveSessionCwd: (sessionId: string) => Promise<string | undefined> | string | undefined;
  readonly sandboxOperationsFactory?: LocalSandboxBashOperationsFactory;
  readonly nowMs?: () => number;
  /** Optional spill hook override for tests; defaults to durable CAS storage. */
  readonly spillOutput?: (payload: string) => Promise<string | undefined>;
}

/**
 * Collapse terminal `\r` overwrite frames per line while preserving `\n` line
 * breaks and never blanking lines that merely end in a trailing `\r`.
 */
export function collapseGoalCommandCarriageReturns(text: string): string {
  if (!text.includes('\r')) return text;
  const normalized = text.replaceAll('\r\n', '\n');
  if (!normalized.includes('\r')) return normalized;
  return normalized
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const segments = line.split('\r');
      for (let index = segments.length - 1; index >= 0; index -= 1) {
        const segment = segments[index];
        if (segment !== undefined && segment.length > 0) return segment;
      }
      return '';
    })
    .join('\n');
}

/**
 * Produce a bounded UTF-8-safe head+tail preview (1/3 head, 2/3 tail).
 */
export function formatGoalCommandExcerpt(
  raw: string,
  maxBytes = GOAL_COMMAND_EXCERPT_MAX_BYTES,
): { readonly excerpt: string; readonly truncated: boolean } {
  const normalized = collapseGoalCommandCarriageReturns(raw);
  const fullBuf = Buffer.from(normalized, 'utf8');
  if (fullBuf.length <= maxBytes) {
    return { excerpt: normalized, truncated: false };
  }
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
  const budget = Math.max(0, maxBytes - markerBytes);
  if (budget === 0) {
    return { excerpt: sliceUtf8Start(fullBuf, maxBytes), truncated: true };
  }
  const headBudget = Math.floor(budget / 3);
  const tailBudget = budget - headBudget;
  const head = sliceUtf8Start(fullBuf, headBudget);
  const tail = sliceUtf8End(fullBuf, tailBudget);
  return {
    excerpt: `${head}${TRUNCATION_MARKER}${tail}`,
    truncated: true,
  };
}

function sliceUtf8Start(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes;
  // Back off continuation bytes (10xxxxxx) so we never split a multi-byte char.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

function sliceUtf8End(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

/**
 * Create the host Stage 1 shell verification runner.
 *
 * When a session sandbox operations factory is available, the command runs
 * inside that sandbox using the session's `cwd`. When no sandbox factory is
 * supplied, it spawns a detached shell process and kills the entire process
 * group/tree on timeout or abort.
 */
export function createLocalGoalCommandVerifier(
  deps: LocalGoalCommandVerifierDeps,
): GoalCommandVerifier {
  const nowMs = deps.nowMs ?? Date.now;
  let spillPromise: Promise<{ spill(payload: string): Promise<string | undefined> } | undefined> | undefined;

  const defaultSpill = async (payload: string): Promise<string | undefined> => {
    const dataDir = typeof deps.dataDir === 'function' ? deps.dataDir() : deps.dataDir;
    spillPromise ??= openCas(resolveCasRootForDataDir(dataDir))
      .then((store) => createCasToolOutputSpill(store))
      .catch(() => undefined);
    const spill = await spillPromise;
    return spill?.spill(payload);
  };

  const spillOutput = async (payload: string): Promise<string | undefined> => {
    try {
      return await (deps.spillOutput ? deps.spillOutput(payload) : defaultSpill(payload));
    } catch {
      return undefined;
    }
  };

  return {
    async run(input): Promise<GoalCommandVerifyOutcome> {
      const command = input.command;
      const startedAt = nowMs();
      if (input.signal.aborted) {
        return { kind: 'aborted' };
      }
      const cwd = await deps.resolveSessionCwd(input.sessionId);
      if (!cwd) {
        return {
          kind: 'runtime_error',
          reason: 'Verification command could not run because the session working directory is unavailable.',
          commandCheck: {
            command,
            exitCode: null,
            timedOut: false,
            durationMs: Math.max(0, nowMs() - startedAt),
            passed: false,
          },
        };
      }

      const timeoutSeconds =
        Number.isFinite(input.timeoutSeconds) && input.timeoutSeconds > 0
          ? Math.floor(input.timeoutSeconds)
          : DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS;
      const timeoutMs = timeoutSeconds * 1_000;

      const chunks: Buffer[] = [];
      let capturedBytes = 0;
      let overflowed = false;
      const appendChunk = (chunk: Buffer): void => {
        if (chunk.length === 0) return;
        if (capturedBytes >= MAX_CAPTURED_OUTPUT_BYTES) {
          overflowed = true;
          return;
        }
        const remaining = MAX_CAPTURED_OUTPUT_BYTES - capturedBytes;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          capturedBytes += remaining;
          overflowed = true;
          return;
        }
        chunks.push(chunk);
        capturedBytes += chunk.length;
      };

      const runController = new AbortController();
      let timedOut = false;
      const onParentAbort = (): void => {
        if (!runController.signal.aborted) {
          runController.abort(input.signal.reason ?? new Error('Verification aborted'));
        }
      };
      input.signal.addEventListener('abort', onParentAbort, { once: true });
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (!runController.signal.aborted) {
          runController.abort(new Error(`Verification command timed out after ${timeoutSeconds}s`));
        }
      }, timeoutMs);
      timeoutTimer.unref?.();

      let exitCode: number | null = null;
      let spawnErrorMessage: string | undefined;

      try {
        if (deps.sandboxOperationsFactory) {
          const ops = deps.sandboxOperationsFactory.create({
            identity: {
              operationClass: 'direct_foreground',
              invocationId: `goal_verify_${input.goalId}_${input.turnId}_${randomUUID()}`,
              sessionId: input.sessionId,
              turnId: input.turnId,
            },
            workspaceRoot: cwd,
          });
          const execResult = await ops.exec(command, cwd, {
            onData: (data) => appendChunk(data),
            signal: runController.signal,
            timeout: timeoutSeconds,
            onProcessEvent: (event) => {
              if (event.type === 'timeout') {
                timedOut = true;
              }
            },
          });
          exitCode = execResult.exitCode;
        } else {
          const execResult = await runDetachedShellCommand({
            command,
            cwd,
            signal: runController.signal,
            onData: appendChunk,
          });
          exitCode = execResult.exitCode;
          spawnErrorMessage = execResult.spawnErrorMessage;
        }
      } catch (error) {
        if (isCommandTimeoutError(error)) {
          timedOut = true;
        }
        if (input.signal.aborted && !timedOut) {
          return { kind: 'aborted' };
        }
        if (!timedOut) {
          spawnErrorMessage = error instanceof Error ? error.message : String(error);
        }
      } finally {
        clearTimeout(timeoutTimer);
        input.signal.removeEventListener('abort', onParentAbort);
      }

      if (input.signal.aborted && !timedOut) {
        return { kind: 'aborted' };
      }

      const durationMs = Math.max(0, nowMs() - startedAt);
      const rawOutput = Buffer.concat(chunks).toString('utf8');
      const { excerpt, truncated } = formatGoalCommandExcerpt(rawOutput);
      const shouldSpill = truncated || overflowed;
      const fullOutputRef = shouldSpill && rawOutput.length > 0 ? await spillOutput(rawOutput) : undefined;
      const outputFields = {
        ...(excerpt.length > 0 ? { outputExcerpt: excerpt } : {}),
        ...(fullOutputRef ? { fullOutputRef } : {}),
      };

      if (timedOut) {
        return {
          kind: 'timeout',
          commandCheck: {
            command,
            exitCode: null,
            timedOut: true,
            durationMs,
            passed: false,
            ...outputFields,
          },
        };
      }

      if (spawnErrorMessage !== undefined) {
        return {
          kind: 'runtime_error',
          reason: `Verification command failed to run: ${spawnErrorMessage}`,
          commandCheck: {
            command,
            exitCode,
            timedOut: false,
            durationMs,
            passed: false,
            ...outputFields,
          },
        };
      }

      if (exitCode === 126 || exitCode === 127) {
        return {
          kind: 'runtime_error',
          reason:
            exitCode === 127
              ? 'Verification command was not found (exit code 127).'
              : 'Verification command is not executable (exit code 126).',
          commandCheck: {
            command,
            exitCode,
            timedOut: false,
            durationMs,
            passed: false,
            ...outputFields,
          },
        };
      }

      if (exitCode === 0) {
        return {
          kind: 'passed',
          commandCheck: {
            command,
            exitCode: 0,
            timedOut: false,
            durationMs,
            passed: true,
            ...outputFields,
          },
        };
      }

      return {
        kind: 'failed',
        commandCheck: {
          command,
          exitCode,
          timedOut: false,
          durationMs,
          passed: false,
          ...outputFields,
        },
      };
    },
  };
}

function runDetachedShellCommand(input: {
  readonly command: string;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly onData: (chunk: Buffer) => void;
}): Promise<{ readonly exitCode: number | null; readonly spawnErrorMessage?: string }> {
  return new Promise((resolve) => {
    const isWindows = process.platform === 'win32';
    let child;
    try {
      child = spawn(
        isWindows ? 'cmd.exe' : '/bin/sh',
        isWindows ? ['/d', '/s', '/c', input.command] : ['-c', input.command],
        {
          cwd: input.cwd,
          detached: !isWindows,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (error) {
      resolve({
        exitCode: null,
        spawnErrorMessage: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let settled = false;
    let killGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const killProcessTree = (): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (isWindows) {
        try {
          spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
        } catch {
          try {
            child.kill();
          } catch {
            // Process already exited.
          }
        }
        return;
      }
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          return;
        }
      }
      killGraceTimer ??= setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
        }
      }, PROCESS_KILL_GRACE_MS);
      killGraceTimer.unref?.();
    };

    const cleanup = (): void => {
      if (killGraceTimer) clearTimeout(killGraceTimer);
      input.signal.removeEventListener('abort', killProcessTree);
    };

    const finish = (result: { readonly exitCode: number | null; readonly spawnErrorMessage?: string }): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    if (input.signal.aborted) {
      killProcessTree();
    } else {
      input.signal.addEventListener('abort', killProcessTree, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      input.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      input.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.once('error', (error) => {
      finish({ exitCode: null, spawnErrorMessage: error.message });
    });
    child.once('close', (code) => {
      finish({ exitCode: code });
    });
  });
}

function isCommandTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ((error as { code?: unknown }).code === 'command_timeout') return true;
  if (error instanceof Error) {
    return (
      error.name === 'ShellTimeoutError' ||
      /timed out/i.test(error.message) ||
      /^timeout:\d+/i.test(error.message)
    );
  }
  return false;
}
