import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MODEL_PRESETS,
  getConfig,
  matchesDefaultConfigDocument,
  resetConfig,
  setLegacyByokProviderMigrationEnabled,
  setManagedPresetBaseUrlSyncEnabled,
} from '../src/config.js';
import { loadConfigFromFile } from '../src/file-loader.js';
import { replaceLocalManagedMinimaxProvider } from '../src/local-model-provider-write.js';
import { isLegacyManagedMinimaxProvider } from '../src/provider-auth-mode.js';
import { resolveBuiltinProviderKind } from '../src/provider-auth-mode.js';
import { resolveCustomProviderKind } from '../src/provider-auth-mode.js';

const secret = 'synthetic-preset-sync-secret';
const oldBaseURL = 'https://agent.minimax.io/mavis/api/v1/llm/v1';
const currentProdBaseURL = 'https://code.minimax.io/mavis/api/v1/llm/v1';
const prodRuntimeBaseURL = currentProdBaseURL;
const cnProdRuntimeBaseURL = 'https://code.minimax.cn/mavis/api/v1/llm/v1';
const cnProdPersistedBaseURL = 'https://agent.minimaxi.com/mavis/api/v1/llm/v1';
const presetBaseURL = 'https://matrix-overseas-pre.example.invalid/mavis/api/v1/llm/v1';
const original = yaml.dump({
  logLevel: 'debug',
  provider: { minimax: { options: { baseURL: oldBaseURL, apiKey: secret } } },
  custom_provider: { example: { options: { apiKey: secret }, models: {} } },
});
let root: string;
let file: string;

beforeEach(() => {
  root = fs.mkdtempSync(join(os.tmpdir(), 'managed-preset-sync-'));
  file = join(root, 'config.yaml');
  vi.stubEnv('__MAVIS_RUNTIME_MANAGED', '1');
  vi.stubEnv('__MAVIS_RUNTIME_DATA_DIR', root);
  vi.stubEnv('MINIMAX_DATA_DIR', root);
  vi.stubEnv('MAVIS_REGION', 'en');
  vi.stubEnv('MAVIS_BUILD_ENV', 'staging');
  setLegacyByokProviderMigrationEnabled(false);
  setManagedPresetBaseUrlSyncEnabled(true);
  resetConfig();
  fs.writeFileSync(file, original, { mode: 0o600 });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetConfig();
  setLegacyByokProviderMigrationEnabled(true);
  setManagedPresetBaseUrlSyncEnabled(true);
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each([
  ['default config', () => getConfig()],
  ['explicit config', () => loadConfigFromFile(file, { dataDir: root })],
] as const)('%s preset synchronization', (_name, load) => {
  it('persists the current preset and preserves user settings', () => {
    const config = load();
    expect(config.logLevel).toBe('debug');
    expect(config.provider.minimax?.options).toMatchObject({
      baseURL: presetBaseURL,
      apiKey: secret,
    });
    const persisted = yaml.load(fs.readFileSync(file, 'utf8'));
    expect(persisted).toMatchObject({
      custom_provider: { example: { options: { apiKey: secret } } },
      provider: { minimax: { options: { baseURL: presetBaseURL, apiKey: secret } } },
    });
  });

  it.each(['openSync', 'fchmodSync', 'ftruncateSync'] as const)(
    'loads the effective preset when %s fails without changing the file',
    (operation) => {
      const failure = Object.assign(new Error(secret), { code: 'EPERM' });
      if (operation === 'openSync') {
        const open = fs.openSync;
        vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
          if (flags === 'a' || (typeof flags === 'number' && flags & fs.constants.O_WRONLY)) {
            throw failure;
          }
          return open(path, flags, mode);
        });
      } else {
        vi.spyOn(fs, operation).mockImplementation(() => {
          throw failure;
        });
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const config = load();
      expect(config.logLevel).toBe('debug');
      expect(config.provider.minimax?.options).toMatchObject({
        baseURL: presetBaseURL,
        apiKey: secret,
      });
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('preset baseURL sync skipped'));
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    },
  );

  it('does not hide a failure after the original file has been truncated', () => {
    const failure = new Error('synthetic write failure');
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw failure;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => load()).toThrow(failure);
    expect(warn).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('');
  });

  it('preserves the write error when the original file cannot be verified', () => {
    const failure = new Error('synthetic truncate failure');
    let failed = false;
    vi.spyOn(fs, 'ftruncateSync').mockImplementation(() => {
      failed = true;
      throw failure;
    });
    const read = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
      if (failed && args[0] === file) throw new Error('synthetic read failure');
      return read(...args);
    });
    expect(() => load()).toThrow(failure);
  });
});

