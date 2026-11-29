import { withOpenCodeGoHeaders, withOpenRouterAttributionHeaders } from '@mavis/shared';

import type { ModelProviderApi } from '../identity.js';

/** Strips trailing `char` repeats in linear time (no backtracking regex). */
function trimTrailingChar(value: string, char: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === char) end -= 1;
  return value.slice(0, end);
}


export type { ModelProviderApi } from '../identity.js';

const MESSAGES_VERSION_HEADER = 'anthropic-messages'.replace('-messages', '-version');

export function buildProviderHeaders(input: {
  api: ModelProviderApi;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}): Headers {
  const defaults: Record<string, string> =
    input.api === 'anthropic-messages'
      ? {
          'content-type': 'application/json',
          'x-api-key': input.apiKey,
          [MESSAGES_VERSION_HEADER]: '2023-06-01',
        }
      : input.api === 'google-generative-ai'
        ? {
            'content-type': 'application/json',
            'x-goog-api-key': input.apiKey,
          }
        : {
            'content-type': 'application/json',
            Authorization: `Bearer ${input.apiKey}`,
          };
  const headers = new Headers(defaults);
  const attributedHeaders = withOpenCodeGoHeaders(
    input.baseUrl,
    withOpenRouterAttributionHeaders(input.baseUrl, input.headers),
  );
  for (const [name, value] of Object.entries(attributedHeaders ?? {})) {
    headers.set(name, value);
  }
  return headers;
}

export function buildModelDiscoveryHeaders(input: {
  api: ModelProviderApi;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}): Headers {
  const headers = buildProviderHeaders(input);
  if (input.api === 'google-generative-ai') return headers;
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${input.apiKey}`);
  if (!headers.has('x-api-key')) headers.set('x-api-key', input.apiKey);
  return headers;
}

function geminiModelResourceName(modelId: string): string {
  const bare = modelId.trim().replace(/^models\//u, '');
  return `models/${encodeURIComponent(bare)}`;
}

export function providerCompletionUrl(
  api: ModelProviderApi,
  baseUrl: string,
  modelId?: string,
): string {
  const base = normalizeProviderBaseUrl(api, baseUrl);
  if (api === 'anthropic-messages') return `${base}/v1/messages`;
  if (api === 'openai-responses') return `${base}/responses`;
  if (api === 'google-generative-ai') {
    return `${base}/${geminiModelResourceName(modelId ?? '')}:streamGenerateContent?alt=sse`;
  }
  return `${base}/chat/completions`;
}

/**
 * Model-list candidate URLs in attempt order, with the protocol's native endpoint first. Anthropic
 * Messages-compatible gateways often implement only `/v1/messages`: DeepSeek serves Messages
 * compatibility under a subpath of `https://api.deepseek.com`, while its model list is at root
 * `/models`. If the native endpoint is missing, also provide same-base and prefix-stripped
 * OpenAI-style candidates.
 */
export function providerModelsUrls(api: ModelProviderApi, baseUrl: string): [string, ...string[]] {
  const base = normalizeProviderBaseUrl(api, baseUrl);
  if (api === 'google-generative-ai') return [`${base}/models?pageSize=1000`];
  if (api !== 'anthropic-messages') return [`${base}/models`];
  const primary = `${base}/v1/models`;
  const fallbacks = [`${base}/models`, originModelsUrl(base)].filter((url): url is string =>
    Boolean(url),
  );
  return [primary, ...new Set(fallbacks)];
}

function originModelsUrl(base: string): string | undefined {
  try {
    return `${new URL(base).origin}/models`;
  } catch {
    return undefined;
  }
}

export function normalizeProviderBaseUrl(api: ModelProviderApi, baseUrl: string): string {
  if (api === 'google-generative-ai') {
    return normalizeGoogleBaseUrl(baseUrl);
  }
  let base = trimTrailingChar(baseUrl, '/');
  if (api === 'anthropic-messages') {
    if (base.endsWith('/v1/messages')) base = base.slice(0, -'/v1/messages'.length);
    else if (base.endsWith('/messages')) base = base.slice(0, -'/messages'.length);
    if (base.endsWith('/v1')) base = base.slice(0, -'/v1'.length);
    return base;
  }
  if (base.endsWith('/chat/completions')) base = base.slice(0, -'/chat/completions'.length);
  else if (base.endsWith('/responses')) base = base.slice(0, -'/responses'.length);
  return base;
}

function normalizeGoogleBaseUrl(baseUrl: string): string {
  const withoutQueryOrHash = baseUrl.split(/[?#]/u, 1)[0] ?? baseUrl;
  const trimmed = trimTrailingChar(withoutQueryOrHash.trim(), '/');
  try {
    const url = new URL(trimmed);
    let pathname = trimTrailingChar(url.pathname, '/');
    const modelsIndex = pathname.indexOf('/models');
    if (
      modelsIndex !== -1 &&
      (pathname.length === modelsIndex + '/models'.length ||
        pathname[modelsIndex + '/models'.length] === '/')
    ) {
      pathname = trimTrailingChar(pathname.slice(0, modelsIndex), '/');
    }
    if (!pathname || pathname === '/') {
      pathname = '/v1beta';
    }
    return `${url.origin}${pathname}`;
  } catch {
    return trimTrailingChar(trimmed.replace(/\/models(?:\/.*)?$/u, ''), '/');
  }
}

export function mergeProviderHeaders(
  ...records: Array<Record<string, string> | undefined>
): Record<string, string> | undefined {
  const merged = new Map<string, { name: string; value: string }>();
  for (const record of records) {
    for (const [name, value] of Object.entries(record ?? {})) {
      merged.set(name.toLowerCase(), { name, value });
    }
  }
  return merged.size > 0
    ? Object.fromEntries([...merged.values()].map(({ name, value }) => [name, value]))
    : undefined;
}
