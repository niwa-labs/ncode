/**
 * В1 (opus-decisions-20261101) — the host half of the llm-retry overflow
 * recovery: `runWithOverflowRecovery` (`@mavis/context-compaction`, the
 * exactly-once contract) composed around the pi-loop continuation the
 * runner hands over.
 *
 * The chain per the opus: the failed attempt overflowed → ONE compaction
 * (`runBlocking` — join-or-start over the session's unified scheduler; the
 * committed checkpoint rides the canonical `compact` seam as a
 * `replaceMessages` commit) → the wire pipeline is RESEEDED with the cut
 * replacement (fact 1: the scheduler's own commit never folds into THIS
 * turn's pipeline, and the breach that triggered the recovery marked the
 * state stale) → exactly ONE retried request, which compiles the cut
 * window → the failed attempt's omission recorded ONLY when the retry fails
 * terminally (recovery-contract invariant 3: no omission for a successful
 * recovery). A non-overflow retry failure propagates at once — never a
 * second compaction, never a second retry.
 *
 * @module
 */

import {
  isContextOverflowError,
  runWithOverflowRecovery,
  type DurableEntryDraft,
} from '@mavis/context-compaction';

import type { LLMContextOverflowRecovery } from '@mavis/agent-core/pi-turn-runner';

import type { CanonicalHistoryMessage } from '../history/contracts.js';
import type { WireCompactionBarrier } from '../../compaction/context-wire-contracts.js';

/** Maximum progressive compaction-and-retry passes on context overflow. */
export const DEFAULT_LLM_OVERFLOW_RECOVERY_MAX_RETRIES = 3;

/** Host-owned pieces the recovery composes; all resolved per turn. */
export interface LlmContextOverflowRecoveryDeps {
  readonly sessionId: string;
  /** The turn's abort signal — races the compaction wait (the user-stop budget). */
  readonly signal?: AbortSignal;
  /**
   * Maximum progressive compaction-and-retry passes after an overflow failure.
   * Default {@link DEFAULT_LLM_OVERFLOW_RECOVERY_MAX_RETRIES} (3):
   * - pass 1: adopt ready background block (0ms) or normal blocking compaction;
   * - pass 2: compact everything up to the last message (`keepRecentTokens: 0`);
   * - pass 3: minimal last-resort checkpoint (`keepRecentTokens: 0`, no
   *   retained verbatim archive, deterministic fallback when available).
   */
  readonly maxRetries?: number;
  /**
   * The session's level-aware compaction admission (the unified scheduler).
   * Resolved per call: a reseed replaces the pipeline, and the recovery runs
   * before it. `undefined` at call time = no seam → the compaction fails and
   * the original overflow propagates (fail-safe; the jsonl composition wires
   * no recovery at all).
   */
  readonly barrier: () => WireCompactionBarrier | undefined;
  /**
   * Folds the committed replacement into THIS turn's wire pipeline
   * (`TurnContextWire.reseed`) — the retry's `project()` compiles it.
   */
  readonly reseed: (messages: readonly CanonicalHistoryMessage[]) => void;
  /** The unified log's ids of the failed attempt's entries (omission targets). */
  readonly resolveFailedAttemptEntryIds?: (sessionId: string) => readonly string[];
  /** The durable append of the omission draft (the unified log binding). */
  readonly appendOmissionDraft?: (sessionId: string, draft: DurableEntryDraft) => Promise<void>;
}

/**
 * Builds the `llmRetry.contextOverflowRecovery` implementation for one turn:
 * `runWithOverflowRecovery` with `attempt` = the observed original verdict
 * replayed once (the request already failed — it is never re-sent), followed
 * by up to `maxRetries` (default 3) progressive compaction + continuation
 * passes (`agent.continue()`). Pass 1 adopts any ready background block in
 * 0ms; passes 2–3 progressively compact everything up to the latest message.
 * On terminal failure, ONE append-only omission hides the failed attempt(s).
 */
