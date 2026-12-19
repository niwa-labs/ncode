import { randomUUID as compactionProgressId } from 'node:crypto';
import path, { dirname } from 'node:path';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { RuntimeTool } from '@mavis/agent-core/tools';
// pi 48c8f322: `streamSimple` lives in the pi-ai `./compat` entry; streamFns
// take the normalized TranscriptContext (system prompt folded into the leading
// system message).
import { normalizeContext, streamSimple, type Api, type Model } from '@earendil-works/pi-ai/compat';

import { createSavePtcScriptTool } from '@mavis/agent-tools/desktop';
import { createCasToolOutputSpill } from '@mavis/agent-tools/truncation/cas-spill';
import { openCas, parseCasSpillRef, type CasStore } from '@mavis/cas';
import { resolveCompactionModeEnv } from '@mavis/context-compaction';
import { createLogger } from '@mavis/logging';
import type { GlobalEventInput } from '@mavis/shared/global-events';
import type { StorageWorker } from '@mavis/storage-worker';

import { mutableTitleContext } from './agent-host/preparation/text-completion.js';
import { createHostCompactionModelWiring } from './agent-host/preparation/compaction-model/host-compaction-model-wiring.js';
import { resolveSegmentContextBudget } from '@mavis/shared/segment-context-budget';
import {
  overridesGenericReminders,
  readTrustedAgentProfileCoordination,
  type AgentCoordinationConfig,
} from '@mavis/shared/agent-coordination';
import { createProductionRunawayGuardExtension } from './runaway-guard/extension.js';
import type {
  AgentExtension,
  InternalTurnPromptReadRegistry,
  PromptSnapshotSource,
  TurnAssemblyCtx,
} from '@mavis/agent-runtime';
import {
  sessionReportExtension,
  terminalResponseRecoveryExtension,
  webSearchContentBudgetExtension,
  type ToolOutputArtifact,
  type ToolOutputArtifactInput,
} from '@mavis/agent-extension';
import { withLLMRetry } from '@mavis/agent-core/pi-turn-runner';
import type { IAgentConfig } from '@mavis/protocol';
import { adaptCanonicalHistory } from './lifecycle/canonical-history.adapter.js';
import { createHostPtcWiring } from './lifecycle/ptc-session-store-composition.js';
import type { HostPtcOptions } from './lifecycle/ptc-session-store-composition.js';
import { readNcodeEnvWithKey, readTrimmedNcodeEnv } from '@mavis/shared/env';
import {
  noBuiltinToolsFromEnv,
  parseRequestMediaConfig,
  parseToolResultCompactionConfig,
  readDefaultThinkerFromDisk,
  readProfileEnv,
  resolveCasRootForDataDir,
  type RequestImageSettings,
  type RequestMediaSettings,
  type ResolvedAgentCapabilities,
  type RunawayGuardOverride,
} from '@mavis/config';
import type { AppDb } from '../../infra/db/client.js';

import type { ManagedSkillReceiptStore } from '@mavis/shared/local-runtime-managed-skills';
import type { ContentSafetyService } from '../content-safety/index.js';
import {
  sessionToolPolicyAllowsTool,
  type SessionToolPolicyRegistry,
} from '../permission/session-tool-policy.js';
import { modelConfigForRef, modelThinkingAcceptance } from '../model-system/index.js';
import {
  ImageArtifactStore,
  resolveArtifactsDir,
} from '../session-system/messages/history/image-artifact-store.js';
import {
  createSideChatModeMessage,
  isSideChatModeMessage,
  ArchiveTitleModelAdapter,
  type RootArchiveTitleModel,
  type SessionAuxiliaryUsageRegistry,
  type SessionRecord,
  type SessionSystemOwner,
  resolveSessionHistoryPaths,
} from '../session-system/index.js';
import { isPeekSession } from '../session-system/index.js';
import {
  createDesktopSafetyCheck,
  createLocalHarness,
  createLocalMachineCompute,
  createLocalRunScopes,
  withForceReleaseProbe,
  createNativeLocalAgentPreparation,
  createNativePtcResultProjection,
  type LocalAgentHostComposition,
  type LocalAgentPreparationService,
  type NativeAgentPreparationOptions,
  type NativeLocalAgentPreparationOptions,
} from './agent-host/index.js';
import {
  type AgentEventBestEffortObserver,
  type AgentExecutionSource,
  type AgentHostAssemblyObserver,
  type AgentHostTurnCapabilityLifecycle,
  type AgentHostTurnCapabilityView,
  type LocalAgentTurnRunnerOptions,
  type LocalRuntimeTurnExecutorOptions,
  type LocalRuntimeTurnToolContext,
  type LocalToolResultHistoryFinalizer,
  type LocalTurnAskUserPolicySource,
  type LocalTurnOutputTokenCapResolver,
  type LocalTurnToolPolicyGuard,
  type LocalTurnRawToolSources,
  type TurnRequestControlResolver,
  type TurnUsageRecorderResolver,
  type LocalTurnPermissionGateOptions,
  type AgentExecutionSnapshot,
  type AgentHostDependencies,
  type RequiredAgentEventProjector,
  type RequiredAgentRuntimeProjector,
  type HarnessActiveRuns,
  type HarnessCompactionScope,
  type HarnessDependencies,
  type HarnessObservability,
  type HarnessProductPolicy,
  type HostBinding,
  type HostCompactionBinding,
  type HostEventPorts,
  type HostInputPreparation,
  type HostToolSourceRequest,
  type PluginHookSource,
  type MessagesFileApiPatcherLogger,
  type MemorySummaryContextLoader,
  ActiveTurnPrefixRegistry,
  combineAgentEventObservers,
  createAssetsUploadSyncRecorder,
  createLlmContextOverflowRecovery,
  hasComputerUseHistory,
  isCacheBreakTelemetryEnvEnabled,
  isComputerUseInvocation,
  projectTurnRequestContext,
  readSessionAgentExecutionSnapshot,
  resolveExecutorCheckpointBarrier,
  scopeSegmentCompaction,
  UNBOUNDED_HARNESS_LIMITS,
} from '@mavis/harness';
import {
  AutomaticContextCompactor,
  createMainRequestProjection,
  type EarlierFilesResolver,
  type MainRequestProjection,
  type RequestMessageFilter,
  type ToolResultCompactionConfig,
  type SubagentCheckpointStateSource,
} from '@mavis/harness/compaction';
import type { TurnSystemHostCapabilities } from './contracts.js';
import type { SessionCacheWarming } from './agent-host/cache-warming/session-cache-warming.js';
import {
  resolveSessionCodemodeBeta,
  type SessionPtcModeRegistry,
} from './agent-host/codemode-gate.js';
import { readSessionToolEnv } from './session-tool-env.js';
import {
  createRuntimeContextCompressorRegistry,
  createWireBarrierCompressorAdapter,
  isProactiveBackgroundCompactionEnabled,
  resolveSessionCompressionPolicy,
} from './compaction/compressor-registry.js';
import { ContextOperationStore } from './compaction/context-operation-store.js';
import {
  createTurnContextWire,
  resolveContextWireEnabled,
  type TurnContextWire,
} from './compaction/context-wire.js';
import {
  createProductUnifiedCompaction,
  type ProductUnifiedCompaction,
} from './compaction/product-unified-compaction.js';
import { TurnImageResidency } from './compaction/turn-image-residency.js';
import {
  ContextStructurerSessionManager,
  STRUCTURER_SESSION_PURPOSE,
  createContextStructurerExtension,
  resolveContextStructurerConfig,
  type EvidenceBriefPacketInput,
  type EvidenceBriefPacketResult,
  type EvidenceBriefPendingToolCall,
  type EvidenceQuoteVerification,
  type EvidenceRecord,
  type SessionContextStrategyRegistry,
  type StructurerCrystallizePlanResult,
  type StructurerLlmCallEnv,
  type ThinkerAdvisorRequestClearer,
  type ThinkerAdvisorRequestConsumer,
  type ThinkerAdvisorRequestPeeker,
  type ThinkerRawStreamSnapshot,
} from './context-structurer/index.js';
import {
  recordAssistantUsageToAuxLedger,
  resolveAuxModel,
  type AuxModelResolutionDeps,
} from './aux-llm.js';
import {
  ContextStubStore,
  EXPAND_EVIDENCE_TOOL_NAME,
  INPUT_FILTER_REASON,
  ToolAdmissionController,
  appendExpandEvidenceToolIfEnabled,
  createToolOutputAdmissionExtension,
  formatStructurerStageFocus,
  shouldRegisterExpandEvidenceTool,
  type SessionKind,
} from './tool-output-admission/index.js';
import {
  StructuralGuardTracker,
  createStructuralGuardsExtension,
  isStructuralGuardsEnabled,
  type StructuralStallEvent,
} from './structural-guards.js';
import { createHostCapabilityRegistry } from './product-tools/host-capability-adapters.js';
import { desktopPromptBlocks } from './product-tools/desktop-catalog-rules.js';
import { prepareDesktopBashTools } from './product-tools/desktop-bash-tools.js';
import { createFileApiRuntime } from './persistence/file-api-upload.repository.js';
import { createSegmentCompactionCoordinator } from './compaction/segment/composition.js';
import type {
  CoordinatorConfigRepairPort,
  SegmentContextConfig,
  SegmentMediaDescriptionStore,
} from './compaction/segment/ports.js';
import {
  ToolOutputArtifactRepository,
  type ToolOutputArtifactWriteInput,
} from './persistence/tool-output-artifact.repository.js';
import { isProductionRuntimeErrorRetryable } from './runtime-error-retry-policy.js';
import { packagedPtcWorkerUrl } from './runtime/ptc-worker-url.js';
import {
  productionEmergencyFilesGrant,
  productionEmergencyPorts,
  segmentProfileSessions,
} from './runtime/emergency/production.js';
import { productionContextResetPort } from './runtime/emergency/context-reset.js';
import {
  agentHomeGrantSource,
  assignmentSpaceGrantSource,
  backgroundTaskOutputGrantSource,
  compactionSnapshotGrantSource,
  createSessionReadableGrantResolver,
  runtimeWorkspaceGrantSource,
  sessionAttachmentGrantSource,
  toolOutputGrantSource,
} from './runtime/session-readable-grants.js';
import { pluginReadGrantSources } from './runtime/plugin-grant-sources.js';
import type { ComputerUseCaptureResolver } from './computer-use-capture/contracts.js';
import { createComputerUseCaptureStarter } from './computer-use-capture/session.js';

import type { MemoryContextCompactorFactory } from '../memory-system/index.js';

export { createGlobalMemoryModelCompletion } from '../memory-system/index.js';
export {
  createSessionLLMRetryEventObserver,
  createContentReviewSlowEventObserver,
} from './lifecycle/production-event-observers.js';

/** Per-turn facts a product uses to resolve its raw tool sources. */
interface LocalTurnToolSourcesInput {
  readonly session: SessionRecord;
  readonly turnId: string;
  readonly resourceAgentName: string;
  readonly builtinCapabilities?: ResolvedAgentCapabilities;
  readonly toolsDisabled: boolean;
  /** External-tools-only mode: native sources off, configured MCP only. */
  readonly noBuiltinTools?: boolean;
  readonly computerUseActive: boolean;
  readonly excludeAgentResources?: boolean;
  readonly skipAgentResolution?: boolean;
  readonly expectedAgentInstanceId?: string;
  readonly agentMemoryEnabled?: boolean;
  readonly agentMemoryReadNames?: readonly string[];
  readonly allowedSkillNames?: readonly string[];
  readonly allowedExtensionSkillNames?: readonly string[];
  readonly miniappAvailable?: boolean;
  readonly pptPreviewAvailable?: boolean;
  readonly pluginRecommendationAvailable?: boolean;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  /** Trusted built-in coordinator capabilities; absent for every ordinary Agent. */
  readonly coordination?: AgentCoordinationConfig;
}

