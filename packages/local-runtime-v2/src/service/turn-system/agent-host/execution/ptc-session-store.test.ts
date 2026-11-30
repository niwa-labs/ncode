import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Type } from '@sinclair/typebox';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import { resolveAgentCapabilities } from '@mavis/config';

import { SandboxSessionTempManager } from '../../../sandbox/invocation-context.js';
import { PtcSessionStore } from './ptc-session-store.js';
import { buildLocalTurnToolCatalog, PTC_MCP_INVOKE_REFUSAL_MESSAGE } from '../assembly/local-turn-tool-catalog.js';
import { createCompactionContinuationReminderHook } from '../../execution/reminder/compaction-continuation-reminder.js';
import { projectTodoHistory } from '../../compaction/algorithm/todo-cadence.js';
import { createTodoCadenceReminderHook } from '../../execution/reminder/todo-cadence-reminder.js';
import { TODO_CADENCE_INTERVAL } from '../../compaction/compat.js';
import { ContextUsageAnchorState } from '../../compaction/execution/usage-anchor.js';
import { BuiltinAgentCatalog } from '../../../agent/builtin/catalog.js';

const tempDirs: string[] = [];
const storesToClose: PtcSessionStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (storesToClose.length > 0) {
    await storesToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeStore(options?: {
  readLiveTurnIds?: (sessionId: string) => Promise<ReadonlySet<string>>;
}): { store: PtcSessionStore; tempManager: SandboxSessionTempManager } {
  const root = makeTempDir('ptc-store-');
  const tempManager = new SandboxSessionTempManager({ totalRoot: root });
  const store = new PtcSessionStore({
    tempManager,
    ...(options?.readLiveTurnIds ? { readLiveTurnIds: options.readLiveTurnIds } : {}),
  });
  storesToClose.push(store);
  return { store, tempManager };
}

function makeTool(name: string, execute?: RuntimeTool['impl']['execute']): RuntimeTool {
  return {
    def: {
      name,
      description: `Synthetic tool ${name}`,
      schema: Type.Record(Type.String(), Type.Unknown()),
    },
    impl: {
      execute:
        execute ??
        (async (_ctx, args) => ({
          tool_name: name,
          text: `${name}:${JSON.stringify(args ?? {})}`,
          content: [{ type: 'text', text: `${name}:${JSON.stringify(args ?? {})}` }],
        })),
    },
  };
}

const MODEL = { provider: 'synthetic', id: 'offline', contextWindow: 128_000 };

describe('PtcSessionStore persistence & lifecycle', () => {
  it('persists append-only JSONL under <sessionTempDir>/ptc-var/store.jsonl and supports rewind, fork, delete, and compaction reminder', async () => {
    let liveTurns = new Set(['turn-1', 'turn-2']);
    const { store, tempManager } = makeStore({
      readLiveTurnIds: async () => liveTurns,
    });

    const first = await store.commit('ses-a', 'turn-1', [
      { key: 'items', valueJson: JSON.stringify([1, 2, 3]), desc: 'Collected items' },
    ]);
    expect(first.keys).toEqual(['items']);
    expect(first.bytes).toBeGreaterThan(0);

    await store.commit('ses-a', 'turn-2', [
      { key: 'summary', valueJson: JSON.stringify({ ok: true }), desc: 'Turn 2 summary' },
    ]);

    const sessionDir = await tempManager.sessionDir('ses-a');
    const jsonlPath = path.join(sessionDir, 'ptc-var', 'store.jsonl');
    expect(existsSync(jsonlPath)).toBe(true);
    const lines = readFileSync(jsonlPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      seq: 1,
      turn_id: 'turn-1',
      key: 'items',
      desc: 'Collected items',
      value: [1, 2, 3],
    });

    expect(await store.snapshot('ses-a')).toEqual({
      items: [1, 2, 3],
      summary: { ok: true },
    });

    // Compaction reminder block
    const reminder = store.renderCompactionReminder('ses-a');
    expect(reminder).toContain('PTC stored values:');
    expect(reminder).toContain('- items: Array, 7 B, Collected items');
    expect(reminder).toContain('- summary: Object, 11 B, Turn 2 summary');

    // Wired into compaction continuation reminder hook
    const hook = createCompactionContinuationReminderHook({
      renderPtcStoredValues: (id) => store.renderCompactionReminder(id),
    });
    const decision = hook({
      sessionId: 'ses-a',
      turnId: 't3',
      phase: 'initial',
      messages: [],
      canonicalMessages: [
        { role: 'compactionSummary', summary: 'compacted', compactionId: 'c1', timestamp: 1, tokensBefore: 10 },
      ],
    } as unknown as PiBeforeLlmCallHookInput);
    expect(decision?.type).toBe('appendMessage');
    if (decision?.type !== 'appendMessage') throw new Error('expected appendMessage');
    expect(String(decision.message.content)).toContain('PTC stored values:');
    expect(String(decision.message.content)).toContain('- items: Array, 7 B, Collected items');

    // Fork copies only surviving turns
    await store.copySession('ses-a', 'ses-fork', new Set(['turn-1']));
    expect(await store.snapshot('ses-fork')).toEqual({ items: [1, 2, 3] });

    // Rewind drops turn-2 on next prepare()
    liveTurns = new Set(['turn-1']);
    store.markContextReset('ses-a');
    expect(store.renderCompactionReminder('ses-a')).toBeUndefined();
    expect(await store.snapshot('ses-a')).toEqual({ items: [1, 2, 3] });

    // Rollback truncate when commit is cancelled after append
    const cancelled = await store.commit(
      'ses-a',
      'turn-3',
      [{ key: 'dropped', valueJson: '"nope"' }],
      { isStillCommitted: () => false },
    );
    expect(cancelled).toEqual({ keys: [], bytes: 0 });
    expect(await store.snapshot('ses-a')).toEqual({ items: [1, 2, 3] });

    // External modification triggers reset + continues cleanly
    writeFileSync(jsonlPath, '{"corrupted":true}\n', 'utf8');
    await store.commit('ses-a', 'turn-4', [{ key: 'fresh', valueJson: '99' }]);
    expect(await store.snapshot('ses-a')).toEqual({ fresh: 99 });

    // Delete session removes memory + disk dir
    await store.deleteSession('ses-a');
    expect(existsSync(path.join(sessionDir, 'ptc-var'))).toBe(false);
    expect(await store.snapshot('ses-a')).toEqual({});
  });
});

