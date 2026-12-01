import type { StreamFn } from '@earendil-works/pi-agent-core';
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  ProviderResponse,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import {
  isLLMDeterministicRequestRejection,
  isLLMProviderRefusalStopReason,
  isLLMProviderSafetyStopReason,
  normalizeLLMError,
  toLLMMetricErrorKind,
  toLLMProtocolClassification,
  toLLMRetryDecision,
  type LLMMetricErrorKind,
  type LLMRetryReason,
  type NormalizedLLMError,
} from '@mavis/shared/llm-error-classifier';

import {
  formatReplyLoopMessage,
  LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE,
  readStreamFailureCode,
  ReplyLoopGuard,
  withStreamFailureDiagnostic,
  type LLMStreamFailureCode,
  type ReplyLoopHit,
} from './reply-loop-guard.js';
import { RetryBudget } from './retry-budget.js';
import {
  RESUME_DRIFT_MS,
  type LLMNetworkRecovery,
} from './network-recovery.js';

export {
  LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE,
  readStreamFailureCode,
  ReplyLoopGuard,
  type LLMStreamFailureCode,
  type ReplyLoopHit,
};

function isByokProvider(provider: string): boolean {
  return provider === 'minimax_api' || provider.startsWith('custom_provider:');
}

export type LLMCallScope = 'agent' | 'compaction' | 'title' | 'advisor';
export type LLMRetryStatus = 'waiting' | 'recovered' | 'exhausted' | 'cancelled';
export type LLMCallOutcome = 'success' | 'error' | 'abort';
export type LLMCallErrorKind = LLMMetricErrorKind | 'none';

/** Symbol-keyed identity shared by physical attempts of one logical call. */
export const LLM_RETRY_CALL_IDENTITY: unique symbol = Symbol('mavis.llmRetryCallIdentity');

/** Symbol-keyed observer for every physical provider request in a logical call. */
export const LLM_RETRY_REQUEST_SETTLED_OBSERVER: unique symbol = Symbol(
  'mavis.llmRetryRequestSettledObserver',
);

export interface LLMRetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  maxRetryElapsedMs: number;
}

export const DEFAULT_LLM_RETRY_POLICY: Readonly<LLMRetryPolicy> = {
  maxRetries: 100,
  baseDelayMs: 5_000,
  maxDelayMs: 30_000,
  // 100 retries at the 30s backoff cap sum to ~48 min, so the elapsed
  // deadline must exceed that or the loop stops retrying long before
  // maxRetries is reached.
  maxRetryElapsedMs: 3_600_000,
};

/** A third empty reply is accepted as the model's answer. */
export const DEFAULT_EMPTY_RESPONSE_RETRIES = 2;

export interface LLMReplyGuardPolicy {
  emptyRetries: number;
  holdReasoning: boolean;
  holdReasoningMaxMs: number;
  holdReasoningMaxEvents: number;
  holdReasoningMaxChars: number;
  loopGuard: boolean;
  loopRetries: number;
}

export const DEFAULT_LLM_REPLY_GUARD_POLICY: Readonly<LLMReplyGuardPolicy> = {
  emptyRetries: DEFAULT_EMPTY_RESPONSE_RETRIES,
  holdReasoning: false,
  holdReasoningMaxMs: 4 * 60_000,
  holdReasoningMaxEvents: 20_000,
  holdReasoningMaxChars: 1 << 20,
  loopGuard: true,
  loopRetries: 1,
};

const REASONING_HOLD_DEADLINE_MARGIN_MS = 1_000;

const EMPTY_RESPONSE_DETAIL =
  'LLM provider returned an empty response: the reply ended without text or a tool call';

/** APIs whose providers report usage even when the reply is only hidden reasoning. */
const USAGE_EXEMPT_APIS = new Set([
  'anthropic-messages',
  'openai-responses',
  'openai-codex-responses',
]);

export interface LLMRetryError {
  reason: LLMMetricErrorKind;
  code?: number;
  message: string;
  providerId?: string;
}

export interface LLMRetryEvent {
  sessionId: string;
  turnId: string;
  callId: string;
  scope: LLMCallScope;
  status: LLMRetryStatus;
  /** Number of retries already used or about to start; the initial request is zero. */
  retryAttempt: number;
  maxRetries: number;
  /** One-based physical provider request ordinal. */
  requestAttempt: number;
  delayMs?: number;
  nextRetryAtMs?: number;
  waitingFor?: 'network';
  error?: LLMRetryError;
}

/** Raw provider token buckets from the final attempt of a successful call. */
export interface LLMCallUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface LLMRequestSettledEvent {
  /** One-based physical provider request ordinal within the logical call. */
  requestAttempt: number;
  outcome: LLMCallOutcome;
  /** Known provider buckets, with invalid or missing buckets normalised to zero. */
  usage?: LLMCallUsage;
  /** False when the provider did not report all four valid buckets. */
  usageComplete: boolean;
}

export type LLMRequestSettledObserver = (event: LLMRequestSettledEvent) => void;

export interface LLMExpectedToolIdentity {
  readonly toolCallId: string;
  readonly toolName: string;
}

export interface LLMCallSettledEvent {
  sessionId: string;
  turnId: string;
  callId: string;
  scope: LLMCallScope;
  provider: string;
  model: string;
  final: {
    outcome: LLMCallOutcome;
    errorKind: LLMCallErrorKind;
  };
  /** True once the framework schedules the first retry, even if the user cancels its backoff. */
  retryTriggered: boolean;
  retryReason?: LLMRetryReason;
  /** Physical provider requests actually started for this logical call. */
  requestAttempts: number;
  /** Normalized tool identities from a successful final response; arguments are never exposed. */
  expectedTools?: readonly LLMExpectedToolIdentity[];
  /**
   * Raw provider token buckets for a successful call. Absent when the call did
   * not settle with a provider response, so consumers never report synthesised
   * usage for a failed or cancelled call.
   */
  usage?: LLMCallUsage;
}

export interface LLMCallLifecycleFailureInput {
  readonly thrown?: unknown;
  readonly final?: AssistantMessage;
  readonly response?: ProviderResponse;
  readonly providerError?: unknown;
}

export interface LLMCallLifecycleDecision {
  readonly kind: 'retry' | 'terminal' | 'recover';
  readonly errorKind: LLMMetricErrorKind;
  readonly retryReason?: LLMRetryReason;
  readonly retryAfterMs?: number;
}

export interface LLMCallLease {
  readonly signal: AbortSignal;
  wrapAttempt(inner: StreamFn): StreamFn;
  classifyFailure?(
    failure: LLMCallLifecycleFailureInput,
  ): LLMCallLifecycleDecision | Promise<LLMCallLifecycleDecision | undefined> | undefined;
  recover?(input: { signal: AbortSignal; deadlineAt: number }): Promise<void>;
  close(): Promise<void> | void;
}

export interface LLMCallLifecycle {
  open(input: {
    identity: object;
    callId: string;
    sessionId: string;
    turnId: string;
    scope: LLMCallScope;
    signal: AbortSignal;
    deadlineAt: number;
  }): Promise<LLMCallLease>;
}

export interface LLMRetryOptions {
  sessionId: string;
  turnId: string;
  scope: LLMCallScope;
  policy?: Partial<LLMRetryPolicy>;
  lifecycle?: LLMCallLifecycle;
  observer?: (event: LLMRetryEvent) => void | Promise<void>;
  /** Final logical outcome observer. It is isolated from provider-call behavior. */
  onCallSettled?: (event: LLMCallSettledEvent) => void | Promise<void>;
  generateCallId?: () => string;
  nowMs?: () => number;
  random?: () => number;
  sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
  /** Product-owned subscription quota probe. Undefined means this provider is not managed. */
  subscriptionQuota?: (input: { provider: string; modelId: string; signal?: AbortSignal }) => Promise<{ resetAtMs?: number } | undefined>;
  /** Product-owned offline connectivity probe and sleep/resume wake detector. */
  networkRecovery?: LLMNetworkRecovery;
  /**
   * В1 (opus-decisions-20261101) context-overflow recovery. A transport
   * retry inside {@link withLLMRetry} re-sends the SAME provider context —
   * an overflowed request would fail identically — so the ONE compact-and-
   * retry lives ABOVE the request: after the agent run settles with an
   * overflow-failed response, the runner rejects the failed response out of
   * the transcript and hands `recover` the SINGLE continuation whose request
   * recompiles the context (`convertToLlm` → the cut window). The host
   * implementation composes `runWithOverflowRecovery` (`@mavis/context-
   * compaction`): compact → replaceMessages → one retry → the omission of
   * the failed attempt recorded on the second failure. Absent → the failure
   * stands (the pre-В1 behavior, never regressed).
   */
  contextOverflowRecovery?: LLMContextOverflowRecovery;
  /**
   * How many times a reply that ended without text or a tool call is asked
   * for again. Each re-ask uses the same retry accounting as a transport
   * retry. Defaults to {@link DEFAULT_EMPTY_RESPONSE_RETRIES}; 0 turns it off.
   */
  emptyResponseRetries?: number;
  /**
   * Policy for empty-response re-asks, reasoning hold, and reply-loop detection.
   * Defaults to {@link DEFAULT_LLM_REPLY_GUARD_POLICY}.
   */
  replyGuard?: Partial<LLMReplyGuardPolicy>;
}

