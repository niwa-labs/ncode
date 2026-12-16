/**
 * Wave 3 (canon 05 §2.3/§2.7): the explicit threshold knobs of the double
 * trigger — the codex background scheme, updated with window-aware adaptive
 * defaults.
 *
 * - The BLOCKING threshold (swap/admission edge, never above `window − reserve`)
 *   scales smoothly with the model's context window:
 *   - `<= 400K`: **92%** (squeezes small/medium windows hard while preserving
 *     ~32K output+thinking room on 400K and respecting `reserveTokens` on
 *     smaller windows like 128K/200K);
 *   - `400K..1M`: linear taper from **92%** down to **90%** (~91.6% on 512K);
 *   - `>= 1M`: **90%** (900K on 1M — matches upstream MCode's 90% large-window
 *     trigger while leaving 100K output+thinking headroom).
 * - The BACKGROUND (proactive) threshold starts non-blocking summarization ahead
 *   of the blocking edge by a fixed token lead (`60K`, capped at `15%` of the
 *   window on windows below 400K). By default, proactive background compaction
 *   is active only for interactive terminal sessions; ACP, headless `exec`,
 *   SDK, and non-interactive runs wait until the blocking threshold unless
 *   explicitly opted in:
 *   - `200K`: 77% (154K) -> 91.8% (183.6K with 16K reserve)
 *   - `400K`: 77% (308K) -> 92% (368K) — 60K lead, 32K headroom
 *   - `512K`: 79.9% (409K) -> 91.6% (469K) — 60K lead, 43K headroom
 *   - `1M`: 84% (840K) -> 90% (900K) — 60K lead, 100K headroom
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

/** Default blocking ratio on small/medium windows (`<= 400K`, before `reserveTokens` clamp). */
export const ADAPTIVE_SMALL_BLOCKING_RATIO = 0.92;

/** Default blocking ratio on large windows (`>= 1M`), matching upstream MCode's 90% ceiling. */
export const ADAPTIVE_LARGE_BLOCKING_RATIO = 0.9;

/** Fixed token lead for background preparation ahead of blocking admission (matches ~30-60s burst growth). */
export const ADAPTIVE_BACKGROUND_LEAD_TOKENS = 60_000;

/** Maximum background lead as a share of the window on windows below 400K. */
export const ADAPTIVE_MAX_BACKGROUND_LEAD_RATIO = 0.15;

/** Window-agnostic fallback background percent (matches the `<= 400K` anchor: 92% - 15%). */
export const DEFAULT_BACKGROUND_THRESHOLD_PERCENT = 77;

/** Window-agnostic fallback blocking percent (matches the `<= 400K` anchor). */
export const DEFAULT_BLOCKING_THRESHOLD_PERCENT = 92;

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

export interface CompactionThresholdRatios {
  readonly backgroundThresholdRatio: number;
  readonly blockingThresholdRatio: number;
}

function roundRatio(ratio: number): number {
  return Math.round(ratio * 10_000) / 10_000;
}

/**
 * Computes the window-aware default `(background, blocking)` threshold ratios:
 * 92% blocking at `<= 400K` tapering linearly to 90% at `>= 1M`, with a fixed
 * 60K-token background lead (capped at 15% of the window below 400K).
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
  const t = Math.min(
    1,
    Math.max(
      0,
      (contextWindowTokens - ADAPTIVE_SMALL_WINDOW_TOKENS) /
        (ADAPTIVE_LARGE_WINDOW_TOKENS - ADAPTIVE_SMALL_WINDOW_TOKENS),
    ),
  );
  const blockingThresholdRatio = roundRatio(
    ADAPTIVE_SMALL_BLOCKING_RATIO -
      (ADAPTIVE_SMALL_BLOCKING_RATIO - ADAPTIVE_LARGE_BLOCKING_RATIO) * t,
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

/**
 * Resolves an explicit proactive background compaction override from env
 * (`NCODE_COMPACTION_PROACTIVE` or legacy `MCODE_COMPACTION_PROACTIVE`).
 * Returns `undefined` when unset so the runtime applies its surface-aware
 * default (on for interactive TUI, off for ACP/exec/headless).
 */
export function resolveCompactionProactiveOverride(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean | undefined {
  return (
    parseExplicitBooleanEnv(NCODE_COMPACTION_PROACTIVE_ENV, env) ??
    parseExplicitBooleanEnv(COMPACTION_PROACTIVE_ENV, env)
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
