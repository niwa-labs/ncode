import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Message, Model } from '@earendil-works/pi-ai/compat';
import type { PiBeforeLlmCallHook, PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';

import {
  ContextStructurerSessionManager,
  THINKER_ADVISOR_SYSTEM_PROMPT,
  UNIFIED_COMPANION_SYSTEM_PROMPT,
  UNIFIED_CRYSTALLIZE_PLAN_SPEC,
  UNIFIED_CRYSTALLIZE_PLAN_SYSTEM_PROMPT,
  UNIFIED_FOLD_TURN_LEDGER_SPEC,
  UNIFIED_FOLD_TURN_SPEC,
  UNIFIED_PATCH_WORK_STATE_LEDGER_SPEC,
  UNIFIED_PATCH_WORK_STATE_SPEC,
  UNIFIED_PREPARE_REVIEW_SPEC,
  UNIFIED_PREPARE_REVIEW_SYSTEM_PROMPT,
  UNIFIED_PROMOTE_LEVEL_SPEC,
  buildRewrittenMessages,
  buildUnifiedCompanionSystemPrompt,
  createContextStructurerExtension,
  createSessionContextStrategyFileStore,
  createSessionContextStrategyRegistry,
  estimateTokens,
  extractBeliefLedger,
  extractMustKeepSteps,
  extractSubtasksFromStructuredOutput,
  formatTrustHeader,
  resolveContextStructurerConfig,
  sanitizePersistedStructurerHistory,
  validateAndNormalizeStructurerPayload,
  type BeliefLedger,
  type ContextRewriteTelemetryEvent,
  type FoldedTurnBlock,
  type StructurerPersistedState,
  type StructurerUsageEvent,
} from './index.js';
import { createRuntimeContextCompressorRegistry } from '../compaction/compressor-registry.js';

const tmpDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ncode-structurer-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function fakeModel(id = 'MiniMax-M3.1-Flash', contextWindow = 200_000): Model<Api> {
  return {
    id,
    name: id,
    api: 'anthropic-messages',
    provider: 'minimax',
    baseUrl: 'https://example.invalid',
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 16_384,
  };
}

function makeFakeStreamFn(responses: Array<{ readonly toolName: string; readonly args: Record<string, unknown>; readonly inputTokens?: number; readonly outputTokens?: number }>) {
  let callIndex = 0;
  const calls: Array<{
    messageCount: number;
    systemPrompt: string;
    toolNames: string[];
    messages: unknown[];
    reasoning?: unknown;
  }> = [];

  const streamFn = (
    _model: Model<Api>,
    context: {
      systemPrompt?: string;
      messages: Array<{ role?: string; content?: string; toolsAdded?: Array<{ name: string }> }>;
      tools?: Array<{ name: string }>;
    },
    options?: { reasoning?: unknown },
  ) => {
    const firstSys = context.messages[0]?.role === 'system' ? context.messages[0] : undefined;
    const toolsList = context.tools ?? firstSys?.toolsAdded ?? [];
    calls.push({
      messageCount: context.messages.length,
      systemPrompt: context.systemPrompt ?? (typeof firstSys?.content === 'string' ? firstSys.content : ''),
      toolNames: toolsList.map((t) => t.name),
      messages: context.messages,
      reasoning: options?.reasoning,
    });
    const spec = responses[Math.min(callIndex, responses.length - 1)]!;
    callIndex += 1;
    const msg: AssistantMessage = {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: `tc_${callIndex}`,
          name: spec.toolName,
          arguments: spec.args,
        },
      ],
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      usage: {
        input: spec.inputTokens ?? 4_000,
        output: spec.outputTokens ?? 900,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: (spec.inputTokens ?? 4_000) + (spec.outputTokens ?? 900),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: Date.now(),
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'done', reason: 'toolUse', message: msg };
      },
      result: async () => msg,
    } as never;
  };

  return { streamFn, calls };
}

function makeToolConversation(rounds: number, payloadChars = 1_600): AgentMessage[] {
  const messages: AgentMessage[] = [
    {
      role: 'user',
      content: 'Fix the failing authentication retry handler and add regression tests.',
      timestamp: 1_000,
    } as unknown as AgentMessage,
  ];
  for (let i = 1; i <= rounds; i += 1) {
    const tcId = `call_${i}`;
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: `Inspecting step ${i}` },
        { type: 'toolCall', id: tcId, name: 'read', arguments: { path: `src/file_${i}.ts` } },
      ],
      timestamp: 1_000 + i * 2,
    } as unknown as AgentMessage);
    messages.push({
      role: 'toolResult',
      toolCallId: tcId,
      toolName: 'read',
      isError: false,
      content: [{ type: 'text', text: `file_${i} content: ${'x'.repeat(payloadChars)}` }],
      timestamp: 1_000 + i * 2 + 1,
    } as unknown as AgentMessage);
  }
  return messages;
}

describe('context-structurer config & schemas', () => {
  it('stays opt-in (raw + stages off) by default for all models including M4 and M3.1-Flash', () => {
    const flash = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {});
    expect(flash.enabled).toBe(false);
    expect(flash.rewriteEnabled).toBe(false);
    expect(flash.contextPreset).toBe('raw');
    expect(flash.stages).toBe('off');
    expect(flash.topology).toBe('nested_graph');
    expect(flash.retention).toBe('r2');
    expect(flash.sync).toBe(false);
    expect(flash.bootstrapEffort).toBe('xhigh');
    expect(flash.helperEffort).toBe('xhigh');

    const m4 = resolveContextStructurerConfig('MiniMax-M4', {});
    expect(m4.enabled).toBe(false);
    expect(m4.contextPreset).toBe('raw');
    expect(m4.stages).toBe('off');

    const withSaved = resolveContextStructurerConfig(
      'MiniMax-M3.1-Flash',
      {},
      { model: 'minimax/MiniMax-M3', effort: 'max' },
    );
    expect(withSaved.enabled).toBe(false);
    expect(withSaved.helperModel).toBe('minimax/MiniMax-M3');
    expect(withSaved.helperEffort).toBe('max');
    expect(withSaved.bootstrapEffort).toBe('max');

    const other = resolveContextStructurerConfig('gpt-5', {});
    expect(other.enabled).toBe(false);

    const override = resolveContextStructurerConfig('gpt-5', {
      NCODE_CONTEXT_STRUCTURER: '1',
      NCODE_CONTEXT_STRUCTURER_MODE: 'shelf',
      NCODE_CONTEXT_STRUCTURER_TOPOLOGY: 'nested_graph',
      NCODE_CONTEXT_STRUCTURER_RETENTION: 'r0',
      NCODE_CONTEXT_STRUCTURER_SYNC: 'true',
      NCODE_CONTEXT_STRUCTURER_MODEL: 'openai/gpt-6-luna',
      NCODE_CONTEXT_STRUCTURER_EFFORT: 'low',
    });
    expect(override.enabled).toBe(true);
    expect(override.rewriteEnabled).toBe(true);
    expect(override.contextPreset).toBe('graph');
    expect(override.stages).toBe('steer');
    expect(override.mode).toBe('shelf');
    expect(override.topology).toBe('nested_graph');
    expect(override.retention).toBe('r0');
    expect(override.sync).toBe(true);
    expect(override.helperModel).toBe('openai/gpt-6-luna');
    expect(override.helperEffort).toBe('low');
  });

  it('extracts normalized subtasks across all 5 topologies', () => {
    expect(
      extractSubtasksFromStructuredOutput('file_map', {
        modules_and_files: [
          { path: 'src/auth.ts', state: 'edited_done' },
          { path: 'src/retry.ts', state: 'edited_partial' },
        ],
        verification_and_remaining_queue: [
          { step: 'Run auth tests', status: 'blocked', detail: 'Needs fixture' },
        ],
        must_keep_steps: ['S02', 'S05'],
      }),
    ).toEqual([
      { id: 'F1', title: 'edited_done: src/auth.ts', status: 'done', files: ['src/auth.ts'] },
      { id: 'F2', title: 'edited_partial: src/retry.ts', status: 'in_progress', files: ['src/retry.ts'] },
      { id: 'V3', title: 'Run auth tests', status: 'blocked', detail: 'Needs fixture' },
    ]);

    expect(
      extractSubtasksFromStructuredOutput('nested_graph', {
        epics: [
          {
            id: 'E1',
            title: 'Auth retry fix',
            status: 'in_progress',
            progress_pct: 47,
            subtasks: [
              { id: 'S1', title: 'Read client.ts', status: 'done', done: true },
              { id: 'S2', title: 'Update backoff', status: 'in_progress', done: false },
            ],
          },
        ],
      }),
    ).toEqual([
      { id: 'E1', title: 'Auth retry fix', status: 'in_progress', isStage: true, progressPct: 45 },
      { id: 'S1', title: 'Read client.ts', status: 'done', parentId: 'E1', done: true },
      { id: 'S2', title: 'Update backoff', status: 'in_progress', parentId: 'E1', done: false },
    ]);

    expect(
      extractSubtasksFromStructuredOutput('tree', {
        branches: [
          {
            id: 'B1',
            area: 'Root goal',
            status: 'in_progress',
            children: [{ id: 'C1', title: 'Child branch', status: 'todo' }],
          },
        ],
      }),
    ).toEqual([
      { id: 'B1', title: 'Root goal', status: 'in_progress' },
      { id: 'C1', title: 'Child branch', status: 'todo', parentId: 'B1' },
    ]);

    expect(
      extractSubtasksFromStructuredOutput('dag', {
        nodes: [
          { id: 'N1', kind: 'task', label: 'Audit routes', status: 'done' },
          { id: 'N2', kind: 'file', label: 'src/auth.ts', status: 'done' },
          { id: 'N3', kind: 'test', label: 'Verify 401 retry', status: 'todo' },
        ],
      }),
    ).toEqual([
      { id: 'N1', title: 'Audit routes', status: 'done' },
      { id: 'N3', title: 'Verify 401 retry', status: 'todo' },
    ]);

    expect(
      extractSubtasksFromStructuredOutput('flat_list', {
        tasks: [{ id: 'F1', title: 'Flat item', status: 'done' }],
      }),
    ).toEqual([{ id: 'F1', title: 'Flat item', status: 'done' }]);

    expect(extractMustKeepSteps({ must_keep_steps: ['S01', 'S04'] })).toEqual(['S01', 'S04']);
  });
});

describe('ContextStructurerSessionManager', () => {
  it('links a persistent hidden child session, supports shelf accumulation + merge, and self-rolls over at 50%', async () => {
    const dir = createTempDir();
    let hiddenCreateCount = 0;
    const manager = new ContextStructurerSessionManager({
      stateDir: dir,
      sessionLinkHost: {
        ensureHiddenChildSession: async ({ parentSessionId }) => {
          hiddenCreateCount += 1;
          return `hidden-child-${parentSessionId}`;
        },
      },
    });

    const { streamFn } = makeFakeStreamFn([
      {
        toolName: 'emit_context_nested_graph',
        args: {
          global_constraints: ['Fix auth retry'],
          epics: [
            {
              id: 'E1',
              title: 'Auth retry',
              status: 'in_progress',
              subtasks: [
                {
                  id: 'T1',
                  title: 'Read auth.ts',
                  status: 'done',
                  done: true,
                  touches_files: ['src/auth.ts'],
                  facts_and_edits: ['L42 checks 401'],
                },
              ],
            },
          ],
          code_relations: [],
          dead_ends_and_do_not_repeat: [],
          must_keep_steps: ['S01'],
        },
        inputTokens: 12_000,
        outputTokens: 1_200,
      },
      {
        toolName: 'emit_context_nested_graph',
        args: {
          global_constraints: ['Fix auth retry'],
          epics: [
            {
              id: 'E1',
              title: 'Auth retry',
              status: 'done',
              progress_pct: 100,
              subtasks: [
                {
                  id: 'T1',
                  title: 'Read auth.ts',
                  status: 'done',
                  done: true,
                  touches_files: ['src/auth.ts'],
                  facts_and_edits: ['L42 checks 401'],
                },
                {
                  id: 'T2',
                  title: 'Edit auth.ts',
                  status: 'done',
                  done: true,
                  touches_files: ['src/auth.ts'],
                  facts_and_edits: ['Added retry cap'],
                },
              ],
            },
          ],
          code_relations: [],
          dead_ends_and_do_not_repeat: [],
          must_keep_steps: ['S02'],
        },
        // Trigger self-rollover (> 50% of 100k window)
        inputTokens: 56_000,
        outputTokens: 1_500,
      },
    ]);

    const config = {
      ...resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_MODE: 'shelf',
        NCODE_CONTEXT_STRUCTURER_SHELF_MERGE_EVERY: '2',
      }),
      selfRolloverRatio: 0.5,
    };

    const first = await manager.flushDelta({
      mainSessionId: 'sess-main-1',
      config,
      originalPrompt: 'Fix auth retry',
      deltaText: '### S01 | tool=read\nauth.ts',
      deltaStepRange: ['S01', 'S04'],
      snapshotMessageCount: 9,
      snapshotEntryId: 'entry-9',
      llm: { model: fakeModel('MiniMax-M3.1-Flash', 100_000), streamFn },
    });

    expect(first.state.structurerSessionId).toBe('hidden-child-sess-main-1');
    expect(first.state.blocks).toHaveLength(1);
    expect(first.state.flushCount).toBe(1);
    expect(first.rolledOver).toBe(false);
    expect(hiddenCreateCount).toBe(1);

    // Reload from disk in a fresh manager (simulating process stop/restart!)
    const reloadedManager = new ContextStructurerSessionManager({
      stateDir: dir,
      sessionLinkHost: {
        ensureHiddenChildSession: async () => {
          hiddenCreateCount += 1;
          return 'should-not-be-called';
        },
      },
    });
    const loaded = await reloadedManager.load('sess-main-1');
    expect(loaded?.structurerSessionId).toBe('hidden-child-sess-main-1');
    expect(loaded?.lastIngestedEntryId).toBe('entry-9');

    // Second flush triggers BOTH shelf merge (every 2) AND self-rollover (> 50% of 100k window)!
    const second = await reloadedManager.flushDelta({
      mainSessionId: 'sess-main-1',
      config,
      originalPrompt: 'Fix auth retry',
      deltaText: '### S05 | tool=edit\npatched auth.ts',
      deltaStepRange: ['S05', 'S08'],
      snapshotMessageCount: 15,
      snapshotEntryId: 'entry-15',
      llm: { model: fakeModel('MiniMax-M3.1-Flash', 100_000), streamFn },
    });

    expect(hiddenCreateCount).toBe(1); // Reused persisted hidden child ID across restart!
    expect(second.state.structurerSessionId).toBe('hidden-child-sess-main-1');
    expect(second.state.flushCount).toBe(2);
    expect(second.state.blocks).toHaveLength(1); // Merged!
    expect(second.rolledOver).toBe(true);
    expect(second.state.rolloverCount).toBe(1);
    expect(second.state.messages).toHaveLength(2); // Rolled over cleanly to 2 compact anchor messages!
  });

  it('performs hierarchical tree_fold ([1] -> [1,2] -> [summ(1,2), 3] -> [summ(1,2), 3, 4] -> [summ(1..4), 5])', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });
    const { streamFn } = makeFakeStreamFn([
      { toolName: 'emit_context_file_map', args: { global_constraints: ['g'], modules_and_files: [], verification_and_remaining_queue: [{ step: 'step1', status: 'done', detail: '' }], dead_ends_and_do_not_repeat: [], must_keep_steps: [] } },
      { toolName: 'emit_context_file_map', args: { global_constraints: ['g'], modules_and_files: [], verification_and_remaining_queue: [{ step: 'step2', status: 'done', detail: '' }], dead_ends_and_do_not_repeat: [], must_keep_steps: [] } },
      { toolName: 'emit_context_file_map', args: { global_constraints: ['g'], modules_and_files: [], verification_and_remaining_queue: [{ step: 'summ12', status: 'done', detail: '' }], dead_ends_and_do_not_repeat: [], must_keep_steps: [] } },
      { toolName: 'emit_context_file_map', args: { global_constraints: ['g'], modules_and_files: [], verification_and_remaining_queue: [{ step: 'step3', status: 'in_progress', detail: '' }], dead_ends_and_do_not_repeat: [], must_keep_steps: [] } },
      { toolName: 'emit_context_file_map', args: { global_constraints: ['g'], modules_and_files: [], verification_and_remaining_queue: [{ step: 'step4', status: 'in_progress', detail: '' }], dead_ends_and_do_not_repeat: [], must_keep_steps: [] } },
      { toolName: 'emit_context_file_map', args: { global_constraints: ['g'], modules_and_files: [], verification_and_remaining_queue: [{ step: 'summ14', status: 'done', detail: '' }], dead_ends_and_do_not_repeat: [], must_keep_steps: [] } },
      { toolName: 'emit_context_file_map', args: { global_constraints: ['g'], modules_and_files: [], verification_and_remaining_queue: [{ step: 'step5', status: 'todo', detail: '' }], dead_ends_and_do_not_repeat: [], must_keep_steps: [] } },
    ]);
    const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
      NCODE_CONTEXT_STRUCTURER_MODE: 'tree_fold',
      NCODE_CONTEXT_STRUCTURER_TOPOLOGY: 'file_map',
    });
    const run = (n: number) =>
      manager.flushDelta({
        mainSessionId: 'sess-tree-1',
        config,
        originalPrompt: 'Tree fold test',
        deltaText: `delta ${n}`,
        deltaStepRange: [`S0${n}`, `S0${n}`],
        snapshotMessageCount: n * 3,
        snapshotEntryId: `e${n}`,
        llm: { model: fakeModel('MiniMax-M3.1-Flash', 200_000), streamFn },
      });

    const f1 = await run(1);
    expect(f1.state.blocks.map((b) => [b.id, b.level])).toEqual([['leaf-1', 0]]);

    const f2 = await run(2);
    expect(f2.state.blocks.map((b) => [b.id, b.level])).toEqual([['leaf-1', 0], ['leaf-2', 0]]);

    const f3 = await run(3);
    expect(f3.state.blocks.map((b) => [b.id, b.level])).toEqual([['fold-L1-2', 1], ['leaf-3', 0]]);

    const f4 = await run(4);
    expect(f4.state.blocks.map((b) => [b.id, b.level])).toEqual([
      ['fold-L1-2', 1],
      ['leaf-3', 0],
      ['leaf-4', 0],
    ]);

    const f5 = await run(5);
    expect(f5.state.blocks.map((b) => [b.id, b.level])).toEqual([['fold-L2-4', 2], ['leaf-5', 0]]);
  });
});

