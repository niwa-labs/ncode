import type { ContextWireProjection } from '@mavis/agent-core/pi-turn-runner';
import type {
  CompactionMeasure,
  SchedulerFailureStatus,
  TriggerEvaluation,
} from '@mavis/context-compaction';

import type { CanonicalHistoryMessage } from '../contracts/history.js';

/**
 * The resolved model context a turn's seed may carry for the unified
 * compaction seam (W10): the executor passes the turn's resolved model so
 * `compactionFor` builds the budgets from the REAL session model, not from
 * a snapshot guess.
 */
export interface TurnWireModelContext {
  readonly provider: string;
  readonly modelId: string;
  /** Provider context window in tokens; the token-trigger axis owner. */
  readonly contextWindowTokens: number;
  /** The model's own output ceiling, if known. */
  readonly maxOutputTokens?: number;
  /** Thinking level offered to the summary model when it supports reasoning. */
  readonly thinkingLevel?: string;
  /** Resolved cache retention inherited by prefix-sharing fork calls. */
  readonly cacheRetention?: 'none' | 'short' | 'long';
  /**
   * The model the request named for this turn, when it named one (an explicit
   * `--model`, a client's selection).
   */
  readonly selection?: {
    readonly providerId?: string;
    readonly modelId?: string;
    readonly contextLimit?: number;
  };
}

/** One canonical history commit as the executor's history hook observes it. */
export interface ContextWireCommitInput {
  readonly sessionId: string;
  /** `messageDelta`: `messages` are the NEW canonical messages. `replaceMessages`: the full history. */
  readonly reason: 'messageDelta' | 'replaceMessages';
  readonly messages: readonly CanonicalHistoryMessage[];
}

/** Post-compaction Context Usage snapshot of the unified measure (item 3.3). */
export interface WireCompactionContextUsage {
  readonly contextWindowTokens: number;
  readonly usedTokens: number;
  readonly totalCountSource: 'LOCAL_ESTIMATE';
  readonly components: readonly {
    readonly kind: 'SYSTEM_PROMPT' | 'MEMORY' | 'TOOLS' | 'SKILLS' | 'MESSAGES' | 'OTHER';
    readonly tokens: number;
  }[];
}

export interface WireCompactionCheckpoint {
  readonly compactionId: string;
  readonly summary: string;
  /** [compactionSummary, ...kept tail...] — the list canonical history holds. */
  readonly replacement: readonly CanonicalHistoryMessage[];
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly summaryTokens?: number;
  readonly durationMs?: number;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly stepsBefore?: number;
  readonly stepsAfter?: number;
  /** `true` when the summary came from the deterministic fallback producer. */
  readonly deterministic?: boolean;
  /** Post-compaction unified measure snapshot, when available. */
  readonly contextUsage?: WireCompactionContextUsage;
}

/**
 * Level-aware compaction admission point of the before-LLM compaction hook.
 */
export interface WireCompactionBarrier {
  /** Pure trigger evaluation of the session's unified scheduler. */
  readonly evaluate: () => TriggerEvaluation;
  /** Committed checkpoint the turn's context does not hold yet, if any. */
  readonly undeliveredCheckpoint?: () => WireCompactionCheckpoint | undefined;
  /** Runs (or joins) the blocking compaction, raced against `signal`. */
  readonly runBlocking: (
    signal?: AbortSignal,
    options?: {
      readonly force?: boolean;
      readonly keepRecentTokens?: number;
      readonly retainUserMessages?: boolean;
      readonly deterministic?: boolean;
      readonly fallbackToDeterministicOnOverflow?: boolean;
    },
  ) => Promise<WireCompactionCheckpoint | null>;
}

/**
 * Host-neutral port for the composition-owned memoized payload-assembly bridge
 * over canonical history (`createTurnContextWire` in `local-runtime-v2`).
 */
export interface TurnContextWire {
  seed(input: {
    readonly sessionId: string;
    readonly messages: readonly CanonicalHistoryMessage[];
    readonly model?: TurnWireModelContext;
    /** `true` when the active turn originates from an interactive human TUI surface. */
    readonly interactiveSurface?: boolean;
  }): void;
  reseed(sessionId: string, messages: readonly CanonicalHistoryMessage[]): void;
  observeCommit(change: ContextWireCommitInput): void;
  markStale(sessionId: string): void;
  projection(sessionId: string): ContextWireProjection | undefined;
  entryCount(sessionId: string): number;
  whenCompactionIdle(sessionId: string): Promise<void>;
  compactionBarrier(sessionId: string): WireCompactionBarrier | undefined;
  windowBytes(sessionId: string): number | undefined;
  compactionFailureStatus(sessionId: string): SchedulerFailureStatus | undefined;
  contextMeasure(sessionId: string): CompactionMeasure | undefined;
  /** Current live canonical messages held by the wire pipeline, including when stale (for overflow recovery). */
  currentMessages?(sessionId: string): readonly CanonicalHistoryMessage[] | undefined;
}
