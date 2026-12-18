export type {
  AbortTurnInput,
  AbortTurnResult,
  ActivateTurnResult,
  AgentHostInputAttachment,
  AgentHostTurnProvenance,
  AgentHostTurnOutcome,
  AgentHostUserInput,
  BackgroundTaskDrainPort,
  ConversationEditAdmissionInput,
  ConversationEditAdmissionResult,
  ContinueTurnInput,
  ContinueTurnResult,
  CoordinatorTurnExtension,
  FrozenSideChatHistory,
  PreparedSideChatHistory,
  SideChatHistoryPreparationInput,
  HistoryForkBoundaryInput,
  HistoryForkBoundaryInspection,
  HistoryForkInput,
  HistoryForkResult,
  HistoryRewindInput,
  HistoryRewindResult,
  InitializeTurnSystemOptions,
  InspectTurnContinuationResult,
  RequestCompactionResult,
  RuntimeIdleDrainAttempt,
  RuntimeProcessDrain,
  QueueDispatchDisposition,
  QueueSubmissionRejectionDelivery,
  QueueSteerConsumeOutcome,
  QueueSteerControl,
  QueueSteerDispatchResult,
  SideMessageDeliveryResult,
  SideMessageFallbackEvent,
  SideMessageRaceReason,
  SteerDeliveryFaultKind,
  SteerDeliveryFaultPort,
  SteerSessionInput,
  SteerSessionResult,
  SubmitTurnResult,
  UndeliveredSideMessage,
  UndeliveredSideMessageRecord,
  UndeliveredSideMessageRecorder,
  SideMessageDeliveryCallOptions,
  SubmitTurnSubmission,
  TurnService,
  TurnContinuationState,
  TurnAdmissionPolicy,
  TurnActivationSubmission,
  TurnSubmissionPreparation,
  TurnSubmissionPreparationResult,
  TurnDiffRewindOutcome,
  TurnRewindProjectionCapability,
  TurnSystemOwner,
  TurnSystemSessionCapabilities,
} from './contracts.js';
export type { TurnOutputContract } from '@mavis/harness';
export { isPreemptingUserSteering, isUserSteeringProducer } from '@mavis/harness';
export { steeringReceiptId } from './steering-identity.js';
export { digestTurnInput } from './execution/turn-input-identity.js';
/** W4 (§4.4/R5): the per-session toolEnv provider seam (daemon installs it). */
export {
  clearSessionToolEnvProvider,
  readSessionToolEnv,
  setSessionToolEnvProvider,
} from './session-tool-env.js';
export type { SessionToolEnvSnapshot } from './session-tool-env.js';
export { THREAD_GOAL_PAUSED_ABORT_REASON } from './execution/queue-pause-on-abort.js';
export { BUNNY_CONTEXT_RESET_REASON } from './execution/context-reset/requests.js';
export { BunnyContextResetError } from '@mavis/harness';
export { contextResetSessions } from './runtime/emergency/context-reset.js';
export { agentHostModelFromQueue, queueModelFromAgentHost } from './agent-host/index.js';
export {
  parseBackgroundTaskDeliveryOrigin,
  parseBackgroundTaskOriginMetadata,
} from '@mavis/harness';
export { queueClaimDeliveryInput } from './queue.dispatcher.js';
export { composeTurnAdmissionPolicies } from './admission-contracts.js';
export {
  createDesktopSubagentConcurrency,
  DESKTOP_SUBAGENT_CONCURRENCY_LIMIT,
  DESKTOP_SUBAGENT_CONCURRENCY_REJECTION,
  type DesktopSubagentConcurrency,
} from './execution/subagent-concurrency-admission.js';
export { initializeTurnSystem } from './initialize.js';
export { createSteerFaultFilePort } from './execution/steering/side-message/steer-fault-file.adapter.js';
export {
  createTurnFaultFilePort,
  TURN_FAULT_HOLD_CAP_MS,
  type TurnFaultPort,
} from './execution/turn-controller/turn-fault-file.adapter.js';
export {
  createStateDeltaMessage,
  FrozenTurnPrefixes,
  isStateDeltaMessage,
  MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS,
  RECALL_POINTERS_CUSTOM_TYPE,
  RECALL_POINTERS_HEADER,
  RECALL_POINTERS_HEADING,
  resolvePromptCacheTtlMs,
  STATE_DELTA_CUSTOM_TYPE,
  STATE_DELTA_MESSAGE_ID_PREFIX,
  type PrefixRefreshReason,
  type TurnStateLayerInput,
  type TurnStateLayerPort,
  type TurnStatePrefixFacts,
} from '@mavis/harness';
export { createSideMessageFallbackLog } from './execution/steering/side-message/fallback-log.js';
export * from './persistence/global-instructions.js';
export {
  createLocalStaticPromptReader,
  resolveRuntimeLocale,
} from './agent-host/preparation/index.js';
export { scopeAgentExtension, type ExtensionTurn } from '@mavis/harness';
export { readPromptOverrideTurnFacts } from '@mavis/harness';
export { readLocalInstructionSources } from './agent-host/preparation/static-prompt-reader.js';
export {
  requireAgentRuntime,
  requireHarnessHistory,
  requireTurnSystem,
} from './lifecycle/runtime-initialization-guards.js';
export {
  composeTurnSubmissionPreparations,
  createGoalTurnSubmissionPreparation,
  createSubmissionMemoryMetricsPreparation,
} from './execution/submission-preparation.js';
export {
  hasPriorityUserQueueItem,
  isUserQueueInput,
  resolveMessageAuthorship,
  resolveGenuineUserQueryText,
} from './execution/message-query-authorship.js';
export { DEFAULT_RETRY_CONTINUATION_PROMPT } from '@mavis/harness';
export { createProductionSessionTitleModel } from './execution/model-text-completion.js';
export {
  HistoryMutationError,
  planOpenToolRoundFork,
  type HistoryMutationErrorCode,
  type PlannedOpenToolRoundFork,
} from './lifecycle/history-mutation-capability.js';
export { createPtcStoreDecision } from './lifecycle/ptc-session-store-composition.js';
export { combineAgentEventObservers } from '@mavis/harness';
export {
  createLocalAgentHost,
  createProductionAgentPreparation,
  createGlobalMemoryModelCompletion,
  createMemoryContextCompactor,
  createProductionRootArchiveTitleModel,
  createSessionLLMRetryEventObserver,
  createContentReviewSlowEventObserver,
} from './production-composition.js';
export type {
  CreateLocalAgentHostOptions,
  MemoryModelKind,
  ProductionAgentPreparation,
  ProductionAgentProductCapabilities,
  ProductionSessionTitleProductCapabilities,
  ThinkerAdvisorBridge,
} from './production-composition.js';
export type { ToolResultCompactionConfig } from '@mavis/harness/compaction';
export type { LocalAgentHostComposition } from './agent-host/local-agent-host-binding.js';
export type {
  CoordinatorConfigRepairPort,
  EmergencyFailureCategory,
  EmergencyHandlingLevel,
  EmergencyStore,
  SegmentContextConfig,
  SegmentLedgerHeaderSection,
  SegmentLedgerPort,
  SegmentRecordFactsSource,
  SegmentSearchIndexPort,
  SegmentSpaceHighlightsPort,
  SegmentStatusViewPort,
  SegmentMediaDescriptionStore,
  SegmentTraceSink,
} from './compaction/segment/ports.js';
export { LEDGER_REVIEW_REFUSED } from './compaction/segment/ports.js';
export type { ResolvedMediaDescription } from './compaction/segment/algorithm/segment-rebuild.js';
export type { SegmentCompactionFeaturePorts } from './compaction/segment/composition.js';
export {
  emergencyPayload,
  emergencyRebuildInEffect,
  traceEmergency,
} from './compaction/segment/trace.js';
export { createEmergencyArtifacts } from './runtime/emergency/emergency-state.repository.js';
export type { SegmentSpaceHighlightView } from './compaction/segment/algorithm/contracts.js';
export { defaultSegmentRecordFacts } from './compaction/segment/algorithm/transcript.js';
export {
  createSessionCacheWarming,
  MCODE_CACHE_WARMING_ENV,
  resolveCacheWarmingMode,
} from './agent-host/cache-warming/session-cache-warming.js';
export type { SessionCacheWarming } from './agent-host/cache-warming/session-cache-warming.js';
export {
  ModelRouteAvailabilityError,
  createSessionModelRepair,
  queuedTurnPinsSessionModel,
  type SessionModelRecordMutator,
  type SessionModelRepairCapability,
  type SessionModelRepairLogger,
} from './agent-host/preparation/session-model-selection.js';
export {
  AgentHostTurnCapabilityLifecycle,
  createPluginAgentRoster,
  type AgentHostTurnPluginAgent,
  pluginMcpRuleSubject,
  type ActivationIdentity,
  type PluginMcpRuleSubject,
  type AgentHostTurnCapabilityProvider,
  type AgentHostTurnCapabilityView,
  type AgentHostTurnPublicationPort,
  type AgentHostTurnRuntimeToolBinding,
  type AgentHostTurnToolMode,
} from '@mavis/harness';
export {
  ADVISOR_TOOL_NAME,
  EXPAND_EVIDENCE_TOOL_NAME,
  createLocalAgentCapabilitySelector,
  filterLocalTurnCapabilityInventory,
  isAgentSelectorMcpToolName,
  isLocalTurnBuiltinToolAllowed,
  resolveToolsAllowlistScope,
  type FilteredLocalTurnCapabilityInventory,
  type LocalAgentCapabilitySelector,
  type LocalTurnAgentProfileFacts,
  type LocalTurnRawToolSources,
  withUserQuestionTools,
} from '@mavis/harness';
export { readTrustedAgentCoordination } from '@mavis/harness';
export type {
  AgentEventBestEffortObserver,
  AgentEventContext,
  AgentHostSteeringMessage,
  LocalTurnAskUserPolicySource,
  LocalTurnToolPolicyGuard,
  TurnRequestControl,
  TurnRequestControlResolver,
  TurnUsageRecorderResolver,
} from '@mavis/harness';
export type {
  AgentExecutionSource,
  AgentExecutionSnapshot,
  LocalAgentCapabilityCeiling,
  LocalAgentConfigurationSelection,
  LocalAgentExecutionProfile,
} from '@mavis/harness';
export type { LocalAgentProfileSource } from './agent-host/index.js';
export { resolveAgentPromptSurface } from '@mavis/harness';
export {
  readAdvisorBinding,
  readAdvisorToolBinding,
  readSessionAgentExecutionSnapshot,
} from '@mavis/harness';
export type { ProductRequestHooks, ProductRequestTurn } from '@mavis/harness';
export { escapeQuotedTags, isFinalResponse } from '@mavis/harness';
export type { SystemPromptOverrides } from './agent-host/preparation/index.js';
export type { HarnessPluginHookConfig, HarnessPluginHookLifecycle } from '@mavis/harness';
export {
  VALID_EFFORTS,
  isAsciiDigitsOnly,
  normalizeEffort,
  parseBoolEnv,
  parseOptionalBoolEnv,
  parsePositiveIntEnv,
  type ReasoningEffort,
} from './env-parsing.js';
export {
  REPO_MUTATION_TOOLS,
  SCRATCH_ROOTS,
  extractMutationTargetPaths,
  isRepositoryMutationToolName,
  isScratchOnlyMutation,
  isUnderRoot,
  isWorkspaceRepoMutation,
} from './workspace-mutations.js';
export {
  emitLabTelemetry,
  parseModelSpec,
  recordAssistantUsageToAuxLedger,
  resolveAdvisorContextWindowForSession,
  resolveAuxModel,
  resolveMaxModelContextWindow,
  runIsolatedAuxTextCall,
  type AssistantUsageLike,
  type AuxModelResolutionDeps,
  type IsolatedAuxModelResolution,
  type IsolatedAuxTextCallResult,
  type ModelContextWindowLike,
  type ParsedModelSpec,
  type ResolveAuxModelInput,
  type ResolvedAuxModel,
  type RunIsolatedAuxTextCallDeps,
  type RunIsolatedAuxTextCallInput,
} from './aux-llm.js';
export {
  CONTEXT_STUB_HEAD_MAX_BYTES,
  CONTEXT_STUB_HEAD_MAX_LINES,
  CONTEXT_STUB_TAIL_MAX_BYTES,
  CONTEXT_STUB_TAIL_MAX_LINES,
  DEFAULT_TOOL_OUTPUT_FILTER_EFFORT,
  DEFAULT_TOOL_OUTPUT_FILTER_MIN_BYTES,
  DEFAULT_TOOL_OUTPUT_FILTER_MODEL,
  DEFAULT_TOOL_OUTPUT_STUB_MIN_BYTES,
  EXPAND_EVIDENCE_DEFAULT_LIMIT,
  EXPAND_EVIDENCE_MAX_BYTES,
  EXPAND_EVIDENCE_MAX_LIMIT,
  EXPAND_EVIDENCE_QUERY_CONTEXT_LINES,
  INPUT_FILTER_ASSISTANT_INTENT_MAX_BYTES,
  INPUT_FILTER_CALL_TIMEOUT_MS,
  CONTEXT_STUB_JSON_MAX_BYTES,
  ADAPTIVE_THRESHOLD_MIN_FLOOR_BYTES,
  DECAY_CONSECUTIVE_WINS,
  DECAY_RETENTION_RATIO,
  FAMILY_BUDGET_SPECS,
  LIMIT_HINT_MULTIPLIERS,
  STRUCTURAL_BLOB_AVG_LINE_BYTES,
  STRUCTURAL_BLOB_AVG_MAX_LINE_BYTES,
  STRUCTURAL_BLOB_BASE_BYTES,
  STRUCTURAL_BLOB_CAP_BYTES,
  STRUCTURAL_BLOB_MAX_LINE_BYTES,
  STUB_MATURATION_AGE_STEPS,
  INPUT_FILTER_DISTILLED_MAX_BYTES,
  INPUT_FILTER_RAW_OUTPUT_MAX_BYTES,
  INPUT_FILTER_REASON,
  INPUT_FILTER_STAGE_FOCUS_MAX_BYTES,
  INPUT_FILTER_SYSTEM_PROMPT,
  INPUT_FILTER_TOOL_CALL_MAX_BYTES,
  INPUT_FILTER_USER_TASK_MAX_BYTES,
  ContextStubStore,
  ToolAdmissionController,
  analyzeBashCommand,
  appendExpandEvidenceToolIfEnabled,
  buildInputFilterPacket,
  capUtf8WithSuffix,
  classifyToolFamily,
  classifyToolOutput,
  computeBlobThresholdBytes,
  computeEffectiveThreshold,
  computeSuggestedReadWindows,
  createExpandEvidenceTool,
  createToolOutputAdmissionExtension,
  distillToolOutput,
  expandContextStubRecord,
  extractRecentAssistantIntent,
  extractShellCommand,
  formatFilteredInputAdmission,
  formatImmutableContextStub,
  formatNumberedRawToolOutput,
  formatStructurerStageFocus,
  getFamilyBudget,
  isStructuralBlob,
  measureToolOutput,
  parseJsonPayload,
  resolveExplicitToolOutputMinBytes,
  resolveToolOutputAdmissionConfig,
  shouldRegisterExpandEvidenceTool,
  splitLinesVerbatim,
  takeUtf8Prefix,
  takeUtf8Suffix,
  type AdaptiveToolFamily,
  type AdmissionDecision,
  type AdmissionDecisionInput,
  type AdmissionDecisionReason,
  type BashCommandAnalysis,
  type BashIntent,
  type BuildInputFilterPacketInput,
  type ClassifyToolOutputInput,
  type ContextStubRecord,
  type ContextStubStoreOptions,
  type DistillToolOutputDeps,
  type DistillToolOutputEvaluatorInput,
  type DistillToolOutputInput,
  type DistillToolOutputResult,
  type ExpandEvidenceObservation,
  type ExpandEvidenceRequest,
  type ExpandEvidenceResult,
  type ExpandFeedbackResult,
  type FamilyBudget,
  type FormatImmutableContextStubOptions,
  type FrictionLevel,
  type InputFilterPacket,
  type JsonShape,
  type LimitHint,
  type LimitReason,
  type PreviewStrategy,
  type RecordStubAdmittedInput,
  type SessionControllerSnapshot,
  type SessionKind,
  type SuggestedReadWindow,
  type ThresholdDecayEvent,
  type ToolFamily,
  type ToolOutputAdmissionConfig,
  type ToolOutputAdmissionExtensionDeps,
  type ToolOutputClassification,
  type ToolOutputFilterUsageEvent,
  type ToolOutputGeometry,
} from './tool-output-admission/index.js';
export {
  DEFAULT_EXEMPT_POLLING_TOOLS,
  REPEAT_CALL_BLOCKED_CODE,
  STRUCTURAL_GUARD_NOTICE_CUSTOM_TYPE,
  StructuralGuardTracker,
  computeNormalizedToolOutputId,
  computeToolCallSignature,
  createStructuralGuardsExtension,
  isStructuralGuardsEnabled,
  sha256Hex,
  stableJson,
  stripVolatileResultMetadata,
  type StructuralAfterToolResult,
  type StructuralBatchFinalizeResult,
  type StructuralBeforeToolResult,
  type StructuralGuardTrackerOptions,
  type StructuralGuardsExtensionDeps,
  type StructuralStallEvent,
} from './structural-guards.js';
export {
  WAKE_LINE_CUSTOM_TYPE,
  isSilentTurn,
  isUserSourcedWakeReason,
  renderWakeLine,
  resolveInputWakeReason,
  resolveTurnWakeReasons,
  wakeReasonsAllowSilence,
  type TurnWakeReason,
} from '@mavis/harness';
export {
  assistantReplyProgress,
  hasVisibleAssistantText,
  type AssistantReplyProgress,
  type AgentHostTurnTimingPort,
} from '@mavis/harness';
export { buildLocalRequestPayloadTransform, buildLocalTurnPayloadTransform } from '@mavis/harness';
export { createFileApiRuntime } from './persistence/file-api-upload.repository.js';
export type { PtcScriptCatalogInjection, PtcScriptCatalogLoader } from '@mavis/harness';
export { report } from '@mavis/harness';
/**
 * The loader's own specifier rule, so the host can ask "would the loader
 * always refuse this?" without repeating it. The save tool's pre-write check
 * is its only caller.
 */
