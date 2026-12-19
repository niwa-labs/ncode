/**
 * Wave 3 (canon 05 §2.3/§2.7): the explicit threshold knobs of the double
 * trigger — the codex background scheme, updated with a DeepSeek Harness-style
 * floating headroom curve anchored at an 85% ceiling.
 *
 * - The BLOCKING threshold (swap/admission edge, never above `window − reserve`)
 *   follows `min(0.85 * W, W - 60_000)` (with headroom capped at 35% of `W` so
 *   small BYOK windows stay >= 65%):
 *   - `128K`: **65%** (~83K — 45K headroom)
 *   - `200K`: **70%** (140K — 60K headroom)
 *   - `400K`: **85%** (340K — 60K headroom)
 *   - `512K`: **85%** (~435K — 77K headroom)
 *   - `1M`: **85%** (850K — 150K headroom)
 * - The BACKGROUND (proactive) threshold starts non-blocking summarization ahead
 *   of the blocking edge by a fixed token lead (`60K`, capped at `15%` of the
 *   window on windows below 400K):
 *   - `128K`: 50% (64K) -> 65% (83.2K)
 *   - `200K`: 55% (110K) -> 70% (140K)
 *   - `400K`: 70% (280K) -> 85% (340K) — 60K lead, 60K headroom
 *   - `512K`: 73.28% (375.2K) -> 85% (435.2K) — 60K lead, 77K headroom
 *   - `1M`: 79% (790K) -> 85% (850K) — 60K lead, 150K headroom
 *
 * Explicit env knobs (`NCODE_COMPACTION_BG_THRESHOLD` /
 * `MCODE_COMPACTION_BG_THRESHOLD`, `NCODE_COMPACTION_BLOCKING_THRESHOLD` /
 * `MCODE_COMPACTION_BLOCKING_THRESHOLD`, `NCODE_COMPACTION_PROACTIVE` /
 * `MCODE_COMPACTION_PROACTIVE`) override the defaults when set; invalid values
 * fail closed with a clear error.
 *
 * @module
 */

import {
  DEFAULT_BACKGROUND_THRESHOLD_RATIO,
  DEFAULT_BLOCKING_THRESHOLD_RATIO,
  resolveKeepRecentTokens,
} from './estimate.js';

/** Context window anchor up to which the high-utilization blocking ratio applies. */
export const ADAPTIVE_SMALL_WINDOW_TOKENS = 400_000;

/** Context window anchor at or above which the conservative large-window ratio applies. */
export const ADAPTIVE_LARGE_WINDOW_TOKENS = 1_000_000;

/** Default blocking ceiling ratio (85% ceiling with floating headroom below 400K). */
export const ADAPTIVE_SMALL_BLOCKING_RATIO = 0.85;

/** Default blocking ratio on large windows (`>= 1M`, 85% ceiling). */
export const ADAPTIVE_LARGE_BLOCKING_RATIO = 0.85;

/** Minimum free headroom reserved below the context window (60K tokens — exact 85% at 400K, floats down below 400K). */
export const ADAPTIVE_HEADROOM_TOKENS = 60_000;

/** Upper bound on headroom as a share of tiny BYOK windows so blocking stays `>= 65%`. */
export const ADAPTIVE_MAX_HEADROOM_RATIO = 0.35;

/** Fixed token lead for background preparation ahead of blocking admission (matches ~30-60s burst growth). */
export const ADAPTIVE_BACKGROUND_LEAD_TOKENS = 60_000;

/** Maximum background lead as a share of the window on windows below 400K. */
export const ADAPTIVE_MAX_BACKGROUND_LEAD_RATIO = 0.15;

/**
 * Maximum appended runway share (of the blocking budget) that a prepared
 * background summary may carry on admission — and the cap used by
 * {@link resolveBlockingKeepRecentTokens} so blocking and background cuts match.
 */
export const MAX_READY_TAIL_SHARE = 0.4;

