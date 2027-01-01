import { Console } from 'node:console';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

import {
  acknowledgeConfigIssues,
  formatConfigIssueNotice,
  getConfig,
  inspectConfigIssues,
  NO_BUILTIN_TOOLS_ENV,
  noBuiltinToolsFromEnv,
  resetConfig,
  resolveBetaFeature,
  SESSION_MCP_ONLY_ENV,
  sessionMcpOnlyFromEnv,
  type MavisRegion,
} from '@mavis/config';

import type { SessionContextStrategyPayload } from '@mavis/protocol/local';
import type { TuiAcpRuntime } from '../acp/runtime.js';
import { takeAcpAuthApiKeyFromEnvironment } from '../acp/agent.js';
import { serveTuiAcpStdio } from '../acp/stdio.js';
import { resolveMcodeAuthEnvironment } from '../auth/environment.js';
import { writeTuiRegionPreference } from '../auth/region-preference.js';
import { loadTuiRuntimeConfig, resolveTuiRuntimeConfigPath } from '../headless/config.js';
import {
  hasLiveMismatchedDaemonManifest,
  prepareTuiDataDir,
  resolveActiveTuiProfile,
} from '../runtime/data-dir.js';
import { createDeferredTuiRuntime } from '../runtime/deferred.js';
import type { AcpLaunchOverrides } from './program.js';
import type { SystemPromptOverrides } from './system-prompt-options.js';
import type {
  CreatedTuiRuntime,
  createTuiRuntime,
  shutdownTuiRuntime,
} from '../runtime/lifecycle.js';

type TuiTerminationSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

interface TuiAcpProcess {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
  once(signal: TuiTerminationSignal, listener: () => void): unknown;
  off(signal: TuiTerminationSignal, listener: () => void): unknown;
  exit(code?: number): void;
}

export interface RunTuiAcpCommandDependencies {
  readonly processRef?: TuiAcpProcess;
  readonly workspaceDir?: () => string;
  readonly prepareDataDir?: typeof prepareTuiDataDir;
  readonly inspectConfigIssues?: typeof inspectConfigIssues;
  readonly resetConfig?: typeof resetConfig;
  readonly writeRegionPreference?: typeof writeTuiRegionPreference;
  readonly resolveConfigPath?: typeof resolveTuiRuntimeConfigPath;
  readonly loadConfig?: typeof loadTuiRuntimeConfig;
  readonly createRuntime?: typeof createTuiRuntime;
  readonly shutdownRuntime?: typeof shutdownTuiRuntime;
  readonly serve?: typeof serveTuiAcpStdio;
  readonly stopMismatchedDaemon?: (options: {
    readonly targetRegion: MavisRegion;
    readonly profile?: string;
    readonly dataDir?: string;
  }) => Promise<unknown>;
  readonly loadRuntimeLifecycle?: () => Promise<{
    createTuiRuntime: typeof createTuiRuntime;
    shutdownTuiRuntime: typeof shutdownTuiRuntime;
  }>;
}

interface ResolvedRuntimeLifecycle {
  readonly createTuiRuntime: typeof createTuiRuntime;
  readonly shutdownTuiRuntime: typeof shutdownTuiRuntime;
}