export interface ProductionAgentProductCapabilities<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly agents: AgentExecutionSource<TAgent>;
  /** Rewrites a coordinator's corrupt built-in configuration (emergency rebuild spec 8). */
  readonly coordinatorConfigRepair?: CoordinatorConfigRepairPort;
  /** Optional encrypted template reader shared with AgentHost's per-turn assembly. */
  readonly promptSnapshots?: PromptSnapshotSource;
  readonly internalTurnPromptReads?: Pick<InternalTurnPromptReadRegistry, 'take'>;
  readonly capabilities?: {
    resolve(agentName: string): Promise<ResolvedAgentCapabilities>;
  };
  readonly preparation: NativeAgentPreparationOptions;
  readonly turnRuntimeFacts: import('@mavis/harness').TurnRuntimeFactSource;
  readonly checkpointState: SubagentCheckpointStateSource;
  readonly toolSources: {
    resolve(input: LocalTurnToolSourcesInput): Promise<LocalTurnRawToolSources>;
  };
  readonly inputPreparation: HostInputPreparation;
  readonly terminalMemory: {
    record(input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly agentName: string;
      readonly status: 'finished' | 'error' | 'aborted' | 'interrupted';
      readonly errorMessage?: string;
    }): Promise<unknown>;
  };
  readonly permission: LocalTurnPermissionGateOptions;
  /**
   * Asset files (attachments, generated media) the given Sessions registered.
   * They become part of the Session read grant; see `session-readable-grants.ts`.
   */
  readonly sessionAssets?: {
    listSessionReadablePaths(sessionIds: readonly string[]): Promise<readonly string[]>;
  };
  /** An Agent's homes in its private data directory, read-granted to its Sessions. */
  readonly agentHomeDirectories?: (agentName: string) => readonly string[];
  /** Runner sinks plus the live context-usage projection. */
  readonly runner: Omit<HarnessObservability, 'beginComputerUseCapture'> &
    Pick<LocalAgentTurnRunnerOptions, 'contextUsage'>;
  readonly executor: Pick<
    LocalRuntimeTurnExecutorOptions<TAgent, LocalRuntimeTurnToolContext>,
    | 'fileChanges'
    | 'reportFailure'
    | 'projectRuntimeEvent'
    | 'createChildBashLifecycle'
    | 'createTurnToolSafetyGuard'
    | 'ptcSurface'
    | 'onReplyCommitted'
    | 'productRequestHooks'
  >;
  readonly fileApi?: {
    readonly fetchImpl?: typeof fetch;
    readonly logger?: MessagesFileApiPatcherLogger;
  };
  /** Optional product-domain observer fed only immutable v2 Turn facts. */
  readonly eventObserver?: AgentEventBestEffortObserver;
  /** Required post-settlement product participant; failures remain visible to TurnSystem. */
  readonly turnSettlement?: RequiredAgentTurnSettlement;
  readonly normalExtensions?: readonly AgentExtension[];
  /** SE-SW-002: the durable storage worker for the fail-closed checkpoint barrier. */
  readonly checkpointStorageWorker?: StorageWorker;
  /** Request barrier and step stop for Turns the product accounts in logical requests. */
  readonly turnRequestControl?: TurnRequestControlResolver;
  /** Counting-only usage observation for Turns whose requests the product charges. */
  readonly turnUsageRecorder?: TurnUsageRecorderResolver;
}

interface RequiredAgentTurnSettlement {
  settle(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly status: 'completed' | 'failed' | 'aborted';
  }): Promise<void>;
  /** Called once TurnSystem has exhausted its settle retries for this Turn. */
  abandon?(input: { readonly sessionId: string; readonly turnId: string }): Promise<void>;
}

export type ProductionAgentPreparation = Pick<
  LocalAgentPreparationService,
  | 'prepare'
  | 'prepareCompaction'
  | 'credential'
  | 'buildAgentConfig'
  | 'previewSystemPrompt'
  | 'resolveModel'
  | 'bindSessionModelRepair'
  | 'bindTaskSessionBindings'
  | 'bindCoordinatorScope'
  | 'bindPromptOverride'
  | 'bindAdditionalWorkspaceRoots'
  | 'bindAgentShellResolver'
  | 'bindCoordinatorMemoryProvider'
  | 'ptcStoreRequested'
>;

export interface ProductionSessionTitleProductCapabilities<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> {
  readonly agents: AgentExecutionSource<TAgent>;
  readonly preparation: ProductionAgentPreparation;
}

/**
 * Unified runtime bridge between the ContextStructurerSessionManager (Thinker) and
 * the Advisor product layer (`guarded`, `adaptive`).
 */
export interface ThinkerAdvisorBridge {
  readonly observeRawWorkerMessages: (
    sessionId: string,
    messages: readonly AgentMessage[],
  ) => void;
  readonly getRawStream: (sessionId: string) => ThinkerRawStreamSnapshot | undefined;
  readonly getEvidenceStore: (sessionId: string) => readonly EvidenceRecord[];
  readonly getMaxEvidenceOrdinal: (sessionId: string) => number;
  readonly verifyEvidenceQuote: (
    sessionId: string,
    stepId: string,
    quote: string,
    mode?: 'exact' | 'tokens',
  ) => EvidenceQuoteVerification;
  readonly buildEvidenceBriefPacket: (
    sessionId: string,
    input: EvidenceBriefPacketInput,
  ) => EvidenceBriefPacketResult;
  readonly peekPendingAdvisorRequest: ThinkerAdvisorRequestPeeker;
  readonly consumePendingAdvisorRequest: ThinkerAdvisorRequestConsumer;
  readonly clearPendingAdvisorRequest: ThinkerAdvisorRequestClearer;
  readonly runCrystallizePlan: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly workspaceDir?: string;
    readonly workerMessages?: readonly AgentMessage[];
    readonly pendingToolCall: EvidenceBriefPendingToolCall;
    readonly fallbackModel: Model<Api>;
    readonly signal?: AbortSignal;
  }) => Promise<StructurerCrystallizePlanResult | undefined>;
}

export interface CreateLocalAgentHostOptions<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
> extends HostPtcOptions {
  readonly product: ProductionAgentProductCapabilities<TAgent>;
  readonly db: AppDb;
  readonly preparation: ProductionAgentPreparation;
  /** Plugin Hook config of the one desktop harness; omitted, Hooks run without Host wiring. */
  readonly pluginHooks?: HarnessDependencies['pluginHooks'];
  readonly sessions: SessionSystemOwner;
  /**
   * 本轮输入、输出与思考的本地送审端口，也接到工具阶段的 `check`（桌面策略不开工具阶段）。
   * 某一轮是否改由模型网关审核看 `gatewayReviewEnabled`。
   */
  readonly safety: Pick<ContentSafetyService, 'review'>;
  /**
   * 服务端审核开关，每轮开始时读一次：返回 `true` 时本轮交给模型网关审核；不给、返回 `false`
   * 或抛错时在本地送审。桌面端的取值规则见 content-safety 的 `transport/review-mode.ts`。
   */
  readonly gatewayReviewEnabled?: LocalAgentTurnRunnerOptions['gatewayReviewEnabled'];
  /** 送审超过 15 秒时通知一次（发布成 `content.review.slow`）；离线时的送审等待由网络视图提供。 */
  readonly onSlowReview?: LocalAgentTurnRunnerOptions['onSlowReview'];
  readonly reviewOfflineWait?: LocalAgentTurnRunnerOptions['reviewOfflineWait'];
  /** The Runtime's one managed-Skill receipt store, shared with the rewind clear. */
  readonly skillReceipts: ManagedSkillReceiptStore;
  readonly coordinatorExtension?: TurnSystemHostCapabilities['coordinatorExtension'];
  readonly turnControl: TurnSystemHostCapabilities['turnControl'];
  readonly turnFacts: RequiredAgentEventProjector;
  readonly publishCompactionProgress?: (
    event: GlobalEventInput<'session.compaction.progress' | 'session.compaction.buffer'>,
  ) => void;
  readonly onCompactionBufferChanged?: (
    sessionId: string,
    state: import('@mavis/context-compaction').CompactionBufferState,
  ) => void;
  readonly pluginHookSessionOwnership: TurnSystemHostCapabilities['pluginHookSessionOwnership'];
  readonly toolPolicyGuard?: LocalTurnToolPolicyGuard;
  /**
   * Per-session built-in tool policy registry slice, read at every catalog
   * build. Absent in embeddings/tests: the legacy all-tools mode.
   */
  readonly sessionToolPolicy?: Pick<SessionToolPolicyRegistry, 'get'>;
  /** Per-session context-strategy registry (`contextMode`, `stages`, compaction/thinker/advisor overrides). */
  readonly sessionContextStrategies?: Pick<SessionContextStrategyRegistry, 'get'>;
  /** Per-session auxiliary usage ledger for built-in agents (Thinker, Advisor, Compaction). */
  readonly sessionAuxiliaryUsage?: SessionAuxiliaryUsageRegistry;
  /** Exposes Thinker's raw un-rewritten Worker stream reader for Advisor (`A4`) once the host initializes. */
  readonly onThinkerRawStreamReady?: (
    reader: (sessionId: string) => ThinkerRawStreamSnapshot | undefined,
  ) => void;
  /** Exposes Thinker's pending advisor-request consumer (`guarded` / `adaptive` mode) once the host initializes. */
  readonly onThinkerAdvisorRequestReady?: (consumer: ThinkerAdvisorRequestConsumer) => void;
  /** Exposes Thinker's pending advisor-request clearer (`adaptive` mode) once the host initializes. */
  readonly onThinkerAdvisorClearerReady?: (clearer: ThinkerAdvisorRequestClearer) => void;
  /** Exposes the unified Thinker <-> Advisor bridge (`E<n>` evidence store, forced Thinker tools, belief ledger requests). */
  readonly onThinkerAdvisorBridgeReady?: (bridge: ThinkerAdvisorBridge) => void;
  /** Optional structural-stall observer wiring Upgrade 2a repeat/oscillation detections into AdvisorCoordinationGuard. */
  readonly onStructuralStall?: (event: StructuralStallEvent) => void;
  /** Per-session PTC override registry overlaid onto `config().beta`. */
  readonly sessionPtcModes?: Pick<SessionPtcModeRegistry, 'get'>;
  /** Shared immutable CAS store for admission-time tool-output stubs & warm-cache fork inheritance. */
  readonly contextStubStore?: ContextStubStore;
  /** Shared per-session adaptive tool-output admission controller (fork-inherited & cleared on disposal). */
  readonly toolAdmissionController?: ToolAdmissionController;
  /** In-flight parent turn prefix registry shared with `ForkService.forkTaskSession`. */
  readonly activeTurnPrefixes?: ActiveTurnPrefixRegistry;
  /** Lists background/managed-foreground task IDs owned by one Session for exact `output.log` read grants. */
  readonly listBackgroundTaskIds?: (ownerSessionId: string) => Promise<readonly string[]>;
  /** Config + Goal facts for the Turn-start AskUser policy reminder. */
  readonly askUserPolicy?: LocalTurnAskUserPolicySource;
  /** Binds the Goal verifier child's opt-in attempt cap to its provider requests. */
  readonly outputTokenCap?: LocalTurnOutputTokenCapResolver;
  readonly normalExtensions?: readonly AgentExtension[];
  /** Memory-owned summary text; the Turn system places it in history. Omitted when Memory V2 is off. */
  readonly memorySummaryContext?: MemorySummaryContextLoader;
  readonly eventObserver?: AgentEventBestEffortObserver;
  readonly contextUsageProjection?: RequiredAgentRuntimeProjector;
  readonly assemblyObserver?: AgentHostAssemblyObserver;
  /** Optional next-message suggestion port; composition forwards it verbatim. */
  readonly promptSuggestion?: AgentHostDependencies['promptSuggestion'];
  /** Best-effort latency checkpoints of each accepted Turn (the coordinator's TTFT segments). */
  readonly turnTiming?: AgentHostDependencies['turnTiming'];
  readonly onSteeringConsumed: NonNullable<
    LocalRuntimeTurnExecutorOptions<TAgent, LocalRuntimeTurnToolContext>['onSteeringConsumed']
  >;
  readonly onInputReviewResolved: NonNullable<
    LocalRuntimeTurnExecutorOptions<TAgent, LocalRuntimeTurnToolContext>['onInputReviewResolved']
  >;
  readonly onTurnCommitted?: LocalRuntimeTurnExecutorOptions<
    TAgent,
    LocalRuntimeTurnToolContext
  >['onTurnCommitted'];
  readonly resolveLlmRetry?: LocalRuntimeTurnExecutorOptions<
    TAgent,
    LocalRuntimeTurnToolContext
  >['resolveLlmRetry'];
  /**
   * Reactive subagents §1.7 (wave 3): the accepted-owner-input generation
   * probe factory wired from the durable steering composition's native wait
   * binding. Absent (jsonl, embeddings): nothing attaches and the sequential
   * batch behaves exactly as before.
   */
  readonly resolveOwnerInputGeneration?: LocalRuntimeTurnExecutorOptions<
    TAgent,
    LocalRuntimeTurnToolContext
  >['resolveOwnerInputGeneration'];
  readonly compactionLlmRetry?: HostCompactionBinding['llmRetry'];
  readonly nowMs?: () => number;
  readonly turnCapabilities?: AgentHostTurnCapabilityLifecycle;
  readonly cliProductPolicy?: boolean;
  readonly tuiProductPolicy?: boolean;
  readonly getRunawayGuardConfig?: () => RunawayGuardOverride | undefined;
  readonly getToolResultCompactionConfig?: () => ToolResultCompactionConfig | undefined;
  /** SE-SW-002: the durable storage worker for the fail-closed checkpoint barrier. */
  readonly checkpointStorageWorker?: StorageWorker;
  /**
   * W06 cache warming: the session-warming controller composed into the
   * runner's MAIN stream path. Absent — no wrapper, legacy composition.
   */
  readonly cacheWarming?: SessionCacheWarming;
  /** Remote switch `agent_config.bunny_context`; each switch absent or not a boolean means on. */
  readonly getSegmentContextConfig?: () => SegmentContextConfig | undefined;
  /** Where segment compaction stores the media descriptions it commits; absent stores none. */
  readonly segmentMediaDescriptions?: SegmentMediaDescriptionStore;
  readonly resolveComputerUseCapture?: ComputerUseCaptureResolver;
  /** Mini App Agent gateway; decides whether a Mini App session's ask is denied or waits. */
  readonly miniAppApprovals?: LocalTurnPermissionGateOptions['miniAppApprovals'];
  /** Verification-only pause before a Turn's first history write. */
  readonly turnFaults?: LocalRuntimeTurnExecutorOptions<
    TAgent,
    LocalRuntimeTurnToolContext
  >['turnFaults'];
}

