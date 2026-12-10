/**
 * W08 gate coverage for the retained MCP disclosure facade
 * (`agent-tools/src/mcp-disclosure`): tool_search over the BM25-style index
 * and mcp_invoke as the fail-closed deferred-execution bridge (plan §4 :504 —
 * «@mavis/mcp и mcp_invoke остаются facade/мостом»; W08-T «…tool_search/
 * invoke», plan :789).
 *
 * The module had no tests before this file; these pin the contract that
 * survives the pi-mcp transport absorption:
 *
 *   * plan          — deferred only for whitelisted models with enough
 *                     configured candidates over the token threshold;
 *                     otherwise everything stays inline.
 *   * tool_search   — query/regex/topK bounds, JSON hits shape, error paths.
 *   * mcp_invoke    — exactly one selector; tool_name resolves through the
 *                     deferred registry with schema validation; arguments_json
 *                     bounds (bytes/depth/nodes/unsafe keys); tool_ref NEVER
 *                     executes without Host authorization (fail-closed); the
 *                     authorization is a one-shot snapshot consumed by the
 *                     next execution and revocable.
 */
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';

import { defineRuntimeTool, type RuntimeTool, type ToolExecutionContext } from '@mavis/agent-core/tools';
import {
  buildIndex,
  computeIndexSignature,
} from '../src/mcp-disclosure/search-index.js';
import {
  createToolSearchTool,
  DEFAULT_PER_SERVER_MAX_INLINE_TOOLS,
  MAX_INLINE_CONFIGURED_TOOLS,
  planMcpDisclosure,
  modelInWhitelist,
  renderMcpToolSearchHintBlock,
  summarizeDeferredMcpServers,
} from '../src/mcp-disclosure/mcp-disclosure.js';
import {
  authorizeMcpInvokeReference,
  createMcpInvokeTool,
  resolveMcpInvokeTarget,
  revokeMcpInvokeReferenceAuthorization,
  type McpToolEntry,
} from '../src/mcp-disclosure/mcp-disclosure.js';

function makeTool(
  name: string,
  description: string,
  schema = Type.Object({ value: Type.String() }),
  execute?: (ctx: ToolExecutionContext, input: { value: string }) => unknown,
): RuntimeTool {
  return defineRuntimeTool({
    name,
    description,
    schema,
    execute: execute ?? (async () => ({ tool_name: name, text: 'ok', content: [{ type: 'text', text: 'ok' }] })),
  });
}

const OPTIONS = {
  enabled: true,
  modelWhitelist: ['minimax/*'],
  thresholdPct: 0.01,
  minDeferCount: 2,
  topKDefault: 5,
  topKMax: 20,
  systemHint: true,
  maxSchemaTextLen: 4_000,
};

