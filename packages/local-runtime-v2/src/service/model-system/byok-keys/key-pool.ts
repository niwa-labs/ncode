export type ApiKeyRestReason = 'auth' | 'rate' | 'quota';

export interface ApiKeyRestState {
  readonly reason: ApiKeyRestReason;
  readonly until: number;
  readonly status?: number;
}

export type ApiKeyRestView = ApiKeyRestState;

export interface ApiKeyProbeResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly error?: string;
  readonly ms?: number;
  readonly modelId?: string;
  readonly at: number;
}

export type ApiKeyProbeView = ApiKeyProbeResult;

export interface ResolvedPoolApiKey {
  readonly id: string;
  readonly value: string;
}

export const REST_BASE_MS = 60_000;
export const REST_AUTH_CAP_MS = 10 * 60_000;
export const REST_LIMIT_CAP_MS = 30 * 60_000;
export const REPEAT_RESET_WINDOW_MS = 30 * 60_000;
export const MAX_POOL_ENTRIES = 4_096;

interface StoredRestEntry {
  readonly reason: ApiKeyRestReason;
  readonly until: number;
  readonly n: number;
  readonly status?: number;
}

export class ByokKeyPool {
  readonly now: () => number;
  private readonly rests = new Map<string, StoredRestEntry>();
  private readonly history = new Map<string, StoredRestEntry>();
  private readonly probes = new Map<string, ApiKeyProbeResult>();

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private static slot(providerKey: string, keyId: string): string {
    return `${providerKey}#${keyId}`;
  }

  rest(providerKey: string, keyId: string): ApiKeyRestState | undefined {
    const slot = ByokKeyPool.slot(providerKey, keyId);
    const entry = this.rests.get(slot);
    if (!entry) return undefined;
    if (entry.until <= this.now()) {
      this.rests.delete(slot);
      return undefined;
    }
    return {
      reason: entry.reason,
      until: entry.until,
      ...(entry.status !== undefined ? { status: entry.status } : {}),
    };
  }

  resting(providerKey: string, keyId: string): boolean {
    return this.rest(providerKey, keyId) !== undefined;
  }

  restKey(
    providerKey: string,
    keyId: string,
    reason: ApiKeyRestReason,
    diag: { readonly status?: number; readonly until?: number } = {},
  ): number {
    const now = this.now();
    const slot = ByokKeyPool.slot(providerKey, keyId);
    const n = this.repeats(slot, reason, now);
    const cap = reason === 'auth' ? REST_AUTH_CAP_MS : REST_LIMIT_CAP_MS;
    const duration = Math.min(cap, REST_BASE_MS * 2 ** (n - 1));
    const until = Math.max(now + duration, diag.until ?? 0);
    const existing = this.rests.get(slot);
    if (existing && existing.until > until) {
      return existing.until;
    }
    const next: StoredRestEntry = {
      reason,
      until,
      n,
      ...(diag.status !== undefined ? { status: diag.status } : {}),
    };
    this.bound(this.rests);
    this.bound(this.history);
    this.rests.set(slot, next);
    this.history.set(slot, next);
    return until;
  }

  served(providerKey: string, keyId: string): void {
    const slot = ByokKeyPool.slot(providerKey, keyId);
    this.rests.delete(slot);
    this.history.delete(slot);
  }

  clearKey(providerKey: string, keyId: string): void {
    const slot = ByokKeyPool.slot(providerKey, keyId);
    this.rests.delete(slot);
    this.history.delete(slot);
    this.probes.delete(slot);
  }

  clearProvider(providerKey: string): void {
    const prefix = `${providerKey}#`;
    for (const map of [this.rests, this.history, this.probes]) {
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }
  }

  recordProbe(providerKey: string, keyId: string, probe: ApiKeyProbeResult): void {
    this.bound(this.probes);
    this.probes.set(ByokKeyPool.slot(providerKey, keyId), probe);
  }

  lastProbe(providerKey: string, keyId: string): ApiKeyProbeResult | undefined {
    return this.probes.get(ByokKeyPool.slot(providerKey, keyId));
  }

  pick<T extends { readonly id: string }>(
    providerKey: string,
    keys: readonly T[],
  ): T | undefined {
    return keys.find((key) => !this.resting(providerKey, key.id));
  }

  probe<T extends { readonly id: string }>(
    providerKey: string,
    keys: readonly T[],
  ): T | undefined {
    let earliest: { readonly key: T; readonly until: number } | undefined;
    for (const key of keys) {
      const rest = this.rest(providerKey, key.id);
      if (!rest) return undefined;
      if (rest.reason !== 'auth' && (!earliest || rest.until < earliest.until)) {
        earliest = { key, until: rest.until };
      }
    }
    return earliest?.key;
  }

  earliestBack<T extends { readonly id: string }>(
    providerKey: string,
    keys: readonly T[],
  ): number | undefined {
    let earliest: number | undefined;
    for (const key of keys) {
      const rest = this.rest(providerKey, key.id);
      if (rest && (earliest === undefined || rest.until < earliest)) {
        earliest = rest.until;
      }
    }
    return earliest;
  }

  private repeats(slot: string, reason: ApiKeyRestReason, now: number): number {
    const prev = this.rests.get(slot) ?? this.history.get(slot);
    if (!prev || prev.reason !== reason || prev.until + REPEAT_RESET_WINDOW_MS <= now) {
      return 1;
    }
    return prev.n + (prev.until > now ? 0 : 1);
  }

  private bound<V>(map: Map<string, V>): void {
    while (map.size >= MAX_POOL_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) return;
      map.delete(oldest);
    }
  }
}

let defaultPoolInstance: ByokKeyPool | undefined;

export function defaultByokKeyPool(): ByokKeyPool {
  defaultPoolInstance ??= new ByokKeyPool();
  return defaultPoolInstance;
}

export const sharedByokKeyPool = defaultByokKeyPool;
