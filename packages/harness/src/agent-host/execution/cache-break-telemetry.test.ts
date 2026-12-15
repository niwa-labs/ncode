import { describe, expect, it } from 'vitest';

import {
  SessionCacheBreakTracker,
  type CacheBreakPrepareInput,
} from './cache-break-telemetry.js';

function makeReq(overrides: Partial<CacheBreakPrepareInput> = {}): CacheBreakPrepareInput {
  return {
    systemPrompt: 'You are a coding agent.',
    tools: [
      { name: 'read', description: 'Read file', parameters: { type: 'object' } },
      { name: 'edit', description: 'Edit file', parameters: { type: 'object' } },
    ],
    effort: 'low',
    model: 'minimax/MiniMax-M4',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Fix bug' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking' }] },
    ],
    ...overrides,
  };
}

describe('Upgrade 4: Two-Phase Structural Cache-Break Diff Telemetry', () => {
  it('stays silent on call 1, healthy cache hit (>= 80%), or small inputTokens (<= 2000)', () => {
    const tracker = new SessionCacheBreakTracker();

    // Call 1: never fires
    tracker.prepareRequest('s1', makeReq());
    expect(
      tracker.settleResponse({
        sessionId: 's1',
        turnId: 't1',
        usage: { inputTokens: 10_000, cacheReadTokens: 0 },
      }),
    ).toBeUndefined();

    // Call 2 with append-only message and healthy 95% cache hit: stays silent
    const req2 = makeReq({
      messages: [
        ...makeReq().messages,
        { role: 'user', content: [{ type: 'text', text: 'Next step' }] },
      ],
    });
    tracker.prepareRequest('s1', req2);
    expect(
      tracker.settleResponse({
        sessionId: 's1',
        turnId: 't1',
        usage: { inputTokens: 500, cacheReadTokens: 10_000 },
      }),
    ).toBeUndefined();

    // Call 3 with low cache hit but inputTokens <= 2000: stays silent
    tracker.prepareRequest('s1', req2);
    expect(
      tracker.settleResponse({
        sessionId: 's1',
        turnId: 't1',
        usage: { inputTokens: 1_500, cacheReadTokens: 0 },
      }),
    ).toBeUndefined();
  });

  it('pinpoints exact changed piece: system, tools, effort, history_prefix (with index), and server_eviction', () => {
    const scenarios: readonly {
      readonly name: string;
      readonly mutate: (base: CacheBreakPrepareInput) => CacheBreakPrepareInput;
      readonly expectedCause: string;
      readonly expectedDivergeIndex?: number;
    }[] = [
      {
        name: 'system prompt changed',
        mutate: (base) => ({ ...base, systemPrompt: `${base.systemPrompt}\nExtra rule.` }),
        expectedCause: 'system',
      },
      {
        name: 'tools schema changed',
        mutate: (base) => ({
          ...base,
          tools: [...base.tools, { name: 'bash', description: 'Run shell', parameters: {} }],
        }),
        expectedCause: 'tools',
      },
      {
        name: 'effort toggled low -> max',
        mutate: (base) => ({ ...base, effort: 'max' }),
        expectedCause: 'effort',
      },
      {
        name: 'history prefix rewritten at index 1',
        mutate: (base) => ({
          ...base,
          messages: [
            base.messages[0],
            { role: 'assistant', content: [{ type: 'text', text: 'Rewritten summary!' }] },
            { role: 'user', content: [{ type: 'text', text: 'Continue' }] },
          ],
        }),
        expectedCause: 'history_prefix',
        expectedDivergeIndex: 1,
      },
      {
        name: 'server eviction when all local pieces and prefix are identical (append-only)',
        mutate: (base) => ({
          ...base,
          messages: [
            ...base.messages,
            { role: 'user', content: [{ type: 'text', text: 'Appended tail only' }] },
          ],
        }),
        expectedCause: 'server_eviction',
      },
    ];

    for (const sc of scenarios) {
      const tracker = new SessionCacheBreakTracker();
      const base = makeReq();
      tracker.prepareRequest(sc.name, base);
      tracker.settleResponse({
        sessionId: sc.name,
        turnId: 't1',
        usage: { inputTokens: 5_000, cacheReadTokens: 0 },
      });

      tracker.prepareRequest(sc.name, sc.mutate(base));
      const diag = tracker.settleResponse({
        sessionId: sc.name,
        turnId: 't1',
        usage: { inputTokens: 6_000, cacheReadTokens: 1_000 }, // 14.3% hit < 80%
      });

      expect(diag, sc.name).toBeDefined();
      expect(diag!.event).toBe('cache_break_detected');
      expect(diag!.primaryCause).toBe(sc.expectedCause);
      expect(diag!.changedPieces).toContain(sc.expectedCause);
      if (sc.expectedDivergeIndex !== undefined) {
        expect(diag!.firstDivergingIndex).toBe(sc.expectedDivergeIndex);
      }
      // Verify zero prompt content leakage in diagnostic payload!
      expect(JSON.stringify(diag)).not.toContain('Fix bug');
      expect(JSON.stringify(diag)).not.toContain('You are a coding agent');
    }
  });
});