/** Window-agnostic fallback background percent (matches the 400K anchor: 85% - 15%). */
export const DEFAULT_BACKGROUND_THRESHOLD_PERCENT = 70;

/** Window-agnostic fallback blocking percent (matches the 85% ceiling). */
export const DEFAULT_BLOCKING_THRESHOLD_PERCENT = 85;

/** Primary env knob: the background (non-blocking) trigger, percent of the window. */
export const NCODE_COMPACTION_BG_THRESHOLD_ENV = 'NCODE_COMPACTION_BG_THRESHOLD';

/** Legacy env knob: the background (non-blocking) trigger, percent of the window. */
export const COMPACTION_BG_THRESHOLD_ENV = 'MCODE_COMPACTION_BG_THRESHOLD';

/** Primary env knob: the blocking trigger, percent of the window. */
export const NCODE_COMPACTION_BLOCKING_THRESHOLD_ENV = 'NCODE_COMPACTION_BLOCKING_THRESHOLD';

/** Legacy env knob: the blocking trigger, percent of the window. */
export const COMPACTION_BLOCKING_THRESHOLD_ENV = 'MCODE_COMPACTION_BLOCKING_THRESHOLD';

/** Primary env knob: explicitly enable (`1`/`true`/`on`) or disable (`0`/`false`/`off`) proactive background compaction. */
export const NCODE_COMPACTION_PROACTIVE_ENV = 'NCODE_COMPACTION_PROACTIVE';

/** Legacy env knob: explicitly enable or disable proactive background compaction. */
export const COMPACTION_PROACTIVE_ENV = 'MCODE_COMPACTION_PROACTIVE';

/** Primary env knob: select auto-compaction mode (`auto` | `always` | `on-swap` | `off`). */
export const NCODE_COMPACTION_MODE_ENV = 'NCODE_COMPACTION_MODE';

/** Legacy env knob: select auto-compaction mode (`auto` | `always` | `on-swap` | `off`). */
export const COMPACTION_MODE_ENV = 'MCODE_COMPACTION_MODE';

export type CompactionModeEnv = 'auto' | 'adaptive' | 'blocking' | 'off';

export interface CompactionThresholdRatios {
  readonly backgroundThresholdRatio: number;
  readonly blockingThresholdRatio: number;
}

function roundRatio(ratio: number): number {
  return Math.round(ratio * 10_000) / 10_000;
}

/**
 * Computes the window-aware default `(background, blocking)` threshold ratios
 * following the floating headroom curve `min(0.85 * W, W - 60_000)` (headroom
 * capped at 35% of `W` for tiny windows), with a fixed 60K-token background
 * lead (capped at 15% of the window below 400K).
 */
export function resolveDefaultCompactionThresholds(
  contextWindowTokens?: number,
): CompactionThresholdRatios {
  if (
    contextWindowTokens === undefined ||
    !Number.isFinite(contextWindowTokens) ||
    contextWindowTokens <= 0
  ) {
    return {
      backgroundThresholdRatio: DEFAULT_BACKGROUND_THRESHOLD_PERCENT / 100,
      blockingThresholdRatio: DEFAULT_BLOCKING_THRESHOLD_PERCENT / 100,
    };
  }
  const effectiveHeadroom = Math.min(
    ADAPTIVE_HEADROOM_TOKENS,
    Math.floor(contextWindowTokens * ADAPTIVE_MAX_HEADROOM_RATIO),
  );
  const headroomBlockingRatio = (contextWindowTokens - effectiveHeadroom) / contextWindowTokens;
  const blockingThresholdRatio = roundRatio(
    Math.min(ADAPTIVE_LARGE_BLOCKING_RATIO, headroomBlockingRatio),
  );
  const leadRatio = Math.min(
    ADAPTIVE_BACKGROUND_LEAD_TOKENS / contextWindowTokens,
    ADAPTIVE_MAX_BACKGROUND_LEAD_RATIO,
  );
  const backgroundThresholdRatio = roundRatio(Math.max(0, blockingThresholdRatio - leadRatio));
  return { backgroundThresholdRatio, blockingThresholdRatio };
}

