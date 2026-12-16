import path from 'node:path';

import {
  acknowledgeConfigIssues,
  formatConfigIssueNotice,
  getConfig,
  inspectConfigIssues,
  NO_BUILTIN_TOOLS_ENV,
  noBuiltinToolsFromEnv,
  sessionMcpOnlyFromEnv,
  shouldSuppressDefaultPtcForModel,
  type ConfigIssue,
} from '@mavis/config';

import { loadTuiRuntimeConfig } from '../headless/config.js';
import { exitCodeForExecError, TuiExecError } from '../headless/exit-policy.js';
import { formatTuiExecFailure } from '../headless/error-presentation.js';
import {
  resolveTuiExecInvocation,
  runtimePermissionMode,
  type RawTuiExecOptions,
} from '../headless/invocation.js';
import { runTuiExec } from '../headless/runner.js';
import { prepareTuiDataDir } from '../runtime/data-dir.js';
import { createTuiRuntime, shutdownTuiRuntime } from '../runtime/lifecycle.js';
import { resolveTuiServerMode } from '../runtime/remote-host.js';

type TuiTerminationSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

interface TuiExecProcess {
  exitCode?: number | string;
  once(signal: TuiTerminationSignal, listener: () => void): unknown;
  off(signal: TuiTerminationSignal, listener: () => void): unknown;
}

export interface RunTuiExecCommandDependencies {
  readonly processRef?: TuiExecProcess;
  readonly writeError?: (value: string) => void;
  readonly resolveInvocation?: typeof resolveTuiExecInvocation;
  readonly resolveDataDir?: () => string | Promise<string>;
  readonly loadConfig?: typeof loadTuiRuntimeConfig;
  readonly inspectConfigIssues?: typeof inspectConfigIssues;
  readonly createRuntime?: typeof createTuiRuntime;
  readonly shutdownRuntime?: typeof shutdownTuiRuntime;
  readonly runExec?: typeof runTuiExec;
  readonly readStdin?: (signal: AbortSignal) => Promise<string>;
  /**
   * Optional override for reading profile config.yaml issues when no --config is given.
   */
  readonly readConfigIssues?: () => Promise<{
    issues: readonly ConfigIssue[];
    configPath?: string;
  }>;
}

