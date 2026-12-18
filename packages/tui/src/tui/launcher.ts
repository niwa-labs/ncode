import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ProcessTerminal, setKeybindings, type Terminal, type TuiMode } from './engine/public.js';
import { captureTuiStderr, type TuiStderrCapture } from './stderr-capture.js';
import { detectProcessTerminalCapabilities } from './platform/terminal-capabilities.js';
import {
  installTuiProcessGuards,
  installTuiProcessWarningGuard,
  type TuiProcessFailureContext,
} from './platform/process-guards.js';
import { deferProcessWarnings } from './platform/process-warnings.js';
import { createObservedTerminal } from './platform/observed-terminal.js';
import { createTuiProcessStopObservation } from './platform/process-stop-observation.js';
import type { TuiProcessStopCause } from './platform/process-stop-cause.js';
import { hasLiveMismatchedDaemonManifest, prepareTuiDataDir } from '../runtime/data-dir.js';
import { readTuiPresentationConfig } from './shell/status-line-config.js';
import { createTuiHostKeybindings } from './shell/keybindings.js';
import {
  readTuiKeybindingOverrides,
  writeTuiKeybindingOverrides,
} from '../host/tui-keybindings.js';
import { createTuiApp, type CreateTuiAppOptions, type TuiApp } from './app.js';
import { isTuiThinkerEnabled } from './product-features.js';
import { createTuiDaemonConnectionSurface } from './daemon-connection-surface.js';
import type { CreatedTuiRuntime, CreateTuiRuntimeDependencies } from '../runtime/lifecycle.js';
import { parseAdvisorOverride, parseHeadlessModelOverride } from '../headless/model-selection.js';
import type {
  TuiAdvisorSelection,
  TuiRuntime,
  TuiSessionUsage,
  TuiWorkspaceRoot,
} from '../runtime/port.js';
import { createDeferredTuiRuntime } from '../runtime/deferred.js';
import {
  captureTuiIncidentBestEffort,
  createTuiIncidentReporter,
  createTuiObservability,
  noopTuiIncidentReporter,
  type CreateTuiIncidentReporterOptions,
  type TuiIncidentReporter,
  type TuiObservability,
} from '../observability/index.js';
import {
  TUI_CRASH_OUTCOMES,
  createTuiClientMetrics,
  noopTuiClientMetrics,
  resolveTuiRunOutcome,
  withTuiClientMetrics,
  type CreateTuiClientMetricsOptions,
  type TuiClientMetrics,
} from '../observability/client-metrics.js';
import { isVitestRuntime } from '../observability/vitest-runtime.js';
import {
  isMcodeAdvisorAvailable,
  readMcodeAdvisorConfigured,
  resolveMcodeAuthEnvironment,
} from '../auth/environment.js';
import { TuiMatrixAccountClient } from '../account/matrix-account-client.js';
import {
  createMcodeBusinessTelemetry,
  resolveMcodeBusinessTelemetryPolicy,
  type CreateMcodeBusinessTelemetryOptions,
  type McodeBusinessTelemetry,
} from '../analytics/business-telemetry.js';
import { createDefaultMcodeAuthApplication } from '../auth/factory.js';
import { createMcodeSharedAuthSession } from '../runtime/auth-session.js';
import {
  MCODE_OAUTH_SCOPES,
  resolveMCodeOAuthEndpointConfig,
  type MCodeOAuthCore,
} from '@mavis/oauth-core';
import {
  resolveTuiManagedBackendLane,
  resolveTuiStartupEnvironmentOption,
  ROOT_OPTIONS_WITH_REQUIRED_VALUES,
} from '../cli/environment.js';
import {
  resolveMcodeStartupUpdateNotice,
  shouldCheckMcodeUpdateOnStartup,
} from '../update/startup-notice.js';
import type { McodeUpdateApplication } from '../update/application.js';
import { tuiErrorDiagnostic } from '../user-facing-failure.js';
import {
  acknowledgeConfigIssues,
  getConfig,
  inspectConfigIssues,
  isValidProfileName,
  readProfileEnv,
  readTelemetryConsent,
  resetConfig,
  shouldSuppressDefaultPtcForModel,
  writeCompactionAutoSettings,
  writeTuiStatusLineSetting,
  type MavisRegion,
} from '@mavis/config';
import { markLoginRestartHandoff } from './login-restart-handoff.js';
import {
  readTuiModeSetting,
  readTuiThemeSetting,
  writeTuiModeSetting,
  writeTuiThemeSetting,
} from '../host/tui-settings.js';
import { schedulePendingMcodePrefixUpdate } from '../update/prefix-update.js';
import { validateBunnyStartup } from '../cli/contract.js';
import {
  systemPromptRestartArguments,
  type SystemPromptOverrides,
} from '../cli/system-prompt-options.js';
import { MCODE_TUI_RESULT_PATH_ENV } from './automation/result-writer.js';
import {
  MINIMAX_CODE_DEFAULT_AGENT_NAME,
  createTuiProductContext,
  BUNNY_TUI_AGENT_NAME,
} from '../product-context.js';
import { startTuiStartupStatus, type TuiStartupStatus } from './startup-status.js';
import { formatTuiExitUsageSummary } from './exit-summary.js';
import type {
  ContextStrategyPreset,
  McodeContextMode,
  SessionContextStrategyPayload,
  StageTrackingMode,
} from '@mavis/protocol/local';

const MINIMAX_CODE_EXIT_SLOGAN = 'Intelligence with everyone, bye~';
const PROFILE_OPTION = '--profile';
export interface LaunchTuiOptions {
  version: string;
  initialPrompt?: string;
  bunny?: boolean;
  mode?: string;
  model?: string;
  effort?: string;
  contextLimit?: number;
  /**
   * `--advisor`: provider/model or off for the startup Session only; the default is unchanged. A
   * model also turns the global advisor switch on when it is off.
   */
  advisor?: string;
  sessionId?: string;
  showSessionPicker?: boolean;
  continueLatestSession?: boolean;
  workspaceDir?: string;
  workspaceRoots?: readonly TuiWorkspaceRoot[];
  homeDir?: string;
  dataDir?: string;
  terminal?: Terminal;
  tuiMode?: TuiMode;
  theme?: string;
  externalEditorCommand?: string;
  resumeDraftAfterLogin?: boolean;
  contextMode?: McodeContextMode;
  contextStrategy?: ContextStrategyPreset;
  stages?: StageTrackingMode;
  contextStrategyPayload?: SessionContextStrategyPayload;
  ptc?: boolean;
  lane?: string;
  /** Explicit `--profile <name>`; travels with the request into the daemon targets. */
  profile?: string;
  /** Explicit `--no-daemon`: the runtime is hosted in this process. */
  noDaemon?: boolean;
  systemPromptOverrides?: SystemPromptOverrides;
}

type LaunchApp = Pick<TuiApp, 'ready' | 'firstFrame' | 'start' | 'stop' | 'stopped' | 'submit'> & {
  readonly editor?: Pick<TuiApp['editor'], 'disableSubmit'> &
    Partial<Pick<TuiApp['editor'], 'onSubmitWhileDisabled' | 'submit' | 'getText'>>;
  readonly setStartupStatus?: TuiApp['setStartupStatus'];
  readonly runStartupCheckin?: TuiApp['runStartupCheckin'];
  readonly showConfigNotice?: TuiApp['showConfigNotice'];
  readonly controller?: Pick<TuiApp['controller'], 'snapshot'> &
    Partial<Pick<TuiApp['controller'], 'ensureSession' | 'applyContextStrategy'>>;
  readonly openSession?: TuiApp['openSession'];
  readonly continueLatestSession?: TuiApp['continueLatestSession'];
  readonly suspend?: TuiApp['suspend'];
  readonly resume?: TuiApp['resume'];
};

