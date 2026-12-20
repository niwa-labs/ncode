// The ONE CacheWarmer controller (W06 part B) — port of the pin's
// `coding-agent/src/core/cache-warmer.ts` (48c8f32, read line-by-line).
//
// A session's main requests and speculative prewarm intentions share this
// controller and its single in-flight job. The source label is diagnostic.
//
// Adaptations over the donor (the rest is a faithful port):
//   - `models.streamSimple` is our composed stream path (`StreamFn` from
//     pi-agent-core — the SAME wrappers the real request went through:
//     host fetch/headers/timeouts/output clamp), and the warm replay passes
//     the request's `context`/`options` VERBATIM. The warmer never
//     re-serializes or re-hydrates the body: W03/W06 wire segment identity is
//     preserved because the replay IS the same transport over the same
//     canonical window («не converts back в полный Message[]», plan C).
//   - `facts.lastPromptTokens()` replaces the pin's `sessionManager.getBranch`
//     scan — the host reads the last real request's prompt size from the W03
//     projection/durable log (`promptTokensOf(usage)` is the pin arithmetic).
//   - `appendUsage` is the `cache_warm` writer (V-U02) instead of the pin's
//     in-memory SessionManager append; `createDurableCacheWarmUsageSink`
//     turns it into one `mcode.usage` durable entry.
//   - `CacheWarmRequest.revision` carries the canonical request revision
//     (W03 C3 / W04 boundary, structural) the real request addressed;
//     `revisionStillCurrent` composes the V-A04 stale-snapshot guard the host
//     feeds into `isCurrent` («stale snapshot/model/profile отменяет warm»).
//
// Logging: namespace `mcode:cache` — warm scheduled/decision/refreshed/usage
// events (content-free, fields only, `err` object on failures).

import type { StreamFn } from '@earendil-works/pi-agent-core';
import { calculateCost } from '@earendil-works/pi-ai';
import type {
  Api,
  CacheRetention,
  Model,
  ProviderEnv,
  SimpleStreamOptions,
  TranscriptContext,
  Usage,
} from '@earendil-works/pi-ai';
import { createLogger } from '@mavis/logging';

import { resolveCacheRetentionPolicy } from './retention.js';
import type { AppendCacheWarmUsage, CacheWarmUsageRecord } from './usage.js';

const log = createLogger('mcode:cache');

/** Streaming warming never continues past this long after the real request that started it. */
export const MAX_WARMING_AGE_MS = 60 * 60_000;
/** Idle warming uses a shorter horizon because continuation estimates become less reliable with age. */
export const MAX_IDLE_WARMING_AGE_MS = 30 * 60_000;
/** Default assumed TTL when a provider has no catalog `promptCache` entry but cache hits were observed. */
export const DEFAULT_OBSERVED_SHORT_CACHE_TTL_MS = 300_000;
/** Refresh delay for observed-cache fallback short TTL (60s safety margin before 5m expiry). */
export const OBSERVED_SHORT_CACHE_WARM_DELAY_MS = 240_000;
/** Minimum prompt size eligible for background-mode ROI warming. */
export const MIN_BACKGROUND_WARM_PROMPT_TOKENS = 16_000;
/** Request purpose tag stamped on warm replay options. */
export const CACHE_WARM_REQUEST_PURPOSE = 'cache_warm';
/** A refresh is sent only when it is expected to save at least this many dollars. */
export const CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS = 0.05;
/**
 * Chance that a real request arrives before the cache entry expires while the
 * agent sits idle. Measured from pi's own usage; per-session estimates were
 * not better than this constant.
 */
export const IDLE_CONTINUATION_PROBABILITY = 0.15;

/** Persisted warming mode (pin `settings-manager` `CacheWarmingMode`). */
export type CacheWarmingMode = 'off' | 'background' | 'streaming' | 'idle';

/** Lifecycle phase of an active or decided cache-warming run. */
export type CacheWarmingPhase = 'streaming' | 'background' | 'idle';

