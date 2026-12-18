/** Wire values from matrix/chat/chat_server.thrift; independent of V1 scenes. */
export const SAFETY_CHECK_V2_SCENE = {
  AssistantReply: 1,
  GeneratedImage: 2,
  AssistantThinking: 3,
  DesktopAssistantReply: 11,
  DesktopAssistantThinking: 13,
  AppAssistantReply: 21,
  AppAssistantThinking: 23,
  WebAssistantReply: 31,
  WebAssistantThinking: 33,
  UserQuery: 100,
  UserUploadImage: 101,
  UserUploadFile: 102,
  DesktopUserQuery: 110,
  AppUserQuery: 120,
  WebUserQuery: 130,
  UserAvatar: 200,
  InterfaceImage: 201,
  AgentConfigName: 205,
  AgentConfigAvatar: 206,
  CronTitle: 210,
  ProjectName: 211,
  CustomInstructions: 218,
  UserProfile: 219,
  HookConfig: 220,
  CodeReviewRules: 221,
  MiniAppRequirements: 222,
  BunnyItemName: 223,
  BunnyItemGoal: 224,
  SidebarSectionName: 225,
  // Taken on chat-server by another feature; listed so the uniqueness check sees it. Codes are
  // allocated in shared contract and registered on chat-server first, then copied here.
  AssetShareName: 226,
  // Text Bunny itself writes into durable state that later model requests replay. One code per
  // field, whoever writes it: an item's name and goal keep 223/224 above.
  BunnyLedger: 227,
  BunnySpaceContext: 228,
  BunnyTaskDispatch: 229,
  BunnyTaskSummary: 230,
  BunnyTaskCancelReason: 231,
  BunnyTaskReport: 232,
  BunnyReviewConclusion: 233,
} as const;

export type SafetyCheckV2Scene = (typeof SAFETY_CHECK_V2_SCENE)[keyof typeof SAFETY_CHECK_V2_SCENE];

/** biz-gateway V2 HTTP verdicts; these values are not chat-server RPC actions. */
export const GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION = {
  Allow: 1,
  Block: 2,
  Replace: 3,
  Guide: 4,
} as const;

export type GatewaySafetyCheckV2HttpAction =
  (typeof GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION)[keyof typeof GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION];

export type SafetyCheckV2Headers = NonNullable<RequestInit['headers']>;

export type SafetyCheckV2ErrorKind = 'auth' | 'http' | 'transport' | 'response' | 'upstream';

export type SafetyTransportKind = 'dns' | 'connect' | 'tls' | 'timeout' | 'aborted' | 'unknown';

/** Only allowlisted categories survive; never retain exception text, URLs or causes. */
export function classifySafetyTransportError(error: unknown): SafetyTransportKind {
  let current = error;
  for (let depth = 0; depth < 4 && isSafetyCheckV2Record(current); depth += 1) {
    const { name } = current;
    const code = typeof current.code === 'string' ? current.code : '';
    if (
      name === 'TimeoutError' ||
      [
        'ETIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_BODY_TIMEOUT',
      ].includes(code)
    )
      return 'timeout';
    if (name === 'AbortError' || code === 'ABORT_ERR') return 'aborted';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
    if (
      ['ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET'].includes(code)
    )
      return 'connect';
    if (
      [
        'CERT_HAS_EXPIRED',
        'DEPTH_ZERO_SELF_SIGNED_CERT',
        'SELF_SIGNED_CERT_IN_CHAIN',
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        'ERR_TLS_CERT_ALTNAME_INVALID',
        'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
      ].includes(code)
    )
      return 'tls';
    current = current.cause;
  }
  return 'unknown';
}

/** A failed check has no verdict. Callers must handle it separately from Allow. */
export class SafetyCheckV2Error extends Error {
  constructor(
    readonly kind: SafetyCheckV2ErrorKind,
    readonly statusCode?: number,
    readonly transportKind?: SafetyTransportKind,
  ) {
    super(`SafetyCheckV2 ${kind} error`);
    this.name = 'SafetyCheckV2Error';
  }
}