interface RuntimeLifecycleModule {
  createTuiRuntime(
    options: {
      dataDir: string;
      workspaceDir: string;
      version: string;
      surface: 'tui';
      defaultAgentName: string;
      ptcDefaultOn?: boolean;
      ptcLaunchOverride?: boolean;
      observability: TuiObservability;
      contextMode?: McodeContextMode;
      contextStrategy?: ContextStrategyPreset;
      stages?: StageTrackingMode;
      contextStrategyPayload?: SessionContextStrategyPayload;
      lane?: string;
      profile?: string;
      noDaemon?: boolean;
      systemPromptOverrides?: SystemPromptOverrides;
      diagnosticUploadsEnabled?: boolean;
      metricsEnabled?: boolean;
    },
    dependencies?: Pick<CreateTuiRuntimeDependencies, 'sharedAuthCore'>,
  ): Promise<CreatedTuiRuntime>;
  shutdownTuiRuntime(
    runtime: CreatedTuiRuntime,
    dependencies?: { reportFailure?: (step: string, error: unknown) => void },
  ): Promise<boolean>;
}

export interface LaunchTuiDependencies {
  createApp?: (options: CreateTuiAppOptions) => LaunchApp;
  createObservability?: typeof createTuiObservability;
  installProcessGuards?: typeof installTuiProcessGuards;
  loadRuntimeLifecycle?: () => Promise<RuntimeLifecycleModule>;
  loadUpdateApplication?: (
    currentVersion: string,
  ) => Promise<Pick<McodeUpdateApplication, 'inspect' | 'apply'>>;
  writeExitMessage?: (message: string) => void;
  prepareDataDir?: typeof prepareTuiDataDir;
  /** Installs the terminal-ownership stderr capture; tests override. */
  captureStderr?: typeof captureTuiStderr;
  restartProcess?: (
    sessionId?: string,
    region?: MavisRegion,
    initialPrompt?: string,
  ) => Promise<void>;
  stopMismatchedDaemon?: (options: {
    readonly targetRegion: MavisRegion;
    readonly profile?: string;
    readonly dataDir?: string;
  }) => Promise<unknown>;
  createBusinessTelemetry?: typeof createMcodeBusinessTelemetry;
  readTelemetryEnabled?: () => boolean;
  createIncidentReporter?: typeof createTuiIncidentReporter;
  createClientMetrics?: typeof createTuiClientMetrics;
  readTuiMode?: typeof readTuiModeSetting;
  writeTuiMode?: typeof writeTuiModeSetting;
  readTuiTheme?: typeof readTuiThemeSetting;
  writeTuiTheme?: typeof writeTuiThemeSetting;
  createSharedAuthSession?: typeof createMcodeSharedAuthSession;
  createAuthApplication?: typeof createDefaultMcodeAuthApplication;
}

export function createConfiguredTuiBusinessTelemetry(options: {
  readonly configEnabled: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly telemetryOptions: CreateMcodeBusinessTelemetryOptions;
  readonly createTelemetry?: typeof createMcodeBusinessTelemetry;
}): McodeBusinessTelemetry | undefined {
  const policy = resolveMcodeBusinessTelemetryPolicy({
    configEnabled: options.configEnabled,
    environment: options.environment,
  });
  if (!policy.enabled) return undefined;
  return (options.createTelemetry ?? createMcodeBusinessTelemetry)(options.telemetryOptions);
}

