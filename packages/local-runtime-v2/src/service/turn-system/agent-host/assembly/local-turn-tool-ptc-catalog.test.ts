import { describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';
import type { RuntimeTool } from '@mavis/agent-core/tools';

import {
  buildLocalTurnToolCatalog,
  PTC_MCP_INVOKE_REFUSAL_MESSAGE,
} from './local-turn-tool-catalog.js';
import {
  readPtcChildTools,
  readPtcTurnReminder,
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
  const workingToolNames = ['read', 'edit', 'write', 'grep', 'glob', 'bash', 'todowrite', 'browser', 'web_search'];
  const directControlNames = [
    'ask_user',
    'send_to_user',
    'working_state',
    'suggest_task',
    'session_send',
    'request_feature_enable',
    'request_plugin',
    'EnterPlanMode',
    'ExitPlanMode',
    'create_goal',
    'get_goal',
    'update_goal',
    'skill',
    'website_deploy',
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
    // run_code comes first, followed ONLY by direct control tools + mavis.
    expect(topLevelNames[0]).toBe('run_code');
    expect(topLevelNames).toContain('tool_search');
    expect(topLevelNames).toContain('mavis');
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
      expect.arrayContaining([...workingToolNames, 'mavis']),
    );
    const reminder = readPtcTurnReminder(catalog.tools);
    expect(reminder).toContain('PTC is enabled for this turn.');
    expect(reminder).toContain('These tools are only callable inside run_code in this turn:');

    const runCode = catalog.tools[0]!;
    expect(runCode.def.description).toContain('are not top-level tools; calling them directly is rejected');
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
          const mavisList = await tools.mavis({ command: "agent list" });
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
            mavisList,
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
      mavisList: string;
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
    expect(JSON.parse(payload.mavisList)).toEqual({
      tool: 'mavis',
      input: { command: 'agent list' },
    });
    expect(payload.mavisDirectErr).toContain('PTC cannot invoke this mavis command programmatically.');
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

  it('blocks direct top-level calls to child-only tools and mcp_invoke on a PTC turn', () => {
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