export { normalizePtcScriptSpecifier } from '@mavis/harness';

export { toQueueInput } from './turn-submission.service.js';

export { normalizeModelSelection, type UserModelSelection } from '@mavis/harness';

export type { AgentHostTurnHostBinding } from '@mavis/harness';
export type { RemoteTokenCounter } from '@mavis/harness';
export { messagesContainImageData } from '@mavis/harness';
export { estimateMessagesTokens } from '@mavis/harness';
export { estimateSystemPromptAndToolTokens } from '@mavis/harness';
export { HttpRemoteTokenCounter } from '@mavis/harness';
export { createContextUsageCapabilities } from '@mavis/harness';
export type { ContextUsageToolCalibration } from '@mavis/harness';

export {
  createSessionPtcModeFileStore,
  createSessionPtcModeRegistry,
  isRunCodeEnabled,
  resolveSessionCodemodeBeta,
  type SessionPtcModeRegistry,
  type SessionPtcModeStore,
} from './agent-host/codemode-gate.js';
export {
  createPromptSuggestionService,
  type PromptSuggestionReadResult,
  type PromptSuggestionReadStatus,
  type PromptSuggestionResult,
  type PromptSuggestionTurnPort,
} from '@mavis/harness';
export {
  evaluatePromptSuggestionPolicy,
  PROMPT_SUGGESTION_VERSION,
  promptSuggestionInstruction,
  type PromptSuggestionPolicy,
  type PromptSuggestionPolicyDecision,
  type PromptSuggestionPolicyRefusal,
} from '@mavis/harness';
export { createProductionModelTextCompletion } from './execution/model-text-completion.js';
export { PtcSessionStore } from '@mavis/harness';
export type { PtcSessionStoreLogger } from '@mavis/harness';

