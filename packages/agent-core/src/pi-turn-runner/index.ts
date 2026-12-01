/**
 * `@mavis/agent-core/pi-turn-runner` — assemble pi-coding-agent for a
 * Mavis session and bridge its event stream into canonical
 * `RuntimeEvent`s.
 *
 * This module is the "injection + assembly" layer. It does not implement
 * `runAgentLoop()` itself (that ships in `@earendil-works/pi-agent-core`);
 * it wires the pi runtime to explicit per-turn model / event writer /
 * tool contracts supplied by runtime adapters.
 *
 * Runtime adapters such as local-runtime and cloud-runtime construct a
 * {@link PiTurnRunner} with process-level wiring and call
 * {@link PiTurnRunner.runTurn} for each LLM turn, supplying the resolved
 * model, event writer and runtime tools as part of {@link RunTurnInput}.
 *
 * @see packages/agent-core/ARCHITECTURE.md
 */

export {
  LLM_REQUEST_TIMEOUT_MS,
  PiTurnRunner,
  _computeFailureTerminationReasonForTest,
  wrapStreamFnWithTimeout,
  type PiMessageIdAllocator,
  type PiTurnRunnerOptions,
} from './pi-turn-runner.js';
export { composeStreamFn } from './llm.js';
export {
  LLM_FIRST_EVENT_TIMEOUT_ENV,
  LLM_FIRST_EVENT_TIMEOUT_MS,
  LLM_STREAM_IDLE_TIMEOUT_ENV,
  LLM_STREAM_IDLE_TIMEOUT_MS,
} from './defaults.js';
export {
  LLM_RESUME_STALL_MESSAGE_PREFIX,
  LLM_RESUME_STALL_TIMEOUT_MS,
  LLM_STREAM_TIMEOUT_MESSAGE_PREFIX,
  resolveLLMStreamTimeouts,
  withLLMStreamTimeouts,
  type LLMStreamResumeWatch,
  type LLMStreamTimeoutConfig,
  type LLMStreamTimeouts,
} from './llm-stream-timeout.js';
export {
  DEFAULT_MAX_OFFLINE_WAIT_MS,
  HTTP_PROBE_TIMEOUT_MS,
  OFFLINE_WAIT_BASE_DELAY_MS,
  OFFLINE_WAIT_MAX_DELAY_MS,
  ONLINE_POLL_MS,
  RESUME_DRIFT_MS,
  RESUME_TICK_MS,
  TCP_PROBE_TIMEOUT_MS,
  createHttpHeadProbe,
  createNetworkRecovery,
  createOnlineDetector,
  createResumeDetector,
  hasRoutableInterface,
  isLinkLocalAddress,
  parseNetworkProbeEndpoint,
  tcpConnectivityProbe,
  type CreateNetworkRecoveryOptions,
  type LLMNetworkRecovery,
  type NetworkOfflineCheckInfo,
  type NetworkOnlineDetector,
  type NetworkProbeEndpoint,
  type NetworkProbeOutcome,
  type NetworkRecoveryFetch,
  type NetworkResumeDetector,
  type OfflineWaitHandle,
  type OfflineWaitObserver,
} from './network-recovery.js';
export { normalizeAbortSource } from './types.js';
export {
  DEFAULT_LLM_REPLY_GUARD_POLICY,
  DEFAULT_LLM_RETRY_POLICY,
  LLM_RETRY_CALL_IDENTITY,
  LLM_RETRY_REQUEST_SETTLED_OBSERVER,
  LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE,
  ReplyLoopGuard,
  readStreamFailureCode,
  withLLMRetry,
  type LLMContextOverflowRecovery,
  type LLMFailedOverflowAttempt,
  type LLMCallErrorKind,
  type LLMCallLease,
  type LLMCallLifecycle,
  type LLMCallLifecycleDecision,
  type LLMCallLifecycleFailureInput,
  type LLMCallOutcome,
  type LLMCallScope,
  type LLMCallSettledEvent,
  type LLMCallUsage,
  type LLMExpectedToolIdentity,
  type LLMReplyGuardPolicy,
  type LLMRequestSettledEvent,
  type LLMRequestSettledObserver,
  type LLMRetryError,
  type LLMRetryEvent,
  type LLMRetryOptions,
  type LLMRetryPolicy,
  type LLMRetryStatus,
  type LLMStreamFailureCode,
  type ReplyLoopHit,
} from './llm-retry.js';
export type { LlmCaptureAgentEventSource, LlmCaptureRecorder } from './turn.js';
export { createPiTurnHistogramBucketsByName, recordPiLLMCallMetrics } from './metrics.js';
export type {
  PiLLMCacheOutcome,
  PiLLMRequestObserver,
  PiLLMRequestFailureHook,
  PiLLMRequestFailureInfo,
  PiLLMRequestSettledInfo,
  PiLLMRequestSettlementObserver,
  PiLLMRequestStartedInfo,
} from './metrics.js';
export {
  imageDataRejectionReason,
  projectAgentMessagesForModel,
  removeOrphanToolResults,
} from './outbound-message-normalizer.js';
export {
  MAX_VIDEOS_PER_REQUEST,
  describeVideoContainerProblem,
  detectVideoContainerProblem,
  findVideoContainerProblem,
  validateRequestVideos,
  validateVideoData,
  videoContainerProblemReason,
  type RequestVideoValidationResult,
  type VideoContainerProblem,
  type VideoValidationRejection,
} from './video-container.js';
export {
  stripVideoAudioForModel,
  type ModelAudioInput,
  type VideoAudioStripResult,
} from './video-audio-strip.js';
export {
  findProviderVideoProblem,
  omitUnsampleableVideosForModel,
  type ProviderVideoProblem,
} from './video-sampling-guard.js';
export {
  projectUnsupportedMediaBlocks,
  resolveRequestMediaSupport,
  type ModelRequestMediaSupport,
  type RequestMediaSupport,
} from './request-media-support.js';
export {
  hasThinkingPrefixBinding,
  type ModelThinkingPrefixBinding,
} from './thinking-prefix-binding.js';
export {
  LLM_STREAM_FAILURE_KINDS,
  readLLMStreamFailureKind,
  type LLMStreamFailureKind,
} from './llm-stream-failure.js';
export {
  createLLMCallPreemption,
  type LLMCallPreemption,
  type LLMCallPreemptionResult,
} from './llm-preemption.js';
export {
  TURN_REQUEST_PHASE,
  readTurnRequestPhase,
  type TurnRequestPhase,
} from './turn-timing.js';
export {
  MAX_MEDIA_REJECTION_RETRIES,
  MediaRejectionRegistry,
  fingerprintMedia,
  withMediaRejectionRetry,
  type MediaKind,
  type MediaRejectionRetryOptions,
  type MediaRejectionVerdict,
} from './media-rejection-retry.js';
export {
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  keepsRequestImages,
  limitRequestImages,
  listRequestImages,
  knownMaxImagesPerRequestForBaseUrl,
  normalizeMaxImagesPerRequest,
  replaceRequestImages,
  resolveMaxImagesPerRequest,
} from './request-image-limit.js';
export type {
  ModelRequestImageLimit,
  RequestImage,
  RequestImageLimitResult,
} from './request-image-limit.js';
export {
  isLLMContextOverflowMessage,
  isLLMImageLimitMessage,
  isLLMMediaRejectionMessage,
  isLLMRequestTooLargeMessage,
  parseLLMMediaCountLimit,
} from '@mavis/shared/llm-error-classifier';
export { toPiUserMessage } from './agent.js';
export {
  contextWireMessages,
  contextWireRequestMessages,
  ContextWireImageBudgetExceeded,
  type ContextWireProjection,
  type ContextWireRecord,
  type ContextWireRecordToolCall,
  type ContextWireRequest,
} from './context-wire.js';
export {
  createToolContextHistogramBucketsByName,
  measureToolArguments,
  measureToolContext,
  measureToolResult,
  type MeasuredToolValue,
  type ToolContextBreakdown,
  type ToolContextContribution,
  type ToolContextSizeEstimator,
} from './tool-context-size.js';
export type {
  AbortSource,
  LLMModelConfig,
  PiAgentMessage,
  PiEventWriter,
  PiTurnRunnerLogger,
  RunTurnCaller,
  RunTurnInput,
  RunTurnStartMode,
  RuntimeEvent,
  SteeringPollContext,
  TurnEventReporter,
  ToolConfig,
  UserMessageInput,
} from './types.js';
export type {
  PiAfterLlmCallHook,
  PiAfterLlmCallHookDecision,
  PiAfterLlmCallHookInput,
  PiAfterToolCallHook,
  PiBeforeLlmCallHook,
  PiBeforeLlmCallAppendMessage,
  PiBeforeLlmCallHookDecision,
  PiBeforeLlmCallHookInput,
  PiBeforeLlmCallPhase,
  PiBeforeLlmCallReplaceMetadata,
  PiBeforeToolCallHook,
  PiHistoryChangedHookInput,
  PiHistoryChangeReason,
  PiLlmCallPreparedHookInput,
  PiOnLlmCallPreparedHook,
  PiOnHistoryChangedHook,
  PiOnStepEndHook,
  PiOnTurnEndHook,
  PiStepEndHookInput,
  PiToolExecutionStartHook,
  PiTurnHooks,
  PiTurnEndHookInput,
} from './hooks.js';

export { createRequestFork, RequestForkIneligibleError } from './request-fork.js';
