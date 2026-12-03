import { describe, expect, it } from 'vitest';

import type { PluginAgentRuntimeDefinition, PluginAgentsRegistry } from '@mavis/agent-tools/desktop';
import { resolveLocalTaskAgentTarget } from '../../../../local-runtime/src/api/local-task-subagents.js';
import { substitutePluginTokens } from '../../../src/application/session/task-agent-binding-capture.js';
import {
  createPluginAgentRoster,
  type AgentHostTurnPluginAgent,
} from '../../../src/service/turn-system/agent-host/assembly/turn-capability-lifecycle.js';

function rosterAgent(overrides: Partial<AgentHostTurnPluginAgent> = {}): AgentHostTurnPluginAgent {
  const scopedName = overrides.scopedName ?? 'team-tools:reviewer';
  return {
    name: scopedName,
    sourceKind: 'local',
    scopedName,
    pluginName: 'team-tools',
    agentName: 'reviewer',
    sourceFormat: 'minimax',
    origin: 'local',
    packageDigest: 'digest-1',
    pluginRoot: '/tmp/plugins/team-tools',
    description: 'Reviews patches',
    systemPrompt: 'Review carefully.',
    ...overrides,
  };
}

function declaration(overrides: Partial<PluginAgentRuntimeDefinition> = {}): PluginAgentRuntimeDefinition {
  return {
    pluginName: 'team-tools',
    name: 'team-tools:reviewer',
    agentName: 'reviewer',
    description: 'Reviews patches',
    systemPrompt: 'Review carefully.',
    pluginRoot: '/tmp/plugins/team-tools',
    packageDigest: 'digest-1',
    sourceKind: 'local',
    ...overrides,
  };
}

function makeRegistryStub(agents: readonly PluginAgentRuntimeDefinition[]): PluginAgentsRegistry {
  const norm = (value: string) => value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
  const byScoped = new Map(agents.map((agent) => [norm(agent.name), agent]));
  const byBare = new Map<string, PluginAgentRuntimeDefinition[]>();
  for (const agent of agents) {
    const key = norm(agent.agentName);
    byBare.set(key, [...(byBare.get(key) ?? []), agent]);
  }
  return {
    list: () => [...byScoped.values()],
    resolve: (name) => byScoped.get(norm(name)),
    resolveByBareName: (name) => {
      const bucket = byBare.get(norm(name));
      return bucket?.length === 1 ? bucket[0] : undefined;
    },
  };
}

describe('plugin agent roster', () => {
  it('resolves a scoped name case-, NFKC-, and whitespace-insensitively', () => {
    const roster = createPluginAgentRoster([rosterAgent()]);
    expect(roster.resolve('team-tools:reviewer')?.agentName).toBe('reviewer');
    expect(roster.resolve('  Team-Tools:Reviewer ')?.pluginName).toBe('team-tools');
    expect(roster.resolve('team-tools:missing')).toBeUndefined();
  });

  it('lists all roster entries in registration order', () => {
    const roster = createPluginAgentRoster([
      rosterAgent({ scopedName: 'b:x', name: 'b:x', agentName: 'x' }),
      rosterAgent({ scopedName: 'a:y', name: 'a:y', agentName: 'y' }),
    ]);
    expect(roster.list().map((entry) => entry.scopedName)).toEqual(['b:x', 'a:y']);
  });
});

describe('local task agent target: plugin branch', () => {
  const notFoundError = Object.assign(new Error('Unknown agent'), { code: 'UNKNOWN_AGENT_NAME' });
  function hostWithResolver() {
    const calls: string[] = [];
    return {
      calls,
      host: {
        agentResolver: {
          async resolveAgentReadScope(name: string) {
            calls.push(`scope:${name}`);
            throw notFoundError;
          },
          async resolveAgentWriteTarget(name: string) {
            calls.push(`write:${name}`);
            throw notFoundError;
          },
          async requireExactAgentKey(name: string) {
            calls.push(`key:${name}`);
            throw notFoundError;
          },
          async resolveAgentExecutionTarget(name: string) {
            calls.push(`exec:${name}`);
            throw notFoundError;
          },
        },
      },
    };
  }

  it('resolves a scoped plugin name without touching the persisted roster', async () => {
    const { host, calls } = hostWithResolver();
    const registry = makeRegistryStub([declaration()]);
    const target = await resolveLocalTaskAgentTarget(host, 'team-tools:reviewer', registry);
    expect(target?.source).toBe('plugin');
    expect(target?.resolvedAgentName).toBe('team-tools:reviewer');
    expect(target?.pluginAgent?.systemPrompt).toBe('Review carefully.');
    expect(calls).toEqual([]);
  });

  it('falls back to the registry by bare name after the roster misses', async () => {
    const { host, calls } = hostWithResolver();
    const registry = makeRegistryStub([declaration()]);
    const target = await resolveLocalTaskAgentTarget(host, 'reviewer', registry);
    expect(target?.source).toBe('plugin');
    expect(target?.pluginAgent?.name).toBe('team-tools:reviewer');
    expect(calls.length).toBeGreaterThan(0);
  });

  it('never routes the reserved agent: prefix into the plugin branch', async () => {
    const { host, calls } = hostWithResolver();
    const registry = makeRegistryStub([declaration()]);
    const target = await resolveLocalTaskAgentTarget(host, 'agent:something', registry);
    expect(target).toBeUndefined();
    expect(calls.some((call) => call.startsWith('scope:agent:'))).toBe(true);
  });

  it('returns undefined when nothing matches', async () => {
    const { host } = hostWithResolver();
    const registry = makeRegistryStub([declaration()]);
    expect(await resolveLocalTaskAgentTarget(host, 'nobody', registry)).toBeUndefined();
  });
});

describe('plugin agent prompt tokens', () => {
  it('substitutes the root and data placeholder family', () => {
    const prompt = substitutePluginTokens(
      [
        `root=\u0024{PLUGIN_ROOT}`,
        `claude=\u0024{CLAUDE_PLUGIN_ROOT}`,
        `data=\u0024{PLUGIN_DATA}`,
        `named=\u0024{TEAM_TOOLS_PLUGIN_ROOT}`,
      ].join('\n'),
      { pluginRoot: '/plugins/team-tools', pluginDataDir: '/data/plugins/team-tools' },
    );
    expect(prompt).toContain('root=/plugins/team-tools');
    expect(prompt).toContain('claude=/plugins/team-tools');
    expect(prompt).toContain('data=/data/plugins/team-tools');
    expect(prompt).toContain('named=/plugins/team-tools');
  });
});