export { createMiniAppQualityReviewer, type MiniAppQualityReviewPort } from '@mavis/harness';

export {
  STRUCTURER_SESSION_PURPOSE,
  extractOriginalUserPrompt,
  type BeliefHypothesis,
  type BeliefHypothesisState,
  type BeliefLedger,
  type ClaimBasis,
  type CrystallizedCommitPlan,
  type EvidenceBriefPacketInput,
  type EvidenceBriefPacketResult,
  type EvidenceBriefPendingToolCall,
  type EvidenceQuoteRef,
  type EvidenceQuoteVerification,
  type EvidenceRecord,
  type PendingThinkerAdvisorRequest,
  type SessionContextStrategyEntry,
  type SessionContextStrategyRegistry,
  type StructurerCrystallizePlanResult,
  type ThinkerAdvisorRequest,
  type ThinkerAdvisorRequestClearer,
  type ThinkerAdvisorRequestConsumer,
  type ThinkerAdvisorRequestPeeker,
  type ThinkerAdvisorTriggerKind,
  type ThinkerRawStreamSnapshot,
} from './context-structurer/index.js';
export {
  createRuntimeContextCompressorRegistry,
  createWireBarrierCompressorAdapter,
  resolveSessionCompressionPolicy,
} from './compaction/compressor-registry.js';

export * from './persistence/cli-sunset-notice.js';
