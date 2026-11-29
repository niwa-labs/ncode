import type { StorageRetentionConfig, StorageRetentionSettingKey } from '@mavis/config';
import { KeyedOperationLane } from '@mavis/shared';

const DEFAULT_POLICY_DURATION_MS = 10_000;
const DEFAULT_POLICY_MAX_ENTRIES = 2_000;
const DEFAULT_RECLAIM_DURATION_MS = 15_000;
const YIELD_MIN_MS = 100;
const MIB = 1024 * 1024;
const MAX_PROTECTED_SESSION_IDS = 100;
const MAX_PROTECTED_SESSION_ID_LENGTH = 512;

export type StorageRetentionMode = 'automatic' | 'manual';
export type StorageRetentionOutcome = 'ok' | 'partial' | 'invalid_config' | 'failed';

export interface StorageRetentionLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface StorageRetentionMetrics {
  counter(name: string, value: number, labels?: Record<string, string>): void;
}

export interface StorageRetentionPolicyControls {
  readonly nowMs: number;
  readonly cutoffMs: number;
  readonly manual: boolean;
  readonly protectedSessionIds: ReadonlySet<string>;
  shouldStop(): boolean;
  consumeEntry(): boolean;
  yieldToOtherWriters(): Promise<void>;
}

export interface StorageRetentionPolicyRunResult {
  readonly deletedEntries: number;
  readonly deletedBytes: number;
  readonly truncated?: boolean;
}

export type StorageRetentionRule =
  | {
      readonly kind: 'age';
      readonly setting?: StorageRetentionSettingKey;
      readonly defaultValue: number;
      readonly unitMs: number;
    }
  | {
      readonly kind: 'manual';
    };

export interface StorageRetentionPolicy {
  readonly name: string;
  readonly retention: StorageRetentionRule;
  readonly maxEntries?: number;
  run(controls: StorageRetentionPolicyControls): Promise<StorageRetentionPolicyRunResult>;
}

export interface StorageRetentionPolicySummary {
  readonly policy: string;
  readonly outcome: StorageRetentionOutcome;
  readonly deletedEntries: number;
  readonly deletedBytes: number;
  readonly durationMs: number;
}

export interface StorageSpaceReclaimControls {
  shouldStop(): boolean;
  yieldToOtherWriters(): Promise<void>;
  readonly stepBytes?: number;
}

export interface StorageSpaceReclaimResult {
  readonly outcome: 'not_incremental' | 'reclaimed' | 'nothing_to_reclaim' | 'partial';
  readonly freedBytes: number;
}

export interface StorageRetentionOptions {
  readonly readSettings?: () => StorageRetentionConfig | undefined;
  readonly reclaimSpace?: (
    controls: StorageSpaceReclaimControls,
  ) => Promise<StorageSpaceReclaimResult>;
  readonly metrics?: StorageRetentionMetrics;
  readonly logger?: StorageRetentionLogger;
  readonly nowMs?: () => number;
  readonly policyDurationMs?: number;
  readonly policyMaxEntries?: number;
  readonly reclaimDurationMs?: number;
}

export interface StorageRetentionRegistry {
  register(policy: StorageRetentionPolicy): void;
  run(
    signal?: AbortSignal,
    mode?: StorageRetentionMode,
    protectedSessionIds?: readonly string[],
  ): Promise<readonly StorageRetentionPolicySummary[]>;
  drain(): Promise<void>;
}

/**
 * Validates optional `protectedSessionIds` passed into a manual cleanup run:
 * up to 100 non-empty strings of length 1..512.
 */
export function validateProtectedSessionIds(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error('protectedSessionIds must be an array of session IDs');
  }
  if (value.length > MAX_PROTECTED_SESSION_IDS) {
    throw new Error(
      `protectedSessionIds must contain at most ${String(MAX_PROTECTED_SESSION_IDS)} entries`,
    );
  }
  const result: string[] = [];
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      item.length < 1 ||
      item.length > MAX_PROTECTED_SESSION_ID_LENGTH
    ) {
      throw new Error(
        `Each protectedSessionIds entry must be a string of length 1..${String(MAX_PROTECTED_SESSION_ID_LENGTH)}`,
      );
    }
    result.push(item);
  }
  return result;
}

