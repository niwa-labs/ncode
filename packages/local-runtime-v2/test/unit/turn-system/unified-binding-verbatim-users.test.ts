import { describe, expect, it } from 'vitest';

import {
  COMPACTION_ENTRY_KIND,
  estimateProjectedContextTokens,
  readSavedRetainedUserMessages,
  renderCompactionSummaryText,
  type RetainedUserMessages,
} from '@mavis/context-compaction';

import { createProductUnifiedCompaction } from '../../../src/service/turn-system/compaction/product-unified-compaction.js';
import {
  createTurnContextWire,
  type TurnContextWire,
} from '../../../src/service/turn-system/compaction/context-wire.js';

/**
 * End-to-end verification of deterministic verbatim user-message retention
 * through the durable product compaction path (`createProductUnifiedCompaction`
 * + `createTurnContextWire`):
 * - Fixed-key-order provenance projection (`genuineUserQueryText`,
 *   `canonicalTextRange`, `archonCompaction`, `hostMetadata`) preserving
 *   identical SHA-256 entry IDs across JSON round trips.
 * - Top-level `retainedUserMessages` persisted on canonical `compactionSummary`,
 *   projected back into `mcode.compaction` on rebuild/restart, and carried over
 *   across iterative compactions (1st -> restart -> 2nd).
 * - Commit-time re-deduplication against a mid-job steered message in `kept`.
 * - Durable wire rendering (`canonicalWireMessage`) delivering ONE user record
 *   containing `summary + <verbatim-user-messages>` while keeping `summary` pure.
 * - Deterministic fallback retaining verbatim user messages when breaker opens.
 */

function canonicalAnswer(timestamp: number, totalTokens: number, text = 'answer'): unknown {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'anthropic-messages',
    provider: 'p',
    model: 'm',
    stopReason: 'stop',
    timestamp,
    usage: {
      input: totalTokens - 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function composeProduct(options?: {
  readonly windowTokens?: number;
  readonly summaryText?: () => string;
  readonly failSummary?: () => boolean;
  readonly onBeforeSummary?: () => Promise<void>;
}) {
  const windowTokens = options?.windowTokens ?? 200_000;
  const commits: { readonly method: string; readonly messages: readonly unknown[]; readonly summary: string }[] = [];
  const canonical: { messages: unknown[] } = { messages: [] };
  const model = { provider: 'p', modelId: 'm', contextWindowTokens: windowTokens };

  const binding = createProductUnifiedCompaction({
    sessions: {
      get: async () =>
        ({
          sessionId: 's',
          agentName: 'fixture',
          workspaceDir: '/tmp/unified-verbatim-fixture',
          runtime: 'v2',
          sessionType: 'standard',
          sessionKind: 'session',
          archived: false,
          status: 'active',
          effectiveModel: 'p/m',
          createdAtMs: 1,
          updatedAtMs: 1,
        }) as never,
    },
    agents: { getExecutionSnapshot: async () => ({ agentName: 'fixture', systemPrompt: 'sys' }) } as never,
    preparation: {
      buildAgentConfig: async () => ({}),
      resolveModel: async () => ({
        model: { id: 'm', provider: 'p', contextWindow: windowTokens, maxTokens: 4096 },
        streamFn: async () => {
          await options?.onBeforeSummary?.();
          if (options?.failSummary?.()) {
            return {
              result: async () => ({
                content: [],
                stopReason: 'error',
                errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"invalid params"}}',
                api: 'anthropic-messages',
                provider: 'p',
                model: 'm',
                timestamp: 1,
              }),
            };
          }
          return {
            result: async () => ({
              content: [{ type: 'text', text: options?.summaryText?.() ?? 'PURE SUMMARY' }],
              stopReason: 'stop',
              usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
              api: 'anthropic-messages',
              provider: 'p',
              model: 'm',
              timestamp: 1,
            }),
          };
        },
      }),
    } as never,
    canonicalHistory: {
      readActive: async () => ({ messages: [...canonical.messages], identityVector: [] }),
      compact: async (change) => {
        commits.push({ method: change.method, messages: change.messages, summary: change.summary });
        canonical.messages = [...change.messages];
        return change;
      },
    },
  });

  const wire = createTurnContextWire({ compactionFor: binding.compactionFor });
  const contextWire: TurnContextWire = {
    ...wire,
    seed: (input) => {
      canonical.messages = [...input.messages];
      binding.observeSeed(input);
      wire.seed(input);
    },
    observeCommit: (change) => {
      canonical.messages =
        change.reason === 'replaceMessages'
          ? [...change.messages]
          : [...canonical.messages, ...change.messages];
      binding.observeCommit(change);
      wire.observeCommit(change);
    },
  };

  return { binding, wire: contextWire, model, commits, canonical };
}

