import { describe, expect, it, vi } from 'vitest';

import {
  FAILURE_BACKOFF_MS,
  OfficialModelConfigError,
  OfficialModelConfigRefresher,
  buildOfficialModelConfigUrl,
  fetchOfficialModelConfigSnapshot,
  parseOfficialModelConfigSnapshot,
} from './official-model-config.js';

function validRawSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    version: 'v2026.11',
    ttlSeconds: 300,
    providers: [
      {
        providerId: 'minimax',
        config: {
          api: 'anthropic-messages',
          options: { baseURL: 'https://api.example/anthropic' },
          model_order: ['MiniMax-M3', 'MiniMax-M2.7'],
          models: {
            'MiniMax-M3': {
              limit: { context: 512_000, output: 16_384 },
              context_window_options: [512_000, 1_000_000],
              context_window_option_hints: { '1000000': 'higher_usage' },
              effort_options: ['low', 'medium', 'high'],
              default_effort: 'medium',
              hint: 'Flagship',
              advisor_recommended: true,
              thinking_config: { mode: 'switchable', defaultValue: 'true' },
            },
            'MiniMax-M2.7': {
              limit: { context: 204_800, output: 8_192 },
            },
          },
        },
      },
    ],
    ...overrides,
  };
}

describe('buildOfficialModelConfigUrl and fetchOfficialModelConfigSnapshot', () => {
  it('builds /mavis/api/v1/models with region and buildEnv query params', () => {
    expect(buildOfficialModelConfigUrl('https://api.example/v1/chat', 'cn', 'prod')).toBe(
      'https://api.example/mavis/api/v1/models?region=cn&buildEnv=prod',
    );
  });

  it('sends Accept, extra headers, and optional Bearer token; classifies network and HTTP errors', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      return new Response(JSON.stringify({ ok: true, headers: init?.headers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const data = (await fetchOfficialModelConfigSnapshot(
      'https://api.example/mavis/api/v1/models',
      fetchMock as unknown as typeof fetch,
      '  tok-123  ',
      { 'X-Route': 'canary' },
    )) as { headers: Record<string, string> };
    expect(data.headers).toMatchObject({
      Accept: 'application/json',
      'X-Route': 'canary',
      Authorization: 'Bearer tok-123',
    });

    const httpFail = vi.fn(async () => new Response('unauthorized', { status: 401 }));
    await expect(
      fetchOfficialModelConfigSnapshot(
        'https://api.example/mavis/api/v1/models',
        httpFail as unknown as typeof fetch,
        'tok-123',
      ),
    ).rejects.toMatchObject({
      name: 'Error',
      reason: 'http',
      status: 401,
    });

    const netFail = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(
      fetchOfficialModelConfigSnapshot(
        'https://api.example/mavis/api/v1/models',
        netFail as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({
      reason: 'network',
      status: undefined,
    });
  });

  it('supports retrying anonymously on 401/403 when a bearer token was sent', async () => {
    const seenAuth: Array<string | undefined> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuth.push(headers.Authorization);
      if (headers.Authorization) {
        return new Response('forbidden', { status: 403 });
      }
      return new Response(JSON.stringify(validRawSnapshot()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const fetchWithAnonFallback = async (token?: string) => {
      try {
        return await fetchOfficialModelConfigSnapshot(
          'https://api.example/mavis/api/v1/models',
          fetchMock as unknown as typeof fetch,
          token,
        );
      } catch (error) {
        if (
          !(error instanceof OfficialModelConfigError) ||
          (error.status !== 401 && error.status !== 403) ||
          !token
        ) {
          throw error;
        }
        return fetchOfficialModelConfigSnapshot(
          'https://api.example/mavis/api/v1/models',
          fetchMock as unknown as typeof fetch,
          undefined,
        );
      }
    };

    const raw = await fetchWithAnonFallback('stale-token');
    expect(seenAuth).toEqual(['Bearer stale-token', undefined]);
    expect(parseOfficialModelConfigSnapshot(raw).version).toBe('v2026.11');
  });
});

describe('parseOfficialModelConfigSnapshot', () => {
  it('normalizes canonical model fields and strips duplicate snake/camel raw keys', () => {
    const parsed = parseOfficialModelConfigSnapshot(validRawSnapshot());
    expect(parsed.version).toBe('v2026.11');
    expect(parsed.ttlMs).toBe(300_000);
    expect(parsed.diagnostics).toEqual([]);
    const m3 = parsed.provider.models['MiniMax-M3'] as Record<string, unknown>;
    expect(m3.contextWindowOptions).toEqual([512_000, 1_000_000]);
    expect(m3.contextWindowOptionHints).toEqual({ '1000000': 'higher_usage' });
    expect(m3.thinking).toEqual({ effortOptions: ['low', 'medium', 'high'], defaultEffort: 'medium' });
    expect(m3.thinking_config).toEqual({ mode: 'switchable', default_value: 'true' });
    expect(m3.hint).toBe('Flagship');
    expect(m3.advisorRecommended).toBe(true);
    expect(m3).not.toHaveProperty('context_window_options');
    expect(m3).not.toHaveProperty('effort_options');
    expect(m3).not.toHaveProperty('default_effort');
    expect(m3).not.toHaveProperty('advisor_recommended');
  });

  it('records non-fatal diagnostics and parameterErrors for invalid optional fields and drops bad model_order', () => {
    const raw = validRawSnapshot();
    const config = raw.providers[0]!.config as Record<string, unknown>;
    config.model_order = [123];
    (config.models as Record<string, Record<string, unknown>>)['MiniMax-M3'] = {
      context_window_options: [512_000, 512_000], // duplicate
      effort_options: ['low', 'low'], // duplicate
      default_effort: 'high',
      hint: '   ',
      advisor_recommended: 'yes',
      thinking_config: { mode: 'invalid_mode', default_value: 'maybe' },
    };

    const parsed = parseOfficialModelConfigSnapshot(raw);
    expect(parsed.provider.model_order).toBeUndefined();
    expect(parsed.diagnostics.map((d) => d.field)).toEqual([
      'context_window_options',
      'hint',
      'advisor_recommended',
      'thinking_config.mode',
      'thinking_config.default_value',
      'effort_options',
    ]);
    const m3 = parsed.provider.models['MiniMax-M3'] as Record<string, unknown>;
    expect(m3.parameterErrors).toEqual({ contextOptions: true, effortOptions: true });
    expect(m3.thinking).toBeUndefined();
  });

  it('rejects snapshots with missing minimax provider, empty models, or invalid limits', () => {
    expect(() => parseOfficialModelConfigSnapshot({ version: '1', ttlSeconds: 60, providers: [] })).toThrow(
      'minimax_provider',
    );
    expect(() =>
      parseOfficialModelConfigSnapshot({
        version: '1',
        ttlSeconds: 0,
        providers: [{ providerId: 'minimax', config: { models: { a: {} } } }],
      }),
    ).toThrow('ttlSeconds');
    expect(() =>
      parseOfficialModelConfigSnapshot({
        version: '1',
        ttlSeconds: 60,
        providers: [{ providerId: 'minimax', config: { models: { a: { limit: { context: -1 } } } } }],
      }),
    ).toThrow('limit.context');
  });
});

describe('OfficialModelConfigRefresher', () => {
  it('caches for ttlMs, deduplicates concurrent calls, and refreshes after TTL expires', async () => {
    let now = 1_000;
    let resolveFetch!: (value: unknown) => void;
    const fetchSnapshot = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const writeProvider = vi.fn(async () => {});
    const metrics = { counter: vi.fn(), histogram: vi.fn() };

    const refresher = new OfficialModelConfigRefresher({
      fetchSnapshot,
      writeProvider,
      nowMs: () => now,
      metrics,
    });

    const p1 = refresher.refreshIfStale();
    const p2 = refresher.refreshIfStale();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    resolveFetch(validRawSnapshot({ ttlSeconds: 120 }));
    await Promise.all([p1, p2]);

    expect(writeProvider).toHaveBeenCalledTimes(1);
    expect(metrics.counter).toHaveBeenCalledWith('official_model_config_refresh_total', 1, {
      status: 'success',
    });

    // Still fresh inside TTL
    now += 119_999;
    await refresher.refreshIfStale();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);

    // Expired after TTL
    now += 1;
    const p3 = refresher.refreshIfStale();
    resolveFetch(validRawSnapshot({ ttlSeconds: 120 }));
    await p3;
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
  });

  it('applies 60s backoff only to OfficialModelConfigError (network/http), not invalid or write errors', async () => {
    let now = 10_000;
    const logger = { warn: vi.fn() };
    const metrics = { counter: vi.fn(), histogram: vi.fn() };
    const fetchSnapshot = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new OfficialModelConfigError('http', 503))
      .mockResolvedValueOnce({ version: 'bad-snap', ttlSeconds: 60, providers: [] })
      .mockResolvedValueOnce(validRawSnapshot())
      .mockResolvedValueOnce(validRawSnapshot());
    const writeProvider = vi
      .fn()
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(undefined);

    const refresher = new OfficialModelConfigRefresher({
      fetchSnapshot,
      writeProvider,
      nowMs: () => now,
      logger,
      metrics,
    });

    // 1. HTTP 503 -> 60s backoff
    await refresher.refreshIfStale();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    expect(metrics.counter).toHaveBeenLastCalledWith('official_model_config_refresh_total', 1, {
      status: 'failure',
      reason: 'http',
    });
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: 'official_model_config_refresh_failed',
        reason: 'http',
        status: 503,
      }),
      expect.any(String),
    );

    // Within 60s backoff -> skipped
    now += FAILURE_BACKOFF_MS - 1;
    await refresher.refreshIfStale();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);

    // At +60s -> retries; gets invalid snapshot -> NO backoff
    now += 1;
    await refresher.refreshIfStale();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(metrics.counter).toHaveBeenLastCalledWith('official_model_config_refresh_total', 1, {
      status: 'failure',
      reason: 'invalid',
    });

    // Immediately retries after invalid -> write fails -> NO backoff
    await refresher.refreshIfStale();
    expect(fetchSnapshot).toHaveBeenCalledTimes(3);
    expect(metrics.counter).toHaveBeenLastCalledWith('official_model_config_refresh_total', 1, {
      status: 'failure',
      reason: 'write',
    });

    // Immediately retries after write failure -> succeeds
    await refresher.refreshIfStale();
    expect(fetchSnapshot).toHaveBeenCalledTimes(4);
    expect(metrics.counter).toHaveBeenLastCalledWith('official_model_config_refresh_total', 1, {
      status: 'success',
    });
  });
});
