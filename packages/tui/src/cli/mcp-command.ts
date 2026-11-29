import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { prepareTuiDataDir } from '../runtime/data-dir.js';
import { createTuiRuntime, shutdownTuiRuntime } from '../runtime/lifecycle.js';
import type {
  TuiMcpAuthCompleteResult,
  TuiMcpAuthStartInput,
  TuiMcpAuthStartResult,
  TuiMcpAuthTarget,
  TuiMcpAuthTargetState,
} from '../runtime/port.js';
import { createTuiExternalTargetOpener } from '../host/open-external.js';
import { isSshSession } from '../tui/platform/terminal-capabilities.js';
import {
  evaluateMcpAttemptStatus,
  evaluateMcpCompleteStatus,
  extractMcpOAuthErrorCode,
  formatMcpConfirmationLines,
  formatMcpManualRedirectRetryMessage,
  formatMcpOAuthError,
  formatMcpOAuthTarget,
  isSafeAuthorizationUrl,
  sameMcpOAuthTarget,
} from '../tui/features/mcp/oauth-format.js';

const CLI_POLL_INTERVAL_MS = 1_000;
const CLI_LOGIN_DEADLINE_MS = 660_000;

export type McodeMcpCliRequest =
  | {
      readonly action: 'login';
      readonly serverName: string;
      readonly plugin?: string;
      readonly projectDir?: string;
      readonly openBrowser: boolean;
      readonly clientSecret?: boolean;
    }
  | {
      readonly action: 'logout';
      readonly serverName: string;
      readonly plugin?: string;
      readonly projectDir?: string;
    };

export interface McodeMcpCommandRuntime {
  listMcpAuthStates(options?: {
    readonly workspaceRoot?: string;
    readonly sessionId?: string;
  }): Promise<readonly TuiMcpAuthTargetState[]>;
  startMcpAuth(input: TuiMcpAuthStartInput): Promise<TuiMcpAuthStartResult>;
  cancelMcpAuth(attemptId: string): Promise<{ readonly cancelled: boolean }>;
  completeMcpAuth(attemptId: string, redirectUrl: string): Promise<TuiMcpAuthCompleteResult>;
  clearMcpAuth(target: TuiMcpAuthTarget): Promise<TuiMcpAuthTargetState>;
  setMcpUserClientSecret(
    serverName: string,
    secret: string | null,
  ): Promise<{ readonly configured: boolean }>;
}

export interface McodeMcpCommandContext {
  readonly runtime: McodeMcpCommandRuntime;
  shutdown(): Promise<void>;
}

export interface RunMcodeMcpCommandOptions {
  readonly version: string;
  readonly request: McodeMcpCliRequest;
  readonly workspaceDir?: string;
  readonly lane?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly createContext?: (lane?: string) => Promise<McodeMcpCommandContext>;
  readonly openExternalTarget?: (url: string) => Promise<void>;
  readonly writeOutput?: (text: string) => void;
  readonly promptLine?: (prompt: string) => Promise<string | undefined>;
  readonly readSecret?: (prompt: string) => Promise<string | undefined>;
  readonly pollIntervalMs?: number;
  readonly deadlineMs?: number;
}

export async function resolveMcpCliTarget(
  request: Pick<McodeMcpCliRequest, 'serverName' | 'plugin' | 'projectDir'>,
  workspaceDir: string,
): Promise<TuiMcpAuthTarget> {
  const serverName = request.serverName.trim();
  if (!serverName) {
    throw new Error('An MCP server name is required.');
  }
  if (request.plugin !== undefined && request.projectDir !== undefined) {
    throw new Error('Cannot combine --plugin with --project.');
  }
  if (request.plugin !== undefined) {
    const raw = request.plugin.trim();
    if (!raw) throw new Error('--plugin requires a plugin name.');
    const atIndex = raw.lastIndexOf('@');
    if (atIndex > 0 && atIndex < raw.length - 1) {
      return {
        kind: 'plugin',
        serverName,
        pluginName: raw.slice(0, atIndex),
        pluginMarketplace: raw.slice(atIndex + 1),
      };
    }
    return {
      kind: 'plugin',
      serverName,
      pluginName: raw,
    };
  }
  if (request.projectDir !== undefined) {
    const candidate = resolve(workspaceDir, request.projectDir || '.');
    const workspaceRoot = await realpath(candidate).catch(() => candidate);
    return {
      kind: 'project',
      serverName,
      workspaceRoot,
    };
  }
  return {
    kind: 'user',
    serverName,
  };
}

