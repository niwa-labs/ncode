import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import type {
  LLMCallLease,
  LLMCallLifecycle,
  LLMCallLifecycleDecision,
  LLMCallLifecycleFailureInput,
} from '@mavis/agent-core/pi-turn-runner';
import type { LLMMetricErrorKind } from '@mavis/shared/llm-error-classifier';

import { parseByokErrorMessage } from './byok-error-attribution.js';
import type { ApiKeyRestReason, ByokKeyPool, ResolvedPoolApiKey } from './byok-key-pool.js';

export const BYOK_API_KEYS_RESTING_CODE = 'BYOK_API_KEYS_RESTING';

export class ByokApiKeysRestingError extends Error {
  override readonly name = 'ByokApiKeysRestingError';
  readonly code = BYOK_API_KEYS_RESTING_CODE;

  constructor(
    readonly provider: string,
    readonly until?: number,
  ) {
    const suffix = until !== undefined ? ` until ${new Date(until).toISOString()}` : '';
    super(`${BYOK_API_KEYS_RESTING_CODE}: every API key of "${provider}" is resting${suffix}`);
  }
}

export interface ByokKeyRotationLifecycleInput {
  readonly pool: ByokKeyPool;
  readonly providerKey: string;
  readonly providerName: string;
  readonly keys: readonly ResolvedPoolApiKey[];
}

export type ByokFailureCategory =
  | 'restricted'
  | 'overflow'
  | 'quota'
  | 'credit'
  | 'rate-limit'
  | 'model'
  | 'credential'
  | 'network'
  | 'other';

export interface ClassifiedByokFailure {
  readonly kind: ByokFailureCategory;
  readonly status?: number;
  readonly retryAtMs?: number;
}

interface NormalizedFailure {
  readonly status?: number;
  readonly text: string;
  readonly headers?: Readonly<Record<string, string>>;
}

interface RotationDecision {
  readonly reason: ApiKeyRestReason;
  readonly credit?: true;
}

const MAX_ERROR_TEXT_BYTES = 16 * 1024;
const MAX_RETRY_AT_HORIZON_MS = 10_080 * 60_000;
const UTC_PLUS_8_OFFSET_MS = 480 * 60_000;

const CREDIT_PATTERN =
  /insufficient.?(balance|credit|fund)|balance(?!r)|credit|billing|payment|arrear|overdue|suspended|余额|欠费|充值|账户.*(不足|停)/i;
const STRICT_CREDIT_PATTERN =
  /insufficient.?(balance|credit|fund)|\bcredits? (are )?exhausted\b|余额不足|欠费|请充值/i;
const QUOTA_PATTERN =
  /quota|usage.?limit|out of budget|budget (exceeded|exhausted)|limit.?reached|hit your .*limit|limit.{0,24}resets|exceeded.*(plan|limit)|额度|用量|套餐|上限|限额/i;
const RATE_LIMIT_PATTERN =
  /rate.?limit|too many requests|per.?(second|sec|minute|min)\b|\b[rt]pm\b|频率|太频繁|请求过于频繁/i;
const QUOTA_429_PATTERN =
  /quota|usage.?limit|hit your .*limit|limit.{0,24}resets|per.?(day|week|month)|daily|weekly|monthly|额度|用量|套餐|限额已用完/i;
const HARD_QUOTA_PATTERN = /limit reached\|\d{10}\b|usage_limit_reached|RESOURCE_EXHAUSTED/i;
const LIMIT_REACHED_EPOCH_PATTERN = /limit reached\|(\d{10})\b/i;
const RESET_WITH_TZ_PATTERN =
  /(?:\bresets? at|将在|将于)\s*(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})\s*(?:UTC|GMT)([+-])(\d{1,2})(?::?(\d{2}))?(?:\s*(?:重置|[,.;，。；]))/i;
const RESET_NAIVE_UTC8_PATTERN =
  /(?:\bYour limit will reset at|您的限额将在)\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(\s*\S{0,3})/u;
