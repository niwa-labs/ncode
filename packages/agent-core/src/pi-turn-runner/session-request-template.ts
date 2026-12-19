/**
 * Canonical frozen request template for one live session turn, plus the two
 * explicit constructor helpers for derived LLM calls:
 *
 * - {@link deriveForkedRequest}: prefix-sharing derived calls on the SAME model
 *   (compaction checkpoints, request forks, cache-warmed suggestions). Inherits
 *   every cache-relevant parameter verbatim from the template, tags a non-agent
 *   purpose so CacheWarmer ignores it, strips `cache_control` from appended
 *   prompt messages (`skipCacheWrite`), and guards Anthropic budget-thinking
 *   `maxTokens` against clamping below `budget + 1`.
 * - {@link deriveIsolatedRequest}: explicit clean breaks (dedicated compaction
 *   model, Advisor, overflow/rejection fallback, titles, verifiers, memory).
 *   Never leaks the bare Turn `sessionId` or shared prefix, keeps
 *   `X-Mavis-Session-Id` aligned with `sessionId`, binds `payloadTransform`
 *   strictly to the target model, and routes through `composeStreamFn`.
 */

import type { StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  normalizeContext,
  type Api,
  type CacheRetention,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type TranscriptContext,
} from '@earendil-works/pi-ai';

import { composeStreamFn, LLM_STRIP_HEADERS } from './llm.js';
import { withTurnRequestPhase, type TurnRequestPhase } from './turn-timing.js';
import type { LLMModelConfig } from './types.js';
import type { PiBeforeLlmCallHookInput } from './hooks.js';

/** Purpose label stamped on derived requests so CacheWarmer ignores non-agent calls. */
export type DerivedRequestPurpose =
  | 'compaction'
  | 'suggestion'
  | 'advisor'
  | 'title'
  | 'verifier'
  | 'memory'
  | 'auxiliary';

export type RequestPurpose = 'agent' | DerivedRequestPurpose;

/**
 * Shared cross-package symbol key (matching `@mavis/prompt-cache`'s
 * `withCacheWarming` check without introducing a package dependency cycle).
 * Enumerable so wrapper object spreads preserve it; symbols never serialize
 * into JSON or provider HTTP payloads.
 */
export const LLM_REQUEST_PURPOSE = Symbol.for('mavis.llm.requestPurpose');

/** Read the stamped {@link RequestPurpose} from stream options, if any. */
export function readRequestPurpose(options: unknown): RequestPurpose | undefined {
  if (!options || typeof options !== 'object') return undefined;
  const value: unknown = Reflect.get(options, LLM_REQUEST_PURPOSE);
  if (
    value === 'agent' ||
    value === 'compaction' ||
    value === 'suggestion' ||
    value === 'advisor' ||
    value === 'title' ||
    value === 'verifier' ||
    value === 'memory' ||
    value === 'auxiliary'
  ) {
    return value;
  }
  return undefined;
}

/** Attach {@link RequestPurpose} as an enumerable symbol property on stream options. */
export function stampRequestPurpose<T extends object>(options: T, purpose: RequestPurpose): T {
  Object.defineProperty(options, LLM_REQUEST_PURPOSE, {
    value: purpose,
    enumerable: true,
    configurable: true,
  });
  return options;
}

/** Canonical `provider/model` key. */
export function requestModelKey(model: Pick<Model<Api>, 'provider' | 'id'>): string {
  return `${model.provider}/${model.id}`;
}

/**
 * Resolve `cacheRetention` explicitly to `'none' | 'short' | 'long'` (never `undefined`).
 *
 * Precedence: explicit config -> `PI_CACHE_RETENTION === 'long'` -> `'short'`.
 * When `model.compat.supportsLongCacheRetention === false`, `'long'` is clamped
 * down to `'short'`.
 */
export function resolveExplicitCacheRetention(input: {
  readonly explicit?: CacheRetention;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly model?: Pick<Model<Api>, 'compat'>;
}): CacheRetention {
  const raw: CacheRetention =
    input.explicit !== undefined
      ? input.explicit
      : input.env?.PI_CACHE_RETENTION === 'long'
        ? 'long'
        : 'short';
  const compat = input.model?.compat as { readonly supportsLongCacheRetention?: boolean } | undefined;
  if (raw === 'long' && compat?.supportsLongCacheRetention === false) {
    return 'short';
  }
  return raw;
}