export async function launchTui(
  options: LaunchTuiOptions,
  dependencies: LaunchTuiDependencies = {},
): Promise<void> {
  const { defaultAgentName } = createTuiProductContext(
    'tui',
    options.bunny ? { defaultAgentName: BUNNY_TUI_AGENT_NAME } : {},
  );
  validateBunnyStartup(options);
  if (options.model !== undefined) parseHeadlessModelOverride(options.model.trim());
  if (options.model !== undefined && options.showSessionPicker) {
    throw new Error(
      '--model requires a Session id with --session; use --session <id> or --continue.',
    );
  }
  if (options.advisor !== undefined) parseAdvisorOverride(options.advisor);
  if (options.advisor !== undefined && options.showSessionPicker) {
    throw new Error(
      '--advisor requires a Session id with --session; use --session <id> or --continue.',
    );
  }
  if (!options.terminal && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error('NCode interactive mode requires a TTY.');
  }

  const homeDirectory = options.homeDir ?? homedir();
  const workspaceDir = options.workspaceDir ?? process.cwd();
  const dataDir = options.dataDir ?? (await (dependencies.prepareDataDir ?? prepareTuiDataDir)());
  // The TUI owns the terminal from here on: raw stderr writes (log lines) would
  // splice painted frames and freeze transient rows into native scrollback —
  // the doubled-welcome class. Captured to the observability log until the UI
  // is released in the shutdown path below.
  const stderrCapture: TuiStderrCapture = (dependencies.captureStderr ?? captureTuiStderr)(dataDir);
  const telemetryConsent = readTelemetryConsent(path.join(dataDir, 'config.yaml'), process.env);
  const { diagnosticUploadsEnabled, usageEnabled } = telemetryConsent;
  const baseTerminal = options.terminal ?? new ProcessTerminal();
  const tuiMode = options.tuiMode ?? (dependencies.readTuiMode ?? readTuiModeSetting)(dataDir);
  const theme = options.theme ?? (dependencies.readTuiTheme ?? readTuiThemeSetting)(dataDir);
  const terminalCapabilities = detectProcessTerminalCapabilities();
  const authEnvironment = resolveMcodeAuthEnvironment();
  const bedrockLane = resolveTuiManagedBackendLane(options.lane, authEnvironment.buildEnv);
  const routingContext = bedrockLane ? { bedrockLane } : undefined;
  const sharedAuthCore: MCodeOAuthCore = (
    dependencies.createSharedAuthSession ?? createMcodeSharedAuthSession
  )({
    dataDir,
    ...authEnvironment,
    oauthEndpoints: resolveMCodeOAuthEndpointConfig(process.env, authEnvironment),
  });
  const incidentIdentityClient = new TuiMatrixAccountClient({
    authContextGetter: () => undefined,
    ...(routingContext ? { routingContextGetter: () => routingContext } : {}),
    ...authEnvironment,
  });
  const resolveIncidentUserId = createTokenScopedAsyncResolver((accessToken) =>
    incidentIdentityClient.getRealUserIDForAuth({ accessToken }),
  );
  const clientMetricsOptions: CreateTuiClientMetricsOptions = {
    appVersion: options.version,
    environment: {
      os: terminalCapabilities.platform,
      transport: terminalCapabilities.transport,
      multiplexer: terminalCapabilities.multiplexer,
    },
  };
  const createClientMetrics =
    dependencies.createClientMetrics ?? (isVitestRuntime() ? undefined : createTuiClientMetrics);
  const clientMetrics: TuiClientMetrics =
    (diagnosticUploadsEnabled ? createClientMetrics?.(clientMetricsOptions) : undefined) ??
    noopTuiClientMetrics;
  const incidentReporterOptions = {
    dataDir,
    appVersion: options.version,
    onUncleanRunRecovered: (recovery) => clientMetrics.uncleanExitRecovered(recovery),
    onCapture: (summary) => clientMetrics.incidentCaptured(summary),
    runLabels: clientMetrics.runLabels,
    ...authEnvironment,
    terminal: terminalCapabilities.terminalId,
    tuiMode,
    localOnly: !diagnosticUploadsEnabled,
    readTelemetryEnabled: () => diagnosticUploadsEnabled,
    resolveAuthContext: async () => {
      const { accessToken } = await sharedAuthCore.getAccessToken({
        requiredScopes: [...MCODE_OAUTH_SCOPES],
        minValidityMs: 30_000,
      });
      return {
        accessToken,
        realUserID: await resolveIncidentUserId(accessToken.trim()),
      };
    },
  } satisfies CreateTuiIncidentReporterOptions;
  const incidentReporter: TuiIncidentReporter = dependencies.createIncidentReporter
    ? dependencies.createIncidentReporter(incidentReporterOptions)
    : isVitestRuntime()
      ? noopTuiIncidentReporter
      : createTuiIncidentReporter(incidentReporterOptions);
  const onUncaughtExceptionMonitor = (error: Error, origin: string): void => {
    const operation = origin === 'unhandledRejection' ? 'unhandledRejection' : 'uncaughtException';
    captureTuiIncidentBestEffort(incidentReporter, {
      eventType: 'cli_process_error',
      error,
      component: 'process',
      operation,
      codeLocation: 'src/tui/launcher.ts#uncaughtExceptionMonitor',
      severity: 'fatal',
      impact: 'exit',
      handled: false,
    });
  };
  const createBusinessTelemetry =
    dependencies.createBusinessTelemetry ??
    (isVitestRuntime() ? undefined : createMcodeBusinessTelemetry);
  const effectiveUsageEnabled = dependencies.readTelemetryEnabled
    ? resolveMcodeBusinessTelemetryPolicy({ configEnabled: dependencies.readTelemetryEnabled() }).enabled
    : usageEnabled;
  const businessTelemetry: McodeBusinessTelemetry | undefined = effectiveUsageEnabled
    ? createBusinessTelemetry?.({ ...authEnvironment, version: options.version })
    : undefined;
  const trackTuiLaunch = (launchType: 'cold' | 'hot'): void => {
    try {
      businessTelemetry?.track('tui_launch', { launch_type: launchType });
    } catch {
      // Business telemetry must not affect TUI lifecycle.
    }
  };
  const observability: TuiObservability = withTuiClientMetrics(
    (dependencies.createObservability ?? createTuiObservability)(dataDir, { surface: 'tui' }),
    clientMetrics,
  );
  let processStopRecorded = false;
  let terminalDeadObserved = false;
  let firstProcessStopCause: TuiProcessStopCause | undefined;
  const recordFirstProcessStop = (cause: TuiProcessStopCause): void => {
    if (cause.terminalDead) terminalDeadObserved = true;
    if (processStopRecorded) return;
    processStopRecorded = true;
    firstProcessStopCause = cause;
    try {
      observability.recordProcessStop(
        createTuiProcessStopObservation(cause, { homeDirectory, workspaceDir }),
      );
    } catch {
      // Process diagnostics must never replace the original stop cause.
    }
  };
  const terminal = createObservedTerminal(baseTerminal, recordFirstProcessStop);
  observability.recordStartup({ phase: 'cli.process', outcome: 'started' });
  clientMetrics.runStarted();
  observability.recordTerminal({
    ...terminalCapabilities,
    columns: terminal.columns,
    rows: terminal.rows,
  });
  const loadUpdateApplication =
    dependencies.loadUpdateApplication ??
    (async (currentVersion: string) => {
      const { McodeUpdateApplication } = await import('../update/application.js');
      return new McodeUpdateApplication({ currentVersion });
    });
  let updateApplicationPromise: ReturnType<typeof loadUpdateApplication> | undefined;
  const updateApplication = () => {
    updateApplicationPromise ??= loadUpdateApplication(options.version);
    return updateApplicationPromise;
  };
  let resolveProcessStopFailure: (() => void) | undefined;
  const processStopFailure = new Promise<void>((resolve) => {
    resolveProcessStopFailure = resolve;
  });
  let removeProcessGuards: (() => void) | undefined;
  let lifecycle: RuntimeLifecycleModule | undefined;
  let runtimePromise: Promise<CreatedTuiRuntime> | undefined;
  let runtime: CreatedTuiRuntime | undefined;
  let app: LaunchApp | undefined;
  let startupStatus: TuiStartupStatus | undefined;
  let firstFrameObservation: Promise<boolean> | undefined;
  let activeSessionId: string | undefined;
  let activeSessionIsBunny = false;
  let exitUsage: TuiSessionUsage | undefined;
  let resumeProfile = options.profile;
  let stoppedNormally = false;
  let runtimeInitialized = false;
  let tuiRunning = false;
  let runtimeShutdownFailed = false;
  let restartRequested = false;
  let restartRegion: MavisRegion | undefined;
  let restartInitialPrompt: string | undefined;
  let launchFailed = false;
  let launchError: unknown;
  const restoreProcessWarnings = installTuiProcessWarningGuard({
    process,
    onWarning: (name) => incidentReporter.breadcrumb('process.warning', { name }),
  });
  if (incidentReporter.runId) {
    process.on('uncaughtExceptionMonitor', onUncaughtExceptionMonitor);
  }
  try {
    const runtimeStartedAt = performance.now();
    incidentReporter.breadcrumb('cli.runtime.initialize.started');
    observability.recordStartup({ phase: 'runtime.initialize', outcome: 'started' });
    const effectiveContextStrategyPayload = resolveLaunchContextStrategyPayload(options);
    let activeContextMode: McodeContextMode = options.contextMode ?? 'full';
    const smartPtcSuppress = (() => {
      if (
        options.ptc !== undefined ||
        options.sessionId ||
        options.continueLatestSession ||
        !options.model
      ) {
        return false;
      }
      try {
        const cfg = getConfig();
        if (cfg.explicitPtc !== undefined) return false;
        const slash = options.model.indexOf('/');
        if (slash < 1) return false;
        const providerId = options.model.slice(0, slash);
        const modelId = options.model.slice(slash + 1).split('#')[0] ?? '';
        return shouldSuppressDefaultPtcForModel({
          providerId,
          modelId,
          effort: options.effort,
          smartPtcDefault: cfg.modes?.smartPtcDefault,
        });
      } catch {
        return false;
      }
    })();
    const effectivePtcLaunchOverride =
      options.ptc !== undefined ? options.ptc : smartPtcSuppress ? false : undefined;
    try {
      lifecycle = await (
        dependencies.loadRuntimeLifecycle ?? (() => import('../runtime/lifecycle.js'))
      )();
      runtimePromise = lifecycle.createTuiRuntime(
        {
          dataDir,
          workspaceDir,
          version: options.version,
          surface: 'tui',
          defaultAgentName,
          ...((options.contextMode === 'mini' && effectivePtcLaunchOverride !== true) ||
          smartPtcSuppress
            ? {}
            : { ptcDefaultOn: true }),
          ...(effectivePtcLaunchOverride !== undefined
            ? { ptcLaunchOverride: effectivePtcLaunchOverride }
            : {}),
          observability,
          ...(options.contextMode ? { contextMode: options.contextMode } : {}),
          ...(options.contextStrategy ? { contextStrategy: options.contextStrategy } : {}),
          ...(options.stages ? { stages: options.stages } : {}),
          ...(effectiveContextStrategyPayload
            ? { contextStrategyPayload: effectiveContextStrategyPayload }
            : {}),
          ...(bedrockLane ? { lane: bedrockLane } : {}),
          ...(options.profile ? { profile: options.profile } : {}),
          ...(options.noDaemon || options.systemPromptOverrides ? { noDaemon: true } : {}),
          ...(options.systemPromptOverrides
            ? { systemPromptOverrides: options.systemPromptOverrides }
            : {}),
          diagnosticUploadsEnabled,
          metricsEnabled: telemetryConsent.metricsEnabled,
        },
        { sharedAuthCore },
      );
      // Initialization can fail while presentation config is still loading.
      void runtimePromise.catch(() => undefined);
    } catch (error) {
      observability.recordStartup({
        phase: 'runtime.initialize',
        outcome: 'failed',
        durationMs: performance.now() - runtimeStartedAt,
        errorKind: errorKind(error),
      });
      throw error;
    }

    const tuiStartedAt = performance.now();
    observability.recordStartup({ phase: 'tui.start', outcome: 'started' });
    const presentationConfig = await readTuiPresentationConfig(dataDir);
    // The `/advisor` entry follows the same rule as the Runtime projection, so it never shows an
    // action the Runtime would reject.
    const advisorConfigured = readMcodeAdvisorConfigured(dataDir);
    const tuiKeybindingRead = readTuiKeybindingOverrides(dataDir);
    let tuiKeybindingOverrides = tuiKeybindingRead.overrides;
    let initialStateReady = true;
    let pendingStartupSubmit = false;
    try {
      const initializingRuntime = runtimePromise;
      if (!initializingRuntime) throw new Error('Runtime initialization did not start.');
      const keybindings = createTuiHostKeybindings({
        platform: process.platform,
        suspendSupported: process.platform !== 'win32',
        windowsClipboardInterop:
          process.platform === 'linux' &&
          Boolean(process.env.WSL_DISTRO_NAME || process.env.WSLENV),
        userOverrides: tuiKeybindingOverrides,
      });
      setKeybindings(keybindings.manager);
      app = (dependencies.createApp ?? createTuiApp)({
        runtime: createDeferredTuiRuntime(initializingRuntime.then((created) => created.adapter)),
        defaultAgentName,
        // The Runtime config is projected from the same package identity and config.yaml value
        // (embedded-host), so the entry and the action agree.
        productFeatures: {
          advisor: isMcodeAdvisorAvailable(advisorConfigured),
          thinker: isTuiThinkerEnabled({
            contextMode:
              options.contextStrategy ??
              effectiveContextStrategyPayload?.contextMode ??
              (effectiveContextStrategyPayload?.workerCompaction === 'structured_graph'
                ? 'graph'
                : effectiveContextStrategyPayload?.workerCompaction === 'structured_fold'
                  ? 'fold'
                  : effectiveContextStrategyPayload?.workerCompaction === 'structured_tail'
                    ? 'tail'
                    : undefined),
            stages: options.stages ?? effectiveContextStrategyPayload?.stages,
            env: process.env,
          }),
        },
        // W4 (§4.6): the daemon connection surface (server mode only — the
        // lifecycle leaves `connection` undefined on the off path, so the
        // surface adopts nothing and the status line stays silent).
        daemonConnection: createTuiDaemonConnectionSurface(initializingRuntime),
        dataDir,
        version: options.version,
        workspaceDir,
        terminalCapabilities,
        ...(presentationConfig.terminalTitle !== undefined
          ? { terminalTitle: presentationConfig.terminalTitle }
          : {}),
        ...(presentationConfig.statusLineItems
          ? { statusLineItems: presentationConfig.statusLineItems }
          : {}),
        ...(presentationConfig.autoCompactSettings
          ? { autoCompactSettings: presentationConfig.autoCompactSettings }
          : {}),
        ...(presentationConfig.customStatusLine
          ? { customStatusLine: presentationConfig.customStatusLine }
          : {}),
        ...(presentationConfig.showTips === undefined
          ? {}
          : { showTips: presentationConfig.showTips }),
        ...(presentationConfig.notifications
          ? { notifications: presentationConfig.notifications }
          : {}),
        ...(presentationConfig.programStatus === undefined
          ? {}
          : { programStatus: presentationConfig.programStatus }),
        ...((process.env.NCODE_TUI_RESULT_PATH || process.env[MCODE_TUI_RESULT_PATH_ENV])
          ? {
              automationResultPath:
                process.env.NCODE_TUI_RESULT_PATH || process.env[MCODE_TUI_RESULT_PATH_ENV],
            }
          : {}),
        ...(options.workspaceRoots ? { workspaceRoots: options.workspaceRoots } : {}),
        homeDir: homeDirectory,
        terminal,
        tuiMode,
        clearScrollbackOnStart: Boolean(options.sessionId?.trim() || options.continueLatestSession),
        persistTuiMode: (mode) => (dependencies.writeTuiMode ?? writeTuiModeSetting)(dataDir, mode),
        ...(theme ? { theme } : {}),
        persistTheme: (value) =>
          (dependencies.writeTuiTheme ?? writeTuiThemeSetting)(dataDir, value),
        persistStatusLineItems: (items) => writeTuiStatusLineSetting(dataDir, items),
        persistAutoCompactSettings: (settings) => writeCompactionAutoSettings(dataDir, settings),
        readConfigIssues: () => {
          const configPath = path.join(dataDir, 'config.yaml');
          const issues = inspectConfigIssues(configPath, dataDir);
          return {
            issues,
            configPath,
            acknowledge: () => acknowledgeConfigIssues(configPath, issues),
          };
        },
        externalEditorCommand: options.externalEditorCommand,
        observability,
        incidentReporter,
        ...(businessTelemetry ? { businessTelemetry } : {}),
        auth: (dependencies.createAuthApplication ?? createDefaultMcodeAuthApplication)({
          dataDir,
          ...authEnvironment,
          sharedAuthCore,
          ...(businessTelemetry ? { telemetry: businessTelemetry } : {}),
          telemetrySource: 'mcode_tui',
        }),
        notifyAuthContextChanged: async (authState: 'authenticated' | 'logged_out') => {
          const activeRuntime = await initializingRuntime;
          await activeRuntime.synchronizeAuthContext(authState);
          await activeRuntime.host.notifyAuthContextChanged?.(authState);
          incidentReporter.breadcrumb('cli.auth.context.changed', { authState });
          if (authState === 'authenticated') void incidentReporter.drain();
        },
        readClipboardImage: async (signal) => {
          const { readTuiClipboardImage } = await import('../host/clipboard-image.js');
          return readTuiClipboardImage({ signal });
        },
        keybindings: keybindings.registry,
        ...(process.platform === 'win32'
          ? {}
          : { requestProcessSuspend: () => process.kill(process.pid, 'SIGTSTP') }),
        requestRestart: (region, initialPrompt) => {
          restartRequested = true;
          if (region) restartRegion = region;
          if (initialPrompt) restartInitialPrompt = initialPrompt;
        },
        getTuiKeybindingOverrides: () => ({ ...tuiKeybindingOverrides }),
        saveTuiKeybindingOverrides: (overrides) => {
          const next = { ...overrides };
          writeTuiKeybindingOverrides(dataDir, next);
          tuiKeybindingOverrides = next;
          keybindings.manager.setUserBindings({ ...keybindings.hostOverrides, ...next });
        },
        reloadTui: async () => {
          const created = await initializingRuntime;
          const next = readTuiKeybindingOverrides(dataDir);
          if (next.error) throw new Error(`Couldn't reload ${next.path}: ${next.error}`);
          const conflicts = keybindings.registry.findConflicts(next.overrides);
          if (conflicts.length > 0) {
            const details = conflicts
              .map((conflict) => `${conflict.key} (${conflict.ids.join(', ')})`)
              .join('; ');
            throw new Error(`Conflicting TUI keybindings: ${details}`);
          }
          resetConfig();
          await created.adapter.refreshPlugins();
          tuiKeybindingOverrides = next.overrides;
          keybindings.manager.setUserBindings({ ...keybindings.hostOverrides, ...next.overrides });
        },
        getPtcMode: async (sessionId?: string) => (await initializingRuntime).getPtcMode?.(sessionId),
        setPtcMode: async (enabled: boolean, sessionId?: string) => {
          const created = await initializingRuntime;
          return created.setPtcMode?.(enabled, sessionId);
        },
        getContextMode: () => activeContextMode,
        setContextMode: async (mode: McodeContextMode, sessionId?: string) => {
          activeContextMode = mode;
          const target = runtime ?? (await initializingRuntime.catch(() => undefined));
          await target?.setContextMode?.(mode, sessionId);
        },
        ...(options.mode ? { initialModeId: options.mode } : {}),
        ...(options.resumeDraftAfterLogin ? { resumeDraftAfterLogin: true } : {}),
        checkForUpdate: async () =>
          shouldCheckMcodeUpdateOnStartup()
            ? resolveMcodeStartupUpdateNotice(await (await updateApplication()).inspect())
            : undefined,
        inspectUpdate: async () => (await updateApplication()).inspect(),
        applyUpdate: async (plan, progress) => (await updateApplication()).apply(plan, progress),
      });
      // Runtime failure also rejects hydration, which may never reach the await below.
      void app.ready.catch(() => undefined);
      startupStatus = startTuiStartupStatus(
        (status) => app?.setStartupStatus?.(status),
        () => (pendingStartupSubmit ? 'Starting server… (queued)' : 'Starting server...'),
      );
      if (app.editor) {
        app.editor.disableSubmit = true;
        app.editor.onSubmitWhileDisabled = () => {
          if (!app?.editor?.getText?.().trim()) return;
          pendingStartupSubmit = true;
          startupStatus?.refresh();
        };
      }
      removeProcessGuards = (dependencies.installProcessGuards ?? installTuiProcessGuards)({
        process,
        // Process/terminal loss detaches a daemon window. Keyboard Stop
        // still goes through the app's explicit user-stop path.
        stop: () => app?.stop({ abortActiveTurn: runtime?.connection === undefined }) ?? Promise.resolve(),
        report: (error) => {
          try {
            process.stderr.write(
              `NCode TUI stopped unexpectedly: ${tuiErrorDiagnostic(error)}. Restart NCode; if it keeps happening, report it through an available support channel.\n`,
            );
          } catch {
            // The terminal may already be disconnected.
          }
        },
        capture: (error, context) => captureProcessFailure(incidentReporter, error, context),
        onStopCause: recordFirstProcessStop,
        onStopFailure: () => resolveProcessStopFailure?.(),
        isTerminalDead: () => terminalDeadObserved,
        ...(process.platform === 'win32'
          ? {}
          : {
              suspend: () => app?.suspend?.(),
              resume: async () => {
                await app?.resume?.();
                trackTuiLaunch('hot');
              },
              suspendProcess: () => process.kill(process.pid, 'SIGTSTP'),
            }),
      });
      app.start();
      firstFrameObservation = observeFirstTuiFrame(app, observability, processStopFailure);
      void firstFrameObservation.catch(() => undefined);
      const runtimeResult = await Promise.race([
        initializingRuntime.then(
          (created) => ({ status: 'ready' as const, runtime: created }),
          (error: unknown) => ({ status: 'failed' as const, error }),
        ),
        app.stopped.then(() => ({ status: 'stopped' as const })),
        processStopFailure.then(() => ({ status: 'stopped' as const })),
      ]);
      if (runtimeResult.status === 'stopped') {
        observability.recordStartup({
          phase: 'runtime.initialize',
          outcome: 'failed',
          durationMs: performance.now() - runtimeStartedAt,
          errorKind: 'StoppedDuringInitialization',
        });
        return;
      }
      if (runtimeResult.status === 'failed') {
        observability.recordStartup({
          phase: 'runtime.initialize',
          outcome: 'failed',
          durationMs: performance.now() - runtimeStartedAt,
          errorKind: errorKind(runtimeResult.error),
        });
        throw runtimeResult.error;
      }
      runtime = runtimeResult.runtime;
      runtimeInitialized = true;
      incidentReporter.breadcrumb('cli.runtime.initialize.succeeded');
      observability.recordStartup({
        phase: 'runtime.initialize',
        outcome: 'succeeded',
        durationMs: performance.now() - runtimeStartedAt,
      });
      await app.ready;
      initialStateReady = await prepareInitialTuiState(
        app,
        observability,
        options,
        runtime.adapter,
      );
      startupStatus.stop();
      startupStatus = undefined;
      if (app.editor) {
        app.editor.onSubmitWhileDisabled = undefined;
        app.editor.disableSubmit = false;
      }
    } catch (error) {
      observability.recordStartup({
        phase: 'tui.start',
        outcome: 'failed',
        durationMs: performance.now() - tuiStartedAt,
        errorKind: errorKind(error),
      });
      throw error;
    }
    observability.recordStartup({
      phase: 'tui.start',
      outcome: 'succeeded',
      durationMs: performance.now() - tuiStartedAt,
    });
    const firstFrameRendered = await firstFrameObservation;
    if (!firstFrameRendered) {
      return;
    }
    tuiRunning = true;
    trackTuiLaunch('cold');
    incidentReporter.setPhase('runtime');
    incidentReporter.breadcrumb('cli.first-frame.rendered');

    const initialPrompt = initialStateReady ? options.initialPrompt?.trim() : undefined;
    // Restoring a session replaces its transcript, so the configuration notice
    // is appended only after that restore.
    app.showConfigNotice?.();
    // Restoring a session replaces its transcript. Append the server's daily
    // reward status only after that restore, without delaying the first prompt.
    if (initialStateReady && initialPrompt !== '/checkin') void app.runStartupCheckin?.();
    if (initialPrompt) {
      void submitInitialTuiPrompt(app, observability, initialPrompt);
    } else if (
      pendingStartupSubmit &&
      initialStateReady &&
      !options.showSessionPicker &&
      app.editor?.getText?.().trim()
    ) {
      pendingStartupSubmit = false;
      app.editor.submit?.();
    }
    stoppedNormally = await Promise.race([
      app.stopped.then(() => true),
      processStopFailure.then(() => false),
    ]);
    if (stoppedNormally) {
      const snapshot = app.controller?.snapshot();
      activeSessionId = snapshot?.session?.sessionId;
      const sessionAgentName = snapshot?.session?.agentName?.trim().toLowerCase();
      activeSessionIsBunny =
        sessionAgentName === BUNNY_TUI_AGENT_NAME ||
        (sessionAgentName === undefined && defaultAgentName === BUNNY_TUI_AGENT_NAME);
      if (resumeProfile === undefined) {
        const profile = snapshot?.account?.profile;
        resumeProfile = (profile === undefined ? readProfileEnv(process.env) : profile) ?? undefined;
      }
      if (activeSessionId && runtime) {
        exitUsage = await fetchExitUsageWithTimeout(runtime.adapter, activeSessionId);
      }
    }
  } catch (error) {
    launchFailed = true;
    launchError = error;
    captureTuiIncidentBestEffort(incidentReporter, {
      eventType: tuiRunning ? 'cli_process_error' : 'cli_startup_error',
      error,
      component: tuiRunning ? 'tui' : 'startup',
      operation: 'launch-lifecycle',
      codeLocation: 'src/tui/launcher.ts#launchTui',
      severity: 'fatal',
      impact: 'exit',
      handled: false,
    });
    throw error;
  } finally {
    const cleanupFailureLines: string[] = [];
    try {
      // Keep stderr captured across UI and embedded runtime teardown so routine
      // INFO shutdown logs (--no-daemon storage/runtime/broker close) go to the
      // observability log file instead of spewing onto the user's terminal.
      // Real cleanup failures are buffered and printed after restore().
      incidentReporter.setPhase('shutdown');
      incidentReporter.breadcrumb('cli.shutdown.started');
      stopStartupStatus(startupStatus);
      removeProcessGuards?.();
      if (app) {
        if (app.editor) app.editor.onSubmitWhileDisabled = undefined;
        incidentReporter.setStep('ui');
        try {
          await Promise.resolve(app.stop());
        } catch (error) {
          captureShutdownFailure(incidentReporter, 'cli-ui', error);
        }
      }
      if (runtime && lifecycle) {
        incidentReporter.setStep('runtime');
        try {
          runtimeShutdownFailed = await lifecycle.shutdownTuiRuntime(runtime, {
            reportFailure: (step, error) => {
              captureShutdownFailure(incidentReporter, step, error);
              cleanupFailureLines.push(
                `[ncode] ${step} cleanup failed: ${tuiErrorDiagnostic(error)}\n`,
              );
            },
          });
        } catch (error) {
          runtimeShutdownFailed = true;
          captureShutdownFailure(incidentReporter, 'runtime', error);
        }
        if (runtimeShutdownFailed) process.exitCode = 1;
      } else if (runtimePromise && lifecycle) {
        schedulePendingRuntimeShutdown(runtimePromise, lifecycle, incidentReporter);
      }
      incidentReporter.setStep('flush');
      try {
        await observability.flush();
      } catch (error) {
        captureTuiIncidentBestEffort(incidentReporter, {
          eventType: 'cli_persistence_error',
          error,
          component: 'observability',
          operation: 'flush',
          codeLocation: 'src/tui/launcher.ts#observability.flush',
          severity: 'warning',
          impact: 'degraded',
          handled: true,
        });
      }
      try {
        await businessTelemetry?.flush();
      } catch {
        // Business telemetry must not affect TUI shutdown.
      }
      const runOutcome = resolveTuiRunOutcome({
        ...(firstProcessStopCause ? { stopCause: firstProcessStopCause } : {}),
        launchError: launchFailed,
        tuiRunning,
        stoppedNormally,
      });
      const crashError = firstProcessStopCause ? firstProcessStopCause.error : launchError;
      clientMetrics.runEnded(runOutcome, crashError);
      // A crash report is the one metric worth waiting a little longer for on the way out.
      await clientMetrics.flush(
        TUI_CRASH_OUTCOMES.has(runOutcome)
          ? TUI_CLIENT_METRICS_CRASH_FLUSH_TIMEOUT_MS
          : TUI_CLIENT_METRICS_FLUSH_TIMEOUT_MS,
      );
      incidentReporter.completeRun();
      await incidentReporter.flush();
      if (incidentReporter.runId) {
        process.off('uncaughtExceptionMonitor', onUncaughtExceptionMonitor);
      }
    } finally {
      stderrCapture.restore();
      for (const line of cleanupFailureLines) {
        try {
          process.stderr.write(line);
        } catch {
          // The terminal may already be disconnected.
        }
      }
      restoreProcessWarnings();
    }
  }
  if (restartRequested && stoppedNormally && runtimeInitialized && !runtimeShutdownFailed) {
    if (restartRegion && options.noDaemon !== true) {
      const stopOptions = {
        targetRegion: restartRegion,
        ...(options.profile ? { profile: options.profile } : {}),
        dataDir,
      };
      if (dependencies.stopMismatchedDaemon || hasLiveMismatchedDaemonManifest(stopOptions)) {
        const stopMismatchedDaemon =
          dependencies.stopMismatchedDaemon ??
          (async (opts) => {
            const { stopIdleDaemonIfRegionMismatched } = await import(
              '../cli/run-daemon-command.js'
            );
            return stopIdleDaemonIfRegionMismatched(opts);
          });
        try {
          await stopMismatchedDaemon(stopOptions);
        } catch {
          // Never block login restart; the next process surfaces any remaining mismatch clearly.
        }
      }
    }
    await (dependencies.restartProcess ?? restartTuiProcess)(
      activeSessionId,
      restartRegion,
      restartInitialPrompt,
    );
    return;
  }
  if (stoppedNormally && runtimeInitialized && !runtimeShutdownFailed) {
    try {
      (dependencies.writeExitMessage ?? ((message) => process.stdout.write(message)))(
        formatTuiExitMessage(activeSessionId, resumeProfile, activeSessionIsBunny, exitUsage),
      );
    } catch {
      // A closed output stream must not turn a completed TUI shutdown into a failure.
    }
  }
}