export async function runMcodeMcpCommand(options: RunMcodeMcpCommandOptions): Promise<string> {
  const workspaceDir = options.workspaceDir ?? process.cwd();
  const env = options.environment ?? process.env;
  const target = await resolveMcpCliTarget(options.request, workspaceDir);
  const write = options.writeOutput ?? ((text: string) => {
    process.stderr.write(`${text}\n`);
  });

  if (options.request.action === 'login' && options.request.clientSecret && target.kind !== 'user') {
    throw new Error('--client-secret is only supported for user MCP servers.');
  }

  const context = options.createContext
    ? await options.createContext(options.lane)
    : await createMcpCommandContext(options.version, workspaceDir, options.lane);
  try {
    if (options.request.action === 'logout') {
      await context.runtime.clearMcpAuth(target);
      return `Disconnected ${formatMcpOAuthTarget(target)}.`;
    }

    if (options.request.clientSecret) {
      const secret = await (options.readSecret ?? defaultReadSecret)(
        `Client secret for ${target.serverName}: `,
      );
      if (secret === undefined) {
        throw new Error('Cancelled before reading client secret.');
      }
      await context.runtime.setMcpUserClientSecret(target.serverName, secret.trim() || null);
    }

    let startResult = await startWithErrorFormatting(context.runtime, { target });
    if (startResult.status === 'confirm') {
      write(`Confirm OAuth authorization for ${formatMcpOAuthTarget(target)}:`);
      for (const line of formatMcpConfirmationLines(startResult.confirmation)) {
        write(`  ${line}`);
      }
      const answer = await (options.promptLine ?? defaultPromptLine)('Continue? [y/N] ');
      if (!answer || !/^y(?:es)?$/iu.test(answer.trim())) {
        throw new Error('Authorization cancelled.');
      }
      startResult = await startWithErrorFormatting(context.runtime, {
        target,
        confirmationToken: startResult.confirmation.confirmationToken,
      });
    }

    if (startResult.status === 'authorized') {
      return `${formatMcpOAuthTarget(target)} is authorized.`;
    }
    if (startResult.status !== 'pending') {
      throw new Error('Unexpected MCP authorization state.');
    }

    const { attemptId, authorizationUrl } = startResult;
    const manualMode = !options.request.openBrowser || isSshSession(env);
    const openBrowser =
      options.openExternalTarget ?? createTuiExternalTargetOpener(workspaceDir);

    write(`Open this link to authorize ${formatMcpOAuthTarget(target)}:`);
    write(`  ${authorizationUrl}`);
    if (!manualMode && isSafeAuthorizationUrl(authorizationUrl)) {
      await openBrowser(authorizationUrl).catch(() => {
        write('Could not open browser automatically. Open the link above manually.');
      });
    }

    const pollIntervalMs = options.pollIntervalMs ?? CLI_POLL_INTERVAL_MS;
    const deadlineMs = options.deadlineMs ?? CLI_LOGIN_DEADLINE_MS;
    const deadline = Date.now() + deadlineMs;

    if (manualMode) {
      const promptLine = options.promptLine ?? defaultPromptLine;
      while (Date.now() < deadline) {
        const pasted = await promptLine('Paste the redirect URL from your browser (or leave empty to wait): ');
        if (pasted === undefined) {
          await context.runtime.cancelMcpAuth(attemptId).catch(() => undefined);
          throw new Error('Authorization cancelled.');
        }
        const trimmed = pasted.trim();
        if (!trimmed) {
          const polled = await checkAttemptOnce(context.runtime, target, attemptId);
          if (polled === 'authorized') {
            return `${formatMcpOAuthTarget(target)} is authorized.`;
          }
          continue;
        }
        try {
          const completed = await context.runtime.completeMcpAuth(attemptId, trimmed);
          const outcome = evaluateMcpCompleteStatus(completed);
          if (outcome.status === 'authorized') {
            return `${formatMcpOAuthTarget(target)} is authorized.`;
          }
          if (outcome.status === 'failed') {
            write(formatMcpManualRedirectRetryMessage(outcome.errorCode));
            continue;
          }
          throw new Error('Authorization did not complete.');
        } catch (error) {
          const code = extractMcpOAuthErrorCode(error);
          if (code) {
            write(formatMcpManualRedirectRetryMessage(code));
            continue;
          }
          throw error;
        }
      }
      await context.runtime.cancelMcpAuth(attemptId).catch(() => undefined);
      throw new Error('Authorization timed out.');
    }

    while (Date.now() < deadline) {
      const status = await checkAttemptOnce(context.runtime, target, attemptId);
      if (status === 'authorized') {
        return `${formatMcpOAuthTarget(target)} is authorized.`;
      }
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    }

    await context.runtime.cancelMcpAuth(attemptId).catch(() => undefined);
    throw new Error('Authorization timed out.');
  } finally {
    await context.shutdown();
  }
}