/**
 * Host-provided recovery of ONE context-overflow request failure. `agent-
 * core` owns only the retry re-entry (the continuation) and the failed
 * response's transcript rejection; the compaction and the omission are the
 * host's (it owns the canonical history, the unified compaction seam and
 * the wire pipeline reseed).
 */
export interface LLMContextOverflowRecovery {
  /**
   * Classifies a failed run (the assistant `errorMessage` text) as a context
   * overflow. Required — agent-core deliberately imports no provider-error
   * heuristics; the host pins `isContextOverflowError`.
   */
  isOverflowError: (error: unknown) => boolean;
  /**
   * Runs the recovery around the ONE continuation `retry` (the runner's
   * `agent.continue()`): at most one compaction, exactly one retry, and the
   * failed attempt's omission recorded when the retry fails terminally.
   * `failed.error` is the ALREADY-OBSERVED failure of the original request —
   * the recovery's attempt sequence starts from that verdict (the original
   * request must not be re-sent), so the compaction precedes the single
   * continuation. Resolves on success; rethrows the terminal failure (the
   * run outcome is then computed from the post-recovery agent state).
   */
  recover: (retry: () => Promise<void>, failed: LLMFailedOverflowAttempt) => Promise<void>;
}

/** The observed failure of the request the recovery starts from. */
export interface LLMFailedOverflowAttempt {
  readonly error: unknown;
}

interface StreamFailureHandover {
  readonly kind: 'llm_empty_response' | 'llm_reply_loop';
  readonly retry: boolean;
  readonly handover: () => AssistantMessageEventStream;
}

interface RetryFailure {
  normalized: NormalizedLLMError;
  error: LLMRetryError;
  stream?: AssistantMessageEventStream;
  iterator?: AsyncIterator<AssistantMessageEvent>;
  buffered: AssistantMessageEvent[];
  thrown?: unknown;
  final?: AssistantMessage;
  response?: ProviderResponse;
  providerError?: unknown;
  retryAfterMs?: number;
  /** Floor for the backoff taken from a "cooling down ... retry after N s" message. */
  cooldownMs?: number;
  /** Stream-level failure detected by the empty-response or reply-loop guard. */
  streamFailure?: StreamFailureHandover;
}

interface RetryableFailure extends RetryFailure {
  retryReason: LLMRetryReason;
}

interface RetryCallState {
  retryTriggered: boolean;
  retryReason?: LLMRetryReason;
  requestAttempts: number;
}

interface CallSettlementContext {
  input: LLMRetryOptions;
  model: Parameters<StreamFn>[0];
  callId: string;
  state: RetryCallState;
  signal: AbortSignal | undefined;
}

type PreflightResult =
  | { kind: 'committed'; stream: AssistantMessageEventStream }
  | { kind: 'terminal'; failure: RetryFailure }
  | { kind: 'failure'; failure: RetryableFailure };

const PUBLIC_ERROR_MESSAGES: Record<LLMMetricErrorKind, string> = {
  abort: 'LLM request was cancelled',
  timeout: 'LLM request timed out',
  rate_limited: 'LLM provider rate limited the request',
  tpm_rate_limited: 'LLM provider token rate limit reached',
  usage_limit: 'LLM usage limit reached',
  credits_exhausted: 'LLM credits exhausted',
  auth: 'LLM provider authentication failed',
  bad_request: 'LLM provider rejected the request',
  not_found: 'LLM provider resource not found',
  content_filter: 'LLM provider blocked the response',
  server_error: 'LLM provider request failed',
  overloaded: 'LLM provider is overloaded',
  network: 'LLM network connection failed',
  empty_response: 'LLM provider returned an empty response',
  reply_loop: 'LLM request failed',
  unknown: 'LLM request failed',
  length: 'LLM response reached the length limit',
};

