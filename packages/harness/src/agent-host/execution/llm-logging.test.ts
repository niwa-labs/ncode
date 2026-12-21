import type { PiLlmCallPreparedHookInput } from '@mavis/agent-core/pi-turn-runner';
import { Buffer } from 'node:buffer';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const loggingCalls = vi.hoisted(() => {
  const debugEvents: Array<{ msg: string; fields: Record<string, unknown> }> = [];
  return { debugEvents };
});

vi.mock('@mavis/logging', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mavis/logging')>();
  return {
    ...actual,
    createLogger: () => ({
      trace: () => undefined,
      debug: (msg: string, fields?: Record<string, unknown>) => {
        loggingCalls.debugEvents.push({ msg, fields: fields ?? {} });
      },
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      child: () => {
        throw new Error('child() is not used by llm-logging');
      },
      enabled: (level: string) => level === 'debug',
    }),
    traffic: () => undefined,
  };
});

import { _initFlightRecorderForTests } from '@mavis/logging';
import {
  SessionCacheBreakTracker,
  type CacheBreakDiagnosticEvent,
} from './cache-break-telemetry.js';
import { createTurnLlmCallObservation } from './llm-logging.js';

/** A message record as the provider sees it: every string except the internal
 * `details` subtree of message records is serialized (pi providers carry
 * `content` only and drop `ToolResultMessage.details`). */
function providerVisibleBytes(value: unknown, depth = 0): number {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (typeof value !== 'object' || value === null || depth >= 6) return 0;
  const record = value as Record<string, unknown>;
  let total = 0;
  for (const [key, item] of Object.entries(record)) {
    if (key === 'details' && typeof record['role'] === 'string') continue;
    total += providerVisibleBytes(item, depth + 1);
  }
  return total;
}

/** Same walk without the `details` exclusion — the inflated legacy estimate. */
function naiveMessageBytes(value: unknown, depth = 0): number {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (typeof value !== 'object' || value === null || depth >= 6) return 0;
  let total = 0;
  for (const item of Object.values(value as Record<string, unknown>)) {
    total += naiveMessageBytes(item, depth + 1);
  }
  return total;
}

function fileReadToolResultMessage(details: Record<string, unknown>): Record<string, unknown> {
  return {
    role: 'toolResult',
    toolCallId: 'toolcall_1',
    toolName: 'read',
    content: [{ type: 'text', text: 'const answer = 42;\n' }],
    isError: false,
    details,
    timestamp: 1_700_000_000_000,
  };
}

function preparedInput(messages: readonly unknown[]): PiLlmCallPreparedHookInput {
  return {
    sessionId: 'session-1',
    turnId: 'turn-1',
    phase: 'initial',
    scope: 'agent',
    messages,
    model: { id: 'model-1', provider: 'test-provider', api: 'openai-completions' },
    systemPrompt: 'You are a test.',
    tools: [{ name: 'read', description: 'Read a file.', parameters: {} }],
    thinkingLevel: 'off',
  } as unknown as PiLlmCallPreparedHookInput;
}

