import type {
  CreateLocalRuntimeHostOptions,
  LocalRuntimeAuthContext,
  LocalRuntimeConfig,
} from '@mavis/local-runtime-v2/process-local';
import { getDefaultLocalRuntimeConfig } from '@mavis/local-runtime-v2';
import {
  createMcodeToolsBrokerAuthSession,
  isPidAlive,
  readDaemonManifest,
  resolveDaemonTargets,
} from '@mavis/mcoded';
import {
  ConfigFileError,
  DEFAULT_MODEL_PRESETS,
  getRuntimeBuildEnv,
  getRuntimePresetKey,
  getRuntimeRegion,
  readExplicitBetaFeatureFromFile,
  resolveEffectivePtc,
  resolveModelAvailability,
  resolveTuiTelemetryPolicy,
} from '@mavis/config';
import {
  AuthSessionChangedError,
  MCODE_OAUTH_SCOPES,
  requiresInteractiveLogin,
  resolveMCodeOAuthEndpointConfig,
  type AccessTokenLease,
  type AuthStatusSnapshot,
  type MCodeOAuthCore,
} from '@mavis/oauth-core';
import { assertNestedRuntimeAllowed } from '@mavis/shared/nested-runtime-guard';
import {
  createEmbeddedRuntimeHost,
  type EmbeddedRuntimeHost,
  type EmbeddedRuntimeHostOptions,
  type EmbeddedRuntimeHostFactory,
} from './embedded-host.js';
import {
  createRemoteRuntimeHost,
  resolveTuiServerMode,
  type RemoteRuntimeHost,
} from './remote-host.js';
import { createTuiRuntimeLogging, type TuiRuntimeLogging } from './logging.js';
import { createLogger } from '@mavis/logging';
import { TuiRuntimeAdapter } from './adapter.js';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import {
  createTuiObservability,
  noopTuiObservability,
  type TuiObservability,
  type TuiObservabilitySurface,
} from '../observability/index.js';
import {
  TuiAuthenticationError,
  TuiMatrixAccountClient,
} from '../account/matrix-account-client.js';
import { projectAccountDisplayIdentity } from '../account/display-identity.js';
import {
  invalidateCliAuthContext,
  importSharedCliAuthContext,
  readCliAuthContext,
  syncCliRuntimeAuthProjection,
  writeCliAuthContext,
  type CliAuthScope,
} from '../auth/storage.js';
import {
  readVerifiedCliAccountIdentity,
  writeRejectedCliAccountIdentity,
  writeVerifiedCliAccountIdentity,
} from '../auth/identity-storage.js';
import { resolveMcodeBuildIdentity, resolveMcodeDataEnvironment } from '../auth/environment.js';
import { BUNNY_TUI_AGENT_NAME } from '../product-context.js';
import { uploadTuiFeedbackDiagnostics } from './feedback/diagnostic-upload.js';
import { TuiFeedbackService } from './feedback/service.js';
import {
  createTuiBrowserProvider,
  disposeTuiBrowserSessionStorage,
  type TuiBrowserProvider,
} from './browser-provider.js';
import { TuiDailyCheckinApplication } from '../checkin/application.js';
import type { TuiPermissionMode } from '../application/permission-mode.js';
import { TuiDailyCheckinHttpGateway } from '../checkin/http-gateway.js';
import { createMcodeSharedAuthSession } from './auth-session.js';
import type { McodeContextMode, SessionContextStrategyPayload } from '@mavis/protocol/local';
import { resolveTuiManagedBackendLane } from '../cli/environment.js';
import {
  prepareTuiMcodeToolsIntegration,
  type McodeToolsReadiness,
} from './mcode-tools-integration.js';
import type { TuiSessionOwnership } from '../tui/daemon-connection-surface.js';

// Runtime components own dependency-ordered bounded drains of up to 20 seconds.
// This outer process ceiling must cover the whole close graph, not race one component budget.
const DEFAULT_RUNTIME_SHUTDOWN_TIMEOUT_MS = 60_000;

const log = createLogger('mcode:tui-lifecycle');

export interface CreateTuiRuntimeOptions {
  dataDir: string;
  workspaceDir: string;
  version: string;
  configPath?: string;
  systemPromptOverrides?: CreateLocalRuntimeHostOptions['systemPromptOverrides'];
  surface?: TuiObservabilitySurface;
  /** Product default for new Sessions; does not change the embedded Runtime identity. */
  defaultAgentName?: string;
  /**
   * Management commands reuse a live daemon's owner. Without one, they run
   * locally with persisted job execution quarantined, without spawning a daemon.
   */
  managementSurface?: boolean;
  /**
   * `--ptc` (true) or `--no-ptc` (false): new Sessions in this process take this tool call
   * mode regardless of `beta.ptc`. Held in memory only; config.yaml is never rewritten by it.
   */
  ptcLaunchOverride?: boolean;
  /** `--minimax-services` / `--no-minimax-services`; held in memory only. */
  minimaxServicesOverride?: boolean;
  /**
   * The interactive TUI and `mcode exec`: PTC (`beta.ptc`) and its saved scripts and session
   * store (`beta.ptcScripts`, `beta.ptcStore`) default to on in every build, the public
   * production build included. A value written in config.yaml still wins, so `false` turns
   * each one off. Other surfaces (ACP, app-server) keep the build default.
   */
  ptcDefaultOn?: boolean;
  observability?: TuiObservability;
  backgroundNetworkEnabled?: boolean;
  permissionMode?: NonNullable<LocalRuntimeConfig['permissionMode']>;
  /**
   * Where a permission mode change applies. `profile` (default) persists it to
   * the config.yaml shared with Desktop and other Runtimes on the profile;
   * `process` keeps it in this process's memory, like the `permissionMode` launch
   * override, and never rewrites config.yaml.
   */
  permissionModeScope?: 'profile' | 'process';
  contextMode?: McodeContextMode;
  defaultModelOverride?: {
    readonly model: string;
    readonly effort?: string;
    readonly contextLimit?: number;
  };
  contextStrategyPayload?: SessionContextStrategyPayload;
  lane?: string;
  /**
   * Explicit `--profile <name>` (opus 2026-11-01, правка 4): reaches
   * `resolveDaemonTargets` as the top-priority input, so the thin client
   * binds to the profile's daemon without relying on the env fallback.
   */
  profile?: string;
  /**
   * Explicit `--no-daemon`: run the agent in THIS process (embedded host),
   * the CLI equivalent of `MCODE_SERVER_MODE=off`. The flag beats the env —
   * it names the user's intent for this one invocation precisely, which is
   * also what isolated/wrapper runs need: the process tree (tool spawns
   * included) stays inside the caller's process, inheriting its OS rights.
   */
  noDaemon?: boolean;
  diagnosticUploadsEnabled?: boolean;
  metricsEnabled?: boolean;
}