const REQUEST_PURPOSE_SYMBOL = Symbol.for('mavis.llm.requestPurpose');
const RAW_PAYLOAD_TRANSFORM_SYMBOL = Symbol.for('mavis.llm.rawPayloadTransform');
const STRIP_HEADERS_SYMBOL = Symbol.for('mavis.llm.stripHeaders');

/** Which side expressed the warm intention — both funnel into this one controller. */
export type WarmIntentionSource = 'agent' | 'speculation';

/** Refresh at 90% of the TTL while preserving at least ten seconds of margin. */
export function getCacheWarmingDelayMs(ttlMs: number): number | undefined {
  if (ttlMs <= 10_000) return undefined;
  return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)));
}

/**
 * Lifetime of the prompt cache entry a request writes, from the model's
 * `promptCache` tier for the retention the request used. Undefined when the
 * model has no lifetime for that tier or caching is off.
 */
export function getPromptCacheTtlMs(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
): number | undefined {
  const retention = resolveCacheRetentionPolicy(options?.cacheRetention, undefined, options?.env);
  if (retention === 'none') return undefined;
  const seconds = retention === undefined ? model.promptCache?.short : model.promptCache?.[retention];
  return seconds === undefined ? undefined : seconds * 1000;
}

/**
 * Fallback cache lifetime for background warming when a model has no declared
 * `promptCache` tiers and a real request already demonstrated prompt caching.
 * Returns `undefined` when prompt caching is explicitly disabled.
 */
export function getObservedFallbackPromptCacheTtlMs(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
): number | undefined {
  const retention = resolveCacheRetentionPolicy(options?.cacheRetention, undefined, options?.env);
  if (retention === 'none') return undefined;
  const compat = model.compat as
    | {
        readonly supportsLongCacheRetention?: boolean;
        readonly supportsExplicitPromptCacheMode?: boolean;
      }
    | undefined;
  const supportsLong = compat?.supportsLongCacheRetention !== false;
  if (retention === 'long' && supportsLong) {
    const api: string = model.api;
    if (api === 'anthropic-messages' || api === 'bedrock-converse-stream') {
      return 3_600_000;
    }
    if (
      api === 'openai-responses' ||
      api === 'openai-codex-responses' ||
      api === 'azure-openai-responses'
    ) {
      return compat?.supportsExplicitPromptCacheMode === true ? 1_800_000 : 86_400_000;
    }
    if (api === 'openai-completions') {
      return 86_400_000;
    }
    return DEFAULT_OBSERVED_SHORT_CACHE_TTL_MS;
  }
  return DEFAULT_OBSERVED_SHORT_CACHE_TTL_MS;
}

/**
 * Whether replaying the request with a one-token output cap leaves its cache
 * entry untouched. Anthropic's budget-based thinking (Claude models without
 * adaptive thinking) derives `budget_tokens` from `max_tokens`; the replay
 * would get a different budget, which Anthropic keys the message cache on,
 * and the model could still think for thousands of tokens.
 */
export function isReplayable(model: Model<Api>, options: SimpleStreamOptions | undefined): boolean {
  if (!options?.reasoning || model.api !== 'anthropic-messages') return true;
  return (model as Model<'anthropic-messages'>).compat?.forceAdaptiveThinking === true;
}

export type CacheWarmingAction = 'warm' | 'stop';

/** Inputs and outcome of one warm-or-stop decision, as shown by `/session`. */
export interface CacheWarmingDecision {
  /** "streaming" while the agent run is active; "background" while background tasks run. */
  phase: CacheWarmingPhase;
  /** Price of this refresh: a cache read of the prompt plus one output token. */
  warmCost: number;
  /** Extra price of the next real request if the cache entry is lost. */
  missCost: number;
  /** Estimated chance that a real request arrives before the entry expires. */
  continuationProbability: number;
  /** `continuationProbability * missCost - warmCost`. */
  expectedSavings: number;
  /** False when the prompt size or the model's prices are unknown. */
  economicsAvailable: boolean;
  /** Pi's decision: "warm" when `expectedSavings` is at least $0.05. */
  action: CacheWarmingAction;
}

/**
 * Fired before each refresh with pi's decision filled in. Everything else an
 * extension might want (model, idle state, context size) is on the context.
 */
