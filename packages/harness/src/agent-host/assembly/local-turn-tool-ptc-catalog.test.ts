import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { McpToolEntry } from '@mavis/agent-tools';

import {
  buildLocalTurnToolCatalog,
  PTC_MCP_INVOKE_REFUSAL_MESSAGE,
} from './local-turn-tool-catalog.js';
import {
  readPtcChildTools,
  readPtcTurnReminder,
  resolveCodemodeWorker,
} from './local-turn-tool-ptc-catalog.js';
import {
  evaluatePtcChildTargetPolicy,
  evaluatePtcChildToolPolicy,
  evaluatePtcDirectToolPolicy,
  isPtcChildTool,
  isPtcDirectTool,
  PTC_DIRECT_ONLY_TOOL_NAMES,
} from '../runner/policy/local-turn-tool-ptc-policy.js';

function makeTool(
  name: string,
  options: {
    readonly description?: string;
    readonly schema?: RuntimeTool['def']['schema'];
    readonly execute?: RuntimeTool['impl']['execute'];
  } = {},
): RuntimeTool {
  return {
    def: {
      name,
      description: options.description ?? `Synthetic ${name} tool`,
      schema:
        options.schema ??
        Type.Object({
          value: Type.Optional(Type.String({ description: 'Input value' })),
          command: Type.Optional(Type.String({ description: 'Command name' })),
        }),
    },
    impl: {
      execute:
        options.execute ??
        (async (_ctx, input) => {
          const text = JSON.stringify({ tool: name, input });
          return {
            tool_name: name,
            text,
            content: [{ type: 'text' as const, text }],
          };
        }),
    },
  };
}

const MODEL = { provider: 'minimax', id: 'MiniMax-M2.5', contextWindow: 128_000 };
const MAIN_PROFILE = {
  surface: 'cli' as const,
  trustedBuiltin: true,
  canonicalRole: 'mavis',
  capabilityCeiling: {
    features: { mavis: true, delegation: true, webSearch: true },
  },
};

