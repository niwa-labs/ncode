import { describe, expect, it } from "vitest";

import { RetryBudget } from "../../../src/pi-turn-runner/retry-budget.js";

const policy = { maxRetries: 3, maxRetryElapsedMs: 1_000 };

describe("RetryBudget", () => {
  it("counts every kind of retry against one total", () => {
    const budget = new RetryBudget<"empty_response">(policy, { empty_response: 2 });

    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 10 })).toBe(true);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 10, kind: "empty_response" })).toBe(true);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 10, kind: "empty_response" })).toBe(true);

    expect(budget.retriesUsed).toBe(3);
    expect(budget.nextRetry).toBe(4);
    expect(budget.hasRetriesLeft()).toBe(false);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 10 })).toBe(false);
    expect(budget.retriesUsed).toBe(3);
  });

  it("applies a kind's own cap on top of the total", () => {
    const budget = new RetryBudget<"empty_response">(policy, { empty_response: 1 });

    expect(budget.hasRetriesLeft("empty_response")).toBe(true);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 1, kind: "empty_response" })).toBe(true);
    expect(budget.hasRetriesLeft("empty_response")).toBe(false);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 1, kind: "empty_response" })).toBe(false);
    // Other retries still have the rest of the total.
    expect(budget.hasRetriesLeft()).toBe(true);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 1 })).toBe(true);
  });

  it("measures one window from the first failure, whatever its kind", () => {
    const budget = new RetryBudget<"empty_response">(policy, { empty_response: 2 });

    expect(budget.tryConsume({ failedAtMs: 100, delayMs: 200 })).toBe(true);
    // 100 + 200 - 100 is inside the window; this wait ends 1_001 ms after it opened.
    expect(budget.tryConsume({ failedAtMs: 500, delayMs: 601, kind: "empty_response" })).toBe(
      false,
    );
    expect(budget.tryConsume({ failedAtMs: 500, delayMs: 600, kind: "empty_response" })).toBe(
      true,
    );
    expect(budget.retriesUsed).toBe(2);
  });

  it("starts a fresh window after a restart without refunding retries", () => {
    const budget = new RetryBudget(policy);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 10 })).toBe(true);
    expect(budget.tryConsume({ failedAtMs: 5_000, delayMs: 10 })).toBe(false);

    budget.restartWindow();

    expect(budget.tryConsume({ failedAtMs: 5_000, delayMs: 10 })).toBe(true);
    expect(budget.retriesUsed).toBe(2);
  });

  it("refuses without spending anything when the total is zero", () => {
    const budget = new RetryBudget({ maxRetries: 0, maxRetryElapsedMs: 1_000 });
    expect(budget.hasRetriesLeft()).toBe(false);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 0 })).toBe(false);
    expect(budget.retriesUsed).toBe(0);
  });

  it("shares the total budget across empty_response and reply_loop kinds with distinct caps", () => {
    const budget = new RetryBudget<"empty_response" | "reply_loop">(
      { maxRetries: 2, maxRetryElapsedMs: 1_000 },
      { empty_response: 2, reply_loop: 1 },
    );

    expect(budget.hasRetriesLeft("reply_loop")).toBe(true);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 10, kind: "reply_loop" })).toBe(true);
    expect(budget.hasRetriesLeft("reply_loop")).toBe(false);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 10, kind: "reply_loop" })).toBe(false);

    // Remaining total budget (1 left) is still available to empty_response.
    expect(budget.hasRetriesLeft("empty_response")).toBe(true);
    expect(budget.tryConsume({ failedAtMs: 0, delayMs: 10, kind: "empty_response" })).toBe(true);
    expect(budget.retriesUsed).toBe(2);
    expect(budget.hasRetriesLeft("empty_response")).toBe(false);
    expect(budget.hasRetriesLeft()).toBe(false);
  });
});