/** Creates the one process-local AgentConfig/model preparation shared by title and AgentHost. */
export function createProductionAgentPreparation(
  options: NativeLocalAgentPreparationOptions,
): ProductionAgentPreparation {
  return createNativeLocalAgentPreparation(options);
}

/** Memory V2 model call kinds (§5.4). */
export type { MemoryModelKind } from '../memory-system/index.js';

/** Reuses the native Agent/model preparation and product safety checker for archived Root titles. */
export function createProductionRootArchiveTitleModel<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
>(
  product: ProductionSessionTitleProductCapabilities<TAgent> & {
    readonly safety: Pick<ContentSafetyService, 'review'>;
  },
  nowMs?: () => number,
): RootArchiveTitleModel {
  const { preparation } = product;
  return new ArchiveTitleModelAdapter<IAgentConfig, Model<Api>>({
    buildAgentConfig: async (session) => {
      const agent = await readSessionAgentExecutionSnapshot(product.agents, session);
      if (!agent) throw new Error(`Archive title Agent not found: ${session.agentName}`);
      return preparation.buildAgentConfig({
        session,
        agent,
        isSessionFirstTurn: false,
        useOfficialTitleModel: true,
      });
    },
    resolveModel: async (input) => {
      const resolved = await preparation.resolveModel(input);
      const resolvedStream = resolved.callLifecycle
        ? withLLMRetry(resolved.streamFn ?? streamSimple, {
            sessionId: input.sessionId,
            turnId: input.turnId,
            scope: 'archive-title',
            lifecycle: resolved.callLifecycle,
          })
        : resolved.streamFn;
      return {
        model: resolved.model,
        ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
        ...(resolved.headers ? { headers: resolved.headers } : {}),
        ...(resolved.fetch ? { fetch: resolved.fetch } : {}),
        ...(resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
        ...(resolvedStream
          ? {
              stream: (model, context, options) =>
                resolvedStream(model, normalizeContext(mutableTitleContext(context)), options),
            }
          : {}),
        // 和本轮正文同一判断：BYOK 模型生成的归档标题不送 MiniMax 审核。
        contentReviewRequired: resolved.managedProvider === true,
      };
    },
    review: product.safety.review,
    stream: (model, context, options) =>
      streamSimple(model, mutableTitleContext(context), options),
    ...(nowMs ? { nowMs } : {}),
  });
}

/**
 * Desktop Peek adds mutation approval; BTW shares the ordinary runtime permission policy.
 * A Mini App Agent session's ask waits only while its run has a listener to answer it.
 */
function createHostPermissionPolicy<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  toolOutputArtifacts: ToolOutputArtifactRepository,
) {
  const pluginGrants = pluginReadGrantSources(options.turnCapabilities, {
    // Read on use: a host without the repositories still composes.
    getSessionAgentDefinition: (sessionId) =>
      options.sessions.repositories.sessions.getSessionAgentDefinition(sessionId),
  });
  const runtimeGrantResolver = createSessionReadableGrantResolver({
    loadSession: (sessionId) => options.sessions.sessions.execution.getExecutionSnapshot(sessionId),
    sources: [
      toolOutputGrantSource(toolOutputArtifacts),
      compactionSnapshotGrantSource({
        inspectSnapshotsDirectory: (sessionId) =>
          options.sessions.artifacts.inspectSnapshotsDirectory(sessionId),
      }),
      runtimeWorkspaceGrantSource({
        dataDir: () => options.product.preparation.configBuilder.config().dataDir,
      }),
      ...(options.listBackgroundTaskIds
        ? [
            backgroundTaskOutputGrantSource({
              dataDir: () => options.product.preparation.configBuilder.config().dataDir,
              listTaskIds: options.listBackgroundTaskIds,
            }),
          ]
        : []),
      assignmentSpaceGrantSource({
        spaceDirectory: async (sessionId) => {
          // Only a coordinator's task Session works in a space: zero reads for every other one.
          if (!options.sessions.coordinatorOwnership.isAssignedTask(sessionId)) return undefined;
          const session = await options.sessions.sessions.repository.get(sessionId);
          if (!session || session.archived) return undefined;
          const library = options.sessions.artifactCatalog.library;
          const spaceId = library.sessionSpace(sessionId);
          return spaceId === undefined ? undefined : library.directory(spaceId);
        },
        spacesRoot: () => options.sessions.artifactCatalog.library.spacesRoot(),
      }),
      productionEmergencyFilesGrant(options.sessions),
      ...(options.product.sessionAssets
        ? [sessionAttachmentGrantSource(options.product.sessionAssets)]
        : []),
      ...(options.product.agentHomeDirectories
        ? [agentHomeGrantSource({ homeDirectories: options.product.agentHomeDirectories })]
        : []),
      ...pluginGrants,
    ],
    ...(options.product.permission.logger ? { logger: options.product.permission.logger } : {}),
  });
  const baseResolve = options.product.permission.resolveSessionOwnedReadablePaths;
  const resolveSessionOwnedReadablePaths = baseResolve
    ? async (sessionId: string) => [
        ...new Set([
          ...(await baseResolve(sessionId)),
          ...(await runtimeGrantResolver(sessionId)),
        ]),
      ]
    : runtimeGrantResolver;
  return {
    ...options.product.permission,
    sideSessions: {
      isSideSession: async (sessionId: string) => {
        const session = await options.sessions.sessions.execution.getExecutionSnapshot(sessionId);
        return session ? session.purpose !== 'peek_btw_session' && isPeekSession(session) : false;
      },
    },
    // Paths the runtime hands the Agent inside its private data directory are
    // granted by the runtime, never derived by the permission engine. Every
    // such feature registers one source here (see session-readable-grants.ts).
    resolveSessionOwnedReadablePaths,
    ...(options.miniAppApprovals ? { miniAppApprovals: options.miniAppApprovals } : {}),
  };
}

/** Turn-frozen capability views forwarded to tool sources only when present. */
function optionalTurnCapabilitySources(input: {
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  readonly coordination?: AgentCoordinationConfig;
}): { desktopCapabilities?: AgentHostTurnCapabilityView; coordination?: AgentCoordinationConfig } {
  return {
    ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
    ...(input.coordination ? { coordination: input.coordination } : {}),
  };
}