/** Frozen immutable snapshot of one live turn's cache-relevant request configuration. */
export interface SessionRequestTemplate {
  readonly generation: number;
  readonly model: Model<Api>;
  readonly modelKey: string;
  readonly sessionId: string;
  readonly cacheRetention: CacheRetention;
  readonly thinkingLevel: ThinkingLevel;
  readonly thinkingBudgets?: SimpleStreamOptions['thinkingBudgets'];
  readonly thinkingRequestPatch?: Readonly<Record<string, unknown>>;
  readonly systemPrompt: string;
  readonly tools: readonly Tool[];
  readonly headers: Readonly<Record<string, string>>;
  readonly apiKey?: string;
  readonly maxTokens?: number;
  readonly samplingParams?: SimpleStreamOptions['samplingParams'];
  readonly payloadTransform?: SimpleStreamOptions['onPayload'];
  readonly maxRequestBodyBytes?: number;
  readonly fetch?: SimpleStreamOptions['fetch'];
  readonly turnPhaseHeader?: string;
  /**
   * Composed via `composeStreamFn`, NOT wrapped in `withCacheWarming`, so
   * derived calls can never refresh or clobber main-turn warmer state.
   */
  readonly streamFn: StreamFn;
}

export interface SessionRequestTemplateInput {
  readonly generation?: number;
  readonly model: Model<Api>;
  readonly sessionId: string;
  readonly cacheRetention?: CacheRetention;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly thinkingLevel?: ThinkingLevel;
  readonly thinkingBudgets?: SimpleStreamOptions['thinkingBudgets'];
  readonly thinkingRequestPatch?: Readonly<Record<string, unknown>>;
  readonly systemPrompt: string;
  readonly tools?: readonly Tool[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly apiKey?: string;
  readonly maxTokens?: number;
  readonly samplingParams?: SimpleStreamOptions['samplingParams'];
  readonly payloadTransform?: SimpleStreamOptions['onPayload'];
  readonly maxRequestBodyBytes?: number;
  readonly fetch?: SimpleStreamOptions['fetch'];
  readonly turnPhaseHeader?: string;
  /** Pre-composed streamFn (without `withCacheWarming`); composed via `composeStreamFn` when omitted. */
  readonly streamFn?: StreamFn;
  /** Raw `LLMModelConfig` used to compose `streamFn` when `streamFn` is omitted. */
  readonly llm?: LLMModelConfig;
}

/** Build a deeply-shallow-frozen canonical {@link SessionRequestTemplate}. */
export function createSessionRequestTemplate(
  input: SessionRequestTemplateInput,
): SessionRequestTemplate {
  const modelKey = requestModelKey(input.model);
  const cacheRetention = resolveExplicitCacheRetention({
    explicit: input.cacheRetention ?? input.llm?.cacheRetention,
    env: input.env ?? process.env,
    model: input.model,
  });
  const headers = Object.freeze({ ...(input.headers ?? {}) });
  const tools = Object.freeze([...(input.tools ?? [])]);
  const thinkingBudgets = input.thinkingBudgets
    ? Object.freeze({ ...input.thinkingBudgets })
    : undefined;
  const thinkingRequestPatch = input.thinkingRequestPatch
    ? Object.freeze({ ...input.thinkingRequestPatch })
    : undefined;
  const samplingParams = input.samplingParams
    ? Object.freeze(structuredClone(input.samplingParams))
    : undefined;
  const streamFn =
    input.streamFn ??
    composeStreamFn(
      input.llm
        ? { ...input.llm, cacheRetention }
        : {
            model: input.model,
            cacheRetention,
            ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
            ...(Object.keys(headers).length > 0 ? { headers: { ...headers } } : {}),
            ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
            ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
          },
    );

  const template: SessionRequestTemplate = {
    generation: input.generation ?? 0,
    model: input.model,
    modelKey,
    sessionId: input.sessionId,
    cacheRetention,
    thinkingLevel: input.thinkingLevel ?? 'off',
    ...(thinkingBudgets !== undefined ? { thinkingBudgets } : {}),
    ...(thinkingRequestPatch !== undefined ? { thinkingRequestPatch } : {}),
    systemPrompt: input.systemPrompt,
    tools,
    headers,
    ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
    ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    ...(samplingParams !== undefined ? { samplingParams } : {}),
    ...(input.payloadTransform !== undefined ? { payloadTransform: input.payloadTransform } : {}),
    ...(input.maxRequestBodyBytes !== undefined
      ? { maxRequestBodyBytes: input.maxRequestBodyBytes }
      : {}),
    ...(input.fetch !== undefined ? { fetch: input.fetch } : {}),
    ...(input.turnPhaseHeader !== undefined ? { turnPhaseHeader: input.turnPhaseHeader } : {}),
    streamFn,
  };
  return Object.freeze(template);
}

/** Build a {@link SessionRequestTemplate} from a `PiBeforeLlmCallHookInput`. */
export function templateFromBeforeLlmCall(
  input: PiBeforeLlmCallHookInput,
  overrides?: {
    readonly generation?: number;
    readonly streamFn?: StreamFn;
    readonly payloadTransform?: SimpleStreamOptions['onPayload'];
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): SessionRequestTemplate {
  return createSessionRequestTemplate({
    generation: overrides?.generation ?? 0,
    model: input.model,
    sessionId: input.sessionId,
    cacheRetention: input.cacheRetention,
    env: overrides?.env,
    thinkingLevel: input.thinkingLevel,
    thinkingBudgets: input.thinkingBudgets,
    thinkingRequestPatch: input.thinkingRequestPatch,
    systemPrompt: input.systemPrompt ?? '',
    tools: input.tools ?? [],
    headers: input.headers,
    apiKey: input.apiKey,
    maxTokens: input.maxTokens,
    samplingParams: input.samplingParams,
    payloadTransform:
      overrides?.payloadTransform ?? input.auxiliaryPayloadTransform ?? input.payloadTransform,
    maxRequestBodyBytes: input.maxSerializedInputBytes,
    streamFn: overrides?.streamFn ?? input.streamFn,
  });
}

/**
 * A prepared request produced by {@link deriveForkedRequest} or
 * {@link deriveIsolatedRequest}.
 */
export interface DerivedLLMRequest {
  readonly kind: 'forked' | 'isolated';
  readonly purpose: DerivedRequestPurpose;
  readonly model: Model<Api>;
  readonly modelKey: string;
  readonly streamFn: StreamFn;
  readonly context?: TranscriptContext;
  readonly options: SimpleStreamOptions;
}

export interface DeriveForkedRequestOptions {
  /** Non-agent purpose tag; `'agent'` is forbidden so CacheWarmer ignores this call. */
  readonly purpose: DerivedRequestPurpose;
  /** Conversation messages (without system prompt; template's system prompt and tools are injected verbatim). */
  readonly messages?: readonly Message[];
  /** Already-built context (when callers projected custom message arrays). */
  readonly context?: TranscriptContext;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  readonly onPayload?: SimpleStreamOptions['onPayload'];
  readonly onResponse?: SimpleStreamOptions['onResponse'];
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  /**
   * Strip `cache_control` from the trailing appended prompt message(s) so the
   * call reads the cached prefix without paying cache-write on ephemeral text.
   * Defaults to `true`.
   */
  readonly skipCacheWrite?: boolean;
  /** Number of trailing messages to strip `cache_control` from when `skipCacheWrite` is true (default `1`). */
  readonly appendedMessageCount?: number;
  /** Optional turn phase header stamp (`'compaction'`, etc.). */
  readonly turnPhase?: TurnRequestPhase;
  /** Additional non-cache-breaking symbol properties or retry hooks merged onto options. */
  readonly extraOptions?: Readonly<Record<PropertyKey, unknown>>;
}

/**
 * Derive a prefix-sharing request on the SAME model as `template`.
 *
 * Inherits every cache-relevant field verbatim (`model`, `sessionId`,
 * `cacheRetention`, `thinkingLevel`, `thinkingBudgets`, `thinkingRequestPatch`,
 * `systemPrompt`, `tools`, `headers`, `apiKey`, `samplingParams`,
 * `payloadTransform`, `fetch`, `streamFn`).
 */
export function deriveForkedRequest(
  template: SessionRequestTemplate,
  options: DeriveForkedRequestOptions,
): DerivedLLMRequest {
  if ((options.purpose as string) === 'agent') {
    throw new TypeError('deriveForkedRequest cannot use purpose "agent"');
  }
  const skipCacheWrite = options.skipCacheWrite !== false;
  const appendedCount = Math.max(0, options.appendedMessageCount ?? 1);
  const guardedMaxTokens = enforceThinkingBudgetMaxTokens(
    options.maxTokens ?? template.maxTokens,
    template.thinkingLevel,
    template.thinkingBudgets,
  );
  const baseTransform = template.payloadTransform;
  const callerTransform = options.onPayload;
  const onPayload: SimpleStreamOptions['onPayload'] = async (payload, model) => {
    let current = (await baseTransform?.(payload, model)) ?? payload;
    if (callerTransform) {
      current = (await callerTransform(current, model)) ?? current;
    }
    if (skipCacheWrite && appendedCount > 0) {
      stripCacheControlFromAppendedMessages(current, appendedCount);
    }
    applyPayloadThinkingBudgetMaxTokensGuard(current);
    return current;
  };

  const streamOptions: SimpleStreamOptions = {
    ...(options.extraOptions ?? {}),
    sessionId: template.sessionId,
    cacheRetention: template.cacheRetention,
    ...(template.model.reasoning && template.thinkingLevel !== 'off'
      ? { reasoning: template.thinkingLevel }
      : {}),
    ...(template.thinkingBudgets ? { thinkingBudgets: { ...template.thinkingBudgets } } : {}),
    ...(template.apiKey !== undefined ? { apiKey: template.apiKey } : {}),
    ...(Object.keys(template.headers).length > 0 ? { headers: { ...template.headers } } : {}),
    ...(template.samplingParams !== undefined
      ? { samplingParams: structuredClone(template.samplingParams) }
      : {}),
    ...(template.fetch !== undefined ? { fetch: template.fetch } : {}),
    ...(guardedMaxTokens !== undefined ? { maxTokens: guardedMaxTokens } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.onResponse !== undefined ? { onResponse: options.onResponse } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    onPayload,
  };
  stampRequestPurpose(streamOptions, options.purpose);

  const streamFn = options.turnPhase
    ? withTurnRequestPhase(template.streamFn, () => options.turnPhase!, template.turnPhaseHeader)
    : template.streamFn;

  const context =
    options.context ??
    (options.messages !== undefined
      ? normalizeContext({
          systemPrompt: template.systemPrompt,
          messages: [...options.messages],
          tools: [...template.tools],
        })
      : undefined);

  return {
    kind: 'forked',
    purpose: options.purpose,
    model: template.model,
    modelKey: template.modelKey,
    streamFn,
    ...(context !== undefined ? { context } : {}),
    options: streamOptions,
  };
}

/** Target model configuration for {@link deriveIsolatedRequest}. */
export interface IsolatedRequestTarget extends LLMModelConfig {
  readonly thinkingBudgets?: SimpleStreamOptions['thinkingBudgets'];
  readonly thinkingRequestPatch?: Readonly<Record<string, unknown>>;
  readonly samplingParams?: SimpleStreamOptions['samplingParams'];
}

export interface DeriveIsolatedRequestOptions {
  readonly purpose: DerivedRequestPurpose;
  /**
   * Base session ID used together with `cacheKeySuffix` to derive an isolated
   * cache key (e.g., `${baseSessionId}:advisor`). Never passed through bare.
   */
  readonly baseSessionId?: string;
  /**
   * Explicit suffix appended to `baseSessionId` (e.g., `'advisor'`). Sets BOTH
   * `sessionId` AND `headers['X-Mavis-Session-Id']` to `${baseSessionId}:${suffix}`.
   */
  readonly cacheKeySuffix?: string;
  /**
   * Explicit already-isolated session ID (e.g., `summary-<uuid>` or
   * `memory-v2:global-model-anchor`). Must not equal `forbiddenSessionId`.
   */
  readonly sessionId?: string;
  /** Guard against accidentally leaking a Turn's bare `sessionId` on an isolated call. */
  readonly forbiddenSessionId?: string;
  /** Override retention for this isolated call (e.g. `'none'` for cold fallback). */
  readonly cacheRetention?: CacheRetention;
  /** Environment used when resolving fallback `cacheRetention`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Override thinking level for this isolated call (defaults to target's `thinkingLevel`). */
  readonly thinkingLevel?: ThinkingLevel;
  readonly maxTokens?: number;
  readonly systemPrompt?: string;
  readonly messages?: readonly Message[];
  readonly tools?: readonly Tool[];
  readonly context?: TranscriptContext;
  readonly signal?: AbortSignal;
  readonly onPayload?: SimpleStreamOptions['onPayload'];
  readonly onResponse?: SimpleStreamOptions['onResponse'];
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly turnPhase?: TurnRequestPhase;
  /** Pre-composed streamFn (e.g. already wrapped with `withLLMRetry`); skips `composeStreamFn`. */
  readonly streamFn?: StreamFn;
  /** Extra symbol properties / retry observers merged onto options. */
  readonly extraOptions?: Readonly<Record<PropertyKey, unknown>>;
}

/**
 * Derive an explicitly isolated request for a clean break (dedicated compaction
 * model, Advisor, overflow/rejection fallback, titles, verifiers, memory).
 *
 * - Never leaks the bare Turn `sessionId` or `shared_prefix`.
 * - When `cacheKeySuffix` is provided, sets BOTH `sessionId` AND
 *   `headers['X-Mavis-Session-Id']` to `${baseSessionId}:${cacheKeySuffix}`.
 * - When `cacheRetention === 'none'` and no `cacheKeySuffix` is provided, omits
 *   `sessionId` and removes `X-Mavis-Session-Id` from headers (unless an
 *   explicit non-forbidden `sessionId` is supplied).
 * - Strictly binds `payloadTransform` to `target.payloadTransform` (never a
 *   different model's transform).
 * - Always routes through `composeStreamFn` (unless a pre-composed `streamFn`
 *   is provided) + `withTurnRequestPhase` when `turnPhase` is set.
 */
export function deriveIsolatedRequest(
  target: IsolatedRequestTarget,
  options: DeriveIsolatedRequestOptions,
): DerivedLLMRequest {
  if ((options.purpose as string) === 'agent') {
    throw new TypeError('deriveIsolatedRequest cannot use purpose "agent"');
  }
  const cacheRetention = resolveExplicitCacheRetention({
    explicit: options.cacheRetention ?? target.cacheRetention,
    env: options.env ?? process.env,
    model: target.model,
  });
  const effectiveSessionId = resolveIsolatedSessionId(options, cacheRetention);
  const headers = rewriteSessionIdHeader(target.headers, effectiveSessionId);
  const thinkingLevel = options.thinkingLevel ?? target.thinkingLevel ?? 'off';
  const maxTokens = options.maxTokens ?? target.maxTokens;
  const targetTransform = target.payloadTransform;
  const callerTransform = options.onPayload;
  const onPayload: SimpleStreamOptions['onPayload'] | undefined =
    targetTransform || callerTransform
      ? async (payload, model) => {
          const transformed = (await targetTransform?.(payload, model)) ?? payload;
          if (!callerTransform) return transformed;
          return (await callerTransform(transformed, model)) ?? transformed;
        }
      : undefined;

  const streamOptions: SimpleStreamOptions = {
    ...(options.extraOptions ?? {}),
    cacheRetention,
    ...(effectiveSessionId !== undefined ? { sessionId: effectiveSessionId } : {}),
    ...(target.model.reasoning && thinkingLevel !== 'off' ? { reasoning: thinkingLevel } : {}),
    ...(target.thinkingBudgets ? { thinkingBudgets: { ...target.thinkingBudgets } } : {}),
    ...(target.apiKey !== undefined ? { apiKey: target.apiKey } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(target.samplingParams !== undefined
      ? { samplingParams: structuredClone(target.samplingParams) }
      : {}),
    ...(target.fetch !== undefined ? { fetch: target.fetch } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.onResponse !== undefined ? { onResponse: options.onResponse } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(onPayload !== undefined ? { onPayload } : {}),
  };
  stampRequestPurpose(streamOptions, options.purpose);
  if (effectiveSessionId === undefined) {
    stampStrippedHeaders(streamOptions, ['x-mavis-session-id']);
  }

  const composed =
    options.streamFn ??
    composeStreamFn({
      ...target,
      cacheRetention,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
  const streamFn = options.turnPhase
    ? withTurnRequestPhase(composed, () => options.turnPhase!, target.turnPhaseHeader)
    : composed;

  const context =
    options.context ??
    (options.messages !== undefined || options.systemPrompt !== undefined
      ? normalizeContext({
          ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
          messages: [...(options.messages ?? [])],
          ...(options.tools !== undefined ? { tools: [...options.tools] } : {}),
        })
      : undefined);

  return {
    kind: 'isolated',
    purpose: options.purpose,
    model: target.model,
    modelKey: requestModelKey(target.model),
    streamFn,
    ...(context !== undefined ? { context } : {}),
    options: streamOptions,
  };
}

function resolveIsolatedSessionId(
  options: DeriveIsolatedRequestOptions,
  cacheRetention: CacheRetention,
): string | undefined {
  if (options.cacheKeySuffix) {
    const suffix = options.cacheKeySuffix.replace(/^:+/, '');
    const base = options.baseSessionId ?? options.sessionId;
    if (!base) return undefined;
    const suffixed = `${base}:${suffix}`;
    if (options.forbiddenSessionId && suffixed === options.forbiddenSessionId) {
      throw new TypeError('Isolated request sessionId must not equal the bare Turn sessionId');
    }
    return suffixed;
  }
  if (options.sessionId !== undefined) {
    if (options.forbiddenSessionId && options.sessionId === options.forbiddenSessionId) {
      throw new TypeError('Isolated request sessionId must not equal the bare Turn sessionId');
    }
    return options.sessionId;
  }
  if (cacheRetention === 'none') return undefined;
  if (options.baseSessionId) return `${options.baseSessionId}:${options.purpose}`;
  return undefined;
}

/**
 * Rewrite `X-Mavis-Session-Id` (case-insensitive) to `sessionId`, or strip it
 * completely when `sessionId` is `undefined`.
 */
export function rewriteSessionIdHeader(
  headers: Readonly<Record<string, string>> | undefined,
  sessionId: string | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  let matched = false;
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === 'x-mavis-session-id') {
        if (sessionId !== undefined && !matched) {
          result[key] = sessionId;
          matched = true;
        }
        continue;
      }
      result[key] = value;
    }
  }
  if (sessionId !== undefined && !matched) {
    result['X-Mavis-Session-Id'] = sessionId;
  }
  return result;
}

function stampStrippedHeaders<T extends object>(options: T, names: readonly string[]): T {
  const existing: unknown = Reflect.get(options, LLM_STRIP_HEADERS);
  const merged = new Set<string>(
    Array.isArray(existing)
      ? existing.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [],
  );
  for (const name of names) merged.add(name.toLowerCase());
  Object.defineProperty(options, LLM_STRIP_HEADERS, {
    value: [...merged],
    enumerable: true,
    configurable: true,
  });
  return options;
}

/**
 * Ensure `maxTokens` is never clamped below `thinkingBudget + 1` when
 * budget-based thinking is active (Anthropic rejects `max_tokens <= budget_tokens`).
 */
export function enforceThinkingBudgetMaxTokens(
  maxTokens: number | undefined,
  thinkingLevel: ThinkingLevel,
  thinkingBudgets: SimpleStreamOptions['thinkingBudgets'] | undefined,
): number | undefined {
  if (maxTokens === undefined || thinkingLevel === 'off' || !thinkingBudgets) return maxTokens;
  const budget = (thinkingBudgets as Readonly<Record<string, number | undefined>>)[thinkingLevel];
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) return maxTokens;
  return Math.max(maxTokens, Math.floor(budget) + 1);
}

/** Guard an already-built provider payload (e.g. Anthropic `thinking.budget_tokens`). */
function applyPayloadThinkingBudgetMaxTokensGuard(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const thinking = Reflect.get(payload, 'thinking');
  if (!thinking || typeof thinking !== 'object') return;
  if (Reflect.get(thinking, 'type') !== 'enabled') return;
  const budget = Reflect.get(thinking, 'budget_tokens');
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) return;
  const minMaxTokens = Math.floor(budget) + 1;
  const current = Reflect.get(payload, 'max_tokens');
  if (typeof current === 'number' && current < minMaxTokens) {
    Reflect.set(payload, 'max_tokens', minMaxTokens);
  }
}

/**
 * Strip `cache_control` from the trailing `appendedCount` message(s) of a
 * provider payload so ephemeral appended prompts read the cached prefix
 * without triggering a new cache write.
 */
export function stripCacheControlFromAppendedMessages(
  payload: unknown,
  appendedCount: number,
): boolean {
  if (!payload || typeof payload !== 'object' || appendedCount <= 0) return false;
  const messages = Reflect.get(payload, 'messages');
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const start = Math.max(0, messages.length - appendedCount);
  for (let i = start; i < messages.length; i += 1) {
    messages[i] = stripCacheControl(messages[i]);
  }
  return true;
}

function stripCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCacheControl);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'cache_control') continue;
    out[key] = stripCacheControl(item);
  }
  return out;
}