describe('pure native vs pure PTC catalog parity (mcode 0.7.10)', () => {
  const workingToolNames = ['read', 'edit', 'write', 'grep', 'glob', 'bash', 'todowrite', 'browser', 'web_search', 'request_feature_enable', 'get_goal', 'update_goal', 'website_deploy'];
  const directControlNames = [
    'ask_user',
    'suggest_task',
    'session_send',
    'request_plugin',
    'EnterPlanMode',
    'ExitPlanMode',
    'create_goal',
    'skill',
    'task',
    'task_append',
    'code_review',
    'advisor',
    'wrap_up',
  ];

  it('pure native mode keeps all direct tools, omits run_code, and exposes tool_search + mcp_invoke for deferred MCP', () => {
    const niwaStart = makeTool('mcp__niwa__session_start');
    const niwaTaskList = makeTool('mcp__niwa__task-list');
    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses-native',
      llmModel: MODEL,
      sources: {
        nativeTools: [
          ...workingToolNames.map((name) => makeTool(name)),
          makeTool('ask_user'),
          makeTool('task'),
          makeTool('advisor'),
        ],
        mcpEntries: [
          { tool: niwaStart, source: 'configured', serverName: 'niwa' },
          { tool: niwaTaskList, source: 'configured', serverName: 'niwa' },
        ],
        threadGoalTools: [makeTool('create_goal')],
        cuRuntimeAvailable: false,
      },
      config: { modelWhitelist: ['*'], thresholdPct: 0 },
      env: {},
      agentProfile: MAIN_PROFILE,
      advisorBound: true,
    });

    const names = catalog.tools.map((tool) => tool.def.name);
    for (const working of workingToolNames) {
      expect(names).toContain(working);
    }
    expect(names).not.toContain('run_code');
    expect(names).toContain('ask_user');
    expect(names).toContain('task');
    expect(names).toContain('advisor');
    expect(names).toContain('tool_search');
    expect(names).toContain('mcp_invoke');
    expect(readPtcChildTools(catalog.tools)).toBeUndefined();
    expect(readPtcTurnReminder(catalog.tools)).toBeUndefined();

    const toolSearch = catalog.tools.find((tool) => tool.def.name === 'tool_search')!;
    expect(toolSearch.def.description).toContain('mcp_invoke');
    expect(toolSearch.def.description).not.toContain('inside run_code');
    expect(catalog.userPromptPrefix).toContain('`mcp_invoke`');
    expect(catalog.userPromptPrefix).not.toContain('inside run_code');
  });

  it('pure PTC mode removes working tools from top-level, exposes ONLY run_code + direct control tools, unpacks deferred MCP tools without bloating description, and omits mcp_invoke', async () => {
    const niwaStart = makeTool('mcp__niwa__session_start', {
      description: 'Start a niwa coding agent session.',
    });
    const niwaTaskList = makeTool('mcp__niwa__task-list', {
      description: 'List tracked niwa tasks.',
    });
    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses-ptc',
      llmModel: MODEL,
      sources: {
        nativeTools: [
          ...workingToolNames.map((name) => makeTool(name)),
          ...directControlNames.map((name) => makeTool(name)),
          makeTool('mavis'),
        ],
        mcpEntries: [
          { tool: niwaStart, source: 'configured', serverName: 'niwa' },
          { tool: niwaTaskList, source: 'configured', serverName: 'niwa' },
        ],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      config: { modelWhitelist: ['*'], thresholdPct: 0 },
      env: {},
      agentProfile: MAIN_PROFILE,
      beta: { runCode: true },
      advisorBound: true,
    });

    const topLevelNames = catalog.tools.map((tool) => tool.def.name);
    // run_code comes first, followed ONLY by direct control tools (legacy composite mavis is retired).
    expect(topLevelNames[0]).toBe('run_code');
    expect(topLevelNames).toContain('tool_search');
    expect(topLevelNames).not.toContain('mavis');
    for (const control of directControlNames) {
      expect(topLevelNames).toContain(control);
    }
    // Ordinary working tools and mcp_invoke MUST NOT appear in top-level tools!
    for (const working of workingToolNames) {
      expect(topLevelNames).not.toContain(working);
    }
    expect(topLevelNames).not.toContain('mcp_invoke');
    expect(topLevelNames).not.toContain('mcp__niwa__session_start');
    expect(topLevelNames).not.toContain('mcp__niwa__task-list');

    // tool_search description and system-reminder hint both use PTC wording.
    const toolSearch = catalog.tools.find((tool) => tool.def.name === 'tool_search')!;
    expect(toolSearch.def.description).toContain('inside run_code');
    expect(toolSearch.def.description).not.toContain('mcp_invoke');
    expect(catalog.userPromptPrefix).toContain('inside run_code');
    expect(catalog.userPromptPrefix).not.toContain('`mcp_invoke`');

    // run_code carries registered childTools and reminder, lists inline children
    // in its SDK, and keeps deferred MCP tools OUT of its description.
    const childTools = readPtcChildTools(catalog.tools);
    expect(childTools?.map((t) => t.def.name)).toEqual(
      expect.arrayContaining([...workingToolNames]),
    );
    const reminder = readPtcTurnReminder(catalog.tools);
    expect(reminder).toContain('PTC is enabled for this turn.');
    expect(reminder).toContain('These tools are only callable inside run_code in this turn:');
    expect(reminder).not.toMatch(/\bmavis\b/);
    expect(catalog.userPromptPrefix).toContain('PTC is enabled for this turn.');

    const runCode = catalog.tools[0]!;
    expect(runCode.def.description).toContain('are not top-level tools; calling them directly is rejected');
    expect(runCode.def.description.split('\n\n')[0]).not.toMatch(/\bmavis\b/);
    expect(runCode.def.description).toContain('declare const tools: {');
    expect(runCode.def.description).toContain('"read"');
    expect(runCode.def.description).toContain('"bash"');
    // Deferred niwa tools must NOT bloat run_code's description.
    expect(runCode.def.description).not.toContain('mcp__niwa__session_start');
    expect(runCode.def.description).not.toContain('mcp__niwa__task-list');

    // Inside run_code: working tools AND deferred MCP tools are callable,
    // while direct-only control tools and mcp_invoke are blocked/refused.
    const execResult = await runCode.impl.execute(
      { sessionId: 'ses-ptc', turnId: 't1', toolCallId: 'rc-1' },
      {
        code: `
          const r = await tools.read({ value: "hello.ts" });
          const started = await tools.mcp__niwa__session_start({ value: "s1" });
          const listed = await tools["mcp__niwa__task-list"]({ value: "all" });
          let mavisListErr = "";
          try {
            await tools.mavis({ command: "agent list" });
          } catch (err) {
            mavisListErr = String(err.message);
          }
          let mavisDirectErr = "";
          try {
            await tools.mavis({ command: "session send" });
          } catch (err) {
            mavisDirectErr = String(err.message);
          }
          let mcpInvokeErr = "";
          try {
            await tools.mcp_invoke({ tool_name: "mcp__niwa__session_start" });
          } catch (err) {
            mcpInvokeErr = String(err.message);
          }
          const directBlocked = {};
          for (const name of ["ask_user", "tool_search", "run_code"]) {
            try {
              await tools[name]({});
              directBlocked[name] = "unexpected";
            } catch (err) {
              directBlocked[name] = String(err.message);
            }
          }
          return {
            r,
            started,
            listed,
            mavisListErr,
            mavisDirectErr,
            mcpInvokeErr,
            directBlocked,
          };
        `,
      } as never,
    );
    expect(execResult.isError, execResult.text).toBeUndefined();
    const payloadJson = execResult.text.split('Output:\n')[1] ?? '';
    const payload = JSON.parse(payloadJson) as {
      r: string;
      started: string;
      listed: string;
      mavisListErr: string;
      mavisDirectErr: string;
      mcpInvokeErr: string;
      directBlocked: Record<string, string>;
    };
    expect(JSON.parse(payload.r)).toEqual({ tool: 'read', input: { value: 'hello.ts' } });
    expect(JSON.parse(payload.started)).toEqual({
      tool: 'mcp__niwa__session_start',
      input: { value: 's1' },
    });
    expect(JSON.parse(payload.listed)).toEqual({
      tool: 'mcp__niwa__task-list',
      input: { value: 'all' },
    });
    expect(payload.mavisListErr).toMatch(/mavis|replaced|deprecated|agent_list/i);
    expect(payload.mavisDirectErr).toMatch(/mavis|replaced|deprecated|session_send/i);
    expect(payload.mcpInvokeErr).toBe(PTC_MCP_INVOKE_REFUSAL_MESSAGE);
    expect(payload.directBlocked.ask_user).toContain('tools.ask_user does not exist');
    expect(payload.directBlocked.tool_search).toContain('tools.tool_search does not exist');
    expect(payload.directBlocked.run_code).toContain('tools.run_code does not exist');
  }, 30_000);
});