describe('planMcpDisclosure', () => {
  it('keeps everything inline when disabled, not whitelisted, or under the threshold', () => {
    const tools = [
      makeTool('a_one', 'alpha search helper'),
      makeTool('b_two', 'beta search helper'),
    ];
    const entries: McpToolEntry[] = tools.map((tool) => ({ tool, source: 'configured' }));
    const model = { provider: 'minimax', id: 'm2', contextWindow: 200_000 };

    expect(planMcpDisclosure({ entries, model, options: { ...OPTIONS, enabled: false } }).deferred).toBe(false);
    expect(
      planMcpDisclosure({
        entries,
        model: { provider: 'other', id: 'x', contextWindow: 200_000 },
        options: OPTIONS,
      }).deferred,
    ).toBe(false);
    expect(
      planMcpDisclosure({
        entries,
        model,
        options: { ...OPTIONS, thresholdPct: 0, minDeferCount: 99 },
      }).deferred,
    ).toBe(false);
  });

  it('defers configured candidates and keeps non-configured tools inline', () => {
    const configured = [
      makeTool('mcp_one', 'project management board tool'),
      makeTool('mcp_two', 'issue tracker search tool'),
    ];
    const builtin = makeTool('bash', 'run a shell command');
    const entries: McpToolEntry[] = [
      ...configured.map((tool) => ({ tool, source: 'configured' as const })),
      { tool: builtin, source: 'builtin' as const },
    ];
    const plan = planMcpDisclosure({
      entries,
      model: { provider: 'minimax', id: 'm2', contextWindow: 1_000 },
      options: OPTIONS,
    });
    expect(plan.deferred).toBe(true);
    if (!plan.deferred) return;
    expect(plan.inlineTools).toEqual([builtin]);
    expect([...plan.deferredRegistry.keys()].sort()).toEqual(['mcp_one', 'mcp_two']);
    expect(plan.stats.indexedCount).toBe(2);
  });

  it('matches whitelist wildcards exactly', () => {
    expect(modelInWhitelist('minimax', 'm2', ['minimax/*'])).toBe(true);
    expect(modelInWhitelist('minimax', 'm2', ['minimax/m2'])).toBe(true);
    expect(modelInWhitelist('openai', 'gpt', ['minimax/*'])).toBe(false);
    expect(modelInWhitelist('openai', 'gpt', ['*'])).toBe(true);
  });

  it('auto-defers a large server while keeping small companion servers inline', () => {
    const niwaEntries: McpToolEntry[] = Array.from(
      { length: DEFAULT_PER_SERVER_MAX_INLINE_TOOLS + 4 },
      (_, i) => ({
        tool: makeTool(`mcp__niwa__session_op_${i}`, `niwa session operation ${i}`),
        source: 'configured' as const,
        serverName: 'niwa',
      }),
    );
    const gitEntries: McpToolEntry[] = [
      { tool: makeTool('mcp__git__status', 'git status'), source: 'configured', serverName: 'git' },
      { tool: makeTool('mcp__git__diff', 'git diff'), source: 'configured', serverName: 'git' },
    ];
    const builtin = makeTool('bash', 'shell');

    const plan = planMcpDisclosure({
      entries: [{ tool: builtin, source: 'builtin' }, ...niwaEntries, ...gitEntries],
      model: { provider: 'minimax', id: 'm2', contextWindow: 200_000 },
      options: { ...OPTIONS, modelWhitelist: ['*'], thresholdPct: 0.15, minDeferCount: 1 },
    });

    expect(plan.deferred).toBe(true);
    if (!plan.deferred) return;
    expect(plan.inlineTools.map((t) => t.def.name)).toEqual([
      'bash',
      'mcp__git__status',
      'mcp__git__diff',
    ]);
    expect(plan.deferredRegistry.size).toBe(niwaEntries.length);
    expect(plan.deferredServers).toEqual([
      expect.objectContaining({
        serverName: 'niwa',
        toolCount: niwaEntries.length,
        groups: ['session_*'],
      }),
    ]);
    expect(plan.stats.deferredServerCount).toBe(1);
  });

  it('honors explicit per-server disclosure overrides from entry metadata and options.serverDisclosure', () => {
    const smallDeferred: McpToolEntry[] = [
      {
        tool: makeTool('mcp__niwa__ping', 'ping'),
        source: 'configured',
        serverName: 'niwa',
        disclosure: 'deferred',
      },
    ];
    const forcedInline: McpToolEntry[] = Array.from({ length: 20 }, (_, i) => ({
      tool: makeTool(`mcp__core__op_${i}`, `core op ${i}`),
      source: 'configured' as const,
      serverName: 'core',
      disclosure: 'inline' as const,
    }));
    const overriddenByConfig: McpToolEntry[] = [
      {
        tool: makeTool('mcp__jira__list', 'list issues'),
        source: 'configured',
        serverName: 'jira',
        disclosure: 'inline',
      },
    ];

    const plan = planMcpDisclosure({
      entries: [...smallDeferred, ...forcedInline, ...overriddenByConfig],
      model: { provider: 'minimax', id: 'm2', contextWindow: 200_000 },
      options: {
        ...OPTIONS,
        modelWhitelist: ['*'],
        thresholdPct: 0.15,
        minDeferCount: 50,
        serverDisclosure: { jira: 'deferred' },
      },
    });

    expect(plan.deferred).toBe(true);
    if (!plan.deferred) return;
    expect(plan.inlineTools).toHaveLength(20);
    expect([...plan.deferredRegistry.keys()].sort()).toEqual(['mcp__jira__list', 'mcp__niwa__ping']);
  });

  it('selectively defers only the largest servers needed to fit within MAX_INLINE_CONFIGURED_TOOLS and token budget', () => {
    // 5 medium servers of 15 tools each = 75 > MAX_INLINE_CONFIGURED_TOOLS (64),
    // each below DEFAULT_PER_SERVER_MAX_INLINE_TOOLS (16).
    const makeServer = (name: string, count: number, descPadding = ''): McpToolEntry[] =>
      Array.from({ length: count }, (_, i) => ({
        tool: makeTool(`mcp__${name}__tool_${i}`, `${name} tool ${i} ${descPadding}`),
        source: 'configured' as const,
        serverName: name,
      }));

    const entries = [
      ...makeServer('alpha', 15, 'x'.repeat(200)),
      ...makeServer('beta', 15),
      ...makeServer('gamma', 15),
      ...makeServer('delta', 15),
      ...makeServer('epsilon', 15),
    ];

    const plan = planMcpDisclosure({
      entries,
      model: { provider: 'minimax', id: 'm2', contextWindow: 500_000 },
      options: { ...OPTIONS, modelWhitelist: ['*'], thresholdPct: 0.5, minDeferCount: 1 },
    });

    expect(plan.deferred).toBe(true);
    if (!plan.deferred) return;
    expect(plan.inlineTools.length).toBeLessThanOrEqual(MAX_INLINE_CONFIGURED_TOOLS);
    expect(plan.inlineTools.length).toBe(60);
    expect(plan.deferredRegistry.size).toBe(15);
    expect(plan.deferredServers?.map((s) => s.serverName)).toEqual(['alpha']);
  });

  it('skipTokenThreshold keeps small servers inline even with thresholdPct=0 while still deferring large or explicitly-deferred servers', () => {
    const small: McpToolEntry[] = [
      { tool: makeTool('mcp__harness__submit', 'submit'), source: 'configured', serverName: 'harness' },
    ];
    const smallPlan = planMcpDisclosure({
      entries: small,
      model: { provider: 'minimax', id: 'm2', contextWindow: 128_000 },
      options: { ...OPTIONS, modelWhitelist: ['*'], thresholdPct: 0, minDeferCount: 1 },
      skipTokenThreshold: true,
    });
    expect(smallPlan.deferred).toBe(false);

    const large: McpToolEntry[] = Array.from({ length: 20 }, (_, i) => ({
      tool: makeTool(`mcp__niwa__task_${i}`, `task ${i}`),
      source: 'configured' as const,
      serverName: 'niwa',
    }));
    const mixedPlan = planMcpDisclosure({
      entries: [...small, ...large],
      model: { provider: 'minimax', id: 'm2', contextWindow: 128_000 },
      options: { ...OPTIONS, modelWhitelist: ['*'], thresholdPct: 0, minDeferCount: 1 },
      skipTokenThreshold: true,
    });
    expect(mixedPlan.deferred).toBe(true);
    if (!mixedPlan.deferred) return;
    expect(mixedPlan.inlineTools.map((t) => t.def.name)).toEqual(['mcp__harness__submit']);
    expect(mixedPlan.deferredRegistry.size).toBe(20);
  });
});

