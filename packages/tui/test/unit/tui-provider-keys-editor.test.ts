import { describe, expect, it, vi } from 'vitest';

import type { McodeProviderSnapshot, McodeProviderView } from '../../src/provider/contract.js';
import { TuiProviderKeysEditor } from '../../src/tui/features/provider/keys-editor.js';
import { TuiProviderManager } from '../../src/tui/features/provider/manager.js';
import { stripAnsi } from '../../src/tui/rendering/text.js';

const NOW = 1_750_000_000_000;

function makeProvider(overrides: Partial<McodeProviderView> = {}): McodeProviderView {
  return {
    providerId: 'custom_provider:pool',
    name: 'Pool Gateway',
    kind: 'custom',
    active: false,
    enabled: true,
    readOnly: false,
    configRevision: 'rev-1',
    apiFormat: 'openai-completions',
    baseUrl: 'https://pool.example/v1',
    hasApiKey: true,
    maskedApiKey: 'sk-1****1111',
    apiKeys: [
      { id: 'k_1111111111', name: 'Primary', masked: 'sk-1****1111', enabled: true },
      {
        id: 'k_2222222222',
        name: 'Backup',
        masked: 'sk-2****2222',
        enabled: true,
        rest: { reason: 'rate', until: NOW + 180_000, status: 429 },
      },
    ],
    models: [{ modelId: 'gpt-4.1', selected: true }],
    ...overrides,
  };
}

describe('TuiProviderKeysEditor', () => {
  it('supports adding, renaming, toggling, testing, unresting, removing, and saving keys without displaying raw secrets', async () => {
    const onSave = vi.fn(async () => ({ success: true }));
    const onSaved = vi.fn();
    const onTestKey = vi.fn(async () => ({ ok: true, ms: 42, modelId: 'gpt-4.1', at: NOW }));
    const onUnrestKey = vi.fn(async (_providerId: string, keyId: string) => ({
      id: keyId,
      name: 'Backup',
      masked: 'sk-2****2222',
      enabled: true,
    }));
    const editor = new TuiProviderKeysEditor({
      provider: makeProvider(),
      onSave,
      onTestKey,
      onUnrestKey,
      onSaved,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
      now: () => NOW,
    });

    const initial = stripAnsi(editor.render(100).join('\n'));
    expect(initial).toContain('2 API keys (1 resting)');
    expect(initial).toContain('Primary (sk-1****1111)');
    expect(initial).toContain('resting: rate (3m left)');

    // Move to Backup key and unrest it.
    editor.handleInput('\u001b[B');
    editor.handleInput('u');
    await vi.waitFor(() => expect(onUnrestKey).toHaveBeenCalledWith('custom_provider:pool', 'k_2222222222'));
    expect(stripAnsi(editor.render(100).join('\n'))).not.toContain('resting: rate');

    // Test Backup key.
    editor.handleInput('t');
    await vi.waitFor(() => expect(onTestKey).toHaveBeenCalledOnce());
    expect(stripAnsi(editor.render(100).join('\n'))).toContain('ok 42ms');

    // Add a third key; raw secret must never appear in rendered output.
    editor.handleInput('a');
    const rawSecret = 'sk-brand-new-secret-9999';
    editor.handleInput(rawSecret);
    expect(stripAnsi(editor.render(100).join('\n'))).not.toContain(rawSecret);
    editor.handleInput('\r');
    const afterAdd = stripAnsi(editor.render(100).join('\n'));
    expect(afterAdd).toContain('sk-b****9999');
    expect(afterAdd).not.toContain(rawSecret);

    // Rename newly added key.
    editor.handleInput('n');
    editor.handleInput('Burst');
    editor.handleInput('\r');
    expect(stripAnsi(editor.render(100).join('\n'))).toContain('Burst (sk-b****9999)');

    // Toggle newly added key disabled, then save.
    editor.handleInput(' ');
    expect(stripAnsi(editor.render(100).join('\n'))).toContain('disabled');

    editor.handleInput('s');
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith({
      providerId: 'custom_provider:pool',
      expectedRevision: 'rev-1',
      name: 'Pool Gateway',
      baseUrl: 'https://pool.example/v1',
      apiFormat: 'openai-completions',
      apiKeys: [
        { id: 'k_1111111111', name: 'Primary', enabled: true },
        { id: 'k_2222222222', name: 'Backup', enabled: true },
        { key: rawSecret, name: 'Burst', enabled: false },
      ],
      modelId: 'gpt-4.1',
      skipConnectionTest: true,
      saveAndUse: false,
    });
    expect(onSaved).toHaveBeenCalledWith('Saved 3 API keys for Pool Gateway.');
  });

  it('prevents disabling or removing the last enabled API key', () => {
    const editor = new TuiProviderKeysEditor({
      provider: makeProvider({
        apiKeys: [{ id: 'k_1111111111', masked: 'sk-1****1111', enabled: true }],
      }),
      onSave: vi.fn(async () => ({ success: true })),
      onSaved: vi.fn(),
      onCancel: vi.fn(),
      requestRender: vi.fn(),
      now: () => NOW,
    });

    editor.handleInput(' ');
    expect(stripAnsi(editor.render(100).join('\n'))).toContain(
      'At least one API key must remain enabled.',
    );

    editor.handleInput('d');
    expect(stripAnsi(editor.render(100).join('\n'))).toContain(
      'At least one enabled API key is required.',
    );
  });

  it('opens from TuiProviderManager via k and displays multi-key resting summary on the provider row', () => {
    const futureUntil = Date.now() + 5 * 60_000;
    const provider = makeProvider({
      apiKeys: [
        { id: 'k_1111111111', masked: 'sk-1****1111', enabled: true },
        {
          id: 'k_2222222222',
          masked: 'sk-2****2222',
          enabled: true,
          rest: { reason: 'quota', until: futureUntil },
        },
      ],
    });
    const snapshot: McodeProviderSnapshot = {
      minimaxModelSource: 'token_plan',
      providers: [provider],
    };
    const manager = new TuiProviderManager({
      snapshot,
      onRefresh: vi.fn(async () => snapshot),
      onTest: vi.fn(async () => ({ success: true, status: { state: 'available' } })),
      onSaveCustom: vi.fn(async () => ({ success: true })),
      onSetMiniMaxApiKey: vi.fn(async () => undefined),
      onSetMiniMaxSource: vi.fn(async () => undefined),
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });

    const listView = stripAnsi(manager.render(100).join('\n'));
    expect(listView).toContain('2 API keys (1 resting)');
    expect(listView).toContain('k keys');

    manager.handleInput('k');
    const keysView = stripAnsi(manager.render(100).join('\n'));
    expect(keysView).toContain('API Keys · Pool Gateway');
  });
});