describe('PTC mutual-exclusion tool policy (local-turn-tool-ptc-policy)', () => {
  it('classifies direct-only tools vs child tools per upstream mcode 0.7.10', () => {
    for (const name of PTC_DIRECT_ONLY_TOOL_NAMES) {
      const tool = makeTool(name);
      expect(isPtcDirectTool(tool)).toBe(true);
      expect(isPtcChildTool(tool)).toBe(false);
    }
    const mavis = makeTool('mavis');
    expect(isPtcDirectTool(mavis)).toBe(true);
    expect(isPtcChildTool(mavis)).toBe(true);

    for (const name of ['read', 'edit', 'write', 'grep', 'glob', 'bash', 'browser', 'mcp__niwa__session_start']) {
      const tool = makeTool(name);
      expect(isPtcDirectTool(tool)).toBe(false);
      expect(isPtcChildTool(tool)).toBe(true);
    }
  });

  it('blocks direct-only tools and direct mavis commands inside run_code', () => {
    for (const name of ['ask_user', 'tool_search', 'task', 'advisor', 'run_code', 'EnterPlanMode', 'wrap_up']) {
      const decision = evaluatePtcChildTargetPolicy({ name, tool: makeTool(name) });
      expect(decision).toEqual({
        block: true,
        reason: `PTC cannot invoke ${name} programmatically.`,
      });
    }
    expect(
      evaluatePtcChildTargetPolicy({ name: 'mavis', args: { command: 'session send' }, tool: makeTool('mavis') }),
    ).toEqual({
      block: true,
      reason: 'PTC cannot invoke this mavis command programmatically.',
    });
    expect(
      evaluatePtcChildTargetPolicy({ name: 'mavis', args: { command: 'agent create' }, tool: makeTool('mavis') }),
    ).toEqual({
      block: true,
      reason: 'PTC cannot invoke this mavis command programmatically.',
    });
    expect(
      evaluatePtcChildTargetPolicy({ name: 'mavis', args: { command: 'agent list' }, tool: makeTool('mavis') }),
    ).toBeUndefined();
    expect(
      evaluatePtcChildTargetPolicy({ name: 'read', args: { value: 'a.ts' }, tool: makeTool('read') }),
    ).toBeUndefined();
  });

  it('blocks direct mcp_invoke and direct calls to hidden PTC child tools (0.9.4)', () => {
    const ptcChildTools = [makeTool('read'), makeTool('bash'), makeTool('mavis')];
    const visibleTools = [makeTool('run_code'), makeTool('ask_user'), makeTool('tool_search'), makeTool('mavis')];

    expect(evaluatePtcDirectToolPolicy({ name: 'read' }, ptcChildTools)).toEqual({
      block: true,
      reason: 'read is only callable inside run_code in a PTC turn: await tools.read(args).',
    });
    expect(evaluatePtcDirectToolPolicy({ name: 'mcp_invoke' }, ptcChildTools)).toEqual({
      block: true,
      reason: PTC_MCP_INVOKE_REFUSAL_MESSAGE,
    });
    expect(evaluatePtcDirectToolPolicy({ name: 'ask_user' }, ptcChildTools)).toBeUndefined();
    expect(evaluatePtcDirectToolPolicy({ name: 'run_code' }, ptcChildTools)).toBeUndefined();
    expect(evaluatePtcDirectToolPolicy({ name: 'mavis' }, ptcChildTools)).toBeUndefined();

    // Unified hook evaluator dispatches on parentToolCallId.
    expect(
      evaluatePtcChildToolPolicy({
        context: { toolCall: { id: 'c1', name: 'read' } as never, args: {} },
        tools: visibleTools,
        ptcChildTools,
      })?.block,
    ).toBe(true);
    expect(
      evaluatePtcChildToolPolicy({
        context: { toolCall: { id: 'c1b', name: 'mcp_invoke' } as never, args: {} },
        tools: visibleTools,
        ptcChildTools,
      })?.block,
    ).toBe(true);
    expect(
      evaluatePtcChildToolPolicy({
        context: { toolCall: { id: 'c2', name: 'ask_user' } as never, args: {}, parentToolCallId: 'rc-1' },
        tools: visibleTools,
        ptcChildTools,
      })?.block,
    ).toBe(true);
    expect(
      evaluatePtcChildToolPolicy({
        context: { toolCall: { id: 'c3', name: 'read' } as never, args: {}, parentToolCallId: 'rc-1' },
        tools: visibleTools,
        ptcChildTools,
      }),
    ).toBeUndefined();
    // Native turn (no ptcChildTools) never blocks.
    expect(
      evaluatePtcChildToolPolicy({
        context: { toolCall: { id: 'c4', name: 'read' } as never, args: {} },
        tools: [makeTool('read')],
      }),
    ).toBeUndefined();
  });
});

