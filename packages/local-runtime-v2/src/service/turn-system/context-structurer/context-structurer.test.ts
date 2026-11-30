import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai/compat';
import type { PiBeforeLlmCallHook, PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';

import {
  ContextStructurerSessionManager,
  createContextStructurerExtension,
  extractMustKeepSteps,
  extractSubtasksFromStructuredOutput,
  resolveContextStructurerConfig,
  type ContextRewriteTelemetryEvent,
} from './index.js';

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
  const calls: Array<{ messageCount: number; systemPrompt: string }> = [];

  const streamFn = (_model: Model<Api>, context: { systemPrompt?: string; messages: unknown[] }) => {
    calls.push({ messageCount: context.messages.length, systemPrompt: context.systemPrompt ?? '' });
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
  it('enables by default for MiniMax-M3.1-Flash with nested_graph topology and stays opt-in for other models', () => {
    const flash = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {});
    expect(flash.enabled).toBe(true);
    expect(flash.mode).toBe('living');
    expect(flash.topology).toBe('nested_graph');
    expect(flash.retention).toBe('r2');
    expect(flash.sync).toBe(false);
    expect(flash.helperEffort).toBe('medium');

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
            subtasks: [
              { id: 'S1', title: 'Read client.ts', status: 'done' },
              { id: 'S2', title: 'Update backoff', status: 'in_progress' },
            ],
          },
        ],
      }),
    ).toEqual([
      { id: 'E1', title: 'Auth retry fix', status: 'in_progress' },
      { id: 'S1', title: 'Read client.ts', status: 'done', parentId: 'E1' },
      { id: 'S2', title: 'Update backoff', status: 'in_progress', parentId: 'E1' },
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
        toolName: 'emit_file_map',
        args: {
          goal: 'Fix auth retry',
          files: [{ path: 'src/auth.ts', status: 'read', facts: ['L42 checks 401'] }],
          subtasks: [{ id: 'T1', title: 'Read auth.ts', status: 'done' }],
          must_keep_steps: ['S01'],
        },
        inputTokens: 12_000,
        outputTokens: 1_200,
      },
      {
        toolName: 'emit_file_map',
        args: {
          goal: 'Fix auth retry',
          files: [{ path: 'src/auth.ts', status: 'edited', facts: ['Added retry cap'] }],
          subtasks: [
            { id: 'T1', title: 'Read auth.ts', status: 'done' },
            { id: 'T2', title: 'Edit auth.ts', status: 'done' },
          ],
          must_keep_steps: ['S02'],
        },
        // Trigger self-rollover (> 50% of 100k window)
        inputTokens: 56_000,
        outputTokens: 1_500,
      },
    ]);

    const config = {
      ...resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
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
      { toolName: 'emit_file_map', args: { goal: 'g', modules_and_files: [], verification_and_remaining_queue: [{ step: 'step1', status: 'done' }] } },
      { toolName: 'emit_file_map', args: { goal: 'g', modules_and_files: [], verification_and_remaining_queue: [{ step: 'step2', status: 'done' }] } },
      { toolName: 'emit_file_map', args: { goal: 'g', modules_and_files: [], verification_and_remaining_queue: [{ step: 'summ12', status: 'done' }] } },
      { toolName: 'emit_file_map', args: { goal: 'g', modules_and_files: [], verification_and_remaining_queue: [{ step: 'step3', status: 'in_progress' }] } },
      { toolName: 'emit_file_map', args: { goal: 'g', modules_and_files: [], verification_and_remaining_queue: [{ step: 'step4', status: 'in_progress' }] } },
      { toolName: 'emit_file_map', args: { goal: 'g', modules_and_files: [], verification_and_remaining_queue: [{ step: 'summ14', status: 'done' }] } },
      { toolName: 'emit_file_map', args: { goal: 'g', modules_and_files: [], verification_and_remaining_queue: [{ step: 'step5', status: 'todo' }] } },
    ]);
    const config = resolveContextStructurerConfig('MiniMax-M3.1-Flash', {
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
        toolName: 'emit_nested_graph',
        args: {
          goal: 'Fix auth retry',
          epics: [
            {
              id: 'E1',
              title: 'Auth retry fix',
              status: 'in_progress',
              subtasks: [{ id: 'S1', title: 'Run pytest', status: 'todo' }],
            },
          ],
          must_keep_steps: ['S02'],
        },
      },
    ]);

    const ext = createContextStructurerExtension({
      sessionManager: manager,
      onRewriteCommitted: (ev) => committed.push(ev),
      env: {
        NCODE_CONTEXT_STRUCTURER: '1',
        NCODE_CONTEXT_STRUCTURER_TRIGGER_TOKENS: '2000',
        NCODE_CONTEXT_STRUCTURER_FLUSH_TOKENS: '2000',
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
    // Telemetry emitted with subtasks
    expect(committed).toHaveLength(1);
    expect(committed[0]?.payload.subtasks).toHaveLength(2);
    expect(committed[0]?.payload.topology).toBe('nested_graph');
  });
});
