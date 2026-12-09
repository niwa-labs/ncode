import type { RuntimeTool, ToolDefinition } from '@mavis/agent-core/tools';
import { summarizeDeferredMcpServers } from './hint.js';
import { buildOrReuseIndex } from './search-index.js';
import type {
  McpAutoDeferDecision,
  McpDisclosureOptions,
  McpDisclosurePlan,
  McpDisclosureStats,
  McpModelIdentity,
  McpServerDisclosureMode,
  McpToolEntry,
} from './types.js';
import {
  continueToolSearchWindow,
  startToolSearchWindow,
  toolAvailabilityNotice,
  toolSearchWindowFingerprint,
  type ToolSearchWindowInput,
  type ToolSearchWindowOutcome,
} from './window.js';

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

/**
 * Estimated tokens of one tool definition: about 4 ASCII characters per token
 * (the basis the 27,500 default budget was calibrated on in ToolSearch-Bench
 * Round 4) plus one token per non-ASCII code point. CJK tokenizes at roughly a
 * character per token, so a flat length / 4 under-counted Chinese definitions
 * about 4x and kept large Chinese pools inline. ASCII-only definitions estimate
 * exactly as before.
 */
export function estimateToolDefinitionTokens(def: ToolDefinition): number {
  const text = JSON.stringify({ name: def.name, description: def.description, schema: def.schema });
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) ascii += 1;
    // A surrogate pair is one code point: count its high half only.
    else if (code < 0xdc00 || code > 0xdfff) other += 1;
  }
  return Math.ceil(ascii / 4) + other;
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
  model?: McpModelIdentity;
  options?: McpDisclosureOptions;
  /**
   * Skip the token-budget threshold while still honoring explicit per-server
   * deferral and count limits (`perServerMaxInlineTools`, `MAX_INLINE_CONFIGURED_TOOLS`).
   * Used for default `externalToolsOnly` (`--no-builtin-tools`) sessions so tiny
   * harness servers stay inline while huge session MCP servers still defer.
   */
  skipTokenThreshold?: boolean;
  /** Targets already admitted to a managed gateway remain available through that gateway. */
  retainedDeferredTools?: ReadonlySet<RuntimeTool>;
  /**
   * PTC Turn: `options.deferBudgetTokens` does not apply; the Turn keeps
   * `thresholdPct × contextWindow`. ToolSearch-Bench Round 4 (2026-11-01) found a
   * fixed budget saves cost only when tools are sent as native definitions; in
   * run_code they render as compact TypeScript signatures, so deferral saves nothing.
   */
  ptc?: boolean;
  /**
   * On-demand tools this Turn keeps inline instead of deferring, by name. Their
   * definitions keep `loading: 'on_demand'`, so every reader of the definition
   * (the Skill gate, the appended unlock block) is unchanged; only this plan
   * stops deferring them.
   */
  inlineOnDemandToolNames?: readonly string[];
  /** Builtin Skill names disabled for this Turn, omitted from namespace search. */
  disabledSkillNames?: readonly string[];
  /**
   * The Session's prefix window (`ToolSearchWindow`). It applies while Tool Search
   * is enabled for the model; the plan then carries the window outcome.
   */
  window?: ToolSearchWindowInput;
  /** `tool_search` and `mcp_invoke` are declared even when nothing is deferred. */
  gatewaysExposed?: boolean;
}): McpDisclosurePlan {
  const { entries, model, options } = input;
  const names = new Set<string>();
  for (const { tool } of entries) {
    if (names.has(tool.def.name)) throw new Error(`Duplicate on-demand tool: ${tool.def.name}`);
    names.add(tool.def.name);
  }

  // A promoted tool keeps its `on_demand` declaration and stops being deferred
  // for this Turn only, so it is also no longer a Tool Search candidate: the
  // window never freezes it, and its declarations change with the Turn's rules
  // rather than being pinned for a compaction.
  const inlineOnDemand = new Set(input.inlineOnDemandToolNames ?? []);
  const explicitlyDeferred = (tool: RuntimeTool): boolean =>
    !inlineOnDemand.has(tool.def.name) &&
    (tool.def.loading === 'on_demand' ||
      (tool.def.loading !== 'default' && input.retainedDeferredTools?.has(tool) === true));
  // Tool Search candidates: everything a plan may defer.
  const isCandidate = ({ tool, source }: McpToolEntry): boolean =>
    explicitlyDeferred(tool) || (source === 'configured' && tool.def.loading !== 'default');
  const estimate = options?.estimateTokens ?? estimateToolDefinitionTokens;
  const rawBudget = input.ptc ? undefined : options?.deferBudgetTokens;
  const budgetTokens =
    rawBudget !== undefined && Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : undefined;
  const validContext =
    model !== undefined && Number.isFinite(model.contextWindow) && model.contextWindow > 0;
  const ratioTokens =
    options && validContext && model ? options.thresholdPct * model.contextWindow : 0;
  // A fixed budget keeps large windows from flipping the tool list (512k vs 1M), but
  // is capped by the window ratio so small windows still defer. An unknown window
  // (ratio 0) leaves the budget alone: a plain min would defer everything.
  const thresholdTokens =
    budgetTokens === undefined
      ? ratioTokens
      : ratioTokens > 0
        ? Math.min(budgetTokens, ratioTokens)
        : budgetTokens;
  const stats = (deferred: readonly McpToolEntry[], indexedCount: number): McpDisclosureStats => ({
    candidateCount: deferred.length,
    indexedCount,
    estTokens: deferred.reduce((sum, { tool }) => sum + estimate(tool.def), 0),
    thresholdTokens,
  });
  const maxSchemaTextLen = options?.maxSchemaTextLen ?? 4096;
  const gatewaysExposed = input.gatewaysExposed === true;

  const windowed =
    input.window !== undefined &&
    options?.enabled === true &&
    model !== undefined &&
    modelInWhitelist(model.provider, model.id, options.modelWhitelist);
  const fingerprint =
    windowed && options && model
      ? toolSearchWindowFingerprint(options, model, input.ptc === true)
      : '';
  let reset: ToolSearchWindowOutcome['reset'];
  const windowInput = windowed ? input.window : undefined;
  const current = windowInput?.current;
  if (windowInput && current && current.fingerprint !== fingerprint) {
    reset = { reason: 'options or model changed', tools: [] };
  } else if (windowInput && current) {
    const continued = continueToolSearchWindow(current, windowInput, {
      entries,
      isCandidate,
      gatewaysExposed,
      maxSchemaTextLen,
      ...(input.disabledSkillNames ? { disabledSkillNames: input.disabledSkillNames } : {}),
      stats: (deferred) => stats(deferred, deferred.length),
    });
    if ('plan' in continued) return continued.plan;
    reset = continued.reset;
  }

  const candidates = entries.filter(
    ({ tool, source }) =>
      source === 'configured' && tool.def.loading !== 'default' && !explicitlyDeferred(tool),
  );
  const modelEnabled = Boolean(
    options?.enabled &&
      model &&
      modelInWhitelist(model.provider, model.id, options.modelWhitelist),
  );
  const deferredEntrySet = new Set<McpToolEntry>();
  let autoDecision: McpAutoDeferDecision | undefined;

  if (modelEnabled && options && candidates.length > 0) {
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
      let autoDeferredAny = false;

      for (const group of autoGroupsByKey.values()) {
        if (perServerLimitActive && group.entries.length > perServerMax) {
          for (const entry of group.entries) deferredEntrySet.add(entry);
          autoDeferredAny = true;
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
        const overTokens =
          !input.skipTokenThreshold &&
          (budgetTokens !== undefined || validContext) &&
          inlineConfiguredTokens > thresholdTokens;
        if (!overCount && !overTokens) break;
        for (const entry of group.entries) deferredEntrySet.add(entry);
        inlineConfiguredCount -= group.entries.length;
        inlineConfiguredTokens -= group.estTokens;
        autoDeferredAny = true;
      }
      autoDecision = autoDeferredAny ? 'deferred' : 'inline';
    }
  }

  const deferredEntries = entries.filter(
    (entry) => explicitlyDeferred(entry.tool) || deferredEntrySet.has(entry),
  );
  const plan = freshPlan(
    entries,
    deferredEntries,
    maxSchemaTextLen,
    input.disabledSkillNames,
    stats,
  );
  const decided = autoDecision ? { ...plan, autoDecision, thresholdTokens } : plan;
  if (!windowInput) {
    // Tool Search is off for this Turn: nothing deviates, earlier notices are withdrawn.
    const notice =
      input.window && toolAvailabilityNotice(input.window.told, new Map(), [], entries);
    return notice ? { ...decided, availability: notice } : decided;
  }
  const started = startToolSearchWindow(decided, {
    entries,
    isCandidate,
    gatewaysExposed,
    ...(input.disabledSkillNames ? { disabledSkillNames: input.disabledSkillNames } : {}),
    fingerprint,
    ...(reset ? { reset } : {}),
  });
  const notice = toolAvailabilityNotice(windowInput.told, started.deviation, [], entries);
  return { ...decided, window: started, ...(notice ? { availability: notice } : {}) };
}

function freshPlan(
  entries: readonly McpToolEntry[],
  deferredEntries: readonly McpToolEntry[],
  maxSchemaTextLen: number,
  disabledSkillNames: readonly string[] | undefined,
  stats: (deferred: readonly McpToolEntry[], indexedCount: number) => McpDisclosureStats,
): McpDisclosurePlan {
  if (deferredEntries.length === 0) {
    return { deferred: false, inlineTools: entries.map(({ tool }) => tool) };
  }
  const deferredRegistry = new Map<string, RuntimeTool>(
    deferredEntries.map(({ tool }) => [tool.def.name, tool]),
  );
  const index = buildOrReuseIndex(deferredEntries, {
    maxSchemaTextLen,
    ...(disabledSkillNames ? { disabledSkillNames } : {}),
  });
  const deferredServers = summarizeDeferredMcpServers(deferredEntries);
  return {
    deferred: true,
    inlineTools: entries
      .filter(({ tool }) => !deferredRegistry.has(tool.def.name))
      .map(({ tool }) => tool),
    deferredRegistry,
    index,
    deferredEntries,
    deferredServers,
    stats: {
      ...stats(deferredEntries, index.size),
      deferredServerCount: deferredServers.length,
    },
  };
}
