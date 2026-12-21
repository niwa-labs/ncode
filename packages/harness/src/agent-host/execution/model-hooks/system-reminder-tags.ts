/**
 * The system-reminder tag rule every reminder owner shares; the escaping rule
 * lives in `@mavis/system-reminder` so producer and ingress tools share one
 * implementation without an import cycle.
 */

import { escapeQuotedTags } from '@mavis/system-reminder';

export { escapeQuotedTags };

/**
 * Any opening or closing system-reminder tag, however spaced, also one that ends the text: wrapped
 * in a block, a line break follows it. A complete block holds none inside.
 */
function tagPattern(names: readonly string[]): string {
  const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|');
  return String.raw`<(\s*\/?\s*(?:${alternatives}))(?=[\s/>]|$)`;
}

const SYSTEM_REMINDER_TAG = tagPattern(['system-reminder']);


/** One `<system-reminder>` block with text and no other system-reminder tag inside. */
export function isCompleteSystemReminderBlock(content: string): boolean {
  const opening = '<system-reminder>';
  const closing = '</system-reminder>';
  if (!content.startsWith(opening) || !content.endsWith(closing)) return false;
  const body = content.slice(opening.length, -closing.length);
  return Boolean(body.trim()) && !new RegExp(SYSTEM_REMINDER_TAG, 'iu').test(body);
}