export interface CreateTuiRuntimeDependencies {
  factory?: EmbeddedRuntimeHostFactory;
  getConfig?: () => LocalRuntimeConfig;
  configSource?: 'default' | 'explicit';
  readAuthContext?: (dataDir: string, scope: CliAuthScope) => LocalRuntimeAuthContext | undefined;
  importSharedAuthContext?: typeof importSharedCliAuthContext;
  createLogging?: (dataDir: string) => TuiRuntimeLogging;
  createBrowserProvider?: (
    ...args: Parameters<typeof createTuiBrowserProvider>
  ) => TuiBrowserProvider | undefined | Promise<TuiBrowserProvider | undefined>;
  readExplicitBetaFeature?: typeof readExplicitBetaFeatureFromFile;
  createObservability?: typeof createTuiObservability;
  renewAccessToken?: (client: TuiMatrixAccountClient) => Promise<string | undefined>;
  completeAuthContext?: (
    auth: LocalRuntimeAuthContext,
    scope: CliAuthScope,
  ) => Promise<LocalRuntimeAuthContext>;
  writeAuthContext?: typeof writeCliAuthContext;
  invalidateAuthContext?: typeof invalidateCliAuthContext;
  readVerifiedIdentity?: typeof readVerifiedCliAccountIdentity;
  writeVerifiedIdentity?: typeof writeVerifiedCliAccountIdentity;
  writeRejectedIdentity?: typeof writeRejectedCliAccountIdentity;
  resolveRealUserID?: (
    client: TuiMatrixAccountClient,
    auth: LocalRuntimeAuthContext,
  ) => Promise<string | undefined>;
  resolveAuthContext?: (
    client: TuiMatrixAccountClient,
    auth: LocalRuntimeAuthContext,
    signal?: AbortSignal,
  ) => Promise<LocalRuntimeAuthContext | undefined>;
  syncRuntimeAuthProjection?: typeof syncCliRuntimeAuthProjection;
  getDataEnvironment?: typeof resolveMcodeDataEnvironment;
  resolveBuildIdentity?: typeof resolveMcodeBuildIdentity;
  fetchImpl?: typeof fetch;
  sharedAuthCore?: Pick<
    MCodeOAuthCore,
    'getStatus' | 'getAccessToken' | 'handleUnauthorized' | 'watch'
  >;
  prepareMcodeToolsIntegration?: typeof prepareTuiMcodeToolsIntegration;
}

export interface CreatedTuiRuntime {
  host: EmbeddedRuntimeHost | RemoteRuntimeHost;
  adapter: TuiRuntimeAdapter;
  browserProvider?: TuiBrowserProvider;
  logDirectory: string;
  observability: TuiObservability;
  /**
   * W4 (§4.6): present only in server mode (`auto`/`required`) — the honest
   * daemon connection state for the status line. `reconnecting` is a state
   * the window RENDERS, never a spinner pretending the turn is alive.
   */
  connection?: {
    state(): 'disconnected' | 'connecting' | 'ready' | 'reconnecting' | 'closed';
    onChange(
      listener: (
        state: 'disconnected' | 'connecting' | 'ready' | 'reconnecting' | 'closed',
      ) => void,
    ): () => void;
    sessionOwnership?(sessionId: string): TuiSessionOwnership | undefined;
    onSessionOwnershipChange?(listener: (ownership: TuiSessionOwnership) => void): () => void;
    onReconcileNeeded?(listener: () => void): () => void;
  };
  /** Process-local PTC mode inspection & toggle (embedded runtime only; never mutates config.yaml). */
  getPtcMode?: (
    sessionId?: string,
  ) =>
    | { readonly enabled: boolean; readonly launchOverride: boolean }
    | Promise<{ readonly enabled: boolean; readonly launchOverride: boolean }>;
  setPtcMode?: (enabled: boolean, sessionId?: string) => boolean | Promise<boolean>;
  /** Current default prompt tier (`full` / `deep` / `core` / `mini`), optionally applied to an active Session. */
  getContextMode?: () => McodeContextMode;
  setContextMode?: (mode: McodeContextMode, sessionId?: string) => void | Promise<void>;
  synchronizeAuthContext(authState: 'authenticated' | 'logged_out'): Promise<void>;
  shutdownAuth(): Promise<void>;
  shutdownLogging(): Promise<void>;
}

