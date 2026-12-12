import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { SessionUsageRange } from './types.js';

const STORE_SCHEMA_VERSION = 1;

export type AuxiliaryUsageSource = 'thinker' | 'advisor' | 'compaction';

export interface AuxiliaryUsageEntry {
  readonly source: AuxiliaryUsageSource;
  readonly label: string;
  readonly model: string;
  readonly sessionId?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly timestamp: number;
}

export interface AuxiliaryUsageRecordInput {
  readonly sessionId: string;
  readonly source: AuxiliaryUsageSource;
  readonly label?: string;
  readonly model: string;
  readonly childSessionId?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly timestamp?: number;
}

export interface SessionAuxiliaryUsageStore {
  read(sessionId: string): readonly AuxiliaryUsageEntry[];
  write(sessionId: string, entries: readonly AuxiliaryUsageEntry[]): void;
  remove(sessionId: string): void;
}

export interface SessionAuxiliaryUsageRegistry {
  record(input: AuxiliaryUsageRecordInput): AuxiliaryUsageEntry | undefined;
  list(sessionId: string, range?: SessionUsageRange): readonly AuxiliaryUsageEntry[];
  release(sessionId: string): void;
}

function isAuxiliaryUsageSource(value: unknown): value is AuxiliaryUsageSource {
  return value === 'thinker' || value === 'advisor' || value === 'compaction';
}

function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function nonNegFloat(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function normalizeModel(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : 'unknown';
}

function normalizeLabel(source: AuxiliaryUsageSource, value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return source;
}

function normalizeEntry(raw: unknown): AuxiliaryUsageEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  if (!isAuxiliaryUsageSource(rec.source)) return undefined;
  const inputTokens = nonNegInt(rec.inputTokens);
  const outputTokens = nonNegInt(rec.outputTokens);
  const reasoningTokens = nonNegInt(rec.reasoningTokens);
  const cacheReadTokens = nonNegInt(rec.cacheReadTokens);
  const cacheWriteTokens = nonNegInt(rec.cacheWriteTokens);
  const computedTotal = inputTokens + outputTokens + reasoningTokens;
  const totalTokens =
    typeof rec.totalTokens === 'number' && Number.isFinite(rec.totalTokens) && rec.totalTokens > 0
      ? Math.trunc(rec.totalTokens)
      : computedTotal;
  const costUsd = nonNegFloat(rec.costUsd);
  const timestamp =
    typeof rec.timestamp === 'number' && Number.isFinite(rec.timestamp)
      ? Math.trunc(rec.timestamp)
      : Date.now();
  const childSessionId =
    typeof rec.sessionId === 'string' && rec.sessionId.trim().length > 0
      ? rec.sessionId.trim()
      : undefined;
  return {
    source: rec.source,
    label: normalizeLabel(rec.source, rec.label),
    model: normalizeModel(rec.model),
    ...(childSessionId ? { sessionId: childSessionId } : {}),
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd,
    timestamp,
  };
}

function hasAnyUsage(entry: AuxiliaryUsageEntry): boolean {
  return (
    entry.inputTokens > 0 ||
    entry.outputTokens > 0 ||
    entry.reasoningTokens > 0 ||
    entry.cacheReadTokens > 0 ||
    entry.cacheWriteTokens > 0 ||
    entry.totalTokens > 0 ||
    entry.costUsd > 0
  );
}

/**
 * Per-session auxiliary LLM usage ledger for built-in agents (Thinker, Advisor, Compaction).
 *
 * Kept strictly separate from Worker's `local_runtime_token_usage` table so auxiliary calls
 * never corrupt Worker context-window occupancy anchors, while still surfacing complete
 * per-role token & cost attribution in `getSessionUsage`.
 */