describe('product-unified-compaction verbatim user-message retention', () => {
  it('filters provenance/wrappers, keeps summary pure, renders ONE wire user record, and carries head+tail across restart + 2nd compaction', async () => {
    let summarySeq = 0;
    const { binding, wire, model, commits, canonical } = composeProduct({
      windowTokens: 200_000,
      summaryText: () => `PURE SUMMARY #${++summarySeq}`,
    });

    const initialConstraint = 'Initial constraint: keep <system-reminder> literal and never drop SQL indexes';
    const batchedPrompt = 'Second requirement from immediate-send batch';
    const pad = 'm'.repeat(40_000); // 10k tokens per turn

    wire.seed({
      sessionId: 's',
      model,
      messages: [
        // Genuine user message with exact provenance mentioning <system-reminder> literally.
        {
          role: 'user',
          content: `<system-reminder>host context</system-reminder>\n\n${initialConstraint}`,
          genuineUserQueryText: initialConstraint,
          timestamp: 1,
        },
        canonicalAnswer(2, 40_000, pad),
        // Host-submitted automated turn (empty genuineUserQueryText) -> excluded!
        {
          role: 'user',
          content: 'Automated goal continuation',
          genuineUserQueryText: '',
          timestamp: 3,
        },
        canonicalAnswer(4, 60_000, 'ok'),
        // Background-task delivery -> excluded!
        {
          role: 'user',
          content: 'Background job finished',
          hostMetadata: { backgroundTaskOrigin: { taskId: 'bg-1' } },
          timestamp: 5,
        },
        canonicalAnswer(6, 80_000, 'ok'),
        // Immediate-send batched genuine user message wrapped with <skill> -> kept cleanly!
        {
          role: 'user',
          content: `<skill name="s1" location="/s1">\ninstructions\n</skill>\n\n${batchedPrompt}`,
          hostMetadata: { immediateSendBatchId: 'batch-1' },
          timestamp: 7,
        },
        canonicalAnswer(8, 120_000, pad),
        // Kept tail turn (after cut point):
        {
          role: 'user',
          content: `Kept tail turn ${'k'.repeat(24_000)}`,
          timestamp: 9,
        },
        canonicalAnswer(10, 190_000, 'n'.repeat(60_000)),
      ],
    });

    // Compaction #1
    const first = (await wire.compactionBarrier('s')!.runBlocking())!;
    expect(first).not.toBeNull();
    expect(commits).toHaveLength(1);
    const cp1 = commits[0]!.messages[0] as {
      role: string;
      summary: string;
      retainedUserMessages?: RetainedUserMessages;
    };
    expect(cp1.role).toBe('compactionSummary');
    expect(cp1.summary).toBe('PURE SUMMARY #1');
    expect(cp1.retainedUserMessages).toEqual({
      head: [],
      tail: [initialConstraint, batchedPrompt],
      omittedCount: 0,
      omittedTokens: 0,
    });

    // Wire projection renders summary + <verbatim-user-messages> as ONE user record.
    wire.observeCommit({ sessionId: 's', reason: 'replaceMessages', messages: first.replacement });
    const projectedWire = wire.projection('s')!.project()!;
    expect(projectedWire.records[0]!.role).toBe('user');
    expect(projectedWire.records[0]!.text).toBe(renderCompactionSummaryText(cp1));
    expect(projectedWire.records[0]!.text).toContain('<verbatim-user-messages>');
    expect(projectedWire.records[0]!.text).toContain(initialConstraint);
    expect(projectedWire.records[0]!.text).toContain(batchedPrompt);
    expect(projectedWire.records[0]!.text).not.toContain('Automated goal continuation');
    expect(projectedWire.records[0]!.text).not.toContain('Background job finished');

    // Measure agrees with projected token oracle (includes <verbatim-user-messages>).
    const entriesAfterCp1 = binding.compactionFor('s')!.entries();
    expect(entriesAfterCp1[0]!.kind).toBe(COMPACTION_ENTRY_KIND);
    expect(readSavedRetainedUserMessages(entriesAfterCp1[0]!.payload)).toEqual(cp1.retainedUserMessages);
    expect(wire.contextMeasure('s')!.tokens).toBe(estimateProjectedContextTokens(entriesAfterCp1).tokens);

    // Simulate daemon restart: JSON round-trip persisted canonical history into a fresh binding!
    const persistedJson = JSON.parse(JSON.stringify(canonical.messages)) as unknown[];
    const restarted = composeProduct({
      windowTokens: 200_000,
      summaryText: () => 'PURE SUMMARY #2',
    });
    const afterRestartMessages = [
      ...persistedJson,
      { role: 'user', content: 'Post-restart follow-up prompt', timestamp: Date.now() + 1_000 },
      canonicalAnswer(Date.now() + 2_000, 180_000, 'r'.repeat(80_000)),
    ];
    restarted.wire.seed({
      sessionId: 's',
      model: restarted.model,
      messages: afterRestartMessages,
    });

    // Compaction #2 after restart carries Turn 1's initial constraint forward!
    const second = (await restarted.wire.compactionBarrier('s')!.runBlocking())!;
    expect(second).not.toBeNull();
    const cp2 = restarted.commits[0]!.messages[0] as {
      role: string;
      summary: string;
      retainedUserMessages?: RetainedUserMessages;
    };
    expect(cp2.summary).toContain('PURE SUMMARY #2');
    expect(cp2.summary).not.toContain('<verbatim-user-messages>');
    expect(cp2.retainedUserMessages).toBeDefined();
    const carriedTexts = [...cp2.retainedUserMessages!.head, ...cp2.retainedUserMessages!.tail];
    expect(carriedTexts).toContain(initialConstraint);
    expect(carriedTexts).toContain(batchedPrompt);
    expect(carriedTexts.some((text) => text.startsWith('Kept tail turn'))).toBe(true);
  });

  it('re-deduplicates retainedUserMessages against a mid-job steer appended to canonical history before commit', async () => {
    let steerInserted = false;
    const steerText = 'Repeated instruction from mid-job steer';
    const { wire, model, commits, canonical } = composeProduct({
      windowTokens: 200_000,
      onBeforeSummary: async () => {
        if (steerInserted) return;
        steerInserted = true;
        // Mid-job steer appends a user message identical to an earlier summarized prompt.
        canonical.messages.push({ role: 'user', content: steerText, timestamp: 99 });
      },
    });

    wire.seed({
      sessionId: 's',
      model,
      messages: [
        { role: 'user', content: 'Early unique prompt', timestamp: 1 },
        canonicalAnswer(2, 40_000, 'a'.repeat(40_000)),
        { role: 'user', content: steerText, timestamp: 3 },
        canonicalAnswer(4, 120_000, 'b'.repeat(40_000)),
        { role: 'user', content: `Kept tail ${'k'.repeat(24_000)}`, timestamp: 5 },
        canonicalAnswer(6, 190_000, 'c'.repeat(60_000)),
      ],
    });

    await wire.compactionBarrier('s')!.runBlocking();
    expect(commits).toHaveLength(1);
    const cp = commits[0]!.messages[0] as { retainedUserMessages?: RetainedUserMessages };
    // `steerText` is now in commit-time `kept`, so commit-time re-dedup excludes it!
    expect(cp.retainedUserMessages).toEqual({
      head: [],
      tail: ['Early unique prompt'],
      omittedCount: 0,
      omittedTokens: 0,
    });
  });

  it('keeps SHA-256 user entry IDs identical when canonicalTextRange keys are reordered through JSON', () => {
    const { binding, model } = composeProduct({ windowTokens: 200_000 });
    const msgA = {
      role: 'user',
      content: 'prefix real prompt',
      canonicalTextRange: { startOffset: 7, endOffset: 18 },
      genuineUserQueryText: 'real prompt',
      timestamp: 1,
    };
    const msgB = {
      role: 'user',
      content: 'prefix real prompt',
      canonicalTextRange: { endOffset: 18, startOffset: 7 },
      genuineUserQueryText: 'real prompt',
      timestamp: 1,
    };
    binding.observeSeed({ sessionId: 's', messages: [msgA], model });
    const idA = binding.compactionFor('s')!.entries()[0]!.id;
    binding.observeSeed({ sessionId: 's', messages: [msgB], model });
    const idB = binding.compactionFor('s')!.entries()[0]!.id;
    expect(idB).toBe(idA);
  });

  it('retains verbatim user messages on the deterministic fallback path when the breaker opens', async () => {
    const { wire, model, commits } = composeProduct({
      windowTokens: 200_000,
      failSummary: () => true,
    });

    wire.seed({
      sessionId: 's',
      model,
      messages: [
        { role: 'user', content: 'Critical constraint preserved under fallback', timestamp: 1 },
        canonicalAnswer(2, 100_000, 'a'.repeat(40_000)),
        { role: 'user', content: `Recent tail ${'r'.repeat(24_000)}`, timestamp: 3 },
        canonicalAnswer(4, 190_000, 'b'.repeat(60_000)),
      ],
    });

    // `seed()` triggered the blocking LLM attempt which failed with 400 and
    // opened the breaker; await idle, then runBlocking() cuts via the
    // deterministic fallback while preserving verbatim user messages!
    await wire.whenCompactionIdle('s');
    const fallback = (await wire.compactionBarrier('s')!.runBlocking())!;
    expect(fallback.deterministic).toBe(true);
    expect(commits).toHaveLength(1);
    expect(commits[0]!.method).toBe('deterministic_fallback');
    const cp = commits[0]!.messages[0] as { summary: string; retainedUserMessages?: RetainedUserMessages };
    expect(cp.summary).toContain('## Tool Activity');
    expect(cp.retainedUserMessages).toEqual({
      head: [],
      tail: ['Critical constraint preserved under fallback'],
      omittedCount: 0,
      omittedTokens: 0,
    });
  });
});
