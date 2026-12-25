import { describe, expect, it, vi } from 'vitest';

import { runtimeToolMcpServerOf } from '@mavis/agent-core/tools';
import {
  buildLocalTurnToolCatalog,
  filterLocalTurnCapabilityInventory,
  type AgentHostTurnCapabilityView,
} from '@mavis/harness';
import { OFFICIAL_PLUGIN_MARKETPLACE } from '@mavis/shared';

import { PluginMcpRuntime, type PluginMcpPool } from './runtime.js';
import type { PluginSnapshotMcpServer } from '../plugin/runtime/snapshot-builder.js';

function officialMcpServerEntry(): PluginSnapshotMcpServer {
  return {
    pluginName: 'mcode-browser',
    pluginId: { name: 'mcode-browser', marketplace: OFFICIAL_PLUGIN_MARKETPLACE },
    source: 'OFFICIAL',
    packageContentDigest: 'sha256-synthetic',
    server: {
      name: 'mcode-browser',
      resolvedServer: {
        name: 'mcode-browser',
        transport: { type: 'stdio', command: 'synthetic-browser-mcp', args: [] },
        enabled: true,
        builtin: false,
      },
      declaredTools: [],
      configJson: '{}',
    },
  };
}

describe('PluginMcpRuntime frozen tools with turn tool catalog', () => {
  it('passes real reconciled frozen tools through catalog inventory and assembly without mutating the snapshot', async () => {
    const pool: PluginMcpPool = {
      listTools: vi.fn(async () => [
        {
          name: 'goto',
          description: 'Navigate to URL',
          inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
        },
      ]),
      callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
      disconnect: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
    };
    const runtime = new PluginMcpRuntime({ pool });
    try {
      const reconciled = await runtime.reconcile([officialMcpServerEntry()]);
      expect(reconciled.runtimeTools).toHaveLength(1);
      expect(reconciled.runtimeToolBindings).toHaveLength(1);
      expect(Object.isFrozen(reconciled.runtimeTools[0])).toBe(true);
      expect(Object.isFrozen(reconciled.runtimeToolBindings![0])).toBe(true);

      const snapshotCapabilities: AgentHostTurnCapabilityView = Object.freeze({
        revision: 'r1',
        plugins: Object.freeze([
          Object.freeze({
            name: 'mcode-browser',
            source: 'official' as const,
            appProviders: Object.freeze([]),
          }),
        ]),
        skills: Object.freeze([]),
        runtimeTools: reconciled.runtimeTools,
        runtimeToolBindings: reconciled.runtimeToolBindings!,
      });
      const emptySources = {
        nativeTools: [],
        mcpEntries: [],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      };

      const legacyFirst = filterLocalTurnCapabilityInventory({
        sources: emptySources,
        desktopCapabilities: snapshotCapabilities,
      });
      const legacySecond = filterLocalTurnCapabilityInventory({
        sources: emptySources,
        desktopCapabilities: snapshotCapabilities,
      });
      const restricted = filterLocalTurnCapabilityInventory({
        sources: emptySources,
        desktopCapabilities: snapshotCapabilities,
        builtinToolAllowlist: new Set([]),
        builtinToolServers: new Set(['mcode-browser']),
      });

      for (const result of [legacyFirst, legacySecond, restricted]) {
        const view = result.desktopCapabilities!;
        expect(view.runtimeTools).toHaveLength(1);
        expect(view.runtimeToolBindings).toHaveLength(1);
        expect(view.runtimeToolBindings[0].tool).toBe(view.runtimeTools[0]);
        expect(view.runtimeTools[0].impl).toBe(reconciled.runtimeTools[0].impl);
        expect(runtimeToolMcpServerOf(view.runtimeTools[0])).toBe('mcode-browser');
      }
      expect(runtimeToolMcpServerOf(reconciled.runtimeTools[0])).toBeUndefined();

      const catalog = buildLocalTurnToolCatalog({
        sessionId: 's',
        llmModel: { provider: 'synthetic', id: 'offline', contextWindow: 128_000 },
        sources: emptySources,
        desktopCapabilities: snapshotCapabilities,
        config: { modelWhitelist: ['*'], thresholdPct: 1 },
        env: {},
      });
      expect(catalog.tools.map((entry) => entry.def.name)).toContain(
        reconciled.runtimeTools[0].def.name,
      );
    } finally {
      await runtime.close();
    }
  });
});