export async function createTuiRuntime(
  options: CreateTuiRuntimeOptions,
  dependencies: CreateTuiRuntimeDependencies = {},
): Promise<CreatedTuiRuntime> {
  assertNestedRuntimeAllowed();
  // Region/buildEnv guard BEFORE any boot work — deliberately outside the
  // try below, whose cleanup (observability.flush) makes network calls and
  // would itself hang against an unreachable endpoint of the mismatched
  // region (incident 2026-11-15: a cn child on the en daemon stalled 90s+
  // with zero diagnostics). A LIVE daemon manifest names its env: a child
  // whose resolved env differs refuses here, fast and actionable. A manifest
  // field that is ABSENT makes no claim (older daemon.json, isolated test
  // fixtures) and cannot mismatch. A stale manifest (dead pid) is skipped —
  // the remote host's spawn hook starts a fresh daemon for THIS process's
  // env. The targets resolve exactly ONCE here (same argument shape as the
  // remote host's own resolution — the plumbing test pins that) and travel
  // into createRemoteRuntimeHost.
  const daemonTargets = resolveDaemonTargets({
    profile: options.profile,
    dataDir: options.dataDir,
    env: process.env,
  });
  // The server mode resolves ONCE, here — the env guard below and the host
  // branch below it must agree on the same value. An explicit `--no-daemon`
  // beats the env (CLI > env); an explicit NON-off MCODE_SERVER_MODE under
  // the flag gets a warning, not a refusal, for the same reason: the flag is
  // the more specific statement of intent for this invocation. An INVALID
  // env value still throws (the config package's fail-closed contract).
  const cliServerMode = options.noDaemon === true ? 'off' : resolveTuiServerMode();
  let ptcProcessOverride: boolean | undefined = options.ptcLaunchOverride;
  if (options.noDaemon === true) {
    const raw =
      process.env['NCODE_SERVER_MODE']?.trim() || process.env['MCODE_SERVER_MODE']?.trim();
    if (raw !== undefined && raw !== '' && raw !== 'off') {
      log.warn('--no-daemon overrides NCODE_SERVER_MODE/MCODE_SERVER_MODE for this invocation', {
        env: raw,
      });
    }
  }
  {
    const manifest = readDaemonManifest(daemonTargets.controlRoot);
    if (manifest && isPidAlive(manifest.pid)) {
      const mismatches: string[] = [];
      if (manifest.region !== undefined && manifest.region !== getRuntimeRegion()) {
        mismatches.push(`region (daemon: ${manifest.region}, this process: ${getRuntimeRegion()})`);
      }
      if (manifest.buildEnv !== undefined && manifest.buildEnv !== getRuntimeBuildEnv()) {
        mismatches.push(
          `buildEnv (daemon: ${manifest.buildEnv}, this process: ${getRuntimeBuildEnv()})`,
        );
      }
      if (mismatches.length > 0) {
        const message =
          `Daemon env mismatch on control root ${daemonTargets.controlRoot}: ${mismatches.join('; ')}. ` +
          `Restart this process with the daemon's env ` +
          `(e.g. NCODE_REGION=${manifest.region}) or stop the daemon first: ncode daemon stop.`;
        // In no-daemon mode this process NEVER talks to that daemon — the
        // mismatch cannot hurt this run, so refusing would only block
        // isolated/wrapper runs that share the profile's home. Warn and go.
        if (cliServerMode === 'off' && options.managementSurface !== true) {
          log.warn('daemon env mismatch ignored in no-daemon mode', {
            controlRoot: daemonTargets.controlRoot,
            mismatches,
          });
        } else {
          throw new Error(message);
        }
      }
    }
  }
  const getSourceConfig = dependencies.getConfig ?? getDefaultLocalRuntimeConfig;
  const applyDefaultModelFallback =
    dependencies.getConfig === undefined && dependencies.configSource !== 'explicit';
  const configPath = options.configPath ?? join(options.dataDir, 'config.yaml');
  const telemetryPolicy = resolveTuiTelemetryPolicy(configPath);
  const diagnosticUploadsEnabled =
    options.diagnosticUploadsEnabled ?? telemetryPolicy.diagnosticUploadsEnabled;
  const metricsEnabled = options.metricsEnabled ?? telemetryPolicy.metricsEnabled;
  const backgroundNetworkEnabled =
    options.backgroundNetworkEnabled ?? telemetryPolicy.backgroundNetworkEnabled;
  const buildIdentity = (dependencies.resolveBuildIdentity ?? resolveMcodeBuildIdentity)();
  const browserUseToolingEnabled = readBrowserUseToolingEnabled(
    configPath,
    dependencies.readExplicitBetaFeature ?? readExplicitBetaFeatureFromFile,
  );
  let warnedDefaultModelFallback = false;
  const ptcSubfeatureDefaults = options.ptcDefaultOn
    ? readPtcSubfeatureDefaults(
        configPath,
        dependencies.readExplicitBetaFeature ?? readExplicitBetaFeatureFromFile,
      )
    : undefined;
  const getConfig = (): LocalRuntimeConfig => {
    const rawConfig = getSourceConfig();
    const fallback = applyDefaultModelFallback
      ? embeddedDefaultModelFallback(rawConfig)
      : undefined;
    if (fallback && !warnedDefaultModelFallback) {
      warnedDefaultModelFallback = true;
      log.warn('default-model-unavailable', {
        preset: getRuntimePresetKey(),
        from: rawConfig.defaultModel ?? '',
        to: fallback.defaultModel ?? '',
      });
    }
    const config = fallback ?? rawConfig;
    return {
      ...config,
      ...(options.ptcDefaultOn ? { ptcSurfaceDefault: true } : {}),
      beta: {
        ...config.beta,
        browserUseTooling: browserUseToolingEnabled,
        // `beta.ptc` is re-read on every call so the /settings switch applies to the next Session;
        // the two subfeatures are read once, like the Runtime itself reads them at startup.
        ...(options.ptcDefaultOn && config.explicitPtc === undefined ? { ptc: true } : {}),
        ...ptcSubfeatureDefaults,
      },
    };
  };
  // Reject unreadable or unsafe config before auth watchers can keep a failed CLI alive.
  const requestedMcodeTools = getConfig().beta?.mcodeTools === true;
  const readAuthContext = dependencies.readAuthContext ?? readCliAuthContext;
  const importSharedAuthContext =
    dependencies.importSharedAuthContext ?? importSharedCliAuthContext;
  const authScope: CliAuthScope = {
    region: getRuntimeRegion(),
    buildEnv: getRuntimeBuildEnv(),
  };
  const bedrockLane = resolveTuiManagedBackendLane(options.lane, authScope.buildEnv);
  const routingContext = bedrockLane ? { bedrockLane } : undefined;
  const useSharedOAuth =
    Boolean(dependencies.sharedAuthCore) || !usesLegacyAuthTestHarness(dependencies);
  let sharedAuthContext: LocalRuntimeAuthContext | undefined;
  let sharedAuthExpiresAtMs: number | undefined;
  let sharedAuthGeneration = 0;
  let sharedAuthProjectionRevision = 0;
  let sharedAuthProjectionPending: Promise<void> | undefined;
  let sharedAuthRecovery: Promise<void> | undefined;
  let sharedAuthRecoveryRejectedToken: string | undefined;
  let stopSharedAuthWatch: () => void = () => undefined;
  let applySharedLease:
    ((signal?: AbortSignal, minValidityMs?: number) => Promise<void>) | undefined;
  let waitForLatestSharedLease:
    ((signal?: AbortSignal, minValidityMs?: number) => Promise<void>) | undefined;
  let resolveSharedFeedbackAuthContext:
    | ((forceRefresh: boolean, signal: AbortSignal) => Promise<LocalRuntimeAuthContext | undefined>)
    | undefined;
  const rawAuthContextGetter = useSharedOAuth
    ? () => {
        if (
          sharedAuthContext &&
          sharedAuthExpiresAtMs !== undefined &&
          Date.now() >= sharedAuthExpiresAtMs &&
          !sharedAuthProjectionPending &&
          !sharedAuthRecovery
        ) {
          void applySharedLease?.().catch(() => undefined);
        }
        return sharedAuthContext;
      }
    : () => readAuthContext(options.dataDir, authScope);
  const projectVerifiedIdentity = (auth: LocalRuntimeAuthContext | undefined) => {
    const accessToken = auth?.accessToken?.trim();
    if (!accessToken || auth?.realUserID?.trim()) return auth;
    const identity = (dependencies.readVerifiedIdentity ?? readVerifiedCliAccountIdentity)(
      options.dataDir,
      authScope,
      accessToken,
    );
    if (!identity) return auth;
    const { verifiedAtMs, ...verifiedIdentity } = identity;
    void verifiedAtMs;
    return { ...auth, ...verifiedIdentity };
  };
  const authContextGetter = () => projectVerifiedIdentity(rawAuthContextGetter());
  const accountClient = new TuiMatrixAccountClient({
    authContextGetter,
    ...(routingContext ? { routingContextGetter: () => routingContext } : {}),
    region: authScope.region,
    buildEnv: authScope.buildEnv,
    ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
  });
  let sharedAuthCore: CreateTuiRuntimeDependencies['sharedAuthCore'];
  let initialSharedLeasePromise: Promise<void> = Promise.resolve();
  if (useSharedOAuth) {
    const activeSharedAuthCore =
      dependencies.sharedAuthCore ??
      createMcodeSharedAuthSession({
        dataDir: options.dataDir,
        region: authScope.region,
        buildEnv: authScope.buildEnv,
        oauthEndpoints: resolveMCodeOAuthEndpointConfig(process.env, authScope),
      });
    sharedAuthCore = activeSharedAuthCore;
    const projectSharedLease = async (
      signal?: AbortSignal,
      minValidityMs = 60_000,
    ): Promise<void> => {
      const projectionRevision = ++sharedAuthProjectionRevision;
      const lease = await readSharedAccessToken(activeSharedAuthCore, minValidityMs);
      if (projectionRevision !== sharedAuthProjectionRevision) return;
      if (!lease) {
        sharedAuthContext = undefined;
        sharedAuthExpiresAtMs = undefined;
        return;
      }
      sharedAuthExpiresAtMs = lease.expiresAtMs;
      if (
        sharedAuthContext?.realUserID?.trim() &&
        sharedAuthContext.accessToken === lease.accessToken &&
        sharedAuthGeneration === lease.generation
      )
        return;
      const inheritedIdentity =
        sharedAuthContext?.realUserID?.trim() &&
        lease.loginEpoch &&
        sharedAuthContext.loginEpoch === lease.loginEpoch
          ? {
              realUserID: sharedAuthContext.realUserID,
              ...(sharedAuthContext.userEmail ? { userEmail: sharedAuthContext.userEmail } : {}),
              ...(sharedAuthContext.userName ? { userName: sharedAuthContext.userName } : {}),
              ...(sharedAuthContext.subUserName
                ? { subUserName: sharedAuthContext.subUserName }
                : {}),
            }
          : undefined;
      const baseAuth: LocalRuntimeAuthContext = {
        accessToken: lease.accessToken,
        loginEpoch: lease.loginEpoch,
        ...inheritedIdentity,
      };
      sharedAuthContext = baseAuth;
      sharedAuthGeneration = lease.generation;
      if (inheritedIdentity) {
        try {
          (dependencies.writeVerifiedIdentity ?? writeVerifiedCliAccountIdentity)(
            options.dataDir,
            authScope,
            lease.accessToken,
            inheritedIdentity,
          );
        } catch {
          // Best-effort cache refresh for offline restarts after OAuth rotation.
        }
        return;
      }
      try {
        const resolvedAuth =
          (await resolveCompleteAuthContext(
            accountClient,
            baseAuth,
            authScope,
            dependencies,
            signal,
          )) ?? baseAuth;
        if (
          projectionRevision === sharedAuthProjectionRevision &&
          sharedAuthGeneration === lease.generation &&
          sharedAuthContext?.accessToken === lease.accessToken
        ) {
          sharedAuthContext = { ...resolvedAuth, loginEpoch: lease.loginEpoch };
          if (resolvedAuth.realUserID?.trim()) {
            try {
              (dependencies.writeVerifiedIdentity ?? writeVerifiedCliAccountIdentity)(
                options.dataDir,
                authScope,
                lease.accessToken,
                resolvedAuth,
              );
            } catch {
              // Best-effort cache write; the resolved identity remains usable in memory.
            }
          }
        }
      } catch {
        // Account profile enrichment is optional; the shared Bearer remains usable in memory.
      }
    };
    applySharedLease = (signal, minValidityMs) => {
      const pending = projectSharedLease(signal, minValidityMs).finally(() => {
        if (sharedAuthProjectionPending === pending) {
          sharedAuthProjectionPending = undefined;
        }
      });
      sharedAuthProjectionPending = pending;
      return pending;
    };
    waitForLatestSharedLease = async (
      signal?: AbortSignal,
      minValidityMs?: number,
    ): Promise<void> => {
      let pending = applySharedLease?.(signal, minValidityMs);
      while (pending) {
        await pending;
        if (pending === sharedAuthProjectionPending) break;
        pending = sharedAuthProjectionPending;
      }
    };
    resolveSharedFeedbackAuthContext = async (forceRefresh, signal) => {
      if (signal.aborted) throw signal.reason;
      if (forceRefresh) {
        const rejectedGeneration = sharedAuthGeneration;
        const loginEpoch = sharedAuthContext?.loginEpoch;
        sharedAuthProjectionRevision += 1;
        sharedAuthContext = undefined;
        sharedAuthExpiresAtMs = undefined;
        const action = await activeSharedAuthCore.handleUnauthorized({
          generation: rejectedGeneration,
          loginEpoch,
        });
        if (action !== 'retry') return undefined;
      }
      await waitForLatestSharedLease?.(signal);
      return sharedAuthContext;
    };
    // Account checks surface transient failures; start lease projection before subscribing
    // the watcher and await it alongside mcode-tools readiness below.
    initialSharedLeasePromise = applySharedLease().catch(() => undefined);
    stopSharedAuthWatch = activeSharedAuthCore.watch((status) => {
      if (!isSharedCredentialState(status)) {
        sharedAuthProjectionRevision += 1;
        sharedAuthContext = undefined;
        sharedAuthExpiresAtMs = undefined;
        sharedAuthGeneration = status.generation;
        return;
      }
      // Refresh progress/failure does not trigger another refresh. A new lease
      // is projected on its authenticated event or the next explicit account check.
      if (status.status !== 'authenticated') return;
      if (sharedAuthContext && sharedAuthGeneration === status.generation) return;
      // Notifications project the current lease; account checks own proactive renewal.
      void applySharedLease?.(undefined, 0).catch(() => undefined);
    });
  } else {
    const cliAuth =
      authContextGetter() ??
      projectVerifiedIdentity(importSharedAuthContext(options.dataDir, authScope, undefined));
    if (cliAuth?.accessToken) {
      const authAvailable = await renewStartupAuthContext(
        options.dataDir,
        cliAuth,
        authScope,
        accountClient,
        dependencies,
      );
      if (!authAvailable) {
        const sharedAuth = projectVerifiedIdentity(
          importSharedAuthContext(options.dataDir, authScope, cliAuth.accessToken),
        );
        if (sharedAuth?.accessToken) {
          await renewStartupAuthContext(
            options.dataDir,
            sharedAuth,
            authScope,
            accountClient,
            dependencies,
          );
        }
      }
    }
  }
  const bunnyExplicitlyDisabledInConfig =
    options.defaultAgentName === BUNNY_TUI_AGENT_NAME && getConfig().bunny?.enabled === false;
  const managementManifest = options.managementSurface
    ? readDaemonManifest(daemonTargets.controlRoot)
    : undefined;
  let serverMode = options.managementSurface
    ? managementManifest && isPidAlive(managementManifest.pid)
      ? 'required'
      : 'off'
    : cliServerMode;
  if (bunnyExplicitlyDisabledInConfig && serverMode === 'auto') {
    // A shared daemon does not boot Bunny when config.yaml turns it off, so this --bunny run is
    // embedded and enables Bunny in memory only.
    log.info('bunny-auto-embedded-override', {
      dataDir: options.dataDir,
      reason: 'config_bunny_disabled',
    });
    serverMode = 'off';
  }
  let mcodeToolsReadiness: McodeToolsReadiness = fallbackMcodeToolsReadiness(
    requestedMcodeTools,
    authScope.buildEnv,
  );
  // In remote daemon mode (serverMode !== 'off'), ncoded owns the single
  // mcode-tools auth-lease broker for the profile; thin clients must not
  // spawn a redundant second broker. Embedded (--no-daemon) hosts still
  // prepare mcode-tools in-process and emit readiness warnings as before.
  const mcodeToolsAuthSession =
    serverMode === 'off' && useSharedOAuth && sharedAuthCore
      ? createMcodeToolsBrokerAuthSession(sharedAuthCore)
      : undefined;
  // Await initial lease projection in parallel with mcode-tools broker startup instead of
  // stacking two independent cold-start waits.
  const mcodeToolsReadinessPromise = mcodeToolsAuthSession
    ? (dependencies.prepareMcodeToolsIntegration ?? prepareTuiMcodeToolsIntegration)({
        requested: requestedMcodeTools,
        dataDir: options.dataDir,
        buildEnv: authScope.buildEnv,
        region: authScope.region,
        session: mcodeToolsAuthSession,
        entryUrl: import.meta.url,
        ...(bedrockLane ? { bedrockLane } : {}),
        logger: {
          info: (message) => log.info(message, { surface: 'mcode-tools' }),
          warn: (message) => log.warn(message, { surface: 'mcode-tools' }),
        },
      })
    : Promise.resolve(mcodeToolsReadiness);
  [, mcodeToolsReadiness] = await Promise.all([
    initialSharedLeasePromise,
    mcodeToolsReadinessPromise,
  ]);
  const effectiveMcodeTools = mcodeToolsReadiness.ready;
  let authShutdown = false;
  const shutdownAuth = async (): Promise<void> => {
    if (authShutdown) return;
    authShutdown = true;
    stopSharedAuthWatch();
    await mcodeToolsReadiness.dispose();
  };
  const publicAuthContextResolver = (input: {
    readonly forceRefresh: boolean;
    readonly signal: AbortSignal;
  }) => {
    if (useSharedOAuth) {
      const resolver = resolveSharedFeedbackAuthContext;
      return resolver ? resolver(input.forceRefresh, input.signal) : Promise.resolve(undefined);
    }
    return resolveFeedbackAuthContext(
      options.dataDir,
      authScope,
      rawAuthContextGetter,
      accountClient,
      dependencies,
      input.forceRefresh,
      input.signal,
    );
  };
  const ownsObservability = options.observability === undefined;
  const observability =
    options.observability ??
    (dependencies.createObservability ?? createTuiObservability)(options.dataDir, {
      surface: options.surface ?? 'inspection',
    });
  const logging = (dependencies.createLogging ?? createTuiRuntimeLogging)(options.dataDir);
  let processPermissionMode = options.permissionMode;
  const hostOptions: EmbeddedRuntimeHostOptions = {
    dataDir: options.dataDir,
    defaultWorkspaceDir: options.workspaceDir,
    appVersion: options.version,
    ...(diagnosticUploadsEnabled !== undefined ? { diagnosticUploadsEnabled } : {}),
    ...(metricsEnabled !== undefined ? { metricsEnabled } : {}),
    ...(options.systemPromptOverrides
      ? { systemPromptOverrides: options.systemPromptOverrides }
      : {}),
    configGetter: () => {
      const config = getConfig();
      return {
        ...config,
        ...(backgroundNetworkEnabled === false ? { offline: true } : {}),
        dataDir: options.dataDir,
        ...(processPermissionMode ? { permissionMode: processPermissionMode } : {}),
        // Short-lived protocol and automation surfaces (ACP, exec, inspection) must not trigger
        // full-profile storage retention sweeps or SQLite page reclaim on cold start.
        ...(options.surface === 'acp' ||
        options.surface === 'headless' ||
        options.surface === 'inspection'
          ? { smartCleanup: { ...config.smartCleanup, enabled: false } }
          : {}),
        ...(options.defaultAgentName === BUNNY_TUI_AGENT_NAME
          ? { bunny: { ...(config as { bunny?: Record<string, unknown> }).bunny, enabled: true } }
          : {}),
        beta: {
          ...config.beta,
          mcodeTools: effectiveMcodeTools,
          ...(ptcProcessOverride !== undefined
            ? { runCode: ptcProcessOverride, ptc: ptcProcessOverride }
            : {}),
        },
      };
    },
    configSource: dependencies.configSource,
    authContextGetter,
    ...(routingContext ? { routingContextGetter: () => routingContext } : {}),
    authContextInvalidator: async (rejectedAccessToken, loginEpoch) => {
      if (!useSharedOAuth) {
        invalidateRejectedAuthContext(
          options.dataDir,
          authScope,
          rawAuthContextGetter(),
          dependencies,
        );
        return;
      }
      const rejectedToken = rejectedAccessToken?.trim();
      const currentAccessToken = sharedAuthContext?.accessToken?.trim();
      if (rejectedToken && currentAccessToken && currentAccessToken !== rejectedToken) {
        return;
      }
      if (!sharedAuthCore || !applySharedLease) return;
      while (sharedAuthRecovery) {
        const activeRecovery = sharedAuthRecovery;
        const activeRejectedToken = sharedAuthRecoveryRejectedToken;
        await activeRecovery;
        if (!rejectedToken || activeRejectedToken === rejectedToken) return;
        const projectedAccessToken = sharedAuthContext?.accessToken?.trim();
        if (!projectedAccessToken || projectedAccessToken !== rejectedToken) return;
      }
      if (!sharedAuthRecovery) {
        const rejectedGeneration = sharedAuthGeneration;
        const requestEpoch = loginEpoch ?? sharedAuthContext?.loginEpoch;
        // A logout notification can clear the projection before the old 401 arrives.
        // Keep its response without clearing or recovering a different login.
        if (!requestEpoch || requestEpoch !== sharedAuthContext?.loginEpoch) return;
        const recoveryRevision = ++sharedAuthProjectionRevision;
        const clearStaleProjection = () => {
          if (sharedAuthProjectionRevision === recoveryRevision) {
            sharedAuthContext = undefined;
            sharedAuthExpiresAtMs = undefined;
          }
        };
        const recovery = (async () => {
          try {
            const action = await sharedAuthCore.handleUnauthorized({
              generation: rejectedGeneration,
              loginEpoch: requestEpoch,
            });
            if (action !== 'retry') {
              clearStaleProjection();
              return;
            }
            await waitForLatestSharedLease?.();
          } catch (error) {
            if (error instanceof AuthSessionChangedError) {
              await waitForLatestSharedLease?.();
              return;
            }
            clearStaleProjection();
            // The rejected request retains its original 401 when recovery cannot complete.
          }
        })().finally(() => {
          if (sharedAuthRecovery === recovery) {
            sharedAuthRecovery = undefined;
            sharedAuthRecoveryRejectedToken = undefined;
          }
        });
        sharedAuthRecoveryRejectedToken = rejectedToken;
        sharedAuthRecovery = recovery;
      }
      await sharedAuthRecovery;
    },
    capabilities: {
      questionnaireReply: options.surface !== 'headless',
      permissionPrompt: options.surface !== 'headless',
      elicitation: options.surface !== 'headless',
    },
    ...(options.managementSurface ||
    options.surface === 'headless' ||
    options.surface === 'acp' ||
    (dependencies.getDataEnvironment ?? resolveMcodeDataEnvironment)() === 'test'
      ? { startupExecutionPolicy: 'quarantined' as const }
      : {}),
    promptSuggestionSurface: options.surface === 'tui',
    partialStreamRecoverySurface:
      options.surface === 'tui' || options.surface === 'headless' || options.surface === 'acp',
    subscriptionWait: options.surface !== 'acp',
    mergeRequestSurface: options.surface === 'tui',
  };
  const startupStartedAt = performance.now();
  if (ownsObservability) {
    observability.recordStartup({
      phase: 'runtime.initialize',
      outcome: 'started',
    });
  }
  let browserProvider: TuiBrowserProvider | undefined;
  // W4 (§4.4/§4.6): the server-mode branch (`serverMode` resolved above
  // before mcode-tools broker startup). `off` (the product default) is
  // byte-for-byte the embedded path below; `auto`/`required` connect the
  // window to the mcoded daemon as a thin client instead of hosting the
  // runtime in-process (single-writer invariant: never both).
  // An INVALID MCODE_SERVER_MODE value already threw at the env guard above
  // (resolved once into cliServerMode; the config package's fail-closed
  // contract) — a deliberate W4 delta vs W3, which never read the variable:
  // silently running in-process when the user asked for a daemon mode would
  // hide a misconfiguration behind a working-looking TUI. `--no-daemon` is
  // the one intentional override of that: it IS the user asking.
  try {
    if (serverMode === 'off') {
      browserProvider = await (dependencies.createBrowserProvider ?? createTuiBrowserProvider)(
        options.dataDir,
        getConfig(),
      );
    }
    if (serverMode !== 'off' && !options.managementSurface && daemonTargets) {
      const { resolveDaemonBuildId, stopIdleDaemonIfBuildMismatched } =
        await import('../cli/run-daemon-command.js');
      const targetBuildId = resolveDaemonBuildId(process.env);
      const recycleOutcome = await stopIdleDaemonIfBuildMismatched({
        targetBuildId,
        targets: daemonTargets,
        ...(options.profile ? { profile: options.profile } : {}),
        dataDir: options.dataDir,
      });
      if (recycleOutcome === 'stopped') {
        log.info('recycled stale idle ncoded daemon before connecting', {
          targetBuildId,
          controlRoot: daemonTargets.controlRoot,
        });
      } else if (recycleOutcome === 'refused') {
        log.warn('stale ncoded daemon has active turns; keeping running until idle', {
          targetBuildId,
          controlRoot: daemonTargets.controlRoot,
        });
      }
    }
    const host: EmbeddedRuntimeHost | RemoteRuntimeHost = await logging.runDuringStartup(
      (): Promise<EmbeddedRuntimeHost | RemoteRuntimeHost> =>
        serverMode === 'off'
          ? createEmbeddedRuntimeHost(
              {
                ...hostOptions,
                buildIdentity,
                ...(browserProvider ? { browserAdapter: browserProvider } : {}),
                productCapabilities: { mcodeTools: effectiveMcodeTools },
              },
              dependencies.factory,
            )
          : createRemoteRuntimeHost({
              dataDir: options.dataDir,
              // The env guard already resolved the targets — one resolution
              // per boot (the plumbing test pins exactly one call).
              daemonTargets,
              ...(options.managementSurface ? { autoSpawn: false } : {}),
              ...(options.profile ? { profile: options.profile } : {}),
              // W5 (§4.3.2): the hello.client.kind identity — the surface the
              // runtime serves (`mcode exec` → `exec`, ACP → `acp`).
              clientKind:
                options.surface === 'headless' ? 'exec' : options.surface === 'acp' ? 'acp' : 'tui',
            }),
    );

    // W5 live-check fix: the embedded path awaits `host.ready` inside its
    // factory (`embedded-host.ts:97`); the remote path returns a lazy
    // `ready` promise nobody awaited, so the very first `createSession`
    // raced the daemon handshake and died with `client is connecting, not
    // ready` (exit 4 within 5-9 ms — every exec in server mode). Await the
    // remote handshake before the surface is handed to the runtime.
    if (serverMode !== 'off') {
      await logging.runDuringStartup((): Promise<void> => host.ready);
    }
    mcodeToolsReadiness.ensureCommandPath();
    if (ownsObservability) {
      observability.recordStartup({
        phase: 'runtime.initialize',
        outcome: 'succeeded',
        durationMs: performance.now() - startupStartedAt,
      });
    }
    const adapter = new TuiRuntimeAdapter(host.cliService, {
      ...(options.defaultAgentName !== undefined
        ? { defaultAgentName: options.defaultAgentName }
        : {}),
      workspaceDir: options.workspaceDir,
      observability,
      ...(options.ptcLaunchOverride !== undefined
        ? {
            ptcLaunchOverride: options.ptcLaunchOverride,
            // Re-read after each write and never carries the override; an unset value
            // follows this surface's default.
            readSavedPtc: () => resolveEffectivePtc(getConfig()).mode === 'ptc',
          }
        : {}),
      ...(options.minimaxServicesOverride !== undefined
        ? { minimaxServicesOverride: options.minimaxServicesOverride }
        : {}),
      ...(options.contextMode ? { contextMode: options.contextMode } : {}),
      ...(options.defaultModelOverride
        ? { defaultModelOverride: options.defaultModelOverride }
        : {}),
      interactiveSurface: options.surface === 'tui',
      ...(options.contextStrategyPayload
        ? { contextStrategyPayload: options.contextStrategyPayload }
        : {}),
      ...(options.permissionModeScope === 'process'
        ? {
            writeProcessPermissionMode: async (mode: TuiPermissionMode) => {
              processPermissionMode = mode;
              return mode;
            },
          }
        : {}),
      onSessionDeleted: browserProvider?.disposeSession
        ? browserProvider.disposeSession.bind(browserProvider)
        : (sessionId) => disposeTuiBrowserSessionStorage(options.dataDir, sessionId),
      ...(useSharedOAuth
        ? { synchronizeAuth: () => applySharedLease?.() ?? Promise.resolve() }
        : {}),
      // opus 2026-11-01, правка 5: the epoch the daemon's account status is
      // compared against — THIS window's own login, read from the same
      // projected auth view the identity getter uses. A mismatch triggers
      // the one-shot re-sync in the adapter and, if it persists, the
      // daemon-only status plus warning (no identity/quota blending).
      authLoginEpochGetter: () => authContextGetter()?.loginEpoch,
      tokenPlanAccountStatusGetter: (accountOptions) =>
        accountClient.getTokenPlanAccountStatus(undefined, accountOptions),
      accountIdentityGetter: () => {
        const identity = authContextGetter();
        return identity?.accessToken ? projectAccountDisplayIdentity(identity) : undefined;
      },
      accountIdentityRefresher: async () => {
        const auth = authContextGetter();
        if (!auth?.accessToken) return undefined;
        const identity = await accountClient.getAuthContextForAuth(auth);
        return identity ? projectAccountDisplayIdentity(identity) : undefined;
      },
      dailyCheckin: new TuiDailyCheckinApplication(
        new TuiDailyCheckinHttpGateway({
          appVersion: options.version,
          authContextGetter,
          authContextResolver: publicAuthContextResolver,
          ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
          region: () => authScope.region,
          buildEnv: () => authScope.buildEnv,
        }),
      ),
      feedback: new TuiFeedbackService({
        appVersion: options.version,
        authContextGetter,
        authContextResolver: publicAuthContextResolver,
        ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
        region: () => authScope.region,
        buildEnv: () => authScope.buildEnv,
        diagnosticLogUploader: (input) =>
          uploadTuiFeedbackDiagnostics(input, {
            dataDir: options.dataDir,
            appVersion: options.version,
            ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
            region: () => authScope.region,
            buildEnv: () => authScope.buildEnv,
            flushLogs: async () => {
              await Promise.allSettled([observability.flush(), logging.flush()]);
            },
            collectSessionReport: (sessionId) => {
              return host.cliService.collectSessionReport(sessionId);
            },
          }),
      }),
    });
    return {
      host,
      adapter,
      getContextMode: () => adapter.getContextMode(),
      setContextMode: (mode: McodeContextMode, sessionId?: string) =>
        adapter.setContextMode(mode, sessionId),
      ...(browserProvider ? { browserProvider } : {}),
      ...(serverMode === 'off'
        ? {
            getPtcMode: (sessionId?: string) =>
              sessionId !== undefined
                ? adapter.getPtcMode(sessionId)
                : {
                    enabled:
                      ptcProcessOverride ??
                      (getConfig().beta?.runCode === true || getConfig().beta?.ptc === true),
                    launchOverride: options.ptcLaunchOverride !== undefined,
                  },
            setPtcMode: (enabled: boolean, sessionId?: string) => {
              ptcProcessOverride = enabled;
              adapter.setLocalPtcOverride(enabled);
              if (sessionId !== undefined) {
                adapter.setLocalPtcOverride(enabled, sessionId);
                const pending = host.cliService.setSessionPtcMode?.(sessionId, enabled);
                if (pending) {
                  return pending.catch(() => undefined).then(() => enabled);
                }
              }
              return enabled;
            },
          }
        : {
            getPtcMode: (sessionId?: string) => adapter.getPtcMode(sessionId),
            setPtcMode: (enabled: boolean, sessionId?: string) =>
              adapter.setPtcMode(enabled, sessionId),
          }),
      ...(serverMode !== 'off'
        ? (() => {
            const remoteHost = host as RemoteRuntimeHost;
            return {
              connection: {
                state: () => remoteHost.connectionState(),
                onChange: (
                  listener: (state: ReturnType<RemoteRuntimeHost['connectionState']>) => void,
                ) => remoteHost.onConnectionStateChange(listener),
                sessionOwnership: (sessionId: string) =>
                  typeof remoteHost.sessionOwnership === 'function'
                    ? remoteHost.sessionOwnership(sessionId)
                    : undefined,
                onSessionOwnershipChange: (listener: (ownership: TuiSessionOwnership) => void) =>
                  typeof remoteHost.onSessionOwnershipChange === 'function'
                    ? remoteHost.onSessionOwnershipChange(listener)
                    : () => undefined,
                onReconcileNeeded: (listener: () => void) =>
                  typeof remoteHost.onReconcileNeeded === 'function'
                    ? remoteHost.onReconcileNeeded(listener)
                    : () => undefined,
              },
            };
          })()
        : {}),
      logDirectory: logging.logDirectory,
      observability,
      synchronizeAuthContext: async (authState) => {
        if (!useSharedOAuth) return;
        if (authState === 'logged_out') {
          sharedAuthProjectionRevision += 1;
          sharedAuthContext = undefined;
          sharedAuthExpiresAtMs = undefined;
          return;
        }
        // A file-watch update may supersede this read. Login must wait for the
        // latest projection too, instead of returning with the old Bearer.
        await waitForLatestSharedLease?.();
      },
      shutdownAuth,
      shutdownLogging: () => logging.shutdown(),
    };
  } catch (error) {
    if (ownsObservability) {
      observability.recordStartup({
        phase: 'runtime.initialize',
        outcome: 'failed',
        durationMs: performance.now() - startupStartedAt,
        errorKind: errorKind(error),
      });
    }
    const cleanupFailures: unknown[] = [];
    try {
      await shutdownAuth();
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
    if (browserProvider) {
      try {
        await browserProvider.close();
      } catch (cleanupError) {
        cleanupFailures.push(cleanupError);
      }
    }
    try {
      await logging.shutdown();
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
    if (ownsObservability) {
      try {
        await observability.flush();
      } catch (cleanupError) {
        cleanupFailures.push(cleanupError);
      }
    }
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        [error, ...cleanupFailures],
        'NCode Runtime startup cleanup failed.',
      );
    }
    throw error;
  }
}

