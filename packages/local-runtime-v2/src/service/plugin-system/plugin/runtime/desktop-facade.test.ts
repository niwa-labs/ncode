import { InstalledPluginSource, PluginInstallationPolicy } from '@mavis/protocol/local';
import { describe, expect, it, vi } from 'vitest';

import { PluginDesktopFacade } from './desktop-facade.js';
import type { ReadPluginPackage } from '../package/types.js';

function makePackage(overrides: Partial<ReadPluginPackage> = {}): ReadPluginPackage {
  return {
    name: 'dev-kit',
    displayName: 'Dev Kit',
    description: 'Developer tools',
    rootDir: '/plugins/dev-kit',
    manifestPath: '/plugins/dev-kit/plugin.json',
    category: 'development',
    apps: [],
    mcpServers: [],
    skills: [],
    hooks: [],
    exampleQueries: [],
    diagnostics: [],
    ...overrides,
  } as unknown as ReadPluginPackage;
}

describe('PluginDesktopFacade agentCount and detail agents projection', () => {
  it('exposes numeric agentCount across official and local plugins and agents array in detail', async () => {
    const localWithAgents = makePackage({
      name: 'with-agents',
      agents: [
        {
          name: 'reviewer',
          scopedName: 'with-agents:reviewer',
          description: 'Reviews pull requests',
          content: 'Inspect every diff carefully.',
          sourcePath: 'agents/reviewer/AGENT.md',
        },
      ],
    });
    const localWithoutAgents = makePackage({ name: 'no-agents' });
    const officialWithAgents = makePackage({
      name: 'official-kit',
      agents: [
        {
          name: 'helper',
          scopedName: 'official-kit:helper',
          description: 'Helps',
          content: 'Help.',
          sourcePath: 'agents/helper/AGENT.md',
        },
        {
          name: 'auditor',
          scopedName: 'official-kit:auditor',
          description: 'Audits',
          content: 'Audit.',
          sourcePath: 'agents/auditor/AGENT.md',
        },
      ],
    });
    const officialWithoutPackage = {
      installation: {
        name: 'official-empty',
        installed: true,
        enabled: true,
        installationPolicy: PluginInstallationPolicy.USER_MANAGED,
      },
      plugin: undefined,
    };

    const facade = new PluginDesktopFacade({
      system: {
        forbiddenPluginNames: new Set<string>(),
        currentSnapshot: { enabledPlugins: [], localPlugins: [] },
        listOfficialPluginStates: vi.fn(async () => [
          {
            installation: {
              name: 'official-kit',
              installed: true,
              enabled: true,
              installationPolicy: PluginInstallationPolicy.USER_MANAGED,
            },
            plugin: { ...officialWithAgents, apps: [] },
          },
          officialWithoutPackage,
        ]),
        refreshLocalPluginsForMarketplace: vi.fn(async () => ({
          enabledPlugins: [],
          localPlugins: [
            { id: { name: 'with-agents', marketplace: 'local' }, name: 'with-agents', enabled: true, plugin: localWithAgents },
            { id: { name: 'no-agents', marketplace: 'local' }, name: 'no-agents', enabled: false, plugin: localWithoutAgents },
          ],
        })),
      } as never,
      registryClient: {} as never,
    });

    const installed = await facade.listInstalledPlugins({});
    const byName = new Map(installed.plugins.map((item) => [item.name, item]));
    expect(byName.get('official-kit')?.capabilities.agentCount).toBe(2);
    expect(byName.get('official-empty')?.capabilities.agentCount).toBe(0);
    expect(byName.get('with-agents')?.capabilities.agentCount).toBe(1);
    expect(byName.get('no-agents')?.capabilities.agentCount).toBe(0);

    const detailWithAgents = await facade.getMarketplacePlugin({
      pluginName: 'with-agents',
      source: InstalledPluginSource.LOCAL,
    });
    expect(detailWithAgents.plugin?.summary.capabilities.agentCount).toBe(1);
    expect((detailWithAgents.plugin as Record<string, unknown>)?.['agents']).toEqual([
      {
        name: 'with-agents:reviewer',
        description: 'Reviews pull requests',
        content: 'Inspect every diff carefully.',
      },
    ]);

    const detailWithoutAgents = await facade.getMarketplacePlugin({
      pluginName: 'no-agents',
      source: InstalledPluginSource.LOCAL,
    });
    expect(detailWithoutAgents.plugin?.summary.capabilities.agentCount).toBe(0);
    expect(detailWithoutAgents.plugin).not.toHaveProperty('agents');
  });
});
