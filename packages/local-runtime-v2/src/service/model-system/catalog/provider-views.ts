// Sanitized provider views for the three model sources. Everything returned
// from here is API-response-safe: keys appear as `maskedApiKey` for display
// API keys remain write-only across this boundary.
import { inspectProviderSecret } from '@mavis/config';

import { maskSecret } from '../secret.js';
import {
  CUSTOM_PROVIDER_ID_PREFIX,
  MINIMAX_API_PROVIDER_ID,
  formatModelKey,
  parseSourceQualifiedModelKey,
} from '../resolution/model-key.js';
import { defaultByokKeyPool, type ByokKeyPool } from '../resolution/byok-key-pool.js';
import { enabledApiKeys, maskStoredApiKey, normalizeApiKeys } from '../management/api-keys.js';
import type {
  ApiKeyInfo,
  LocalCustomProviderConfig,
  LocalModelConfig,
  LocalProviderConfig,
  LocalRuntimeConfig,
  ModelProviderSource,
  ModelProviderView,
} from '../contracts.js';
import { modelConnectionTestFingerprint } from './config-fingerprint.js';
import {
  MINIMAX_API_FORMAT,
  MINIMAX_API_PROVIDER_NAME,
  builtinProviderKind,
  buildModelEntry,
  cacheStatusView,
  customProviderKind,
  minimaxApiBaseUrl,
  minimaxApiModels,
  type ModelCacheStatusView,
  type ModelProviderKind,
  type ModelProviderModelEntry,
} from './list-models.js';
import {
  modelCacheStatusFor,
  modelConfigFingerprint,
  type ModelCacheData,
  type ModelCacheStatusEntry,
} from './model-cache.js';
import {
  mergeProviderHeaders,
  normalizeProviderBaseUrl,
  type ModelProviderApi,
} from '../connectivity/provider-request.js';

export type { ModelProviderView } from '../contracts.js';

function inspectKeyFields(
  value: unknown,
  field: string,
  provider: string,
): { hasApiKey: boolean; maskedApiKey?: string } {
  const inspected = inspectProviderSecret({ field, provider, value });
  if (!inspected.configured) return { hasApiKey: false };
  return inspected.secret
    ? { hasApiKey: true, maskedApiKey: maskSecret(inspected.secret) }
    : { hasApiKey: true };
}

export function buildBuiltinProviderView(
  config: LocalRuntimeConfig,
  cache: ModelCacheData,
  providerId: string,
  provider: LocalProviderConfig,
): ModelProviderView {
  const keyFields = inspectKeyFields(provider.options?.apiKey, 'options.apiKey', providerId);
  const providerName = provider.name ?? providerId;
  const providerKind = builtinProviderKind(config, providerId, provider);
  const models =
    providerId === 'minimax' && config.minimaxModelSource === 'minimax_api_key'
      ? minimaxApiModels(config)
      : (provider.models ?? {});
  return {
    providerId,
    name: providerName,
    source: 'provider',
    kind: providerKind,
    enabled: true,
    ...(provider.options?.baseURL ? { baseUrl: provider.options.baseURL } : {}),
    ...keyFields,
    models: providerModelEntries(config, cache, {
      providerId,
      models,
      providerSource: 'provider',
      providerKind,
      providerName,
      statusForModel: (modelId, model) =>
        customModelStatus({ cache, providerId, provider, modelId, model }),
    }),
    ...(fingerprintedProviderStatus(cache, providerId, provider) ?? {}),
  };
}

export function buildMinimaxProviderView(
  config: LocalRuntimeConfig,
  cache: ModelCacheData,
): ModelProviderView {
  const keyFields = inspectKeyFields(
    config.minimax_api?.apiKey,
    'minimax_api.apiKey',
    MINIMAX_API_PROVIDER_ID,
  );
  return {
    providerId: MINIMAX_API_PROVIDER_ID,
    name: MINIMAX_API_PROVIDER_NAME,
    source: 'minimax_api',
    kind: 'minimax-api-key',
    enabled: true,
    baseUrl: minimaxApiBaseUrl(config),
    apiFormat: MINIMAX_API_FORMAT,
    ...keyFields,
    models: providerModelEntries(config, cache, {
      providerId: MINIMAX_API_PROVIDER_ID,
      models: minimaxApiModels(config),
      providerSource: 'minimax_api',
      providerKind: 'minimax-api-key',
      providerName: MINIMAX_API_PROVIDER_NAME,
    }),
    ...(statusOf(cache, MINIMAX_API_PROVIDER_ID) ?? {}),
  };
}

