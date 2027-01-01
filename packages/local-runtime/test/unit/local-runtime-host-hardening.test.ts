import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getConfig,
  getConfigPath,
  loadConfigFromFile,
  resetConfig,
  setLegacyByokProviderMigrationEnabled,
  setManagedPresetBaseUrlSyncEnabled,
  TOOL_SETTING_CONFIG_FIELDS,
} from '@mavis/config';
import yaml from 'js-yaml';

import { inferNameResolutionSource } from '../../src/agent/subagent-telemetry.js';
import { LocalRuntimeApiHost } from '../../src/api/host.js';
import { json } from '../../src/api/host-helpers.js';
import { LocalApiAgentRoutes } from '../../src/api/routes/agents.js';
import { admitBackgroundTask } from '../../src/background-task/lifecycle.js';
import type { LocalRuntimeConfig } from '../../src/config/types.js';
import { updateLocalConfigFile } from '../../src/config/update.js';
import { resolveLocalPermissionService } from '../../src/permissions/service.js';
import { closeLocalRuntimeDb } from '../../src/persistence/db.js';

describe('LocalRuntimeApiHost startup & stop hardening', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfig();
    for (const dir of tempDirs.splice(0)) {
      closeLocalRuntimeDb(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('never modifies user shell profiles on startup while keeping managed bin in process PATH', async () => {
    const homeDir = makeTempDir('ncode-home-');
    const dataDir = makeTempDir('ncode-data-');
    const zshrc = join(homeDir, '.zshrc');
    const bashrc = join(homeDir, '.bashrc');
    writeFileSync(zshrc, '# user zshrc\n');
    writeFileSync(bashrc, '# user bashrc\n');
    const originalPath = process.env.PATH;
    vi.stubEnv('HOME', homeDir);

    const host = new LocalRuntimeApiHost({
      runtimeOwnerKind: 'tui',
      configGetter: () => ({ dataDir, provider: {} }),
    });
    try {
      expect(readFileSync(zshrc, 'utf8')).toBe('# user zshrc\n');
      expect(readFileSync(bashrc, 'utf8')).toBe('# user bashrc\n');
      expect((process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')).toContain(
        join(dataDir, 'bin'),
      );
    } finally {
      await host.close();
      process.env.PATH = originalPath;
    }
  });

  it('defaults shellFamily from the local bash shell and accepts widened ShellFamily overrides', async () => {
    const dataDir = makeTempDir('ncode-shell-family-');
    const hostDefault = new LocalRuntimeApiHost({
      runtimeOwnerKind: 'tui',
      configGetter: () => ({ dataDir, provider: {} }),
    });
    const hostExplicit = new LocalRuntimeApiHost({
      runtimeOwnerKind: 'tui',
      shellFamily: 'posix',
      configGetter: () => ({ dataDir, provider: {} }),
    });
    try {
      if (process.platform !== 'win32') {
        expect(hostDefault.shellFamily).toBe('posix');
      }
      expect(hostExplicit.shellFamily).toBe('posix');
      expect(resolveLocalPermissionService(hostExplicit)).toBeDefined();
    } finally {
      await hostDefault.close();
      await hostExplicit.close();
    }
  });

  it.each([
    ['tui', true, true],
    ['tui', false, false],
    ['tui', undefined, false],
    ['electron', true, false],
    ['cli', true, false],
    [undefined, true, false],
  ] as const)(
    'freezes skipWindowsHardSafetyChecks at startup for TUI owners only (%s / %s)',
    async (runtimeOwnerKind, configured, expected) => {
      const dataDir = makeTempDir('ncode-win-safety-');
      const configPath = join(dataDir, 'config.yaml');
      writeFileSync(
        configPath,
        'permissionMode: off\n' +
          (configured === undefined ? '' : `skipWindowsHardSafetyChecks: ${configured}\n`),
      );
      const config = loadConfigFromFile(configPath, { dataDir });
      const host = new LocalRuntimeApiHost({
        runtimeOwnerKind,
        configGetter: () => config,
      });
      try {
        expect(host.skipWindowsHardSafetyChecks).toBe(expected);
        config.skipWindowsHardSafetyChecks = !configured;
        expect(host.skipWindowsHardSafetyChecks).toBe(expected);
        expect(resolveLocalPermissionService(host)).toBeDefined();
      } finally {
        await host.close();
      }
    },
  );

  it('aborts admitted background tasks from the backgroundTaskService stop callback', async () => {
    const dataDir = makeTempDir('ncode-stop-abort-');
    const host = new LocalRuntimeApiHost({
      runtimeOwnerKind: 'tui',
      configGetter: () => ({ dataDir, provider: {} }),
    });
    try {
      const bashTask = await host.backgroundTaskService.create({
        taskId: 'bg_bash_stop_1',
        ownerSessionId: 'sess-stop',
        kind: 'bash',
        status: 'running',
        description: 'long bash',
        createdAt: 1_000,
        updatedAt: 1_000,
      });
      const subagentTask = await host.backgroundTaskService.create({
        taskId: 'bg_subagent_stop_1',
        ownerSessionId: 'sess-stop',
        kind: 'subagent',
        status: 'running',
        description: 'long child',
        createdAt: 1_000,
        updatedAt: 1_000,
      });
      const bashAbort = vi.fn();
      const subagentAbort = vi.fn();
      const bashAdmission = admitBackgroundTask(host, bashAbort);
      bashAdmission.identify(bashTask.taskId);
      const subagentAdmission = admitBackgroundTask(host, subagentAbort);
      subagentAdmission.identify(subagentTask.taskId);

      await host.backgroundTaskService.stop(bashTask.taskId);
      await host.backgroundTaskService.stop(subagentTask.taskId, 'owner requested cancel');

      expect(bashAbort).toHaveBeenCalledWith('Background bash stopped');
      expect(subagentAbort).toHaveBeenCalledWith('owner requested cancel');
      bashAdmission.release();
      subagentAdmission.release();
    } finally {
      await host.close();
    }
  });
});

describe('HTTP JSON sanitization and agent route 5xx redaction', () => {
  it('strips stack keys on error responses while preserving domain stack fields on 2xx and normalizing Error everywhere', async () => {
    const err = new Error('sensitive backend details');
    const errorResponse = json(
      {
        ok: false,
        stack: 'Error: leaked top-level\n    at secret.ts:1',
        nested: { err, stack: 'Error: leaked nested\n    at secret.ts:2', kept: 'value' },
      },
      { status: 500 },
    );
    const parsedError = (await errorResponse.json()) as Record<string, unknown>;
    expect(parsedError).toEqual({
      ok: false,
      nested: {
        err: { name: 'Error', message: 'sensitive backend details' },
        kept: 'value',
      },
    });
    expect(JSON.stringify(parsedError)).not.toContain('secret.ts');

    const okResponse = json({
      ok: true,
      stack: 'typescript',
      nested: { err, stack: 'node', kept: 'value' },
    });
    const parsedOk = (await okResponse.json()) as Record<string, unknown>;
    expect(parsedOk).toEqual({
      ok: true,
      stack: 'typescript',
      nested: {
        err: { name: 'Error', message: 'sensitive backend details' },
        stack: 'node',
        kept: 'value',
      },
    });
    expect(JSON.stringify(parsedOk)).not.toContain(err.stack ?? 'Error:');
  });

  it('redacts 5xx errors in LocalApiAgentRoutes.createLocalAgent while preserving 4xx errors', async () => {
    const makeRoutes = (errorToThrow: unknown) =>
      new LocalApiAgentRoutes({
        controller: {} as never,
        agentRuntimePort: {
          getAgent: async () => ({ agent: undefined }),
          createAgent: async () => {
            throw errorToThrow;
          },
        } as never,
        runtimeMode: 'clean',
        agentName: 'mavis',
        agentDisplayName: 'Mavis',
        configGetter: () => ({ dataDir: '/tmp/unused', provider: {} }),
        nowMs: () => 1_000,
        resolveDefaultWorkspaceDir: () => '/tmp/unused',
        emitGlobalEvent: () => {},
        onCreateAgentCleanup: () => {},
        onDeleteAgentCleanup: async () => {},
        supportsLegacyOpencode: () => false,
      });

    const serverErr = Object.assign(new Error('sqlite table leaked'), {
      status: 500,
      code: 'DB_ERROR',
    });
    const res500 = await makeRoutes(serverErr).createLocalAgent({ name: 'worker-500' });
    expect(res500.status).toBe(500);
    expect(await res500.json()).toEqual({ error: 'Internal error', code: 'DB_ERROR' });

    const clientErr = Object.assign(new Error('Display name is too long'), {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
    const res400 = await makeRoutes(clientErr).createLocalAgent({ name: 'worker-400' });
    expect(res400.status).toBe(400);
    expect(await res400.json()).toEqual({
      error: 'Display name is too long',
      code: 'VALIDATION_ERROR',
    });
  });
});

describe('local config update hardening and promptSuggestion', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetConfig();
    setLegacyByokProviderMigrationEnabled(true);
    setManagedPresetBaseUrlSyncEnabled(true);
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupConfigFile(): string {
    const root = mkdtempSync(join(tmpdir(), 'ncode-config-update-'));
    tempDirs.push(root);
    const dataDir = join(root, 'profile');
    mkdirSync(dataDir);
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    vi.stubEnv('MINIMAX_DATA_DIR', dataDir);
    vi.stubEnv('__MAVIS_RUNTIME_MANAGED', '0');
    resetConfig();
    setLegacyByokProviderMigrationEnabled(false);
    setManagedPresetBaseUrlSyncEnabled(false);
    const configPath = getConfigPath();
    expect(configPath).toBe(join(dataDir, 'config.yaml'));
    writeFileSync(configPath, '{}\n');
    return configPath;
  }

  it.each([
    'permission.dangerousCommandGateEnabled',
    'sandbox.enabled',
    'sandbox.filesystem.policy.mode',
    'smartCleanup.enabled',
    'advisor.enabled',
    'promptSuggestion.enabled',
    'review.mode',
    'worktreeRefreshBeforeCreate',
  ])('rejects put operations on scalar field %s', async (field) => {
    setupConfigFile();
    await expect(updateLocalConfigFile({ field, put: { bad: true } })).rejects.toThrow(
      `Unsupported config update operation for ${field}`,
    );
  });

  it('supports boolean set for promptSuggestion.enabled and exposes it on LocalRuntimeConfig', async () => {
    const configPath = setupConfigFile();
    const updated = await updateLocalConfigFile({ field: 'promptSuggestion.enabled', set: false });
    const typed: LocalRuntimeConfig = updated.config;
    expect(typed.promptSuggestion?.enabled).toBe(false);
    expect(getConfig().promptSuggestion.enabled).toBe(false);
    expect(yaml.load(readFileSync(configPath, 'utf8'))).toEqual({
      promptSuggestion: { enabled: false },
    });

    await expect(
      updateLocalConfigFile({ field: 'promptSuggestion.enabled', set: 'false' }),
    ).rejects.toThrow('promptSuggestion.enabled must be a boolean');
    await expect(
      updateLocalConfigFile({ field: 'promptSuggestion.killSwitch', set: true }),
    ).rejects.toThrow('Local runtime cannot update config field "promptSuggestion.killSwitch"');
  });

  it('saves every switch of the /tools menu and nothing else in those trees', async () => {
    const configPath = setupConfigFile();
    for (const field of TOOL_SETTING_CONFIG_FIELDS) {
      await updateLocalConfigFile({ field, set: false });
      await expect(updateLocalConfigFile({ field, set: 'false' })).rejects.toThrow(
        `${field} must be a boolean`,
      );
      await expect(updateLocalConfigFile({ field, put: { bad: true } })).rejects.toThrow(
        `Unsupported config update operation for ${field}`,
      );
    }
    expect(yaml.load(readFileSync(configPath, 'utf8'))).toEqual({
      minimaxServices: { enabled: false },
      toolGroups: {
        webSearch: false,
        media: false,
        cloudTools: false,
        webFetch: false,
        subagents: false,
      },
    });
    await expect(updateLocalConfigFile({ field: 'toolGroups.shell', set: true })).rejects.toThrow(
      'Local runtime cannot update config field "toolGroups.shell"',
    );
  });

  it('rejects prototype-pollution keys in field paths and put patches', async () => {
    const configPath = setupConfigFile();
    for (const field of ['beta.__proto__', 'beta.constructor.polluted', 'beta.prototype']) {
      await expect(updateLocalConfigFile({ field, set: true })).rejects.toThrow(
        /Local runtime cannot update config field/,
      );
    }
    const patch = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    await expect(updateLocalConfigFile({ field: 'beta', put: patch })).rejects.toThrow(
      /Local runtime cannot update config field segment/,
    );
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(existsSync(configPath)).toBe(true);
  });
});

describe('subagent telemetry name resolution source', () => {
  it('does not classify arbitrary colon-bearing names as plugin', () => {
    expect(inferNameResolutionSource('my-plugin:helper')).toBe('stable_name');
    expect(inferNameResolutionSource('team:reviewer', 'canonical-reviewer')).toBe(
      'display_name_compat',
    );
    expect(inferNameResolutionSource('agent:custom')).toBe('explicit_agent');
    expect(inferNameResolutionSource('worker')).toBe('canonical_name');
  });
});
