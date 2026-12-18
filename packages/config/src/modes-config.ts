import { isAdvisorMode, type AdvisorMode } from './advisor-config.js';
import { MANAGED_MINIMAX_PROVIDER_ID } from './model-availability.js';

export type TaskModeEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type TaskModePromptTier = 'full' | 'core' | 'mini';

const VALID_MODE_EFFORTS: ReadonlySet<string> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const VALID_MODE_PROMPT_TIERS: ReadonlySet<string> = new Set(['full', 'core', 'mini']);

const HIGH_EFFORTS_FOR_DS_PTC_GUARD: ReadonlySet<string> = new Set(['high', 'xhigh', 'max']);

export interface TaskModeDefinition {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly prompt: TaskModePromptTier;
  readonly model: string;
  readonly effort?: TaskModeEffort;
  /** Preferred context window in tokens (e.g. `400_000` or `1_000_000`). */
  readonly contextLimit?: number;
  /** `provider/model` or `'off'`. */
  readonly advisor: string;
  readonly advisorEffort?: TaskModeEffort;
  /** Advisor consultation mode (`tool` default, or `verify` for tool + mandatory pre-finish review). */
  readonly advisorMode?: AdvisorMode;
  readonly ptc: boolean;
  /** Built-in MiniMax modes only surface when a MiniMax subscription is active. */
  readonly requiresMinimaxSubscription?: boolean;
  readonly source: 'builtin' | 'user';
}

export interface TaskModeOverride {
  readonly enabled?: boolean;
  readonly label?: string;
  readonly description?: string;
  readonly prompt?: TaskModePromptTier;
  readonly model?: string;
  readonly effort?: TaskModeEffort;
  readonly contextLimit?: number;
  readonly advisor?: string;
  readonly advisorEffort?: TaskModeEffort;
  readonly advisorMode?: AdvisorMode;
  readonly ptc?: boolean;
}

export interface TaskModesConfig {
  /** Automatically disable default PTC for `minimax/DeepSeek-Flash` at high/xhigh/max effort. */
  readonly smartPtcDefault: boolean;
  /** Require explicit Enter confirmation in TUI before cache-breaking mid-session switches. */
  readonly cacheBreakConfirm: boolean;
  /** Per-mode overrides and custom modes keyed by normalized mode id. */
  readonly items: Readonly<Record<string, TaskModeOverride>>;
}

export const TASK_MODES_CONFIG_DEFAULTS: TaskModesConfig = {
  smartPtcDefault: true,
  cacheBreakConfirm: true,
  items: {},
};

/**
 * Built-in task modes for MiniMax Token Plan subscriptions.
 */
export const MINIMAX_BUILTIN_TASK_MODES: readonly TaskModeDefinition[] = [
  {
    id: 'default',
    label: 'Default',
    description:
      'Full tools, skills & MCP · fast worker backed by M4 max advisor for everyday work',
    prompt: 'full',
    model: 'minimax/DeepSeek-Flash',
    effort: 'xhigh',
    contextLimit: 1_000_000,
    advisor: 'minimax/MiniMax-M4',
    advisorEffort: 'max',
    advisorMode: 'tool',
    ptc: false,
    requiresMinimaxSubscription: true,
    source: 'builtin',
  },
  {
    id: 'build',
    label: 'Build',
    description:
      'Focused coding prompt with 400K worker & advisor window · lower quota use, strong test discipline',
    prompt: 'core',
    model: 'minimax/DeepSeek-Flash',
    effort: 'xhigh',
    contextLimit: 400_000,
    advisor: 'minimax/MiniMax-M4',
    advisorEffort: 'max',
    advisorMode: 'tool',
    ptc: false,
    requiresMinimaxSubscription: true,
    source: 'builtin',
  },
  {
    id: 'deep',
    label: 'Deep',
    description:
      'Hard architecture & tricky debugging · DeepSeek-Flash max + M4 max advisor with mandatory pre-finish review',
    prompt: 'core',
    model: 'minimax/DeepSeek-Flash',
    effort: 'max',
    contextLimit: 1_000_000,
    advisor: 'minimax/MiniMax-M4',
    advisorEffort: 'max',
    advisorMode: 'verify',
    ptc: false,
    requiresMinimaxSubscription: true,
    source: 'builtin',
  },
  {
    id: 'explore',
    label: 'Explore',
    description:
      'Minimal prompt for fast codebase reading & audits · 400K window, lowest cost, direct tools only',
    prompt: 'mini',
    model: 'minimax/DeepSeek-Flash',
    effort: 'high',
    contextLimit: 400_000,
    advisor: 'off',
    ptc: false,
    requiresMinimaxSubscription: true,
    source: 'builtin',
  },
  {
    id: 'fast',
    label: 'Fast',
    description:
      'Quick edits, log triage & batch checks · minimal prompt, 400K window, low effort & PTC',
    prompt: 'mini',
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

function parseEffort(value: unknown): TaskModeEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return VALID_MODE_EFFORTS.has(normalized) ? (normalized as TaskModeEffort) : undefined;
}

function parsePromptTier(value: unknown): TaskModePromptTier | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return VALID_MODE_PROMPT_TIERS.has(normalized)
    ? (normalized as TaskModePromptTier)
    : undefined;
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

function normalizeModeId(rawId: string): string {
  return rawId.trim().toLowerCase();
}

const RESERVED_MODE_KEYS = new Set(['smartptcdefault', 'cachebreakconfirm', 'items']);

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

function parseModeOverride(raw: unknown): TaskModeOverride | undefined {
  if (!isRecord(raw)) return undefined;
  const prompt = parsePromptTier(raw.prompt);
  const model = parseModelRef(raw.model);
  const effort = parseEffort(raw.effort);
  const contextLimit = parseContextLimit(raw.contextLimit ?? raw.contextWindow);
  const advisor = parseAdvisorRef(raw.advisor);
  const advisorEffort = parseEffort(raw.advisorEffort);
  const rawAdvisorMode =
    typeof raw.advisorMode === 'string' ? raw.advisorMode.trim().toLowerCase() : undefined;
  const advisorMode = isAdvisorMode(rawAdvisorMode) ? rawAdvisorMode : undefined;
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
    prompt === undefined &&
    model === undefined &&
    effort === undefined &&
    contextLimit === undefined &&
    advisor === undefined &&
    advisorEffort === undefined &&
    advisorMode === undefined &&
    ptc === undefined
  ) {
    return undefined;
  }
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
    ...(advisor !== undefined ? { advisor } : {}),
    ...(advisorEffort !== undefined ? { advisorEffort } : {}),
    ...(advisorMode !== undefined ? { advisorMode } : {}),
    ...(ptc !== undefined ? { ptc } : {}),
  };
}

