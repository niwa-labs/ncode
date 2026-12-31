import {
  readSessionMinimaxServices,
  resolveBrowserReadV2,
  resolveEffectivePtc,
} from "@mavis/config";
import { DeferredRuntimeConversation } from "@mavis/conversation-contract";
import {
  FsLocalTaskOutputStore,
  LocalQuestionnaireService,
  SqliteLocalBackgroundTaskStore,
  createDeferredLocalAgentRuntimePort,
  createLocalRuntimeHost as createLocalRuntimeHostV1,
  ensureCurrentLocalRuntimeDataMigratedToV2OrThrow,
  isLocalRuntimeStartupExecutionEnabled,
  resolveAgentBashEnvPolicy,
  type DeferredLocalAgentRuntimePort,
  type CreatedLocalRuntimeHost as V1CreatedLocalRuntimeHost,
} from "@mavis/local-runtime";
import { logger } from "@mavis/shared/local-runtime-logging";

import { join } from "node:path";

import { HeadlessChromeBrowserProvider } from "./service/browser-use/headless/headless-chrome-provider.js";

import {
  createBackgroundRuntime,
  type BackgroundRuntime,
} from "./background-runtime.js";
import {
  cleanupFailedV1Startup,
  createDeferredAgentRuntimeTelemetry,
  createV1RuntimeCompatibility,
  withAgentStorageLock,
  type V1RuntimeCompatibility,
} from "./compat/v1/runtime.js";
import { createV2AgentRuntimeManagementPort } from "./local/agent-runtime-port.js";
import { assertHardLinkPublicationSupported } from "./infra/file/jsonl.js";
import { DatabaseClient } from "./infra/db/client.js";
import {
  initializeDatabase,
  type DatabaseInitializationResult,
} from "./infra/db/initialize.js";
import { assertDataDirSupportsHardLinks } from "./infra/file/jsonl.js";
import { createCliService } from "./local/app.js";
import { createBackgroundTasksRetentionPolicy } from "./service/session-system/storage-retention.js";
import { resolveHistoryProviderMode } from "./service/session-system/messages/history/durable-canonical-history-provider.js";
import type {
  CreateLocalRuntimeHostOptions,
  CreatedLocalRuntimeHost,
  LocalRuntimeProductHostOptions,
} from "./local/host-contract.js";
import {
  createDeferredLocalSandboxBashOperationsFactory,
  createRuntimeAgentComposition,
  createRuntimeServices,
  prepareRuntimeServices,
  type AgentCutoverLogEvent,
  type AgentRuntimeOwner,
  type CreateRuntimeServicesOptions,
  type DeferredLocalSandboxBashOperationsFactory,
  type LegacyCustomAgentMaterializationEvent,
  type LegacyIdentityDetachEvent,
  type PreparedRuntimeServices,
  type RuntimeServices,
  type RuntimeServicesTestOverrides,
} from "./services.js";
import {
  joinReleasedNativeTasksWithCanonicalHistory,
  type ReleasedTaskRowSnapshot,
} from "./service/turn-system/execution/steering/native-wait-recovery.js";
import { scheduleLocalBackgroundTaskDelivery } from "@mavis/local-runtime";
import type { NativeTaskWaits } from "./service/turn-system/execution/steering/native-task-waits.js";

const V2_LAYOUT_MIGRATION_RECEIPT_CARRIER = Symbol.for(
  "mavis.local-runtime.v2-layout-migration-receipt",
);

/** @internal Component-scoped overrides used by runtime tests and parity probes. */
export interface LocalRuntimeV2TestOverrides {
  readonly database?: {
    readonly sqlite3ModulePath?: string;
  };
  readonly services?: RuntimeServicesTestOverrides;
}

interface InitializedOwnerRuntime {
  readonly database: DatabaseClient;
  readonly background: BackgroundRuntime;
  readonly services: RuntimeServices;
  readonly disabledLegacyScheduleCount: number;
}

/** Creates a fully initialized local runtime. The returned compatibility `ready` is resolved. */
export function createLocalRuntimeHostV2(
  options: LocalRuntimeProductHostOptions,
): Promise<CreatedLocalRuntimeHost> {
  return createLocalRuntimeHostV2Internal(options, {});
}

/** @internal Direct-module test seam; intentionally absent from the package facade. */
export function createLocalRuntimeHostV2ForTest(
  options: LocalRuntimeProductHostOptions,
  overrides: LocalRuntimeV2TestOverrides = {},
): Promise<CreatedLocalRuntimeHost> {
  return createLocalRuntimeHostV2Internal(options, overrides);
}

function bindAskUserSuppressionProbe(
  apiHost: V1CreatedLocalRuntimeHost["apiHost"],
  turnSystem: InitializedOwnerRuntime["services"]["turnSystem"] | undefined,
): void {
  const turnInspection = turnSystem?.inspection;
  if (!turnInspection?.hasPendingUserSteering) return;
  const hasPendingUserSteering =
    turnInspection.hasPendingUserSteering.bind(turnInspection);
  apiHost.hasPendingUserSteeringProbe = (sessionId) =>
    hasPendingUserSteering(sessionId);
}

/**
 * Native task-wait binding (verdict 09 §1.4), late-bound now that BOTH sides
 * exist: the steering composition's port (durable mode only) and the API host
 * with its background-task service. The port rides onto the host so the task
 * tool runner registers reactive foreground waits, and the task-row
 * projection (read status / promote out of `foreground` inside the committed
 * release pass — §1.5) binds against the same service. V1-only/jsonl hosts
 * keep the port unset: the task tool keeps the legacy always-inline contract.
 */
function bindNativeTaskWaits(
  apiHost: V1CreatedLocalRuntimeHost["apiHost"],
  turnSystem: InitializedOwnerRuntime["services"]["turnSystem"] | undefined,
): void {
  const nativeWaits = turnSystem?.nativeTaskWaits;
  if (!nativeWaits) return;
  apiHost.nativeTaskWaits = nativeWaits;
  // Owner-input wake (owner bug 2026-11-06): a bounded task_output wait parked
  // inside a running Turn must release early when a trusted owner input is
  // accepted — the steer reaches the model in the SAME turn (canon 09), so the
  // read rides the same accepted-owner-input generation the §1.7 executor
  // yield seam probes. Machine deliveries never bump it (§1.2), so a
  // completion notice cannot release the wait. JSONL hosts keep the port unset
  // above and the full-wait behavior here.
  apiHost.backgroundTaskService.bindOwnerInputGeneration((ownerSessionId) =>
    // The durable composition always implements the §1.7 generation; the port
    // types it optional, and a missing probe degrades to a constant (no wake).
    nativeWaits.ownerInputGeneration?.(ownerSessionId) ?? 0,
  );
  (nativeWaits as NativeTaskWaits).bindTaskProjection({
    readTaskStatus: async (taskId) =>
      (await apiHost.backgroundTaskService.get(taskId))?.status,
    promoteTaskRow: async (taskId) => {
      // §1.5: mandatory release projection — a row still marked `foreground`
      // is excluded from the session stop cascade (session-cascade-targets).
      await apiHost.backgroundTaskService.patch(taskId, {
        metadata: { executionMode: "background", releasedFromForegroundAtMs: apiHost.nowMs() },
      });
    },
  });
}

