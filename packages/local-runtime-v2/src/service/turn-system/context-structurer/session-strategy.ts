import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ContextStrategyPreset, StageTrackingMode } from '@mavis/protocol/local';

const STORE_SCHEMA_VERSION = 1;

export interface SessionContextStrategyEntry {
  readonly contextMode?: ContextStrategyPreset;
  readonly stages?: StageTrackingMode;
}

export interface SessionContextStrategyStore {
  read(sessionId: string): SessionContextStrategyEntry | undefined;
  write(sessionId: string, entry: SessionContextStrategyEntry): void;
  remove(sessionId: string): void;
}

export interface SessionContextStrategyRegistry {
  get(sessionId: string): SessionContextStrategyEntry | undefined;
  set(
    sessionId: string,
    entry: SessionContextStrategyEntry,
    options?: { readonly replace?: boolean },
  ): SessionContextStrategyEntry;
  inherit(childSessionId: string, parentSessionId: string): void;
  release(sessionId: string): void;
}

function isContextStrategyPreset(value: unknown): value is ContextStrategyPreset {
  return value === 'raw' || value === 'graph' || value === 'fold';
}

function isStageTrackingMode(value: unknown): value is StageTrackingMode {
  return value === 'off' || value === 'track' || value === 'steer';
}

function normalizeEntry(entry: SessionContextStrategyEntry): SessionContextStrategyEntry {
  return {
    ...(isContextStrategyPreset(entry.contextMode) ? { contextMode: entry.contextMode } : {}),
    ...(isStageTrackingMode(entry.stages) ? { stages: entry.stages } : {}),
  };
}

function isEmptyEntry(entry: SessionContextStrategyEntry): boolean {
  return entry.contextMode === undefined && entry.stages === undefined;
}

/**
 * Per-session context-strategy registry (`contextMode` + `stages`):
 * one in-memory + optional sidecar-backed entry per Session so daemon mode
 * (`ncoded`) honors per-session CLI/ACP flags without mutating `process.env`.
 */
export function createSessionContextStrategyRegistry(
  options: { readonly store?: SessionContextStrategyStore } = {},
): SessionContextStrategyRegistry {
  const entries = new Map<string, SessionContextStrategyEntry>();
  const store = options.store;

  const readEntry = (sessionId: string): SessionContextStrategyEntry | undefined => {
    const cached = entries.get(sessionId);
    if (cached) return cached;
    const persisted = store?.read(sessionId);
    if (persisted && !isEmptyEntry(persisted)) {
      entries.set(sessionId, persisted);
      return persisted;
    }
    return undefined;
  };

  return {
    get: (sessionId) => readEntry(sessionId),
    set: (sessionId, entry, setOptions) => {
      const normalized = normalizeEntry(entry);
      const current = setOptions?.replace ? undefined : readEntry(sessionId);
      const merged: SessionContextStrategyEntry = {
        ...(current?.contextMode !== undefined ? { contextMode: current.contextMode } : {}),
        ...(current?.stages !== undefined ? { stages: current.stages } : {}),
        ...(normalized.contextMode !== undefined ? { contextMode: normalized.contextMode } : {}),
        ...(normalized.stages !== undefined ? { stages: normalized.stages } : {}),
      };
      if (isEmptyEntry(merged)) {
        entries.delete(sessionId);
        store?.remove(sessionId);
        return {};
      }
      entries.set(sessionId, merged);
      store?.write(sessionId, merged);
      return merged;
    },
    inherit: (childSessionId, parentSessionId) => {
      const parent = readEntry(parentSessionId);
      if (!parent || isEmptyEntry(parent)) return;
      entries.set(childSessionId, parent);
      store?.write(childSessionId, parent);
    },
    release: (sessionId) => {
      entries.delete(sessionId);
      store?.remove(sessionId);
    },
  };
}

/**
 * File-backed store: one JSON sidecar per Session under
 * `<dataDir>/v2/session-context-strategy/`. Writes are atomic (tmp + rename).
 */
export function createSessionContextStrategyFileStore(
  dataDir: string,
): SessionContextStrategyStore {
  const directory = join(dataDir, 'v2', 'session-context-strategy');
  const fileOf = (sessionId: string) =>
    join(directory, `${Buffer.from(sessionId, 'utf8').toString('base64url')}.json`);
  return {
    read: (sessionId) => {
      let text: string;
      try {
        text = readFileSync(fileOf(sessionId), 'utf8');
      } catch {
        return undefined;
      }
      try {
        const raw = JSON.parse(text) as {
          schemaVersion?: unknown;
          contextMode?: unknown;
          stages?: unknown;
        };
        if (raw.schemaVersion !== STORE_SCHEMA_VERSION) return undefined;
        const entry = normalizeEntry({
          ...(isContextStrategyPreset(raw.contextMode) ? { contextMode: raw.contextMode } : {}),
          ...(isStageTrackingMode(raw.stages) ? { stages: raw.stages } : {}),
        });
        return isEmptyEntry(entry) ? undefined : entry;
      } catch {
        return undefined;
      }
    },
    write: (sessionId, entry) => {
      const file = fileOf(sessionId);
      mkdirSync(directory, { recursive: true });
      const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      writeFileSync(
        temporary,
        `${JSON.stringify({
          schemaVersion: STORE_SCHEMA_VERSION,
          ...(entry.contextMode !== undefined ? { contextMode: entry.contextMode } : {}),
          ...(entry.stages !== undefined ? { stages: entry.stages } : {}),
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
