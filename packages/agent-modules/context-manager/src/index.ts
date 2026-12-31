export { ContextManager } from './manager.js';
export { countProjectedReplayMessages } from './replay-token-counting.js';
export { computeCompactionTriggerAt, DEFAULT_CONTEXT_MANAGER_SETTINGS } from './settings.js';
export {
  isValidCompactionTriggerSetting,
  resolveCompactionTokenBudget,
  resolveConfiguredCompactionTrigger,
  resolveSegmentCompactionBudget,
  resolveSegmentRebuildShares,
  type SegmentCompactionTokenBudget,
  type SegmentForegroundBudget,
  type SegmentRebuildShares,
  resolveDynamicMaxTokens,
} from './provider-budget.js';
export {
  BpeTokenEstimator,
  createDefaultContextTokenEstimator,
  createDefaultTokenEstimator,
  type ContextTokenEstimate,
  type EncodeFn,
  type TokenEstimator,
} from './token-estimator.js';
export {
  countMessagesWithVisualPricing,
  estimateImageBlockTokens,
  estimateMiniMaxMVisualTokensForDimensions,
  estimateVisualTokensForDimensions,
  FALLBACK_IMAGE_TOKENS,
  messagesContainImageData,
  parseImageDimensionsFromBase64,
  type ImageTokenEstimateOptions,
  type VisualPricingModel,
} from './visual-token-pricing.js';
export {
  LOCAL_SKILL_CATALOG_MAX_BUDGET_TOKENS,
  escapeSkillCatalogName,
  escapeSkillCatalogText,
  isProtectedSkillEntry,
  measureSkillCatalogDescriptionTokens,
  normalizeSkillCatalogDescription,
  normalizeSkillCatalogSource,
  normalizeSkillUsageKey,
  packSkillCatalogDescription,
  packSkillCatalogDescriptionResult,
  PROTECTED_SKILL_NAMES,
  renderLocalSkillsCatalogResult,
  resolveSkillCatalogBudgetTokens,
  resolveSkillCatalogGroup,
  SKILL_DESCRIPTION_MAX_CODE_POINTS,
  SKILL_DESCRIPTION_MAX_TOKENS,
  SKILL_NAME_ONLY_NOTICE,
  SKILL_TITLE_MAX_CODE_POINTS,
  skillCatalogDescription,
  skillCatalogSignature,
  skillCatalogTitle,
  splitSkillCatalogDescriptionBlocks,
  type LocalSkillCatalogSource,
  type LocalSkillCatalogTokenEstimator,
  type LocalSkillsCatalogEntry,
  type LocalSkillsCatalogRenderOptions,
  type LocalSkillsCatalogRenderResult,
  type PackedSkillCatalogDescription,
  type PackSkillCatalogDescriptionOptions,
  type SkillCatalogGroup,
  type SkillCatalogUsage,
  type SkillCatalogUsageMap,
} from './skill-catalog.js';
export {
  buildCountTokensRequestBody,
  cjkFallbackTokens,
  cjkFallbackTokensForBody,
  estimateCharsToTokensCjkAware,
  type CountTokensRequestBody,
  type CountTokensTool,
} from './count-tokens-body.js';
export {
  estimatePreparedContextUsage,
  readContextWindowTokens,
  type PreparedContextUsageEstimate,
} from './context-usage-estimator.js';
export type {
  ContextCompactionDecision,
  ContextCompactionFailedEvent,
  ContextCompactionPlan,
  ContextCompactionSkippedEvent,
  ContextCompactionCommittedEvent,
  ContextManagerLock,
  ContextManagerCheckpointOptions,
  ContextManagerObserver,
  ContextManagerOptions,
  ContextManagerSettings,
  ContextSummaryGenerator,
  ContextTokenCount,
  ContextTokenCounter,
  ContextTriggerEvaluatedEvent,
} from './types.js';

/**
 * Legacy name kept for the Browser screenshot path's typing: the real
 * request-media pipeline (М1) now backs `encodeRequestImageDetails`, whose
 * result structurally matches this shape.
 */
export interface DeferredScreenshotImageDetails {
  readonly image: { readonly data: string; readonly mimeType: string };
  readonly dimensionNote?: string;
  /** Present when the encoder also measured the source pixels. */
  readonly width?: number;
  readonly height?: number;
}

// М1: the real request-media pipeline is wired; the Browser screenshot
// preprocessor gets the actual re-encode chain (with the honest fallback
// when the image processor cannot load). The old deferred-media stub is gone.
export {
  acquireImageDecode,
  configureImageDecoding,
  IMAGE_DECODE_DEFER_REASONS,
  IMAGE_DECODE_SKIP_REASONS,
  imageDecodeLimits,
  imageDecodeStats,
  isImageDecodeDeferral,
  recordImageDecodeSkipped,
  type ImageDecodeDeferReason,
  type ImageDecodeDeferral,
  type ImageDecodeLease,
  type ImageDecodeLimits,
  type ImageDecodeSkipReason,
  type ImageDecodeStats,
} from './image-decode-gate.js';
export {
  boundRequestMedia,
  checkpointImageText,
  DEFAULT_REQUEST_IMAGE_ENCODING,
  encodeRequestImage,
  encodeRequestImageBlocks,
  encodeRequestImageDetails,
  isRequestMediaRejection,
  omittedRequestImageText,
  PROVIDER_IMAGE_MAX_BASE64_BYTES,
  resolveRequestMediaBudget,
  selectRequestImages,
  type EncodedRequestImage,
  type EncodedRequestImageDetails,
  type RequestImageEncoding,
  type RequestMediaBudget,
  withoutThinking,
} from './request-media.js';
export {
  DEFAULT_OUTPUT_LIMIT_MAX_RETRIES,
  isOutputLimitCutOff,
  OUTPUT_LIMIT_COMPACTED_PROMPT,
  OUTPUT_LIMIT_EXHAUSTED_REASON,
  OUTPUT_LIMIT_RETRY_REASON,
  decideOutputLimitRecovery,
  type OutputLimitRecoveryDecision,
} from './output-limit.js';

export function archivedImageText(mimeType = 'image'): string {
  return `[Archived image (${mimeType}) omitted during compaction]`;
}
