export interface SkillPreloadReceiptsLogger {
  info?(fields: Readonly<Record<string, unknown>>, message: string): void;
}

const SKILL_HEADING_PREFIX = '# Skill: ';
const SKILL_TOOL_NAME = 'skill';
const PRELOADED_SKILL_TAG_RE = /<preloaded-skill name="([^"]+)">/gu;

/**
 * Per-session skill preload and load receipt state. Tracks skills loaded via
 * the `skill` tool or `<preloaded-skill>` prompt injection, pending per-turn
 * preload receipts (settled on user-message commit or rolled back on uncommitted
 * turn failure), failed preload attempts, and one-time canonical history restore.
 */
export class SkillPreloadReceipts {
  private readonly loaded = new Map<string, Set<string>>();
  private readonly failedPreloads = new Map<string, Set<string>>();
  private readonly pendingPreloads = new Map<string, Map<string, readonly string[]>>();
  private readonly restored = new Set<string>();

  claimHistoryRestore(sessionId: string): boolean {
    if (this.restored.has(sessionId)) return false;
    this.restored.add(sessionId);
    return true;
  }

  hasLoaded(sessionId: string, skillName: string): boolean {
    return this.loaded.get(sessionId)?.has(skillName) === true;
  }

  markLoaded(sessionId: string, skillName: string): void {
    const existing = this.loaded.get(sessionId);
    if (existing) {
      existing.add(skillName);
    } else {
      this.loaded.set(sessionId, new Set([skillName]));
    }
  }

  loadedSkills(sessionId: string): string[] {
    return [...(this.loaded.get(sessionId) ?? [])];
  }

  clearSkill(sessionId: string, skillName: string): boolean {
    const existing = this.loaded.get(sessionId);
    if (existing?.delete(skillName) !== true) return false;
    if (existing.size === 0) this.loaded.delete(sessionId);
    return true;
  }

  markPreloadFailed(sessionId: string, skillName: string): void {
    const existing = this.failedPreloads.get(sessionId);
    if (existing) {
      existing.add(skillName);
    } else {
      this.failedPreloads.set(sessionId, new Set([skillName]));
    }
  }

  hasPreloadFailed(sessionId: string, skillName: string): boolean {
    return this.failedPreloads.get(sessionId)?.has(skillName) === true;
  }

  recordPreloadReceipts(
    sessionId: string,
    turnId: string,
    skillNames: readonly string[],
  ): void {
    if (skillNames.length === 0) return;
    const byTurn = this.pendingPreloads.get(sessionId);
    if (byTurn) {
      byTurn.set(turnId, [...skillNames]);
    } else {
      this.pendingPreloads.set(sessionId, new Map([[turnId, [...skillNames]]]));
    }
  }

  /**
   * Finalizes pending preload receipts for `(sessionId, turnId)`.
   * When `committed` is `true`, the marks remain in `loaded`.
   * When `committed` is `false`, pending marks are cleared so the next turn retries.
   * Returns the number of cleared skill marks.
   */
  settlePreloadReceipts(sessionId: string, turnId: string, committed: boolean): number {
    const byTurn = this.pendingPreloads.get(sessionId);
    const pending = byTurn?.get(turnId);
    if (!byTurn || !pending) return 0;
    byTurn.delete(turnId);
    if (byTurn.size === 0) this.pendingPreloads.delete(sessionId);
    if (committed) return 0;
    return pending.filter((name) => this.clearSkill(sessionId, name)).length;
  }

  clearSession(sessionId: string): number {
    const count = this.loaded.get(sessionId)?.size ?? 0;
    this.loaded.delete(sessionId);
    this.failedPreloads.delete(sessionId);
    this.pendingPreloads.delete(sessionId);
    this.restored.delete(sessionId);
    return count;
  }

  clear(): void {
    this.loaded.clear();
    this.failedPreloads.clear();
    this.pendingPreloads.clear();
    this.restored.clear();
  }
}

/**
 * Extracts skill names already present in canonical history from either
 * `skill` tool results (`# Skill: <name>`) or preloaded user blocks
 * (`<preloaded-skill name="<name>">`).
 */
export function extractLoadedSkillsFromHistory(messages: readonly unknown[]): Set<string> {
  const found = new Set<string>();
  for (const message of messages) {
    const role = readProperty(message, 'role');
    if (role === 'toolResult') {
      if (readProperty(message, 'toolName') !== SKILL_TOOL_NAME) continue;
      const skillName = extractSkillHeadingName(extractMessageText(readProperty(message, 'content')));
      if (skillName !== undefined) found.add(skillName);
      continue;
    }
    if (role === 'user') {
      const text = extractMessageText(readProperty(message, 'content'));
      for (const match of text.matchAll(PRELOADED_SKILL_TAG_RE)) {
        const rawName = match[1];
        if (rawName !== undefined) found.add(unescapeAttribute(rawName));
      }
    }
  }
  return found;
}

export function restoreSkillPreloadReceiptsFromHistory(
  receipts: SkillPreloadReceipts,
  input: {
    readonly sessionId: string;
    readonly messages: readonly unknown[];
    readonly logger?: SkillPreloadReceiptsLogger;
  },
): number {
  try {
    const historySkills = extractLoadedSkillsFromHistory(input.messages);
    if (historySkills.size === 0 || !receipts.claimHistoryRestore(input.sessionId)) return 0;
    const restored = [...historySkills].filter((name) => !receipts.hasLoaded(input.sessionId, name));
    for (const name of restored) receipts.markLoaded(input.sessionId, name);
    if (restored.length > 0) {
      input.logger?.info?.(
        {
          event: 'managed_skill_receipts_restored',
          session_id: input.sessionId,
          restored: restored.length,
          skills: restored,
        },
        '[local-runtime-v2] managed skill receipts restored',
      );
    }
    return restored.length;
  } catch {
    return 0;
  }
}

export function reconcileSkillPreloadReceiptsAfterHistoryMutation(
  receipts: SkillPreloadReceipts,
  input: {
    readonly sessionId: string;
    readonly messages: readonly unknown[];
    readonly reason: string;
    readonly logger?: SkillPreloadReceiptsLogger;
  },
): number {
  try {
    const loaded = receipts.loadedSkills(input.sessionId);
    if (loaded.length === 0) return 0;
    const retained = extractLoadedSkillsFromHistory(input.messages);
    let cleared = 0;
    for (const skill of loaded) {
      if (!retained.has(skill) && receipts.clearSkill(input.sessionId, skill)) {
        cleared += 1;
      }
    }
    if (cleared > 0) {
      input.logger?.info?.(
        {
          event: 'managed_skill_receipts_cleared',
          session_id: input.sessionId,
          reason: input.reason,
          cleared,
        },
        '[local-runtime-v2] managed skill receipts cleared',
      );
    }
    return cleared;
  } catch {
    return 0;
  }
}

function extractSkillHeadingName(text: string): string | undefined {
  if (!text.startsWith(SKILL_HEADING_PREFIX)) return undefined;
  return text.slice(SKILL_HEADING_PREFIX.length).split('\n', 1)[0]?.trim() || undefined;
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (readProperty(part, 'type') === 'text' ? readProperty(part, 'text') : undefined))
    .filter((text): text is string => typeof text === 'string')
    .join('\n');
}

function readProperty(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}

function unescapeAttribute(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}