describe('createTurnLlmCallObservation bytes metric', () => {
  beforeEach(() => {
    loggingCalls.debugEvents.length = 0;
  });

  it('llm request bytes matches the provider-visible payload when details dominate (spec §4 mcode:llm)', () => {
    // File-read byproduct: two orders of magnitude above the wire content.
    const bigDetails = {
      file: '/repo/src/big-generated-module.ts',
      lines: Array.from({ length: 512 }, (_, index) => `line ${index}: ${'x'.repeat(96)}`),
    };
    const messages = [
      { role: 'user', content: 'Read the generated module.', timestamp: 1 },
      fileReadToolResultMessage(bigDetails),
    ];

    const observation = createTurnLlmCallObservation({
      sessionId: 'session-1',
      turnId: 'turn-1',
    });
    observation.onLlmCallPrepared(preparedInput(messages));

    const request = loggingCalls.debugEvents.find((event) => event.msg === 'llm request');
    expect(request).toBeDefined();
    const loggedBytes = request?.fields['bytes'];
    expect(typeof loggedBytes).toBe('number');

    const providerVisible = providerVisibleBytes(messages);
    const naive = naiveMessageBytes(messages);
    // The metric equals the provider-visible walk...
    expect(loggedBytes).toBe(providerVisible);
    // ...the input actually carries a dominant details subtree...
    expect(naive).toBeGreaterThan(providerVisible * 50);
    // ...and the subtraction logic reconciles: the excluded subtree accounts
    // for the whole naive/provider gap.
    expect(naive - providerVisible).toBeGreaterThanOrEqual(
      providerVisibleBytes(bigDetails.lines),
    );
  });

  it('details keys inside provider-visible payloads (model arguments) keep counting', () => {
    const messages = [
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'toolcall_1',
            name: 'read',
            // Model-produced JSON the provider does receive.
            arguments: { details: 'provider-visible argument payload'.repeat(8) },
          },
        ],
        timestamp: 2,
      },
    ];

    const observation = createTurnLlmCallObservation({
      sessionId: 'session-1',
      turnId: 'turn-1',
    });
    observation.onLlmCallPrepared(preparedInput(messages));

    const request = loggingCalls.debugEvents.find((event) => event.msg === 'llm request');
    expect(request?.fields['bytes']).toBe(providerVisibleBytes(messages));
    expect(request?.fields['bytes']).toBeGreaterThan(
      Buffer.byteLength('provider-visible argument payload'),
    );
  });

  it('emits llm.request with imageCount and llm.response via Flight Recorder when enabled', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mavis-llm-flight-'));
    const tracePath = path.join(dir, 'flight.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: tracePath });
    try {
      const messages = [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'check images' },
            { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
          ],
          timestamp: 1,
        },
        {
          role: 'toolResult',
          toolCallId: 'tc-1',
          toolName: 'read',
          content: [{ type: 'image', data: 'd29ybGQ=', mimeType: 'image/png' }],
          timestamp: 2,
        },
      ];
      const observation = createTurnLlmCallObservation({
        sessionId: 'ses-llm',
        turnId: 'turn-llm',
      });
      observation.onLlmCallPrepared(preparedInput(messages));
      observation.afterLlmCall({
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          api: 'anthropic-messages',
          provider: 'minimax',
          model: 'minimax-m2.7',
          stopReason: 'stop',
          usage: {
            input: 100,
            output: 20,
            cacheRead: 50,
            cacheWrite: 10,
            totalTokens: 180,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: 3,
        },
      } as Parameters<typeof observation.afterLlmCall>[0]);

      const events = readFileSync(tracePath, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              kind: string;
              sessionId?: string;
              turnId?: string;
              data: Record<string, unknown>;
            },
        );
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        kind: 'llm.request',
        sessionId: 'ses-llm',
        turnId: 'turn-llm',
        data: expect.objectContaining({
          messageCount: 2,
          imageCount: 2,
        }),
      });
      expect(events[1]).toMatchObject({
        kind: 'llm.response',
        sessionId: 'ses-llm',
        turnId: 'turn-llm',
        data: expect.objectContaining({
          model: 'minimax-m2.7',
          provider: 'minimax',
          stopReason: 'stop',
          usageInput: 100,
          usageOutput: 20,
          usageCacheRead: 50,
          usageCacheWrite: 10,
          isError: false,
        }),
      });
      expect(Number.isInteger(events[1]?.data.durationMs)).toBe(true);
    } finally {
      _initFlightRecorderForTests({});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createTurnLlmCallObservation cache-break tracking', () => {
  it('tracks by default, forwards cacheRetention as cache control, and emits only on a >= 2k cached-input drop', () => {
    const tracker = new SessionCacheBreakTracker();
    const events: CacheBreakDiagnosticEvent[] = [];
    const observation = createTurnLlmCallObservation({
      sessionId: 'session-cache',
      turnId: 'turn-cache',
      cacheBreakTracker: tracker,
      onCacheBreakDetected: (event) => events.push(event),
    });
    const messages = [{ role: 'user', content: 'hello', timestamp: 1 }];
    const settle = (input: number, cacheRead: number): void => {
      observation.afterLlmCall({
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          api: 'anthropic-messages',
          provider: 'minimax',
          model: 'minimax-m2.7',
          stopReason: 'stop',
          usage: {
            input,
            output: 5,
            cacheRead,
            cacheWrite: 0,
            totalTokens: input + cacheRead + 5,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: 2,
        },
      } as Parameters<typeof observation.afterLlmCall>[0]);
    };

    observation.onLlmCallPrepared({ ...preparedInput(messages), cacheRetention: 'short' });
    settle(1_000, 10_000);
    expect(events).toHaveLength(0);

    // Cache control changed, but cached input only dropped by 1999: silent.
    observation.onLlmCallPrepared({ ...preparedInput(messages), cacheRetention: 'long' });
    settle(1_000, 8_001);
    expect(events).toHaveLength(0);

    // 2001 drop at a high cache-hit ratio still emits in the production path.
    observation.onLlmCallPrepared({ ...preparedInput(messages), cacheRetention: 'none' });
    settle(1_000, 6_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('cache_break_detected');
    expect(events[0]?.primaryCause).toBe('cache_control');
    expect(events[0]?.changedPieces).toEqual(['cache_control']);
    expect(events[0]?.changedTools).toEqual([]);
    expect(events[0]?.prevCacheReadTokens).toBe(8_001);
    expect(events[0]?.cacheReadDropTokens).toBe(2_001);
    expect(events[0]?.cacheHitRatio).toBeGreaterThan(0.8);
  });

  it('skips aborted calls instead of using them as a baseline or emitting on partial usage', () => {
    const tracker = new SessionCacheBreakTracker();
    const events: CacheBreakDiagnosticEvent[] = [];
    const observation = createTurnLlmCallObservation({
      sessionId: 'session-abort',
      turnId: 'turn-abort',
      cacheBreakTracker: tracker,
      onCacheBreakDetected: (event) => events.push(event),
    });
    const messages = [{ role: 'user', content: 'hello', timestamp: 1 }];
    const settle = (stopReason: string, cacheRead: number, input = 1_000): void => {
      observation.afterLlmCall({
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          api: 'anthropic-messages',
          provider: 'minimax',
          model: 'minimax-m2.7',
          stopReason,
          usage: {
            input,
            output: 5,
            cacheRead,
            cacheWrite: 0,
            totalTokens: input + cacheRead + 5,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: 2,
        },
      } as Parameters<typeof observation.afterLlmCall>[0]);
    };

    observation.onLlmCallPrepared(preparedInput(messages));
    settle('stop', 10_000);
    expect(events).toHaveLength(0);

    // Aborted call with changed system prompt and zero cached input: silent and
    // not stored as the next baseline.
    observation.onLlmCallPrepared({
      ...preparedInput(messages),
      systemPrompt: 'You are a test.\nChanged before abort.',
    });
    settle('aborted', 0);
    expect(events).toHaveLength(0);

    // Next completed call measures against the last completed baseline (call 1)
    // and reports the real system change.
    observation.onLlmCallPrepared({
      ...preparedInput(messages),
      systemPrompt: 'You are a test.\nChanged before abort.',
    });
    settle('stop', 6_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.primaryCause).toBe('system');
    expect(events[0]?.changedPieces).toEqual(['system']);
    expect(events[0]?.prevCacheReadTokens).toBe(10_000);
    expect(events[0]?.cacheReadDropTokens).toBe(4_000);
  });

  it('observes actual wire cache_control markers through onPayload', async () => {
    const tracker = new SessionCacheBreakTracker();
    const events: CacheBreakDiagnosticEvent[] = [];
    const observation = createTurnLlmCallObservation({
      sessionId: 'session-wire',
      turnId: 'turn-wire',
      cacheBreakTracker: tracker,
      onCacheBreakDetected: (event) => events.push(event),
    });
    const messages = [{ role: 'user', content: 'hello', timestamp: 1 }];
    const wirePayload = (ttl: string | undefined) => ({
      model: 'minimax-m2.7',
      system: [
        {
          type: 'text',
          text: 'You are a test.',
          cache_control: { type: 'ephemeral', ...(ttl === undefined ? {} : { ttl }) },
        },
      ],
      tools: [
        {
          name: 'read',
          description: 'Read a file.',
          input_schema: { type: 'object' },
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }],
        },
      ],
    });
    const prepare = async (ttl: string | undefined): Promise<void> => {
      const hookResult = await Promise.resolve(
        observation.onLlmCallPrepared({
          ...preparedInput(messages),
          cacheRetention: 'short',
        }),
      );
      hookResult?.onPayload?.(wirePayload(ttl));
    };
    const settle = (cacheRead: number): void => {
      observation.afterLlmCall({
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          api: 'anthropic-messages',
          provider: 'minimax',
          model: 'minimax-m2.7',
          stopReason: 'stop',
          usage: {
            input: 1_000,
            output: 5,
            cacheRead,
            cacheWrite: 0,
            totalTokens: 1_000 + cacheRead + 5,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: 2,
        },
      } as Parameters<typeof observation.afterLlmCall>[0]);
    };

    await prepare('1h');
    settle(10_000);
    await prepare('1h');
    settle(8_001);
    expect(events).toHaveLength(0);

    // Only the wire-injected marker TTL changed; the prepared request is the
    // same and the cached-input drop clears the gate.
    await prepare(undefined);
    settle(6_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.primaryCause).toBe('cache_control');
    expect(events[0]?.changedPieces).toEqual(['cache_control']);
    expect(events[0]?.cacheReadDropTokens).toBe(2_001);
  });
});
