/**
 * Focused coverage for the `/status` account identity and Token Plan quota
 * countdown that the public projection ships.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { normalizeAccountStatus } from "../../src/runtime/adapters/normalizers.js";
import { formatTuiAccountStatus } from "../../src/tui/features/inspection/product-inspection.js";

const nowMs = Date.UTC(2026, 9, 27, 7, 40);

function statusWithResets(
  fiveHourResetAtMs: number,
  weeklyResetAtMs: number,
): string {
  return formatTuiAccountStatus(
    normalizeAccountStatus({
      provider: { id: "minimax", authMode: "managed-login" },
      auth: { tokenPresent: true },
      modelSource: "token-plan",
      tokenPlanQuotaState: "available",
      tokenPlanQuota: {
        fiveHour: {
          remainingPercent: 100,
          unlimited: false,
          resetAtMs: fiveHourResetAtMs,
        },
        weekly: {
          remainingPercent: 99,
          unlimited: false,
          resetAtMs: weeklyResetAtMs,
        },
      },
      warnings: [],
    }),
  );
}

describe("NCode /status account presentation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the editable profile name before the account email", () => {
    const output = formatTuiAccountStatus({
      ...normalizeAccountStatus({
        provider: { id: "minimax", authMode: "managed-login" },
        auth: { tokenPresent: true },
        warnings: [],
      }),
      identity: { email: "dev@example.com", name: "\u4ee4\u9171" },
    });

    expect(output).toContain("Account: \u4ee4\u9171");
    expect(output).not.toContain("Account: dev@example.com");
  });

  it("falls back to the account email when no profile name is known", () => {
    const output = formatTuiAccountStatus({
      ...normalizeAccountStatus({
        provider: { id: "minimax", authMode: "managed-login" },
        auth: { tokenPresent: true },
        warnings: [],
      }),
      identity: { email: "dev@example.com" },
    });

    expect(output).toContain("Account: dev@example.com");
  });

  it("rounds partial minutes down instead of overstating the time left", () => {
    vi.useFakeTimers({ now: nowMs });

    const output = statusWithResets(
      nowMs + (4 * 60 + 59) * 60_000 + 30_000,
      nowMs + (22 * 60 + 43) * 60_000 + 59_000,
    );

    expect(output).toContain("5-hour: 100% left \u00b7 resets in 4h 59m");
    expect(output).toContain("Weekly: 99% left \u00b7 resets in 22h 43m");
  });

  it("never shows a 5-hour reset farther away than the window itself", () => {
    vi.useFakeTimers({ now: nowMs });

    const output = statusWithResets(
      nowMs + (5 * 60 + 1) * 60_000 + 20_000,
      nowMs + 60_000,
    );

    expect(output).toContain("5-hour: 100% left \u00b7 resets in 5h 0m");
    expect(output).not.toContain("5h 1m");
  });

  it("keeps the last minute visible until the reset is due", () => {
    vi.useFakeTimers({ now: nowMs });

    expect(statusWithResets(nowMs + 30_000, nowMs - 1)).toMatch(
      /5-hour: 100% left \u00b7 resets in <1m[\s\S]*Weekly: 99% left \u00b7 reset pending/u,
    );
  });

  it("hides the 5-hour row on M Plan weekly-only models and shows it on M3.1 Flash", () => {
    const base = {
      provider: { id: "minimax", authMode: "managed-login" },
      auth: { tokenPresent: true },
      modelSource: "token-plan",
      tokenPlanQuotaState: "available",
      tokenPlanSubscriptionType: "mplan",
      tokenPlanTier: "Explore",
      tokenPlanQuota: {
        fiveHour: { remainingPercent: 100, unlimited: false, resetAtMs: nowMs + 4 * 3600_000 },
        weekly: { remainingPercent: 99, unlimited: false, resetAtMs: nowMs + 20 * 3600_000 },
      },
      warnings: [],
    };
    const weeklyOnly = formatTuiAccountStatus(
      normalizeAccountStatus({ ...base, selection: { modelId: "DeepSeek-Flash" } }),
    );
    expect(weeklyOnly).not.toContain("5-hour:");
    expect(weeklyOnly).toContain("Weekly:");

    const bothWindows = formatTuiAccountStatus(
      normalizeAccountStatus({ ...base, selection: { modelId: "MiniMax-M3.1-Flash" } }),
    );
    expect(bothWindows).toContain("5-hour:");
    expect(bothWindows).toContain("Weekly:");

    const legacyTokenPlan = formatTuiAccountStatus(
      normalizeAccountStatus({
        ...base,
        tokenPlanSubscriptionType: "token_plan",
        tokenPlanTier: "Ultra Plan",
        selection: { modelId: "DeepSeek-Flash" },
      }),
    );
    expect(legacyTokenPlan).toContain("5-hour:");

    // Scale drops the 5-hour window for every model.
    const scale = formatTuiAccountStatus({
      status: "ready",
      authMode: "managed-login",
      managedTokenPresent: true,
      modelSource: "token-plan",
      modelId: "MiniMax-M3.1-Flash",
      tokenPlanQuotaState: "available",
      tokenPlanSubscriptionType: "mplan",
      tokenPlanTier: "Scale",
      tokenPlanQuota: base.tokenPlanQuota,
      warnings: [],
    });
    expect(scale).not.toContain("5-hour:");
    expect(scale).toContain("Weekly:");
  });
});