describe('renderMcpToolSearchHintBlock and server-group outline', () => {
  it('stays unchanged when no deferred servers are supplied and supports native vs PTC wording', () => {
    const nativeHint = renderMcpToolSearchHintBlock();
    expect(nativeHint).toContain('`mcp_invoke`');
    expect(nativeHint).not.toContain('Deferred MCP servers');
    expect(nativeHint).not.toContain('run_code');

    const ptcHint = renderMcpToolSearchHintBlock({ ptc: true });
    expect(ptcHint).toContain('await tools.<name>(args)');
    expect(ptcHint).not.toContain('`mcp_invoke`');
    expect(ptcHint).not.toContain('Deferred MCP servers');
  });

  it('renders a compact deterministic server-group outline for both native and PTC modes', () => {
    const entries: McpToolEntry[] = [
      ...Array.from({ length: 5 }, (_, i) => ({
        tool: makeTool(`mcp__niwa__session_op_${i}`, 'session'),
        source: 'configured' as const,
        serverName: 'niwa',
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        tool: makeTool(`mcp__niwa__forge_op_${i}`, 'forge'),
        source: 'configured' as const,
        serverName: 'niwa',
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        tool: makeTool(`mcp__niwa__task_op_${i}`, 'task'),
        source: 'configured' as const,
        serverName: 'niwa',
      })),
      { tool: makeTool('mcp__niwa__ping', 'ping'), source: 'configured', serverName: 'niwa' },
      {
        tool: makeTool('mcp__context7__resolve-library-id', 'resolve'),
        source: 'configured',
        serverName: 'context7',
      },
      {
        tool: makeTool('mcp__context7__get-library-docs', 'docs'),
        source: 'configured',
        serverName: 'context7',
      },
    ];

    const outlines = summarizeDeferredMcpServers(entries);
    expect(outlines).toEqual([
      {
        serverName: 'niwa',
        toolCount: 11,
        groups: ['session_*', 'forge_*', 'task_*', 'ping'],
      },
      {
        serverName: 'context7',
        toolCount: 2,
        groups: ['get-library-docs', 'resolve-library-id'],
      },
    ]);

    const nativeHint = renderMcpToolSearchHintBlock({ deferredServers: outlines });
    expect(nativeHint).toContain('Deferred MCP servers available via `tool_search`:');
    expect(nativeHint).toContain('- niwa (11 tools: session_*, forge_*, task_*, ping)');
    expect(nativeHint).toContain('- context7 (2 tools: get-library-docs, resolve-library-id)');
    expect(nativeHint).toContain('`mcp_invoke`');

    const ptcHint = renderMcpToolSearchHintBlock({ ptc: true, deferredEntries: entries });
    expect(ptcHint).toContain('- niwa (11 tools: session_*, forge_*, task_*, ping)');
    expect(ptcHint).toContain('await tools.<name>(args)');
    expect(ptcHint).not.toContain('`mcp_invoke`');
  });

  it('bounds outline length for many servers and many prefix groups and strips tag delimiters', () => {
    const entries: McpToolEntry[] = [];
    for (let s = 0; s < 20; s += 1) {
      const serverName = s === 0 ? 'bad<server>' : `srv_${String(s).padStart(2, '0')}`;
      for (let g = 0; g < 15; g += 1) {
        entries.push({
          tool: makeTool(`mcp__${serverName}__grp${g}_a`, 'a'),
          source: 'configured',
          serverName,
        });
        entries.push({
          tool: makeTool(`mcp__${serverName}__grp${g}_b`, 'b'),
          source: 'configured',
          serverName,
        });
      }
    }

    const hint = renderMcpToolSearchHintBlock({ deferredEntries: entries });
    expect(hint).toContain('- badserver (30 tools:');
    expect(hint).not.toContain('<server>');
    expect(hint).toContain(', ...)');
    expect(hint).toContain('more servers)');
    expect(hint.length).toBeLessThan(2_400);
  });
});

