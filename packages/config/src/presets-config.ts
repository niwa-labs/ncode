import type { McodeContextMode } from '@mavis/shared/mcode-context-mode';
import { isMcodeContextMode } from '@mavis/shared/mcode-context-mode';
import { MANAGED_MINIMAX_PROVIDER_ID } from './model-availability.js';

export type TaskPresetEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const VALID_PRESET_EFFORTS: ReadonlySet<string> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const HIGH_EFFORTS_FOR_DS_PTC_GUARD: ReadonlySet<string> = new Set(['high', 'xhigh', 'max']);

export interface TaskPresetDefinition {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly mode: McodeContextMode;
  readonly model: string;
  readonly effort?: TaskPresetEffort;
  /** Preferred context window in tokens (e.g. `400_000` or `1_000_000`). */
  readonly contextLimit?: number;
  /** `provider/model` or `'off'`. */
  readonly advisor: string;
  readonly advisorEffort?: TaskPresetEffort;
  readonly ptc: boolean;
  /** Built-in MiniMax presets only surface when a MiniMax subscription is active. */
  readonly requiresMinimaxSubscription?: boolean;
  readonly source: 'builtin' | 'user';
}

export interface TaskPresetOverride {
  readonly enabled?: boolean;
  readonly label?: string;
  readonly description?: string;
  readonly mode?: McodeContextMode;
  readonly model?: string;
  readonly effort?: TaskPresetEffort;
  readonly contextLimit?: number;
  readonly advisor?: string;
  readonly advisorEffort?: TaskPresetEffort;
  readonly ptc?: boolean;
}

export interface TaskPresetsConfig {
  /** Automatically disable default PTC for `minimax/DeepSeek-Flash` at high/xhigh/max effort. */
  readonly smartPtcDefault: boolean;
  /** Require explicit Enter confirmation in TUI before cache-breaking mid-session switches. */
  readonly cacheBreakConfirm: boolean;
  /** Per-preset overrides and custom presets keyed by normalized preset id. */
  readonly items: Readonly<Record<string, TaskPresetOverride>>;
}

export const TASK_PRESETS_CONFIG_DEFAULTS: TaskPresetsConfig = {
  smartPtcDefault: true,
  cacheBreakConfirm: true,
  items: {},
};

/**
 * Built-in task-routing presets for MiniMax Token Plan subscriptions.
 */
export const MINIMAX_BUILTIN_TASK_PRESETS: readonly TaskPresetDefinition[] = [
  {
    id: 'pr',
    label: 'PR (balanced)',
    description: 'Full tools, skills & MCP · fast worker backed by M4 max advisor for everyday PRs',
    mode: 'standard',
    model: 'minimax/DeepSeek-Flash',
    effort: 'high',
    contextLimit: 1_000_000,
    advisor: 'minimax/MiniMax-M4',
    advisorEffort: 'max',
    ptc: false,
    requiresMinimaxSubscription: true,
    source: 'builtin',
  },
  {
    id: 'coder',
    label: 'Coder (lean + tests)',
    description: 'Focused coding prompt with stronger test discipline · lower cost, no MCP/skills overhead',
    mode: 'coder',
    model: 'minimax/DeepSeek-Flash',
    effort: 'high',
    contextLimit: 1_000_000,
    advisor: 'minimax/MiniMax-M4',
    advisorEffort: 'max',
    ptc: false,
    requiresMinimaxSubscription: true,
    source: 'builtin',
  },
  {
    id: 'deep',
    label: 'Deep (M4 max solo)',
    description: 'Hard architecture, algorithms & tricky debugging · full M4 max reasoning without an advisor',
    mode: 'coder',
    model: 'minimax/MiniMax-M4',
    effort: 'max',
    contextLimit: 1_000_000,
    advisor: 'off',
    ptc: false,
    requiresMinimaxSubscription: true,
    source: 'builtin',
  },
  {
    id: 'explore',
    label: 'Explore (repo audit)',
    description: 'Minimal prompt for fast codebase reading & audits · lowest cost, no advisor or extra tools',
    mode: 'mini',
    model: 'minimax/DeepSeek-Flash',
    effort: 'high',
    contextLimit: 1_000_000,
    advisor: 'off',
    ptc: false,
    requiresMinimaxSubscription: true,
    source: 'builtin',
  },
  {
    id: 'fast',
    label: 'Fast (routine + PTC)',
    description: 'Quick edits, log triage & batch checks · compact 400K window, low effort & run_code batching',
    mode: 'standard',
    model: 'minimax/DeepSeek-Flash',
    effort: 'low',
    contextLimit: 400_000,
    advisor: 'off',
    ptc: true,
    requiresMinimaxSubscription: true,
    source: 'builtin',
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseEffort(value: unknown): TaskPresetEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return VALID_PRESET_EFFORTS.has(normalized) ? (normalized as TaskPresetEffort) : undefined;
}

function parseModelRef(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const slash = trimmed.indexOf('/');
  if (slash < 1 || slash === trimmed.length - 1 || /\s/u.test(trimmed)) return undefined;
  return trimmed;
}

function parseAdvisorRef(value: unknown): string | undefined {
  if (value === false) return 'off';
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === 'off' || trimmed.toLowerCase() === 'none') return 'off';
  return parseModelRef(trimmed);
}

