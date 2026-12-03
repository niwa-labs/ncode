import type { McpDeferredServerOutline, McpToolEntry } from './types.js';

const MAX_OUTLINE_SERVERS = 12;
const MAX_GROUPS_PER_SERVER = 8;
const MAX_LABEL_LEN = 40;
const MAX_OUTLINE_LINE_CHARS = 180;
const MAX_OUTLINE_TOTAL_CHARS = 1_600;

export interface McpToolSearchHintOptions {
  /**
   * The Turn runs with programmatic tool calling (PTC). There the hidden tools
   * are called inside run_code like any other tool and mcp_invoke does not
   * route them, so the last sentence names the run_code call form instead.
   */
  readonly ptc?: boolean;
  /**
   * Deferred MCP tool entries to summarize as a compact server-group outline
   * inside the reminder. Ignored when `deferredServers` is provided or empty.
   */
  readonly deferredEntries?: readonly McpToolEntry[];
  /**
   * Precomputed deferred server outlines (e.g. `plan.deferredServers`).
   * Takes precedence over `deferredEntries` when provided.
   */
  readonly deferredServers?: readonly McpDeferredServerOutline[];
  /**
   * Built-in on-demand tools this Turn can reach. Without their names a model
   * has to guess that a capability exists before it searches, and a visible
   * tool that looks close enough wins instead (task for "a new session").
   * MCP tools stay unnamed: they are many and change with the user's setup.
   */
  readonly builtinToolNames?: readonly string[];
}

export function summarizeDeferredMcpServers(
  entries: readonly McpToolEntry[],
): McpDeferredServerOutline[] {
  const byServer = new Map<string, string[]>();
  for (const entry of entries) {
    const serverName = resolveEntryServerName(entry);
    if (!serverName) continue;
    const list = byServer.get(serverName) ?? [];
    list.push(extractShortToolName(entry.tool.def.name));
    byServer.set(serverName, list);
  }
  if (byServer.size === 0) return [];

  return [...byServer.entries()]
    .map(([serverName, shortNames]) => summarizeSingleServer(serverName, shortNames))
    .sort((a, b) => b.toolCount - a.toolCount || a.serverName.localeCompare(b.serverName));
}

