import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { WebFetchNetworkGuard } from '@mavis/shared/web-fetch-network-guard';
import type { LocalRuntimeConfig } from '../../../infra/config/types.js';
import type { MetricsClient } from '../../../infra/logging/metrics.js';
import { LocalPermissionRuleStore } from '../rules/rules.js';
import { decisionSourceOf } from './decision-attribution.js';
import { LocalPermissionFacade } from './facade.js';

function createTestFacade(options: {
  mode: LocalRuntimeConfig['permissionMode'];
  guard: WebFetchNetworkGuard;
  recordedMetrics?: Array<{ name: string; labels?: Record<string, string> }>;
}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'ncode-v2-web-fetch-perm-'));
  const ruleStore = new LocalPermissionRuleStore(() => dataDir);
  const metricsClient = options.recordedMetrics
    ? ({
        counter: (name: string, _delta: number, labels?: Record<string, string>) => {
          options.recordedMetrics?.push({ name, labels });
        },
        histogram: () => {},
        gauge: () => {},
      } as unknown as MetricsClient)
    : undefined;
  const facade = new LocalPermissionFacade({
    ruleStore,
    pluginHookPermissionStore: {
      effective: async () => ({ rules: [], directories: [] }),
      applyAtomic: async () => {},
      clearSession: async () => {},
    },
    configGetter: () => ({ dataDir, permissionMode: options.mode }) as LocalRuntimeConfig,
    getSessionById: async () => undefined,
    getLocalAgent: async () => undefined,
    webFetchGuard: options.guard,
    metricsClient,
  });
  return {
    facade,
    ruleStore,
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

describe('LocalPermissionFacade (v2) auto mode public web_fetch allow', () => {
  it('allows public GET/HEAD with local_policy_public_allow attribution in auto mode', async () => {
    const metrics: Array<{ name: string; labels?: Record<string, string> }> = [];
    const guard = new WebFetchNetworkGuard({
      dnsCacheTtlMs: 0,
      lookupImpl: async (host) => (host === 'public.example' ? ['93.184.216.34'] : ['10.0.0.1']),
    });
    const { facade, cleanup } = createTestFacade({ mode: 'auto', guard, recordedMetrics: metrics });
    try {
      const raw = await facade.checkPermissionRaw({
        toolName: 'web_fetch',
        input: { url: 'https://public.example/guide' },
      });
      expect(raw.behavior).toBe('allow');
      expect(raw.reason).toBe(
        'Allowed: web_fetch reads a public HTTP(S) URL that resolves outside this device and its private network.',
      );
      expect(decisionSourceOf(raw)).toBe('local_policy_public_allow');

      const checked = await facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'https://public.example/guide', method: ' HEAD ' },
      });
      expect(checked.behavior).toBe('allow');
      expect(
        metrics.some(
          (entry) =>
            entry.name === 'permission_check_total' &&
            entry.labels?.source === 'local_policy_public_allow' &&
            entry.labels?.result === 'allow',
        ),
      ).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('keeps asking in default mode and for private, .localhost, DNS-timeout, and POST requests in auto mode', async () => {
    const guard = new WebFetchNetworkGuard({
      dnsCacheTtlMs: 0,
      lookupImpl: async (host) => {
        if (host === 'public.example') return ['93.184.216.34'];
        if (host === 'timeout.example') throw new Error('timed out');
        return ['10.1.2.3'];
      },
    });
    const defaultCtx = createTestFacade({ mode: 'default', guard });
    const autoCtx = createTestFacade({ mode: 'auto', guard });
    try {
      const defaultRes = await defaultCtx.facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'https://public.example/guide' },
      });
      expect(defaultRes.behavior).toBe('ask');

      for (const input of [
        { url: 'http://127.0.0.1/secret' },
        { url: 'http://svc.localhost/api' },
        { url: 'https://timeout.example/page' },
        { url: 'https://public.example/api', method: 'POST' },
        { url: 'https://user:pass@public.example/private' },
      ]) {
        const res = await autoCtx.facade.checkPermission({ toolName: 'web_fetch', input });
        expect(res.behavior).toBe('ask');
      }
    } finally {
      defaultCtx.cleanup();
      autoCtx.cleanup();
    }
  });

  it('respects explicit whole-tool deny rules and content-specific rules in auto mode', async () => {
    const guard = new WebFetchNetworkGuard({
      dnsCacheTtlMs: 0,
      lookupImpl: async () => ['93.184.216.34'],
    });
    const { facade, ruleStore, cleanup } = createTestFacade({ mode: 'auto', guard });
    try {
      await ruleStore.applyUpdate({
        type: 'addRules',
        source: 'global',
        destination: 'global',
        behavior: 'ask',
        rules: [{ toolName: 'web_fetch', ruleContent: 'public.example' }],
      });
      const askRuleResult = await facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'https://public.example/docs' },
      });
      expect(askRuleResult.behavior).toBe('ask');

      await ruleStore.applyUpdate({
        type: 'addRules',
        source: 'global',
        destination: 'global',
        behavior: 'deny',
        rules: [{ toolName: 'web_fetch' }],
      });
      const denyRuleResult = await facade.checkPermission({
        toolName: 'web_fetch',
        input: { url: 'https://public.example/docs' },
      });
      expect(denyRuleResult.behavior).toBe('deny');
    } finally {
      cleanup();
    }
  });
});
