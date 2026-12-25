/**
 * Session-scoped MCP provenance for RuntimeTools.
 *
 * The model-visible tool name is a PROJECTION (`mcp__<normalized>__<tool>`):
 * server identities are normalized, shortened and collision-disambiguated, so
 * a raw server string can never be matched against a prefix of the projected
 * name. Hosts that know the real server behind a tool (the ready MCP
 * inventory, plugin-host MCP bindings) stamp it here; dispatch-time policy
 * checks read the stamp and never guess from the name.
 */

import type { RuntimeTool } from './types.js';

const MCP_SERVER_PROVENANCE = Symbol('mcpServerProvenance');

export interface RuntimeToolMcpProvenance {
  /** The configured server name (the `mcpServers` key), not a projection. */
  readonly server: string;
}

/**
 * Returns a shallow copy of `tool` stamped with the configured MCP server it
 * comes from, without mutating `tool` (which may be frozen in a shared plugin
 * snapshot). Preserves `def` and `impl` by reference so downstream plugin
 * owner resolution stays intact, while placing the enumerable Symbol on the
 * copy so attribution and execution decorators preserve it across object
 * spread.
 */
export function withRuntimeToolMcpServer(
  tool: RuntimeTool,
  server: string,
): RuntimeTool {
  const stamped: RuntimeTool = { ...tool };
  Object.defineProperty(stamped, MCP_SERVER_PROVENANCE, {
    value: Object.freeze({ server } satisfies RuntimeToolMcpProvenance),
    // Attribution and execution decorators copy RuntimeTools with object spread.
    enumerable: true,
    writable: false,
    configurable: true,
  });
  return stamped;
}

/** The configured MCP server behind `tool`, when its host stamped one. */
export function runtimeToolMcpServerOf(tool: RuntimeTool): string | undefined {
  const stamped = tool as RuntimeTool & {
    readonly [MCP_SERVER_PROVENANCE]?: RuntimeToolMcpProvenance;
  };
  return stamped[MCP_SERVER_PROVENANCE]?.server;
}
