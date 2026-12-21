/**
 * The reminder tag rule every reminder owner shares, with no other dependency,
 * so any module can use it without an import cycle.
 */

/**
 * Any opening or closing tag of these names, however spaced, also one that
 * ends the text: wrapped in a block, a line break follows it. A complete block
 * holds none inside.
 */
export function reminderTagPattern(names: readonly string[]): string {
  const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|');
  return String.raw`<(\s*\/?\s*(?:${alternatives}))(?=[\s/>]|$)`;
}

/**
 * Text quoted inside a block of the caller's own, with every opening or closing
 * tag of these names made inert the same way as a system-reminder tag;
 * `system-reminder` belongs in the list of any text that reaches the model.
 * The substitution is idempotent: an escaped tag no longer matches.
 */
export function escapeQuotedTags(text: string, names: readonly string[]): string {
  return text.replace(new RegExp(reminderTagPattern(names), 'giu'), '<\\$1');
}