it('honors the disabled preset synchronization policy', () => {
  setManagedPresetBaseUrlSyncEnabled(false);
  const truncate = vi.spyOn(fs, 'ftruncateSync');
  expect(getConfig().provider.minimax?.options?.baseURL).toBe(presetBaseURL);
  expect(truncate).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, 'utf8')).toBe(original);
});

it.each([
  ['prod', currentProdBaseURL],
  ['test', presetBaseURL],
] as const)(
  'preserves %s provider policy after a safe sync failure',
  (buildEnv, expectedBaseURL) => {
    vi.stubEnv('MAVIS_BUILD_ENV', buildEnv);
    // A staging endpoint needs syncing in both prod and test builds.
    fs.writeFileSync(file, original.replace(oldBaseURL, presetBaseURL));
    vi.spyOn(fs, 'ftruncateSync').mockImplementation(() => {
      throw new Error('synthetic failure');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = getConfig();
    expect(config.provider.minimax?.options?.baseURL).toBe(expectedBaseURL);
    expect(config.provider.minimax?.options?.apiKey).toBe(secret);
  },
);

it('still reports failure when creating the required initial config', () => {
  fs.unlinkSync(file);
  const failure = Object.assign(new Error('synthetic create failure'), { code: 'EPERM' });
  vi.spyOn(fs, 'openSync').mockImplementation(() => {
    throw failure;
  });
  expect(() => getConfig()).toThrow(failure);
});

it('keeps fresh-install prod config unchanged across restarts and recognized as untouched defaults', () => {
  fs.unlinkSync(file);
  vi.stubEnv('MAVIS_REGION', 'cn');
  vi.stubEnv('MAVIS_BUILD_ENV', 'prod');

  const first = getConfig();
  expect(first.provider.minimax?.options?.baseURL).toBe(
    'https://code.minimax.cn/mavis/api/v1/llm/v1',
  );
  const firstDisk = fs.readFileSync(file, 'utf8');
  expect(firstDisk).toContain('https://agent.minimaxi.com/mavis/api/v1/llm/v1');

  // Simulate an existing installation whose state file is absent: second read must
  // neither rewrite config.yaml nor treat the untouched defaults as user-modified.
  for (const entry of fs.readdirSync(root)) {
    if (entry !== 'config.yaml') fs.rmSync(join(root, entry), { recursive: true, force: true });
  }
  resetConfig();
  const second = getConfig();
  expect(second.provider.minimax?.options?.baseURL).toBe(
    'https://code.minimax.cn/mavis/api/v1/llm/v1',
  );
  expect(fs.readFileSync(file, 'utf8')).toBe(firstDisk);

  // Deleting an untouched default file must recreate it cleanly without a 'missing' issue.
  fs.unlinkSync(file);
  resetConfig();
  expect(getConfig().configIssues).toEqual([]);
});

describe('official model refresh in a shared profile', () => {
  const codeCN = 'https://code.minimax.cn/mavis/api/v1/llm/v1';
  const compatibleCN = 'https://agent.minimaxi.com/mavis/api/v1/llm/v1';
  const agentCN = 'https://agent.minimax.cn/mavis/api/v1/llm/v1';

  it('recognizes an untouched older Desktop default when TUI reads it without lifecycle state', () => {
    vi.stubEnv('MAVIS_REGION', 'cn');
    vi.stubEnv('MAVIS_BUILD_ENV', 'prod');
    fs.unlinkSync(file);
    getConfig();
    const oldDefault = fs.readFileSync(file, 'utf8').replace(compatibleCN, agentCN);
    fs.writeFileSync(file, oldDefault);
    fs.rmSync(join(root, '.config-state.json'));

    setManagedPresetBaseUrlSyncEnabled(false);
    resetConfig();
    expect(getConfig().provider.minimax?.options?.baseURL).toBe(codeCN);
    expect(fs.readFileSync(file, 'utf8')).toBe(oldDefault);

    fs.unlinkSync(file);
    resetConfig();
    expect(getConfig().configIssues).toEqual([]);
  });

  it.each([
    ['cn', codeCN, compatibleCN, codeCN],
    ['cn', agentCN, compatibleCN, codeCN],
    ['cn', compatibleCN, compatibleCN, codeCN],
    ['en', currentProdBaseURL, oldBaseURL, currentProdBaseURL],
    ['en', oldBaseURL, oldBaseURL, currentProdBaseURL],
  ] as const)(
    'keeps %s rollback safe when TUI refreshes from %s',
    async (region, incoming, disk, runtime) => {
      vi.stubEnv('MAVIS_REGION', region);
      vi.stubEnv('MAVIS_BUILD_ENV', 'prod');
      setManagedPresetBaseUrlSyncEnabled(false);
      const snapshot = {
        options: { baseURL: incoming, apiKey: secret },
        models: { 'MiniMax-M4': { name: 'Updated model' } },
      };

      const { config } = await replaceLocalManagedMinimaxProvider(snapshot);

      expect(snapshot.options.baseURL).toBe(incoming);
      expect(config.provider.minimax?.options?.baseURL).toBe(runtime);
      expect(yaml.load(fs.readFileSync(file, 'utf8'))).toMatchObject({
        provider: {
          minimax: { options: { baseURL: disk, apiKey: secret }, models: snapshot.models },
        },
        custom_provider: { example: { options: { apiKey: secret } } },
      });

      setManagedPresetBaseUrlSyncEnabled(true);
      resetConfig();
      expect(getConfig().provider.minimax?.options?.baseURL).toBe(runtime);
    },
  );

  it('publishes a compatible Desktop snapshot before any subsequent config read', async () => {
    vi.stubEnv('MAVIS_BUILD_ENV', 'prod');
    const rename = fs.promises.rename;
    const published: unknown[] = [];
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (to === file) published.push(yaml.load(fs.readFileSync(file, 'utf8')));
    });

    await replaceLocalManagedMinimaxProvider({
      options: { baseURL: currentProdBaseURL, apiKey: secret },
      models: { 'MiniMax-M4': {} },
    });

    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      provider: { minimax: { options: { baseURL: oldBaseURL } } },
    });
  });

  it.each([
    ['prod', '1', 'https://custom.example.com/v1'],
    ['prod', '1', 'https://code.minimax.io.example.com/v1'],
    ['prod', '0', currentProdBaseURL],
    ['test', '1', 'https://localhost:4321/v1'],
    ['staging', '1', presetBaseURL],
  ])('preserves %s snapshot URL (managed=%s) %s', async (env, managed, baseURL) => {
    vi.stubEnv('MAVIS_BUILD_ENV', env);
    vi.stubEnv('__MAVIS_RUNTIME_MANAGED', managed);
    setManagedPresetBaseUrlSyncEnabled(false);

    await replaceLocalManagedMinimaxProvider({ options: { baseURL }, models: {} });

    expect(yaml.load(fs.readFileSync(file, 'utf8'))).toMatchObject({
      provider: { minimax: { options: { baseURL } } },
    });
  });
});

