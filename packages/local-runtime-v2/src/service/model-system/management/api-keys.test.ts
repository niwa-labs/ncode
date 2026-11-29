import { describe, expect, it } from 'vitest';

import type { LocalProviderOptions } from '../contracts.js';
import {
  MAX_API_KEYS,
  apiKeyId,
  applyKeyList,
  enabledApiKeys,
  maskStoredApiKey,
  mergeApiKeyDrafts,
  normalizeApiKeyName,
  normalizeApiKeys,
  replaceFirstApiKey,
} from './api-keys.js';

describe('api-keys management helpers', () => {
  it('computes deterministic k_<sha256[0..10]> IDs', () => {
    const id1 = apiKeyId('sk-test-alpha-12345');
    const id2 = apiKeyId('  sk-test-alpha-12345  ');
    const id3 = apiKeyId('sk-test-beta-67890');
    expect(id1).toMatch(/^k_[0-9a-f]{10}$/u);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
  });

  it('normalizes legacy single apiKey and deduplicates apiKeys list', () => {
    expect(
      normalizeApiKeys({
        options: { apiKey: 'sk-legacy-1234567890' },
      }),
    ).toEqual([
      {
        id: apiKeyId('sk-legacy-1234567890'),
        key: 'sk-legacy-1234567890',
        enabled: true,
      },
    ]);

    const normalized = normalizeApiKeys({
      options: {
        apiKey: 'sk-ignored-when-list-present',
        apiKeys: [
          { id: 'stale-id', name: '  Primary  ', key: 'sk-key-one-111111', enabled: true },
          { key: 'sk-key-one-111111', enabled: false },
          { name: 'Backup', key: 'sk-key-two-222222', enabled: false },
          { key: '   ' },
        ],
      },
    });
    expect(normalized).toEqual([
      {
        id: apiKeyId('sk-key-one-111111'),
        name: 'Primary',
        key: 'sk-key-one-111111',
        enabled: true,
      },
      {
        id: apiKeyId('sk-key-two-222222'),
        name: 'Backup',
        key: 'sk-key-two-222222',
        enabled: false,
      },
    ]);
    expect(enabledApiKeys({ options: { apiKeys: normalized } })).toHaveLength(1);
  });

  it('masks plaintext secrets while preserving ${ENV} references', () => {
    expect(maskStoredApiKey({ key: 'sk-1234567890abcd' })).toBe('sk-1****abcd');
    expect(maskStoredApiKey({ key: 'short' })).toBe('****');
    expect(maskStoredApiKey({ key: '${OPENAI_API_KEY}' })).toBe('${OPENAI_API_KEY}');
  });

  it('truncates key names to 64 characters', () => {
    const longName = `  ${'a'.repeat(80)}  `;
    expect(normalizeApiKeyName(longName)).toHaveLength(64);
    expect(normalizeApiKeyName('   ')).toBeUndefined();
  });

  it('merges drafts with validation for duplicates, missing IDs, max cap, and enabled count', () => {
    const existing = [
      { id: apiKeyId('sk-existing-111111'), name: 'Old', key: 'sk-existing-111111', enabled: true },
    ];
    const merged = mergeApiKeyDrafts(existing, [
      { id: existing[0]!.id, name: 'Renamed', enabled: false },
      { key: 'sk-new-222222222', name: 'Second', enabled: true },
    ]);
    expect(merged).toEqual([
      {
        id: existing[0]!.id,
        name: 'Renamed',
        key: 'sk-existing-111111',
        enabled: false,
      },
      {
        id: apiKeyId('sk-new-222222222'),
        name: 'Second',
        key: 'sk-new-222222222',
        enabled: true,
      },
    ]);

    expect(() =>
      mergeApiKeyDrafts(existing, [{ id: 'k_missing0000', enabled: true }]),
    ).toThrow('API key not found');

    expect(() =>
      mergeApiKeyDrafts(existing, [
        { id: existing[0]!.id, enabled: true },
        { key: 'sk-existing-111111', enabled: true },
      ]),
    ).toThrow('Duplicate API key');

    expect(() =>
      mergeApiKeyDrafts(existing, [{ id: existing[0]!.id, enabled: false }]),
    ).toThrow('At least one API key must be enabled');

    const tooMany = Array.from({ length: MAX_API_KEYS + 1 }, (_, i) => ({
      key: `sk-key-${i}-abcdefgh`,
      enabled: true,
    }));
    expect(() => mergeApiKeyDrafts([], tooMany)).toThrow(`At most ${MAX_API_KEYS} API keys`);
  });

  it('replaces the first API key while preserving its name and deduplicating subsequent keys', () => {
    const existing = [
      { id: apiKeyId('sk-first-111111'), name: 'Primary', key: 'sk-first-111111', enabled: true },
      { id: apiKeyId('sk-second-222222'), name: 'Backup', key: 'sk-second-222222', enabled: true },
      { id: apiKeyId('sk-third-333333'), key: 'sk-third-333333', enabled: false },
    ];
    const replaced = replaceFirstApiKey(existing, 'sk-second-222222');
    expect(replaced).toEqual([
      { id: apiKeyId('sk-second-222222'), name: 'Primary', key: 'sk-second-222222', enabled: true },
      { id: apiKeyId('sk-third-333333'), key: 'sk-third-333333', enabled: false },
    ]);
  });

  it('applies key list cleanly for single unnamed, single named, multi-key, and empty lists', () => {
    const options: LocalProviderOptions = {};
    applyKeyList(options, [
      { id: apiKeyId('sk-only-111111'), key: 'sk-only-111111', enabled: true },
    ]);
    expect(options.apiKey).toBe('sk-only-111111');
    expect(options.apiKeys).toBeUndefined();

    applyKeyList(options, [
      { id: apiKeyId('sk-only-111111'), name: 'Named', key: 'sk-only-111111', enabled: true },
    ]);
    expect(options.apiKey).toBe('sk-only-111111');
    expect(options.apiKeys).toHaveLength(1);

    applyKeyList(options, [
      { id: apiKeyId('sk-dis-111111'), key: 'sk-dis-111111', enabled: false },
      { id: apiKeyId('sk-en-222222'), key: 'sk-en-222222', enabled: true },
    ]);
    expect(options.apiKey).toBe('sk-en-222222');
    expect(options.apiKeys).toHaveLength(2);

    applyKeyList(options, []);
    expect(options.apiKey).toBeUndefined();
    expect(options.apiKeys).toBeUndefined();
  });
});