function captureProcessFailure(
  incidentReporter: TuiIncidentReporter,
  error: unknown,
  context: TuiProcessFailureContext,
): void {
  const terminalFailure =
    context.origin === 'stdin' || context.origin === 'stdout' || context.origin === 'stderr';
  const shutdownFailure = context.origin === 'shutdown';
  captureTuiIncidentBestEffort(incidentReporter, {
    eventType: terminalFailure
      ? 'cli_terminal_error'
      : shutdownFailure
        ? 'cli_shutdown_error'
        : context.origin === 'suspend' || context.origin === 'resume'
          ? 'cli_interaction_error'
          : 'cli_process_error',
    error,
    component: terminalFailure ? 'terminal' : shutdownFailure ? 'shutdown' : 'process',
    operation: shutdownFailure ? 'cli-ui' : context.origin,
    codeLocation: 'src/tui/platform/process-guards.ts#installTuiProcessGuards',
    severity: context.terminalDead || shutdownFailure ? 'error' : 'fatal',
    impact: 'exit',
    handled: Boolean(context.terminalDead || shutdownFailure),
    context: {
      origin: context.origin,
      ...(context.terminalDead === undefined ? {} : { terminalDead: context.terminalDead }),
    },
  });
}

function captureShutdownFailure(
  incidentReporter: TuiIncidentReporter,
  step: string,
  error: unknown,
): void {
  captureTuiIncidentBestEffort(incidentReporter, {
    eventType: 'cli_shutdown_error',
    error,
    component: 'shutdown',
    operation: step,
    codeLocation: 'src/tui/launcher.ts#shutdown',
    severity: 'error',
    impact: 'degraded',
    handled: true,
  });
}