/**
 * Coordinates serialized storage retention policies with per-policy time and entry
 * budgets, bounded metrics, graceful abort, and post-pass SQLite free-page reclaim.
 */
export function createStorageRetention(
  options: StorageRetentionOptions = {},
): StorageRetentionRegistry {
  const policies: StorageRetentionPolicy[] = [];
  let started = false;
  let lastRun: Promise<void> = Promise.resolve();
  const lane = new KeyedOperationLane<'storage'>();

  return {
    register(policy) {
      if (started) throw new Error('Storage retention already started');
      if (policies.some((existing) => existing.name === policy.name)) {
        throw new Error(`Storage retention policy already registered: ${policy.name}`);
      }
      policies.push(policy);
    },
    run(signal, mode = 'automatic', protectedSessionIds = []) {
      started = true;
      const runPromise = lane.run('storage', async () => {
        const settings = mode === 'manual' ? undefined : readSettingsSafely(options);
        const summaries: StorageRetentionPolicySummary[] = [];
        const protectedSet = new Set(protectedSessionIds);

        for (const policy of policies) {
          if (signal?.aborted) {
            if (mode === 'manual') {
              summaries.push(
                recordPolicyOutcome(options, {
                  policy,
                  outcome: 'partial',
                  durationMs: 0,
                }),
              );
            }
            break;
          }
          if (mode !== 'manual' && policy.retention.kind === 'manual') {
            continue;
          }
          summaries.push(
            await runSinglePolicy(policy, {
              settings,
              options,
              signal,
              manual: mode === 'manual',
              protectedSessionIds: protectedSet,
            }),
          );
        }

        if (!signal?.aborted) {
          await runSpaceReclaim(options, signal);
        }
        return summaries;
      });
      lastRun = settleQuietly(runPromise);
      return runPromise;
    },
    drain: () => lastRun,
  };
}

async function runSinglePolicy(
  policy: StorageRetentionPolicy,
  context: {
    readonly settings: StorageRetentionConfig | undefined;
    readonly options: StorageRetentionOptions;
    readonly signal: AbortSignal | undefined;
    readonly manual: boolean;
    readonly protectedSessionIds: ReadonlySet<string>;
  },
): Promise<StorageRetentionPolicySummary> {
  const { settings, options, signal, manual, protectedSessionIds } = context;
  const clock = options.nowMs ?? Date.now;
  const startedAtMs = readValidTimestamp(clock);
  if (startedAtMs === undefined) {
    options.logger?.warn({ policy: policy.name }, 'storage retention clock is invalid; skipped');
    return recordPolicyOutcome(options, {
      policy,
      outcome: 'failed',
      durationMs: 0,
    });
  }
  const cutoffMs = resolvePolicyCutoffMs(policy, settings, startedAtMs, manual);
  if (cutoffMs === undefined) {
    return recordInvalidSetting(policy, settings, options);
  }
  const budget = createPolicyBudget({
    startedAtMs,
    clock,
    durationMs: options.policyDurationMs ?? DEFAULT_POLICY_DURATION_MS,
    maxEntries: policy.maxEntries ?? options.policyMaxEntries ?? DEFAULT_POLICY_MAX_ENTRIES,
    signal,
  });
  try {
    const result = await policy.run({
      ...budget,
      manual,
      cutoffMs,
      protectedSessionIds,
    });
    return recordPolicyOutcome(options, {
      policy,
      outcome: result.truncated || signal?.aborted ? 'partial' : 'ok',
      result,
      durationMs: elapsedMs(clock, startedAtMs),
    });
  } catch (error) {
    options.logger?.warn({ error, policy: policy.name }, 'storage retention policy failed');
    return recordPolicyOutcome(options, {
      policy,
      outcome: 'failed',
      durationMs: elapsedMs(clock, startedAtMs),
    });
  }
}