it('recognizes untouched default config documents across all known managed baseURL variants', () => {
  const buildCandidate = (presetKey: 'cn-prod' | 'en-prod', baseURL: string) => {
    const preset = DEFAULT_MODEL_PRESETS[presetKey];
    const minimax = preset.provider.minimax!;
    return {
      logLevel: 'info',
      provider: {
        minimax: {
          ...minimax,
          options: {
            ...minimax.options,
            baseURL,
          },
        },
      },
      defaultModel: preset.defaultModel,
      skipWindowsHardSafetyChecks: false,
      skipParentDeathGuard: false,
    };
  };

  expect(matchesDefaultConfigDocument(buildCandidate('cn-prod', cnProdRuntimeBaseURL))).toBe(true);
  expect(matchesDefaultConfigDocument(buildCandidate('cn-prod', cnProdPersistedBaseURL))).toBe(
    true,
  );
  expect(
    matchesDefaultConfigDocument(
      buildCandidate('cn-prod', 'https://agent.minimax.cn/mavis/api/v1/llm/v1'),
    ),
  ).toBe(true);
  expect(matchesDefaultConfigDocument(buildCandidate('en-prod', prodRuntimeBaseURL))).toBe(true);
  expect(matchesDefaultConfigDocument(buildCandidate('en-prod', oldBaseURL))).toBe(true);
  expect(
    matchesDefaultConfigDocument(
      buildCandidate('en-prod', 'https://custom.example.invalid/mavis/api/v1/llm/v1'),
    ),
  ).toBe(false);
});

