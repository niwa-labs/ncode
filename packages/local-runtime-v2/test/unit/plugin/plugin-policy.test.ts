import { describe, expect, it } from 'vitest';

import type { ReadPluginPackage } from '../../../src/service/plugin-system/plugin/package/types.js';
import {
  pluginPolicyBlock,
  type PluginPolicy,
} from '../../../src/service/plugin-system/plugin/runtime/plugin-policy.js';
import { PluginSnapshotBuilder } from '../../../src/service/plugin-system/plugin/runtime/snapshot-builder.js';

function pluginPackage(name: string, source: ReadPluginPackage['source']): ReadPluginPackage {
  return {
    source,
    manifestKind: source === 'OFFICIAL' ? 'MINIMAX' : 'AGENT_PLUGINS_V1',
    rootPath: `/tmp/plugins/${name}`,
    manifestPath: 'plugin.json',
    name,
    category: 'Other',
    exampleQueries: [],
    apps: [],
    mcpServers: [],
    skills: [
      {
        name: `${name}-skill`,
        description: 'A skill',
        content: '---\nname: x\ndescription: A skill\n---\nBody.',
        sourcePath: 'skills/x/SKILL.md',
      } as never,
    ],
    hooks: [],
    diagnostics: [],
  } as ReadPluginPackage;
}

const reservations = { skillNames: [], mcpServerNames: [], toolNames: [] };

function snapshotWith(policy: PluginPolicy | undefined) {
  return new PluginSnapshotBuilder(undefined, () => policy).build({
    revision: 'r1',
    officialPackages: [
      { plugin: pluginPackage('shipped', 'OFFICIAL'), contentDigest: 'o1' } as never,
    ],
    localPackages: [
      { plugin: pluginPackage('team-tools', 'LOCAL_AGENT_PLUGIN'), contentDigest: 'l1' },
      { plugin: pluginPackage('other', 'LOCAL_AGENT_PLUGIN'), contentDigest: 'l2' },
    ],
    isLocalEnabled: () => true,
    reservations,
  });
}

const enabledNames = (snapshot: ReturnType<typeof snapshotWith>) =>
  snapshot.enabledPlugins.map((plugin) => plugin.name).sort();

describe('plugin policy in the snapshot', () => {
  it('loads everything without a policy', () => {
    expect(enabledNames(snapshotWith(undefined))).toEqual(['other', 'shipped', 'team-tools']);
    expect(enabledNames(snapshotWith({ forbidden: [], onlyOfficial: false }))).toEqual([
      'other',
      'shipped',
      'team-tools',
    ]);
  });

  it('does not activate a forbidden plugin, compared NFKC and case-insensitively', () => {
    const snapshot = snapshotWith({ forbidden: ['team-tools', 'shipped'], onlyOfficial: false });

    expect(enabledNames(snapshot)).toEqual(['other']);
    expect(snapshot.skills.map((skill) => skill.name)).toEqual(['other-skill']);
    expect(snapshot.diagnostics).toEqual(
      expect.arrayContaining([
        { code: 'LOCAL_PLUGIN_BLOCKED_BY_POLICY', pluginName: 'team-tools' },
        { code: 'OFFICIAL_PLUGIN_BLOCKED_BY_POLICY', pluginName: 'shipped' },
      ]),
    );
    // The blocked local plugin is still listed, so the user can see it, but off.
    expect(snapshot.localPlugins.find((plugin) => plugin.name === 'team-tools')?.enabled).toBe(false);
  });

  it('keeps only official plugins when onlyOfficial is set', () => {
    const snapshot = snapshotWith({ forbidden: [], onlyOfficial: true });

    expect(enabledNames(snapshot)).toEqual(['shipped']);
    expect(snapshot.localPlugins.every((plugin) => plugin.enabled === false)).toBe(true);
  });

  it('reads the policy again at every build', () => {
    let policy: PluginPolicy | undefined;
    const builder = new PluginSnapshotBuilder(undefined, () => policy);
    const input = {
      revision: 'r',
      officialPackages: [],
      localPackages: [
        { plugin: pluginPackage('team-tools', 'LOCAL_AGENT_PLUGIN'), contentDigest: 'l1' },
      ],
      isLocalEnabled: () => true,
      reservations,
    };

    expect(builder.build(input).enabledPlugins).toHaveLength(1);
    policy = { forbidden: ['team-tools'], onlyOfficial: false };
    expect(builder.build(input).enabledPlugins).toHaveLength(0);
  });
});

describe('pluginPolicyBlock', () => {
  it('names the reason', () => {
    const policy = { forbidden: ['bad'], onlyOfficial: true };
    expect(pluginPolicyBlock(policy, ' BAD ', 'official')).toBe('forbidden');
    expect(pluginPolicyBlock(policy, 'fine', 'local')).toBe('only-official');
    expect(pluginPolicyBlock(policy, 'fine', 'official')).toBeUndefined();
    expect(pluginPolicyBlock(undefined, 'bad', 'local')).toBeUndefined();
  });
});
