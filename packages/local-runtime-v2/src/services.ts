import { createNetworkRecovery } from "@mavis/agent-core/pi-turn-runner";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  createPtcScriptHost,
  readPtcScriptCatalog,
  renderPtcScriptCatalog,
  type PtcScriptHost,
  type PtcScriptRoots,
  type PtcSkillRootInput,
} from "@mavis/agent-tools";
import { readConfiguredSkillRoots, type LocalRuntimeConfig } from "@mavis/local-runtime";
import { logger as runtimeLogger } from "@mavis/shared/local-runtime-logging";
import {
  ManagedSkillReceipts,
  type ManagedSkillReceiptStore,
} from "@mavis/shared/local-runtime-managed-skills";
import { resolveBunnyHomeDir } from "@mavis/shared/local-runtime-paths";
import { composeBunnyUnlessUnavailable } from "./application/session/bunny-availability.js";
import {
  bindLateBunnyOwners,
  type LateBunnyPorts,
} from "./application/session/bunny-composition.js";
import { scopeCoordinatorTurnExtensions } from "./application/session/coordinator-turn-scope.js";
import { createRuntimeAssignmentExecutionExtension } from "./application/session/assignment-snapshot-product.js";
import { withAssignmentTurnSettlement } from "./application/session/assignment-turn-settlement.js";
import { createTurnAgentKindResolver } from "./application/session/turn-agent-kind.js";
import { agentHomeDirectories } from "./application/session/agent-homes.js";
import {
  bunnyMemoryRoot,
  createBunnyFirstLookupDispatchCheck,
  type BunnyFirstLookupDispatchCheck,
  createBunnyMediaDescriptionRepository,
  createBunnyRoundBudgetExtension,
} from "./service/bunny/index.js";
import { createAssignmentPermissionDecisions } from "./service/assignment/index.js";
import {
  createProtectedRootDecisions,
  readLocalPermissionMode,
  runtimeStateProtectedRoots,
} from "./service/permission/index.js";
import type { BunnyDb } from "./infra/db/bunny-store.js";
import { createMiniAppControlExtension } from "@mavis/agent-extension";
import type {
  AgentExtension,
  InternalTurnPromptReadRegistry,
} from "@mavis/agent-runtime";
import type { PromptSuggestionRemotePolicy, RunawayGuardOverride } from "@mavis/config";
import {
  currentBetaResolutionContext,
  getRuntimeRegion,
  isLocalSourceProvenanceEnabled,
  resolveBetaFeature,
} from "@mavis/config";
import type { RuntimeConversation } from "@mavis/conversation-contract";
import type { CompactionBufferState } from "@mavis/context-compaction";
import { ContextOperationStore } from "./service/turn-system/compaction/context-operation-store.js";
import type {
  GlobalEvent,
  GlobalEventInput,
} from "@mavis/shared/global-events";
import { isOrdinaryQuestionnaireResponseOrigin } from "@mavis/shared/questionnaire";
import { createGoalBudgetSummaryExtension } from "./application/agent/goal-budget-summary-reminder.js";
import { createGoalFinalReply } from "./application/agent/goal-final-reply.js";
import {
  combineLocalTurnToolPolicyGuards,
  createGoalBudgetToolPolicyGuard,
} from "./application/agent/goal-budget-tool-policy.js";
import { createGoalVerificationTranscriptReader } from "./application/agent/goal-verification-transcript.js";
import { createRequestMediaEncodingExtension } from "./application/agent/request-media-extension.js";
import { parseRequestMediaConfig } from "@mavis/config";
import { createRuntimeSourceReferenceExtension } from "./application/agent/source-reference-extension.js";
import {
  createQueryCollapseKeyResolver,
  type ConversationApplication,
  type UserMessageTurnDelivery,
} from "./application/conversation/index.js";
import { createRuntimeMessageDelivery } from "./application/conversation/runtime-message-delivery.js";
import {
  AgentApplication,
  AppError,
  closeRuntimeServiceOwnersAfterFailure,
  composeRuntimeGlobalEventWriter,
  createRuntimePluginHookAuthNotifier,
  createRuntimePluginHookConfig,
  createAgentSessionPorts,
  createGoalEvaluatorVerifier,
  createGoalSubagentVerifierRuntime,
  createRuntimeAgentApplication,
  createRuntimeBrowserUseComposition,
  createRuntimePluginSessionLifecycle,
  createRuntimeServicesLifecycle,
  createRuntimeSkillApplication,
  initializeApplications,
  isCommandLineRuntimeOwner,
  ModelProviderApplication,
  ownsElectronRuntimeCapabilities,
  type ForkWorktreePort,
  type GoalSubagentVerifierRuntime,
  type RuntimeApplications,
  type RuntimeSkillApplication,
} from "./application/index.js";
import { AdvisorCoordinationGuard } from "./application/session/advisor-coordination.js";
import { createRuntimeQueueSelection } from "./application/session/runtime-queue-selection.js";
import { createForkState } from "./application/session/conversation-fork-state.js";
import {
  createProductionConversationMutationWorkflow,
  unavailableForkWorktree,
} from "./application/session/conversation-mutation-workflow.js";
import { createMemoryRecallAdmissionPolicy } from "./application/session/memory-recall-admission.js";
import { createHostSessionMiniAppLifecycle } from "./application/session/miniapp-host.js";
import { resolvePluginServiceLogger } from "./application/session/plugin-service-logger.js";
import type { LocalRuntimeApplication } from "./application/session/process-local-application-contract.js";
import { composeProcessLocalApplication } from "./application/session/process-local-composition.js";
import { initializeRuntimeServicePromptSupport } from "./application/session/runtime-prompt-support.js";
import {
  createRuntimeAgentReferenceProjection,
  createServiceWorkspace,
  resolveServicesCompatibility,
} from "./application/session/runtime-services-composition.js";
import {
  createProductionSessionComposition,
  type ProductionSessionComposition,
} from "./application/session/runtime-session-composition.js";
import { createRuntimeUserApplications } from "./application/session/runtime-user-applications.js";
import {
  sessionActivityFor,
  type SessionActivityApplication,
} from "./application/session/activity-application.js";
import { bindTaskAgentBindingCapture } from "./application/session/task-agent-ready-inventory.js";
import {
  createSessionTurnLifecycleEvents,
  type SessionTurnLifecycleEventObserver,
} from "./application/session/turn-lifecycle-event-observer.js";
import {
  createApprovedTitleHandler,
  createConsumedSteeringHandler,
  createQueueWakeFailureReporter,
  createTurnSystemMessageDelivery,
  createTurnTitleReviewHandler,
  describeError,
  reportRootBestEffortFailure,
} from "./application/session/turn-message-delivery.js";
import type {
  V1ServiceCompatibility,
  V1ServiceFactory,
} from "./compat/v1/runtime.js";
import type { AppDb } from "./infra/db/client.js";
import type { EventBusClient } from "./infra/event-bus/index.js";
import type { RuntimeOwnerIdentity } from "./infra/runtime-owner/index.js";
import type { SchedulerClient } from "./infra/scheduler/index.js";
import {
  AgentFavorites,
  type LocalAgentService,
} from "./service/agent/index.js";
import type {
  BrowserUseService,
  BrowserUseServiceOptions,
} from "./service/browser-use/index.js";
import {
  initializeRuntimeCanvas,
  type CanvasService,
} from "./service/canvas/index.js";
import {
  initializeOptionalChannelSystem,
  LegacyCredentialMigrationReceipt,
  type ChannelSystemOwner,
} from "./service/channel-system/index.js";
import {
  initializeContentSafetyService,
  reviewBlocks,
  SAFETY_SCENE,
  type ContentSafetyService,
} from "./service/content-safety/index.js";
import { serverReviewEnabledFromEnvironment } from "./service/content-safety/transport/review-mode.js";
import {
  createOptionalRuntimeCronTurnDelivery,
  createRuntimeCronSessionPorts,
  hasActiveCronSessionOwner,
  initializeCronService,
  type CronMetricsClient,
  type CronService,
  type CronSessionPorts,
  type CronTurnDeliveryPort,
  type InitializedCronService,
} from "./service/cron/index.js";
import {
  createRuntimeInspector,
  type ComposedInspector,
} from "./service/llm-context-inspector/index.js";
import {
  initializeMcpServiceWithOAuth,
  pluginMcpAuthDependencies,
  type InitializedMcpService,
  type McpAuthFacade,
  type McpSettingsService,
} from "./service/mcp/index.js";
import {
  composeMiniAppRuntimeCapability,
  createDeferredRuntimeOwnersLifecycle,
  resolveRuntimeMiniAppOptions,
  type RuntimeMiniAppServiceOptions,
  type RuntimeMiniAppServices,
} from "./service/miniapp/index.js";
import {
  createLocalModelSystemConfigPort,
  ModelFavoritesPreference,
  resolveLocalRuntimeModelKey,
  type ModelSystemOwner,
} from "./service/model-system/index.js";
import type { PinService } from "./service/pin/index.js";
import {
  bindConversationMutationPlanState,
  createPlanEntryReaders,
  createPlanEntrySubmissionPreparation,
  initializePlanService,
  type PlanService,
} from "./service/plan/index.js";
import {
  createPluginNameReservations,
  initializePluginService,
  SkillEnabledState,
  type InitializedPluginService,
  type PluginServiceLogger,
} from "./service/plugin-system/index.js";
import {
  bindRuntimeServicePromptLifecycle,
  createRuntimePromptAuthNotifier,
  withRuntimePromptSupportRollback,
  type LocalPromptFileReader,
  type RuntimePromptSupport,
} from "./service/prompt-config/index.js";
import {
  composeLocalSandboxService,
  type DeferredLocalSandboxBashOperationsFactory,
  type LocalSandboxService,
} from "./service/sandbox/index.js";
import {
  BUNNY_DATABASE_DIR,
  BUNNY_TRASH_DIR,
  ComposerSendBehaviorPreference,
  createCoordinatorRoster,
  createSessionAuxiliaryUsageFileStore,
  createSessionAuxiliaryUsageRegistry,
  initializeSessionApplicationSystem,
  sessionIsCoordinator,
  type CoordinatorRoster,
  type InitializedSessionApplicationSystem,
  type SessionAuxiliaryUsageRegistry,
  type SessionLifecycleService,
  type SessionSystemOwner,
} from "./service/session-system/index.js";
import {
  AgentHostTurnCapabilityLifecycle,
  CliSunsetNotice,
  ContextStubStore,
  ToolAdmissionController,
  combineAgentEventObservers,
  composeTurnAdmissionPolicies,
  composeTurnSubmissionPreparations,
  createGoalTurnSubmissionPreparation,
  createLocalAgentHost,
  createSessionLLMRetryEventObserver,
  createSessionPtcModeFileStore,
  createSessionPtcModeRegistry,
  isStructuralGuardsEnabled,
  type SessionPtcModeRegistry,
  type StructuralStallEvent,
  type ThinkerAdvisorBridge,
  type ThinkerAdvisorRequestClearer,
  type ThinkerAdvisorRequestConsumer,
  type ThinkerRawStreamSnapshot,
  contextResetSessions,
  normalizePtcScriptSpecifier,
  report,
  requireHarnessHistory,
  type HarnessPluginHookConfig,
  type LocalAgentHostComposition,
  type PtcScriptCatalogInjection,
  type PtcScriptCatalogLoader,
  type PtcSessionStore,
  type PtcSessionStoreLogger,
  GlobalInstructions,
  hasPriorityUserQueueItem,
  initializeTurnSystem,
  readLocalInstructionSources,
  requireAgentRuntime,
  requireTurnSystem,
  type ToolResultCompactionConfig,
	type TurnSystemOwner,
	type SystemPromptOverrides,
	createSessionCacheWarming,
	createPromptSuggestionService,
	type PromptSuggestionTurnPort,
} from "./service/turn-system/index.js";
import {
  createSessionPermissionModeFileStore,
  createSessionPermissionModeRegistry,
  type SessionPermissionModeRegistry,
} from "./service/permission/session-permission-mode.js";
import {
  createSessionToolPolicyFileStore,
  createSessionToolPolicyRegistry,
  type SessionToolPolicyRegistry,
} from "./service/permission/session-tool-policy.js";
import {
  createSessionContextStrategyFileStore,
  createSessionContextStrategyRegistry,
  type SessionContextStrategyRegistry,
} from "./service/turn-system/context-structurer/index.js";
import { createSessionToolPolicyGuard } from "./application/agent/session-tool-policy-guard.js";
import { resolvePromptSuggestionEnabled } from "@mavis/config";
import { createLogger } from "@mavis/logging";
import { ActiveTurnPrefixRegistry } from "@mavis/harness";

const promptSuggestionLog = createLogger("mcode:prompt-suggestion");
const servicesLog = createLogger("mcode:runtime");
import { createDurableHistoryCacheWarmUsageSink } from "./service/turn-system/agent-host/cache-warming/durable-usage-sink.js";
import { withProductTurnDriver } from "./service/turn-system/agent-host/driver/index.js";
import {
  createDurableHistoryStorage,
  resolveHistoryProviderMode,
  type DurableHistoryStorage,
} from "./service/session-system/messages/history/durable-canonical-history-provider.js";
import {
  createStandaloneNativeForeground,
  openDurableRuntimeOrchestration,
  type RuntimeOrchestration,
} from "./service/orchestration/runtime-orchestration.js";
import { createRuntimeDelegationSteeringComposition } from "./service/turn-system/execution/steering/runtime-delegation-steering.js";
import { composeV1Conversation } from "./service/v1-conversation-compat/index.js";
import type { WorkspaceSystem } from "./service/workspace/index.js";

