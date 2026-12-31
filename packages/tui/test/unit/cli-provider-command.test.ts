import { describe, expect, it, vi } from 'vitest';

import { runMcodeProviderCommand } from '../../src/cli/provider-command.js';
import { McodeProviderApplication } from '../../src/provider/application.js';
import type { McodeProviderRuntimePort, McodeRuntimeProviderView } from '../../src/provider/contract.js';

function createPort(customProviders: readonly McodeRuntimeProviderView[]): McodeProviderRuntimePort {
  return {
    discoverUserModelsCandidate: vi.fn(async () => []),
    listProviderPresets: vi.fn(async () => []),
    getCodexOAuthStatus: vi.fn(async () => ({
      state: 'hidden' as const,
      providerId: 'openai-codex' as const,
    })),
    startCodexOAuthLogin: vi.fn(async () => ({
      state: 'pending' as const,
      providerId: 'openai-codex' as const,
    })),
    cancelCodexOAuthLogin: vi.fn(async () => ({
      state: 'disconnected' as const,
      providerId: 'openai-codex' as const,
    })),
    listUserModelProviders: vi.fn(async () => customProviders),
    getMiniMaxApiKeyStatus: vi.fn(async () => ({ hasApiKey: false })),
    getMiniMaxModelSource: vi.fn(async () => 'token_plan' as const),
    setMiniMaxModelSource: vi.fn(async (source) => source),
    upsertMiniMaxApiKey: vi.fn(async () => undefined),
    createUserModelProvider: vi.fn(async () => undefined),
    saveUserModelProviderCandidate: vi.fn(async () => ({ success: true })),
    updateUserModelProvider: vi.fn(async () => undefined),
    deleteUserModelProvider: vi.fn(async () => undefined),
    testUserModelProvider: vi.fn(async () => ({ success: true, status: { state: 'available' } })),
    testUserModel: vi.fn(async () => ({ success: true, status: { state: 'available' } })),
  };
}

describe('CLI provider list multi-key output', () => {
  const futureUntil = Date.now() + 10 * 60_000;
  const providers: McodeRuntimeProviderView[] = [
    {
      providerId: 'custom_provider:pool',
      name: 'Pool',
      kind: 'custom',
      enabled: true,
      apiFormat: 'openai-completions',
      baseUrl: 'https://pool.example/v1',
      hasApiKey: true,
      maskedApiKey: 'sk-1****aaaa',
      rawApiKey: 'sk-secret-raw-never-print',
      apiKeys: [
        { id: 'k_1111111111', name: 'Primary', masked: 'sk-1****aaaa', enabled: true },
        {
          id: 'k_2222222222',
          name: 'Backup',
          masked: 'sk-2****bbbb',
          enabled: true,
          rest: { reason: 'rate', until: futureUntil, status: 429 },
        },
        { id: 'k_3333333333', masked: `\${THIRD_KEY}`, enabled: false },
      ],
      models: [{ modelId: 'gpt-4.1', selected: true }],
    },
    {
      providerId: 'custom_provider:healthy-pool',
      name: 'Healthy Pool',
      kind: 'custom',
      enabled: true,
      apiFormat: 'openai-completions',
      baseUrl: 'https://healthy.example/v1',
      hasApiKey: true,
      maskedApiKey: 'sk-a****1111',
      apiKeys: [
        { id: 'k_aaaaaaaaaa', masked: 'sk-a****1111', enabled: true },
        { id: 'k_bbbbbbbbbb', masked: 'sk-b****2222', enabled: true },
      ],
      models: [{ modelId: 'gpt-4.1' }],
    },
  ];

  it('renders multi-key counts and resting state in human output without leaking raw secrets', async () => {
    const output = await runMcodeProviderCommand({
      version: '0.1.0',
      request: { action: 'list', json: false },
      createContext: async () => ({
        application: new McodeProviderApplication(createPort(providers)),
        shutdown: vi.fn(async () => undefined),
      }),
    });

    expect(output).toContain('custom_provider:pool\tactive\t3 API keys (1 resting)');
    expect(output).toContain('custom_provider:healthy-pool\tenabled\t2 API keys');
    expect(output).not.toContain('sk-secret-raw-never-print');
  });

  it('includes masked apiKeys and resting state in --json output without raw secrets', async () => {
    const rawJson = await runMcodeProviderCommand({
      version: '0.1.0',
      request: { action: 'list', json: true },
      createContext: async () => ({
        application: new McodeProviderApplication(createPort(providers)),
        shutdown: vi.fn(async () => undefined),
      }),
    });

    expect(rawJson).not.toContain('sk-secret-raw-never-print');
    const parsed = JSON.parse(rawJson) as {
      providers: Array<{
        providerId: string;
        apiKeys?: Array<{ id: string; masked: string; enabled: boolean; rest?: { reason: string; until: number } }>;
      }>;
    };
    const pool = parsed.providers.find((entry) => entry.providerId === 'custom_provider:pool');
    expect(pool?.apiKeys).toEqual([
      { id: 'k_1111111111', name: 'Primary', masked: 'sk-1****aaaa', enabled: true },
      {
        id: 'k_2222222222',
        name: 'Backup',
        masked: 'sk-2****bbbb',
        enabled: true,
        rest: { reason: 'rate', until: futureUntil, status: 429 },
      },
      { id: 'k_3333333333', masked: `\${THIRD_KEY}`, enabled: false },
    ]);
  });
});

describe('CLI provider add effort levels', () => {
  it.each([false, true])('sends levels and the default for every model (use: %s)', async (use) => {
    const port = createPort([]);
    await runMcodeProviderCommand({
      version: '0.1.0',
      environment: { TEST_KEY: 'synthetic-key' },
      request: {
        action: 'add',
        name: 'Work',
        baseUrl: 'https://models.example/v1',
        apiFormat: 'openai-completions',
        models: ['one', 'two'],
        apiKeyEnv: 'TEST_KEY',
        effortLevels: ['low', 'high'],
        defaultEffort: 'high',
        saveAndUse: use,
      },
      createContext: async () => ({
        application: new McodeProviderApplication(port),
        shutdown: vi.fn(async () => undefined),
      }),
    });
    const effort = { effortOptions: ['low', 'high'], defaultEffort: 'high' };
    expect(
      use ? port.saveUserModelProviderCandidate : port.createUserModelProvider,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        models: [
          { modelId: 'one', ...effort },
          { modelId: 'two', ...effort },
        ],
      }),
    );
  });
});