export function renderMcpToolSearchHintBlock(options: McpToolSearchHintOptions = {}): string {
  const builtinNames = options.builtinToolNames ?? [];
  const outlines =
    options.deferredServers ??
    (options.deferredEntries ? summarizeDeferredMcpServers(options.deferredEntries) : []);
  const outlineLines = renderDeferredServerOutlineLines(outlines);

  return [
    '<system-reminder>',
    'Use `tool_search` to discover permitted on-demand tools for scheduled tasks, session management, Space files, and MCP integrations.',
    ...(builtinNames.length > 0
      ? [
          `Built-in on-demand tools this turn: ${builtinNames.map((name) => `\`${name}\``).join(', ')}. Search one by name to read its definition before calling it.`,
        ]
      : []),
    ...outlineLines,
    ...(options.ptc
      ? [
          'Search with a keyword `query` and/or `regex`, read the returned parameter definitions, then call the',
          'chosen tool inside run_code like any other tool: `await tools.<name>(args)`, or `await tools["<name>"](args)`',
          'when the name contains characters such as `-`. Availability follows the current Agent.',
        ]
      : [
          'Search with a keyword `query` and/or `regex`, read the returned parameter definitions, then call',
          '`mcp_invoke` with the exact `tool_name` and `arguments`. Availability follows the current Agent.',
        ]),
    'Keep using direct tools when they cover the task; search results supply the definitions of additional tools.',
    '</system-reminder>',
  ].join('\n');
}

function summarizeSingleServer(
  serverName: string,
  shortNames: readonly string[],
): McpDeferredServerOutline {
  const prefixBuckets = new Map<
    string,
    { readonly prefix: string; readonly delim: string; readonly names: string[] }
  >();
  for (const rawName of shortNames) {
    const cleanName = sanitizeLabel(rawName);
    if (!cleanName) continue;
    const match = /^([A-Za-z0-9]+)([_.:/-])(.+)$/.exec(cleanName);
    if (match) {
      const prefix = match[1]!;
      const delim = match[2]!;
      const key = `${prefix.toLowerCase()}${delim}`;
      const existing = prefixBuckets.get(key);
      if (existing) {
        existing.names.push(cleanName);
      } else {
        prefixBuckets.set(key, { prefix, delim, names: [cleanName] });
      }
    } else {
      const key = `exact:${cleanName.toLowerCase()}`;
      const existing = prefixBuckets.get(key);
      if (existing) {
        existing.names.push(cleanName);
      } else {
        prefixBuckets.set(key, { prefix: cleanName, delim: '', names: [cleanName] });
      }
    }
  }

  const ranked = [...prefixBuckets.values()]
    .map((bucket) => ({
      count: bucket.names.length,
      label:
        bucket.delim && bucket.names.length >= 2
          ? `${bucket.prefix}${bucket.delim}*`
          : bucket.names[0]!,
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  const groups = ranked.slice(0, MAX_GROUPS_PER_SERVER).map((item) => item.label);
  const hasMoreGroups = ranked.length > MAX_GROUPS_PER_SERVER;

  return {
    serverName: sanitizeLabel(serverName) || 'mcp',
    toolCount: shortNames.length,
    groups,
    ...(hasMoreGroups ? { hasMoreGroups: true } : {}),
  };
}

function renderDeferredServerOutlineLines(
  outlines: readonly McpDeferredServerOutline[],
): string[] {
  if (outlines.length === 0) return [];
  const header = 'Deferred MCP servers available via `tool_search`:';
  const lines: string[] = [header];
  let usedChars = header.length;
  let renderedCount = 0;

  for (const outline of outlines) {
    if (renderedCount >= MAX_OUTLINE_SERVERS) break;
    const line = formatServerOutlineLine(outline);
    const projected = usedChars + 1 + line.length;
    if (renderedCount > 0 && projected > MAX_OUTLINE_TOTAL_CHARS) break;
    lines.push(line);
    usedChars = projected;
    renderedCount += 1;
  }

  const omitted = outlines.length - renderedCount;
  if (omitted > 0) {
    lines.push(`- ... (+${omitted} more ${omitted === 1 ? 'server' : 'servers'})`);
  }
  return lines;
}

function formatServerOutlineLine(outline: McpDeferredServerOutline): string {
  const server = sanitizeLabel(outline.serverName) || 'mcp';
  const countLabel = `${outline.toolCount} ${outline.toolCount === 1 ? 'tool' : 'tools'}`;
  const groups = outline.groups.map(sanitizeLabel).filter(Boolean);
  if (groups.length === 0) {
    return `- ${server} (${countLabel})`;
  }

  const prefix = `- ${server} (${countLabel}: `;
  const suffix = ')';
  const kept: string[] = [];
  let truncated = outline.hasMoreGroups === true;

  for (let i = 0; i < groups.length; i += 1) {
    const candidate = [...kept, groups[i]!];
    const moreAfter = truncated || i < groups.length - 1;
    const body = moreAfter ? `${candidate.join(', ')}, ...` : candidate.join(', ');
    if (kept.length > 0 && prefix.length + body.length + suffix.length > MAX_OUTLINE_LINE_CHARS) {
      truncated = true;
      break;
    }
    kept.push(groups[i]!);
  }

  const body = truncated ? `${kept.join(', ')}, ...` : kept.join(', ');
  return `${prefix}${body}${suffix}`;
}

function resolveEntryServerName(entry: McpToolEntry): string | undefined {
  const explicit = entry.serverName?.trim();
  if (explicit) return explicit;
  return inferServerNameFromToolName(entry.tool.def.name);
}

function inferServerNameFromToolName(name: string): string | undefined {
  if (!name.startsWith('mcp__')) return undefined;
  const second = name.indexOf('__', 5);
  if (second <= 5) return undefined;
  const server = name.slice(5, second).trim();
  return server.length > 0 ? server : undefined;
}

function extractShortToolName(name: string): string {
  if (name.startsWith('mcp__')) {
    const second = name.indexOf('__', 5);
    if (second > 5 && second + 2 < name.length) {
      return name.slice(second + 2);
    }
  }
  return name;
}

function sanitizeLabel(value: string): string {
  const flat = value
    .replace(/[<>&]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (flat.length <= MAX_LABEL_LEN) return flat;
  return `${flat.slice(0, MAX_LABEL_LEN - 1)}…`;
}
