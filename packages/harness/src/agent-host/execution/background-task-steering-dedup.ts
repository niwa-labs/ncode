import type { AgentHostSteeringMessage } from '../runner/contracts.js';

interface ParsedTaskEntry {
  readonly taskId: string;
  readonly fullMatch: string;
  readonly start: number;
  readonly end: number;
}

function isBackgroundTaskDelivery(message: AgentHostSteeringMessage): boolean {
  if (message.producerId === 'background-task-delivery') return true;
  const origin = message.message.origin;
  return origin !== undefined && origin.kind === 'background-task-terminal';
}

function parseTagTaskId(openTag: string): string | undefined {
  const match = openTag.match(/\btask_id="([^"]+)"/);
  return match?.[1] || undefined;
}

function parseTaskEntries(text: string): ParsedTaskEntry[] {
  const entries: ParsedTaskEntry[] = [];
  const reportRe = /<task-report\b[^>]*>[\s\S]*?<\/task-report>/g;
  for (const match of text.matchAll(reportRe)) {
    const start = match.index ?? 0;
    const fullMatch = match[0];
    const openEnd = fullMatch.indexOf('>');
    const openTag = openEnd >= 0 ? fullMatch.slice(0, openEnd + 1) : fullMatch;
    const taskId =
      parseTagTaskId(openTag) ??
      fullMatch.match(/<task_id>([^<]+)<\/task_id>/)?.[1]?.trim() ??
      fullMatch.match(/task_id["']?\s*[:=]\s*["']([^"']+)["']/)?.[1];
    if (taskId) {
      entries.push({ taskId, fullMatch, start, end: start + fullMatch.length });
    }
  }
  if (entries.length > 0) return entries;

  const taskRe = /<task\b[^>]*\/>|<task\b[^>]*>[\s\S]*?<\/task>/g;
  for (const match of text.matchAll(taskRe)) {
    const start = match.index ?? 0;
    const fullMatch = match[0];
    const openEnd = fullMatch.indexOf('>');
    const openTag = openEnd >= 0 ? fullMatch.slice(0, openEnd + 1) : fullMatch;
    const taskId = parseTagTaskId(openTag);
    if (taskId) {
      entries.push({ taskId, fullMatch, start, end: start + fullMatch.length });
    }
  }
  return entries;
}

function removeRanges(text: string, removed: readonly ParsedTaskEntry[]): string {
  if (removed.length === 0) return text;
  let result = '';
  let cursor = 0;
  for (const entry of removed) {
    let start = entry.start;
    let end = entry.end;
    while (start > cursor && (text[start - 1] === ' ' || text[start - 1] === '\t')) {
      start -= 1;
    }
    if (text[end] === '\r' && text[end + 1] === '\n') end += 2;
    else if (text[end] === '\n') end += 1;
    result += text.slice(cursor, start);
    cursor = end;
  }
  result += text.slice(cursor);
  return result;
}

function filterOrigin(
  origin: AgentHostSteeringMessage['message']['origin'],
  seenTaskIds: ReadonlySet<string>,
): AgentHostSteeringMessage['message']['origin'] {
  if (!origin || origin.kind !== 'background-task-terminal') return origin;
  const remainingIds = origin.taskIds.filter((id) => !seenTaskIds.has(id));
  return { ...origin, taskIds: remainingIds };
}

function filterProvenance(
  provenance: AgentHostSteeringMessage['provenance'],
  seenTaskIds: ReadonlySet<string>,
): AgentHostSteeringMessage['provenance'] {
  const sourceContext = provenance.sourceContext;
  if (!sourceContext || typeof sourceContext !== 'object') return provenance;
  const origin = (sourceContext as { readonly origin?: unknown }).origin;
  if (!origin || typeof origin !== 'object') return provenance;
  const originRecord = origin as {
    readonly taskIds?: readonly string[];
    readonly tasks?: readonly { readonly taskId?: string; readonly task_id?: string }[];
  };
  const nextOrigin: Record<string, unknown> = { ...(origin as Record<string, unknown>) };
  let changed = false;
  if (Array.isArray(originRecord.taskIds)) {
    const filtered = originRecord.taskIds.filter((id) => !seenTaskIds.has(id));
    if (filtered.length !== originRecord.taskIds.length) {
      nextOrigin.taskIds = filtered;
      changed = true;
    }
  }
  if (Array.isArray(originRecord.tasks)) {
    const filtered = originRecord.tasks.filter((task) => {
      const id = task?.taskId ?? task?.task_id;
      return typeof id !== 'string' || !seenTaskIds.has(id);
    });
    if (filtered.length !== originRecord.tasks.length) {
      nextOrigin.tasks = filtered;
      changed = true;
    }
  }
  if (!changed) return provenance;
  return {
    ...provenance,
    sourceContext: {
      ...(sourceContext as Record<string, unknown>),
      origin: nextOrigin,
    },
  };
}

/**
 * Strips or drops already-seen background task completion items from an
 * in-flight delivery steering message. Returns `undefined` when every task
 * in the message has already been seen in context during this turn.
 */
export function reconcileBackgroundTaskSteering(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly message: AgentHostSteeringMessage;
  readonly seenTaskIds: ReadonlySet<string>;
}): AgentHostSteeringMessage | undefined {
  const { message, seenTaskIds } = input;
  if (seenTaskIds.size === 0 || !isBackgroundTaskDelivery(message)) {
    return message;
  }
  const entries = parseTaskEntries(message.message.text);
  if (entries.length === 0) {
    const origin = message.message.origin;
    if (
      origin?.kind === 'background-task-terminal' &&
      origin.taskIds.length > 0 &&
      origin.taskIds.every((id) => seenTaskIds.has(id))
    ) {
      return undefined;
    }
    return message;
  }
  const removed = entries.filter((entry) => seenTaskIds.has(entry.taskId));
  if (removed.length === 0) return message;
  if (removed.length === entries.length) return undefined;
  return {
    ...message,
    message: {
      ...message.message,
      text: removeRanges(message.message.text, removed),
      origin: filterOrigin(message.message.origin, seenTaskIds),
    },
    provenance: filterProvenance(message.provenance, seenTaskIds),
  };
}
