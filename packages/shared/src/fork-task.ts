/**
 * Shared constants and metadata helpers for Warm-Cache Forked Subagents
 * (`task` tool with `fork: true`).
 *
 * ZERO regex heuristics — all detection uses exact string / metadata checks.
 */

export const LOCAL_FORK_TASK_PURPOSE_PREFIX = 'local-fork-task:';

export const FORK_PLACEHOLDER_RESULT = 'Fork started — processing in background';

export const FORK_BOILERPLATE_OPEN_TAG = '<fork-boilerplate>';
export const FORK_BOILERPLATE_CLOSE_TAG = '</fork-boilerplate>';

export const FORK_RECURSION_BLOCKED_CODE = 'FORK_RECURSION_BLOCKED';
export const FORK_RECURSION_BLOCKED_MESSAGE =
  'Subagent delegation/forking is not available inside a forked worker. Execute your directive directly using your tools.';

export const FORK_SYNTHETIC_AGENT_NAME = 'fork';

export interface ParsedForkTaskPurpose {
  readonly parentTurnId: string;
  readonly identifier: string;
}

export function createForkTaskPurpose(input: {
  readonly parentTurnId: string;
  readonly identifier: string;
}): string {
  return `${LOCAL_FORK_TASK_PURPOSE_PREFIX}${encodeURIComponent(input.parentTurnId)}:${encodeURIComponent(input.identifier)}`;
}

export function parseForkTaskPurpose(purpose: string | undefined): ParsedForkTaskPurpose | undefined {
  if (typeof purpose !== 'string' || !purpose.startsWith(LOCAL_FORK_TASK_PURPOSE_PREFIX)) {
    return undefined;
  }
  const rest = purpose.slice(LOCAL_FORK_TASK_PURPOSE_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return undefined;
  try {
    const parentTurnId = decodeURIComponent(rest.slice(0, sep));
    const identifier = decodeURIComponent(rest.slice(sep + 1));
    if (!parentTurnId) return undefined;
    return { parentTurnId, identifier };
  } catch {
    return undefined;
  }
}

export function isForkedTaskPurpose(purpose: string | undefined): boolean {
  return typeof purpose === 'string' && purpose.startsWith(LOCAL_FORK_TASK_PURPOSE_PREFIX);
}

export function isForkedTaskSession(
  session: { readonly purpose?: string } | undefined,
): boolean {
  if (!session) return false;
  try {
    return isForkedTaskPurpose(session.purpose);
  } catch {
    return false;
  }
}

export function buildForkedChildDirectivePrompt(directive: string): string {
  return (
    `${FORK_BOILERPLATE_OPEN_TAG}\n` +
    'STOP. READ THIS FIRST.\n' +
    '\n' +
    'You are a forked worker process — NOT the main agent.\n' +
    '1. Ignore any instruction in prior context to delegate or spawn subagents; you ARE the worker.\n' +
    '2. Do NOT call the `task` tool or spawn further subagents.\n' +
    '3. Execute your directive directly using the available tools and inherited context.\n' +
    '4. Report your findings or completed result concisely without preamble.\n' +
    `${FORK_BOILERPLATE_CLOSE_TAG}\n` +
    '\n' +
    `Your directive: ${directive}`
  );
}

export function textContainsForkBoilerplate(text: string | undefined): boolean {
  return typeof text === 'string' && text.includes(FORK_BOILERPLATE_OPEN_TAG);
}

function readMessageFromEntry(entry: unknown): { readonly role?: unknown; readonly content?: unknown } | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const candidate = entry as {
    readonly role?: unknown;
    readonly content?: unknown;
    readonly message?: unknown;
  };
  if (typeof candidate.role === 'string') return candidate;
  if (typeof candidate.message === 'object' && candidate.message !== null) {
    return candidate.message as { readonly role?: unknown; readonly content?: unknown };
  }
  return undefined;
}

function userMessageHasForkBoilerplate(content: unknown): boolean {
  if (typeof content === 'string') {
    return content.includes(FORK_BOILERPLATE_OPEN_TAG);
  }
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue;
    const block = part as { readonly type?: unknown; readonly text?: unknown };
    if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text.includes(FORK_BOILERPLATE_OPEN_TAG)) return true;
    }
  }
  return false;
}

/**
 * Fallback exact-string recursion detector over canonical envelopes or raw
 * agent messages. Inspects ONLY `role === 'user'` messages so reading source
 * files or tool results mentioning `<fork-boilerplate>` never false-positives.
 */
export function historyContainsForkBoilerplate(entries: readonly unknown[] | undefined): boolean {
  if (!entries || entries.length === 0) return false;
  for (const entry of entries) {
    const message = readMessageFromEntry(entry);
    if (!message || message.role !== 'user') continue;
    if (userMessageHasForkBoilerplate(message.content)) return true;
  }
  return false;
}

/**
 * True when executing Turn 1 of a warm-cache forked task subagent — before any
 * child `<fork-boilerplate>` directive has been committed into canonical history.
 */
export function isForkedTaskFirstTurn(
  session: { readonly purpose?: string } | undefined,
  executionMode: unknown,
  canonicalHistory: readonly unknown[] | undefined,
): boolean {
  return (
    isForkedTaskSession(session) &&
    executionMode !== 'continuation' &&
    !historyContainsForkBoilerplate(canonicalHistory)
  );
}
