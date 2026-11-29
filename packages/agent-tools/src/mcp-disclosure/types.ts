import type { RuntimeTool, RuntimeToolSource, ToolDefinition } from '@mavis/agent-core/tools';

export type McpToolSource = RuntimeToolSource;

export type McpServerDisclosureMode = 'inline' | 'deferred';

export interface McpDeferredServerOutline {
  readonly serverName: string;
  readonly toolCount: number;
  readonly groups: readonly string[];
  readonly hasMoreGroups?: boolean;
}

export interface McpToolEntry {
  readonly tool: RuntimeTool;
  readonly source: McpToolSource;
  /**
   * Concrete ready-inventory server identity when the source can provide it.
   * It remains optional for older callers, but a Session Agent `mcpServers`
   * selector deliberately fails closed for entries without this provenance.
   */
  readonly serverName?: string;
  /**
   * Optional per-server disclosure override from the MCP server configuration
   * (`defer: true` -> `'deferred'`, `defer: false` -> `'inline'`, or explicit
   * `disclosure: 'inline' | 'deferred'`).
   */
  readonly disclosure?: McpServerDisclosureMode;
}

export interface McpModelIdentity {
  readonly provider: string;
  readonly id: string;
  readonly contextWindow: number;
}

export interface McpDisclosureOptions {
  readonly enabled: boolean;
  readonly modelWhitelist: readonly string[];
  readonly thresholdPct: number;
  readonly minDeferCount: number;
  readonly topKDefault: number;
  readonly topKMax: number;
  readonly systemHint: boolean;
  readonly maxSchemaTextLen: number;
  /**
   * Auto-defer any configured MCP server whose tool count exceeds this limit
   * (defaults to `DEFAULT_PER_SERVER_MAX_INLINE_TOOLS`). Set `<= 0` or `Infinity`
   * to disable per-server count deferral.
   */
  readonly perServerMaxInlineTools?: number;
  /** Explicit per-server disclosure overrides keyed by server name. */
  readonly serverDisclosure?: Readonly<Record<string, McpServerDisclosureMode>>;
  /**
   * When true, apply the full token-budget threshold even in `externalToolsOnly`
   * (`--no-builtin-tools`) sessions. Without it, `externalToolsOnly` keeps small
   * harness servers inline and only defers large or explicitly-deferred servers.
   */
  readonly deferExternalToolsOnly?: boolean;
  readonly estimateTokens?: (def: ToolDefinition) => number;
}

export interface McpSearchHit {
  readonly name: string;
  readonly description: string;
  readonly input_schema: unknown;
  readonly score: number;
}

export interface ToolLoadingCatalogOptions {
  /** Provenance for tools already present in the inventory or an existing named registry. */
  readonly entries?: readonly McpToolEntry[];
  readonly model?: McpModelIdentity;
  /** Controls automatic disclosure; explicit loading declarations always apply. */
  readonly options?: McpDisclosureOptions;
  /** Keeps both gateway definitions present even when the directory is empty. */
  readonly alwaysExpose?: boolean;
  /**
   * PTC Turn: tool_search names the run_code call form (TOOL_SEARCH_PTC_CALL_SENTENCE).
   * Which tools are deferred and how mcp_invoke resolves them stays the same.
   */
  readonly ptc?: boolean;
}

export interface ToolLoadingCatalog<T extends RuntimeTool = RuntimeTool> {
  readonly tools: T[];
  readonly plan: McpDisclosurePlan;
}

export interface McpToolIndex {
  search(input: { query?: string; regex?: string; topK: number }): McpSearchHit[];
  readonly size: number;
  readonly signature: string;
}

export interface McpDisclosureStats {
  readonly candidateCount: number;
  readonly indexedCount: number;
  readonly estTokens: number;
  readonly thresholdTokens: number;
  readonly deferredServerCount?: number;
}

export type McpDisclosurePlan =
  | { readonly deferred: false; readonly inlineTools: readonly RuntimeTool[] }
  | {
      readonly deferred: true;
      readonly inlineTools: readonly RuntimeTool[];
      readonly deferredRegistry: ReadonlyMap<string, RuntimeTool>;
      readonly index: McpToolIndex;
      readonly deferredEntries?: readonly McpToolEntry[];
      readonly deferredServers?: readonly McpDeferredServerOutline[];
      readonly systemHintBlock?: string;
      readonly stats: McpDisclosureStats;
    };
