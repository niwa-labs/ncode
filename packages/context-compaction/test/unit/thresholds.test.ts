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
  COMPACTION_PROACTIVE_ENV,
  DEFAULT_BACKGROUND_THRESHOLD_PERCENT,
  DEFAULT_BLOCKING_THRESHOLD_PERCENT,
  NCODE_COMPACTION_BG_THRESHOLD_ENV,
  NCODE_COMPACTION_PROACTIVE_ENV,
  evaluateTriggers,
  hasExplicitCompactionBackgroundThresholdEnv,
  resolveCompactionBackgroundThresholdRatio,
  resolveCompactionBlockingThresholdRatio,
  resolveCompactionBudgets,
  resolveCompactionProactiveOverride,
  resolveDefaultCompactionThresholds,
} from '../../src/index.js';

describe('threshold knobs (window-aware adaptive defaults + env overrides)', () => {
  it('defaults use the <=400K window-agnostic fallback (77% background, 92% blocking)', () => {
    expect(DEFAULT_BACKGROUND_THRESHOLD_PERCENT).toBe(77);
    expect(DEFAULT_BLOCKING_THRESHOLD_PERCENT).toBe(92);
    expect(resolveCompactionBackgroundThresholdRatio({})).toBe(0.77);
    expect(resolveCompactionBlockingThresholdRatio({})).toBe(0.92);
  });

  it('scales smoothly across context windows (92% <=400K tapering to 90% >=1M, 60K/15% lead)', () => {
    // <= 400K: 92% blocking, 15% (up to 60K) lead -> 77% background.
    expect(resolveDefaultCompactionThresholds(200_000)).toEqual({
      backgroundThresholdRatio: 0.77,
      blockingThresholdRatio: 0.92,
    });
    expect(resolveDefaultCompactionThresholds(400_000)).toEqual({
      backgroundThresholdRatio: 0.77,
      blockingThresholdRatio: 0.92,
    });
    // 512K: smoothly interpolated (~79.9% -> ~91.6%, 60K lead).
    const mid = resolveDefaultCompactionThresholds(512_000);
    expect(mid.blockingThresholdRatio).toBeCloseTo(0.9163, 4);
    expect(mid.backgroundThresholdRatio).toBeCloseTo(0.7991, 4);
    expect((mid.blockingThresholdRatio - mid.backgroundThresholdRatio) * 512_000).toBeCloseTo(60_000, -2);
    // 1M: 84% (840K) background -> 90% (900K) blocking, 60K lead (matches MCode 90%).
    expect(resolveDefaultCompactionThresholds(1_000_000)).toEqual({
      backgroundThresholdRatio: 0.84,
      blockingThresholdRatio: 0.9,
    });
    // 2M: clamped at 90% blocking with 60K lead (87% -> 90%).
    expect(resolveDefaultCompactionThresholds(2_000_000)).toEqual({
      backgroundThresholdRatio: 0.87,
      blockingThresholdRatio: 0.9,
    });
  });

  it('parses explicit integer percentages and overrides the adaptive curve', () => {
    expect(resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '70' }, 1_000_000)).toBe(0.7);
    expect(resolveCompactionBlockingThresholdRatio({ [COMPACTION_BLOCKING_THRESHOLD_ENV]: '85' }, 1_000_000)).toBe(0.85);
  });

  it('ignores blank values and fails closed on garbage', () => {
    expect(resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '  ' })).toBe(0.77);
    expect(resolveCompactionBackgroundThresholdRatio({ [COMPACTION_BG_THRESHOLD_ENV]: '  ' }, 1_000_000)).toBe(0.84);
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
  });
});

describe('budget composition clamps (blocking never above window − reserve)', () => {
  it('applies adaptive window defaults automatically when no explicit ratios are passed', () => {
    const base = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
    const w200 = resolveCompactionBudgets(base, { contextWindowTokens: 200_000 });
    expect(w200.backgroundThresholdRatio).toBe(0.77);
    expect(w200.blockingThresholdRatio).toBeCloseTo((200_000 - 16_384) / 200_000, 12);

    const w400 = resolveCompactionBudgets(base, { contextWindowTokens: 400_000 });
    expect(w400.backgroundThresholdRatio).toBe(0.77);
    expect(w400.blockingThresholdRatio).toBe(0.92);

    const w1m = resolveCompactionBudgets(base, { contextWindowTokens: 1_000_000 });
    expect(w1m.backgroundThresholdRatio).toBe(0.84);
    expect(w1m.blockingThresholdRatio).toBe(0.9);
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