describe('PTC cross-branch integration: background bash ctx + large deferred MCP (niwa) + mergeSearchableTools', () => {
  it('propagates canConsumeBackgroundBashOutput and allowBashAutoPromotion into run_code nestedCtx', async () => {
    let seenCtx: Record<string, unknown> | undefined;
    const bashTool: RuntimeTool = {
      def: {
        name: 'bash',
        description: 'Run a shell command',
        schema: Type.Object({
          command: Type.String(),
          run_in_background: Type.Optional(Type.Boolean()),
        }),
      },
      impl: {
        execute: async (ctx, input) => {
          seenCtx = { ...ctx } as Record<string, unknown>;
          return {
            tool_name: 'bash',
            text: JSON.stringify({ input, canBg: ctx.canConsumeBackgroundBashOutput }),
            content: [
              {
                type: 'text',
                text: JSON.stringify({ input, canBg: ctx.canConsumeBackgroundBashOutput }),
              },
            ],
          };
        },
      },
      source: 'builtin',
    };

    const llmModel = { provider: 'minimax', id: 'MiniMax-M2.5', contextWindow: 200_000 };
    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses-bg-bash',
      llmModel,
      beta: { runCode: true },
      sources: {
        nativeTools: [bashTool, makeTool('task_output')],
        mcpEntries: [],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
    });

    const runCode = catalog.tools.find((tool) => tool.def.name === 'run_code')!;
    const res = await runCode.impl.execute(
      {
        sessionId: 'ses-bg-bash',
        turnId: 't-bg',
        toolCallId: 'rc-bg',
        canConsumeBackgroundBashOutput: true,
        allowBashAutoPromotion: true,
      },
      {
        code: `return await tools.bash({ command: "sleep 1", run_in_background: true });`,
      } as never,
    );
    expect(res.isError, res.text).toBeUndefined();
    expect(seenCtx).toMatchObject({
      sessionId: 'ses-bg-bash',
      turnId: 't-bg',
      parentToolCallId: 'rc-bg',
      canConsumeBackgroundBashOutput: true,
      allowBashAutoPromotion: true,
    });
    expect(seenCtx?.nestedToolEvents).toBeUndefined();
  }, 30_000);

  it('defers a 150-tool niwa server via default perServerMaxInlineTools while keeping small MCP inline and searchable plugin tools merged on a PTC turn', async () => {
    const llmModel = { provider: 'minimax', id: 'MiniMax-M2.5', contextWindow: 200_000 };
    const niwaEntries: McpToolEntry[] = [];
    const groups = ['session', 'forge', 'task', 'memory', 'workflow'];
    for (let i = 0; i < 150; i += 1) {
      const group = groups[i % groups.length]!;
      const toolName = `mcp__niwa__${group}_action_${i}`;
      niwaEntries.push({
        tool: makeTool(toolName, { description: `Niwa ${group} operation #${i}` }),
        source: 'configured',
        serverName: 'niwa',
      });
    }
    const smallEntries: McpToolEntry[] = [
      { tool: makeTool('mcp__tiny__ping', { description: 'Tiny ping tool' }), source: 'configured', serverName: 'tiny' },
      { tool: makeTool('mcp__tiny__status', { description: 'Tiny status tool' }), source: 'configured', serverName: 'tiny' },
      { tool: makeTool('mcp__tiny__echo', { description: 'Tiny echo tool' }), source: 'configured', serverName: 'tiny' },
    ];

    const pluginAppTool: RuntimeTool = {
      ...makeTool('app_plugin_lookup', { description: 'Searchable plugin app lookup' }),
      def: {
        ...makeTool('app_plugin_lookup', { description: 'Searchable plugin app lookup' }).def,
        loading: 'on_demand',
      },
    };
    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses-ptc-niwa',
      llmModel,
      beta: { runCode: true },
      config: { servers: { pluginmcp: 'deferred' } },
      // Default config (default modelWhitelist=['*'], perServerMaxInlineTools=16)
      sources: {
        nativeTools: [makeTool('read'), makeTool('bash'), makeTool('ask_user')],
        mcpEntries: [...niwaEntries, ...smallEntries],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      desktopCapabilities: {
        revision: 'rev-1',
        plugins: [{ name: 'pluginapp', source: 'local', appProviders: ['pluginapp'] }],
        skills: [],
        runtimeTools: [pluginAppTool],
        runtimeToolBindings: [
          {
            kind: 'mcp',
            source: 'pluginmcp',
            pluginName: 'pluginapp',
            toolMode: 'tool_search',
            tool: pluginAppTool,
          },
        ],
      },
    });

    // Top-level tools: ONLY run_code + direct control tools (ask_user, tool_search).
    const topLevelNames = catalog.tools.map((t) => t.def.name);
    expect(topLevelNames).toEqual(['run_code', 'ask_user', 'tool_search']);
    expect(topLevelNames).not.toContain('mcp_invoke');
    expect(topLevelNames).not.toContain('read');
    expect(topLevelNames).not.toContain('bash');
    expect(topLevelNames).not.toContain('mcp__tiny__ping');
    expect(topLevelNames).not.toContain('mcp__niwa__session_action_0');
    expect(topLevelNames).not.toContain('app_plugin_lookup');

    // run_code description includes inline working + small MCP tools, EXCLUDES all 150 niwa schemas & searchable plugin tool.
    const runCode = catalog.tools[0]!;
    expect(runCode.def.description).toContain('"mcp__tiny__ping"');
    expect(runCode.def.description).toContain('"read"');
    expect(runCode.def.description).not.toContain('mcp__niwa__session_action_0');
    expect(runCode.def.description).not.toContain('mcp__niwa__workflow_action_149');
    expect(runCode.def.description).not.toContain('app_plugin_lookup');

    // userPromptPrefix includes PTC reminder, deferred server outline for niwa, and PTC wording (no mcp_invoke).
    expect(catalog.userPromptPrefix).toContain('PTC is enabled for this turn.');
    expect(catalog.userPromptPrefix).toContain('niwa (150 tools:');
    expect(catalog.userPromptPrefix).toContain('await tools.<name>(args)');
    expect(catalog.userPromptPrefix).not.toContain('`mcp_invoke`');

    // tool_search discovers BOTH deferred niwa tools AND searchable plugin app tools, with PTC wording.
    const toolSearch = catalog.tools.find((t) => t.def.name === 'tool_search')!;
    expect(toolSearch.def.description).toContain('inside run_code');
    expect(toolSearch.def.description).not.toContain('mcp_invoke');
    const searchRes = await toolSearch.impl.execute(
      { sessionId: 'ses-ptc-niwa', turnId: 't1', toolCallId: 'ts-1' },
      { query: 'workflow_action_149' } as never,
    );
    expect(searchRes.text).toContain('mcp__niwa__workflow_action_149');
    const pluginSearchRes = await toolSearch.impl.execute(
      { sessionId: 'ses-ptc-niwa', turnId: 't1', toolCallId: 'ts-2' },
      { query: 'plugin app lookup' } as never,
    );
    expect(pluginSearchRes.text).toContain('app_plugin_lookup');

    // Executing run_code can call deferred niwa tool, searchable plugin app tool, AND inline tiny-server tool.
    const execRes = await runCode.impl.execute(
      { sessionId: 'ses-ptc-niwa', turnId: 't1', toolCallId: 'rc-niwa' },
      {
        code: `
          const deferredOut = await tools.mcp__niwa__workflow_action_149({ value: "run-42" });
          const pluginOut = await tools.app_plugin_lookup({ value: "plug-1" });
          const inlineOut = await tools.mcp__tiny__ping({ value: "pong" });
          return { deferredOut, pluginOut, inlineOut };
        `,
      } as never,
    );
    expect(execRes.isError, execRes.text).toBeUndefined();
    const out = JSON.parse(execRes.text.split('Output:\n')[1] ?? '') as {
      deferredOut: string;
      pluginOut: string;
      inlineOut: string;
    };
    expect(JSON.parse(out.deferredOut)).toEqual({
      tool: 'mcp__niwa__workflow_action_149',
      input: { value: 'run-42' },
    });
    expect(JSON.parse(out.pluginOut)).toEqual({
      tool: 'app_plugin_lookup',
      input: { value: 'plug-1' },
    });
    expect(JSON.parse(out.inlineOut)).toEqual({
      tool: 'mcp__tiny__ping',
      input: { value: 'pong' },
    });
  }, 30_000);
});