export {
  createRuntimeAgentComposition,
  type AgentCutoverLogEvent,
  type AgentRuntimeOwner,
  type LegacyCustomAgentMaterializationEvent,
  type LegacyIdentityDetachEvent,
} from "./service/agent/index.js";
export {
  createDeferredLocalSandboxBashOperationsFactory,
  type DeferredLocalSandboxBashOperationsFactory,
} from "./service/sandbox/index.js";
export interface RuntimeServices extends RuntimeMiniAppServices {
  readonly bunny?: any;
  readonly worklines?: any;
  readonly assignments?: any;
  /** V2 Agent owner and cross-capability Agent workflows. */
  readonly agent: AgentApplication;
  readonly safety: ContentSafetyService;
  /**
   * Per-session permission-mode registry (spec §2.1): ONE instance per
   * runtime process, shared by the turn system (lock), the permission check
   * seam (consumption), the CliService surface (bind/set/get) and the child
   * Session creation points (inherit).
   */
  readonly sessionPermissionModes: SessionPermissionModeRegistry;
  /**
   * Per-session built-in tool policy registry (`minimax-code/toolPolicy`):
   * ONE instance per runtime process, shared by the turn tool catalog
   * (exposure), the dispatch guard, the CliService surface (bind/get) and the
   * child Session creation points (inherit).
   */
  readonly sessionToolPolicy: SessionToolPolicyRegistry;
  /**
   * Per-session context-strategy registry (`contextMode` + `stages`):
   * ONE instance per runtime process, shared by the context structurer,
   * CliService createSession/sendMessage/set/get, and session deletion.
   */
  readonly sessionContextStrategies: SessionContextStrategyRegistry;
  /** Per-session auxiliary usage ledger for built-in agents (Thinker, Advisor, Compaction). */
  readonly sessionAuxiliaryUsage: SessionAuxiliaryUsageRegistry;
  /** Shared per-session anti-duplicate guard for Advisor consultations; cleared on session disposal. */
  readonly advisorCoordinationGuard: AdvisorCoordinationGuard;
  /** Shared immutable CAS store for admission-time tool-output stubs & warm-cache fork inheritance. */
  readonly contextStubStore: ContextStubStore;
  /** Shared per-session adaptive tool-output admission controller (fork-inherited & cleared on disposal). */
  readonly toolAdmissionController: ToolAdmissionController;
  /** Binds Thinker's raw Worker stream reader for Advisor (`A4`) once AgentHost creates the manager. */
  readonly onThinkerRawStreamReady?: (
    reader: (sessionId: string) => ThinkerRawStreamSnapshot | undefined,
  ) => void;
  /** Binds Thinker's pending advisor-request consumer (`guarded` / `adaptive` mode) once AgentHost creates the manager. */
  readonly onThinkerAdvisorRequestReady?: (consumer: ThinkerAdvisorRequestConsumer) => void;
  /** Binds Thinker's pending advisor-request clearer (`adaptive` mode) once AgentHost creates the manager. */
  readonly onThinkerAdvisorClearerReady?: (clearer: ThinkerAdvisorRequestClearer) => void;
  /** Binds the unified Thinker <-> Advisor bridge once AgentHost creates the manager. */
  readonly onThinkerAdvisorBridgeReady?: (bridge: ThinkerAdvisorBridge) => void;
  /** Routes Upgrade 2a structural stall detections into the shared AdvisorCoordinationGuard. */
  readonly onStructuralStall?: (event: StructuralStallEvent) => void;
  /**
   * Per-session PTC override registry (`--ptc` / `/ptc`):
   * ONE in-memory instance per runtime process, shared across turn PTC gates,
   * CliService get/set, child/fork inheritance, and session deletion.
   */
  readonly sessionPtcModes: SessionPtcModeRegistry;
  /** Reads the live or persisted ready background-compaction buffer for a session. */
  readonly getCompactionBuffer: (sessionId: string) => Promise<CompactionBufferState | undefined>;
  /** In-flight parent turn prefix registry for warm-cache `task(fork: true)` children. */
  readonly activeTurnPrefixes: ActiveTurnPrefixRegistry;
  readonly canvas: CanvasService;
  /** Electron-only scheduled execution capability; absent on embedded CLI. */
  readonly cron?: CronService;
  readonly cronDelivery?: CronTurnDeliveryPort;
  readonly globalEvents: Pick<EventBusClient<GlobalEvent>, "subscribe">;
  /** V1-owned Git implementation exposed through the V2 Desktop controller. */
  readonly managedWorktrees: V1ServiceCompatibility["managedWorktrees"];
  /** One V2 Workspace owner for Git and HTML previews. */
  readonly workspace: WorkspaceSystem;
  readonly sessionSystem: SessionSystemOwner;
  readonly pinService: PinService;
  readonly globalInstructions: GlobalInstructions;
  readonly agentFavorites: AgentFavorites;
  readonly composerSendBehavior: ComposerSendBehaviorPreference;
  /** Electron-only channel feedback capability; absent on embedded CLI. */
  readonly channelSystem?: ChannelSystemOwner;
  readonly turnSystem: TurnSystemOwner;
  /** V2-owned Browser Use policy, per-Session state, tools, and UI context. */
  readonly browserUse: BrowserUseService;
  /** Application use cases consumed by generated Desktop HTTP controllers. */
  readonly conversation: ConversationApplication;
  /** Required production Session/Queue/Project use cases. */
  readonly applications: RuntimeApplications;
  /** Process-local product surface implemented by the v2 owner. */
  readonly application: LocalRuntimeApplication;
  readonly sessionActivity?: SessionActivityApplication;
  readonly plugin: InitializedPluginService["plugin"];
  readonly mcp: McpSettingsService;
  readonly mcpRuntime: InitializedMcpService["runtime"];
  readonly mcpAuth?: McpAuthFacade;
  readonly modelSystem: ModelSystemOwner;
  readonly modelProviderApplication: ModelProviderApplication;
  readonly skill: RuntimeSkillApplication;
  readonly sandbox: LocalSandboxService;
  /** Development-only LLM Context Inspector; absent when the build hides it. */
  readonly llmContextInspector?: ComposedInspector["service"];
  /** W10 durable mode: the ONE pi scheduler composition (goal/background/cron/roster bridges). */
  readonly orchestration?: RuntimeOrchestration;
  notifyAuthContextChanged(
    authState?: "pending" | "authenticated" | "logged_out",
  ): void | Promise<void>;
  /** True after builtins are durably ensured and legacy custom materialization has settled. */
  readonly builtinAgentDefinitionsReady: Promise<boolean>;
  /** Completes service recovery after shared background infrastructure starts. */
  ready(): Promise<void>;
  close(): Promise<void>;
}
export interface RuntimeServicesTestOverrides {
  readonly cron?: {
    readonly sessionPorts?: CronSessionPorts;
    readonly turnDelivery?: CronTurnDeliveryPort;
  };
  /** @internal Read-only observation seam for native AgentHost capability integration tests. */
  readonly inspectTurnCapabilities?: (
    lifecycle: AgentHostTurnCapabilityLifecycle,
  ) => void;
  readonly sandbox?: {
    readonly descriptors?: Parameters<
      typeof composeLocalSandboxService
    >[0]["sandboxDescriptors"];
  };
}
export interface CreateRuntimeServicesOptions
  extends RuntimeMiniAppServiceOptions {
  readonly db: AppDb;
  readonly logger?: PluginServiceLogger;
  readonly scheduler?: SchedulerClient;
  readonly metrics?: CronMetricsClient & {
    gauge?(name: string, value: number, labels?: Record<string, string>): void;
  };
  readonly eventBus: EventBusClient<GlobalEvent>;
  readonly compatibility: V1ServiceCompatibility | V1ServiceFactory;
  /** Raw product Browser provider. Policy and composition remain entirely V2-owned. */
  readonly browserUse?: Pick<
    BrowserUseServiceOptions,
    "adapter" | "toolExposure"
  >;
  /** Prepared before V1 construction in production; omission is a test-only convenience. */
  readonly prepared?: PreparedRuntimeServices;
  /** AgentRuntimeOwner creates and closes this service outside the graph. */
  readonly agentService: LocalAgentService;
  /** Shared encrypted-template cache created by AgentRuntimeOwner. */
  readonly promptFileReader?: LocalPromptFileReader;
  /** Infrastructure-owned Git capability injected by the runtime composition boundary. */
  readonly forkWorktree?: ForkWorktreePort;
  readonly dataDir: string;
  readonly configSource?: "default" | "explicit";
  readonly nowMs?: () => number;
  readonly recoverPersistedState?: boolean;
  /** Composition owner mode; CLI omits Electron-only capabilities. */
  readonly runtimeOwnerKind?: string;
  /**
   * Owner decision 2026-11-18 (per-session durable history): this runtime
   * owns the shared SYSTEM log (the mcoded daemon — the runtime that owns
   * scheduling, delegation steering and the orchestration bridges). Embedded
   * runtimes (off-mode TUI/exec/ACP) omit it: their writes land in the
   * per-session files alone, and the hub features stay on the daemon.
   */
  readonly ownsSystemLog?: boolean;
  /** Electron-owned fixed key for encrypted Desktop Prompt bundles. */
  readonly promptConfigKey?: Uint8Array;
  /** Client capability ceiling; omitted owners retain the shared legacy surface. */
  readonly capabilityProfile?: "cli";
  /** Launch-scoped main-Agent prompt overrides; process memory only. */
  readonly systemPromptOverrides?: SystemPromptOverrides;
  /** Electron owns greeting dispatch; embedded CLI only seeds V2 Agent/Root rows. */
  readonly greetingEnabled?: boolean;
  /** Live optional Runaway Guard override injected by the owning product. */
  readonly getRunawayGuardConfig?: () => RunawayGuardOverride | undefined;
  /** Live remote rollout policy for the next-message suggestion. */
  readonly getPromptSuggestionPolicy?: () => PromptSuggestionRemotePolicy | undefined;
  /** See `CreateLocalRuntimeHostOptions.promptSuggestionSurface`. */
  readonly promptSuggestionSurface?: boolean;
  /** True when the owning surface renders mid-stream recovery as two assistant messages. */
  readonly partialStreamRecoverySurface?: boolean;
  /** Live ToolResult compaction thresholds injected by the owning product. */
  readonly getToolResultCompactionConfig?: () =>
    | ToolResultCompactionConfig
    | undefined;
  readonly subscriptionQuota?: (input: { provider: string; modelId: string; signal?: AbortSignal }) => Promise<{ resetAtMs?: number } | undefined>;
  readonly runtimeOwnerIdentity: RuntimeOwnerIdentity;
  readonly sandboxOperationsFactory?: DeferredLocalSandboxBashOperationsFactory;
  readonly sandboxConfig?: Parameters<
    typeof composeLocalSandboxService
  >[0]["sandboxConfig"];
  readonly overrides?: RuntimeServicesTestOverrides;
}
type ResolvedCreateRuntimeServicesOptions = Omit<
  CreateRuntimeServicesOptions,
  "compatibility"
> & {
  readonly compatibility: V1ServiceCompatibility;
};

export interface RuntimePtcStoreBinding {
  bind(store: PtcSessionStore | undefined): void;
  notifyContextReset(sessionId: string): void;
  readonly forkState: {
    copySession(input: {
      readonly sourceSessionId: string;
      readonly targetSessionId: string;
      readonly throughAssistantMessageId?: string;
    }): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
  };
}

export interface PreparedRuntimeServices {
  readonly ptcStoreBinding: RuntimePtcStoreBinding;
  readonly skillEnabledState: SkillEnabledState;
  readonly legacyCredentialMigrationReceipt: LegacyCredentialMigrationReceipt;
  readonly cliSunsetNotice: CliSunsetNotice;
  readonly v1: {
    readonly skillEnabledState: SkillEnabledState;
    readonly runLegacyImCredentialMigration: LegacyCredentialMigrationReceipt["run"];
    readonly cliSunsetNotice: CliSunsetNotice;
  };
}

export function prepareRuntimeServices(options: {
  readonly db: AppDb;
  readonly runtimeOwnerKind?: string;
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
}): PreparedRuntimeServices {
  const ptcStoreBinding = createRuntimePtcStoreBinding(options.logger);
  const skillEnabledState = new SkillEnabledState(options.db);
  const legacyCredentialMigrationReceipt = new LegacyCredentialMigrationReceipt(
    options.db,
  );
  const cliSunsetNotice = new CliSunsetNotice(options.db);
  return {
    ptcStoreBinding,
    skillEnabledState,
    legacyCredentialMigrationReceipt,
    cliSunsetNotice,
    v1: {
      skillEnabledState,
      runLegacyImCredentialMigration: (action) =>
        legacyCredentialMigrationReceipt.run(action),
      cliSunsetNotice,
    },
  };
}
interface RuntimeServiceState {
  closed: boolean;
  /** Bound after owner initialization; greeting events remain best-effort until then. */
  agentApplication?: AgentApplication;
}

interface InitializedRuntimeServiceOwners {
  readonly plan: PlanService;
  readonly turnSystem: TurnSystemOwner;
  /** Electron-only scheduled execution capability; absent on embedded CLI. */
  readonly cron: InitializedCronService | undefined;
  readonly plugin: ReturnType<typeof initializePluginService>;
  readonly miniAppComposition: RuntimeMiniAppComposition;
  readonly mcp: InitializedMcpService;
  readonly agentApplication: AgentApplication;
  readonly runtimeConversation: RuntimeConversation;
  readonly applications: RuntimeApplications;
  readonly sessionApplications: InitializedSessionApplicationSystem;
}