export function isSafetyCheckV2Record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 单次 SafetyCheckV2 请求的超时时间。 */
export const SAFETY_CHECK_V2_TIMEOUT_MS = 20_000;

/** Total wall-clock budget for one V2 review, including transient retries. */
export const SAFETY_CHECK_V2_RETRY_BUDGET_MS = 55_000;
export const SAFETY_CHECK_V2_RETRY_MAX_RETRIES = 6;
export const SAFETY_CHECK_V2_RETRY_BASE_DELAY_MS = 1_000;
export const SAFETY_CHECK_V2_RETRY_MAX_DELAY_MS = 20_000;
export const SAFETY_CHECK_V2_RETRY_JITTER_RATIO = 0.1;
/**
 * Minimum window reserved for the next request. A retry delay is clamped to
 * `remainingBudget - this window` so a long backoff near the end of the budget
 * still leaves room for an attempt that can recover after the outage.
 */
export const SAFETY_CHECK_V2_RETRY_REQUEST_WINDOW_MS = 2_000;

const RETRYABLE_SAFETY_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

export interface SafetyBackoffOptions {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Fractional jitter applied symmetrically around the exponential delay. */
  readonly jitterRatio?: number;
  readonly random?: () => number;
}

/** Bounded exponential backoff with symmetric jitter; attempt 0 is the first retry delay. */
export function safetyBackoffDelayMs(
  attempt: number,
  options: SafetyBackoffOptions,
): number {
  const exponential = Math.min(
    options.maxDelayMs,
    options.baseDelayMs * 2 ** Math.max(0, attempt),
  );
  const jitterRatio = options.jitterRatio ?? 0.1;
  const random = options.random ?? Math.random;
  const jitter = exponential * jitterRatio * (2 * random() - 1);
  return Math.max(0, Math.round(exponential + jitter));
}

/** Waits `delayMs`, resolving false immediately when the signal aborts. */
export function waitSafetyRetryDelay(
  delayMs: number,
  signal?: AbortSignal | null,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface SafetyCheckV2RetryOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
  readonly budgetMs?: number;
  readonly random?: () => number;
  readonly now?: () => number;
  /**
   * Injectable sleep hook for fast tests. Return false (or abort the signal) to
   * stop retrying. Defaults to a real timer that ends immediately on abort.
   */
  readonly sleep?: (
    delayMs: number,
    signal?: AbortSignal,
  ) => Promise<boolean | void> | boolean | void;
}

/**
 * Bounded transient retry around one SafetyCheckV2 request: transport failures
 * (connect/DNS/timeout/aborted proxy tunnel) and retryable HTTP statuses are
 * re-submitted with exponential backoff + jitter; auth, other 4xx and invalid
 * response bodies are never retried. The whole call stays within a ~55 s
 * wall-clock budget in production and never manufactures an Allow verdict.
 */
export async function postSafetyCheckV2(input: {
  url: string;
  headers?: SafetyCheckV2Headers;
  body: unknown;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  retry?: SafetyCheckV2RetryOptions;
}): Promise<Record<string, unknown>> {
  if (input.signal?.aborted) {
    throw new SafetyCheckV2Error('transport', undefined, 'aborted');
  }
  const retry = resolveRetryOptions(input.retry);
  const startedAt = retry.now();
  let lastError: SafetyCheckV2Error | undefined;
  for (let attempt = 0; ; attempt += 1) {
    const remainingMs = retry.budgetMs - (retry.now() - startedAt);
    if (attempt > 0 && remainingMs <= 0) {
      throw lastError ?? new SafetyCheckV2Error('transport', undefined, 'timeout');
    }
    try {
      return await postSafetyCheckV2Once(
        input,
        Math.max(1, Math.min(SAFETY_CHECK_V2_TIMEOUT_MS, remainingMs)),
      );
    } catch (error) {
      const failure =
        error instanceof SafetyCheckV2Error
          ? error
          : new SafetyCheckV2Error(
              'transport',
              undefined,
              classifySafetyTransportError(error),
            );
      lastError = failure;
      if (
        input.signal?.aborted ||
        attempt >= retry.maxRetries ||
        !isRetryableSafetyCheckV2Error(failure)
      ) {
        throw failure;
      }
      const remainingMs = retry.budgetMs - (retry.now() - startedAt);
      const maxDelayMs = Math.min(
        retry.maxDelayMs,
        remainingMs - SAFETY_CHECK_V2_RETRY_REQUEST_WINDOW_MS,
      );
      if (maxDelayMs <= 0) throw failure;
      const rawDelayMs = safetyBackoffDelayMs(attempt, {
        baseDelayMs: retry.baseDelayMs,
        maxDelayMs: retry.maxDelayMs,
        jitterRatio: retry.jitterRatio,
        ...(retry.random ? { random: retry.random } : {}),
      });
      // Clamp the final delay so the last retry still gets a request window,
      // while keeping the hard cap and never exceeding the remaining budget.
      const delayMs = Math.min(rawDelayMs, maxDelayMs);
      if (!(await waitForNextAttempt(delayMs, input.signal, retry.sleep))) {
        throw failure;
      }
    }
  }
}

