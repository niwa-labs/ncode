import { buildModelDiscoveryHeaders, providerModelsUrls } from './provider-request.js';
import type {
  DiscoveredModel,
  ModelDiscoveryClientLike,
  ModelDiscoveryResult,
  ModelDiscoveryTarget,
} from '../contracts.js';

export type {
  DiscoveredModel,
  ModelDiscoveryClientLike,
  ModelDiscoveryResult,
  ModelDiscoveryTarget,
} from '../contracts.js';

const MAX_GEMINI_MODEL_PAGES = 20;

// If all candidates are missing, report only that the provider has no model-list endpoint; status codes do not help users decide.
// Product copy therefore suggests adding models manually.
const MISSING_MODELS_ENDPOINT: ModelDiscoveryResult = {
  ok: false,
  errorCode: 'models_endpoint_missing',
  errorMessage: 'Model list endpoint not found',
};

export class ModelDiscoveryClient implements ModelDiscoveryClientLike {
  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 10_000,
  ) {}

  // A native endpoint's 404/405 means the gateway lacks that list endpoint; continue with OpenAI-style candidates.
  // Return authentication, rate-limit, and server errors immediately so real failures are not disguised as missing endpoints.
  async discover(target: ModelDiscoveryTarget): Promise<ModelDiscoveryResult> {
    const [primaryUrl, ...fallbackUrls] = providerModelsUrls(target.api, target.baseUrl);
    if (target.api === 'google-generative-ai') {
      const result = await this.discoverGemini(primaryUrl, target);
      return isMissingModelsEndpoint(result) ? MISSING_MODELS_ENDPOINT : result;
    }
    const primary = await this.discoverAt(primaryUrl, target);
    if (primary.ok || !isMissingModelsEndpoint(primary)) return primary;
    for (const url of fallbackUrls) {
      const result = await this.discoverAt(url, target);
      if (result.ok || !isMissingModelsEndpoint(result)) return result;
    }
    return MISSING_MODELS_ENDPOINT;
  }

  private async discoverGemini(
    baseUrl: string,
    target: ModelDiscoveryTarget,
  ): Promise<ModelDiscoveryResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const models: DiscoveredModel[] = [];
    const seenIds = new Set<string>();
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;

    try {
      for (let page = 0; page < MAX_GEMINI_MODEL_PAGES; page += 1) {
        const url = pageToken ? appendQueryParam(baseUrl, 'pageToken', pageToken) : baseUrl;
        const response = await this.fetchImpl(url, {
          method: 'GET',
          headers: buildModelDiscoveryHeaders(target),
          signal: controller.signal,
        });
        if (response.status === 401 || response.status === 403) {
          return {
            ok: false,
            errorCode: 'unauthorized',
            errorMessage: `Authentication failed (HTTP ${response.status})`,
          };
        }
        if (!response.ok) {
          return {
            ok: false,
            errorCode: `http_${response.status}`,
            errorMessage: `HTTP ${response.status}`,
          };
        }
        const payload = await readJson(response);
        if (
          page === 0 &&
          payload &&
          typeof payload === 'object' &&
          !Array.isArray(payload) &&
          !Object.hasOwn(payload, 'models')
        ) {
          const openAiModels = readModels(payload);
          if (openAiModels) return { ok: true, models: openAiModels };
        }
        const parsed = readGeminiModelsPage(payload);
        if (!parsed) {
          return {
            ok: false,
            errorCode: 'invalid_response',
            errorMessage: 'Invalid model discovery response',
          };
        }
        for (const model of parsed.models) {
          if (seenIds.has(model.modelId)) continue;
          seenIds.add(model.modelId);
          models.push(model);
        }
        if (!parsed.nextPageToken || seenPageTokens.has(parsed.nextPageToken)) break;
        seenPageTokens.add(parsed.nextPageToken);
        pageToken = parsed.nextPageToken;
      }
      return { ok: true, models };
    } catch (error) {
      if (isAbortError(error)) {
        return {
          ok: false,
          errorCode: 'timeout',
          errorMessage: `Request timed out after ${this.timeoutMs}ms`,
        };
      }
      return { ok: false, errorCode: 'network', errorMessage: 'Network error' };
    } finally {
      clearTimeout(timer);
    }
  }

  private async discoverAt(
    url: string,
    target: ModelDiscoveryTarget,
  ): Promise<ModelDiscoveryResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: buildModelDiscoveryHeaders(target),
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          errorCode: 'unauthorized',
          errorMessage: `Authentication failed (HTTP ${response.status})`,
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          errorCode: `http_${response.status}`,
          errorMessage: `HTTP ${response.status}`,
        };
      }
      const payload = await readJson(response);
      const models = readModels(payload);
      if (!models) {
        return {
          ok: false,
          errorCode: 'invalid_response',
          errorMessage: 'Invalid model discovery response',
        };
      }
      return { ok: true, models };
    } catch (error) {
      if (isAbortError(error)) {
        return {
          ok: false,
          errorCode: 'timeout',
          errorMessage: `Request timed out after ${this.timeoutMs}ms`,
        };
      }
      return { ok: false, errorCode: 'network', errorMessage: 'Network error' };
    } finally {
      clearTimeout(timer);
    }
  }
}