function normalizePresetId(rawId: string): string {
  return rawId.trim().toLowerCase();
}

const RESERVED_PRESET_KEYS = new Set(['smartptcdefault', 'cachebreakconfirm', 'items']);

function parseContextLimit(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase().replace(/_/g, '');
  const match = /^(\d+(?:\.\d+)?)\s*(k|m)?$/u.exec(trimmed);
  if (!match) return undefined;
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base <= 0) return undefined;
  const mult = match[2] === 'm' ? 1_000_000 : match[2] === 'k' ? 1_000 : 1;
  const tokens = Math.round(base * mult);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

function parsePresetOverride(raw: unknown): TaskPresetOverride | undefined {
  if (!isRecord(raw)) return undefined;
  const trimmedMode = typeof raw.mode === 'string' ? raw.mode.trim() : undefined;
  const mode: McodeContextMode | undefined =
    trimmedMode && isMcodeContextMode(trimmedMode) ? trimmedMode : undefined;
  const model = parseModelRef(raw.model);
  const effort = parseEffort(raw.effort);
  const contextLimit = parseContextLimit(raw.contextLimit ?? raw.contextWindow);
  const advisor = parseAdvisorRef(raw.advisor);
  const advisorEffort = parseEffort(raw.advisorEffort);
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : undefined;
  const description =
    typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim()
      : undefined;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : undefined;
  const ptc = typeof raw.ptc === 'boolean' ? raw.ptc : undefined;
  if (
    enabled === undefined &&
    label === undefined &&
    description === undefined &&
    mode === undefined &&
    model === undefined &&
    effort === undefined &&
    contextLimit === undefined &&
    advisor === undefined &&
    advisorEffort === undefined &&
    ptc === undefined
  ) {
    return undefined;
  }
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
    ...(advisor !== undefined ? { advisor } : {}),
    ...(advisorEffort !== undefined ? { advisorEffort } : {}),
    ...(ptc !== undefined ? { ptc } : {}),
  };
}

/**
 * Parses the optional top-level `presets:` block from `config.yaml`.
 *
 * Users can either put preset entries directly under `presets:` (e.g. `presets.pr`,
 * `presets.my-review`) or under `presets.items:`. Reserved boolean flags
 * (`smartPtcDefault`, `cacheBreakConfirm`) live at the top of `presets:`.
 */
export function parseTaskPresetsConfig(raw: unknown): TaskPresetsConfig {
  if (!isRecord(raw)) return { ...TASK_PRESETS_CONFIG_DEFAULTS, items: {} };
  const smartPtcDefault =
    typeof raw.smartPtcDefault === 'boolean'
      ? raw.smartPtcDefault
      : TASK_PRESETS_CONFIG_DEFAULTS.smartPtcDefault;
  const cacheBreakConfirm =
    typeof raw.cacheBreakConfirm === 'boolean'
      ? raw.cacheBreakConfirm
      : TASK_PRESETS_CONFIG_DEFAULTS.cacheBreakConfirm;

  const items: Record<string, TaskPresetOverride> = {};
  const collectEntries = (source: Record<string, unknown>, skipReserved: boolean): void => {
    for (const [key, value] of Object.entries(source)) {
      const id = normalizePresetId(key);
      if (!id) continue;
      if (skipReserved && RESERVED_PRESET_KEYS.has(id)) continue;
      const parsed = parsePresetOverride(value);
      if (parsed) items[id] = { ...(items[id] ?? {}), ...parsed };
    }
  };
  collectEntries(raw, true);
  if (isRecord(raw.items)) collectEntries(raw.items, false);

  return { smartPtcDefault, cacheBreakConfirm, items };
}

export interface ResolveTaskPresetsOptions {
  /** True when the managed MiniMax subscription (`minimax` provider) is signed in / active. */
  readonly minimaxSubscribed: boolean;
}

/**
 * Resolves the ordered list of active task-routing presets.
 *
 * - Built-in MiniMax presets are exposed when `minimaxSubscribed` is true (and can be tweaked or
 *   disabled via `presets.<id>` in `config.yaml`).
 * - User-defined custom presets in `config.yaml` (requiring at least `model`) are always exposed,
 *   regardless of MiniMax subscription state.
 */
