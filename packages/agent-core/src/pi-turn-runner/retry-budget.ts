/**
 * The retry budget of one logical LLM call.
 *
 * Every automatic retry of the call draws from this one budget: a transport
 * retry, a re-ask after an empty reply, and any kind added later (a loop
 * retry, a provider recovery step). They share a single `retriesUsed` count
 * and a single elapsed window that starts at the first failure, so adding a
 * kind of retry can never multiply the number of requests one call may send.
 * A kind may also carry its own smaller cap. Waiting that is not a failure
 * of the request, such as a subscription quota wait, does not consume
 * retries and only restarts the window.
 */

export interface RetryBudgetPolicy {
  maxRetries: number;
  maxRetryElapsedMs: number;
}

export class RetryBudget<Kind extends string = never> {
  private used = 0;
  private windowStartedAtMs: number | undefined;
  private readonly kindUsed = new Map<Kind, number>();

  constructor(
    private readonly policy: RetryBudgetPolicy,
    private readonly kindLimits: Partial<Record<Kind, number>> = {},
  ) {}

  /** Retries already granted to this call. */
  get retriesUsed(): number {
    return this.used;
  }

  /** The ordinal the next retry would have; the backoff delay is derived from it. */
  get nextRetry(): number {
    return this.used + 1;
  }

  /** Whether a retry of this kind may still be granted, ignoring the time window. */
  hasRetriesLeft(kind?: Kind): boolean {
    if (this.used >= this.policy.maxRetries) return false;
    if (kind === undefined) return true;
    const limit = this.kindLimits[kind];
    return limit === undefined || (this.kindUsed.get(kind) ?? 0) < limit;
  }

  /**
   * Grant one retry for a failure at `failedAtMs` whose backoff is `delayMs`.
   * Refuses when the count is spent or the wait would end after the window.
   * The window starts at the first failure that reaches this method.
   */
  tryConsume(input: { failedAtMs: number; delayMs: number; kind?: Kind }): boolean {
    this.windowStartedAtMs ??= input.failedAtMs;
    const exceedsWindow =
      input.failedAtMs + input.delayMs - this.windowStartedAtMs > this.policy.maxRetryElapsedMs;
    if (exceedsWindow || !this.hasRetriesLeft(input.kind)) return false;
    this.used += 1;
    if (input.kind !== undefined) {
      this.kindUsed.set(input.kind, (this.kindUsed.get(input.kind) ?? 0) + 1);
    }
    return true;
  }

  /** Forget when the window began; the next failure starts a fresh one. */
  restartWindow(): void {
    this.windowStartedAtMs = undefined;
  }
}