type RuntimeMiniAppComposition = Awaited<
  ReturnType<typeof composeMiniAppRuntimeCapability>
>;

/**
 * Builds SessionSystem, the Plugin service, optional Channel/Cron owner
 * capabilities, AgentHost, and TurnSystem over that graph.
 */
export async function createRuntimeServices(
  creation: CreateRuntimeServicesOptions,
): Promise<RuntimeServices> {
  const compatibility = resolveServicesCompatibility(creation.compatibility);
  const options: ResolvedCreateRuntimeServicesOptions = {
    ...creation,
    compatibility,
  };
  const browserUseComposition = createRuntimeBrowserUseComposition(options);
  const prepared = options.prepared ?? prepareRuntimeServices(options);
  const optionsWithPrepared: ResolvedCreateRuntimeServicesOptions = {
    ...options,
    prepared,
  };
  const nowMs = options.nowMs ?? Date.now;
  const processStartedAtMs = nowMs();
  // Ш1 (per-session model, owner decision 2026-11-18): the runtime's durable
  // history = ONE OWN log per session (`durable-history/sessions/<id>/`) plus
  // a ROUTING storage worker; runtimes with `ownsSystemLog` (the mcoded
  // daemon) additionally own the shared SYSTEM log (the legacy monolith) that
  // carries the orchestration substrate. The DURABLE provider is the W10
  // hybrid default; the explicit `MCODE_HISTORY_PROVIDER=jsonl` compatibility
  // mode opens nothing and keeps the exact legacy composition. The
  // session-system close() disposes it (durableHistory is passed down).
  // Cross-process exclusion is per SESSION file: another live runtime owning
  // a DIFFERENT session no longer blocks this one (the single-log era's
  // fail-fast now applies only to the same session, or to a second daemon on
  // the system log).
  const durableHistory =
    resolveHistoryProviderMode() === "durable"
      ? await createDurableHistoryStorage({
          dataDir: options.dataDir,
          ownsSystemRoot: options.ownsSystemLog === true,
        })
      : undefined;
  // W10 atomic scheduler swap (state/w08.md closure №1): in durable mode the
  // cron wake lives on the ONE pi scheduler through the CronJobBridge and the
  // croner Scheduler must NOT also be injected — three schedulers never live.
  if (durableHistory && options.scheduler) {
    throw new Error(
      "Durable composition refuses an injected croner Scheduler client: the cron wake is owned by the durable orchestration bridge (three schedulers must never live); drop the scheduler option or select MCODE_HISTORY_PROVIDER=jsonl",
    );
  }
  const ownerLifecycle = createDeferredRuntimeOwnersLifecycle();
  const skillReceipts = new ManagedSkillReceipts();
  const state: RuntimeServiceState = { closed: false };
  // §2.1: the ONE per-process registry. The Turn probe is late-bound (the
  // Turn system does not exist yet) so `bind` can refuse a mode change under
  // a running Turn from the very first Session.
  const sessionPermissionTurnProbe: {
    read?: (sessionId: string) => boolean;
  } = {};
  const sessionPermissionModes = createSessionPermissionModeRegistry({
    store: createSessionPermissionModeFileStore(options.dataDir),
    isTurnActive: (sessionId) => sessionPermissionTurnProbe.read?.(sessionId) === true,
  });
  // The ONE per-process built-in tool policy registry (ACP
  // `minimax-code/toolPolicy`): exposure filter + dispatch guard + CliService
  // bind/get + child-Session inherit all read this instance. Backed by a
  // per-Session sidecar store: an embedded runtime (off-mode ACP, one process
  // per session) restores a Session's ceiling across cold load/resume instead
  // of widening it to legacy. The Turn probe is the permission-mode one:
  // a CHANGING bind is refused under a running Turn, so a narrowing lands
  // between Turns and composite paths re-read the live ceiling per call.
  const sessionToolPolicy = createSessionToolPolicyRegistry({
    store: createSessionToolPolicyFileStore(options.dataDir),
    isTurnActive: (sessionId) => sessionPermissionTurnProbe.read?.(sessionId) === true,
  });
  const sessionContextStrategies = createSessionContextStrategyRegistry({
    store: createSessionContextStrategyFileStore(options.dataDir),
  });
  const sessionAuxiliaryUsage = createSessionAuxiliaryUsageRegistry({
    store: createSessionAuxiliaryUsageFileStore(options.dataDir),
    nowMs,
  });
  const thinkerRawStreamHolder: {
    read?: (sessionId: string) => ThinkerRawStreamSnapshot | undefined;
  } = {};
  const thinkerAdvisorRequestHolder: {
    consume?: ThinkerAdvisorRequestConsumer;
    clear?: ThinkerAdvisorRequestClearer;
  } = {};
  const thinkerAdvisorBridgeHolder: {
    bridge?: ThinkerAdvisorBridge;
  } = {};
  const advisorCoordinationGuard = new AdvisorCoordinationGuard();
  const contextStubStore = new ContextStubStore({
    stateDir: path.join(options.dataDir, "v2", "context-stubs"),
    nowMs,
  });
  const toolAdmissionController = new ToolAdmissionController();
  const sessionPtcModes = createSessionPtcModeRegistry({
    store: createSessionPtcModeFileStore(options.dataDir),
  });
  const compactionBuffers = new Map<string, CompactionBufferState>();
  const compactionOperations = new ContextOperationStore(
    path.join(options.dataDir, "context-operations"),
  );
  const getCompactionBuffer = async (
    sessionId: string,
  ): Promise<CompactionBufferState | undefined> => {
    const live = compactionBuffers.get(sessionId);
    if (live !== undefined) return live;
    try {
      const ready = await compactionOperations.readyStore(sessionId).load();
      if (!ready) return undefined;
      return {
        status: "ready",
        ...(ready.outcome.summarizedSteps !== undefined
          ? { steps: ready.outcome.summarizedSteps }
          : {}),
        tokensBefore: ready.outcome.tokensBefore,
        estimatedTokensAfter: ready.outcome.estimatedTokensAfter,
      };
    } catch {
      return undefined;
    }
  };
  const activeTurnPrefixes = new ActiveTurnPrefixRegistry();
  // W10: the durable orchestration composition (the ONE pi scheduler over the
  // gated SYSTEM storage + the goal/background/cron/roster bridges), with the
  // fail-closed session→conversation resolver minting one pi conversation per
  // product session. Owner decision 2026-11-18: the orchestration substrate
  // is a SYSTEM-log capability — the mcoded daemon opens it, embedded
  // runtimes (off-mode TUI/exec/ACP) run turns on their per-session files
  // without the hub features, loudly.
  const nativeForegroundEnabled =
    isCommandLineRuntimeOwner(options.runtimeOwnerKind) &&
    (process.env.NCODE_FOREGROUND_EXECUTOR ?? process.env.MCODE_FOREGROUND_EXECUTOR) !==
      "agent-loop";
  const orchestration = durableHistory?.system
    ? await openDurableRuntimeOrchestration({
        durableSystem: durableHistory.system,
        nativeForeground: nativeForegroundEnabled,
        db: options.db,
        nowMs,
        metrics: options.metrics,
      })
    : undefined;
  const standaloneForeground =
    !orchestration?.orchestration.foregroundLoop && nativeForegroundEnabled
      ? createStandaloneNativeForeground({ nowMs })
      : undefined;
  const foregroundLoop =
    orchestration?.orchestration.foregroundLoop ??
    standaloneForeground?.foregroundLoop;
  if (durableHistory && !durableHistory.system) {
    servicesLog.warn(
      "durable per-session mode without the system log: orchestration (goals, background tasks, cron), delegation steering and the usage mirror live on the daemon-owned system log; this runtime serves plain turns on its per-session files",
      { dataDir: options.dataDir },
    );
  }
  // The swapped cron scheduler client (bridge-backed); undefined keeps the
  // legacy injected scheduler in jsonl compatibility mode.
  const schedulerOverride = orchestration?.scheduler;
  const sandbox = initializeRuntimeSandbox(options);
  const { bindSessionSystem, inspector } =
    await createRuntimeInspector(options);
  const writeGlobalEvent = createServiceGlobalEventWriter(
    { ...options, ptcStoreBinding: prepared.ptcStoreBinding },
    state,
    browserUseComposition.service,
    sandbox,
  );
  const workspace = createServiceWorkspace(writeGlobalEvent);
  const turnCapabilities = new AgentHostTurnCapabilityLifecycle();
  options.overrides?.inspectTurnCapabilities?.(turnCapabilities);
  const safetyServerReviewEnabled =
    options.compatibility.safety.serverReviewEnabled ??
    (() => serverReviewEnabledFromEnvironment());
  const safety = initializeContentSafetyService({
    review: options.compatibility.safety.review,
    serverReviewEnabled: safetyServerReviewEnabled,
  });
  const globalInstructions = new GlobalInstructions(options.dataDir);
  const promptSupport = await initializeRuntimeServicePromptSupport({
    ...options,
    promptConfig: options.compatibility.promptConfig,
    plugin: options.compatibility.plugin,
  });
  const { promptConfig, promptSnapshots, internalTurnPromptReads } =
    promptSupport;
  const agentSessionPorts = createAgentSessionPorts(options.agentService);
  const serviceLogger = resolvePluginServiceLogger(options.logger);
  const readAgentHostConfig =
    options.compatibility.agentHost.preparation.configBuilder.config;
  const coordinatorRoster = await readRuntimeCoordinatorRoster(
    options.agentService,
    serviceLogger,
  );
  let productionSessionComposition: ProductionSessionComposition;
  try {
    productionSessionComposition = createProductionSessionComposition({
      ...options,
      baseProduct: options.compatibility.agentHost,
      compatibility: options.compatibility.sessionV2,
      refreshOfficialModels:
        options.compatibility.modelProvider?.refreshOfficialModels,
      safety,
      logger: serviceLogger,
      nowMs,
      publishGlobalEvent: writeGlobalEvent,
      agentSessionPorts,
      coordinatorRoster,
      modelConfig: createLocalModelSystemConfigPort(readAgentHostConfig),
      agentReferenceProjection: createRuntimeAgentReferenceProjection(
        options.compatibility,
        options.agentService,
        serviceLogger,
      ),
      inspector,
      internalTurnPromptReads,
      miniappAvailable: resolveRuntimeMiniAppOptions(options) !== undefined,
      browserUse: browserUseComposition.service,
      promptSnapshots,
      globalInstructions,
      sessionToolPolicy,
      sessionContextStrategies,
      sessionAuxiliaryUsage,
      getThinkerRawStream: (sessionId) => thinkerRawStreamHolder.read?.(sessionId),
      consumePendingAdvisorRequest: (sessionId) =>
        thinkerAdvisorRequestHolder.consume?.(sessionId),
      clearPendingAdvisorRequest: (sessionId) =>
        thinkerAdvisorRequestHolder.clear?.(sessionId),
      getThinkerAdvisorBridge: () => thinkerAdvisorBridgeHolder.bridge,
      advisorCoordinationGuard,
      sessionPtcModes,
      ...(durableHistory ? { durableHistory } : {}),
    });
  } catch (error) {
    coordinatorRoster.close?.();
    throw error;
  }
  bindSessionSystem(productionSessionComposition.sessionSystem);
  const {
    bunnyStore,
    bunnyDb,
    product,
    preparation,
    modelSystem,
    modelProviderApplication,
    sessionSystem,
    pinService,
    archiveTitleModel,
    facts,
  } = productionSessionComposition;
  const lateBunny = bindLateBunnyOwners(sessionSystem.coordinatorOwnership, {
    metrics: options.metrics,
    nowMs,
    trajectory: product.runner?.evalReporterFactory,
  });
  const { planEntryEnabled, agentPlanEntryEnabled } = createPlanEntryReaders(
    product.preparation.configBuilder.config,
  );
  const canvas = initializeRuntimeCanvas(options, sessionSystem);
  // Fail-closed failure path: if owner initialization throws after the
  // orchestration opened, close the ONE scheduler before the error
  // propagates (no half-composed durable runtime keeps running).
  let promptBoundOwners: Awaited<
    ReturnType<typeof initializePromptBoundRuntimeServiceOwners>
  >;
  try {
    promptBoundOwners = await initializePromptBoundRuntimeServiceOwners({
    ...lateBunny.ports,
    bunnyDb,
    skillReceipts,
    options: optionsWithPrepared,
    processStartedAtMs,
    product,
    preparation,
    sessionSystem,
    pinService,
    canvas,
    archiveTitleModel,
    facts,
    safety,
    sessionPermissionModes,
    sessionToolPolicy,
    sessionContextStrategies,
    sessionAuxiliaryUsage,
    advisorCoordinationGuard,
    contextStubStore,
    toolAdmissionController,
    activeTurnPrefixes,
    onThinkerRawStreamReady: (reader) => {
      thinkerRawStreamHolder.read = reader;
    },
    onThinkerAdvisorRequestReady: (consumer) => {
      thinkerAdvisorRequestHolder.consume = consumer;
    },
    onThinkerAdvisorClearerReady: (clearer) => {
      thinkerAdvisorRequestHolder.clear = clearer;
    },
    onThinkerAdvisorBridgeReady: (bridge) => {
      thinkerAdvisorBridgeHolder.bridge = bridge;
    },
    onStructuralStall: (event) => {
      advisorCoordinationGuard.recordStructuralStall(event.sessionId, event);
    },
    sessionPtcModes,
    compactionBuffers,
    sessionPermissionTurnProbe,
    turnCapabilities,
    agentSessionPorts,
    agentService: options.agentService,
    internalTurnPromptReads,
    writeGlobalEvent,
    nowMs,
    enableCron: ownsElectronRuntimeCapabilities(options.runtimeOwnerKind),
    runtimeOwnerIdentity: options.runtimeOwnerIdentity,
    planEntryEnabled,
    agentPlanEntryEnabled,
    inspector,
    promptSupport,
    enableChannel: ownsElectronRuntimeCapabilities(options.runtimeOwnerKind),
    readyOwners: ownerLifecycle.ready,
    closeOwners: ownerLifecycle.close,
    ...(schedulerOverride ? { schedulerOverride } : {}),
    ...(foregroundLoop ? { foregroundLoop } : {}),
    ...(durableHistory ? { durableHistory } : {}),
  });
  } catch (error) {
    if (standaloneForeground) await standaloneForeground.close().catch(() => {});
    if (orchestration) await orchestration.orchestration.close().catch(() => {});
    throw error;
  }
  const { channelSystem, owners, queryCollapseKeys } = promptBoundOwners;
  state.agentApplication = owners.agentApplication;
  const { conversation, skill } = createRuntimeUserApplications({
    options,
    owners,
    sessionSystem,
    queryCollapseKeys,
    agentSessionPorts,
    nowMs,
    createSkillApplication: createRuntimeSkillApplication,
  });
  const application = composeProcessLocalApplication({
    eventBus: options.eventBus,
    usageCommits: sessionSystem.usage.commits,
    compatibility: options.compatibility,
    listRuntimeSkills: (request) => skill.listRuntimeSkills(request),
    plugins: owners.plugin.plugin,
    pluginControl: owners.plugin,
    miniApp: owners.miniAppComposition.services.miniApp,
    planEntryEnabled,
    sessionReports: sessionSystem.reporting,
    ...(owners.turnSystem.cacheWarming
      ? { cacheWarming: owners.turnSystem.cacheWarming }
      : {}),
    // W1 §3.2 (review round 1): the publisher's publish-stale flag is
    // consumable from the status surfaces (`mcode daemon status`) through the
    // application diagnostics seam, not just the owner object.
    ...(sessionSystem.durableJsonlPublisher
      ? {
          publishStatus: {
            staleSessions: () =>
              sessionSystem.durableJsonlPublisher!.publishStaleSessions(),
          },
        }
      : {}),
    instructions: {
      listSources: (input) =>
        readLocalInstructionSources({ ...input, dataDir: options.dataDir }),
    },
    mcp: owners.mcp.public,
    ...(owners.mcp.auth ? { mcpAuth: owners.mcp.auth } : {}),
    pluginHookSessions: {
      markNextSessionStart: (sessionId, source) =>
        owners.turnSystem.pluginHooks?.markNextSessionStart(sessionId, source),
      abortSessionTurn: async (sessionId) => {
        await owners.turnSystem.pluginHooks?.abortSessionTurn(sessionId, (targetSessionId: string) =>
          owners.turnSystem.turns.abort({ sessionId: targetSessionId, reason: "user" }),
        );
      },
      endSession: async (sessionId, reason) => {
        await owners.turnSystem.pluginHooks?.endSession(sessionId, reason, owners.plugin.enabledHookPluginNames());
      },
    },
    modelProvider: {
      application: modelProviderApplication,
      providers: modelSystem.providers,
      listProviderPresets: modelSystem.listProviderPresets,
      oauth: modelSystem.oauth,
      favorites: new ModelFavoritesPreference(options.db),
    },
  });
  if (owners.cron)
    options.compatibility.cron.bindAgentCleanup(owners.cron.service);
  const cronDelivery = createOptionalCronDelivery(
    owners.cron,
    options,
    owners.turnSystem,
    product,
  );
  const lifecycle = createRuntimeServicesLifecycle({
    recoverPersistedState: options.recoverPersistedState,
    state,
    bindGlobalEventPublisher: () =>
      options.compatibility.events.bindPublisher(writeGlobalEvent),
    reportFailure: options.compatibility.agentHost.executor.reportFailure,
    bindConversation: () =>
      options.compatibility.conversation.bind(owners.runtimeConversation),
    recoverQuestionnaires: async () =>
      void (await options.compatibility.questionnaires
        .createService()
        .recoverOnStartup()),
    shutdownConversation: () => options.compatibility.conversation.shutdown(),
    disposePluginHookSessions: async () => { await owners.turnSystem.closeHarness?.(); },
    sessionSystem,
    workspaceGit: workspace.git,
    workspaceHtmlPreview: workspace.htmlPreview,
    sandbox,
    closeBrowserUse: browserUseComposition.close,
    ...owners,
  });
  const notifyAuthContextChanged = createRuntimePluginHookAuthNotifier({
    plugin: owners.plugin,
    turnSystem: owners.turnSystem,
  });
  const peripheralBackgroundTasks = options.compatibility.peripherals?.backgroundTasks;
  const bunny = composeBunnyUnlessUnavailable(
    {
      options: {
        ...options,
        bunnyStore,
        bunnyDb,
        userInputTurns: lateBunny.userInputTurns,
        mayCoordinate: lateBunny.mayCoordinate,
        ...(peripheralBackgroundTasks
          ? {
              backgroundTasks: {
                list: async (query: {
                  ownerSessionId: string;
                  statuses: 'running'[];
                  limit: number;
                }) => ({
                  items: await peripheralBackgroundTasks.list(query),
                }),
              },
            }
          : {}),
        bindClosedTaskBackgroundRoute: () => {},
      } as any,
      sessionSystem,
      owners: owners as any,
      product,
      preparation,
      nowMs,
      bunnyState: lateBunny.state,
      safety,
      listModels: () => modelProviderApplication.list(),
    },
    { bindSaveInterceptor: () => {} },
    async () => {
      await owners.miniAppComposition.close();
      bunnyStore.close();
    },
    lateBunny.bind,
  );
  const recovery = bunny.recovery(lifecycle);
  const promptLifecycle = bindRuntimeServicePromptLifecycle({
    compatibility: options.compatibility,
    support: promptSupport,
    lifecycle,
  });
  ownerLifecycle.bind(promptLifecycle);
  const { sessionActivity } = sessionActivityFor({
    owners,
    sessionSystem,
    application,
    goalPort: options.compatibility.sessionV2.goals,
    nowMs,
  });
  let readyPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  return {
    agent: owners.agentApplication,
    safety,
    sessionPermissionModes,
    sessionToolPolicy,
    sessionContextStrategies,
    sessionAuxiliaryUsage,
    onThinkerRawStreamReady: (reader) => {
      thinkerRawStreamHolder.read = reader;
    },
    onThinkerAdvisorRequestReady: (consumer) => {
      thinkerAdvisorRequestHolder.consume = consumer;
    },
    onThinkerAdvisorClearerReady: (clearer) => {
      thinkerAdvisorRequestHolder.clear = clearer;
    },
    onThinkerAdvisorBridgeReady: (bridge) => {
      thinkerAdvisorBridgeHolder.bridge = bridge;
    },
    onStructuralStall: (event) => {
      advisorCoordinationGuard.recordStructuralStall(event.sessionId, event);
    },
    sessionPtcModes,
    getCompactionBuffer,
    activeTurnPrefixes,
    canvas,
    cron: owners.cron?.service,
    ...(cronDelivery ? { cronDelivery } : {}),
    globalEvents: createRuntimeGlobalEventSubscription(options.eventBus),
    managedWorktrees: options.compatibility.managedWorktrees,
    workspace,
    sessionSystem,
    pinService,
    globalInstructions,
    agentFavorites: new AgentFavorites(options.db, options.agentService),
    composerSendBehavior: new ComposerSendBehaviorPreference(options.db),
    ...(channelSystem ? { channelSystem } : {}),
    turnSystem: owners.turnSystem,
    browserUse: browserUseComposition.service,
    conversation,
    applications: owners.applications,
    application,
    ...(sessionActivity ? { sessionActivity } : {}),
    plugin: owners.plugin.plugin,
    mcp: owners.mcp.service,
    mcpRuntime: owners.mcp.runtime,
    ...(owners.mcp.auth ? { mcpAuth: owners.mcp.auth } : {}),
    modelSystem,
    modelProviderApplication,
    skill,
    sandbox,
    ...(inspector ? { llmContextInspector: inspector.service } : {}),
    ...(orchestration ? { orchestration: orchestration.orchestration } : {}),
    ...owners.miniAppComposition.services,
    notifyAuthContextChanged: createRuntimePromptAuthNotifier(
      notifyAuthContextChanged,
      promptConfig,
    ),
    builtinAgentDefinitionsReady: lifecycle.builtinAgentDefinitionsReady,
    ...(bunny.services as any),
    ready: () => {
      readyPromise ??= (async () => {
        await lifecycle.ready();
        await bunny.ready();
        await recovery.startStartupRecovery();
        if (options.recoverPersistedState !== false) {
          await bunny.recoverAssignments(new AbortController().signal);
        }
      })();
      return readyPromise;
    },
    close: () => {
      closePromise ??= (async () => {
        try {
          await recovery.close();
          bunnyStore.close();
        } finally {
          if (standaloneForeground) await standaloneForeground.close();
          if (orchestration) await orchestration.orchestration.close();
        }
      })();
      return closePromise;
    },
  };
}

