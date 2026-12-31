import { describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type Tool } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { readRequestPurpose } from '@mavis/agent-core/pi-turn-runner';
import { resolveCheckpointSharedPrefix } from '@mavis/harness/compaction';

import {
  SEGMENT_LEDGER_BLOCK,
  SEGMENT_MEDIA_BLOCK,
  SEGMENT_SUMMARY_HEADINGS_EN,
} from '../../../src/service/coordinator-text/index.js';
import { requestSegmentCheckpoint } from '../../../src/service/turn-system/compaction/segment/checkpoint-request.js';
import type { SegmentRecord, SegmentRecordFacts } from '../../../src/service/turn-system/compaction/segment/algorithm/contracts.js';

function makeModel(): Model<Api> {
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
  } as Model<Api>;
}

const VALID_CHECKPOINT_TEXT = [
  ...SEGMENT_SUMMARY_HEADINGS_EN.map((heading) => `## ${heading}\n- Did work [M1]`),
  `<${SEGMENT_LEDGER_BLOCK}>`,
  `</${SEGMENT_LEDGER_BLOCK}>`,
  `<${SEGMENT_MEDIA_BLOCK}>`,
  `</${SEGMENT_MEDIA_BLOCK}>`,
].join('\n');

function reply(model: Model<Api>, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: VALID_CHECKPOINT_TEXT }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 90,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
    ...overrides,
  };
}

const RECORDS: SegmentRecord[] = [
  {
    turnId: 't1',
    message: { role: 'user', content: 'hello', timestamp: 1 } as never,
  },
];

const FACTS: SegmentRecordFacts = {
  isDeltaBlock: () => false,
  displayMessageId: () => 'M1',
  attachmentAssetIds: () => [],
};

const CONTROL = {
  index: { entries: [] },
  activeLedger: [],
  writtenNotInHeader: [],
  assets: [],
  spaces: [],
  summaryBudgetTokens: 2000,
} as never;

const TOOLS: Tool[] = [
  { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } as never },
];

