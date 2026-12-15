import { describe, expect, it } from 'vitest';
import type { AssistantMessageEvent } from '@earendil-works/pi-ai';

import {
  LLMReplyLoopGuard,
  ModelRepetitionLoopError,
  ZlibStreamRepetitionBreaker,
  ZLIB_BREAKER_RATIO_THRESHOLD,
} from '../../../src/pi-turn-runner/llm-reply-loop-guard.js';

function feedChunks(
  breaker: ZlibStreamRepetitionBreaker,
  type: 'thinking_delta' | 'text_delta' | 'toolcall_delta',
  text: string,
  chunkSize = 128,
) {
  for (let i = 0; i < text.length; i += chunkSize) {
    const delta = text.slice(i, i + chunkSize);
    const event = {
      type,
      contentIndex: 0,
      delta,
      partial: {},
    } as unknown as AssistantMessageEvent;
    const trip = breaker.feed(event);
    if (trip) return trip;
  }
  return undefined;
}

describe('ZlibStreamRepetitionBreaker (Upgrade 2b)', () => {
  it('catches degenerate repetition loops (< 0.08 ratio) on reasoning, text, and toolcall streams', () => {
    const degenerate = 'Let me re-check the exact same invariant carefully. '.repeat(120); // ~6,000 chars

    for (const channelEvent of ['thinking_delta', 'text_delta', 'toolcall_delta'] as const) {
      const breaker = new ZlibStreamRepetitionBreaker();
      const trip = feedChunks(breaker, channelEvent, degenerate);
      expect(trip).toBeDefined();
      expect(trip!.ratio).toBeLessThan(ZLIB_BREAKER_RATIO_THRESHOLD);
      expect(trip!.error).toBeInstanceOf(ModelRepetitionLoopError);
      expect(trip!.error.retryable).toBe(true);
      expect(trip!.error.code).toBe('llm_reply_loop');
    }
  });

  it('passes realistic TypeScript code and multi-column markdown tables without false positives', () => {
    // Realistic TypeScript source (> 6,000 chars)
    const codeLines: string[] = [];
    for (let i = 0; i < 95; i += 1) {
      codeLines.push(
        `export function computeMetricBucket_${i}(input_${i}: number, weight_${i}: string): { id: string; score: number } { ` +
          `const delta = (input_${i} * ${(i * 17 + 3) % 97}) ^ ${(i * 31 + 11) % 251}; ` +
          `return { id: \`bucket_\${weight_${i}}_${i}\`, score: delta / ${i + 7} }; }`,
      );
    }
    const realisticCode = codeLines.join('\n');
    expect(realisticCode.length).toBeGreaterThan(6_000);

    const codeBreaker = new ZlibStreamRepetitionBreaker();
    expect(feedChunks(codeBreaker, 'text_delta', realisticCode)).toBeUndefined();

    // Realistic markdown table with distinct symbols, files, and metrics (> 5,000 chars)
    const tableLines: string[] = ['| Module | File | LatencyMs | Tokens | Status | Notes |', '|---|---|---|---|---|---|'];
    for (let i = 0; i < 80; i += 1) {
      tableLines.push(
        `| mod_${(i * 13).toString(36)} | src/pkg_${i}/handler_${(i * 7) % 53}.ts | ${140 + ((i * 29) % 850)} | ${1200 + i * 37} | ${i % 3 === 0 ? 'pass' : i % 3 === 1 ? 'warn' : 'skip'} | check-${(i * 19 + 5).toString(16)}-ok |`,
      );
    }
    const realisticTable = tableLines.join('\n');
    expect(realisticTable.length).toBeGreaterThan(5_000);

    const tableBreaker = new ZlibStreamRepetitionBreaker();
    expect(feedChunks(tableBreaker, 'text_delta', realisticTable)).toBeUndefined();
  });

  it('is strictly opt-in inside LLMReplyLoopGuard', () => {
    // Long-period 300-char cycle repeated 20x (~6,000 chars): evades unit-count heuristics but
    // compresses well below 0.08 under zlib.deflateSync.
    const longCycle =
      'Alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu 0123456789 ' +
      'alpha2 bravo2 charlie2 delta2 echo2 foxtrot2 golf2 hotel2 india2 juliet2 kilo2 lima2 mike2.\n';
    const streamText = longCycle.repeat(26);

    const guardOff = new LLMReplyLoopGuard();
    const guardOn = new LLMReplyLoopGuard({ zlibRepetitionBreaker: true });

    let offTrip;
    let onTrip;
    for (let i = 0; i < streamText.length; i += 128) {
      const event = {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: streamText.slice(i, i + 128),
        partial: {},
      } as unknown as AssistantMessageEvent;
      offTrip ??= guardOff.feed(event);
      onTrip ??= guardOn.feed(event);
    }
    expect(offTrip).toBeUndefined();
    expect(onTrip).toBeDefined();
    expect(onTrip!.zlibBreaker).toBe(true);
    expect(onTrip!.zlibRatio).toBeLessThan(0.08);
    expect(onTrip!.error).toBeInstanceOf(ModelRepetitionLoopError);
  });
});