function createRuntimeGlobalEventSubscription(
  eventBus: EventBusClient<GlobalEvent>,
): Pick<EventBusClient<GlobalEvent>, "subscribe"> {
  return { subscribe: (subscriber) => eventBus.subscribe(subscriber) };
}

function createServiceGlobalEventWriter(
  options: CreateRuntimeServicesOptions & {
    readonly ptcStoreBinding?: RuntimePtcStoreBinding;
  },
  state: RuntimeServiceState,
  browserUse: BrowserUseService,
  sandbox: LocalSandboxService,
) {
  return composeRuntimeGlobalEventWriter({
    isClosed: () => state.closed,
    nowMs: options.nowMs ?? Date.now,
    notifyContextReset: (sessionId) => {
      browserUse.notifyContextReset(sessionId);
      options.ptcStoreBinding?.notifyContextReset(sessionId);
    },
    notifySessionDeleted: (sessionId) => browserUse.clearSession(sessionId),
    notifyGreetingTurnTerminal: (turnId, status) =>
      state.agentApplication?.notifyGreetingTurnTerminal?.(turnId, status),
    observeTurn: (input) => sandbox.observeTurn(input),
    write: (event) => options.eventBus.write(event),
  });
}

function planFailureReporter(
  product: ProductionSessionComposition["product"],
  stage: "lifecycle-reconcile" | "review-fallback",
): (error: unknown) => void {
  return (error) => {
    product.executor.reportFailure?.(
      "plan-lifecycle",
      `owner=plan;stage=${stage};error=${describeError(error)}`,
    );
  };
}

