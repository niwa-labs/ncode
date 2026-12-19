import { describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream, normalizeContext, type Api, type AssistantMessage, type Model, type Tool } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';

import {
  composeStreamFn,
  createRequestFork,
  createSessionRequestTemplate,
  deriveForkedRequest,
  deriveIsolatedRequest,
  enforceThinkingBudgetMaxTokens,
  readRequestPurpose,
  resolveExplicitCacheRetention,
  rewriteSessionIdHeader,
  stampRequestPurpose,
  stripCacheControlFromAppendedMessages,
  TURN_REQUEST_PHASE,
} from '../../../src/pi-turn-runner/index.js';

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5',
    api: 'anthropic-messages',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
    ...overrides,
  } as Model<Api>;
}

function doneMessage(model: Model<Api>, text = 'ok'): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

function mockStream(model: Model<Api>, capture?: (args: { model: Model<Api>; context: unknown; options: Record<string, unknown> }) => void): StreamFn {
  return (async (m, ctx, opts) => {
    capture?.({ model: m, context: ctx, options: (opts ?? {}) as Record<string, unknown> });
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'done', reason: 'stop', message: doneMessage(model) });
      stream.end();
    });
    return stream;
  }) as StreamFn;
}

const TOOLS: Tool[] = [
  { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } as never },
  { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: {} } as never },
];

describe('resolveExplicitCacheRetention', () => {
  it('follows explicit -> PI_CACHE_RETENTION -> short precedence', () => {
    expect(resolveExplicitCacheRetention({ explicit: 'none', env: { PI_CACHE_RETENTION: 'long' } })).toBe('none');
    expect(resolveExplicitCacheRetention({ explicit: 'long', env: { PI_CACHE_RETENTION: 'short' } })).toBe('long');
    expect(resolveExplicitCacheRetention({ env: { PI_CACHE_RETENTION: 'long' } })).toBe('long');
    expect(resolveExplicitCacheRetention({ env: { PI_CACHE_RETENTION: 'short' } })).toBe('short');
    expect(resolveExplicitCacheRetention({ env: {} })).toBe('short');
  });

  it('clamps long down to short when model.compat.supportsLongCacheRetention is false', () => {
    const model = makeModel({ compat: { supportsLongCacheRetention: false } as never });
    expect(resolveExplicitCacheRetention({ explicit: 'long', model })).toBe('short');
    expect(resolveExplicitCacheRetention({ env: { PI_CACHE_RETENTION: 'long' }, model })).toBe('short');
    expect(resolveExplicitCacheRetention({ explicit: 'none', model })).toBe('none');
  });
});

