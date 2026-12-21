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
  CHARS_PER_TOKEN,
  isContextOverflowError,
  runWithOverflowRecovery,
  type DurableEntryDraft,
} from '@mavis/context-compaction';

import { limitDesktopHeadTailOutput } from '@mavis/agent-tools/desktop';
import type { LLMContextOverflowRecovery } from '@mavis/agent-core/pi-turn-runner';

import type { CanonicalHistoryMessage } from '../history/contracts.js';
import type { WireCompactionBarrier } from '../../compaction/context-wire-contracts.js';

/** Maximum progressive compaction-and-retry passes on context overflow. */
export const DEFAULT_LLM_OVERFLOW_RECOVERY_MAX_RETRIES = 3;

/**
 * Progressive emergency-shrink target ratios of the model's context window
 * (converted via {@link CHARS_PER_TOKEN}): 70% -> 50% -> 35%.
 */
export const EMERGENCY_SHRINK_WINDOW_RATIOS = [0.7, 0.5, 0.35] as const;

const EMERGENCY_SHRINK_MAX_PASSES = EMERGENCY_SHRINK_WINDOW_RATIOS.length;
const EMERGENCY_SHRINK_FALLBACK_WINDOW_TOKENS = 128_000;
const EMERGENCY_SHRINK_MIN_BLOCK_BYTES = 512;

const COMPACTION_TIER_OPTIONS: ReadonlyArray<
  Parameters<WireCompactionBarrier['runBlocking']>[1]
> = [
  undefined,
  {
    force: true,
    keepRecentTokens: 0,
    fallbackToDeterministicOnOverflow: true,
  },
  {
    force: true,
    keepRecentTokens: 0,
    retainUserMessages: false,
    deterministic: true,
    fallbackToDeterministicOnOverflow: true,
  },
];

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
  /**
   * Live canonical messages for emergency head+tail shrinking when every
   * compaction tier returns `null` (e.g. a single oversized trailing message).
   */
  readonly getCurrentMessages?: () => readonly CanonicalHistoryMessage[] | undefined;
  /** Session model context window in tokens, used to size emergency shrink caps. */
  readonly maxContextTokens?: () => number | undefined;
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
  const maxRetries = deps.maxRetries ?? DEFAULT_LLM_OVERFLOW_RECOVERY_MAX_RETRIES;
  const effectiveMaxRetries =
    deps.getCurrentMessages !== undefined ? maxRetries + EMERGENCY_SHRINK_MAX_PASSES : maxRetries;
  return {
    isOverflowError: isContextOverflowError,
    recover: async (retry, failed) => {
      // Scoped per recovery episode so a second recover() in the same turn
      // never inherits failed-attempt entry IDs from an earlier episode.
      const failedAttemptTargets = new Set<string>();
      const captureFailedAttemptTargets = (): void => {
        for (const id of deps.resolveFailedAttemptEntryIds?.(deps.sessionId) ?? []) {
          failedAttemptTargets.add(id);
        }
      };
      let originalReplayed = false;
      let nextTier = 1;
      let emergencyShrinkPass = 0;
      let lastReseeded: readonly CanonicalHistoryMessage[] | undefined;
      await runWithOverflowRecovery({
        maxRetries: effectiveMaxRetries,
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
          const outcome = await runRecoveryCompaction(
            deps,
            Math.max(nextTier, recoveryAttempt),
            lastReseeded,
            emergencyShrinkPass,
          );
          if (outcome.kind === 'checkpoint') {
            nextTier = outcome.tier + 1;
            lastReseeded = dropTrailingFailedAttempt(outcome.checkpoint.replacement);
          } else {
            nextTier = COMPACTION_TIER_OPTIONS.length + 1;
            emergencyShrinkPass = outcome.nextEmergencyShrinkPass;
            lastReseeded = outcome.messages;
          }
          captureFailedAttemptTargets();
          deps.reseed(lastReseeded);
        },
        ...(deps.appendOmissionDraft !== undefined && deps.resolveFailedAttemptEntryIds !== undefined
          ? {
              failedAttemptEntryIds: () => {
                // Capture the terminal failed retry's own record before omitting.
                captureFailedAttemptTargets();
                return [...failedAttemptTargets];
              },
              appendEntry: (draft) => deps.appendOmissionDraft!(deps.sessionId, draft),
            }
          : {}),
      });
    },
  };
}

