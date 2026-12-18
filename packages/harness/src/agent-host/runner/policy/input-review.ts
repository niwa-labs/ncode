import {
  reviewBlocks,
  type ContentSafetyReviewPort,
  type SafetyCheckResult,
} from '@mavis/shared/local-runtime-safety';
import {
  safetyBackoffDelayMs,
  waitSafetyRetryDelay,
} from '@mavis/shared/safety-check-v2';
import { reviewBlocksInput } from '../input-safety.js';
import type { LocalRuntimeTurnRunnerInput } from '../../execution/executor.js';
import {
  measureReviewElapsedMs,
  SAFETY_REVIEW_SLOW_READ_MS,
  type ReviewOfflineWait,
} from '../output/output-safety-event-writer.js';

type InputReviewVariant = 'content' | 'network' | 'auth' | undefined;

/** Bounded exponential backoff retries for transient input-review failures. */
const RECOVERED_REVIEW_MAX_RETRIES = 3;
const RECOVERED_REVIEW_RETRY_BASE_MS = 500;
const RECOVERED_REVIEW_RETRY_MAX_DELAY_MS = 5_000;
const RECOVERED_REVIEW_RETRY_JITTER_RATIO = 0.2;

export type InputReviewObservers = [
  observe: (
    rejected: boolean,
    variant: InputReviewVariant,
    safetyReviewUnknown: boolean,
    result?: SafetyCheckResult,
  ) => void,
  // 只在输入审核失败、走网络撤回时调用：告诉调用方这次审核是否等了 15 秒以上。
  observeNetworkFailure: (slow: boolean) => void,
  // 审核返回或抛错时等了 15 秒以上就调用，不管成功失败。
  observeSlowReview: () => void,
];

export interface InputReviewDeps {
  readonly reviewContent: ContentSafetyReviewPort;
  readonly offlineWait?: ReviewOfflineWait;
  /** Injectable backoff sleep for fast tests; return false to stop retrying. */
  readonly retryDelay?: (
    delayMs: number,
    signal?: AbortSignal,
  ) => Promise<boolean | void> | boolean | void;
}

/**
 * Reviews the user input. A review that fails on transport while the device is
 * offline waits for the network and reviews the same input again, like an
 * output review does. After such a reconnect a few transport failures are
 * retried with backoff before the review gives up; returns whether the input
 * was rejected.
 */
export async function reviewInputText(
  input: LocalRuntimeTurnRunnerInput,
  reviewText: string,
  deps: InputReviewDeps,
  ...[observe, observeNetworkFailure, observeSlowReview]: InputReviewObservers
): Promise<boolean> {
  const retryNetworkFailure = createNetworkFailureRetry(
    deps.offlineWait,
    input.signal,
    deps.retryDelay,
  );
  for (;;) {
    if (input.signal?.aborted) return false;
    const startMs = Date.now();
    const startPerfMs = performance.now();
    const result = await reviewInputOnce(deps.reviewContent, reviewText, input.signal);
    if (input.signal?.aborted) return false;
    const verdict = classifyInputReview(result, input.contentReviewRequired === true);
    // 慢送审只算这一次审核本身，不含下面的离线等待与系统休眠时间。
    const elapsedMs = measureReviewElapsedMs(startMs, startPerfMs);
    const retryableFailure =
      verdict.variant === 'network' &&
      result?.errorKind !== 'auth_error' &&
      result?.retryable !== false;
    if (retryableFailure) {
      const retry = await retryNetworkFailure();
      if (input.signal?.aborted) return false;
      if (retry) continue;
    }
    const slow = observeReviewElapsed(elapsedMs, observeSlowReview);
    if (verdict.variant === 'network') observeNetworkFailure(slow);
    observe(verdict.rejected, verdict.variant, result?.errorKind === 'api_error', result);
    reportInputReviewResolution(input, verdict.blocks);
    return verdict.rejected;
  }
}

export function reportInputReviewResolution(
  input: LocalRuntimeTurnRunnerInput,
  rejected: boolean,
): void {
  if (input.deferInputReviewResolution !== true) {
    input.onInputReviewResolved?.(rejected);
  }
}

/**
 * Decides whether a transiently failed review runs again: always after waiting
 * out an offline period, and a bounded number of exponential-backoff retries
 * even when no offline wait is configured (CLI/ACP).
 */
function createNetworkFailureRetry(
  offlineWait: ReviewOfflineWait | undefined,
  signal?: AbortSignal,
  retryDelay?: InputReviewDeps['retryDelay'],
): () => Promise<boolean> {
  let retries = 0;
  return async () => {
    if (signal?.aborted) return false;
    if (offlineWait && (await offlineWait.untilOnline())) return true;
    if (signal?.aborted || retries >= RECOVERED_REVIEW_MAX_RETRIES) return false;
    const delayMs = safetyBackoffDelayMs(retries, {
      baseDelayMs: RECOVERED_REVIEW_RETRY_BASE_MS,
      maxDelayMs: RECOVERED_REVIEW_RETRY_MAX_DELAY_MS,
      jitterRatio: RECOVERED_REVIEW_RETRY_JITTER_RATIO,
    });
    retries += 1;
    if (retryDelay) {
      const outcome = await retryDelay(delayMs, signal);
      return outcome !== false && signal?.aborted !== true;
    }
    return waitSafetyRetryDelay(delayMs, signal);
  };
}

/** One input review; undefined when it threw, which counts as a transport failure. */
async function reviewInputOnce(
  reviewContent: ContentSafetyReviewPort,
  text: string,
  signal?: AbortSignal,
): Promise<SafetyCheckResult | undefined> {
  try {
    const result = signal
      ? await reviewContent(text, 300, signal)
      : await reviewContent(text, 300);
    return normalizeInputReviewResult(result);
  } catch {
    return undefined;
  }
}

function normalizeInputReviewResult(result: SafetyCheckResult): SafetyCheckResult {
  // Input guides without text pass without interrupting the active attempt.
  return result.action === 'guide' && !result.guide_prompt?.trim()
    ? { pass: true, action: 'allow' }
    : result;
}

/** 审核返回（或抛错）时看耗时：等了 15 秒以上先通知慢送审，再把是否慢交给调用方。 */
function observeReviewElapsed(elapsedMs: number, observeSlowReview: () => void): boolean {
  const slow = elapsedMs >= SAFETY_REVIEW_SLOW_READ_MS;
  if (slow) observeSlowReview();
  return slow;
}

function classifyInputReview(
  result: SafetyCheckResult | undefined,
  authVariantEnabled: boolean,
): { readonly rejected: boolean; readonly blocks: boolean; readonly variant: InputReviewVariant } {
  if (!result) return { rejected: true, blocks: true, variant: 'network' };
  const rejected = reviewBlocksInput(result);
  return {
    rejected,
    blocks: reviewBlocks(result),
    variant: inputReviewVariant(rejected, result.errorKind, authVariantEnabled),
  };
}

function inputReviewVariant(
  rejected: boolean,
  errorKind: 'rejected' | 'api_error' | 'local_error' | 'auth_error' | undefined,
  authVariantEnabled: boolean,
): InputReviewVariant {
  if (!rejected) return undefined;
  if (errorKind === 'auth_error') return authVariantEnabled ? 'auth' : 'network';
  return errorKind === 'local_error' ? 'network' : 'content';
}