/**
 * Parses the optional top-level `modes:` block from `config.yaml`.
 *
 * Users can either put mode entries directly under `modes:` (e.g. `modes.default`,
 * `modes.my-review`) or under `modes.items:`. Reserved boolean flags
 * (`smartPtcDefault`, `cacheBreakConfirm`) live at the top of `modes:`.
 */
export function parseTaskModesConfig(raw: unknown): TaskModesConfig {
  if (!isRecord(raw)) return { ...TASK_MODES_CONFIG_DEFAULTS, items: {} };
  const smartPtcDefault =
    typeof raw.smartPtcDefault === 'boolean'
      ? raw.smartPtcDefault
      : TASK_MODES_CONFIG_DEFAULTS.smartPtcDefault;
  const cacheBreakConfirm =
    typeof raw.cacheBreakConfirm === 'boolean'
      ? raw.cacheBreakConfirm
      : TASK_MODES_CONFIG_DEFAULTS.cacheBreakConfirm;

  const items: Record<string, TaskModeOverride> = {};
  const collectEntries = (source: Record<string, unknown>, skipReserved: boolean): void => {
    for (const [key, value] of Object.entries(source)) {
      const id = normalizeModeId(key);
      if (!id) continue;
      if (skipReserved && RESERVED_MODE_KEYS.has(id)) continue;
      const parsed = parseModeOverride(value);
      if (parsed) items[id] = { ...(items[id] ?? {}), ...parsed };
    }
  };
  collectEntries(raw, true);
  if (isRecord(raw.items)) collectEntries(raw.items, false);

  return { smartPtcDefault, cacheBreakConfirm, items };
}

export interface ResolveTaskModesOptions {
  /** True when the managed MiniMax subscription (`minimax` provider) is signed in / active. */
  readonly minimaxSubscribed: boolean;
}

/**
 * Resolves the ordered list of active task modes.
 *
 * - Built-in MiniMax modes are exposed when `minimaxSubscribed` is true (and can be tweaked or
 *   disabled via `modes.<id>` in `config.yaml`).
 * - User-defined custom modes in `config.yaml` (requiring at least `model`) are always exposed,
 *   regardless of MiniMax subscription state.
 */
export function resolveAvailableTaskModes(
  config: TaskModesConfig | undefined,
  options: ResolveTaskModesOptions,
): readonly TaskModeDefinition[] {
  const effective = config ?? TASK_MODES_CONFIG_DEFAULTS;
  const resolved: TaskModeDefinition[] = [];
  const builtinIds = new Set<string>();

  for (const builtin of MINIMAX_BUILTIN_TASK_MODES) {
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
      prompt: override?.prompt ?? builtin.prompt,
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
      ...(mergedAdvisor === 'off'
        ? {}
        : override?.advisorMode !== undefined
          ? { advisorMode: override.advisorMode }
          : builtin.advisorMode !== undefined
            ? { advisorMode: builtin.advisorMode }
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
      description: override.description ?? `Custom mode (${override.model})`,
      prompt: override.prompt ?? 'full',
      model: override.model,
      ...(override.effort ? { effort: override.effort } : {}),
      ...(override.contextLimit !== undefined ? { contextLimit: override.contextLimit } : {}),
      advisor,
      ...(advisor !== 'off' && override.advisorEffort
        ? { advisorEffort: override.advisorEffort }
        : {}),
      ...(advisor !== 'off' && override.advisorMode
        ? { advisorMode: override.advisorMode }
        : {}),
      ptc: override.ptc ?? false,
      ...(usesMinimax ? { requiresMinimaxSubscription: true } : {}),
      source: 'user',
    });
  }

  return resolved;
}

export function findTaskMode(
  name: string,
  config: TaskModesConfig | undefined,
  options: ResolveTaskModesOptions = { minimaxSubscribed: true },
): TaskModeDefinition | undefined {
  const normalized = normalizeModeId(name);
  if (!normalized) return undefined;
  return resolveAvailableTaskModes(config, options).find((mode) => mode.id === normalized);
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
