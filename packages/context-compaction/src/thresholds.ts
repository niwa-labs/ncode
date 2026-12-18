/**
 * Wave 3 (canon 05 §2.3/§2.7): the explicit threshold knobs of the double
 * trigger — the codex background scheme, updated with DeepSeek Harness
 * window-aware adaptive defaults.
 *
 * - The BLOCKING threshold (swap/admission edge, never above `window − reserve`)
 *   follows DeepSeek Harness's `min(0.80 * W, W - 65_536)` headroom curve
 *   (with headroom capped at 35% of `W` so small BYOK windows stay >= 65%):
 *   - `128K`: **65%** (~83K — 45K headroom)
 *   - `200K`: **67.23%** (~134.5K — exact 65_536 headroom)
 *   - `400K`: **80%** (320K — 80K headroom)
 *   - `512K`: **80%** (~410K — 102K headroom)
 *   - `1M`: **80%** (800K — 200K headroom)
 * - The BACKGROUND (proactive) threshold starts non-blocking summarization ahead
 *   of the blocking edge by a fixed token lead (`60K`, capped at `15%` of the
 *   window on windows below 400K):
 *   - `128K`: 50% (64K) -> 65% (83.2K)
 *   - `200K`: 52.23% (104.5K) -> 67.23% (134.5K)
 *   - `400K`: 65% (260K) -> 80% (320K) — 60K lead, 80K headroom
 *   - `512K`: 68.28% (349.6K) -> 80% (409.6K) — 60K lead, 102K headroom
 *   - `1M`: 74% (740K) -> 80% (800K) — 60K lead, 200K headroom
 *
 * Explicit env knobs (`NCODE_COMPACTION_BG_THRESHOLD` /
 * `MCODE_COMPACTION_BG_THRESHOLD`, `NCODE_COMPACTION_BLOCKING_THRESHOLD` /
 * `MCODE_COMPACTION_BLOCKING_THRESHOLD`, `NCODE_COMPACTION_PROACTIVE` /
 * `MCODE_COMPACTION_PROACTIVE`) override the defaults when set; invalid values
 * fail closed with a clear error.
 *
 * @module
 */

import { DEFAULT_BACKGROUND_THRESHOLD_RATIO, DEFAULT_BLOCKING_THRESHOLD_RATIO } from './estimate.js';

/** Context window anchor up to which the high-utilization blocking ratio applies. */
export const ADAPTIVE_SMALL_WINDOW_TOKENS = 400_000;

/** Context window anchor at or above which the conservative large-window ratio applies. */
export const ADAPTIVE_LARGE_WINDOW_TOKENS = 1_000_000;

/** Default blocking ceiling ratio (DeepSeek Harness 80% ceiling). */
export const ADAPTIVE_SMALL_BLOCKING_RATIO = 0.8;

/** Default blocking ratio on large windows (`>= 1M`, DeepSeek Harness 80% ceiling). */
export const ADAPTIVE_LARGE_BLOCKING_RATIO = 0.8;

/** Minimum free headroom reserved below the context window (DeepSeek Harness `65_536` tokens). */
export const ADAPTIVE_HEADROOM_TOKENS = 65_536;

/** Upper bound on headroom as a share of tiny BYOK windows so blocking stays `>= 65%`. */
export const ADAPTIVE_MAX_HEADROOM_RATIO = 0.35;

/** Fixed token lead for background preparation ahead of blocking admission (matches ~30-60s burst growth). */
export const ADAPTIVE_BACKGROUND_LEAD_TOKENS = 60_000;

/** Maximum background lead as a share of the window on windows below 400K. */
export const ADAPTIVE_MAX_BACKGROUND_LEAD_RATIO = 0.15;

/** Window-agnostic fallback background percent (matches the 400K anchor: 80% - 15%). */
export const DEFAULT_BACKGROUND_THRESHOLD_PERCENT = 65;

/** Window-agnostic fallback blocking percent (matches DeepSeek Harness 80% ceiling). */
export const DEFAULT_BLOCKING_THRESHOLD_PERCENT = 80;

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

/** Primary env knob: select auto-compaction mode (`adaptive` | `swap-only` | `off`). */
export const NCODE_COMPACTION_MODE_ENV = 'NCODE_COMPACTION_MODE';

/** Legacy env knob: select auto-compaction mode (`adaptive` | `swap-only` | `off`). */
export const COMPACTION_MODE_ENV = 'MCODE_COMPACTION_MODE';

export type CompactionModeEnv = 'adaptive' | 'blocking' | 'off';

export interface CompactionThresholdRatios {
  readonly backgroundThresholdRatio: number;
  readonly blockingThresholdRatio: number;
}

function roundRatio(ratio: number): number {
  return Math.round(ratio * 10_000) / 10_000;
}

/**
 * Computes the window-aware default `(background, blocking)` threshold ratios
 * following DeepSeek Harness's `min(0.80 * W, W - 65_536)` curve (headroom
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
  if (
    normalized === 'adaptive' ||
    normalized === 'background' ||
    normalized === 'auto' ||
    normalized === 'on'
  ) {
    return 'adaptive';
  }
  if (normalized === 'swap-only' || normalized === 'blocking' || normalized === 'swap') {
    return 'blocking';
  }
  if (normalized === 'off' || normalized === 'none' || normalized === 'disabled') {
    return 'off';
  }
  throw new Error(
    `Unsupported ${envName} value '${raw}' (expected adaptive, swap-only, or off)`,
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
 * Returns `undefined` when unset so the runtime applies its default (enabled).
 */
export function resolveCompactionProactiveOverride(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean | undefined {
  const explicitBool =
    parseExplicitBooleanEnv(NCODE_COMPACTION_PROACTIVE_ENV, env) ??
    parseExplicitBooleanEnv(COMPACTION_PROACTIVE_ENV, env);
  if (explicitBool !== undefined) return explicitBool;
  const mode = resolveCompactionModeEnv(env);
  if (mode === 'adaptive') return true;
  if (mode === 'blocking' || mode === 'off') return false;
  return undefined;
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