async function initializeRuntimeServiceOwners(
  input: RuntimeServiceOwnerInitializationInput,
): Promise<InitializedRuntimeServiceOwners> {
  const pluginLogger = resolvePluginServiceLogger(input.options.logger);
  let plugin: ReturnType<typeof initializePluginService> | undefined;
  let mcp: InitializedMcpService | undefined;
  let turnSystem: TurnSystemOwner | undefined;
  let cron: InitializedCronService | undefined;
  let miniAppComposition: RuntimeMiniAppComposition | undefined;
  let resumeSessionDeletion: ((sessionId: string) => Promise<void>) | undefined;
  try {
    mcp = initializeMcpServiceWithOAuth({
      ...input.options.compatibility.mcp,
      dataDir: input.options.dataDir,
      nowMs: input.nowMs,
      metrics: input.options.metrics,
      publishGlobalEvent: (event) => {
        input.writeGlobalEvent(event);
      },
    });
    const mcpRuntime = mcp.runtime;
    plugin = initializePluginService(
      {
        ...input.options.compatibility.plugin,
        ...pluginMcpAuthDependencies(mcp),
        mcp: mcpRuntime,
        listReservations: createPluginNameReservations(
          input.options.compatibility.plugin.skill,
          mcpRuntime,
        ),
        database: input.options.db,
        logger: pluginLogger,
        pluginPolicy: () => {
          const policy =
            input.product.preparation.configBuilder.config().plugins;
          return policy
            ? {
                forbidden: policy.forbidden,
                onlyOfficial: policy.onlyOfficial === true,
              }
            : undefined;
        },
      },
      input.turnCapabilities,
      (pluginName) => turnSystem?.pluginHooks?.deactivatePlugin(pluginName),
    );
    const pluginHooks = createRuntimePluginHookConfig(input, plugin, () => turnSystem);
    if (plugin.mcpAuthPort) mcp.bindPluginAuthPort(plugin.mcpAuthPort);
    bindTaskAgentBindingCapture(input as any, { plugin, mcp }, pluginLogger);
    miniAppComposition = await composeMiniAppRuntimeCapability({
      options: resolveRuntimeMiniAppOptions(input.options),
      db: input.options.db,
      dataDir: input.options.dataDir,
      nowMs: input.nowMs,
      plugin,
      readyOwners: input.readyOwners,
      closeOwners: input.closeOwners,
    });
    const miniAppLifecycle = createHostSessionMiniAppLifecycle({
      plugins: plugin,
      supervisor: miniAppComposition.services.miniApp,
      sessions: input.sessionSystem.sessions.repository,
      surface: input.options.compatibility.miniAppSurface,
      logger: pluginLogger,
    });
    const miniAppExtensions = miniAppLifecycle
      ? [createMiniAppControlExtension(miniAppLifecycle)]
      : [];
    const plan = initializePlanService({
      db: input.options.db,
      modes: input.sessionSystem.sessions.interactionMode,
      documents: input.sessionSystem.planDocuments,
      questionnaires: input.options.compatibility.questionnaires,
      queue: input.sessionSystem.queue.committed,
      receipts: {
        findReceipt: (turnId) =>
          requireTurnSystem(turnSystem).receipts.findReceipt(turnId),
      },
      dispatchQueue: (sessionId) =>
        requireTurnSystem(turnSystem).turns.dispatchQueue(sessionId),
      entryEnabled: input.planEntryEnabled,
      agentEntryEnabled: input.agentPlanEntryEnabled,
      reportFailure: planFailureReporter(input.product, "lifecycle-reconcile"),
      reportReviewFallbackFailure: planFailureReporter(
        input.product,
        "review-fallback",
      ),
      nowMs: input.nowMs,
    });
    bindConversationMutationPlanState({
      mutationState: input.sessionSystem.conversationMutationState,
      modes: input.sessionSystem.sessions.interactionMode,
      lifecycleFence: plan.lifecycleFence,
    });
    const subagentVerification = createGoalSubagentVerifierRuntime({
      createExecution: (registry) =>
        input.options.compatibility.sessionV2.goals.createSubagentExecution?.(
          registry,
        ),
      config: input.product.preparation.configBuilder.config,
      nowMs: input.nowMs,
    });
    turnSystem = await initializeRuntimeTurnSystem(input, {
      pluginHooks: pluginHooks.harness,
      plan,
      planEntryEnabled: input.planEntryEnabled,
      normalExtensions: miniAppExtensions,
      resumeSessionDeletion: (sessionId) => {
        if (!resumeSessionDeletion) {
          throw new Error(
            `Session deletion recovery is not bound: ${sessionId}`,
          );
        }
        return resumeSessionDeletion(sessionId);
      },
      disposeMcpSession: (sessionId) => mcpRuntime.disposeSession(sessionId),
      goalVerifierExtension: subagentVerification.extension,
      goalVerifierOutputTokenCap: subagentVerification.outputTokenCap,
    });
    const turnSystemForProbe = turnSystem;
    input.sessionPermissionTurnProbe.read = (sessionId) =>
      turnSystemForProbe.inspection?.activeTurnId(sessionId) !== undefined;
    const sessionApplications = await initializeSessionApplications(
      input,
      turnSystem,
      plugin,
      (sessionId) => cron?.isSessionOwnedByDefinition(sessionId) ?? false,
    );
    cron = input.enableCron
      ? initializeRuntimeCron(
          input,
          turnSystem,
          sessionApplications.applications,
          sessionApplications.sessionApplications.session.lifecycle,
        )
      : undefined;
    input.options.compatibility.sessionV2.goals.bindAutomationOwnerConflictReader?.(
      (sessionId) =>
        cron ? hasActiveCronSessionOwner(cron.service, sessionId) : false,
    );
    resumeSessionDeletion = (sessionId) =>
      sessionApplications.applications.session.lifecycle.deleteSessionById(
        sessionId,
      );
    const evaluatorVerifier = createGoalEvaluatorVerifier({
      tuiProductPolicy: input.options.runtimeOwnerKind === "tui",
      sessions: input.sessionSystem.sessions.execution,
      agents: input.product.agents,
      preparation: input.preparation,
      config: input.product.preparation.configBuilder.config,
      nowMs: input.nowMs,
    });
    input.options.compatibility.sessionV2.goals.bindVerifier?.(
      {
        dispatch: (attempt, signal) =>
          attempt.backend === "subagent"
            ? subagentVerification.verifier.dispatch(attempt, signal)
            : evaluatorVerifier.dispatch(attempt, signal),
      },
      createGoalVerificationTranscriptReader(
        input.sessionSystem.canonicalHistory,
      ),
    );
    return {
      plan,
      turnSystem,
      cron,
      plugin,
      miniAppComposition,
      mcp,
      agentApplication: sessionApplications.agentApplication,
      runtimeConversation: sessionApplications.runtimeConversation,
      applications: sessionApplications.applications,
      sessionApplications: sessionApplications.sessionApplications,
    };
  } catch (error) {
    input.options.compatibility.conversation.fail(error);
    await closeRuntimeServiceOwnersAfterFailure({
      cron,
      turnSystem,
      plugin,
      mcp,
      sessionSystem: input.sessionSystem,
      miniApp: miniAppComposition?.services.miniApp,
    });
    throw error;
  }
}

type PromptBoundRuntimeServiceOwnerInput = Omit<
  RuntimeServiceOwnerInitializationInput,
  "channelSystem" | "messageDelivery" | "turnLifecycleEvents"
> & {
  readonly promptSupport: RuntimePromptSupport;
  readonly enableChannel: boolean;
};

async function initializePromptBoundRuntimeServiceOwners(
  input: PromptBoundRuntimeServiceOwnerInput,
): Promise<{
  readonly channelSystem: ChannelSystemOwner | undefined;
  readonly owners: InitializedRuntimeServiceOwners;
  readonly queryCollapseKeys: ReturnType<typeof createQueryCollapseKeyResolver>;
}> {
  return withRuntimePromptSupportRollback(input.promptSupport, async () => {
    const channelSystem = initializeOptionalChannelSystem(input.enableChannel, {
      messages: input.sessionSystem.messages.repository,
      sessions: input.sessionSystem.sessions.repository,
      product: input.options.compatibility.channel,
    });
    const queryCollapseKeys = createQueryCollapseKeyResolver({
      state: input.sessionSystem.queryCollapse.state,
      messages: input.sessionSystem.messages.repository,
      getGoalBySession:
        input.options.compatibility.sessionV2.goals.getBySession,
    });
    const messageDelivery = createRuntimeMessageDelivery(
      input.sessionSystem,
      channelSystem,
      queryCollapseKeys,
    );
    const turnLifecycleEvents = createSessionTurnLifecycleEvents({
      sessions: input.sessionSystem.sessions.repository,
      publish: input.writeGlobalEvent,
      terminalMemory: input.product.terminalMemory,
      captureAfterTurn: async () => undefined,
      goals: {
        goalIdForTurn: () => undefined,
        takeDetachedTurn: () => false,
      },
      terminals: [input.bunnyTurnSilence],
    });
    const owners = await initializeRuntimeServiceOwners({
      ...input,
      channelSystem,
      messageDelivery,
      turnLifecycleEvents,
    });
    return { channelSystem, owners, queryCollapseKeys };
  });
}

interface RuntimeServiceOwnerInitializationInput
  extends Pick<RuntimeServices, "canvas">,
    LateBunnyPorts {
  readonly bunnyDb: BunnyDb;
  readonly options: ResolvedCreateRuntimeServicesOptions;
  readonly processStartedAtMs: number;
  readonly product: ProductionSessionComposition["product"];
  readonly preparation: ProductionSessionComposition["preparation"];
  readonly sessionSystem: SessionSystemOwner;
  readonly pinService: PinService;
  readonly archiveTitleModel: ProductionSessionComposition["archiveTitleModel"];
  readonly facts: ProductionSessionComposition["facts"];
  /** §2.1 registry — shared instance for this runtime process. */
  readonly sessionPermissionModes: SessionPermissionModeRegistry;
  /** Built-in tool policy registry — the runtime's ONE instance. */
  readonly sessionToolPolicy: SessionToolPolicyRegistry;
  /**
   * Per-session context-strategy registry (`contextMode` + `stages`):
   * ONE instance per runtime process, shared by the context structurer,
   * CliService createSession/sendMessage/set/get, and session deletion.
   */
  readonly sessionContextStrategies: SessionContextStrategyRegistry;
  /** Per-session auxiliary usage ledger for built-in agents (Thinker, Advisor, Compaction). */
  readonly sessionAuxiliaryUsage: SessionAuxiliaryUsageRegistry;
  /** Shared per-session anti-duplicate guard for Advisor consultations; cleared on session disposal. */
  readonly advisorCoordinationGuard: AdvisorCoordinationGuard;
  /** Shared immutable CAS store for admission-time tool-output stubs & warm-cache fork inheritance. */
  readonly contextStubStore: ContextStubStore;
  /** Shared per-session adaptive tool-output admission controller (fork-inherited & cleared on disposal). */
  readonly toolAdmissionController: ToolAdmissionController;
  /** Binds Thinker's raw Worker stream reader for Advisor (`A4`) once AgentHost creates the manager. */
  readonly onThinkerRawStreamReady?: (
    reader: (sessionId: string) => ThinkerRawStreamSnapshot | undefined,
  ) => void;
  /** Binds Thinker's pending advisor-request consumer (`guarded` / `adaptive` mode) once AgentHost creates the manager. */
  readonly onThinkerAdvisorRequestReady?: (consumer: ThinkerAdvisorRequestConsumer) => void;
  /** Binds Thinker's pending advisor-request clearer (`adaptive` mode) once AgentHost creates the manager. */
  readonly onThinkerAdvisorClearerReady?: (clearer: ThinkerAdvisorRequestClearer) => void;
  /** Binds the unified Thinker <-> Advisor bridge once AgentHost creates the manager. */
  readonly onThinkerAdvisorBridgeReady?: (bridge: ThinkerAdvisorBridge) => void;
  /** Routes Upgrade 2a structural stall detections into the shared AdvisorCoordinationGuard. */
  readonly onStructuralStall?: (event: StructuralStallEvent) => void;
  /**
   * Per-session PTC override registry (`--ptc` / `/ptc`):
   * ONE in-memory instance per runtime process, shared across turn PTC gates,
   * CliService get/set, child/fork inheritance, and session deletion.
   */
  readonly sessionPtcModes: SessionPtcModeRegistry;
  readonly compactionBuffers: Map<string, CompactionBufferState>;
  /** In-flight parent turn prefix registry for warm-cache `task(fork: true)` children. */
  readonly activeTurnPrefixes: ActiveTurnPrefixRegistry;
  /** Late-bound Turn probe feeding the registry's `turn_active` refusal. */
  readonly sessionPermissionTurnProbe: { read?: (sessionId: string) => boolean };
  readonly safety: ContentSafetyService;
  /** Electron-only channel feedback capability; absent on embedded CLI. */
  readonly channelSystem: ChannelSystemOwner | undefined;
  readonly messageDelivery: UserMessageTurnDelivery;
  readonly turnLifecycleEvents: SessionTurnLifecycleEventObserver;
  readonly turnCapabilities: AgentHostTurnCapabilityLifecycle;
  readonly agentSessionPorts: ReturnType<typeof createAgentSessionPorts>;
  readonly agentService: LocalAgentService;
  readonly internalTurnPromptReads: InternalTurnPromptReadRegistry;
  readonly writeGlobalEvent: (event: GlobalEventInput) => void;
  readonly nowMs: () => number;
  readonly enableCron: boolean;
  /** W10 durable mode: the bridge-backed scheduler client replacing the croner one. */
  readonly schedulerOverride?: SchedulerClient;
  readonly foregroundLoop?: RuntimeOrchestration["foregroundLoop"];
  readonly runtimeOwnerIdentity: RuntimeOwnerIdentity;
  readonly planEntryEnabled: () => boolean;
  readonly agentPlanEntryEnabled: () => boolean;
  readonly skillReceipts: ManagedSkillReceiptStore;
  readonly inspector: ComposedInspector | undefined;
  readonly readyOwners: () => Promise<void>;
  readonly closeOwners: () => Promise<void>;
  /** Ш1/Ш2: the runtime's single durable-history storage; present only in durable mode. */
  readonly durableHistory?: DurableHistoryStorage;
}

interface RuntimeTurnSystemInitializationDeps {
  readonly pluginHooks: HarnessPluginHookConfig;
  readonly plan: PlanService;
  readonly planEntryEnabled: () => boolean;
  readonly normalExtensions: readonly AgentExtension[];
  readonly resumeSessionDeletion: (sessionId: string) => Promise<void>;
  readonly disposeMcpSession: (sessionId: string) => Promise<void>;
  readonly goalVerifierExtension: GoalSubagentVerifierRuntime["extension"];
  /** Host-clamped attempt cap the verifier child's provider requests must obey. */
  readonly goalVerifierOutputTokenCap: GoalSubagentVerifierRuntime["outputTokenCap"];
}

function withCoordinatorCapabilities(
  input: RuntimeServiceOwnerInitializationInput,
): RuntimeServiceOwnerInitializationInput["product"] {
  const { roster } = input.sessionSystem.coordinatorOwnership;
  return {
    ...input.product,
    inputPreparation: {
      ...input.product.inputPreparation,
      resolveAgentKind: createTurnAgentKindResolver(
        input.sessionSystem.coordinatorOwnership,
      ),
    },
    agentHomeDirectories: (agentName) =>
      agentHomeDirectories(roster, input.options.dataDir, agentName),
    ...(input.product.permission
      ? {
          permission: {
            ...input.product.permission,
            decisions: createProtectedRootDecisions(
              {
                sessions: input.sessionSystem.repositories.sessions,
                roots: runtimeStateProtectedRoots(input.options.dataDir),
              },
              createAssignmentPermissionDecisions(
                {
                  sessions: input.sessionSystem.repositories.sessions,
                  tasks: input.sessionSystem.repositories.assignmentTasks,
                  ownership: input.sessionSystem.coordinatorOwnership,
                  resolveAssignmentProject: input.resolveAssignmentProject,
                  localPermissionMode: async () =>
                    readLocalPermissionMode(
                      input.product.preparation.configBuilder.config().permissionMode,
                    ),
                },
                input.product.permission.decisions,
                input.bunnyPermissionMode,
                {
                  memory: bunnyMemoryRoot(input.options.dataDir),
                  spaces: path.join(resolveBunnyHomeDir(input.options.dataDir), "spaces"),
                  runtime: [
                    path.join(resolveBunnyHomeDir(input.options.dataDir), BUNNY_DATABASE_DIR),
                    path.join(resolveBunnyHomeDir(input.options.dataDir), BUNNY_TRASH_DIR),
                  ],
                },
              ),
            ),
          },
        }
      : {}),
  };
}