function resolvePolicyCutoffMs(
  policy: StorageRetentionPolicy,
  settings: StorageRetentionConfig | undefined,
  nowMs: number,
  manual: boolean,
): number | undefined {
  if (manual) return nowMs;
  const configured = resolveAgeRetentionValue(policy, settings);
  if (configured === undefined || policy.retention.kind !== 'age') return undefined;
  return Math.max(0, Math.floor(nowMs - configured * policy.retention.unitMs));
}

function resolveAgeRetentionValue(
  policy: StorageRetentionPolicy,
  settings: StorageRetentionConfig | undefined,
): number | undefined {
  if (policy.retention.kind !== 'age') return undefined;
  const configured = policy.retention.setting ? settings?.[policy.retention.setting] : undefined;
  if (configured === undefined) return policy.retention.defaultValue;
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? configured
    : undefined;
}

function recordInvalidSetting(
  policy: StorageRetentionPolicy,
  settings: StorageRetentionConfig | undefined,
  options: StorageRetentionOptions,
): StorageRetentionPolicySummary {
  const setting = policy.retention.kind === 'age' ? policy.retention.setting : undefined;
  options.logger?.warn(
    {
      policy: policy.name,
      setting: `storageRetention.${setting ?? policy.name}`,
      value: String(setting ? settings?.[setting] : undefined),
    },
    'storage retention setting is invalid; policy skipped',
  );
  return recordPolicyOutcome(options, {
    policy,
    outcome: 'invalid_config',
    durationMs: 0,
  });
}

function recordPolicyOutcome(
  options: StorageRetentionOptions,
  input: {
    readonly policy: StorageRetentionPolicy;
    readonly outcome: StorageRetentionOutcome;
    readonly result?: StorageRetentionPolicyRunResult;
    readonly durationMs: number;
  },
): StorageRetentionPolicySummary {
  const summary: StorageRetentionPolicySummary = {
    policy: input.policy.name,
    outcome: input.outcome,
    deletedEntries: nonNegativeFinite(input.result?.deletedEntries),
    deletedBytes: nonNegativeFinite(input.result?.deletedBytes),
    durationMs: input.durationMs,
  };
  const labels = {
    policy: input.policy.name,
    platform: currentPlatformLabel(),
  };
  emitCounter(options.metrics, 'storage_retention_runs_total', 1, {
    ...labels,
    outcome: input.outcome,
  });
  emitCounter(options.metrics, 'storage_retention_freed_total', 1, {
    ...labels,
    freed_bucket: freedBytesBucket(summary.deletedBytes),
  });
  emitCounter(options.metrics, 'storage_retention_duration_total', 1, {
    ...labels,
    duration_bucket: durationMsBucket(input.durationMs),
  });
  if (summary.deletedEntries > 0 || input.outcome === 'partial') {
    options.logger?.info({ ...summary }, 'local-runtime-v2 storage retention policy finished');
  }
  return summary;
}

async function runSpaceReclaim(
  options: StorageRetentionOptions,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!options.reclaimSpace) return;
  const clock = options.nowMs ?? Date.now;
  const startedAtMs = readValidTimestamp(clock);
  if (startedAtMs === undefined) return;
  const deadlineMs = startedAtMs + (options.reclaimDurationMs ?? DEFAULT_RECLAIM_DURATION_MS);
  try {
    const result = await options.reclaimSpace({
      shouldStop: () => signal?.aborted === true || !isBeforeDeadline(clock, deadlineMs),
      yieldToOtherWriters: createWriterYielder(clock, signal),
    });
    emitCounter(options.metrics, 'storage_space_reclaim_total', 1, {
      outcome: result.outcome,
      freed_bucket: freedBytesBucket(result.freedBytes),
      platform: currentPlatformLabel(),
    });
    if (result.freedBytes > 0 || result.outcome === 'partial') {
      options.logger?.info(
        { ...result, durationMs: elapsedMs(clock, startedAtMs) },
        'local-runtime-v2 storage space reclaimed',
      );
    }
  } catch (error) {
    emitCounter(options.metrics, 'storage_space_reclaim_total', 1, {
      outcome: 'failed',
      freed_bucket: freedBytesBucket(0),
      platform: currentPlatformLabel(),
    });
    options.logger?.warn({ error }, 'local-runtime-v2 storage space reclaim failed');
  }
}