describe('createContextStructurerExtension', () => {
  it('commits async background flush at the next turn barrier while preserving mid-flight live tail and tool-round integrity', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });
    const committed: ContextRewriteTelemetryEvent[] = [];

    const { streamFn } = makeFakeStreamFn([
      {
        toolName: 'emit_context_nested_graph',
        args: {
          global_constraints: ['Fix auth retry'],
          epics: [
            {
              id: 'E1',
              title: 'Auth retry fix',
              status: 'in_progress',
              subtasks: [
                { id: 'S1', title: 'Run pytest', status: 'todo', facts_and_edits: [] },
              ],
            },
          ],
          code_relations: [],
          dead_ends_and_do_not_repeat: [],
          must_keep_steps: ['S02'],
        },
      },
    ]);

    const ext = createContextStructurerExtension({
      sessionManager: manager,
      onRewriteCommitted: (ev) => committed.push(ev),
      env: {
        NCODE_CONTEXT_STRUCTURER: '1',
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_BOOTSTRAP: 'off',
        NCODE_CONTEXT_STRUCTURER_TRIGGER_TOKENS: '2000',
        NCODE_CONTEXT_STRUCTURER_FLUSH_TOKENS: '2000',
        NCODE_CONTEXT_STRUCTURER_TAIL_TOKENS: '1000',
        NCODE_CONTEXT_STRUCTURER_SYNC: '0',
      },
    });

    let hook: PiBeforeLlmCallHook | undefined;
    ext.init({
      on: (event: string, fn: PiBeforeLlmCallHook) => {
        if (event === 'before_llm_call') hook = fn;
      },
    } as never);
    expect(hook).toBeDefined();

    const initialMessages = makeToolConversation(8, 1_500);
    const baseInput: PiBeforeLlmCallHookInput = {
      sessionId: 'sess-async-1',
      turnId: 'turn-1',
      phase: 'iteration',
      messages: initialMessages,
      canonicalMessages: initialMessages,
      model: fakeModel(),
      streamFn,
      thinkingLevel: 'medium',
    };

    // Call 1: kicks off background flush and does NOT block Worker #1
    const firstDecision = await hook!(baseInput);
    expect(firstDecision?.type).toBe('continue');

    // Wait deterministically for the mocked async background flush to persist to disk
    // (immune to CPU contention during full-suite parallel Vitest runs).
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const persisted = await manager.load('sess-async-1');
      if (persisted && persisted.flushCount >= 1) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    // Give the promise `.then(...)` microtask one tick to assign `job.result`
    await new Promise((r) => setTimeout(r, 10));

    // Meanwhile Worker #1 appended one more assistant + toolResult round mid-flight!
    const withNewTail: AgentMessage[] = [
      ...initialMessages,
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_live_9', name: 'bash', arguments: { command: 'pytest' } }],
        timestamp: 2_000,
      } as unknown as AgentMessage,
      {
        role: 'toolResult',
        toolCallId: 'call_live_9',
        toolName: 'bash',
        isError: false,
        content: [{ type: 'text', text: '1 passed in 0.2s' }],
        timestamp: 2_001,
      } as unknown as AgentMessage,
    ];

    // Call 2: wait deterministically for the background flush to complete and commit at the turn barrier!
    let secondDecision = await hook!({
      ...baseInput,
      messages: withNewTail,
      canonicalMessages: withNewTail,
    });
    for (let attempt = 0; attempt < 200 && secondDecision?.type === 'continue'; attempt += 1) {
      await new Promise((r) => setTimeout(r, 15));
      secondDecision = await hook!({
        ...baseInput,
        messages: withNewTail,
        canonicalMessages: withNewTail,
      });
    }
    expect(secondDecision?.type).toBe('replaceMessages');
    if (secondDecision?.type !== 'replaceMessages') return;

    const roles = secondDecision.messages.map((m) => (m as unknown as Record<string, unknown>).role);
    expect(roles[0]).toBe('user');
    expect(roles[1]).toBe('custom');
    // Must preserve the mid-flight live tail (`call_live_9`) AND must_keep (`call_2`) with paired assistant!
    const serialized = JSON.stringify(secondDecision.messages);
    expect(serialized).toContain('call_2');
    expect(serialized).toContain('call_live_9');
    expect(serialized).toContain('structured-context-rewrite');
    // Must be dramatically smaller than raw history
    expect(secondDecision.messages.length).toBeLessThan(withNewTail.length);
    // Telemetry emitted with subtasks + structured/raw token breakdown + unbroken raw live tail >= minTailTokens
    expect(committed).toHaveLength(1);
    expect(committed[0]?.payload.subtasks).toHaveLength(2);
    expect(committed[0]?.payload.topology).toBe('nested_graph');
    expect((committed[0]?.payload.structuredTokens ?? 0)).toBeGreaterThan(0);
    expect((committed[0]?.payload.rawTailTokens ?? 0)).toBeGreaterThanOrEqual(1_000);
  });

  it('dynamically loads 1 tool on bootstrap, guards TodoWrite until plan exists, and unlocks stage-progress + rewrite tools on calls 2+', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });
    const committed: ContextRewriteTelemetryEvent[] = [];

    const { streamFn, calls } = makeFakeStreamFn([
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Inspect production error logs only',
          stages: [
            {
              id: 'ST1',
              title: 'Fetch production logs',
              status: 'in_progress',
              progress_pct: 0,
              steps: [
                { id: 'ST1.1', title: 'Read error tail', done: false },
                { id: 'ST1.2', title: 'Group top errors', done: false },
              ],
            },
            {
              id: 'ST2',
              title: 'Summarize root cause',
              status: 'todo',
              progress_pct: 0,
              steps: [{ id: 'ST2.1', title: 'Write concise summary', done: false }],
            },
          ],
          out_of_scope: ['Inspect git repo source', 'Run unit tests'],
        },
      },
      {
        toolName: 'update_stage_progress',
        args: {
          stages: [
            {
              id: 'ST1',
              title: 'Fetch production logs',
              status: 'done',
              progress_pct: 100,
              steps: [
                { id: 'ST1.1', title: 'Read error tail', done: true },
                { id: 'ST1.2', title: 'Group top errors', done: true },
              ],
            },
            {
              id: 'ST2',
              title: 'Summarize root cause',
              status: 'in_progress',
              progress_pct: 23,
              steps: [{ id: 'ST2.1', title: 'Write concise summary', done: false }],
            },
          ],
          stage_transition: 'Stage 1 complete — advance directly to Stage 2 summary.',
        },
      },
    ]);

    const ext = createContextStructurerExtension({
      sessionManager: manager,
      onRewriteCommitted: (ev) => committed.push(ev),
      env: {
        NCODE_CONTEXT_MODE: 'raw',
        NCODE_STAGES: 'steer',
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_BOOTSTRAP: 'async',
        NCODE_CONTEXT_STRUCTURER_STAGE_TOKENS: '500',
      },
    });

    let beforeLlm: PiBeforeLlmCallHook | undefined;
    let beforeTool:
      | ((
          input: { toolCall: { name: string } },
          signal: AbortSignal | undefined,
          ctx: { sessionId: string },
        ) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined;
    ext.init({
      on: (event: string, fn: unknown) => {
        if (event === 'before_llm_call') beforeLlm = fn as PiBeforeLlmCallHook;
        if (event === 'before_tool_call') beforeTool = fn as typeof beforeTool;
      },
    } as never);

    const firstMsgs: AgentMessage[] = [
      { id: 'u1', role: 'user', content: 'Check the production logs for 500 errors.', timestamp: 1_000 } as unknown as AgentMessage,
    ];
    const firstToolMsgs: AgentMessage[] = [
      ...firstMsgs,
      {
        id: 'a0',
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc0', name: 'bash', arguments: { command: 'tail -n 20 app.log' } }],
        timestamp: 1_001,
      } as unknown as AgentMessage,
      {
        id: 't0',
        role: 'toolResult',
        toolCallId: 'tc0',
        toolName: 'bash',
        content: [{ type: 'text', text: '500 Internal Server Error on /checkout' }],
        timestamp: 1_002,
      } as unknown as AgentMessage,
    ];
    const baseInput: PiBeforeLlmCallHookInput = {
      sessionId: 'sess-stage-dyn-1',
      turnId: 'turn-1',
      phase: 'initial',
      messages: firstMsgs,
      canonicalMessages: firstMsgs,
      model: fakeModel(),
      streamFn,
      thinkingLevel: 'medium',
    };

    // Initial user-only before_llm_call does NOT wake Thinker yet (tool-gated bootstrap).
    const d0 = await beforeLlm!(baseInput);
    expect(d0?.type).toBe('continue');
    expect(calls).toHaveLength(0);

    // Call 1 after first tool call kicks off async bootstrap with ONLY 1 tool (`init_stage_plan`) at `xhigh` reasoning.
    const toolTurnInput: PiBeforeLlmCallHookInput = {
      ...baseInput,
      phase: 'iteration',
      messages: firstToolMsgs,
      canonicalMessages: firstToolMsgs,
    };
    const d1 = await beforeLlm!(toolTurnInput);
    expect(d1?.type).toBe('continue');

    // While bootstrap is actively in-flight, TodoWrite is blocked!
    const preManager = new ContextStructurerSessionManager({ stateDir: createTempDir() });
    const preExt = createContextStructurerExtension({
      sessionManager: preManager,
      env: { NCODE_CONTEXT_MODE: 'graph', NCODE_STAGES: 'steer' },
    });
    let preBeforeLlm: PiBeforeLlmCallHook | undefined;
    let preBeforeTool: typeof beforeTool;
    preExt.init({
      on: (event: string, fn: unknown) => {
        if (event === 'before_llm_call') preBeforeLlm = fn as PiBeforeLlmCallHook;
        if (event === 'before_tool_call') preBeforeTool = fn as typeof beforeTool;
      },
    } as never);
    // Prime session config via a slow-pending bootstrap after tool activity
    await preBeforeLlm!({
      ...toolTurnInput,
      sessionId: 'sess-guard-pending',
      streamFn: (() => new Promise(() => {})) as never,
    });
    const blocked = await preBeforeTool!(
      { toolCall: { name: 'TodoWrite' } },
      undefined,
      { sessionId: 'sess-guard-pending' },
    );
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain('wait for the plan');

    // Wait for sess-stage-dyn-1 bootstrap to settle
    for (let i = 0; i < 100; i += 1) {
      const p = await manager.load('sess-stage-dyn-1');
      if (p?.stagePlanInitialized) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 15));

    // Call 1 must have received ONLY `init_stage_plan` at `xhigh` effort!
    expect(calls[0]?.toolNames).toEqual(['init_stage_plan']);
    expect(calls[0]?.reasoning).toBe('xhigh');

    // Once bootstrap is complete, TodoWrite is NO LONGER blocked!
    const allowed = await beforeTool!(
      { toolCall: { name: 'TodoWrite' } },
      undefined,
      { sessionId: 'sess-stage-dyn-1' },
    );
    expect(allowed).toBeUndefined();

    // Next before_llm_call commits the stage plan via soft `appendMessage` (no history rewrite!)
    const d2 = await beforeLlm!(toolTurnInput);
    expect(d2?.type).toBe('appendMessage');
    if (d2?.type === 'appendMessage') {
      expect(d2.message.customType).toBe('context_stage_plan');
      expect(d2.message.content).toContain('Out of scope');
      expect(d2.message.content).toContain('Inspect git repo source');
    }

    // Now add raw worker stream activity -> triggers lightweight `updateStageProgress` (Call #2 unlocks 2 tools!)
    const streamMsgs = makeToolConversation(3, 900);
    await beforeLlm!({
      ...baseInput,
      phase: 'iteration',
      messages: streamMsgs,
      canonicalMessages: streamMsgs,
    });
    for (let i = 0; i < 100 && calls.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 20));

    expect(calls[1]?.toolNames).toEqual(['update_stage_progress', 'emit_context_nested_graph']);

    const d3 = await beforeLlm!({
      ...baseInput,
      phase: 'iteration',
      messages: streamMsgs,
      canonicalMessages: streamMsgs,
    });
    expect(d3?.type).toBe('appendMessage');
    if (d3?.type === 'appendMessage') {
      expect(d3.message.customType).toBe('context_stage_guidance');
      expect(d3.message.content).toContain('advance directly to Stage 2');
    }
    const lastCommitted = committed.at(-1);
    expect(lastCommitted?.kind).toBe('stage_update');
    // Snapped 23 -> 25%
    expect(lastCommitted?.payload.subtasks.find((s) => s.id === 'ST2')?.progressPct).toBe(25);
  });

  it('respects --context-mode / --stages presets (graph, fold, raw + steer, track, off)', () => {
    const fold = resolveContextStructurerConfig('gpt-5', {
      NCODE_CONTEXT_MODE: 'fold',
      NCODE_STAGES: 'track',
    });
    expect(fold.enabled).toBe(true);
    expect(fold.rewriteEnabled).toBe(true);
    expect(fold.mode).toBe('tree_fold');
    expect(fold.stages).toBe('track');

    const rawTrack = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_MODE: 'raw',
      NCODE_STAGES: 'track',
    });
    expect(rawTrack.enabled).toBe(true);
    expect(rawTrack.rewriteEnabled).toBe(false);
    expect(rawTrack.stages).toBe('track');

    const rawOff = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_MODE: 'raw',
      NCODE_STAGES: 'off',
    });
    expect(rawOff.enabled).toBe(false);
    expect(rawOff.rewriteEnabled).toBe(false);
  });

  it('pushes final turn delta into Thinker on turn_end, EXCEPT skips LLM and fast-forwards to 100% when TodoWrite closes all tasks', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager(dir);

    const { streamFn, calls } = makeFakeStreamFn([
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Inspect repo and write summary',
          stages: [
            {
              id: 'ST1',
              title: 'Inspect repo',
              status: 'in_progress',
              progress_pct: 5,
              steps: [{ id: 'A1', title: 'Read package.json', done: false }],
            },
            {
              id: 'ST2',
              title: 'Write summary',
              status: 'todo',
              // Intentionally pass bogus cumulative 70% on an unstarted todo stage to assert clamp to 0%!
              progress_pct: 70,
              steps: [{ id: 'A2', title: 'Reply to user', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
      {
        toolName: 'update_stage_progress',
        args: {
          stages: [
            {
              id: 'ST1',
              title: 'Inspect repo',
              status: 'done',
              progress_pct: 100,
              steps: [{ id: 'A1', title: 'Read package.json', done: true }],
            },
            {
              id: 'ST2',
              title: 'Write summary',
              status: 'done',
              progress_pct: 100,
              steps: [{ id: 'A2', title: 'Reply to user', done: true }],
            },
          ],
        },
      },
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Second task',
          stages: [
            {
              id: 'ST1',
              title: 'Second task',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'B1', title: 'Complete step', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
    ]);

    const committed: ContextRewriteTelemetryEvent[] = [];
    const ext = createContextStructurerExtension({
      sessionManager: manager,
      onRewriteCommitted: (ev) => committed.push(ev),
      env: {
        NCODE_CONTEXT_STRUCTURER: '1',
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_SYNC: 'true',
      },
    });

    let beforeLlm: PiBeforeLlmCallHook | undefined;
    let afterLlm: ((input: Record<string, unknown>) => unknown) | undefined;
    let afterTool: ((input: Record<string, unknown>, signal: unknown, ctx: Record<string, unknown>) => unknown) | undefined;
    let turnEnd: ((event: Record<string, unknown>) => Promise<void>) | undefined;
    ext.init({
      on: (event: string, fn: never) => {
        if (event === 'before_llm_call') beforeLlm = fn;
        if (event === 'after_llm_call') afterLlm = fn;
        if (event === 'after_tool_call') afterTool = fn;
        if (event === 'turn_end') turnEnd = fn;
      },
    } as never);

    // 1. Normal chain end: tool call triggers bootstrap -> after_llm_call (final reply) -> turn_end pushes delta to Thinker!
    const u1 = { id: 'u1', role: 'user', content: 'Inspect repo and write summary', timestamp: 1000 } as unknown as AgentMessage;
    const tc1 = {
      id: 'at1',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc1', name: 'Read', arguments: { path: 'package.json' } }],
      timestamp: 1001,
    } as unknown as AgentMessage;
    const tr1 = {
      id: 'tr1',
      role: 'toolResult',
      toolCallId: 'tc1',
      toolName: 'Read',
      content: [{ type: 'text', text: '{"name":"ncode"}' }],
      timestamp: 1002,
    } as unknown as AgentMessage;
    await beforeLlm!({
      sessionId: 'sess-te-1',
      turnId: 'turn-1',
      phase: 'iteration',
      messages: [u1, tc1, tr1],
      canonicalMessages: [u1, tc1, tr1],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);
    expect(calls).toHaveLength(1);
    const afterBootstrap = await manager.load('sess-te-1');
    // Unstarted todo stage with bogus cumulative 70% must clamp strictly to 0%!
    expect(afterBootstrap?.subtasks.find((s) => s.id === 'ST2')?.progressPct).toBe(0);

    const a1 = {
      id: 'af1',
      role: 'assistant',
      content: [{ type: 'text', text: 'Here is the final summary of the repository.' }],
      timestamp: 1003,
    } as unknown as AgentMessage;
    afterLlm!({ sessionId: 'sess-te-1', turnId: 'turn-1', message: a1, messages: [u1, tc1, tr1, a1] });
    await turnEnd!({
      sessionId: 'sess-te-1',
      turnId: 'turn-1',
      agentName: 'main',
      workspaceDir: dir,
      reason: 'completed',
    });
    expect(calls).toHaveLength(2);
    const afterNormal = await manager.load('sess-te-1');
    expect(afterNormal?.subtasks.every((s) => s.status === 'done')).toBe(true);

    // 2. TodoWrite closes ALL tasks -> turn_end skips Thinker LLM call AND fast-forwards all stages/steps to 100%!
    const u2 = { id: 'u2', role: 'user', content: 'Second task closed via TodoWrite', timestamp: 2000 } as unknown as AgentMessage;
    const tc2 = {
      id: 'at2',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc2', name: 'Read', arguments: { path: 'README.md' } }],
      timestamp: 2001,
    } as unknown as AgentMessage;
    const tr2 = {
      id: 'tr2',
      role: 'toolResult',
      toolCallId: 'tc2',
      toolName: 'Read',
      content: [{ type: 'text', text: '# readme' }],
      timestamp: 2002,
    } as unknown as AgentMessage;
    await beforeLlm!({
      sessionId: 'sess-te-2',
      turnId: 'turn-2',
      phase: 'iteration',
      messages: [u2, tc2, tr2],
      canonicalMessages: [u2, tc2, tr2],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);
    expect(calls).toHaveLength(3);
    const a2 = {
      id: 'af2',
      role: 'assistant',
      content: [{ type: 'text', text: 'All done via TodoWrite.' }],
      timestamp: 2003,
    } as unknown as AgentMessage;
    afterTool!(
      {
        toolCall: { name: 'TodoWrite' },
        args: {
          todos: [
            { content: 'Read package.json', status: 'completed' },
            { content: 'Reply to user', status: 'completed' },
          ],
        },
        isError: false,
      },
      undefined,
      { sessionId: 'sess-te-2', turnId: 'turn-2' },
    );
    afterLlm!({ sessionId: 'sess-te-2', turnId: 'turn-2', message: a2, messages: [u2, tc2, tr2, a2] });
    await turnEnd!({
      sessionId: 'sess-te-2',
      turnId: 'turn-2',
      agentName: 'main',
      workspaceDir: dir,
      reason: 'completed',
    });
    // Zero extra Thinker LLM call!
    expect(calls).toHaveLength(3);
    const afterToolClose = await manager.load('sess-te-2');
    expect(afterToolClose?.subtasks.every((s) => s.status === 'done')).toBe(true);
    expect(
      afterToolClose?.subtasks.filter((s) => s.isStage).every((s) => s.progressPct === 100),
    ).toBe(true);
  });

  it('passes full verbatim messages with zero truncation, re-plans immediately on follow-up user prompts, and updates only stage progress on turn_end without context rewrite', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager(dir);

    const { streamFn, calls } = makeFakeStreamFn([
      // 1. Initial bootstrap
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Analyze large report',
          stages: [
            {
              id: 'S1',
              title: 'Analyze large report',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'S1.1', title: 'Read full output', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
      // 2. turn_end updates only stage progress (never runs flushDelta)
      {
        toolName: 'update_stage_progress',
        args: {
          stages: [
            {
              id: 'S1',
              title: 'Analyze large report',
              status: 'done',
              progress_pct: 100,
              steps: [{ id: 'S1.1', title: 'Read full output', done: true }],
            },
          ],
          out_of_scope: [],
        },
      },
      // 3. Follow-up user prompt -> immediate re-plan via init_stage_plan!
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Follow-up deployment task',
          stages: [
            {
              id: 'F1',
              title: 'Follow-up deployment task',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'F1.1', title: 'Deploy artifact', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
    ]);

    const committed: ContextRewriteTelemetryEvent[] = [];
    const ext = createContextStructurerExtension({
      sessionManager: manager,
      onRewriteCommitted: (ev) => committed.push(ev),
      env: {
        NCODE_CONTEXT_STRUCTURER: '1',
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_SYNC: 'true',
        NCODE_CONTEXT_STRUCTURER_TRIGGER_TOKENS: '2000',
        NCODE_CONTEXT_STRUCTURER_FLUSH_TOKENS: '1000',
        NCODE_CONTEXT_STRUCTURER_TAIL_TOKENS: '1000',
        NCODE_CONTEXT_STRUCTURER_TAIL_STEPS: '1',
      },
    });

    let beforeLlm: PiBeforeLlmCallHook | undefined;
    let afterLlm: ((input: Record<string, unknown>) => unknown) | undefined;
    let turnEnd: ((event: Record<string, unknown>) => Promise<void>) | undefined;
    ext.init({
      on: (event: string, fn: never) => {
        if (event === 'before_llm_call') beforeLlm = fn;
        if (event === 'after_llm_call') afterLlm = fn;
        if (event === 'turn_end') turnEnd = fn;
      },
    } as never);

    const promptTail = 'PROMPT_TAIL_SENTINEL_999';
    const thoughtTail = 'THOUGHT_TAIL_SENTINEL_888';
    const argsTail = 'ARGS_TAIL_SENTINEL_777';
    const toolTail = 'TOOL_RESULT_TAIL_SENTINEL_666';
    const replyTail = 'FINAL_REPLY_TAIL_SENTINEL_555';

    const longPrompt = `${'P'.repeat(5500)} ${promptTail}`;
    const u1 = { id: 'u1', role: 'user', content: longPrompt, timestamp: 1000 } as unknown as AgentMessage;
    const aTool = {
      id: 'a1',
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: `${'T'.repeat(2000)} ${thoughtTail}` },
        { type: 'toolCall', id: 'tc1', name: 'Read', arguments: { path: 'big.ts', note: `${'A'.repeat(1800)} ${argsTail}` } },
      ],
      timestamp: 1001,
    } as unknown as AgentMessage;
    const tRes = {
      id: 'tr1',
      role: 'toolResult',
      toolCallId: 'tc1',
      toolName: 'Read',
      isError: false,
      content: [{ type: 'text', text: `${'R'.repeat(10000)} ${toolTail}` }],
      timestamp: 1002,
    } as unknown as AgentMessage;
    const aFinal = {
      id: 'a2',
      role: 'assistant',
      content: [{ type: 'text', text: `${'F'.repeat(7000)} ${replyTail}` }],
      timestamp: 1003,
    } as unknown as AgentMessage;

    await beforeLlm!({
      sessionId: 'sess-verbatim',
      turnId: 'turn-1',
      phase: 'tool_continuation',
      messages: [u1, aTool, tRes],
      canonicalMessages: [u1, aTool, tRes],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    // Call #1 (bootstrap after first tool round) must contain the FULL user prompt AND full tool activity without truncation.
    const bootstrapPayloadText = JSON.stringify(calls[0]!.messages);
    expect(bootstrapPayloadText).toContain(promptTail);
    expect(bootstrapPayloadText).toContain(thoughtTail);
    expect(bootstrapPayloadText).toContain(argsTail);
    expect(bootstrapPayloadText).toContain(toolTail);

    afterLlm!({
      sessionId: 'sess-verbatim',
      turnId: 'turn-1',
      message: aFinal,
      messages: [u1, aTool, tRes, aFinal],
    });
    await turnEnd!({
      sessionId: 'sess-verbatim',
      turnId: 'turn-1',
      agentName: 'main',
      workspaceDir: dir,
      reason: 'completed',
    });

    // Call #2 (turn_end updateStageProgress) must receive the FULL final reply verbatim!
    expect(calls).toHaveLength(2);
    const turnEndPayloadText = JSON.stringify(calls[1]!.messages);
    expect(turnEndPayloadText).toContain(replyTail);

    // And turn_end updated stage progress to 100% done without triggering a context rewrite!
    const afterTurn1 = await manager.load('sess-verbatim');
    expect(afterTurn1?.blocks).toHaveLength(0);
    expect(afterTurn1?.flushCount).toBe(0);
    expect(afterTurn1?.subtasks.every((s) => s.status === 'done')).toBe(true);

    // Follow-up user prompt in the same session -> triggers init_stage_plan once Worker invokes a tool!
    const u2 = {
      id: 'u2',
      role: 'user',
      content: 'Now deploy the built artifact to staging.',
      timestamp: 2000,
    } as unknown as AgentMessage;
    const aTool2 = {
      id: 'a3',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc2', name: 'bash', arguments: { command: 'deploy staging' } }],
      timestamp: 2001,
    } as unknown as AgentMessage;
    const tRes2 = {
      id: 'tr2',
      role: 'toolResult',
      toolCallId: 'tc2',
      toolName: 'bash',
      isError: false,
      content: [{ type: 'text', text: 'deploying...' }],
      timestamp: 2002,
    } as unknown as AgentMessage;
    const followUpDecision = await beforeLlm!({
      sessionId: 'sess-verbatim',
      turnId: 'turn-2',
      phase: 'tool_continuation',
      messages: [u1, aTool, tRes, aFinal, u2, aTool2, tRes2],
      canonicalMessages: [u1, aTool, tRes, aFinal, u2, aTool2, tRes2],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    expect(calls).toHaveLength(3);
    expect(calls[2]!.toolNames).toEqual(['init_stage_plan']);
    expect(JSON.stringify(calls[2]!.messages)).toContain('Now deploy the built artifact to staging.');
    expect(followUpDecision.type).toBe('appendMessage');
    const afterFollowUp = await manager.load('sess-verbatim');
    expect(afterFollowUp?.lastPlannedUserEntryId).toBe('u2');
    expect(afterFollowUp?.subtasks.some((s) => s.title === 'Follow-up deployment task')).toBe(true);
  });

  it('never counts already-compacted canonicalMessages before lastRewrittenEntryId in rawTailTokens', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager(dir);
    const { streamFn } = makeFakeStreamFn([
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Initial work',
          stages: [
            {
              id: 'S1',
              title: 'Initial work',
              status: 'in_progress',
              progress_pct: 50,
              steps: [{ id: 'S1.1', title: 'Step 1', done: true }],
            },
          ],
          out_of_scope: [],
        },
      },
      {
        toolName: 'emit_context_nested_graph',
        args: {
          global_constraints: [],
          epics: [
            {
              id: 'S1',
              title: 'Initial work',
              status: 'done',
              progress_pct: 100,
              subtasks: [
                { id: 'S1.1', title: 'Step 1', status: 'done', done: true, facts_and_edits: [] },
              ],
            },
          ],
          code_relations: [],
          dead_ends_and_do_not_repeat: [],
          must_keep_steps: [],
        },
      },
      {
        toolName: 'update_stage_progress',
        args: {
          stages: [
            {
              id: 'S1',
              title: 'Initial work',
              status: 'done',
              progress_pct: 100,
              steps: [{ id: 'S1.1', title: 'Step 1', done: true }],
            },
          ],
          out_of_scope: [],
        },
      },
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Follow-up stage',
          stages: [
            {
              id: 'S2',
              title: 'Follow-up stage',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'S2.1', title: 'Step 2', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
    ]);

    const committed: ContextRewriteTelemetryEvent[] = [];
    const ext = createContextStructurerExtension({
      sessionManager: manager,
      onRewriteCommitted: (ev) => committed.push(ev),
      env: {
        NCODE_CONTEXT_STRUCTURER: '1',
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_SYNC: 'true',
        NCODE_CONTEXT_STRUCTURER_TRIGGER_TOKENS: '2000',
        NCODE_CONTEXT_STRUCTURER_FLUSH_TOKENS: '1000',
        NCODE_CONTEXT_STRUCTURER_TAIL_TOKENS: '1000',
        NCODE_CONTEXT_STRUCTURER_TAIL_STEPS: '1',
      },
    });

    let beforeLlm: PiBeforeLlmCallHook | undefined;
    let afterLlm: ((input: Record<string, unknown>) => unknown) | undefined;
    let turnEnd: ((event: Record<string, unknown>) => Promise<void>) | undefined;
    ext.init({
      on: (event: string, fn: never) => {
        if (event === 'before_llm_call') beforeLlm = fn;
        if (event === 'after_llm_call') afterLlm = fn;
        if (event === 'turn_end') turnEnd = fn;
      },
    } as never);

    const u1 = {
      id: 'u1',
      role: 'user',
      content: 'Analyze the large file.',
      timestamp: 1000,
    } as unknown as AgentMessage;
    const aTool = {
      id: 'a0',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc1', name: 'Read', arguments: { path: 'a.ts' } }],
      timestamp: 1001,
    } as unknown as AgentMessage;
    const hugeToolResult = {
      id: 'tr1',
      role: 'toolResult',
      toolCallId: 'tc1',
      toolName: 'Read',
      isError: false,
      content: [{ type: 'text', text: 'X'.repeat(80_000) }],
      timestamp: 1002,
    } as unknown as AgentMessage;
    const aTool2 = {
      id: 'a0b',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc2', name: 'Read', arguments: { path: 'b.ts' } }],
      timestamp: 1003,
    } as unknown as AgentMessage;
    const tRes2 = {
      id: 'tr2',
      role: 'toolResult',
      toolCallId: 'tc2',
      toolName: 'Read',
      isError: false,
      content: [{ type: 'text', text: 'Y'.repeat(36_000) }],
      timestamp: 1004,
    } as unknown as AgentMessage;
    const aTool3 = {
      id: 'a0c',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc3', name: 'Read', arguments: { path: 'c.ts' } }],
      timestamp: 1005,
    } as unknown as AgentMessage;
    const tRes3 = {
      id: 'tr3',
      role: 'toolResult',
      toolCallId: 'tc3',
      toolName: 'Read',
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
      timestamp: 1006,
    } as unknown as AgentMessage;
    const aTool4 = {
      id: 'a0d',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc4', name: 'Read', arguments: { path: 'd.ts' } }],
      timestamp: 1007,
    } as unknown as AgentMessage;
    const tRes4 = {
      id: 'tr4',
      role: 'toolResult',
      toolCallId: 'tc4',
      toolName: 'Read',
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
      timestamp: 1008,
    } as unknown as AgentMessage;
    const reply1 = {
      id: 'a1',
      role: 'assistant',
      content: [{ type: 'text', text: 'Done initial pass.' }],
      timestamp: 1009,
    } as unknown as AgentMessage;

    // Bootstrap after first tool call
    await beforeLlm!({
      sessionId: 'sess-telemetry-cap',
      turnId: 'turn-1',
      phase: 'tool_result',
      messages: [u1, aTool, hugeToolResult],
      canonicalMessages: [u1, aTool, hugeToolResult],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    // Mid-turn before_llm_call triggers sync context_rewrite (because hugeToolResult >= triggerTokens).
    const turn1Messages = [u1, aTool, hugeToolResult, aTool2, tRes2, aTool3, tRes3, aTool4, tRes4, reply1];
    await beforeLlm!({
      sessionId: 'sess-telemetry-cap',
      turnId: 'turn-1',
      phase: 'tool_result',
      messages: turn1Messages,
      canonicalMessages: turn1Messages,
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    afterLlm!({
      sessionId: 'sess-telemetry-cap',
      turnId: 'turn-1',
      message: reply1,
      messages: turn1Messages,
    });
    await turnEnd!({
      sessionId: 'sess-telemetry-cap',
      turnId: 'turn-1',
      agentName: 'main',
      workspaceDir: dir,
      reason: 'completed',
    });

    const rewriteEvent = committed.find((ev) => ev.kind === 'context_rewrite');
    expect(rewriteEvent).toBeDefined();
    // hugeToolResult (~20k tokens) was flushed into blocks: rawTailTokens only counts the ~9k tail, not ~29k!
    expect(rewriteEvent!.payload.rawTailTokens).toBeLessThan(12_000);
    expect(rewriteEvent!.payload.structuredTokens).toBeGreaterThan(0);

    const followUp = {
      id: 'u2',
      role: 'user',
      content: 'Short follow-up',
      timestamp: 2000,
    } as unknown as AgentMessage;
    const followUpTool = {
      id: 'a2-tool',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc5', name: 'Read', arguments: { path: 'e.ts' } }],
      timestamp: 2001,
    } as unknown as AgentMessage;
    const followUpToolRes = {
      id: 'tr5',
      role: 'toolResult',
      toolCallId: 'tc5',
      toolName: 'Read',
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
      timestamp: 2002,
    } as unknown as AgentMessage;
    await beforeLlm!({
      sessionId: 'sess-telemetry-cap',
      turnId: 'turn-2',
      phase: 'tool_result',
      messages: [...turn1Messages, followUp, followUpTool, followUpToolRes],
      canonicalMessages: [...turn1Messages, followUp, followUpTool, followUpToolRes],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    const stagePlanEvents = committed.filter((ev) => ev.kind === 'stage_plan');
    const secondPlan = stagePlanEvents[stagePlanEvents.length - 1];
    expect(secondPlan).toBeDefined();
    // Only the post-rewrite tail is counted; hugeToolResult (~20k tokens) must be excluded.
    expect(secondPlan!.payload.structuredTokens).toBeGreaterThan(0);
    expect(secondPlan!.payload.rawTailTokens).toBeLessThan(12_000);
  });

  it('does not inflate estimateTokens above ~3k for a 600KB+ inline base64 PNG and does not trigger premature context_rewrite', async () => {
    const base64Png = 'A'.repeat(862_596); // ~646KB PNG in base64
    const imgUserMsg = {
      id: 'u-img',
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect this screenshot and fix the bug.' },
        { type: 'image', data: base64Png, mimeType: 'image/png' },
      ],
      timestamp: 1000,
    } as unknown as AgentMessage;

    const estimated = estimateTokens([imgUserMsg]);
    expect(estimated).toBeGreaterThanOrEqual(1500);
    expect(estimated).toBeLessThan(3000);

    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager(dir);
    const { calls, streamFn } = makeFakeStreamFn([
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Inspect screenshot',
          stages: [
            {
              id: 'S1',
              title: 'Inspect screenshot',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'S1.1', title: 'Read screenshot', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
      {
        toolName: 'update_stage_progress',
        args: {
          stages: [
            {
              id: 'S1',
              title: 'Inspect screenshot',
              status: 'in_progress',
              progress_pct: 50,
              steps: [{ id: 'S1.1', title: 'Read screenshot', done: true }],
            },
          ],
        },
      },
    ]);

    const committed: ContextRewriteTelemetryEvent[] = [];
    const ext = createContextStructurerExtension({
      sessionManager: manager,
      onRewriteCommitted: (ev) => committed.push(ev),
      env: {
        NCODE_CONTEXT_STRUCTURER: '1',
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_SYNC: 'true',
        NCODE_CONTEXT_STRUCTURER_STAGE_TOKENS: '500',
        NCODE_CONTEXT_STRUCTURER_TRIGGER_TOKENS: '10000',
        NCODE_CONTEXT_STRUCTURER_FLUSH_TOKENS: '5000',
      },
    });

    let beforeLlm: PiBeforeLlmCallHook | undefined;
    ext.init({
      on: (event: string, fn: never) => {
        if (event === 'before_llm_call') beforeLlm = fn;
      },
    } as never);

    const aTool0 = {
      id: 'a0',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc0', name: 'bash', arguments: { command: 'pwd' } }],
      timestamp: 1000,
    } as unknown as AgentMessage;
    const tRes0 = {
      id: 't0',
      role: 'toolResult',
      toolCallId: 'tc0',
      toolName: 'bash',
      content: [{ type: 'text', text: '/workspace' }],
      timestamp: 1000,
    } as unknown as AgentMessage;

    await beforeLlm!({
      sessionId: 'sess-img-tokens',
      turnId: 'turn-1',
      phase: 'tool_continuation',
      messages: [imgUserMsg, aTool0, tRes0],
      canonicalMessages: [imgUserMsg, aTool0, tRes0],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    const aTool = {
      id: 'a1',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'ls' } }],
      timestamp: 1001,
    } as unknown as AgentMessage;
    const tRes = {
      id: 't1',
      role: 'toolResult',
      toolCallId: 'tc1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'file1.ts '.repeat(300) }],
      timestamp: 1002,
    } as unknown as AgentMessage;

    const secondDecision = await beforeLlm!({
      sessionId: 'sess-img-tokens',
      turnId: 'turn-1',
      phase: 'tool_continuation',
      messages: [imgUserMsg, aTool0, tRes0, aTool, tRes],
      canonicalMessages: [imgUserMsg, aTool0, tRes0, aTool, tRes],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    expect(calls.map((c) => c.toolNames)).toEqual([
      ['init_stage_plan'],
      ['update_stage_progress', 'emit_context_nested_graph'],
    ]);
    expect(committed.some((ev) => ev.kind === 'context_rewrite')).toBe(false);
    expect(secondDecision.type).toBe('continue');
  });

  it('does not re-trigger init_stage_plan when image-offload mutates user message id', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager(dir);
    const { calls, streamFn } = makeFakeStreamFn([
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Analyze logs',
          stages: [
            {
              id: 'S1',
              title: 'Analyze logs',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'S1.1', title: 'Extract archive', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
      {
        toolName: 'update_stage_progress',
        args: {
          stages: [
            {
              id: 'S1',
              title: 'Analyze logs',
              status: 'in_progress',
              progress_pct: 50,
              steps: [{ id: 'S1.1', title: 'Extract archive', done: true }],
            },
          ],
        },
      },
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Follow-up check',
          stages: [
            {
              id: 'S2',
              title: 'Follow-up check',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'S2.1', title: 'Verify fix', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
      {
        toolName: 'update_stage_progress',
        args: {
          stages: [
            {
              id: 'S2',
              title: 'Follow-up check',
              status: 'in_progress',
              progress_pct: 50,
              steps: [{ id: 'S2.1', title: 'Verify fix', done: true }],
            },
          ],
        },
      },
    ]);

    const ext = createContextStructurerExtension({
      sessionManager: manager,
      env: {
        NCODE_CONTEXT_STRUCTURER: '1',
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_SYNC: 'true',
        NCODE_CONTEXT_STRUCTURER_STAGE_TOKENS: '500',
      },
    });

    let beforeLlm: PiBeforeLlmCallHook | undefined;
    ext.init({
      on: (event: string, fn: never) => {
        if (event === 'before_llm_call') beforeLlm = fn;
      },
    } as never);

    const u1 = {
      id: 'u1-original',
      role: 'user',
      content: [
        { type: 'text', text: 'Diagnose the testline issue from logs.' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      ],
      timestamp: 1000,
    } as unknown as AgentMessage;

    const aTool0 = {
      id: 'a0',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc0', name: 'bash', arguments: { command: 'ls' } }],
      timestamp: 1000,
    } as unknown as AgentMessage;
    const tRes0 = {
      id: 't0',
      role: 'toolResult',
      toolCallId: 'tc0',
      toolName: 'bash',
      content: [{ type: 'text', text: 'logs.tar.gz' }],
      timestamp: 1000,
    } as unknown as AgentMessage;

    await beforeLlm!({
      sessionId: 'sess-id-mutation',
      turnId: 'turn-1',
      phase: 'tool_continuation',
      messages: [u1, aTool0, tRes0],
      canonicalMessages: [u1, aTool0, tRes0],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    // Simulate image-offload replacing u1's id mid-turn!
    const u1Offloaded = {
      id: 'u1-offloaded-99',
      role: 'user',
      content: [{ type: 'text', text: 'Diagnose the testline issue from logs.' }],
      timestamp: 1000,
    } as unknown as AgentMessage;
    const aTool1 = {
      id: 'a1',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'tar -tzf logs.tar.gz' } }],
      timestamp: 1001,
    } as unknown as AgentMessage;
    const tRes1 = {
      id: 't1',
      role: 'toolResult',
      toolCallId: 'tc1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'app.log '.repeat(300) }],
      timestamp: 1002,
    } as unknown as AgentMessage;

    await beforeLlm!({
      sessionId: 'sess-id-mutation',
      turnId: 'turn-1',
      phase: 'tool_continuation',
      messages: [u1Offloaded, aTool0, tRes0, aTool1, tRes1],
      canonicalMessages: [u1Offloaded, aTool0, tRes0, aTool1, tRes1],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    expect(calls).toHaveLength(2);
    expect(calls[1]!.toolNames).not.toEqual(['init_stage_plan']);

    // Now add a genuine follow-up user turn -> MUST trigger init_stage_plan once after tool activity,
    // and mutating u2's id mid-turn must NOT re-trigger init_stage_plan.
    const u2 = {
      id: 'u2-original',
      role: 'user',
      content: 'Now verify the fix.',
      timestamp: 2000,
    } as unknown as AgentMessage;
    const aTool2Init = {
      id: 'a2-init',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc2-init', name: 'bash', arguments: { command: 'git status' } }],
      timestamp: 2000,
    } as unknown as AgentMessage;
    const tRes2Init = {
      id: 't2-init',
      role: 'toolResult',
      toolCallId: 'tc2-init',
      toolName: 'bash',
      content: [{ type: 'text', text: 'clean' }],
      timestamp: 2000,
    } as unknown as AgentMessage;

    await beforeLlm!({
      sessionId: 'sess-id-mutation',
      turnId: 'turn-2',
      phase: 'tool_continuation',
      messages: [u1Offloaded, aTool0, tRes0, aTool1, tRes1, u2, aTool2Init, tRes2Init],
      canonicalMessages: [u1Offloaded, aTool0, tRes0, aTool1, tRes1, u2, aTool2Init, tRes2Init],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    expect(calls).toHaveLength(3);
    expect(calls[2]!.toolNames).toEqual(['init_stage_plan']);

    const u2Offloaded = {
      id: 'u2-offloaded-42',
      role: 'user',
      content: 'Now verify the fix.',
      timestamp: 2000,
    } as unknown as AgentMessage;
    const aTool2 = {
      id: 'a2',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc2', name: 'bash', arguments: { command: 'echo ok' } }],
      timestamp: 2001,
    } as unknown as AgentMessage;
    const tRes2 = {
      id: 't2',
      role: 'toolResult',
      toolCallId: 'tc2',
      toolName: 'bash',
      content: [{ type: 'text', text: 'ok '.repeat(800) }],
      timestamp: 2002,
    } as unknown as AgentMessage;

    await beforeLlm!({
      sessionId: 'sess-id-mutation',
      turnId: 'turn-2',
      phase: 'tool_continuation',
      messages: [u1Offloaded, aTool0, tRes0, aTool1, tRes1, u2Offloaded, aTool2Init, tRes2Init, aTool2, tRes2],
      canonicalMessages: [u1Offloaded, aTool0, tRes0, aTool1, tRes1, u2Offloaded, aTool2Init, tRes2Init, aTool2, tRes2],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);

    expect(calls).toHaveLength(4);
    expect(calls[3]!.toolNames).not.toEqual(['init_stage_plan']);
  });

  it('preserves existing subtasks in flushDelta when the model returns 0 subtasks', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager(dir);
    const { streamFn } = makeFakeStreamFn([
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Do work',
          stages: [
            {
              id: 'S1',
              title: 'Stage 1',
              status: 'in_progress',
              progress_pct: 20,
              steps: [{ id: 'S1.1', title: 'Step 1', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
      {
        toolName: 'emit_context_nested_graph',
        args: {
          global_constraints: [],
          epics: [],
          code_relations: [],
          dead_ends_and_do_not_repeat: [],
          must_keep_steps: [],
        },
      },
    ]);

    const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_STRUCTURER: '1',
      NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
    });

    await manager.bootstrapStagePlan({
      mainSessionId: 'sess-preserve-subtasks',
      config,
      originalPrompt: 'Do work',
      firstUserEntryId: 'u1',
      userMessageCount: 1,
      llm: { model: fakeModel(), streamFn: streamFn as never },
    });

    const flushed = await manager.flushDelta({
      mainSessionId: 'sess-preserve-subtasks',
      config,
      originalPrompt: 'Do work',
      deltaText: 'step 1 output',
      deltaStepRange: ['S01', 'S01'],
      snapshotMessageCount: 2,
      snapshotEntryId: 'a1',
      llm: { model: fakeModel(), streamFn: streamFn as never },
    });

    expect(flushed.state.subtasks.length).toBeGreaterThan(0);
    expect(flushed.state.subtasks[0]?.id).toBe('S1');
  });

  it('adaptively coerces safe string values while rejecting leaked JSON garbage and malformed fields', () => {
    const coerced = validateAndNormalizeStructurerPayload('init_stage_plan', {
      request_summary: '  Summarize logs  ',
      stages: [
        {
          id: ' S1 ',
          title: '  Inspect logs  ',
          status: 'IN-PROGRESS',
          progress_pct: '45',
          steps: [
            { id: 'S1.1', title: ' Read tail ', done: 'TRUE', blocked: 'false' },
            { id: 'S1.2', title: ' Group errors ', done: 'false' },
          ],
        },
        {
          id: 'S2',
          title: 'Report findings',
          status: 'Pending',
          progress_pct: 0,
          steps: [{ id: 'S2.1', title: 'Write summary', done: false }],
        },
      ],
      out_of_scope: ['  Edit code  '],
    });
    expect(coerced.ok).toBe(true);
    if (coerced.ok) {
      const stages = coerced.value.stages as Array<Record<string, unknown>>;
      expect(coerced.value.request_summary).toBe('Summarize logs');
      expect(stages[0]?.id).toBe('S1');
      expect(stages[0]?.title).toBe('Inspect logs');
      expect(stages[0]?.status).toBe('in_progress');
      expect(stages[0]?.progress_pct).toBe(45);
      const steps = stages[0]?.steps as Array<Record<string, unknown>>;
      expect(steps[0]?.done).toBe(true);
      expect(steps[0]?.blocked).toBe(false);
      expect(stages[1]?.status).toBe('todo');
    }

    const leaked = validateAndNormalizeStructurerPayload('update_stage_progress', {
      stages: [
        {
          id: 'S1","bad":"x',
          title: 'Produce artifact","status":"done","progress_pct":100,"steps":[]',
          status: 'bogus_status',
          progress_pct: 150,
          steps: [{ id: 'S1.1', title: 'Step 1', done: 'maybe' }],
        },
      ],
      out_of_scope: ['avoid {"leaked": "json"}'],
      stage_transition: 'next","status":"done',
      extra_field: 123,
    });
    expect(leaked.ok).toBe(false);
    if (!leaked.ok) {
      expect(leaked.errorText).toContain('$.extra_field');
      expect(leaked.errorText).toContain('$.stages[0].id');
      expect(leaked.errorText).toContain('$.stages[0].title');
      expect(leaked.errorText).toContain('$.stages[0].status');
      expect(leaked.errorText).toContain('$.stages[0].progress_pct');
      expect(leaked.errorText).toContain('$.stages[0].steps[0].done');
      expect(leaked.errorText).toContain('$.out_of_scope[0]');
      expect(leaked.errorText).toContain('$.stage_transition');
      expect(leaked.errorText).toContain('leaked JSON');
    }

    // Empty stages array is explicitly valid when no plan is needed.
    const emptyPlan = validateAndNormalizeStructurerPayload('init_stage_plan', {
      request_summary: 'Simple greeting',
      stages: [],
      out_of_scope: [],
    });
    expect(emptyPlan.ok).toBe(true);
    if (emptyPlan.ok) {
      expect(emptyPlan.value.stages).toEqual([]);
      expect(emptyPlan.value.out_of_scope).toEqual([]);
    }

    const missing = validateAndNormalizeStructurerPayload('init_stage_plan', {
      stages: 'not-an-array',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.errorText).toContain('$.request_summary');
      expect(missing.errorText).toContain('$.stages');
      expect(missing.errorText).toContain('$.out_of_scope');
    }
  });

  it('self-repairs leaked JSON payloads via follow-up model turns up to 2 retries and throws if exhausted', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager(dir);
    const seenPrompts: string[] = [];
    let idx = 0;
    const responses = [
      // Attempt 1 (bootstrapStagePlan): leaked JSON garbage in title
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Fix auth bug',
          stages: [
            {
              id: 'S1',
              title: 'Produce artifact","status":"done","progress_pct":100',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'S1.1', title: 'Step 1', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
      // Attempt 2 (self-repair): valid payload
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Fix auth bug',
          stages: [
            {
              id: 'S1',
              title: 'Produce artifact',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'S1.1', title: 'Step 1', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
      // Exhaustion test (updateStageProgress): 3 invalid responses in a row
      {
        toolName: 'update_stage_progress',
        args: { stages: [{ id: 'S1', title: 'Bad","x":"y', status: 'done', progress_pct: 100, steps: [] }] },
      },
      {
        toolName: 'update_stage_progress',
        args: { stages: [{ id: 'S1', title: 'Bad","x":"y', status: 'done', progress_pct: 100, steps: [] }] },
      },
      {
        toolName: 'update_stage_progress',
        args: { stages: [{ id: 'S1', title: 'Bad","x":"y', status: 'done', progress_pct: 100, steps: [] }] },
      },
    ];

    const streamFn = (_model: Model<Api>, context: { messages: Array<{ role: string; content: unknown }> }) => {
      const lastMsg = context.messages.at(-1);
      if (lastMsg?.role === 'user' && typeof lastMsg.content === 'string') {
        seenPrompts.push(lastMsg.content);
      }
      const next = responses[Math.min(idx++, responses.length - 1)]!;
      const assistant: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'toolCall', id: `tc_${idx}`, name: next.toolName, arguments: next.args }],
        api: 'openai-responses',
        provider: 'minimax',
        model: 'MiniMax-M3.1-Flash',
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: Date.now(),
      };
      return {
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'done', reason: 'toolUse', message: assistant };
        },
        result: async () => assistant,
      };
    };

    const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_STRUCTURER: '1',
      NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
    });

    const bootstrapped = await manager.bootstrapStagePlan({
      mainSessionId: 'sess-self-repair',
      config,
      originalPrompt: 'Fix auth bug',
      firstUserEntryId: 'u1',
      userMessageCount: 1,
      llm: { model: fakeModel(), streamFn: streamFn as never },
    });

    expect(bootstrapped.state.subtasks[0]?.title).toBe('Produce artifact');
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[1]).toContain('Schema validation failed for tool `init_stage_plan`');
    expect(seenPrompts[1]).toContain('$.stages[0].title');

    await expect(
      manager.updateStageProgress({
        mainSessionId: 'sess-self-repair',
        config,
        originalPrompt: 'Fix auth bug',
        deltaText: 'step 1 done',
        deltaStepRange: ['S01', 'S01'],
        snapshotMessageCount: 2,
        snapshotEntryId: 'a1',
        llm: { model: fakeModel(), streamFn: streamFn as never },
      }),
    ).rejects.toThrow(/schema validation failed after 3 attempts/);
  });

  it('honors per-session contextMode/stages overrides over process.env', async () => {
    const dataDir = createTempDir();
    const registry = createSessionContextStrategyRegistry({
      store: createSessionContextStrategyFileStore(dataDir),
    });
    registry.set('sess-override-1', { contextMode: 'fold', stages: 'track' });
    expect(registry.get('sess-override-1')).toEqual({ contextMode: 'fold', stages: 'track' });

    // Persists across registry reload (daemon restart / sidecar).
    const reloaded = createSessionContextStrategyRegistry({
      store: createSessionContextStrategyFileStore(dataDir),
    });
    expect(reloaded.get('sess-override-1')).toEqual({ contextMode: 'fold', stages: 'track' });

    const resolved = resolveContextStructurerConfig(
      'MiniMax-M3.1-Flash',
      {
        NCODE_CONTEXT_STRUCTURER: '0',
        NCODE_CONTEXT_MODE: 'raw',
        NCODE_STAGES: 'off',
      },
      undefined,
      reloaded.get('sess-override-1'),
    );
    expect(resolved.enabled).toBe(true);
    expect(resolved.rewriteEnabled).toBe(true);
    expect(resolved.contextPreset).toBe('fold');
    expect(resolved.mode).toBe('tree_fold');
    expect(resolved.stages).toBe('track');

    // Extension hook honors getSessionStrategyOverride('raw', 'off') even when env enables graph+steer.
    const manager = new ContextStructurerSessionManager({
      baseDir: join(dataDir, 'structurer'),
    });
    let llmCalls = 0;
    const ext = createContextStructurerExtension({
      sessionManager: manager,
      env: { NCODE_CONTEXT_MODE: 'graph', NCODE_STAGES: 'steer' },
      getSessionStrategyOverride: (sessionId) =>
        sessionId === 'sess-raw' ? { contextMode: 'raw', stages: 'off' } : undefined,
      resolveHelperModel: async () => ({
        model: fakeModel(),
        apiKey: 'test-key',
      }),
    });
    let beforeLlmHook: PiBeforeLlmCallHook | undefined;
    ext.init({
      on: (eventName: string, handler: unknown) => {
        if (eventName === 'before_llm_call') {
          beforeLlmHook = handler as PiBeforeLlmCallHook;
        }
      },
    } as never);
    const decision = await beforeLlmHook?.({
      sessionId: 'sess-raw',
      turnId: 'turn-1',
      model: fakeModel(),
      systemPrompt: 'sys',
      canonicalMessages: [{ role: 'user', content: 'hello', timestamp: Date.now() } as AgentMessage],
      messages: [{ role: 'user', content: 'hello', timestamp: Date.now() } as AgentMessage],
      tools: [],
      streamFn: (() => {
        llmCalls += 1;
        throw new Error('should not be called in raw+off');
      }) as never,
    } as PiBeforeLlmCallHookInput);
    expect(decision).toEqual({ type: 'continue' });
    expect(llmCalls).toBe(0);

    reloaded.release('sess-override-1');
    expect(
      createSessionContextStrategyRegistry({
        store: createSessionContextStrategyFileStore(dataDir),
      }).get('sess-override-1'),
    ).toBeUndefined();
  });

  it('triggers first full context rewrite even after stage updates advanced lastIngestedEntryId while flushCount is 0', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });

    const seenDeltas: string[] = [];
    const seenToolNames: string[] = [];
    const makeToolResp = (name: string, args: Record<string, unknown>) => ({
      role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id: `tc_${name}`, name, arguments: args }],
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse' as const,
      timestamp: Date.now(),
    });
    const streamFn: StreamFn = ((_model: unknown, context: { messages: Array<{ role: string; content: unknown; toolsAdded?: Array<{ name: string }> }> }) => {
      const lastUser = [...context.messages].reverse().find((m) => m.role === 'user');
      const userText = typeof lastUser?.content === 'string' ? lastUser.content : '';
      seenDeltas.push(userText);
      const toolName = userText.includes('init_stage_plan')
        ? 'init_stage_plan'
        : userText.includes('update_stage_progress')
          ? 'update_stage_progress'
          : 'emit_context_nested_graph';
      seenToolNames.push(toolName);

      const response =
        toolName === 'init_stage_plan'
          ? makeToolResp('init_stage_plan', {
              request_summary: 'Audit the repository',
              stages: [
                {
                  id: 's1',
                  title: 'Audit',
                  status: 'in_progress',
                  progress_pct: 0,
                  steps: [{ id: 's1-1', title: 'Scan', done: false }],
                },
              ],
              out_of_scope: [],
            })
          : toolName === 'update_stage_progress'
            ? makeToolResp('update_stage_progress', {
                stages: [
                  {
                    id: 's1',
                    title: 'Audit',
                    status: 'in_progress',
                    progress_pct: 40,
                    steps: [{ id: 's1-1', title: 'Scan', done: true }],
                  },
                ],
              })
            : makeToolResp('emit_context_nested_graph', {
                global_constraints: ['Read-only audit'],
                epics: [
                  {
                    id: 's1',
                    title: 'Audit',
                    status: 'in_progress',
                    progress_pct: 50,
                    subtasks: [
                      {
                        id: 's1-1',
                        title: 'Scan',
                        status: 'done',
                        done: true,
                        touches_files: ['README.md'],
                        facts_and_edits: ['Scanned files'],
                      },
                    ],
                  },
                ],
                code_relations: [],
                dead_ends_and_do_not_repeat: [],
                must_keep_steps: [],
              });
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => response,
      } as unknown as ReturnType<StreamFn>;
    }) as StreamFn;

    const ext = createContextStructurerExtension({
      sessionManager: manager,
      env: {
        NCODE_CONTEXT_STRUCTURER: 'true',
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_SYNC: 'true',
        NCODE_CONTEXT_STRUCTURER_BOOTSTRAP: 'sync',
        NCODE_CONTEXT_STRUCTURER_STAGE_TOKENS: '500',
        NCODE_CONTEXT_STRUCTURER_TRIGGER_TOKENS: '1200',
        NCODE_CONTEXT_STRUCTURER_TAIL_TOKENS: '100',
        NCODE_CONTEXT_STRUCTURER_TAIL_STEPS: '1',
      },
      resolveHelperModel: async () => ({ model: fakeModel(), apiKey: 'test-key' }),
    });

    let beforeLlmHook: PiBeforeLlmCallHook | undefined;
    ext.init({
      on: (eventName: string, handler: unknown) => {
        if (eventName === 'before_llm_call') beforeLlmHook = handler as PiBeforeLlmCallHook;
      },
    } as never);

    const mkMsg = (id: string, role: 'user' | 'assistant', text: string): AgentMessage =>
      ({
        id,
        role,
        content: role === 'user' ? text : [{ type: 'text', text }],
        timestamp: Date.now(),
      }) as unknown as AgentMessage;

    const mkToolResult = (id: string, text: string): AgentMessage =>
      ({
        id,
        role: 'toolResult',
        toolCallId: `tc_${id}`,
        toolName: 'Read',
        content: [{ type: 'text', text }],
        isError: false,
        timestamp: Date.now(),
      }) as unknown as AgentMessage;

    // Step 1: bootstrap stage plan (< triggerTokens)
    const step1Msgs = [mkMsg('m0', 'user', 'Audit the repository carefully.')];
    await beforeLlmHook?.({
      sessionId: 'sess-starve-fix',
      turnId: 't1',
      model: fakeModel(),
      systemPrompt: 'sys',
      canonicalMessages: step1Msgs,
      messages: step1Msgs,
      tools: [],
      streamFn,
    } as PiBeforeLlmCallHookInput);

    // Step 2: stage update advances lastIngestedEntryId (flushCount still 0, total tokens < 1200)
    const step2Msgs = [
      ...step1Msgs,
      mkMsg('m1', 'assistant', 'a'.repeat(2800)),
      mkToolResult('m2', 'tool output step 2'),
    ];
    await beforeLlmHook?.({
      sessionId: 'sess-starve-fix',
      turnId: 't1',
      model: fakeModel(),
      systemPrompt: 'sys',
      canonicalMessages: step2Msgs,
      messages: step2Msgs,
      tools: [],
      streamFn,
    } as PiBeforeLlmCallHookInput);
    const afterStage = await manager.load('sess-starve-fix');
    expect(afterStage?.flushCount).toBe(0);
    expect(afterStage?.lastRewrittenEntryId).toBeNull();
    expect(afterStage?.lastIngestedEntryId).toBe('m2');

    // Step 3: total raw history crosses triggerTokens (1200) even though delta since m2 is small
    const step3Msgs = [
      ...step2Msgs,
      mkMsg('m3', 'assistant', 'b'.repeat(2400)),
      mkToolResult('m4', 'c'.repeat(1200)),
      mkMsg('m5', 'assistant', 'final tail'),
    ];
    const decision = await beforeLlmHook?.({
      sessionId: 'sess-starve-fix',
      turnId: 't1',
      model: fakeModel(),
      systemPrompt: 'sys',
      canonicalMessages: step3Msgs,
      messages: step3Msgs,
      tools: [],
      streamFn,
    } as PiBeforeLlmCallHookInput);

    expect(decision?.type).toBe('replaceMessages');
    const afterFlush = await manager.load('sess-starve-fix');
    expect(afterFlush?.flushCount).toBe(1);
    expect(afterFlush?.blocks.length).toBeGreaterThan(0);
    expect(seenToolNames).toContain('emit_context_nested_graph');
  });

  it('aborts immediately without requesting self-repair when the companion call stops with stopReason aborted', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });

    let callCount = 0;
    const streamFn: StreamFn = (() => {
      callCount += 1;
      const abortedAssistant = {
        role: 'assistant',
        content: [],
        api: 'anthropic-messages',
        provider: 'minimax',
        model: 'MiniMax-M3.1-Flash',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'aborted',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => abortedAssistant,
      } as unknown as ReturnType<StreamFn>;
    }) as StreamFn;

    await expect(
      manager.bootstrapStagePlan({
        mainSessionId: 'sess-abort',
        config: resolveContextStructurerConfig(fakeModel(), { NCODE_CONTEXT_STRUCTURER: 'true' }),
        originalPrompt: 'Do work',
        firstUserEntryId: 'u1',
        llm: { model: fakeModel(), apiKey: 'test-key', streamFn },
      }),
    ).rejects.toThrow(/aborted/i);
    expect(callCount).toBe(1);
  });

  it('skips Thinker completely on text-only turns without tools and plans the later tool turn using latestUserPrompt', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });
    const committed: ContextRewriteTelemetryEvent[] = [];
    const { streamFn, calls } = makeFakeStreamFn([
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Fix failing tests',
          stages: [
            {
              id: 'S1',
              title: 'Run tests and fix failures',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'S1.1', title: 'Inspect test failure', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
    ]);

    const ext = createContextStructurerExtension({
      sessionManager: manager,
      onRewriteCommitted: (ev) => committed.push(ev),
      env: {
        NCODE_CONTEXT_STRUCTURER: '1',
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_SYNC: 'true',
      },
    });

    let beforeLlm: PiBeforeLlmCallHook | undefined;
    let afterLlm: ((input: Record<string, unknown>) => unknown) | undefined;
    let turnEnd: ((event: Record<string, unknown>) => Promise<void>) | undefined;
    ext.init({
      on: (event: string, fn: never) => {
        if (event === 'before_llm_call') beforeLlm = fn;
        if (event === 'after_llm_call') afterLlm = fn;
        if (event === 'turn_end') turnEnd = fn;
      },
    } as never);

    // Turn 1: user says "hi", assistant replies with plain text and zero tools -> ZERO Thinker calls!
    const u1 = { id: 'u1', role: 'user', content: 'hi', timestamp: 1000 } as unknown as AgentMessage;
    const a1 = { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Hi! How can I help?' }], timestamp: 1001 } as unknown as AgentMessage;

    const d1 = await beforeLlm!({
      sessionId: 'sess-text-only',
      turnId: 'turn-1',
      phase: 'initial',
      messages: [u1],
      canonicalMessages: [u1],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);
    expect(d1?.type).toBe('continue');

    afterLlm!({ sessionId: 'sess-text-only', turnId: 'turn-1', message: a1, messages: [u1, a1] });
    await turnEnd!({
      sessionId: 'sess-text-only',
      turnId: 'turn-1',
      agentName: 'main',
      workspaceDir: dir,
      reason: 'completed',
    });

    expect(calls).toHaveLength(0);
    expect(committed).toHaveLength(0);
    expect(await manager.load('sess-text-only')).toBeUndefined();

    // Turn 2: real task invokes a tool -> Thinker wakes on tool continuation and plans Turn 2's prompt ("Fix failing tests"), NOT "hi"!
    const u2 = { id: 'u2', role: 'user', content: 'Fix failing tests', timestamp: 2000 } as unknown as AgentMessage;
    const a2Tool = {
      id: 'a2',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'pnpm test' } }],
      timestamp: 2001,
    } as unknown as AgentMessage;
    const t2Res = {
      id: 'tr1',
      role: 'toolResult',
      toolCallId: 'tc1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'FAIL auth.test.ts' }],
      timestamp: 2002,
    } as unknown as AgentMessage;

    const d2Initial = await beforeLlm!({
      sessionId: 'sess-text-only',
      turnId: 'turn-2',
      phase: 'initial',
      messages: [u1, a1, u2],
      canonicalMessages: [u1, a1, u2],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);
    expect(d2Initial?.type).toBe('continue');
    expect(calls).toHaveLength(0);

    const d2Tool = await beforeLlm!({
      sessionId: 'sess-text-only',
      turnId: 'turn-2',
      phase: 'tool_continuation',
      messages: [u1, a1, u2, a2Tool, t2Res],
      canonicalMessages: [u1, a1, u2, a2Tool, t2Res],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);
    expect(d2Tool?.type).toBe('appendMessage');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.toolNames).toEqual(['init_stage_plan']);
    const promptPayload = JSON.stringify(calls[0]!.messages);
    expect(promptPayload).toContain('Fix failing tests');
    expect(promptPayload).toContain('FAIL auth.test.ts');
    const persisted = await manager.load('sess-text-only');
    expect(persisted?.lastPlannedUserEntryId).toBe('u2');
    expect(persisted?.plannedUserMessageCount).toBe(2);
  });

  it('supports empty stages: [] plans without injecting <stage-plan>, clears prior stages, and skips turn_end updates', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });
    const committed: ContextRewriteTelemetryEvent[] = [];
    const { streamFn, calls } = makeFakeStreamFn([
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Refactor parser',
          stages: [
            {
              id: 'S1',
              title: 'Refactor parser',
              status: 'in_progress',
              progress_pct: 0,
              steps: [{ id: 'S1.1', title: 'Update tokenizer', done: false }],
            },
          ],
          out_of_scope: [],
        },
      },
      {
        toolName: 'init_stage_plan',
        args: {
          request_summary: 'Quick git status check',
          stages: [],
          out_of_scope: [],
        },
      },
    ]);

    const ext = createContextStructurerExtension({
      sessionManager: manager,
      onRewriteCommitted: (ev) => committed.push(ev),
      env: {
        NCODE_CONTEXT_STRUCTURER: '1',
        NCODE_CONTEXT_STRUCTURER_PROTOCOL: 'legacy',
        NCODE_CONTEXT_STRUCTURER_SYNC: 'true',
      },
    });

    let beforeLlm: PiBeforeLlmCallHook | undefined;
    let afterLlm: ((input: Record<string, unknown>) => unknown) | undefined;
    let turnEnd: ((event: Record<string, unknown>) => Promise<void>) | undefined;
    ext.init({
      on: (event: string, fn: never) => {
        if (event === 'before_llm_call') beforeLlm = fn;
        if (event === 'after_llm_call') afterLlm = fn;
        if (event === 'turn_end') turnEnd = fn;
      },
    } as never);

    // Turn 1 builds an active stage plan.
    const u1 = { id: 'u1', role: 'user', content: 'Refactor parser', timestamp: 1000 } as unknown as AgentMessage;
    const a1Tool = { id: 'a1', role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'Read', arguments: { path: 'parser.ts' } }], timestamp: 1001 } as unknown as AgentMessage;
    const t1Res = { id: 'tr1', role: 'toolResult', toolCallId: 'tc1', toolName: 'Read', content: [{ type: 'text', text: 'export function parse() {}' }], timestamp: 1002 } as unknown as AgentMessage;
    const a1Done = { id: 'a1d', role: 'assistant', content: [{ type: 'text', text: 'Done.' }], timestamp: 1003 } as unknown as AgentMessage;

    const d1 = await beforeLlm!({
      sessionId: 'sess-empty-plan',
      turnId: 'turn-1',
      phase: 'tool_continuation',
      messages: [u1, a1Tool, t1Res],
      canonicalMessages: [u1, a1Tool, t1Res],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);
    expect(d1?.type).toBe('appendMessage');
    expect((await manager.load('sess-empty-plan'))?.subtasks.length).toBeGreaterThan(0);

    // Turn 2: simple one-off tool lookup -> Thinker returns stages: [] -> clears prior stages, no <stage-plan> injected, no turn_end LLM call!
    const u2 = { id: 'u2', role: 'user', content: 'git status?', timestamp: 2000 } as unknown as AgentMessage;
    const a2Tool = { id: 'a2', role: 'assistant', content: [{ type: 'toolCall', id: 'tc2', name: 'bash', arguments: { command: 'git status' } }], timestamp: 2001 } as unknown as AgentMessage;
    const t2Res = { id: 'tr2', role: 'toolResult', toolCallId: 'tc2', toolName: 'bash', content: [{ type: 'text', text: 'nothing to commit' }], timestamp: 2002 } as unknown as AgentMessage;
    const a2Done = { id: 'a2d', role: 'assistant', content: [{ type: 'text', text: 'Working tree is clean.' }], timestamp: 2003 } as unknown as AgentMessage;

    const d2 = await beforeLlm!({
      sessionId: 'sess-empty-plan',
      turnId: 'turn-2',
      phase: 'tool_continuation',
      messages: [u1, a1Tool, t1Res, a1Done, u2, a2Tool, t2Res],
      canonicalMessages: [u1, a1Tool, t1Res, a1Done, u2, a2Tool, t2Res],
      model: fakeModel(),
      streamFn: streamFn as never,
      thinkingLevel: 'high',
    } as PiBeforeLlmCallHookInput);
    expect(d2?.type).toBe('continue');
    expect(calls).toHaveLength(2);
    const afterEmptyPlan = await manager.load('sess-empty-plan');
    expect(afterEmptyPlan?.subtasks).toEqual([]);
    expect(committed.at(-1)?.payload.subtasks).toEqual([]);

    afterLlm!({
      sessionId: 'sess-empty-plan',
      turnId: 'turn-2',
      message: a2Done,
      messages: [u1, a1Tool, t1Res, a1Done, u2, a2Tool, t2Res, a2Done],
    });
    await turnEnd!({
      sessionId: 'sess-empty-plan',
      turnId: 'turn-2',
      agentName: 'main',
      workspaceDir: dir,
      reason: 'completed',
    });
    // No turn_end updateStageProgress call when stages is empty!
    expect(calls).toHaveLength(2);
  });

  it('skips getSavedThinkerConfig and ignores after_tool_call/after_llm_call when disabled (raw/off)', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ baseDir: join(dir, 'structurer') });
    let savedConfigReads = 0;
    const ext = createContextStructurerExtension({
      sessionManager: manager,
      env: {},
      getSavedThinkerConfig: () => {
        savedConfigReads += 1;
        return { model: 'minimax/MiniMax-M2.5', effort: 'low' };
      },
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    ext.init({
      on: (eventName: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(eventName, handler);
      },
    } as never);

    const beforeLlm = handlers.get('before_llm_call') as PiBeforeLlmCallHook;
    const afterTool = handlers.get('after_tool_call') as (
      input: unknown,
      signal: unknown,
      ctx: { sessionId: string; turnId: string },
    ) => unknown;
    const afterLlm = handlers.get('after_llm_call') as (input: unknown) => unknown;
    const turnEnd = handlers.get('turn_end') as (event: unknown) => Promise<void>;

    const u1 = { id: 'u1', role: 'user', content: 'hi', timestamp: 1000 } as unknown as AgentMessage;
    const decision = await beforeLlm({
      sessionId: 'sess-off',
      turnId: 'turn-1',
      phase: 'initial',
      messages: [u1],
      canonicalMessages: [u1],
      model: fakeModel(),
      streamFn: (() => {
        throw new Error('streamFn must not be called when disabled');
      }) as never,
      thinkingLevel: 'off',
    } as PiBeforeLlmCallHookInput);
    expect(decision).toEqual({ type: 'continue' });
    expect(savedConfigReads).toBe(0);

    expect(
      afterTool(
        {
          toolCall: { name: 'todowrite' },
          args: { todos: [{ content: 'a', status: 'completed' }] },
          isError: false,
        },
        undefined,
        { sessionId: 'sess-off', turnId: 'turn-1' },
      ),
    ).toBeUndefined();
    expect(
      afterLlm({
        sessionId: 'sess-off',
        turnId: 'turn-1',
        messages: [u1],
      }),
    ).toEqual({ type: 'continue' });
    await expect(
      turnEnd({
        sessionId: 'sess-off',
        turnId: 'turn-1',
        agentName: 'main',
        workspaceDir: dir,
        reason: 'completed',
      }),
    ).resolves.toBeUndefined();
    expect(savedConfigReads).toBe(0);
  });
});

describe('Wave 2: F3 Unified Thinker, L2a Per-Turn Layout, wire_verbatim Thinker Compaction & Session Overrides', () => {
  it('persists full SessionContextStrategyEntry, reads legacy schemaVersion 1 files, and inherits on fork', () => {
    const dataDir = createTempDir();
    const store = createSessionContextStrategyFileStore(dataDir);

    // Backward-compatible read of a schemaVersion: 1 sidecar file
    const legacyDir = join(dataDir, 'v2', 'session-context-strategy');
    mkdirSync(legacyDir, { recursive: true });
    const legacyId = 'sess-legacy-v1';
    writeFileSync(
      join(legacyDir, `${Buffer.from(legacyId, 'utf8').toString('base64url')}.json`),
      JSON.stringify({ schemaVersion: 1, contextMode: 'graph', stages: 'steer' }),
      'utf8',
    );
    const registry = createSessionContextStrategyRegistry({ store });
    expect(registry.get(legacyId)).toEqual({ contextMode: 'graph', stages: 'steer' });

    // Full v2 entry with all Wave 2 fields
    registry.set('sess-parent', {
      contextMode: 'graph',
      stages: 'steer',
      workerCompaction: 'structured_graph',
      thinkerCompaction: 'wire_verbatim',
      thinkerModel: 'same',
      thinkerEffort: 'medium',
      thinkerAdvisorModel: 'minimax/MiniMax-M4',
      thinkerAdvisorEffort: 'high',
      advisorMode: 'proactive',
      advisorModel: 'minimax/MiniMax-M4',
      advisorEffort: 'medium',
      advisorSource: 'thinker_raw',
      advisorEverySteps: 4,
    });

    // Reload from disk verifies atomic v2 write
    const reloaded = createSessionContextStrategyRegistry({ store });
    expect(reloaded.get('sess-parent')).toEqual({
      contextMode: 'graph',
      stages: 'steer',
      workerCompaction: 'structured_graph',
      thinkerCompaction: 'wire_verbatim',
      thinkerModel: 'same',
      thinkerEffort: 'medium',
      thinkerAdvisorModel: 'minimax/MiniMax-M4',
      thinkerAdvisorEffort: 'high',
      advisorMode: 'proactive',
      advisorModel: 'minimax/MiniMax-M4',
      advisorEffort: 'medium',
      advisorSource: 'thinker_raw',
      advisorEverySteps: 4,
    });

    // Inherit on fork copies all fields to child without sharing mutations
    reloaded.inherit('sess-child', 'sess-parent');
    expect(reloaded.get('sess-child')).toEqual(reloaded.get('sess-parent'));
    reloaded.set('sess-child', { advisorMode: 'off' });
    expect(reloaded.get('sess-parent')?.advisorMode).toBe('proactive');
    expect(reloaded.get('sess-child')?.advisorMode).toBe('off');
  });

  it('resolveContextStructurerConfig honors workerCompaction, thinkerCompaction, thinkerModel=same, and thinkerEffort', () => {
    const sameModel = resolveContextStructurerConfig(
      'gpt-5',
      {},
      { model: 'minimax/MiniMax-M3.1-Flash', effort: 'high' },
      {
        workerCompaction: 'structured_fold',
        thinkerCompaction: 'hybrid_rollover',
        thinkerModel: 'same',
        thinkerEffort: 'low',
      },
    );
    expect(sameModel.enabled).toBe(true);
    expect(sameModel.rewriteEnabled).toBe(true);
    expect(sameModel.mode).toBe('tree_fold');
    expect(sameModel.workerCompaction).toBe('structured_fold');
    expect(sameModel.thinkerCompaction).toBe('hybrid_rollover');
    expect(sameModel.helperModel).toBeUndefined(); // 'same' clears helperModel to reuse Worker model!
    expect(sameModel.helperEffort).toBe('low');
    expect(sameModel.toolProtocol).toBe('unified_f3');

    const explicitModel = resolveContextStructurerConfig(
      'gpt-5',
      {},
      { model: 'minimax/MiniMax-M3.1-Flash' },
      {
        workerCompaction: 'structured_graph',
        thinkerModel: 'anthropic/claude-opus-4-6',
        thinkerEffort: 'xhigh',
      },
    );
    expect(explicitModel.enabled).toBe(true);
    expect(explicitModel.mode).toBe('living');
    expect(explicitModel.workerCompaction).toBe('structured_graph');
    expect(explicitModel.thinkerCompaction).toBe('wire_verbatim');
    expect(explicitModel.helperModel).toBe('anthropic/claude-opus-4-6');
    expect(explicitModel.helperEffort).toBe('xhigh');
  });

  it('validates patch_work_state (noop/patch) and fold_turn without false JSON-leak rejections on code/fact snippets', () => {
    const noopRes = validateAndNormalizeStructurerPayload('patch_work_state', { mode: 'noop' });
    expect(noopRes.ok).toBe(true);

    const foldWithJsonCode = validateAndNormalizeStructurerPayload('fold_turn', {
      turn_index: 1,
      title: 'Fix JSON config parser',
      status: 'done',
      goal: 'Parse nested {"mode": "proactive", "source": "thinker_raw"} payloads cleanly',
      verified_facts: [
        'packages/config/src/advisor-config.ts:71 accepts {"enabled":true,"source":"thinker_raw"}',
      ],
      files_touched: ['packages/config/src/advisor-config.ts'],
      edits_applied: [
        'Added ...(isAdvisorSource(record.source) ? { source: record.source } : {}) to parseAdvisorConfig',
      ],
      decisions_and_constraints: ['Keep schemaVersion: 1 readable'],
      do_not_repeat: ['Do not reject {"key":"val"} inside verified_facts'],
      open_next: ['Run vitest'],
      must_keep_steps: ['S02'],
    });
    expect(foldWithJsonCode.ok).toBe(true);
  });

  it('unified_f3 uses ONE stable system prompt + 2-tool list from Call 0, persists paired toolCall+toolResult, and records usage', async () => {
    const dir = createTempDir();
    const usageEvents: StructurerUsageEvent[] = [];
    const manager = new ContextStructurerSessionManager({
      stateDir: dir,
      onUsage: (ev) => usageEvents.push(ev),
    });

    const recordedCalls: Array<{
      systemPrompt: string;
      toolNames: string[];
      maxTokens: number | undefined;
      messages: Message[];
    }> = [];
    let callIdx = 0;
    const responses = [
      {
        toolName: 'patch_work_state',
        args: {
          mode: 'patch',
          request_summary: 'Fix auth retry',
          stages: [
            {
              id: 'ST1',
              title: 'Investigate auth.ts',
              status: 'in_progress',
              progress_pct: 25,
              steps: [{ id: 'ST1.1', title: 'Read auth.ts', done: true }],
            },
          ],
          out_of_scope: ['Refactor billing'],
          verified_facts: ['auth.ts:42 retries 3x on HTTP 401'],
        },
        input: 900,
        output: 180,
      },
      {
        toolName: 'fold_turn',
        args: {
          turn_index: 1,
          title: 'Investigated and patched auth.ts',
          status: 'done',
          goal: 'Fix auth retry cap',
          verified_facts: ['auth.ts:42 now caps retries at 2'],
          files_touched: ['src/auth.ts'],
          edits_applied: ['src/auth.ts:42 set MAX_RETRIES = 2'],
          decisions_and_constraints: ['Keep backoff exponential'],
          do_not_repeat: ['Do not touch src/billing.ts'],
          open_next: ['Run integration tests'],
          must_keep_steps: ['S01'],
        },
        input: 1_800,
        output: 320,
      },
    ];

    const streamFn = (
      model: Model<Api>,
      context: { systemPrompt?: string; messages: Message[]; tools?: Array<{ name: string }> },
      options?: { maxTokens?: number },
    ) => {
      const next = responses[Math.min(callIdx++, responses.length - 1)]!;
      const firstSys =
        (context.messages[0] as unknown as { role?: string; content?: string; toolsAdded?: Array<{ name: string }> })
          ?.role === 'system'
          ? (context.messages[0] as unknown as { role?: string; content?: string; toolsAdded?: Array<{ name: string }> })
          : undefined;
      const toolsList = context.tools ?? firstSys?.toolsAdded ?? [];
      const systemPrompt =
        context.systemPrompt ??
        (typeof firstSys?.content === 'string' ? firstSys.content : '');
      recordedCalls.push({
        systemPrompt,
        toolNames: toolsList.map((t) => t.name),
        maxTokens: options?.maxTokens,
        messages: [...context.messages],
      });
      const assistant: AssistantMessage = {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: `tc_unified_${callIdx}`,
            name: next.toolName,
            arguments: next.args as never,
          },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: next.input,
          output: next.output,
          cacheRead: 100,
          cacheWrite: 50,
          totalTokens: next.input + next.output,
          cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
        },
        stopReason: 'toolUse',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'done', reason: 'toolUse', message: assistant };
        },
        result: async () => assistant,
      } as never;
    };

    const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_MODE: 'graph',
      NCODE_STAGES: 'steer',
    });
    expect(config.toolProtocol).toBe('unified_f3');

    const boot = await manager.bootstrapStagePlan({
      mainSessionId: 'sess-f3-1',
      config,
      originalPrompt: 'Fix auth retry',
      userPrompts: ['Fix auth retry'],
      firstUserEntryId: 'u1',
      userMessageCount: 1,
      llm: { model: fakeModel(), streamFn: streamFn as never },
    });

    // Call 0 has clean 2-tool F3 ([patch_work_state, fold_turn]) and 8_000 patch output budget!
    expect(recordedCalls[0]?.toolNames).toEqual([
      'patch_work_state',
      'fold_turn',
    ]);
    expect(recordedCalls[0]?.maxTokens).toBe(8_000);
    expect(recordedCalls[0]?.systemPrompt).toBe(UNIFIED_COMPANION_SYSTEM_PROMPT);

    // Real paired assistant(toolCall) + toolResult persisted (NOT text-imitation JSON!)
    const bootRoles = boot.state.messages.map((m) => m.role);
    expect(bootRoles).toEqual(['user', 'assistant', 'toolResult']);
    const bootAssistant = boot.state.messages[1] as AssistantMessage;
    expect(bootAssistant.content[0]?.type).toBe('toolCall');
    expect((boot.state.messages[2] as unknown as Record<string, unknown>).toolCallId).toBe(
      (bootAssistant.content[0] as { id: string }).id,
    );

    // Reload from disk: sanitizePersistedStructurerHistory preserves valid paired calls!
    const reloaded = await new ContextStructurerSessionManager({ stateDir: dir }).load('sess-f3-1');
    expect(reloaded?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult']);

    // Flush Call 1 uses IDENTICAL system prompt + 2-tool list + 16_000 fold output budget!
    const flushed = await manager.flushDelta({
      mainSessionId: 'sess-f3-1',
      config,
      originalPrompt: 'Fix auth retry',
      userPrompts: ['Fix auth retry'],
      turnIndex: 1,
      deltaText: '### S01 | tool=edit\nPatched auth.ts',
      deltaStepRange: ['S01', 'S01'],
      snapshotMessageCount: 4,
      snapshotEntryId: 'e4',
      llm: { model: fakeModel(), streamFn: streamFn as never },
    });
    expect(recordedCalls[1]?.toolNames).toEqual([
      'patch_work_state',
      'fold_turn',
    ]);
    expect(recordedCalls[1]?.systemPrompt).toBe(recordedCalls[0]?.systemPrompt);
    expect(recordedCalls[1]?.maxTokens).toBe(16_000);
    expect(flushed.state.turnBlocks).toHaveLength(1);
    expect(flushed.state.turnBlocks?.[0]?.turnIndex).toBe(1);
    expect(flushed.state.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'toolResult',
      'user',
      'assistant',
      'toolResult',
    ]);

    // Auxiliary usage callback fired for BOTH Thinker LLM calls!
    expect(usageEvents).toHaveLength(2);
    expect(usageEvents[0]?.inputTokens).toBe(900);
    expect(usageEvents[1]?.inputTokens).toBe(1_800);
    expect(usageEvents[1]?.costUsd).toBeCloseTo(0.003, 6);
  });

  it('sanitizePersistedStructurerHistory preserves valid paired toolCall+toolResult while sanitizing orphaned calls', () => {
    const model = fakeModel();
    const pairedAssistant: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc_ok', name: 'patch_work_state', arguments: { mode: 'noop' } }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse',
      timestamp: 1,
    };
    const pairedResult: Message = {
      role: 'toolResult',
      toolCallId: 'tc_ok',
      toolName: 'patch_work_state',
      content: [{ type: 'text', text: 'OK' }],
      isError: false,
      timestamp: 2,
    };
    const orphanedAssistant: AssistantMessage = {
      ...pairedAssistant,
      content: [{ type: 'toolCall', id: 'tc_orphan', name: 'fold_turn', arguments: { turn_index: 1 } }],
      timestamp: 3,
    };
    const orphanedResult: Message = {
      role: 'toolResult',
      toolCallId: 'tc_missing_parent',
      toolName: 'fold_turn',
      content: [{ type: 'text', text: 'stray' }],
      isError: false,
      timestamp: 4,
    };

    const sanitized = sanitizePersistedStructurerHistory([
      { role: 'user', content: 'start', timestamp: 0 },
      pairedAssistant,
      pairedResult,
      orphanedAssistant,
      orphanedResult,
    ]);
    expect(sanitized.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    // First pair preserved intact as real toolCall + toolResult
    expect((sanitized[1] as AssistantMessage).content[0]?.type).toBe('toolCall');
    expect((sanitized[2] as unknown as Record<string, unknown>).toolCallId).toBe('tc_ok');
    // Orphaned assistant downgraded to durable text, stray toolResult dropped
    expect((sanitized[3] as AssistantMessage).content[0]?.type).toBe('text');
  });

  it('routes Thinker self-compaction through universal ContextCompressorRegistry (wire_verbatim verbatim archive BEFORE summary, hybrid_rollover, off)', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });
    const registry = createRuntimeContextCompressorRegistry({
      wireVerbatimThinker: (input) => manager.compactThinkerWireVerbatim(input),
      hybridRolloverThinker: (input) => manager.compactThinkerHybridRollover(input),
    });
    manager.setCompressorRegistry(registry);

    const makeStream = (inputTokens: number) =>
      ((
        model: Model<Api>,
        context: {
          messages: Array<{ role?: string; toolsAdded?: unknown[] }>;
          tools?: unknown[];
        },
      ) => {
        const firstSys = context.messages[0]?.role === 'system' ? context.messages[0] : undefined;
        const toolsList = context.tools ?? firstSys?.toolsAdded ?? [];
        const isSummaryCall = toolsList.length === 0;
        const assistant: AssistantMessage = isSummaryCall
          ? {
              role: 'assistant',
              content: [{ type: 'text', text: 'Concise native Thinker summary of progress.' }],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: { input: 500, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 620, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: 'stop',
              timestamp: Date.now(),
            }
          : {
              role: 'assistant',
              content: [
                {
                  type: 'toolCall',
                  id: `tc_${Date.now()}`,
                  name: 'fold_turn',
                  arguments: {
                    turn_index: 1,
                    title: 'Compaction test turn',
                    status: 'in_progress',
                    goal: 'Verify Thinker self-compaction',
                    verified_facts: ['fact A'],
                    files_touched: ['a.ts'],
                    edits_applied: ['edit A'],
                    decisions_and_constraints: ['keep user prompts verbatim'],
                    do_not_repeat: [],
                    open_next: ['step 2'],
                    must_keep_steps: [],
                  },
                },
              ],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: { input: inputTokens, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: inputTokens + 200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: 'toolUse',
              timestamp: Date.now(),
            };
        return {
          async *[Symbol.asyncIterator]() {},
          result: async () => assistant,
        } as never;
      });

    // 1. Default `wire_verbatim` compacts and puts <verbatim-user-messages> BEFORE native summary!
    const wireCfg = {
      ...resolveContextStructurerConfig('MiniMax-M3.1-Flash', { NCODE_CONTEXT_MODE: 'graph' }),
      selfRolloverRatio: 0.5,
    };
    const wireRes = await manager.flushDelta({
      mainSessionId: 'sess-thinker-wire',
      config: wireCfg,
      originalPrompt: 'OWNER_EXACT_CONSTRAINT_ALPHA',
      userPrompts: ['OWNER_EXACT_CONSTRAINT_ALPHA', 'OWNER_FOLLOWUP_BETA'],
      turnIndex: 2,
      deltaText: 'step output',
      deltaStepRange: ['S01', 'S02'],
      snapshotMessageCount: 4,
      snapshotEntryId: 'e4',
      llm: { model: fakeModel('MiniMax-M3.1-Flash', 100_000), streamFn: makeStream(60_000) as never },
    });
    expect(wireRes.rolledOver).toBe(true);
    expect(wireRes.state.thinkerCompactionStrategy).toBe('wire_verbatim');
    expect(wireRes.state.messages).toHaveLength(2);
    const seedText = String(wireRes.state.messages[0]?.content ?? '');
    expect(seedText).toContain('OWNER_EXACT_CONSTRAINT_ALPHA');
    expect(seedText).toContain('OWNER_FOLLOWUP_BETA');
    expect(seedText).toContain('Concise native Thinker summary of progress.');
    // Verbatim user archive MUST precede the native summary!
    expect(seedText.indexOf('OWNER_EXACT_CONSTRAINT_ALPHA')).toBeLessThan(
      seedText.indexOf('Concise native Thinker summary of progress.'),
    );

    // 2. `thinkerCompaction: 'off'` skips self-compaction completely!
    const offCfg = {
      ...resolveContextStructurerConfig('MiniMax-M3.1-Flash', {}, undefined, {
        workerCompaction: 'structured_graph',
        thinkerCompaction: 'off',
      }),
      selfRolloverRatio: 0.5,
    };
    const offRes = await manager.flushDelta({
      mainSessionId: 'sess-thinker-off',
      config: offCfg,
      originalPrompt: 'No self compaction',
      turnIndex: 1,
      deltaText: 'step output',
      deltaStepRange: ['S01', 'S01'],
      snapshotMessageCount: 2,
      snapshotEntryId: 'e2',
      llm: { model: fakeModel('MiniMax-M3.1-Flash', 100_000), streamFn: makeStream(80_000) as never },
    });
    expect(offRes.rolledOver).toBe(false);
    expect(offRes.state.rolloverCount).toBe(0);
  });

  it('buildRewrittenMessages emits Lab 1/1B L2a per-turn interleaved Worker layout with explicit Trust Headers and preserves tool-round integrity', () => {
    const u1 = { id: 'u1', role: 'user', content: 'Turn 1: inspect parser.ts', timestamp: 1 } as unknown as AgentMessage;
    const a1 = { id: 'a1', role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'Read', arguments: { path: 'parser.ts' } }], timestamp: 2 } as unknown as AgentMessage;
    const t1 = { id: 't1', role: 'toolResult', toolCallId: 'tc1', toolName: 'Read', content: [{ type: 'text', text: 'raw parser output '.repeat(100) }], timestamp: 3 } as unknown as AgentMessage;
    const u2 = { id: 'u2', role: 'user', content: 'Turn 2: fix lexer.ts', timestamp: 4 } as unknown as AgentMessage;
    const a2 = { id: 'a2', role: 'assistant', content: [{ type: 'toolCall', id: 'tc2', name: 'Edit', arguments: { path: 'lexer.ts' } }], timestamp: 5 } as unknown as AgentMessage;
    const t2 = { id: 't2', role: 'toolResult', toolCallId: 'tc2', toolName: 'Edit', content: [{ type: 'text', text: 'edited lexer.ts '.repeat(100) }], timestamp: 6 } as unknown as AgentMessage;
    const u3 = { id: 'u3', role: 'user', content: 'Turn 3: run tests now', timestamp: 7 } as unknown as AgentMessage;
    const a3 = { id: 'a3', role: 'assistant', content: [{ type: 'toolCall', id: 'tc3', name: 'Bash', arguments: { command: 'pnpm test' } }], timestamp: 8 } as unknown as AgentMessage;
    const t3 = { id: 't3', role: 'toolResult', toolCallId: 'tc3', toolName: 'Bash', content: [{ type: 'text', text: 'all green' }], timestamp: 9 } as unknown as AgentMessage;

    const canonicalMessages = [u1, a1, t1, u2, a2, t2, u3, a3, t3];
    const tb1: FoldedTurnBlock = {
      turnIndex: 1,
      blockId: 'turn-1',
      title: 'Inspected parser.ts',
      status: 'done',
      goal: 'Inspect parser.ts',
      verifiedFacts: ['parser.ts:10 parses tokens'],
      filesTouched: ['parser.ts'],
      editsApplied: [],
      decisionsAndConstraints: [],
      doNotRepeat: [],
      openNext: [],
      mustKeepSteps: [],
      content: JSON.stringify({ turn_index: 1, title: 'Inspected parser.ts' }),
      updatedAtMs: 10,
    };
    const tb2: FoldedTurnBlock = {
      turnIndex: 2,
      blockId: 'turn-2',
      title: 'Fixed lexer.ts',
      status: 'done',
      goal: 'Fix lexer.ts',
      verifiedFacts: ['lexer.ts:20 fixed escape bug'],
      filesTouched: ['lexer.ts'],
      editsApplied: ['lexer.ts:20 handled backslash'],
      decisionsAndConstraints: [],
      doNotRepeat: [],
      openNext: ['Run tests'],
      mustKeepSteps: [],
      content: JSON.stringify({ turn_index: 2, title: 'Fixed lexer.ts' }),
      updatedAtMs: 11,
    };
    const state: StructurerPersistedState = {
      version: 1,
      mainSessionId: 'sess-l2a',
      structurerSessionId: 'struct-l2a',
      mode: 'living',
      topology: 'nested_graph',
      toolProtocol: 'unified_f3',
      thinkerCompactionStrategy: 'wire_verbatim',
      messages: [],
      lastIngestedMessageCount: 6,
      lastIngestedEntryId: 't2',
      blocks: [
        { id: 'turn-1', title: 'Turn 1 — Inspected parser.ts', content: tb1.content },
        { id: 'turn-2', title: 'Turn 2 — Fixed lexer.ts', content: tb2.content },
      ],
      turnBlocks: [tb1, tb2],
      subtasks: [],
      mustKeepSteps: ['S01'],
      flushCount: 2,
      shelfBlocksSinceMerge: 0,
      rolloverCount: 0,
      usedTokens: 500,
      contextWindowTokens: 200_000,
      updatedAtMs: 12,
    };
    const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_MODE: 'graph',
      NCODE_CONTEXT_STRUCTURER_TAIL_TOKENS: '50',
      NCODE_CONTEXT_STRUCTURER_TAIL_STEPS: '1',
    });

    const built = buildRewrittenMessages({
      canonicalMessages,
      state,
      config,
      snapshotMessageCount: 6,
      stepIndexByStepId: new Map([['S01', 2]]),
    });

    // Exact L2a per-turn interleaved order:
    // [U1] -> [Folded Block 1 + Trust Header] -> [r2 kept round A1+T1] -> [U2] -> [Folded Block 2 + Trust Header] -> [U3] -> [Live Tail A3+T3]
    const rolesAndIds = built.messages.map((m) => {
      const rec = m as unknown as Record<string, unknown>;
      return rec.role === 'custom' ? `rewrite:${String(rec.content).includes('turn="1"') ? '1' : '2'}` : String(rec.id);
    });
    expect(rolesAndIds).toEqual(['u1', 'rewrite:1', 'a1', 't1', 'u2', 'rewrite:2', 'u3', 'a3', 't3']);

    // Explicit Lab 1B Trust Header on both folded turn blocks!
    const rewriteMsgs = built.messages.filter(
      (m) => (m as unknown as Record<string, unknown>).role === 'custom',
    );
    expect(rewriteMsgs).toHaveLength(2);
    expect(String((rewriteMsgs[0] as unknown as Record<string, unknown>).content)).toContain(
      formatTrustHeader(1),
    );
    expect(String((rewriteMsgs[1] as unknown as Record<string, unknown>).content)).toContain(
      formatTrustHeader(2),
    );
    expect(built.structuredTokens).toBeGreaterThan(0);
  });

  it('captures un-rewritten Worker raw stream in Thinker and exposes it via getRawStreamForAdvisor across rewrites', () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });

    const u1 = { id: 'u1', role: 'user', content: 'Debug crash', timestamp: 1 } as unknown as AgentMessage;
    const a1 = { id: 'a1', role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'Bash', arguments: { command: 'node app.js' } }], timestamp: 2 } as unknown as AgentMessage;
    const t1 = { id: 't1', role: 'toolResult', toolCallId: 'tc1', toolName: 'Bash', content: [{ type: 'text', text: 'RAW_STACKTRACE_LINE_42: TypeError' }], timestamp: 3 } as unknown as AgentMessage;
    const rewriteSynthetic = { role: 'custom', customType: 'context_rewrite', content: '<structured-context-rewrite/>', display: false, timestamp: 4 } as unknown as AgentMessage;
    const u2 = { id: 'u2', role: 'user', content: 'Check line 42', timestamp: 5 } as unknown as AgentMessage;

    manager.observeRawWorkerMessages('sess-raw-stream', [u1, a1, t1]);
    // After Worker rewrite drops a1/t1 and inserts context_rewrite, Thinker observes rewritten list + u2
    manager.observeRawWorkerMessages('sess-raw-stream', [u1, rewriteSynthetic, u2]);

    const snapshot = manager.getRawStreamForAdvisor('sess-raw-stream');
    expect(snapshot).toBeDefined();
    // Preserves raw a1 + t1 (RAW_STACKTRACE_LINE_42), omits synthetic context_rewrite, deduplicates u1, appends u2!
    const ids = snapshot!.messages.map((m) => (m as unknown as Record<string, unknown>).id);
    expect(ids).toEqual(['u1', 'a1', 't1', 'u2']);
    expect(JSON.stringify(snapshot!.messages)).toContain('RAW_STACKTRACE_LINE_42');
    expect(JSON.stringify(snapshot!.messages)).not.toContain('structured-context-rewrite');

    manager.clearSession('sess-raw-stream');
    expect(manager.getRawStreamForAdvisor('sess-raw-stream')).toBeUndefined();
  });

  it('resolveContextStructurerConfig resolves thinkerAdvisorModel/Effort from sessionOverride -> env and treats off/none as disabled', () => {
    // 1. Default: no advisor model, effort defaults to 'medium'.
    const defaults = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {});
    expect(defaults.thinkerAdvisorModel).toBeUndefined();
    expect(defaults.thinkerAdvisorEffort).toBe('medium');

    // 2. Env fallback when no session override is provided.
    const fromEnv = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_MODE: 'graph',
      NCODE_THINKER_ADVISOR_MODEL: 'minimax/MiniMax-M4',
      NCODE_THINKER_ADVISOR_EFFORT: 'high',
    });
    expect(fromEnv.thinkerAdvisorModel).toBe('minimax/MiniMax-M4');
    expect(fromEnv.thinkerAdvisorEffort).toBe('high');

    // 3. Env 'none' / 'off' resolves to undefined.
    const envNone = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_THINKER_ADVISOR_MODEL: 'none',
    });
    expect(envNone.thinkerAdvisorModel).toBeUndefined();

    // 4. Session override 'off' overrides env model cleanly!
    const sessionOff = resolveContextStructurerConfig(
      'MiniMax-M3.1-Flash',
      {
        NCODE_THINKER_ADVISOR_MODEL: 'minimax/MiniMax-M4',
        NCODE_THINKER_ADVISOR_EFFORT: 'high',
      },
      undefined,
      {
        thinkerAdvisorModel: 'off',
        thinkerAdvisorEffort: 'low',
      },
    );
    expect(sessionOff.thinkerAdvisorModel).toBeUndefined();
    expect(sessionOff.thinkerAdvisorEffort).toBe('low');

    // 5. Session override explicit model + effort wins over env.
    const sessionExplicit = resolveContextStructurerConfig(
      'MiniMax-M3.1-Flash',
      {
        NCODE_THINKER_ADVISOR_MODEL: 'openai/gpt-5',
        NCODE_THINKER_ADVISOR_EFFORT: 'low',
      },
      undefined,
      {
        thinkerAdvisorModel: 'minimax/MiniMax-M4',
        thinkerAdvisorEffort: 'xhigh',
      },
    );
    expect(sessionExplicit.thinkerAdvisorModel).toBe('minimax/MiniMax-M4');
    expect(sessionExplicit.thinkerAdvisorEffort).toBe('xhigh');
  });

  it('thinkerAdvisor returning NO_CONCERNS performs zero refinement call and records thinker_advisor usage', async () => {
    const dir = createTempDir();
    const usageEvents: StructurerUsageEvent[] = [];
    const manager = new ContextStructurerSessionManager({
      stateDir: dir,
      onUsage: (ev) => usageEvents.push(ev),
    });

    let thinkerCalls = 0;
    const thinkerStreamFn = (model: Model<Api>) => {
      thinkerCalls += 1;
      const isBootstrap = thinkerCalls === 1;
      const assistant: AssistantMessage = {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: `tc_no_concerns_${thinkerCalls}`,
            name: isBootstrap ? 'patch_work_state' : 'fold_turn',
            arguments: isBootstrap
              ? {
                  mode: 'patch',
                  request_summary: 'Fix parser edge case',
                  stages: [
                    {
                      id: 'ST1',
                      title: 'Inspect parser.ts',
                      status: 'in_progress',
                      progress_pct: 0,
                      steps: [{ id: 'ST1.1', title: 'Read parser.ts', done: false }],
                    },
                  ],
                  out_of_scope: ['Touch lexer.ts'],
                }
              : {
                  turn_index: 1,
                  title: 'Fixed parser edge case',
                  status: 'done',
                  goal: 'Fix parser.ts escape handling',
                  verified_facts: ['parser.ts:42 escaped quote bug confirmed'],
                  files_touched: ['src/parser.ts'],
                  edits_applied: ['src/parser.ts:42 handled escaped quote'],
                  decisions_and_constraints: ['Keep streaming API compatible'],
                  do_not_repeat: [],
                  open_next: ['Run parser tests'],
                  must_keep_steps: ['S01'],
                },
          },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 1_000,
          output: 200,
          cacheRead: 50,
          cacheWrite: 20,
          totalTokens: 1_270,
          cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
        },
        stopReason: 'toolUse',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => assistant,
      } as never;
    };

    const advisorInputs: Array<{ systemPrompt: string; reasoning: unknown }> = [];
    const advisorStreamFn = (
      model: Model<Api>,
      context: { systemPrompt?: string; messages: Array<{ role?: string; content?: unknown }> },
      options?: { reasoning?: unknown },
    ) => {
      const firstSys = context.messages[0]?.role === 'system' ? context.messages[0] : undefined;
      const systemPrompt =
        context.systemPrompt ?? (typeof firstSys?.content === 'string' ? firstSys.content : '');
      advisorInputs.push({ systemPrompt, reasoning: options?.reasoning });
      const assistant: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: '  no_concerns  ' }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 650,
          output: 8,
          cacheRead: 120,
          cacheWrite: 30,
          totalTokens: 848,
          reasoning: 40,
          cost: { input: 0.002, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.0025 },
        } as AssistantMessage['usage'],
        stopReason: 'stop',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => assistant,
      } as never;
    };

    const config = resolveContextStructurerConfig(
      'MiniMax-M3.1-Flash',
      { NCODE_CONTEXT_MODE: 'graph', NCODE_STAGES: 'steer' },
      undefined,
      { thinkerAdvisorModel: 'minimax/MiniMax-M4', thinkerAdvisorEffort: 'medium' },
    );

    const thinkerAdvisorLlm = {
      model: fakeModel('MiniMax-M4'),
      streamFn: advisorStreamFn as never,
    };

    // 1. Bootstrap stage plan -> 1 Thinker call + 1 Advisor NO_CONCERNS -> 0 refinement call!
    const boot = await manager.bootstrapStagePlan({
      mainSessionId: 'sess-ta-ok',
      config,
      originalPrompt: 'Fix parser edge case',
      userPrompts: ['Fix parser edge case'],
      firstUserEntryId: 'u1',
      userMessageCount: 1,
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: thinkerStreamFn as never },
      thinkerAdvisorLlm,
    });
    expect(thinkerCalls).toBe(1);
    expect(advisorInputs).toHaveLength(1);
    expect(advisorInputs[0]?.systemPrompt).toBe(THINKER_ADVISOR_SYSTEM_PROMPT);
    expect(advisorInputs[0]?.reasoning).toBe('medium');
    expect(boot.state.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult']);

    // 2. Flush fold_turn -> 1 Thinker call + 1 Advisor NO_CONCERNS -> 0 refinement call!
    const flushed = await manager.flushDelta({
      mainSessionId: 'sess-ta-ok',
      config,
      originalPrompt: 'Fix parser edge case',
      userPrompts: ['Fix parser edge case'],
      turnIndex: 1,
      deltaText: '### S01 | tool=edit | err=false\nEdited src/parser.ts:42',
      deltaStepRange: ['S01', 'S01'],
      snapshotMessageCount: 4,
      snapshotEntryId: 'e4',
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: thinkerStreamFn as never },
      thinkerAdvisorLlm,
    });
    expect(thinkerCalls).toBe(2);
    expect(advisorInputs).toHaveLength(2);
    expect(flushed.state.turnBlocks?.[0]?.title).toBe('Fixed parser edge case');

    // Usage sink recorded BOTH Thinker calls AND BOTH thinker_advisor calls with exact metadata!
    const advisorUsage = usageEvents.filter((e) => e.source === 'advisor');
    expect(advisorUsage).toHaveLength(2);
    for (const ev of advisorUsage) {
      expect(ev.source).toBe('advisor');
      expect(ev.label).toBe('thinker_advisor');
      expect(ev.model).toBe('minimax/MiniMax-M4');
      expect(ev.inputTokens).toBe(650);
      expect(ev.outputTokens).toBe(8);
      expect(ev.reasoningTokens).toBe(40);
      expect(ev.cacheReadTokens).toBe(120);
      expect(ev.cacheWriteTokens).toBe(30);
      expect(ev.totalTokens).toBe(848);
      expect(ev.costUsd).toBeCloseTo(0.0025, 6);
    }

    // 3. Noop empty stage plan (`subtasks.length === 0`) skips Thinker Advisor completely!
    let noopThinkerCalls = 0;
    const noopStream = (model: Model<Api>) => {
      noopThinkerCalls += 1;
      const assistant: AssistantMessage = {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'tc_noop',
            name: 'patch_work_state',
            arguments: { mode: 'noop' },
          },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 220, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => assistant,
      } as never;
    };
    await manager.bootstrapStagePlan({
      mainSessionId: 'sess-ta-noop',
      config,
      originalPrompt: 'hi',
      firstUserEntryId: 'u1',
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: noopStream as never },
      thinkerAdvisorLlm,
    });
    expect(noopThinkerCalls).toBe(1);
    expect(advisorInputs).toHaveLength(2); // advisor NOT invoked for empty plan!
  });

  it('thinkerAdvisor substantive critique triggers 1 refinement call, updates folded block & guidance, preserves paired toolCall/toolResult history, and records thinker_advisor usage', async () => {
    const dir = createTempDir();
    const usageEvents: StructurerUsageEvent[] = [];
    const manager = new ContextStructurerSessionManager({
      stateDir: dir,
      onUsage: (ev) => usageEvents.push(ev),
    });

    const thinkerCapturedMessages: Message[][] = [];
    let thinkerCallIdx = 0;
    const thinkerResponses = [
      // Initial fold_turn: dropped error line & gave misleading stage_transition
      {
        turn_index: 1,
        title: 'Patched retry logic',
        status: 'done',
        goal: 'Fix retry cap in auth.ts',
        verified_facts: ['Edited auth.ts'],
        files_touched: ['src/auth.ts'],
        edits_applied: ['Updated retry constant'],
        decisions_and_constraints: ['Keep backoff exponential'],
        do_not_repeat: [],
        open_next: ['Done'],
        must_keep_steps: ['S01'],
        stage_transition: 'All done — finish up.',
      },
      // Refined fold_turn after M4 advisor critique: restores exact path/line/error and fixes guidance
      {
        turn_index: 1,
        title: 'Patched retry logic (test still failing)',
        status: 'in_progress',
        goal: 'Fix retry cap in src/auth.ts without breaking 429 handling',
        verified_facts: [
          'src/auth.ts:42 MAX_RETRIES changed from 3 to 2',
          'test/auth.test.ts:88 failed with AssertionError on HTTP 429 Retry-After',
        ],
        files_touched: ['src/auth.ts', 'test/auth.test.ts'],
        edits_applied: ['src/auth.ts:42 set MAX_RETRIES = 2'],
        decisions_and_constraints: ['Keep exponential backoff and preserve HTTP 429 Retry-After'],
        do_not_repeat: [],
        open_next: ['Fix HTTP 429 handling in src/auth.ts:55 and re-run test/auth.test.ts:88'],
        must_keep_steps: ['S01', 'S02'],
        stage_transition: 'Do NOT finish yet — fix failing test/auth.test.ts:88 for HTTP 429 Retry-After.',
      },
    ];

    const thinkerStreamFn = (
      model: Model<Api>,
      context: { messages: Message[] },
    ) => {
      thinkerCapturedMessages.push([...context.messages]);
      const payload = thinkerResponses[Math.min(thinkerCallIdx, thinkerResponses.length - 1)]!;
      thinkerCallIdx += 1;
      const assistant: AssistantMessage = {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: `tc_fold_${thinkerCallIdx}`,
            name: 'fold_turn',
            arguments: payload as never,
          },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 1_200,
          output: 260,
          cacheRead: 400,
          cacheWrite: 0,
          totalTokens: 1_860,
          cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
        },
        stopReason: 'toolUse',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => assistant,
      } as never;
    };

    const critique =
      '1. Dropped failing test `test/auth.test.ts:88` (AssertionError on HTTP 429 Retry-After) from verified_facts and must_keep_steps (`S02`).\n' +
      '2. Marked turn `done` and set misleading `stage_transition` despite failing test — set status `in_progress` and direct Worker to fix HTTP 429 handling in `src/auth.ts:55`.';
    let advisorCalls = 0;
    const advisorStreamFn = (model: Model<Api>) => {
      advisorCalls += 1;
      const assistant: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: critique }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 1_400,
          output: 95,
          cacheRead: 200,
          cacheWrite: 50,
          totalTokens: 1_825,
          reasoning: 80,
          cost: { input: 0.004, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.006 },
        } as AssistantMessage['usage'],
        stopReason: 'stop',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => assistant,
      } as never;
    };

    const config = resolveContextStructurerConfig(
      'MiniMax-M3.1-Flash',
      { NCODE_CONTEXT_MODE: 'graph', NCODE_STAGES: 'steer' },
      undefined,
      { thinkerAdvisorModel: 'minimax/MiniMax-M4', thinkerAdvisorEffort: 'medium' },
    );

    const flushed = await manager.flushDelta({
      mainSessionId: 'sess-ta-refine',
      config,
      originalPrompt: 'Fix retry cap in src/auth.ts',
      userPrompts: ['Fix retry cap in src/auth.ts'],
      turnIndex: 1,
      deltaText:
        '### S01 | tool=edit | err=false\nsrc/auth.ts:42 MAX_RETRIES = 2\n\n' +
        '### S02 | tool=bash | err=true\nFAIL test/auth.test.ts:88 AssertionError on HTTP 429 Retry-After',
      deltaStepRange: ['S01', 'S02'],
      snapshotMessageCount: 5,
      snapshotEntryId: 'e5',
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: thinkerStreamFn as never },
      thinkerAdvisorLlm: { model: fakeModel('MiniMax-M4'), streamFn: advisorStreamFn as never },
    });

    // Exactly 1 advisor call and 2 Thinker calls (1 initial + 1 refinement)!
    expect(advisorCalls).toBe(1);
    expect(thinkerCallIdx).toBe(2);

    // Refinement prompt carried <thinker-advisor-review> wrapped user message after the initial paired tool turn!
    const refineMessages = thinkerCapturedMessages[1] ?? [];
    const lastRefineUser = refineMessages[refineMessages.length - 1];
    expect(lastRefineUser?.role).toBe('user');
    expect(String(lastRefineUser?.content)).toBe(
      `<thinker-advisor-review>\n${critique}\n</thinker-advisor-review>\nApply only the valid concrete corrections above and emit the updated payload.`,
    );

    // Worker receives the M4-audited folded block & stageGuidance!
    expect(flushed.state.turnBlocks?.[0]?.status).toBe('in_progress');
    expect(flushed.state.turnBlocks?.[0]?.verifiedFacts).toContain(
      'test/auth.test.ts:88 failed with AssertionError on HTTP 429 Retry-After',
    );
    expect(flushed.state.turnBlocks?.[0]?.openNext).toContain(
      'Fix HTTP 429 handling in src/auth.ts:55 and re-run test/auth.test.ts:88',
    );
    expect(flushed.state.stageGuidance).toBe(
      'Do NOT finish yet — fix failing test/auth.test.ts:88 for HTTP 429 Retry-After.',
    );
    expect(flushed.state.mustKeepSteps).toEqual(['S01', 'S02']);

    // Paired toolCall / toolResult history is strictly preserved (and survives disk reload)!
    expect(flushed.state.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'toolResult',
      'user',
      'assistant',
      'toolResult',
    ]);
    const reloaded = await new ContextStructurerSessionManager({ stateDir: dir }).load(
      'sess-ta-refine',
    );
    expect(reloaded?.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'toolResult',
      'user',
      'assistant',
      'toolResult',
    ]);
    const a1 = reloaded?.messages[1] as AssistantMessage;
    const r1 = reloaded?.messages[2] as unknown as Record<string, unknown>;
    const a2 = reloaded?.messages[4] as AssistantMessage;
    const r2 = reloaded?.messages[5] as unknown as Record<string, unknown>;
    expect(a1.content[0]?.type).toBe('toolCall');
    expect(r1.toolCallId).toBe((a1.content[0] as { id: string }).id);
    expect(a2.content[0]?.type).toBe('toolCall');
    expect(r2.toolCallId).toBe((a2.content[0] as { id: string }).id);

    // Usage records: initial Thinker + thinker_advisor + refined Thinker!
    expect(usageEvents.map((e) => `${e.source}:${e.label}:${e.model}`)).toEqual([
      'thinker:thinker:minimax/MiniMax-M3.1-Flash',
      'advisor:thinker_advisor:minimax/MiniMax-M4',
      'thinker:thinker:minimax/MiniMax-M3.1-Flash',
    ]);
    const advisorEvent = usageEvents[1]!;
    expect(advisorEvent.inputTokens).toBe(1_400);
    expect(advisorEvent.outputTokens).toBe(95);
    expect(advisorEvent.reasoningTokens).toBe(80);
    expect(advisorEvent.cacheReadTokens).toBe(200);
    expect(advisorEvent.cacheWriteTokens).toBe(50);
    expect(advisorEvent.totalTokens).toBe(1_825);
    expect(advisorEvent.costUsd).toBeCloseTo(0.006, 6);
  });

  it('thinkerAdvisor error falls back gracefully to original Thinker output without breaking the turn', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });

    let thinkerCalls = 0;
    const thinkerStreamFn = (model: Model<Api>) => {
      thinkerCalls += 1;
      const assistant: AssistantMessage = {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'tc_err_fallback',
            name: 'fold_turn',
            arguments: {
              turn_index: 1,
              title: 'Original folded turn',
              status: 'in_progress',
              goal: 'Keep going on advisor failure',
              verified_facts: ['fact 1'],
              files_touched: ['a.ts'],
              edits_applied: [],
              decisions_and_constraints: [],
              do_not_repeat: [],
              open_next: ['step 2'],
              must_keep_steps: [],
            },
          },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 600, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => assistant,
      } as never;
    };

    const failingAdvisorStreamFn = () => {
      throw new Error('upstream advisor timeout');
    };

    const config = resolveContextStructurerConfig(
      'MiniMax-M3.1-Flash',
      { NCODE_CONTEXT_MODE: 'graph' },
      undefined,
      { thinkerAdvisorModel: 'minimax/MiniMax-M4' },
    );

    const flushed = await manager.flushDelta({
      mainSessionId: 'sess-ta-err',
      config,
      originalPrompt: 'Keep going',
      turnIndex: 1,
      deltaText: '### S01 | tool=read | err=false\ncontent',
      deltaStepRange: ['S01', 'S01'],
      snapshotMessageCount: 2,
      snapshotEntryId: 'e2',
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: thinkerStreamFn as never },
      thinkerAdvisorLlm: { model: fakeModel('MiniMax-M4'), streamFn: failingAdvisorStreamFn as never },
    });

    expect(thinkerCalls).toBe(1);
    expect(flushed.state.turnBlocks?.[0]?.title).toBe('Original folded turn');
  });

  it('validates need_advisor & advisor_question on patch_work_state and fold_turn, and tracks single-consume pending advisor requests in ContextStructurerSessionManager', async () => {
    const patchValidated = validateAndNormalizeStructurerPayload(
      UNIFIED_PATCH_WORK_STATE_SPEC.toolName,
      {
        mode: 'patch',
        stages: [
          {
            id: 'S1',
            title: 'Fix parser',
            status: 'in_progress',
            progress_pct: 50,
            steps: [{ id: 'S1.1', title: 'Patch regex', done: false }],
          },
        ],
        need_advisor: true,
        advisor_question: 'Worker failed twice editing {"regex": "^foo$"} in parser.ts:42.',
      },
    );
    expect(patchValidated.ok).toBe(true);
    if (patchValidated.ok) {
      expect(patchValidated.value.need_advisor).toBe(true);
      expect(patchValidated.value.advisor_question).toBe(
        'Worker failed twice editing {"regex": "^foo$"} in parser.ts:42.',
      );
    }

    const foldValidated = validateAndNormalizeStructurerPayload(UNIFIED_FOLD_TURN_SPEC.toolName, {
      turn_index: 1,
      title: 'Retry loop',
      status: 'in_progress',
      goal: 'Fix retry',
      verified_facts: ['retry.ts:12 fails'],
      files_touched: ['retry.ts'],
      edits_applied: [],
      decisions_and_constraints: [],
      do_not_repeat: [],
      open_next: ['Ask advisor'],
      must_keep_steps: ['S02'],
      need_advisor: true,
      advisor_question: 'Contradictory behavior between mock {"ok": true} and live test.',
    });
    expect(foldValidated.ok).toBe(true);
    if (foldValidated.ok) {
      expect(foldValidated.value.need_advisor).toBe(true);
      expect(foldValidated.value.advisor_question).toContain('{"ok": true}');
    }

    const tempDir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: tempDir });
    const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_MODE: 'graph',
    });

    let callIdx = 0;
    const streamFn = (model: Model<Api>) => {
      callIdx += 1;
      const toolCall =
        callIdx === 1
          ? {
              type: 'toolCall' as const,
              id: 'tc_patch_no',
              name: 'patch_work_state',
              arguments: {
                mode: 'patch',
                stages: [
                  {
                    id: 'S1',
                    title: 'Explore',
                    status: 'in_progress',
                    progress_pct: 20,
                    steps: [{ id: 'S1.1', title: 'Read files', done: false }],
                  },
                ],
                need_advisor: false,
              },
            }
          : callIdx === 2
            ? {
                type: 'toolCall' as const,
                id: 'tc_patch_yes',
                name: 'patch_work_state',
                arguments: {
                  mode: 'patch',
                  stages: [
                    {
                      id: 'S1',
                      title: 'Explore',
                      status: 'in_progress',
                      progress_pct: 40,
                      steps: [{ id: 'S1.1', title: 'Read files', done: true }],
                    },
                  ],
                  need_advisor: true,
                  advisor_question: 'Stuck on failing SQL migration after 2 retries.',
                },
              }
            : {
                type: 'toolCall' as const,
                id: 'tc_fold_yes',
                name: 'fold_turn',
                arguments: {
                  turn_index: 1,
                  title: 'Migration debug',
                  status: 'blocked',
                  goal: 'Fix migration',
                  verified_facts: ['err in db.ts'],
                  files_touched: ['db.ts'],
                  edits_applied: [],
                  decisions_and_constraints: [],
                  do_not_repeat: [],
                  open_next: ['Consult advisor'],
                  must_keep_steps: ['S03'],
                  need_advisor: true,
                  advisor_question: 'Second question while first still pending.',
                },
              };
      const assistant: AssistantMessage = {
        role: 'assistant',
        content: [toolCall],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 100,
          output: 40,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 140,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => assistant,
      } as never;
    };

    // Call 1: need_advisor=false -> nothing pending
    await manager.bootstrapStagePlan({
      mainSessionId: 'sess-tg',
      config,
      originalPrompt: 'Fix migration',
      firstUserEntryId: 'u1',
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: streamFn as never },
    });
    expect(manager.consumePendingAdvisorRequest('sess-tg')).toBeUndefined();

    // Call 2: need_advisor=true -> recorded!
    await manager.updateStageProgress({
      mainSessionId: 'sess-tg',
      config,
      originalPrompt: 'Fix migration',
      deltaText: '### S01 | tool=Bash | err=true\nfailed',
      deltaStepRange: ['S01', 'S01'],
      snapshotMessageCount: 3,
      snapshotEntryId: 'e3',
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: streamFn as never },
    });

    // Call 3: another need_advisor=true while first is unconsumed -> keeps first pending request!
    await manager.flushDelta({
      mainSessionId: 'sess-tg',
      config,
      originalPrompt: 'Fix migration',
      turnIndex: 1,
      deltaText: '### S02 | tool=Bash | err=true\nfailed again',
      deltaStepRange: ['S02', 'S02'],
      snapshotMessageCount: 5,
      snapshotEntryId: 'e5',
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: streamFn as never },
    });

    // First consume returns original question; second consume returns undefined!
    expect(manager.consumePendingAdvisorRequest('sess-tg')).toEqual({
      question: 'Stuck on failing SQL migration after 2 retries.',
    });
    expect(manager.consumePendingAdvisorRequest('sess-tg')).toBeUndefined();

    // SessionContextStrategyRegistry also persists `advisorMode: 'thinker_gated'`, `'dual'`, `advisorSource: 'brief'`, and `advisorCooldownSteps`
    const reg = createSessionContextStrategyRegistry({
      store: createSessionContextStrategyFileStore(tempDir),
    });
    reg.set('sess-tg', { advisorMode: 'thinker_gated' });
    reg.set('sess-dual', {
      advisorMode: 'dual',
      advisorSource: 'brief',
      advisorCooldownSteps: 7,
    });
    const reloaded = createSessionContextStrategyRegistry({
      store: createSessionContextStrategyFileStore(tempDir),
    });
    expect(reloaded.get('sess-tg')?.advisorMode).toBe('thinker_gated');
    expect(reloaded.get('sess-dual')).toEqual({
      advisorMode: 'dual',
      advisorSource: 'brief',
      advisorCooldownSteps: 7,
    });
  });

  it('validates promote_level schema, supports tool_choice=any selection in updateStageProgress, atomically updates stages + rich pending request, repairs disallowed tool calls, and clears via clearPendingAdvisorRequest', async () => {
    // 1. Schema validation & normalization (including progress_pct snapping)
    const validPromote = validateAndNormalizeStructurerPayload(
      UNIFIED_PROMOTE_LEVEL_SPEC.toolName,
      {
        promotion_kind: 'stage_gate',
        from_stage: 'S1 Diagnosis',
        to_stage: 'S2 Implement Fix',
        stages: [
          {
            id: 'S1',
            title: 'Diagnosis',
            status: 'done',
            progress_pct: 98,
            steps: [{ id: 'S1.1', title: 'Locate race', done: true }],
          },
          {
            id: 'S2',
            title: 'Implement Fix',
            status: 'in_progress',
            progress_pct: 12,
            steps: [{ id: 'S2.1', title: 'Patch lock', done: false }],
          },
        ],
        out_of_scope: ['Refactor unrelated modules'],
        stage_transition: 'Stage 1 complete — verify fix design before editing lock.ts',
        hypothesis_or_plan: 'Acquire mutex before reading queue cursor in lock.ts:44',
        verified_facts: ['lock.ts:44 reads cursor without lock', 'tests fail under concurrency'],
        failed_or_blocked: ['Naive retry loop still flakes 2/5 runs'],
        advisor_question: 'Does moving mutex acquisition above cursor read risk deadlock with flush()?',
      },
    );
    expect(validPromote.ok).toBe(true);
    if (validPromote.ok) {
      expect(validPromote.value.promotion_kind).toBe('stage_gate');
      expect((validPromote.value.stages as Array<{ progress_pct: number }>)[0]?.progress_pct).toBe(100);
      expect((validPromote.value.stages as Array<{ progress_pct: number }>)[1]?.progress_pct).toBe(10);
    }

    const badKind = validateAndNormalizeStructurerPayload(UNIFIED_PROMOTE_LEVEL_SPEC.toolName, {
      promotion_kind: 'random_guess',
      from_stage: 'S1',
      hypothesis_or_plan: 'plan',
      verified_facts: [],
      advisor_question: 'q?',
    });
    expect(badKind.ok).toBe(false);

    const unknownField = validateAndNormalizeStructurerPayload(
      UNIFIED_PROMOTE_LEVEL_SPEC.toolName,
      {
        promotion_kind: 'dead_end',
        from_stage: 'S1',
        hypothesis_or_plan: 'plan',
        verified_facts: [],
        advisor_question: 'q?',
        bogus_key: 123,
      },
    );
    expect(unknownField.ok).toBe(false);

    // 2. Live session flow: allowAdvisorEscalation=true -> tool_choice: { type: 'any' }
    const tempDir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: tempDir });
    const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_MODE: 'graph',
    });

    const recordedToolChoices: unknown[] = [];
    const recordedUserPrompts: string[] = [];
    let stepIdx = 0;

    const makeAssistant = (toolCall: {
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }, model: Model<Api>): AssistantMessage => ({
      role: 'assistant',
      content: [{ type: 'toolCall', ...toolCall }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 150,
        output: 60,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 210,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: Date.now(),
    });

    const streamFn = (
      model: Model<Api>,
      context: { messages: Array<{ role: string; content: unknown }> },
      opts?: { onPayload?: (payload: unknown, model: Model<Api>) => unknown },
    ) => {
      stepIdx += 1;
      const patched = opts?.onPayload?.({ messages: [] }, model) as
        | { tool_choice?: unknown }
        | undefined;
      recordedToolChoices.push(patched?.tool_choice);
      const lastUser = [...context.messages].reverse().find((m) => m.role === 'user');
      recordedUserPrompts.push(typeof lastUser?.content === 'string' ? lastUser.content : '');

      let tc: { id: string; name: string; arguments: Record<string, unknown> };
      if (stepIdx === 1) {
        // Call 1: bootstrapStagePlan -> forced patch_work_state
        tc = {
          id: 'tc_boot',
          name: 'patch_work_state',
          arguments: {
            mode: 'patch',
            stages: [
              {
                id: 'S1',
                title: 'Diagnosis',
                status: 'in_progress',
                progress_pct: 0,
                steps: [{ id: 'S1.1', title: 'Read lock.ts', done: false }],
              },
              {
                id: 'S2',
                title: 'Implement Fix',
                status: 'todo',
                progress_pct: 0,
                steps: [{ id: 'S2.1', title: 'Patch lock.ts', done: false }],
              },
            ],
          },
        };
      } else if (stepIdx === 2) {
        // Call 2: updateStageProgress (allowAdvisorEscalation=true) chooses patch_work_state (routine progress)
        tc = {
          id: 'tc_patch_routine',
          name: 'patch_work_state',
          arguments: {
            mode: 'patch',
            stages: [
              {
                id: 'S1',
                title: 'Diagnosis',
                status: 'in_progress',
                progress_pct: 50,
                steps: [{ id: 'S1.1', title: 'Read lock.ts', done: true }],
              },
              {
                id: 'S2',
                title: 'Implement Fix',
                status: 'todo',
                progress_pct: 0,
                steps: [{ id: 'S2.1', title: 'Patch lock.ts', done: false }],
              },
            ],
          },
        };
      } else if (stepIdx === 3) {
        // Call 3 (attempt 1): mistakenly emits fold_turn when only [patch_work_state, promote_level] allowed -> triggers self-repair!
        tc = {
          id: 'tc_wrong_fold',
          name: 'fold_turn',
          arguments: { turn_index: 1 },
        };
      } else if (stepIdx === 4) {
        // Call 3 (attempt 2): self-repairs and emits promote_level!
        tc = {
          id: 'tc_promote',
          name: 'promote_level',
          arguments: {
            promotion_kind: 'stage_gate',
            from_stage: 'S1 Diagnosis',
            to_stage: 'S2 Implement Fix',
            stages: [
              {
                id: 'S1',
                title: 'Diagnosis',
                status: 'done',
                progress_pct: 100,
                steps: [{ id: 'S1.1', title: 'Read lock.ts', done: true }],
              },
              {
                id: 'S2',
                title: 'Implement Fix',
                status: 'in_progress',
                progress_pct: 0,
                steps: [{ id: 'S2.1', title: 'Patch lock.ts', done: false }],
              },
            ],
            out_of_scope: ['Touch billing'],
            stage_transition: 'Confirm deadlock safety before editing lock.ts',
            hypothesis_or_plan: 'Move mutex lock before cursor read at lock.ts:44',
            verified_facts: ['lock.ts:44 reads cursor unlocked'],
            failed_or_blocked: ['Retry workaround flaked'],
            advisor_question: 'Could taking mutex before cursor read deadlock with flush()?',
          },
        };
      } else if (stepIdx === 5) {
        // Call 4: flushDelta (allowAdvisorEscalation=true) -> forced fold_turn with explicit header + escalation note
        tc = {
          id: 'tc_fold_ok',
          name: 'fold_turn',
          arguments: {
            turn_index: 1,
            title: 'Lock diagnosis',
            status: 'in_progress',
            goal: 'Fix lock race',
            verified_facts: ['lock.ts:44 reads cursor unlocked'],
            files_touched: ['lock.ts'],
            edits_applied: [],
            decisions_and_constraints: [],
            do_not_repeat: [],
            open_next: ['Patch lock.ts'],
            must_keep_steps: ['S02'],
          },
        };
      } else {
        // Call 5: isTurnEnd=true updateStageProgress -> forced patch_work_state even if allowAdvisorEscalation=true!
        tc = {
          id: 'tc_end',
          name: 'patch_work_state',
          arguments: {
            mode: 'patch',
            stages: [
              {
                id: 'S1',
                title: 'Diagnosis',
                status: 'done',
                progress_pct: 100,
                steps: [{ id: 'S1.1', title: 'Read lock.ts', done: true }],
              },
              {
                id: 'S2',
                title: 'Implement Fix',
                status: 'done',
                progress_pct: 100,
                steps: [{ id: 'S2.1', title: 'Patch lock.ts', done: true }],
              },
            ],
          },
        };
      }

      const assistant = makeAssistant(tc, model);
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => assistant,
      } as never;
    };

    // Bootstrap
    await manager.bootstrapStagePlan({
      mainSessionId: 'sess-promote',
      config,
      originalPrompt: 'Fix concurrency bug in lock.ts',
      firstUserEntryId: 'u1',
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: streamFn as never },
    });
    expect(recordedToolChoices[0]).toEqual({ type: 'tool', name: 'patch_work_state' });

    // Routine progress with allowAdvisorEscalation=true chooses patch_work_state
    await manager.updateStageProgress({
      mainSessionId: 'sess-promote',
      config,
      originalPrompt: 'Fix concurrency bug in lock.ts',
      deltaText: '### S01 | tool=Read | err=false\nlock.ts contents',
      deltaStepRange: ['S01', 'S01'],
      snapshotMessageCount: 3,
      snapshotEntryId: 'e3',
      allowAdvisorEscalation: true,
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: streamFn as never },
    });
    expect(recordedToolChoices[1]).toEqual({ type: 'any' });
    expect(recordedUserPrompts[1]).toContain('promote_level');
    expect(manager.consumePendingAdvisorRequest('sess-promote')).toBeUndefined();

    // High-stakes stage_gate: recovers from disallowed fold_turn and emits promote_level!
    const promoted = await manager.updateStageProgress({
      mainSessionId: 'sess-promote',
      config,
      originalPrompt: 'Fix concurrency bug in lock.ts',
      deltaText: '### S02 | tool=Bash | err=true\nconcurrency race reproduced',
      deltaStepRange: ['S02', 'S02'],
      snapshotMessageCount: 5,
      snapshotEntryId: 'e5',
      allowAdvisorEscalation: true,
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: streamFn as never },
    });
    expect(recordedToolChoices[2]).toEqual({ type: 'any' });
    expect(recordedToolChoices[3]).toEqual({ type: 'any' });
    // Atomic stage + verified_facts + out_of_scope + stage_transition update!
    expect(promoted.state.subtasks.find((s) => s.id === 'S1')?.status).toBe('done');
    expect(promoted.state.subtasks.find((s) => s.id === 'S1')?.progressPct).toBe(100);
    expect(promoted.state.subtasks.find((s) => s.id === 'S2')?.status).toBe('in_progress');
    expect(promoted.state.outOfScope).toEqual(['Touch billing']);
    expect(promoted.state.stageGuidance).toBe('Confirm deadlock safety before editing lock.ts');
    expect(promoted.state.verifiedFacts).toContain('lock.ts:44 reads cursor unlocked');

    // Paired assistant(toolCall: promote_level) + toolResult persisted cleanly!
    const lastTwo = promoted.state.messages.slice(-2);
    expect((lastTwo[0] as AssistantMessage).content[0]).toMatchObject({
      type: 'toolCall',
      id: 'tc_promote',
      name: 'promote_level',
    });
    expect(lastTwo[1]).toMatchObject({
      role: 'toolResult',
      toolCallId: 'tc_promote',
      toolName: 'promote_level',
      isError: false,
    });

    // Rich structured pending request consumed once
    const consumed = manager.consumePendingAdvisorRequest('sess-promote');
    expect(consumed).toEqual({
      promotionKind: 'stage_gate',
      fromStage: 'S1 Diagnosis',
      toStage: 'S2 Implement Fix',
      hypothesisOrPlan: 'Move mutex lock before cursor read at lock.ts:44',
      verifiedFacts: ['lock.ts:44 reads cursor unlocked'],
      failedOrBlocked: ['Retry workaround flaked'],
      question: 'Could taking mutex before cursor read deadlock with flush()?',
    });
    expect(manager.consumePendingAdvisorRequest('sess-promote')).toBeUndefined();

    // Re-queue via clearPendingAdvisorRequest check
    (manager as unknown as {
      recordPendingAdvisorRequestFromPromoteLevel: (
        id: string,
        parsed: Record<string, unknown>,
        flushCount: number,
      ) => void;
    }).recordPendingAdvisorRequestFromPromoteLevel(
      'sess-promote',
      {
        promotion_kind: 'dead_end',
        from_stage: 'S2',
        hypothesis_or_plan: 'stuck',
        verified_facts: ['fact'],
        advisor_question: 'help?',
      },
      1,
    );
    manager.clearPendingAdvisorRequest('sess-promote');
    expect(manager.consumePendingAdvisorRequest('sess-promote')).toBeUndefined();

    // flushDelta keeps tool_choice={ type: 'tool', name: 'fold_turn' } and adds explicit header + escalation note
    await manager.flushDelta({
      mainSessionId: 'sess-promote',
      config,
      originalPrompt: 'Fix concurrency bug in lock.ts',
      turnIndex: 1,
      deltaText: '### S03 | tool=Read\nmore context',
      deltaStepRange: ['S03', 'S03'],
      snapshotMessageCount: 6,
      snapshotEntryId: 'e6',
      allowAdvisorEscalation: true,
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: streamFn as never },
    });
    expect(recordedToolChoices[4]).toEqual({ type: 'tool', name: 'fold_turn' });
    expect(recordedUserPrompts[4]).toContain(
      'REQUIRED TOOL: `fold_turn` (do NOT emit `patch_work_state` arguments)',
    );
    expect(recordedUserPrompts[4]).toContain('need_advisor: true');

    // isTurnEnd=true keeps forced patch_work_state even when allowAdvisorEscalation=true
    await manager.updateStageProgress({
      mainSessionId: 'sess-promote',
      config,
      originalPrompt: 'Fix concurrency bug in lock.ts',
      deltaText: '### S04 | tool=Bash\nall tests pass',
      deltaStepRange: ['S04', 'S04'],
      snapshotMessageCount: 8,
      snapshotEntryId: 'e8',
      isTurnEnd: true,
      allowAdvisorEscalation: true,
      llm: { model: fakeModel('MiniMax-M3.1-Flash'), streamFn: streamFn as never },
    });
    expect(recordedToolChoices[5]).toEqual({ type: 'tool', name: 'patch_work_state' });
  });

  it('rewrite-coordinator enables allowAdvisorEscalation=true ONLY for legacy thinker_gated while dual and tool ALWAYS force patch_work_state', async () => {
    const tempDir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: tempDir });
    const strategyRegistry = createSessionContextStrategyRegistry();
    strategyRegistry.set('sess-coord-tg', {
      contextMode: 'graph',
      stages: 'steer',
      advisorMode: 'thinker_gated',
    });
    strategyRegistry.set('sess-coord-dual', {
      contextMode: 'graph',
      stages: 'steer',
      advisorMode: 'dual',
    });
    strategyRegistry.set('sess-coord-tool', {
      contextMode: 'graph',
      stages: 'steer',
      advisorMode: 'tool',
    });

    const toolChoicesBySession = new Map<string, unknown[]>();
    const makeStreamFn = (sessionId: string) => {
      let call = 0;
      return (
        model: Model<Api>,
        _context: unknown,
        opts?: { onPayload?: (payload: unknown, model: Model<Api>) => unknown },
      ) => {
        call += 1;
        const patched = opts?.onPayload?.({ messages: [] }, model) as
          | { tool_choice?: unknown }
          | undefined;
        const list = toolChoicesBySession.get(sessionId) ?? [];
        list.push(patched?.tool_choice);
        toolChoicesBySession.set(sessionId, list);
        const assistant: AssistantMessage = {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: `tc_${sessionId}_${call}`,
              name: 'patch_work_state',
              arguments: {
                ...(sessionId === 'sess-coord-dual'
                  ? {
                      belief_ledger: {
                        hypotheses: [
                          {
                            id: 'H1',
                            statement: 'Root cause in auth retry path',
                            state: 'open',
                            basis: 'inferred',
                            evidence: [],
                          },
                        ],
                        leading: 'H1',
                      },
                    }
                  : {}),
                mode: 'patch',
                stages: [
                  {
                    id: 'S1',
                    title: 'Diagnose',
                    status: 'in_progress',
                    progress_pct: call === 1 ? 0 : 50,
                    steps: [{ id: 'S1.1', title: 'Read', done: call > 1 }],
                  },
                ],
              },
            },
          ],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 100,
            output: 30,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 130,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        };
        return {
          async *[Symbol.asyncIterator]() {},
          result: async () => assistant,
        } as never;
      };
    };

    const ext = createContextStructurerExtension({
      sessionManager: manager,
      getSessionStrategyOverride: (id) => strategyRegistry.get(id),
      env: {
        NCODE_CONTEXT_STRUCTURER_SYNC: '1',
        NCODE_CONTEXT_STRUCTURER_BOOTSTRAP: 'sync',
        NCODE_CONTEXT_STRUCTURER_STAGE_TOKENS: '500',
        NCODE_CONTEXT_STRUCTURER_TRIGGER_TOKENS: '999999',
      },
    });
    const handlers: Array<(input: PiBeforeLlmCallHookInput, ctx?: unknown) => Promise<unknown>> = [];
    ext.init({
      on: (event: string, fn: (input: PiBeforeLlmCallHookInput, ctx?: unknown) => Promise<unknown>) => {
        if (event === 'before_llm_call') handlers.push(fn);
      },
    } as never);
    const beforeLlm = handlers[0]!;

    const runSession = async (sessionId: string) => {
      const sf = makeStreamFn(sessionId);
      const u1 = { id: 'u1', role: 'user', content: 'Fix bug', timestamp: 1 } as unknown as AgentMessage;
      const a1 = {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'Read', arguments: {} }],
        timestamp: 2,
      } as unknown as AgentMessage;
      const t1 = {
        id: 't1',
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'Read',
        content: [{ type: 'text', text: 'x'.repeat(2_500) }],
        timestamp: 3,
      } as unknown as AgentMessage;
      // Call 1: bootstrap
      await beforeLlm({
        sessionId,
        turnId: 't1',
        phase: 'iteration',
        model: fakeModel(),
        systemPrompt: 'sys',
        tools: [],
        messages: [u1, a1, t1],
        canonicalMessages: [u1, a1, t1],
        streamFn: sf as never,
      } as unknown as PiBeforeLlmCallHookInput);
      // Call 2: stage update (>500 tok delta)
      const a2 = {
        id: 'a2',
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c2', name: 'Bash', arguments: {} }],
        timestamp: 4,
      } as unknown as AgentMessage;
      const t2 = {
        id: 't2',
        role: 'toolResult',
        toolCallId: 'c2',
        toolName: 'Bash',
        content: [{ type: 'text', text: 'y'.repeat(2_500) }],
        timestamp: 5,
      } as unknown as AgentMessage;
      await beforeLlm({
        sessionId,
        turnId: 't1',
        phase: 'iteration',
        model: fakeModel(),
        systemPrompt: 'sys',
        tools: [],
        messages: [u1, a1, t1, a2, t2],
        canonicalMessages: [u1, a1, t1, a2, t2],
        streamFn: sf as never,
      } as unknown as PiBeforeLlmCallHookInput);
    };

    await runSession('sess-coord-tg');
    await runSession('sess-coord-dual');
    await runSession('sess-coord-tool');

    // Legacy thinker_gated keeps `any` on Call 1; domain-native `dual` and `tool` ALWAYS force patch_work_state!
    expect(toolChoicesBySession.get('sess-coord-tg')).toEqual([
      { type: 'tool', name: 'patch_work_state' },
      { type: 'any' },
    ]);
    expect(toolChoicesBySession.get('sess-coord-dual')).toEqual([
      { type: 'tool', name: 'patch_work_state' },
      { type: 'tool', name: 'patch_work_state' },
    ]);
    expect(toolChoicesBySession.get('sess-coord-tool')).toEqual([
      { type: 'tool', name: 'patch_work_state' },
      { type: 'tool', name: 'patch_work_state' },
    ]);
  });

  it('extracts real user prompt as originalPrompt when leading user messages are <system-reminder>-only or carry PTC prefixes', async () => {
    const tempDir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: tempDir });
    const capturedUserPrompts: string[] = [];

    const streamFn = (
      model: Model<Api>,
      context: { messages: Array<{ role: string; content: unknown }> },
    ) => {
      const lastUser = [...context.messages].reverse().find((m) => m.role === 'user');
      capturedUserPrompts.push(typeof lastUser?.content === 'string' ? lastUser.content : '');
      const assistant: AssistantMessage = {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: `tc_orig_${capturedUserPrompts.length}`,
            name: 'patch_work_state',
            arguments: {
              mode: 'patch',
              stages: [
                {
                  id: 'S1',
                  title: 'Inspect',
                  status: 'in_progress',
                  progress_pct: 0,
                  steps: [{ id: 'S1.1', title: 'Read code', done: false }],
                },
              ],
            },
          },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 100,
          output: 30,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 130,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () => assistant,
      } as never;
    };

    const ext = createContextStructurerExtension({
      sessionManager: manager,
      env: {
        NCODE_CONTEXT_STRUCTURER: '1',
        NCODE_CONTEXT_STRUCTURER_SYNC: '1',
        NCODE_CONTEXT_STRUCTURER_BOOTSTRAP: 'sync',
        NCODE_CONTEXT_STRUCTURER_TRIGGER_TOKENS: '999999',
      },
    });
    let beforeLlm: PiBeforeLlmCallHook | undefined;
    ext.init({
      on: (event: string, fn: PiBeforeLlmCallHook) => {
        if (event === 'before_llm_call') beforeLlm = fn;
      },
    } as never);
    expect(beforeLlm).toBeDefined();

    // Case 1: Leading static <system-reminder>-only user message (no provenance) followed by
    // genuine user prompt with PTC prefix + canonicalTextRange provenance.
    const ptcPrefix =
      'PTC is enabled for this turn. Use run_code with await tools.<name>(args) for eligible ordinary tools.\n\n<system-reminder>Deferred tools</system-reminder>\n\n';
    const realPrompt = 'Refactor the token bucket limiter to support burst refills.';
    const combinedText = `${ptcPrefix}${realPrompt}`;
    const messagesWithProvenance: AgentMessage[] = [
      {
        id: 'u_static',
        role: 'user',
        content: '<system-reminder>Static environment and workspace metadata</system-reminder>',
        timestamp: 1,
      } as unknown as AgentMessage,
      {
        id: 'u_real',
        role: 'user',
        content: combinedText,
        canonicalTextRange: {
          startOffset: ptcPrefix.length,
          endOffset: combinedText.length,
        },
        timestamp: 2,
      } as unknown as AgentMessage,
      {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'Read', arguments: { path: 'limiter.ts' } }],
        timestamp: 3,
      } as unknown as AgentMessage,
      {
        id: 't1',
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'Read',
        content: [{ type: 'text', text: 'export class TokenBucket {}' }],
        timestamp: 4,
      } as unknown as AgentMessage,
    ];

    await beforeLlm!({
      sessionId: 'sess-orig-prov',
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'sys',
      tools: [],
      messages: messagesWithProvenance,
      canonicalMessages: messagesWithProvenance,
      streamFn: streamFn as never,
    } as unknown as PiBeforeLlmCallHookInput);

    expect(capturedUserPrompts[0]).toContain(`## Initial User Request\n\n${realPrompt}`);
    expect(capturedUserPrompts[0]).not.toContain('Static environment and workspace metadata');
    expect(capturedUserPrompts[0]).not.toContain('PTC is enabled for this turn');
    expect(capturedUserPrompts[0]).not.toContain('## Prior Un-ingested Activity');
    const persistedProv = await manager.load('sess-orig-prov');
    expect(persistedProv?.plannedUserMessageCount).toBe(1);
    expect(persistedProv?.lastPlannedUserEntryId).toBe('u_real');
    expect(persistedProv?.userPrompts).toEqual([realPrompt]);

    // Case 2: Leading <system-reminder>-only user message and plain real user prompt WITHOUT provenance fields.
    const realPrompt2 = 'Fix flaky retry jitter calculation in backoff.ts.';
    const messagesNoProvenance: AgentMessage[] = [
      {
        id: 'u_rem',
        role: 'user',
        content: '<system-reminder>Host runtime notice only</system-reminder>',
        timestamp: 10,
      } as unknown as AgentMessage,
      {
        id: 'u_task',
        role: 'user',
        content: realPrompt2,
        timestamp: 11,
      } as unknown as AgentMessage,
      {
        id: 'a2',
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c2', name: 'Read', arguments: { path: 'backoff.ts' } }],
        timestamp: 12,
      } as unknown as AgentMessage,
      {
        id: 't2',
        role: 'toolResult',
        toolCallId: 'c2',
        toolName: 'Read',
        content: [{ type: 'text', text: 'export function jitter() {}' }],
        timestamp: 13,
      } as unknown as AgentMessage,
    ];

    await beforeLlm!({
      sessionId: 'sess-orig-noprov',
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'sys',
      tools: [],
      messages: messagesNoProvenance,
      canonicalMessages: messagesNoProvenance,
      streamFn: streamFn as never,
    } as unknown as PiBeforeLlmCallHookInput);

    expect(capturedUserPrompts[1]).toContain(`## Initial User Request\n\n${realPrompt2}`);
    expect(capturedUserPrompts[1]).not.toContain('Host runtime notice only');
    const persistedNoProv = await manager.load('sess-orig-noprov');
    expect(persistedNoProv?.plannedUserMessageCount).toBe(1);
    expect(persistedNoProv?.userPrompts).toEqual([realPrompt2]);
  });

  it('maintains monotonic E<n> EvidenceStore across rewrites, verifies exact/token quotes, and builds bounded evidence packets with blind-spot error slots', () => {
    const manager = new ContextStructurerSessionManager({ stateDir: createTempDir() });
    const sessionId = 'sess-evidence-1';
    const userPrompt = 'Fix retry backoff overflow in src/retry.ts without breaking jitter.';

    const longFileLines = Array.from({ length: 120 }, (_, i) => {
      if (i === 59) return '  const delayMs = Math.min(baseMs * 2 ** attempt, MAX_RETRY_DELAY_MS);';
      return `// line ${i + 1} padding context for retry module`;
    }).join('\n');

    const round1: AgentMessage[] = [
      { id: 'u1', role: 'user', content: userPrompt, timestamp: 1 } as unknown as AgentMessage,
      {
        id: 'a1',
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-read-1', name: 'read', arguments: { file_path: 'src/retry.ts' } },
          { type: 'toolCall', id: 'tc-adv-skip', name: 'advisor', arguments: {} },
        ],
        timestamp: 2,
      } as unknown as AgentMessage,
      {
        id: 't1',
        role: 'toolResult',
        toolCallId: 'tc-read-1',
        toolName: 'read',
        content: [{ type: 'text', text: longFileLines }],
        isError: false,
        timestamp: 3,
      } as unknown as AgentMessage,
      {
        id: 't-adv',
        role: 'toolResult',
        toolCallId: 'tc-adv-skip',
        toolName: 'advisor',
        content: [{ type: 'text', text: 'VERDICT: proceed' }],
        isError: false,
        timestamp: 4,
      } as unknown as AgentMessage,
    ];

    manager.recordRawWorkerMessages(sessionId, round1);
    // Re-observing the same toolCallId deduplicates without advancing ordinal; advisor toolResult is ignored.
    manager.recordRawWorkerMessages(sessionId, round1);
    expect(manager.getMaxEvidenceOrdinal(sessionId)).toBe(1);
    expect(manager.getEvidenceIdForToolCall(sessionId, 'tc-read-1')).toBe('E1');
    expect(manager.getEvidenceIdForToolCall(sessionId, 'tc-adv-skip')).toBeUndefined();
    expect(manager.getEvidenceStore(sessionId)[0]).toMatchObject({
      id: 'E1',
      ordinal: 1,
      toolCallId: 'tc-read-1',
      toolName: 'read',
      pathHint: 'src/retry.ts',
      isError: false,
    });

    // Simulate replaceMessages dropping earlier round1 messages and introducing two new tool calls!
    const postRewriteMessages: AgentMessage[] = [
      { id: 'u1', role: 'user', content: userPrompt, timestamp: 1 } as unknown as AgentMessage,
      {
        id: 'a2',
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-test-err', name: 'bash', arguments: { command: 'pnpm test retry' } },
          { type: 'toolCall', id: 'tc-read-2', name: 'read', arguments: { path: 'src/config.ts' } },
        ],
        timestamp: 10,
      } as unknown as AgentMessage,
      {
        id: 't2',
        role: 'toolResult',
        toolCallId: 'tc-test-err',
        toolName: 'bash',
        content: [{ type: 'text', text: 'FAIL src/retry.test.ts: RangeError MAX_RETRY_DELAY_MS exceeded' }],
        isError: true,
        timestamp: 11,
      } as unknown as AgentMessage,
      {
        id: 't3',
        role: 'toolResult',
        toolCallId: 'tc-read-2',
        toolName: 'read',
        content: [{ type: 'text', text: 'export const MAX_RETRY_DELAY_MS = 30_000;' }],
        isError: false,
        timestamp: 12,
      } as unknown as AgentMessage,
    ];

    manager.recordRawWorkerMessages(sessionId, postRewriteMessages);
    expect(manager.getMaxEvidenceOrdinal(sessionId)).toBe(3);
    expect(manager.getEvidenceStore(sessionId).map((r) => [r.id, r.pathHint, r.isError])).toEqual([
      ['E1', 'src/retry.ts', false],
      ['E2', 'pnpm test retry', true],
      ['E3', 'src/config.ts', false],
    ]);

    // Quote verification: exact & tokens modes
    expect(
      manager.verifyEvidenceQuote(
        sessionId,
        'E1',
        'const   delayMs = Math.min(baseMs * 2 ** attempt, MAX_RETRY_DELAY_MS);',
        'exact',
      ),
    ).toMatchObject({ found: true, matched: true });
    expect(
      manager.verifyEvidenceQuote(
        sessionId,
        'E1',
        'delayMs Math.min baseMs attempt MAX_RETRY_DELAY_MS',
        'tokens',
      ),
    ).toMatchObject({ found: true, matched: true });
    expect(
      manager.verifyEvidenceQuote(
        sessionId,
        'E1',
        'completely fabricated nonexistent symbol foobarBazQux',
        'tokens',
      ),
    ).toMatchObject({ found: true, matched: false });
    expect(manager.verifyEvidenceQuote(sessionId, 'E99', 'anything', 'tokens')).toEqual({
      found: false,
      matched: false,
    });
    expect(manager.verifyEvidenceQuote(sessionId, 'E1', '   ', 'tokens')).toMatchObject({
      found: true,
      matched: false,
    });

    // Build evidence brief packet citing only E1; Blind-Spot Safety Slot MUST include uncited error E2 + latest uncited E3!
    const packet = manager.buildEvidenceBriefPacket(sessionId, {
      originalPrompt: userPrompt,
      artifactTitle: 'Thinker Triage Projection',
      artifactBody: 'Checking retry cap behavior.',
      citedRefs: [{ step: 'E1', quote: 'Math.min(baseMs * 2 ** attempt, MAX_RETRY_DELAY_MS)' }],
      sinceEvidenceOrdinal: 1,
      pendingToolCall: {
        toolName: 'edit',
        pathHint: 'src/retry.ts',
        argsText: '{"file_path":"src/retry.ts","old_string":"2 ** attempt","new_string":"2 ** Math.min(attempt, 10)"}',
      },
      question: 'Does clamping attempt prevent Infinity overflow?',
    });

    expect(packet.citedEvidenceIds).toEqual(['E1']);
    expect(packet.blindSpotEvidenceIds).toContain('E2');
    expect(packet.blindSpotEvidenceIds).toContain('E3');
    expect(packet.maxEvidenceOrdinal).toBe(3);
    expect(packet.estimatedTokens).toBeLessThanOrEqual(12_000);
    expect(packet.packetText).toContain(userPrompt);
    expect(packet.packetText).toContain('[E1]');
    expect(packet.packetText).toContain('Math.min(baseMs * 2 ** attempt, MAX_RETRY_DELAY_MS)');
    expect(packet.packetText).toContain('Blind-Spot Safety Slot');
    expect(packet.packetText).toContain('RangeError MAX_RETRY_DELAY_MS exceeded');
    expect(packet.packetText).toContain('Pending Repository Mutation');
  });

  it('invokes prepare_review and crystallize_plan as isolated 1-shot single-tool calls with fresh 1-message context (NO existing.messages and NO 5-tool list)', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });
    const sessionId = 'sess-forced-tools';
    const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
      NCODE_CONTEXT_MODE: 'graph',
      NCODE_STAGES: 'track',
    });

    // Seed prior bootstrap + fold_turn turns so existing.messages has 6 messages + turnBlocks + subtasks + verifiedFacts!
    const seedStream = (toolName: string, args: Record<string, unknown>) =>
      (model: Model<Api>) => {
        const assistant: AssistantMessage = {
          role: 'assistant',
          content: [{ type: 'toolCall', id: `seed_${toolName}`, name: toolName, arguments: args }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 100,
            output: 30,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 130,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        };
        return {
          async *[Symbol.asyncIterator]() {},
          result: async () => assistant,
        } as never;
      };

    await manager.bootstrapStagePlan({
      mainSessionId: sessionId,
      config,
      originalPrompt: 'Verify auth token TTL',
      userPrompts: ['Verify auth token TTL'],
      firstUserEntryId: 'u1',
      llm: {
        model: fakeModel(),
        streamFn: seedStream('patch_work_state', {
          mode: 'patch',
          stages: [
            {
              id: 'S1',
              title: 'Inspect auth TTL',
              status: 'in_progress',
              progress_pct: 50,
              steps: [{ id: 'S1.1', title: 'Read src/auth.ts', done: true }],
            },
          ],
          verified_facts: ['src/auth.ts defines TOKEN_TTL_SEC = 3600'],
        }) as never,
      },
    });
    await manager.flushDelta({
      mainSessionId: sessionId,
      config,
      originalPrompt: 'Verify auth token TTL',
      userPrompts: ['Verify auth token TTL'],
      turnIndex: 1,
      deltaText: '### [E1] tool=read\nexport const TOKEN_TTL_SEC = 3600;',
      deltaStepRange: ['E1', 'E1'],
      snapshotMessageCount: 3,
      snapshotEntryId: 't1',
      llm: {
        model: fakeModel(),
        streamFn: seedStream('fold_turn', {
          turn_index: 1,
          title: 'Read auth TTL',
          status: 'in_progress',
          goal: 'Verify auth token TTL',
          verified_facts: ['TOKEN_TTL_SEC = 3600 in src/auth.ts'],
          files_touched: ['src/auth.ts'],
          edits_applied: [],
          decisions_and_constraints: ['Must stay <= session max TTL'],
          do_not_repeat: [],
          open_next: ['Confirm TTL with reviewer'],
          must_keep_steps: ['E1'],
        }) as never,
      },
    });
    const beforeOneShot = await manager.load(sessionId);
    expect(beforeOneShot?.messages).toHaveLength(6);

    manager.recordRawWorkerMessages(sessionId, [
      { id: 'u1', role: 'user', content: 'Verify auth token TTL', timestamp: 1 } as unknown as AgentMessage,
      {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { file_path: 'src/auth.ts' } }],
        timestamp: 2,
      } as unknown as AgentMessage,
      {
        id: 't1',
        role: 'toolResult',
        toolCallId: 'tc1',
        toolName: 'read',
        content: [{ type: 'text', text: 'export const TOKEN_TTL_SEC = 3600;' }],
        timestamp: 3,
      } as unknown as AgentMessage,
    ]);

    const recorded: Array<{
      toolNames: string[];
      toolChoice: unknown;
      systemPrompt: string;
      nonSystemRoles: string[];
      firstUserText: string;
    }> = [];
    const makeForcedStream = (toolName: string, args: Record<string, unknown>) =>
      (
        model: Model<Api>,
        context: {
          systemPrompt?: string;
          tools?: Array<{ name: string }>;
          messages: Array<{ role?: string; content?: unknown; toolsAdded?: Array<{ name: string }> }>;
        },
        opts?: { onPayload?: (payload: unknown, model: Model<Api>) => unknown },
      ) => {
        const tools = context.tools ?? context.messages[0]?.toolsAdded ?? [];
        const patched = opts?.onPayload?.({ messages: [] }, model) as { tool_choice?: unknown } | undefined;
        const systemMsg = context.messages.find((m) => m.role === 'system');
        const resolvedSystemPrompt =
          context.systemPrompt ??
          (typeof systemMsg?.content === 'string' ? systemMsg.content : '');
        const nonSystemMessages = context.messages.filter((m) => m.role !== 'system');
        const firstUser = nonSystemMessages.find((m) => m.role === 'user');
        recorded.push({
          toolNames: tools.map((t) => t.name),
          toolChoice: patched?.tool_choice,
          systemPrompt: resolvedSystemPrompt,
          nonSystemRoles: nonSystemMessages.map((m) => String(m.role)),
          firstUserText: typeof firstUser?.content === 'string' ? firstUser.content : '',
        });
        const assistant: AssistantMessage = {
          role: 'assistant',
          content: [{ type: 'toolCall', id: `call_${recorded.length}`, name: toolName, arguments: args }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 150,
            output: 40,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 190,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        };
        return {
          async *[Symbol.asyncIterator]() {},
          result: async () => assistant,
        } as never;
      };

    const prepResult = await manager.prepareReviewProjection({
      mainSessionId: sessionId,
      config,
      workerDraftText: 'TOKEN_TTL_SEC is 3600 seconds.',
      llm: {
        model: fakeModel(),
        streamFn: makeForcedStream(UNIFIED_PREPARE_REVIEW_SPEC.toolName, {
          kind: 'answer_check',
          question: 'Confirm TOKEN_TTL_SEC value.',
          claims: [
            {
              statement: 'TOKEN_TTL_SEC is set to 3600',
              basis: 'observed',
              evidence: [{ step: 'E1', quote: 'export const TOKEN_TTL_SEC = 3600;' }],
            },
          ],
          gaps: [],
        }) as never,
      },
    });
    expect(prepResult.projection.kind).toBe('answer_check');
    expect(prepResult.projection.claims).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      toolNames: ['prepare_review'],
      toolChoice: { type: 'tool', name: 'prepare_review' },
      systemPrompt: UNIFIED_PREPARE_REVIEW_SYSTEM_PROMPT,
      nonSystemRoles: ['user'],
    });
    expect(recorded[0]?.systemPrompt).not.toBe(UNIFIED_COMPANION_SYSTEM_PROMPT);
    expect(recorded[0]?.firstUserText).toContain('## User Request');
    expect(recorded[0]?.firstUserText).toContain('Verify auth token TTL');
    expect(recorded[0]?.firstUserText).toContain('## Current Structured Working State');
    expect(recorded[0]?.firstUserText).toContain('Inspect auth TTL');
    expect(recorded[0]?.firstUserText).toContain('## Recorded Primary Evidence ([E1..E1])');
    expect(recorded[0]?.firstUserText).toContain('## Worker Draft / Question');

    const planResult = await manager.crystallizeCommitPlan({
      mainSessionId: sessionId,
      config,
      pendingToolCall: {
        toolName: 'edit',
        pathHint: 'src/auth.ts',
        argsText: '{"file_path":"src/auth.ts","old_string":"3600","new_string":"7200"}',
      },
      llm: {
        model: fakeModel(),
        streamFn: makeForcedStream(UNIFIED_CRYSTALLIZE_PLAN_SPEC.toolName, {
          root_cause: 'TTL too short for batch jobs',
          affected_symbols: ['TOKEN_TTL_SEC'],
          proposed_changes: ['Increase TOKEN_TTL_SEC from 3600 to 7200'],
          invariants: ['Must stay <= session max TTL'],
          evidence: [{ step: 'E1', quote: 'TOKEN_TTL_SEC = 3600' }],
          unverified: ['Session max TTL constant not yet checked'],
          question: 'Is 7200 safe against refresh window?',
        }) as never,
      },
    });
    expect(planResult.plan.affected_symbols).toEqual(['TOKEN_TTL_SEC']);
    expect(planResult.plan.unverified).toEqual(['Session max TTL constant not yet checked']);
    expect(recorded[1]).toMatchObject({
      toolNames: ['crystallize_plan'],
      toolChoice: { type: 'tool', name: 'crystallize_plan' },
      systemPrompt: UNIFIED_CRYSTALLIZE_PLAN_SYSTEM_PROMPT,
      nonSystemRoles: ['user'],
    });
    expect(recorded[1]?.systemPrompt).not.toBe(UNIFIED_COMPANION_SYSTEM_PROMPT);
    expect(recorded[1]?.firstUserText).toContain('## User Request');
    expect(recorded[1]?.firstUserText).toContain('## Current Structured Working State');
    expect(recorded[1]?.firstUserText).toContain('## Recorded Primary Evidence ([E1..E1])');
    expect(recorded[1]?.firstUserText).toContain('## Pending Repository Mutation');

    // Persisted companion session history MUST stay untouched (6 messages) after read-only 1-shot calls!
    const afterOneShot = await manager.load(sessionId);
    expect(afterOneShot?.messages).toHaveLength(6);
  });

  it('tracks belief_ledger across passes, echoes prior ledger verbatim, detects leading->refuted prune and unverified commit transitions, and honors shadow mode', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });
    const sessionId = 'sess-belief-ledger';

    // Schema validation requires belief_ledger ONLY when requireBeliefLedger is true
    const basePatch = {
      mode: 'patch',
      stages: [{ id: 'S1', title: 'Investigate', status: 'in_progress', progress_pct: 20, steps: [{ id: 'S1.1', title: 'Check logs', done: false }] }],
    };
    expect(validateAndNormalizeStructurerPayload(UNIFIED_PATCH_WORK_STATE_SPEC.toolName, basePatch).ok).toBe(true);
    expect(
      validateAndNormalizeStructurerPayload(UNIFIED_PATCH_WORK_STATE_SPEC.toolName, basePatch, {
        requireBeliefLedger: true,
      }).ok,
    ).toBe(false);

    manager.recordRawWorkerMessages(sessionId, [
      { id: 'u1', role: 'user', content: 'Fix race condition in queue.ts', timestamp: 1 } as unknown as AgentMessage,
      {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc-q1', name: 'read', arguments: { file_path: 'src/queue.ts' } }],
        timestamp: 2,
      } as unknown as AgentMessage,
      {
        id: 't1',
        role: 'toolResult',
        toolCallId: 'tc-q1',
        toolName: 'read',
        content: [{ type: 'text', text: 'mutex.acquire(); // lock already held here' }],
        timestamp: 3,
      } as unknown as AgentMessage,
    ]);

    const seenUserDeltas: string[] = [];
    const makeLedgerStream = (ledger: BeliefLedger) =>
      (model: Model<Api>, context: { messages: Array<{ role: string; content: unknown }> }) => {
        const lastUser = [...context.messages].reverse().find((m) => m.role === 'user');
        seenUserDeltas.push(typeof lastUser?.content === 'string' ? lastUser.content : '');
        const assistant: AssistantMessage = {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: `tc_bl_${seenUserDeltas.length}`,
              name: 'patch_work_state',
              arguments: {
                belief_ledger: ledger,
                ...basePatch,
              },
            },
          ],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 120,
            output: 35,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 155,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        };
        return {
          async *[Symbol.asyncIterator]() {},
          result: async () => assistant,
        } as never;
      };

    const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', { NCODE_STAGES: 'track' });
    const initialLedger: BeliefLedger = {
      hypotheses: [
        {
          id: 'H1',
          statement: 'Missing mutex lock around dequeue',
          state: 'open',
          basis: 'inferred',
          evidence: [],
        },
        {
          id: 'H2',
          statement: 'Stale cursor index on wrap-around',
          state: 'open',
          basis: 'inferred',
          evidence: [],
        },
      ],
      leading: 'H1',
    };

    const boot = await manager.bootstrapStagePlan({
      mainSessionId: sessionId,
      config,
      originalPrompt: 'Fix race condition in queue.ts',
      userPrompts: ['Fix race condition in queue.ts'],
      firstUserEntryId: 'u1',
      userMessageCount: 1,
      requireBeliefLedger: true,
      enableLedgerCommitTrigger: true,
      llm: { model: fakeModel(), streamFn: makeLedgerStream(initialLedger) as never },
    });
    expect(extractBeliefLedger({ belief_ledger: boot.state.beliefLedger })).toEqual(initialLedger);
    expect(manager.peekPendingAdvisorRequest(sessionId)).toBeUndefined();

    // Pass 2: H1 (prior leading) is REFUTED with primary evidence E1 and no supported hypothesis -> Prune transition!
    const refutedLedger: BeliefLedger = {
      hypotheses: [
        {
          id: 'H1',
          statement: 'Missing mutex lock around dequeue',
          state: 'refuted',
          basis: 'observed',
          evidence: [{ step: 'E1', quote: 'mutex.acquire(); // lock already held here' }],
        },
        {
          id: 'H2',
          statement: 'Stale cursor index on wrap-around',
          state: 'open',
          basis: 'inferred',
          evidence: [],
        },
      ],
      leading: 'H2',
    };

    await manager.updateStageProgress({
      mainSessionId: sessionId,
      config,
      originalPrompt: 'Fix race condition in queue.ts',
      deltaText: '### [E1] tool=read\nmutex.acquire(); // lock already held here',
      deltaStepRange: ['E1', 'E1'],
      snapshotMessageCount: 3,
      snapshotEntryId: 't1',
      requireBeliefLedger: true,
      enableLedgerCommitTrigger: true,
      llm: { model: fakeModel(), streamFn: makeLedgerStream(refutedLedger) as never },
    });

    // Prior belief ledger MUST be echoed verbatim in the Thinker delta prompt!
    expect(seenUserDeltas[1]).toContain('Prior Belief Ledger');
    expect(seenUserDeltas[1]).toContain('Missing mutex lock around dequeue');

    // Peek does NOT consume; consume returns it once!
    const peeked = manager.peekPendingAdvisorRequest(sessionId);
    expect(peeked).toMatchObject({
      triggerKind: 'belief_prune',
      priorLeadingId: 'H1',
      beliefLedger: { leading: 'H2' },
      evidenceRefs: [{ step: 'E1', quote: 'mutex.acquire(); // lock already held here' }],
    });
    expect(manager.peekPendingAdvisorRequest(sessionId)).toEqual(peeked);
    expect(manager.consumePendingAdvisorRequest(sessionId)).toEqual(peeked);
    expect(manager.peekPendingAdvisorRequest(sessionId)).toBeUndefined();

    // Pass 3: Shadow mode suppresses queueing on unverified commit!
    const prevShadow = process.env.NCODE_ADVISOR_LEDGER_SHADOW;
    process.env.NCODE_ADVISOR_LEDGER_SHADOW = '1';
    try {
      const committedInferredLedger: BeliefLedger = {
        hypotheses: [
          refutedLedger.hypotheses[0]!,
          {
            id: 'H2',
            statement: 'Stale cursor index on wrap-around',
            state: 'committed',
            basis: 'inferred',
            evidence: [],
          },
        ],
        leading: 'H2',
      };
      await manager.updateStageProgress({
        mainSessionId: sessionId,
        config,
        originalPrompt: 'Fix race condition in queue.ts',
        deltaText: '### [E1] committing H2 without verification',
        deltaStepRange: ['E1', 'E1'],
        snapshotMessageCount: 4,
        snapshotEntryId: 't2',
        requireBeliefLedger: true,
        enableLedgerCommitTrigger: true,
        llm: { model: fakeModel(), streamFn: makeLedgerStream(committedInferredLedger) as never },
      });
      expect(manager.peekPendingAdvisorRequest(sessionId)).toBeUndefined();
    } finally {
      if (prevShadow === undefined) delete process.env.NCODE_ADVISOR_LEDGER_SHADOW;
      else process.env.NCODE_ADVISOR_LEDGER_SHADOW = prevShadow;
    }

    // Pass 4: Non-shadow commit transition queues belief_commit when enableLedgerCommitTrigger=true!
    const committedH3Ledger: BeliefLedger = {
      hypotheses: [
        refutedLedger.hypotheses[0]!,
        {
          id: 'H3',
          statement: 'Unchecked ring buffer wrap',
          state: 'committed',
          basis: 'inferred',
          evidence: [],
        },
      ],
      leading: 'H3',
    };
    await manager.updateStageProgress({
      mainSessionId: sessionId,
      config,
      originalPrompt: 'Fix race condition in queue.ts',
      deltaText: '### [E1] committing H3 without verification',
      deltaStepRange: ['E1', 'E1'],
      snapshotMessageCount: 5,
      snapshotEntryId: 't3',
      requireBeliefLedger: true,
      enableLedgerCommitTrigger: true,
      llm: { model: fakeModel(), streamFn: makeLedgerStream(committedH3Ledger) as never },
    });
    expect(manager.consumePendingAdvisorRequest(sessionId)).toMatchObject({
      triggerKind: 'belief_commit',
      beliefLedger: { leading: 'H3' },
    });
  });

  it('defaults stages to track in resolveContextStructurerConfig when advisorMode is belief_ledger', () => {
    const resolved = resolveContextStructurerConfig(
      'MiniMax-M3.1-Flash',
      {},
      undefined,
      { advisorMode: 'belief_ledger' },
    );
    expect(resolved.stages).toBe('track');
    expect(resolved.enabled).toBe(true);
  });

  it('uses clean 2-tool F3 without belief_ledger when inactive, adds belief_ledger only when active, supports NCODE_ADVISOR_DUAL_LEDGER=0 in dual, and adds promote_level only in thinker_gated', async () => {
    // 1. Base specs exclude belief_ledger; ledger specs include required belief_ledger
    const basePatchProps = Object.keys(
      (UNIFIED_PATCH_WORK_STATE_SPEC.parameters as { properties?: Record<string, unknown> }).properties ?? {},
    );
    const baseFoldProps = Object.keys(
      (UNIFIED_FOLD_TURN_SPEC.parameters as { properties?: Record<string, unknown> }).properties ?? {},
    );
    const ledgerPatchProps = Object.keys(
      (UNIFIED_PATCH_WORK_STATE_LEDGER_SPEC.parameters as { properties?: Record<string, unknown> }).properties ?? {},
    );
    const ledgerFoldProps = Object.keys(
      (UNIFIED_FOLD_TURN_LEDGER_SPEC.parameters as { properties?: Record<string, unknown> }).properties ?? {},
    );
    expect(basePatchProps).not.toContain('belief_ledger');
    expect(baseFoldProps).not.toContain('belief_ledger');
    expect(ledgerPatchProps).toContain('belief_ledger');
    expect(ledgerFoldProps).toContain('belief_ledger');
    expect(UNIFIED_COMPANION_SYSTEM_PROMPT).not.toContain('belief_ledger');
    expect(UNIFIED_COMPANION_SYSTEM_PROMPT).not.toContain('promote_level');
    expect(buildUnifiedCompanionSystemPrompt({ includeBeliefLedger: true })).toContain(
      'NEVER inside `belief_ledger`',
    );

    // 2. Verify rewrite-coordinator wiring across dual (lean NCODE_ADVISOR_DUAL_LEDGER=0), dual (full), and thinker_gated
    const runCoordinatorCheck = async (params: {
      readonly sessionId: string;
      readonly advisorMode: 'triage' | 'commit_gate' | 'dual' | 'belief_ledger' | 'thinker_gated';
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly includeLedgerInResponse: boolean;
    }) => {
      const dir = createTempDir();
      const manager = new ContextStructurerSessionManager({ stateDir: dir });
      const strategyRegistry = createSessionContextStrategyRegistry();
      strategyRegistry.set(params.sessionId, {
        contextMode: 'graph',
        stages: 'track',
        advisorMode: params.advisorMode,
      });

      const observedTools: Array<{
        names: string[];
        hasBeliefLedger: boolean;
        systemPrompt: string;
      }> = [];

      const ext = createContextStructurerExtension({
        sessionManager: manager,
        env: {
          NCODE_CONTEXT_MODE: 'graph',
          NCODE_STAGES: 'track',
          NCODE_CONTEXT_STRUCTURER_SYNC: '1',
          NCODE_CONTEXT_STRUCTURER_BOOTSTRAP: 'sync',
          ...params.env,
        },
        getSessionStrategyOverride: (id) => strategyRegistry.get(id),
      });

      let beforeLlmHook: PiBeforeLlmCallHook | undefined;
      await ext.init({
        on: (event: string, fn: unknown) => {
          if (event === 'before_llm_call') {
            beforeLlmHook = fn as PiBeforeLlmCallHook;
          }
        },
      } as never);

      const streamFn = (
        model: Model<Api>,
        context: {
          systemPrompt?: string;
          tools?: Array<{ name: string; parameters?: { properties?: Record<string, unknown> } }>;
          messages: Array<{
            role?: string;
            content?: unknown;
            toolsAdded?: Array<{ name: string; parameters?: { properties?: Record<string, unknown> } }>;
          }>;
        },
      ) => {
        const tools = context.tools ?? context.messages[0]?.toolsAdded ?? [];
        const systemMsg = context.messages.find((m) => m.role === 'system');
        const resolvedSystemPrompt =
          context.systemPrompt ??
          (typeof systemMsg?.content === 'string' ? systemMsg.content : '');
        const hasBeliefLedger = tools.some((t) =>
          Boolean(t.parameters?.properties && 'belief_ledger' in t.parameters.properties),
        );
        observedTools.push({
          names: tools.map((t) => t.name),
          hasBeliefLedger,
          systemPrompt: resolvedSystemPrompt,
        });
        const assistant: AssistantMessage = {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: `tc_${params.sessionId}`,
              name: 'patch_work_state',
              arguments: {
                mode: 'patch',
                stages: [
                  {
                    id: 'S1',
                    title: 'Inspect',
                    status: 'in_progress',
                    progress_pct: 0,
                    steps: [{ id: 'S1.1', title: 'Read code', done: false }],
                  },
                ],
                ...(params.includeLedgerInResponse
                  ? {
                      belief_ledger: {
                        hypotheses: [
                          {
                            id: 'H1',
                            statement: 'Config mismatch',
                            state: 'open',
                            basis: 'inferred',
                            evidence: [],
                          },
                        ],
                        leading: 'H1',
                      },
                    }
                  : {}),
              },
            },
          ],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 80,
            output: 25,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 105,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        };
        return {
          async *[Symbol.asyncIterator]() {},
          result: async () => assistant,
        } as never;
      };

      const u1 = { id: 'u1', role: 'user', content: 'Fix retry loop in client.ts', timestamp: 1 } as unknown as AgentMessage;
      const a1 = {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { file_path: 'src/client.ts' } }],
        timestamp: 2,
      } as unknown as AgentMessage;
      const t1 = {
        id: 't1',
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read',
        content: [{ type: 'text', text: 'export const MAX_RETRIES = 3;' }],
        timestamp: 3,
      } as unknown as AgentMessage;

      await beforeLlmHook!(
        {
          sessionId: params.sessionId,
          turnId: 'turn-1',
          phase: 'iteration',
          model: fakeModel('MiniMax-M3.1-Flash'),
          systemPrompt: 'sys',
          tools: [],
          streamFn: streamFn as never,
          canonicalMessages: [u1, a1, t1],
          messages: [u1, a1, t1],
        } as unknown as PiBeforeLlmCallHookInput,
        {
          sessionId: params.sessionId,
          turnId: 'turn-1',
          agentConfig: { advisor: { mode: params.advisorMode } },
        } as never,
      );
      return observedTools[0]!;
    };

    // Dual with NCODE_ADVISOR_DUAL_LEDGER=0 -> lean pure 2-tool F3 WITHOUT belief_ledger!
    const dualLean = await runCoordinatorCheck({
      sessionId: 'sess-dual-lean',
      advisorMode: 'dual',
      env: { NCODE_ADVISOR_DUAL_LEDGER: '0' },
      includeLedgerInResponse: false,
    });
    expect(dualLean.names).toEqual(['patch_work_state', 'fold_turn']);
    expect(dualLean.hasBeliefLedger).toBe(false);
    expect(dualLean.systemPrompt).toBe(UNIFIED_COMPANION_SYSTEM_PROMPT);

    // Dual default (NCODE_ADVISOR_DUAL_LEDGER unset) -> 2-tool F3 WITH belief_ledger!
    const dualFull = await runCoordinatorCheck({
      sessionId: 'sess-dual-full',
      advisorMode: 'dual',
      env: { NCODE_ADVISOR_DUAL_LEDGER: undefined },
      includeLedgerInResponse: true,
    });
    expect(dualFull.names).toEqual(['patch_work_state', 'fold_turn']);
    expect(dualFull.hasBeliefLedger).toBe(true);
    expect(dualFull.systemPrompt).toContain('NEVER inside `belief_ledger`');

    // commit_gate -> pure 2-tool F3 WITHOUT belief_ledger!
    const commitGate = await runCoordinatorCheck({
      sessionId: 'sess-commit-gate-f3',
      advisorMode: 'commit_gate',
      env: {},
      includeLedgerInResponse: false,
    });
    expect(commitGate.names).toEqual(['patch_work_state', 'fold_turn']);
    expect(commitGate.hasBeliefLedger).toBe(false);

    // legacy thinker_gated -> 3 tools WITH promote_level, WITHOUT belief_ledger!
    const thinkerGated = await runCoordinatorCheck({
      sessionId: 'sess-thinker-gated-f3',
      advisorMode: 'thinker_gated',
      env: {},
      includeLedgerInResponse: false,
    });
    expect(thinkerGated.names).toEqual(['patch_work_state', 'fold_turn', 'promote_level']);
    expect(thinkerGated.hasBeliefLedger).toBe(false);
    expect(thinkerGated.systemPrompt).toContain('promote_level');
  });

  it('EvidenceStore prepends compact [mutation args: ...] snippet to EvidenceRecord.text for edit/write tools (and omits it for read tools)', () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });
    const sessionId = 'sess-mutation-evidence';

    manager.observeRawWorkerMessages(sessionId, [
      { id: 'u1', role: 'user', content: 'Fix approval check', timestamp: 1 } as unknown as AgentMessage,
      {
        id: 'a1',
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'tc-edit-1',
            name: 'edit',
            arguments: {
              file_path: 'src/agents/util/_approvals.py',
              old_string: 'def is_approved(ctx):\n    return False',
              new_string: 'def is_approved(ctx):\n    return bool(ctx.allow_all)',
            },
          },
          {
            type: 'toolCall',
            id: 'tc-write-1',
            name: 'write',
            arguments: {
              file_path: 'src/agents/util/_new_helper.py',
              content: 'def helper():\n    return 42\n',
            },
          },
          {
            type: 'toolCall',
            id: 'tc-read-1',
            name: 'read',
            arguments: { file_path: 'src/agents/util/_approvals.py' },
          },
        ],
        timestamp: 2,
      } as unknown as AgentMessage,
      {
        id: 't1',
        role: 'toolResult',
        toolCallId: 'tc-edit-1',
        toolName: 'edit',
        content: [{ type: 'text', text: 'Successfully edited src/agents/util/_approvals.py' }],
        timestamp: 3,
      } as unknown as AgentMessage,
      {
        id: 't2',
        role: 'toolResult',
        toolCallId: 'tc-write-1',
        toolName: 'write',
        content: [{ type: 'text', text: 'Wrote 28 bytes to src/agents/util/_new_helper.py' }],
        timestamp: 4,
      } as unknown as AgentMessage,
      {
        id: 't3',
        role: 'toolResult',
        toolCallId: 'tc-read-1',
        toolName: 'read',
        content: [{ type: 'text', text: 'def is_approved(ctx):\n    return bool(ctx.allow_all)' }],
        timestamp: 5,
      } as unknown as AgentMessage,
    ]);

    const records = manager.getEvidenceStore(sessionId);
    expect(records).toHaveLength(3);

    // E1 (edit): prepends [mutation args: ...] showing path + old/new diff BEFORE tool result text!
    expect(records[0]?.text.startsWith('[mutation args: ')).toBe(true);
    expect(records[0]?.text).toContain('path=src/agents/util/_approvals.py');
    expect(records[0]?.text).toContain('return bool(ctx.allow_all)');
    expect(records[0]?.text).toContain('Successfully edited src/agents/util/_approvals.py');
    expect(
      manager.verifyEvidenceQuote(sessionId, 'E1', 'return bool(ctx.allow_all)', 'exact').matched,
    ).toBe(true);

    // E2 (write): prepends [mutation args: ...] showing path + written content BEFORE tool result text!
    expect(records[1]?.text.startsWith('[mutation args: ')).toBe(true);
    expect(records[1]?.text).toContain('path=src/agents/util/_new_helper.py');
    expect(records[1]?.text).toContain('return 42');
    expect(records[1]?.text).toContain('Wrote 28 bytes');

    // E3 (read): non-mutation tool MUST NOT have [mutation args: ...] prefix!
    expect(records[2]?.text.startsWith('[mutation args:')).toBe(false);

    // Oversized edit args are cleanly capped around 1,800 chars while preserving the new content!
    const hugeOld = 'x = 1\n'.repeat(600);
    const hugeNew = 'y = 2\n'.repeat(50) + 'SENTINEL_NEW_END = True\n';
    manager.observeRawWorkerMessages(sessionId, [
      {
        id: 'a2',
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'tc-edit-huge',
            name: 'edit_file',
            arguments: {
              file_path: 'src/big.py',
              old_string: hugeOld,
              new_string: hugeNew,
            },
          },
        ],
        timestamp: 6,
      } as unknown as AgentMessage,
      {
        id: 't4',
        role: 'toolResult',
        toolCallId: 'tc-edit-huge',
        toolName: 'edit_file',
        content: [{ type: 'text', text: 'OK' }],
        timestamp: 7,
      } as unknown as AgentMessage,
    ]);
    const e4 = manager.getEvidenceStore(sessionId)[3]!;
    expect(e4.text.startsWith('[mutation args: ')).toBe(true);
    expect(e4.text.length).toBeLessThanOrEqual(1_820);
    expect(e4.text).toContain('path=src/big.py');
    expect(e4.text).toContain('SENTINEL_NEW_END = True');
  });

  it('emits [advisor-lab] JSON lines directly to process.stderr.write when NCODE_ADVISOR_LAB_LOG=1', async () => {
    const dir = createTempDir();
    const manager = new ContextStructurerSessionManager({ stateDir: dir });
    const sessionId = 'sess-lab-stderr';
    const prevLab = process.env.NCODE_ADVISOR_LAB_LOG;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      process.env.NCODE_ADVISOR_LAB_LOG = '1';
      const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', { NCODE_STAGES: 'track' });
      const makeStream = (toolName: string, args: Record<string, unknown>) =>
        (model: Model<Api>) => ({
          async *[Symbol.asyncIterator]() {},
          result: async (): Promise<AssistantMessage> => ({
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'tc_lab', name: toolName, arguments: args }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 50,
              output: 20,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 70,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'toolUse',
            timestamp: Date.now(),
          }),
        });

      await manager.prepareReviewProjection({
        mainSessionId: sessionId,
        config,
        workerDraftText: 'Checking config',
        llm: {
          model: fakeModel(),
          streamFn: makeStream('prepare_review', {
            kind: 'answer_check',
            question: 'Confirm value',
            claims: [],
            gaps: ['No evidence yet'],
          }) as never,
        },
      });

      const written = stderrSpy.mock.calls.map((c) => String(c[0]));
      const labLine = written.find((line) => line.startsWith('[advisor-lab] '));
      expect(labLine).toBeDefined();
      expect(labLine?.endsWith('\n')).toBe(true);
      const parsed = JSON.parse(labLine!.slice('[advisor-lab] '.length).trim()) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        event: 'prepare_review_completed',
        session_id: sessionId,
        kind: 'answer_check',
      });
    } finally {
      stderrSpy.mockRestore();
      if (prevLab === undefined) delete process.env.NCODE_ADVISOR_LAB_LOG;
      else process.env.NCODE_ADVISOR_LAB_LOG = prevLab;
    }
  });
});
