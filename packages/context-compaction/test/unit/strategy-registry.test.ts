import { describe, expect, it } from 'vitest';

import {
  BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS,
  createContextCompressorRegistry,
  evaluateAdaptiveCompressionTrigger,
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
    const workerGraph: ContextCompressor<{ tokensBefore: number }> = {
      ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.structured_graph,
      compress: async (input) => ({
        changed: true,
        strategyId: 'structured_graph',
        method: 'fold_turn',
        tokensBefore: input.tokensBefore,
        tokensAfter: Math.floor(input.tokensBefore * 0.3),
      }),
    };
    const thinkerHybrid: ContextCompressor<{ tokensBefore: number }> = {
      ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.hybrid_rollover,
      compress: async (input) => ({
        changed: true,
        strategyId: 'hybrid_rollover',
        method: 'hybrid_seed',
        tokensBefore: input.tokensBefore,
        tokensAfter: Math.floor(input.tokensBefore * 0.25),
      }),
    };

    const registry = createContextCompressorRegistry([workerWire, workerGraph, thinkerHybrid]);

    expect(registry.resolveForRole('worker').id).toBe('wire_verbatim');
    expect(registry.resolveForRole('worker', 'structured_graph').id).toBe('structured_graph');
    // Requesting a worker-only strategy for thinker falls back to thinker default (`wire_verbatim`).
    expect(registry.resolveForRole('thinker', 'structured_graph').id).toBe('wire_verbatim');
    expect(registry.resolveForRole('thinker', 'hybrid_rollover').id).toBe('hybrid_rollover');
    expect(registry.resolveForRole('subagent', 'off').id).toBe('off');

    const policy = registry.resolvePolicy({
      worker: 'structured_graph',
      thinker: 'wire_verbatim',
      subagent: 'wire_verbatim',
    });
    expect(policy).toEqual({
      worker: 'structured_graph',
      thinker: 'wire_verbatim',
      subagent: 'wire_verbatim',
    });

    const offResult = await registry.resolveForRole('worker', 'off').compress({ tokensBefore: 50_000 });
    expect(offResult.changed).toBe(false);
    expect(offResult.tokensAfter).toBe(50_000);
  });

  it('evaluates adaptive thresholds consistently for 400K and 1M windows', () => {
    const small400kBg = evaluateAdaptiveCompressionTrigger({
      usedTokens: 270_000,
      contextWindowTokens: 400_000,
    });
    expect(small400kBg.level).toBe('background');
    expect(small400kBg.backgroundThresholdTokens).toBe(260_000);
    expect(small400kBg.blockingThresholdTokens).toBe(320_000);

    const small400kBlock = evaluateAdaptiveCompressionTrigger({
      usedTokens: 325_000,
      contextWindowTokens: 400_000,
    });
    expect(small400kBlock.level).toBe('blocking');

    const large1mBg = evaluateAdaptiveCompressionTrigger({
      usedTokens: 750_000,
      contextWindowTokens: 1_000_000,
    });
    expect(large1mBg.level).toBe('background');
    expect(large1mBg.backgroundThresholdTokens).toBe(740_000);
    expect(large1mBg.blockingThresholdTokens).toBe(800_000);
  });

  it('parses CLI/ACP strategy aliases cleanly', () => {
    expect(parseContextCompressionStrategyId('wire-verbatim')).toBe('wire_verbatim');
    expect(parseContextCompressionStrategyId('graph')).toBe('structured_graph');
    expect(parseContextCompressionStrategyId('tree_fold')).toBe('structured_fold');
    expect(parseContextCompressionStrategyId('hybrid')).toBe('hybrid_rollover');
    expect(parseContextCompressionStrategyId('segment')).toBe('segment');
    expect(parseContextCompressionStrategyId('disabled')).toBe('off');
    expect(parseContextCompressionStrategyId('bogus')).toBeUndefined();
  });
});