function schedulePendingRuntimeShutdown(
  runtimePromise: Promise<CreatedTuiRuntime>,
  lifecycle: RuntimeLifecycleModule,
  incidentReporter: TuiIncidentReporter,
): void {
  void runtimePromise
    .then(async (created) => {
      if (
        await lifecycle.shutdownTuiRuntime(created, {
          reportFailure: (step, error) => captureShutdownFailure(incidentReporter, step, error),
        })
      ) {
        process.exitCode = 1;
      }
    })
    .catch((error) => captureShutdownFailure(incidentReporter, 'pending-runtime', error));
}

async function observeFirstTuiFrame(
  app: LaunchApp,
  observability: TuiObservability,
  processStopFailure: Promise<void>,
): Promise<boolean> {
  const startedAt = performance.now();
  observability.recordStartup({ phase: 'tui.first-frame', outcome: 'started' });
  let rendered: boolean;
  try {
    rendered = await Promise.race([
      app.firstFrame.then(() => true),
      app.stopped.then(() => false),
      processStopFailure.then(() => false),
    ]);
  } catch (error) {
    observability.recordStartup({
      phase: 'tui.first-frame',
      outcome: 'failed',
      durationMs: performance.now() - startedAt,
      errorKind: errorKind(error),
    });
    throw error;
  }
  observability.recordStartup({
    phase: 'tui.first-frame',
    outcome: rendered ? 'succeeded' : 'failed',
    durationMs: performance.now() - startedAt,
    ...(rendered ? {} : { errorKind: 'StoppedBeforeFirstFrame' }),
  });
  return rendered;
}