/**
 * Resolves the background threshold ratio. An explicit env override wins;
 * otherwise uses the window-aware adaptive default (or the window-agnostic
 * fallback when no window size is supplied).
 */
export function resolveCompactionBackgroundThresholdRatio(
  env: Readonly<Record<string, string | undefined>> = process.env,
  contextWindowTokens?: number,
): number {
  const explicit =
    parseExplicitThresholdRatio(NCODE_COMPACTION_BG_THRESHOLD_ENV, env) ??
    parseExplicitThresholdRatio(COMPACTION_BG_THRESHOLD_ENV, env);
  if (explicit !== undefined) return explicit;
  return resolveDefaultCompactionThresholds(contextWindowTokens).backgroundThresholdRatio;
}

/**
 * Resolves the blocking threshold ratio. An explicit env override wins;
 * otherwise uses the window-aware adaptive default. The `window − reserve`
 * ceiling is applied at budget composition (`resolveCompactionBudgets`), where
 * the model settings are known.
 */
export function resolveCompactionBlockingThresholdRatio(
  env: Readonly<Record<string, string | undefined>> = process.env,
  contextWindowTokens?: number,
): number {
  const explicit =
    parseExplicitThresholdRatio(NCODE_COMPACTION_BLOCKING_THRESHOLD_ENV, env) ??
    parseExplicitThresholdRatio(COMPACTION_BLOCKING_THRESHOLD_ENV, env);
  if (explicit !== undefined) return explicit;
  return resolveDefaultCompactionThresholds(contextWindowTokens).blockingThresholdRatio;
}

function parseExplicitThresholdRatio(
  envName: string,
  env: Readonly<Record<string, string | undefined>>,
): number | undefined {
  const raw = env[envName]?.trim();
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 99) {
    throw new Error(
      `Unsupported ${envName} value '${raw}' (an integer percentage in 1..99 is expected)`,
    );
  }
  return value / 100;
}

