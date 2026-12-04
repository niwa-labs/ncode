export interface TuiProductFeatures {
  readonly queue: boolean;
  /** `/advisor`: the launcher turns it off in packages without the advisor (`beta.advisor`). */
  readonly advisor: boolean;
  /**
   * Thinker / structured-context / stage-tracking surface (dual-rail status bar, `/thinker`,
   * `/stages`, 2nd-context `/context` breakdown, and Thinker transcript cards). Strictly opt-in:
   * off by default so the default TUI stays identical to upstream MCode.
   */
  readonly thinker: boolean;
}

export const MINIMAX_CODE_MVP_TUI_PRODUCT_FEATURES: TuiProductFeatures = Object.freeze({
  queue: true,
  advisor: true,
  thinker: false,
});

export function resolveTuiProductFeatures(
  overrides: Partial<TuiProductFeatures> | undefined,
): TuiProductFeatures {
  return {
    ...MINIMAX_CODE_MVP_TUI_PRODUCT_FEATURES,
    ...overrides,
  };
}

function parseThinkerBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  return undefined;
}

function parseThinkerContextMode(raw: string | undefined): 'raw' | 'graph' | 'fold' | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'raw' || v === 'default' || v === 'off') return 'raw';
  if (v === 'graph' || v === 'structured' || v === 'living') return 'graph';
  if (v === 'fold' || v === 'fast' || v === 'tree_fold') return 'fold';
  return undefined;
}

function parseThinkerStages(raw: string | undefined): 'off' | 'track' | 'steer' | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'off' || v === '0' || v === 'false' || v === 'none') return 'off';
  if (v === 'track' || v === 'observe' || v === 'readonly') return 'track';
  if (v === 'steer' || v === 'on' || v === '1' || v === 'true' || v === 'feedback') return 'steer';
  return undefined;
}

/**
 * Matches `resolveContextStructurerConfig` in `@mavis/local-runtime-v2`: Thinker UI is active
 * only when the caller explicitly opts in via `--context-mode`, `--stages`, `NCODE_CONTEXT_MODE`,
 * `NCODE_STAGES`, or `NCODE_CONTEXT_STRUCTURER=1`.
 */
export function isTuiThinkerEnabled(input?: {
  readonly contextMode?: string;
  readonly stages?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): boolean {
  const env = input?.env ?? process.env;
  const explicitEnabled = parseThinkerBoolEnv(env.NCODE_CONTEXT_STRUCTURER);
  const explicitPreset =
    parseThinkerContextMode(input?.contextMode) ??
    parseThinkerContextMode(env.NCODE_CONTEXT_MODE);
  const explicitStages =
    parseThinkerStages(input?.stages) ?? parseThinkerStages(env.NCODE_STAGES);
  const effectiveEnabled = explicitPreset !== undefined ? undefined : explicitEnabled;
  const rewriteEnabled =
    explicitPreset !== undefined
      ? explicitPreset !== 'raw'
      : effectiveEnabled === false
        ? false
        : (effectiveEnabled ?? false);
  const stages =
    explicitStages ?? (effectiveEnabled === false ? 'off' : rewriteEnabled ? 'steer' : 'off');
  return rewriteEnabled || stages !== 'off';
}
