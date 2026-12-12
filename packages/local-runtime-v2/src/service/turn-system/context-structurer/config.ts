import {
  isContextCompressionStrategyId,
  parseContextCompressionStrategyId,
  type ContextCompressionStrategyId,
  type ThinkerCompressionStrategyId,
} from '@mavis/context-compaction';
import type { ContextRewriteMode, ContextRewriteTopology } from '@mavis/context-projection';
import type {
  ContextStrategyPreset,
  SessionContextStrategyPayload,
  StageTrackingMode,
} from '@mavis/protocol/local';

export type ContextRewriteRetention = 'r2' | 'r0';
export type StructurerEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type StructurerBootstrapMode = 'async' | 'sync' | 'off';
export type StructurerToolProtocol = 'unified_f3' | 'legacy';
export type { ContextStrategyPreset, StageTrackingMode };

export type SessionContextStrategyOverride = SessionContextStrategyPayload;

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
  /** Active Worker compaction strategy (`wire_verbatim`, `structured_graph`, `structured_fold`, `segment`, `off`). */
  readonly workerCompaction: ContextCompressionStrategyId;
  /** Active Thinker companion self-compaction strategy (`wire_verbatim` default, `hybrid_rollover`, `off`). */
  readonly thinkerCompaction: ThinkerCompressionStrategyId;
  /** Companion tool protocol (`unified_f3` default: stable 2-tool `[patch_work_state, fold_turn]` with real paired tool calls). */
  readonly toolProtocol: StructurerToolProtocol;
  readonly mode: ContextRewriteMode;
  readonly topology: ContextRewriteTopology;
  readonly retention: ContextRewriteRetention;
  /** Initial stage-plan bootstrap on the first user message (`async` default, `sync`, or `off`). */
  readonly bootstrapMode: StructurerBootstrapMode;
  /** Reasoning effort for initial stage-plan bootstrap (default: `xhigh`). */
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
  /** Present only when `NCODE_CONTEXT_STRUCTURER_ROLLOVER_RATIO` explicitly overrides adaptive window thresholds. */
  readonly explicitSelfRolloverRatio?: number;
  /** Run flush synchronously at turn barrier (for deterministic benchmarks); false = async background. */
  readonly sync: boolean;
  /** Optional explicit helper model override (`provider/modelId`); undefined = reuse main model. */
  readonly helperModel?: string;
  /** Reasoning effort for the structurer session (default: `xhigh`). */
  readonly helperEffort: StructurerEffort;
  /** Optional Thinker Advisor reviewer model (`provider/modelId`); undefined when off/unset. */
  readonly thinkerAdvisorModel?: string;
  /** Reasoning effort for the Thinker Advisor reviewer (default: `medium`). */
  readonly thinkerAdvisorEffort: StructurerEffort;
  /** Maximum non-contiguous `must_keep` raw steps preserved in `r2` retention. */
  readonly maxMustKeepSteps: number;
  /** Minimum recent raw steps preserved verbatim as the live tail. */
  readonly minTailSteps: number;
  /** Minimum recent raw tokens preserved verbatim (whole unbroken messages) as the live tail. */
  readonly minTailTokens: number;
}

export const CONTEXT_STRUCTURER_DEFAULTS: Omit<
  ContextStructurerConfig,
  'enabled' | 'rewriteEnabled' | 'explicitSelfRolloverRatio'
> = {
  contextPreset: 'raw',
  stages: 'off',
  workerCompaction: 'wire_verbatim',
  thinkerCompaction: 'wire_verbatim',
  toolProtocol: 'unified_f3',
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
  thinkerAdvisorEffort: 'medium',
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
const VALID_THINKER_COMPACTIONS = new Set<ThinkerCompressionStrategyId>([
  'wire_verbatim',
  'hybrid_rollover',
  'off',
]);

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

function parseThinkerCompaction(raw: unknown): ThinkerCompressionStrategyId | undefined {
  if (typeof raw !== 'string') return undefined;
  const parsed = isContextCompressionStrategyId(raw) ? raw : parseContextCompressionStrategyId(raw);
  return parsed && VALID_THINKER_COMPACTIONS.has(parsed as ThinkerCompressionStrategyId)
    ? (parsed as ThinkerCompressionStrategyId)
    : undefined;
}

function parseToolProtocol(raw: string | undefined): StructurerToolProtocol | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'unified_f3' || v === 'unified' || v === 'f3') return 'unified_f3';
  if (v === 'legacy' || v === 'v1') return 'legacy';
  return undefined;
}

export function isFlashDefaultEligibleModel(_modelId: string | undefined): boolean {
  return false;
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

function parseOptionalRatioEnv(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) && parsed > 0.1 && parsed <= 0.9 ? parsed : undefined;
}

/**
 * Resolves model-agnostic context-structurer config from environment and session overrides.
 * Disabled (`raw` context + `stages: 'off'`) by default for all models; strictly opt-in via
 * `--context-mode`, `--stages`, `--worker-compaction`, `NCODE_CONTEXT_MODE`, `NCODE_STAGES`,
 * or `NCODE_CONTEXT_STRUCTURER=1`.
 */
