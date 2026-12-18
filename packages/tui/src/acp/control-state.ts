import type * as acp from '@agentclientprotocol/sdk';
import {
  ADVISOR_SESSION_MODES,
  ADVISOR_STREAM_SOURCES,
  CONTEXT_STRATEGY_PRESETS,
  STAGE_TRACKING_MODES,
  THINKER_COMPACTION_STRATEGIES,
  WORKER_COMPACTION_STRATEGIES,
  type AdvisorSessionMode,
  type AdvisorStreamSource,
  type ContextCompressionStrategyId,
  type ContextStrategyPreset,
  type SessionContextStrategyPayload,
  type StageTrackingMode,
} from '@mavis/protocol/local';

import { formatContextWindow } from '../application/context-window.js';
import {
  formatTuiPermissionMode,
  MINIMAX_CODE_PERMISSION_MODES,
  type TuiPermissionMode,
} from '../application/permission-mode.js';
import type { TuiModel, TuiSession, TuiSessionUsage } from '../runtime/port.js';
import {
  buildAcpModelCatalogEntries,
  formatAcpModelId,
  parseLegacyModelConfigValue,
  resolveExplicitlySelectedCatalogEntry,
  resolveSelectedCatalogEntry,
  type AcpModelCatalogEntry,
  type AcpModelCatalogMeta,
} from './model-selection.js';
import type { TuiAcpRuntime } from './runtime.js';

export const ACP_MODE_DEFAULT = 'default';
export const ACP_MODE_PLAN = 'plan';
export const ACP_CONFIG_PERMISSION_MODE = 'permissionMode';
export const ACP_CONFIG_MODEL = 'model';
export const ACP_CONFIG_THINKING_EFFORT = 'thinkingEffort';
export const ACP_CONFIG_CONTEXT_WINDOW = 'contextWindow';
export const ACP_CONFIG_CONTEXT_MODE = 'contextMode';
export const ACP_CONFIG_STAGES = 'stages';
export const ACP_CONFIG_WORKER_COMPACTION = 'workerCompaction';
export const ACP_CONFIG_THINKER_COMPACTION = 'thinkerCompaction';
export const ACP_CONFIG_THINKER_MODEL = 'thinkerModel';
export const ACP_CONFIG_THINKER_EFFORT = 'thinkerEffort';
export const ACP_CONFIG_THINKER_ADVISOR_MODEL = 'thinkerAdvisorModel';
export const ACP_CONFIG_THINKER_ADVISOR_EFFORT = 'thinkerAdvisorEffort';
export const ACP_CONFIG_ADVISOR_MODE = 'advisorMode';
export const ACP_CONFIG_ADVISOR_SOURCE = 'advisorSource';
export const ACP_CONFIG_ADVISOR_MODEL = 'advisorModel';

export const ACP_THINKER_EFFORT_LEVELS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export interface TuiAcpModelInfo {
  readonly modelId: string;
  readonly name: string;
  readonly description?: string;
  readonly _meta?: { readonly 'minimax-code/model': AcpModelCatalogMeta };
}

export interface TuiAcpSessionModelState {
  readonly currentModelId: string;
  readonly availableModels: TuiAcpModelInfo[];
}

export interface TuiAcpSessionControlState {
  readonly modes: acp.SessionModeState;
  readonly models?: TuiAcpSessionModelState;
  readonly configOptions: acp.SessionConfigOption[];
}

export interface TuiAcpSessionControlStateOptions {
  /**
   * False while session/new has only reserved the ID: the Runtime has no such Session yet, so
   * models come from the global roster and the reserved Session carries any buffered choice.
   */
  readonly persisted?: boolean;
  readonly pendingStrategy?: SessionContextStrategyPayload;
}

