/**
 * Wave 3 (canon 05 §2.3/§2.7): the explicit threshold knobs of the double
 * trigger — the codex background scheme.
 *
 * The background knob (`MCODE_COMPACTION_BG_THRESHOLD`, default 50%) starts
 * the summarization EARLY so the blocking level (90%,
 * `MCODE_COMPACTION_BLOCKING_THRESHOLD`, never above `window − reserve`) is
 * only ever a join of an already-running job. The knobs are integer
 * percentages, fail closed on garbage, and clamp inside the budget
 * composition exactly like the canon's table says.
 */

import { describe, expect, it } from 'vitest';

import {
  COMPACTION_BG_THRESHOLD_ENV,
  COMPACTION_BLOCKING_THRESHOLD_ENV,
  COMPACTION_MODE_ENV,
  COMPACTION_PROACTIVE_ENV,
  DEFAULT_BACKGROUND_THRESHOLD_PERCENT,
  DEFAULT_BLOCKING_THRESHOLD_PERCENT,
  MAX_READY_TAIL_SHARE,
  NCODE_COMPACTION_BG_THRESHOLD_ENV,
  NCODE_COMPACTION_MODE_ENV,
  NCODE_COMPACTION_PROACTIVE_ENV,
  evaluateTriggers,
  hasExplicitCompactionBackgroundThresholdEnv,
  resolveBlockingKeepRecentTokens,
  resolveCompactionBackgroundThresholdRatio,
  resolveCompactionBlockingThresholdRatio,
  resolveCompactionBudgets,
  resolveCompactionModeEnv,
  resolveCompactionProactiveOverride,
  resolveDefaultCompactionThresholds,
} from '../../src/index.js';