type RecoveryCompactionOutcome =
  | {
      readonly kind: 'checkpoint';
      readonly tier: number;
      readonly checkpoint: NonNullable<Awaited<ReturnType<WireCompactionBarrier['runBlocking']>>>;
    }
  | {
      readonly kind: 'shrunk';
      readonly messages: readonly CanonicalHistoryMessage[];
      readonly nextEmergencyShrinkPass: number;
    };

/**
 * Progressive recovery compaction:
 * - tier 1: joins in-flight / adopts pre-compressed ready block in 0ms (or runs
 *   normal blocking compaction with configured `keepRecentTokens`);
 * - tier 2: forces a fresh cut right up to the latest message
 *   (`keepRecentTokens: 0`), falling back to deterministic summary if the
 *   summarizer itself overflows;
 * - tier 3: last-resort minimal checkpoint (`keepRecentTokens: 0`, drops
 *   retained verbatim archive, uses deterministic summary when wired).
 *
 * If a tier returns `null` (or an empty replacement), escalate immediately to
 * the next tighter tier instead of aborting on pass 1. When all tiers are
 * exhausted, attempt an emergency head+tail shrink on oversized non-summary
 * messages (`user`, `custom`, `toolResult`) using the shared desktop output
 * limiter (`limitDesktopHeadTailOutput`).
 */
async function runRecoveryCompaction(
  deps: LlmContextOverflowRecoveryDeps,
  startTier: number,
  lastReseeded: readonly CanonicalHistoryMessage[] | undefined,
  emergencyShrinkPass: number,
): Promise<RecoveryCompactionOutcome> {
  const barrier = deps.barrier();
  if (barrier === undefined) {
    throw new Error(
      'context overflow recovery: the unified compaction seam is unavailable for this session',
    );
  }
  for (let tier = Math.max(1, startTier); tier <= COMPACTION_TIER_OPTIONS.length; tier += 1) {
    const runOptions = COMPACTION_TIER_OPTIONS[tier - 1];
    const checkpoint =
      runOptions === undefined
        ? await barrier.runBlocking(deps.signal)
        : await barrier.runBlocking(deps.signal, runOptions);
    if (checkpoint !== null && checkpoint.replacement.length > 0) {
      return { kind: 'checkpoint', tier, checkpoint };
    }
  }

  const rawCurrent = lastReseeded ?? deps.getCurrentMessages?.();
  const workingMessages =
    lastReseeded ?? (rawCurrent !== undefined ? dropTrailingFailedAttempt(rawCurrent) : undefined);

  if (workingMessages !== undefined && emergencyShrinkPass < EMERGENCY_SHRINK_MAX_PASSES) {
    const contextWindow = deps.maxContextTokens?.();
    for (let pass = emergencyShrinkPass; pass < EMERGENCY_SHRINK_MAX_PASSES; pass += 1) {
      const windowBudgetBytes = resolveEmergencyShrinkCapBytes(contextWindow, pass);
      const shrunk = shrinkOversizedMessagesForOverflow(workingMessages, windowBudgetBytes);
      if (shrunk.shrankBytes > 0) {
        return {
          kind: 'shrunk',
          messages: shrunk.messages,
          nextEmergencyShrinkPass: pass + 1,
        };
      }
    }
  }

  const diagnostics = measureMessagesDiagnostics(workingMessages);
  throw new Error(
    `context overflow recovery: the compaction committed no checkpoint (remaining_messages=${diagnostics.messageCount}, largest_message_bytes=${diagnostics.largestMessageBytes})`,
  );
}

function resolveEmergencyShrinkCapBytes(
  contextWindow: number | undefined,
  shrinkPass: number,
): number {
  const ratio =
    EMERGENCY_SHRINK_WINDOW_RATIOS[
      Math.min(Math.max(0, shrinkPass), EMERGENCY_SHRINK_WINDOW_RATIOS.length - 1)
    ]!;
  const effectiveWindow =
    typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : EMERGENCY_SHRINK_FALLBACK_WINDOW_TOKENS;
  const windowBytes = Math.floor(effectiveWindow * CHARS_PER_TOKEN);
  return Math.max(EMERGENCY_SHRINK_MIN_BLOCK_BYTES, Math.floor(windowBytes * ratio));
}

