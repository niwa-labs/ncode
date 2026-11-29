import { isDeepStrictEqual } from 'node:util';
import type { ManagedMinimaxProviderSnapshot } from '@mavis/config';

export const FAILURE_BACKOFF_MS = 60_000;
export const FETCH_TIMEOUT_MS = 10_000;
const MAX_INT32 = 2_147_483_647;

export type OfficialModelConfigErrorReason = 'network' | 'http';
export type OfficialModelConfigFailureReason = OfficialModelConfigErrorReason | 'write' | 'invalid';

export class OfficialModelConfigError extends Error {
  readonly reason: OfficialModelConfigErrorReason;
  readonly status?: number;

  constructor(reason: OfficialModelConfigErrorReason, status?: number) {
    super(
      reason === 'http'
        ? 'Official model config request failed'
        : 'Official model config unavailable',
    );
    this.reason = reason;
    this.status = status;
  }
}

export function buildOfficialModelConfigUrl(
  baseUrl: string,
  region: string,
  buildEnv: string,
): string {
  const url = new URL('/mavis/api/v1/models', baseUrl);
  url.searchParams.set('region', region);
  url.searchParams.set('buildEnv', buildEnv);
  return url.toString();
}

export async function fetchOfficialModelConfigSnapshot(
  url: string,
  fetchImpl: typeof fetch = fetch,
  accessToken?: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): Promise<unknown> {
  let response: Response;
  const trimmedToken = accessToken?.trim();
  try {
    response = await fetchImpl(url, {
      headers: {
        Accept: 'application/json',
        ...extraHeaders,
        ...(trimmedToken ? { Authorization: `Bearer ${trimmedToken}` } : {}),
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new OfficialModelConfigError('network');
  }
  if (!response.ok) {
    throw new OfficialModelConfigError('http', response.status);
  }
  return response.json();
}

export interface OfficialModelParameterDiagnostic {
  readonly model_id: string;
  readonly field: string;
}

export interface ParsedOfficialModelConfigSnapshot {
  readonly version: string;
  readonly ttlMs: number;
  readonly provider: ManagedMinimaxProviderSnapshot;
  readonly diagnostics: readonly OfficialModelParameterDiagnostic[];
}

export interface OfficialModelConfigLogger {
  warn(payload: Record<string, unknown>, message: string): void;
}

export interface OfficialModelConfigMetrics {
  counter(name: string, value: number, labels?: Record<string, string>): void;
  histogram(name: string, value: number): void;
}

export interface OfficialModelConfigRefresherDeps {
  readonly fetchSnapshot: () => Promise<unknown>;
  readonly writeProvider: (provider: ManagedMinimaxProviderSnapshot) => Promise<void>;
  readonly nowMs?: () => number;
  readonly logger?: OfficialModelConfigLogger;
  readonly metrics?: OfficialModelConfigMetrics;
}

export class OfficialModelConfigRefresher {
  private expiresAt = 0;
  private inFlight?: Promise<void>;
  private readonly nowMs: () => number;

  constructor(private readonly deps: OfficialModelConfigRefresherDeps) {
    this.nowMs = deps.nowMs ?? Date.now;
  }

  refreshIfStale(): Promise<void> {
    if (this.nowMs() < this.expiresAt) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.refreshAndClear();
    return this.inFlight;
  }

  private async refreshAndClear(): Promise<void> {
    try {
      await this.refresh();
    } finally {
      this.inFlight = undefined;
    }
  }

  private async refresh(): Promise<void> {
    const startedAt = this.nowMs();
    let version: string | undefined;
    try {
      const raw = await this.deps.fetchSnapshot();
      version = readSnapshotVersion(raw);
      const parsed = parseOfficialModelConfigSnapshot(raw);
      version = parsed.version;
      for (const diagnostic of parsed.diagnostics) {
        this.deps.logger?.warn(
          { event: 'official_model_parameter_invalid', ...diagnostic },
          'Ignoring invalid optional model configuration',
        );
      }
      try {
        await this.deps.writeProvider(parsed.provider);
      } catch {
        throw new Error('write');
      }
      this.expiresAt = this.nowMs() + parsed.ttlMs;
      this.observe('success');
    } catch (error) {
      if (error instanceof OfficialModelConfigError) {
        this.expiresAt = this.nowMs() + FAILURE_BACKOFF_MS;
      }
      const reason = classifyFailureReason(error);
      this.observe('failure', reason);
      this.deps.logger?.warn(
        {
          event: 'official_model_config_refresh_failed',
          reason,
          ...(error instanceof OfficialModelConfigError && error.status !== undefined
            ? { status: error.status }
            : {}),
          ...(version ? { version } : {}),
        },
        'Official model config refresh failed; retaining last-known-good config',
      );
    } finally {
      this.deps.metrics?.histogram(
        'official_model_config_refresh_duration_ms',
        Math.max(0, this.nowMs() - startedAt),
      );
    }
  }

  private observe(status: 'success' | 'failure', reason?: OfficialModelConfigFailureReason): void {
    this.deps.metrics?.counter('official_model_config_refresh_total', 1, {
      status,
      ...(reason ? { reason } : {}),
    });
  }
}

export function parseOfficialModelConfigSnapshot(
  raw: unknown,
): ParsedOfficialModelConfigSnapshot {
  const response = requireRecord(raw, 'response');
  const version = requireNonEmptyString(response.version, 'version');
  const ttlSeconds = requirePositiveInt32(response.ttlSeconds, 'ttlSeconds');
  if (!Array.isArray(response.providers)) throw new Error('providers');
  const minimaxEntry = response.providers.find(
    (entry) => isRecord(entry) && entry.providerId === 'minimax',
  );
  if (!minimaxEntry || !isRecord(minimaxEntry)) throw new Error('minimax_provider');
  const rawConfig = requireRecord(minimaxEntry.config, 'minimax_config');
  const rawModels = requireRecord(rawConfig.models, 'minimax_models');
  if (Object.keys(rawModels).length === 0) throw new Error('minimax_models');

  const models: Record<string, unknown> = {};
  const diagnostics: OfficialModelParameterDiagnostic[] = [];
  for (const [modelId, modelValue] of Object.entries(rawModels)) {
    if (!modelId.trim()) throw new Error('model_id');
    models[modelId] = sanitizeOfficialModelEntry(modelValue, (field) => {
      diagnostics.push({ model_id: modelId, field });
    });
  }

  const provider = structuredClone(rawConfig) as Record<string, unknown>;
  provider.models = models;
  if (
    rawConfig.model_order !== undefined &&
    (!Array.isArray(rawConfig.model_order) ||
      !rawConfig.model_order.every((item) => typeof item === 'string'))
  ) {
    delete provider.model_order;
  }

  return {
    version,
    ttlMs: ttlSeconds * 1000,
    provider: provider as unknown as ManagedMinimaxProviderSnapshot,
    diagnostics,
  };
}

function readSnapshotVersion(raw: unknown): string | undefined {
  if (!isRecord(raw) || typeof raw.version !== 'string') return undefined;
  return raw.version.trim() || undefined;
}

function validateModelLimit(limit: unknown): void {
  if (limit === undefined) return;
  const record = requireRecord(limit, 'limit');
  if (record.context !== undefined) requirePositiveInt32(record.context, 'limit.context');
  if (record.output !== undefined) requirePositiveInt32(record.output, 'limit.output');
}

const VALID_THINKING_MODES = new Set(['switchable', 'forced_on', 'forced_off', 'hidden']);

const STRIPPED_MODEL_KEYS = [
  'context_window_options',
  'contextWindowOptions',
  'context_window_option_hints',
  'contextWindowOptionHints',
  'effort_options',
  'default_effort',
  'hint',
  'advisor_recommended',
  'advisorRecommended',
  'parameterErrors',
] as const;

function sanitizeOfficialModelEntry(
  value: unknown,
  onInvalidField: (field: string) => void,
): Record<string, unknown> {
  const raw = requireRecord(value, 'model');
  validateModelLimit(raw.limit);
  const parameterErrors: Record<string, boolean> = {};

  const optionalField = <T>(
    field: string,
    parse: () => T,
    errorFlagKey?: string,
  ): T | undefined => {
    try {
      return parse();
    } catch {
      onInvalidField(field);
      if (errorFlagKey) parameterErrors[errorFlagKey] = true;
      return undefined;
    }
  };

  const contextWindowOptions = optionalField(
    'context_window_options',
    () =>
      parseContextWindowOptions(
        coalesceEqual(raw.context_window_options, raw.contextWindowOptions, 'context_options'),
      ),
    'contextOptions',
  );
  const contextWindowOptionHints = optionalField('context_window_option_hints', () =>
    parseContextWindowOptionHints(
      coalesceEqual(
        raw.context_window_option_hints,
        raw.contextWindowOptionHints,
        'context_option_hints',
      ),
      contextWindowOptions,
    ),
  );
  const hint = optionalField('hint', () => {
    if (raw.hint !== undefined) return requireNonEmptyString(raw.hint, 'hint');
    return undefined;
  });
  const advisorRecommended = optionalField('advisor_recommended', () =>
    optionalBoolean(
      coalesceEqual(raw.advisor_recommended, raw.advisorRecommended, 'advisor_recommended'),
      'advisor_recommended',
    ),
  );
  const thinkingConfig = parseThinkingConfig(raw, onInvalidField, optionalField);
  const thinking: Record<string, unknown> =
    raw.thinking === undefined ? {} : { ...requireRecord(raw.thinking, 'thinking') };
  const effortOptions = optionalField(
    'effort_options',
    () => {
      const merged = coalesceEqual(raw.effort_options, thinking.effortOptions, 'effort_options');
      if (merged === undefined || (Array.isArray(merged) && merged.length === 0)) return undefined;
      if (!Array.isArray(merged)) throw new Error('effort_options');
      const normalized = merged.map((item) => requireNonEmptyString(item, 'effort_options'));
      if (new Set(normalized).size !== normalized.length) throw new Error('effort_options');
      return normalized;
    },
    'effortOptions',
  );
  const defaultEffort = parameterErrors.effortOptions
    ? undefined
    : optionalField('default_effort', () => {
        const merged = coalesceEqual(raw.default_effort, thinking.defaultEffort, 'default_effort');
        if (merged === undefined) return undefined;
        const normalized = requireNonEmptyString(merged, 'default_effort');
        if (effortOptions && !effortOptions.includes(normalized)) {
          throw new Error('default_effort');
        }
        return normalized;
      });

  delete thinking.effortOptions;
  delete thinking.defaultEffort;
  if (effortOptions) thinking.effortOptions = effortOptions;
  if (defaultEffort) thinking.defaultEffort = defaultEffort;

  const cleaned = stripDuplicateModelFields(raw);
  if (thinkingConfig) cleaned.thinking_config = thinkingConfig;
  if (contextWindowOptions) cleaned.contextWindowOptions = contextWindowOptions;
  if (contextWindowOptionHints) cleaned.contextWindowOptionHints = contextWindowOptionHints;
  if (hint) cleaned.hint = hint;
  if (advisorRecommended !== undefined) cleaned.advisorRecommended = advisorRecommended;
  if (Object.keys(thinking).length > 0) cleaned.thinking = thinking;
  else delete cleaned.thinking;
  if (Object.keys(parameterErrors).length > 0) cleaned.parameterErrors = parameterErrors;
  return cleaned;
}

function stripDuplicateModelFields(raw: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(raw);
  for (const key of STRIPPED_MODEL_KEYS) delete copy[key];
  return copy;
}

function parseThinkingConfig(
  raw: Record<string, unknown>,
  onInvalidField: (field: string) => void,
  optionalField: <T>(field: string, parse: () => T, errorFlagKey?: string) => T | undefined,
): Record<string, unknown> | undefined {
  if (raw.thinking_config === undefined) return undefined;
  const config = { ...requireRecord(raw.thinking_config, 'thinking_config') };
  if (!VALID_THINKING_MODES.has(String(config.mode))) {
    onInvalidField('thinking_config.mode');
    delete config.mode;
  }
  const defaultValue = optionalField('thinking_config.default_value', () => {
    const merged = coalesceEqual(config.default_value, config.defaultValue, 'thinking_default');
    if (merged !== undefined && merged !== 'true' && merged !== 'false') {
      throw new Error('thinking_default');
    }
    return merged;
  });
  delete config.defaultValue;
  delete config.default_value;
  if (defaultValue !== undefined) config.default_value = defaultValue;
  return config;
}

function coalesceEqual(a: unknown, b: unknown, label: string): unknown {
  if (a !== undefined && b !== undefined && !isDeepStrictEqual(a, b)) {
    throw new Error(label);
  }
  return a !== undefined ? a : b;
}

function parseContextWindowOptionHints(
  raw: unknown,
  options: readonly number[] | undefined,
): Record<string, 'higher_usage'> | undefined {
  if (raw === undefined) return undefined;
  const entries = Object.entries(requireRecord(raw, 'context_option_hints'));
  if (!options || entries.length === 0) throw new Error('context_option_hints');
  for (const [key, value] of entries) {
    const parsed = Number(key);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed <= 0 ||
      String(parsed) !== key ||
      !options.includes(parsed) ||
      value !== 'higher_usage'
    ) {
      throw new Error('context_option_hints');
    }
  }
  return Object.fromEntries(entries) as Record<string, 'higher_usage'>;
}

function parseContextWindowOptions(raw: unknown): number[] | undefined {
  if (raw === undefined || (Array.isArray(raw) && raw.length === 0)) return undefined;
  if (!Array.isArray(raw)) throw new Error('context_options');
  const values = raw.map((item) => requirePositiveInt32(item, 'context_options'));
  if (new Set(values).size !== values.length) throw new Error('context_options');
  return values;
}

function classifyFailureReason(error: unknown): OfficialModelConfigFailureReason {
  if (error instanceof OfficialModelConfigError) return error.reason;
  if (error instanceof Error && error.message === 'write') return 'write';
  return 'invalid';
}

function requirePositiveInt32(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0 || Number(value) > MAX_INT32) {
    throw new Error(label);
  }
  return Number(value);
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') throw new Error(label);
  return value;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(label);
  return value.trim();
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(label);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
