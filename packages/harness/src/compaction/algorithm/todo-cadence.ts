import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { todoSnapshotKey } from '@mavis/system-reminder';
import { readPtcExecutionDetails } from '@mavis/agent-core/tools';

import {
  normalizeTodoItems,
  readCompactionCompatibility,
  TODO_CADENCE_INTERVAL,
  type CompactionTodoCadence,
  type CompactionTodoItem,
} from '../compat.js';
import { readContextDomainState } from './domain-state.js';
import { advanceAssistantIterationCadence } from './assistant-iteration-cadence.js';
import { isGenuineUserInput } from './genuine-user-query.js';

/** Version 1 marker type, kept for released histories. */
export const TODO_CADENCE_REMINDER_CUSTOM_TYPE_V1 = 'todo_cadence_reminder';
/** Version 2 marker type; see canonical-history-validation for why it is new. */
export const TODO_REMINDER_CUSTOM_TYPE = 'todo_reminder';
export const TODO_CADENCE_REMINDER_CUSTOM_TYPE = TODO_REMINDER_CUSTOM_TYPE;

export interface TodoHistoryProjection {
  readonly todoState?: readonly CompactionTodoItem[];
  readonly todoCadence?: CompactionTodoCadence;
  /**
   * User messages since the last successful TodoWrite, counting only text the
   * user wrote: Goal continuations, session send, scheduled runs and
   * background notices are not ones. A checkpoint carries the count it was
   * written with, so a compacted history keeps counting from there.
   */
  readonly userMessagesSinceTodoWrite?: number;
  /** Scheduling state follows the todo snapshot across compression/replay. */
  readonly reminderSinceTodoWrite: boolean;
}

/** Rebuilds Todo reminder state from the durable transcript. */
export function projectTodoHistory(messages: readonly AgentMessage[]): TodoHistoryProjection {
  const inherited = readCompactionCompatibility(messages[0]);
  const checkpoint = readContextDomainState(messages[0])?.todo;
  let todoState = checkpoint?.todoState ?? inherited?.todoState;
  let todoCadence: CompactionTodoCadence = checkpoint?.todoCadence ?? inherited?.todoCadence ?? {
    assistantIterationsSinceTodoWrite: TODO_CADENCE_INTERVAL,
    assistantIterationsSinceReminder: TODO_CADENCE_INTERVAL,
  };
  let userMessagesSinceTodoWrite =
    checkpoint?.userMessagesSinceTodoWrite ?? inherited?.todoUserMessagesSinceWrite ?? 0;
  let reminderSinceTodoWrite = checkpoint?.reminderSinceTodoWrite ?? false;
  const toolNames = new Map<string, string>();

  messages.forEach((message) => {
    if (isGenuineUserInput(message)) userMessagesSinceTodoWrite += 1;
    if (message.role === 'assistant') {
      todoCadence = {
        assistantIterationsSinceTodoWrite: advanceAssistantIterationCadence(
          todoCadence.assistantIterationsSinceTodoWrite,
        ),
        assistantIterationsSinceReminder: advanceAssistantIterationCadence(
          todoCadence.assistantIterationsSinceReminder,
        ),
      };
      recordToolNames(message, toolNames);
    }

    const next = readSuccessfulTodo(message, toolNames);
    // M3.1 dupe wave: a write whose snapshot is identical to the current
    // state (shared comparator) is a no-op — it must not reset the cadence
    // counters or re-arm the reminder gate. The comparison is redone here
    // instead of trusting `details.unchanged`: records written before the
    // fix do not carry the flag.
    if (next !== undefined && todoSnapshotKey(todoState) !== todoSnapshotKey(next)) {
      todoState = next;
      todoCadence = { ...todoCadence, assistantIterationsSinceTodoWrite: 0 };
      userMessagesSinceTodoWrite = 0;
      reminderSinceTodoWrite = false;
    }
    if (isTodoCadenceReminder(message)) {
      todoCadence = { ...todoCadence, assistantIterationsSinceReminder: 0 };
      reminderSinceTodoWrite = true;
    }
  });

  return todoState === undefined
    ? { reminderSinceTodoWrite }
    : { todoState, todoCadence, userMessagesSinceTodoWrite, reminderSinceTodoWrite };
}

function isTodoCadenceReminder(message: AgentMessage): boolean {
  const details = Reflect.get(message, 'details');
  if (
    message.role !== 'custom' ||
    Reflect.get(message, 'display') !== false ||
    details === null ||
    typeof details !== 'object' ||
    !Array.isArray(Reflect.get(details, 'todos'))
  ) {
    return false;
  }
  const customType = Reflect.get(message, 'customType');
  const version = Reflect.get(details, 'version');
  return (
    (customType === TODO_CADENCE_REMINDER_CUSTOM_TYPE_V1 && version === 1) ||
    (customType === TODO_REMINDER_CUSTOM_TYPE && version === 2)
  );
}