/** The segment compaction profile (spec 11) over the production ports. */
function createProductionSegmentCompaction<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  isSideChat: (sessionId: string) => boolean,
  mainRequest: MainRequestProjection,
) {
  const { logger, evalReporterFactory, metricsClient } = options.product.runner;
  const coordinator = createSegmentCompactionCoordinator({
    history: options.sessions.canonicalHistory,
    foregroundBudget: resolveSegmentContextBudget,
    mainRequestMessages: mainRequest.project,
    ...(options.segmentMediaDescriptions
      ? { mediaDescriptions: options.segmentMediaDescriptions }
      : {}),
    ...(options.getSegmentContextConfig ? { getConfig: options.getSegmentContextConfig } : {}),
    ...productionEmergencyPorts({
      sessions: options.sessions,
      getImageEncoding: () => requestImageEncoding(createRequestMediaConfigGetter(options)().image),
      configRepair: options.product.coordinatorConfigRepair,
      metrics: metricsClient,
    }),
    contextReset: productionContextResetPort(
      options.sessions,
      () => options.coordinatorExtension?.()?.segmentReset,
    ),
    // The coordinator's trace records it for Developer Tools and projects it to Session Clio (spec 17.1).
    reportRuntimeEvent: (sessionId, event) => {
      const trace = options.coordinatorExtension?.()?.segmentTrace;
      return trace
        ? trace.reportRuntimeEvent?.(sessionId, event)
        : evalReporterFactory?.reportRuntimeEvent?.(sessionId, event);
    },
    ...(logger ? { logger } : {}),
    // Each feature left unbound runs with an empty stand-in.
    features: () => options.coordinatorExtension?.()?.segmentFeatures,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
  const segments = scopeSegmentCompaction(
    coordinator,
    segmentProfileSessions(options.sessions, isSideChat),
  );
  const prefixLength = (id: string) =>
    segments.onProfile(id) ? coordinator.segmentPrefixLength(id) : undefined;
  return { segments, segmentPrefixLength: prefixLength };
}

type ProductionSegmentCompaction = ReturnType<typeof createProductionSegmentCompaction>;

/**
 * The memory block that closes the system prompt of an Agent with a coordination memory pipeline,
 * read per Turn from the coordinator extension. A Host composed without that capability keeps the
 * preparation's own provider.
 */
function bindCoordinatorMemoryPrompt(
  options: Pick<CreateLocalAgentHostOptions, 'coordinatorExtension' | 'preparation'>,
): void {
  const extension = options.coordinatorExtension;
  if (!extension) return;
  options.preparation.bindCoordinatorMemoryProvider(
    (context) => extension()?.memoryPrompt?.(context) ?? Promise.resolve(''),
  );
}

/**
 * Connects the native v2 Harness only to injected product, owner and observer
 * ports. The kernel is assembled inside the Harness; this root supplies policy
 * and the Session-side ports.
 */
export async function createLocalAgentHost<
  TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot,
>(options: CreateLocalAgentHostOptions<TAgent>): Promise<LocalAgentHostComposition> {
  const isSideChat = (sessionId: string) =>
    options.sessions.sideChats.relation(sessionId) !== undefined;
  const requestMessages = createRequestMessageFilter(isSideChat);
  // PTC store/load values, their temp tree, and the saved-script pieces.
  const ptc = createHostPtcWiring(options);
  // The segment coordinator repeats the main request's request-only steps, with the Turn's
  // Tool Search context, for its shared-prefix checkpoint request (the PTC post-compaction
  // reminder is already persisted in canonical history).
  const mainRequest = createMainRequestProjection(requestMessages, projectTurnRequestContext);
  const toolOutputArtifacts = new ToolOutputArtifactRepository({
    resolveSessionReportsDirectory: (id) => options.sessions.artifacts.ensureReportsDirectory(id),
    inspectSessionReportsDirectory: (id) => options.sessions.artifacts.inspectReportsDirectory(id),
  });
  const writeToolOutputArtifact =
    resolveToolSpillMode() === 'cas'
      ? createCasToolOutputArtifactSpill(
          toolOutputArtifacts,
          () => options.product.preparation.configBuilder.config().dataDir,
        )
      : (input: ToolOutputArtifactWriteInput) => toolOutputArtifacts.write(input);
  const getToolResultCompactionConfig = createToolResultCompactionConfigGetter(options);
  const getRequestMediaConfig = createRequestMediaConfigGetter(options);
  const getImageEncoding = () => requestImageEncoding(getRequestMediaConfig().image);
  const { contextUsage, ...runnerSinks } = options.product.runner;
  const segmentCompaction = createProductionSegmentCompaction(options, isSideChat, mainRequest);
  const compactionModelWiring = createHostCompactionModelWiring({
    resolveModel: (request) => options.preparation.resolveModel(request),
    readConfig: () => options.product.preparation.configBuilder.config(),
    readToolResultCompactionOverride: () =>
      readToolResultCompactionOverride(options.getToolResultCompactionConfig),
    ...(runnerSinks.metricsClient ? { metricsClient: runnerSinks.metricsClient } : {}),
  });
  const fileApi = createFileApiRuntime({
    db: options.db,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    product: options.product.fileApi,
  });
  const auxModelDeps: AuxModelResolutionDeps<TAgent> = {
    getSession: (sessionId) => options.sessions.sessions.execution.getExecutionSnapshot(sessionId),
    agents: options.product.agents,
    preparation: options.preparation,
    readRuntimeConfig: () => options.product.preparation.configBuilder.config(),
    fileApi,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.product.runner.logger ? { logger: options.product.runner.logger } : {}),
  };
  const structuralGuardTracker = new StructuralGuardTracker(
    options.onStructuralStall ? { onStructuralStall: options.onStructuralStall } : {},
  );
  const contextStubStore =
    options.contextStubStore ??
    new ContextStubStore({
      stateDir: path.join(
        options.product.preparation.configBuilder.config().dataDir,
        'v2',
        'context-stubs',
      ),
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    });
  const toolAdmissionController =
    options.toolAdmissionController ?? new ToolAdmissionController();
  const admissionSessionKinds = new Map<string, SessionKind>();
  const resolveAdmissionSessionKind = async (sessionId: string): Promise<SessionKind> => {
    const cached = admissionSessionKinds.get(sessionId);
    if (cached) return cached;
    try {
      const record = await options.sessions.repositories.sessions.get(sessionId);
      const isSubagent =
        record !== undefined &&
        (record.sessionKind === 'task' ||
          (record.sessionType === 'branch' &&
            record.parentSessionId !== null &&
            record.visibility === 'hidden' &&
            record.purpose === 'task'));
      const kind: SessionKind = isSubagent ? 'subagent' : 'main';
      admissionSessionKinds.set(sessionId, kind);
      return kind;
    } catch {
      return 'main';
    }
  };
  const contextStructurerManager = new ContextStructurerSessionManager({
    stateDir: path.join(
      options.product.preparation.configBuilder.config().dataDir,
      'context-structurer',
    ),
    ...(options.sessionAuxiliaryUsage
      ? {
          onUsage: (event) => {
            const source = event.source ?? 'thinker';
            const label = event.label ?? (source === 'advisor' ? 'thinker_advisor' : 'thinker');
            options.sessionAuxiliaryUsage?.record({
              sessionId: event.mainSessionId,
              source,
              label,
              model: event.model,
              ...(source === 'thinker' ? { childSessionId: event.structurerSessionId } : {}),
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
              reasoningTokens: event.reasoningTokens,
              cacheReadTokens: event.cacheReadTokens,
              cacheWriteTokens: event.cacheWriteTokens,
              ...(event.totalTokens !== undefined ? { totalTokens: event.totalTokens } : {}),
              costUsd: event.costUsd,
            });
          },
        }
      : {}),
    sessionLinkHost: {
      ensureHiddenChildSession: async ({ parentSessionId, workspaceDir, modelId }) => {
        const existingChildren = await options.sessions.repositories.sessions.list({
          parentSessionId,
          includeHidden: true,
        });
        const existing = existingChildren.find(
          (child) => child.purpose === STRUCTURER_SESSION_PURPOSE,
        );
        if (existing) return existing.sessionId;
        const parent = await options.sessions.repositories.sessions.get(parentSessionId);
        if (!parent) return `structurer-${parentSessionId.slice(0, 12)}`;
        const created = await options.sessions.sessions.records.createInternalSession({
          agentName: parent.agentName,
          workspaceDir: workspaceDir ?? parent.workspaceDir,
          title: `Context structurer (${parent.title ?? parentSessionId.slice(0, 8)})`,
          sessionType: 'branch',
          sessionKind: 'conversation',
          parentSessionId,
          visibility: 'hidden',
          purpose: STRUCTURER_SESSION_PURPOSE,
          ...(modelId ? { effectiveModel: modelId } : {}),
          origin: 'user',
        });
        return created.sessionId;
      },
    },
  });
  options.onThinkerRawStreamReady?.((sessionId) =>
    contextStructurerManager.getRawStreamForAdvisor(sessionId),
  );
  options.onThinkerAdvisorRequestReady?.((sessionId) =>
    contextStructurerManager.consumePendingAdvisorRequest(sessionId),
  );
  options.onThinkerAdvisorClearerReady?.((sessionId) =>
    contextStructurerManager.clearPendingAdvisorRequest(sessionId),
  );
  if (options.onThinkerAdvisorBridgeReady) {
    const resolveSessionThinkerConfig = (sessionId: string, fallbackModelId: string) => {
      const saved = readDefaultThinkerFromDisk();
      const savedThinker = saved
        ? {
            ...(saved.model ? { model: saved.model } : {}),
            ...(saved.thinking?.effort ? { effort: saved.thinking.effort } : {}),
          }
        : undefined;
      return resolveContextStructurerConfig(
        fallbackModelId,
        process.env,
        savedThinker,
        options.sessionContextStrategies?.get(sessionId),
      );
    };
    const bridge: ThinkerAdvisorBridge = {
      observeRawWorkerMessages: (sessionId, messages) =>
        contextStructurerManager.observeRawWorkerMessages(sessionId, messages),
      getRawStream: (sessionId) => contextStructurerManager.getRawStreamForAdvisor(sessionId),
      getEvidenceStore: (sessionId) => contextStructurerManager.getEvidenceStore(sessionId),
      getMaxEvidenceOrdinal: (sessionId) =>
        contextStructurerManager.getMaxEvidenceOrdinal(sessionId),
      verifyEvidenceQuote: (sessionId, stepId, quote, mode) =>
        contextStructurerManager.verifyEvidenceQuote(sessionId, stepId, quote, mode),
      buildEvidenceBriefPacket: (sessionId, input) =>
        contextStructurerManager.buildEvidenceBriefPacket(sessionId, input),
      peekPendingAdvisorRequest: (sessionId) =>
        contextStructurerManager.peekPendingAdvisorRequest(sessionId),
      consumePendingAdvisorRequest: (sessionId) =>
        contextStructurerManager.consumePendingAdvisorRequest(sessionId),
      clearPendingAdvisorRequest: (sessionId) =>
        contextStructurerManager.clearPendingAdvisorRequest(sessionId),
      runCrystallizePlan: async (input) => {
        try {
          const config = resolveSessionThinkerConfig(input.sessionId, input.fallbackModel.id);
          const llm = await resolveBridgeThinkerLlm(auxModelDeps, {
            sessionId: input.sessionId,
            ...(config.helperModel ? { modelSpec: config.helperModel } : {}),
            ...(input.signal ? { signal: input.signal } : {}),
          });
          if (!llm) return undefined;
          return await contextStructurerManager.crystallizeCommitPlan({
            mainSessionId: input.sessionId,
            ...(input.workspaceDir ? { workspaceDir: input.workspaceDir } : {}),
            config,
            ...(input.workerMessages ? { workerMessages: input.workerMessages } : {}),
            pendingToolCall: input.pendingToolCall,
            llm,
          });
        } catch (error) {
          options.product.runner.logger?.warn?.(
            {
              sessionId: input.sessionId,
              turnId: input.turnId,
              error: describeError(error),
            },
            'context-structurer crystallize_plan bridge call failed',
          );
          return undefined;
        }
      },
    };
    options.onThinkerAdvisorBridgeReady(bridge);
  }
  let contextWireRef: TurnContextWire | undefined;
  const compressorRegistry = createRuntimeContextCompressorRegistry({
    wireVerbatimWorker: createWireBarrierCompressorAdapter((sessionId) =>
      contextWireRef?.compactionBarrier(sessionId),
    ),
    wireVerbatimThinker: (input) => contextStructurerManager.compactThinkerWireVerbatim(input),
    hybridRolloverThinker: (input) => contextStructurerManager.compactThinkerHybridRollover(input),
    segment: {
      onProfile: (sessionId) => segmentCompaction.segments.onProfile(sessionId),
    },
  });
  contextStructurerManager.setCompressorRegistry(compressorRegistry);
  const sessionInteractiveSurfaces = new Map<string, boolean>();
  const isProactiveCompactionDisabled = (sessionId: string): boolean => {
    const strategy = options.sessionContextStrategies?.get(sessionId);
    if (strategy?.workerCompaction !== undefined) {
      return resolveSessionCompressionPolicy(strategy, compressorRegistry).worker === 'off';
    }
    if (options.product.preparation.configBuilder.config().compaction?.autoCompact === false) {
      return true;
    }
    if (
      options.product.preparation.configBuilder.config().compaction?.autoCompact === undefined &&
      resolveCompactionModeEnv(process.env) === 'off'
    ) {
      return true;
    }
    return resolveSessionCompressionPolicy(strategy, compressorRegistry).worker === 'off';
  };
  const isBackgroundCompactionDisabled = (sessionId: string): boolean => {
    const rawOverride = options.sessionContextStrategies?.get(sessionId)?.proactiveCompaction;
    return !isProactiveBackgroundCompactionEnabled({
      sessionOverride: typeof rawOverride === 'boolean' ? rawOverride : undefined,
      configProactive: options.product.preparation.configBuilder.config().compaction?.proactive,
      interactiveSurface: sessionInteractiveSurfaces.get(sessionId),
    });
  };
  const resolveSessionCompactionThresholds = (sessionId: string) => {
    const strategy = options.sessionContextStrategies?.get(sessionId);
    const configCompaction = options.product.preparation.configBuilder.config().compaction;
    const bgPercent =
      typeof strategy?.compactionBackgroundPercent === 'number'
        ? strategy.compactionBackgroundPercent
        : configCompaction?.backgroundPercent;
    const blockingPercent =
      typeof strategy?.compactionBlockingPercent === 'number'
        ? strategy.compactionBlockingPercent
        : configCompaction?.blockingPercent;
    if (bgPercent === undefined && blockingPercent === undefined) return undefined;
    return {
      ...(bgPercent !== undefined ? { backgroundThresholdRatio: bgPercent / 100 } : {}),
      ...(blockingPercent !== undefined ? { blockingThresholdRatio: blockingPercent / 100 } : {}),
    };
  };
  const resolveSessionCompactionPolicy = (sessionId: string) => {
    const strategy = options.sessionContextStrategies?.get(sessionId);
    const configCompaction = options.product.preparation.configBuilder.config().compaction;
    const keepRecentTokens =
      typeof strategy?.compactionKeepRecentTokens === 'number'
        ? strategy.compactionKeepRecentTokens
        : configCompaction?.keepRecentTokens;
    const retainUserMessages =
      typeof strategy?.compactionRetainUserMessages === 'boolean'
        ? strategy.compactionRetainUserMessages
        : configCompaction?.retainUserMessages;
    if (keepRecentTokens === undefined && retainUserMessages === undefined) return undefined;
    return {
      ...(keepRecentTokens !== undefined ? { keepRecentTokens } : {}),
      ...(retainUserMessages !== undefined ? { retainUserMessages } : {}),
    };
  };
  const isSessionCompactionRequestForkEnabled = (sessionId: string): boolean => {
    const strategy = options.sessionContextStrategies?.get(sessionId);
    const shape =
      strategy?.compactionRequestShape ??
      options.product.preparation.configBuilder.config().compaction?.requestShape;
    return shape !== 'isolated';
  };
  bindCoordinatorMemoryPrompt(options);
  const checkpointStorageWorker =
    options.checkpointStorageWorker ?? options.product.checkpointStorageWorker;
  const checkpointBarrier = resolveExecutorCheckpointBarrier(undefined, checkpointStorageWorker);
  const contextWireEnabled = resolveContextWireEnabled();
  const unifiedCompaction = contextWireEnabled
    ? createProductUnifiedCompaction({
        requestFork: isSessionCompactionRequestForkEnabled,
        proactiveDisabled: isProactiveCompactionDisabled,
        backgroundDisabled: isBackgroundCompactionDisabled,
        resolveThresholds: resolveSessionCompactionThresholds,
        resolveCompactionPolicy: resolveSessionCompactionPolicy,
        ...(options.sessionAuxiliaryUsage
          ? {
              onCompactionUsage: ({ sessionId, model, usage }) => {
                recordAssistantUsageToAuxLedger(options.sessionAuxiliaryUsage, {
                  sessionId,
                  source: 'compaction',
                  label: 'compaction',
                  model,
                  usage,
                });
              },
            }
          : {}),
        onProgress: (sessionId, stage) =>
          options.publishCompactionProgress?.({
            type: 'session.compaction.progress',
            payload: { sessionId, stage, progressId: compactionProgressId() },
          }),
        onBufferChanged: (sessionId, state) => {
          options.onCompactionBufferChanged?.(sessionId, state);
          options.publishCompactionProgress?.({
            type: 'session.compaction.buffer',
            payload: { sessionId, ...state },
          });
        },
        operations: new ContextOperationStore(
          path.join(
            options.product.preparation.configBuilder.config().dataDir,
            'context-operations',
          ),
        ),
        sessions: {
          get: (sessionId) => options.sessions.sessions.repository.get(sessionId),
        },
        agents: options.product.agents,
        preparation: options.preparation,
        canonicalHistory: options.sessions.canonicalHistory,
        modelThinking: (model) =>
          modelThinkingAcceptance(
            modelConfigForRef(
              options.product.preparation.configBuilder.config(),
              model.provider,
              model.modelId,
            ),
          ),
      })
    : undefined;
  const turnImageResidency = contextWireEnabled
    ? new TurnImageResidency(undefined, {
        artifacts: new ImageArtifactStore({
          artifactsDir: resolveArtifactsDir(
            options.product.preparation.configBuilder.config().dataDir,
          ),
        }),
      })
    : undefined;
  const contextWire: TurnContextWire | undefined = contextWireEnabled
    ? feedUnifiedCompactionLog(
        createTurnContextWire({
          ...(turnImageResidency ? { residency: turnImageResidency } : {}),
          ...(unifiedCompaction ? { compactionFor: unifiedCompaction.compactionFor } : {}),
        }),
        unifiedCompaction,
        sessionInteractiveSurfaces,
      )
    : undefined;
  contextWireRef = contextWire;
  const dependencies: HarnessDependencies<TAgent> = {
    policy: createHostProductPolicy(options, getImageEncoding, {
      checkpointBarrier,
      piCompatibleHistorySnapshots: Boolean(checkpointStorageWorker),
      contextWire,
      unifiedCompaction,
      proactiveCompactionDisabled: isProactiveCompactionDisabled,
    }),
    extensions: (runs) =>
      createHostNormalExtensions(
        options,
        runs,
        toolOutputArtifacts,
        contextStructurerManager,
        contextStubStore,
        toolAdmissionController,
        resolveAdmissionSessionKind,
        structuralGuardTracker,
        auxModelDeps,
      ),
    compaction: {
      compactionTriggerAt: () =>
        options.product.preparation.configBuilder.config().contextManagement?.compactionTriggerAt,
      toolResults: getToolResultCompactionConfig,
      checkpointRequestMessages: (messages) =>
        messages.filter((message) => !isSideChatModeMessage(message)),
      checkpointSharedPrefixEnabled: compactionModelWiring.checkpointSharedPrefixEnabled,
      compactionModel: compactionModelWiring.compactionModel,
    },
    pools: {
      disposeSession: async (sessionId) => {
        contextStructurerManager.clearSession(sessionId);
        contextStubStore.clearSession(sessionId);
        toolAdmissionController.clearSession(sessionId);
        admissionSessionKinds.delete(sessionId);
        sessionInteractiveSurfaces.delete(sessionId);
        structuralGuardTracker.clearSession(sessionId);
        await options.product.permission.mutations?.clearSession(sessionId);
      },
    },
    limits: UNBOUNDED_HARNESS_LIMITS,
    observability: {
      ...runnerSinks,
      beginComputerUseCapture: createComputerUseCaptureStarter(
        options.resolveComputerUseCapture,
        runnerSinks.logger,
      ),
    },
    toolResultHistoryFinalizer: (base) => withAssetsUploadSyncRecorder(options, base),
    isRuntimeErrorRetryable: isProductionRuntimeErrorRetryable,
    promptSuggestion: options.promptSuggestion,
    onReplyCommitted: options.product.executor.onReplyCommitted,
    pluginHooks: options.pluginHooks,
    ptc: {
      workerUrl: packagedPtcWorkerUrl(),
      unavailableMessage: 'run_code is available only during an active Desktop turn.',
      // `ptc.catalog` is empty when both beta switches are off, and each field
      // is dropped on its own, so the harness sees no store and no script host
      // unless this Host really wired one. `ptc.executor` is not passed: the
      // harness derives the executor's store and `ptcScriptsEnabled` from these
      // two, so the two views of the same wiring can never disagree.
      ...(ptc.catalog.ptcSessionStore ? { sessionStore: ptc.catalog.ptcSessionStore } : {}),
      ...(ptc.catalog.ptcScripts
        ? {
            scripts: {
              ...ptc.catalog.ptcScripts,
              // The save tool writes files and the save boundary is path
              // arithmetic; both belong to this Host, so the harness reaches
              // them through its script port instead of agent-tools' desktop
              // entry, which carries that Node IO.
              createSaveTool: createSavePtcScriptTool,
              containingDirectory: (directory: string) => dirname(directory),
            },
          }
        : {}),
      ...(options.ptcScriptCatalog ? { scriptCatalog: options.ptcScriptCatalog } : {}),
      ...(options.ptcScriptCatalogInjected
        ? { scriptCatalogInjected: options.ptcScriptCatalogInjected }
        : {}),
    },
    // TurnController.close has already aborted and drained (bounded) every run and compaction.
    closeDrainTimeoutMs: 0,
  };
  const scope: HarnessCompactionScope<TAgent> = {
    agent: {
      source: options.product.agents,
      preparation: options.preparation,
      promptSnapshots: options.product.promptSnapshots,
      internalTurnPromptReads: options.product.internalTurnPromptReads,
      turnRuntimeFacts: options.product.turnRuntimeFacts,
    },
    host: createHostBinding(
      options,
      toolOutputArtifacts,
      contextStubStore,
      fileApi,
      contextUsage,
      createHostCompactionBinding(
        options,
        isSideChat,
        requestMessages,
        segmentCompaction,
        contextWire,
        isProactiveCompactionDisabled,
      ),
    ),
    model: { credential: (model) => options.preparation.credential(model) },
    artifacts: {
      write: (input) => writeToolOutputArtifact(input),
      writeImage: (input) => toolOutputArtifacts.writeImage(input),
      resolveEarlierFiles: createEarlierFilesResolver(options, toolOutputArtifacts),
    },
    turnDiff: options.product.executor.fileChanges,
    compute: createLocalMachineCompute({
      dataDir: () => options.product.preparation.configBuilder.config().dataDir,
    }),
    telemetry: {
      usage: {
        projector: options.sessions.usage.projector,
        onFailure: ({ sessionId, error }) => {
          options.product.executor.reportFailure?.(
            sessionId,
            `agent_usage_projection_failed:${describeError(error)}`,
          );
        },
      },
      assemblyObserver: options.assemblyObserver,
      turnTiming: options.turnTiming,
    },
  };
  const composition = createLocalHarness(
    dependencies,
    withForceReleaseProbe(createLocalRunScopes(scope, options.turnControl), options.turnControl),
  );
  return {
    ...composition,
    // Bound by the Runtime composition so a committed context reset reaches it.
    ...(ptc.store.store ? { ptcSessionStore: ptc.store.store } : {}),
    lifecycle: ptc.store.bindLifecycle(composition.lifecycle),
  };
}

function createHostProductPolicy<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  getImageEncoding: HarnessProductPolicy['getImageEncoding'],
  durablePolicy: {
    readonly checkpointBarrier?: HarnessProductPolicy<TAgent>['checkpointBarrier'];
    readonly piCompatibleHistorySnapshots?: boolean;
    readonly contextWire?: TurnContextWire;
    readonly unifiedCompaction?: ProductUnifiedCompaction;
    readonly proactiveCompactionDisabled?: (sessionId: string) => boolean;
  } = {},
): HarnessProductPolicy<TAgent> {
  const config = () => options.product.preparation.configBuilder.config();
  const {
    checkpointBarrier,
    piCompatibleHistorySnapshots,
    contextWire,
    unifiedCompaction,
    proactiveCompactionDisabled,
  } = durablePolicy;
  return {
    cliProductPolicy: options.cliProductPolicy,
    tuiProductPolicy: options.tuiProductPolicy,
    ptcSurface: options.product.executor.ptcSurface,
    // Desktop bounds a run_code child's display copy the same way Cloud does.
    // Without it a single child keeps its whole result in the display copy,
    // history and the UI, which is what the preview exists to prevent.
    ptcChildDisplayPreview: true,
    // Default SafetyPolicy: the desktop reviews input, output and thinking only.
    safety: { host: 'desktop' },
    nativeDelete: () => config().permission?.nativeDelete === true,
    createTurnToolSafetyGuard: options.product.executor.createTurnToolSafetyGuard,
    toolPolicyGuard: options.toolPolicyGuard,
    nowMs: options.nowMs,
    getImageEncoding,
    askUserPolicy: options.askUserPolicy,
    suppressExecutionReminders: (_session, agentConfig) =>
      overridesGenericReminders(readTrustedAgentProfileCoordination(agentConfig.agent_profile)),
    ...(checkpointBarrier ? { checkpointBarrier } : {}),
    ...(piCompatibleHistorySnapshots ? { piCompatibleHistorySnapshots: true } : {}),
    ...(contextWire ? { contextWire } : {}),
    ...(unifiedCompaction && contextWire
      ? {
          contextOverflowRecoveryFor: ({
            sessionId,
            signal,
          }: {
            readonly sessionId: string;
            readonly signal?: AbortSignal;
          }) =>
            proactiveCompactionDisabled?.(sessionId)
              ? undefined
              : createLlmContextOverflowRecovery({
                  sessionId,
                  ...(signal ? { signal } : {}),
                  barrier: () => contextWire.compactionBarrier(sessionId),
                  reseed: (messages) => contextWire.reseed(sessionId, messages),
                  resolveFailedAttemptEntryIds: (id) =>
                    unifiedCompaction.resolveFailedAttemptEntryIds(id),
                  appendOmissionDraft: (id, draft) => unifiedCompaction.appendOmissionDraft(id, draft),
                }),
        }
      : {}),
    ...(options.resolveOwnerInputGeneration
      ? { resolveOwnerInputGeneration: options.resolveOwnerInputGeneration }
      : {}),
    ...(options.onTurnCommitted ? { onTurnCommitted: options.onTurnCommitted } : {}),
    ...(options.activeTurnPrefixes ? { activeTurnPrefixes: options.activeTurnPrefixes } : {}),
    toolCatalog: {
      config: config().mcpToolSearch,
      env: process.env,
      // The Runtime's one receipt store: the catalog gate, the first-Turn
      // preload and the committed-compaction clear all read this instance, and
      // the Application layer's rewind / session-deleted clears share it.
      skillReceipts: options.skillReceipts,
      resolveSessionPolicy: (sessionId: string) => {
        const policyReader = options.sessionToolPolicy;
        const policy = policyReader?.get(sessionId);
        const beta = resolveSessionCodemodeBeta(
          config().beta,
          options.sessionPtcModes?.get(sessionId),
        );
        return {
          ...(beta ? { beta } : {}),
          ...(policy ? { builtinToolAllowlist: policy.allow } : {}),
          ...(policy ? { builtinToolServers: policy.servers } : {}),
          ...(policyReader
            ? {
                liveSessionToolPolicy: (tool: RuntimeTool) => {
                  const live = policyReader.get(sessionId);
                  return live === undefined || sessionToolPolicyAllowsTool(live, tool);
                },
              }
            : {}),
        };
      },
    },
  };
}