function createTokenScopedAsyncResolver(
  resolveValue: (accessToken: string) => Promise<string | undefined>,
): (accessToken: string | undefined) => Promise<string | undefined> {
  let activeAccessToken: string | undefined;
  let resolvedValue: string | undefined;
  let resolvePromise: Promise<string | undefined> | undefined;
  let retryAfter = 0;

  return async (accessToken) => {
    if (!accessToken) return undefined;
    if (activeAccessToken !== accessToken) {
      activeAccessToken = accessToken;
      resolvedValue = undefined;
      resolvePromise = undefined;
      retryAfter = 0;
    }
    if (resolvedValue) return resolvedValue;
    if (Date.now() < retryAfter) return undefined;
    const pending =
      resolvePromise ??
      resolveValue(accessToken)
        .then((value) => {
          if (activeAccessToken === accessToken) {
            if (value) resolvedValue = value;
            else retryAfter = Date.now() + 60_000;
          }
          return value;
        })
        .catch(() => {
          if (activeAccessToken === accessToken) retryAfter = Date.now() + 60_000;
          return undefined;
        });
    resolvePromise = pending;
    try {
      return await pending;
    } finally {
      if (resolvePromise === pending) resolvePromise = undefined;
    }
  };
}

function stopStartupStatus(status: TuiStartupStatus | undefined): void {
  try {
    status?.stop();
  } catch {
    // Startup feedback must never affect the TUI lifecycle.
  }
}

