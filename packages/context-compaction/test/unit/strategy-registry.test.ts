import { describe, expect, it } from 'vitest';

import {
  BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS,
  createContextCompressorRegistry,
  evaluateAdaptiveCompressionTrigger,
  normalizeContextCompressionStrategyId,
  parseContextCompressionStrategyId,
  type ContextCompressor,
} from '../../src/index.js';

describe('universal context compressor registry & adaptive triggers', () => {
  it('resolves distinct strategies per role and falls back safely for unsupported roles', async () => {
    const workerWire: ContextCompressor<{ tokensBefore: number }> = {
      ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.wire_verbatim,
      evaluate: evaluateAdaptiveCompressionTrigger,
      compress: async (input) => ({
        changed: true,
        strategyId: 'wire_verbatim',
        method: 'llm_checkpoint',
        tokensBefore: input.tokensBefore,
        tokensAfter: Math.floor(input.tokensBefore * 0.4),
      }),
    };
    const segment: ContextCompressor<{ tokensBefore: number }> = {
      ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.segment,
      compress: async (input) => ({
        changed: true,
        strategyId: 'segment',
        method: 'segment_compact',
        tokensBefore: input.tokensBefore,
        tokensAfter: Math.floor(input.tokensBefore * 0.35),
      }),
    };

    const registry = createContextCompressorRegistry([workerWire, segment]);

    expect(registry.resolveForRole('worker').id).toBe('wire_verbatim');
    expect(registry.resolveForRole('worker', 'segment').id).toBe('segment');
    // Requesting a worker-only strategy for subagent falls back to subagent default (`wire_verbatim`).
    expect(registry.resolveForRole('subagent', 'segment').id).toBe('wire_verbatim');
    expect(registry.resolveForRole('subagent', 'off').id).toBe('off');

    const policy = registry.resolvePolicy({
      worker: 'segment',
      subagent: 'wire_verbatim',
    });
    expect(policy).toEqual({
      worker: 'segment',
      subagent: 'wire_verbatim',
    });

    const offResult = await registry.resolveForRole('worker', 'off').compress({ tokensBefore: 50_000 });
    expect(offResult.changed).toBe(false);
    expect(offResult.tokensAfter).toBe(50_000);
  });

  it('evaluates adaptive thresholds consistently for 400K and 1M windows', () => {
    const small400kBg = evaluateAdaptiveCompressionTrigger({
      usedTokens: 290_000,
      contextWindowTokens: 400_000,
    });
    expect(small400kBg.level).toBe('background');
    expect(small400kBg.backgroundThresholdTokens).toBe(280_000);
    expect(small400kBg.blockingThresholdTokens).toBe(340_000);

    const small400kBlock = evaluateAdaptiveCompressionTrigger({
      usedTokens: 345_000,
      contextWindowTokens: 400_000,
    });
    expect(small400kBlock.level).toBe('blocking');

    const large1mBg = evaluateAdaptiveCompressionTrigger({
      usedTokens: 800_000,
      contextWindowTokens: 1_000_000,
    });
    expect(large1mBg.level).toBe('background');
    expect(large1mBg.backgroundThresholdTokens).toBe(790_000);
    expect(large1mBg.blockingThresholdTokens).toBe(850_000);
  });

  it('parses active strategy aliases and coerces legacy Thinker strategies to wire_verbatim', () => {
    expect(parseContextCompressionStrategyId('wire-verbatim')).toBe('wire_verbatim');
    expect(parseContextCompressionStrategyId('raw')).toBe('wire_verbatim');
    expect(parseContextCompressionStrategyId('segment')).toBe('segment');
    expect(parseContextCompressionStrategyId('disabled')).toBe('off');
    expect(parseContextCompressionStrategyId('bogus')).toBeUndefined();

    for (const legacy of [
      'structured_graph',
      'structured_fold',
      'structured_tail',
      'hybrid_rollover',
      'graph',
      'fold',
      'tail',
      'living',
      'tree_fold',
      'aosst',
      'hybrid',
      'rollover',
    ]) {
      expect(parseContextCompressionStrategyId(legacy)).toBe('wire_verbatim');
      expect(normalizeContextCompressionStrategyId(legacy)).toBe('wire_verbatim');
    }
    expect(normalizeContextCompressionStrategyId(undefined)).toBe('wire_verbatim');
    expect(normalizeContextCompressionStrategyId('segment')).toBe('segment');
    expect(normalizeContextCompressionStrategyId('off')).toBe('off');
  });
});
