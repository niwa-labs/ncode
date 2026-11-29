import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type {
  PiBeforeLlmCallAppendMessage,
  PiBeforeLlmCallHook,
  PiBeforeLlmCallHookDecision,
  PiTurnRunnerLogger,
} from '@mavis/agent-core/pi-turn-runner';
import type { ExecutionBudgetReminderAdmission } from '../execution/contracts.js';

export const EXECUTION_BUDGET_REMINDER_CUSTOM_TYPE = 'execution_budget_reminder';
export const NO_EXECUTION_LIMIT_TEXT =
  '<system-reminder>No execution time limit applies to this turn. Earlier execution time limits applied only to their own turns.</system-reminder>';

/** Remaining-budget fractions that each emit one reminder when first crossed. */
const BUDGET_FRACTION_THRESHOLDS = [0.5, 0.25, 0.1] as const;
/** Inside this window every coarse 10-second step emits a reminder. */
const FINAL_WINDOW_MS = 120_000;
const FINAL_WINDOW_LEVEL = BUDGET_FRACTION_THRESHOLDS.length + 1;

interface ExecutionBudgetReminderDetails {
  readonly deadlineAtMs: number | null;
  readonly level: number;
}

interface ParsedBudgetReminder {
  readonly content: string;
  readonly details: ExecutionBudgetReminderDetails;
}

/**
 * Durable hidden execution-budget reminder; the caller's existing cancellation
 * timer remains authoritative. Emitting as a hidden durable `custom` message
 * keeps prefix caching intact across steps instead of rewriting the tail of
 * every request, and deduplicates against canonical history (surviving retries
 * and cross-turn transitions).
 *
 * When `executionDeadlineAtMs` is undefined, still returns a clearing hook so
 * an unlimited turn following a timed turn appends a one-time clearing marker
 * (`deadlineAtMs: null, level: 0`) and remains a no-op thereafter.
 */
export function createExecutionBudgetReminder(
  executionDeadlineAtMs: number | undefined,
  nowMs: () => number = Date.now,
  canAppend?: ExecutionBudgetReminderAdmission,
  logger?: Pick<PiTurnRunnerLogger, 'info'>,
): PiBeforeLlmCallHook | undefined {
  if (!canAppend) return undefined;
  if (executionDeadlineAtMs === undefined) {
    return createUnlimitedClearingHook(nowMs, canAppend);
  }
  const totalMs = Math.max(0, executionDeadlineAtMs - nowMs());
  return (input) => {
    try {
      if (input.signal?.aborted) return undefined;
      const now = nowMs();
      const remainingMs = executionDeadlineAtMs - now;
      if (remainingMs <= 0) return undefined;
      const level = budgetLevel(remainingMs, totalMs);
      const prior = findReminderForDeadline(input.canonicalMessages, executionDeadlineAtMs);
      const replacesEarlier =
        prior === undefined && hasOtherDeadline(input.canonicalMessages, executionDeadlineAtMs);
      const text = formatBudgetReminder(remainingMs, totalMs, prior === undefined, replacesEarlier);
      if (prior !== undefined && !shouldEmitAfterPrior(prior, level, text)) return undefined;
      const marker = createBudgetMarker(
        text,
        { deadlineAtMs: executionDeadlineAtMs, level },
        now,
      );
      if (!canAppend(input, marker)) return undefined;
      try {
        logger?.info?.(
          {
            session_id: input.sessionId,
            turn_id: input.turnId,
            sampled_at_ms: now,
            remaining_ms: remainingMs,
            total_ms: totalMs,
            budget_level: level,
          },
          'execution budget context sampled',
        );
      } catch {
        // Diagnostics must not affect the request context.
      }
      return appendBudgetDecision(marker);
    } catch {
      return undefined;
    }
  };
}

function createUnlimitedClearingHook(
  nowMs: () => number,
  canAppend: ExecutionBudgetReminderAdmission,
): PiBeforeLlmCallHook {
  return (input) => {
    try {
      if (input.signal?.aborted) return undefined;
      const last = findLastBudgetReminder(input.canonicalMessages);
      if (last === undefined || last.details.deadlineAtMs === null) return undefined;
      const marker = createBudgetMarker(
        NO_EXECUTION_LIMIT_TEXT,
        { deadlineAtMs: null, level: 0 },
        nowMs(),
      );
      return canAppend(input, marker) ? appendBudgetDecision(marker) : undefined;
    } catch {
      return undefined;
    }
  };
}