/**
 * Reactive subagents wave 3 crash-recovery join (verdict 09 §1.8): binds the
 * seam outcome of released native task waits with the parent conversations'
 * canonical results exactly once, and re-schedules the background-task
 * terminal notifications that a crash lost after their durable persist (the
 * scheduler retries in memory only). Best-effort: a failed join is reported
 * and retried on the next startup; it can never fail the host.
 */
async function runNativeTaskRecoveryJoin(
  apiHost: V1CreatedLocalRuntimeHost["apiHost"],
  ownerRuntime: InitializedOwnerRuntime,
): Promise<void> {
  const nativeWaits = ownerRuntime.services.turnSystem?.nativeTaskWaits as
    | NativeTaskWaits
    | undefined;
  if (!nativeWaits) return;
  try {
    const report = await joinReleasedNativeTasksWithCanonicalHistory({
      nativeWaits,
      historyMutation: ownerRuntime.services.sessionSystem.sessions.historyMutation,
      listReleasedTaskRows: async (): Promise<readonly ReleasedTaskRowSnapshot[]> => {
        const list = await apiHost.backgroundTaskService.list({
          kinds: ["subagent"],
          limit: 500,
        });
        return list.items
          .filter((task) => typeof task.metadata?.["releasedFromForegroundAtMs"] === "number")
          .map((task) => ({
            taskId: task.taskId,
            ownerSessionId: task.ownerSessionId,
            parentTurnId: readStringMetadata(task.metadata, "parentTurnId"),
            // The tool-call id is a top-level row field, not metadata.
            toolCallId: typeof task.toolCallId === "string" ? task.toolCallId : "",
            ...(typeof task.metadata?.["childSessionId"] === "string"
              ? { childSessionId: String(task.metadata["childSessionId"]) }
              : {}),
            status: task.status,
          }))
          .filter((row) => row.parentTurnId !== "" && row.toolCallId !== "");
      },
    });
    // Rupture "terminal persist до enqueue" (§5.4 №16): terminal rows whose
    // owning process died before the delivery admission — nobody else will
    // deliver them, so this process schedules the wake.
    const lostTerminals =
      await apiHost.backgroundTaskService.listUndeliveredTerminalTasksOfDeadOwners();
    for (const task of lostTerminals) {
      scheduleLocalBackgroundTaskDelivery(apiHost, task.taskId);
    }
    if (lostTerminals.length > 0) {
      logger.info(
        {
          event: "background_task_terminal_delivery_rescheduled",
          count: lostTerminals.length,
        },
        "Rescheduled background task terminal deliveries lost by a previous process",
      );
    }
    void report;
  } catch (error) {
    logger.warn(
      { err: error },
      "Native task recovery join failed; the affected rounds stay visible for the next startup",
    );
  }
}

