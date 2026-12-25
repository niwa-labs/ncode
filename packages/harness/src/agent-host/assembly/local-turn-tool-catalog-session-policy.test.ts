import { describe, expect, it, vi } from 'vitest';
import type { CodemodeRuntimeToolDeps } from '@mavis/codemode-host';
import { resolveAgentCapabilities } from '@mavis/config';
import { Type } from '@sinclair/typebox';

import { runtimeToolMcpServerOf, type RuntimeTool } from '@mavis/agent-core/tools';
import {
  buildLocalTurnToolCatalog,
  filterLocalTurnCapabilityInventory,
} from './local-turn-tool-catalog.js';
import { exactPluginMcpToolOwners } from './local-turn-plugin-capabilities.js';
import { resolveAdmittedPromptToolNames } from './prompt-tool-admission.js';

interface TestSessionToolPolicy {
  readonly allow: ReadonlySet<string>;
  readonly servers: ReadonlySet<string>;
}

function createSessionToolPolicyRegistry() {
  const bySession = new Map<string, TestSessionToolPolicy>();
  return {
    bind(sessionId: string, allow: readonly string[], _source: string, servers: readonly string[]) {
      bySession.set(sessionId, { allow: new Set(allow), servers: new Set(servers) });
    },
    get(sessionId: string): TestSessionToolPolicy | undefined {
      return bySession.get(sessionId);
    },
  };
}

function sessionToolPolicyAllowsTool(policy: TestSessionToolPolicy, target: RuntimeTool): boolean {
  const server = runtimeToolMcpServerOf(target);
  if (server !== undefined) return policy.servers.has(server);
  return policy.allow.has(target.def.name);
}

// Keep the production catalog and invoker. Feed a single synthetic child call
// at the sandbox boundary so the test needs no bundled worker.
vi.mock('@mavis/codemode-host', () => ({
  createCodemodeRuntimeTool: ({ invoker }: CodemodeRuntimeToolDeps) => ({
    impl: {
      async execute(_ctx: unknown, { code }: { code: string }) {
        const { name, args } = JSON.parse(code);
        return (await invoker.invoke(name, args)).result;
      },
    },
  }),
}));

function tool(name: string): RuntimeTool {
  return {
    def: { name, description: 'Synthetic test tool', schema: Type.Object({}) },
    impl: {
      execute: async () => ({
        tool_name: name,
        text: 'ok',
        content: [{ type: 'text' as const, text: 'ok' }],
      }),
    },
  };
}

const model = { provider: 'synthetic', id: 'offline', contextWindow: 128_000 };

const sources = {
  nativeTools: [tool('read'), tool('bash'), tool('write')],
  mcpEntries: [
    {
      tool: tool('mcp__harness__submit_answer'),
      source: 'configured' as const,
      serverName: 'harness',
    },
    {
      tool: tool('mcp__project__read_file'),
      source: 'configured' as const,
      serverName: 'project',
    },
    {
      tool: tool('mcp__anonymous__orphan'),
      source: 'configured' as const,
    },
    {
      tool: tool('images_understand'),
      source: 'builtin-matrix' as const,
    },
  ],
  threadGoalTools: [tool('update_goal')],
  cuRuntimeAvailable: false,
};

function freezeTool(entry: RuntimeTool): RuntimeTool {
  return Object.freeze({
    ...entry,
    def: Object.freeze({ ...entry.def }),
    impl: Object.freeze({ ...entry.impl }),
  });
}

/** A frozen plugin-host capability view matching `PluginMcpRuntime.reconcile()`. */
function desktopCapabilities() {
  const app = freezeTool(tool('app_notes_search'));
  const harnessTool = freezeTool(tool('mcp__harness__lookup'));
  return Object.freeze({
    revision: 'r1',
    plugins: Object.freeze([
      Object.freeze({ name: 'notes', source: 'local' as const, appProviders: Object.freeze(['notes-app']) }),
    ]),
    skills: Object.freeze([]),
    runtimeTools: Object.freeze([app, harnessTool]),
    runtimeToolBindings: Object.freeze([
      Object.freeze({
        kind: 'app' as const,
        source: 'notes-app',
        pluginName: 'notes',
        toolMode: 'tool_search' as const,
        tool: app,
      }),
      Object.freeze({
        kind: 'mcp' as const,
        source: 'harness',
        pluginName: 'notes',
        toolMode: 'tool_search' as const,
        tool: harnessTool,
      }),
    ]),
  });
}

/** The filtered inventory is the frozen view the turn catalog and Task capture share. */
function inventoryOf(input: Parameters<typeof filterLocalTurnCapabilityInventory>[0]) {
  return filterLocalTurnCapabilityInventory(input);
}

