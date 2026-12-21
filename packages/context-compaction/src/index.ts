/**
 * Context compaction for long agent sessions.
 *
 * A semantic port of the pi v1.3 compaction core over the durable entry log:
 * cut points that never split a tool result from its call, split-turn
 * summaries, overflow recovery with exactly one retry, and a background
 * scheduler with the double trigger (tokens AND bytes) and P0–P4 control
 * plane priorities. See `README.md` for the design contract.
 *
 * W05 additions: per-model compaction settings (`settings.ts`, pin
 * `compaction.modelOverrides`), summary generation by the MODEL's output
 * limit (`summarize.ts`, pin commit 6fcb48670 — never `0.8 * reserveTokens`),
 * file-operation tracking in summaries (`file-ops.ts`), the full frozen
 * SystemMessage checkpoint form (V-C09, `frozen-system.ts`), and the public
 * `context_edit` recovery contract (`recovery-contract.ts`).
 *
 * @module
 */

export * from './types.js';
export {
  CHARS_PER_TOKEN,
  DEFAULT_BACKGROUND_THRESHOLD_RATIO,
  DEFAULT_BLOCKING_THRESHOLD_RATIO,
  DEFAULT_KEEP_RECENT_TOKENS,
  DEFAULT_SUMMARY_HEADROOM_TOKENS,
  ESTIMATED_IMAGE_CHARS,
  calculateUsageTokens,
  estimateContextTokens,
  estimateManifestBytes,
  estimateMessageTokens,
  estimateProjectedContextTokens,
  evaluateTriggers,
  hasValidUsageAnchor,
  resolveKeepRecentTokens,
} from './estimate.js';
export {
  DEFAULT_COMPACTION_ENABLED,
  DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  resolveCompactionBudgets,
  resolveCompactionSettings,
  shouldCompact,
} from './settings.js';
export type {
  CompactionModelOverride,
  CompactionSettingsFile,
  CompactionModelWindow,
  ModelKeyInput,
  ResolvedCompactionSettings,
} from './settings.js';
export {
  ADAPTIVE_BACKGROUND_LEAD_TOKENS,
  ADAPTIVE_HEADROOM_TOKENS,
  ADAPTIVE_LARGE_BLOCKING_RATIO,
  ADAPTIVE_LARGE_WINDOW_TOKENS,
  ADAPTIVE_MAX_BACKGROUND_LEAD_RATIO,
  ADAPTIVE_MAX_HEADROOM_RATIO,
  ADAPTIVE_SMALL_BLOCKING_RATIO,
  ADAPTIVE_SMALL_WINDOW_TOKENS,
  COMPACTION_BG_THRESHOLD_ENV,
  COMPACTION_BLOCKING_THRESHOLD_ENV,
  COMPACTION_MODE_ENV,
  COMPACTION_PROACTIVE_ENV,
  DEFAULT_BACKGROUND_THRESHOLD_PERCENT,
  DEFAULT_BLOCKING_THRESHOLD_PERCENT,
  MAX_READY_TAIL_SHARE,
  NCODE_COMPACTION_BG_THRESHOLD_ENV,
  NCODE_COMPACTION_BLOCKING_THRESHOLD_ENV,
  NCODE_COMPACTION_MODE_ENV,
  NCODE_COMPACTION_PROACTIVE_ENV,
  hasExplicitCompactionBackgroundThresholdEnv,
  resolveBlockingKeepRecentTokens,
  resolveCompactionBackgroundThresholdRatio,
  resolveCompactionBlockingThresholdRatio,
  resolveCompactionModeEnv,
  resolveCompactionProactiveOverride,
  resolveDefaultCompactionThresholds,
} from './thresholds.js';
export type { CompactionModeEnv, CompactionThresholdRatios } from './thresholds.js';
export { createDeterministicSummaryProducer } from './deterministic-summary.js';
export type {
  DeterministicSummaryInput,
  DeterministicSummaryProducer,
} from './deterministic-summary.js';
export {
  createFrozenSystemMessage,
  isFrozenSystemMessage,
  normalizeCheckpointSystemMessage,
  renderFrozenSystemText,
} from './frozen-system.js';
export {
  DEFAULT_SUMMARY_OUTPUT_HOST_CAP,
  SummaryRejectedError,
  createModelSummarizer,
  getSummarizationFailure,
  resolveSummaryMaxOutputTokens,
} from './summarize.js';
export type {
  ModelSummarizerOptions,
  SummaryModel,
  SummaryModelThinking,
  SummaryRequest,
  SummaryResponse,
  SummaryStopReason,
  SummaryTransport,
} from './summarize.js';
export {
  computeFileLists,
  createFileOps,
  extractFileOpsFromMessage,
  fileOpsFromPreviousDetails,
  formatFileOperations,
} from './file-ops.js';
export type { FileOperations } from './file-ops.js';
export {
  COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS,
  DEFAULT_RETAINED_USER_MESSAGE_HEAD_TOKENS,
  DEFAULT_RETAINED_USER_MESSAGE_TOKENS,
  MAX_RETAINED_HEAD_MESSAGES,
  MAX_RETAINED_USER_MESSAGES,
  MAX_RETAINED_USER_MESSAGE_TOKENS,
  MIN_TRUNCATED_USER_MESSAGE_TOKENS,
  RETAINED_USER_MESSAGE_WINDOW_FRACTION,
  RETAINED_USER_TRUNCATION_MARKER,
  collectRetainedUserMessages,
  dedupeRetainedUserMessagesAgainstKept,
  estimateRetainedTextTokens,
  extractGenuineUserText,
  formatRetainedUserMessages,
  readSavedRetainedUserMessages,
  renderCompactionSummaryText,
  resolveRetainedUserMessageBudget,
  retainedUserMessagesFromPreviousCheckpoint,
  stripAnchoredHostWrappers,
  truncateUserMessageToTokenBudget,
} from './retained-user-messages.js';
export type { CollectRetainedUserMessagesInput } from './retained-user-messages.js';
export {
  findCutPoint,
  findTurnStartIndex,
  isCutPointMessage,
  isTurnStartMessage,
} from './cut-point.js';
export {
  EVENT_LOG_RECOVERY_CLOSE_TAG,
  EVENT_LOG_RECOVERY_OPEN_TAG,
  SPLIT_TURN_SEPARATOR,
  SUMMARIZATION_PROMPT,
  SUMMARIZATION_SYSTEM_PROMPT,
  TOOL_RESULT_MAX_CHARS,
  TURN_PREFIX_SUMMARIZATION_PROMPT,
  UPDATE_SUMMARIZATION_PROMPT,
  buildSummaryPrompt,
  buildTurnPrefixPrompt,
  formatEventLogRecoveryFooter,
  formatHostPreservedNote,
  imageArtifactPlaceholder,
  mergeSplitTurnSummary,
  serializeConversation,
  stripEventLogRecoveryFooter,
  withSystemInstructions,
} from './serialize.js';
export type { EventLogRecoveryInfo, HostPreservedSummaryContext } from './serialize.js';
export {
  UnknownFirstKeptEntryError,
  projectContext,
  summarizableMessages,
  windowManifestBytes,
} from './project.js';
export {
  createCompactionEntryDraft,
  createMessageEntryDraft,
  createOmissionEntryDraft,
  createSystemEntryDraft,
  createUsageEntryDraft,
  generateLogEntryId,
  isCompactionMessagePayload,
  isZeroSummaryUsage,
  parseCompactionEntry,
} from './entries.js';
export { compact } from './compact.js';
export {
  CONTEXT_EDIT_RECOVERY_CONTRACT,
  isContractOmissionPayload,
} from './recovery-contract.js';
export type { ContextEditRecoveryContract } from './recovery-contract.js';
export {
  isContextOverflowError,
  runWithOverflowRecovery,
} from './overflow.js';
export type { GateRelease, WriterGate } from './gate.js';
export { createWriterGate } from './gate.js';
export { WindowUsageTracker } from './usage-tracker.js';
export type { WindowUsage } from './usage-tracker.js';
export type {
  BackgroundCompactionScheduler,
  BackgroundCompactionSchedulerOptions,
  BlockingCompactionOptions,
  SchedulerNotification,
  SchedulerSession,
  SchedulerFailureStatus,
} from './scheduler.js';
export { createBackgroundCompactionScheduler } from './scheduler.js';
export type {
  ClassifiedCompactionFailure,
  CompactionFailureClass,
} from './scheduler-failures.js';
export {
  DEFAULT_BREAKER_THRESHOLD,
  TRANSIENT_BACKOFF_MS,
  CompactionBreaker,
  classifyCompactionFailure,
  ineffectiveCompactionFailure,
  transientBackoffMs,
} from './scheduler-failures.js';

export type {
  ReadyCompaction,
  ReadyCompactionStore,
  CompactionProgressStage,
  CompactionBufferState,
} from './scheduler.js';
export {
  BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS,
  CONTEXT_COMPRESSION_ROLES,
  CONTEXT_COMPRESSION_STRATEGIES,
  DEFAULT_CONTEXT_COMPRESSION_POLICY,
  WORKER_COMPRESSION_STRATEGIES,
  createContextCompressorRegistry,
  createOffContextCompressor,
  evaluateAdaptiveCompressionTrigger,
  isContextCompressionStrategyId,
  normalizeContextCompressionStrategyId,
  parseContextCompressionStrategyId,
} from './strategy.js';
export type {
  ContextCompressionPolicy,
  ContextCompressionResult,
  ContextCompressionRole,
  ContextCompressionStrategyId,
  ContextCompressionTriggerInput,
  ContextCompressionTriggerResult,
  ContextCompressor,
  ContextCompressorDescriptor,
  ContextCompressorRegistry,
  WorkerCompressionStrategyId,
} from './strategy.js';
