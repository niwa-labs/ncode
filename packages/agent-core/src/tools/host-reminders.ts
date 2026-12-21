/**
 * Host-private reminder channel on tool results.
 *
 * A tool whose own work also produces a Host-authored reminder (for example
 * directory instructions discovered by a file read) attaches it under
 * `HOST_TOOL_REMINDERS` instead of appending raw `<system-reminder>` markup to
 * `text`/`content`. The marker is an unforgeable in-process symbol, so tool
 * output cannot impersonate it by copying tag text or details keys. Ingress
 * consumes the reminders after escaping untrusted content and wraps them once.
 */

/** Unique key under which a host tool result carries its Host reminders. */
export const HOST_TOOL_REMINDERS: unique symbol = Symbol('mavis.agentTool.hostReminders');

/** One quoted label/text pair rendered inside a host reminder. */
export interface HostToolReminderSection {
  readonly label: string;
  readonly text: string;
}

/**
 * Host-authored reminder content. Ingress owns the final `<system-reminder>`
 * wrapper; the label and text here are untrusted quoted material and must be
 * escaped again if a consumer renders its own block.
 */
export interface HostToolReminder {
  /** Reminder producer family, used for attribution and tests. */
  readonly kind: string;
  /** Short Host-authored instruction preceding the sections. */
  readonly header: string;
  readonly sections: readonly HostToolReminderSection[];
}

/**
 * Attaches reminders to a tool result object under the host-private symbol.
 * A result may combine several Host producers (for example directory
 * instructions plus an empty-file notice), so existing reminders are kept in
 * order before the new ones.
 */
export function attachHostToolReminders<T extends object>(
  target: T,
  reminders: readonly HostToolReminder[],
): T {
  if (reminders.length === 0) return target;
  const existing = readHostToolReminders(target);
  const combined = existing.length === 0 ? reminders : [...existing, ...reminders];
  Object.defineProperty(target, HOST_TOOL_REMINDERS, {
    value: combined,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return target;
}

/** Reads the Host reminders attached to a tool result or hook context. */
export function readHostToolReminders(target: unknown): readonly HostToolReminder[] {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return [];
  const reminders = (target as Record<PropertyKey, unknown>)[HOST_TOOL_REMINDERS];
  return Array.isArray(reminders) ? (reminders as readonly HostToolReminder[]) : [];
}
