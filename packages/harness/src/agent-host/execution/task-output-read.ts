const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'canceled',
  'lost',
]);

export function successfulTaskOutputReadTaskId(input: {
  readonly toolName: string;
  readonly isError?: boolean;
  readonly args?: unknown;
  readonly details?: unknown;
}): string | undefined {
  if (input.toolName !== 'task_output' || input.isError === true) return undefined;
  const details = readRecord(input.details);
  if (isFailedRead(details)) return undefined;
  const args = readRecord(input.args);
  return nonEmptyString(args.task_id) ?? nonEmptyString(details.task_id);
}

function isFailedRead(details: Readonly<Record<string, unknown>>): boolean {
  return (
    details.is_error === true ||
    details.cancelled === true ||
    details.status === 'cancelled' ||
    ['failed', 'cancel', 'cancelled', 'canceled'].includes(String(details.decision))
  );
}

function isTerminalStatus(status: unknown): boolean {
  return typeof status === 'string' && TERMINAL_TASK_STATUSES.has(status);
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** Incremental reads while running must not suppress a later terminal notification. */
export function successfulTerminalTaskOutputReadTaskId(
  input: Parameters<typeof successfulTaskOutputReadTaskId>[0],
): string | undefined {
  const status = readRecord(input.details).status;
  return isTerminalStatus(status) ? successfulTaskOutputReadTaskId(input) : undefined;
}

/**
 * Strips the `<task_output ...>` XML envelope and leading metadata lines so
 * the raw output body can be checked for visibility inside a parent `run_code`
 * return value.
 */
export function stripTaskOutputXmlWrapper(contentText: string): string {
  let text = contentText;
  const openMatch = text.match(/^<task_output\b[^>]*>\r?\n/);
  if (!openMatch) {
    return text.trim() === '(no output yet)' ? '' : text;
  }
  text = text.slice(openMatch[0].length);
  text = text.replace(/\r?\n<\/task_output>\s*$/, '');
  for (;;) {
    const metaMatch = text.match(
      /^<(?:task_output_cursor|task_output_hint|bash_status)\b[^\n]*\r?\n/,
    );
    if (!metaMatch) break;
    text = text.slice(metaMatch[0].length);
  }
  return text === '(no output yet)' ? '' : text;
}

export function outerOutputShowsBody(visibleOuterText: string, body: string): boolean {
  if (body === '') return true;
  if (visibleOuterText.includes(body)) return true;
  const jsonEscaped = JSON.stringify(body).slice(1, -1);
  return visibleOuterText.includes(jsonEscaped);
}

export interface ContextTaskReadCallInput {
  readonly toolCallId?: string;
  readonly parentToolCallId?: string;
  readonly toolName: string;
  readonly isError?: boolean;
  readonly contentReplaced?: boolean;
  readonly args?: unknown;
  readonly details?: unknown;
  readonly contentText?: string;
}

export interface ExtractedContextTaskRead {
  readonly delivered: readonly string[];
  readonly notified: readonly string[];
  readonly outputText?: string;
}

export function extractContextTaskRead(
  input: ContextTaskReadCallInput,
): ExtractedContextTaskRead {
  if (
    input.toolName !== 'task_output' ||
    input.isError === true ||
    input.contentReplaced === true
  ) {
    return { delivered: [], notified: [] };
  }
  const details = readRecord(input.details);
  if (isFailedRead(details)) {
    return { delivered: [], notified: [] };
  }
  if (Array.isArray(details.tasks)) {
    const notified: string[] = [];
    for (const item of details.tasks) {
      const record = readRecord(item);
      if (!isTerminalStatus(record.status)) continue;
      const taskId = nonEmptyString(record.task_id);
      if (taskId) notified.push(taskId);
    }
    return { delivered: [], notified: [...new Set(notified)] };
  }
  if (!isTerminalStatus(details.status)) {
    return { delivered: [], notified: [] };
  }
  const args = readRecord(input.args);
  const taskId = nonEmptyString(args.task_id) ?? nonEmptyString(details.task_id);
  if (!taskId) {
    return { delivered: [], notified: [] };
  }
  if (details.truncated === true) {
    return { delivered: [], notified: [taskId] };
  }
  return {
    delivered: [taskId],
    notified: [],
    outputText: stripTaskOutputXmlWrapper(input.contentText ?? ''),
  };
}

interface PendingOuterTaskRead {
  readonly delivered: Set<string>;
  readonly notified: Set<string>;
}

interface BufferedChildTaskReads {
  readonly delivered: Set<string>;
  readonly notified: Set<string>;
  readonly bodies: Map<string, string[]>;
}

export interface ContextTaskReadsTracker {
  recordCall(input: ContextTaskReadCallInput): void;
  finalizeOuterCall(input: {
    readonly toolCallId: string;
    readonly succeededUnreplaced: boolean;
    readonly returnTruncated: boolean;
    readonly visibleOuterText: string;
  }): void;
  onHistoryCommitted(
    messages: readonly {
      readonly role?: string;
      readonly toolCallId?: string;
      readonly isError?: boolean;
    }[],
  ): void;
  seenTaskIds(): ReadonlySet<string>;
  deliveredTaskIds(): ReadonlySet<string>;
  reset(): void;
}

export function createContextTaskReadsTracker(): ContextTaskReadsTracker {
  const pendingOuter = new Map<string, PendingOuterTaskRead>();
  const childBuffers = new Map<string, BufferedChildTaskReads>();
  const committedDelivered = new Set<string>();
  const committedNotified = new Set<string>();

  const ensurePendingOuter = (toolCallId: string): PendingOuterTaskRead => {
    let entry = pendingOuter.get(toolCallId);
    if (!entry) {
      entry = { delivered: new Set(), notified: new Set() };
      pendingOuter.set(toolCallId, entry);
    }
    return entry;
  };

  return {
    recordCall(input) {
      const extracted = extractContextTaskRead(input);
      if (extracted.delivered.length === 0 && extracted.notified.length === 0) return;
      if (input.parentToolCallId) {
        let buffer = childBuffers.get(input.parentToolCallId);
        if (!buffer) {
          buffer = { delivered: new Set(), notified: new Set(), bodies: new Map() };
          childBuffers.set(input.parentToolCallId, buffer);
        }
        for (const taskId of extracted.notified) buffer.notified.add(taskId);
        for (const taskId of extracted.delivered) {
          buffer.delivered.add(taskId);
          if (extracted.outputText !== undefined) {
            const list = buffer.bodies.get(taskId) ?? [];
            list.push(extracted.outputText);
            buffer.bodies.set(taskId, list);
          }
        }
        return;
      }
      if (!input.toolCallId) return;
      const entry = ensurePendingOuter(input.toolCallId);
      for (const taskId of extracted.delivered) entry.delivered.add(taskId);
      for (const taskId of extracted.notified) entry.notified.add(taskId);
    },

    finalizeOuterCall(input) {
      const buffer = childBuffers.get(input.toolCallId);
      if (!buffer) return;
      childBuffers.delete(input.toolCallId);
      if (!input.succeededUnreplaced) return;
      const entry = ensurePendingOuter(input.toolCallId);
      for (const taskId of buffer.notified) entry.notified.add(taskId);
      for (const taskId of buffer.delivered) {
        const bodies = buffer.bodies.get(taskId) ?? [];
        const visible =
          !input.returnTruncated &&
          bodies.some((body) => outerOutputShowsBody(input.visibleOuterText, body));
        if (visible) {
          entry.delivered.add(taskId);
        } else {
          entry.notified.add(taskId);
        }
      }
    },

    onHistoryCommitted(messages) {
      for (const message of messages) {
        if (message.role !== 'toolResult' || !message.toolCallId) continue;
        const entry = pendingOuter.get(message.toolCallId);
        if (!entry) continue;
        pendingOuter.delete(message.toolCallId);
        if (message.isError === true) continue;
        for (const taskId of entry.delivered) committedDelivered.add(taskId);
        for (const taskId of entry.notified) committedNotified.add(taskId);
      }
    },

    seenTaskIds() {
      return new Set([...committedDelivered, ...committedNotified]);
    },

    deliveredTaskIds() {
      return new Set(committedDelivered);
    },

    reset() {
      pendingOuter.clear();
      childBuffers.clear();
      committedDelivered.clear();
      committedNotified.clear();
    },
  };
}

export function extractContentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join('');
}