interface ResolvedRetryOptions {
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
  readonly budgetMs: number;
  readonly random?: () => number;
  readonly now: () => number;
  readonly sleep?: SafetyCheckV2RetryOptions['sleep'];
}

function resolveRetryOptions(
  options: SafetyCheckV2RetryOptions | undefined,
): ResolvedRetryOptions {
  return {
    maxRetries: options?.maxRetries ?? SAFETY_CHECK_V2_RETRY_MAX_RETRIES,
    baseDelayMs: options?.baseDelayMs ?? SAFETY_CHECK_V2_RETRY_BASE_DELAY_MS,
    maxDelayMs: options?.maxDelayMs ?? SAFETY_CHECK_V2_RETRY_MAX_DELAY_MS,
    jitterRatio: options?.jitterRatio ?? SAFETY_CHECK_V2_RETRY_JITTER_RATIO,
    budgetMs: options?.budgetMs ?? SAFETY_CHECK_V2_RETRY_BUDGET_MS,
    ...(options?.random ? { random: options.random } : {}),
    now: options?.now ?? Date.now,
    ...(options?.sleep ? { sleep: options.sleep } : {}),
  };
}

async function postSafetyCheckV2Once(
  input: {
    url: string;
    headers?: SafetyCheckV2Headers;
    body: unknown;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    const headers = new Headers(input.headers);
    headers.set('Content-Type', 'application/json');
    const timeout = AbortSignal.timeout(timeoutMs);
    response = await (input.fetchImpl ?? fetch)(input.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(input.body),
      signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
      redirect: 'error',
    });
  } catch (error) {
    throw new SafetyCheckV2Error('transport', undefined, classifySafetyTransportError(error));
  }
  if (!response.ok) {
    throw new SafetyCheckV2Error(
      response.status === 401 || response.status === 403 ? 'auth' : 'http',
      response.status,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    const transportKind = classifySafetyTransportError(error);
    throw new SafetyCheckV2Error(
      transportKind === 'unknown' ? 'response' : 'transport',
      response.status,
      transportKind,
    );
  }
  if (!isSafetyCheckV2Record(body)) throw new SafetyCheckV2Error('response');
  return body;
}

function isRetryableSafetyCheckV2Error(error: SafetyCheckV2Error): boolean {
  if (error.kind === 'http') {
    return (
      error.statusCode !== undefined &&
      RETRYABLE_SAFETY_HTTP_STATUSES.has(error.statusCode)
    );
  }
  if (error.kind !== 'transport') return false;
  // TLS certificate errors are configuration/permanent; every other transport
  // category is a transient connection or proxy tunnel failure.
  return error.transportKind !== 'tls';
}

async function waitForNextAttempt(
  delayMs: number,
  signal: AbortSignal | undefined,
  sleep: SafetyCheckV2RetryOptions['sleep'],
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (sleep) {
    const outcome = await sleep(delayMs, signal);
    return outcome !== false && signal?.aborted !== true;
  }
  return waitSafetyRetryDelay(delayMs, signal);
}