function createCoordinatorTurnExtensions(
  input: RuntimeServiceOwnerInitializationInput,
): AgentExtension[] {
  const firstLookup = createBunnyFirstLookupDispatchCheck();
  const roundBudget = createBunnyRoundBudgetExtension({
    refuseFirstCall: (ctx: Parameters<BunnyFirstLookupDispatchCheck["refuse"]>[0], call: Parameters<BunnyFirstLookupDispatchCheck["refuse"]>[1]) =>
      firstLookup.refuse(ctx, call),
    isBlockEnabled: () =>
      input.product.preparation.configBuilder.config().runawayGuard?.bunnyRoundBudgetBlock === true,
    ...(input.bunnyRoundBudgetSummary ? { onTurnSummary: input.bunnyRoundBudgetSummary } : {}),
    ...(input.bunnyReviewRound ? { reviewRound: input.bunnyReviewRound } : {}),
  });
  return scopeCoordinatorTurnExtensions(input.sessionSystem.coordinatorOwnership, {
    executionReminder: createRuntimeAssignmentExecutionExtension({
      sessionSystem: input.sessionSystem,
      options: { bunnyDb: input.bunnyDb, dataDir: input.options.dataDir },
      nowMs: input.nowMs,
    }),
    roundBudget,
    firstLookupDispatchCheck: firstLookup.extension,
  });
}

async function initializeRuntimeTurnSystem(
  input: RuntimeServiceOwnerInitializationInput,
  dependencies: RuntimeTurnSystemInitializationDeps,
): Promise<TurnSystemOwner> {
  const {
    plan,
    planEntryEnabled,
    normalExtensions,
    resumeSessionDeletion,
    goalVerifierExtension,
    goalVerifierOutputTokenCap,
  } = dependencies;
  const llmRetryObserver = createSessionLLMRetryEventObserver(
    input.writeGlobalEvent,
  );
  const networkRecovery = createNetworkRecovery({
    fetchImpl: globalThis.fetch,
    onOfflineCheck: (info) => {
      servicesLog.info("network offline check", { ...info });
    },
  });
  const recoverPartialStream =
    input.options.partialStreamRecoverySurface !== undefined
      ? input.options.partialStreamRecoverySurface
      : input.options.runtimeOwnerKind === "electron" ||
        input.options.runtimeOwnerKind === "tui" ||
        input.options.runtimeOwnerKind === "cli";
  const ptcScriptsEnabled = resolveBetaFeature(
    "ptcScripts",
    input.product.preparation.configBuilder.config().beta?.ptcScripts,
    currentBetaResolutionContext(),
  );
  let agentHost: LocalAgentHostComposition | undefined;
  input.options.compatibility.backgroundTasks.bindRuntimeOwner({
    ownerId: input.runtimeOwnerIdentity.createOwnerId("background-task"),
    isOwnerAlive: input.runtimeOwnerIdentity.isOwnerAlive,
  });
  // Ш6: the delegation-steering composition lives on the SYSTEM log (owner
  // decision 2026-11-18: the seam's records are runtime-level, keyed by
  // delegation ids — the one shared substrate beside the orchestration
  // bridges). Daemon-owned runtimes compose it exactly as before; embedded
  // per-session runtimes and the jsonl default pass nothing: the steer
  // service keeps the pre-durable behavior in both cases.
  const delegationSteering = input.durableHistory?.system
    ? await createRuntimeDelegationSteeringComposition({
        system: input.durableHistory.system,
      })
    : undefined;
  // W06 cache warming: the ONE per-session CacheWarmer controller, composed
  // into every agent turn's MAIN stream path (see createHost below). W10 part
  // B binds the `cache_warm` billing mirror: in durable mode the mcode.usage
  // entries ride the SAME Ш1 durable log as the canonical history and the
  // checkpoint barrier (one worker per runtime); the jsonl default keeps the
  // documented degradation (no medium, warmer logging records the spend).
  const sessionCacheWarming = createSessionCacheWarming(
    input.durableHistory
      ? {
          appendUsage: createDurableHistoryCacheWarmUsageSink(input.durableHistory),
        }
      : {},
  );
  // W10 `/session` warmer status: the owner-facing slice of the controller
  // (the application layer reads it for the usage/status inspection).
  const ownerCacheWarmingSurface = {
    describeStatus: (sessionId: string) => sessionCacheWarming.describeStatus(sessionId),
  };
  try {
    const durableJsonlPublisher = input.sessionSystem.durableJsonlPublisher;
    const baseTurnSystem = await initializeTurnSystem({
    db: input.options.db,
    steeringObserver: {
      admitted: (steer) => input.bunnyTurnTiming?.steeringAdmitted?.(steer),
      discarded: (batch) => input.bunnyTurnTiming?.steeringDiscarded?.(batch),
    },
    userStop: input.options.compatibility.backgroundTasks.userStop,
    ...(input.options.compatibility.backgroundTasks.activeCount &&
    input.options.compatibility.backgroundTasks.closeAdmission
      ? {
          backgroundTasks: {
            activeCount: () => input.options.compatibility.backgroundTasks.activeCount!(),
            closeAdmission: () => input.options.compatibility.backgroundTasks.closeAdmission!(),
          },
        }
      : {}),
    sessionPermissionModes: input.sessionPermissionModes,
    contextReset: contextResetSessions(input.sessionSystem),
    harnessHistory: {
      inspectContinuation: (req) => requireHarnessHistory(agentHost?.history).inspectContinuation(req),
      rewind: (req) => requireHarnessHistory(agentHost?.history).rewind(req),
      fork: (req) => requireHarnessHistory(agentHost?.history).fork(req),
      inspectForkBoundary: (req) => requireHarnessHistory(agentHost?.history).inspectForkBoundary(req),
    },
    ...(input.options.logger ? { logger: input.options.logger } : {}),
    sessions: input.sessionSystem,
    processStartedAtMs: input.processStartedAtMs,
    // I-PUB-1b (W1): the turn-end jsonl flush completes before the turn lease
    // is released — the point F8 (settleAndRelease, after the last durable
    // write of the turn). Durable mode only; jsonl mode keeps the absent
    // option and today's behavior.
    ...(durableJsonlPublisher
      ? {
          publishBeforeRelease: ({ sessionId }: { readonly sessionId: string }) =>
            durableJsonlPublisher.flushBeforeRelease(sessionId),
        }
      : {}),
    makeLeaseId: () => input.runtimeOwnerIdentity.createOwnerId("turn-lease"),
    makeDeletionOwnerId: () =>
      input.runtimeOwnerIdentity.createOwnerId("session-delete"),
    isLeaseOwnerAlive: input.runtimeOwnerIdentity.isOwnerAlive,
    isLeaseOwnerCurrent: input.runtimeOwnerIdentity.ownsOwnerId,
    runtimeRecoveryRetryMs: input.runtimeOwnerIdentity.recoveryRetryMs,
    ...(input.options.recoverPersistedState !== false
      ? {
          onRuntimeRecovery:
            input.options.compatibility.backgroundTasks.recover,
          pollRuntimeRecovery:
            input.options.compatibility.backgroundTasks.pollRecovery,
        }
      : {}),
    resumeSessionDeletion,
    // Decision v5: teardown fall-to-session uses the delivery service's
    // consumeSteering directly — the wrapped handler above would publish a
    // `session.start` no ended Turn should emit.
    commitSteeringTeardownProjection: (steer) =>
      input.messageDelivery.consumeSteering(steer),
    receiverIsCoordinator: (sessionId) =>
      sessionIsCoordinator(input.sessionSystem, sessionId),
    createHost: async (capabilities) => {
      const goalFinalReply = createGoalFinalReply();
      // Post-turn next-message suggestion (upstream 0.7.2 prompt-suggestion).
      // The upstream open-source release ships the service WITHOUT a
      // composition root; this is ours. The TUI-sender gate lives in the
      // capture (provenance sourceContext.surface === 'interactive'), so
      // headless clients (ACP/exec) never generate a request. The user switch
      // is `promptSuggestion.enabled` in config.yaml; there is no remote
      // rollout policy in this build, so absent = on for TUI turns.
      const promptSuggestionService = createPromptSuggestionService({
        enabled: () => {
          if (input.options.promptSuggestionSurface === false) return false;
          const config = input.product.preparation.configBuilder.config();
          return resolvePromptSuggestionEnabled(config.promptSuggestion?.enabled, undefined);
        },
        publish: (event) => input.writeGlobalEvent(event),
        review: async (text) => {
          const result = await input.safety.review(text, SAFETY_SCENE.MessageOutput);
          if (!result.pass) {
            promptSuggestionLog.warn('prompt suggestion safety verdict', {
              error_kind: result.errorKind ?? 'rejected',
              ...(result.errorKind === 'local_error'
                ? {}
                : { content_head: text.slice(0, 300) }),
            });
            if (result.errorKind === 'local_error') return true;
          }
          return !reviewBlocks(result);
        },
        policy: () => ({ killSwitch: false, sampleRate: 1 }),
        identity: {
          identity: () => input.options.dataDir,
        },
        log: (fields) =>
          promptSuggestionLog.warn('prompt suggestion event', fields),
      });
      const promptSuggestionPort: PromptSuggestionTurnPort = {
        enabled: () => promptSuggestionService.isEnabled(),
        turnStarted: (sessionId) => promptSuggestionService.cancel(sessionId),
        committed: (scope, capture) =>
          promptSuggestionService.schedule(scope.sessionId, scope.turnId, capture, scope.messageId),
      };
      const consumeSteering = createConsumedSteeringHandler(
        input.messageDelivery,
        input.sessionSystem,
        input.writeGlobalEvent,
        input.product.executor.reportFailure,
      );
      const coordinatorProduct = withCoordinatorCapabilities(input);
      const production = await createLocalAgentHost({
        pluginHooks: dependencies.pluginHooks,
        skillReceipts: input.skillReceipts,
        product: input.foregroundLoop
          ? {
              ...coordinatorProduct,
              runner: {
                ...coordinatorProduct.runner,
                runLoopForSession: input.foregroundLoop,
              },
            }
          : coordinatorProduct,
        db: input.options.db,
        preparation: input.preparation,
        sessions: input.sessionSystem,
        safety: input.safety,
        gatewayReviewEnabled: () => input.safety.serverReviewEnabled(),
        ...capabilities,
        publishCompactionProgress: input.writeGlobalEvent,
        onCompactionBufferChanged: (sessionId, state) => {
          if (state.status === "idle") input.compactionBuffers.delete(sessionId);
          else input.compactionBuffers.set(sessionId, state);
        },
        promptSuggestion: promptSuggestionPort,
        ...(await ptcScriptHostOptions(input, ptcScriptsEnabled)),
        turnCapabilities: input.turnCapabilities,
        // `sessionTitle.enabled: false` disables title generation: wire a
        // no-op so no title model request is issued. Read from the injected
        // config source (same as beta/custom_provider above), default on.
        onInputReviewResolved:
          (input.product.preparation.configBuilder.config().sessionTitle
            ?.enabled ?? true)
            ? createApprovedTitleHandler(
                input.sessionSystem,
                input.product.executor.reportFailure,
              )
            : () => {},
        onTurnCommitted:
          (input.product.preparation.configBuilder.config().sessionTitle
            ?.enabled ?? true)
            ? createTurnTitleReviewHandler(
                input.sessionSystem,
                input.product.executor.reportFailure,
              )
            : () => {},
        onSteeringConsumed: async (steer) => {
          input.bunnyTurnSilence?.recordConsumedSteering(steer);
          input.bunnyTurnTiming?.steeringConsumed?.(steer);
          await consumeSteering(steer);
        },
        toolPolicyGuard: combineLocalTurnToolPolicyGuards(
          goalFinalReply.toolPolicyGuard,
          plan.toolGuard,
          createGoalBudgetToolPolicyGuard(),
          createSessionToolPolicyGuard(input.sessionToolPolicy),
        ),
        sessionToolPolicy: input.sessionToolPolicy,
        sessionContextStrategies: input.sessionContextStrategies,
        sessionAuxiliaryUsage: input.sessionAuxiliaryUsage,
        ...(input.onThinkerRawStreamReady
          ? { onThinkerRawStreamReady: input.onThinkerRawStreamReady }
          : {}),
        ...(input.onThinkerAdvisorRequestReady
          ? { onThinkerAdvisorRequestReady: input.onThinkerAdvisorRequestReady }
          : {}),
        ...(input.onThinkerAdvisorClearerReady
          ? { onThinkerAdvisorClearerReady: input.onThinkerAdvisorClearerReady }
          : {}),
        ...(input.onThinkerAdvisorBridgeReady
          ? { onThinkerAdvisorBridgeReady: input.onThinkerAdvisorBridgeReady }
          : {}),
        ...(input.onStructuralStall ? { onStructuralStall: input.onStructuralStall } : {}),
        sessionPtcModes: input.sessionPtcModes,
        contextStubStore: input.contextStubStore,
        toolAdmissionController: input.toolAdmissionController,
        activeTurnPrefixes: input.activeTurnPrefixes,
        ...(input.options.compatibility.backgroundTasks.listTaskIdsForSession
          ? {
              listBackgroundTaskIds:
                input.options.compatibility.backgroundTasks.listTaskIdsForSession,
            }
          : {}),
        outputTokenCap: goalVerifierOutputTokenCap,
        resolveLlmRetry: (turnInput) => {
          const sessionId = turnInput?.lease?.sessionId;
          const structuralGuards = isStructuralGuardsEnabled(
            sessionId ? input.sessionContextStrategies?.get(sessionId) : undefined,
          );
          return {
            observer: llmRetryObserver,
            subscriptionQuota: input.options.subscriptionQuota,
            networkRecovery,
            ...(recoverPartialStream ? { recoverPartialStream: true } : {}),
            ...(structuralGuards ? { replyGuard: { zlibRepetitionBreaker: true } } : {}),
          };
        },
        compactionLlmRetry: { observer: llmRetryObserver },
        // Reactive subagents §1.7 (wave 3): the sequential executor's
        // yield-to-owner-input probe over the steering composition's native
        // wait binding. jsonl (no delegationSteering) omits it — the batch
        // behavior stays exactly as before.
        ...(delegationSteering
          ? {
              resolveOwnerInputGeneration: ({ sessionId }: { sessionId: string; turnId: string }) => {
                const generation = () =>
                  Promise.resolve(delegationSteering.nativeWaits.ownerInputGeneration(sessionId));
                return generation;
              },
            }
          : {}),
        normalExtensions: [
          ...createCoordinatorTurnExtensions(input),
          ...(!isLocalSourceProvenanceEnabled(input.options.runtimeOwnerKind)
            ? []
            : [
                createRuntimeSourceReferenceExtension(
                  input.options.compatibility.attachmentRegistration,
                ),
              ]),
          plan.extension,
          goalVerifierExtension,
          createGoalBudgetSummaryExtension(),
          goalFinalReply.extension,
          // М1: every tool-result image re-encodes to the requestMedia limits
          // once, on the after-tool seam; the browser preprocessor's stricter
          // post-action ceiling still wins for its own screenshots.
          createRequestMediaEncodingExtension({
            getImageEncoding: () => {
              const { image } = parseRequestMediaConfig(
                input.product.preparation.configBuilder.config().requestMedia,
              );
              return {
                maxWidth: image.max_width,
                maxHeight: image.max_height,
                maxBase64Bytes: image.max_base64_bytes,
              };
            },
          }),
          ...normalExtensions,
        ],
        eventObserver: combineAgentEventObservers(
          ...(input.channelSystem ? [input.channelSystem.terminalReplies] : []),
          input.bunnyTurnSilence,
          input.turnLifecycleEvents,
          input.bunnyStateObserver,
          input.bunnyTurnTiming,
        ),
        turnTiming: input.bunnyTurnTiming,
        segmentMediaDescriptions: createBunnyMediaDescriptionRepository({
          db: input.bunnyDb,
          messages: {
            get: (sessionId, id) =>
              input.sessionSystem.repositories.messages.get(sessionId, id),
          },
          nowMs: input.nowMs,
        }),
        nowMs: input.nowMs,
        ...(isCommandLineRuntimeOwner(input.options.runtimeOwnerKind)
          ? { cliProductPolicy: true }
          : {}),
        ...(input.options.runtimeOwnerKind === "tui"
          ? {
              tuiProductPolicy: true,
              contentReviewEnabled: getRuntimeRegion() === "cn",
            }
          : {}),
        ...(input.options.getRunawayGuardConfig
          ? { getRunawayGuardConfig: input.options.getRunawayGuardConfig }
          : {}),
        ...(input.options.getToolResultCompactionConfig
          ? {
              getToolResultCompactionConfig:
                input.options.getToolResultCompactionConfig,
            }
          : {}),
        // Ш2: the fail-closed checkpoint barrier is composed around the
        // runtime's single durable storage worker — present (and active)
        // only in durable mode; jsonl keeps the dormant-by-composition path.
        ...(input.durableHistory
          ? { checkpointStorageWorker: input.durableHistory.worker }
          : {}),
        // W06: the session cache-warming controller (MCODE_CACHE_WARMING,
        // product default "off" — donor "streaming" is opt-in); absent
        // sessions keep the legacy path.
        cacheWarming: sessionCacheWarming,
      });
      input.options.prepared?.ptcStoreBinding?.bind(production.ptcSessionStore);
      agentHost = production;
      // W10 (review w10-review-p1 item 1): in durable mode the product turn
      // path runs through the durable turn-driver — composeProductTurnDriver
      // over the runtime's REAL pi composition root (the same ONE storage as
      // the canonical history, the checkpoint barrier and the orchestration
      // scheduler), delegating every turn step to the part-A product loop
      // (the existing executor) through the TurnStepExecutor seam. jsonl
      // compatibility mode keeps the direct part-A host — the mode follows
      // MCODE_HISTORY_PROVIDER exactly like the history resolver (no
      // separate behavioral flag).
      const durableStores = input.durableHistory;
      const host = durableStores
        ? withProductTurnDriver({
            // Per-session model: the driver's durable state rides the
            // SESSION's own pi root (its port and bridge conversation are
            // file-local), so driver checkpoints coexist across processes
            // exactly like the history files.
            rootOfSession: (sessionId) => durableStores.piOf(sessionId),
            host: production.host,
            sessions: input.sessionSystem.sessions.repository,
            agents: input.product.agents,
            canonicalHistory: input.sessionSystem.canonicalHistory,
            ...(input.nowMs ? { nowMs: input.nowMs } : {}),
          })
        : production.host;
      return host;
    },
    disposeRuntimeSession: async (sessionId) => {
      try {
        await requireAgentRuntime(agentHost?.lifecycle).disposeSession(sessionId);
      } finally {
        input.sessionPermissionModes.release(sessionId);
        input.sessionToolPolicy.release(sessionId);
        input.sessionContextStrategies.release(sessionId);
        input.sessionAuxiliaryUsage.release(sessionId);
        input.sessionPtcModes.release(sessionId);
        input.compactionBuffers.delete(sessionId);
        input.activeTurnPrefixes.releaseChild(sessionId);
        input.advisorCoordinationGuard.clearSession(sessionId);
        input.contextStubStore.clearSession(sessionId);
        input.toolAdmissionController.clearSession(sessionId);
        sessionCacheWarming.disposeSession(sessionId);
        const browserAdapter = input.options.browserUse?.adapter as
          | { disposeSession?(sessionId: string): Promise<unknown> }
          | undefined;
        try {
          await browserAdapter?.disposeSession?.(sessionId);
        } finally {
          await dependencies.disposeMcpSession(sessionId);
        }
      }
    },
    admissionPolicy: composeTurnAdmissionPolicies(
      plan.admission,
      createMemoryRecallAdmissionPolicy(),
    ),
    submissionPreparation: composeTurnSubmissionPreparations(
      createPlanEntrySubmissionPreparation(plan),
      createGoalTurnSubmissionPreparation({
        prepare:
          input.options.compatibility.sessionV2.goals.prepareTurnAdmission,
        hasPendingPlan: (sessionId) =>
          plan.lifecycleFence.blocks({ sessionId }),
        hasPriorityMailboxWork: async (sessionId) =>
          hasPriorityUserQueueItem(
            await input.sessionSystem.queue.committed.list(sessionId),
          ),
      }),
    ),
    forkProjections: {
      forkPrefix: async (request) => {
        const sourcePlan =
          await input.sessionSystem.planDocuments.resolveAndEnsure(
            request.sourceSessionId,
          );
        await input.options.compatibility.sessionV2.diff.capability.forkPrefix({
          ...request,
          excludedFilePaths: [sourcePlan.canonicalPath],
        });
      },
    },
    rewindProjections: {
      preflight: (request) =>
        input.options.compatibility.sessionV2.diff.rewind.preflight(request),
      apply: (request) =>
        input.options.compatibility.sessionV2.diff.rewind.apply(request),
      deleteTurns: async (request) => {
        await input.options.compatibility.sessionV2.diff.rewind.deleteTurns(
          request,
        );
        await input.inspector?.service.deleteTurns(
          request.sessionId,
          request.turnIds,
        );
      },
    },
    onTurnDiffRewindSkipped: (event) =>
      input.options.logger?.warn(
        { ...event },
        "Turn diff rewind phase skipped",
      ),
    ...createRuntimeQueueSelection({
      questionnaires: input.options.compatibility.peripherals.questionnaires,
      goals: input.options.compatibility.sessionV2.goals,
      queue: input.sessionSystem.queue.committed,
      lifecycleFence: plan.lifecycleFence,
      entryEnabled: planEntryEnabled,
    }),
    createMessageDelivery: createTurnSystemMessageDelivery(
      input.messageDelivery,
    ),
    turnSettlement: withAssignmentTurnSettlement(
      {
        owns: async (sessionId) => {
          const session = await input.sessionSystem.repositories.sessions.get(sessionId);
          return (
            session !== undefined &&
            input.sessionSystem.coordinatorOwnership.standing(session) !== undefined
          );
        },
        settled: input.assignmentTurnSettled,
      },
      input.product.turnSettlement,
    ),
    onQueueWakeFailure: createQueueWakeFailureReporter(
      input.product.executor.reportFailure,
      "turn_submit_queue_wake_failed",
    ),
    onRuntimeRecoveryFailure: createQueueWakeFailureReporter(
      input.product.executor.reportFailure,
      "runtime_recovery_failed",
    ),
    ...(delegationSteering ? { delegationSteering } : {}),
    nowMs: input.nowMs,
    });
    const harness = requireAgentRuntime(agentHost?.lifecycle);
    let harnessClosing: Promise<void> | undefined;
    const closeHarness = (): Promise<void> => {
      harnessClosing ??= harness.close ? harness.close() : Promise.resolve();
      return harnessClosing;
    };
    input.options.compatibility.backgroundTasks.bindNotificationReceipts?.(
      baseTurnSystem.receipts,
    );
    return {
      ...baseTurnSystem,
      pluginHooks: harness.pluginHooks,
      closeHarness,
      cacheWarming: ownerCacheWarmingSurface,
      ...(delegationSteering ? { nativeTaskWaits: delegationSteering.nativeWaits } : {}),
      close: async () => {
        let failure: unknown;
        try {
          await baseTurnSystem.close();
        } catch (error) {
          failure = error;
        }
        try {
          await closeHarness();
        } catch (error) {
          failure ??= error;
        }
        sessionCacheWarming.dispose();
        if (delegationSteering) {
          try {
            await delegationSteering.close();
          } catch (error) {
            failure ??= error;
          }
        }
        if (failure !== undefined) throw failure;
      },
    };
  } catch (error) {
    if (delegationSteering) await delegationSteering.close();
    throw error;
  }
}

