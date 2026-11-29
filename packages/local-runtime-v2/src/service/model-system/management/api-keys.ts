import { createHash } from 'node:crypto';
import { resolveProviderSecret } from '@mavis/config';

import {
  LocalModelProviderError,
  type ApiKeyDraft,
  type LocalCustomProviderConfig,
  type LocalProviderOptions,
} from '../contracts.js';
import { maskSecret } from '../secret.js';
import { assertValidRawApiKey } from './service-input.js';

export const MAX_API_KEYS = 200;
export const MAX_API_KEY_NAME_CHARS = 64;

export interface StoredApiKey {
  readonly id: string;
  readonly name?: string;
  readonly key: string;
  readonly enabled: boolean;
}

export function apiKeyId(rawKey: string): string {
  return `k_${createHash('sha256').update(rawKey.trim()).digest('hex').slice(0, 10)}`;
}

export function normalizeApiKeyName(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  return name.trim().slice(0, MAX_API_KEY_NAME_CHARS) || undefined;
}

export function normalizeApiKeys(
  provider: LocalCustomProviderConfig | undefined,
): StoredApiKey[] {
  const fromList = parseApiKeyList(provider?.options?.apiKeys);
  if (fromList.length > 0) return fromList;
  const legacy = typeof provider?.options?.apiKey === 'string' ? provider.options.apiKey.trim() : '';
  return legacy
    ? [
        {
          id: apiKeyId(legacy),
          key: legacy,
          enabled: true,
        },
      ]
    : [];
}

function parseApiKeyList(raw: unknown): StoredApiKey[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StoredApiKey[] = [];
  for (const entry of raw) {
    const parsed = parseApiKeyEntry(entry);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

function parseApiKeyEntry(raw: unknown): StoredApiKey | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as { key?: unknown; name?: unknown; enabled?: unknown };
  const key = typeof record.key === 'string' ? record.key.trim() : '';
  if (!key) return undefined;
  const name = normalizeApiKeyName(record.name);
  return {
    id: apiKeyId(key),
    key,
    enabled: record.enabled !== false,
    ...(name ? { name } : {}),
  };
}

export function enabledApiKeys(
  provider: LocalCustomProviderConfig | undefined,
): StoredApiKey[] {
  return normalizeApiKeys(provider).filter((entry) => entry.enabled);
}

export function resolveStoredApiKey(
  entry: Pick<StoredApiKey, 'key'>,
  providerName: string,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  return resolveProviderSecret({
    field: 'custom_provider options.apiKeys',
    provider: providerName,
    value: entry.key,
    ...(env ? { env } : {}),
  });
}

export function maskStoredApiKey(entry: Pick<StoredApiKey, 'key'>): string {
  return /^\$\{[^}]+\}$/u.test(entry.key) ? entry.key : maskSecret(entry.key);
}

export function apiKeyDisplayLabel(entry: Pick<StoredApiKey, 'name' | 'key'>): string {
  return entry.name ?? maskStoredApiKey(entry);
}

export function mergeApiKeyDrafts(
  existing: readonly StoredApiKey[],
  drafts: readonly ApiKeyDraft[],
): StoredApiKey[] {
  if (drafts.length > MAX_API_KEYS) {
    throw new LocalModelProviderError(
      400,
      `At most ${MAX_API_KEYS} API keys are allowed`,
      'VALIDATION_ERROR',
    );
  }
  const byId = new Map(existing.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const result: StoredApiKey[] = [];
  for (const draft of drafts) {
    let rawKey: string;
    if (draft.key !== undefined) {
      rawKey = assertValidRawApiKey(draft.key);
    } else {
      const prior = draft.id ? byId.get(draft.id) : undefined;
      if (!prior) {
        throw new LocalModelProviderError(404, 'API key not found', 'API_KEY_NOT_FOUND');
      }
      rawKey = prior.key;
    }
    const id = apiKeyId(rawKey);
    if (seen.has(id)) {
      throw new LocalModelProviderError(400, 'Duplicate API key', 'API_KEY_DUPLICATE');
    }
    seen.add(id);
    const name = normalizeApiKeyName(draft.name);
    result.push({
      id,
      key: rawKey,
      enabled: draft.enabled,
      ...(name ? { name } : {}),
    });
  }
  if (!result.some((entry) => entry.enabled)) {
    throw new LocalModelProviderError(400, 'At least one API key must be enabled', 'NO_API_KEY');
  }
  return result;
}

export function replaceFirstApiKey(
  existing: readonly StoredApiKey[],
  rawApiKey: string,
): StoredApiKey[] {
  const valid = assertValidRawApiKey(rawApiKey);
  const id = apiKeyId(valid);
  const rest = existing.slice(1).filter((entry) => entry.id !== id);
  const first = existing[0];
  return [
    {
      id,
      key: valid,
      enabled: true,
      ...(first?.name ? { name: first.name } : {}),
    },
    ...rest,
  ];
}

export function applyKeyList(
  options: LocalProviderOptions,
  keys: readonly StoredApiKey[],
): void {
  const firstEnabled = keys.find((entry) => entry.enabled);
  if (!firstEnabled) {
    delete options.apiKey;
    delete options.apiKeys;
    return;
  }
  options.apiKey = firstEnabled.key;
  if (keys.length === 1 && !firstEnabled.name) {
    delete options.apiKeys;
    return;
  }
  options.apiKeys = keys.map((entry) => ({
    id: entry.id,
    ...(entry.name ? { name: entry.name } : {}),
    key: entry.key,
    enabled: entry.enabled,
  }));
}