function parseExplicitBooleanEnv(
  envName: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean | undefined {
  const raw = env[envName]?.trim();
  if (raw === undefined || raw === '') return undefined;
  const normalized = raw.toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  throw new Error(
    `Unsupported ${envName} value '${raw}' (expected 1/true/on or 0/false/off)`,
  );
}

function parseExplicitCompactionModeEnv(
  envName: string,
  env: Readonly<Record<string, string | undefined>>,
): CompactionModeEnv | undefined {
  const raw = env[envName]?.trim();
  if (raw === undefined || raw === '') return undefined;
  const normalized = raw.toLowerCase();
  if (normalized === 'auto') {
    return 'auto';
  }
  if (
    normalized === 'adaptive' ||
    normalized === 'background' ||
    normalized === 'always' ||
    normalized === 'bg' ||
    normalized === 'on'
  ) {
    return 'adaptive';
  }
  if (
    normalized === 'swap-only' ||
    normalized === 'on-swap' ||
    normalized === 'blocking' ||
    normalized === 'swap'
  ) {
    return 'blocking';
  }
  if (normalized === 'off' || normalized === 'none' || normalized === 'disabled') {
    return 'off';
  }
  throw new Error(
    `Unsupported ${envName} value '${raw}' (expected auto, always, on-swap, or off)`,
  );
}

/**
 * Resolves an explicit auto-compaction mode override from env
 * (`NCODE_COMPACTION_MODE` or legacy `MCODE_COMPACTION_MODE`).
 */
export function resolveCompactionModeEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CompactionModeEnv | undefined {
  return (
    parseExplicitCompactionModeEnv(NCODE_COMPACTION_MODE_ENV, env) ??
    parseExplicitCompactionModeEnv(COMPACTION_MODE_ENV, env)
  );
}

/**
 * Resolves an explicit proactive background compaction override from env
 * (`NCODE_COMPACTION_PROACTIVE` / `MCODE_COMPACTION_PROACTIVE`, or
 * `NCODE_COMPACTION_MODE` / `MCODE_COMPACTION_MODE`).
 * Returns `undefined` when unset or set to `auto` so the runtime decides from
 * the session surface (`interactiveSurface === true` enables background prep).
 */
export function resolveCompactionProactiveOverride(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean | undefined {
  const explicitBool =
    parseExplicitBooleanEnv(NCODE_COMPACTION_PROACTIVE_ENV, env) ??
    parseExplicitBooleanEnv(COMPACTION_PROACTIVE_ENV, env);
  if (explicitBool !== undefined) return explicitBool;
  const mode = resolveCompactionModeEnv(env);
  if (mode === 'auto') return undefined;
  if (mode === 'adaptive') return true;
  if (mode === 'blocking' || mode === 'off') return false;
  return undefined;
}

/**
 * Computes the effective `keepRecentTokens` for blocking (on-swap) auto-compaction
 * when no prepared background buffer is ready, matching the live verbatim tail
 * that background pre-compaction would have preserved across the runway
 * `(blockingRatio - backgroundRatio) * tokenBudget`:
 *
 * - 400K (`70% -> 85%`, base `20K`): `20K + 60K = 80K`
 * - 1M (`79% -> 85%`, base `20K`): `20K + 60K = 80K`
 * - 200K (`55% -> 70%`, base `20K`): `20K + 30K = 50K`
 * - 128K (`50% -> 65%`, base `20K`): `20K + 19.2K = 39.2K`
 *
 * Caps the added runway at {@link MAX_READY_TAIL_SHARE} of the blocking edge
 * and clamps the total with {@link resolveKeepRecentTokens} against
 * `blockingThresholdRatio` so post-compaction headroom stays valid.
 */
export function resolveBlockingKeepRecentTokens(input: {
  readonly baseKeepRecentTokens: number;
  readonly tokenBudget: number;
  readonly backgroundThresholdRatio: number;
  readonly blockingThresholdRatio: number;
  readonly summaryHeadroomTokens?: number;
  readonly retainedUserTokens?: number;
}): number {
  const base =
    Number.isFinite(input.baseKeepRecentTokens) && input.baseKeepRecentTokens > 0
      ? Math.floor(input.baseKeepRecentTokens)
      : 0;
  if (!Number.isFinite(input.tokenBudget) || input.tokenBudget <= 0) return base;
  const rawRunway = Math.max(
    0,
    Math.round(input.tokenBudget * (input.blockingThresholdRatio - input.backgroundThresholdRatio)),
  );
  const blockingTokens = input.tokenBudget * input.blockingThresholdRatio;
  const maxAdmittedRunway = Math.max(0, Math.floor(blockingTokens * MAX_READY_TAIL_SHARE));
  const runway = Math.min(rawRunway, maxAdmittedRunway);
  return resolveKeepRecentTokens(
    base + runway,
    input.tokenBudget,
    input.summaryHeadroomTokens,
    input.blockingThresholdRatio,
    input.retainedUserTokens,
  );
}

/**
 * Returns `true` when an operator or test explicitly configured a background
 * compaction threshold percentage in env (`NCODE_COMPACTION_BG_THRESHOLD` or
 * `MCODE_COMPACTION_BG_THRESHOLD`).
 */
export function hasExplicitCompactionBackgroundThresholdEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const primary = env[NCODE_COMPACTION_BG_THRESHOLD_ENV]?.trim();
  if (primary !== undefined && primary !== '') return true;
  const legacy = env[COMPACTION_BG_THRESHOLD_ENV]?.trim();
  return legacy !== undefined && legacy !== '';
}

export { DEFAULT_BACKGROUND_THRESHOLD_RATIO, DEFAULT_BLOCKING_THRESHOLD_RATIO };
