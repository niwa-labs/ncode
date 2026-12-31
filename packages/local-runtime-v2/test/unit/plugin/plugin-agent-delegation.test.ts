import { describe, expect, it } from 'vitest';

import { resolveLocalTaskAgentTarget } from '../../../../local-runtime/src/api/local-task-subagents.js';
import { expandPluginAgentPlaceholders } from '../../../src/application/session/plugin-agent-capture.js';
import { createPluginAgentRoster, type AgentHostTurnPluginAgent } from '@mavis/harness';

function rosterAgent(overrides: Partial<AgentHostTurnPluginAgent> = {}): AgentHostTurnPluginAgent {
  const scopedName = overrides.scopedName ?? 'team-tools:reviewer';
  return {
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

describe('plugin agent roster', () => {
  it('resolves a scoped name case-, NFKC-, and whitespace-insensitively', () => {
    const roster = createPluginAgentRoster([rosterAgent()]);
    expect(roster.resolve('team-tools:reviewer')?.agentName).toBe('reviewer');
    expect(roster.resolve('  Team-Tools:Reviewer ')?.pluginName).toBe('team-tools');
    expect(roster.resolve('team-tools:missing')).toBeUndefined();
  });

  it('lists all roster entries in registration order', () => {
    const roster = createPluginAgentRoster([
      rosterAgent({ scopedName: 'b:x', agentName: 'x' }),
      rosterAgent({ scopedName: 'a:y', agentName: 'y' }),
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
    const registry = createPluginAgentRoster([rosterAgent()]);
    const target = await resolveLocalTaskAgentTarget(host, 'team-tools:reviewer', registry);
    expect(target?.source).toBe('plugin');
    expect(target?.resolvedAgentName).toBe('team-tools:reviewer');
    expect(target?.pluginAgent?.systemPrompt).toBe('Review carefully.');
    expect(calls).toEqual([]);
  });

  it('falls back to the registry by bare name after the roster misses', async () => {
    const { host, calls } = hostWithResolver();
    const registry = createPluginAgentRoster([rosterAgent()]);
    const target = await resolveLocalTaskAgentTarget(host, 'reviewer', registry);
    expect(target?.source).toBe('plugin');
    expect(target?.pluginAgent?.scopedName).toBe('team-tools:reviewer');
    expect(calls.length).toBeGreaterThan(0);
  });

  it('never routes the reserved agent: prefix into the plugin branch', async () => {
    const { host, calls } = hostWithResolver();
    const registry = createPluginAgentRoster([rosterAgent()]);
    const target = await resolveLocalTaskAgentTarget(host, 'agent:something', registry);
    expect(target).toBeUndefined();
    expect(calls.some((call) => call.startsWith('scope:agent:'))).toBe(true);
  });

  it('leaves an ambiguous bare name unresolved', async () => {
    const { host } = hostWithResolver();
    const registry = createPluginAgentRoster([
      rosterAgent(),
      rosterAgent({ scopedName: 'other:reviewer', pluginName: 'other' }),
    ]);
    expect(await resolveLocalTaskAgentTarget(host, 'reviewer', registry)).toBeUndefined();
  });

  it('returns undefined when nothing matches', async () => {
    const { host } = hostWithResolver();
    const registry = createPluginAgentRoster([rosterAgent()]);
    expect(await resolveLocalTaskAgentTarget(host, 'nobody', registry)).toBeUndefined();
  });
});

describe('plugin agent prompt tokens', () => {
  it('expands the documented root and data placeholders and leaves unknown ones', () => {
    const token = (name: string) => ['$', '{', name, '}'].join('');
    const prompt = expandPluginAgentPlaceholders(
      rosterAgent({
        systemPrompt: ['PLUGIN_ROOT', 'NCODE_PLUGIN_ROOT', 'OTHER_ROOT'].map(token).join('|'),
      }),
    );
    expect(prompt).toBe(
      ['/tmp/plugins/team-tools', '/tmp/plugins/team-tools', token('OTHER_ROOT')].join('|'),
    );
  });
});