export async function getTuiAcpSessionControlState(
  runtime: TuiAcpRuntime,
  session: TuiSession,
  options: TuiAcpSessionControlStateOptions = {},
): Promise<TuiAcpSessionControlState> {
  const persisted = options.persisted ?? true;
  const [planCapabilities, sessionMode, processMode, models, sessionStrategy] = await Promise.all([
    runtime.getPlanModeCapabilities().catch(() => ({ entryEnabled: false })),
    // §2.2: ACP Sessions report their OWN bound mode; the process mode is
    // only the fallback for Sessions the runtime holds no entry for.
    runtime
      .getSessionPermissionMode?.(session.sessionId)
      .catch(() => undefined),
    runtime.getPermissionMode().catch(() => undefined),
    (persisted ? runtime.listModels(session.sessionId) : runtime.listModels()).catch(
      () => [] as TuiModel[],
    ),
    runtime.getSessionContextStrategy?.(session.sessionId).catch(() => undefined),
  ]);
  const effectiveStrategy =
    sessionStrategy || options.pendingStrategy
      ? {
          ...sessionStrategy,
          ...options.pendingStrategy,
        }
      : undefined;
  const entries = buildAcpModelCatalogEntries(models);
  const modelsCatalog = sessionModelsState(session, models, entries);
  return {
    modes: modeState(session, planCapabilities.entryEnabled),
    ...(modelsCatalog ? { models: modelsCatalog } : {}),
    configOptions: configOptions(
      session,
      sessionMode ?? processMode,
      models,
      effectiveStrategy,
      entries,
    ),
  };
}

export function modeState(session: TuiSession, planEntryEnabled = true): acp.SessionModeState {
  return {
    currentModeId: session.interactionMode === 'plan' ? ACP_MODE_PLAN : ACP_MODE_DEFAULT,
    availableModes: [
      {
        id: ACP_MODE_DEFAULT,
        name: 'Default',
        description: 'Work normally with the configured tools and permission policy.',
      },
      ...(planEntryEnabled || session.interactionMode === 'plan'
        ? [
            {
              id: ACP_MODE_PLAN,
              name: 'Plan',
              description: 'Research and prepare an implementation plan before making changes.',
            },
          ]
        : []),
    ],
  };
}

export function sessionModelsState(
  session: TuiSession,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[] = buildAcpModelCatalogEntries(models),
): TuiAcpSessionModelState | undefined {
  const resolved = resolveSelectedCatalogEntry(session, models, entries);
  if (resolved.kind !== 'selected') return undefined;
  return {
    currentModelId: resolved.entry.id,
    availableModels: entries.map((entry) => ({
      modelId: entry.id,
      name: entry.name,
      ...(entry.description ? { description: entry.description } : {}),
      _meta: entry.meta,
    })),
  };
}

export function configOptions(
  session: TuiSession,
  permissionMode: TuiPermissionMode | undefined,
  models: readonly TuiModel[],
  strategy?: SessionContextStrategyPayload,
  entries: readonly AcpModelCatalogEntry[] = buildAcpModelCatalogEntries(models),
): acp.SessionConfigOption[] {
  const options: acp.SessionConfigOption[] = [];
  const permissionOption = permissionModeOption(permissionMode);
  if (permissionOption) options.push(permissionOption);
  const modelOption = sessionModelOption(session, models, entries);
  if (modelOption) options.push(modelOption);
  const effortOption = thinkingEffortOption(session, models, entries);
  if (effortOption) options.push(effortOption);
  const windowOption = contextWindowOption(session, models, entries);
  if (windowOption) options.push(windowOption);
  options.push(contextModeOption(strategy?.contextMode));
  options.push(stagesOption(strategy?.stages));
  options.push(workerCompactionOption(strategy?.workerCompaction, strategy?.contextMode));
  options.push(thinkerCompactionOption(strategy?.thinkerCompaction));
  options.push(thinkerModelOption(strategy?.thinkerModel, entries));
  options.push(thinkerEffortOption(strategy?.thinkerEffort));
  options.push(thinkerAdvisorModelOption(strategy?.thinkerAdvisorModel, entries));
  options.push(thinkerAdvisorEffortOption(strategy?.thinkerAdvisorEffort));
  options.push(advisorModeOption(strategy?.advisorMode));
  options.push(advisorSourceOption(strategy?.advisorSource));
  options.push(advisorModelOption(strategy?.advisorModel, entries));
  return options;
}