export interface CacheWarmingDecisionEvent
  extends Pick<CacheWarmingDecision, 'warmCost' | 'missCost' | 'continuationProbability' | 'action'> {
  type: 'cache_warming_decision';
}

export interface CacheWarmingDecisionEventResult {
  /** Override whether this refresh is sent. "stop" ends warming until the next real request. */
  action?: CacheWarmingAction;
}

export interface CacheWarmingStatus {
  /** "scheduled": a refresh timer is armed; "refreshing": a warm request is in flight. */
  state: 'inactive' | 'scheduled' | 'refreshing';
  /** Why nothing is scheduled. */
  reason?: string;
  nextWarmAt?: number;
  /** The pending decision, or the decision that stopped warming. */
  decision?: CacheWarmingDecision;
  /** True when an extension changed `decision.action`. */
  extensionOverride?: boolean;
  /** Which side expressed the warming intention this status describes. */
  source?: WarmIntentionSource;
}

/**
 * Canonical revision the warmed request addressed (structural subset of the
 * W03 `ProjectionRevision` / W04 `CanonicalRequestRevision`) — the stale-
 * snapshot identity of V-A04. A warm replay is only legal while the
 * projection still sits at this exact revision.
 */
export interface WarmRevision {
  readonly conversationId: string;
  readonly head: number;
  readonly watermark: { readonly seq: number; readonly ordinal: number };
  readonly editVersion: number;
}

/**
 * Compose the V-A04 stale-snapshot guard: current while the projection still
 * reports THIS exact revision (same conversation, head, watermark and edit
 * version). A `current()` that cannot answer (`undefined`) is stale — an
 * unknown revision must never authorize a warm request.
 */
export function revisionStillCurrent(
  at: WarmRevision,
  current: () => WarmRevision | undefined,
): () => boolean {
  return () => {
    const live = current();
    if (live === undefined) return false;
    return (
      live.conversationId === at.conversationId &&
      live.head === at.head &&
      live.watermark.seq === at.watermark.seq &&
      live.watermark.ordinal === at.watermark.ordinal &&
      live.editVersion === at.editVersion
    );
  };
}

/** The request whose prompt cache entry should be kept warm, exactly as it was sent. */
export interface CacheWarmRequest {
  model: Model<Api>;
  context: TranscriptContext;
  options: SimpleStreamOptions;
  /** Canonical revision the request addressed (W03 C3); logged and never mutated. */
  revision?: WarmRevision;
  /** Intention source funneled into this one controller (default "agent"). */
  source?: WarmIntentionSource;
}

/** The transport seam: the same composed stream path the real request used. */
export interface WarmModels {
  streamSimple: StreamFn;
}

/** Host facts the economics read; supplied from the W03 projection/durable log. */
export interface WarmFacts {
  /** Prompt size of the most recent real request on the branch, as reported by the provider. */
  lastPromptTokens(): number;
  /** Whether the owning session currently has running background tasks. */
  hasActiveBackgroundTasks?(): boolean;
  /** Whether a real request on the current model has already reported prompt cache reads or writes. */
  hasObservedPromptCache?(): boolean;
}

interface ActiveRun extends CacheWarmRequest {
  /** False once the session's model or messages no longer match the request. */
  isCurrent: () => boolean;
  ttlMs: number;
  delayMs: number;
  ttlSource: 'model' | 'observed';
  consecutiveFailures: number;
  /** Latest safe time to send this refresh, leaving half the original expiry margin. */
  refreshDeadlineAt: number;
  startedAt: number;
  controller: AbortController;
  phase: CacheWarmingPhase;
  nextWarmAt: number;
  /** Set while a refresh that an extension forced is in flight. */
  extensionOverride: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

function price(
  model: Model<Api>,
  tokens: Partial<Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>>,
): number {
  const usage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...tokens,
  };
  return calculateCost(model, usage).total;
}

/**
 * Keeps one prompt cache entry alive by re-sending its request with a
 * one-token output cap before the entry expires. `start` replaces any
 * previous run — there is exactly ONE controller and at most ONE in-flight
 * warm job no matter how many intention sources call in; warm requests never
 * extend the fixed safety windows.
 */