/**
 * TUI Browser is on unless this data directory's config.yaml sets
 * `beta.browserUseTooling: false`. The shared Desktop default is ignored on
 * purpose: Desktop activation is Plugin-managed. A missing config.yaml means
 * the default; an unreadable or invalid one keeps Browser off, and startup
 * rejects that config anyway.
 */
function splitDefaultModelKey(
  value: string | undefined,
): { readonly provider: string; readonly modelId: string } | undefined {
  const raw = value?.trim();
  const slash = raw?.indexOf('/') ?? -1;
  if (!raw || slash <= 0 || slash === raw.length - 1) return undefined;
  return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
}

/**
 * Matches mcoded's default-model fallback: when the profile config's
 * `defaultModel` is absent, malformed, or unavailable (for example when
 * `config.yaml` is corrupt and fell back to empty defaults), fall back to the
 * runtime preset's managed entry so `--no-daemon` and daemon routes behave
 * identically (DMN-6).
 */
export function embeddedDefaultModelFallback(
  config: LocalRuntimeConfig,
): LocalRuntimeConfig | undefined {
  const presetKey = getRuntimePresetKey();
  const key = splitDefaultModelKey(config.defaultModel);
  if (key) {
    const availability = resolveModelAvailability({
      config,
      providerId: key.provider,
      modelId: key.modelId,
      preset: presetKey,
      source: 'config_default',
    });
    if (availability.available) return undefined;
  }
  const preset = DEFAULT_MODEL_PRESETS[presetKey];
  return {
    ...config,
    provider: { ...config.provider, minimax: preset.provider.minimax },
    defaultModel: preset.defaultModel,
  };
}

