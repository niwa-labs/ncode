import type { ContextRewriteMode, ContextRewriteTopology } from '@mavis/context-projection';
import type { ContextStrategyPreset, StageTrackingMode } from '@mavis/protocol/local';

export type ContextRewriteRetention = 'r2' | 'r0';
export type StructurerEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type StructurerBootstrapMode = 'async' | 'sync' | 'off';
export type { ContextStrategyPreset, StageTrackingMode };

export interface SessionContextStrategyOverride {
  readonly contextMode?: ContextStrategyPreset;
  readonly stages?: StageTrackingMode;
}

export interface SavedThinkerPreference {
  readonly model?: string;
  readonly effort?: string;
}

export interface ContextStructurerConfig {
  /** True when either context rewriting or stage tracking is active for this session. */
  readonly enabled: boolean;
  /** True when the companion may compact/rewrite Worker #1 history (`graph` / `fold`). */
  readonly rewriteEnabled: boolean;
  /** User-facing context strategy preset (`raw` = untouched, `graph` = living+nested_graph, `fold` = fast tree_fold). */
  readonly contextPreset: ContextStrategyPreset;
  /** User-facing stage progress mode (`off`, `track` = read-only progress bar, `steer` = progress bar + worker nudges). */
  readonly stages: StageTrackingMode;
  readonly mode: ContextRewriteMode;
  readonly topology: ContextRewriteTopology;
  readonly retention: ContextRewriteRetention;
  /** Initial stage-plan bootstrap on the first user message (`async` default, `sync`, or `off`). */
  readonly bootstrapMode: StructurerBootstrapMode;
  /** Reasoning effort for initial stage-plan bootstrap (default: `high`). */
  readonly bootstrapEffort: StructurerEffort;
  /** Lightweight stage-progress update cadence before full context rewrite triggers. */
  readonly stageUpdateTokens: number;
  /** First full context-rewrite threshold (raw tokens in main session before shrinking). */
  readonly triggerTokens: number;
  /** Subsequent incremental flush cadence (new raw tokens since last watermark). */
  readonly flushTokens: number;
  /** In `shelf` mode, consolidate accumulated blocks every K flushes. */
  readonly shelfMergeEvery: number;
  /** Self-rollover threshold for the companion structurer session (fraction of its context window). */
  readonly selfRolloverRatio: number;
  /** Run flush synchronously at turn barrier (for deterministic benchmarks); false = async background. */
  readonly sync: boolean;
  /** Optional explicit helper model override (`provider/modelId`); undefined = reuse main model. */
  readonly helperModel?: string;
  /** Reasoning effort for the structurer session (default: `medium`). */
  readonly helperEffort: StructurerEffort;
  /** Maximum non-contiguous `must_keep` raw steps preserved in `r2` retention. */
  readonly maxMustKeepSteps: number;
  /** Minimum recent raw steps preserved verbatim as the live tail. */
  readonly minTailSteps: number;
  /** Minimum recent raw tokens preserved verbatim (whole unbroken messages) as the live tail. */
  readonly minTailTokens: number;
}

export const CONTEXT_STRUCTURER_DEFAULTS: Omit<
  ContextStructurerConfig,
  'enabled' | 'rewriteEnabled'
> = {
  contextPreset: 'graph',
  stages: 'steer',
  mode: 'living',
  /** Blind-verified #1 overall across 104 full live runs (88.8 composite, 44.69/50 judge, 8/8 natural done). */
  topology: 'nested_graph',
  retention: 'r2',
  bootstrapMode: 'async',
  bootstrapEffort: 'xhigh',
  /** Calibrated for responsive live progress (~2 tool calls / ~3.5k msg tok) and timely first context rewrite (~32k msg tok) while keeping >= 12k raw tail verbatim. */
  stageUpdateTokens: 3_500,
  triggerTokens: 32_000,
  flushTokens: 18_000,
  shelfMergeEvery: 4,
  selfRolloverRatio: 0.85,
  sync: false,
  helperEffort: 'xhigh',
  maxMustKeepSteps: 3,
  minTailSteps: 3,
  minTailTokens: 12_000,
};