async function startWithErrorFormatting(
  runtime: McodeMcpCommandRuntime,
  input: TuiMcpAuthStartInput,
): Promise<TuiMcpAuthStartResult> {
  try {
    return await runtime.startMcpAuth(input);
  } catch (error) {
    const code = extractMcpOAuthErrorCode(error);
    if (code) throw new Error(formatMcpOAuthError(code), { cause: error });
    throw error;
  }
}

async function checkAttemptOnce(
  runtime: McodeMcpCommandRuntime,
  target: TuiMcpAuthTarget,
  attemptId: string,
): Promise<'pending' | 'authorized'> {
  const states = await runtime.listMcpAuthStates(
    target.kind === 'project' ? { workspaceRoot: target.workspaceRoot } : undefined,
  );
  const match = states.find((item) => sameMcpOAuthTarget(item.target, target));
  if (!match) return 'pending';
  const outcome = evaluateMcpAttemptStatus(match, attemptId);
  if (outcome.status === 'authorized') return 'authorized';
  if (outcome.status === 'failed') {
    throw new Error(formatMcpOAuthError(outcome.errorCode));
  }
  if (outcome.status === 'incomplete') {
    throw new Error('Authorization was cancelled or expired.');
  }
  return 'pending';
}

async function createMcpCommandContext(
  version: string,
  workspaceDir: string,
  lane?: string,
): Promise<McodeMcpCommandContext> {
  const lifecycle = await createTuiRuntime({
    dataDir: await prepareTuiDataDir(),
    workspaceDir,
    version,
    surface: 'headless',
    managementSurface: true,
    ...(lane ? { lane } : {}),
  });
  const runtime = lifecycle.adapter;
  if (
    !runtime.listMcpAuthStates ||
    !runtime.startMcpAuth ||
    !runtime.cancelMcpAuth ||
    !runtime.completeMcpAuth ||
    !runtime.clearMcpAuth ||
    !runtime.setMcpUserClientSecret
  ) {
    await shutdownTuiRuntime(lifecycle);
    throw new Error('MCP OAuth commands are not supported by this runtime.');
  }
  return {
    runtime: {
      listMcpAuthStates: (opts) => runtime.listMcpAuthStates!(opts),
      startMcpAuth: (input) => runtime.startMcpAuth!(input),
      cancelMcpAuth: (id) => runtime.cancelMcpAuth!(id),
      completeMcpAuth: (id, url) => runtime.completeMcpAuth!(id, url),
      clearMcpAuth: (target) => runtime.clearMcpAuth!(target),
      setMcpUserClientSecret: (serverName, secret) =>
        runtime.setMcpUserClientSecret!(serverName, secret),
    },
    shutdown: async () => {
      await shutdownTuiRuntime(lifecycle);
    },
  };
}

async function defaultPromptLine(prompt: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) {
    throw new Error('Interactive terminal input is required.');
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
}

async function defaultReadSecret(prompt: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    }
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/u, '');
  }
  return defaultPromptLine(prompt);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}