function inventoryNames(input: Parameters<typeof filterLocalTurnCapabilityInventory>[0]) {
  const inventory = inventoryOf(input);
  return {
    native: inventory.nativeTools.map((entry) => entry.def.name),
    mcp: inventory.mcpEntries.map(({ tool: entry }) => entry.def.name),
    goal: inventory.threadGoalTools.map((entry) => entry.def.name),
    desktop: inventory.desktopCapabilities?.runtimeTools.map((entry) => entry.def.name) ?? [],
  };
}

describe('session tool policy catalog exposure', () => {
  it('keeps the allowed built-ins and only the session-supplied servers', () => {
    const names = inventoryNames({
      sources,
      builtinToolAllowlist: new Set(['read']),
      builtinToolServers: new Set(['harness']),
    });
    expect(names.native).toEqual(['read']);
    expect(names.goal).toEqual([]);
    // The supplied server's tool stays; the ambient project server and the
    // provenance-less entry fail closed; the unnamed Matrix tool is gone.
    expect(names.mcp).toEqual(['mcp__harness__submit_answer']);
  });

  it('a named Builtin Matrix tool stays while its siblings go', () => {
    const names = inventoryNames({
      sources,
      builtinToolAllowlist: new Set(['images_understand']),
      builtinToolServers: new Set(['harness']),
    });
    expect(names.native).toEqual([]);
    expect(names.mcp).toEqual(['mcp__harness__submit_answer', 'images_understand']);
  });

  it('no allowlist keeps the legacy inventory, ambient servers included', () => {
    const names = inventoryNames({ sources });
    expect(names.native).toEqual(['read', 'bash', 'write']);
    expect(names.mcp).toEqual([
      'mcp__harness__submit_answer',
      'mcp__project__read_file',
      'mcp__anonymous__orphan',
      'images_understand',
    ]);
    expect(names.goal).toEqual(['update_goal']);
  });

  it('an empty allowlist with no supplied servers exposes none of its own tools', () => {
    const catalog = buildLocalTurnToolCatalog({
      sessionId: 's',
      llmModel: model,
      sources,
      beta: { runCode: true },
      builtinToolAllowlist: new Set([]),
      builtinToolServers: new Set([]),
    });
    expect(catalog.tools.map((entry) => entry.def.name)).toEqual([]);
  });

  it('the run_code gate obeys the policy; legacy keeps it', () => {
    const restricted = buildLocalTurnToolCatalog({
      sessionId: 's',
      llmModel: model,
      sources: { ...sources, mcpEntries: [] },
      beta: { runCode: true },
      builtinToolAllowlist: new Set(['read', 'run_code']),
    });
    const restrictedNames = restricted.tools.map((entry) => entry.def.name);
    expect(restrictedNames).toContain('run_code');

    const unnamed = buildLocalTurnToolCatalog({
      sessionId: 's',
      llmModel: model,
      sources: { ...sources, mcpEntries: [] },
      beta: { runCode: true },
      builtinToolAllowlist: new Set(['read']),
    });
    expect(unnamed.tools.map((entry) => entry.def.name)).not.toContain('run_code');

    const legacy = buildLocalTurnToolCatalog({
      sessionId: 's',
      llmModel: model,
      sources: { ...sources, mcpEntries: [] },
      beta: { runCode: true },
    });
    expect(legacy.tools.map((entry) => entry.def.name)).toContain('run_code');
  });

  it('checks each child against the current session policy through run_code', async () => {
    const registry = createSessionToolPolicyRegistry();
    const sessionId = 'viewer';
    registry.bind(sessionId, ['read', 'write', 'run_code'], 'new-explicit', ['view', 'modify']);
    registry.bind('other', ['write'], 'new-explicit', ['modify']);
    const allowed = registry.get(sessionId)!;
    const view = tool('mcp__view__open_clip');
    const modify = tool('mcp__modify__replace_clip');
    const write = tool('write');
    const modifyHandler = vi.spyOn(modify.impl, 'execute');
    const writeHandler = vi.spyOn(write.impl, 'execute');
    const catalog = buildLocalTurnToolCatalog({
      sessionId,
      llmModel: model,
      sources: {
        ...sources,
        nativeTools: [tool('read'), write],
        mcpEntries: [
          { tool: view, source: 'configured', serverName: 'view' },
          { tool: modify, source: 'configured', serverName: 'modify' },
        ],
      },
      config: { modelWhitelist: ['*'], thresholdPct: 0 },
      env: {},
      beta: { runCode: true },
      builtinToolAllowlist: allowed.allow,
      builtinToolServers: allowed.servers,
      liveSessionToolPolicy: (target) => sessionToolPolicyAllowsTool(registry.get(sessionId)!, target),
    });
    const runner = catalog.tools.find((entry) => entry.def.name === 'run_code')!;
    const call = (name: string, args: object = {}) =>
      runner.impl.execute(
        { sessionId, turnId: 'synthetic-turn' },
        { code: JSON.stringify({ name, args }) } as never,
      );

    registry.bind(sessionId, ['read', 'run_code'], 'load-explicit', ['view']);
    expect((await call('read', { file_path: 'synthetic.mp4' })).tool_name).toBe('read');
    await expect(call('write')).rejects.toThrow('session');
    // Deferred MCP tools are unpacked directly inside run_code under their own names
    // and checked against the live session tool policy.
    expect((await call(view.def.name, {})).tool_name).toBe(view.def.name);
    await expect(call(modify.def.name, {})).rejects.toThrow('session');
    // Inside run_code, mcp_invoke is replaced with the refusal stub.
    const refused = await call('mcp_invoke', { tool_name: view.def.name });
    expect(refused.isError).toBe(true);
    expect(refused.details).toEqual({ ok: false, errorCode: 'INVALID_ARGUMENT' });
    expect(refused.text).toContain('This turn has no mcp_invoke.');
    // Pure upstream PTC: mcp_invoke is omitted from top-level; only run_code + direct tools remain.
    expect(catalog.tools.map((entry) => entry.def.name)).toEqual(['run_code', 'tool_search']);
    expect(modifyHandler).not.toHaveBeenCalled();
    expect(writeHandler).not.toHaveBeenCalled();
    expect(registry.get('other')?.allow.has('write')).toBe(true);
  });

  it('restricted plugin-host surface keeps only the session-supplied server bindings', () => {
    const restricted = inventoryOf({
      sources: { ...sources, nativeTools: [] },
      builtinToolAllowlist: new Set([]),
      builtinToolServers: new Set(['harness']),
      desktopCapabilities: desktopCapabilities(),
    });
    expect(restricted.desktopCapabilities?.runtimeTools.map((entry) => entry.def.name)).toEqual([
      'mcp__harness__lookup',
    ]);
    expect(
      restricted.desktopCapabilities?.runtimeToolBindings.map((binding) => binding.kind),
    ).toEqual(['mcp']);

    // Legacy keeps the whole plugin-host surface.
    const legacy = inventoryOf({
      sources: { ...sources, nativeTools: [] },
      desktopCapabilities: desktopCapabilities(),
    });
    expect(
      legacy.desktopCapabilities?.runtimeTools.map((entry) => entry.def.name).sort(),
    ).toEqual(['app_notes_search', 'mcp__harness__lookup']);
  });

  it('kept MCP tools carry their RAW server identity as the dispatch provenance', () => {
    const frozenConfiguredTool = freezeTool(tool('mcp__my_server__submit_answer'));
    const stampedSources = {
      ...sources,
      mcpEntries: Object.freeze([
        Object.freeze({
          tool: frozenConfiguredTool,
          source: 'configured' as const,
          serverName: 'my server',
        }),
      ]),
    };
    const inventory = inventoryOf({
      sources: stampedSources,
      builtinToolAllowlist: new Set([]),
      builtinToolServers: new Set(['my server']),
    });
    // The stamp holds the CONFIGURED server name, not the projected segment:
    // dispatch matches it against the session's supplied-server set without
    // guessing from the mcp__-prefixed tool name.
    expect(inventory.mcpEntries).toHaveLength(1);
    expect(runtimeToolMcpServerOf(inventory.mcpEntries[0].tool)).toBe('my server');
    expect(runtimeToolMcpServerOf(frozenConfiguredTool)).toBeUndefined();
    expect(inventory.mcpEntries[0].tool.impl).toBe(frozenConfiguredTool.impl);

    // Frozen desktop MCP bindings are stamped cleanly across repeated turns
    // (with and without policy) while sharing one stamped object between
    // `runtimeToolBindings` and `runtimeTools` and never mutating the snapshot.
    const sharedDesktop = desktopCapabilities();
    const rawMcpBinding = sharedDesktop.runtimeToolBindings.find((entry) => entry.kind === 'mcp')!;
    const restricted = inventoryOf({
      sources: { ...sources, nativeTools: [] },
      builtinToolAllowlist: new Set([]),
      builtinToolServers: new Set(['harness']),
      desktopCapabilities: sharedDesktop,
    });
    const legacy = inventoryOf({
      sources: { ...sources, nativeTools: [] },
      desktopCapabilities: sharedDesktop,
    });
    for (const view of [restricted.desktopCapabilities!, legacy.desktopCapabilities!]) {
      const binding = view.runtimeToolBindings.find((entry) => entry.kind === 'mcp')!;
      const runtimeTool = view.runtimeTools.find((entry) => entry.def.name === 'mcp__harness__lookup')!;
      expect(binding.tool).toBe(runtimeTool);
      expect(binding.tool).not.toBe(rawMcpBinding.tool);
      expect(binding.tool.impl).toBe(rawMcpBinding.tool.impl);
      expect(runtimeToolMcpServerOf(runtimeTool)).toBe('harness');
    }
    expect(runtimeToolMcpServerOf(rawMcpBinding.tool)).toBeUndefined();
  });

  it('keeps selectorSummary mcpKept accurate and preserves plugin MCP ownership for frozen tools', () => {
    const sharedDesktop = desktopCapabilities();
    const frozenConfiguredTool = freezeTool(tool('mcp__harness__submit_answer'));
    const inventory = inventoryOf({
      sources: {
        ...sources,
        mcpEntries: [
          Object.freeze({
            tool: frozenConfiguredTool,
            source: 'configured' as const,
            serverName: 'harness',
          }),
        ],
      },
      desktopCapabilities: sharedDesktop,
      agentProfile: {
        capabilityCeiling: resolveAgentCapabilities(),
        trustedBuiltin: true,
        surface: 'interactive',
        configSelection: {
          tools: ['read'],
        },
      },
    });
    expect(inventory.selectorSummary).toMatchObject({
      mcpTotal: 2,
      mcpKept: 2,
      mcpBlockedByServerSelector: 0,
      mcpBlockedByDisallowed: 0,
      mcpBlockedByToolsAllowlist: 0,
      pluginAppTotal: 1,
      pluginAppKept: 1,
    });

    const catalog = buildLocalTurnToolCatalog({
      sessionId: 's',
      llmModel: model,
      sources: { ...sources, nativeTools: [tool('read')], mcpEntries: [] },
      desktopCapabilities: sharedDesktop,
      config: { modelWhitelist: ['*'], thresholdPct: 1 },
      env: {},
    });
    const owners = exactPluginMcpToolOwners(sharedDesktop.runtimeToolBindings, catalog.tools);
    expect(owners.get('mcp__harness__lookup')).toBe('notes');
  });
});