export async function restartTuiProcess(
  sessionId?: string,
  region?: MavisRegion,
  initialPrompt?: string,
): Promise<void> {
  const args = resolveRestartArguments(process.execPath, process.argv, sessionId, initialPrompt);
  const environment = resolveRestartEnvironment(process.env, region);
  if (
    await schedulePendingMcodePrefixUpdate(
      process.argv[1],
      process.execPath,
      process.pid,
      args,
      environment,
    )
  ) {
    return;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: environment,
      stdio: 'inherit',
      windowsHide: false,
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code !== null && code !== 0) process.exitCode = code;
      else if (signal) process.exitCode = 1;
      resolve();
    });
  });
}

export function resolveRestartEnvironment(
  environment: NodeJS.ProcessEnv,
  region?: MavisRegion,
): NodeJS.ProcessEnv {
  return region
    ? markLoginRestartHandoff({ ...environment, NCODE_REGION: region, MAVIS_REGION: region })
    : environment;
}

const RESTART_OPTIONS_WITH_REQUIRED_VALUES = new Set([
  ...ROOT_OPTIONS_WITH_REQUIRED_VALUES,
  '--env',
]);

function bunnyRestartArguments(argv: readonly string[]): string[] {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined || argument === '--') break;
    if (argument === '--bunny') return ['--bunny'];
    if (RESTART_OPTIONS_WITH_REQUIRED_VALUES.has(argument)) {
      index += 1;
      continue;
    }
    if (argument === '--session' && argv[index + 1] && !argv[index + 1]?.startsWith('-')) {
      index += 1;
    }
  }
  return [];
}

export function resolveRestartArguments(
  executable: string,
  argv: readonly string[],
  sessionId?: string,
  initialPrompt?: string,
): string[] {
  const nodeExecutable = isNodeExecutable(executable);
  const userArgs = argv.slice(nodeExecutable ? 2 : 1);
  const startupEnvironment = resolveTuiStartupEnvironmentOption(userArgs, true);
  const environmentArgs = startupEnvironment ? ['--env', startupEnvironment] : [];
  const profileArgs = resolveExplicitProfileArgs(userArgs);
  const bunnyArgs = bunnyRestartArguments(userArgs);
  const ptcArgs = resolveExplicitPtcArgs(userArgs);
  const resumeArgs = sessionId ? ['--session', sessionId] : [];
  const systemPromptArgs = systemPromptRestartArguments(userArgs);
  const promptArgs = initialPrompt ? [initialPrompt] : [];
  if (!nodeExecutable) {
    return [
      ...profileArgs,
      ...environmentArgs,
      ...bunnyArgs,
      ...ptcArgs,
      ...systemPromptArgs,
      ...resumeArgs,
      ...promptArgs,
    ];
  }
  const entryFile = argv[1];
  if (!entryFile || !isExistingFile(entryFile)) {
    throw new Error('Unable to restart NCode because its Node.js entry file is unavailable.');
  }
  return [
    entryFile,
    ...profileArgs,
    ...environmentArgs,
    ...bunnyArgs,
    ...ptcArgs,
    ...systemPromptArgs,
    ...resumeArgs,
    ...promptArgs,
  ];
}

/**
 * Re-emit an explicitly requested profile for the restarted process.
 *
 * The restart rebuilds argv from scratch, so without this a user who ran
 * `mcode --profile work` would be dropped back into the default profile after
 * signing in — pointed at the wrong account's credentials.
 *
 * Only an explicit flag is replayed. A profile that came from the environment or
 * from git-branch auto-detection belongs to the old generation, and identity
 * must travel through args rather than be inherited (see the runtime boundary
 * rules in `@mavis/shared/runtime-boundary-env`). An unusable value is dropped
 * instead of forwarded: validation already failed the run before a restart could
 * happen, so re-emitting it would only produce a second, harder-to-read error.
 *
 * Both accepted spellings are normalised to `--profile <name>`, mirroring how
 * `environmentArgs` is rebuilt rather than copied.
 */
function resolveExplicitProfileArgs(argv: readonly string[]): string[] {
  let previousWasFlag = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === '--') break;
    if (argument === PROFILE_OPTION) {
      const value = argv[index + 1];
      // `mcode --profile --model x`: a following flag is not a profile name.
      return isValidProfileName(value) ? [PROFILE_OPTION, value] : [];
    }
    if (argument.startsWith(`${PROFILE_OPTION}=`)) {
      const value = argument.slice(PROFILE_OPTION.length + 1);
      return isValidProfileName(value) ? [PROFILE_OPTION, value] : [];
    }
    // The prompt is the first bare token that does not belong to a preceding
    // option, so `--env test --profile work` still resolves the profile. A
    // following `--` already ended the option scan above.
    if (!argument.startsWith('-') && !previousWasFlag) break;
    previousWasFlag = argument.startsWith('-');
  }
  return [];
}

const VALUE_TAKING_ROOT_FLAGS = new Set([
  ...RESTART_OPTIONS_WITH_REQUIRED_VALUES,
  '--session',
]);

function resolveExplicitPtcArgs(argv: readonly string[]): string[] {
  let skipNextValue = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (skipNextValue) {
      skipNextValue = false;
      continue;
    }
    if (argument === '--') break;
    if (argument === '--ptc' || argument === '--no-ptc') return [argument];
    if (VALUE_TAKING_ROOT_FLAGS.has(argument)) {
      // `--session` can omit its value when followed by another flag; only skip
      // the next token if it is not itself a flag.
      const next = argv[index + 1];
      if (argument === '--session') {
        if (next !== undefined && !next.startsWith('-')) skipNextValue = true;
      } else {
        skipNextValue = true;
      }
      continue;
    }
    if (!argument.startsWith('-')) break;
  }
  return [];
}