/** Session-side ports shared by every run; Turn control is added per accepted lease. */
function createHostBinding<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  toolOutputArtifacts: ToolOutputArtifactRepository,
  contextStubStore: ContextStubStore,
  fileApi: ReturnType<typeof createFileApiRuntime>,
  contextUsage: LocalAgentTurnRunnerOptions['contextUsage'],
  compaction: HostCompactionBinding,
): Omit<HostBinding<TAgent>, 'control'> {
  return {
    events: createHostEventPorts(options),
    history: adaptCanonicalHistory(
      options.sessions.canonicalHistory,
      options.sessions.sessions.historyMutation,
    ),
    session: {
      get: (sessionId) => options.sessions.sessions.execution.getExecutionSnapshot(sessionId),
      planDocuments: options.sessions.planDocuments,
    },
    compaction,
    permissions: createHostPermissionPolicy(options, toolOutputArtifacts),
    input: options.product.inputPreparation,
    tools: {
      contribute: async (input) => ({
        tools: await resolveHostToolSources(options, input, contextStubStore),
        promptBlocks: desktopPromptBlocks,
      }),
      capabilities: createHostCapabilityRegistry(options.cliProductPolicy),
      createChildBashLifecycle: options.product.executor.createChildBashLifecycle,
      prepareBashTools: prepareDesktopBashTools,
      createPtcResultProjection: createNativePtcResultProjection,
      // Read per Turn: the coordination owners bind their extension after the Host exists.
      coordinatorMemoryTools: (input) =>
        options.coordinatorExtension?.()?.memoryTools?.(input) ?? [],
      resolveSessionToolEnv: readSessionToolEnv,
    },
    // 本地送审端口一直给；服务端审核开关开着的轮次，runner 转去网关模式，由模型网关审核。
    safety: {
      reviewContent: options.safety.review,
      check: createDesktopSafetyCheck(options.safety.review),
      onSlowReview: options.onSlowReview,
      ...(options.reviewOfflineWait ? { reviewOfflineWait: options.reviewOfflineWait } : {}),
      ...(options.gatewayReviewEnabled
        ? { gatewayReviewEnabled: options.gatewayReviewEnabled }
        : {}),
      onInputReviewResolved: options.onInputReviewResolved,
    },
    projection: {
      attemptRecall: options.sessions.agentProjection.attemptRecall,
      onSteeringConsumed: options.onSteeringConsumed,
      reportFailure: options.product.executor.reportFailure,
      projectRuntimeEvent: options.product.executor.projectRuntimeEvent,
      contextUsage,
    },
    accounting: {
      outputTokenCap: options.outputTokenCap,
      resolveLlmRetry: options.resolveLlmRetry,
      resolveTurnRequestControl: options.product.turnRequestControl,
      resolveTurnUsageRecorder: options.product.turnUsageRecorder,
      isCacheBreakTelemetryEnabled: (sessionId) => {
        const strategy = options.sessionContextStrategies?.get(sessionId);
        if (
          isStructuralGuardsEnabled(strategy) ||
          strategy?.contextMode === 'tail' ||
          isCacheBreakTelemetryEnvEnabled()
        ) {
          return true;
        }
        return undefined;
      },
    },
    fileApi,
    hooks: createHostPluginHooks(options),
    backgroundTasks: {
      confirm: async (input) =>
        await options.product.inputPreparation.reminders.confirmBackgroundTaskReads(input),
    },
    // Reading the resumed facts marks nothing, so an unconfirmed round repeats.
    ...(options.product.inputPreparation.reminders.confirmResumedTaskReminders
      ? {
          resumedTaskReminders: {
            confirm: async (input: {
              readonly sessionId: string;
              readonly taskIds: readonly string[];
            }) =>
              (await options.product.inputPreparation.reminders.confirmResumedTaskReminders?.(
                input,
              )) ?? [],
          },
        }
      : {}),
    ...(options.memorySummaryContext ? { memorySummary: options.memorySummaryContext } : {}),
    turnState: () => options.coordinatorExtension?.()?.turnState,
    ...(options.product.executor.productRequestHooks
      ? { productRequestHooks: options.product.executor.productRequestHooks }
      : {}),
    ...(options.turnFaults ? { turnFaults: options.turnFaults } : {}),
  };
}