export async function runTuiExecCommand(
  prompt: string | undefined,
  commandOptions: RawTuiExecOptions,
  version: string,
  dependencies: RunTuiExecCommandDependencies = {},
): Promise<void> {
  const processRef = dependencies.processRef ?? process;
  const writeError = dependencies.writeError ?? ((value: string) => process.stderr.write(value));
  const resolveInvocation = dependencies.resolveInvocation ?? resolveTuiExecInvocation;
  const resolveDataDir = dependencies.resolveDataDir ?? prepareTuiDataDir;
  const loadConfig = dependencies.loadConfig ?? loadTuiRuntimeConfig;
  const inspectIssues = dependencies.inspectConfigIssues ?? inspectConfigIssues;
  const createRuntime = dependencies.createRuntime ?? createTuiRuntime;
  const shutdownRuntime = dependencies.shutdownRuntime ?? shutdownTuiRuntime;
  const runExec = dependencies.runExec ?? runTuiExec;
  const readStdin = dependencies.readStdin ?? readTuiStdinToEnd;
  const readConfigIssues = dependencies.readConfigIssues;
  const invocationController = new AbortController();
  const cancelInvocation = () => invocationController.abort();
  const assertNotCancelled = () => {
    if (invocationController.signal.aborted) {
      throw new TuiExecError('cancelled', 'Invocation was cancelled.');
    }
  };
  processRef.once('SIGINT', cancelInvocation);
  processRef.once('SIGTERM', cancelInvocation);
  processRef.once('SIGHUP', cancelInvocation);
  try {
    const invocation = await resolveInvocation(
      prompt,
      commandOptions,
      () => readStdin(invocationController.signal),
      invocationController.signal,
    );
    assertNotCancelled();
    const dataDir = await resolveDataDir();
    assertNotCancelled();
    const explicitConfig = invocation.configPath
      ? await loadConfig(invocation.configPath, { dataDir })
      : undefined;
    if (!explicitConfig) {
      if (readConfigIssues) {
        await noticeProfileConfigIssues(readConfigIssues, writeError);
      } else {
        try {
          const configPath = path.join(dataDir, 'config.yaml');
          const issues = inspectIssues(configPath, dataDir);
          const notice = formatConfigIssueNotice(issues, configPath);
          if (notice) {
            writeError(`${notice}\n`);
            acknowledgeConfigIssues(configPath, issues);
          }
        } catch {
          // Advisory only.
        }
      }
    }
    assertNotCancelled();
    if (invocation.noBuiltinTools) {
      // The runtime reads the mode from the environment (NCODE_NO_BUILTIN_TOOLS / NO_BUILTIN_TOOLS_ENV),
      // so the flag's whole job is to publish it before the runtime exists.
      process.env.NCODE_NO_BUILTIN_TOOLS = '1';
      process.env[NO_BUILTIN_TOOLS_ENV] = '1';
    }
    // The environment counts too: an env-only invocation must stay in this
    // process, because a shared daemon started without the variable would not
    // honor the request.
    const externalToolsOnly =
      invocation.noBuiltinTools === true ||
      noBuiltinToolsFromEnv(process.env) ||
      sessionMcpOnlyFromEnv(process.env);
    // Process-local overrides (explicit `--config`, `--system-prompt*`, and
    // non-default `--prompt-mode`) only apply to the embedded host; a shared
    // `tui` daemon would silently ignore them.
    const hostInProcess =
      invocation.noDaemon === true ||
      externalToolsOnly ||
      invocation.systemPromptOverrides !== undefined ||
      (invocation.promptMode !== undefined && invocation.promptMode !== 'tui') ||
      explicitConfig !== undefined ||
      Boolean(invocation.configPath);
    const smartPtcSuppress = (() => {
      if (
        invocation.ptc !== undefined ||
        invocation.reviewRequest ||
        invocation.sessionId ||
        invocation.continueSession ||
        !invocation.model
      ) {
        return false;
      }
      try {
        const cfg = explicitConfig ?? getConfig();
        if (cfg.explicitPtc !== undefined) return false;
        const slash = invocation.model.indexOf('/');
        if (slash < 1) return false;
        const providerId = invocation.model.slice(0, slash);
        const modelId = invocation.model.slice(slash + 1).split('#')[0] ?? '';
        return shouldSuppressDefaultPtcForModel({
          providerId,
          modelId,
          effort: invocation.effort,
          smartPtcDefault: cfg.modes?.smartPtcDefault,
        });
      } catch {
        return false;
      }
    })();
    const effectivePtcLaunchOverride =
      invocation.ptc !== undefined ? invocation.ptc : smartPtcSuppress ? false : undefined;
    const runtime = await createRuntime(
      {
        dataDir,
        workspaceDir: invocation.workspaceDir,
        version,
        ...(invocation.configPath ? { configPath: invocation.configPath } : {}),
        surface: 'headless',
        // `mcode exec review` keeps the build default; `mini` and smart-suppressed models default to direct tools unless `--ptc` (or a PTC-enabled mode like `fast`) is active.
        ...(invocation.reviewRequest ||
        (invocation.contextMode === 'mini' && effectivePtcLaunchOverride !== true) ||
        smartPtcSuppress
          ? {}
          : { ptcDefaultOn: true }),
        ...(effectivePtcLaunchOverride !== undefined
          ? { ptcLaunchOverride: effectivePtcLaunchOverride }
          : {}),
        promptMode: invocation.promptMode ?? 'tui',
        ...(invocation.systemPromptOverrides
          ? { systemPromptOverrides: invocation.systemPromptOverrides }
          : {}),
        permissionMode: runtimePermissionMode(invocation.permission),
        ...(invocation.contextMode ? { contextMode: invocation.contextMode } : {}),
        ...(invocation.contextStrategy ? { contextStrategy: invocation.contextStrategy } : {}),
        ...(invocation.stages ? { stages: invocation.stages } : {}),
        ...(invocation.contextStrategyPayload
          ? { contextStrategyPayload: invocation.contextStrategyPayload }
          : {}),
        ...(commandOptions.lane ? { lane: commandOptions.lane } : {}),
        ...(commandOptions.profile ? { profile: commandOptions.profile } : {}),
        ...(hostInProcess ? { noDaemon: true } : {}),
      },
      explicitConfig
        ? {
            getConfig: () => explicitConfig,
            configSource: 'explicit',
          }
        : {},
    );
    const effectiveServerMode = hostInProcess ? 'off' : resolveTuiServerMode();
    processRef.exitCode = await runExec(
      {
        prompt: invocation.prompt,
        workspaceDir: invocation.workspaceDir,
        version,
        attachments: invocation.attachments,
        format: invocation.format,
        ...(invocation.model ? { model: invocation.model } : {}),
        ...(invocation.effort ? { effort: invocation.effort } : {}),
        ...(invocation.contextLimit !== undefined ? { contextLimit: invocation.contextLimit } : {}),
        ...(invocation.advisor ? { advisor: invocation.advisor } : {}),
        ...(invocation.contextStrategyPayload
          ? { contextStrategy: invocation.contextStrategyPayload }
          : {}),
        ...(invocation.sessionId ? { sessionId: invocation.sessionId } : {}),
        continueSession: invocation.continueSession,
        permission: invocation.permission,
        ...(invocation.diagnosticsDir ? { diagnosticsDir: invocation.diagnosticsDir } : {}),
        ...(invocation.timeoutMs !== undefined ? { timeoutMs: invocation.timeoutMs } : {}),
        ...(invocation.maxSteps !== undefined ? { maxSteps: invocation.maxSteps } : {}),
        ...(invocation.outputSchema === undefined ? {} : { outputSchema: invocation.outputSchema }),
        ...(invocation.outputLastMessagePath === undefined
          ? {}
          : { outputLastMessagePath: invocation.outputLastMessagePath }),
        ...(invocation.reviewRequest ? { reviewRequest: invocation.reviewRequest } : {}),
        // §5.4 №20: only the process HOSTING the runtime owes the wake. In
        // daemon mode the mcoded daemon outlives this thin client and performs
        // the completion notice itself.
        ownsBackgroundWake: effectiveServerMode === 'off',
      },
      {
        runtime: runtime.adapter,
        signal: invocationController.signal,
        shutdown: () => shutdownRuntime(runtime),
      },
    );
  } catch (error) {
    const normalized =
      error instanceof TuiExecError
        ? error
        : new TuiExecError('runtime', error instanceof Error ? error.message : String(error), {
            cause: error,
          });
    writeError(`ncode exec failed: ${formatTuiExecFailure(normalized)}\n`);
    processRef.exitCode = exitCodeForExecError(normalized);
  } finally {
    processRef.off('SIGINT', cancelInvocation);
    processRef.off('SIGTERM', cancelInvocation);
    processRef.off('SIGHUP', cancelInvocation);
  }
}