export function parseModelConfigValue(value: string): {
  providerId: string;
  modelId: string;
  variant?: string;
} {
  const parsed = parseLegacyModelConfigValue(value);
  if (!parsed) throw new Error(`Invalid model config value: ${value}`);
  return parsed;
}

export function modelConfigValue(
  selection: {
    readonly providerId: string;
    readonly modelId: string;
    readonly variant?: string;
  },
  includeVariant = selection.variant !== undefined,
): string {
  return formatAcpModelId(selection, includeVariant);
}
export interface AcpUsageMetaPayload {
  readonly totals?: TuiSessionUsage['summary'];
  readonly bySource?: TuiSessionUsage['bySource'];
}

export function buildAcpUsageMeta(
  usage: TuiSessionUsage | undefined,
): AcpUsageMetaPayload | undefined {
  if (!usage) return undefined;
  const totals = usage.totalWithBuiltins ?? usage.summary;
  const bySource = usage.bySource;
  const hasBySource = Boolean(bySource && bySource.length > 0);
  const hasTotals =
    totals !== undefined &&
    ((totals.totalTokens ?? 0) > 0 ||
      (totals.inputTokens ?? 0) > 0 ||
      (totals.outputTokens ?? 0) > 0 ||
      (totals.costUsd ?? 0) > 0 ||
      (totals.turns ?? 0) > 0);
  if (!hasBySource && !hasTotals) return undefined;
  return {
    ...(totals ? { totals } : {}),
    ...(bySource ? { bySource } : {}),
  };
}

export function usageUpdate(
  snapshot: Awaited<ReturnType<TuiAcpRuntime['getContextSnapshot']>>,
  usage: TuiSessionUsage,
): acp.UsageUpdate | undefined {
  const context = snapshot.contextUsage;
  if (!context || context.contextWindowTokens <= 0) return undefined;
  const costUsd = usage.totalWithBuiltins?.costUsd ?? usage.summary?.costUsd;
  const usageMeta = buildAcpUsageMeta(usage);
  return {
    // Strictly Worker's current context occupancy (never overwritten by Thinker/Advisor/Subagent).
    used: context.usedTokens,
    size: context.contextWindowTokens,
    ...(costUsd === undefined
      ? {}
      : {
          cost: {
            amount: costUsd,
            currency: 'USD',
          },
        }),
    ...(usageMeta
      ? {
          _meta: {
            'minimax-code/usage': usageMeta,
            'ncode/usage': usageMeta,
          },
        }
      : {}),
  };
}