describe('tool_search over the disclosure index', () => {
  it('returns ranked hits and honors topK bounds', async () => {
    const entries: McpToolEntry[] = [
      { tool: makeTool('board_create_task', 'Create a task on the project board'), source: 'configured' },
      { tool: makeTool('board_query', 'Query tasks on the board'), source: 'configured' },
    ];
    const index = buildIndex(entries, { maxSchemaTextLen: 4_000 });
    const search = createToolSearchTool(index, { topKDefault: 5, topKMax: 20 });

    const miss = await search.impl.execute({} as ToolExecutionContext, {});
    expect(miss.isError).toBe(true);

    const hits = await search.impl.execute({} as ToolExecutionContext, { query: 'board task', top_k: 1 });
    expect(hits.isError).toBeUndefined();
    const parsed = JSON.parse(hits.text) as { hits: Array<{ name: string }>; total: number };
    expect(parsed.total).toBe(1);
    expect(parsed.hits[0]?.name).toBe('board_create_task');

    const badRegex = await search.impl.execute({} as ToolExecutionContext, { regex: '(unclosed' });
    expect(badRegex.isError).toBe(true);
  });

  it('is stable across identical signatures (buildOrReuse contract)', () => {
    const entries: McpToolEntry[] = [{ tool: makeTool('t', 'x'), source: 'configured' }];
    expect(computeIndexSignature(entries)).toBe(computeIndexSignature(entries));
  });
});

