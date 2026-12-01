import type { RuntimeTool, ToolDefinition } from '@mavis/agent-core/tools';
import { summarizeDeferredMcpServers } from './hint.js';
import { buildOrReuseIndex } from './search-index.js';
import type {
  McpDisclosureOptions,
  McpDisclosurePlan,
  McpModelIdentity,
  McpServerDisclosureMode,
  McpToolEntry,
} from './types.js';

export function modelInWhitelist(provider: string, id: string, list: readonly string[]): boolean {
  const key = `${provider}/${id}`;
  return list.some((pat) => {
    if (pat === '*' || pat === key) return true;
    if (!pat.includes('*')) return false;
    const re = new RegExp(
      `^${pat
        .split('*')
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*')}$`,
    );
    return re.test(key);
  });
}

/**
 * Configured tools above this count are deferred even when their estimated schema fits the token
 * budget: providers cap function counts (OpenAI-compatible APIs reject more than 128), and large
 * context windows would otherwise admit hundreds of inline tools next to the builtins.
 */
export const MAX_INLINE_CONFIGURED_TOOLS = 64;

/**
 * Default per-server inline ceiling: a single configured MCP server exposing more tools than
 * this (for example a large integration server with 150+ tools) is deferred on its own while
 * smaller companion servers remain inline.
 */
export const DEFAULT_PER_SERVER_MAX_INLINE_TOOLS = 16;

function defaultEstimate(def: ToolDefinition): number {
  return Math.ceil(
    JSON.stringify({ name: def.name, description: def.description, schema: def.schema }).length / 4,
  );
}

interface ServerGroup {
  readonly key: string;
  readonly serverName?: string;
  readonly entries: McpToolEntry[];
  estTokens: number;
}

function inferServerName(entry: McpToolEntry): string | undefined {
  const explicit = entry.serverName?.trim();
  if (explicit) return explicit;
  const name = entry.tool.def.name;
  if (!name.startsWith('mcp__')) return undefined;
  const second = name.indexOf('__', 5);
  if (second <= 5) return undefined;
  const inferred = name.slice(5, second).trim();
  return inferred.length > 0 ? inferred : undefined;
}

