import type { McodeContextMode } from '@mavis/shared/mcode-context-mode';

/** Core direct coding/shell tools exposed in `mini` mode. */
export const MINI_CORE_TOOL_NAMES = ['read', 'write', 'edit', 'bash', 'grep', 'glob'] as const;

/** Conditional opt-in tools permitted in `mini` mode only when explicitly active on the Turn. */
export const MINI_OPT_IN_TOOL_NAMES = ['advisor', 'expand_evidence', 'run_code'] as const;

/** Complete allowlist of native tool names permitted in `mini` mode. */
export const MINI_ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...MINI_CORE_TOOL_NAMES,
  ...MINI_OPT_IN_TOOL_NAMES,
]);

/** Core engineering, delegation, task-list, and user-question tools exposed in `coder` mode. */
export const CODER_CORE_TOOL_NAMES = [
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'glob',
  'task',
  'task_append',
  'task_query',
  'task_output',
  'task_stop',
  'todowrite',
  'ask_user',
] as const;

/** Conditional opt-in tools permitted in `coder` mode when active on the Turn. */
export const CODER_OPT_IN_TOOL_NAMES = [
  'advisor',
  'expand_evidence',
  'run_code',
  'save_run_code_script',
] as const;

/** Complete allowlist of native tool names permitted in `coder` mode. */
export const CODER_ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...CODER_CORE_TOOL_NAMES,
  ...CODER_OPT_IN_TOOL_NAMES,
]);

export interface ContextModeToolFilterOptions {
  /** Whether the `advisor` tool is explicitly bound on this Turn. */
  readonly advisorActive?: boolean;
  /** Whether PTC (`run_code` / `save_run_code_script`) is active on this Turn. */
  readonly ptcActive?: boolean;
}

export function isToolAllowedInContextMode(
  mode: McodeContextMode,
  tool: unknown,
  options?: ContextModeToolFilterOptions,
): boolean {
  if (mode === 'standard') return true;
  if (mode === 'lightweight') return false;
  const source = readToolSource(tool);
  if (source === 'configured' || source === 'builtin-matrix') return false;
  const name = readToolName(tool);
  if (!name) return false;
  const allowlist = mode === 'mini' ? MINI_ALLOWED_TOOL_NAMES : CODER_ALLOWED_TOOL_NAMES;
  if (!allowlist.has(name)) return false;
  if (name === 'advisor' && options?.advisorActive === false) return false;
  if ((name === 'run_code' || name === 'save_run_code_script') && options?.ptcActive === false) {
    return false;
  }
  return true;
}

export function filterToolsForContextMode<TTool>(
  mode: McodeContextMode,
  tools: readonly TTool[],
  options?: ContextModeToolFilterOptions,
): readonly TTool[] {
  if (mode === 'standard') return tools;
  if (mode === 'lightweight') return [];
  return tools.filter((tool) => isToolAllowedInContextMode(mode, tool, options));
}

export function readToolName(tool: unknown): string | undefined {
  if (!tool || typeof tool !== 'object') return undefined;
  const def = Reflect.get(tool, 'def');
  if (def && typeof def === 'object') {
    const defName = Reflect.get(def, 'name');
    if (typeof defName === 'string' && defName.length > 0) return defName;
  }
  const directName = Reflect.get(tool, 'name');
  return typeof directName === 'string' && directName.length > 0 ? directName : undefined;
}

function readToolSource(tool: unknown): string | undefined {
  if (!tool || typeof tool !== 'object') return undefined;
  const source = Reflect.get(tool, 'source');
  return typeof source === 'string' ? source : undefined;
}