export function createSessionAuxiliaryUsageRegistry(options?: {
  readonly store?: SessionAuxiliaryUsageStore;
  readonly nowMs?: () => number;
}): SessionAuxiliaryUsageRegistry {
  const store = options?.store;
  const nowMs = options?.nowMs ?? Date.now;
  const bySession = new Map<string, AuxiliaryUsageEntry[]>();

  const loadSession = (sessionId: string): AuxiliaryUsageEntry[] => {
    const cached = bySession.get(sessionId);
    if (cached !== undefined) return cached;
    const restored = store ? [...store.read(sessionId)] : [];
    bySession.set(sessionId, restored);
    return restored;
  };

  return {
    record: (input) => {
      if (!input.sessionId) return undefined;
      const inputTokens = nonNegInt(input.inputTokens);
      const outputTokens = nonNegInt(input.outputTokens);
      const reasoningTokens = nonNegInt(input.reasoningTokens);
      const cacheReadTokens = nonNegInt(input.cacheReadTokens);
      const cacheWriteTokens = nonNegInt(input.cacheWriteTokens);
      const totalTokens =
        input.totalTokens !== undefined &&
        Number.isFinite(input.totalTokens) &&
        input.totalTokens > 0
          ? Math.trunc(input.totalTokens)
          : inputTokens + outputTokens + reasoningTokens;
      const entry: AuxiliaryUsageEntry = {
        source: input.source,
        label: normalizeLabel(input.source, input.label),
        model: normalizeModel(input.model),
        ...(input.childSessionId?.trim() ? { sessionId: input.childSessionId.trim() } : {}),
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens,
        costUsd: nonNegFloat(input.costUsd),
        timestamp:
          input.timestamp !== undefined && Number.isFinite(input.timestamp)
            ? Math.trunc(input.timestamp)
            : nowMs(),
      };
      if (!hasAnyUsage(entry)) return undefined;
      const list = loadSession(input.sessionId);
      list.push(entry);
      try {
        store?.write(input.sessionId, list);
      } catch {
        // Never fail a live LLM call because of sidecar persistence I/O.
      }
      return entry;
    },

    list: (sessionId, range) => {
      const entries = loadSession(sessionId);
      if (range?.from === undefined && range?.to === undefined) {
        return [...entries];
      }
      return entries.filter((entry) => {
        if (range.from !== undefined && entry.timestamp < range.from) return false;
        if (range.to !== undefined && entry.timestamp > range.to) return false;
        return true;
      });
    },

    release: (sessionId) => {
      bySession.delete(sessionId);
      store?.remove(sessionId);
    },
  };
}

/**
 * File-backed atomic JSON sidecar store under `<dataDir>/v2/session-aux-usage/<b64url(sessionId)>.json`.
 */
export function createSessionAuxiliaryUsageFileStore(dataDir: string): SessionAuxiliaryUsageStore {
  const directory = join(dataDir, 'v2', 'session-aux-usage');
  const fileOf = (sessionId: string) =>
    join(directory, `${Buffer.from(sessionId, 'utf8').toString('base64url')}.json`);

  return {
    read: (sessionId) => {
      let text: string;
      try {
        text = readFileSync(fileOf(sessionId), 'utf8');
      } catch {
        return [];
      }
      try {
        const raw = JSON.parse(text) as Record<string, unknown>;
        if (raw.schemaVersion !== STORE_SCHEMA_VERSION || !Array.isArray(raw.entries)) {
          return [];
        }
        const entries: AuxiliaryUsageEntry[] = [];
        for (const item of raw.entries) {
          const parsed = normalizeEntry(item);
          if (parsed && hasAnyUsage(parsed)) entries.push(parsed);
        }
        return entries;
      } catch {
        return [];
      }
    },

    write: (sessionId, entries) => {
      const file = fileOf(sessionId);
      mkdirSync(directory, { recursive: true });
      const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      writeFileSync(
        temporary,
        `${JSON.stringify({
          schemaVersion: STORE_SCHEMA_VERSION,
          entries,
        })}\n`,
        'utf8',
      );
      renameSync(temporary, file);
    },

    remove: (sessionId) => {
      try {
        rmSync(fileOf(sessionId), { force: true });
      } catch {
        // Best-effort cleanup on session deletion.
      }
    },
  };
}