function recordToolNames(message: AgentMessage, toolNames: Map<string, string>): void {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return;
  message.content.forEach((block) => {
    if (!block || block.type !== 'toolCall') return;
    if (block.id.trim() && block.name.trim()) toolNames.set(block.id, block.name.toLowerCase());
  });
}

function readSuccessfulTodo(
  message: AgentMessage,
  toolNames: ReadonlyMap<string, string>,
): readonly CompactionTodoItem[] | undefined {
  if (message.role !== 'toolResult') return undefined;
  const toolName = message.toolName?.toLowerCase() ?? toolNames.get(message.toolCallId);
  const details = Reflect.get(message, 'details');
  if (!details || typeof details !== 'object') return undefined;

  if (toolName === 'todowrite') {
    if (message.isError) return undefined;
    if (
      Reflect.get(details, 'cancelled') === true ||
      Reflect.get(details, 'status') === 'cancelled'
    ) {
      return undefined;
    }
    return normalizeTodoItems(Reflect.get(details, 'todos'));
  }

  // PTC keeps TodoWrite inside run_code/codemode, so its snapshot exists as a
  // successful child call on the host-written envelope (`details.calls` or `details.ptc`).
  if (toolName === 'run_code' || toolName === 'codemode') {
    return readNestedSuccessfulTodo(details) ?? readRunCodeTodo(message);
  }

  return undefined;
}

function readNestedSuccessfulTodo(details: object): readonly CompactionTodoItem[] | undefined {
  // ncode codemode-host format: `details.calls`
  const calls = Reflect.get(details, 'calls');
  if (Array.isArray(calls)) {
    for (let index = calls.length - 1; index >= 0; index -= 1) {
      const call = calls[index];
      if (!call || typeof call !== 'object') continue;
      const name = Reflect.get(call, 'name');
      if (typeof name !== 'string' || name.toLowerCase() !== 'todowrite') continue;
      if (Reflect.get(call, 'status') !== 'ok') continue;
      const todos =
        Reflect.get(call, 'todos') ??
        readNestedDetailsTodos(Reflect.get(call, 'details'));
      const normalized = normalizeTodoItems(todos);
      if (normalized !== undefined) return normalized;
    }
  }

  // Upstream PTC format: `details.ptc.child_calls`
  const ptc = Reflect.get(details, 'ptc');
  if (ptc && typeof ptc === 'object') {
    const childCalls = Reflect.get(ptc, 'child_calls');
    if (Array.isArray(childCalls)) {
      for (let index = childCalls.length - 1; index >= 0; index -= 1) {
        const call = childCalls[index];
        if (!call || typeof call !== 'object') continue;
        const name = Reflect.get(call, 'name');
        if (typeof name !== 'string' || name.toLowerCase() !== 'todowrite') continue;
        if (
          Reflect.get(call, 'status') !== 'completed' ||
          Reflect.get(call, 'is_error') === true ||
          Reflect.get(call, 'outcome_unknown') === true
        ) {
          continue;
        }
        const input = Reflect.get(call, 'input');
        const todos =
          (input && typeof input === 'object' ? Reflect.get(input, 'todos') : undefined) ??
          readNestedDetailsTodos(Reflect.get(call, 'details'));
        const normalized = normalizeTodoItems(todos);
        if (normalized !== undefined) return normalized;
      }
    }
  }

  return undefined;
}

function readNestedDetailsTodos(value: unknown): unknown {
  if (!value || typeof value !== 'object') return undefined;
  if (
    Reflect.get(value, 'cancelled') === true ||
    Reflect.get(value, 'status') === 'cancelled'
  ) {
    return undefined;
  }
  return Reflect.get(value, 'todos');
}

/**
 * The Todo snapshot a run_code program left behind: the last successful
 * todowrite child call of that result, in call order. Only completed calls
 * count, because a failed, denied or outcome-unknown child may never have
 * written its list. Records written before the host kept child arguments
 * carry `input: {}`, which yields nothing instead of failing.
 */
function readRunCodeTodo(message: AgentMessage): readonly CompactionTodoItem[] | undefined {
  const childCalls = readPtcExecutionDetails(message)?.child_calls;
  if (!childCalls) return undefined;
  let todoState: readonly CompactionTodoItem[] | undefined;
  for (const call of childCalls) {
    if (call.tool_name !== 'todowrite') continue;
    if (call.status !== 'completed' || call.is_error === true || call.outcome_unknown === true) {
      continue;
    }
    const todos = normalizeTodoItems(call.input === undefined ? undefined : call.input.todos);
    if (todos) todoState = todos;
  }
  return todoState;
}
