import { describe, expect, it, vi } from 'vitest';
import type { RuntimeTool, ToolResult } from '@mavis/agent-core/tools';

import type { HostCapabilityReferenceTarget } from './contracts.js';
import { HostCapabilityRegistry } from './registry.js';
import { withHostSkillContractContext, withHostSkillContracts } from './skill-disclosure.js';

function makeTool(name: string, execute?: RuntimeTool['impl']['execute']): RuntimeTool {
  return {
    def: {
      name,
      description: `${name} tool`,
      schema: { type: 'object', properties: {} } as never,
    },
    impl: {
      execute:
        execute ??
        (async () => ({
          tool_name: name,
          text: 'ok',
          content: [{ type: 'text', text: 'ok' }],
        })),
    },
  };
}

function makeSkillResult(skill: string): ToolResult {
  return {
    tool_name: 'skill',
    text: `Skill body for ${skill}`,
    content: [{ type: 'text', text: `Skill body for ${skill}` }],
    details: {
      kind: 'skill',
      source: 'desktop-plugin',
      found: true,
      readable: true,
      skill,
    },
  };
}

describe('HostCapabilityRegistry discoverySkills and skill-disclosure deduplication', () => {
  it('attaches discoverySkills metadata onto on-demand host tools in PTC mode', () => {
    const browserTool = makeTool('browser_open');
    const registry = new HostCapabilityRegistry([
      {
        capability: { id: 'host.browser', version: 1 },
        selectTarget: (tools) => tools.find((tool) => tool.def.name === 'browser_open'),
        discoverViaSkill: true,
      },
    ]);

    const prepared = registry.prepare({
      tools: [browserTool],
      bindings: [
        {
          pluginName: 'browser-plugin',
          packageDigest: 'sha256:test',
          bindingId: 'binding-1',
          logicalToolName: 'browser_open',
          toolRef: 'host:browser_open',
          hostCapability: { id: 'host.browser', version: 1 },
          requiredSkillRuntimeNames: ['browser-control', 'web-nav'],
          allowedSurfaces: ['interactive'],
        },
      ],
      surface: 'interactive',
      availableSkillRuntimeNames: new Set(['browser-control', 'web-nav']),
      ptc: true,
    });

    const exposed = prepared.publicTools.find((tool) => tool.def.name === 'browser_open');
    expect(exposed).toBeDefined();
    expect(exposed?.def.loading).toBe('on_demand');
    expect(exposed?.def.discoverySkills).toEqual(['browser-control', 'web-nav']);
  });

  it('binds the contract observation to the wrapped skill tool and deduplicates already-disclosed contracts', async () => {
    const skillTool = makeTool('skill', async (_ctx, input) =>
      makeSkillResult((input as { name: string }).name),
    );
    const targetTool = makeTool('browser_open');
    const references = new Map<string, HostCapabilityReferenceTarget>([
      [
        'host:browser_open',
        {
          tool: targetTool,
          pluginName: 'browser-plugin',
          requiredSkillRuntimeNames: ['browser-control'],
          inputSchema: { type: 'object', properties: { url: { type: 'string' } } } as never,
        },
      ],
    ]);

    const wrappedTools = withHostSkillContracts([skillTool], references, { ptc: true });
    const wrappedSkill = wrappedTools[0]!;
    const toolContext = { sessionId: 's1', turnId: 't1' };
    const bound = withHostSkillContractContext({ tools: wrappedTools, toolContext });
    const hook = bound.hooks?.onLlmCallPreparedHook?.[0];
    expect(hook).toBeDefined();
    const unbound = { tools: [targetTool], toolContext };
    expect(withHostSkillContractContext(unbound)).toBe(unbound);

    // First load discloses ## Host tool contracts.
    const first = await wrappedSkill.impl.execute(
      bound.toolContext,
      { name: 'browser-control' } as never,
    );
    expect(first.text).toContain('## Host tool contracts');
    expect(first.details?.hostToolContracts).toHaveLength(1);

    // Syncing prepared LLM context containing that toolResult suppresses duplicate disclosure.
    await hook!({
      sessionId: 's1',
      turnId: 't1',
      phase: 'iteration',
      scope: 'agent',
      model: {} as never,
      systemPrompt: '',
      tools: [],
      thinkingLevel: 'off',
      messages: [
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'skill',
          content: first.content,
          isError: false,
          timestamp: 1,
        } as never,
      ],
    });

    const second = await wrappedSkill.impl.execute(
      bound.toolContext,
      { name: 'browser-control' } as never,
    );
    expect(second.text).not.toContain('## Host tool contracts');
    expect(second.details?.hostToolContracts).toBeUndefined();

    // After compaction removes the earlier toolResult from prepared messages, contracts are disclosed again.
    await hook!({
      sessionId: 's1',
      turnId: 't1',
      phase: 'iteration',
      scope: 'agent',
      model: {} as never,
      systemPrompt: '',
      tools: [],
      thinkingLevel: 'off',
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'compacted summary' }],
          timestamp: 2,
        } as never,
      ],
    });

    const afterCompaction = await wrappedSkill.impl.execute(
      bound.toolContext,
      { name: 'browser-control' } as never,
    );
    expect(afterCompaction.text).toContain('## Host tool contracts');
    expect(afterCompaction.details?.hostToolContracts).toHaveLength(1);
  });

  it('does not deduplicate contracts from errored toolResult messages', async () => {
    const execute = vi.fn(async () => makeSkillResult('browser-control'));
    const skillTool = makeTool('skill', execute);
    const references = new Map<string, HostCapabilityReferenceTarget>([
      [
        'host:browser_open',
        {
          tool: makeTool('browser_open'),
          pluginName: 'browser-plugin',
          requiredSkillRuntimeNames: ['browser-control'],
          inputSchema: { type: 'object', properties: {} } as never,
        },
      ],
    ]);

    const wrappedTools = withHostSkillContracts([skillTool], references);
    const bound = withHostSkillContractContext({
      tools: wrappedTools,
      toolContext: { sessionId: 's1', turnId: 't1' },
    });
    const hook = bound.hooks!.onLlmCallPreparedHook![0]!;

    await hook({
      sessionId: 's1',
      turnId: 't1',
      phase: 'initial',
      scope: 'agent',
      model: {} as never,
      systemPrompt: '',
      tools: [],
      thinkingLevel: 'off',
      messages: [
        {
          role: 'toolResult',
          toolCallId: 'call-err',
          toolName: 'skill',
          isError: true,
          content: [
            {
              type: 'text',
              text: '## Host tool contracts\nNote\n[{"tool_ref":"host:browser_open"}]',
            },
          ],
          timestamp: 1,
        } as never,
      ],
    });

    const res = await wrappedTools[0]!.impl.execute(
      bound.toolContext,
      { name: 'browser-control' } as never,
    );
    expect(res.text).toContain('## Host tool contracts');
  });
});
