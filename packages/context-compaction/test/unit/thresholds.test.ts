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
  NCODE_COMPACTION_BG_THRESHOLD_ENV,
  NCODE_COMPACTION_MODE_ENV,
  NCODE_COMPACTION_PROACTIVE_ENV,
  evaluateTriggers,
  hasExplicitCompactionBackgroundThresholdEnv,
  resolveCompactionBackgroundThresholdRatio,
  resolveCompactionBlockingThresholdRatio,
  resolveCompactionBudgets,
  resolveCompactionModeEnv,
  resolveCompactionProactiveOverride,
  resolveDefaultCompactionThresholds,
} from '../../src/index.js';

describe('threshold knobs (window-aware adaptive defaults + env overrides)', () => {
  it('defaults use the 400K window-agnostic fallback (65% background, 80% blocking)', () => {
    expect(DEFAULT_BACKGROUND_THRESHOLD_PERCENT).toBe(65);
    expect(DEFAULT_BLOCKING_THRESHOLD_PERCENT).toBe(80);
    expect(resolveCompactionBackgroundThresholdRatio({})).toBe(0.65);
    expect(resolveCompactionBlockingThresholdRatio({})).toBe(0.8);
  });

  it('follows DeepSeek Harness min(0.80 * W, W - 65_536) across context windows with 60K/15% bg lead', () => {
    // 128K: headroom capped at 35% -> 65% blocking, 15% lead -> 50% background.
    expect(resolveDefaultCompactionThresholds(128_000)).toEqual({
      backgroundThresholdRatio: 0.5,
      blockingThresholdRatio: 0.65,
    });
    // 200K: exact W - 65_536 = 134_464 (67.23% blocking), 15% lead -> 52.23% background.
    expect(resolveDefaultCompactionThresholds(200_000)).toEqual({
      backgroundThresholdRatio: 0.5223,
      blockingThresholdRatio: 0.6723,
    });
    // 400K: 80% blocking (320K), 60K/15% lead -> 65% background (260K).
    expect(resolveDefaultCompactionThresholds(400_000)).toEqual({
      backgroundThresholdRatio: 0.65,
      blockingThresholdRatio: 0.8,
    });
    // 512K: 80% blocking (409.6K), 60K lead -> ~68.28% background (~349.6K).
    const mid = resolveDefaultCompactionThresholds(512_000);
    expect(mid.blockingThresholdRatio).toBe(0.8);
    expect(mid.backgroundThresholdRatio).toBeCloseTo(0.6828, 4);
    expect((mid.blockingThresholdRatio - mid.backgroundThresholdRatio) * 512_000).toBeCloseTo(60_000, -2);
    // 1M: 74% (740K) background -> 80% (800K) blocking, 60K lead.
    expect(resolveDefaultCompactionThresholds(1_000_000)).toEqual({
      backgroundThresholdRatio: 0.74,
      blockingThresholdRatio: 0.8,
    });
    // 2M: 77% (1.54M) background -> 80% (1.6M) blocking, 60K lead.
    expect(resolveDefaultCompactionThresholds(2_000_000)).toEqual({
      backgroundThresholdRatio: 0.77,
      blockingThresholdRatio: 0.8,
    });
  });

  it('parses explicit integer percentages and overrides the adaptive curve', () => {
    expect(resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '70' }, 1_000_000)).toBe(0.7);
    expect(resolveCompactionBlockingThresholdRatio({ [COMPACTION_BLOCKING_THRESHOLD_ENV]: '85' }, 1_000_000)).toBe(0.85);
  });

  it('ignores blank values and fails closed on garbage', () => {
    expect(resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '  ' })).toBe(0.65);
    expect(resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '  ' }, 1_000_000)).toBe(0.74);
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
    expect(resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'adaptive' })).toBe('adaptive');
    expect(resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'swap-only' })).toBe('blocking');
    expect(resolveCompactionModeEnv({ [NCODE_COMPACTION_MODE_ENV]: 'off' })).toBe('off');
    expect(
      resolveCompactionModeEnv({
        [NCODE_COMPACTION_MODE_ENV]: 'swap-only',
        [COMPACTION_MODE_ENV]: 'off',
      }),
    ).toBe('blocking');
    expect(resolveCompactionProactiveOverride({ [NCODE_COMPACTION_MODE_ENV]: 'swap-only' })).toBe(false);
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
    expect(w200.backgroundThresholdRatio).toBe(0.5223);
    expect(w200.blockingThresholdRatio).toBe(0.6723);

    const w400 = resolveCompactionBudgets(base, { contextWindowTokens: 400_000 });
    expect(w400.backgroundThresholdRatio).toBe(0.65);
    expect(w400.blockingThresholdRatio).toBe(0.8);

    const w1m = resolveCompactionBudgets(base, { contextWindowTokens: 1_000_000 });
    expect(w1m.backgroundThresholdRatio).toBe(0.74);
    expect(w1m.blockingThresholdRatio).toBe(0.8);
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
});
