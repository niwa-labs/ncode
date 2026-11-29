import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Model } from '@earendil-works/pi-ai';
import { LLM_ERROR_REASONS } from '@mavis/shared/llm-error-classifier';
import { describe, expect, it, vi } from 'vitest';

import { newPiTurnMetrics } from '../../../src/pi-turn-runner/metrics.js';
import {
  formatReplyLoopMessage,
  LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE,
  readStreamFailureCode,
  ReplyLoopGuard,
  withStreamFailureDiagnostic,
} from '../../../src/pi-turn-runner/reply-loop-guard.js';

function fakeAssistant(): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'test-messages',
    provider: 'fake-provider',
    model: 'fake-model',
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
}

function thinkingDelta(delta: string): AssistantMessageEvent {
  return {
    type: 'thinking_delta',
    contentIndex: 0,
    delta,
    partial: fakeAssistant(),
  };
}

function textDelta(delta: string): AssistantMessageEvent {
  return {
    type: 'text_delta',
    contentIndex: 0,
    delta,
    partial: fakeAssistant(),
  };
}

describe('ReplyLoopGuard', () => {
  it('detects 256 repeated lines/sentences with <= 16 distinct units on thinking and text channels', () => {
    const thinkGuard = new ReplyLoopGuard();
    let hit = thinkGuard.feed(thinkingDelta('Let me check again.\n'.repeat(256)));
    expect(hit).toEqual({
      reasoning: true,
      units: ['Let me check again.'],
      window: 256,
      runOn: false,
    });
    expect(thinkGuard.spoke).toBe(false);

    const textGuard = new ReplyLoopGuard();
    // CJK sentence boundaries without trailing whitespace
    hit = textGuard.feed(textDelta('让我再确认一下。'.repeat(256)));
    expect(hit).toEqual({
      reasoning: false,
      units: ['让我再确认一下。'],
      window: 256,
      runOn: false,
    });
    expect(textGuard.spoke).toBe(true);
  });

  it('does not fire when there are more than 16 distinct units in the 256-unit window', () => {
    const guard = new ReplyLoopGuard();
    const lines = Array.from({ length: 256 }, (_, i) => `Unique sentence variant number ${String.fromCharCode(65 + (i % 17))}.\n`);
    expect(guard.feed(thinkingDelta(lines.join('')))).toBeUndefined();
  });

  it('evicts old diverse units from the 256-unit ring and fires once stuck', () => {
    const guard = new ReplyLoopGuard();
    const diverse = Array.from(
      { length: 256 },
      (_, i) => `Initial line ${String.fromCharCode(65 + (i % 20))}${String.fromCharCode(65 + Math.floor(i / 20))}.\n`,
    );
    expect(guard.feed(thinkingDelta(diverse.join('')))).toBeUndefined();

    const stuck = 'Still checking the same file.\n'.repeat(256);
    const hit = guard.feed(thinkingDelta(stuck));
    expect(hit).toBeDefined();
    expect(hit?.reasoning).toBe(true);
    expect(hit?.window).toBe(256);
    expect(hit?.runOn).toBe(false);
  });

  it('ignores pure numeric, digit-mixed, and whitespace-only lines, but counts emoji lines', () => {
    const guard = new ReplyLoopGuard();
    expect(guard.feed(thinkingDelta('12345\n'.repeat(300)))).toBeUndefined();
    expect(guard.feed(thinkingDelta('item123\n'.repeat(300)))).toBeUndefined();
    expect(guard.feed(thinkingDelta('   \n'.repeat(300)))).toBeUndefined();

    const emojiHit = guard.feed(thinkingDelta('🔥\n'.repeat(256)));
    expect(emojiHit).toEqual({
      reasoning: true,
      units: ['🔥'],
      window: 256,
      runOn: false,
    });
  });

  it('detects 3x4096 periodic and low-vocabulary run-on chunks without breaks', () => {
    // Periodic (stride <= 64): 4-char period divides 4096 evenly
    const periodicGuard = new ReplyLoopGuard();
    const periodicChunk = 'foo '.repeat(1024); // 4096 chars
    expect(periodicGuard.feed(textDelta(periodicChunk))).toBeUndefined();
    expect(periodicGuard.feed(textDelta(periodicChunk))).toBeUndefined();
    const periodicHit = periodicGuard.feed(textDelta(periodicChunk));
    expect(periodicHit).toEqual({
      reasoning: false,
      units: ['foo foo foo'],
      window: 3 * 4096,
      runOn: true,
    });

    // Low vocabulary (<= 8 distinct tokens, non-periodic order)
    const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
    let lowVocab = '';
    for (let i = 0; lowVocab.length < 3 * 4096 + 100; i += 1) {
      lowVocab += `${words[(i * 7 + (i % 5)) % words.length]} `;
    }
    const lowVocabGuard = new ReplyLoopGuard();
    const lowVocabHit = lowVocabGuard.feed(thinkingDelta(lowVocab));
    expect(lowVocabHit?.reasoning).toBe(true);
    expect(lowVocabHit?.runOn).toBe(true);
    expect(lowVocabHit?.window).toBe(3 * 4096);
  });

  it('detects pure-punctuation periodic run-on but ignores whitespace-only or numeric run-on', () => {
    const punctGuard = new ReplyLoopGuard();
    const punctHit = punctGuard.feed(textDelta('---'.repeat(4200)));
    expect(punctHit?.runOn).toBe(true);

    const spaceGuard = new ReplyLoopGuard();
    expect(spaceGuard.feed(textDelta(' '.repeat(13000)))).toBeUndefined();

    const numGuard = new ReplyLoopGuard();
    expect(numGuard.feed(textDelta('0123456789'.repeat(1300)))).toBeUndefined();
  });

  it('tracks spoke on non-whitespace text or toolcall events only', () => {
    const guard = new ReplyLoopGuard();
    guard.feed(thinkingDelta('thinking...'));
    expect(guard.spoke).toBe(false);
    guard.feed(textDelta('   \n\t  '));
    expect(guard.spoke).toBe(false);
    guard.feed({
      type: 'toolcall_start',
      contentIndex: 0,
      partial: fakeAssistant(),
    });
    expect(guard.spoke).toBe(true);
  });

  it('formats verbatim reply loop messages with 6-unit preview cap', () => {
    const lineMsg = formatReplyLoopMessage({
      reasoning: true,
      units: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      window: 256,
      runOn: false,
    });
    expect(lineMsg).toBe(
      `The reply was stopped: the model's reasoning was stuck in a loop, its last 256 lines and sentences all among the same 7 ("a" "b" "c" "d" "e" "f" …), and would have run on to its output limit. Ask again.`,
    );

    const runOnMsg = formatReplyLoopMessage({
      reasoning: false,
      units: ['wait wait wait'],
      window: 12288,
      runOn: true,
    });
    expect(runOnMsg).toBe(
      `The reply was stopped: the model's text was stuck in a loop, its last 12288 characters the same few words over and over without a break ("wait wait wait"), and would have run on to its output limit. Ask again.`,
    );
  });

  it('attaches and reads mavis.llm_stream_failure diagnostics', () => {
    const tagged = withStreamFailureDiagnostic(
      fakeAssistant(),
      'llm_reply_loop',
      'stopped',
      { channel: 'reasoning', window: 256, runOn: false },
    );
    expect(tagged.stopReason).toBe('error');
    expect(tagged.errorMessage).toBe('stopped');
    expect(tagged.diagnostics).toHaveLength(1);
    expect(tagged.diagnostics?.[0]?.type).toBe(LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE);
    expect(readStreamFailureCode({ final: tagged })).toBe('llm_reply_loop');
    expect(
      readStreamFailureCode({
        thrown: { llmStreamFailure: true, code: 'llm_stream_idle_timeout' },
      }),
    ).toBe('llm_stream_idle_timeout');
    expect(readStreamFailureCode({ thrown: { llmStreamFailure: true, code: 'invalid' } })).toBeUndefined();
  });

  it('includes reply_loop in LLM_ERROR_REASONS and attributes llm_reply_loop failures in metrics', async () => {
    expect(LLM_ERROR_REASONS).toContain('reply_loop');
    const counters: Array<{ name: string; value: number; labels?: Record<string, string> }> = [];
    const metrics = newPiTurnMetrics(
      {
        counter: (name, value, labels) => {
          counters.push({ name, value, labels });
        },
        histogram: vi.fn(),
        gauge: vi.fn(),
      } as never,
      () => 1_000,
    );
    const model = {
      id: 'fake-model',
      name: 'fake-model',
      api: 'test-messages',
      provider: 'fake-provider',
      baseUrl: 'https://example.invalid',
    } as Model<any>;
    const turn = metrics.beginTurn('cli', model, {
      sessionId: 's1',
      turnId: 't1',
    });
    const final = withStreamFailureDiagnostic(fakeAssistant(), 'llm_reply_loop', 'stopped');
    const wrapped = turn.wrapStreamFn(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'error', reason: 'error', error: final } as AssistantMessageEvent;
      },
      async result() {
        return final;
      },
    }) as unknown as AssistantMessageEventStream);

    const stream = await wrapped(model, { messages: [] }, {});
    for await (const _event of stream) {
      // drain
    }
    await stream.result();

    expect(
      counters.some(
        (entry) =>
          entry.name === 'pi_llm_request_error_total' && entry.labels?.errorKind === 'reply_loop',
      ),
    ).toBe(true);
  });
});
