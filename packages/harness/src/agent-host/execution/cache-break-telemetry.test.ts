import { describe, expect, it } from 'vitest';

import {
  CACHE_BREAK_MIN_CACHE_READ_DROP_TOKENS,
  SessionCacheBreakTracker,
  computeLlmRequestCacheFingerprint,
  evaluateCacheBreakDiagnostic,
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
  it('stays silent without a prior comparable usage sample and on large stable low-hit requests', () => {
    const tracker = new SessionCacheBreakTracker();

    // Call 1: no prior comparable sample; never fires even with large usage.
    tracker.prepareRequest('s1', makeReq());
    expect(
      tracker.settleResponse({
        sessionId: 's1',
        turnId: 't1',
        usage: { inputTokens: 100_000, cacheReadTokens: 0 },
      }),
    ).toBeUndefined();

    // Call 2: large input and low hit ratio, but cached input did not drop.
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
        usage: { inputTokens: 100_000, cacheReadTokens: 0 },
      }),
    ).toBeUndefined();

    // Call 3: cached input grew; no drop.
    tracker.prepareRequest('s1', req2);
    expect(
      tracker.settleResponse({
        sessionId: 's1',
        turnId: 't1',
        usage: { inputTokens: 10_000, cacheReadTokens: 5_000 },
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
        usage: { inputTokens: 5_000, cacheReadTokens: 8_000 },
      });

      tracker.prepareRequest(sc.name, sc.mutate(base));
      const diag = tracker.settleResponse({
        sessionId: sc.name,
        turnId: 't1',
        usage: { inputTokens: 6_000, cacheReadTokens: 1_000 }, // drop 7000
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

  it('fingerprints per-tool hashes and diffs added, removed, and changed tools', () => {
    const base = makeReq();
    const baseFingerprint = computeLlmRequestCacheFingerprint(base, 1);
    expect(Object.keys(baseFingerprint.perToolHashes).sort()).toEqual(['edit', 'read']);
    expect(baseFingerprint.perToolHashes['read']).toMatch(/^[0-9a-f]{64}$/);
    expect(baseFingerprint.perToolHashes['edit']).toMatch(/^[0-9a-f]{64}$/);
    expect(baseFingerprint.perToolHashes['read']).not.toBe(
      baseFingerprint.perToolHashes['edit'],
    );

    // Tool order changes toolsHash but keeps each tool's definition hash stable.
    const reordered = computeLlmRequestCacheFingerprint(
      { ...base, tools: [...base.tools].reverse() },
      2,
    );
    expect(reordered.perToolHashes).toEqual(baseFingerprint.perToolHashes);
    expect(reordered.toolsHash).not.toBe(baseFingerprint.toolsHash);

    // Editing one tool changes only that tool's hash.
    const edited = computeLlmRequestCacheFingerprint(
      {
        ...base,
        tools: base.tools.map((tool) =>
          tool.name === 'edit' ? { ...tool, description: 'Edit file (v2)' } : tool,
        ),
      },
      2,
    );
    expect(edited.perToolHashes['read']).toBe(baseFingerprint.perToolHashes['read']);
    expect(edited.perToolHashes['edit']).not.toBe(baseFingerprint.perToolHashes['edit']);

    const scenarios: readonly {
      readonly name: string;
      readonly tools: CacheBreakPrepareInput['tools'];
      readonly expected: readonly { readonly name: string; readonly change: string }[];
    }[] = [
      {
        name: 'tool added',
        tools: [
          ...base.tools,
          { name: 'bash', description: 'Run shell', parameters: { type: 'object' } },
        ],
        expected: [{ name: 'bash', change: 'added' }],
      },
      {
        name: 'tool removed',
        tools: base.tools.filter((tool) => tool.name !== 'edit'),
        expected: [{ name: 'edit', change: 'removed' }],
      },
      {
        name: 'tool description changed',
        tools: base.tools.map((tool) =>
          tool.name === 'edit' ? { ...tool, description: 'Edit file (v2)' } : tool,
        ),
        expected: [{ name: 'edit', change: 'changed' }],
      },
      {
        name: 'tools reordered only',
        tools: [...base.tools].reverse(),
        expected: [],
      },
    ];

    for (const scenario of scenarios) {
      const tracker = new SessionCacheBreakTracker();
      tracker.prepareRequest(scenario.name, base);
      tracker.settleResponse({
        sessionId: scenario.name,
        turnId: 't1',
        usage: { inputTokens: 5_000, cacheReadTokens: 10_000 },
      });
      tracker.prepareRequest(scenario.name, { ...base, tools: scenario.tools });
      const diag = tracker.settleResponse({
        sessionId: scenario.name,
        turnId: 't1',
        usage: { inputTokens: 6_000, cacheReadTokens: 1_000 },
      });
      expect(diag, scenario.name).toBeDefined();
      expect(diag!.primaryCause, scenario.name).toBe('tools');
      expect(diag!.changedPieces, scenario.name).toEqual(['tools']);
      expect(diag!.changedTools, scenario.name).toEqual(scenario.expected);
    }
  });

  it('computes cacheControlHash from explicit control and embedded cache_control markers', () => {
    const base = makeReq();
    const baseFingerprint = computeLlmRequestCacheFingerprint(base, 1);
    const explicitNull = computeLlmRequestCacheFingerprint({ ...base, cacheControl: null }, 1);
    expect(explicitNull.cacheControlHash).toBe(baseFingerprint.cacheControlHash);

    const short = computeLlmRequestCacheFingerprint({ ...base, cacheControl: 'short' }, 1);
    const long = computeLlmRequestCacheFingerprint({ ...base, cacheControl: 'long' }, 1);
    expect(short.cacheControlHash).not.toBe(baseFingerprint.cacheControlHash);
    expect(long.cacheControlHash).not.toBe(short.cacheControlHash);

    // Object key order does not affect the hash.
    const orderedA = computeLlmRequestCacheFingerprint(
      { ...base, cacheControl: { type: 'ephemeral', ttl: '1h' } },
      1,
    );
    const orderedB = computeLlmRequestCacheFingerprint(
      { ...base, cacheControl: { ttl: '1h', type: 'ephemeral' } },
      1,
    );
    expect(orderedB.cacheControlHash).toBe(orderedA.cacheControlHash);

    // A marker embedded in a message changes the hash even without explicit control.
    const marked = computeLlmRequestCacheFingerprint(
      {
        ...base,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Fix bug', cache_control: { type: 'ephemeral' } },
            ],
          },
          base.messages[1],
        ],
      },
      1,
    );
    expect(marked.cacheControlHash).not.toBe(baseFingerprint.cacheControlHash);

    // Provider-invisible message metadata cannot pollute cacheControlHash.
    const metadataMarker = computeLlmRequestCacheFingerprint(
      {
        ...base,
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'Fix bug' }],
            timestamp: 1,
            usage: { cacheRead: 1 },
            details: { cache_control: { type: 'ephemeral' } },
          },
        ],
      },
      1,
    );
    const metadataOther = computeLlmRequestCacheFingerprint(
      {
        ...base,
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'Fix bug' }],
            timestamp: 2,
            usage: { cacheRead: 9 },
            details: { file: 'x' },
          },
        ],
      },
      1,
    );
    expect(metadataMarker.cacheControlHash).toBe(metadataOther.cacheControlHash);

    // Only the cache control changed: the diagnostic names cache_control as the cause.
    const tracker = new SessionCacheBreakTracker();
    tracker.prepareRequest('cache-control', { ...base, cacheControl: 'short' });
    tracker.settleResponse({
      sessionId: 'cache-control',
      turnId: 't1',
      usage: { inputTokens: 5_000, cacheReadTokens: 10_000 },
    });
    tracker.prepareRequest('cache-control', { ...base, cacheControl: 'long' });
    const diag = tracker.settleResponse({
      sessionId: 'cache-control',
      turnId: 't1',
      usage: { inputTokens: 6_000, cacheReadTokens: 1_000 },
    });
    expect(diag).toBeDefined();
    expect(diag!.primaryCause).toBe('cache_control');
    expect(diag!.changedPieces).toEqual(['cache_control']);
    expect(diag!.changedTools).toEqual([]);
    expect(diag!.cacheControlHashPrev).toHaveLength(16);
    expect(diag!.cacheControlHashCurr).toHaveLength(16);
    expect(diag!.cacheControlHashPrev).not.toBe(diag!.cacheControlHashCurr);
  });

  it('triggers only on a >= 2k drop in cached input tokens versus the preceding comparable request', () => {
    expect(CACHE_BREAK_MIN_CACHE_READ_DROP_TOKENS).toBe(2_000);

    const base = makeReq();
    const previous = computeLlmRequestCacheFingerprint(base, 1);
    const current = computeLlmRequestCacheFingerprint(
      { ...base, systemPrompt: `${base.systemPrompt}\nChanged.` },
      2,
    );
    const evaluate = (
      usage: { readonly inputTokens: number; readonly cacheReadTokens: number },
      previousUsage: { readonly cacheReadTokens?: number } | undefined,
      options: { readonly minCacheReadDropTokens?: number } = {},
    ) =>
      evaluateCacheBreakDiagnostic({
        sessionId: 'thresholds',
        turnId: 't1',
        previous,
        current,
        usage,
        ...(previousUsage !== undefined ? { previousUsage } : {}),
        ...options,
      });

    // No prior usage sample: silent regardless of absolute size.
    expect(evaluate({ inputTokens: 50_000, cacheReadTokens: 0 }, undefined)).toBeUndefined();
    expect(evaluate({ inputTokens: 50_000, cacheReadTokens: 0 }, {})).toBeUndefined();

    // 1999 drop stays silent; 2000 drop emits at the boundary even with small inputTokens.
    expect(
      evaluate({ inputTokens: 500, cacheReadTokens: 3_001 }, { cacheReadTokens: 5_000 }),
    ).toBeUndefined();
    const atBoundary = evaluate(
      { inputTokens: 500, cacheReadTokens: 3_000 },
      { cacheReadTokens: 5_000 },
    );
    expect(atBoundary).toBeDefined();
    expect(atBoundary!.cacheReadDropTokens).toBe(2_000);
    expect(atBoundary!.prevCacheReadTokens).toBe(5_000);
    expect(atBoundary!.primaryCause).toBe('system');

    // Large absolute drop emits even while the cache-hit ratio stays high.
    const highHit = evaluate(
      { inputTokens: 5_000, cacheReadTokens: 94_000 },
      { cacheReadTokens: 100_000 },
    );
    expect(highHit).toBeDefined();
    expect(highHit!.cacheReadDropTokens).toBe(6_000);
    expect(highHit!.cacheHitRatio).toBeGreaterThan(0.8);

    // Large stable low-hit requests and cached-token growth stay silent.
    expect(
      evaluate({ inputTokens: 100_000, cacheReadTokens: 0 }, { cacheReadTokens: 0 }),
    ).toBeUndefined();
    expect(
      evaluate({ inputTokens: 1_000, cacheReadTokens: 12_000 }, { cacheReadTokens: 10_000 }),
    ).toBeUndefined();

    // Callers can override the drop threshold.
    expect(
      evaluate(
        { inputTokens: 500, cacheReadTokens: 8_000 },
        { cacheReadTokens: 10_000 },
        { minCacheReadDropTokens: 2_500 },
      ),
    ).toBeUndefined();
    expect(
      evaluate(
        { inputTokens: 500, cacheReadTokens: 7_500 },
        { cacheReadTokens: 10_000 },
        { minCacheReadDropTokens: 2_500 },
      ),
    ).toBeDefined();
  });

  it('keeps fingerprint and cached-token baselines paired when usage is missing', () => {
    const tracker = new SessionCacheBreakTracker();
    const base = makeReq();
    tracker.prepareRequest('paired', base);
    tracker.settleResponse({
      sessionId: 'paired',
      turnId: 't1',
      usage: { inputTokens: 5_000, cacheReadTokens: 10_000 },
    });

    const changedSystem = {
      ...base,
      systemPrompt: `${base.systemPrompt}\nChanged while usage was missing.`,
    };
    // No usage at all: the baseline does not advance.
    tracker.prepareRequest('paired', changedSystem);
    expect(tracker.settleResponse({ sessionId: 'paired', turnId: 't1' })).toBeUndefined();
    // Usage present but cacheRead missing: still no baseline advance.
    tracker.prepareRequest('paired', changedSystem);
    expect(
      tracker.settleResponse({
        sessionId: 'paired',
        turnId: 't1',
        usage: { inputTokens: 4_000 },
      }),
    ).toBeUndefined();

    // Next measured call compares its request against the same call it measures
    // the drop from (call 1), so the system change is not mislabeled as eviction.
    tracker.prepareRequest('paired', changedSystem);
    const diag = tracker.settleResponse({
      sessionId: 'paired',
      turnId: 't1',
      usage: { inputTokens: 5_000, cacheReadTokens: 6_000 },
    });
    expect(diag).toBeDefined();
    expect(diag!.changedPieces).toEqual(['system']);
    expect(diag!.primaryCause).toBe('system');
    expect(diag!.prevCacheReadTokens).toBe(10_000);
    expect(diag!.cacheReadDropTokens).toBe(4_000);
  });

  it('skips provider-invisible metadata and noisy subtrees in the marker scan', () => {
    const base = makeReq();
    const explosiveDetails = Object.defineProperty({}, 'cache_control', {
      enumerable: true,
      get() {
        throw new Error('details must not be scanned');
      },
    });
    const withDetails = computeLlmRequestCacheFingerprint(
      {
        ...base,
        messages: [
          base.messages[0]!,
          {
            role: 'toolResult',
            toolCallId: 'tc',
            toolName: 'read',
            content: [{ type: 'text', text: 'ok' }],
            details: { cache_control: { type: 'ephemeral' }, lines: ['x'.repeat(512)] },
            timestamp: 123,
          },
        ],
      },
      1,
    );
    const otherDetails = computeLlmRequestCacheFingerprint(
      {
        ...base,
        messages: [
          base.messages[0]!,
          {
            role: 'toolResult',
            toolCallId: 'tc',
            toolName: 'read',
            content: [{ type: 'text', text: 'ok' }],
            details: { cache_control: { type: 'ephemeral', ttl: '1h' }, lines: ['y'.repeat(1024)] },
            timestamp: 999,
          },
        ],
      },
      1,
    );
    // details/timestamp are provider-invisible: neither the cache-control hash
    // nor the history prefix observes them.
    expect(otherDetails.cacheControlHash).toBe(withDetails.cacheControlHash);
    expect(otherDetails.prefixHash).toBe(withDetails.prefixHash);
    expect(() =>
      computeLlmRequestCacheFingerprint(
        {
          ...base,
          messages: [
            {
              role: 'toolResult',
              toolCallId: 'tc',
              toolName: 'read',
              content: [{ type: 'text', text: 'ok' }],
              details: explosiveDetails,
            },
          ],
        },
        1,
      ),
    ).not.toThrow();

    // Model-produced tool arguments and image source payloads are not
    // cache-control directives even when they contain a cache_control key.
    const noisy = computeLlmRequestCacheFingerprint(
      {
        ...base,
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'c1', name: 'read', arguments: { cache_control: { type: 'ephemeral' } } },
            ],
            timestamp: 1,
          },
          {
            role: 'user',
            content: [
              {
                type: 'image',
                data: 'aGVsbG8=',
                mimeType: 'image/png',
                source: { cache_control: { type: 'ephemeral' } },
              },
            ],
          },
        ],
      },
      1,
    );
    const quiet = computeLlmRequestCacheFingerprint(
      {
        ...base,
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { other: true } }],
            timestamp: 1,
          },
          {
            role: 'user',
            content: [
              {
                type: 'image',
                data: 'd29ybGQ=',
                mimeType: 'image/png',
                source: { other: true },
              },
            ],
          },
        ],
      },
      1,
    );
    expect(quiet.cacheControlHash).toBe(noisy.cacheControlHash);

    // A real block-level marker still changes the hash.
    const marked = computeLlmRequestCacheFingerprint(
      {
        ...base,
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'Fix bug', cache_control: { type: 'ephemeral' } }],
          },
        ],
      },
      1,
    );
    const unmarked = computeLlmRequestCacheFingerprint(
      {
        ...base,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Fix bug' }] }],
      },
      1,
    );
    expect(marked.cacheControlHash).not.toBe(unmarked.cacheControlHash);
  });

  it('reuses unchanged message digests and still detects an in-place edit', () => {
    const base = makeReq();
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'Fix bug' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking' }] },
    ];
    const first = computeLlmRequestCacheFingerprint({ ...base, messages }, 1);
    const same = computeLlmRequestCacheFingerprint({ ...base, messages }, 2);
    expect(same.prefixHash).toBe(first.prefixHash);
    expect(same.prefixHashes).toEqual(first.prefixHashes);

    (messages[1]!.content[0] as { text: string }).text = 'Rewritten in place';
    const mutated = computeLlmRequestCacheFingerprint({ ...base, messages }, 3);
    expect(mutated.prefixHashes[0]).toBe(first.prefixHashes[0]);
    expect(mutated.prefixHashes[1]).not.toBe(first.prefixHashes[1]);
    expect(mutated.prefixHash).not.toBe(first.prefixHash);
  });

  it('uses actual wire cache_control markers observed through onPayload', () => {
    const tracker = new SessionCacheBreakTracker();
    const base = makeReq();
    const wirePayload = (ttl: string | undefined) => ({
      model: base.model,
      system: [
        {
          type: 'text',
          text: base.systemPrompt,
          cache_control: { type: 'ephemeral', ...(ttl === undefined ? {} : { ttl }) },
        },
      ],
      tools: [
        {
          name: 'read',
          description: 'Read file',
          input_schema: { type: 'object' },
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Fix bug', cache_control: { type: 'ephemeral' } },
          ],
        },
      ],
    });

    tracker.prepareRequest('wire', base);
    tracker.observeWirePayload('wire', wirePayload('1h'));
    tracker.settleResponse({
      sessionId: 'wire',
      turnId: 't1',
      usage: { inputTokens: 5_000, cacheReadTokens: 10_000 },
    });

    tracker.prepareRequest('wire', base);
    tracker.observeWirePayload('wire', wirePayload(undefined));
    const diag = tracker.settleResponse({
      sessionId: 'wire',
      turnId: 't1',
      usage: { inputTokens: 5_000, cacheReadTokens: 7_000 },
    });
    expect(diag).toBeDefined();
    expect(diag!.primaryCause).toBe('cache_control');
    expect(diag!.changedPieces).toEqual(['cache_control']);
    expect(diag!.cacheControlHashPrev).not.toBe(diag!.cacheControlHashCurr);
  });
});