function appendQueryParam(rawUrl: string, key: string, value: string): string {
  try {
    const url = new URL(rawUrl);
    url.searchParams.set(key, value);
    return url.toString();
  } catch {
    const separator = rawUrl.includes('?') ? '&' : '?';
    return `${rawUrl}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
  }
}

function isMissingModelsEndpoint(result: ModelDiscoveryResult): boolean {
  return !result.ok && (result.errorCode === 'http_404' || result.errorCode === 'http_405');
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (isAbortError(error)) throw error;
    return undefined;
  }
}

function readGeminiModelsPage(
  payload: unknown,
): { models: DiscoveredModel[]; nextPageToken?: string } | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const page = payload as { models?: unknown; nextPageToken?: unknown };
  if (!Array.isArray(page.models)) return undefined;
  const models = page.models.flatMap((item): DiscoveredModel[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const record = item as {
      name?: unknown;
      id?: unknown;
      displayName?: unknown;
      display_name?: unknown;
      supportedGenerationMethods?: unknown;
    };
    if (
      Array.isArray(record.supportedGenerationMethods) &&
      !record.supportedGenerationMethods.includes('generateContent')
    ) {
      return [];
    }
    const rawId =
      typeof record.name === 'string'
        ? record.name
        : typeof record.id === 'string'
          ? record.id
          : undefined;
    if (!rawId) return [];
    const modelId = rawId.trim().replace(/^models\//u, '').trim();
    if (!modelId) return [];
    const displayName = readGeminiDisplayName(record);
    return [
      {
        modelId,
        ...(displayName ? { displayName } : {}),
      },
    ];
  });
  const nextPageToken =
    typeof page.nextPageToken === 'string' && page.nextPageToken.trim()
      ? page.nextPageToken.trim()
      : undefined;
  return { models, ...(nextPageToken ? { nextPageToken } : {}) };
}

function readGeminiDisplayName(record: {
  displayName?: unknown;
  display_name?: unknown;
}): string | undefined {
  if (typeof record.displayName === 'string' && record.displayName.trim()) {
    return record.displayName.trim();
  }
  if (typeof record.display_name === 'string' && record.display_name.trim()) {
    return record.display_name.trim();
  }
  return undefined;
}

function readModels(payload: unknown): DiscoveredModel[] | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return undefined;
  const models = data.flatMap((item): DiscoveredModel[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const record = item as { id?: unknown; name?: unknown; display_name?: unknown };
    if (typeof record.id !== 'string' || !record.id.trim()) return [];
    const displayName = readDisplayName(record);
    return [
      {
        modelId: record.id,
        ...(displayName ? { displayName } : {}),
      },
    ];
  });
  return models;
}

function readDisplayName(record: { name?: unknown; display_name?: unknown }): string | undefined {
  if (typeof record.display_name === 'string') return record.display_name;
  return typeof record.name === 'string' ? record.name : undefined;
}

function isAbortError(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError',
  );
}