export class CacheWarmer {
  private run?: ActiveRun;
  private inactive: CacheWarmingStatus;
  private readonly models: WarmModels;
  private readonly facts: WarmFacts;
  private readonly appendUsage: AppendCacheWarmUsage;
  private readonly getMode: () => CacheWarmingMode;
  /** Lets extensions override `event.action`; failures fall back to pi's decision. */
  private readonly decide: (event: CacheWarmingDecisionEvent) => Promise<CacheWarmingAction>;
  /** Called with the persisted usage record after each successful refresh. */
  onWarmed?: (record: CacheWarmUsageRecord) => void;

  constructor(
    models: WarmModels,
    facts: WarmFacts,
    appendUsage: AppendCacheWarmUsage,
    getMode: () => CacheWarmingMode,
    decide: (event: CacheWarmingDecisionEvent) => Promise<CacheWarmingAction> = async (event) => event.action,
  ) {
    this.models = models;
    this.facts = facts;
    this.appendUsage = appendUsage;
    this.getMode = getMode;
    this.decide = decide;
    this.inactive = { state: 'inactive', reason: 'waiting for first request' };
  }

  get status(): CacheWarmingStatus {
    const mode = this.getMode();
    if (mode === 'off') return { state: 'inactive', reason: 'cache warming disabled' };
    const run = this.run;
    if (!run) return this.inactive;
    if (!run.isCurrent()) return { state: 'inactive', reason: 'conversation context changed' };
    let effectivePhase = run.phase;
    if (
      run.phase === 'background' &&
      this.facts.hasActiveBackgroundTasks &&
      !this.facts.hasActiveBackgroundTasks()
    ) {
      if (mode === 'streaming') return { state: 'inactive', reason: 'agent run settled' };
      if (mode !== 'idle') return { state: 'inactive', reason: 'background tasks completed' };
      const deadline = run.startedAt + MAX_IDLE_WARMING_AGE_MS;
      if (run.nextWarmAt > deadline || Date.now() >= deadline) {
        return { state: 'inactive', reason: '30-minute idle safety limit reached' };
      }
      effectivePhase = 'idle';
    }
    const decision = this.evaluate(run, effectivePhase);
    const refreshing = run.timer === undefined;
    if (!decision.economicsAvailable && !refreshing) {
      const reason =
        run.ttlSource === 'observed' &&
        this.facts.lastPromptTokens() > 0 &&
        this.facts.hasObservedPromptCache?.() !== true
          ? 'no prompt cache observed'
          : 'cache economics unavailable';
      return { state: 'inactive', reason };
    }
    return {
      state: refreshing ? 'refreshing' : 'scheduled',
      nextWarmAt: run.nextWarmAt,
      decision,
      extensionOverride: run.extensionOverride,
      source: run.source ?? 'agent',
    };
  }

  /** Keep the prompt cache entry written by `request` warm while `isCurrent` holds. */
  start(request: CacheWarmRequest, isCurrent: () => boolean): void {
    this.clearRun();
    const mode = this.getMode();
    if (mode === 'off') {
      this.stop('cache warming disabled');
      return;
    }
    if (!isReplayable(request.model, request.options)) {
      this.stop('request cannot be replayed safely');
      return;
    }
    const explicitTtlMs = getPromptCacheTtlMs(request.model, request.options);
    let ttlMs: number;
    let delayMs: number | undefined;
    let ttlSource: 'model' | 'observed';
    if (explicitTtlMs !== undefined) {
      ttlSource = 'model';
      ttlMs = explicitTtlMs;
      delayMs = getCacheWarmingDelayMs(ttlMs);
    } else if (mode === 'background') {
      const fallbackTtlMs = getObservedFallbackPromptCacheTtlMs(request.model, request.options);
      if (fallbackTtlMs === undefined) {
        this.stop('request disabled prompt caching');
        return;
      }
      ttlSource = 'observed';
      ttlMs = fallbackTtlMs;
      delayMs =
        fallbackTtlMs === DEFAULT_OBSERVED_SHORT_CACHE_TTL_MS
          ? OBSERVED_SHORT_CACHE_WARM_DELAY_MS
          : getCacheWarmingDelayMs(fallbackTtlMs);
    } else {
      this.stop(
        request.options.cacheRetention === 'none'
          ? 'request disabled prompt caching'
          : 'cache lifetime unavailable',
      );
      return;
    }
    if (delayMs === undefined) {
      this.stop('cache lifetime unavailable');
      return;
    }
    const source = request.source ?? 'agent';
    this.run = {
      ...request,
      source,
      isCurrent,
      ttlMs,
      delayMs,
      ttlSource,
      consecutiveFailures: 0,
      refreshDeadlineAt: 0,
      startedAt: Date.now(),
      controller: new AbortController(),
      phase: 'streaming',
      nextWarmAt: 0,
      extensionOverride: false,
    };
    log.debug('cache warm scheduled', {
      source,
      provider: request.model.provider,
      model_id: request.model.id,
      ttl_ms: ttlMs,
      delay_ms: delayMs,
      ttl_source: ttlSource,
      ...(request.revision !== undefined
        ? { revision_head: request.revision.head, revision_edit_version: request.revision.editVersion }
        : {}),
    });
    this.schedule(this.run);
  }

