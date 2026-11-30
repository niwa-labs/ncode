import type { ContextRewriteMode, ContextRewriteTopology } from '@mavis/context-projection';

export type ContextRewriteRetention = 'r2' | 'r0';
export type StructurerEffort = 'low' | 'medium' | 'high';

export interface ContextStructurerConfig {
  readonly enabled: boolean;
  readonly mode: ContextRewriteMode;
  readonly topology: ContextRewriteTopology;
  readonly retention: ContextRewriteRetention;
  /** First flush threshold (raw tokens in main session before activating). */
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
}

export const CONTEXT_STRUCTURER_DEFAULTS: Omit<ContextStructurerConfig, 'enabled'> = {
  mode: 'living',
  /** Blind-verified #1 overall across 88 full live runs (88.8 composite, 44.69/50 judge, 8/8 natural done). */
  topology: 'nested_graph',
  retention: 'r2',
  triggerTokens: 13_500,
  flushTokens: 11_000,
  shelfMergeEvery: 4,
  selfRolloverRatio: 0.5,
  sync: false,
  helperEffort: 'medium',
  maxMustKeepSteps: 3,
  minTailSteps: 2,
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
const VALID_EFFORTS = new Set<StructurerEffort>(['low', 'medium', 'high']);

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
): ContextStructurerConfig {
  const explicitEnabled = parseBoolEnv(env.NCODE_CONTEXT_STRUCTURER);
  const enabled = explicitEnabled ?? isFlashDefaultEligibleModel(mainModelId);

  const rawMode = env.NCODE_CONTEXT_STRUCTURER_MODE?.trim().toLowerCase() as ContextRewriteMode | undefined;
  const mode = rawMode && VALID_MODES.has(rawMode) ? rawMode : CONTEXT_STRUCTURER_DEFAULTS.mode;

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

  const rawEffort = env.NCODE_CONTEXT_STRUCTURER_EFFORT?.trim().toLowerCase() as
    | StructurerEffort
    | undefined;
  const helperEffort =
    rawEffort && VALID_EFFORTS.has(rawEffort) ? rawEffort : CONTEXT_STRUCTURER_DEFAULTS.helperEffort;

  const helperModel = env.NCODE_CONTEXT_STRUCTURER_MODEL?.trim() || undefined;
  const sync = parseBoolEnv(env.NCODE_CONTEXT_STRUCTURER_SYNC) ?? CONTEXT_STRUCTURER_DEFAULTS.sync;

  return {
    enabled,
    mode,
    topology,
    retention,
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
  };
}