function readStringMetadata(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string {
  const value = metadata?.[key];
  return typeof value === "string" ? value : "";
}

function bindSandboxPolicyControl(
  apiHost: V1CreatedLocalRuntimeHost["apiHost"],
  sandbox: InitializedOwnerRuntime["services"]["sandbox"],
): void {
  apiHost.readSandboxFilesystemMode = () =>
    sandbox.configSnapshot().filesystem.policy.mode;
  apiHost.applySandboxFilesystemMode = async (mode) => {
    const current = sandbox.configSnapshot();
    await sandbox.applyConfig({
      ...current,
      // The master switch and the level are one decision: `full_access` means
      // no sandbox, and a restricting level cannot take effect while the
      // switch is off (`parseSandboxConfig` normalizes the pair). Setting both
      // keeps the stored config readable instead of leaving it to that
      // normalization to reinterpret later.
      enabled: mode !== "full_access",
      filesystem: { ...current.filesystem, policy: { mode } },
    });
    // Report what the service ended up enforcing rather than what was asked
    // for, so the UI cannot claim a level the backend did not accept.
    return sandbox.configSnapshot().filesystem.policy.mode;
  };
}

function bindV2AgentRuntimeManagementPort(
  agentRuntimePort: DeferredLocalAgentRuntimePort,
  ownerRuntime: InitializedOwnerRuntime,
  agentOwner: AgentRuntimeOwner,
): void {
  agentRuntimePort.bindManagement(
    createV2AgentRuntimeManagementPort({
      application: ownerRuntime.services.agent,
      service: agentOwner.service,
      readSessionAgentRouting: (sessionId) =>
        ownerRuntime.services.sessionSystem.sessions.records.readSessionAgentRouting(
          sessionId,
        ),
      resolveSessionProjectIdentity: (sessionId) =>
        ownerRuntime.services.sessionSystem.projects.service.resolveSessionProjectIdentity(
          sessionId,
        ),
    }),
  );
}

async function createLocalRuntimeHostV2Internal(
  options: LocalRuntimeProductHostOptions,
  overrides: LocalRuntimeV2TestOverrides,
): Promise<CreatedLocalRuntimeHost> {
  await assertDataDirSupportsHardLinks(options.dataDir);
  const compatibility = createV1Compatibility(isV2RuntimeOwner(options));
  // Out-of-the-box Browser tooling (owner bug 2026-11-07): a host that does
  // not inject its own Browser adapter — the mcoded daemon surface has no
  // Electron shell to own one — composes the local headless Chrome provider,
  // so the model's turn catalog carries the Browser tool whenever Browser Use
  // tooling is not explicitly disabled. `beta.browserUseTooling: false` stays
  // the owner's kill switch (the resolved product config defaults the flag
  // ON, and the plugin's `control-in-app-browser` skill must never be visible
  // without its tool). The provider launches Chrome lazily per Browser
  // session: this composition never starts a process, and a machine without
  // any Chrome executable fails the first Browser action with an honest setup
  // error instead of misconfiguring startup.
  let ptcProcessOverride: boolean | undefined;
  let ptcLaunchOverride = false;
  const rawConfigGetter = options.configGetter;
  const effectiveConfigGetter = rawConfigGetter
    ? () => {
        const cfg = rawConfigGetter();
        if (ptcProcessOverride === undefined) return cfg;
        return {
          ...cfg,
          explicitPtc: ptcProcessOverride,
          beta: {
            ...cfg?.beta,
            ptc: ptcProcessOverride,
            runCode: ptcProcessOverride,
          },
        };
      }
    : undefined;
  const defaultBrowserProvider = resolveDefaultBrowserProvider(options);
  const effectiveOptions: LocalRuntimeProductHostOptions = {
    ...options,
    ...(effectiveConfigGetter ? { configGetter: effectiveConfigGetter } : {}),
    ...(defaultBrowserProvider ? { browserAdapter: defaultBrowserProvider } : {}),
  };
  let agentOwner: AgentRuntimeOwner | undefined;
  let v1: V1CreatedLocalRuntimeHost | undefined;
  let legacyClose: (() => Promise<void>) | undefined;
  let ownerRuntime: InitializedOwnerRuntime | undefined;
  const agentRuntimePort: DeferredLocalAgentRuntimePort =
    createDeferredLocalAgentRuntimePort();
  const sandboxOperationsFactory =
    createDeferredLocalSandboxBashOperationsFactory(
      () => options.configGetter?.().sandbox?.enabled ?? false,
      // The rm shim is the PATH half of the destructive-delete guard. Background
      // and managed-foreground bash honor the approved invocation's
      // `permissionExecutionPlan.nativeDelete` so main-session deletes agree
      // with the hosted permission decision, while task sessions
      // (`nativeDelete: false`) and unattributed runs (no plan) stay guarded.
      (plan, sessionId) =>
        resolveAgentBashEnvPolicy(
          options.dataDir,
          undefined,
          () => plan?.nativeDelete !== true,
          readSessionMinimaxServices(sessionId)?.account !== false,
        ),
    );
  const agentTelemetry = createDeferredAgentRuntimeTelemetry();
  let database: DatabaseClient | undefined;
  let preparedServices: PreparedRuntimeServices | undefined;

  const startupStartedAtMs = Date.now();
  const stageTimings: Record<string, number> = {};
  const measureStage = <T>(stage: string, run: () => T): T => {
    const stageStartedAtMs = Date.now();
    try {
      return run();
    } finally {
      stageTimings[stage] = Math.max(0, Date.now() - stageStartedAtMs);
    }
  };
  const measureStageAsync = async <T>(
    stage: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const stageStartedAtMs = Date.now();
    try {
      return await run();
    } finally {
      stageTimings[stage] = Math.max(0, Date.now() - stageStartedAtMs);
    }
  };

  try {
    // 2026-09-03: the startup generation checkpoint (whole-dataDir copy +
    // fingerprint verification for the manual `generation rollback` CLI) was
    // removed from the boot path entirely. Layout migration is additive and
    // schema migration keeps its own SQLite backup, so the extra whole-tree
    // snapshot bought nothing while costing large IO on every cold start
    // (a 17G dataDir starved the 600s bootstrap watchdog six times in a row).
    // The rootless-v2-generation module remains for the CLI, which acquires
    // its own operation fence.
    // Layout migration must complete before the authoritative V2 target is
    // opened.  The services composition below gates all legacy access on the
    // target Agent row count.
    await assertHardLinkPublicationSupported(options.dataDir);
    const completedLayoutMigration = measureStage("layout_migration_ms", () =>
      ensureCurrentLocalRuntimeDataMigratedToV2OrThrow(
        () => options.dataDir,
        options.nowMs,
      ),
    );
    database = measureStage(
      "db_open_ms",
      () =>
        new DatabaseClient({
          dataDir: options.dataDir,
          ...(overrides.database?.sqlite3ModulePath
            ? { sqlite3ModulePath: overrides.database.sqlite3ModulePath }
            : {}),
        }),
    );
    const resolvedDatabase = database;
    const initialization = await measureStageAsync("db_initialize_ms", () =>
      initializeDatabase({
        database: resolvedDatabase,
        dataDir: options.dataDir,
        onMigration: options.onDatabaseMigration,
      }),
    );
    reportLegacySessionRecovery({
      recoveredLegacySessionCount: initialization.recoveredLegacySessionCount,
      degradedLegacySessionCount: initialization.degradedLegacySessionCount,
    });
    reportProjectMigrationRecovery({
      recoveredProjectPreferenceCount:
        initialization.recoveredProjectPreferenceCount,
      skippedSessionProjectRepairCount:
        initialization.skippedSessionProjectRepairCount,
    });
    reportTurnIngressAllocatorRepair(initialization);
    agentOwner = await measureStageAsync("agent_composition_ms", () =>
      createRuntimeAgentComposition({
        db: resolvedDatabase.db,
        dataDir: options.dataDir,
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
        withAgentStorageLock: (operation) =>
          withAgentStorageLock(options.dataDir, operation),
        reportCutover: reportAgentCutover,
        reportIdentityDetach: reportAgentIdentityDetach,
        reportLegacyCustomMaterialization:
          reportLegacyCustomAgentMaterialization,
        facts: agentTelemetry.facts,
      }),
    );
    agentRuntimePort.bindResolver(agentOwner.service);
    preparedServices = compatibility
      ? prepareRuntimeServices({
          db: database.db,
          runtimeOwnerKind: options.runtimeOwnerKind,
        })
      : undefined;
    const configuredOptions = configureV1HostOptions(
      effectiveOptions,
      compatibility,
      agentRuntimePort,
      {
        sandboxOperationsFactory,
        prepared: preparedServices,
      },
    );
    Object.defineProperty(
      configuredOptions,
      V2_LAYOUT_MIGRATION_RECEIPT_CARRIER,
      {
        value: completedLayoutMigration,
        enumerable: false,
        configurable: false,
        writable: false,
      },
    );
    v1 = createLocalRuntimeHostV1(configuredOptions);
    const resolvedV1 = v1;
    agentTelemetry.bind({
      metricsClient: resolvedV1.metricsClient,
      emitBusEvent: (type, payload) =>
        resolvedV1.apiHost.emitBusEvent(type, payload),
    });
    legacyClose = v1.apiHost.close.bind(v1.apiHost);
    await measureStageAsync("v1_host_ready_ms", async () => resolvedV1.ready);

    if (compatibility) {
      if (!preparedServices)
        throw new Error("V2 owner services were not prepared");
      const resolvedPreparedServices = preparedServices;
      const resolvedAgentOwner = agentOwner;
      ownerRuntime = await measureStageAsync("owner_runtime_ms", () =>
        initializeOwnerRuntime({
          v1: resolvedV1,
          compatibility,
          agentOwner: resolvedAgentOwner,
          database: resolvedDatabase,
          sandboxOperationsFactory,
          prepared: resolvedPreparedServices,
          disabledLegacyScheduleCount:
            initialization.disabledLegacyScheduleCount,
          ...(initialization.backup.created
            ? { backupToKeep: initialization.backup.fileName }
            : {}),
          options: effectiveOptions,
          overrides,
        }),
      );
      ownerRuntime.background.registerMaintenance(
        "migration-backup-retention",
        async () => initialization.pruneBackups?.(),
      );
      bindV2AgentRuntimeManagementPort(
        agentRuntimePort,
        ownerRuntime,
        agentOwner,
      );
      bindV2AgentLifecycle(v1.apiHost, ownerRuntime.services.agent);
      // Decision v3: late-bind the ask_user suppression probe now that the
      // V2 Turn system exists. V1-only hosts (and partial test graphs) keep
      // the probe unset, which means never suppress.
      bindAskUserSuppressionProbe(v1.apiHost, ownerRuntime.services.turnSystem);
      // Native task-wait binding (verdict 09 §1.4): same late binding — the
      // durable steering composition's port rides onto the API host with its
      // task-row projection; jsonl/V1-only hosts keep the legacy contract.
      bindNativeTaskWaits(v1.apiHost, ownerRuntime.services.turnSystem);
      // Reactive subagents wave 3 (verdict 09 §1.8/§5.4 №16): the crash-
      // recovery join — finalize prepared releases into the seam, close the
      // parents' released rounds with the KNOWN seam notes, reschedule the
      // terminal notifications a crash lost, and report unconsumed owner
      // inputs. Runs before the host accepts submissions, so no live turn can
      // race the join; jsonl hosts have no native binding and skip it.
      await runNativeTaskRecoveryJoin(v1.apiHost, ownerRuntime);
      // Same late binding for the sandbox policy: only the owner service can
      // re-initialize the platform backend, so hosts without it report the
      // sandbox as unmanaged instead of writing a mode nothing enforces.
      bindSandboxPolicyControl(v1.apiHost, ownerRuntime.services.sandbox);
      // §2.1: the per-session permission-mode registry rides onto the V1 API
      // host so the V1 permission seam and the child-Session creation points
      // read the SAME instance the Turn system locks and the CliService
      // binds. V1-only hosts keep it unset (process mode everywhere).
      v1.apiHost.sessionPermissionModes = ownerRuntime.services.sessionPermissionModes;
      v1.apiHost.sessionPtcModes = ownerRuntime.services.sessionPtcModes;
      const forkMutation = ownerRuntime.services.applications.session.conversationMutation;
      v1.apiHost.forkTaskSession = async (input) => forkMutation.forkTaskSession(input);
    }
    const cliService = ownerRuntime
      ? createCliService({
          ...ownerRuntime.services,
          ...(ownerRuntime.background.storageSmartCleanup
            ? { storageSmartCleanup: ownerRuntime.background.storageSmartCleanup }
            : {}),
          ptcMode: {
            getPtcMode: () => ({
              enabled:
                ptcProcessOverride ??
                resolveEffectivePtc(rawConfigGetter?.() ?? {}).mode === "ptc",
              launchOverride: ptcLaunchOverride,
            }),
            setPtcMode: (enabled, setOptions) => {
              ptcProcessOverride = enabled;
              if (setOptions?.launchOverride === true) {
                ptcLaunchOverride = true;
              }
              return enabled;
            },
          },
        })
      : undefined;

    const close = createSharedClose({
      ownerRuntime,
      closeV1: legacyClose,
      agentOwner,
      agentTelemetry,
      v1,
      database,
      defaultBrowserProvider,
    });
    const ownerCompromiseGuard = createRuntimeOwnerCompromiseGuard(
      ownerRuntime,
      close,
    );
    ownerCompromiseGuard.assertHealthy();
    v1.apiHost.close = close;

    // A fresh profile has no primary Agent row until the detached builtin recovery
    // completes. Gate owner channels on that milestone without making either
    // builtin or Channel recovery part of core Runtime readiness.
    const channelStartupStartedAtMs = Date.now();
    const channelStartup = startChannelSubsystemAfterOwnerAgentDefinitions(
      ownerRuntime,
      resolvedV1.apiHost,
      ownerRuntime
        ? () =>
            reportDetachedOwnerChannelStartupTiming(
              startupStartedAtMs,
              channelStartupStartedAtMs,
              stageTimings,
              initialization,
            )
        : undefined,
    );
    if (!ownerRuntime) {
      // Legacy/non-owner hosts retain their established fail-closed startup contract.
      try {
        await measureStageAsync("channel_startup_ms", () => channelStartup);
      } catch (error) {
        reportStartupTimings({
          totalMs: Math.max(0, Date.now() - startupStartedAtMs),
          stages: stageTimings,
          initialization,
          outcome: "failed",
        });
        throw error;
      }
      reportStartupTimings({
        totalMs: Math.max(0, Date.now() - startupStartedAtMs),
        stages: stageTimings,
        initialization,
        outcome: "ready",
      });
    }
    ownerCompromiseGuard.publish();
    ownerRuntime?.background.startMaintenance();

    const appVersion = options.appVersion?.trim() || undefined;
    logger.info(
      {
        event: "local_runtime_v2_boot",
        ...(appVersion ? { app_version: appVersion } : {}),
        ...(options.runtimeOwnerKind
          ? { runtimeOwnerKind: options.runtimeOwnerKind }
          : {}),
        ...(options.runtimeMode ? { runtimeMode: options.runtimeMode } : {}),
      },
      "local-runtime-v2 host ready",
    );

    return createStartedHost(v1, ownerRuntime, cliService, v1.ready);
  } catch (error) {
    compatibility?.failConversation(error);
    await cleanupFailedStartup({
      ownerRuntime,
      v1,
      closeV1: legacyClose,
      agentOwner,
      agentTelemetry,
      database,
      defaultBrowserProvider,
    });
    throw error;
  }
}

function createV1Compatibility(
  ownsV2Runtime: boolean,
): V1RuntimeCompatibility | undefined {
  if (!ownsV2Runtime) return undefined;
  return createV1RuntimeCompatibility(new DeferredRuntimeConversation(), {
    createQuestionnaireService: (host) =>
      new LocalQuestionnaireService(host.apiHost.questionnaireServiceDeps()),
  });
}

async function startChannelSubsystemAfterOwnerAgentDefinitions(
  ownerRuntime: InitializedOwnerRuntime | undefined,
  apiHost: V1CreatedLocalRuntimeHost["apiHost"],
  onOwnerChannelStartupSettled?: () => void,
): Promise<void> {
  try {
    if (
      ownerRuntime &&
      !(await ownerRuntime.services.builtinAgentDefinitionsReady)
    )
      return;
    await apiHost.startChannelSubsystem();
  } catch (error) {
    if (!ownerRuntime) throw error;
    try {
      logger.error(
        {
          event: "rootless_im_startup_detached_rejected",
          error_code: runtimeOwnerErrorCode(error),
        },
        "Detached Rootless IM startup rejected after core Runtime became ready",
      );
    } catch {
      // Channel-only diagnostics cannot compromise an otherwise ready Runtime.
    }
  } finally {
    if (ownerRuntime) onOwnerChannelStartupSettled?.();
  }
}

function reportDetachedOwnerChannelStartupTiming(
  startupStartedAtMs: number,
  channelStartupStartedAtMs: number,
  stageTimings: Record<string, number>,
  initialization: DatabaseInitializationResult,
): void {
  stageTimings.channel_startup_ms = Math.max(
    0,
    Date.now() - channelStartupStartedAtMs,
  );
  reportStartupTimings({
    totalMs: Math.max(0, Date.now() - startupStartedAtMs),
    stages: stageTimings,
    initialization,
    outcome: "ready",
  });
}

function createStartedHost(
  v1: V1CreatedLocalRuntimeHost,
  ownerRuntime: InitializedOwnerRuntime | undefined,
  cliService: ReturnType<typeof createCliService> | undefined,
  ready: Promise<void>,
): CreatedLocalRuntimeHost {
  return {
    ...v1,
    ...(ownerRuntime ? { application: ownerRuntime.services.application } : {}),
    ...(cliService ? { cliService } : {}),
    apiHost: v1.apiHost,
    ready,
    ...(ownerRuntime
      ? {
          notifyAuthContextChanged: (authState) =>
            ownerRuntime.services.notifyAuthContextChanged(authState),
        }
      : {}),
  };
}

interface RuntimeOwnerCompromiseGuard {
  assertHealthy(): void;
  publish(): void;
}

function createRuntimeOwnerCompromiseGuard(
  ownerRuntime: InitializedOwnerRuntime | undefined,
  close: () => Promise<void>,
): RuntimeOwnerCompromiseGuard {
  const identity = ownerRuntime?.background.clients.runtimeOwnerIdentity;
  if (!identity)
    return { assertHealthy: () => undefined, publish: () => undefined };

  let published = false;
  let startupFailure: Error | undefined;
  let compromiseClose: Promise<void> | undefined;
  const unsubscribe = identity.onCompromised((error) => {
    if (!published) {
      startupFailure ??= error;
      return;
    }
    compromiseClose ??= closeCompromisedRuntime(
      identity.instanceId,
      error,
      close,
    );
  });
  const assertHealthy = (): void => {
    if (!startupFailure) return;
    unsubscribe();
    throw startupFailure;
  };
  return {
    assertHealthy,
    publish: () => {
      assertHealthy();
      published = true;
    },
  };
}

async function closeCompromisedRuntime(
  instanceId: string,
  error: Error,
  close: () => Promise<void>,
): Promise<void> {
  logger.error(
    {
      event: "runtime_owner_lease_compromised",
      instance_id: instanceId,
      error_code: runtimeOwnerErrorCode(error),
    },
    "V2 Runtime owner lease compromised; closing Runtime",
  );
  try {
    await close();
  } catch (closeError: unknown) {
    logger.error(
      {
        event: "runtime_owner_compromise_close_failed",
        instance_id: instanceId,
        error_code: runtimeOwnerErrorCode(closeError),
      },
      "V2 Runtime failed to close after owner lease compromise",
    );
  }
}

function runtimeOwnerErrorCode(error: unknown): string {
  if (!error || typeof error !== "object" || !("code" in error))
    return "UNKNOWN";
  const code = error.code;
  return typeof code === "string" && code.length > 0 ? code : "UNKNOWN";
}

function isV2RuntimeOwner(options: CreateLocalRuntimeHostOptions): boolean {
  return (
    (options.runtimeOwnerKind === "electron" &&
      options.capabilities?.electronHost === true) ||
    ((options.runtimeOwnerKind === "cli" ||
      options.runtimeOwnerKind === "tui") &&
      options.capabilities?.cliEmbedded === true)
  );
}

export { createLocalRuntimeHostV2 as createLocalRuntimeHost };

/**
 * Emits one structured line accounting for every blocking startup stage.
 *
 * Restart latency after an update install is dominated by this path, and until
 * now the only local evidence was the gap between unrelated log lines. The line
 * is always emitted — including the fast no-migration case — so a slow start can
 * be compared against a normal one instead of only being visible when it hurts.
 *
 * `outcome` distinguishes a runtime that actually reached readiness from one
 * that died during channel startup, so a failed restart is never mistaken for a
 * fast one.
 */
function reportStartupTimings(input: {
  readonly totalMs: number;
  readonly stages: Readonly<Record<string, number>>;
  readonly initialization: DatabaseInitializationResult;
  readonly outcome: "ready" | "failed";
}): void {
  const { backup, pendingVersions, pendingNcodeMigrations, timings } = input.initialization;
  try {
    logger.info(
      {
        outcome: input.outcome,
        total_ms: input.totalMs,
        ...input.stages,
        ...(timings
          ? {
              db_initialize_backup_ms: timings.backupMs,
              db_initialize_migrations_ms: timings.migrationsMs,
              db_initialize_schema_check_ms: timings.schemaCheckMs,
            }
          : {}),
        pending_migration_count: pendingVersions?.length ?? 0,
        ...(pendingVersions && pendingVersions.length > 0
          ? { pending_migration_versions: pendingVersions }
          : {}),
        ...(pendingNcodeMigrations && pendingNcodeMigrations.length > 0
          ? { pending_ncode_migrations: pendingNcodeMigrations }
          : {}),
        backup_created: backup?.created === true,
        ...(backup?.created
          ? {
              backup_copy_ms: backup.backupMs,
              backup_integrity_ms: backup.integrityMs,
              ...(backup.sizeBytes === undefined
                ? {}
                : { backup_size_bytes: backup.sizeBytes }),
            }
          : {}),
      },
      "local-runtime-v2 startup timings",
    );
  } catch {
    // Startup diagnostics are strictly observational: never let a malformed or
    // partially populated initialization result prevent the runtime from
    // starting.
  }
}

function reportLegacySessionRecovery(result: {
  readonly recoveredLegacySessionCount: number;
  readonly degradedLegacySessionCount: number;
}): void {
  if (
    result.recoveredLegacySessionCount <= 0 &&
    result.degradedLegacySessionCount <= 0
  )
    return;
  logger.warn(
    result,
    "local-runtime-v2 recovered or degraded malformed Session records before migration",
  );
}

function reportProjectMigrationRecovery(result: {
  readonly recoveredProjectPreferenceCount: number;
  readonly skippedSessionProjectRepairCount: number;
}): void {
  if (
    result.recoveredProjectPreferenceCount <= 0 &&
    result.skippedSessionProjectRepairCount <= 0
  ) {
    return;
  }
  logger.warn(
    result,
    "local-runtime-v2 skipped malformed Project migration data",
  );
}

function reportTurnIngressAllocatorRepair(result: {
  readonly repairedTurnIngressAllocator?: DatabaseInitializationResult["repairedTurnIngressAllocator"];
  readonly turnIngressAllocatorRepairError?: DatabaseInitializationResult["turnIngressAllocatorRepairError"];
}): void {
  if (result.repairedTurnIngressAllocator) {
    logger.warn(
      { ...result.repairedTurnIngressAllocator },
      "local-runtime-v2 raised a lagging Turn sequence allocator high-water",
    );
  }
  if (result.turnIngressAllocatorRepairError) {
    logger.warn(
      { error: result.turnIngressAllocatorRepairError },
      "local-runtime-v2 could not repair the Turn sequence allocator; retrying on next startup",
    );
  }
}

function reportAgentCutover(event: AgentCutoverLogEvent): void {
  const fields = {
    migration_id: event.migrationId,
    ...(event.collisionMigrationId
      ? { collision_migration_id: event.collisionMigrationId }
      : {}),
    phase: event.phase,
    status: event.status,
    source_kind: event.sourceKind,
    target_kind: event.targetKind,
    conflict_count: event.conflictCount,
    mapping: event.mapping,
    reference_counts: event.referenceCounts,
    source_row_count: event.sourceRowCount,
    imported_row_count: event.importedRowCount,
    recovered_timestamp_count: event.recoveredTimestampCount,
    recoveries: event.recoveries,
    target_row_count: event.targetRowCount,
    duration_ms: event.durationMs,
    ...(event.failureStep ? { failure_step: event.failureStep } : {}),
    ...(event.secondaryFailureStep
      ? { secondary_failure_step: event.secondaryFailureStep }
      : {}),
    ...(event.skipCode ? { skip_code: event.skipCode } : {}),
    ...(event.errorCode ? { error_code: event.errorCode } : {}),
  };
  if (event.status === "failed") {
    logger.error(fields, "V2 Agent cutover failed");
    return;
  }
  logger.info(fields, "V2 Agent cutover");
}

/**
 * Startup-only detached-identity record. The fields are deliberately bounded:
 * no Persona, Prompt, Memory, credential, avatar URL, or error text reaches
 * runtime logs.
 */
function reportAgentIdentityDetach(event: LegacyIdentityDetachEvent): void {
  const fields = {
    event: "legacy_builtin_identity_detach",
    agent_name: event.agentName,
    phase: event.phase,
    outcome: event.outcome,
    ...(event.asset ? { asset: event.asset } : {}),
    ...(event.action ? { action: event.action } : {}),
    ...(event.avatarDecision ? { avatar_decision: event.avatarDecision } : {}),
  };
  if (event.outcome === "failed") {
    logger.error(fields, "V2 Agent identity detach failed");
    return;
  }
  logger.info(fields, "V2 Agent identity detach");
}

function reportLegacyCustomAgentMaterialization(
  event: LegacyCustomAgentMaterializationEvent,
): void {
  if (event.kind === "summary") {
    reportLegacyCustomAgentMaterializationSummary(event);
    return;
  }
  reportLegacyCustomAgentMaterializationAgent(event);
}

function reportLegacyCustomAgentMaterializationSummary(
  event: Extract<
    LegacyCustomAgentMaterializationEvent,
    { readonly kind: "summary" }
  >,
): void {
  const fields = {
    event: "legacy_custom_agent_materialization_summary",
    materialized: event.materialized,
    canonical_identity_reconciled: event.canonicalIdentityReconciled,
    already_canonical: event.alreadyCanonical,
    not_legacy: event.notLegacy,
    invalid: event.invalid,
    failed: event.failed,
    receipt_completed: event.receiptCompleted,
  };
  if (event.invalid > 0 || event.failed > 0) {
    logger.warn(fields, "V2 legacy Custom Agent materialization incomplete");
    return;
  }
  logger.info(fields, "V2 legacy Custom Agent materialization summary");
}

function reportLegacyCustomAgentMaterializationAgent(
  event: Extract<
    LegacyCustomAgentMaterializationEvent,
    { readonly kind: "agent" }
  >,
): void {
  const deferred = event.outcome === "invalid" || event.outcome === "failed";
  const fields = {
    event: deferred
      ? "legacy_custom_agent_materialization_deferred"
      : "legacy_custom_agent_materialization",
    agent_name: event.agentName,
    outcome: event.outcome,
    identity_source: event.identitySource,
    recovered_fields: event.recoveredFields,
    ...(event.errorCode ? { error_code: event.errorCode } : {}),
    ...(event.stage ? { stage: event.stage } : {}),
    ...(event.reason ? { reason: event.reason } : {}),
  };
  if (deferred) {
    logger.warn(fields, "V2 legacy Custom Agent materialization deferred");
    return;
  }
  logger.info(fields, "V2 legacy Custom Agent materialization");
}

function configureV1HostOptions(
  options: LocalRuntimeProductHostOptions,
  compatibility: V1RuntimeCompatibility | undefined,
  agentRuntimePort: DeferredLocalAgentRuntimePort,
  owners: {
    readonly sandboxOperationsFactory: DeferredLocalSandboxBashOperationsFactory;
    readonly prepared: PreparedRuntimeServices | undefined;
  },
): CreateLocalRuntimeHostOptions {
  const { sandboxOperationsFactory, prepared } = owners;
  const {
    browserAdapter,
    browserToolExposure,
    promptConfigKey,
    systemPromptOverrides,
    subscriptionQuota,
    ...v1Options
  } = options;
  void browserAdapter;
  void browserToolExposure;
  void promptConfigKey;
  void systemPromptOverrides;
  void subscriptionQuota;
  // V2 owns the channel startup point: the V1 shell must build stores, APIs,
  // runner and registries without restoring a single transport.
  if (compatibility) {
    if (!prepared)
      throw new Error(
        "V2 owner services were not prepared before V1 construction",
      );
    return {
      ...compatibility.configureHostOptions(
        { ...v1Options, agentRuntimePort, sandboxOperationsFactory },
        agentRuntimePort,
        prepared.v1,
      ),
      deferChannelStartup: true,
    };
  }
  return {
    ...v1Options,
    agentResolver: agentRuntimePort,
    agentRuntimePort,
    sandboxOperationsFactory,
    deferChannelStartup: true,
  };
}

function bindV2AgentLifecycle(
  apiHost: V1CreatedLocalRuntimeHost["apiHost"],
  agent: RuntimeServices["agent"],
): void {
  apiHost.ensureBuiltinAgents = async () => {
    await agent.ensureBuiltinDefinitionsForPhase2();
  };
  apiHost.retryBuiltinGreetings = () => Promise.resolve();
}

function createBrowserUseServiceOptions(
  options: CreateLocalRuntimeHostOptions,
): NonNullable<CreateRuntimeServicesOptions["browserUse"]> {
  return {
    ...(options.browserAdapter ? { adapter: options.browserAdapter } : {}),
    ...(options.browserToolExposure
      ? { toolExposure: options.browserToolExposure }
      : {}),
  };
}

async function initializeOwnerRuntime(input: {
  readonly v1: V1CreatedLocalRuntimeHost;
  readonly compatibility: V1RuntimeCompatibility;
  readonly agentOwner: AgentRuntimeOwner;
  readonly database: DatabaseClient;
  readonly prepared: PreparedRuntimeServices;
  readonly disabledLegacyScheduleCount: number;
  readonly backupToKeep?: string;
  readonly options: CreateLocalRuntimeHostOptions;
  readonly overrides: LocalRuntimeV2TestOverrides;
  readonly sandboxOperationsFactory: DeferredLocalSandboxBashOperationsFactory;
}): Promise<InitializedOwnerRuntime> {
  const {
    v1,
    compatibility,
    agentOwner,
    database,
    prepared,
    backupToKeep,
    options,
    overrides,
    sandboxOperationsFactory,
  } = input;
  let background: BackgroundRuntime | undefined;
  let services: RuntimeServices | undefined;

  try {
    const startupExecutionEnabled = isLocalRuntimeStartupExecutionEnabled(
      options.startupExecutionPolicy,
    );
    const electronOwner = options.runtimeOwnerKind === "electron";
    background = await createBackgroundRuntime({
      db: database.db,
      dataDir: v1.dataDir,
      logger,
      metrics: v1.metricsClient,
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
      restorePersistedJobExecution: startupExecutionEnabled,
      isStorageCleanupEnabled: () =>
        options.configGetter?.().smartCleanup?.enabled !== false,
      readStorageRetentionSettings: () =>
        options.configGetter?.().storageRetention,
      reclaimDatabaseSpace: (controls) => database.reclaimFreePages(controls),
      ...(backupToKeep ? { backupToKeep } : {}),
      // W10 atomic scheduler swap (state/w08.md closure №1): in the durable
      // hybrid default the croner Scheduler is NOT constructed at all — the
      // cron wake lives on the ONE pi scheduler (CronJobBridge); three
      // schedulers never live. jsonl compatibility mode keeps the legacy
      // scheduler.
      enableScheduler:
        electronOwner && resolveHistoryProviderMode() !== "durable",
    });
    services = await createRuntimeServices({
      db: database.db,
      dataDir: v1.dataDir,
      logger,
      ...(background.clients.scheduler
        ? { scheduler: background.clients.scheduler }
        : {}),
      metrics: v1.metricsClient,
      eventBus: background.clients.eventBus,
      forkWorktree: background.clients.forkWorktree,
      compatibility: {
        create: () => compatibility.createServiceCompatibility(v1, options),
      },
      prepared,
      agentService: agentOwner.service,
      promptFileReader: agentOwner.promptFileReader,
      ...(options.configSource ? { configSource: options.configSource } : {}),
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
      recoverPersistedState: startupExecutionEnabled,
      greetingEnabled: electronOwner && startupExecutionEnabled,
      runtimeOwnerKind: options.runtimeOwnerKind,
      ...(options.appVersion?.trim()
        ? { appVersion: options.appVersion.trim() }
        : {}),
      // Per-session durable history (owner decision 2026-11-18): the host
      // that owns the shared system log (the mcoded daemon) passes it down;
      // embedded hosts stay per-session only.
      ...(options.ownsSystemLog !== undefined
        ? { ownsSystemLog: options.ownsSystemLog }
        : {}),
      browserUse: createBrowserUseServiceOptions(options),
      ...(options.promptConfigKey
        ? { promptConfigKey: options.promptConfigKey }
        : {}),
      capabilityProfile: options.capabilityProfile,
      systemPromptOverrides: options.systemPromptOverrides,
      subscriptionQuota: options.subscriptionQuota,
      getRunawayGuardConfig: options.getRunawayGuardConfig,
      ...(options.getToolResultCompactionConfig
        ? {
            getToolResultCompactionConfig:
              options.getToolResultCompactionConfig,
          }
        : {}),
      runtimeOwnerIdentity: background.clients.runtimeOwnerIdentity,
      sandboxOperationsFactory,
      ...sandboxRuntimeOptions(options),
      ...(overrides.services ? { overrides: overrides.services } : {}),
    });
    const ownedServices = services;
    for (const policy of ownedServices.sessionSystem.storageRetentionPolicies) {
      background.registerRetentionPolicy(policy);
    }
    background.registerRetentionPolicy(
      createBackgroundTasksRetentionPolicy({
        tasks: new SqliteLocalBackgroundTaskStore(v1.dataDir, options.nowMs ?? Date.now),
        outputs: new FsLocalTaskOutputStore(v1.dataDir),
        logger,
      }),
    );

    await background.start();
    await services.ready();
    return {
      database,
      background,
      services,
      disabledLegacyScheduleCount: input.disabledLegacyScheduleCount,
    };
  } catch (error) {
    await closeOwnerResources(background, services, "startup cleanup");
    throw error;
  }
}

function sandboxRuntimeOptions(
  options: CreateLocalRuntimeHostOptions,
): Pick<Parameters<typeof createRuntimeServices>[0], "sandboxConfig"> {
  const sandboxConfig = options.configGetter?.().sandbox;
  return sandboxConfig ? { sandboxConfig } : {};
}

interface RuntimeResourceState {
  readonly ownerRuntime: InitializedOwnerRuntime | undefined;
  readonly closeV1: (() => Promise<void>) | undefined;
  readonly agentOwner: AgentRuntimeOwner | undefined;
  readonly agentTelemetry: { close(): void };
  readonly v1: V1CreatedLocalRuntimeHost | undefined;
  readonly database: DatabaseClient | undefined;
  /** The host-owned default provider (see resolveDefaultBrowserProvider). */
  readonly defaultBrowserProvider: { close(): Promise<void> } | undefined;
}

function createSharedClose(state: RuntimeResourceState): () => Promise<void> {
  let closePromise: Promise<void> | undefined;
  return () => {
    if (!closePromise) {
      state.v1?.apiHost.beginShutdown();
      closePromise = closeRuntime(state);
    }
    return closePromise;
  };
}

async function closeRuntime({
  ownerRuntime,
  closeV1,
  agentOwner,
  agentTelemetry,
  v1,
  database,
  defaultBrowserProvider,
}: RuntimeResourceState): Promise<void> {
  let firstError: unknown;
  await stopV1Producers(v1, (error) => {
    firstError ??= error;
  });
  await closeOwnerResources(
    ownerRuntime?.background,
    ownerRuntime?.services,
    "close",
    (error) => {
      firstError ??= error;
    },
  );
  try {
    agentTelemetry.close();
  } catch (error) {
    firstError ??= error;
  }
  try {
    agentOwner?.close();
  } catch (error) {
    firstError ??= error;
  }
  try {
    await closeV1?.();
  } catch (error) {
    firstError ??= error;
  }
  try {
    database?.close();
  } catch (error) {
    firstError ??= error;
  }
  try {
    // The composed-by-default Browser provider is HOST-owned (unlike an
    // injected adapter, whose owner closes it): dispose its Chrome sessions
    // with the runtime that created it.
    await defaultBrowserProvider?.close();
  } catch (error) {
    firstError ??= error;
  }
  if (firstError !== undefined) throw firstError;
}

async function closeOwnerResources(
  background: BackgroundRuntime | undefined,
  services: RuntimeServices | undefined,
  operation: "startup cleanup" | "close",
  recordError?: (error: unknown) => void,
): Promise<void> {
  const steps: Array<[string, () => void | Promise<void>]> = [
    ["stop_background", () => background?.stop()],
    ["close_services", () => services?.close()],
    ["close_background", () => background?.close()],
  ];
  for (const [cleanupStep, step] of steps) {
    try {
      await step();
    } catch (err) {
      recordError?.(err);
      try {
        logger.warn(
          { cleanupStep, err },
          `local-runtime-v2 ${operation} failed`,
        );
      } catch {
        // Resource cleanup and the original runtime failure remain primary.
      }
    }
  }
}

async function cleanupFailedStartup({
  ownerRuntime,
  v1,
  closeV1,
  agentOwner,
  agentTelemetry,
  database,
  defaultBrowserProvider,
}: RuntimeResourceState): Promise<void> {
  await stopV1Producers(v1, (error) => {
    try {
      logger.warn(
        { cleanupStep: "stop_v1_producers", err: error },
        "local-runtime-v2 startup cleanup failed",
      );
    } catch {
      // Continue cleanup.
    }
  });
  await closeOwnerResources(
    ownerRuntime?.background,
    ownerRuntime?.services,
    "startup cleanup",
  );
  try {
    agentTelemetry.close();
  } catch (error) {
    try {
      logger.warn(
        { cleanupStep: "close_agent_telemetry", err: error },
        "local-runtime-v2 startup cleanup failed",
      );
    } catch {
      // Continue cleanup.
    }
  }
  try {
    agentOwner?.close();
  } catch (error) {
    try {
      logger.warn(
        { cleanupStep: "close_agent_owner", err: error },
        "local-runtime-v2 startup cleanup failed",
      );
    } catch {
      // Keep running cleanup even when reporting the owner failure fails.
    }
  }
  await cleanupFailedV1Startup(v1, closeV1, (cleanupStep, err) => {
    try {
      logger.warn(
        { cleanupStep, err },
        "local-runtime-v2 startup cleanup failed",
      );
    } catch {
      // Continue cleanup even when reporting itself fails.
    }
  });
  try {
    database?.close();
  } catch (error) {
    try {
      logger.warn(
        { cleanupStep: "close_database", err: error },
        "local-runtime-v2 startup cleanup failed",
      );
    } catch {
      // Continue cleanup.
    }
  }
  try {
    await defaultBrowserProvider?.close();
  } catch (error) {
    try {
      logger.warn(
        { cleanupStep: "close_default_browser_provider", err: error },
        "local-runtime-v2 startup cleanup failed",
      );
    } catch {
      // Continue cleanup.
    }
  }
}

/**
 * The out-of-the-box Browser adapter for hosts without an injected one.
 * Construction is synchronous and starts no process — Chrome launches lazily
 * per Browser session — so a machine without Chrome still boots; the first
 * Browser action reports the honest setup error. Ownership: the HOST closes
 * this provider (an injected adapter stays owned by its injectors, whose
 * lifecycle the TUI/daemon shells already manage).
 */
function resolveDefaultBrowserProvider(
  options: LocalRuntimeProductHostOptions,
): HeadlessChromeBrowserProvider | undefined {
  if (options.browserAdapter) return undefined;
  const config = options.configGetter?.();
  const configured = config?.beta?.browserUseTooling;
  if (configured === false) return undefined;
  const chromePath =
    process.env.NCODE_CHROME_PATH?.trim() ||
    process.env.MCODE_CHROME_PATH?.trim() ||
    config?.browser?.chromePath?.trim();
  const useSwiftShader =
    (process.env.NCODE_BROWSER_USE_SWIFTSHADER ?? process.env.MCODE_BROWSER_USE_SWIFTSHADER)
      ?.trim()
      .toLowerCase() === "true";
  const headlessEnv = (process.env.NCODE_BROWSER_HEADLESS ?? process.env.MCODE_BROWSER_HEADLESS)
    ?.trim()
    .toLowerCase();
  const headless =
    headlessEnv === "true" || headlessEnv === "false"
      ? headlessEnv === "true"
      : config?.browser?.headless;
  const browserReadV2 = resolveBrowserReadV2(config?.beta?.browserReadV2);
  return new HeadlessChromeBrowserProvider({
    dataDir: options.dataDir,
    chromeForTestingDir: join(options.dataDir, "browser", "chrome-for-testing"),
    ...(chromePath ? { chromePath } : {}),
    ...(browserReadV2 ? { browserReadV2: true } : {}),
    ...(headless === false ? { headless: false } : {}),
    ...(useSwiftShader
      ? {
          extraArgs: [
            "--use-gl=angle",
            "--use-angle=swiftshader",
            "--enable-unsafe-swiftshader",
          ],
        }
      : {}),
  });
}

async function stopV1Producers(
  v1: V1CreatedLocalRuntimeHost | undefined,
  recordError: (error: unknown) => void,
): Promise<void> {
  const steps: Array<() => void | Promise<void>> = [
    () => v1?.apiHost.cronRuntime.stop(),
    () => v1?.apiHost.shutdownChannelSubsystem(),
  ];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      recordError(error);
    }
  }
}
