import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
} from '@earendil-works/pi-ai';
import { withLLMRetry } from '@mavis/agent-core/pi-turn-runner';
import { formatByokErrorAttribution } from '@mavis/shared/byok-error-attribution';
import { describe, expect, it, vi } from 'vitest';

import { classifyGenericFailure, failureEvidence } from '../byok-keys/failure-rules.js';
import { ByokApiKeysRestingError, createByokKeyLifecycle } from '../byok-keys/key-lifecycle.js';
import { ByokKeyPool } from '../byok-keys/key-pool.js';

function fakeModel(): Model<'openai-completions'> {
  return {
    id: 'gpt-test',
    name: 'GPT Test',
    api: 'openai-completions',
    provider: 'custom_provider:work',
    baseUrl: 'https://api.example.test/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };
}

function makeAssistantMessage(
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'hello' }],
    api: 'openai-completions',
    provider: 'custom_provider:work',
    model: 'gpt-test',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
    ...overrides,
  };
}

function successStream(text = 'ok'): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const final = makeAssistantMessage({ content: [{ type: 'text', text }] });
  queueMicrotask(() => {
    stream.push({ type: 'start', partial: final });
    stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: final });
    stream.push({ type: 'done', reason: 'stop', message: final });
  });
  return stream;
}

function errorStream(errorMessage: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const final = makeAssistantMessage({
    content: [],
    stopReason: 'error',
    errorMessage,
  });
  queueMicrotask(() => {
    stream.push({ type: 'error', reason: 'error', error: final });
  });
  return stream;
}

describe('classifyGenericFailure (byok-keys/failure-rules)', () => {
  const now = 1_750_000_000_000;

  it('classifies auth, rate-limit, quota, credit, overflow, model, and network failures', () => {
    const auth401 = classifyGenericFailure(
      failureEvidence({ response: { status: 401, headers: {} } }),
      now,
    );
    expect(auth401.kind).toBe('credential');

    const forbidden403 = classifyGenericFailure(
      failureEvidence({
        response: { status: 403, headers: {} },
        final: makeAssistantMessage({ stopReason: 'error', errorMessage: 'Invalid API key' }),
      }),
      now,
    );
    expect(forbidden403.kind).toBe('other');

    const model403 = classifyGenericFailure(
      failureEvidence({
        response: { status: 403, headers: {} },
        final: makeAssistantMessage({
          stopReason: 'error',
          errorMessage: 'Model gpt-5 is not supported',
        }),
      }),
      now,
    );
    expect(model403.kind).toBe('model');

    const rate429 = classifyGenericFailure(
      failureEvidence({
        response: {
          status: 429,
          headers: { 'retry-after': '120' },
        },
        final: makeAssistantMessage({ stopReason: 'error', errorMessage: 'Too many requests' }),
      }),
      now,
    );
    expect(rate429.kind).toBe('rate-limit');
    expect(rate429.status).toBe(429);
    expect(rate429.retryAtMs).toBe(now + 120_000);

    const credit402 = classifyGenericFailure(
      failureEvidence({
        response: { status: 402, headers: {} },
        final: makeAssistantMessage({ stopReason: 'error', errorMessage: 'Insufficient balance' }),
      }),
      now,
    );
    expect(credit402.kind).toBe('credit');

    const overflow400 = classifyGenericFailure(
      failureEvidence({
        response: { status: 400, headers: {} },
        final: makeAssistantMessage({
          stopReason: 'error',
          errorMessage: 'context_length_exceeded',
        }),
      }),
      now,
    );
    expect(overflow400.kind).toBe('overflow');

    const server503 = classifyGenericFailure(
      failureEvidence({ response: { status: 503, headers: {} } }),
      now,
    );
    expect(server503.kind).toBe('network');
  });

  it('parses reset timestamps and try-again durations within the 7-day horizon', () => {
    const resetSec = Math.floor((now + 300_000) / 1_000);
    const quota = classifyGenericFailure(
      failureEvidence({
        response: { status: 429, headers: {} },
        final: makeAssistantMessage({
          stopReason: 'error',
          errorMessage: `{"resets_at": ${resetSec}}`,
        }),
      }),
      now,
    );
    expect(quota.kind).toBe('quota');
    expect(quota.retryAtMs).toBe(resetSec * 1_000);

    const tryAgain = classifyGenericFailure(
      failureEvidence({
        response: { status: 429, headers: {} },
        final: makeAssistantMessage({
          stopReason: 'error',
          errorMessage: 'Rate limit exceeded, try again in 2h 15m',
        }),
      }),
      now,
    );
    expect(tryAgain.retryAtMs).toBe(now + (2 * 60 + 15) * 60_000);
  });
});

