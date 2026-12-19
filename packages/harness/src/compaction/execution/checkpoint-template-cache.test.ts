import { describe, expect, it, vi } from 'vitest';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Tool,
} from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createSessionRequestTemplate,
  readRequestPurpose,
} from '@mavis/agent-core/pi-turn-runner';

import { createCheckpointSession } from './checkpoint-provider.js';
import { resolveCheckpointSharedPrefix } from './checkpoint-shared-prefix.js';
import {
  createManualCompactionRequest,
  manualBaseRequestPlan,
  manualRequestPlans,
} from '../../agent-host/compaction/model/manual-compaction-request.js';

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

function doneReply(model: Model<Api>, text = '## Summary\nDone'): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 50,
      output: 10,
      cacheRead: 40,
      cacheWrite: 0,
      totalTokens: 60,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

const TOOLS: Tool[] = [
  { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } as never },
];

describe('Harness checkpoint template cache invariants', () => {
  it('same-model shared_prefix inherits cacheRetention, effort, headers, payloadTransform, and strips trailing cache_control', async () => {
    const model = makeModel();
    const calls: { opts: Record<string, unknown>; payload: Record<string, unknown> }[] = [];
    const transform = vi.fn(async (p: unknown) => ({ ...(p as object), fromTemplate: true }));
    const streamFn: StreamFn = (async (m, _ctx, opts) => {
      const raw = {
        max_tokens: opts?.maxTokens,
        thinking: { type: 'enabled', budget_tokens: 9_000 },
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'history', cache_control: { type: 'ephemeral' } }] },
          { role: 'user', content: [{ type: 'text', text: 'control', cache_control: { type: 'ephemeral' } }] },
        ],
      };
      const payload = ((await opts?.onPayload?.(raw, m)) ?? raw) as Record<string, unknown>;
      calls.push({ opts: (opts ?? {}) as Record<string, unknown>, payload });
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: 'done', reason: 'stop', message: doneReply(model) });
        stream.end();
      });
      return stream;
    }) as StreamFn;

    const template = createSessionRequestTemplate({
      model,
      sessionId: 'sess-harness',
      cacheRetention: 'long',
      thinkingLevel: 'xhigh',
      thinkingBudgets: { xhigh: 9_000 },
      systemPrompt: 'exact turn prompt',
      tools: TOOLS,
      headers: { 'X-Mavis-Session-Id': 'sess-harness', 'X-Turn': '1' },
      payloadTransform: transform,
      streamFn,
    });
    const sharedPrefix = resolveCheckpointSharedPrefix({
      sessionId: 'sess-harness',
      model,
      targetModelKey: 'anthropic/claude-sonnet-4-5',
      checkpointRequestShape: 'shared_prefix',
      systemPrompt: 'exact turn prompt',
      tools: TOOLS,
      cacheRetention: 'long',
      template,
    })!;

    const session = await createCheckpointSession({
      sessionId: 'sess-harness',
      model,
      providerInputLimit: 100_000,
      maxOutputTokens: 4_096,
      streamFn,
      thinkingLevel: 'xhigh',
      cacheRetention: 'long',
      template,
      sharedPrefix,
    });
    await session.generate({
      messages: [{ role: 'user', content: 'hello', timestamp: 1 } as never],
    });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.opts.sessionId).toBe('sess-harness');
    expect(call.opts.cacheRetention).toBe('long');
    expect(call.opts.reasoning).toBe('xhigh');
    expect(call.opts.headers).toEqual({ 'X-Mavis-Session-Id': 'sess-harness', 'X-Turn': '1' });
    expect(readRequestPurpose(call.opts)).toBe('compaction');
    expect(call.opts.maxTokens).toBe(9_001);
    expect(call.payload.max_tokens).toBe(9_001);
    expect(call.payload.fromTemplate).toBe(true);
    const msgs = call.payload.messages as { content: { cache_control?: unknown }[] }[];
    expect(msgs[0]?.content[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(msgs[1]?.content[0]?.cache_control).toBeUndefined();
  });

  it('returns undefined sharedPrefix and isolates when targetModelKey differs from template modelKey', () => {
    const turnModel = makeModel({ id: 'claude-sonnet-4-5' });
    const dedicatedModel = makeModel({ id: 'claude-haiku-4-5' });
    const template = createSessionRequestTemplate({
      model: turnModel,
      sessionId: 'sess-turn',
      cacheRetention: 'long',
      thinkingLevel: 'high',
      systemPrompt: 'turn prompt',
      tools: TOOLS,
      streamFn: (() => {
        throw new Error('unused');
      }) as StreamFn,
    });

    const prefix = resolveCheckpointSharedPrefix({
      sessionId: 'sess-turn',
      model: turnModel,
      targetModelKey: `${dedicatedModel.provider}/${dedicatedModel.id}`,
      checkpointRequestShape: 'shared_prefix',
      systemPrompt: 'turn prompt',
      tools: TOOLS,
      template,
    });
    expect(prefix).toBeUndefined();
  });

  it('manualRequestPlans uses auxiliaryPayloadTransform and forces isolated shape for a different dedicated model', () => {
    const turnModel = makeModel({ id: 'claude-sonnet-4-5' });
    const dedicatedModel = makeModel({ id: 'claude-haiku-4-5' });
    const mainTransform = vi.fn();
    const auxTransform = vi.fn();
    const dedicatedTransform = vi.fn();
    const dummyStream = (() => {
      throw new Error('unused');
    }) as StreamFn;

    const base = manualBaseRequestPlan({
      input: {
        lease: {
          sessionId: 'sess-manual',
          turnId: 't-manual',
          signal: new AbortController().signal,
        } as never,
      },
      messages: [],
      preparation: {
        llm: {
          model: turnModel,
          maxTokens: 8192,
          cacheRetention: 'long',
          headers: { 'X-Mavis-Session-Id': 'sess-manual' },
          payloadTransform: mainTransform,
          auxiliaryPayloadTransform: auxTransform,
        },
      } as never,
      thinkingLevel: 'high',
      streamFn: dummyStream,
      payloadTransform: mainTransform,
      providerContext: {
        systemPrompt: 'turn sys',
        tools: TOOLS,
      },
    });

    const { turnRequestPlan, dedicatedRequestPlan } = manualRequestPlans({
      base,
      turnRequestShape: 'shared_prefix',
      turnMaxRequestBodyBytes: 1_000_000,
      binding: {
        model: dedicatedModel,
        streamFn: dummyStream,
        thinkingLevel: 'low',
        cacheRetention: 'none',
        payloadTransform: dedicatedTransform,
      },
    });

    const turnReq = createManualCompactionRequest(turnRequestPlan);
    expect(turnReq.payloadTransform).toBe(auxTransform);
    expect(turnReq.cacheRetention).toBe('long');
    expect(turnReq.checkpointRequestShape).toBe('shared_prefix');

    const dedicatedReq = createManualCompactionRequest(dedicatedRequestPlan!);
    expect(dedicatedReq.payloadTransform).toBe(dedicatedTransform);
    expect(dedicatedReq.checkpointRequestShape).toBeUndefined();
    expect(dedicatedReq.systemPrompt).toBeUndefined();
    expect(dedicatedReq.tools).toBeUndefined();
  });
});