/**
 * Records every `space_upload` ToolResult beside the harness History finalizer, so the Working
 * folder can show its cloud sync state. The recorder only reads the ToolResult and never changes
 * it; the harness finalizer still decides what reaches History.
 */
function withAssetsUploadSyncRecorder<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  base: LocalToolResultHistoryFinalizer,
): LocalToolResultHistoryFinalizer {
  const record = createAssetsUploadSyncRecorder({
    record: (input) => options.sessions.files.recordSessionFileSync(input),
    logger: options.product.runner.logger,
  });
  return async (input, signal) => {
    await record(input, signal);
    return base(input, signal);
  };
}

function createHostEventPorts<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
): HostEventPorts {
  const eventObserver = combineAgentEventObservers(
    options.product.eventObserver,
    options.eventObserver,
  );
  return {
    projectors: {
      session: options.sessions.agentProjection.session,
      messages: withContextUsageProjection(
        options.sessions.agentProjection.messages,
        options.contextUsageProjection,
      ),
      stream: options.sessions.agentProjection.stream,
      turnFacts: options.turnFacts,
    },
    historyFailures: options.sessions.agentProjection.historyFailures,
    ...(eventObserver ? { observer: eventObserver } : {}),
    onObservationFailure: ({ sessionId, error }) => {
      options.product.executor.reportFailure?.(
        sessionId,
        `agent_event_observation_failed:${describeError(error)}`,
      );
    },
  };
}

/** A side chat keeps its mode messages; every other Session drops them from Provider requests. */
const createRequestMessageFilter =
  (isSideChat: (id: string) => boolean): RequestMessageFilter =>
  (id, msgs) =>
    isSideChat(id) ? msgs : msgs.filter((m) => !isSideChatModeMessage(m));

function createHostCompactionBinding<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  isSideChat: (sessionId: string) => boolean,
  requestMessages: RequestMessageFilter,
  segmentCompaction: ProductionSegmentCompaction,
  contextWire: TurnContextWire | undefined,
  proactiveCompactionDisabled: (sessionId: string) => boolean,
): HostCompactionBinding {
  const adaptedHistory = contextWire
    ? adaptCanonicalHistory(
        options.sessions.canonicalHistory,
        options.sessions.sessions.historyMutation,
      )
    : undefined;
  return {
    control: options.turnControl,
    lifecycle: options.sessions.agentProjection.compactionLifecycle,
    barrier: options.sessions.sessions.historyMutation.compactionBarrier,
    observer: options.sessions.agentProjection.compactionObserver,
    checkpointState: options.product.checkpointState,
    checkpointReminder: (sessionId, timestamp) =>
      isSideChat(sessionId) ? createSideChatModeMessage(timestamp) : undefined,
    requestMessages,
    segments: segmentCompaction.segments,
    segmentPrefixLength: segmentCompaction.segmentPrefixLength,
    proactiveCompactionDisabled,
    ...(options.compactionLlmRetry ? { llmRetry: options.compactionLlmRetry } : {}),
    ...(contextWire ? { disableContextTriggers: true } : {}),
    ...(contextWire && adaptedHistory
      ? {
          wireCompactionBarrier: (sessionId: string) => contextWire.compactionBarrier(sessionId),
          prepareManualWireCompaction: async (sessionId: string, turnId: string) => {
            const existing = contextWire.compactionBarrier(sessionId);
            if (existing) return existing;
            const session = await options.sessions.sessions.repository.get(sessionId);
            if (!session) throw new Error(`Compaction session not found: ${sessionId}`);
            const agent = await readSessionAgentExecutionSnapshot(options.product.agents, session);
            if (!agent) throw new Error(`Compaction Agent not found: ${session.agentName}`);
            const history = await adaptedHistory.readActive(sessionId);
            const prepared = await options.preparation.prepareCompaction({
              session,
              agent,
              history,
              turnId,
            });
            const model = prepared.llm.model;
            contextWire.seed({
              sessionId,
              messages: history.messages,
              ...(Number.isFinite(model.contextWindow) && model.contextWindow > 0
                ? {
                    model: {
                      provider: model.provider,
                      modelId: model.id,
                      contextWindowTokens: model.contextWindow,
                      ...(model.maxTokens > 0 ? { maxOutputTokens: model.maxTokens } : {}),
                      ...(prepared.llm.thinkingLevel && prepared.llm.thinkingLevel !== 'off'
                        ? { thinkingLevel: prepared.llm.thinkingLevel }
                        : {}),
                    },
                  }
                : {}),
            });
            return contextWire.compactionBarrier(sessionId);
          },
        }
      : {}),
  };
}

function feedUnifiedCompactionLog(
  contextWire: TurnContextWire,
  unifiedCompaction: ProductUnifiedCompaction | undefined,
  sessionInteractiveSurfaces: Map<string, boolean>,
): TurnContextWire {
  if (!unifiedCompaction) return contextWire;
  return {
    ...contextWire,
    projection: (sessionId) => {
      const projection = contextWire.projection(sessionId);
      return projection ? unifiedCompaction.bindRequestFork(sessionId, projection) : undefined;
    },
    seed: (input) => {
      if (input.interactiveSurface !== undefined) {
        sessionInteractiveSurfaces.set(input.sessionId, input.interactiveSurface);
      }
      unifiedCompaction.observeSeed(input);
      contextWire.seed(input);
    },
    observeCommit: (change) => {
      unifiedCompaction.observeCommit(change);
      contextWire.observeCommit(change);
    },
    reseed: (sessionId, messages) => {
      unifiedCompaction.observeReseed(sessionId, messages);
      contextWire.reseed(sessionId, messages);
    },
  };
}

function createHostPluginHooks<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
): PluginHookSource<TAgent> {
  return {
    capabilities: options.turnCapabilities,
    resolveRuntimeContext: (session) => {
      const config = options.product.preparation.configBuilder.config();
      return {
        transcriptPath: resolveSessionHistoryPaths(config.dataDir, session).messages,
        permissionMode: config.permissionMode,
      };
    },
    prepareSessionOwnership: options.pluginHookSessionOwnership.prepare,
    activateSessionOwnership: options.pluginHookSessionOwnership.activate,
  };
}