  onAgentSettled(): void {
    const run = this.run;
    if (!run) return;
    const mode = this.getMode();
    if (mode === 'off') {
      this.stop('cache warming disabled');
      return;
    }
    if (mode === 'streaming') {
      this.stop('agent run settled');
      return;
    }
    const hasBg = this.facts.hasActiveBackgroundTasks?.() === true;
    if (mode === 'background') {
      if (!hasBg) {
        this.stop('agent run settled');
        return;
      }
      run.phase = 'background';
      const deadline = run.startedAt + MAX_WARMING_AGE_MS;
      if (run.nextWarmAt > deadline || Date.now() >= deadline) {
        this.stop('one-hour safety limit reached');
      }
      return;
    }
    if (hasBg) {
      run.phase = 'background';
      const deadline = run.startedAt + MAX_WARMING_AGE_MS;
      if (run.nextWarmAt > deadline || Date.now() >= deadline) {
        this.stop('one-hour safety limit reached');
      }
      return;
    }
    run.phase = 'idle';
    const deadline = run.startedAt + MAX_IDLE_WARMING_AGE_MS;
    if (run.nextWarmAt > deadline || Date.now() >= deadline) {
      this.stop('30-minute idle safety limit reached');
    }
  }

  /** Reconcile an active background-phase run after the session's active task count changes. */
  onBackgroundTasksChanged(activeCount?: number): void {
    const run = this.run;
    if (!run) return;
    const hasBg =
      activeCount !== undefined ? activeCount > 0 : this.facts.hasActiveBackgroundTasks?.() === true;
    if (run.phase !== 'background' || hasBg) return;
    if (this.getMode() === 'idle') {
      run.phase = 'idle';
      const deadline = run.startedAt + MAX_IDLE_WARMING_AGE_MS;
      if (run.nextWarmAt > deadline || Date.now() >= deadline) {
        this.stop('30-minute idle safety limit reached');
      }
      return;
    }
    this.stop('background tasks completed');
  }

  /** Reconcile an active run after the persisted warming mode changes. */
  onModeChanged(): void {
    const run = this.run;
    if (!run) return;
    const reason = this.getModeStopReason(run);
    if (reason) this.stop(reason);
  }

  cancel(): void {
    this.stop('inactive');
  }

  private clearRun(): void {
    const run = this.run;
    if (!run) return;
    this.run = undefined;
    if (run.timer) clearTimeout(run.timer);
    run.controller.abort();
  }

  private stop(
    reason: string,
    stopped?: Pick<CacheWarmingStatus, 'decision' | 'extensionOverride' | 'source'>,
  ): void {
    this.clearRun();
    this.inactive = { state: 'inactive', reason, ...stopped };
    log.debug('cache warm stopped', {
      reason,
      ...(stopped?.extensionOverride !== undefined ? { extension_override: stopped.extensionOverride } : {}),
    });
  }