export function createLlmContextOverflowRecovery(
  deps: LlmContextOverflowRecoveryDeps,
): LLMContextOverflowRecovery {
  // Captured AFTER each recovery compaction: the compaction rebuilt the log
  // projection, and the failed attempt's own record is its trailing entry at
  // that moment. Accumulate across progressive passes so a terminal failure
  // hides every failed assistant record in a single omission entry.
  const failedAttemptTargets = new Set<string>();
  const maxRetries = deps.maxRetries ?? DEFAULT_LLM_OVERFLOW_RECOVERY_MAX_RETRIES;
  return {
    isOverflowError: isContextOverflowError,
    recover: async (retry, failed) => {
      let originalReplayed = false;
      await runWithOverflowRecovery({
        maxRetries,
        attempt: async () => {
          if (!originalReplayed) {
            // The original request already failed (the recovery exists
            // because of that verdict): replay the verdict without a second
            // provider call, so the compaction precedes the continuation.
            originalReplayed = true;
            throw failed.error;
          }
          return retry();
        },
        isOverflowError: isContextOverflowError,
        compact: async (recoveryAttempt) => {
          const checkpoint = await runRecoveryCompaction(deps, recoveryAttempt);
          for (const id of deps.resolveFailedAttemptEntryIds?.(deps.sessionId) ?? []) {
            failedAttemptTargets.add(id);
          }
          deps.reseed(dropTrailingFailedAttempt(checkpoint.replacement));
        },
        ...(deps.appendOmissionDraft !== undefined && deps.resolveFailedAttemptEntryIds !== undefined
          ? {
              failedAttemptEntryIds: () => [...failedAttemptTargets],
              appendEntry: (draft) => deps.appendOmissionDraft!(deps.sessionId, draft),
            }
          : {}),
      });
    },
  };
}

/**
 * Progressive recovery compaction:
 * - pass 1: joins in-flight / adopts pre-compressed ready block in 0ms (or runs
 *   normal blocking compaction with configured `keepRecentTokens`);
 * - pass 2: forces a fresh cut right up to the latest message
 *   (`keepRecentTokens: 0`), falling back to deterministic summary if the
 *   summarizer itself overflows;
 * - pass 3+: last-resort minimal checkpoint (`keepRecentTokens: 0`, drops
 *   retained verbatim archive, uses deterministic summary when wired).
 */
async function runRecoveryCompaction(
  deps: LlmContextOverflowRecoveryDeps,
  recoveryAttempt: number,
): Promise<NonNullable<Awaited<ReturnType<WireCompactionBarrier['runBlocking']>>>> {
  const barrier = deps.barrier();
  if (barrier === undefined) {
    throw new Error(
      'context overflow recovery: the unified compaction seam is unavailable for this session',
    );
  }
  const runOptions =
    recoveryAttempt <= 1
      ? undefined
      : recoveryAttempt === 2
        ? {
            force: true,
            keepRecentTokens: 0,
            fallbackToDeterministicOnOverflow: true,
          }
        : {
            force: true,
            keepRecentTokens: 0,
            retainUserMessages: false,
            deterministic: true,
            fallbackToDeterministicOnOverflow: true,
          };
  const checkpoint =
    runOptions === undefined
      ? await barrier.runBlocking(deps.signal)
      : await barrier.runBlocking(deps.signal, runOptions);
  if (checkpoint === null || checkpoint.replacement.length === 0) {
    throw new Error('context overflow recovery: the compaction committed no checkpoint');
  }
  return checkpoint;
}

function isErrorAssistantMessage(message: CanonicalHistoryMessage): boolean {
  if (Reflect.get(message, 'role') !== 'assistant') return false;
  if (Reflect.get(message, 'stopReason') === 'error') return true;
  const content = Reflect.get(message, 'content');
  if (typeof content === 'string') return content.length === 0;
  if (Array.isArray(content)) {
    return content.every(
      (block) =>
        typeof block === 'object' &&
        block !== null &&
        Reflect.get(block, 'type') === 'text' &&
        Reflect.get(block, 'text') === '',
    );
  }
  return false;
}

/**
 * Drops the failed attempt's own record(s) from the reseeded window: the cut
 * replacement still ends with the failed assistant response (the most recent
 * canonical message), and the retried request must not re-send it — the
 * runner rejects it out of the transcript, and if the recovery fails
 * terminally the omission hides it in the log. Everything before it — the
 * summary, the kept tail — rides verbatim.
 */
function dropTrailingFailedAttempt(
  replacement: readonly CanonicalHistoryMessage[],
): readonly CanonicalHistoryMessage[] {
  let end = replacement.length;
  if (end > 0 && Reflect.get(replacement[end - 1]!, 'role') === 'assistant') {
    end -= 1;
    while (end > 0 && isErrorAssistantMessage(replacement[end - 1]!)) {
      end -= 1;
    }
  }
  return end === replacement.length ? replacement : replacement.slice(0, end);
}
