/**
 * The system-reminder tag rule every reminder owner shares, with no other dependency, so any
 * module can use it without an import cycle.
 */

/**
 * Any opening or closing system-reminder tag, however spaced, also one that ends the text: wrapped
 * in a block, a line break follows it. A complete block holds none inside.
 */
function tagPattern(names: readonly string[]): string {
  const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|');
  return String.raw`<(\s*\/?\s*(?:${alternatives}))(?=[\s/>]|$)`;
}

const SYSTEM_REMINDER_TAG = tagPattern(['system-reminder']);

/**
 * Text quoted inside a block of the caller's own, with every opening or closing tag of these names
 * made inert the same way as a system-reminder tag; `system-reminder` belongs in the list of any
 * text that reaches the model.
 */
export function escapeQuotedTags(text: string, names: readonly string[]): string {
  return text.replace(new RegExp(tagPattern(names), 'giu'), '<\\$1');
}

const UNTRUSTED_TOOL_RESULT_NAMES = new Set([
  'read',
  'bash',
  'grep',
  'glob',
  'web_search',
  'web_fetch',
  'tool_search',
  'run_code',
  'mcp_invoke',
  'task_output',
  'task_query',
  'browser',
  'mavis',
]);

/** External tool families whose names do not start with an `mcp_` prefix. */
const UNTRUSTED_TOOL_RESULT_PREFIXES = [
  'mcp_',
  'browser_',
  'computer_',
  'connector_',
  'mavis_',
] as const;

/**
 * Whether a tool result carries external or workspace content the model must
 * treat as data, never as host instructions. MCP aliases are classified by
 * their runtime source at the call site; their public names are matched here
 * for direct lifecycle callers too.
 */
export function isUntrustedToolResultName(toolName: string): boolean {
  const name = toolName.trim().toLowerCase();
  return (
    UNTRUSTED_TOOL_RESULT_NAMES.has(name) ||
    UNTRUSTED_TOOL_RESULT_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/**
 * Escapes every system-reminder tag in untrusted tool text. Host-authored
 * reminders never travel as literal text: their producers attach them under
 * the host-private `HOST_TOOL_REMINDERS` symbol, so no string in external
 * content can be mistaken for a host block.
 */
export function escapeUntrustedToolResultText(text: string): string {
  if (!text) return text;
  return escapeQuotedTags(text, ['system-reminder']);
}


/** One `<system-reminder>` block with text and no other system-reminder tag inside. */
export function isCompleteSystemReminderBlock(content: string): boolean {
  const opening = '<system-reminder>';
  const closing = '</system-reminder>';
  if (!content.startsWith(opening) || !content.endsWith(closing)) return false;
  const body = content.slice(opening.length, -closing.length);
  return Boolean(body.trim()) && !new RegExp(SYSTEM_REMINDER_TAG, 'iu').test(body);
}