  private schedule(run: ActiveRun): void {
    run.extensionOverride = false;
    run.nextWarmAt = Date.now() + run.delayMs;
    // A timer can run late after sleep or event-loop blockage. Keep half of
    // the planned pre-expiry margin for that delay and request dispatch; a
    // late refresh is likely a full-price cache write, not a cache warm.
    run.refreshDeadlineAt = run.nextWarmAt + Math.floor((run.ttlMs - run.delayMs) / 2);
    const deadline = run.startedAt + (run.phase === 'idle' ? MAX_IDLE_WARMING_AGE_MS : MAX_WARMING_AGE_MS);
    if (run.nextWarmAt > deadline || Date.now() >= deadline) {
      this.stop(run.phase === 'idle' ? '30-minute idle safety limit reached' : 'one-hour safety limit reached');
      return;
    }
    run.timer = setTimeout(() => void this.refresh(run), Math.max(0, run.nextWarmAt - Date.now()));
    run.timer.unref?.();
  }

  private async refresh(run: ActiveRun): Promise<void> {
    run.timer = undefined;
    if (!this.validateRun(run)) return;
    if (this.refreshDeadlineMissed(run)) return;
    const decision = this.evaluate(run);
    const { warmCost, missCost, continuationProbability } = decision;
    let action = decision.action;
    try {
      action = await this.decide({
        type: 'cache_warming_decision',
        warmCost,
        missCost,
        continuationProbability,
        action,
      });
    } catch {
      // Extension failures fall back to pi's own decision.
    }
    if (!this.validateRun(run) || this.refreshDeadlineMissed(run)) return;
    const extensionOverride = action !== decision.action;
    log.debug('cache warm decision', {
      action,
      warm_cost: warmCost,
      miss_cost: missCost,
      continuation_probability: continuationProbability,
      expected_savings: decision.expectedSavings,
      economics_available: decision.economicsAvailable,
      extension_override: extensionOverride,
      phase: run.phase,
    });
    if (action === 'stop') {
      const reason = extensionOverride
        ? 'stopped by extension'
        : decision.economicsAvailable
          ? 'expected savings below threshold'
          : run.ttlSource === 'observed' &&
              this.facts.lastPromptTokens() > 0 &&
              this.facts.hasObservedPromptCache?.() !== true
            ? 'no prompt cache observed'
            : 'cache economics unavailable';
      this.stop(reason, { decision, extensionOverride, source: run.source ?? 'agent' });
      return;
    }

    run.extensionOverride = extensionOverride;
    try {
      const normalizedHeaders = normalizeTurnPhaseHeaders(run.options.headers);
      const replayOptions: SimpleStreamOptions = {
        ...(Object.fromEntries(Object.entries(run.options)) as SimpleStreamOptions),
        ...(normalizedHeaders ? { headers: normalizedHeaders } : {}),
        maxTokens: 1,
        disableContinuation: true,
        maxRetries: 0,
        signal: run.controller.signal,
      };
      if (Object.prototype.hasOwnProperty.call(run.options, STRIP_HEADERS_SYMBOL)) {
        Object.defineProperty(replayOptions, STRIP_HEADERS_SYMBOL, {
          value: Reflect.get(run.options, STRIP_HEADERS_SYMBOL),
          enumerable: true,
          configurable: true,
        });
      }
      if (Object.prototype.hasOwnProperty.call(run.options, RAW_PAYLOAD_TRANSFORM_SYMBOL)) {
        const rawTransform = Reflect.get(run.options, RAW_PAYLOAD_TRANSFORM_SYMBOL) as
          | SimpleStreamOptions['onPayload']
          | undefined;
        if (rawTransform === undefined) {
          delete replayOptions.onPayload;
        } else {
          replayOptions.onPayload = rawTransform;
        }
      }
      Object.defineProperty(replayOptions, REQUEST_PURPOSE_SYMBOL, {
        value: CACHE_WARM_REQUEST_PURPOSE,
        enumerable: true,
        configurable: true,
      });
      const stream = await this.models.streamSimple(run.model, run.context, replayOptions);
      const message = await stream.result();
      if (!this.validateRun(run)) return;
      if (message.stopReason !== 'error' && message.stopReason !== 'aborted') {
        run.consecutiveFailures = 0;
        const record = await this.appendUsage({
          provider: message.provider,
          model: message.responseModel ?? message.model,
          usage: message.usage,
          ...(extensionOverride ? { note: 'extension override' } : {}),
        });
        log.info('cache warm refreshed', {
          provider: message.provider,
          model_id: message.responseModel ?? message.model,
          stop_reason: message.stopReason,
          cost_total: message.usage.cost.total,
          extension_override: extensionOverride,
        });
        if (record !== undefined && record !== null) this.onWarmed?.(record);
        if (run.ttlSource === 'observed' && (message.usage?.cacheRead ?? 0) <= 0) {
          this.stop('warm refresh missed cache', {
            decision,
            extensionOverride,
            source: run.source ?? 'agent',
          });
          return;
        }
      } else if (message.stopReason === 'error') {
        run.consecutiveFailures += 1;
        log.debug('cache warm refresh ended without success', {
          stop_reason: message.stopReason,
          consecutive_failures: run.consecutiveFailures,
        });
        if (run.ttlSource === 'observed' || run.consecutiveFailures >= 2) {
          this.stop('warm refresh failed');
          return;
        }
      } else {
        log.debug('cache warm refresh ended without success', { stop_reason: message.stopReason });
      }
    } catch (error) {
      // Cache warming is best-effort and must not affect the active agent run.
      log.warn('cache warm refresh failed', { err: error instanceof Error ? error : new Error(String(error)) });
      run.consecutiveFailures += 1;
      if (run.ttlSource === 'observed' || run.consecutiveFailures >= 2) {
        this.stop('warm refresh failed');
        return;
      }
    }
    if (this.run === run) this.schedule(run);
  }