describe('requestSegmentCheckpoint cache prefix preservation', () => {
  it('preserves shared_prefix, exact high/xhigh effort, cacheRetention, headers, and sessionId', async () => {
    const model = makeModel();
    const calls: { opts: Record<string, unknown>; payload: Record<string, unknown>; context: unknown }[] = [];
    const payloadTransform = vi.fn(async (p: unknown) => ({
      ...(p as Record<string, unknown>),
      transformed: true,
    }));
    const streamFn: StreamFn = (async (m, ctx, opts) => {
      const base = {
        output_config: { effort: 'xhigh' },
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }] },
          { role: 'user', content: [{ type: 'text', text: 'control', cache_control: { type: 'ephemeral' } }] },
        ],
      };
      const payload = ((await opts?.onPayload?.(base, m)) ?? base) as Record<string, unknown>;
      calls.push({ opts: (opts ?? {}) as Record<string, unknown>, payload, context: ctx });
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: 'done', reason: 'stop', message: reply(model) });
        stream.end();
      });
      return stream;
    }) as StreamFn;

    const sharedPrefix = resolveCheckpointSharedPrefix({
      sessionId: 'sess-seg',
      model,
      checkpointRequestShape: 'shared_prefix',
      systemPrompt: 'exact main prompt',
      tools: TOOLS,
    })!;

    const result = await requestSegmentCheckpoint({
      sessionId: 'sess-seg',
      model,
      streamFn,
      thinkingLevel: 'xhigh',
      cacheRetention: 'long',
      maxOutputTokens: 4096,
      apiKey: 'sk-seg',
      headers: { 'X-Mavis-Session-Id': 'sess-seg', 'X-Extra': 'ok' },
      payloadTransform,
      sharedPrefix,
      records: RECORDS,
      facts: FACTS,
      control: CONTROL,
    });

    expect(result.shape).toBe('shared_prefix');
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.opts.sessionId).toBe('sess-seg');
    expect(call.opts.cacheRetention).toBe('long');
    expect(call.opts.reasoning).toBe('xhigh');
    expect(call.opts.apiKey).toBe('sk-seg');
    expect(call.opts.headers).toEqual({ 'X-Mavis-Session-Id': 'sess-seg', 'X-Extra': 'ok' });
    expect(readRequestPurpose(call.opts)).toBe('compaction');
    // Effort must NOT be lowered to 'low'
    expect(call.payload.output_config).toEqual({ effort: 'xhigh' });
    expect(call.payload.transformed).toBe(true);
    // Ephemeral control message must have cache_control stripped
    const msgs = call.payload.messages as { content: { cache_control?: unknown }[] }[];
    expect(msgs[0]?.content[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(msgs[1]?.content[0]?.cache_control).toBeUndefined();
  });

  it('falls back cleanly to deriveIsolatedRequest on tool_call and strips sessionId', async () => {
    const model = makeModel();
    const calls: Record<string, unknown>[] = [];
    const streamFn: StreamFn = (async (_m, _ctx, opts) => {
      calls.push((opts ?? {}) as Record<string, unknown>);
      const isFirst = calls.length === 1;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({
          type: 'done',
          reason: isFirst ? 'toolUse' : 'stop',
          message: isFirst
            ? reply(model, {
                stopReason: 'toolUse',
                content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: {} }],
              })
            : reply(model),
        });
        stream.end();
      });
      return stream;
    }) as StreamFn;

    const sharedPrefix = resolveCheckpointSharedPrefix({
      sessionId: 'sess-seg-2',
      model,
      checkpointRequestShape: 'shared_prefix',
      systemPrompt: 'exact main prompt',
      tools: TOOLS,
    })!;

    const result = await requestSegmentCheckpoint({
      sessionId: 'sess-seg-2',
      model,
      streamFn,
      thinkingLevel: 'high',
      cacheRetention: 'long',
      maxOutputTokens: 4096,
      headers: { 'X-Mavis-Session-Id': 'sess-seg-2' },
      sharedPrefix,
      records: RECORDS,
      facts: FACTS,
      control: CONTROL,
    });

    expect(result.shape).toBe('isolated');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.sessionId).toBe('sess-seg-2');
    expect(calls[0]?.cacheRetention).toBe('long');
    expect(calls[0]?.reasoning).toBe('high');
    expect(calls[1]?.sessionId).toBeUndefined();
    expect(calls[1]?.cacheRetention).toBe('none');
    expect((calls[1]?.headers as Record<string, string> | undefined)?.['X-Mavis-Session-Id']).toBeUndefined();
  });

  it('falls back cleanly to deriveIsolatedRequest on input overflow', async () => {
    const model = makeModel();
    const calls: Record<string, unknown>[] = [];
    const streamFn: StreamFn = (async (_m, _ctx, opts) => {
      calls.push((opts ?? {}) as Record<string, unknown>);
      const isFirst = calls.length === 1;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({
          type: 'done',
          reason: isFirst ? 'error' : 'stop',
          message: isFirst
            ? reply(model, {
                stopReason: 'error',
                errorMessage: 'prompt is too long: 250000 tokens > 200000 maximum',
              })
            : reply(model),
        });
        stream.end();
      });
      return stream;
    }) as StreamFn;

    const sharedPrefix = resolveCheckpointSharedPrefix({
      sessionId: 'sess-seg-overflow',
      model,
      checkpointRequestShape: 'shared_prefix',
      systemPrompt: 'exact main prompt',
      tools: TOOLS,
    })!;

    const result = await requestSegmentCheckpoint({
      sessionId: 'sess-seg-overflow',
      model,
      streamFn,
      thinkingLevel: 'high',
      cacheRetention: 'long',
      maxOutputTokens: 4096,
      headers: { 'X-Mavis-Session-Id': 'sess-seg-overflow' },
      sharedPrefix,
      records: RECORDS,
      facts: FACTS,
      control: CONTROL,
    });

    expect(result.shape).toBe('isolated');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.sessionId).toBeUndefined();
    expect(calls[1]?.cacheRetention).toBe('none');
  });
});
