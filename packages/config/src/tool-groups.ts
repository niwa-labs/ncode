/**
 * Groups of built-in tools the user can switch off, shown by the TUI's `/tools` menu.
 *
 * A group only takes tools away, on every model. Permission to reach MiniMax servers is a separate
 * choice: see `minimax-services.ts`.
 */

export const TOOL_GROUP_IDS = ['webSearch', 'media', 'cloudTools', 'webFetch', 'subagents'] as const;

export type ToolGroupId = (typeof TOOL_GROUP_IDS)[number];

/** `toolGroups` in config.yaml. Only `false` has an effect; an absent group is on. */
export type ToolGroupsConfig = Partial<Record<ToolGroupId, boolean>>;

export function isToolGroupId(value: string): value is ToolGroupId {
  return (TOOL_GROUP_IDS as readonly string[]).includes(value);
}

/** A group this version does not know is ignored; it can name no tool here. */
export function parseToolGroupsConfig(raw: unknown): ToolGroupsConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const result: ToolGroupsConfig = {};
  for (const id of TOOL_GROUP_IDS) {
    const value = (raw as Record<string, unknown>)[id];
    if (typeof value === 'boolean') result[id] = value;
  }
  return result;
}

export function resolveDisabledToolGroups(
  config: ToolGroupsConfig | undefined,
): readonly ToolGroupId[] {
  return TOOL_GROUP_IDS.filter((id) => config?.[id] === false);
}