  private refreshDeadlineMissed(run: ActiveRun): boolean {
    if (Date.now() <= run.refreshDeadlineAt) return false;
    this.stop('cache refresh deadline missed');
    return true;
  }

  private validateRun(run: ActiveRun): boolean {
    if (this.run !== run) return false;
    const reason = this.getModeStopReason(run) ?? (!run.isCurrent() ? 'conversation context changed' : undefined);
    if (!reason) return true;
    this.stop(reason);
    return false;
  }

  private getModeStopReason(run: ActiveRun): string | undefined {
    const mode = this.getMode();
    if (mode === 'off') return 'cache warming disabled';
    if (mode === 'streaming' && run.phase !== 'streaming') return 'agent run settled';
    if (mode === 'background' && run.phase === 'idle') return 'agent run settled';
    if (
      run.phase === 'background' &&
      this.facts.hasActiveBackgroundTasks &&
      !this.facts.hasActiveBackgroundTasks()
    ) {
      if (mode === 'idle') {
        run.phase = 'idle';
        const deadline = run.startedAt + MAX_IDLE_WARMING_AGE_MS;
        if (run.nextWarmAt > deadline || Date.now() >= deadline) {
          return '30-minute idle safety limit reached';
        }
      } else {
        return 'background tasks completed';
      }
    }
    return undefined;
  }