describe('mcp_invoke — the fail-closed deferred bridge', () => {
  it('requires exactly one selector', async () => {
    const target = makeTool('t_one', 'target', Type.Object({}), async () => ({
      tool_name: 't_one',
      text: 'ran',
      content: [{ type: 'text', text: 'ran' }],
    }));
    const invoke = createMcpInvokeTool(new Map([['t_one', target]]));

    const neither = await invoke.impl.execute({} as ToolExecutionContext, {});
    expect(neither.isError).toBe(true);
    const both = await invoke.impl.execute({} as ToolExecutionContext, {
      tool_name: 't_one',
      tool_ref: 'ref',
    });
    expect(both.isError).toBe(true);
  });

  it('resolves tool_name through the deferred registry, validates arguments, executes the target', async () => {
    let executed: unknown;
    const target = makeTool(
      'mcp_two',
      'target with schema',
      Type.Object({ value: Type.String() }),
      async (_ctx, input) => {
        executed = input;
        return { tool_name: 'mcp_two', text: input.value, content: [{ type: 'text', text: input.value }] };
      },
    );
    const invoke = createMcpInvokeTool(new Map([['mcp_two', target]]));

    const resolution = resolveMcpInvokeTarget(invoke, { tool_name: 'mcp_two', arguments: { value: 'x' } });
    expect(resolution.kind).toBe('resolved');

    const ok = await invoke.impl.execute({} as ToolExecutionContext, {
      tool_name: 'mcp_two',
      arguments: { value: 'hello' },
    });
    expect(ok.isError).toBeUndefined();
    expect(executed).toEqual({ value: 'hello' });

    const bad = await invoke.impl.execute({} as ToolExecutionContext, {
      tool_name: 'mcp_two',
      arguments: { value: 42 },
    });
    expect(bad.isError).toBe(true);

    const unknown = await invoke.impl.execute({} as ToolExecutionContext, { tool_name: 'nope' });
    expect(unknown.isError).toBe(true);
  });

  it('enforces arguments_json bounds and unsafe keys', async () => {
    const target = makeTool('mcp_three', 'ref target', Type.Object({}));
    const invoke = createMcpInvokeTool(new Map([['mcp_three', target]]));

    const both = await invoke.impl.execute({} as ToolExecutionContext, {
      tool_name: 'mcp_three',
      arguments: {},
      arguments_json: '{}',
    } as never);
    expect(both.isError).toBe(true);

    const reference = { tool: target, pluginName: 'skill', inputSchema: target.def.schema };
    const refInvoke = createMcpInvokeTool(new Map(), new Map([['ref-1', reference]]));
    const tooBig = await refInvoke.impl.execute({} as ToolExecutionContext, {
      tool_ref: 'ref-1',
      arguments_json: JSON.stringify({ payload: 'x'.repeat(256 * 1024 + 1) }),
    });
    expect(tooBig.isError).toBe(true);
    const unsafe = await refInvoke.impl.execute({} as ToolExecutionContext, {
      tool_ref: 'ref-1',
      arguments_json: '{"__proto__": {}}',
    });
    expect(unsafe.isError).toBe(true);
    expect((unsafe as { text: string }).text).toContain('__proto__');

    // A structurally valid decode passes the Host authorization path
    // (direct execution of a tool_ref stays fail-closed; see next test).
    const validInput = { tool_ref: 'ref-1', arguments_json: '{}' };
    resolveMcpInvokeTarget(refInvoke, validInput);
    const admitted = authorizeMcpInvokeReference(refInvoke, validInput);
    expect(admitted.kind).toBe('resolved');
  });

  it('never executes a tool_ref without Host authorization, and authorization is one-shot', async () => {
    let executions = 0;
    const target = makeTool(
      'mcp_ref_target',
      'ref target',
      Type.Object({ value: Type.String() }),
      async () => {
        executions += 1;
        return { tool_name: 'mcp_ref_target', text: 'ran', content: [{ type: 'text', text: 'ran' }] };
      },
    );
    const reference = { tool: target, pluginName: 'skill', inputSchema: target.def.schema };
    const invoke = createMcpInvokeTool(new Map(), new Map([['skill-ref', reference]]));
    const input = { tool_ref: 'skill-ref', arguments_json: '{"value":"v"}' };

    // Unauthorized direct execution must be refused even though the ref exists.
    const denied = await invoke.impl.execute({} as ToolExecutionContext, input);
    expect(denied.isError).toBe(true);
    expect((denied as { text: string }).text).toContain('not admitted');
    expect(executions).toBe(0);

    // Host pipeline: resolve → authorize → execute consumes the marker once.
    const resolution = resolveMcpInvokeTarget(invoke, input);
    expect(resolution.kind).toBe('resolved');
    const admission = authorizeMcpInvokeReference(invoke, input);
    expect(admission.kind).toBe('resolved');

    const allowed = await invoke.impl.execute({} as ToolExecutionContext, input);
    expect(allowed.isError).toBeUndefined();
    expect(executions).toBe(1);

    // One-shot: a replayed execution without a new admission is refused.
    const replay = await invoke.impl.execute({} as ToolExecutionContext, input);
    expect(replay.isError).toBe(true);
    expect(executions).toBe(1);

    revokeMcpInvokeReferenceAuthorization(invoke, input);
  });

  it('schema mismatch on a Host-bound ref fails closed', async () => {
    const target = makeTool('mcp_strict', 'strict', Type.Object({ value: Type.String() }));
    const reference = { tool: target, pluginName: 'skill', inputSchema: target.def.schema };
    const invoke = createMcpInvokeTool(new Map(), new Map([['strict-ref', reference]]));
    const input = { tool_ref: 'strict-ref', arguments_json: '{"value": 7}' };

    resolveMcpInvokeTarget(invoke, input);
    const admission = authorizeMcpInvokeReference(invoke, input);
    expect(admission.kind).toBe('error');
  });

  it('rejects non-object return values from prepareArguments before validation and execution', async () => {
    let executed = false;
    for (const badPrepared of [null, undefined, 'raw-string', 42, ['array']]) {
      const target = {
        ...makeTool('mcp_bad_prepare', 'bad prepare', Type.Object({}), async () => {
          executed = true;
          return { tool_name: 'mcp_bad_prepare', text: 'ok', content: [{ type: 'text', text: 'ok' }] };
        }),
      };
      target.def = {
        ...target.def,
        prepareArguments: () => badPrepared as never,
      };
      const invoke = createMcpInvokeTool(new Map([['mcp_bad_prepare', target]]));
      const resolution = resolveMcpInvokeTarget(invoke, {
        tool_name: 'mcp_bad_prepare',
        arguments: {},
      });
      expect(resolution).toEqual({
        kind: 'error',
        message: 'Prepared arguments for "mcp_bad_prepare" must be an object.',
      });

      const result = await invoke.impl.execute({} as ToolExecutionContext, {
        tool_name: 'mcp_bad_prepare',
        arguments: {},
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('Prepared arguments for "mcp_bad_prepare" must be an object.');
    }
    expect(executed).toBe(false);
  });
});