async function resolveHostToolSources<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  input: HostToolSourceRequest,
  contextStubStore: ContextStubStore,
): Promise<LocalTurnRawToolSources> {
  const session = await requireExecutionSession(options.sessions, input);
  const toolsDisabled =
    readTrimmedNcodeEnv(
      process.env,
      'NCODE_LOCAL_RUNTIME_DISABLE_TOOLS',
      'MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS',
    ) === '1';
  const noBuiltinTools = noBuiltinToolsFromEnv(process.env);
  const sources = await options.product.toolSources.resolve({
    session,
    turnId: input.turnId,
    resourceAgentName: input.resourceAgentName,
    ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
    ...(input.skipAgentResolution ? { skipAgentResolution: true } : {}),
    ...(input.expectedAgentInstanceId
      ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
      : {}),
    ...(input.builtinCapabilities ? { builtinCapabilities: input.builtinCapabilities } : {}),
    toolsDisabled,
    noBuiltinTools,
    computerUseActive: input.computerUseActive,
    ...(input.agentMemoryEnabled === undefined
      ? {}
      : { agentMemoryEnabled: input.agentMemoryEnabled }),
    ...(input.agentMemoryReadNames === undefined
      ? {}
      : { agentMemoryReadNames: input.agentMemoryReadNames }),
    ...optionalTurnCapabilitySources(input),
  });
  const sessionStrategy = options.sessionContextStrategies?.get(session.sessionId);
  if (
    !toolsDisabled &&
    !noBuiltinTools &&
    sources.externalToolsOnly !== true &&
    shouldRegisterExpandEvidenceTool(sessionStrategy)
  ) {
    const policy = options.sessionToolPolicy?.get(session.sessionId);
    if (!policy || policy.allow.has(EXPAND_EVIDENCE_TOOL_NAME)) {
      const nativeTools = appendExpandEvidenceToolIfEnabled(
        sources.nativeTools,
        contextStubStore,
        sessionStrategy,
      );
      if (nativeTools !== sources.nativeTools) {
        return {
          ...sources,
          nativeTools,
        };
      }
    }
  }
  return sources;
}

/**
 * Host builtins; Turn progress comes from the scope of the run owning the Turn. The harness
 * appends output-limit recovery, request media and the tool-output budget after these.
 */
function createHostNormalExtensions<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  runs: HarnessActiveRuns<TAgent>,
  toolOutputArtifacts: ToolOutputArtifactRepository,
  contextStructurerManager: ContextStructurerSessionManager,
  contextStubStore: ContextStubStore,
  toolAdmissionController: ToolAdmissionController,
  resolveAdmissionSessionKind: (sessionId: string) => Promise<SessionKind>,
  structuralGuardTracker: StructuralGuardTracker,
  auxModelDeps: AuxModelResolutionDeps<TAgent>,
): readonly AgentExtension[] {
  return mergeNormalExtensions(
    [
      sessionReportExtension({
        reports: options.sessions.llmCalls,
        reportFailure: options.product.executor.reportFailure,
      }),
      createHostRunawayGuardExtension(options, runs),
      createHostToolOutputAdmissionExtension(
        options,
        auxModelDeps,
        contextStubStore,
        toolAdmissionController,
        resolveAdmissionSessionKind,
        contextStructurerManager,
      ),
      createStructuralGuardsExtension({
        tracker: structuralGuardTracker,
        getSessionStrategyOverride: (sessionId) =>
          options.sessionContextStrategies?.get(sessionId),
      }),
      createHostContextStructurerExtension(options, contextStructurerManager, auxModelDeps),
      // Revision 11 F1: an empty assistant response after a successful tool
      // batch gets one bounded retry; a second empty response fails the turn
      // with `terminal_empty` instead of reporting a blank success.
      terminalResponseRecoveryExtension({
        onRecovered: (observation) =>
          options.product.runner.logger?.info?.({
            event: 'terminal_response_recovery',
            outcome: 'recovered',
            ...observation,
          }),
        onFailed: (observation) =>
          options.product.runner.logger?.error?.({
            event: 'terminal_response_recovery',
            outcome: 'terminal_empty',
            ...observation,
          }),
      }),
      // Before the output budget: each page is bounded first, so the whole result rarely needs a receipt.
      webSearchContentBudgetExtension({
        writeArtifact: (input) => toolOutputArtifacts.write(input),
        // The extension swallows observer errors, so a throwing logger cannot change the result.
        onArtifactError: (error, input) =>
          options.product.runner.logger?.error?.(
            {
              event: 'web_search_content_budget_failed',
              session_id: input.sessionId,
              turn_id: input.turnId,
              reason: safeErrorReason(error),
            },
            '[local-runtime-v2] web_search content kept whole: artifact write failed',
          ),
      }),
    ],
    options.product.normalExtensions,
    options.normalExtensions,
  );
}

function createHostToolOutputAdmissionExtension<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  auxModelDeps: AuxModelResolutionDeps<TAgent>,
  contextStubStore: ContextStubStore,
  toolAdmissionController: ToolAdmissionController,
  resolveAdmissionSessionKind: (sessionId: string) => Promise<SessionKind>,
  contextStructurerManager: ContextStructurerSessionManager,
): AgentExtension {
  return createToolOutputAdmissionExtension({
    store: contextStubStore,
    controller: toolAdmissionController,
    resolveSessionKind: resolveAdmissionSessionKind,
    getSessionStrategyOverride: (sessionId) => options.sessionContextStrategies?.get(sessionId),
    getStageFocusSnapshot: (sessionId) =>
      formatStructurerStageFocus(contextStructurerManager.getCached(sessionId)),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    usageRecorder: (turn) => options.product.turnUsageRecorder?.(turn),
    ...(options.sessionAuxiliaryUsage
      ? {
          onFilterUsage: (event) => {
            recordAssistantUsageToAuxLedger(options.sessionAuxiliaryUsage, {
              sessionId: event.sessionId,
              source: 'advisor',
              label: event.label,
              model: event.model,
              usage: event.usage,
            });
          },
        }
      : {}),
    resolveFilterModel: (input) =>
      resolveAuxModel(auxModelDeps, {
        sessionId: input.sessionId,
        turnId: `${input.turnId}:${INPUT_FILTER_REASON}`,
        modelSpec: input.modelSpec,
        effort: input.effort,
        maximizeContextWindow: true,
        includePayloadTransform: true,
        signal: input.signal,
        logContext: { reason: INPUT_FILTER_REASON },
        errorMessage: `${INPUT_FILTER_REASON} failed to resolve model; failing open`,
      }),
  });
}

function createHostContextStructurerExtension<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  sessionManager: ContextStructurerSessionManager,
  auxModelDeps: AuxModelResolutionDeps<TAgent>,
): AgentExtension {
  const resolveStructurerModel = async (
    sessionId: string,
    modelSpec: string,
    purpose: 'context-structurer' | 'thinker-advisor',
  ) => {
    const resolved = await resolveAuxModel(auxModelDeps, {
      sessionId,
      turnId: `${sessionId}:${purpose}`,
      modelSpec,
      logContext: { purpose },
      errorMessage:
        purpose === 'thinker-advisor'
          ? 'thinker-advisor failed to resolve model override; skipping review'
          : 'context-structurer failed to resolve helper model override; falling back to main model',
    });
    if (!resolved) return undefined;
    return {
      model: resolved.model,
      ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
      ...(resolved.headers ? { headers: resolved.headers } : {}),
      ...(resolved.rawStreamFn ? { streamFn: resolved.rawStreamFn } : {}),
    };
  };
  return createContextStructurerExtension({
    sessionManager,
    getSavedThinkerConfig: () => {
      const saved = readDefaultThinkerFromDisk();
      return saved
        ? {
            ...(saved.model ? { model: saved.model } : {}),
            ...(saved.thinking?.effort ? { effort: saved.thinking.effort } : {}),
          }
        : undefined;
    },
    getSessionStrategyOverride: (sessionId) =>
      options.sessionContextStrategies?.get(sessionId),
    resolveHelperModel: ({ sessionId, modelSpec }) =>
      resolveStructurerModel(sessionId, modelSpec, 'context-structurer'),
    resolveThinkerAdvisorModel: ({ sessionId, modelSpec }) =>
      resolveStructurerModel(sessionId, modelSpec, 'thinker-advisor'),
    onActivityChange: (event) => {
      const timestamp = (options.nowMs ?? Date.now)();
      options.sessions.stream.write({
        identity: `context-structurer-status:${event.sessionId}:${event.phase}:${timestamp}`,
        sessionId: event.sessionId,
        turnId: event.turnId,
        kind: 'runtime-event',
        data: {
          type: 'context_structurer_status',
          phase: event.phase,
        },
      });
    },
    onRewriteCommitted: (event) => {
      const timestamp = (options.nowMs ?? Date.now)();
      const isFullRewrite = event.kind === 'context_rewrite';
      const message = {
        msg_id: isFullRewrite
          ? `context-rewrite-${event.payload.flushCount}-${timestamp}`
          : `context-structurer-${event.kind}-${timestamp}`,
        role: isFullRewrite ? 'assistant' : 'system',
        kind: isFullRewrite ? 'compaction' : 'context_structurer_state',
        timestamp,
        content: event.summary,
        metadata: {
          ...(isFullRewrite
            ? {
                compactionId: `context-rewrite-${event.payload.flushCount}`,
                summary: event.summary,
                messagesBefore: event.messagesBefore,
                messagesAfter: event.messagesAfter,
                tokensBefore: event.payload.tokensBefore,
                tokensAfter: event.payload.tokensAfter,
              }
            : {
                summary: event.summary,
              }),
          contextRewrite: event.payload,
        },
        ...(isFullRewrite
          ? {
              context_usage: {
                contextWindowTokens: event.contextWindowTokens,
                usedTokens: event.payload.tokensAfter ?? 0,
                totalCountSource: 'LOCAL_ESTIMATE',
                components: [{ kind: 'MESSAGES', tokens: event.payload.tokensAfter ?? 0 }],
              },
            }
          : {}),
      } as const;
      void options.sessions.repositories.messages
        .upsert({
          sessionId: event.sessionId,
          turnId: event.turnId,
          message,
          source: 'agent',
        })
        .catch((error) => {
          options.product.runner.logger?.warn?.(
            { sessionId: event.sessionId, error: describeError(error) },
            'context-structurer failed to persist display rewrite record',
          );
        });
      if (isFullRewrite) {
        options.sessions.stream.write({
          identity: `context-rewrite:${event.sessionId}:${event.payload.flushCount}:${timestamp}`,
          sessionId: event.sessionId,
          turnId: event.turnId,
          kind: 'message-committed',
          data: { messages: [message] },
        });
      }
      options.sessions.stream.write({
        identity: `context-rewrite-event:${event.sessionId}:${event.kind}:${event.payload.flushCount}:${timestamp}`,
        sessionId: event.sessionId,
        turnId: event.turnId,
        kind: 'runtime-event',
        data: {
          type: 'context_rewrite',
          kind: event.kind,
          summary: event.summary,
          contextRewrite: event.payload,
        },
      });
    },
  });
}