function createBudgetMarker(
  content: string,
  details: ExecutionBudgetReminderDetails,
  timestamp: number,
): PiBeforeLlmCallAppendMessage {
  return {
    role: 'custom',
    customType: EXECUTION_BUDGET_REMINDER_CUSTOM_TYPE,
    content,
    display: false,
    details,
    timestamp,
  };
}

function appendBudgetDecision(message: PiBeforeLlmCallAppendMessage): PiBeforeLlmCallHookDecision {
  return {
    type: 'appendMessage',
    reason: EXECUTION_BUDGET_REMINDER_CUSTOM_TYPE,
    message,
  };
}

function shouldEmitAfterPrior(
  prior: { readonly level: number; readonly content: string },
  level: number,
  text: string,
): boolean {
  return level === FINAL_WINDOW_LEVEL ? text !== prior.content : level > prior.level;
}

function findReminderForDeadline(
  messages: readonly AgentMessage[],
  deadlineAtMs: number,
): { readonly level: number; readonly content: string } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const parsed = parseBudgetReminder(messages[index]);
    if (parsed?.details.deadlineAtMs === deadlineAtMs) {
      return { level: parsed.details.level, content: parsed.content };
    }
  }
  return undefined;
}

function hasOtherDeadline(messages: readonly AgentMessage[], deadlineAtMs: number): boolean {
  const lastDeadline = findLastBudgetReminder(messages)?.details.deadlineAtMs;
  return typeof lastDeadline === 'number' && lastDeadline !== deadlineAtMs;
}

function findLastBudgetReminder(messages: readonly AgentMessage[]): ParsedBudgetReminder | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const parsed = parseBudgetReminder(messages[index]);
    if (parsed) return parsed;
  }
  return undefined;
}

function parseBudgetReminder(message: AgentMessage | undefined): ParsedBudgetReminder | undefined {
  if (
    message?.role !== 'custom' ||
    message.customType !== EXECUTION_BUDGET_REMINDER_CUSTOM_TYPE ||
    typeof message.content !== 'string'
  ) {
    return undefined;
  }
  const details = message.details;
  if (typeof details !== 'object' || details === null) return undefined;
  const deadlineAtMs = Reflect.get(details, 'deadlineAtMs');
  const level = Reflect.get(details, 'level');
  if ((typeof deadlineAtMs === 'number' || deadlineAtMs === null) && typeof level === 'number') {
    return {
      content: message.content,
      details: { deadlineAtMs, level },
    };
  }
  return undefined;
}

/** 0 = above 50%; 1..3 = crossed 50/25/10%; FINAL_WINDOW_LEVEL = final two minutes. */
function budgetLevel(remainingMs: number, totalMs: number): number {
  if (remainingMs <= FINAL_WINDOW_MS) return FINAL_WINDOW_LEVEL;
  let level = 0;
  BUDGET_FRACTION_THRESHOLDS.forEach((fraction, index) => {
    if (remainingMs <= totalMs * fraction) level = index + 1;
  });
  return level;
}

function formatRemaining(remainingMs: number): string {
  if (remainingMs > FINAL_WINDOW_MS) return `about ${Math.floor(remainingMs / 60_000)} minutes`;
  if (remainingMs >= 10_000) return `about ${Math.floor(remainingMs / 10_000) * 10} seconds`;
  return 'under 10 seconds';
}

function formatBudgetReminder(
  remainingMs: number,
  totalMs: number,
  first: boolean,
  replacesEarlier: boolean,
): string {
  const remaining = formatRemaining(remainingMs);
  const total =
    totalMs > FINAL_WINDOW_MS
      ? `${Math.round(totalMs / 60_000)} minutes`
      : `${Math.max(10, Math.round(totalMs / 10_000) * 10)} seconds`;
  const scope = first ? ' Model generation, tools, and waiting all count against it.' : '';
  const replacement = replacesEarlier ? ' This replaces any earlier execution time limit.' : '';
  return `<system-reminder>Execution time remaining for this turn: ${remaining} of ${total} total.${scope}${replacement}</system-reminder>`;
}