/** Add framework-owned transport retry to a provider StreamFn. Hosts opt in explicitly. */
export function withLLMRetry(inner: StreamFn, input: LLMRetryOptions): StreamFn {
  const policy = resolvePolicy(input.policy);
  const replyGuard = resolveReplyGuardPolicy(input);
  const nowMs = input.nowMs ?? Date.now;
  const random = input.random ?? Math.random;
  const sleep = input.sleep ?? abortableSleep;

  const runLoop = async (
    attemptInner: StreamFn,
    model: Parameters<StreamFn>[0],
    context: Parameters<StreamFn>[1],
    options: Parameters<StreamFn>[2],
    callId: string,
    callIdentity: object,
    callState: RetryCallState,
    lease: LLMCallLease | undefined,
    deadlineAt: number | undefined,
    deadlineBudgetMs: number | undefined,
  ): Promise<AssistantMessageEventStream> => {
    // One budget for every automatic retry of this call (see retry-budget.ts).
    const budget = new RetryBudget<'empty_response' | 'reply_loop'>(policy, {
      empty_response: replyGuard.emptyRetries,
      reply_loop: replyGuard.loopRetries,
    });
    let activeDeadlineAt = deadlineAt;
    const restartRetryWindow = (): void => {
      budget.restartWindow();
      if (activeDeadlineAt !== undefined && deadlineBudgetMs !== undefined) {
        activeDeadlineAt = nowMs() + deadlineBudgetMs;
      }
    };
    let requestAttempt = 1;
    let lastFailure: RetryableFailure | undefined;
    let offlineStartedAtMs: number | undefined;
    let offlineAttempt = 0;
    const resumeFlag = createResumeFlag(input.networkRecovery);

    try {
    while (true) {
      if (options?.signal?.aborted) {
        const error = abortError(options.signal);
        notifyCallSettled(
          { input, model, callId, state: callState, signal: options.signal },
          error,
        );
        throw error;
      }
      const preflight = await preflightAttempt(
        attemptInner,
        model,
        context,
        options,
        nowMs,
        callIdentity,
        isByokProvider(model.provider),
        requestAttempt,
        requestSettledObserver(options),
        {
          policy: replyGuard,
          emptyRetry: budget.hasRetriesLeft('empty_response'),
          loopRetry: budget.hasRetriesLeft('reply_loop'),
          ...(activeDeadlineAt !== undefined ? { deadlineAt: activeDeadlineAt } : {}),
        },
      );
      callState.requestAttempts = requestAttempt;
      if (preflight.kind === 'committed') {
        input.networkRecovery?.markReachable(model.baseUrl);
        if (requestAttempt > 1) {
          await notify(input.observer, {
            sessionId: input.sessionId,
            turnId: input.turnId,
            callId,
            scope: input.scope,
            status: 'recovered',
            retryAttempt: requestAttempt - 1,
            maxRetries: policy.maxRetries,
            requestAttempt,
          });
        }
        return observeCallSettlement(preflight.stream, {
          input,
          model,
          callId,
          state: callState,
          signal: options?.signal,
        });
      }

      let effectiveKind: 'failure' | 'terminal' = preflight.kind;
      let failure: RetryFailure = preflight.failure;
      let retryReason: LLMRetryReason | undefined =
        preflight.kind === 'failure' ? preflight.failure.retryReason : undefined;
      let retryAfterMs = preflight.failure.retryAfterMs;
      let cooldownMs = preflight.failure.cooldownMs;
      let lifecycleDecision: LLMCallLifecycleDecision | undefined;

      if (lease?.classifyFailure && !failure.streamFailure) {
        lifecycleDecision = await lease.classifyFailure({
          ...(failure.thrown !== undefined ? { thrown: failure.thrown } : {}),
          ...(failure.final !== undefined ? { final: failure.final } : {}),
          ...(failure.response !== undefined ? { response: failure.response } : {}),
          ...(failure.providerError !== undefined ? { providerError: failure.providerError } : {}),
        });
        if (lifecycleDecision) {
          failure = {
            ...failure,
            error: publicRetryError(failure.normalized, lifecycleDecision.errorKind),
          };
          if (
            lifecycleDecision.kind === 'terminal' ||
            (lifecycleDecision.kind === 'recover' && !lease.recover)
          ) {
            effectiveKind = 'terminal';
          } else {
            effectiveKind = 'failure';
            retryReason = lifecycleDecision.retryReason ?? retryReason ?? 'network';
            if (lifecycleDecision.retryAfterMs !== undefined) {
              retryAfterMs = lifecycleDecision.retryAfterMs;
              cooldownMs = undefined;
            }
          }
        }
      }

      // A subscription reset is not a network retry: preserve the exact
      // uncommitted request and do not consume the short transport retry budget.
      if (
        !lifecycleDecision &&
        failure.error.reason === 'usage_limit' &&
        input.scope !== 'title' &&
        input.subscriptionQuota
      ) {
        let quota: { resetAtMs?: number } | undefined;
        try { quota = await input.subscriptionQuota({ provider: model.provider, modelId: model.id, signal: options?.signal }); }
        catch (error) {
          if (options?.signal?.aborted) {
            discardAttempt(failure);
            await notify(input.observer, { sessionId: input.sessionId, turnId: input.turnId, callId,
              scope: input.scope, status: 'cancelled', retryAttempt: requestAttempt - 1,
              maxRetries: policy.maxRetries, requestAttempt, error: failure.error });
            notifyCallSettled({ input, model, callId, state: callState, signal: options.signal }, error);
            throw error;
          }
          // A temporary probe outage must not lose an already waiting turn.
          quota = {};
        }
        if (quota) {
          discardAttempt(failure);
          const waitStarted = nowMs();
          const reset = quota.resetAtMs;
          const delayMs = typeof reset === 'number' && Number.isFinite(reset) && reset > waitStarted
            ? Math.min(8 * 24 * 60 * 60_000, reset - waitStarted + 2_000) : 5 * 60_000;
          callState.retryTriggered = true;
          const waiting: LLMRetryEvent = { sessionId: input.sessionId, turnId: input.turnId, callId,
            scope: input.scope, status: 'waiting', retryAttempt: requestAttempt,
            maxRetries: policy.maxRetries, requestAttempt: requestAttempt + 1,
            delayMs, nextRetryAtMs: waitStarted + delayMs, error: failure.error };
          await notify(input.observer, waiting);
          try { await sleep(delayMs, options?.signal); }
          catch (error) {
            await notify(input.observer, { ...waiting, status: 'cancelled' });
            notifyCallSettled({ input, model, callId, state: callState, signal: options?.signal }, error);
            throw error;
          }
          restartRetryWindow();
          offlineStartedAtMs = undefined;
          offlineAttempt = 0;
          requestAttempt += 1;
          continue;
        }
      }
      if (effectiveKind === 'terminal') {
        if (requestAttempt > 1) {
          const cancelled = options?.signal?.aborted || isAbortFailure(failure);
          await notify(input.observer, {
            sessionId: input.sessionId,
            turnId: input.turnId,
            callId,
            scope: input.scope,
            status: cancelled ? 'cancelled' : 'exhausted',
            retryAttempt: requestAttempt - 1,
            maxRetries: policy.maxRetries,
            requestAttempt,
            // The terminal attempt may differ from the transient failure that
            // caused the retry (for example 529 followed by quota exhaustion).
            // Expose the actual final error so downstream code/message handling
            // never reports the stale previous attempt.
            error: failure.error,
          });
        }
        return observeTerminalFailure(failure, {
          input,
          model,
          callId,
          state: callState,
          signal: options?.signal,
        });
      }

      lastFailure = {
        ...failure,
        retryReason: retryReason ?? 'network',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(cooldownMs !== undefined ? { cooldownMs } : {}),
      };
      const failureAtMs = nowMs();
      const networkRecovery = input.networkRecovery;
      if (
        networkRecovery &&
        !lastFailure.streamFailure &&
        !isAbortFailure(lastFailure) &&
        (await isOfflineFailure(
          networkRecovery,
          model.baseUrl,
          lastFailure.retryReason,
          options?.signal,
        ))
      ) {
        offlineStartedAtMs ??= failureAtMs;
        if (failureAtMs - offlineStartedAtMs > networkRecovery.maxOfflineWaitMs) {
          await notify(input.observer, {
            sessionId: input.sessionId,
            turnId: input.turnId,
            callId,
            scope: input.scope,
            status: 'exhausted',
            retryAttempt: budget.retriesUsed,
            maxRetries: policy.maxRetries,
            requestAttempt,
            error: lastFailure.error,
          });
          return observeTerminalFailure(lastFailure, {
            input,
            model,
            callId,
            state: callState,
            signal: options?.signal,
          });
        }
        restartRetryWindow();
        offlineAttempt += 1;
        callState.retryTriggered = true;
        callState.retryReason ??= lastFailure.retryReason;
        discardAttempt(lastFailure);
        if (options?.signal?.aborted) {
          const error = abortError(options.signal);
          await notify(input.observer, {
            sessionId: input.sessionId,
            turnId: input.turnId,
            callId,
            scope: input.scope,
            status: 'cancelled',
            retryAttempt: 0,
            maxRetries: policy.maxRetries,
            requestAttempt: requestAttempt + 1,
            error: lastFailure.error,
          });
          notifyCallSettled(
            { input, model, callId, state: callState, signal: options.signal },
            error,
          );
          throw error;
        }
        const offlineDelayMs = retryDelayMs(
          undefined,
          offlineAttempt,
          offlinePolicy(policy),
          random,
        );
        await notify(input.observer, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          callId,
          scope: input.scope,
          status: 'waiting',
          retryAttempt: 0,
          maxRetries: policy.maxRetries,
          requestAttempt: requestAttempt + 1,
          delayMs: offlineDelayMs,
          nextRetryAtMs: nowMs() + offlineDelayMs,
          waitingFor: 'network',
          error: lastFailure.error,
        });
        const sleepStart = nowMs();
        let wokeByResume = false;
        try {
          wokeByResume =
            (await sleepWithNetworkWake(sleep, offlineDelayMs, options?.signal, networkRecovery)) ||
            sleptTooLong(sleepStart, nowMs(), offlineDelayMs);
        } catch (error) {
          await notify(input.observer, {
            sessionId: input.sessionId,
            turnId: input.turnId,
            callId,
            scope: input.scope,
            status: 'cancelled',
            retryAttempt: 0,
            maxRetries: policy.maxRetries,
            requestAttempt: requestAttempt + 1,
            error: lastFailure.error,
          });
          notifyCallSettled(
            { input, model, callId, state: callState, signal: options?.signal },
            error,
          );
          throw error;
        }
        if (wokeByResume) {
          offlineStartedAtMs = undefined;
          offlineAttempt = 0;
        }
        requestAttempt += 1;
        continue;
      }

      offlineStartedAtMs = undefined;
      offlineAttempt = 0;
      if (resumeFlag.take()) {
        restartRetryWindow();
      }
      resumeFlag.arm();

      const delayMs = Math.max(
        retryDelayMs(lastFailure.retryAfterMs, budget.nextRetry, policy, random),
        lastFailure.cooldownMs ?? 0,
      );
      const retryKind =
        lastFailure.streamFailure?.kind === 'llm_empty_response'
          ? ('empty_response' as const)
          : lastFailure.streamFailure?.kind === 'llm_reply_loop'
            ? ('reply_loop' as const)
            : undefined;
      const granted = budget.tryConsume({
        failedAtMs: failureAtMs,
        delayMs,
        ...(retryKind ? { kind: retryKind } : {}),
      });
      if (!granted) {
        if (lastFailure.streamFailure?.kind === 'llm_empty_response') {
          // Out of budget: an empty reply is still a reply, not an error.
          if (requestAttempt > 1) {
            await notify(input.observer, {
              sessionId: input.sessionId,
              turnId: input.turnId,
              callId,
              scope: input.scope,
              status: 'recovered',
              retryAttempt: requestAttempt - 1,
              maxRetries: policy.maxRetries,
              requestAttempt,
            });
          }
          return observeTerminalFailure(lastFailure, {
            input,
            model,
            callId,
            state: callState,
            signal: options?.signal,
          });
        }
        await notify(input.observer, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          callId,
          scope: input.scope,
          status: 'exhausted',
          retryAttempt: requestAttempt - 1,
          maxRetries: policy.maxRetries,
          requestAttempt,
          error: lastFailure.error,
        });
        return observeTerminalFailure(lastFailure, {
          input,
          model,
          callId,
          state: callState,
          signal: options?.signal,
        });
      }

      callState.retryTriggered = true;
      callState.retryReason ??= lastFailure.retryReason;
      discardAttempt(lastFailure);
      if (lifecycleDecision?.kind === 'recover' && lease?.recover) {
        try {
          await lease.recover({
            signal: lease.signal,
            deadlineAt: activeDeadlineAt ?? failureAtMs + policy.maxRetryElapsedMs,
          });
        } catch (error) {
          notifyCallSettled(
            { input, model, callId, state: callState, signal: options?.signal },
            error,
          );
          throw error;
        }
      }
      await notify(input.observer, {
        sessionId: input.sessionId,
        turnId: input.turnId,
        callId,
        scope: input.scope,
        status: 'waiting',
        retryAttempt: budget.retriesUsed,
        maxRetries: policy.maxRetries,
        requestAttempt: requestAttempt + 1,
        delayMs,
        nextRetryAtMs: failureAtMs + delayMs,
        error: lastFailure.error,
      });
      const sleepStart = nowMs();
      try {
        await sleep(delayMs, options?.signal);
      } catch (error) {
        await notify(input.observer, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          callId,
          scope: input.scope,
          status: 'cancelled',
          retryAttempt: budget.retriesUsed,
          maxRetries: policy.maxRetries,
          requestAttempt: requestAttempt + 1,
          error: lastFailure.error,
        });
        notifyCallSettled(
          { input, model, callId, state: callState, signal: options?.signal },
          error,
        );
        throw error;
      }
      if (sleptTooLong(sleepStart, nowMs(), delayMs)) {
        resumeFlag.mark();
      }
      requestAttempt += 1;
    }
    } finally {
      resumeFlag.dispose();
    }
  };

  return (async (model, context, options) => {
    const callId = input.generateCallId?.() ?? defaultCallId();
    const callIdentity = {};
    const callState: RetryCallState = { retryTriggered: false, requestAttempts: 0 };
    if (!input.lifecycle) {
      return runLoop(
        inner,
        model,
        context,
        options,
        callId,
        callIdentity,
        callState,
        undefined,
        undefined,
        undefined,
      );
    }
    const callerSignal = options?.signal ?? new AbortController().signal;
    if (callerSignal.aborted) {
      const error = abortError(callerSignal);
      notifyCallSettled({ input, model, callId, state: callState, signal: callerSignal }, error);
      throw error;
    }
    const rawTimeoutMs = (options as { timeoutMs?: unknown } | undefined)?.timeoutMs;
    const timeoutMs =
      typeof rawTimeoutMs === 'number' && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
        ? rawTimeoutMs
        : Number.POSITIVE_INFINITY;
    const deadlineBudgetMs = Math.floor(Math.min(policy.maxRetryElapsedMs, timeoutMs));
    const deadlineAt = nowMs() + deadlineBudgetMs;
    let lease: LLMCallLease;
    try {
      lease = await input.lifecycle.open({
        identity: callIdentity,
        callId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        scope: input.scope,
        signal: callerSignal,
        deadlineAt,
      });
    } catch (error) {
      notifyCallSettled({ input, model, callId, state: callState, signal: callerSignal }, error);
      throw error;
    }
    let closePromise: Promise<void> | undefined;
    const closeOnce = (): Promise<void> => {
      closePromise ??= Promise.resolve()
        .then(() => lease.close())
        .catch(() => undefined);
      return closePromise;
    };
    try {
      if (callerSignal.aborted) {
        const error = abortError(callerSignal);
        notifyCallSettled({ input, model, callId, state: callState, signal: callerSignal }, error);
        throw error;
      }
      const attemptInner = lease.wrapAttempt(inner);
      const attemptOptions: Parameters<StreamFn>[2] = { ...(options ?? {}), signal: lease.signal };
      const stream = await runLoop(
        attemptInner,
        model,
        context,
        attemptOptions,
        callId,
        callIdentity,
        callState,
        lease,
        deadlineAt,
        deadlineBudgetMs,
      );
      return closeLeaseOnSettlement(stream, lease.signal, closeOnce);
    } catch (error) {
      await closeOnce();
      throw error;
    }
  }) as StreamFn;
}