const VALID_MODES = new Set<ContextRewriteMode>(['living', 'shelf', 'tree_fold']);
const VALID_TOPOLOGIES = new Set<ContextRewriteTopology>([
  'flat_list',
  'tree',
  'dag',
  'nested_graph',
  'file_map',
]);
const VALID_RETENTIONS = new Set<ContextRewriteRetention>(['r2', 'r0']);
const VALID_EFFORTS = new Set<StructurerEffort>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
const VALID_BOOTSTRAPS = new Set<StructurerBootstrapMode>(['async', 'sync', 'off']);

export function parseContextStrategyPreset(raw: string | undefined): ContextStrategyPreset | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'raw' || v === 'default' || v === 'off') return 'raw';
  if (v === 'graph' || v === 'structured' || v === 'living') return 'graph';
  if (v === 'fold' || v === 'fast' || v === 'tree_fold') return 'fold';
  return undefined;
}

export function parseStageTrackingMode(raw: string | undefined): StageTrackingMode | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'off' || v === '0' || v === 'false' || v === 'none') return 'off';
  if (v === 'track' || v === 'observe' || v === 'readonly') return 'track';
  if (v === 'steer' || v === 'on' || v === '1' || v === 'true' || v === 'feedback') return 'steer';
  return undefined;
}

export function isFlashDefaultEligibleModel(modelId: string | undefined): boolean {
  if (!modelId) return false;
  return /minimax-m3\.1-flash/i.test(modelId);
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  return undefined;
}

function parsePosIntEnv(raw: string | undefined, fallback: number, min = 1): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function parseRatioEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) && parsed > 0.1 && parsed <= 0.9 ? parsed : fallback;
}

/**
 * Resolves model-agnostic context-structurer config from environment overrides.
 * Defaults to enabled for `MiniMax-M3.1-Flash` on this feature branch and opt-in
 * for other models unless `NCODE_CONTEXT_STRUCTURER` is explicitly set.
 */
