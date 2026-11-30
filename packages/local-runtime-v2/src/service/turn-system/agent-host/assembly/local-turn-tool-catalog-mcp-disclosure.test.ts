import { describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';

import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { McpToolEntry } from '@mavis/agent-tools';
import {
  buildLocalTurnToolCatalog,
  resolveLocalMcpDisclosureOptions,
} from './local-turn-tool-catalog.js';

function makeTool(name: string, description = `Tool ${name}`): RuntimeTool {
  return {
    def: { name, description, schema: Type.Object({ id: Type.Optional(Type.String()) }) },
    impl: {
      execute: async () => ({
        tool_name: name,
        text: `executed:${name}`,
        content: [{ type: 'text' as const, text: `executed:${name}` }],
      }),
    },
  };
}

function makeNiwaEntries(): McpToolEntry[] {
  return [
    ...Array.from({ length: 10 }, (_, i) => ({
      tool: makeTool(`mcp__niwa__session_op_${i}`),
      source: 'configured' as const,
      serverName: 'niwa',
    })),
    ...Array.from({ length: 8 }, (_, i) => ({
      tool: makeTool(`mcp__niwa__forge_op_${i}`),
      source: 'configured' as const,
      serverName: 'niwa',
    })),
    ...Array.from({ length: 6 }, (_, i) => ({
      tool: makeTool(`mcp__niwa__task_op_${i}`),
      source: 'configured' as const,
      serverName: 'niwa',
    })),
  ];
}

const model = { provider: 'minimax', id: 'MiniMax-M2.5', contextWindow: 200_000 };

describe('resolveLocalMcpDisclosureOptions defaults and overrides', () => {
  it('defaults modelWhitelist to ["*"] and perServerMaxInlineTools to 16', () => {
    const resolved = resolveLocalMcpDisclosureOptions(undefined, {});
    expect(resolved.enabled).toBe(true);
    expect(resolved.modelWhitelist).toEqual(['*']);
    expect(resolved.perServerMaxInlineTools).toBe(16);
    expect(resolved.deferExternalToolsOnly).toBe(false);
  });

  it('respects explicit empty whitelist, disabled flag, servers, and env overrides', () => {
    expect(resolveLocalMcpDisclosureOptions({ modelWhitelist: [] }, {}).modelWhitelist).toEqual([]);
    expect(resolveLocalMcpDisclosureOptions({ enabled: false }, {}).enabled).toBe(false);
    expect(
      resolveLocalMcpDisclosureOptions(
        {
          servers: { niwa: 'deferred', git: 'inline' },
          perServerMaxInlineTools: 12,
        },
        {},
      ),
    ).toMatchObject({
      perServerMaxInlineTools: 12,
      serverDisclosure: { niwa: 'deferred', git: 'inline' },
    });

    expect(
      resolveLocalMcpDisclosureOptions(undefined, {
        MAVIS_MCP_TOOL_SEARCH_WHITELIST: 'minimax/*,anthropic/*',
        MAVIS_MCP_TOOL_SEARCH_PER_SERVER_MAX_INLINE: '24',
        MCODE_DEFER_MCP: '1',
      }),
    ).toMatchObject({
      modelWhitelist: ['minimax/*', 'anthropic/*'],
      perServerMaxInlineTools: 24,
      deferExternalToolsOnly: true,
    });
  });
});

describe('buildLocalTurnToolCatalog progressive MCP disclosure', () => {
  it('auto-defers a large MCP server by default while keeping small servers inline, with native hint outline', async () => {
    const niwa = makeNiwaEntries();
    const git: McpToolEntry[] = [
      { tool: makeTool('mcp__git__status'), source: 'configured', serverName: 'git' },
      { tool: makeTool('mcp__git__diff'), source: 'configured', serverName: 'git' },
    ];

    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses_default',
      llmModel: model,
      sources: {
        nativeTools: [makeTool('read')],
        mcpEntries: [...niwa, ...git],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      env: {},
    });

    const names = catalog.tools.map((t) => t.def.name);
    expect(names).toContain('read');
    expect(names).toContain('mcp__git__status');
    expect(names).toContain('mcp__git__diff');
    expect(names).toContain('tool_search');
    expect(names).toContain('mcp_invoke');
    expect(names).not.toContain('mcp__niwa__session_op_0');

    expect(catalog.userPromptPrefix).toContain('Deferred MCP servers available via `tool_search`:');
    expect(catalog.userPromptPrefix).toContain('- niwa (24 tools: session_*, forge_*, task_*)');
    expect(catalog.userPromptPrefix).toContain('`mcp_invoke`');
    expect(catalog.userPromptPrefix).not.toContain('await tools.<name>(args)');

    const search = catalog.tools.find((t) => t.def.name === 'tool_search')!;
    const invoke = catalog.tools.find((t) => t.def.name === 'mcp_invoke')!;
    const searchRes = await search.impl.execute(
      { sessionId: 'ses_default', turnId: 't1' },
      { query: 'forge_op_2' },
    );
    expect(searchRes.text).toContain('mcp__niwa__forge_op_2');
    const invokeRes = await invoke.impl.execute(
      { sessionId: 'ses_default', turnId: 't1' },
      { tool_name: 'mcp__niwa__forge_op_2', arguments: {} },
    );
    expect(invokeRes.text).toBe('executed:mcp__niwa__forge_op_2');
  });

  it('renders PTC hint wording with the deferred server outline when beta.runCode is active', () => {
    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses_ptc',
      llmModel: model,
      sources: {
        nativeTools: [makeTool('read')],
        mcpEntries: makeNiwaEntries(),
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      beta: { runCode: true },
      env: {},
    });

    expect(catalog.userPromptPrefix).toContain('- niwa (24 tools: session_*, forge_*, task_*)');
    expect(catalog.userPromptPrefix).toContain('await tools.<name>(args)');
    expect(catalog.userPromptPrefix).not.toContain('`mcp_invoke`');
    const search = catalog.tools.find((t) => t.def.name === 'tool_search')!;
    expect(search.def.description).toContain('await tools.<name>(args)');
  });

  it('defers large and explicitly-deferred session MCP servers under ACP --no-builtin-tools (externalToolsOnly)', async () => {
    const niwa = makeNiwaEntries();
    const git: McpToolEntry[] = [
      { tool: makeTool('mcp__git__status'), source: 'configured', serverName: 'git' },
    ];

    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses_acp_large',
      llmModel: model,
      sources: {
        nativeTools: [],
        mcpEntries: [...niwa, ...git],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
        externalToolsOnly: true,
      },
      beta: { runCode: true },
      env: {},
    });

    const names = catalog.tools.map((t) => t.def.name);
    expect(names).toEqual(['mcp__git__status', 'tool_search', 'mcp_invoke']);
    expect(catalog.userPromptPrefix).toContain('- niwa (24 tools: session_*, forge_*, task_*)');
    expect(catalog.userPromptPrefix).toContain('`mcp_invoke`');

    // Explicit per-server deferral works for small session MCP servers in externalToolsOnly mode too.
    const explicitDeferred = buildLocalTurnToolCatalog({
      sessionId: 'ses_acp_explicit',
      llmModel: model,
      sources: {
        nativeTools: [],
        mcpEntries: [
          {
            tool: makeTool('mcp__niwa__session_start'),
            source: 'configured',
            serverName: 'niwa',
            disclosure: 'deferred',
          },
          ...git,
        ],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
        externalToolsOnly: true,
      },
      env: {},
    });
    expect(explicitDeferred.tools.map((t) => t.def.name)).toEqual([
      'mcp__git__status',
      'tool_search',
      'mcp_invoke',
    ]);
    expect(explicitDeferred.userPromptPrefix).toContain('- niwa (1 tool: session_start)');

    // MCODE_DEFER_MCP=1 applies the token budget threshold even under externalToolsOnly.
    const envOptIn = buildLocalTurnToolCatalog({
      sessionId: 'ses_acp_env',
      llmModel: model,
      sources: {
        nativeTools: [],
        mcpEntries: git,
        threadGoalTools: [],
        cuRuntimeAvailable: false,
        externalToolsOnly: true,
      },
      config: { thresholdPct: 0 },
      env: { MCODE_DEFER_MCP: '1' },
    });
    expect(envOptIn.tools.map((t) => t.def.name)).toEqual(['tool_search', 'mcp_invoke']);
  });

  it('respects explicit disable via enabled: false or modelWhitelist: [] even for large servers', () => {
    const niwa = makeNiwaEntries();
    const disabled = buildLocalTurnToolCatalog({
      sessionId: 'ses_disabled',
      llmModel: model,
      sources: {
        nativeTools: [],
        mcpEntries: niwa,
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      config: { enabled: false },
      env: {},
    });
    expect(disabled.tools).toHaveLength(24);
    expect(disabled.tools.map((t) => t.def.name)).not.toContain('tool_search');

    const emptyWhitelist = buildLocalTurnToolCatalog({
      sessionId: 'ses_empty_wl',
      llmModel: model,
      sources: {
        nativeTools: [],
        mcpEntries: niwa,
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      config: { modelWhitelist: [] },
      env: {},
    });
    expect(emptyWhitelist.tools).toHaveLength(24);
    expect(emptyWhitelist.tools.map((t) => t.def.name)).not.toContain('tool_search');
  });

  it('preserves deferred MCP server outlines when merging searchable plugin app tools', () => {
    const appTool = makeTool('app_notes_search');
    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses_plugin_merge',
      llmModel: model,
      sources: {
        nativeTools: [makeTool('read')],
        mcpEntries: makeNiwaEntries(),
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      desktopCapabilities: {
        revision: 'r1',
        plugins: [{ name: 'notes', source: 'local', appProviders: ['notes-app'] }],
        skills: [],
        runtimeTools: [appTool],
        runtimeToolBindings: [
          { kind: 'app', source: 'notes-app', toolMode: 'tool_search', tool: appTool },
        ],
      },
      env: {},
    });

    expect(catalog.userPromptPrefix).toContain('- niwa (24 tools: session_*, forge_*, task_*)');
    expect(catalog.tools.map((t) => t.def.name)).toContain('tool_search');
    expect(catalog.tools.map((t) => t.def.name)).not.toContain('app_notes_search');
  });
});