function measureMessageTextBytes(message: CanonicalHistoryMessage): number {
  const content = Reflect.get(message, 'content');
  if (typeof content === 'string') return Buffer.byteLength(content, 'utf8');
  if (Array.isArray(content)) {
    let bytes = 0;
    for (const block of content) {
      if (
        typeof block === 'object' &&
        block !== null &&
        Reflect.get(block, 'type') === 'text' &&
        typeof Reflect.get(block, 'text') === 'string'
      ) {
        bytes += Buffer.byteLength(Reflect.get(block, 'text') as string, 'utf8');
      }
    }
    return bytes;
  }
  const summary = Reflect.get(message, 'summary');
  return typeof summary === 'string' ? Buffer.byteLength(summary, 'utf8') : 0;
}

function computeWaterFillCap(sizes: readonly number[], budget: number): number {
  const positive = sizes.filter((size) => size > 0).sort((a, b) => a - b);
  if (positive.length === 0) return budget;
  let remainingBudget = Math.max(0, budget);
  let remainingCount = positive.length;
  for (const size of positive) {
    const fairShare = Math.floor(remainingBudget / remainingCount);
    if (size <= fairShare) {
      remainingBudget -= size;
      remainingCount -= 1;
    } else {
      return Math.max(EMERGENCY_SHRINK_MIN_BLOCK_BYTES, fairShare);
    }
  }
  return positive[positive.length - 1]!;
}

function formatOverflowShrinkNotice(info: {
  readonly originalBytes: number;
  readonly omittedStartLine?: number;
  readonly omittedEndLine?: number;
  readonly omittedLines?: number;
}): string {
  const linePart =
    info.omittedLines !== undefined &&
    info.omittedLines > 0 &&
    info.omittedStartLine !== undefined &&
    info.omittedEndLine !== undefined
      ? `; lines ${info.omittedStartLine}–${info.omittedEndLine} omitted`
      : '';
  return `[message truncated during context overflow recovery: original_bytes=${info.originalBytes}${linePart}; head+tail shown so the request fits the model context window]`;
}