function createPolicyBudget(input: {
  readonly startedAtMs: number;
  readonly clock: () => number;
  readonly durationMs: number;
  readonly maxEntries: number;
  readonly signal: AbortSignal | undefined;
}): Pick<
  StorageRetentionPolicyControls,
  'nowMs' | 'shouldStop' | 'consumeEntry' | 'yieldToOtherWriters'
> {
  const deadlineMs = input.startedAtMs + input.durationMs;
  let remaining = Number.isSafeInteger(input.maxEntries) && input.maxEntries > 0 ? input.maxEntries : 0;
  const shouldStop = (): boolean =>
    remaining <= 0 ||
    input.signal?.aborted === true ||
    !isBeforeDeadline(input.clock, deadlineMs);
  return {
    nowMs: input.startedAtMs,
    shouldStop,
    consumeEntry: () => {
      if (shouldStop()) return false;
      remaining -= 1;
      return true;
    },
    yieldToOtherWriters: createWriterYielder(input.clock, input.signal),
  };
}

function createWriterYielder(
  clock: () => number,
  signal: AbortSignal | undefined,
): () => Promise<void> {
  let lastYieldAtMs = readValidTimestamp(clock);
  return async () => {
    const now = readValidTimestamp(clock);
    const elapsed =
      now === undefined || lastYieldAtMs === undefined ? 0 : now - lastYieldAtMs;
    await abortableDelay(Math.max(YIELD_MIN_MS, elapsed), signal);
    lastYieldAtMs = readValidTimestamp(clock);
  };
}

function abortableDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function isBeforeDeadline(clock: () => number, deadlineMs: number): boolean {
  const now = readValidTimestamp(clock);
  return now !== undefined && now < deadlineMs;
}

function readSettingsSafely(options: StorageRetentionOptions): StorageRetentionConfig | undefined {
  try {
    return options.readSettings?.();
  } catch (error) {
    options.logger?.warn(
      { error },
      'storage retention settings could not be read; using defaults',
    );
    return undefined;
  }
}

function readValidTimestamp(clock: () => number): number | undefined {
  try {
    const value = clock();
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function elapsedMs(clock: () => number, startedAtMs: number): number {
  const now = readValidTimestamp(clock);
  return now === undefined ? 0 : Math.max(0, now - startedAtMs);
}

function nonNegativeFinite(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function freedBytesBucket(bytes: number): string {
  if (bytes <= 0) return '0';
  if (bytes < 10 * MIB) return 'lt_10mib';
  if (bytes < 100 * MIB) return '10mib_100mib';
  if (bytes < 1024 * MIB) return '100mib_1gib';
  return 'gte_1gib';
}

function durationMsBucket(durationMs: number): string {
  if (durationMs < 1_000) return 'lt_1s';
  if (durationMs < 10_000) return '1s_10s';
  return 'gte_10s';
}

function currentPlatformLabel(): 'darwin' | 'win32' | 'linux' | 'other' {
  return process.platform === 'darwin' ||
    process.platform === 'win32' ||
    process.platform === 'linux'
    ? process.platform
    : 'other';
}

function emitCounter(
  metrics: StorageRetentionMetrics | undefined,
  name: string,
  value: number,
  labels: Record<string, string>,
): void {
  try {
    metrics?.counter(name, value, labels);
  } catch {
    // Retention metrics are strictly best-effort.
  }
}

async function settleQuietly(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // Drain waits for settlement without re-throwing an observed error.
  }
}