interface TuiStdinStream {
  [Symbol.asyncIterator](): AsyncIterator<Buffer | string>;
}

export async function readTuiStdinToEnd(
  signal: AbortSignal,
  stream: TuiStdinStream = process.stdin,
): Promise<string> {
  const chunks: Buffer[] = [];
  const iterator = stream[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await readNextStdinChunk(iterator, signal);
      if (next.done) break;
      chunks.push(Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value));
    }
  } finally {
    await iterator.return?.();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function readNextStdinChunk(
  iterator: AsyncIterator<Buffer | string>,
  signal: AbortSignal,
): Promise<IteratorResult<Buffer | string>> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      reject(new TuiExecError('cancelled', 'stdin input was cancelled.'));
    };
    if (signal.aborted) {
      cancel();
      return;
    }
    signal.addEventListener('abort', cancel, { once: true });
    void iterator.next().then(
      (next) => {
        signal.removeEventListener('abort', cancel);
        resolve(next);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', cancel);
        reject(error);
      },
    );
  });
}

/**
 * Headless runs have no window or transcript; stderr is the only place to say
 * that the profile config.yaml was partly or wholly replaced by defaults.
 * Advisory: failing to read or print it never fails the run.
 */
async function noticeProfileConfigIssues(
  readConfigIssues: NonNullable<RunTuiExecCommandDependencies['readConfigIssues']>,
  writeError: (value: string) => void,
): Promise<void> {
  try {
    const loaded = await readConfigIssues();
    const notice = formatConfigIssueNotice(loaded.issues, loaded.configPath ?? 'config.yaml');
    if (!notice) return;
    writeError(`${notice}\n`);
  } catch {
    // Advisory only.
  }
}