function initializeRuntimeCron(
  input: RuntimeServiceOwnerInitializationInput,
  turnSystem: TurnSystemOwner,
  applications: RuntimeApplications,
  lifecycle: Pick<SessionLifecycleService, "mutateSession">,
): InitializedCronService {
  const scheduler = input.schedulerOverride ?? input.options.scheduler;
  if (!scheduler) {
    throw new Error("Runtime Cron services require an owned Scheduler client.");
  }
  const sessionPorts =
    input.options.overrides?.cron?.sessionPorts ??
    createRuntimeCronSessionPorts({
      agentSessionPorts: input.agentSessionPorts,
      sessions: input.sessionSystem,
      turns: turnSystem.turns,
      reportFailure: input.product.executor.reportFailure,
      lifecycle,
      deletion: applications.session.lifecycle,
      resolveDefaultWorkspaceDir:
        input.options.compatibility.sessionV2.workspace.defaultDirectory,
    });
  return initializeCronService({
    db: input.options.db,
    scheduler,
    ...(input.options.metrics ? { metrics: input.options.metrics } : {}),
    sessionPorts,
    modelSelection: {
      resolve: (model) =>
        resolveLocalRuntimeModelKey(
          input.product.preparation.configBuilder.config(),
          model,
        ),
    },
    nowMs: input.nowMs,
    recoverPendingRuns: input.options.recoverPersistedState !== false,
  });
}
async function initializeSessionApplications(
  input: RuntimeServiceOwnerInitializationInput,
  turnSystem: TurnSystemOwner,
  plugin: InitializedPluginService,
  isSessionOwnedByScheduledTask: (sessionId: string) => boolean,
): Promise<{
  readonly sessionApplications: InitializedSessionApplicationSystem;
  readonly applications: RuntimeApplications;
  readonly agentApplication: AgentApplication;
  readonly runtimeConversation: RuntimeConversation;
}> {
  const sessionApplications = initializeSessionApplicationSystem({
    owner: input.sessionSystem,
    pin: input.pinService,
    canvas: input.canvas,
    compatibility: input.options.compatibility.sessionV2,
    archiveTitleModel: input.archiveTitleModel,
    maintenance: turnSystem.maintenance,
    facts: input.facts,
    processStartedAtMs: input.processStartedAtMs,
    ...(input.product.promptSnapshots
      ? { promptSnapshots: input.product.promptSnapshots }
      : {}),
  });
  const applications = initializeApplications({
    sessionSystem: sessionApplications,
    compatibility: input.options.compatibility.sessionV2,
    attachmentRegistration: input.options.compatibility.attachmentRegistration,
    resolveAgentWriteTarget: input.agentSessionPorts.resolveWriteTarget,
    requireExactAgentKey: input.agentSessionPorts.requireExactAgentKey,
    ...createRuntimePluginSessionLifecycle(turnSystem, plugin),
    turn: turnSystem.turns,
    assertSessionDeletionAllowed: async (sessionId) => {
      if (isSessionOwnedByScheduledTask(sessionId)) {
        throw new AppError(
          409,
          "CRON_OWNED_SESSION",
          "This session is owned by a scheduled task. Delete the scheduled task instead.",
        );
      }
    },
    conversationMutationPort: input.sessionSystem.conversationMutationState,
    auxiliaryUsage: input.sessionAuxiliaryUsage,
    conversationMutationWorkflow: createProductionConversationMutationWorkflow({
      sessionFork: input.sessionSystem.fork,
      forkState: createForkState({
        ...input.options.compatibility.sessionV2,
        ptcStore: input.options.prepared?.ptcStoreBinding?.forkState,
        plan: {
          documents: input.sessionSystem.planDocuments,
          modes: input.sessionSystem.sessions.interactionMode,
        },
      }),
      sessionRewind: input.sessionSystem.messages.rewind,
      rewindPreview: input.options.compatibility.sessionV2.diff.rewind,
      operations: input.sessionSystem.sessions.operationIntents,
      mutationPlanState: input.sessionSystem.conversationMutationState,
      ...rewindEditActiveTurn(turnSystem),
      stream: input.sessionSystem.stream,
      turn: turnSystem.turns,
      trustedEditSubmission: turnSystem.trustedEditSubmission,
      questionnaires:
        input.options.compatibility.questionnaires.createService(),
      sessionPermissionModes: input.sessionPermissionModes,
      sessionToolPolicy: input.sessionToolPolicy,
      sessionPtcModes: input.sessionPtcModes,
      sessionContextStrategies: input.sessionContextStrategies,
      contextStubStore: input.contextStubStore,
      toolAdmissionController: input.toolAdmissionController,
      activeTurnPrefixes: input.activeTurnPrefixes,
      worktree: input.options.forkWorktree ?? unavailableForkWorktree,
      attachmentRegistration:
        input.options.compatibility.attachmentRegistration,
      publishGlobalEvent: input.writeGlobalEvent,
    }),
    publishGlobalEvent: input.writeGlobalEvent,
    ...(input.options.nowMs ? { nowMs: input.options.nowMs } : {}),
    ...(input.options.metrics ? { metrics: input.options.metrics } : {}),
    onRootBestEffortFailure: (failure) =>
      reportRootBestEffortFailure(
        input.product.executor.reportFailure,
        failure,
      ),
  });
  const agentApplication = createRuntimeAgentApplication(input, applications);
  const runtimeConversation = composeV1Conversation({
    attachmentRegistration: input.options.compatibility.attachmentRegistration,
    rootAgents: input.agentSessionPorts.roots,
    resolveAgentWriteTarget: input.agentSessionPorts.resolveWriteTarget,
    sessions: input.sessionSystem,
    turns: turnSystem.turns,
    lifecycle: sessionApplications.session.lifecycle,
    deletion: applications.session.lifecycle,
    root: applications.session.root,
    onQueueWakeFailure: createQueueWakeFailureReporter(
      input.product.executor.reportFailure,
      "conversation_queue_wake_failed",
    ),
  });
  return {
    sessionApplications,
    applications,
    agentApplication,
    runtimeConversation,
  };
}