describe('prompt tool admission runtime facts', () => {
  const trustedMain = {
    capabilities: resolveAgentCapabilities(),
    surface: 'interactive' as const,
    trustedBuiltin: true,
    canonicalRole: 'mavis',
    memoryEnabled: true,
    memoryReadAgentNames: ['mavis'],
  };

  it('keeps task and memory for trusted main and forked task children only when admitted', () => {
    const interactive = resolveAdmittedPromptToolNames(trustedMain);
    expect(interactive).toEqual(
      expect.arrayContaining(['read', 'bash', 'grep', 'glob', 'edit', 'write', 'task', 'memory']),
    );
    const taskChild = resolveAdmittedPromptToolNames({
      ...trustedMain,
      surface: 'task-child',
    });
    expect(taskChild).not.toContain('task');
    expect(taskChild).not.toContain('memory');
    const forked = resolveAdmittedPromptToolNames({
      ...trustedMain,
      surface: 'task-child',
      isForkedTask: true,
    });
    expect(forked).toEqual(expect.arrayContaining(['task', 'memory']));
  });

  it('honors session tool policy, external-tools-only, advisor binding, and memory defaults', () => {
    const allowlisted = resolveAdmittedPromptToolNames({
      ...trustedMain,
      builtinToolAllowlist: new Set(['read']),
    });
    expect(allowlisted).toEqual(['read']);
    expect(
      resolveAdmittedPromptToolNames({ ...trustedMain, externalToolsOnly: true }),
    ).toEqual([]);
    expect(
      resolveAdmittedPromptToolNames({
        ...trustedMain,
        memoryEnabled: false,
        advisorBound: false,
      }),
    ).not.toContain('advisor');
    expect(
      resolveAdmittedPromptToolNames({
        ...trustedMain,
        memoryEnabled: false,
        advisorBound: true,
      }),
    ).toContain('advisor');
    const { memoryEnabled: _memoryEnabled, ...withoutMemoryFlag } = trustedMain;
    expect(resolveAdmittedPromptToolNames(withoutMemoryFlag)).toContain('memory');
    expect(
      resolveAdmittedPromptToolNames({
        ...withoutMemoryFlag,
        capabilities: resolveAgentCapabilities({
          features: { mavis: false, delegation: true, webSearch: true },
        }),
      }),
    ).not.toContain('memory');
  });
});