describe('createByokKeyLifecycle with withLLMRetry', () => {
  it('immediately rotates to the next key on 401/429 and marks the winning key served', async () => {
    const now = 1_750_000_000_000;
    const pool = new ByokKeyPool(() => now);
    const keys = [
      { id: 'k_one', value: 'sk-key-one-11111111' },
      { id: 'k_two', value: 'sk-key-two-22222222' },
    ];
    const seenKeys: string[] = [];
    const sleep = vi.fn(async () => {});

    const inner = (async (model, _context, options) => {
      seenKeys.push(String(options?.apiKey));
      if (options?.apiKey === 'sk-key-one-11111111') {
        await options?.onResponse?.(
          { status: 429, headers: { 'retry-after': '180' } },
          model,
        );
        return errorStream('429 Too Many Requests');
      }
      return successStream('rotated-ok');
    }) as StreamFn;

    const lifecycle = createByokKeyLifecycle({
      pool,
      providerKey: 'work',
      providerName: 'custom_provider:work',
      keys,
    });
    const wrapped = withLLMRetry(inner, {
      sessionId: 's1',
      turnId: 't1',
      scope: 'agent',
      lifecycle,
      sleep,
      nowMs: () => now,
    });

    const stream = await wrapped(fakeModel(), { messages: [] }, {});
    const final = await stream.result();

    expect(final.stopReason).toBe('stop');
    expect(seenKeys).toEqual(['sk-key-one-11111111', 'sk-key-two-22222222']);
    expect(sleep).toHaveBeenCalledWith(0, expect.anything());
    expect(pool.rest('work', 'k_one')).toEqual({
      reason: 'rate',
      until: now + 180_000,
      status: 429,
    });
    expect(pool.resting('work', 'k_two')).toBe(false);
  });

  it('unwraps BYOK error envelopes with escaped unicode JSON errors and rests the key', async () => {
    const now = 1_750_000_000_000;
    const pool = new ByokKeyPool(() => now);
    const keys = [
      { id: 'k_one', value: 'sk-key-one-11111111' },
      { id: 'k_two', value: 'sk-key-two-22222222' },
    ];
    const wrappedError = formatByokErrorAttribution({
      errorCode: 500,
      providerId: 'custom_provider:work',
      detail: '429 {"error":{"message":"\\u4f59\\u989d\\u4e0d\\u8db3"}}',
    });
    const inner = (async (_model, _context, options) => {
      if (options?.apiKey === 'sk-key-one-11111111') {
        return errorStream(wrappedError);
      }
      return successStream('recovered');
    }) as StreamFn;

    const lifecycle = createByokKeyLifecycle({
      pool,
      providerKey: 'work',
      providerName: 'custom_provider:work',
      keys,
    });
    const wrapped = withLLMRetry(inner, {
      sessionId: 's1',
      turnId: 't1',
      scope: 'agent',
      lifecycle,
      sleep: async () => {},
      nowMs: () => now,
    });

    const stream = await wrapped(fakeModel(), { messages: [] }, {});
    const final = await stream.result();
    expect(final.stopReason).toBe('stop');
    expect(pool.rest('work', 'k_one')?.reason).toBe('quota');
    expect(pool.rest('work', 'k_one')?.status).toBe(429);
  });

  it('throws ByokApiKeysRestingError when all keys are resting for auth', async () => {
    const now = 1_750_000_000_000;
    const pool = new ByokKeyPool(() => now);
    const keys = [
      { id: 'k_one', value: 'sk-key-one-11111111' },
      { id: 'k_two', value: 'sk-key-two-22222222' },
    ];
    pool.restKey('work', 'k_one', 'auth', { status: 401 });
    pool.restKey('work', 'k_two', 'auth', { status: 401 });

    const lifecycle = createByokKeyLifecycle({
      pool,
      providerKey: 'work',
      providerName: 'custom_provider:work',
      keys,
    });
    const inner = vi.fn() as unknown as StreamFn;
    const wrapped = withLLMRetry(inner, {
      sessionId: 's1',
      turnId: 't1',
      scope: 'agent',
      lifecycle,
    });

    await expect(wrapped(fakeModel(), { messages: [] }, {})).rejects.toMatchObject({
      name: 'ByokApiKeysRestingError',
      code: 'BYOK_API_KEYS_RESTING',
      provider: 'custom_provider:work',
      until: now + 60_000,
    });
    expect(inner).not.toHaveBeenCalled();
  });

  it('probes the earliest non-auth resting key when every key is resting for rate/quota', async () => {
    const now = 1_750_000_000_000;
    const pool = new ByokKeyPool(() => now);
    const keys = [
      { id: 'k_one', value: 'sk-key-one-11111111' },
      { id: 'k_two', value: 'sk-key-two-22222222' },
    ];
    pool.restKey('work', 'k_one', 'quota', { until: now + 600_000 });
    pool.restKey('work', 'k_two', 'rate', { until: now + 120_000 });

    const used: string[] = [];
    const inner = (async (_model, _context, options) => {
      used.push(String(options?.apiKey));
      return successStream('probe-succeeded');
    }) as StreamFn;

    const lifecycle = createByokKeyLifecycle({
      pool,
      providerKey: 'work',
      providerName: 'custom_provider:work',
      keys,
    });
    const wrapped = withLLMRetry(inner, {
      sessionId: 's1',
      turnId: 't1',
      scope: 'agent',
      lifecycle,
    });

    const stream = await wrapped(fakeModel(), { messages: [] }, {});
    const final = await stream.result();
    await new Promise((r) => setTimeout(r, 0));

    expect(final.stopReason).toBe('stop');
    expect(used).toEqual(['sk-key-two-22222222']);
    expect(pool.resting('work', 'k_two')).toBe(false);
    expect(pool.resting('work', 'k_one')).toBe(true);
  });

  it('does not rest keys on non-rotatable errors like 400 context overflow', async () => {
    const now = 1_750_000_000_000;
    const pool = new ByokKeyPool(() => now);
    const keys = [
      { id: 'k_one', value: 'sk-key-one-11111111' },
      { id: 'k_two', value: 'sk-key-two-22222222' },
    ];
    const inner = (async (model, _context, options) => {
      options?.onProviderError?.({ status: 400, message: 'context_length_exceeded' }, model);
      return errorStream('400 context_length_exceeded');
    }) as StreamFn;

    const lifecycle = createByokKeyLifecycle({
      pool,
      providerKey: 'work',
      providerName: 'custom_provider:work',
      keys,
    });
    const wrapped = withLLMRetry(inner, {
      sessionId: 's1',
      turnId: 't1',
      scope: 'agent',
      lifecycle,
      sleep: async () => {},
    });

    const stream = await wrapped(fakeModel(), { messages: [] }, {});
    const final = await stream.result();

    expect(final.stopReason).toBe('error');
    expect(pool.resting('work', 'k_one')).toBe(false);
    expect(pool.resting('work', 'k_two')).toBe(false);
    expect(new ByokApiKeysRestingError('work', undefined).code).toBe('BYOK_API_KEYS_RESTING');
  });
});