export function planMcpDisclosure(input: {
  entries: readonly McpToolEntry[];
  model: McpModelIdentity;
  options: McpDisclosureOptions;
  /**
   * Skip the token-budget threshold while still honoring explicit per-server
   * deferral and count limits (`perServerMaxInlineTools`, `MAX_INLINE_CONFIGURED_TOOLS`).
   * Used for default `externalToolsOnly` (`--no-builtin-tools`) sessions so tiny
   * harness servers stay inline while huge session MCP servers still defer.
   */
  skipTokenThreshold?: boolean;
  retainedDeferredTools?: ReadonlySet<RuntimeTool>;
  ptc?: boolean;
  inlineOnDemandToolNames?: readonly string[];
  window?: unknown;
  gatewaysExposed?: boolean;
}): McpDisclosurePlan {
  const { entries, model, options } = input;
  const allTools: RuntimeTool[] = entries.map((e) => e.tool);
  const inlineAll = (): McpDisclosurePlan => ({ deferred: false, inlineTools: allTools });

  if (!options.enabled) return inlineAll();
  if (!modelInWhitelist(model.provider, model.id, options.modelWhitelist)) return inlineAll();
  // The threshold (thresholdPct * contextWindow) is meaningless without a real
  // context window. A non-positive/non-finite contextWindow would make
  // thresholdTokens collapse to 0, deferring on any single tool. This guard also
  // keeps the empty-identity NO_DISCLOSURE_MODEL sentinel inline regardless of the
  // whitelist (including the '*' wildcard).
  if (!(Number.isFinite(model.contextWindow) && model.contextWindow > 0)) return inlineAll();

  const candidates = entries.filter((e) => e.source === 'configured');
  if (candidates.length === 0) return inlineAll();

  const estimate = options.estimateTokens ?? defaultEstimate;
  const thresholdTokens = options.thresholdPct * model.contextWindow;

  const deferredEntrySet = new Set<McpToolEntry>();
  const autoGroupsByKey = new Map<string, ServerGroup>();
  let explicitInlineCount = 0;
  let explicitInlineTokens = 0;
  let autoCandidateCount = 0;

  for (const entry of candidates) {
    const serverName = inferServerName(entry);
    const explicitMode: McpServerDisclosureMode | undefined =
      (serverName ? options.serverDisclosure?.[serverName] : undefined) ?? entry.disclosure;
    const tokens = estimate(entry.tool.def);

    if (explicitMode === 'deferred') {
      deferredEntrySet.add(entry);
      continue;
    }
    if (explicitMode === 'inline') {
      explicitInlineCount += 1;
      explicitInlineTokens += tokens;
      continue;
    }

    autoCandidateCount += 1;
    const key = serverName ? `server:${serverName}` : 'anonymous';
    const existing = autoGroupsByKey.get(key);
    if (existing) {
      existing.entries.push(entry);
      existing.estTokens += tokens;
    } else {
      autoGroupsByKey.set(key, {
        key,
        ...(serverName ? { serverName } : {}),
        entries: [entry],
        estTokens: tokens,
      });
    }
  }

  if (autoCandidateCount >= options.minDeferCount && autoGroupsByKey.size > 0) {
    const perServerMax =
      options.perServerMaxInlineTools === undefined
        ? DEFAULT_PER_SERVER_MAX_INLINE_TOOLS
        : options.perServerMaxInlineTools;
    const perServerLimitActive = Number.isFinite(perServerMax) && perServerMax > 0;

    const remainingAuto: ServerGroup[] = [];
    let inlineConfiguredCount = explicitInlineCount;
    let inlineConfiguredTokens = explicitInlineTokens;

    for (const group of autoGroupsByKey.values()) {
      if (perServerLimitActive && group.entries.length > perServerMax) {
        for (const entry of group.entries) deferredEntrySet.add(entry);
      } else {
        remainingAuto.push(group);
        inlineConfiguredCount += group.entries.length;
        inlineConfiguredTokens += group.estTokens;
      }
    }

    // Selectively defer the largest remaining auto server groups until the
    // inline configured tools fit within both the count cap and token budget.
    remainingAuto.sort(
      (a, b) =>
        b.estTokens - a.estTokens ||
        b.entries.length - a.entries.length ||
        (a.serverName ?? '').localeCompare(b.serverName ?? ''),
    );

    for (const group of remainingAuto) {
      const overCount = inlineConfiguredCount > MAX_INLINE_CONFIGURED_TOOLS;
      const overTokens = !input.skipTokenThreshold && inlineConfiguredTokens > thresholdTokens;
      if (!overCount && !overTokens) break;
      for (const entry of group.entries) deferredEntrySet.add(entry);
      inlineConfiguredCount -= group.entries.length;
      inlineConfiguredTokens -= group.estTokens;
    }
  }

  if (deferredEntrySet.size === 0) return inlineAll();

  const deferredEntries = entries.filter((e) => deferredEntrySet.has(e));
  const inlineTools = entries.filter((e) => !deferredEntrySet.has(e)).map((e) => e.tool);
  const index = buildOrReuseIndex(deferredEntries, { maxSchemaTextLen: options.maxSchemaTextLen });
  const deferredRegistry = new Map<string, RuntimeTool>(
    deferredEntries.map((e) => [e.tool.def.name, e.tool]),
  );
  const deferredServers = summarizeDeferredMcpServers(deferredEntries);
  const estTokens = deferredEntries.reduce((s, e) => s + estimate(e.tool.def), 0);

  return {
    deferred: true,
    inlineTools,
    deferredRegistry,
    index,
    deferredEntries,
    deferredServers,
    stats: {
      candidateCount: candidates.length,
      indexedCount: index.size,
      estTokens,
      thresholdTokens,
      deferredServerCount: deferredServers.length,
    },
  };
}
