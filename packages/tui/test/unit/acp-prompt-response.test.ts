import { describe, expect, it, vi } from 'vitest';

import { buildAcpPromptResponse } from '../../src/acp/prompt-response.js';
import type { ExecutionFactsRuntime } from '../../src/headless/execution-facts.js';
import type { TuiMessage } from '../../src/runtime/stream-events.js';

type Usage = NonNullable<TuiMessage['usage']>;

function assistant(id: string, turnId: string, usage?: Usage): TuiMessage {
  return { id, role: 'assistant', turnId, content: 'ok', ...(usage ? { usage } : {}) } as TuiMessage;
}

function runtimeWith(
  messages: readonly TuiMessage[],
  options: { models?: readonly Record<string, unknown>[]; failHistory?: boolean } = {},
): ExecutionFactsRuntime {
  return {
    getSessionUsage: vi.fn(async () => ({})),
    listModels: vi.fn(async () => options.models ?? []),
    listMessagePage: vi.fn(async () => {
      if (options.failHistory) throw new Error('history unavailable');
      return { messages: [...messages], hasMore: false };
    }),
  } as unknown as ExecutionFactsRuntime;
}

const firstTurn = { turnId: 'turn-1', status: 'succeeded' as const };

describe('buildAcpPromptResponse', () => {
  it('reports one Turn with cache-inclusive total and optional buckets only when known', async () => {
    const runtime = runtimeWith([
      assistant('m1', 'turn-1', { inputTokens: 100, outputTokens: 20 }),
    ]);

    const response = await buildAcpPromptResponse({
      runtime,
      sessionId: 's',
      stopReason: 'end_turn',
      outcome: firstTurn,
      durationMs: 1234.6,
    });

    expect(response.usage).toEqual({ totalTokens: 120, inputTokens: 100, outputTokens: 20 });
    expect(response._meta?.['minimax-code/turn']).toEqual({
      runId: 'acp_turn-1',
      turnId: 'turn-1',
      durationMs: 1235,
      usageIncomplete: false,
    });
  });

  it('adds the usage of continuation Turns and lists them in order', async () => {
    const runtime = runtimeWith([
      assistant('m1', 'turn-1', { inputTokens: 10, outputTokens: 1, cacheReadTokens: 5 }),
      assistant('m2', 'turn-2', { inputTokens: 20, outputTokens: 2, cacheWriteTokens: 3 }),
      assistant('m3', 'turn-3', { inputTokens: 30, outputTokens: 3, reasoningTokens: 1 }),
    ]);

    const response = await buildAcpPromptResponse({
      runtime,
      sessionId: 's',
      stopReason: 'end_turn',
      outcome: { turnId: 'turn-1', status: 'awaiting-user-continuation' },
      continuationTurnIds: ['turn-2', 'turn-3'],
      durationMs: 5,
    });

    expect(response.usage).toEqual({
      totalTokens: 74,
      inputTokens: 60,
      outputTokens: 6,
      thoughtTokens: 1,
      cachedReadTokens: 5,
      cachedWriteTokens: 3,
    });
    expect(response._meta?.['minimax-code/turn']).toMatchObject({
      turnId: 'turn-1',
      continuationTurnIds: ['turn-2', 'turn-3'],
      usageIncomplete: false,
    });
  });

  it('marks the response incomplete when a continuation Turn has no usage', async () => {
    const runtime = runtimeWith([assistant('m1', 'turn-1', { inputTokens: 10, outputTokens: 1 })]);

    const response = await buildAcpPromptResponse({
      runtime,
      sessionId: 's',
      stopReason: 'end_turn',
      outcome: firstTurn,
      continuationTurnIds: ['turn-2'],
      durationMs: 0,
    });

    expect(response.usage).toMatchObject({ totalTokens: 11 });
    expect(response._meta?.['minimax-code/turn']).toMatchObject({ usageIncomplete: true });
  });

  it('omits usage when there is none, and still answers when the history cannot be read', async () => {
    const response = await buildAcpPromptResponse({
      runtime: runtimeWith([], { failHistory: true }),
      sessionId: 's',
      stopReason: 'cancelled',
      outcome: { turnId: 'turn-1', status: 'cancelled' },
      durationMs: -5,
    });

    expect(response.stopReason).toBe('cancelled');
    expect(response).not.toHaveProperty('usage');
    expect(response._meta?.['minimax-code/turn']).toMatchObject({
      durationMs: 0,
      usageIncomplete: true,
    });
  });

  it('names the model from the Turn outcome', async () => {
    const runtime = runtimeWith([assistant('m1', 'turn-1', { inputTokens: 1, outputTokens: 1 })], {
      models: [{ providerId: 'acme', modelId: 'fast', apiFormat: 'openai-completions' }],
    });

    const response = await buildAcpPromptResponse({
      runtime,
      sessionId: 's',
      stopReason: 'end_turn',
      outcome: { ...firstTurn, model: { providerId: 'acme', modelId: 'fast' } },
      durationMs: 1,
    });

    expect(response._meta?.['minimax-code/turn']).toMatchObject({
      model: { providerId: 'acme', modelId: 'fast', protocol: 'openai-completions' },
    });
  });
});