describe('threshold knobs (window-aware adaptive defaults + env overrides)', () => {
  it('defaults use the 400K window-agnostic fallback (75% background, 85% blocking)', () => {
    expect(DEFAULT_BACKGROUND_THRESHOLD_PERCENT).toBe(75);
    expect(DEFAULT_BLOCKING_THRESHOLD_PERCENT).toBe(85);
    expect(resolveCompactionBackgroundThresholdRatio({})).toBe(0.75);
    expect(resolveCompactionBlockingThresholdRatio({})).toBe(0.85);
  });

  it('follows floating min(0.85 * W, W - 60_000) across context windows with 40K/12% bg lead', () => {
    // 128K: headroom capped at 35% -> 65% blocking, 12% lead -> 53% background (~15.4K tail).
    expect(resolveDefaultCompactionThresholds(128_000)).toEqual({
      backgroundThresholdRatio: 0.53,
      blockingThresholdRatio: 0.65,
    });
    // 200K: exact W - 60_000 = 140_000 (70% blocking), 12% lead -> 58% background (24K tail).
    expect(resolveDefaultCompactionThresholds(200_000)).toEqual({
      backgroundThresholdRatio: 0.58,
      blockingThresholdRatio: 0.7,
    });
    // 256K: 60K headroom -> ~76.56% (77% int) blocking, 12% lead -> ~64.56% (65% int) background (~30.7K tail).
    const w256 = resolveDefaultCompactionThresholds(256_000);
    expect(Math.round(w256.blockingThresholdRatio * 100)).toBe(77);
    expect(Math.round(w256.backgroundThresholdRatio * 100)).toBe(65);
    expect((w256.blockingThresholdRatio - w256.backgroundThresholdRatio) * 256_000).toBeCloseTo(30_720, -1);
    // 262,144: 60K headroom -> ~77.11% (77% int) blocking, 12% lead -> ~65.11% (65% int) background (~31.5K tail).
    const w262 = resolveDefaultCompactionThresholds(262_144);
    expect(Math.round(w262.blockingThresholdRatio * 100)).toBe(77);
    expect(Math.round(w262.backgroundThresholdRatio * 100)).toBe(65);
    expect((w262.blockingThresholdRatio - w262.backgroundThresholdRatio) * 262_144).toBeCloseTo(31_457, -1);
    // 400K: 85% blocking (340K), 40K/10% lead -> 75% background (300K).
    expect(resolveDefaultCompactionThresholds(400_000)).toEqual({
      backgroundThresholdRatio: 0.75,
      blockingThresholdRatio: 0.85,
    });
    // 512K: 85% blocking (435.2K), 40K lead -> ~77.19% background (~395.2K).
    const mid = resolveDefaultCompactionThresholds(512_000);
    expect(mid.blockingThresholdRatio).toBe(0.85);
    expect(mid.backgroundThresholdRatio).toBeCloseTo(0.7719, 4);
    expect((mid.blockingThresholdRatio - mid.backgroundThresholdRatio) * 512_000).toBeCloseTo(40_000, -2);
    // 1M: 81% (810K) background -> 85% (850K) blocking, 40K lead.
    expect(resolveDefaultCompactionThresholds(1_000_000)).toEqual({
      backgroundThresholdRatio: 0.81,
      blockingThresholdRatio: 0.85,
    });
    // 2M: 83% (1.66M) background -> 85% (1.7M) blocking, 40K lead.
    expect(resolveDefaultCompactionThresholds(2_000_000)).toEqual({
      backgroundThresholdRatio: 0.83,
      blockingThresholdRatio: 0.85,
    });
  });

  it('parses explicit integer percentages and overrides the adaptive curve', () => {
    expect(resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '70' }, 1_000_000)).toBe(0.7);
    expect(resolveCompactionBlockingThresholdRatio({ [COMPACTION_BLOCKING_THRESHOLD_ENV]: '85' }, 1_000_000)).toBe(0.85);
  });

  it('ignores blank values and fails closed on garbage', () => {
    expect(resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '  ' })).toBe(0.75);
    expect(resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '  ' }, 1_000_000)).toBe(0.81);
    expect(() => resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: 'abc' })).toThrow(/MCODE_COMPACTION_BG_THRESHOLD/);
    expect(() => resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '0' })).toThrow(/1\.\.99/);
    expect(() => resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '100' })).toThrow(/1\.\.99/);
    expect(() => resolveCompactionBlockingThresholdRatio({ [COMPACTION_BLOCKING_THRESHOLD_ENV]: '6.5' })).toThrow(/MCODE_COMPACTION_BLOCKING_THRESHOLD/);
  });

  it('resolves explicit proactive compaction env overrides with NCODE_* taking precedence over MCODE_*', () => {
    expect(resolveCompactionProactiveOverride({})).toBeUndefined();
    expect(resolveCompactionProactiveOverride({ [NCODE_COMPACTION_PROACTIVE_ENV]: '   ' })).toBeUndefined();
    expect(resolveCompactionProactiveOverride({ [NCODE_COMPACTION_PROACTIVE_ENV]: '1' })).toBe(true);
    expect(resolveCompactionProactiveOverride({ [NCODE_COMPACTION_PROACTIVE_ENV]: 'false' })).toBe(false);
    expect(
      resolveCompactionProactiveOverride({
        [NCODE_COMPACTION_PROACTIVE_ENV]: 'off',
        [COMPACTION_PROACTIVE_ENV]: 'on',
      }),
    ).toBe(false);
    expect(resolveCompactionProactiveOverride({ [COMPACTION_PROACTIVE_ENV]: 'true' })).toBe(true);
    expect(() => resolveCompactionProactiveOverride({ [NCODE_COMPACTION_PROACTIVE_ENV]: 'maybe' })).toThrow(
      /NCODE_COMPACTION_PROACTIVE/,
    );
    expect(hasExplicitCompactionBackgroundThresholdEnv({})).toBe(false);
    expect(hasExplicitCompactionBackgroundThresholdEnv({ [NCODE_COMPACTION_BG_THRESHOLD_ENV]: '70' })).toBe(true);
    expect(hasExplicitCompactionBackgroundThresholdEnv({ [COMPACTION_BG_THRESHOLD_ENV]: '70' })).toBe(true);

    expect(resolveCompactionModeEnv({})).toBeUndefined();
    expect(resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'auto' })).toBe('auto');
    expect(resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'adaptive' })).toBe('adaptive');
    expect(resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'always' })).toBe('adaptive');
    expect(resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'bg' })).toBe('adaptive');
    expect(resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'on-swap' })).toBe('blocking');
    expect(resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'swap-only' })).toBe('blocking');
    expect(resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'off' })).toBe('off');
    expect(
      resolveCompactionModeEnv({
        [NCODE_COMPACTION_MODE_ENV]: 'swap-only',
        [COMPACTION_MODE_ENV]: 'off',
      }),
    ).toBe('blocking');
    expect(resolveCompactionProactiveOverride({ [NCODE_COMPACTION_MODE_ENV]: 'auto' })).toBeUndefined();
    expect(resolveCompactionProactiveOverride({ [NCODE_COMPACTION_MODE_ENV]: 'on-swap' })).toBe(false);
    expect(resolveCompactionProactiveOverride({ [NCODE_COMPACTION_MODE_ENV]: 'swap-only' })).toBe(false);
    expect(resolveCompactionProactiveOverride({ [NCODE_COMPACTION_MODE_ENV]: 'always' })).toBe(true);
    expect(resolveCompactionProactiveOverride({ [NCODE_COMPACTION_MODE_ENV]: 'adaptive' })).toBe(true);
    expect(() => resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'invalid' })).toThrow(
      /NCODE_COMPACTION_MODE/,
    );
  });
});

