/** When a context compaction may use a model other than the Turn's own. */
export type CompactionModelMode = 'off' | 'cache_expired' | 'always';

/** Shape of the checkpoint request: the main request's prefix, or a standalone one. */
export type CompactionRequestShape = 'shared_prefix' | 'isolated';

export interface CompactionConfig {
  /** Compaction model key, in `defaultModel` form. Absent: compaction follows the Turn's model. */
  readonly model?: string;
  /**
   * The compaction model's variant, in `defaultModelVariant` form (`''` is meaningful). Read
   * only with `model`; absent: the model's own configured level.
   */
  readonly modelVariant?: string;
  /**
   * The compaction model's thinking effort, in `defaultModelThinking` form. Read only with
   * `model`; absent: the model's own configured level.
   */
  readonly modelThinking?: { readonly effort: string };
  readonly modelMode: CompactionModelMode;
  /** Cache lifetime assumed for routes whose real one is unknown, in seconds. */
  readonly defaultCacheTtlSeconds: number;
  readonly requestShape: CompactionRequestShape;
  /**
   * Optional explicit toggle for proactive background compaction ahead of the
   * blocking threshold:
   * - omitted (`undefined`): `Auto` — background prep enabled in interactive TUI
   *   sessions for 0ms swap, disabled in ACP/exec/headless runs for zero wasted
   *   background compactions (both keep the exact same runway-matched live tail).
   * - `true`: `Always bg` — background prep enabled everywhere (TUI + ACP/exec).
   * - `false`: `On swap` — compacts synchronously at the blocking threshold everywhere
   *   with the same runway-matched live tail.
   */
  readonly proactive?: boolean;
  /**
   * Optional explicit toggle to enable or disable automatic compaction (`false`
   * disables both background and blocking auto-compaction, leaving manual `/compact`
   * and emergency overflow recovery active). Omitted: enabled (`Auto`).
   */
  readonly autoCompact?: boolean;
  /** Optional custom cut-depth / background compaction start threshold in integer percent (40..94). */
  readonly backgroundPercent?: number;
  /** Optional custom auto-swap / blocking compaction threshold in integer percent (50..96). */
  readonly blockingPercent?: number;
  /** Optional toggle for deterministic verbatim user-message retention across compactions. Omitted: enabled (`true`). */
  readonly retainUserMessages?: boolean;
}

export const COMPACTION_CONFIG_DEFAULTS = {
  defaultCacheTtlSeconds: 3600,
  requestShape: 'shared_prefix',
} as const satisfies Omit<
  CompactionConfig,
  | 'model'
  | 'modelVariant'
  | 'modelThinking'
  | 'modelMode'
  | 'proactive'
  | 'autoCompact'
  | 'backgroundPercent'
  | 'blockingPercent'
  | 'retainUserMessages'
>;

export const COMPACTION_BACKGROUND_PERCENT_MIN = 40;
export const COMPACTION_BACKGROUND_PERCENT_MAX = 94;
export const COMPACTION_BLOCKING_PERCENT_MIN = 50;
export const COMPACTION_BLOCKING_PERCENT_MAX = 96;
/** @deprecated Legacy tail knob retained only for export compatibility; ignored on parse and stripped on save. */
export const COMPACTION_KEEP_RECENT_TOKENS_MIN = 4_000;
/** @deprecated Legacy tail knob retained only for export compatibility; ignored on parse and stripped on save. */
export const COMPACTION_KEEP_RECENT_TOKENS_MAX = 80_000;
/** @deprecated Legacy tail knob retained only for export compatibility; ignored on parse and stripped on save. */
export const COMPACTION_KEEP_RECENT_TOKENS_DEFAULT = 20_000;

const MODEL_MODES = new Set<string>(['off', 'cache_expired', 'always']);
const REQUEST_SHAPES = new Set<string>(['shared_prefix', 'isolated']);

/**
 * config.yaml `compaction`; every invalid value falls back field by field. `modelMode` has no
 * fixed default: the caller passes the one the `beta.compactionModel` rollout resolved, so an
 * explicit `modelMode` still wins over the build default.
 */
export function parseCompactionConfig(
  raw: unknown,
  options: { readonly defaultModelMode: CompactionModelMode },
): CompactionConfig {
  const value = isRecord(raw) ? raw : {};
  const model = nonEmptyString(value.model);
  const rawBlockingPercent = boundedSafeInteger(
    value.blockingPercent,
    COMPACTION_BLOCKING_PERCENT_MIN,
    COMPACTION_BLOCKING_PERCENT_MAX,
  );
  const rawBackgroundPercent = boundedSafeInteger(
    value.backgroundPercent,
    COMPACTION_BACKGROUND_PERCENT_MIN,
    COMPACTION_BACKGROUND_PERCENT_MAX,
  );
  const backgroundPercent =
    rawBackgroundPercent !== undefined && rawBlockingPercent !== undefined
      ? Math.min(rawBackgroundPercent, Math.max(COMPACTION_BACKGROUND_PERCENT_MIN, rawBlockingPercent - 1))
      : rawBackgroundPercent;
  // Legacy `keepRecentTokens` in config.yaml is silently ignored; tail length
  // is now defined purely by the percentage spread (blockingPercent - backgroundPercent).
  return {
    ...(model === undefined ? {} : { model, ...compactionModelLevel(value) }),
    modelMode: MODEL_MODES.has(value.modelMode as string)
      ? (value.modelMode as CompactionModelMode)
      : options.defaultModelMode,
    defaultCacheTtlSeconds:
      positiveSafeInteger(value.defaultCacheTtlSeconds) ??
      COMPACTION_CONFIG_DEFAULTS.defaultCacheTtlSeconds,
    requestShape: REQUEST_SHAPES.has(value.requestShape as string)
      ? (value.requestShape as CompactionRequestShape)
      : COMPACTION_CONFIG_DEFAULTS.requestShape,
    ...(typeof value.proactive === 'boolean' ? { proactive: value.proactive } : {}),
    ...(typeof value.autoCompact === 'boolean' ? { autoCompact: value.autoCompact } : {}),
    ...(backgroundPercent !== undefined ? { backgroundPercent } : {}),
    ...(rawBlockingPercent !== undefined ? { blockingPercent: rawBlockingPercent } : {}),
    ...(typeof value.retainUserMessages === 'boolean'
      ? { retainUserMessages: value.retainUserMessages }
      : {}),
  };
}

/** `modelVariant` / `modelThinking`, parsed the way `defaultModelVariant` / `defaultModelThinking` are. */
function compactionModelLevel(
  value: Readonly<Record<string, unknown>>,
): Pick<CompactionConfig, 'modelVariant' | 'modelThinking'> {
  const effort = isRecord(value.modelThinking)
    ? nonEmptyString(value.modelThinking.effort)
    : undefined;
  return {
    ...(typeof value.modelVariant === 'string' ? { modelVariant: value.modelVariant } : {}),
    ...(effort === undefined ? {} : { modelThinking: { effort } }),
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function boundedSafeInteger(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