function readBrowserUseToolingEnabled(
  configPath: string,
  readFeature: typeof readExplicitBetaFeatureFromFile,
): boolean {
  try {
    return readFeature(configPath, 'browserUseTooling') !== false;
  } catch (error) {
    return (
      error instanceof ConfigFileError &&
      (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
    );
  }
}

/**
 * `beta.ptcScripts` and `beta.ptcStore` for a surface that defaults PTC on: on unless config.yaml
 * sets them. A missing config.yaml means unset; an unreadable or invalid one keeps the build
 * default, and startup rejects that config anyway.
 */
function readPtcSubfeatureDefaults(
  configPath: string,
  readFeature: typeof readExplicitBetaFeatureFromFile,
): { ptcScripts?: true; ptcStore?: true } {
  const defaults: { ptcScripts?: true; ptcStore?: true } = {};
  for (const feature of ['ptcScripts', 'ptcStore'] as const) {
    try {
      if (readFeature(configPath, feature) === undefined) defaults[feature] = true;
    } catch (error) {
      if (
        error instanceof ConfigFileError &&
        (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
      ) {
        defaults[feature] = true;
      }
    }
  }
  return defaults;
}

function usesLegacyAuthTestHarness(dependencies: CreateTuiRuntimeDependencies): boolean {
  return Boolean(
    dependencies.readAuthContext ||
    dependencies.importSharedAuthContext ||
    dependencies.renewAccessToken ||
    dependencies.writeAuthContext ||
    dependencies.invalidateAuthContext,
  );
}

async function readSharedAccessToken(
  core: NonNullable<CreateTuiRuntimeDependencies['sharedAuthCore']>,
  minValidityMs: number,
): Promise<AccessTokenLease | undefined> {
  try {
    return await core.getAccessToken({
      requiredScopes: [...MCODE_OAUTH_SCOPES],
      minValidityMs,
    });
  } catch (error) {
    if (requiresInteractiveLogin(error)) return undefined;
    throw error;
  }
}

function isSharedCredentialState(status: AuthStatusSnapshot): boolean {
  return (
    status.status === 'authenticated' ||
    status.status === 'expired' ||
    status.status === 'refreshing'
  );
}

function fallbackMcodeToolsReadiness(
  requested: boolean,
  buildEnv: CliAuthScope['buildEnv'],
): McodeToolsReadiness {
  return {
    requested,
    ready: false,
    category: requested ? 'host_unavailable' : 'disabled',
    buildEnv: buildEnv === 'dev' ? 'test' : buildEnv,
    ensureCommandPath: () => undefined,
    dispose: async () => undefined,
  };
}

async function renewStartupAuthContext(
  dataDir: string,
  auth: LocalRuntimeAuthContext,
  scope: CliAuthScope,
  accountClient: TuiMatrixAccountClient,
  dependencies: CreateTuiRuntimeDependencies,
): Promise<boolean> {
  let effectiveAuth = auth;
  try {
    const renewedToken = await (
      dependencies.renewAccessToken ?? ((client) => client.renewAccessToken())
    )(accountClient);
    effectiveAuth = renewedToken ? { ...auth, accessToken: renewedToken } : auth;
    if (renewedToken && renewedToken !== auth.accessToken) {
      writeRefreshedAuthContext(dataDir, effectiveAuth, scope, auth, dependencies);
    }
    const verifiedAuth = await resolveCompleteAuthContext(
      accountClient,
      effectiveAuth,
      scope,
      dependencies,
      undefined,
      // A successful renewal keeps the account binding; carry the verified ID to the new token.
      Boolean(effectiveAuth.realUserID?.trim()),
    );
    const effectiveToken = verifiedAuth?.accessToken?.trim();
    if (verifiedAuth?.realUserID && effectiveToken) {
      writeRefreshedAuthContext(dataDir, verifiedAuth, scope, auth, dependencies);
      (dependencies.writeVerifiedIdentity ?? writeVerifiedCliAccountIdentity)(
        dataDir,
        scope,
        effectiveToken,
        verifiedAuth,
      );
    }
    return true;
  } catch (error) {
    if (!(error instanceof TuiAuthenticationError)) return true;
    invalidateRejectedAuthContext(dataDir, scope, effectiveAuth, dependencies);
    return false;
  }
}

async function resolveFeedbackAuthContext(
  dataDir: string,
  scope: CliAuthScope,
  readAuthContext: () => LocalRuntimeAuthContext | undefined,
  accountClient: TuiMatrixAccountClient,
  dependencies: CreateTuiRuntimeDependencies,
  forceRefresh: boolean,
  signal: AbortSignal,
): Promise<LocalRuntimeAuthContext | undefined> {
  const current = readAuthContext();
  const accessToken = current?.accessToken?.trim();
  if (!accessToken) return undefined;
  let effectiveAuth: LocalRuntimeAuthContext = { ...current, accessToken };
  const expectedSharedAuth = effectiveAuth;
  try {
    if (forceRefresh) {
      const renewedToken = await (
        dependencies.renewAccessToken ?? ((client) => client.renewAccessToken(signal))
      )(accountClient);
      if (renewedToken && renewedToken !== accessToken) {
        effectiveAuth = { ...current, accessToken: renewedToken };
        writeRefreshedAuthContext(dataDir, effectiveAuth, scope, expectedSharedAuth, dependencies);
      }
    }
    const verifiedAuth = await resolveCompleteAuthContext(
      accountClient,
      effectiveAuth,
      scope,
      dependencies,
      signal,
    );
    if (!verifiedAuth?.realUserID) return effectiveAuth;
    const effectiveToken = verifiedAuth.accessToken?.trim();
    if (!effectiveToken) return undefined;
    writeRefreshedAuthContext(dataDir, verifiedAuth, scope, expectedSharedAuth, dependencies);
    (dependencies.writeVerifiedIdentity ?? writeVerifiedCliAccountIdentity)(
      dataDir,
      scope,
      effectiveToken,
      verifiedAuth,
    );
    return verifiedAuth;
  } catch (error) {
    if (!(error instanceof TuiAuthenticationError)) throw error;
    invalidateRejectedAuthContext(dataDir, scope, effectiveAuth, dependencies);
    return undefined;
  }
}

function writeRefreshedAuthContext(
  dataDir: string,
  auth: LocalRuntimeAuthContext,
  scope: CliAuthScope,
  expectedSharedAuth: LocalRuntimeAuthContext,
  dependencies: CreateTuiRuntimeDependencies,
): void {
  if (dependencies.writeAuthContext) {
    dependencies.writeAuthContext(dataDir, auth, scope);
    return;
  }
  writeCliAuthContext(dataDir, auth, scope, { expectedSharedAuth });
}

async function resolveCompleteAuthContext(
  accountClient: TuiMatrixAccountClient,
  auth: LocalRuntimeAuthContext,
  scope: CliAuthScope,
  dependencies: CreateTuiRuntimeDependencies,
  signal?: AbortSignal,
  reuseKnownIdentity = false,
): Promise<LocalRuntimeAuthContext | undefined> {
  if (dependencies.resolveAuthContext) {
    return dependencies.resolveAuthContext(accountClient, auth, signal);
  }
  if (dependencies.resolveRealUserID) {
    const realUserID = await dependencies.resolveRealUserID(accountClient, auth);
    return realUserID ? { ...auth, realUserID } : auth;
  }
  if (dependencies.completeAuthContext) {
    return dependencies.completeAuthContext(auth, scope);
  }
  if (reuseKnownIdentity && auth.realUserID?.trim()) return auth;
  return accountClient.getAuthContextForAuth(auth, signal);
}

function invalidateRejectedAuthContext(
  dataDir: string,
  scope: CliAuthScope,
  auth: LocalRuntimeAuthContext | undefined,
  dependencies: CreateTuiRuntimeDependencies,
): void {
  const accessToken = auth?.accessToken?.trim();
  if (accessToken) {
    (dependencies.writeRejectedIdentity ?? writeRejectedCliAccountIdentity)(
      dataDir,
      scope,
      accessToken,
    );
  }
  (dependencies.invalidateAuthContext ?? invalidateCliAuthContext)(dataDir, scope);
}

export interface TuiRuntimeShutdownDependencies {
  reportFailure?: (step: string, error: unknown) => void;
  shutdownTimeoutMs?: number;
}

export async function shutdownTuiRuntime(
  runtime: CreatedTuiRuntime,
  dependencies: TuiRuntimeShutdownDependencies = {},
): Promise<boolean> {
  const observability = runtime.observability ?? noopTuiObservability;
  const shutdownStartedAt = performance.now();
  observability.recordStartup({
    phase: 'runtime.shutdown',
    outcome: 'started',
  });
  const reportFailure =
    dependencies.reportFailure ??
    ((step: string, error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[ncode] ${step} cleanup failed: ${message}\n`);
    });
  const shutdownTimeoutMs = normalizeShutdownTimeout(dependencies.shutdownTimeoutMs);
  const shutdownDeadline = shutdownStartedAt + shutdownTimeoutMs;
  const timedOut = Symbol('shutdown timeout');
  let failed = false;
  const cleanup = async (step: string, operation: () => void | Promise<void>): Promise<void> => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      // Invoke every owner in order even when only an immediate cleanup can still finish.
      const operationPromise = Promise.resolve(operation());
      void operationPromise.catch(() => undefined);
      const remainingMs = Math.max(0, shutdownDeadline - performance.now());
      const timeoutPromise =
        remainingMs > 0
          ? new Promise<typeof timedOut>((resolve) => {
              // Keep headless alive until it can publish the bounded shutdown result.
              timeout = setTimeout(() => resolve(timedOut), remainingMs);
            })
          : Promise.resolve(timedOut);
      const result = await Promise.race([operationPromise, timeoutPromise]);
      if (result === timedOut) {
        failed = true;
        reportCleanupTimeout(step, shutdownTimeoutMs);
      }
    } catch (error) {
      failed = true;
      try {
        reportFailure(step, error);
      } catch {
        // A reporting sink must not prevent the remaining owners from closing.
      }
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };

  await cleanup('embedded Runtime', () => runtime.host.apiHost.close());
  await cleanup('shared OAuth watch', () => runtime.shutdownAuth?.());
  await cleanup('Browser provider', () => runtime.browserProvider?.close());
  await cleanup('runtime logging', () => runtime.shutdownLogging());
  observability.recordStartup({
    phase: 'runtime.shutdown',
    outcome: failed ? 'failed' : 'succeeded',
    durationMs: performance.now() - shutdownStartedAt,
  });
  await cleanup('runtime observability', () => observability.flush());
  return failed;

  function reportCleanupTimeout(step: string, timeoutMs: number): void {
    try {
      reportFailure(step, new Error(`Runtime shutdown deadline exceeded after ${timeoutMs}ms`));
    } catch {
      // A reporting sink must not prevent the remaining owners from closing.
    }
  }
}

function errorKind(error: unknown): string {
  if (error instanceof Error && error.name) return error.name;
  return typeof error;
}

function normalizeShutdownTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return DEFAULT_RUNTIME_SHUTDOWN_TIMEOUT_MS;
  }
  return Math.max(0, timeoutMs);
}
