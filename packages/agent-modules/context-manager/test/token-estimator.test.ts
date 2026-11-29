import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { describe, expect, it, vi } from 'vitest';
import { BpeTokenEstimator } from '../src/token-estimator.js';

describe('BpeTokenEstimator chunking and caching', () => {
  it('chunks long homogeneous whitespace and punctuation runs at 256 code points', () => {
    const seen: string[] = [];
    const estimator = new BpeTokenEstimator((chunk) => {
      seen.push(chunk);
      return [1];
    });

    const spaces = ' '.repeat(600);
    expect(estimator.estimateTextTokens(spaces)).toBe(3);
    expect(seen).toEqual([' '.repeat(256), ' '.repeat(256), ' '.repeat(88)]);

    seen.length = 0;
    const dashes = '-'.repeat(513);
    expect(estimator.estimateTextTokens(dashes)).toBe(3);
    expect(seen).toEqual(['-'.repeat(256), '-'.repeat(256), '-']);
  });

  it('chunks non-BMP emoji runs by code point without splitting surrogate pairs', () => {
    const seen: string[] = [];
    const estimator = new BpeTokenEstimator((chunk) => {
      seen.push(chunk);
      return [1];
    });

    const emojis = '😀'.repeat(300);
    expect(estimator.estimateTextTokens(emojis)).toBe(2);
    expect(seen).toEqual(['😀'.repeat(256), '😀'.repeat(44)]);
  });

  it('keeps combining marks grouped with preceding punctuation or letters', () => {
    const seen: string[] = [];
    const estimator = new BpeTokenEstimator((chunk) => {
      seen.push(chunk);
      return [1];
    });

    // 130 pairs of ('-' + combining acute accent) = 260 code points of effective OTHER kind
    const markedPunct = '-\u0301'.repeat(130);
    expect(estimator.estimateTextTokens(markedPunct)).toBe(2);
    expect(seen.map((c) => [...c].length)).toEqual([256, 4]);
  });

  it('falls back to UTF-8 byte upper bound for alphanumeric runs > 4096 and caches the result', () => {
    const encode = vi.fn((text: string) => [text.length]);
    const estimator = new BpeTokenEstimator(encode);

    const blob = 'a'.repeat(4_097);
    expect(estimator.estimateTextTokens(blob)).toBe(4_097);
    expect(estimator.estimateTextTokens(blob)).toBe(4_097);
    expect(encode).not.toHaveBeenCalled();

    // Mixed letters + digits > 4096 also falls back
    const alnum = `${'a'.repeat(2_049)}${'9'.repeat(2_048)}`;
    expect(estimator.estimateTextTokens(alnum)).toBe(4_097);
    expect(encode).not.toHaveBeenCalled();
  });

  it('does not cache transient encoder errors or invalid token counts', () => {
    let fail = true;
    const encode = vi.fn((text: string) => {
      if (fail) throw new Error('transient');
      return Array.from({ length: 3 }, (_, i) => i + text.length);
    });
    const estimator = new BpeTokenEstimator(encode);

    const text = 'hello world';
    expect(estimator.estimateTextTokens(text)).toBe(Buffer.byteLength(text, 'utf8'));
    expect(encode).toHaveBeenCalledTimes(1);

    fail = false;
    expect(estimator.estimateTextTokens(text)).toBe(3);
    expect(encode).toHaveBeenCalledTimes(2);
    // Now cached
    expect(estimator.estimateTextTokens(text)).toBe(3);
    expect(encode).toHaveBeenCalledTimes(2);
  });

  it('reuses WeakMap owner cache for unchanged message objects and refreshes when mutated', () => {
    const encode = vi.fn((text: string) => text.split(' ').map(() => 1));
    const estimator = new BpeTokenEstimator(encode);

    const longBody = Array.from({ length: 100 }, (_, i) => `word${i}`).join(' ');
    const userMessage: AgentMessage = {
      role: 'user',
      content: longBody,
      timestamp: 1,
    };

    const first = estimator.estimateMessage(userMessage);
    expect(encode).toHaveBeenCalledTimes(1);
    expect(estimator.estimateMessage(userMessage)).toBe(first);
    expect(encode).toHaveBeenCalledTimes(1);

    const block = { type: 'text' as const, text: `${longBody} extra` };
    const assistantMessage = {
      role: 'assistant' as const,
      content: [block],
      api: 'anthropic-messages' as const,
      provider: 'test',
      model: 'test',
      stopReason: 'stop' as const,
      timestamp: 2,
      usage: {
        input: 10,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 20,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const aFirst = estimator.estimateMessage(assistantMessage);
    expect(encode).toHaveBeenCalledTimes(2);
    expect(estimator.estimateMessage(assistantMessage)).toBe(aFirst);
    expect(encode).toHaveBeenCalledTimes(2);

    // Mutate block.text -> cache invalidates and recounts
    block.text = `${longBody} mutated value`;
    const aSecond = estimator.estimateMessage(assistantMessage);
    expect(aSecond).toBe(aFirst + 1);
    expect(encode).toHaveBeenCalledTimes(3);
  });

  it('prefers usage.contextTokens over usage.totalTokens in estimateContextTokens', () => {
    const estimator = new BpeTokenEstimator();
    const message = {
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: 'ok' }],
      api: 'anthropic-messages' as const,
      provider: 'test',
      model: 'test',
      stopReason: 'stop' as const,
      timestamp: 10,
      usage: {
        input: 500,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 600,
        contextTokens: 1_234,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    } as AgentMessage;

    const estimate = estimator.estimateContextTokens([message]);
    expect(estimate.usageTokens).toBe(1_234);
    expect(estimate.tokens).toBe(1_234);
    expect(estimate.lastUsageIndex).toBe(0);
  });
});