export function resolveContextStructurerConfig(
  mainModelId: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  savedThinker?: SavedThinkerPreference,
  sessionOverride?: SessionContextStrategyOverride,
): ContextStructurerConfig {
  const presetFromWorkerCompaction: ContextStrategyPreset | undefined =
    sessionOverride?.workerCompaction === 'structured_graph'
      ? 'graph'
      : sessionOverride?.workerCompaction === 'structured_fold'
        ? 'fold'
        : sessionOverride?.workerCompaction === 'wire_verbatim' ||
            sessionOverride?.workerCompaction === 'off'
          ? 'raw'
          : undefined;
  const sessionPreset = sessionOverride?.contextMode ?? presetFromWorkerCompaction;

  const explicitEnabled = parseBoolEnv(env.NCODE_CONTEXT_STRUCTURER);
  const effectiveEnabled = sessionPreset !== undefined ? undefined : explicitEnabled;
  const explicitPreset = sessionPreset ?? parseContextStrategyPreset(env.NCODE_CONTEXT_MODE);
  const explicitStages =
    sessionOverride?.stages ?? parseStageTrackingMode(env.NCODE_STAGES);

  const defaultActive = isFlashDefaultEligibleModel(mainModelId);
  const rewriteEnabled =
    sessionPreset !== undefined
      ? sessionPreset !== 'raw'
      : effectiveEnabled === false
        ? false
        : explicitPreset !== undefined
          ? explicitPreset !== 'raw'
          : effectiveEnabled ?? defaultActive;

  const contextPreset: ContextStrategyPreset =
    explicitPreset ?? (rewriteEnabled ? 'graph' : CONTEXT_STRUCTURER_DEFAULTS.contextPreset);

  const stages: StageTrackingMode =
    explicitStages ??
    (effectiveEnabled === false
      ? 'off'
      : rewriteEnabled || defaultActive
        ? 'steer'
        : sessionOverride?.advisorMode === 'guarded' || sessionOverride?.advisorMode === 'adaptive'
          ? 'track'
          : CONTEXT_STRUCTURER_DEFAULTS.stages);

  const enabled = rewriteEnabled || stages !== 'off';

  const workerCompaction: ContextCompressionStrategyId =
    sessionOverride?.workerCompaction && isContextCompressionStrategyId(sessionOverride.workerCompaction)
      ? sessionOverride.workerCompaction
      : contextPreset === 'graph'
        ? 'structured_graph'
        : contextPreset === 'fold'
          ? 'structured_fold'
          : CONTEXT_STRUCTURER_DEFAULTS.workerCompaction;

  const thinkerCompaction: ThinkerCompressionStrategyId =
    parseThinkerCompaction(sessionOverride?.thinkerCompaction) ??
    parseThinkerCompaction(env.NCODE_THINKER_COMPACTION) ??
    CONTEXT_STRUCTURER_DEFAULTS.thinkerCompaction;

  const toolProtocol: StructurerToolProtocol =
    parseToolProtocol(env.NCODE_CONTEXT_STRUCTURER_PROTOCOL) ??
    CONTEXT_STRUCTURER_DEFAULTS.toolProtocol;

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
  const sessionEffort = parseEffortValue(sessionOverride?.thinkerEffort);
  const savedEffort = parseEffortValue(savedThinker?.effort);
  const helperEffort =
    sessionEffort ??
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
    sessionEffort ??
    parseEffortValue(env.NCODE_CONTEXT_STRUCTURER_BOOTSTRAP_EFFORT) ??
    savedEffort ??
    CONTEXT_STRUCTURER_DEFAULTS.bootstrapEffort;

  const sessionThinkerModel = sessionOverride?.thinkerModel?.trim();
  const helperModel =
    sessionThinkerModel !== undefined && sessionThinkerModel.length > 0
      ? sessionThinkerModel.toLowerCase() === 'same'
        ? undefined
        : sessionThinkerModel
      : env.NCODE_CONTEXT_STRUCTURER_MODEL?.trim() || savedThinker?.model?.trim() || undefined;
  const parseOptionalAdvisorModel = (raw: string | undefined): string | undefined => {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    if (lower === 'off' || lower === 'none') return undefined;
    return trimmed;
  };
  const sessionThinkerAdvisorModel = sessionOverride?.thinkerAdvisorModel?.trim();
  const thinkerAdvisorModel =
    sessionThinkerAdvisorModel !== undefined && sessionThinkerAdvisorModel.length > 0
      ? parseOptionalAdvisorModel(sessionThinkerAdvisorModel)
      : parseOptionalAdvisorModel(env.NCODE_THINKER_ADVISOR_MODEL);
  const thinkerAdvisorEffort =
    parseEffortValue(sessionOverride?.thinkerAdvisorEffort) ??
    parseEffortValue(env.NCODE_THINKER_ADVISOR_EFFORT) ??
    CONTEXT_STRUCTURER_DEFAULTS.thinkerAdvisorEffort;
  const sync = parseBoolEnv(env.NCODE_CONTEXT_STRUCTURER_SYNC) ?? CONTEXT_STRUCTURER_DEFAULTS.sync;
  const explicitSelfRolloverRatio = parseOptionalRatioEnv(env.NCODE_CONTEXT_STRUCTURER_ROLLOVER_RATIO);

  return {
    enabled,
    rewriteEnabled,
    contextPreset,
    stages,
    workerCompaction,
    thinkerCompaction,
    toolProtocol,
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
    selfRolloverRatio: explicitSelfRolloverRatio ?? CONTEXT_STRUCTURER_DEFAULTS.selfRolloverRatio,
    ...(explicitSelfRolloverRatio !== undefined ? { explicitSelfRolloverRatio } : {}),
    sync,
    ...(helperModel ? { helperModel } : {}),
    helperEffort,
    ...(thinkerAdvisorModel ? { thinkerAdvisorModel } : {}),
    thinkerAdvisorEffort,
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