function closeLeaseOnSettlement(
  source: AssistantMessageEventStream,
  signal: AbortSignal,
  closeOnce: () => Promise<void>,
): AssistantMessageEventStream {
  const onAbort = (): void => {
    void closeOnce();
  };
  const finish = (): Promise<void> => {
    signal.removeEventListener('abort', onAbort);
    return closeOnce();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();

  const result = Promise.resolve()
    .then(() => source.result())
    .then(
      async (final) => {
        await finish();
        return final;
      },
      async (error) => {
        await finish();
        throw error;
      },
    );
  void result.catch(() => undefined);

  return {
    [Symbol.asyncIterator]() {
      let inner: AsyncIterator<AssistantMessageEvent>;
      try {
        inner = source[Symbol.asyncIterator]();
      } catch (error) {
        void finish();
        throw error;
      }
      const iterator: AsyncIterator<AssistantMessageEvent> = {
        async next(...args) {
          try {
            const next = await inner.next(...args);
            if (next.done || next.value.type === 'done' || next.value.type === 'error') {
              await finish();
            }
            return next;
          } catch (error) {
            await finish();
            throw error;
          }
        },
        async return() {
          try {
            return (await inner.return?.()) ?? { done: true, value: undefined };
          } finally {
            await finish();
          }
        },
        async throw(error?: unknown) {
          try {
            if (inner.throw) return await inner.throw(error);
            throw error;
          } finally {
            await finish();
          }
        },
      };
      return iterator;
    },
    result: () => result,
  } as unknown as AssistantMessageEventStream;
}

interface PreflightReplyGuard {
  readonly policy: LLMReplyGuardPolicy;
  readonly emptyRetry: boolean;
  readonly loopRetry: boolean;
  readonly deadlineAt?: number;
}

const REASONING_HOLD_EXPIRED = Symbol('llm-reasoning-hold-expired');

class ReasoningHold {
  private startedAt: number | undefined;
  private chars = 0;

  constructor(
    private readonly policy: LLMReplyGuardPolicy,
    private readonly deadlineAt: number | undefined,
    private readonly nowMs: () => number,
  ) {}

  get active(): boolean {
    return this.startedAt !== undefined;
  }

  note(event: AssistantMessageEvent): void {
    this.startedAt ??= this.nowMs();
    if (event.type === 'thinking_delta') {
      this.chars += event.delta.length;
    }
  }

  over(bufferedEvents: number): boolean {
    return (
      bufferedEvents >= this.policy.holdReasoningMaxEvents ||
      this.chars >= this.policy.holdReasoningMaxChars ||
      this.nowMs() >= this.releaseAt()
    );
  }

  async race<T>(pending: Promise<T>): Promise<T | typeof REASONING_HOLD_EXPIRED> {
    const remainingMs = this.releaseAt() - this.nowMs();
    if (remainingMs <= 0) return REASONING_HOLD_EXPIRED;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<typeof REASONING_HOLD_EXPIRED>((resolve) => {
      timer = setTimeout(() => resolve(REASONING_HOLD_EXPIRED), remainingMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([pending, expired]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private releaseAt(): number {
    const holdDeadline = (this.startedAt ?? this.nowMs()) + this.policy.holdReasoningMaxMs;
    return this.deadlineAt === undefined
      ? holdDeadline
      : Math.min(holdDeadline, this.deadlineAt - REASONING_HOLD_DEADLINE_MARGIN_MS);
  }
}

async function preflightAttempt(
  inner: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  nowMs: () => number,
  callIdentity: object,
  retryAllErrors: boolean,
  requestAttempt: number,
  onRequestSettled: LLMRequestSettledObserver | undefined,
  guard: PreflightReplyGuard,
): Promise<PreflightResult> {
  let response: ProviderResponse | undefined;
  let providerError: unknown;
  const callerOnResponse = options?.onResponse;
  const callerOnProviderError = options?.onProviderError;
  const loopAbortController = guard.policy.loopGuard ? new AbortController() : undefined;
  const attemptOptions: SimpleStreamOptions = {
    ...(options ?? {}),
    ...(loopAbortController
      ? {
          signal: options?.signal
            ? AbortSignal.any([options.signal, loopAbortController.signal])
            : loopAbortController.signal,
        }
      : {}),
    maxRetries: 0,
    onResponse: async (value, responseModel) => {
      response = value;
      await callerOnResponse?.(value, responseModel);
    },
    // Observation seam for a raw provider error, which can carry rate-limit
    // headers that the response callback never saw before the adapter formats
    // output.errorMessage.
    onProviderError: (error, errorModel) => {
      providerError = error;
      try {
        callerOnProviderError?.(error, errorModel);
      } catch {
        // A caller's observer must not change retry behavior.
      }
    },
  };
  Object.defineProperty(attemptOptions, LLM_RETRY_CALL_IDENTITY, {
    value: callIdentity,
    // StreamFn composition uses object spread. Enumerable symbol keys survive
    // those wrappers while remaining invisible to JSON/provider payloads.
    enumerable: true,
  });
  let stream: AssistantMessageEventStream;
  try {
    stream = await inner(model, context, attemptOptions);
  } catch (thrown) {
    notifyRequestSettled(onRequestSettled, requestAttempt, undefined, thrown, options?.signal);
    return failureResult({ thrown, response, providerError, buffered: [], nowMs, retryAllErrors });
  }

  let iterator: AsyncIterator<AssistantMessageEvent>;
  try {
    iterator = stream[Symbol.asyncIterator]();
  } catch (thrown) {
    notifyRequestSettled(onRequestSettled, requestAttempt, undefined, thrown, options?.signal);
    return failureResult({ thrown, response, providerError, stream, buffered: [], nowMs, retryAllErrors });
  }

  const buffered: AssistantMessageEvent[] = [];
  const loopGuard = guard.policy.loopGuard ? new ReplyLoopGuard() : undefined;
  const hold = guard.policy.holdReasoning
    ? new ReasoningHold(guard.policy, guard.deadlineAt, nowMs)
    : undefined;
  let lastPartial: AssistantMessage | undefined;

  const stopProvider = (): void => {
    if (loopAbortController && !loopAbortController.signal.aborted) {
      loopAbortController.abort(createReplyLoopAbortError());
    }
    releaseIterator(iterator);
  };

  const buildLoopFinal = (hit: ReplyLoopHit): AssistantMessage =>
    withStreamFailureDiagnostic(
      cloneOrSynthesizePartial(lastPartial, model),
      'llm_reply_loop',
      formatReplyLoopMessage(hit),
      {
        channel: hit.reasoning ? 'reasoning' : 'text',
        window: hit.window,
        runOn: hit.runOn,
      },
    );

  const arm = (pending?: Promise<IteratorResult<AssistantMessageEvent>>): PreflightResult => ({
    kind: 'committed',
    stream: observeRequestSettlement(
      replayStream(stream, iterator, buffered, {
        ...(pending ? { pending } : {}),
        ...(loopGuard
          ? {
              guard: (event: AssistantMessageEvent) => {
                const partial = partialOf(event);
                if (partial) lastPartial = partial;
                const hit = loopGuard.feed(event);
                return hit ? buildLoopFinal(hit) : undefined;
              },
              stop: stopProvider,
            }
          : {}),
      }),
      requestAttempt,
      onRequestSettled,
      options?.signal,
    ),
  });

  const emptyFailure = (message: AssistantMessage): PreflightResult =>
    streamFailureResult({
      kind: 'llm_empty_response',
      final: withStreamFailureDiagnostic(message, 'llm_empty_response', EMPTY_RESPONSE_DETAIL),
      retry: true,
      handover: () => replayStream(stream, iterator, buffered),
      ...(response ? { response } : {}),
      stream,
      iterator,
      buffered,
    });

  for (;;) {
    let next: IteratorResult<AssistantMessageEvent>;
    try {
      const pendingNext = iterator.next();
      const raced = hold?.active ? await hold.race(pendingNext) : await pendingNext;
      if (raced === REASONING_HOLD_EXPIRED) {
        return arm(pendingNext);
      }
      next = raced;
    } catch (thrown) {
      notifyRequestSettled(onRequestSettled, requestAttempt, undefined, thrown, options?.signal);
      return failureResult({
        thrown,
        response,
        providerError,
        stream,
        iterator,
        buffered,
        nowMs,
        retryAllErrors,
      });
    }
    if (next.done) {
      try {
        const final = await stream.result();
        if (isFailureMessage(final)) {
          notifyRequestSettled(onRequestSettled, requestAttempt, final, undefined, options?.signal);
          return failureResult({
            final,
            response,
            providerError,
            stream,
            iterator,
            buffered,
            nowMs,
            retryAllErrors,
          });
        }
        notifyRequestSettled(onRequestSettled, requestAttempt, final, undefined, options?.signal);
        if (guard.emptyRetry && isEmptyResponse(final)) {
          return emptyFailure(final);
        }
        return { kind: 'committed', stream: replayStream(stream, iterator, buffered) };
      } catch (thrown) {
        notifyRequestSettled(onRequestSettled, requestAttempt, undefined, thrown, options?.signal);
        return failureResult({
          thrown,
          response,
          providerError,
          stream,
          iterator,
          buffered,
          nowMs,
          retryAllErrors,
        });
      }
    }

    const event = next.value;
    buffered.push(event);
    const partial = partialOf(event);
    if (partial) lastPartial = partial;
    if (event.type === 'error') {
      notifyRequestSettled(
        onRequestSettled,
        requestAttempt,
        event.error,
        undefined,
        options?.signal,
      );
      return failureResult({
        final: event.error,
        response,
        providerError,
        stream,
        iterator,
        buffered,
        nowMs,
        retryAllErrors,
      });
    }
    const loopHit = loopGuard?.feed(event);
    if (loopHit) {
      const final = buildLoopFinal(loopHit);
      stopProvider();
      notifyRequestSettled(onRequestSettled, requestAttempt, final, undefined, options?.signal);
      const retry = guard.loopRetry && loopHit.reasoning && !loopGuard!.spoke;
      return streamFailureResult({
        kind: 'llm_reply_loop',
        final,
        retry,
        handover: () => replayBufferedThenError(buffered, final),
        ...(response ? { response } : {}),
        stream,
        iterator,
        buffered,
      });
    }
    if (event.type === 'done' && guard.emptyRetry && isEmptyResponse(event.message)) {
      notifyRequestSettled(
        onRequestSettled,
        requestAttempt,
        event.message,
        undefined,
        options?.signal,
      );
      return emptyFailure(event.message);
    }
    // A visible delta is the retry commit boundary for every provider. Once
    // callers can observe output, silently replacing the physical request
    // would either buffer the whole response or replay duplicate content.
    // BYOK keeps its broader pre-output retry classification, but a later
    // stream failure must stay on the already-committed attempt.
    if (
      commitsOutput(event, hold !== undefined) ||
      (!retryAllErrors && event.type === 'done') ||
      (hold && commitsOutput(event) && (hold.note(event), hold.over(buffered.length)))
    ) {
      return arm();
    }
  }
}

function requestSettledObserver(
  options: Parameters<StreamFn>[2],
): LLMRequestSettledObserver | undefined {
  return (
    options as
      | (Parameters<StreamFn>[2] & {
          [LLM_RETRY_REQUEST_SETTLED_OBSERVER]?: LLMRequestSettledObserver;
        })
      | undefined
  )?.[LLM_RETRY_REQUEST_SETTLED_OBSERVER];
}

function notifyRequestSettled(
  observer: LLMRequestSettledObserver | undefined,
  requestAttempt: number,
  final: AssistantMessage | undefined,
  thrown: unknown,
  signal: AbortSignal | undefined,
): void {
  if (!observer) return;
  const providerUsage = readProviderUsage(final);
  try {
    observer({
      requestAttempt,
      outcome: classifyCallOutcome(final, thrown, signal?.aborted === true).outcome,
      ...(providerUsage.usage ? { usage: providerUsage.usage } : {}),
      usageComplete: providerUsage.complete,
    });
  } catch {
    // Physical-call observability must never change provider-call behavior.
  }
}

function observeRequestSettlement(
  source: AssistantMessageEventStream,
  requestAttempt: number,
  observer: LLMRequestSettledObserver | undefined,
  signal: AbortSignal | undefined,
): AssistantMessageEventStream {
  if (!observer) return source;
  let settled = false;
  const settle = (final: AssistantMessage | undefined, error?: unknown): void => {
    if (settled) return;
    settled = true;
    notifyRequestSettled(observer, requestAttempt, final, error, signal);
  };
  const result = Promise.resolve()
    .then(() => source.result())
    .then(
      (final) => {
        settle(final);
        return final;
      },
      (error) => {
        settle(undefined, error);
        throw error;
      },
    );
  void result.catch(() => undefined);

  return {
    [Symbol.asyncIterator]() {
      let inner: AsyncIterator<AssistantMessageEvent>;
      try {
        inner = source[Symbol.asyncIterator]();
      } catch (error) {
        settle(undefined, error);
        throw error;
      }
      const iterator: AsyncIterator<AssistantMessageEvent> = {
        async next(...args) {
          try {
            return await inner.next(...args);
          } catch (error) {
            settle(undefined, error);
            throw error;
          }
        },
      };
      if (inner.return) iterator.return = inner.return.bind(inner);
      if (inner.throw) iterator.throw = inner.throw.bind(inner);
      return iterator;
    },
    result: () => result,
  } as unknown as AssistantMessageEventStream;
}

/**
 * A reply that ended normally without text or a tool call. Hidden reasoning
 * alone counts as empty, except on APIs whose providers report usage for it:
 * there, a reply that billed tokens is a real answer.
 */
export function isEmptyResponse(message: AssistantMessage | undefined): boolean {
  if (!message || typeof message !== 'object' || !Array.isArray(message.content)) return false;
  if (message.stopReason !== 'stop') return false;
  if (
    message.content.some(
      (block) => block.type === 'toolCall' || (block.type === 'text' && block.text.trim().length > 0),
    )
  ) {
    return false;
  }
  return !(USAGE_EXEMPT_APIS.has(String(message.api)) && hasReportedUsage(message));
}

function hasReportedUsage(message: AssistantMessage): boolean {
  const usage = message.usage;
  if (!usage) return false;
  return (
    finiteTokens(usage.input) +
      finiteTokens(usage.output) +
      finiteTokens(usage.cacheRead) +
      finiteTokens(usage.cacheWrite) >
    0
  );
}

function streamFailureResult(input: {
  kind: 'llm_empty_response' | 'llm_reply_loop';
  final: AssistantMessage;
  retry: boolean;
  handover: () => AssistantMessageEventStream;
  response?: ProviderResponse;
  stream: AssistantMessageEventStream;
  iterator: AsyncIterator<AssistantMessageEvent>;
  buffered: AssistantMessageEvent[];
}): PreflightResult {
  const normalized = normalizeLLMError({
    ...(input.final.errorMessage ? { errorMessage: input.final.errorMessage } : {}),
  });
  const reason = input.kind === 'llm_empty_response' ? 'empty_response' : 'reply_loop';
  const failure: RetryFailure = {
    normalized,
    error: publicRetryError(normalized, reason),
    stream: input.stream,
    iterator: input.iterator,
    buffered: input.buffered,
    final: input.final,
    ...(input.response ? { response: input.response } : {}),
    streamFailure: {
      kind: input.kind,
      retry: input.retry,
      handover: input.handover,
    },
  };
  return input.retry
    ? { kind: 'failure', failure: { ...failure, retryReason: 'network' } }
    : { kind: 'terminal', failure };
}

function createReplyLoopAbortError(): Error {
  const error = new Error('LLM reply stopped: stuck in a loop');
  error.name = 'AbortError';
  return error;
}

function partialOf(event: AssistantMessageEvent): AssistantMessage | undefined {
  if (event.type === 'done') return event.message;
  if (event.type === 'error') return event.error;
  return event.partial;
}

function cloneOrSynthesizePartial(
  partial: AssistantMessage | undefined,
  model: Parameters<StreamFn>[0],
): AssistantMessage {
  if (partial) {
    return {
      ...partial,
      content: partial.content.map((block) => ({ ...block })),
    };
  }
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    stopReason: 'error',
    timestamp: Date.now(),
  };
}

function replayBufferedThenError(
  buffered: readonly AssistantMessageEvent[],
  final: AssistantMessage,
): AssistantMessageEventStream {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of buffered) {
        yield event;
      }
      yield {
        type: 'error',
        reason: 'error',
        error: final,
      };
    },
    result: async () => final,
  } as unknown as AssistantMessageEventStream;
}

function failureResult(input: {
  final?: AssistantMessage;
  thrown?: unknown;
  response?: ProviderResponse;
  providerError?: unknown;
  stream?: AssistantMessageEventStream;
  iterator?: AsyncIterator<AssistantMessageEvent>;
  buffered: AssistantMessageEvent[];
  nowMs: () => number;
  retryAllErrors?: boolean;
}): PreflightResult {
  const normalized = normalizeLLMError({
    ...(input.thrown !== undefined ? { raw: input.thrown } : {}),
    ...(input.final?.stopReason ? { finishReason: input.final.stopReason } : {}),
    ...(input.final?.errorMessage ? { errorMessage: input.final.errorMessage } : {}),
    ...(input.final?.rawStopReason ? { rawStopReason: input.final.rawStopReason } : {}),
    ...(input.response ? { statusCode: input.response.status } : {}),
    explicitAbort: input.final?.stopReason === 'aborted',
  });
  // BYOK retries every pre-output failure because custom gateways report errors
  // inconsistently, but some failures are deterministic: a model safety refusal
  // or safety stop (`rawStopReason` "refusal"/"sensitive" — the structural pin
  // signal, whose `errorMessage` is arbitrary provider text), or a request the
  // provider rejects as invalid (too many images, or an HTTP 400
  // `invalid_request_error`). Retrying those only re-sends the same request,
  // repeats (and may re-bill) the rejection and delays the actionable error by
  // the whole backoff window. The deterministic check excludes anything that
  // also looks transient (timeout, network, 408/429/5xx).
  const structuralProviderStop =
    normalized.facts.signals.has('refusal') ||
    isLLMProviderRefusalStopReason(normalized.facts.rawStopReason) ||
    isLLMProviderSafetyStopReason(normalized.facts.rawStopReason);
  const decision =
    input.retryAllErrors &&
    !normalized.facts.explicitAbort &&
    !structuralProviderStop &&
    !isLLMDeterministicRequestRejection(normalized)
      ? { retryable: true, reason: 'network' as const }
      : toLLMRetryDecision(normalized);
  if (!decision.retryable) {
    return {
      kind: 'terminal',
      failure: {
        normalized,
        error: publicRetryError(normalized, decision.reason),
        stream: input.stream,
        iterator: input.iterator,
        buffered: input.buffered,
        thrown: input.thrown,
        ...(input.final ? { final: input.final } : {}),
        ...(input.response ? { response: input.response } : {}),
        ...(input.providerError !== undefined ? { providerError: input.providerError } : {}),
      },
    };
  }
  return {
    kind: 'failure',
    failure: {
      normalized,
      error: publicRetryError(normalized, decision.reason),
      retryReason: decision.reason,
      stream: input.stream,
      iterator: input.iterator,
      buffered: input.buffered,
      thrown: input.thrown,
      ...(input.final ? { final: input.final } : {}),
      ...(input.response ? { response: input.response } : {}),
      ...(input.providerError !== undefined ? { providerError: input.providerError } : {}),
      retryAfterMs: retryAfterFromFailure(
        input.response?.headers,
        [input.providerError, input.thrown],
        input.nowMs(),
      ),
      ...cooldownFromMessages(
        input.final?.errorMessage,
        normalized.sanitizedMessage,
        input.thrown,
      ),
    },
  };
}

function isAbortFailure(failure: RetryFailure): boolean {
  return failure.normalized.facts.explicitAbort;
}

function releaseIterator(iterator: AsyncIterator<AssistantMessageEvent> | undefined): void {
  try {
    const closed = iterator?.return?.();
    void Promise.resolve(closed).catch(() => undefined);
  } catch {
    // Best-effort provider cleanup must not block a framework retry or failure handover.
  }
}

function discardAttempt(failure: RetryFailure): void {
  releaseIterator(failure.iterator);
}

function terminalFailure(failure: RetryFailure): AssistantMessageEventStream {
  if (failure.streamFailure) return failure.streamFailure.handover();
  if (!failure.stream) throw asError(failure.thrown);
  if (failure.thrown !== undefined) {
    return throwingReplayStream(failure.buffered, failure.thrown);
  }
  if (!failure.iterator) throw new Error('LLM failure stream iterator is unavailable');
  return replayStream(failure.stream, failure.iterator, failure.buffered);
}

function observeTerminalFailure(
  failure: RetryFailure,
  context: CallSettlementContext,
): AssistantMessageEventStream {
  try {
    return observeCallSettlement(terminalFailure(failure), context);
  } catch (error) {
    notifyCallSettled(context, error);
    throw error;
  }
}

function observeCallSettlement(
  source: AssistantMessageEventStream,
  context: CallSettlementContext,
): AssistantMessageEventStream {
  if (!context.input.onCallSettled) return source;
  let settled = false;
  const settle = (final: AssistantMessage | undefined, error?: unknown): void => {
    if (settled) return;
    settled = true;
    notifyCallSettled(context, error, final);
  };
  const result = Promise.resolve()
    .then(() => source.result())
    .then(
      (final) => {
        settle(final);
        return final;
      },
      (error) => {
        settle(undefined, error);
        throw error;
      },
    );
  void result.catch(() => undefined);

  return {
    [Symbol.asyncIterator]() {
      let inner: AsyncIterator<AssistantMessageEvent>;
      try {
        inner = source[Symbol.asyncIterator]();
      } catch (error) {
        settle(undefined, error);
        throw error;
      }
      const iterator: AsyncIterator<AssistantMessageEvent> = {
        async next(...args) {
          try {
            return await inner.next(...args);
          } catch (error) {
            settle(undefined, error);
            throw error;
          }
        },
      };
      if (inner.return) iterator.return = inner.return.bind(inner);
      if (inner.throw) iterator.throw = inner.throw.bind(inner);
      return iterator;
    },
    result: () => result,
  } as unknown as AssistantMessageEventStream;
}

function notifyCallSettled(
  context: CallSettlementContext,
  thrown?: unknown,
  final?: AssistantMessage,
): void {
  const observer = context.input.onCallSettled;
  if (!observer) return;
  const finalOutcome = classifyCallOutcome(final, thrown, context.signal?.aborted === true);
  const usage = finalOutcome.outcome === 'success' ? callUsage(final) : undefined;
  const event: LLMCallSettledEvent = {
    sessionId: context.input.sessionId,
    turnId: context.input.turnId,
    callId: context.callId,
    scope: context.input.scope,
    provider: String(context.model.provider),
    model: String(context.model.id),
    final: finalOutcome,
    retryTriggered: context.state.retryTriggered,
    ...(context.state.retryReason ? { retryReason: context.state.retryReason } : {}),
    requestAttempts: context.state.requestAttempts,
    ...(finalOutcome.outcome === 'success' && final
      ? { expectedTools: expectedToolsFrom(final) }
      : {}),
    ...(usage ? { usage } : {}),
  };
  try {
    const observed = observer(event);
    void Promise.resolve(observed).catch(() => undefined);
  } catch {
    // Final-call observability must never change provider-call behavior.
  }
}

function expectedToolsFrom(final: AssistantMessage): readonly LLMExpectedToolIdentity[] {
  return final.content.flatMap((block) =>
    block.type === 'toolCall' ? [{ toolCallId: block.id, toolName: block.name }] : [],
  );
}

function classifyCallOutcome(
  final: AssistantMessage | undefined,
  thrown: unknown,
  explicitAbort: boolean,
): { outcome: LLMCallOutcome; errorKind: LLMCallErrorKind } {
  if (thrown === undefined && final?.stopReason !== 'error' && final?.stopReason !== 'aborted') {
    return { outcome: 'success', errorKind: 'none' };
  }
  const normalized = normalizeLLMError({
    ...(thrown !== undefined ? { raw: thrown } : {}),
    ...(final?.stopReason ? { finishReason: final.stopReason } : {}),
    ...(final?.errorMessage ? { errorMessage: final.errorMessage } : {}),
    ...(final?.rawStopReason ? { rawStopReason: final.rawStopReason } : {}),
    explicitAbort: explicitAbort || final?.stopReason === 'aborted',
  });
  let errorKind = toLLMMetricErrorKind(normalized.facts);
  if (errorKind !== 'abort' && readStreamFailureCode({ final, thrown }) === 'llm_reply_loop') {
    errorKind = 'reply_loop';
  }
  return { outcome: errorKind === 'abort' ? 'abort' : 'error', errorKind };
}

/**
 * Project the provider usage of a successful call into the four raw buckets.
 *
 * Provider payloads are untrusted input, so a missing or non-finite bucket is
 * normalised to zero rather than propagated as NaN. Absent usage yields
 * `undefined` so observers can distinguish "no usage reported" from "zero
 * tokens used".
 */
function callUsage(final: AssistantMessage | undefined): LLMCallUsage | undefined {
  const usage = final?.usage;
  if (!usage) return undefined;
  return {
    input: finiteTokens(usage.input),
    output: finiteTokens(usage.output),
    cacheRead: finiteTokens(usage.cacheRead),
    cacheWrite: finiteTokens(usage.cacheWrite),
  };
}

function readProviderUsage(final: AssistantMessage | undefined): {
  usage?: LLMCallUsage;
  complete: boolean;
} {
  try {
    const usage = final?.usage;
    if (!usage) return { complete: false };
    const input = readTokenBucket(usage.input);
    const output = readTokenBucket(usage.output);
    const cacheRead = readTokenBucket(usage.cacheRead);
    const cacheWrite = readTokenBucket(usage.cacheWrite);
    return {
      usage: {
        input: input.value,
        output: output.value,
        cacheRead: cacheRead.value,
        cacheWrite: cacheWrite.value,
      },
      complete: input.valid && output.valid && cacheRead.valid && cacheWrite.valid,
    };
  } catch {
    return { complete: false };
  }
}

function readTokenBucket(value: unknown): { value: number; valid: boolean } {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? { value, valid: true }
    : { value: 0, valid: false };
}

function finiteTokens(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

interface ReplayStreamOptions {
  readonly pending?: Promise<IteratorResult<AssistantMessageEvent>>;
  readonly guard?: (event: AssistantMessageEvent) => AssistantMessage | undefined;
  readonly stop?: () => void;
}

function replayStream(
  source: AssistantMessageEventStream,
  iterator: AsyncIterator<AssistantMessageEvent>,
  buffered: readonly AssistantMessageEvent[],
  options: ReplayStreamOptions = {},
): AssistantMessageEventStream {
  if (!options.guard && !options.pending) {
    return {
      async *[Symbol.asyncIterator]() {
        let index = 0;
        while (index < buffered.length) {
          const event = buffered[index];
          index += 1;
          if (event !== undefined) yield event;
        }
        for (;;) {
          const next = await iterator.next();
          if (next.done) return;
          yield next.value;
        }
      },
      result: () => source.result(),
    } as unknown as AssistantMessageEventStream;
  }
  return guardedReplayStream(source, iterator, buffered, options);
}

function guardedReplayStream(
  source: AssistantMessageEventStream,
  iterator: AsyncIterator<AssistantMessageEvent>,
  buffered: readonly AssistantMessageEvent[],
  options: ReplayStreamOptions,
): AssistantMessageEventStream {
  const queue: AssistantMessageEvent[] = [...buffered];
  void options.pending?.catch(() => undefined);
  let pumpDone = false;
  let consumerClosed = false;
  let pumpError: { error: unknown } | undefined;
  let guardFinal: AssistantMessage | undefined;
  let wakeConsumer: (() => void) | undefined;
  let pumpPromise: Promise<void> | undefined;

  const wake = (): void => {
    const notifyWake = wakeConsumer;
    wakeConsumer = undefined;
    notifyWake?.();
  };

  const startPump = (): Promise<void> => {
    pumpPromise ??= (async () => {
      try {
        let pending = options.pending;
        for (;;) {
          if (consumerClosed) return;
          const next = pending ? await pending : await iterator.next();
          pending = undefined;
          if (consumerClosed || next.done) return;
          const final = options.guard?.(next.value);
          if (final) {
            guardFinal = final;
            options.stop?.();
            queue.push({
              type: 'error',
              reason: 'error',
              error: final,
            });
            return;
          }
          queue.push(next.value);
          wake();
        }
      } catch (error) {
        pumpError = { error };
      } finally {
        pumpDone = true;
        wake();
      }
    })();
    return pumpPromise;
  };

  return {
    async *[Symbol.asyncIterator]() {
      void startPump();
      try {
        for (;;) {
          const event = queue.shift();
          if (event !== undefined) {
            yield event;
            continue;
          }
          if (pumpDone) {
            if (pumpError) throw pumpError.error;
            return;
          }
          await new Promise<void>((resolve) => {
            wakeConsumer = resolve;
          });
        }
      } finally {
        if (!pumpDone) {
          consumerClosed = true;
          releaseIterator(iterator);
        }
      }
    },
    async result() {
      await startPump();
      return guardFinal ?? source.result();
    },
  } as unknown as AssistantMessageEventStream;
}

function throwingReplayStream(
  buffered: readonly AssistantMessageEvent[],
  thrown: unknown,
): AssistantMessageEventStream {
  return {
    async *[Symbol.asyncIterator]() {
      let index = 0;
      while (index < buffered.length) {
        const event = buffered[index];
        index += 1;
        if (event !== undefined) yield event;
      }
      throw thrown;
    },
    async result() {
      throw thrown;
    },
  } as unknown as AssistantMessageEventStream;
}

function commitsOutput(event: AssistantMessageEvent, ignoreThinking = false): boolean {
  if (event.type === 'text_delta' || event.type === 'toolcall_delta') {
    return event.delta.length > 0;
  }
  if (event.type === 'thinking_delta') {
    return !ignoreThinking && event.delta.length > 0;
  }
  if (event.type === 'text_end') return event.content.length > 0;
  if (event.type === 'thinking_end') return !ignoreThinking && event.content.length > 0;
  if (event.type === 'toolcall_end') return true;
  return 'partial' in event && hasCommittedContent(event.partial, ignoreThinking);
}

function hasCommittedContent(message: AssistantMessage, ignoreThinking = false): boolean {
  return message.content.some((block) => {
    if (block.type === 'text') return block.text.length > 0;
    if (block.type === 'thinking') return !ignoreThinking && block.thinking.length > 0;
    return block.type === 'toolCall';
  });
}

function isFailureMessage(message: AssistantMessage): boolean {
  return message.stopReason === 'error' || message.stopReason === 'aborted';
}

function resolvePolicy(policy: Partial<LLMRetryPolicy> | undefined): LLMRetryPolicy {
  return { ...DEFAULT_LLM_RETRY_POLICY, ...(policy ?? {}) };
}

function resolveReplyGuardPolicy(input: LLMRetryOptions): LLMReplyGuardPolicy {
  const defaults = DEFAULT_LLM_REPLY_GUARD_POLICY;
  const merged = {
    ...defaults,
    ...(input.emptyResponseRetries !== undefined
      ? { emptyRetries: input.emptyResponseRetries }
      : {}),
    ...(input.replyGuard ?? {}),
  };
  const nonNegativeInt = (value: number, fallback: number): number =>
    Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  return {
    emptyRetries: nonNegativeInt(merged.emptyRetries, defaults.emptyRetries),
    holdReasoning: merged.holdReasoning === true,
    holdReasoningMaxMs: nonNegativeInt(merged.holdReasoningMaxMs, defaults.holdReasoningMaxMs),
    holdReasoningMaxEvents: nonNegativeInt(
      merged.holdReasoningMaxEvents,
      defaults.holdReasoningMaxEvents,
    ),
    holdReasoningMaxChars: nonNegativeInt(
      merged.holdReasoningMaxChars,
      defaults.holdReasoningMaxChars,
    ),
    loopGuard: merged.loopGuard !== false,
    loopRetries: nonNegativeInt(merged.loopRetries, defaults.loopRetries),
  };
}

function retryDelayMs(
  retryAfterMs: number | undefined,
  retryAttempt: number,
  policy: LLMRetryPolicy,
  random: () => number,
): number {
  if (retryAfterMs !== undefined) return Math.min(policy.maxDelayMs, Math.max(0, retryAfterMs));
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (retryAttempt - 1));
  return Math.floor(exponential / 2 + (clampRandom(random()) * exponential) / 2);
}

function clampRandom(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function parseRetryAfterMs(
  headers: Record<string, string> | undefined,
  nowMs: number,
): number | undefined {
  if (!headers) return undefined;
  const entries = Object.entries(headers);
  const retryAfterMs = entries.find(([name]) => name.toLowerCase() === 'retry-after-ms')?.[1];
  const parsedMillis = retryAfterMs === undefined ? undefined : Number(retryAfterMs);
  if (parsedMillis !== undefined && Number.isFinite(parsedMillis)) return Math.max(0, parsedMillis);
  const retryAfter = entries.find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
  if (!retryAfter) return undefined;
  const parsedSeconds = Number(retryAfter);
  if (Number.isFinite(parsedSeconds)) return Math.max(0, parsedSeconds * 1_000);
  const parsedDate = Date.parse(retryAfter);
  return Number.isNaN(parsedDate) ? undefined : Math.max(0, parsedDate - nowMs);
}

/**
 * Retry-After from the response headers, else from the headers carried by the
 * raw provider error (via `onProviderError`) or by a thrown error.
 */
function retryAfterFromFailure(
  responseHeaders: Record<string, string> | undefined,
  errors: readonly unknown[],
  nowMs: number,
): number | undefined {
  const fromResponse = parseRetryAfterMs(responseHeaders, nowMs);
  if (fromResponse !== undefined) return fromResponse;
  for (const error of errors) {
    const fromError = parseRetryAfterMs(headersOf(error), nowMs);
    if (fromError !== undefined) return fromError;
  }
  return undefined;
}

/** String headers of an error object; accepts a plain record or a Headers-like object. */
function headersOf(error: unknown): Record<string, string> | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const headers = (error as { headers?: unknown }).headers;
  if (typeof headers !== 'object' || headers === null) return undefined;
  const result: Record<string, string> = {};
  const forEach = (headers as { forEach?: unknown }).forEach;
  if (typeof forEach === 'function') {
    (forEach as (callback: (value: unknown, name: unknown) => void) => void).call(
      headers,
      (value, name) => {
        if (typeof name === 'string' && typeof value === 'string') result[name] = value;
      },
    );
  } else {
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value === 'string') result[name] = value;
    }
  }
  return result;
}