function permissionModeOption(
  permissionMode: TuiPermissionMode | undefined,
): acp.SessionConfigOption | undefined {
  const current = MINIMAX_CODE_PERMISSION_MODES.find((mode) => mode === permissionMode);
  if (!current) return undefined;
  return {
    type: 'select',
    id: ACP_CONFIG_PERMISSION_MODE,
    name: 'Permission mode',
    description: 'Permission mode for this session; fixed after the first prompt',
    category: '_permission',
    currentValue: current,
    options: MINIMAX_CODE_PERMISSION_MODES.map((mode) => ({
      value: mode,
      name: formatTuiPermissionMode(mode),
    })),
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function contextModeOption(
  contextMode: ContextStrategyPreset | undefined,
): acp.SessionConfigOption {
  const current = CONTEXT_STRATEGY_PRESETS.find((preset) => preset === contextMode) ?? 'raw';
  return {
    type: 'select',
    id: ACP_CONFIG_CONTEXT_MODE,
    name: 'Context mode',
    description:
      'Context compression strategy: graph (living nested_graph), fold (tree_fold), tail (append-only state tail), or raw',
    currentValue: current,
    options: [
      { value: 'raw', name: 'Raw' },
      { value: 'graph', name: 'Graph' },
      { value: 'fold', name: 'Fold' },
      { value: 'tail', name: 'Tail' },
    ],
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function stagesOption(
  stages: StageTrackingMode | undefined,
): acp.SessionConfigOption {
  const current = STAGE_TRACKING_MODES.find((mode) => mode === stages) ?? 'off';
  return {
    type: 'select',
    id: ACP_CONFIG_STAGES,
    name: 'Stages',
    description: 'Companion stage progress & steering: steer, track, or off',
    currentValue: current,
    options: [
      { value: 'off', name: 'Off' },
      { value: 'track', name: 'Track' },
      { value: 'steer', name: 'Steer' },
    ],
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function workerCompactionOption(
  workerCompaction: ContextCompressionStrategyId | undefined,
  contextMode: ContextStrategyPreset | undefined,
): acp.SessionConfigOption {
  const inferred =
    contextMode === 'graph'
      ? 'structured_graph'
      : contextMode === 'fold'
        ? 'structured_fold'
        : contextMode === 'tail'
          ? 'structured_tail'
          : 'wire_verbatim';
  const current =
    WORKER_COMPACTION_STRATEGIES.find((strategy) => strategy === workerCompaction) ?? inferred;
  return {
    type: 'select',
    id: ACP_CONFIG_WORKER_COMPACTION,
    name: 'Worker compaction',
    description: 'Worker context compression strategy for this session',
    currentValue: current,
    options: [
      { value: 'wire_verbatim', name: 'Wire Verbatim' },
      { value: 'structured_graph', name: 'Structured Graph' },
      { value: 'structured_fold', name: 'Structured Fold' },
      { value: 'structured_tail', name: 'Structured Tail' },
      { value: 'off', name: 'Off' },
    ],
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function thinkerCompactionOption(
  thinkerCompaction: ContextCompressionStrategyId | undefined,
): acp.SessionConfigOption {
  const current =
    THINKER_COMPACTION_STRATEGIES.find((strategy) => strategy === thinkerCompaction) ??
    'wire_verbatim';
  return {
    type: 'select',
    id: ACP_CONFIG_THINKER_COMPACTION,
    name: 'Thinker compaction',
    description: 'Companion Thinker self-compaction strategy for this session',
    currentValue: current,
    options: [
      { value: 'wire_verbatim', name: 'Wire Verbatim' },
      { value: 'hybrid_rollover', name: 'Hybrid Rollover' },
      { value: 'off', name: 'Off' },
    ],
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function uniqueBaseModelOptions(
  entries: readonly AcpModelCatalogEntry[],
): Array<{ value: string; name: string }> {
  const seen = new Set<string>();
  const options: Array<{ value: string; name: string }> = [];
  for (const entry of entries) {
    const ref = `${entry.model.providerId}/${entry.model.modelId}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    options.push({
      value: ref,
      name: entry.model.displayName?.trim() || ref,
    });
  }
  return options;
}

function thinkerModelOption(
  thinkerModel: string | undefined,
  entries: readonly AcpModelCatalogEntry[],
): acp.SessionConfigOption {
  const normalized = thinkerModel?.trim();
  const current = normalized && normalized.length > 0 ? normalized : 'same';
  const modelOptions = uniqueBaseModelOptions(entries);
  const options: Array<{ value: string; name: string }> = [
    { value: 'same', name: 'Same as Worker' },
    ...modelOptions,
  ];
  if (current !== 'same' && !options.some((opt) => opt.value === current)) {
    options.push({ value: current, name: current });
  }
  return {
    type: 'select',
    id: ACP_CONFIG_THINKER_MODEL,
    name: 'Thinker model',
    description: 'Model used by the companion Thinker in this session',
    currentValue: current,
    options,
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function thinkerEffortOption(thinkerEffort: string | undefined): acp.SessionConfigOption {
  const normalized = thinkerEffort?.trim().toLowerCase();
  const current =
    ACP_THINKER_EFFORT_LEVELS.find((level) => level === normalized) ?? 'xhigh';
  return {
    type: 'select',
    id: ACP_CONFIG_THINKER_EFFORT,
    name: 'Thinker effort',
    description: 'Reasoning effort used by the companion Thinker in this session',
    currentValue: current,
    options: ACP_THINKER_EFFORT_LEVELS.map((effort) => ({
      value: effort,
      name: labelEffort(effort),
    })),
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function thinkerAdvisorModelOption(
  thinkerAdvisorModel: string | undefined,
  entries: readonly AcpModelCatalogEntry[],
): acp.SessionConfigOption {
  const normalized = thinkerAdvisorModel?.trim();
  const lower = normalized?.toLowerCase();
  const current =
    normalized && normalized.length > 0 && lower !== 'none'
      ? lower === 'off'
        ? 'off'
        : normalized
      : 'off';
  const modelOptions = uniqueBaseModelOptions(entries);
  const options: Array<{ value: string; name: string }> = [
    { value: 'off', name: 'Off' },
    ...modelOptions,
  ];
  if (current !== 'off' && !options.some((opt) => opt.value === current)) {
    options.push({ value: current, name: current });
  }
  return {
    type: 'select',
    id: ACP_CONFIG_THINKER_ADVISOR_MODEL,
    name: 'Thinker advisor model',
    description: 'Model reviewing companion Thinker plans and turn folds in this session, or off',
    currentValue: current,
    options,
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function thinkerAdvisorEffortOption(
  thinkerAdvisorEffort: string | undefined,
): acp.SessionConfigOption {
  const normalized = thinkerAdvisorEffort?.trim().toLowerCase();
  const current =
    ACP_THINKER_EFFORT_LEVELS.find((level) => level === normalized) ?? 'medium';
  return {
    type: 'select',
    id: ACP_CONFIG_THINKER_ADVISOR_EFFORT,
    name: 'Thinker advisor effort',
    description: 'Reasoning effort used by the Thinker Advisor reviewer in this session',
    currentValue: current,
    options: ACP_THINKER_EFFORT_LEVELS.map((effort) => ({
      value: effort,
      name: labelEffort(effort),
    })),
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function advisorModeOption(
  advisorMode: AdvisorSessionMode | undefined,
): acp.SessionConfigOption {
  const current = ADVISOR_SESSION_MODES.find((mode) => mode === advisorMode) ?? 'off';
  return {
    type: 'select',
    id: ACP_CONFIG_ADVISOR_MODE,
    name: 'Advisor mode',
    description:
      'Advisor consultation mode for this session: off, tool, verify, proactive, guarded, or adaptive',
    currentValue: current,
    options: [
      { value: 'off', name: 'Off' },
      { value: 'tool', name: 'Tool (on-demand)' },
      { value: 'verify', name: 'Verify (tool + mandatory pre-finish review)' },
      { value: 'proactive', name: 'Proactive' },
      { value: 'guarded', name: 'Guarded (hypothesis ledger + commit gate)' },
      { value: 'adaptive', name: 'Adaptive (ledger + commit gate + advisor tool)' },
    ],
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function advisorSourceOption(
  advisorSource: AdvisorStreamSource | undefined,
): acp.SessionConfigOption {
  const current = ADVISOR_STREAM_SOURCES.find((source) => source === advisorSource) ?? 'auto';
  return {
    type: 'select',
    id: ACP_CONFIG_ADVISOR_SOURCE,
    name: 'Advisor source',
    description:
      'Conversation stream inspected by the Advisor: auto, worker, thinker_raw, or evidence',
    currentValue: current,
    options: [
      { value: 'auto', name: 'Auto' },
      { value: 'thinker_raw', name: 'Thinker raw stream' },
      { value: 'worker', name: 'Worker stream' },
      { value: 'evidence', name: 'Evidence (verbatim cited E<n> packet)' },
    ],
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function advisorModelOption(
  advisorModel: string | undefined,
  entries: readonly AcpModelCatalogEntry[],
): acp.SessionConfigOption {
  const normalized = advisorModel?.trim();
  const current = normalized && normalized.length > 0 ? normalized : 'off';
  const modelOptions = uniqueBaseModelOptions(entries);
  const options: Array<{ value: string; name: string }> = [
    { value: 'off', name: 'Off' },
    ...modelOptions,
  ];
  if (current !== 'off' && !options.some((opt) => opt.value === current)) {
    options.push({ value: current, name: current });
  }
  return {
    type: 'select',
    id: ACP_CONFIG_ADVISOR_MODEL,
    name: 'Advisor model',
    description: 'Model used by the Advisor in this session, or off',
    currentValue: current,
    options,
    _meta: { 'minimax-code/scope': 'session' },
  };
}

function sessionModelOption(
  session: TuiSession,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[],
): acp.SessionConfigOption | undefined {
  const resolved = resolveSelectedCatalogEntry(session, models, entries);
  if (resolved.kind !== 'selected') return undefined;
  return {
    type: 'select',
    id: ACP_CONFIG_MODEL,
    name: 'Model',
    description: 'Selects the model used by subsequent turns in this Session.',
    category: 'model',
    currentValue: resolved.entry.id,
    options: entries.map((entry) => ({
      value: entry.id,
      name: entry.name,
      ...(entry.description ? { description: entry.description } : {}),
      _meta: {
        ...entry.meta,
        'minimax-code/context': modelContextMeta(entry.model),
      },
    })),
  };
}

/** Projects the catalog context data (TuiModel) onto the wire for ACP clients. */
function modelContextMeta(model: TuiModel): {
  contextLimit?: number;
  maxOutputTokens?: number;
  contextWindowOptions?: number[];
} {
  return {
    ...(model.contextLimit !== undefined ? { contextLimit: model.contextLimit } : {}),
    ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
    ...(model.contextWindowOptions?.length
      ? { contextWindowOptions: [...model.contextWindowOptions] }
      : {}),
  };
}

function thinkingEffortOption(
  session: TuiSession,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[],
): acp.SessionConfigOption | undefined {
  const resolved = resolveExplicitlySelectedCatalogEntry(session, models, entries);
  if (resolved.kind !== 'selected') return undefined;
  const { entry } = resolved;
  const efforts = entry.efforts;
  if (efforts.length === 0) return undefined;
  const persistedEffort = session.model?.thinking?.effort?.trim();
  const rosterEffort = entry.model.selected ? entry.model.thinking?.effort?.trim() : undefined;
  const current =
    (persistedEffort && efforts.includes(persistedEffort) ? persistedEffort : undefined) ??
    (rosterEffort && efforts.includes(rosterEffort) ? rosterEffort : undefined) ??
    entry.defaultEffort;
  if (!current) return undefined;
  return {
    type: 'select',
    id: ACP_CONFIG_THINKING_EFFORT,
    name: 'Thinking effort',
    description: 'Controls the reasoning effort for the selected model in this Session.',
    category: 'thought_level',
    currentValue: current,
    options: efforts.map((effort) => ({ value: effort, name: labelEffort(effort) })),
  };
}

function contextWindowOption(
  session: TuiSession,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[],
): acp.SessionConfigOption | undefined {
  const resolved = resolveExplicitlySelectedCatalogEntry(session, models, entries);
  if (resolved.kind !== 'selected') return undefined;
  const { entry } = resolved;
  const windows = entry.contextWindows;
  if (windows.length <= 1) return undefined;
  const persistedLimit = session.model?.contextLimit;
  const rosterLimit = entry.model.selected ? entry.model.contextLimit : undefined;
  const current = persistedLimit ?? rosterLimit ?? entry.model.contextLimit;
  if (current === undefined || !windows.includes(current)) return undefined;
  const hints = entry.model.contextWindowOptionHints;
  return {
    type: 'select',
    id: ACP_CONFIG_CONTEXT_WINDOW,
    name: 'Context window',
    description: 'Sets the context window for the selected model in this Session.',
    category: 'model_config',
    currentValue: String(current),
    options: windows.map((tokens) => ({
      value: String(tokens),
      name: formatContextWindow(tokens),
      ...(hints?.[String(tokens)] === 'higher_usage'
        ? { description: 'Higher usage with this context window.' }
        : {}),
    })),
  };
}
function labelEffort(value: string): string {
  return value.length > 0 ? `${value.slice(0, 1).toUpperCase()}${value.slice(1)}` : value;
}