describe('providerKind helpers and legacy managed MiniMax recognition', () => {
  it('recognizes both prefixed and bare minimax-legacy provider ids unless pointed at a custom host', () => {
    expect(isLegacyManagedMinimaxProvider('minimax-legacy')).toBe(true);
    expect(isLegacyManagedMinimaxProvider('minimax-legacy-2')).toBe(true);
    expect(isLegacyManagedMinimaxProvider('custom_provider:minimax-legacy')).toBe(true);
    expect(isLegacyManagedMinimaxProvider('custom_provider:minimax-legacy-12')).toBe(true);
    expect(
      isLegacyManagedMinimaxProvider(
        'minimax-legacy',
        'https://agent.minimax.io/mavis/api/v1/llm/v1',
      ),
    ).toBe(true);
    expect(
      isLegacyManagedMinimaxProvider(
        'custom_provider:minimax-legacy-2',
        'https://agent.minimaxi.com/mavis/api/v1/llm/v1',
      ),
    ).toBe(true);

    expect(
      isLegacyManagedMinimaxProvider('minimax-legacy', 'https://proxy.example.invalid/v1'),
    ).toBe(false);
    expect(
      isLegacyManagedMinimaxProvider(
        'custom_provider:minimax-legacy',
        'https://user:pass@agent.minimax.io/v1',
      ),
    ).toBe(false);
    expect(isLegacyManagedMinimaxProvider('minimax')).toBe(false);
    expect(isLegacyManagedMinimaxProvider('minimax-legacy-custom')).toBe(false);
  });

  it('resolves unified custom provider kinds consistently across bare and prefixed legacy keys', () => {
    expect(
      resolveCustomProviderKind({
        providerKey: 'minimax-legacy',
        baseURL: 'https://agent.minimax.cn/mavis/api/v1/llm/v1',
      }),
    ).toBe('minimax-managed');
    expect(
      resolveCustomProviderKind({
        providerKey: 'minimax-legacy-2',
      }),
    ).toBe('minimax-managed');
    expect(
      resolveCustomProviderKind({
        providerKey: 'custom_provider:minimax-legacy',
      }),
    ).toBe('minimax-managed');
    expect(
      resolveCustomProviderKind({
        providerKey: 'minimax-legacy-2',
        baseURL: 'https://proxy.example.invalid/v1',
      }),
    ).toBe('custom');
    expect(
      resolveCustomProviderKind({
        providerKey: 'codex-oauth',
        kind: 'oauth',
      }),
    ).toBe('oauth');
    expect(
      resolveCustomProviderKind({
        providerKey: 'custom-oauth',
        authMode: 'oauth',
      }),
    ).toBe('oauth');
    expect(
      resolveCustomProviderKind({
        providerKey: 'managed-alias',
        authMode: 'managed-login',
      }),
    ).toBe('minimax-managed');
    expect(
      resolveCustomProviderKind({
        providerKey: 'example',
        baseURL: 'https://api.example.invalid/v1',
      }),
    ).toBe('custom');
  });

  it('resolves unified built-in provider kinds across managed-login, minimax_api_key, and oauth', () => {
    expect(
      resolveBuiltinProviderKind({
        authMode: 'managed-login',
        usesMinimaxApiKeyRoute: false,
      }),
    ).toBe('minimax-managed');
    expect(
      resolveBuiltinProviderKind({
        baseURL: 'https://agent.minimax.io/mavis/api/v1/llm/v1',
      }),
    ).toBe('minimax-managed');
    expect(
      resolveBuiltinProviderKind({
        authMode: 'managed-login',
        baseURL: 'https://agent.minimax.io/mavis/api/v1/llm/v1',
        usesMinimaxApiKeyRoute: true,
      }),
    ).toBe('minimax-api-key');
    expect(
      resolveBuiltinProviderKind({
        authMode: 'oauth',
      }),
    ).toBe('oauth');
    expect(
      resolveBuiltinProviderKind({
        authMode: 'api-key',
        baseURL: 'https://api.example.invalid/v1',
      }),
    ).toBe('minimax-api-key');
  });
});

it('rewrites a retired managed minimax-legacy default and clears stale parameters while keeping third-party custom providers untouched', async () => {
  fs.writeFileSync(
    file,
    yaml.dump({
      defaultModel: 'custom_provider:minimax-legacy/retired-model',
      defaultModelVariant: 'thinking',
      defaultModelThinking: { effort: 'high' },
      defaultModelContextWindow: 512_000,
      defaultLightModel: 'custom_provider:minimax-legacy-2/MiniMax-M2.7-highspeed',
      custom_provider: {
        'minimax-legacy': {
          options: { baseURL: 'https://agent.minimax.cn/mavis/api/v1/llm/v1' },
          models: { 'MiniMax-M3.1-Flash': {} },
        },
        'minimax-legacy-2': {
          options: { baseURL: 'https://proxy.example.invalid/v1' },
          models: { 'MiniMax-M2.7-highspeed': {} },
        },
      },
    }),
    { mode: 0o600 },
  );
  resetConfig();

  const result = await replaceLocalManagedMinimaxProvider({
    models: { 'MiniMax-M4': {}, 'MiniMax-M3.1-Flash': {} },
    model_order: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
  });

  expect(result.replacedDefaults).toEqual([
    {
      field: 'defaultModel',
      from: 'custom_provider:minimax-legacy/retired-model',
      to: 'minimax/MiniMax-M4',
    },
  ]);
  const persisted = yaml.load(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  expect(persisted.defaultModel).toBe('minimax/MiniMax-M4');
  expect(persisted.defaultLightModel).toBe(
    'custom_provider:minimax-legacy-2/MiniMax-M2.7-highspeed',
  );
  expect(persisted).not.toHaveProperty('defaultModelVariant');
  expect(persisted).not.toHaveProperty('defaultModelThinking');
  expect(persisted).not.toHaveProperty('defaultModelContextWindow');
});