export async function runTuiAcpCommand(
  version: string,
  dependencies: RunTuiAcpCommandDependencies = {},
  lane?: string,
  systemPromptOverrides?: SystemPromptOverrides,
  ptc?: boolean,
  profile?: string,
  noDaemon?: boolean,
  noBuiltinTools?: boolean,
  sessionMcpOnly?: boolean,
  contextStrategyPayload?: SessionContextStrategyPayload,
  acpLaunchOverrides?: AcpLaunchOverrides,
): Promise<void> {
  const processRef = dependencies.processRef ?? process;
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error('ACP process is stopping.'));
  const restoreConsole = redirectConsoleOutputToStderr(processRef.stderr);
  let runtime: CreatedTuiRuntime | undefined;
  let activeAdapter: TuiAcpRuntime | undefined;
  let shutdownRuntime = dependencies.shutdownRuntime;
  let pendingRegionSwitch: Promise<unknown> = Promise.resolve();
  let serveSettled = false;
  processRef.once('SIGINT', cancel);
  processRef.once('SIGTERM', cancel);
  processRef.once('SIGHUP', cancel);
  try {
    // Taken before the embedded Runtime exists, which spawns model Bash commands with this process
    // environment: a client may pass the key at every start even when it never calls authenticate.
    const authApiKey = takeAcpAuthApiKeyFromEnvironment();
    const activeProfile = resolveActiveTuiProfile(profile, process.env);
    const workspaceDir = (dependencies.workspaceDir ?? (() => process.cwd()))();
    const resolveConfigPath = dependencies.resolveConfigPath ?? resolveTuiRuntimeConfigPath;
    const loadConfig = dependencies.loadConfig ?? loadTuiRuntimeConfig;
    const configPath =
      acpLaunchOverrides?.configPath === undefined
        ? undefined
        : await resolveConfigPath(acpLaunchOverrides.configPath, workspaceDir);
    const dataDir = await (dependencies.prepareDataDir
      ? dependencies.prepareDataDir()
      : prepareTuiDataDir(activeProfile !== undefined ? { profile: activeProfile } : {}));
    let explicitConfig = configPath ? await loadConfig(configPath, { dataDir }) : undefined;
    let minimaxApiAuthOverlay:
      | {
          readonly apiKey?: string;
          readonly modelSource?: 'token_plan' | 'minimax_api_key';
        }
      | undefined;
    const readExplicitRuntimeConfig = () => {
      if (!explicitConfig) {
        throw new Error('Explicit ACP Runtime config is unavailable.');
      }
      if (!minimaxApiAuthOverlay) return explicitConfig;
      return {
        ...explicitConfig,
        ...(minimaxApiAuthOverlay.apiKey !== undefined
          ? {
              minimax_api: {
                ...explicitConfig.minimax_api,
                apiKey: minimaxApiAuthOverlay.apiKey,
              },
            }
          : {}),
        ...(minimaxApiAuthOverlay.modelSource !== undefined
          ? { minimaxModelSource: minimaxApiAuthOverlay.modelSource }
          : {}),
      };
    };
    const withExplicitConfigAuthOverlay = (adapter: TuiAcpRuntime): TuiAcpRuntime => {
      if (!configPath) return adapter;
      return new Proxy(adapter, {
        get(target, property, receiver) {
          if (property === 'upsertMiniMaxApiKey') {
            return async (input: { readonly apiKey: string; readonly saveAndUse?: boolean }) => {
              await target.upsertMiniMaxApiKey(input);
              minimaxApiAuthOverlay = {
                apiKey: input.apiKey.trim(),
                modelSource:
                  input.saveAndUse === true
                    ? 'minimax_api_key'
                    : minimaxApiAuthOverlay?.modelSource,
              };
            };
          }
          if (property === 'setMiniMaxModelSource') {
            return async (source: 'token_plan' | 'minimax_api_key') => {
              const applied = await target.setMiniMaxModelSource(source);
              minimaxApiAuthOverlay = {
                ...minimaxApiAuthOverlay,
                modelSource: applied,
              };
              return applied;
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    if (!configPath) {
      // stdout is the protocol channel, so the notice goes to stderr. It is
      // advisory: reading it must never stop the adapter.
      try {
        const defaultConfigPath = path.join(dataDir, 'config.yaml');
        const issues = (dependencies.inspectConfigIssues ?? inspectConfigIssues)(
          defaultConfigPath,
          dataDir,
        );
        const notice = formatConfigIssueNotice(issues, defaultConfigPath);
        if (notice) {
          processRef.stderr.write(`${notice}\n`);
          acknowledgeConfigIssues(defaultConfigPath, issues);
        }
      } catch {
        // Ignore a failing reader or writer.
      }
    }
    if (noBuiltinTools) {
      // The runtime reads the mode from the environment (NCODE_NO_BUILTIN_TOOLS / NO_BUILTIN_TOOLS_ENV),
      // so the flag's whole job is to publish it before the runtime exists.
      process.env.NCODE_NO_BUILTIN_TOOLS = '1';
      process.env[NO_BUILTIN_TOOLS_ENV] = '1';
    }
    if (sessionMcpOnly) {
      // Same arrangement for the harness MCP scope (NCODE_SESSION_MCP_ONLY / SESSION_MCP_ONLY_ENV).
      process.env.NCODE_SESSION_MCP_ONLY = '1';
      process.env[SESSION_MCP_ONLY_ENV] = '1';
    }
    // The environment counts too: an env-only invocation must stay in this
    // process, because a shared daemon started without the variable would not
    // honor the request.
    const externalToolsOnly =
      noBuiltinTools === true ||
      sessionMcpOnly === true ||
      noBuiltinToolsFromEnv(process.env) ||
      sessionMcpOnlyFromEnv(process.env);
    const contextMode = acpLaunchOverrides?.prompt;
    const defaultModelOverride =
      acpLaunchOverrides?.defaultModel !== undefined
        ? {
            model: acpLaunchOverrides.defaultModel,
            ...(acpLaunchOverrides.defaultEffort !== undefined
              ? { effort: acpLaunchOverrides.defaultEffort }
              : {}),
            ...(acpLaunchOverrides.defaultContextLimit !== undefined
              ? { contextLimit: acpLaunchOverrides.defaultContextLimit }
              : {}),
          }
        : undefined;
    const hostInProcess =
      noDaemon === true ||
      externalToolsOnly ||
      systemPromptOverrides !== undefined ||
      configPath !== undefined ||
      (contextMode !== undefined && contextMode !== 'full') ||
      defaultModelOverride !== undefined;
    const runtimeOptions = {
      dataDir,
      workspaceDir,
      version,
      ...(configPath ? { configPath } : {}),
      surface: 'acp' as const,
      ...(contextMode === 'mini' && ptc !== true ? {} : { ptcDefaultOn: true }),
      ...(ptc !== undefined ? { ptcLaunchOverride: ptc } : {}),
      ...(acpLaunchOverrides?.minimaxServices !== undefined
        ? { minimaxServicesOverride: acpLaunchOverrides.minimaxServices }
        : {}),
      // ACP clients choose a mode per process; it must not change Desktop or other
      // Runtimes that share this profile's config.yaml.
      permissionModeScope: 'process' as const,
      ...(lane ? { lane } : {}),
      ...(profile ? { profile } : {}),
      ...(hostInProcess ? { noDaemon: true } : {}),
      ...(contextMode ? { contextMode } : {}),
      ...(defaultModelOverride ? { defaultModelOverride } : {}),
      ...(contextStrategyPayload ? { contextStrategyPayload } : {}),
      ...(systemPromptOverrides ? { systemPromptOverrides } : {}),
    };
    const createConfiguredRuntime = (lifecycle: ResolvedRuntimeLifecycle) =>
      explicitConfig
        ? lifecycle.createTuiRuntime(runtimeOptions, {
            getConfig: readExplicitRuntimeConfig,
            configSource: 'explicit',
          })
        : lifecycle.createTuiRuntime(runtimeOptions);

    let loadedLifecycle: ResolvedRuntimeLifecycle | undefined =
      dependencies.createRuntime && dependencies.shutdownRuntime
        ? {
            createTuiRuntime: dependencies.createRuntime,
            shutdownTuiRuntime: dependencies.shutdownRuntime,
          }
        : undefined;
    let lifecyclePromise: Promise<ResolvedRuntimeLifecycle> | undefined;
    const resolveLifecycle = async (): Promise<ResolvedRuntimeLifecycle> => {
      if (loadedLifecycle) return loadedLifecycle;
      lifecyclePromise ??= (
        dependencies.loadRuntimeLifecycle ?? (() => import('../runtime/lifecycle.js'))
      )().then((module) => {
        loadedLifecycle = {
          createTuiRuntime: dependencies.createRuntime ?? module.createTuiRuntime,
          shutdownTuiRuntime: dependencies.shutdownRuntime ?? module.shutdownTuiRuntime,
        };
        shutdownRuntime ??= loadedLifecycle.shutdownTuiRuntime;
        return loadedLifecycle;
      });
      return lifecyclePromise;
    };

    // Start Runtime loading in the background so ACP stdio can answer `initialize` immediately
    // instead of blocking behind chunk imports, auth checks, and SQLite/Runtime initialization.
    const initialAdapterPromise = (async (): Promise<TuiAcpRuntime> => {
      const lifecycle = loadedLifecycle ?? (await resolveLifecycle());
      shutdownRuntime ??= lifecycle.shutdownTuiRuntime;
      if (serveSettled && !dependencies.createRuntime) {
        throw new Error('ACP connection closed before Runtime initialization started.');
      }
      runtime = await createConfiguredRuntime(lifecycle);
      activeAdapter = withExplicitConfigAuthOverlay(runtime.adapter);
      return activeAdapter;
    })();
    void initialAdapterPromise.catch(() => undefined);
    pendingRegionSwitch = initialAdapterPromise.catch(() => undefined);

    const resetRuntimeConfig = dependencies.resetConfig ?? resetConfig;
    const writeRegionPref = dependencies.writeRegionPreference ?? writeTuiRegionPreference;
    // Serialized after initial startup so concurrent authenticate requests cannot stop or start a Runtime twice.
    const switchRegion = (region: MavisRegion): Promise<TuiAcpRuntime> => {
      const next = pendingRegionSwitch.then(async () => {
        if (
          runtime &&
          activeAdapter &&
          (process.env.NCODE_REGION ?? process.env.MAVIS_REGION) === region
        ) {
          return activeAdapter;
        }
        const lifecycle = loadedLifecycle ?? (await resolveLifecycle());
        const stopRuntime = shutdownRuntime ?? lifecycle.shutdownTuiRuntime;
        shutdownRuntime ??= stopRuntime;
        const previousRuntime = runtime;
        // A failed rebuild must not leave the stopped Runtime for a retry or the final shutdown.
        runtime = undefined;
        activeAdapter = undefined;
        if (previousRuntime) await stopRuntime(previousRuntime);
        if (!hostInProcess) {
          const stopOptions = {
            targetRegion: region,
            ...(profile ? { profile } : {}),
            dataDir,
          };
          if (
            dependencies.stopMismatchedDaemon ||
            (!dependencies.createRuntime && hasLiveMismatchedDaemonManifest(stopOptions))
          ) {
            const stopMismatchedDaemon =
              dependencies.stopMismatchedDaemon ??
              (async (opts) => {
                const { stopIdleDaemonIfRegionMismatched } =
                  await import('./run-daemon-command.js');
                return stopIdleDaemonIfRegionMismatched(opts);
              });
            try {
              await stopMismatchedDaemon(stopOptions);
            } catch {
              // If an active daemon refuses shutdown, createTuiRuntime surfaces the mismatch clearly.
            }
          }
        }
        process.env.NCODE_REGION = region;
        process.env.MAVIS_REGION = region;
        // Config caches region-derived defaults such as the managed MiniMax gateway.
        resetRuntimeConfig();
        if (configPath) {
          explicitConfig = await loadConfig(configPath, { dataDir });
        }
        runtime = await createConfiguredRuntime(lifecycle);
        activeAdapter = withExplicitConfigAuthOverlay(runtime.adapter);
        return activeAdapter;
      });
      pendingRegionSwitch = next.catch(() => undefined);
      return next;
    };
    const rememberRegion = (region: MavisRegion): void => {
      try {
        // The record `mcode login --region` writes; the next ACP or CLI start reads it.
        writeRegionPref(dataDir, {
          region,
          buildEnv: resolveMcodeAuthEnvironment().buildEnv,
        });
      } catch (error) {
        // As with `mcode login`, the completed authentication stands; only the next start's
        // region default is lost.
        const message = error instanceof Error ? error.message : String(error);
        processRef.stderr.write(
          `[ncode] Could not remember the account region for the next start: ${message}\n`,
        );
      }
    };

    const deferredRuntime = createDeferredTuiRuntime(initialAdapterPromise, {
      isGoalEnabled: () => {
        try {
          const activeConfig = explicitConfig ?? getConfig();
          return resolveBetaFeature('threadGoal', activeConfig.beta?.threadGoal, {
            internalBuild: process.env.__MAVIS_BUILD_INTERNAL === 'true',
          });
        } catch {
          return false;
        }
      },
    });

    try {
      await (dependencies.serve ?? serveTuiAcpStdio)({
        runtime: deferredRuntime,
        version,
        input: processRef.stdin,
        output: processRef.stdout,
        signal: controller.signal,
        switchRegion,
        rememberRegion,
        ...(authApiKey ? { authApiKey } : {}),
        ...(activeProfile !== undefined ? { profile: activeProfile } : {}),
        ...(contextStrategyPayload ? { defaultContextStrategy: contextStrategyPayload } : {}),
      });
    } finally {
      serveSettled = true;
    }
  } catch (startupError) {
    // Startup failures (daemon env mismatch, dead daemon, auth) used to die
    // as an unhandled rejection: the ACP client that had ALREADY sent its
    // initialize saw silence until its own timeout. Answer that pending
    // initialize with a JSON-RPC error so integrators get the honest cause
    // immediately, then exit non-zero. The exit is explicit: the failed boot
    // leaves open handles (the remote client) that would otherwise keep this
    // process alive as a silent zombie.
    await replyStartupFailureToInitialize(processRef, startupError);
    processRef.exit(1);
  } finally {
    processRef.off('SIGINT', cancel);
    processRef.off('SIGTERM', cancel);
    processRef.off('SIGHUP', cancel);
    try {
      // The connection can close while startup or authenticate is still building the Runtime.
      await pendingRegionSwitch;
      if (runtime && shutdownRuntime) await shutdownRuntime(runtime);
    } finally {
      restoreConsole();
    }
  }
}

function redirectConsoleOutputToStderr(stderr: Writable): () => void {
  const original = globalThis.console;
  globalThis.console = new Console({ stdout: stderr, stderr });
  return () => {
    globalThis.console = original;
  };
}

/**
 * Best-effort answer to the initialize frame a client sent while the runtime
 * was still booting. Bounded (2 s): a client that never sent it (or already
 * gave up) just sees the process exit non-zero with the stderr cause.
 */
async function replyStartupFailureToInitialize(
  processRef: {
    stdin: Readable;
    stdout: Writable;
    exitCode?: number | string | null;
  },
  startupError: unknown,
): Promise<void> {
  const cause = startupError instanceof Error ? startupError.message : String(startupError);
  try {
    // process.stdin is paused until something reads it: resume explicitly or
    // the 'data' event never fires and the bounded wait always times out.
    processRef.stdin.resume();
    const line = await new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), 2_000);
      processRef.stdin.once('data', (chunk: string) => {
        clearTimeout(timer);
        resolve(chunk.split('\n')[0] ?? undefined);
      });
      processRef.stdin.once('end', () => {
        clearTimeout(timer);
        resolve(undefined);
      });
      processRef.stdin.once('close', () => {
        clearTimeout(timer);
        resolve(undefined);
      });
    });
    if (line === undefined) return;
    const request = JSON.parse(line) as { id?: unknown; method?: unknown };
    if (request.id === undefined || request.method !== 'initialize') return;
    processRef.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: -32000,
          message: `MCODE ACP startup failed: ${cause}`,
        },
      })}\n`,
    );
  } catch {
    // The reply is best-effort; the stderr cause and the non-zero exit remain.
  }
}