describe('SessionRequestTemplate + deriveForkedRequest', () => {
  it('freezes the template and inherits every cache-relevant field verbatim at high/xhigh effort', async () => {
    const model = makeModel();
    const baseTransform = vi.fn(async (payload: unknown) => payload);
    const streamFn = mockStream(model);
    const template = createSessionRequestTemplate({
      generation: 7,
      model,
      sessionId: 'sess-main',
      cacheRetention: 'long',
      thinkingLevel: 'xhigh',
      thinkingBudgets: { xhigh: 10_000 },
      thinkingRequestPatch: { thinking: { type: 'enabled' } },
      systemPrompt: 'exact system prompt',
      tools: TOOLS,
      headers: { 'X-Mavis-Session-Id': 'sess-main', 'X-Custom': 'val' },
      apiKey: 'sk-test',
      maxTokens: 16_384,
      samplingParams: { top_p: 0.9 },
      payloadTransform: baseTransform,
      turnPhaseHeader: 'X-Mavis-Phase',
      streamFn,
    });

    expect(Object.isFrozen(template)).toBe(true);
    expect(Object.isFrozen(template.headers)).toBe(true);
    expect(Object.isFrozen(template.tools)).toBe(true);
    expect(template.modelKey).toBe('anthropic/claude-sonnet-4-5');
    expect(template.cacheRetention).toBe('long');

    const derived = deriveForkedRequest(template, {
      purpose: 'compaction',
      messages: [{ role: 'user', content: 'summarize', timestamp: 1 }],
      maxTokens: 4_096, // below thinkingBudget + 1 (10_001)
      turnPhase: 'compaction',
    });

    expect(derived.kind).toBe('forked');
    expect(derived.model).toBe(model);
    expect(derived.options.sessionId).toBe('sess-main');
    expect(derived.options.cacheRetention).toBe('long');
    expect(derived.options.reasoning).toBe('xhigh');
    expect(derived.options.thinkingBudgets).toEqual({ xhigh: 10_000 });
    expect(derived.options.apiKey).toBe('sk-test');
    expect(derived.options.headers).toEqual({ 'X-Mavis-Session-Id': 'sess-main', 'X-Custom': 'val' });
    expect(derived.options.samplingParams).toEqual({ top_p: 0.9 });
    // Anthropic thinking-budget guard prevents clamping maxTokens below budget + 1
    expect(derived.options.maxTokens).toBe(10_001);
    expect(readRequestPurpose(derived.options)).toBe('compaction');

    // System prompt and tools match template verbatim
    const sys = derived.context?.messages.find((m) => m.role === 'system');
    expect(sys).toMatchObject({ content: 'exact system prompt', toolsAdded: TOOLS });

    // skipCacheWrite strips cache_control ONLY from trailing appended message(s)
    const payload = {
      max_tokens: 4_096,
      thinking: { type: 'enabled', budget_tokens: 10_000 },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'history', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: [{ type: 'text', text: 'summarize', cache_control: { type: 'ephemeral' } }] },
      ],
    };
    const transformed = (await derived.options.onPayload?.(payload, model)) as typeof payload;
    expect(baseTransform).toHaveBeenCalledTimes(1);
    expect(transformed.messages[0]?.content[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(transformed.messages[1]?.content[0]?.cache_control).toBeUndefined();
    expect(transformed.max_tokens).toBe(10_001);
  });

  it('rejects purpose "agent" on derived requests', () => {
    const template = createSessionRequestTemplate({
      model: makeModel(),
      sessionId: 'sess-main',
      systemPrompt: 'sys',
      streamFn: mockStream(makeModel()),
    });
    expect(() =>
      deriveForkedRequest(template, { purpose: 'agent' as never }),
    ).toThrow(/cannot use purpose "agent"/);
    expect(() =>
      deriveIsolatedRequest({ model: makeModel() }, { purpose: 'agent' as never }),
    ).toThrow(/cannot use purpose "agent"/);
  });
});