export function resolveAvailableTaskPresets(
  config: TaskPresetsConfig | undefined,
  options: ResolveTaskPresetsOptions,
): readonly TaskPresetDefinition[] {
  const effective = config ?? TASK_PRESETS_CONFIG_DEFAULTS;
  const resolved: TaskPresetDefinition[] = [];
  const builtinIds = new Set<string>();

  for (const builtin of MINIMAX_BUILTIN_TASK_PRESETS) {
    builtinIds.add(builtin.id);
    const override = effective.items[builtin.id];
    if (override?.enabled === false) continue;

    const mergedModel = override?.model ?? builtin.model;
    const mergedAdvisor = override?.advisor ?? builtin.advisor;
    const stillUsesMinimax =
      mergedModel.startsWith(`${MANAGED_MINIMAX_PROVIDER_ID}/`) ||
      mergedAdvisor.startsWith(`${MANAGED_MINIMAX_PROVIDER_ID}/`);

    if (!options.minimaxSubscribed && stillUsesMinimax && override?.enabled !== true) {
      continue;
    }
    resolved.push({
      id: builtin.id,
      label: override?.label ?? builtin.label,
      description: override?.description ?? builtin.description,
      mode: override?.mode ?? builtin.mode,
      model: mergedModel,
      ...(override?.effort !== undefined
        ? { effort: override.effort }
        : builtin.effort !== undefined
          ? { effort: builtin.effort }
          : {}),
      ...(override?.contextLimit !== undefined
        ? { contextLimit: override.contextLimit }
        : builtin.contextLimit !== undefined
          ? { contextLimit: builtin.contextLimit }
          : {}),
      advisor: mergedAdvisor,
      ...(mergedAdvisor === 'off'
        ? {}
        : override?.advisorEffort !== undefined
          ? { advisorEffort: override.advisorEffort }
          : builtin.advisorEffort !== undefined
            ? { advisorEffort: builtin.advisorEffort }
            : {}),
      ptc: override?.ptc ?? builtin.ptc,
      ...(stillUsesMinimax ? { requiresMinimaxSubscription: true } : {}),
      source: override ? 'user' : 'builtin',
    });
  }

  for (const [id, override] of Object.entries(effective.items)) {
    if (builtinIds.has(id)) continue;
    if (override.enabled === false) continue;
    if (!override.model) continue;
    const advisor = override.advisor ?? 'off';
    const usesMinimax =
      override.model.startsWith(`${MANAGED_MINIMAX_PROVIDER_ID}/`) ||
      advisor.startsWith(`${MANAGED_MINIMAX_PROVIDER_ID}/`);
    resolved.push({
      id,
      label: override.label ?? id,
      description: override.description ?? `Custom preset (${override.model})`,
      mode: override.mode ?? 'standard',
      model: override.model,
      ...(override.effort ? { effort: override.effort } : {}),
      ...(override.contextLimit !== undefined ? { contextLimit: override.contextLimit } : {}),
      advisor,
      ...(advisor !== 'off' && override.advisorEffort
        ? { advisorEffort: override.advisorEffort }
        : {}),
      ptc: override.ptc ?? false,
      ...(usesMinimax ? { requiresMinimaxSubscription: true } : {}),
      source: 'user',
    });
  }

  return resolved;
}

export function findTaskPreset(
  name: string,
  config: TaskPresetsConfig | undefined,
  options: ResolveTaskPresetsOptions = { minimaxSubscribed: true },
): TaskPresetDefinition | undefined {
  const normalized = normalizePresetId(name);
  if (!normalized) return undefined;
  return resolveAvailableTaskPresets(config, options).find((preset) => preset.id === normalized);
}

/**
 * Empirically derived smart PTC default guard (MiniMax subscription only):
 *
 * Benchmarks across SWE-rebench 2026 and HARD-12 showed that `DeepSeek-Flash` with `high` effort
 * loses accuracy and spends +25% extra reasoning tokens debugging `run_code` script errors (12–24%
 * failure rate), whereas `MiniMax-M4` and `DeepSeek-Flash` at `low` effort benefit strongly from
 * PTC. When PTC was not explicitly chosen by the user, default it OFF for `minimax/DeepSeek-Flash`
 * at `high`/`xhigh`/`max` (or default) effort.
 */
export function shouldSuppressDefaultPtcForModel(input: {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly smartPtcDefault?: boolean;
}): boolean {
  if (input.smartPtcDefault === false) return false;
  if (input.providerId?.trim().toLowerCase() !== MANAGED_MINIMAX_PROVIDER_ID) return false;
  const modelId = input.modelId?.trim().toLowerCase() ?? '';
  if (!modelId.includes('deepseek-flash')) return false;
  const effort = input.effort?.trim().toLowerCase();
  if (!effort || effort === 'default') return true;
  return HIGH_EFFORTS_FOR_DS_PTC_GUARD.has(effort);
}