export function buildCustomProviderView(
  config: LocalRuntimeConfig,
  cache: ModelCacheData,
  providerKey: string,
  provider: LocalCustomProviderConfig,
  options?: { readonly byokKeyPool?: ByokKeyPool },
): ModelProviderView {
  const providerId = `${CUSTOM_PROVIDER_ID_PREFIX}${providerKey}`;
  const providerName = provider.name ?? providerKey;
  const providerKind = customProviderKind(provider);
  const pool = options?.byokKeyPool ?? defaultByokKeyPool();
  const storedKeys = normalizeApiKeys(provider);
  const firstEnabled = storedKeys.find((entry) => entry.enabled);
  const keyFields = firstEnabled
    ? inspectKeyFields(firstEnabled.key, 'custom_provider options.apiKeys', providerId)
    : inspectKeyFields(provider.options?.apiKey, 'custom_provider options.apiKey', providerId);
  const apiKeys: ApiKeyInfo[] | undefined =
    storedKeys.length > 0
      ? storedKeys.map((entry) => {
          const rest = pool.rest(providerKey, entry.id);
          const lastProbe = pool.lastProbe(providerKey, entry.id);
          return {
            id: entry.id,
            ...(entry.name ? { name: entry.name } : {}),
            masked: maskStoredApiKey(entry),
            enabled: entry.enabled,
            ...(rest ? { rest } : {}),
            ...(lastProbe ? { lastProbe } : {}),
          };
        })
      : undefined;
  return {
    providerId,
    name: providerName,
    source: 'custom_provider',
    kind: providerKind,
    enabled: provider.enabled !== false,
    ...(provider.options?.baseURL ? { baseUrl: provider.options.baseURL } : {}),
    ...(provider.api ? { apiFormat: provider.api } : {}),
    ...keyFields,
    ...(apiKeys ? { apiKeys } : {}),
    ...(provider.options?.headers
      ? { headerNames: Object.keys(provider.options.headers).sort() }
      : {}),
    configRevision: modelConfigFingerprint(provider),
    models: providerModelEntries(config, cache, {
      providerId,
      models: provider.models ?? {},
      providerSource: 'custom_provider',
      providerKind,
      providerName,
      statusForModel: (modelId, model) =>
        customModelStatus({ cache, providerId, provider, modelId, model }),
    }),
    ...(fingerprintedProviderStatus(cache, providerId, provider) ?? {}),
  };
}

function providerModelEntries(
  config: LocalRuntimeConfig,
  cache: ModelCacheData,
  input: {
    providerId: string;
    models: Record<string, LocalModelConfig>;
    providerSource: ModelProviderSource;
    providerKind: ModelProviderKind;
    providerName: string;
    statusForModel?: (
      modelId: string,
      model: LocalModelConfig,
    ) => ModelCacheStatusEntry | undefined;
  },
): ModelProviderModelEntry[] {
  const selected = parseSourceQualifiedModelKey(config.defaultModel);
  return Object.entries(input.models).map(([modelId, model]) =>
    buildModelEntry({
      providerId: input.providerId,
      modelId,
      model,
      selected: selected?.providerId === input.providerId && selected?.modelId === modelId,
      providerSource: input.providerSource,
      providerKind: input.providerKind,
      providerName: input.providerName,
      status: input.statusForModel
        ? input.statusForModel(modelId, model)
        : cache.model_status[formatModelKey(input.providerId, modelId)],
    }),
  );
}

function customModelStatus(input: {
  cache: ModelCacheData;
  providerId: string;
  provider: LocalCustomProviderConfig;
  modelId: string;
  model: LocalModelConfig;
}): ModelCacheStatusEntry | undefined {
  const fingerprint = customModelFingerprint(input.provider, input.modelId, input.model);
  return fingerprint
    ? modelCacheStatusFor(input.cache, input.providerId, input.modelId, fingerprint)
    : undefined;
}

// A provider-level test runs against the provider's first model, so the cached
// provider status is only meaningful while that model's effective request
// configuration is unchanged. Editing base_url, api_key, headers or the api
// format must retire the cached verdict instead of leaving a stale green badge
// behind — the same rule the per-model entries already follow.
function fingerprintedProviderStatus(
  cache: ModelCacheData,
  providerId: string,
  provider: LocalCustomProviderConfig,
): { status: ModelCacheStatusView } | undefined {
  const firstModel = Object.entries(provider.models ?? {})[0];
  if (!firstModel) return undefined;
  const fingerprint = customModelFingerprint(provider, firstModel[0], firstModel[1]);
  const entry = cache.provider_status[providerId];
  if (!fingerprint || entry?.config_fingerprint !== fingerprint) return undefined;
  const view = cacheStatusView(entry);
  return view ? { status: view } : undefined;
}

function customModelFingerprint(
  provider: LocalCustomProviderConfig,
  modelId: string,
  model: LocalModelConfig,
): string | undefined {
  const rawApiKey = enabledApiKeys(provider)[0]?.key ?? provider.options?.apiKey;
  const inspected = inspectProviderSecret({
    field: 'custom_provider options.apiKey',
    provider: provider.name ?? 'custom_provider',
    value: rawApiKey,
  });
  const apiKey = (inspected.configured ? inspected.secret : undefined) ?? rawApiKey?.trim();
  const baseUrl = provider.options?.baseURL?.trim();
  if (!apiKey || !baseUrl) return undefined;
  const api = (provider.api?.trim() || 'anthropic-messages') as ModelProviderApi;
  const headers = mergeProviderHeaders(provider.options?.headers, model.headers);
  return modelConnectionTestFingerprint(
    {
      api,
      baseUrl: normalizeProviderBaseUrl(api, baseUrl),
      apiKey,
      modelId,
      ...(headers ? { headers } : {}),
    },
    model,
  );
}

// Unvalidated read, reserved for the MiniMax API view returned straight after a
// key write. The badge the settings UI renders comes from
// `getMinimaxApiKeyStatus`, which does check the fingerprint. BYOK provider
// views must use `fingerprintedProviderStatus` instead.
function statusOf(
  cache: ModelCacheData,
  providerId: string,
): { status: ModelCacheStatusView } | undefined {
  const view = cacheStatusView(cache.provider_status[providerId]);
  return view ? { status: view } : undefined;
}