function isNodeExecutable(executable: string): boolean {
  const base = path.basename(executable).toLocaleLowerCase();
  return base === 'node' || base === 'node.exe';
}

const TUI_CLIENT_METRICS_FLUSH_TIMEOUT_MS = 300;
const TUI_CLIENT_METRICS_CRASH_FLUSH_TIMEOUT_MS = 1_000;
const TUI_EXIT_USAGE_FETCH_TIMEOUT_MS = 400;

function resolveLaunchContextStrategyPayload(
  options: LaunchTuiOptions,
): SessionContextStrategyPayload | undefined {
  const payload: {
    -readonly [K in keyof SessionContextStrategyPayload]: SessionContextStrategyPayload[K];
  } = {
    ...options.contextStrategyPayload,
  };
  if (options.contextStrategy !== undefined && payload.contextMode === undefined) {
    payload.contextMode = options.contextStrategy;
  }
  if (options.stages !== undefined && payload.stages === undefined) {
    payload.stages = options.stages;
  }
  if (options.advisor !== undefined) {
    const parsedAdvisor = parseAdvisorOverride(options.advisor);
    if (parsedAdvisor.enabled) {
      payload.advisorModel ??= `${parsedAdvisor.providerId}/${parsedAdvisor.modelId}`;
      payload.advisorMode ??= 'tool';
    } else {
      payload.advisorModel ??= 'off';
      payload.advisorMode ??= 'off';
    }
  }
  return Object.values(payload).some((value) => value !== undefined) ? payload : undefined;
}

async function fetchExitUsageWithTimeout(
  runtime: TuiRuntime,
  sessionId: string,
): Promise<TuiSessionUsage | undefined> {
  if (typeof runtime.getSessionUsage !== 'function') return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runtime.getSessionUsage(sessionId).catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), TUI_EXIT_USAGE_FETCH_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isExistingFile(file: string): boolean {
  try {
    return existsSync(file) && statSync(file).isFile();
  } catch {
    return false;
  }
}

export function formatTuiExitMessage(
  sessionId?: string,
  profile?: string,
  bunny = false,
  usage?: TuiSessionUsage,
): string {
  const usageSummary = formatTuiExitUsageSummary(usage);
  const sessionHint = sessionId ? formatTuiSessionHint(sessionId, profile, bunny) : undefined;
  const prefix = `${usageSummary ?? ''}${sessionHint ?? (usageSummary ? '' : '\n')}`;
  return `${prefix}${sessionHint || usageSummary ? '\n' : ''}${MINIMAX_CODE_EXIT_SLOGAN}\n`;
}

export function formatTuiSessionHint(
  sessionId: string,
  profile?: string,
  bunny = false,
): string | undefined {
  const normalized = sessionId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(normalized)) return undefined;
  if (profile && !isValidProfileName(profile)) return undefined;
  const profileFlag = profile ? ` --profile ${profile}` : '';
  const bunnyFlag = bunny ? ' --bunny' : '';
  return `\nContinue this session with:\n  ncode${profileFlag}${bunnyFlag} --session ${normalized}\n`;
}

async function prepareInitialTuiState(
  app: LaunchApp,
  observability: TuiObservability,
  options: LaunchTuiOptions,
  runtime: TuiRuntime,
): Promise<boolean> {
  const sessionId = options.sessionId?.trim();
  if (sessionId) {
    try {
      if (!app.openSession) throw new Error('TUI Session open is unavailable.');
      await app.openSession(sessionId);
    } catch (error) {
      observability.recordStartup({
        phase: 'tui.initial-session-open',
        outcome: 'failed',
        errorKind: errorKind(error),
      });
      return false;
    }
  }
  if (options.continueLatestSession) {
    try {
      if (!app.continueLatestSession) throw new Error('TUI Session continuation is unavailable.');
      if (!(await app.continueLatestSession())) return false;
    } catch (error) {
      observability.recordStartup({
        phase: 'tui.initial-session-open',
        outcome: 'failed',
        errorKind: errorKind(error),
      });
      return false;
    }
  }
  if (options.model !== undefined || options.advisor !== undefined) {
    const parsedModel =
      options.model === undefined ? undefined : parseHeadlessModelOverride(options.model.trim());
    const model = parsedModel
      ? {
          ...parsedModel,
          ...(options.effort ? { thinking: { effort: options.effort } } : {}),
          ...(options.contextLimit !== undefined ? { contextLimit: options.contextLimit } : {}),
        }
      : undefined;
    const parsedAdvisor =
      options.advisor === undefined ? undefined : parseAdvisorOverride(options.advisor);
    const advisorEffort = options.contextStrategyPayload?.advisorEffort;
    const advisor =
      parsedAdvisor && parsedAdvisor.enabled && advisorEffort
        ? { ...parsedAdvisor, thinking: { effort: advisorEffort } }
        : parsedAdvisor;
    if (!app.controller?.ensureSession || !app.openSession) {
      throw new Error('TUI Session model selection is unavailable.');
    }
    // A Session this TUI creates is returned only after the default advisor was copied into
    // it, so the startup advisor below replaces that copy rather than racing it.
    const session = await app.controller.ensureSession();
    // The normal pickers also save the global default. Startup overrides
    // must use the Session-only operations, before login checks or any submission.
    if (model && !(await runtime.selectSessionModel(model, session.sessionId))) {
      throw new Error(
        `Could not select --model ${options.model}. Check the provider and model id.`,
      );
    }
    if (advisor) {
      await selectStartupAdvisor(runtime, advisor, options.advisor ?? '', session.sessionId);
    }
    const strategyOverride = resolveLaunchContextStrategyPayload(options);
    if (strategyOverride && runtime.setSessionContextStrategy) {
      await runtime.setSessionContextStrategy(session.sessionId, strategyOverride).catch(() => undefined);
    }
    // Rehydrate account status, model/effort, advisor and queued-input state from Runtime.
    // Per-session `--advisor` overrides travel through session strategy without mutating config.yaml.
    await app.openSession(session.sessionId);
  } else {
    const strategyOverride = resolveLaunchContextStrategyPayload(options);
    if (strategyOverride && (sessionId || options.continueLatestSession) && runtime.setSessionContextStrategy) {
      const activeId = app.controller?.snapshot().session?.sessionId ?? sessionId;
      if (activeId) {
        const updated = await runtime
          .setSessionContextStrategy(activeId, strategyOverride)
          .catch(() => undefined);
        app.controller?.applyContextStrategy?.(activeId, updated ?? strategyOverride);
      }
    }
  }
  if (options.showSessionPicker) await app.submit('/sessions');
  return true;
}


async function selectStartupAdvisor(
  runtime: TuiRuntime,
  selection: TuiAdvisorSelection,
  requested: string,
  sessionId: string,
): Promise<void> {
  if (!runtime.selectSessionAdvisor) {
    throw new Error(`Could not select --advisor ${requested.trim()}: this Runtime has no advisor.`);
  }
  try {
    await runtime.selectSessionAdvisor(selection, sessionId);
  } catch (error) {
    throw new Error(
      `Could not select --advisor ${requested.trim()}: ${tuiErrorDiagnostic(error)}`,
      {
        cause: error,
      },
    );
  }
}

async function submitInitialTuiPrompt(
  app: LaunchApp,
  observability: TuiObservability,
  initialPrompt: string,
): Promise<void> {
  try {
    await app.submit(initialPrompt);
  } catch (error) {
    observability.recordStartup({
      phase: 'tui.initial-prompt',
      outcome: 'failed',
      errorKind: errorKind(error),
    });
  }
}

function errorKind(error: unknown): string {
  if (error instanceof Error && error.name) return error.name;
  return typeof error;
}