  private evaluate(run: ActiveRun, phase: CacheWarmingPhase = run.phase): CacheWarmingDecision {
    const model = run.model;
    const promptTokens = this.facts.lastPromptTokens();
    const continuationProbability = phase === 'idle' ? IDLE_CONTINUATION_PROBABILITY : 1;
    if (run.ttlSource === 'observed' && this.facts.hasObservedPromptCache?.() !== true) {
      return {
        phase,
        warmCost: 0,
        missCost: 0,
        continuationProbability,
        expectedSavings: 0,
        economicsAvailable: false,
        action: 'stop',
      };
    }
    const cacheHitCost = price(model, { cacheRead: promptTokens });
    const cacheMissCost = price(
      model,
      model.cost.cacheWrite > 0 ? { cacheWrite: promptTokens } : { input: promptTokens },
    );
    const warmCost = price(model, { cacheRead: promptTokens, output: 1 });
    const missCost = Math.max(0, cacheMissCost - cacheHitCost);
    const expectedSavings = continuationProbability * missCost - warmCost;
    const hasPricing = cacheHitCost > 0 || cacheMissCost > 0;
    let economicsAvailable = false;
    let action: CacheWarmingAction = 'stop';
    if (promptTokens > 0 && hasPricing) {
      economicsAvailable = true;
      const meetsDollarFloor = expectedSavings >= CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS;
      const meetsBackgroundRoi =
        this.getMode() === 'background' &&
        phase !== 'idle' &&
        promptTokens >= MIN_BACKGROUND_WARM_PROMPT_TOKENS &&
        expectedSavings > 0;
      action = meetsDollarFloor || meetsBackgroundRoi ? 'warm' : 'stop';
    } else if (
      promptTokens > 0 &&
      !hasPricing &&
      this.getMode() === 'background' &&
      phase !== 'idle' &&
      this.facts.hasObservedPromptCache?.() === true
    ) {
      economicsAvailable = true;
      action = promptTokens >= MIN_BACKGROUND_WARM_PROMPT_TOKENS ? 'warm' : 'stop';
    }
    return {
      phase,
      warmCost,
      missCost,
      continuationProbability,
      expectedSavings,
      economicsAvailable,
      action,
    };
  }
}

function normalizeTurnPhaseHeaders(
  headers: SimpleStreamOptions['headers'],
): SimpleStreamOptions['headers'] | undefined {
  if (!headers) return undefined;
  let normalized: Record<string, string | null> | undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (/^x-mavis-turn-phase$/i.test(key) && value === 'initial') {
      normalized ??= { ...headers };
      normalized[key] = 'iteration';
    }
  }
  return normalized;
}

function formatDollars(value: number): string {
  return value < 0 ? `-$${Math.abs(value).toFixed(3)}` : `$${value.toFixed(3)}`;
}

function formatCacheWarmingEconomics(decision: CacheWarmingDecision): string {
  if (!decision.economicsAvailable) return 'cache economics unavailable';
  const probability = Math.round(decision.continuationProbability * 100);
  const probabilityText =
    decision.phase === 'streaming'
      ? `${probability}% continuation probability while agent is running`
      : decision.phase === 'background'
        ? `${probability}% continuation probability while background tasks are running`
        : `${probability}% continuation probability`;
  if (decision.warmCost === 0 && decision.missCost === 0) {
    return `${probabilityText}, observed prompt cache active`;
  }
  const threshold =
    decision.phase !== 'idle' &&
    decision.action === 'warm' &&
    decision.expectedSavings > 0 &&
    decision.expectedSavings < CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS
      ? 0
      : CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS;
  const comparison = decision.action === 'warm' ? (threshold === 0 ? '>' : '>=') : '<';
  return `${probabilityText}, expected savings ${formatDollars(decision.expectedSavings)} ${comparison} $${threshold.toFixed(3)}`;
}

function formatCacheWarmingDecisionTime(nextWarmAt: number | undefined, now: number): string {
  if (nextWarmAt === undefined || nextWarmAt <= now) return 'Decision now';
  let remainingSeconds = Math.ceil((nextWarmAt - now) / 1000);
  const hours = Math.floor(remainingSeconds / 3600);
  remainingSeconds %= 3600;
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return `Decision in ${parts.join(' ')}`;
}

/** One-line status for `/session`. */
export function formatCacheWarmingStatus(status: CacheWarmingStatus, now: number = Date.now()): string {
  const decision = status.decision;
  // A decision is attached once pi (or an extension) acted on it; "inactive"
  // without one never got that far.
  if (!decision || (status.state === 'inactive' && !decision.economicsAvailable && !status.extensionOverride)) {
    return `Inactive (${status.reason ?? 'unknown reason'})`;
  }
  const details = status.extensionOverride
    ? `extension override, ${formatCacheWarmingEconomics(decision)}`
    : `${formatCacheWarmingEconomics(decision)} -> ${decision.action}`;
  if (status.state === 'inactive') return `Stopped (${details})`;
  if (status.state === 'refreshing') return `Warming cache (${details})`;
  return `${formatCacheWarmingDecisionTime(status.nextWarmAt, now)} (${details})`;
}
