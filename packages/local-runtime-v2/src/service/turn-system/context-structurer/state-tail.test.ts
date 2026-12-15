import { describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai/compat';

import {
  WORK_STATE_DELTA_CUSTOM_TYPE,
  buildStructuredTailSnapshot,
  computeStructuredTailDiff,
  createContextStructurerExtension,
  hasStageOrBeliefTransition,
  resolveContextStructurerConfig,
  type ContextStructurerSessionManager,
  type StructurerFlushResult,
  type StructurerPersistedState,
} from './index.js';

const MOCK_MODEL = {
  id: 'MiniMax-M4',
  name: 'MiniMax-M4',
  api: 'anthropic-messages',
  provider: 'minimax',
  baseUrl: 'https://example.invalid',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 16_000,
} as unknown as Model<Api>;

function makePersistedState(
  overrides: Partial<StructurerPersistedState> = {},
): StructurerPersistedState {
  return {
    version: 1,
    mainSessionId: 'sess-tail-1',
    structurerSessionId: 'struct-tail-1',
    mode: 'living',
    topology: 'nested_graph',
    toolProtocol: 'unified_f3',
    thinkerCompactionStrategy: 'wire_verbatim',
    messages: [],
    lastIngestedMessageCount: 4,
    lastIngestedEntryId: 'msg_4',
    lastRewrittenEntryId: null,
    stagePlanInitialized: true,
    blocks: [],
    subtasks: [
      {
        id: 'S1',
        title: 'Inspect parser',
        status: 'in_progress',
        isStage: true,
        progressPct: 40,
      },
    ],
    verifiedFacts: ['parser.ts:42 rejects empty token stream'],
    filesTouched: ['src/parser.ts'],
    editsApplied: [],
    decisionsAndConstraints: ['Keep public API backward compatible'],
    openNext: ['Check caller in src/lexer.ts'],
    doNotRepeat: ['Avoid full repo grep of node_modules'],
    beliefLedger: {
      leading: 'H1',
      hypotheses: [
        {
          id: 'H1',
          statement: 'Missing EOF sentinel in tokenizer',
          state: 'open',
          basis: 'observed',
          evidence: [{ step: 'E1', quote: 'eof === undefined' }],
        },
      ],
    },
    mustKeepSteps: [],
    flushCount: 0,
    shelfBlocksSinceMerge: 0,
    rolloverCount: 0,
    usedTokens: 1_200,
    contextWindowTokens: 200_000,
    updatedAtMs: 1_000,
    ...overrides,
  };
}

describe('AOSST (--context-mode tail)', () => {
  it('resolves tail mode with rewriteEnabled=false, tailEnabled=true, and leaves raw baseline untouched', () => {
    const rawCfg = resolveContextStructurerConfig('MiniMax-M4', {}, undefined, {
      contextMode: 'raw',
      stages: 'off',
    });
    expect(rawCfg.enabled).toBe(false);
    expect(rawCfg.rewriteEnabled).toBe(false);
    expect(rawCfg.tailEnabled).toBe(false);
    expect(rawCfg.workerCompaction).toBe('wire_verbatim');

    const tailCfg = resolveContextStructurerConfig('MiniMax-M4', {}, undefined, {
      contextMode: 'tail',
    });
    expect(tailCfg.enabled).toBe(true);
    expect(tailCfg.rewriteEnabled).toBe(false);
    expect(tailCfg.tailEnabled).toBe(true);
    expect(tailCfg.contextPreset).toBe('tail');
    expect(tailCfg.workerCompaction).toBe('structured_tail');
    expect(tailCfg.tailUpdateTokens).toBe(18_000);
    expect(tailCfg.stages).toBe('track');
  });

  it('computes deterministic RFC-7386 diffs, emits 0 tokens on empty diff, and uses positive framing', () => {
    const state1 = makePersistedState();
    const snap1 = buildStructuredTailSnapshot(state1);

    const diff1 = computeStructuredTailDiff({
      previous: undefined,
      current: snap1,
      nextVersion: 1,
    });
    expect(diff1).toBeDefined();
    expect(diff1!.version).toBe(1);
    expect(diff1!.supersedes).toBe(0);
    expect(diff1!.rendered).toContain('<work-state-delta version="v1" supersedes="v0">');
    expect(diff1!.rendered).toContain('</work-state-delta>');
    expect(diff1!.rendered).toContain('already_explored_or_ruled_out');
    expect(diff1!.rendered.toLowerCase()).not.toContain('do not');
    expect(diff1!.rendered.toLowerCase()).not.toContain('do_not_repeat');

    // Demand-driven silence: identical snapshot yields undefined (0 tokens).
    const noopDiff = computeStructuredTailDiff({
      previous: snap1,
      current: snap1,
      nextVersion: 2,
    });
    expect(noopDiff).toBeUndefined();

    // State transition produces compact v2 delta containing only changed fields.
    const state2 = makePersistedState({
      editsApplied: ['Added EOF guard in src/parser.ts:42'],
      beliefLedger: {
        leading: 'H1',
        hypotheses: [
          {
            id: 'H1',
            statement: 'Missing EOF sentinel in tokenizer',
            state: 'supported',
            basis: 'observed',
            evidence: [{ step: 'E1', quote: 'eof === undefined' }],
          },
        ],
      },
    });
    const snap2 = buildStructuredTailSnapshot(state2);
    expect(hasStageOrBeliefTransition(snap1, snap2)).toBe(true);

    const diff2 = computeStructuredTailDiff({
      previous: snap1,
      current: snap2,
      nextVersion: 2,
    });
    expect(diff2).toBeDefined();
    expect(diff2!.rendered).toContain('<work-state-delta version="v2" supersedes="v1">');
    expect(diff2!.changedFields).toEqual(['edits_applied', 'belief_ledger']);
    expect(diff2!.patch).not.toHaveProperty('verified_facts');
    expect(diff2!.patch).not.toHaveProperty('files_touched');
  });

  it('never rewrites Worker history in tail mode, emits append-only delta on change, and stays silent on empty diff', async () => {
    let currentPersisted: StructurerPersistedState = makePersistedState({
      lastIngestedEntryId: 'msg_1',
      lastIngestedMessageCount: 1,
    });
    let updateCall = 0;

    const sessionManager = {
      load: vi.fn(async () => currentPersisted),
      observeRawWorkerMessages: vi.fn(),
      getEvidenceIdForToolCall: vi.fn(() => undefined),
      recordTailDeltaEmitted: vi.fn((_sid: string, rec) => {
        currentPersisted = {
          ...currentPersisted,
          lastEmittedTailSnapshot: rec.snapshot,
          tailDeltaVersion: rec.version,
          lastTailEmittedEntryId: rec.entryId,
        };
      }),
      updateStageProgress: vi.fn(async () => {
        updateCall += 1;
        if (updateCall === 1) {
          currentPersisted = {
            ...currentPersisted,
            lastIngestedEntryId: 'msg_3',
            lastIngestedMessageCount: 3,
          };
        } else if (updateCall === 2) {
          // No material change in state -> must trigger demand-driven silence (0 tokens)!
          currentPersisted = {
            ...currentPersisted,
            lastIngestedEntryId: 'msg_5',
            lastIngestedMessageCount: 5,
          };
        } else {
          // Typed belief transition -> must emit v2!
          currentPersisted = {
            ...currentPersisted,
            lastIngestedEntryId: 'msg_7',
            lastIngestedMessageCount: 7,
            beliefLedger: {
              leading: 'H2',
              hypotheses: [
                {
                  id: 'H1',
                  statement: 'Missing EOF sentinel in tokenizer',
                  state: 'refuted',
                  basis: 'observed',
                  evidence: [{ step: 'E2', quote: 'EOF present' }],
                },
                {
                  id: 'H2',
                  statement: 'Off-by-one slice length',
                  state: 'supported',
                  basis: 'observed',
                  evidence: [{ step: 'E3', quote: 'len - 1' }],
                },
              ],
            },
          };
        }
        const res: StructurerFlushResult = {
          state: currentPersisted,
          parsed: {},
          latencyMs: 5,
          inputTokens: 100,
          outputTokens: 50,
          rolledOver: false,
        };
        return res;
      }),
      flushDelta: vi.fn(async () => {
        throw new Error('flushDelta / rewrite MUST NEVER be called in tail mode!');
      }),
    } as unknown as ContextStructurerSessionManager;

    const ext = createContextStructurerExtension({
      sessionManager,
      getSessionStrategyOverride: () => ({ contextMode: 'tail' }),
      env: {
        NCODE_CONTEXT_STRUCTURER_SYNC: '1',
        NCODE_CONTEXT_STRUCTURER_STAGE_TOKENS: '500',
        NCODE_CONTEXT_STRUCTURER_TAIL_UPDATE_TOKENS: '1000',
        NCODE_CONTEXT_STRUCTURER_TRIGGER_TOKENS: '1000',
      },
    });

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    ext.init({
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        handlers.set(event, fn);
      },
    } as never);

    const beforeLlm = handlers.get('before_llm_call')!;
    const bigBody = 'x'.repeat(6_000); // > triggerTokens (1000) to prove rewrite NEVER triggers!
    const mkMsg = (id: string, role: 'user' | 'assistant' | 'toolResult', text: string): AgentMessage =>
      ({
        id,
        role,
        ...(role === 'toolResult' ? { toolName: 'read', toolCallId: `tc_${id}`, isError: false } : {}),
        content: [{ type: 'text', text }],
        timestamp: 100,
      }) as unknown as AgentMessage;

    // Pass 1: First non-empty tail delta emitted via appendMessage (NEVER replaceMessages!).
    const msgs1 = [
      mkMsg('msg_1', 'user', 'Fix parser bug'),
      mkMsg('msg_2', 'assistant', 'Reading parser'),
      mkMsg('msg_3', 'toolResult', bigBody),
    ];
    const dec1 = (await beforeLlm({
      sessionId: 'sess-tail-1',
      turnId: 'turn-1',
      model: MOCK_MODEL,
      messages: msgs1,
      canonicalMessages: msgs1,
    })) as { type: string; message?: { customType?: string; content?: string } };

    expect(dec1.type).toBe('appendMessage');
    expect(dec1.message?.customType).toBe(WORK_STATE_DELTA_CUSTOM_TYPE);
    expect(dec1.message?.content).toContain('<work-state-delta version="v1" supersedes="v0">');
    expect(sessionManager.flushDelta).not.toHaveBeenCalled();

    // Pass 2: Thinker observes more tokens, but state diff is empty -> demand-driven silence!
    const msgs2 = [
      ...msgs1,
      mkMsg('msg_4', 'assistant', 'Reading lexer'),
      mkMsg('msg_5', 'toolResult', bigBody),
    ];
    const dec2 = (await beforeLlm({
      sessionId: 'sess-tail-1',
      turnId: 'turn-1',
      model: MOCK_MODEL,
      messages: msgs2,
      canonicalMessages: msgs2,
    })) as { type: string };

    expect(dec2.type).toBe('continue');
    expect(sessionManager.flushDelta).not.toHaveBeenCalled();

    // Pass 3: Typed belief_ledger transition -> emits v2 superseding v1, still append-only!
    const msgs3 = [
      ...msgs2,
      mkMsg('msg_6', 'assistant', 'Running repro'),
      mkMsg('msg_7', 'toolResult', bigBody),
    ];
    const dec3 = (await beforeLlm({
      sessionId: 'sess-tail-1',
      turnId: 'turn-1',
      model: MOCK_MODEL,
      messages: msgs3,
      canonicalMessages: msgs3,
    })) as { type: string; message?: { customType?: string; content?: string } };

    expect(dec3.type).toBe('appendMessage');
    expect(dec3.message?.customType).toBe(WORK_STATE_DELTA_CUSTOM_TYPE);
    expect(dec3.message?.content).toContain('<work-state-delta version="v2" supersedes="v1">');
    expect(sessionManager.flushDelta).not.toHaveBeenCalled();
  });
});
