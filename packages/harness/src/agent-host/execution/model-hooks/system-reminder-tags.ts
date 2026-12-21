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
]);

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
    name.startsWith('mcp__') ||
    name.startsWith('mcp_')
  );
}

/**
 * Escapes system-reminder tags in untrusted tool text while leaving complete
 * host-authored reminder blocks intact. Callers list only the exact reminder
 * texts their own tool implementations append after rendering untrusted body
 * content.
 */
export function escapeUntrustedToolResultText(
  text: string,
  trustedBlocks: readonly string[] = [],
): string {
  if (!text) return text;
  const blocks = trustedBlocks.filter((block) => block.length > 0);
  if (blocks.length === 0) return escapeQuotedTags(text, ['system-reminder']);
  let output = '';
  let cursor = 0;
  while (cursor < text.length) {
    let nextIndex = -1;
    let nextBlock = '';
    for (const block of blocks) {
      const index = text.indexOf(block, cursor);
      if (index >= 0 && (nextIndex < 0 || index < nextIndex)) {
        nextIndex = index;
        nextBlock = block;
      }
    }
    if (nextIndex < 0) {
      output += escapeQuotedTags(text.slice(cursor), ['system-reminder']);
      break;
    }
    output += escapeQuotedTags(text.slice(cursor, nextIndex), ['system-reminder']);
    output += nextBlock;
    cursor = nextIndex + nextBlock.length;
  }
  return output;
}


/** One `<system-reminder>` block with text and no other system-reminder tag inside. */
export function isCompleteSystemReminderBlock(content: string): boolean {
  const opening = '<system-reminder>';
  const closing = '</system-reminder>';
  if (!content.startsWith(opening) || !content.endsWith(closing)) return false;
  const body = content.slice(opening.length, -closing.length);
  return Boolean(body.trim()) && !new RegExp(SYSTEM_REMINDER_TAG, 'iu').test(body);
}