const COOLDOWN_PATTERN =
  /cooling\s+down\s+after\s+refusal\b[\s\S]{0,80}?retry\s+after\s+(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?\b/iu;

/**
 * Some gateways answer "cooling down after refusal ... retry after 20s".
 * That is a floor for the next attempt, not an exact Retry-After.
 */
function cooldownFromMessages(...sources: readonly unknown[]): { cooldownMs?: number } {
  for (const source of sources) {
    const text =
      source instanceof Error ? source.message : typeof source === 'string' ? source : undefined;
    const seconds = text ? Number(COOLDOWN_PATTERN.exec(text)?.[1]) : Number.NaN;
    if (Number.isFinite(seconds) && seconds >= 0) return { cooldownMs: Math.ceil(seconds * 1_000) };
  }
  return {};
}

const BYOK_UPSTREAM_PREFIX = 'BYOK upstream error:';
const BYOK_LEGACY_PROVIDER_RE = /^BYOK provider (?<providerId>.+?) upstream error:/u;

function byokCustomProviderId(message: string | undefined): string | undefined {
  if (!message) return undefined;
  const trimmed = message.replace(/^\[Error\]\s*/iu, '').trim();
  let providerId: string | undefined;
  if (trimmed.startsWith(BYOK_UPSTREAM_PREFIX)) {
    try {
      const parsed = JSON.parse(trimmed.slice(BYOK_UPSTREAM_PREFIX.length).trim()) as { errorProviderId?: unknown };
      if (typeof parsed.errorProviderId === 'string') providerId = parsed.errorProviderId;
    } catch {
      // Ignore malformed JSON envelope and fall through.
    }
  } else {
    providerId = BYOK_LEGACY_PROVIDER_RE.exec(trimmed)?.groups?.providerId?.trim();
  }
  return providerId?.startsWith('custom_provider:') ? providerId : undefined;
}

function publicRetryError(
  normalized: NormalizedLLMError,
  reason: LLMMetricErrorKind,
): LLMRetryError {
  const protocol = toLLMProtocolClassification(normalized);
  const providerId = byokCustomProviderId(normalized.sanitizedMessage);
  return {
    reason,
    ...(protocol ? { code: protocol.code } : {}),
    message: PUBLIC_ERROR_MESSAGES[reason],
    ...(providerId ? { providerId } : {}),
  };
}

async function notify(observer: LLMRetryOptions['observer'], event: LLMRetryEvent): Promise<void> {
  try {
    await observer?.(event);
  } catch {
    // Observability must never change provider-call correctness.
  }
}

function abortableSleep(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal) reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('LLM retry cancelled');
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value ?? 'LLM request failed'));
}