describe('deriveIsolatedRequest', () => {
  it('aligns BOTH sessionId and X-Mavis-Session-Id when cacheKeySuffix is set', async () => {
    const targetModel = makeModel({ id: 'advisor-model', provider: 'anthropic' });
    const targetTransform = vi.fn(async (p: unknown) => ({ ...(p as object), target: true }));
    let capturedOpts: Record<string, unknown> | undefined;
    const derived = deriveIsolatedRequest(
      {
        model: targetModel,
        headers: { 'X-Mavis-Session-Id': 'sess-main', 'X-Trace': 't1' },
        cacheRetention: 'long',
        thinkingLevel: 'high',
        payloadTransform: targetTransform,
        turnPhaseHeader: 'X-Mavis-Phase',
        streamFn: mockStream(targetModel, ({ options }) => {
          capturedOpts = options;
        }),
      },
      {
        purpose: 'advisor',
        baseSessionId: 'sess-main',
        cacheKeySuffix: 'advisor',
        forbiddenSessionId: 'sess-main',
        turnPhase: 'iteration',
        messages: [{ role: 'user', content: 'review', timestamp: 1 }],
      },
    );

    expect(derived.options.sessionId).toBe('sess-main:advisor');
    expect(derived.options.headers?.['X-Mavis-Session-Id']).toBe('sess-main:advisor');
    expect(derived.options.headers?.['X-Trace']).toBe('t1');
    expect(derived.options.cacheRetention).toBe('long');
    expect(derived.options.reasoning).toBe('high');
    expect(readRequestPurpose(derived.options)).toBe('advisor');

    const payload = await derived.options.onPayload?.({ foo: 1 }, targetModel);
    expect(targetTransform).toHaveBeenCalledTimes(1);
    expect(payload).toEqual({ foo: 1, target: true });

    await (await derived.streamFn(derived.model, derived.context!, derived.options)).result();
    expect(capturedOpts?.headers).toMatchObject({
      'X-Mavis-Session-Id': 'sess-main:advisor',
      'X-Mavis-Phase': 'iteration',
    });
    expect(Reflect.get(capturedOpts!, TURN_REQUEST_PHASE)).toBe('iteration');
  });

  it('omits sessionId and strips X-Mavis-Session-Id when cacheRetention is none without suffix', () => {
    const derived = deriveIsolatedRequest(
      {
        model: makeModel(),
        headers: { 'x-mavis-session-id': 'sess-main', 'X-Keep': '1' },
        streamFn: mockStream(makeModel()),
      },
      {
        purpose: 'compaction',
        baseSessionId: 'sess-main',
        cacheRetention: 'none',
        forbiddenSessionId: 'sess-main',
      },
    );

    expect(derived.options.sessionId).toBeUndefined();
    expect(derived.options.cacheRetention).toBe('none');
    expect(derived.options.headers).toEqual({ 'X-Keep': '1' });
  });

  it('strips static X-Mavis-Session-Id baked into a pre-composed streamFn on isolated calls', async () => {
    const model = makeModel();
    let seenHeaders: Record<string, unknown> | undefined;
    const preComposed = composeStreamFn({
      model,
      headers: { 'X-Mavis-Session-Id': 'sess-main', 'X-Static': 'kept' },
      streamFn: mockStream(model, ({ options }) => {
        seenHeaders = options?.headers as Record<string, unknown> | undefined;
      }),
    });
    const derived = deriveIsolatedRequest(
      {
        model,
        headers: { 'X-Mavis-Session-Id': 'sess-main', 'X-Static': 'kept' },
        streamFn: preComposed,
      },
      {
        purpose: 'compaction',
        cacheRetention: 'none',
        forbiddenSessionId: 'sess-main',
        messages: [{ role: 'user', content: 'compact', timestamp: 1 }],
      },
    );

    expect(derived.options.headers).toEqual({ 'X-Static': 'kept' });
    await (await derived.streamFn(derived.model, derived.context!, derived.options)).result();
    expect(seenHeaders).toEqual({ 'X-Static': 'kept' });
  });

  it('replaces differently-cased static x-mavis-session-id without duplicate keys', async () => {
    const model = makeModel();
    let seenHeaders: Record<string, unknown> | undefined;
    const preComposed = composeStreamFn({
      model,
      headers: { 'x-mavis-session-id': 'sess-main', 'X-Static': 'kept' },
      streamFn: mockStream(model, ({ options }) => {
        seenHeaders = options?.headers as Record<string, unknown> | undefined;
      }),
    });
    const stream = await preComposed(
      model,
      normalizeContext({ messages: [{ role: 'user', content: 'aux', timestamp: 1 }] }),
      { headers: { 'X-Mavis-Session-Id': 'sess-main:aux' } },
    );
    await stream.result();
    expect(seenHeaders).toEqual({ 'X-Static': 'kept', 'X-Mavis-Session-Id': 'sess-main:aux' });
  });

  it('throws if sessionId leaks the forbidden bare Turn sessionId', () => {
    expect(() =>
      deriveIsolatedRequest(
        { model: makeModel(), streamFn: mockStream(makeModel()) },
        {
          purpose: 'compaction',
          sessionId: 'sess-main',
          forbiddenSessionId: 'sess-main',
        },
      ),
    ).toThrow(/must not equal the bare Turn sessionId/);
  });
});

