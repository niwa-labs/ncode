import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Model } from '@earendil-works/pi-ai';

import { AutomaticContextCompactor } from '../automatic-context-compactor.js';
import { projectRequestMedia } from './request-projection/request-media-projection.js';
import {
  createIncrementalHistoryHasher,
  hashHistoryMessages,
} from '../../agent-host/history/incremental-sha256.js';
import { fitsReminderInFinalRequest } from '../../agent-host/runner/reminder/reminder-admission.js';
import { ContextUsageAnchorState } from './usage-anchor.js';
import {
  measureMessagesSerializedBytes,
  measureObjectSerializedBytes,
  measureRequestSerializedBytes,
} from './serialized-bytes.js';

const testModel: Model<'anthropic-messages'> = {
  id: 'model-media-test',
  name: 'Model Media Test',
  api: 'anthropic-messages',
  provider: 'test',
  baseUrl: 'https://example.invalid',
  reasoning: false,
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 4_096,
};

function makeScreenshotRounds(count: number, imageBytes: number): AgentMessage[] {
  return Array.from({ length: count }, (_, index): AgentMessage[] => {
    const id = `shot-${index}`;
    return [
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id, name: 'screenshot', arguments: {} }],
        provider: 'test',
        api: 'anthropic-messages',
        model: testModel.id,
        stopReason: 'toolUse',
        timestamp: index * 2 + 1,
      } as unknown as AgentMessage,
      {
        role: 'toolResult',
        toolCallId: id,
        toolName: 'screenshot',
        content: [{ type: 'image', data: 'A'.repeat(imageBytes), mimeType: 'image/png' }],
        isError: false,
        timestamp: index * 2 + 2,
      } as AgentMessage,
    ];
  }).flat();
}

describe('per-message serialized byte sizing (P0-5)', () => {
  it('matches Buffer.byteLength(JSON.stringify(...), utf8) byte-for-byte on normal and unicode payloads', () => {
    const boundaryText = `${'x'.repeat(65_535)}😀${'y'.repeat(100)}\n\t"quoted"\\slash`;
    const messages = [
      { role: 'user', content: [{ type: 'text', text: boundaryText }], timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: '你好世界 🚀' }], timestamp: 2 },
      undefined,
      { role: 'custom', createdAt: new Date('2026-12-09T00:00:00.000Z'), extra: undefined },
    ];
    const request = {
      systemPrompt: 'System prompt — 测试',
      tools: [{ name: 'read', parameters: { type: 'object' } }],
      messages,
    };

    expect(measureMessagesSerializedBytes([])).toBe(2);
    expect(measureMessagesSerializedBytes(messages)).toBe(
      Buffer.byteLength(JSON.stringify(messages), 'utf8'),
    );
    expect(measureRequestSerializedBytes(request)).toBe(
      Buffer.byteLength(JSON.stringify(request), 'utf8'),
    );
    expect(measureObjectSerializedBytes(request)).toBe(
      Buffer.byteLength(JSON.stringify(request), 'utf8'),
    );
  });

  it('falls back to streaming measurement without throwing when JSON.stringify hits RangeError', () => {
    const payload = {
      role: 'user',
      content: [
        { type: 'text', text: `${'a'.repeat(65_535)}😀tail` },
        { type: 'image', data: 'B'.repeat(70_000), mimeType: 'image/png' },
      ],
      nested: { count: 42, ok: true, empty: null, skipped: undefined },
    };
    const expected = Buffer.byteLength(JSON.stringify([payload]), 'utf8');

    const originalStringify = JSON.stringify;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown, ...rest: unknown[]) => {
      if (value === payload) {
        throw new RangeError('Invalid string length');
      }
      return (originalStringify as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify);

    try {
      expect(measureMessagesSerializedBytes([payload])).toBe(expected);
      expect(measureObjectSerializedBytes({ messages: [payload], tag: 'ok' })).toBe(
        Buffer.byteLength(originalStringify({ messages: [payload], tag: 'ok' }), 'utf8'),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('fails closed with TypeError on circular structures', () => {
    const circular: Record<string, unknown> = { role: 'user' };
    circular.self = circular;
    expect(() => measureMessagesSerializedBytes([circular])).toThrow(TypeError);
  });
});

describe('compaction and reminder request-media projection alignment (P0-5)', () => {
  it('excludes historical images outside the media window from compaction trigger and reminder admission', () => {
    // 10 historical screenshots * 80 KiB = ~800 KiB raw (> 200 KiB byte budget),
    // but request-media projection keeps only the active window fitting inside ~133 KiB.
    const messages = makeScreenshotRounds(10, 80_000);
    const maxSerializedInputBytes = 200_000;

    expect(measureMessagesSerializedBytes(messages)).toBeGreaterThan(maxSerializedInputBytes);

    const projected = projectRequestMedia({
      sessionId: 'sess-proj-1',
      messages,
      model: testModel,
      maxSerializedInputBytes,
    }).messages;
    expect(measureMessagesSerializedBytes(projected)).toBeLessThanOrEqual(maxSerializedInputBytes);

    const compactor = new AutomaticContextCompactor(undefined, undefined, undefined, {});
    const probe = compactor.probeBeforeLlm({
      sessionId: 'sess-proj-1',
      phase: 'initial',
      messages,
      model: testModel,
      thinkingLevel: 'off',
      maxSerializedInputBytes,
    });
    expect(probe.shouldStart).toBe(false);

    const anchor = new ContextUsageAnchorState();
    const reminderMarker: AgentMessage = {
      role: 'custom',
      customType: 'test_reminder',
      content: '<system-reminder>keep going</system-reminder>',
      display: false,
      timestamp: 999,
    } as AgentMessage;
    expect(
      fitsReminderInFinalRequest(
        {
          sessionId: 'sess-proj-1',
          turnId: 'turn-1',
          phase: 'iteration',
          messages,
          canonicalMessages: messages,
          model: testModel,
          thinkingLevel: 'off',
          maxSerializedInputBytes,
        },
        reminderMarker,
        anchor,
      ),
    ).toBe(true);
  });
});

describe('incremental SHA-256 history hasher (P0-5)', () => {
  it('produces identical sha256 digest to full-array JSON.stringify and honors toJSON()', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'hello 🌍' }], at: new Date(1_700_000_000_000) },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'x'.repeat(20_000) }],
        custom: {
          toJSON() {
            return { serialized: true, ignored: undefined };
          },
        },
      },
      undefined,
    ];

    const expected = `sha256:${createHash('sha256').update(JSON.stringify(messages), 'utf8').digest('hex')}`;
    expect(hashHistoryMessages(messages)).toBe(expected);

    const incremental = createIncrementalHistoryHasher();
    for (const msg of messages) incremental.push(msg);
    expect(incremental.digest()).toBe(expected);
  });
});