const TRY_AGAIN_IN_PATTERN =
  /\btry again in (?:(\d+)\s*d(?:ays?)?\b\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\b\s*)?(?:(\d+)\s*m(?:in(?:utes?|s)?)?\b)?/iu;
const RESTRICTED_PATTERN =
  /workbuddy_account_restricted|account has been restricted due to unusual activity|账号存在异常行为|帳號存在異常行為|已被限制使用/iu;
const LIMIT_WORD_PATTERN =
  /quota|insufficient|balance|credit|billing|out of budget|budget (exceeded|exhausted)|exceeded|rate.?limit|usage.?limit|limit.?reached|hit your .*limit|limit.{0,24}resets|too many requests|overloaded|余额|额度|欠费|限流|频率|套餐|用量|上限/i;
const MODEL_403_PATTERN =
  /model.{0,80}(not (supported|accessible|available|found|enabled|allowed)|unsupported|does ?n[o']t exist|unknown|invalid)|(no such|unknown|invalid|unsupported) model|model_not_found|not have access to (the )?model|模型.{0,12}(不存在|不支持|无权|未开通)/i;
const MODEL_404_PATTERN =
  /model_not_found|model.{0,80}(not found|does ?n[o']t exist)|模型.{0,12}不存在/i;
const CHANNEL_403_PATTERN = /unapproved channel|illegal api invocation/i;
const OVERFLOW_PATTERN = new RegExp(
  [
    "context_length_exceeded|prompt is too long|input is too long|(exceeds?|exceeded|over|beyond)( the)?( model'?s?)?( maximum)? context",
    'context (length|limit|window) (exceeded|is exceeded)|maximum context length|too many (input |prompt )?tokens',
    '\u4E0A\u4E0B\u6587(\u957F\u5EA6)?(\u8D85|\u8FC7\u957F)|\u8D85(\u8FC7|\u51FA)(\u4E86)?(\u6A21\u578B)?(\u7684)?(\u6700\u5927)?\u4E0A\u4E0B\u6587',
    "input token count.*exceeds the maximum|maximum prompt length is \\d|reduce the length of the messages|maximum allowed input length|longer than the model'?s context length",
    'available context size|greater than the context length|prompt token count of [\\d,]+ exceeds the limit|context window exceeds limit|exceeded model token limit',
    'configured context size|prompt too long|prompt exceeds max length|context_window_exceeded|exceeded (max |maximum )?context length',
    'range of input length should be|token limit exceeded|input tokens? (count )?(exceeds?|exceeded) (the )?(max(imum)? )?limit',
  ].join('|'),
  'i',
);
const OVERFLOW_RATE_EXCLUSION =
  /rate.?limit|per (minute|hour|day)|\bTP[MD]\b|please wait|try again later|throttl/i;

const STATUS_FROM_TEXT_PATTERNS = [
  /^\s*([45]\d\d)\b/u,
  /\(([45]\d\d)\)/u,
  /\bcodex_http_([45]\d\d)\b/u,
  /\bstatus(?:[ _]code)?\s*[:=]\s*([45]\d\d)\b/iu,
] as const;

const REST_REASON_TO_METRIC_KIND: Record<ApiKeyRestReason, LLMMetricErrorKind> = {
  auth: 'auth',
  rate: 'rate_limited',
  quota: 'usage_limit',
};

const isQuotaOrCreditStatus = (status: number | undefined): boolean =>
  status === 402 || status === 403 || status === 429 || (status ?? 0) >= 500;

const ROTATION_RULES: Partial<
  Record<ByokFailureCategory, (status: number | undefined) => RotationDecision | undefined>
> = {
  credential: () => ({ reason: 'auth' }),
  restricted: () => ({ reason: 'auth' }),
  other: (status) => (status === 403 ? { reason: 'auth' } : undefined),
  'rate-limit': (status) => (status === 429 ? { reason: 'rate' } : undefined),
  quota: (status) => (isQuotaOrCreditStatus(status) ? { reason: 'quota' } : undefined),
  credit: (status) =>
    isQuotaOrCreditStatus(status) ? { reason: 'quota', credit: true } : undefined,
};

function isServerErrorStatus(status: number | undefined): boolean {
  return status !== undefined && status >= 500;
}

function hasInsufficientQuota(text: string): boolean {
  return text.includes('insufficient_quota');
}

function isOverflowFailure(status: number | undefined, text: string): boolean {
  if (status !== undefined && status !== 400 && status !== 413 && status !== 422) return false;
  const lower = text.toLowerCase();
  if (
    lower.includes('max_tokens') ||
    lower.includes('max_output_tokens') ||
    lower.includes('max_completion_tokens')
  ) {
    return false;
  }
  return !OVERFLOW_RATE_EXCLUSION.test(text) && OVERFLOW_PATTERN.test(text);
}

const CLASSIFICATION_RULES: ReadonlyArray<
  readonly [
    ByokFailureCategory,
    (status: number | undefined, text: string, now: number) => boolean,
  ]
> = [
  [
    'restricted',
    (status, text) =>
      text.includes('workbuddy_account_restricted') ||
      (status !== undefined && RESTRICTED_PATTERN.test(text)),
  ],
  ['overflow', (status, text) => isOverflowFailure(status, text)],
  [
    'quota',
    (status, text) =>
      status === 402 &&
      QUOTA_PATTERN.test(text) &&
      !CREDIT_PATTERN.test(text) &&
      !hasInsufficientQuota(text),
  ],
  [
    'credit',
    (status, text) =>
      status === 402 ||
      (CREDIT_PATTERN.test(text) && (status !== 429 || STRICT_CREDIT_PATTERN.test(text))) ||
      hasInsufficientQuota(text),
  ],
  [
    'quota',
    (status, text, now) =>
      status === 429 &&
      (RESET_WITH_TZ_PATTERN.test(text) || parseResetAtMs(text, now) !== undefined),
  ],
  [
    'rate-limit',
    (status, text) =>
      status === 429 && RATE_LIMIT_PATTERN.test(text) && !QUOTA_429_PATTERN.test(text),
  ],
  [
    'quota',
    (status, text) =>
      (isServerErrorStatus(status) && HARD_QUOTA_PATTERN.test(text)) ||
      (!isServerErrorStatus(status) && QUOTA_PATTERN.test(text)) ||
      (status === 429 && QUOTA_429_PATTERN.test(text)),
  ],
  ['rate-limit', (status) => status === 429],
  [
    'model',
    (status, text) =>
      status === 403 &&
      MODEL_403_PATTERN.test(text) &&
      !LIMIT_WORD_PATTERN.test(text) &&
      !CHANNEL_403_PATTERN.test(text),
  ],
  ['other', (status) => status === 403],
  [
    'model',
    (status, text) =>
      status === 404 && MODEL_404_PATTERN.test(text) && !LIMIT_WORD_PATTERN.test(text),
  ],
  ['credential', (status) => status === 401],
  ['network', (status) => isServerErrorStatus(status)],
];

export function classifyByokFailure(
  failure: LLMCallLifecycleFailureInput,
  now: number,
): ClassifiedByokFailure {
  const normalized = unwrapByokFailure(failure);
  const decoded = decodeEscapedUnicode(normalized.text);
  const status = validHttpErrorStatus(normalized.status);
  const kind =
    CLASSIFICATION_RULES.find(([, predicate]) => predicate(status, decoded, now))?.[0] ?? 'other';
  const retryAtMs =
    kind === 'quota' || kind === 'credit' || kind === 'rate-limit'
      ? extractRetryAtMs(normalized, decoded, now)
      : undefined;
  return {
    kind,
    ...(status !== undefined ? { status } : {}),
    ...(retryAtMs !== undefined ? { retryAtMs } : {}),
  };
}

export function rotationDecisionForFailure(
  classified: ClassifiedByokFailure,
): RotationDecision | undefined {
  return ROTATION_RULES[classified.kind]?.(classified.status);
}

export function createByokKeyRotationLifecycle(
  input: ByokKeyRotationLifecycleInput,
): LLMCallLifecycle {
  return {
    async open({ signal }) {
      const picked =
        input.pool.pick(input.providerKey, input.keys) ??
        input.pool.probe(input.providerKey, input.keys);
      if (!picked) {
        throw new ByokApiKeysRestingError(
          input.providerName,
          input.pool.earliestBack(input.providerKey, input.keys),
        );
      }
      return new ByokKeyRotationLease(input, picked, signal);
    },
  };
}

class ByokKeyRotationLease implements LLMCallLease {
  private current: ResolvedPoolApiKey;
  private pending?: ResolvedPoolApiKey;
  private lastProviderError: unknown;

  constructor(
    private readonly input: ByokKeyRotationLifecycleInput,
    initial: ResolvedPoolApiKey,
    readonly signal: AbortSignal,
  ) {
    this.current = initial;
  }

  wrapAttempt(inner: StreamFn): StreamFn {
    return (async (model, context, options) => {
      if (this.pending) {
        this.current = this.pending;
        this.pending = undefined;
      } else {
        this.current = this.freeKey() ?? this.current;
      }
      this.lastProviderError = undefined;
      const key = this.current;
      const callerOnProviderError = options?.onProviderError;
      const stream = await inner(model, context, {
        ...(options ?? {}),
        apiKey: key.value,
        onProviderError: (error, responseModel) => {
          this.lastProviderError = error;
          callerOnProviderError?.(error, responseModel);
        },
      });
      this.observe(key, stream);
      return stream;
    }) as StreamFn;
  }

  classifyFailure(
    failure: LLMCallLifecycleFailureInput,
  ): LLMCallLifecycleDecision | undefined {
    const { pool, providerKey, keys } = this.input;
    const providerError =
      (failure as { readonly providerError?: unknown }).providerError ?? this.lastProviderError;
    const enrichedFailure =
      providerError !== undefined
        ? ({ ...failure, providerError } as LLMCallLifecycleFailureInput)
        : failure;
    const classified = classifyByokFailure(enrichedFailure, pool.now());
    const decision = rotationDecisionForFailure(classified);
    if (!decision) return undefined;
    pool.restKey(providerKey, this.current.id, decision.reason, {
      ...(classified.status !== undefined ? { status: classified.status } : {}),
      ...(classified.retryAtMs !== undefined ? { until: classified.retryAtMs } : {}),
    });
    const next = pool.pick(providerKey, keys);
    if (!next) return undefined;
    this.pending = next;
    return {
      kind: 'retry',
      errorKind: decision.credit
        ? 'credits_exhausted'
        : REST_REASON_TO_METRIC_KIND[decision.reason],
      retryAfterMs: 0,
    };
  }

  async close(): Promise<void> {}

  private freeKey(): ResolvedPoolApiKey | undefined {
    const { pool, providerKey, keys } = this.input;
    return pool.resting(providerKey, this.current.id)
      ? pool.pick(providerKey, keys)
      : undefined;
  }

  private observe(key: ResolvedPoolApiKey, stream: AssistantMessageEventStream): void {
    void this.markServed(key, stream);
  }

  private async markServed(
    key: ResolvedPoolApiKey,
    stream: AssistantMessageEventStream,
  ): Promise<void> {
    try {
      const result = await stream.result();
      if (result.stopReason !== 'error' && result.stopReason !== 'aborted') {
        this.input.pool.served(this.input.providerKey, key.id);
      }
    } catch {
      // Failure classification handles rejected streams.
    }
  }
}

function unwrapByokFailure(failure: LLMCallLifecycleFailureInput): NormalizedFailure {
  const normalized = normalizeFailureInput(failure);
  if (normalized.status !== undefined) return normalized;
  const detail = parseByokErrorMessage(normalized.text)?.errorDetail;
  if (!detail) return normalized;
  const unwrapped = normalizeFailureInput({
    final: { errorMessage: detail } as LLMCallLifecycleFailureInput['final'],
  });
  return {
    ...unwrapped,
    ...(normalized.headers ? { headers: normalized.headers } : {}),
  };
}

function normalizeFailureInput(failure: LLMCallLifecycleFailureInput): NormalizedFailure {
  const thrown = asRecord(failure.thrown);
  const providerError = asRecord(
    (failure as { readonly providerError?: unknown }).providerError,
  );
  const rawText =
    asString(failure.final?.errorMessage) ??
    asString(thrown?.message) ??
    asString(thrown?.errorMessage) ??
    asString(providerError?.message) ??
    asString(providerError?.errorMessage) ??
    '';
  const text =
    rawText.length > MAX_ERROR_TEXT_BYTES ? rawText.slice(0, MAX_ERROR_TEXT_BYTES) : rawText;
  const status =
    validHttpErrorStatus(failure.response?.status) ??
    validHttpErrorStatus(thrown?.status) ??
    validHttpErrorStatus(thrown?.statusCode) ??
    validHttpErrorStatus(providerError?.status) ??
    validHttpErrorStatus(providerError?.statusCode) ??
    extractStatusFromText(text);
  const headers =
    failure.response?.headers ?? headersFromError(providerError) ?? headersFromError(thrown);
  return {
    ...(status !== undefined ? { status } : {}),
    text,
    ...(headers ? { headers } : {}),
  };
}

function validHttpErrorStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599
    ? value
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function extractStatusFromText(text: string): number | undefined {
  for (const pattern of STATUS_FROM_TEXT_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function headersFromError(error: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!error) return undefined;
  const raw = error.headers;
  if (typeof raw !== 'object' || raw === null) return undefined;
  const out: Record<string, string> = {};
  const forEach = (raw as { forEach?: unknown }).forEach;
  if (typeof forEach === 'function') {
    (forEach as (cb: (v: unknown, k: unknown) => void) => void).call(raw, (v, k) => {
      if (typeof k === 'string' && typeof v === 'string') out[k] = v;
    });
  } else {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function tryParseEmbeddedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const start = text.search(/[{[]/u);
    if (start <= 0) return undefined;
    try {
      return JSON.parse(text.slice(start));
    } catch {
      return undefined;
    }
  }
}

function decodeEscapedUnicode(text: string): string {
  if (!text.includes('\\u')) return text;
  const parsed = tryParseEmbeddedJson(text);
  if (parsed === undefined || typeof parsed !== 'object' || parsed === null) return text;
  const parts = [text];
  const walk = (node: unknown, depth: number): void => {
    if (depth > 32) return;
    if (typeof node === 'string') {
      parts.push(node);
    } else if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
    } else if (typeof node === 'object' && node !== null) {
      for (const val of Object.values(node)) walk(val, depth + 1);
    }
  };
  walk(parsed, 0);
  return parts.join('\n');
}

function boundRetryAtMs(candidateMs: number, now: number): number | undefined {
  return Number.isSafeInteger(candidateMs) &&
    candidateMs > now &&
    candidateMs - now <= MAX_RETRY_AT_HORIZON_MS
    ? candidateMs
    : undefined;
}

function normalizeEpochMs(value: number): number {
  return value < 1e11 ? value * 1_000 : value;
}

function validatedUtcMs(parts: readonly number[]): number | undefined {
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = parts;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const date = new Date(ms);
  const roundTripped = [
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
  ];
  return roundTripped.every((value, idx) => value === parts[idx]) ? ms : undefined;
}

function parseExplicitResetWithTz(text: string, now: number): number | undefined {
  const match = RESET_WITH_TZ_PATTERN.exec(text);
  if (!match) return undefined;
  const offsetHours = Number(match[8]);
  const offsetMinutes = Number(match[9] ?? 0);
  if (offsetHours > 14 || offsetMinutes > 59) return undefined;
  const utc = validatedUtcMs(match.slice(1, 7).map(Number));
  if (utc === undefined) return undefined;
  const offsetMs = (match[7] === '-' ? -1 : 1) * (offsetHours * 60 + offsetMinutes) * 60_000;
  return boundRetryAtMs(utc - offsetMs, now);
}

function parseNaiveUtc8Reset(text: string, now: number): number | undefined {
  const match = RESET_NAIVE_UTC8_PATTERN.exec(text);
  if (!match) return undefined;
  const trailing = (match[7] ?? '').trimStart();
  if (/^(?:[0-9:+\-Z]|UTC|GMT)/iu.test(trailing)) return undefined;
  const utc = validatedUtcMs(match.slice(1, 7).map((part) => Number(part ?? 0)));
  return utc === undefined ? undefined : boundRetryAtMs(utc - UTC_PLUS_8_OFFSET_MS, now);
}

function parseTryAgainInMs(text: string, now: number): number | undefined {
  const match = TRY_AGAIN_IN_PATTERN.exec(text);
  if (!match || !(match[1] || match[2] || match[3])) return undefined;
  const deltaMs =
    (Number(match[1] ?? 0) * 24 * 60 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) *
    60_000;
  return deltaMs > 0 ? boundRetryAtMs(now + deltaMs, now) : undefined;
}

function parseResetAtMs(text: string, now: number): number | undefined {
  const epochMatch = LIMIT_REACHED_EPOCH_PATTERN.exec(text);
  if (epochMatch) {
    const bounded = boundRetryAtMs(Number(epochMatch[1]) * 1_000, now);
    if (bounded !== undefined) return bounded;
  }
  const resetsAtMatch = /"resets?_at"\s*:\s*"?(\d{10,13})\b/u.exec(text);
  if (resetsAtMatch) {
    const bounded = boundRetryAtMs(normalizeEpochMs(Number(resetsAtMatch[1])), now);
    if (bounded !== undefined) return bounded;
  }
  const resetsInMatch = /"resets?_in_seconds"\s*:\s*"?(\d{1,9})\b/u.exec(text);
  if (resetsInMatch) {
    const bounded = boundRetryAtMs(now + Number(resetsInMatch[1]) * 1_000, now);
    if (bounded !== undefined) return bounded;
  }
  return parseExplicitResetWithTz(text, now) ?? parseNaiveUtc8Reset(text, now);
}

function readHeaderValue(
  headers: Readonly<Record<string, string>> | undefined,
  lowerName: string,
): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName && typeof value === 'string') return value.trim();
  }
  return undefined;
}

function parseRetryAfterHeaderMs(
  headers: Readonly<Record<string, string>> | undefined,
  now: number,
): number | undefined {
  const retryAfterMs = readHeaderValue(headers, 'retry-after-ms');
  if (retryAfterMs && /^\d+(\.\d+)?$/u.test(retryAfterMs)) {
    const bounded = boundRetryAtMs(now + Math.ceil(Number(retryAfterMs)), now);
    if (bounded !== undefined) return bounded;
  }
  const retryAfter = readHeaderValue(headers, 'retry-after');
  if (!retryAfter) return undefined;
  if (/^\d+(\.\d+)?$/u.test(retryAfter)) {
    return boundRetryAtMs(now + Math.ceil(Number(retryAfter) * 1_000), now);
  }
  const parsed = Date.parse(retryAfter);
  return Number.isFinite(parsed) ? boundRetryAtMs(parsed, now) : undefined;
}

function extractRetryAtMs(
  normalized: NormalizedFailure,
  decodedText: string,
  now: number,
): number | undefined {
  return (
    parseResetAtMs(decodedText, now) ??
    parseTryAgainInMs(decodedText, now) ??
    parseRetryAfterHeaderMs(normalized.headers, now)
  );
}