/** Lets Rewind/Edit refuse a Turn that another live Runtime owns. */
function rewindEditActiveTurn(turnSystem: TurnSystemOwner) {
  const inspection = turnSystem.inspection;
  return inspection
    ? { activeTurn: (sessionId: string) => inspection.activeTurn(sessionId) }
    : {};
}
function createOptionalCronDelivery(
  cron: InitializedCronService | undefined,
  options: CreateRuntimeServicesOptions,
  turnSystem: TurnSystemOwner,
  product: ProductionSessionComposition["product"],
): CronTurnDeliveryPort | undefined {
  return createOptionalRuntimeCronTurnDelivery(
    Boolean(cron),
    options.overrides?.cron?.turnDelivery,
    turnSystem.turns,
    product.executor.reportFailure,
  );
}
function initializeRuntimeSandbox(
  options: ResolvedCreateRuntimeServicesOptions,
) {
  return composeLocalSandboxService({
    ...options,
    configWriter: options.compatibility.sandbox.writeConfig,
    evalReporter: options.compatibility.sandbox.eval,
    sandboxDescriptors: options.overrides?.sandbox?.descriptors,
  });
}

const PTC_SCRIPT_RESOLUTION_ONLY_ROOTS: PtcScriptRoots = {
  user: "/nonexistent/user/ptc",
  skills: [],
  homeDir: "/nonexistent/home",
  workspaceDir: "/nonexistent/workspace",
};
const PTC_PROGRAM_BASE = "run_code.js";
type EsmLexerParse = typeof import("es-module-lexer")["parse"];

function createPtcScriptRefusedImport(
  initSync: () => void,
  parse: EsmLexerParse,
): (content: string) => string | undefined {
  let lexerReady = false;
  return (content: string): string | undefined => {
    if (!lexerReady) {
      initSync();
      lexerReady = true;
    }
    let imports: ReturnType<EsmLexerParse>[0];
    try {
      [imports] = parse(content);
    } catch {
      return undefined;
    }
  for (const item of imports) {
    if (item.d === -2 || item.n === undefined) continue;
    if (!item.n.trim()) continue;
    try {
      normalizePtcScriptSpecifier(
        PTC_PROGRAM_BASE,
        item.n,
        PTC_SCRIPT_RESOLUTION_ONLY_ROOTS,
      );
    } catch {
      return item.n;
    }
  }
    return undefined;
  };
}

function matchesAgentResourceInstanceSync(
  dataDir: string,
  agentName: string | undefined,
  expectedInstanceId: string,
): boolean {
  if (
    !agentName ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      expectedInstanceId,
    )
  ) {
    return false;
  }
  const agentsDir = path.resolve(dataDir, "agents");
  const agentDir = path.resolve(agentsDir, agentName);
  if (path.dirname(agentDir) !== agentsDir) return false;
  const marker = path.join(agentDir, ".agent-instance-id");
  try {
    const directory = lstatSync(agentDir);
    if (!directory.isDirectory() || directory.isSymbolicLink()) return false;
    const before = lstatSync(marker);
    if (!before.isFile() || before.isSymbolicLink() || before.size > 128)
      return false;
    const value = readFileSync(marker, "utf8").trim();
    const after = lstatSync(marker);
    return (
      value === expectedInstanceId &&
      after.isFile() &&
      !after.isSymbolicLink() &&
      after.ino === before.ino &&
      after.dev === before.dev &&
      after.mtimeMs === before.mtimeMs
    );
  } catch {
    return false;
  }
}

function ptcScriptSkillRoots(
  config: LocalRuntimeConfig,
  scope: {
    readonly agentName: string;
    readonly workspaceDir: string;
    readonly expectedAgentInstanceId?: string;
    readonly excludeAgentResources?: boolean;
  },
): readonly PtcSkillRootInput[] {
  const exclude =
    scope.excludeAgentResources === true ||
    (Boolean(scope.expectedAgentInstanceId) &&
      !matchesAgentResourceInstanceSync(
        config.dataDir,
        scope.agentName,
        scope.expectedAgentInstanceId!,
      ));
  return readConfiguredSkillRoots(
    config,
    scope.agentName,
    scope.workspaceDir,
    undefined,
    exclude,
  ).map((root) => ({
    rootPath: root.rootPath,
    ...(root.kind === "workspace"
      ? { workspaceBoundary: path.dirname(path.dirname(root.rootPath)) }
      : {}),
  }));
}

async function ptcScriptHostOptions(
  input: RuntimeServiceOwnerInitializationInput,
  scriptsEnabled: boolean,
): Promise<{
  readonly ptcScripts?: PtcScriptHost;
  readonly ptcScriptCatalog?: PtcScriptCatalogLoader;
  readonly ptcScriptCatalogInjected?: PtcScriptCatalogInjection;
}> {
  if (!scriptsEnabled) return {};
  const { initSync, parse } = await import("es-module-lexer");
  const config = () =>
    input.product.preparation.configBuilder.config() as LocalRuntimeConfig;
  const host = createPtcScriptHost({
    dataDir: () => config().dataDir,
    homeDir: () => homedir(),
    skillRoots: (scope) => ptcScriptSkillRoots(config(), scope),
    refusedImport: createPtcScriptRefusedImport(initSync, parse),
  });
  return {
    ptcScripts: host,
    ptcScriptCatalog: async (sessionId) => {
      const session =
        await input.sessionSystem.sessions.repository.get(sessionId);
      const ptcOverride = input.sessionPtcModes.get(sessionId);
      const ptcEnabled =
        ptcOverride !== undefined ? ptcOverride : session?.toolCallMode === "ptc";
      if (!session || !ptcEnabled)
        return { status: "disabled" };
      return {
        status: "enabled",
        load: async () => {
          const catalog = readPtcScriptCatalog(
            host.importable({
              workspaceDir: session.workspaceDir,
              agentName: session.agentName,
              ...(session.isDefaultWorkspace
                ? { isDefaultWorkspace: true }
                : {}),
            }),
          );
          const content = renderPtcScriptCatalog(catalog);
          return content
            ? {
                content,
                entries: catalog.entries.length,
                truncated: catalog.hidden > 0,
              }
            : undefined;
        },
      };
    },
    ptcScriptCatalogInjected: (injected) =>
      report(() =>
        input.product.runner?.metricsClient?.histogram(
          "ptc_script_catalog_entries",
          injected.entries,
          { truncated: injected.truncated ? "true" : "false" },
        ),
      ),
  };
}

function createRuntimePtcStoreBinding(
  logger?: PtcSessionStoreLogger,
): RuntimePtcStoreBinding {
  const sink = logger ?? runtimeLogger;
  let store: PtcSessionStore | undefined;
  let disabled = false;
  const pending = new Set<string>();
  return {
    bind(bound) {
      if (bound === undefined) {
        store = undefined;
        disabled = true;
        pending.clear();
        return;
      }
      store = bound;
      for (const sessionId of pending) bound.markContextReset(sessionId);
      pending.clear();
    },
    notifyContextReset(sessionId) {
      if (store) store.markContextReset(sessionId);
      else if (!disabled) pending.add(sessionId);
    },
    forkState: {
      copySession: async ({
        sourceSessionId,
        targetSessionId,
        throughAssistantMessageId,
      }) => {
        try {
          await store?.copySession(
            sourceSessionId,
            targetSessionId,
            throughAssistantMessageId
              ? { throughAssistantMessageId }
              : undefined,
          );
        } catch (error) {
          try {
            sink?.warn?.(
              {
                source_session_id: sourceSessionId,
                target_session_id: targetSessionId,
                error: describeError(error),
              },
              "ptc session store copy failed during fork",
            );
          } catch {
            // Best-effort diagnostic only.
          }
        }
      },
      deleteSession: async (sessionId) => {
        try {
          await store?.deleteSession(sessionId);
        } catch (error) {
          try {
            sink?.warn?.(
              { session_id: sessionId, error: describeError(error) },
              "ptc session store cleanup failed during fork compensation",
            );
          } catch {
            // Best-effort diagnostic only.
          }
        }
      },
    },
  };
}

const COORDINATOR_ROSTER_RETRY_DELAYS_MS: readonly number[] = [
  5_000, 30_000, 120_000, 600_000,
];

async function readRuntimeCoordinatorRoster(
  agents: Pick<LocalAgentService, "listBuiltinDefinitions">,
  logger: Pick<PluginServiceLogger, "error" | "info">,
): Promise<CoordinatorRoster> {
  if (typeof agents.listBuiltinDefinitions !== "function") {
    return createCoordinatorRoster([]);
  }
  try {
    return createCoordinatorRoster(await agents.listBuiltinDefinitions());
  } catch (error) {
    logger.error(
      { error: describeError(error) },
      "Built-in coordinator Agents could not be read; every Session is ordinary",
    );
    let read: CoordinatorRoster | undefined;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (index: number) => {
      timer = setTimeout(() => {
        timer = undefined;
        if (closed) return;
        void agents
          .listBuiltinDefinitions()
          .then((definitions) => {
            if (closed) return;
            read = createCoordinatorRoster(definitions);
            logger.info(
              { retry: index + 1 },
              "Built-in coordinator Agents were read on retry",
            );
          })
          .catch((retryError) => {
            if (closed) return;
            if (index + 1 < COORDINATOR_ROSTER_RETRY_DELAYS_MS.length) {
              schedule(index + 1);
              return;
            }
            logger.error(
              {
                error: describeError(retryError),
                retries: COORDINATOR_ROSTER_RETRY_DELAYS_MS.length,
              },
              "Built-in coordinator Agents could not be read after retries; every Session stays ordinary",
            );
          });
      }, COORDINATOR_ROSTER_RETRY_DELAYS_MS[index] ?? 0);
      timer.unref?.();
    };
    schedule(0);
    return {
      coordinationOf: (agentName) => read?.coordinationOf(agentName),
      available: () => read !== undefined,
      close: () => {
        closed = true;
        if (timer) clearTimeout(timer);
        timer = undefined;
      },
    };
  }
}