async function resolveBridgeThinkerLlm<TAgent extends AgentExecutionSnapshot>(
  auxModelDeps: AuxModelResolutionDeps<TAgent>,
  input: {
    readonly sessionId: string;
    readonly modelSpec?: string;
    readonly signal?: AbortSignal;
  },
): Promise<StructurerLlmCallEnv | undefined> {
  const toCallEnv = (resolved: NonNullable<Awaited<ReturnType<typeof resolveAuxModel>>>): StructurerLlmCallEnv => ({
    model: resolved.model,
    ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
    ...(resolved.headers ? { headers: resolved.headers } : {}),
    streamFn: resolved.streamFn,
    ...(resolved.onPayload ? { auxiliaryPayloadTransform: resolved.onPayload } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });

  if (input.modelSpec && input.modelSpec.trim()) {
    const resolvedHelper = await resolveAuxModel(auxModelDeps, {
      sessionId: input.sessionId,
      turnId: `${input.sessionId}:context-structurer`,
      modelSpec: input.modelSpec,
      includePayloadTransform: true,
      ...(input.signal ? { signal: input.signal } : {}),
      errorMessage:
        'context-structurer failed to resolve helper model for advisor bridge; falling back to worker model',
    });
    if (resolvedHelper) return toCallEnv(resolvedHelper);
  }

  const resolvedDefault = await resolveAuxModel(auxModelDeps, {
    sessionId: input.sessionId,
    turnId: `${input.sessionId}:context-structurer`,
    includePayloadTransform: true,
    ...(input.signal ? { signal: input.signal } : {}),
    errorMessage: 'context-structurer failed to resolve thinker model for advisor bridge',
  });
  return resolvedDefault ? toCallEnv(resolvedDefault) : undefined;
}

function createHostRunawayGuardExtension<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  runs: HarnessActiveRuns<TAgent>,
): AgentExtension {
  const computerUseTurns = new Set<string>();
  const guard = createProductionRunawayGuardExtension({
    readLocalConfig: () => options.product.preparation.configBuilder.config().runawayGuard,
    readRemoteConfig: options.getRunawayGuardConfig,
    readVerifiedProgress: (input) => runs.scope(input)?.turnDiff.takeToolProgress?.(input) ?? [],
    logger: options.product.runner.logger,
    reportEvent: (sessionId, event) => {
      if (computerUseTurns.has(JSON.stringify([sessionId, event.payload.turn_id]))) return;
      options.product.runner.evalReporterFactory?.reportRuntimeEvent?.(sessionId, event);
    },
  });
  return {
    ...guard,
    async init(api) {
      api.on('turn_start', (_event, ctx) => {
        if (hasComputerUseHistory(ctx.history)) computerUseTurns.add(computerUseTurnKey(ctx));
      });
      api.on('before_llm_call', (event, ctx) => {
        if (
          event.tools?.some((tool) => tool.name.startsWith('computer_')) ||
          hasComputerUseHistory(event.messages) ||
          hasComputerUseHistory(ctx.history)
        ) {
          computerUseTurns.add(computerUseTurnKey(ctx));
        }
      });
      api.on('before_tool_call', (event, _signal, ctx) => {
        const rawArgs =
          (event as { readonly args?: unknown }).args ??
          (event.toolCall as { readonly arguments?: unknown }).arguments;
        if (isComputerUseInvocation(event.toolCall.name, rawArgs)) {
          computerUseTurns.add(computerUseTurnKey(ctx));
        }
        return undefined;
      });
      await guard.init(api);
      // Registered after the guard: its turn_end summary must remain isolated too.
      api.on('turn_end', (_event, ctx) => {
        computerUseTurns.delete(computerUseTurnKey(ctx));
      });
    },
  };
}

/** Primary env flag selecting the tool-output spill backend; default (legacy) is `file`. */
const NCODE_TOOL_SPILL_ENV = 'NCODE_TOOL_SPILL';
/** Legacy env flag kept as fallback. */
const TOOL_SPILL_ENV = 'MCODE_TOOL_SPILL';

/** Spec §4 registry: `mcode:turn` is local-runtime-v2's namespace. */
const spillLog = createLogger('mcode:turn');

type ToolSpillMode = 'cas' | 'file';

/** Resolves the spill backend from the env; unknown values degrade to `file`. */
function resolveToolSpillMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ToolSpillMode {
  const match = readNcodeEnvWithKey(env, NCODE_TOOL_SPILL_ENV, TOOL_SPILL_ENV);
  const raw = match?.value.trim().toLowerCase();
  if (!raw || raw === 'file') return 'file';
  if (raw === 'cas') return 'cas';
  spillLog.warn(`unknown ${match?.key ?? NCODE_TOOL_SPILL_ENV} value; using the file spill backend`, {
    value: raw,
  });
  return 'file';
}

/**
 * The CAS-backed artifact writer (`NCODE_TOOL_SPILL=cas` / `MCODE_TOOL_SPILL=cas`).
 * The store is opened lazily on the first spill and shared for the host's lifetime;
 * a non-fatal store failure degrades to `undefined` and recovers through the legacy
 * file repository.
 */
function createCasToolOutputArtifactSpill(
  toolOutputArtifacts: ToolOutputArtifactRepository,
  getDataDir?: () => string | undefined,
): (input: ToolOutputArtifactWriteInput) => Promise<ToolOutputArtifact> {
  let storePromise: Promise<CasStore> | undefined;
  const store = (): Promise<CasStore> => {
    storePromise ??= openCas(
      resolveCasRootForDataDir(getDataDir?.(), { profile: readProfileEnv() }),
    );
    return storePromise;
  };
  const spill = createCasToolOutputSpill(
    {
      putBytes: async (data) => await (await store()).putBytes(data),
      putFile: async (sourcePath) => await (await store()).putFile(sourcePath),
      putBase64: async (base64) => await (await store()).putBase64(base64),
    },
    (issue) => {
      spillLog.warn('tool output CAS spill degraded', {
        code: issue.code,
        reason: issue.message,
      });
    },
  );
  return async (input) => {
    const reference = await spill.spill(input.text);
    if (reference === undefined) {
      return await toolOutputArtifacts.write(input);
    }
    const digest = parseCasSpillRef(reference);
    return {
      reference,
      metadata: {
        artifact_kind: 'tool_output',
        spill: 'cas',
        sensitive: input.sensitive,
        read_format: 'cas_v1',
        ...(digest ? { content_sha256: digest.sha256, bytes: digest.size } : {}),
      },
    };
  };
}

/** Primary env knob re-enabling the legacy tool_archive AUTO axis in wire mode. */
const NCODE_TOOL_ARCHIVE_TRIGGER_ENV = 'NCODE_TOOL_ARCHIVE_TRIGGER';
/** Legacy env knob kept as fallback. */
const TOOL_ARCHIVE_TRIGGER_ENV = 'MCODE_TOOL_ARCHIVE_TRIGGER';

/**
 * Resolves the tool_archive auto-trigger knob (wave-0 item 0.4). Unset or
 * falsy keeps the wire-mode default; `1/true/on` re-enables the axis.
 */
export function resolveToolArchiveTriggerEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const match = readNcodeEnvWithKey(env, NCODE_TOOL_ARCHIVE_TRIGGER_ENV, TOOL_ARCHIVE_TRIGGER_ENV);
  const raw = match?.value.trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'false' || raw === 'off') return false;
  if (raw === '1' || raw === 'true' || raw === 'on') return true;
  throw new Error(
    `Unsupported ${match?.key ?? NCODE_TOOL_ARCHIVE_TRIGGER_ENV} value '${raw}' (supported: '1'/'true'/'on', '0'/'false'/'off', or unset for the wire-mode default: off)`,
  );
}

function computerUseTurnKey(ctx: Pick<TurnAssemblyCtx, 'sessionId' | 'turnId'>): string {
  return JSON.stringify([ctx.sessionId, ctx.turnId]);
}

function createEarlierFilesResolver<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
  toolOutputArtifacts: ToolOutputArtifactRepository,
): EarlierFilesResolver {
  return async (sessionId) => {
    const [snapshots, toolOutputs] = await Promise.all([
      options.sessions.artifacts.resolveSnapshotsDirectory(sessionId),
      toolOutputArtifacts.directory(sessionId),
    ]);
    return { snapshots, toolOutputs };
  };
}

function createRequestMediaConfigGetter<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
): () => RequestMediaSettings {
  return () => {
    let raw: unknown;
    try {
      raw = options.product.preparation.configBuilder.config().requestMedia;
    } catch {
      raw = undefined;
    }
    return parseRequestMediaConfig(raw);
  };
}

function requestImageEncoding(image: RequestImageSettings) {
  return {
    maxWidth: image.max_width,
    maxHeight: image.max_height,
    maxBase64Bytes: image.max_base64_bytes,
  };
}
function createToolResultCompactionConfigGetter<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
): () => ToolResultCompactionConfig {
  const fileConfig = parseToolResultCompactionConfig(readToolResultCompactionFileConfig(options));
  const base: Required<
    Pick<ToolResultCompactionConfig, 'maxInlineBytes' | 'mcpDetailsMaxInlineBytes'>
  > = {
    maxInlineBytes: fileConfig.maxInlineKiB * 1_024,
    mcpDetailsMaxInlineBytes: fileConfig.mcpDetailsMaxInlineKiB * 1_024,
  };
  return () => {
    const override = readToolResultCompactionOverride(options.getToolResultCompactionConfig);
    return {
      maxInlineBytes: positiveSafeInteger(override?.maxInlineBytes) ?? base.maxInlineBytes,
      mcpDetailsMaxInlineBytes:
        positiveSafeInteger(override?.mcpDetailsMaxInlineBytes) ?? base.mcpDetailsMaxInlineBytes,
    };
  };
}

function readToolResultCompactionFileConfig<TAgent extends AgentExecutionSnapshot>(
  options: CreateLocalAgentHostOptions<TAgent>,
): unknown {
  try {
    return options.product.preparation.configBuilder.config().toolResultCompaction;
  } catch {
    return undefined;
  }
}

function readToolResultCompactionOverride(
  getter: (() => ToolResultCompactionConfig | undefined) | undefined,
): ToolResultCompactionConfig | undefined {
  try {
    return getter?.();
  } catch {
    return undefined;
  }
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function withContextUsageProjection(
  messages: RequiredAgentEventProjector,
  contextUsage: RequiredAgentRuntimeProjector | undefined,
): RequiredAgentEventProjector {
  if (!contextUsage) return messages;
  return {
    async projectRuntimeEvent(input) {
      const result = await messages.projectRuntimeEvent(input);
      await contextUsage.projectRuntimeEvent(input);
      return result;
    },
    projectHistoryCommitted: (input) => messages.projectHistoryCommitted(input),
  };
}

function mergeNormalExtensions(
  builtins: readonly AgentExtension[],
  product: readonly AgentExtension[] | undefined,
  additional: readonly AgentExtension[] | undefined,
): readonly AgentExtension[] {
  const configured = [...(product ?? []), ...(additional ?? [])];
  const builtinIds = new Set(builtins.map((extension) => extension.id));
  const merged = [
    ...configured.filter((extension) => !builtinIds.has(extension.id)),
    // Host-owned builtins establish terminal postconditions. They must observe every configured
    // after_tool_call rewrite and cannot be replaced by a configured extension with the same id.
    ...builtins,
  ];
  return merged;
}

async function requireExecutionSession(
  sessions: SessionSystemOwner,
  input: {
    readonly sessionId: string;
    readonly agentName: string;
    readonly workspaceDir: string;
  },
): Promise<SessionRecord> {
  const session = await sessions.sessions.repository.get(input.sessionId);
  if (
    !session ||
    session.agentName !== input.agentName ||
    session.workspaceDir !== input.workspaceDir
  ) {
    throw new Error(`AgentHost tool source Session mismatch: ${input.sessionId}`);
  }
  return session;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeErrorReason(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) return code.trim();
  }
  return error instanceof Error && error.name.trim() ? error.name.trim() : 'unknown_error';
}

/**
 * 记忆整理 Agent 的上下文压缩：与普通会话共用同一套压缩算法，reminder 是压缩后补回的接续消息。
 * 整理不属于任何 Session，sessionId 只是固定标识。
 */
export const createMemoryContextCompactor: MemoryContextCompactorFactory = (reminder) => {
  const compactor = new AutomaticContextCompactor(undefined, undefined, undefined, {
    checkpointReminder: reminder,
  });
  return async (input: any) => {
    const result = await compactor.compactBeforeLlm({
      ...input,
      tools: [...input.tools],
      messages: [...input.messages],
      sessionId: 'memory-v2:consolidation',
      phase: 'iteration',
    });
    return result.status === 'unchanged'
      ? undefined
      : (result.replacementMessages as readonly AgentMessage[]);
  };
};