const OFFLINE_BASE_DELAY_MAX_MS = 1_000;

function offlinePolicy(policy: LLMRetryPolicy): LLMRetryPolicy {
  return { ...policy, baseDelayMs: Math.min(policy.baseDelayMs, OFFLINE_BASE_DELAY_MAX_MS) };
}

async function isOfflineFailure(
  networkRecovery: LLMNetworkRecovery,
  baseUrl: string | undefined,
  reason: LLMRetryReason,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if ((reason !== 'network' && reason !== 'timeout') || signal?.aborted) return false;
  try {
    return await networkRecovery.isOffline(baseUrl, signal);
  } catch {
    return false;
  }
}

async function sleepWithNetworkWake(
  sleep: (delayMs: number, signal?: AbortSignal) => Promise<void>,
  delayMs: number,
  signal: AbortSignal | undefined,
  networkRecovery: LLMNetworkRecovery,
): Promise<boolean> {
  const resumeAc = new AbortController();
  const onlineAc = new AbortController();
  const unsubResume = networkRecovery.onResume(() => resumeAc.abort());
  const unsubOnline = networkRecovery.onOnline(() => onlineAc.abort());
  const signals: AbortSignal[] = [resumeAc.signal, onlineAc.signal];
  if (signal) signals.push(signal);
  const wakeSignal = AbortSignal.any(signals);
  try {
    await sleep(delayMs, wakeSignal);
    return resumeAc.signal.aborted;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (resumeAc.signal.aborted) return true;
    if (onlineAc.signal.aborted) return false;
    throw error;
  } finally {
    unsubResume();
    unsubOnline();
  }
}

function createResumeFlag(networkRecovery: LLMNetworkRecovery | undefined): {
  arm(): void;
  mark(): void;
  take(): boolean;
  dispose(): void;
} {
  let resumed = false;
  let unsubscribe: (() => void) | undefined;
  return {
    arm() {
      if (!networkRecovery || unsubscribe) return;
      unsubscribe = networkRecovery.onResume(() => {
        resumed = true;
      });
    },
    mark() {
      resumed = true;
    },
    take() {
      const value = resumed;
      resumed = false;
      return value;
    },
    dispose() {
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };
}

function sleptTooLong(startedAtMs: number, endedAtMs: number, delayMs: number): boolean {
  return endedAtMs - startedAtMs > delayMs + RESUME_DRIFT_MS;
}

function defaultCallId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `llm-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  );
}
