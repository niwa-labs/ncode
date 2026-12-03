import type * as acp from '@agentclientprotocol/sdk';

import type { TuiTurnRunOutcome } from '../application/turn-run-outcome.js';
import type { ExecTokenUsage } from '../headless/contract.js';
import {
  resolveTurnExecutionFacts,
  type TuiTurnExecutionFacts,
  type TuiTurnExecutionFactsRuntime,
} from '../application/turn-execution-facts.js';

/** `_meta` key on the `session/prompt` response; the namespace is the protocol's, not the product's. */
export const ACP_TURN_META_KEY = 'minimax-code/turn';

export type AcpPromptStopReason = 'end_turn' | 'cancelled' | 'max_turn_requests';

export interface BuildAcpPromptResponseOptions {
  readonly runtime: TuiTurnExecutionFactsRuntime;
  readonly sessionId: string;
  readonly stopReason: AcpPromptStopReason;
  /** Outcome of the Turn the prompt started. */
  readonly outcome: Pick<
    TuiTurnRunOutcome,
    'turnId' | 'status' | 'model' | 'usage' | 'usageResponses' | 'usageIncomplete'
  >;
  /** Turns the prompt followed after the first one, in order. */
  readonly continuationTurnIds?: readonly string[];
  /** Milliseconds from the start of the prompt to now. */
  readonly durationMs: number;
}

const SUMMED_FIELDS = [
  'inputTokens',
  'outputTokens',
  'reasoningTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
] as const;

/**
 * The `session/prompt` response of a Turn: the stop reason, the token usage of
 * the Turn and any Turns it continued into, and the Turn identity in `_meta`.
 * Reading the facts is bounded and best effort: when they cannot be read the
 * response still carries the stop reason, marked `usageIncomplete`.
 */
export async function buildAcpPromptResponse(
  options: BuildAcpPromptResponseOptions,
): Promise<acp.PromptResponse> {
  const continuationTurnIds = options.continuationTurnIds ?? [];
  const turns = [
    {
      turnId: options.outcome.turnId,
      outcome: {
        ...options.outcome,
        // A first Turn parked for the user's answer ended normally from the client's view.
        status:
          options.outcome.status === 'awaiting-user-continuation' &&
          options.stopReason === 'end_turn'
            ? ('succeeded' as const)
            : options.outcome.status,
      },
    },
    ...continuationTurnIds.map((turnId) => ({
      turnId,
      outcome: {
        status:
          options.stopReason === 'end_turn' ? ('succeeded' as const) : ('cancelled' as const),
      },
    })),
  ];
  const parts = await Promise.all(
    turns.map(async (turn): Promise<TuiTurnExecutionFacts | undefined> => {
      try {
        return await resolveTurnExecutionFacts(
          options.runtime,
          options.sessionId,
          turn.turnId,
          {
            sessionId: options.sessionId,
            turnId: turn.turnId,
            durationMs: 0,
            ...turn.outcome,
          },
        );
      } catch {
        return undefined;
      }
    }),
  );
  const sum = sumUsage(parts.map((part) => part?.usage));
  const usage = toAcpUsage(sum.usage);
  const model = [...parts].reverse().find((part) => part?.model)?.model;
  return {
    stopReason: options.stopReason,
    ...(usage ? { usage } : {}),
    _meta: {
      [ACP_TURN_META_KEY]: {
        runId: `acp_${options.outcome.turnId}`,
        turnId: options.outcome.turnId,
        ...(continuationTurnIds.length > 0
          ? { continuationTurnIds: [...continuationTurnIds] }
          : {}),
        ...(model ? { model } : {}),
        durationMs: Math.max(0, Math.round(options.durationMs)),
        usageIncomplete:
          !usage || sum.incomplete || parts.some((part) => !part || part.usageIncomplete === true),
      },
    },
  };
}

/** Add the five token buckets of every Turn; a Turn without usage makes the sum incomplete. */
function sumUsage(usages: readonly (ExecTokenUsage | undefined)[]): {
  usage?: ExecTokenUsage;
  incomplete: boolean;
} {
  const known = usages.filter((usage): usage is ExecTokenUsage => usage !== undefined);
  const total: { -readonly [K in keyof ExecTokenUsage]: number } = {};
  for (const field of SUMMED_FIELDS) {
    const values = known.flatMap((usage) => (usage[field] === undefined ? [] : [usage[field]]));
    if (values.length > 0) total[field] = values.reduce((sum, value) => sum + value, 0);
  }
  return {
    ...(Object.keys(total).length > 0 ? { usage: total } : {}),
    incomplete: known.length < usages.length,
  };
}

/** ACP usage needs input and output; the total always includes both cache buckets. */
function toAcpUsage(usage: ExecTokenUsage | undefined): acp.Usage | undefined {
  if (!usage || usage.inputTokens === undefined || usage.outputTokens === undefined) {
    return undefined;
  }
  return {
    totalTokens:
      usage.inputTokens +
      usage.outputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.reasoningTokens !== undefined ? { thoughtTokens: usage.reasoningTokens } : {}),
    ...(usage.cacheReadTokens !== undefined ? { cachedReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cachedWriteTokens: usage.cacheWriteTokens } : {}),
  };
}