describe('budget composition clamps (blocking never above window − reserve)', () => {
  it('applies adaptive window defaults automatically when no explicit ratios are passed', () => {
    const base = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
    const w200 = resolveCompactionBudgets(base, { contextWindowTokens: 200_000 });
    expect(w200.backgroundThresholdRatio).toBe(0.58);
    expect(w200.blockingThresholdRatio).toBe(0.7);

    const w400 = resolveCompactionBudgets(base, { contextWindowTokens: 400_000 });
    expect(w400.backgroundThresholdRatio).toBe(0.75);
    expect(w400.blockingThresholdRatio).toBe(0.85);

    const w1m = resolveCompactionBudgets(base, { contextWindowTokens: 1_000_000 });
    expect(w1m.backgroundThresholdRatio).toBe(0.81);
    expect(w1m.blockingThresholdRatio).toBe(0.85);
  });
  it('the knobs apply verbatim when the reserve boundary is far above them', () => {
    const budgets = resolveCompactionBudgets(
      { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      { contextWindowTokens: 1_000_000 },
      { backgroundThresholdRatio: 0.65, blockingThresholdRatio: 0.9 },
    );
    expect(budgets.backgroundThresholdRatio).toBe(0.65);
    expect(budgets.blockingThresholdRatio).toBe(0.9);
  });

  it('a huge reserve pushes the blocking boundary below the knob — the boundary wins', () => {
    // reserve 50% of a 200k window: the blocking boundary is 0.5, and the
    // background clamps to it (a band below the boundary cannot exist).
    const budgets = resolveCompactionBudgets(
      { enabled: true, reserveTokens: 100_000, keepRecentTokens: 20_000 },
      { contextWindowTokens: 200_000 },
      { backgroundThresholdRatio: 0.65, blockingThresholdRatio: 0.9 },
    );
    expect(budgets.blockingThresholdRatio).toBeCloseTo(0.5, 12);
    expect(budgets.backgroundThresholdRatio).toBeCloseTo(0.5, 12);
  });

  it('a background knob above the blocking knob clamps to blocking', () => {
    const budgets = resolveCompactionBudgets(
      { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      { contextWindowTokens: 1_000_000 },
      { backgroundThresholdRatio: 0.95, blockingThresholdRatio: 0.9 },
    );
    expect(budgets.backgroundThresholdRatio).toBe(0.9);
    expect(budgets.blockingThresholdRatio).toBe(0.9);
  });

  it('the levels fire in the canon order: none < background < blocking', () => {
    const budgets = resolveCompactionBudgets(
      { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      { contextWindowTokens: 1_000_000 },
      { backgroundThresholdRatio: 0.65, blockingThresholdRatio: 0.9 },
    );
    expect(evaluateTriggers({ tokens: 640_000 }, budgets).level).toBe('none');
    expect(evaluateTriggers({ tokens: 650_000 }, budgets).level).toBe('background');
    expect(evaluateTriggers({ tokens: 900_000 }, budgets).level).toBe('blocking');
  });

  it('resolveBlockingKeepRecentTokens computes pure runway tail across windows and clamps safely', () => {
    expect(MAX_READY_TAIL_SHARE).toBe(0.4);
    // 400K: bg 75% -> swap 85% = 40K pure runway tail (no legacy +20K).
    expect(
      resolveBlockingKeepRecentTokens({
        tokenBudget: 400_000,
        backgroundThresholdRatio: 0.75,
        blockingThresholdRatio: 0.85,
        retainedUserTokens: 20_000,
      }),
    ).toBe(40_000);
    // 1M: bg 81% -> swap 85% = 40K pure runway tail.
    expect(
      resolveBlockingKeepRecentTokens({
        tokenBudget: 1_000_000,
        backgroundThresholdRatio: 0.81,
        blockingThresholdRatio: 0.85,
        retainedUserTokens: 20_000,
      }),
    ).toBe(40_000);
    // 256K: bg 64.56% -> swap 76.56% = ~30.72K pure runway tail.
    expect(
      resolveBlockingKeepRecentTokens({
        tokenBudget: 256_000,
        backgroundThresholdRatio: 0.6456,
        blockingThresholdRatio: 0.7656,
        retainedUserTokens: 20_480,
      }),
    ).toBe(30_720);
    // 200K: bg 58% -> swap 70% = 24K pure runway tail.
    expect(
      resolveBlockingKeepRecentTokens({
        tokenBudget: 200_000,
        backgroundThresholdRatio: 0.58,
        blockingThresholdRatio: 0.7,
        retainedUserTokens: 16_000,
      }),
    ).toBe(24_000);
    // 128K: bg 53% -> swap 65% = 15.36K pure runway tail.
    expect(
      resolveBlockingKeepRecentTokens({
        tokenBudget: 128_000,
        backgroundThresholdRatio: 0.53,
        blockingThresholdRatio: 0.65,
        retainedUserTokens: 10_240,
      }),
    ).toBe(15_360);
    // Extreme custom spread (40% -> 95% on 400K) caps runway at 40% of blocking (380K * 0.4 = 152K).
    expect(
      resolveBlockingKeepRecentTokens({
        tokenBudget: 400_000,
        backgroundThresholdRatio: 0.4,
        blockingThresholdRatio: 0.95,
        retainedUserTokens: 20_000,
      }),
    ).toBe(152_000);
    // Explicit non-zero baseKeepRecentTokens still works and clamps to leave headroom below blocking.
    expect(
      resolveBlockingKeepRecentTokens({
        baseKeepRecentTokens: 80_000,
        tokenBudget: 128_000,
        backgroundThresholdRatio: 0.53,
        blockingThresholdRatio: 0.65,
        retainedUserTokens: 10_240,
      }),
    ).toBe(Math.floor(128_000 * 0.65) - 2_048 - 10_240);
    // Non-positive runway (blocking <= background) returns 0 when base omitted.
    expect(
      resolveBlockingKeepRecentTokens({
        tokenBudget: 400_000,
        backgroundThresholdRatio: 0.85,
        blockingThresholdRatio: 0.85,
      }),
    ).toBe(0);
    // Invalid/zero tokenBudget returns 0 when base omitted, or explicit base unchanged.
    expect(
      resolveBlockingKeepRecentTokens({
        tokenBudget: 0,
        backgroundThresholdRatio: 0.75,
        blockingThresholdRatio: 0.85,
      }),
    ).toBe(0);
    expect(
      resolveBlockingKeepRecentTokens({
        baseKeepRecentTokens: 20_000,
        tokenBudget: 0,
        backgroundThresholdRatio: 0.75,
        blockingThresholdRatio: 0.85,
      }),
    ).toBe(20_000);
  });
});