describe('createRequestFork budget-thinking and purpose guards', () => {
  it('stamps purpose compaction and guards maxTokens against thinkingBudgets', async () => {
    const model = makeModel();
    let forkOptions: Record<string, unknown> | undefined;
    let forkPayload: Record<string, unknown> | undefined;
    const baseStream: StreamFn = (async (m, _ctx, opts) => {
      if (readRequestPurpose(opts) === 'compaction') {
        forkOptions = (opts ?? {}) as Record<string, unknown>;
      }
      const raw = {
        max_tokens: opts?.maxTokens,
        thinking: { type: 'enabled', budget_tokens: 8_000 },
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] },
          ...(readRequestPurpose(opts) === 'compaction'
            ? [{ role: 'user', content: [{ type: 'text', text: 'sum', cache_control: { type: 'ephemeral' } }] }]
            : []),
        ],
      };
      const transformed = (await opts?.onPayload?.(raw, m)) ?? raw;
      if (readRequestPurpose(opts) === 'compaction') {
        forkPayload = transformed as Record<string, unknown>;
      }
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: 'done', reason: 'stop', message: doneMessage(model) });
        stream.end();
      });
      return stream;
    }) as StreamFn;

    const fork = createRequestFork(
      baseStream,
      model,
      normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }),
      {
        sessionId: 'sess-fork',
        cacheRetention: 'long',
        reasoning: 'high',
        thinkingBudgets: { high: 8_000 },
        maxTokens: 16_384,
      },
    );
    await (await fork.main()).result();
    await (await fork.stream(1, 'sum', undefined, 2_000)).result();

    expect(forkOptions).toBeDefined();
    expect(readRequestPurpose(forkOptions)).toBe('compaction');
    expect(forkOptions?.cacheRetention).toBe('long');
    expect(forkOptions?.sessionId).toBe('sess-fork');
    expect(forkOptions?.reasoning).toBe('high');
    expect(forkOptions?.maxTokens).toBe(8_001);
    expect((forkPayload?.messages as { content: { cache_control?: unknown }[] }[])[1]?.content[0]?.cache_control).toBeUndefined();
    expect(forkPayload?.max_tokens).toBe(8_001);
  });
});

describe('helper functions', () => {
  it('rewrites and strips X-Mavis-Session-Id case-insensitively', () => {
    expect(rewriteSessionIdHeader({ 'x-mavis-session-id': 'old', A: '1' }, 'new:advisor')).toEqual({
      'x-mavis-session-id': 'new:advisor',
      A: '1',
    });
    expect(rewriteSessionIdHeader({ 'X-Mavis-Session-Id': 'old', A: '1' }, undefined)).toEqual({
      A: '1',
    });
    expect(rewriteSessionIdHeader({ A: '1' }, 's:advisor')).toEqual({
      A: '1',
      'X-Mavis-Session-Id': 's:advisor',
    });
  });

  it('enforceThinkingBudgetMaxTokens raises clamped values to budget + 1', () => {
    expect(enforceThinkingBudgetMaxTokens(1024, 'high', { high: 5000 })).toBe(5001);
    expect(enforceThinkingBudgetMaxTokens(8000, 'high', { high: 5000 })).toBe(8000);
    expect(enforceThinkingBudgetMaxTokens(1024, 'off', { high: 5000 })).toBe(1024);
  });

  it('stripCacheControlFromAppendedMessages only touches trailing messages', () => {
    const payload = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: [{ type: 'text', text: 'b', cache_control: { type: 'ephemeral' } }] },
      ],
    };
    expect(stripCacheControlFromAppendedMessages(payload, 1)).toBe(true);
    expect(payload.messages[0]?.content[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(payload.messages[1]?.content[0]?.cache_control).toBeUndefined();
  });

  it('stampRequestPurpose keeps purpose enumerable for spreads', () => {
    const opts = stampRequestPurpose({ sessionId: 's1' }, 'compaction');
    const copy = { ...opts };
    expect(readRequestPurpose(copy)).toBe('compaction');
    expect(JSON.stringify(copy)).toBe('{"sessionId":"s1"}');
  });
});