function shrinkOversizedMessagesForOverflow(
  messages: readonly CanonicalHistoryMessage[],
  windowBudgetBytes: number,
): { readonly messages: readonly CanonicalHistoryMessage[]; readonly shrankBytes: number } {
  const shrinkableSizes: number[] = [];
  let totalShrinkableBytes = 0;
  let fixedBytes = 0;
  for (const message of messages) {
    const role = Reflect.get(message, 'role');
    const size = measureMessageTextBytes(message);
    if (role === 'user' || role === 'custom' || role === 'toolResult') {
      shrinkableSizes.push(size);
      totalShrinkableBytes += size;
    } else {
      fixedBytes += size;
    }
  }
  const targetShrinkableBudget = Math.max(
    EMERGENCY_SHRINK_MIN_BLOCK_BYTES,
    windowBudgetBytes - fixedBytes,
  );
  if (totalShrinkableBytes <= targetShrinkableBudget) {
    return { messages, shrankBytes: 0 };
  }
  const maxBytes = computeWaterFillCap(shrinkableSizes, targetShrinkableBudget);
  let shrankBytes = 0;
  const nextMessages: CanonicalHistoryMessage[] = [];
  for (const message of messages) {
    const role = Reflect.get(message, 'role');
    if (role !== 'user' && role !== 'custom' && role !== 'toolResult') {
      nextMessages.push(message);
      continue;
    }
    const content = Reflect.get(message, 'content');
    if (typeof content === 'string') {
      const before = Buffer.byteLength(content, 'utf8');
      if (before > maxBytes) {
        const limited = limitDesktopHeadTailOutput(content, {
          maxBytes,
          notice: formatOverflowShrinkNotice,
        });
        const after = Buffer.byteLength(limited.text, 'utf8');
        if (after < before) {
          shrankBytes += before - after;
          nextMessages.push({ ...message, content: limited.text } as CanonicalHistoryMessage);
          continue;
        }
      }
      nextMessages.push(message);
      continue;
    }
    if (Array.isArray(content)) {
      const textSizes = content.map((block) =>
        typeof block === 'object' &&
        block !== null &&
        Reflect.get(block, 'type') === 'text' &&
        typeof Reflect.get(block, 'text') === 'string'
          ? Buffer.byteLength(Reflect.get(block, 'text') as string, 'utf8')
          : 0,
      );
      const totalTextBytes = textSizes.reduce((sum, size) => sum + size, 0);
      if (totalTextBytes > maxBytes) {
        const textBlockCount = textSizes.filter((size) => size > 0).length;
        if (textBlockCount > 1 && textBlockCount * EMERGENCY_SHRINK_MIN_BLOCK_BYTES > maxBytes) {
          // Too many text blocks for the per-block floor to fit inside maxBytes:
          // join them into one bounded text block while preserving non-text blocks.
          const joinedText = content
            .flatMap((block, index) =>
              textSizes[index]! > 0 ? [Reflect.get(block, 'text') as string] : [],
            )
            .join('\n');
          const limited = limitDesktopHeadTailOutput(joinedText, {
            maxBytes,
            rawBytes: totalTextBytes,
            notice: formatOverflowShrinkNotice,
          });
          const after = Buffer.byteLength(limited.text, 'utf8');
          if (after < totalTextBytes) {
            const nonTextBlocks = content.filter((_block, index) => textSizes[index]! <= 0);
            shrankBytes += totalTextBytes - after;
            nextMessages.push({
              ...message,
              content: [{ type: 'text', text: limited.text }, ...nonTextBlocks],
            } as CanonicalHistoryMessage);
            continue;
          }
        } else {
          let messageShrank = false;
          const nextBlocks = content.map((block, index) => {
            const blockBytes = textSizes[index]!;
            if (blockBytes <= 0) return block;
            const blockCap = Math.max(
              EMERGENCY_SHRINK_MIN_BLOCK_BYTES,
              Math.floor((blockBytes / totalTextBytes) * maxBytes),
            );
            if (blockBytes <= blockCap) return block;
            const rawText = Reflect.get(block, 'text') as string;
            const limited = limitDesktopHeadTailOutput(rawText, {
              maxBytes: blockCap,
              notice: formatOverflowShrinkNotice,
            });
            const after = Buffer.byteLength(limited.text, 'utf8');
            if (after < blockBytes) {
              shrankBytes += blockBytes - after;
              messageShrank = true;
              return { ...block, text: limited.text };
            }
            return block;
          });
          if (messageShrank) {
            const remainingBytes = nextBlocks.reduce(
              (sum, block) =>
                typeof block === 'object' &&
                block !== null &&
                Reflect.get(block, 'type') === 'text' &&
                typeof Reflect.get(block, 'text') === 'string'
                  ? sum + Buffer.byteLength(Reflect.get(block, 'text') as string, 'utf8')
                  : sum,
              0,
            );
            if (textBlockCount > 1 && remainingBytes > maxBytes) {
              const joinedText = nextBlocks
                .flatMap((block) =>
                  typeof block === 'object' &&
                  block !== null &&
                  Reflect.get(block, 'type') === 'text' &&
                  typeof Reflect.get(block, 'text') === 'string'
                    ? [Reflect.get(block, 'text') as string]
                    : [],
                )
                .join('\n');
              const limited = limitDesktopHeadTailOutput(joinedText, {
                maxBytes,
                rawBytes: totalTextBytes,
                notice: formatOverflowShrinkNotice,
              });
              const nonTextBlocks = content.filter((_block, index) => textSizes[index]! <= 0);
              shrankBytes += remainingBytes - Buffer.byteLength(limited.text, 'utf8');
              nextMessages.push({
                ...message,
                content: [{ type: 'text', text: limited.text }, ...nonTextBlocks],
              } as CanonicalHistoryMessage);
              continue;
            }
            nextMessages.push({ ...message, content: nextBlocks } as CanonicalHistoryMessage);
            continue;
          }
        }
      }
    }
    nextMessages.push(message);
  }
  return { messages: shrankBytes > 0 ? nextMessages : messages, shrankBytes };
}

function measureMessagesDiagnostics(
  messages: readonly CanonicalHistoryMessage[] | undefined,
): { readonly messageCount: number; readonly largestMessageBytes: number } {
  if (!messages) return { messageCount: 0, largestMessageBytes: 0 };
  let largestMessageBytes = 0;
  for (const message of messages) {
    const content = Reflect.get(message, 'content');
    let bytes = 0;
    if (typeof content === 'string') {
      bytes = Buffer.byteLength(content, 'utf8');
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (
          typeof block === 'object' &&
          block !== null &&
          Reflect.get(block, 'type') === 'text' &&
          typeof Reflect.get(block, 'text') === 'string'
        ) {
          bytes += Buffer.byteLength(Reflect.get(block, 'text') as string, 'utf8');
        }
      }
    }
    if (bytes > largestMessageBytes) largestMessageBytes = bytes;
  }
  return { messageCount: messages.length, largestMessageBytes };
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