describe('resolveCodemodeWorker precedence and fileURLToPath handling', () => {
  it('gives explicit caller workerUrl precedence over process.argv[1] sibling and decodes escaped spaces', () => {
    const argv1 = '/bundled/dist/mcoded.js';
    const explicitDir = '/Applications/My App/Resources/app.asar.unpacked/dist';
    const explicitWorkerUrl = pathToFileURL(path.join(explicitDir, 'codemode-worker.js'));
    const explicitWasm = path.join(explicitDir, 'quickjs.wasm');
    const bundledWorker = path.join('/bundled/dist', 'codemode-worker.js');
    const bundledWasm = path.join('/bundled/dist', 'quickjs.wasm');

    const existing = new Set([explicitWasm, bundledWorker, bundledWasm]);
    const resolved = resolveCodemodeWorker(explicitWorkerUrl, {
      argv1,
      exists: (p) => existing.has(p),
    });

    expect(resolved.workerUrl?.href).toBe(explicitWorkerUrl.href);
    expect(resolved.wasmPath).toBe(explicitWasm);
  });

  it('resolves Windows file URLs with escaped spaces via fileURLToPath instead of URL.pathname', () => {
    const winWorkerUrl = new URL('file:///C:/Program%20Files/NCode%20App/dist/codemode-worker.js');
    const winWorkerPath = 'C:\\Program Files\\NCode App\\dist\\codemode-worker.js';
    const winWasmPath = 'C:\\Program Files\\NCode App\\dist\\quickjs.wasm';

    const resolved = resolveCodemodeWorker(winWorkerUrl, {
      argv1: 'D:\\other\\mcoded.js',
      pathApi: path.win32,
      urlToPath: (url) => {
        expect(url).toBe(winWorkerUrl);
        return winWorkerPath;
      },
      exists: (p) => p === winWasmPath,
    });

    expect(resolved.workerUrl).toBe(winWorkerUrl);
    expect(resolved.wasmPath).toBe(winWasmPath);
  });

  it('falls back to process.argv[1] bundled sibling when no explicit workerUrl is supplied', () => {
    const argv1 = '/opt/ncode/dist/mcoded.js';
    const bundledWorker = path.join('/opt/ncode/dist', 'codemode-worker.js');
    const bundledWasm = path.join('/opt/ncode/dist', 'quickjs.wasm');
    const existing = new Set([bundledWorker, bundledWasm]);

    const resolved = resolveCodemodeWorker(undefined, {
      argv1,
      exists: (p) => existing.has(p),
    });

    expect(resolved.workerUrl?.href).toBe(pathToFileURL(bundledWorker).href);
    expect(resolved.wasmPath).toBe(bundledWasm);
  });
});