export function resolveContextStructurerConfig(
  mainModelId: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  savedThinker?: SavedThinkerPreference,
  sessionOverride?: SessionContextStrategyOverride,
): ContextStructurerConfig {
  const explicitEnabled = parseBoolEnv(env.NCODE_CONTEXT_STRUCTURER);
  const effectiveEnabled =
    sessionOverride?.contextMode !== undefined ? undefined : explicitEnabled;
  const explicitPreset =
    sessionOverride?.contextMode ?? parseContextStrategyPreset(env.NCODE_CONTEXT_MODE);
  const explicitStages =
    sessionOverride?.stages ?? parseStageTrackingMode(env.NCODE_STAGES);

  const defaultActive = isFlashDefaultEligibleModel(mainModelId);
  const contextPreset: ContextStrategyPreset =
    explicitPreset ??
    (effectiveEnabled === false ? 'raw' : CONTEXT_STRUCTURER_DEFAULTS.contextPreset);

  const rewriteEnabled =
    sessionOverride?.contextMode !== undefined
      ? sessionOverride.contextMode !== 'raw'
      : effectiveEnabled === false
        ? false
        : explicitPreset !== undefined
          ? explicitPreset !== 'raw'
          : effectiveEnabled ?? defaultActive;

  const stages: StageTrackingMode =
    explicitStages ??
    (effectiveEnabled === false
      ? 'off'
      : rewriteEnabled || defaultActive
        ? CONTEXT_STRUCTURER_DEFAULTS.stages
        : 'off');

  const enabled = rewriteEnabled || stages !== 'off';

  const rawMode = env.NCODE_CONTEXT_STRUCTURER_MODE?.trim().toLowerCase() as ContextRewriteMode | undefined;
  const presetDefaultMode: ContextRewriteMode = contextPreset === 'fold' ? 'tree_fold' : 'living';
  const mode = rawMode && VALID_MODES.has(rawMode) ? rawMode : presetDefaultMode;

  const rawTopo = env.NCODE_CONTEXT_STRUCTURER_TOPOLOGY?.trim().toLowerCase() as
    | ContextRewriteTopology
    | undefined;
  const topology =
    rawTopo && VALID_TOPOLOGIES.has(rawTopo) ? rawTopo : CONTEXT_STRUCTURER_DEFAULTS.topology;

  const rawRet = env.NCODE_CONTEXT_STRUCTURER_RETENTION?.trim().toLowerCase() as
    | ContextRewriteRetention
    | undefined;
  const retention =
    rawRet && VALID_RETENTIONS.has(rawRet) ? rawRet : CONTEXT_STRUCTURER_DEFAULTS.retention;

  const parseEffortValue = (raw: string | undefined): StructurerEffort | undefined => {
    const v = raw?.trim().toLowerCase() as StructurerEffort | undefined;
    return v && VALID_EFFORTS.has(v) ? v : undefined;
  };
  const savedEffort = parseEffortValue(savedThinker?.effort);
  const helperEffort =
    parseEffortValue(env.NCODE_CONTEXT_STRUCTURER_EFFORT) ??
    savedEffort ??
    CONTEXT_STRUCTURER_DEFAULTS.helperEffort;

  const rawBootstrap = env.NCODE_CONTEXT_STRUCTURER_BOOTSTRAP?.trim().toLowerCase() as
    | StructurerBootstrapMode
    | undefined;
  const bootstrapMode: StructurerBootstrapMode =
    stages === 'off'
      ? 'off'
      : rawBootstrap && VALID_BOOTSTRAPS.has(rawBootstrap)
        ? rawBootstrap
        : CONTEXT_STRUCTURER_DEFAULTS.bootstrapMode;

  const bootstrapEffort =
    parseEffortValue(env.NCODE_CONTEXT_STRUCTURER_BOOTSTRAP_EFFORT) ??
    savedEffort ??
    CONTEXT_STRUCTURER_DEFAULTS.bootstrapEffort;

  const helperModel =
    env.NCODE_CONTEXT_STRUCTURER_MODEL?.trim() || savedThinker?.model?.trim() || undefined;
  const sync = parseBoolEnv(env.NCODE_CONTEXT_STRUCTURER_SYNC) ?? CONTEXT_STRUCTURER_DEFAULTS.sync;

  return {
    enabled,
    rewriteEnabled,
    contextPreset,
    stages,
    mode,
    topology,
    retention,
    bootstrapMode,
    bootstrapEffort,
    stageUpdateTokens: parsePosIntEnv(
      env.NCODE_CONTEXT_STRUCTURER_STAGE_TOKENS,
      CONTEXT_STRUCTURER_DEFAULTS.stageUpdateTokens,
      500,
    ),
    triggerTokens: parsePosIntEnv(
      env.NCODE_CONTEXT_STRUCTURER_TRIGGER_TOKENS,
      CONTEXT_STRUCTURER_DEFAULTS.triggerTokens,
      1_000,
    ),
    flushTokens: parsePosIntEnv(
      env.NCODE_CONTEXT_STRUCTURER_FLUSH_TOKENS,
      CONTEXT_STRUCTURER_DEFAULTS.flushTokens,
      1_000,
    ),
    shelfMergeEvery: parsePosIntEnv(
      env.NCODE_CONTEXT_STRUCTURER_SHELF_MERGE_EVERY,
      CONTEXT_STRUCTURER_DEFAULTS.shelfMergeEvery,
      2,
    ),
    selfRolloverRatio: parseRatioEnv(
      env.NCODE_CONTEXT_STRUCTURER_ROLLOVER_RATIO,
      CONTEXT_STRUCTURER_DEFAULTS.selfRolloverRatio,
    ),
    sync,
    ...(helperModel ? { helperModel } : {}),
    helperEffort,
    maxMustKeepSteps: parsePosIntEnv(
      env.NCODE_CONTEXT_STRUCTURER_MAX_MUST_KEEP,
      CONTEXT_STRUCTURER_DEFAULTS.maxMustKeepSteps,
      0,
    ),
    minTailSteps: parsePosIntEnv(
      env.NCODE_CONTEXT_STRUCTURER_TAIL_STEPS,
      CONTEXT_STRUCTURER_DEFAULTS.minTailSteps,
      1,
    ),
    minTailTokens: parsePosIntEnv(
      env.NCODE_CONTEXT_STRUCTURER_TAIL_TOKENS,
      CONTEXT_STRUCTURER_DEFAULTS.minTailTokens,
      0,
    ),
  };
}