describe('Item 26B: run_code store/load, deferred MCP unpacking, hyphen hint, and nested todowrite', () => {
  it('persists store() across run_code calls including on guest throw, unpacks deferred MCP tools inside run_code, refuses mcp_invoke inside run_code, and emits hyphen hint', async () => {
    const { store } = makeStore();
    const deferredTool = makeTool('mcp__ctx__resolve-library-id');
    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses-b',
      llmModel: MODEL,
      sources: {
        nativeTools: [makeTool('read')],
        mcpEntries: [{ tool: deferredTool, source: 'configured', serverName: 'ctx' }],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      config: { modelWhitelist: ['*'], thresholdPct: 0 },
      env: {},
      beta: { runCode: true, ptcStore: true },
      ptcSessionStore: store,
    });

    // Pure upstream PTC: top-level keeps ONLY run_code + direct control tools
    // (tool_search with PTC wording); ordinary tools (read) and mcp_invoke are omitted.
    expect(catalog.tools.map((t) => t.def.name)).toEqual(['run_code', 'tool_search']);
    const toolSearch = catalog.tools.find((t) => t.def.name === 'tool_search')!;
    expect(toolSearch.def.description).toContain('inside run_code');
    expect(catalog.userPromptPrefix).toContain('inside run_code');
    expect(catalog.tools.find((t) => t.def.name === 'mcp_invoke')).toBeUndefined();

    const runCode = catalog.tools.find((t) => t.def.name === 'run_code')!;
    expect(runCode.def.description).toContain('store(key, value, desc)');
    expect(runCode.def.description).toContain('read');
    expect(runCode.def.description).not.toContain('mcp__ctx__resolve-library-id');

    // 1. Store a value and call unpacked deferred MCP tool with bracket access.
    const r1 = await runCode.impl.execute(
      { sessionId: 'ses-b', turnId: 't1', toolCallId: 'rc-1' },
      {
        code: `
          const res = await tools["mcp__ctx__resolve-library-id"]({ q: "from-ptc" });
          store("lib", { res }, "Resolved library");
          return res;
        `,
      } as never,
    );
    expect(r1.isError).toBeUndefined();
    expect(r1.text).toContain('"q":"from-ptc"');
    expect(r1.details).toMatchObject({
      ptc_store: { keys: ['lib'] },
    });

    // 2. Load from next run_code call, store another value, then throw — store write still commits!
    const r2 = await runCode.impl.execute(
      { sessionId: 'ses-b', turnId: 't2', toolCallId: 'rc-2' },
      {
        code: `
          const prev = load("lib");
          store("after_throw", { seen: prev.res }, "Saved before throw");
          throw new Error("boom after store");
        `,
      } as never,
    );
    expect(r2.isError).toBe(true);
    expect(r2.details).toMatchObject({
      ptc_store: { keys: ['after_throw'] },
    });

    // 3. Verify value saved before throw is readable in call 3.
    const r3 = await runCode.impl.execute(
      { sessionId: 'ses-b', turnId: 't3', toolCallId: 'rc-3' },
      { code: `return load("after_throw");` } as never,
    );
    expect(r3.isError).toBeUndefined();
    expect(r3.text).toContain('from-ptc');

    // 4. Calling mcp_invoke inside run_code hits the refusal stub.
    const r4 = await runCode.impl.execute(
      { sessionId: 'ses-b', turnId: 't4', toolCallId: 'rc-4' },
      {
        code: `
          try {
            await tools.mcp_invoke({ tool_name: "mcp__ctx__resolve-library-id" });
            return "unexpected";
          } catch (err) {
            return String(err.message);
          }
        `,
      } as never,
    );
    expect(r4.isError).toBeUndefined();
    expect(r4.text).toContain(PTC_MCP_INVOKE_REFUSAL_MESSAGE);

    // 5. Hyphenated tool-name hint when script writes tools.mcp__ctx__resolve-library-id.
    const r5 = await runCode.impl.execute(
      { sessionId: 'ses-b', turnId: 't5', toolCallId: 'rc-5' },
      { code: `return await tools.mcp__ctx__resolve-library-id({});` } as never,
    );
    expect(r5.isError).toBe(true);
    expect(r5.text).toContain(
      'A tool name containing "-" needs bracket access: JavaScript reads tools.mcp__ctx__resolve-library-id as a subtraction. Write tools["mcp__ctx__resolve-library-id"] instead.',
    );
  }, 30_000);

  it('preserves nested todowrite calls in run_code details and updates todo-cadence projection', async () => {
    const todos = [
      { content: 'implement store', status: 'in_progress', priority: 'high' },
      { content: 'verify tests', status: 'pending', priority: 'medium' },
    ];
    const todoTool = makeTool('todowrite', async () => ({
      tool_name: 'todowrite',
      text: 'ok',
      content: [{ type: 'text', text: 'ok' }],
      details: { todos },
    }));
    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses-todo',
      llmModel: MODEL,
      sources: {
        nativeTools: [todoTool],
        mcpEntries: [],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      beta: { runCode: true },
    });
    const runCode = catalog.tools.find((t) => t.def.name === 'run_code')!;
    const result = await runCode.impl.execute(
      { sessionId: 'ses-todo', turnId: 't1', toolCallId: 'rc-todo-1' },
      {
        code: `await tools.todowrite({ todos: ${JSON.stringify(todos)} }); return "updated";`,
      } as never,
    );
    expect(result.isError).toBeUndefined();
    const calls = (result.details as { calls?: { name: string; status: string; todos?: unknown }[] }).calls;
    expect(calls).toHaveLength(1);
    expect(calls?.[0]).toMatchObject({ name: 'todowrite', status: 'ok', todos });

    // Feed the real run_code toolResult into projectTodoHistory & todo-cadence reminder hook.
    const makeAssistant = (ts: number): AgentMessage =>
      ({
        role: 'assistant',
        content: [{ type: 'text', text: 'step' }],
        stopReason: 'stop',
        provider: 'p',
        api: 'anthropic-messages',
        model: 'm',
        timestamp: ts,
      }) as unknown as AgentMessage;

    const history: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'go' }], timestamp: 1 } as unknown as AgentMessage,
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'rc-todo-1', name: 'run_code' }],
        stopReason: 'toolUse',
        provider: 'p',
        api: 'anthropic-messages',
        model: 'm',
        timestamp: 2,
      } as unknown as AgentMessage,
      {
        role: 'toolResult',
        toolCallId: 'rc-todo-1',
        toolName: 'run_code',
        isError: false,
        content: result.content,
        details: result.details,
        timestamp: 3,
      } as unknown as AgentMessage,
      ...Array.from({ length: TODO_CADENCE_INTERVAL }, (_, i) => makeAssistant(10 + i)),
    ];

    const projection = projectTodoHistory(history);
    expect(projection.todoState).toEqual(todos);
    expect(projection.todoCadence?.assistantIterationsSinceTodoWrite).toBe(TODO_CADENCE_INTERVAL);

    // Also verify upstream details.ptc.child_calls shape is recognized.
    const upstreamProjection = projectTodoHistory([
      {
        role: 'toolResult',
        toolCallId: 'rc-up-1',
        toolName: 'run_code',
        isError: false,
        content: [{ type: 'text', text: 'ok' }],
        details: {
          ptc: {
            version: 1,
            child_calls: [{ name: 'todowrite', status: 'completed', input: { todos } }],
          },
        },
        timestamp: 1,
      } as unknown as AgentMessage,
    ]);
    expect(upstreamProjection.todoState).toEqual(todos);

    // Reminder fires when isPtcTodoSession returns true even without top-level todowrite tool.
    const hook = createTodoCadenceReminderHook(new ContextUsageAnchorState(), (id) => id === 'ses-todo');
    const decision = hook({
      sessionId: 'ses-todo',
      turnId: 't1',
      phase: 'iteration',
      messages: history,
      canonicalMessages: history,
      model: { id: 'm', name: 'm', api: 'anthropic-messages', provider: 'p', baseUrl: 'https://example.invalid', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8_192 },
      thinkingLevel: 'off',
      tools: [{ name: 'run_code' }],
    } as unknown as PiBeforeLlmCallHookInput);
    expect(decision?.type).toBe('appendMessage');
  }, 30_000);

  it('renders ptcStore guidance in PTC_TOOL_CALLS.md.hbs only when ptcStore is enabled', async () => {
    const catalog = new BuiltinAgentCatalog();
    const baseInput = {
      agentName: 'mavis',
      surface: 'interactive' as const,
      promptProfile: 'tui' as const,
      appMode: 'coding' as const,
      locale: 'en',
      promptChannel: 'online' as const,
      capabilities: resolveAgentCapabilities({ tools: ['read', 'bash'] }),
    };
    const withoutStore = await catalog.renderPtcSection(baseInput);
    expect(withoutStore).not.toContain('Keep large intermediate data with `store`');
    expect(withoutStore).toContain('no state carried between launches');

    const withStore = await catalog.renderPtcSection({ ...baseInput, ptcStore: true });
    expect(withStore).toContain(
      '- Keep large intermediate data with `store` and return only what the next step needs. Re-read a file after changing it instead of using a stored copy.',
    );
    expect(withStore).toContain('store(key, value, desc)');
  });

  it('rolls back deletes in commitCodemodeWrites when isStillCommitted returns false', async () => {
    const { store } = makeStore();
    await store.commit('ses-rollback', 'turn-1', [
      { key: 'keepMe', valueJson: JSON.stringify({ ok: true }) },
    ]);

    // Pre-cancelled commit must not delete existing keys.
    const skipped = await store.commitCodemodeWrites(
      'ses-rollback',
      'turn-2',
      { set: { next: 1 }, delete: ['keepMe'] },
      { isStillCommitted: () => false },
    );
    expect(skipped).toEqual({ keys: [], bytes: 0 });
    expect(await store.snapshot('ses-rollback')).toEqual({ keepMe: { ok: true } });

    // Cancellation mid-commit (after append) must restore deleted keys too.
    let calls = 0;
    const midCancelled = await store.commitCodemodeWrites(
      'ses-rollback',
      'turn-3',
      { set: { next: 2 }, delete: ['keepMe'] },
      {
        isStillCommitted: () => {
          calls += 1;
          return calls <= 3;
        },
      },
    );
    expect(midCancelled).toEqual({ keys: [], bytes: 0 });
    expect(await store.snapshot('ses-rollback')).toEqual({ keepMe: { ok: true } });
  });
});
