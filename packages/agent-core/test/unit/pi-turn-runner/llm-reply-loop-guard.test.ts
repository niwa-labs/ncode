import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';

import {
  LLMReplyLoopGuard,
  llmReplyLoopChannel,
  llmReplyLoopMessage,
} from '../../../src/pi-turn-runner/llm-reply-loop-guard.js';

const EMPTY_PARTIAL = {
  role: 'assistant',
  content: [],
  api: 'anthropic-messages',
  provider: 'test',
  model: 'test-model',
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'stop',
  timestamp: 0,
} as AssistantMessage;

function toolStart(contentIndex: number): AssistantMessageEvent {
  return { type: 'toolcall_start', contentIndex, partial: EMPTY_PARTIAL };
}

function toolDelta(contentIndex: number, delta: string): AssistantMessageEvent {
  return { type: 'toolcall_delta', contentIndex, delta, partial: EMPTY_PARTIAL };
}

function toolEnd(contentIndex: number): AssistantMessageEvent {
  return {
    type: 'toolcall_end',
    contentIndex,
    toolCall: { type: 'toolCall', id: `call-${contentIndex}`, name: 'write', arguments: {} },
    partial: EMPTY_PARTIAL,
  };
}

describe('LLMReplyLoopGuard toolcall arguments detection', () => {
  it('trips on multi-character periodic tool-call arguments at 64 KiB (16 × 4 KiB)', () => {
    const guard = new LLMReplyLoopGuard();
    expect(guard.feed(toolStart(0))).toBeUndefined();
    expect(guard.spoke).toBe(true);

    const chunk = '"foo":"bar",'.repeat(342).slice(0, 4096); // period 12
    for (let i = 0; i < 15; i += 1) {
      expect(guard.feed(toolDelta(0, chunk))).toBeUndefined();
    }

    const trip = guard.feed(toolDelta(0, chunk));
    expect(trip).toBeDefined();
    expect(trip?.reasoning).toBe(false);
    expect(trip?.channel).toBe('toolcall');
    expect(trip?.runOn).toBe(true);
    expect(trip?.window).toBe(16 * 4096);
    expect(llmReplyLoopChannel(trip!)).toBe('toolcall');
    expect(llmReplyLoopMessage(trip!)).toContain("model's tool call arguments was stuck in a loop");
  });

  it('requires 256 KiB (64 × 4 KiB) for period-1 repetition and does not false-positive on 100 KiB of padding', () => {
    const guard = new LLMReplyLoopGuard();
    guard.feed(toolStart(0));

    // 100 KiB of spaces (25 × 4 KiB) must NOT trigger
    const spaceChunk = ' '.repeat(4096);
    for (let i = 0; i < 25; i += 1) {
      expect(guard.feed(toolDelta(0, spaceChunk))).toBeUndefined();
    }

    // Continuing up to 63 chunks (252 KiB) still must NOT trigger
    for (let i = 25; i < 63; i += 1) {
      expect(guard.feed(toolDelta(0, spaceChunk))).toBeUndefined();
    }

    // Chunk 64 (256 KiB) triggers with channel: 'toolcall'
    const trip = guard.feed(toolDelta(0, spaceChunk));
    expect(trip).toMatchObject({
      reasoning: false,
      channel: 'toolcall',
      window: 64 * 4096,
      runOn: true,
    });
  });

  it('tracks interleaved contentIndex streams independently and cleans up on toolcall_end', () => {
    const guard = new LLMReplyLoopGuard();
    guard.feed(toolStart(0));
    guard.feed(toolStart(1));

    const periodicA = 'alpha,beta,'.repeat(400).slice(0, 4096);
    const periodicB = 'gamma,delta,'.repeat(400).slice(0, 4096);

    // Feed 15 chunks to index 0 and 15 chunks to index 1 interleaved: neither should trip yet.
    for (let i = 0; i < 15; i += 1) {
      expect(guard.feed(toolDelta(0, periodicA))).toBeUndefined();
      expect(guard.feed(toolDelta(1, periodicB))).toBeUndefined();
    }

    // Ending index 0 clears its state; a fresh call at index 0 starts from zero.
    expect(guard.feed(toolEnd(0))).toBeUndefined();
    expect(guard.feed(toolStart(0))).toBeUndefined();
    expect(guard.feed(toolDelta(0, periodicA))).toBeUndefined();

    // Index 1 still has 15 chunks accumulated, so its 16th chunk trips.
    const trip = guard.feed(toolDelta(1, periodicB));
    expect(trip).toMatchObject({
      reasoning: false,
      channel: 'toolcall',
      window: 16 * 4096,
      runOn: true,
    });
  });

  it('never trips on large non-periodic JSON/code tool arguments (512 KiB)', () => {
    const guard = new LLMReplyLoopGuard();
    guard.feed(toolStart(0));

    let generated = 0;
    let line = 0;
    while (generated < 512 * 1024) {
      const snippet = `const item_${line} = { id: ${line}, label: "entry_${(line * 7919) % 100003}" };\n`;
      expect(guard.feed(toolDelta(0, snippet))).toBeUndefined();
      generated += snippet.length;
      line += 1;
    }
    expect(guard.feed(toolEnd(0))).toBeUndefined();
  });

  it('resets the periodic streak when a non-periodic chunk interrupts it', () => {
    const guard = new LLMReplyLoopGuard();
    guard.feed(toolStart(0));

    const periodic = 'repeat_me_'.repeat(420).slice(0, 4096);
    const uniqueChunk = Array.from({ length: 200 }, (_, idx) => `field_${idx}:${idx * 17}`).join(
      ',',
    );
    const paddedUnique = uniqueChunk.slice(0, 4096).padEnd(4096, 'x');

    for (let i = 0; i < 12; i += 1) {
      expect(guard.feed(toolDelta(0, periodic))).toBeUndefined();
    }
    expect(guard.feed(toolDelta(0, paddedUnique))).toBeUndefined();
    for (let i = 0; i < 12; i += 1) {
      expect(guard.feed(toolDelta(0, periodic))).toBeUndefined();
    }
  });
});
