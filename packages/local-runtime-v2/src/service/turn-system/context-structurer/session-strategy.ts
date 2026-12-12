import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  isAdvisorCooldownSteps,
  isAdvisorReviewEverySteps,
  isAdvisorSource,
} from '@mavis/config';
import {
  isContextCompressionStrategyId,
  type ContextCompressionStrategyId,
} from '@mavis/context-compaction';
import type {
  AdvisorSessionMode,
  AdvisorStreamSource,
  ContextStrategyPreset,
  SessionContextStrategyPayload,
  StageTrackingMode,
} from '@mavis/protocol/local';

const STORE_SCHEMA_VERSION = 2;
const LEGACY_STORE_SCHEMA_VERSION = 1;

export interface SessionContextStrategyEntry extends SessionContextStrategyPayload {
  readonly contextMode?: ContextStrategyPreset;
  readonly stages?: StageTrackingMode;
  readonly workerCompaction?: ContextCompressionStrategyId;
  readonly thinkerCompaction?: ContextCompressionStrategyId;
  readonly thinkerModel?: string;
  readonly thinkerEffort?: string;
  readonly thinkerAdvisorModel?: string;
  readonly thinkerAdvisorEffort?: string;
  readonly advisorMode?: AdvisorSessionMode;
  readonly advisorModel?: string;
  readonly advisorEffort?: string;
  readonly advisorSource?: AdvisorStreamSource;
  readonly advisorEverySteps?: number;
  readonly advisorCooldownSteps?: number;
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

function isAdvisorSessionMode(value: unknown): value is AdvisorSessionMode {
  return (
    value === 'off' ||
    value === 'tool' ||
    value === 'proactive' ||
    value === 'thinker_gated' ||
    value === 'triage' ||
    value === 'commit_gate' ||
    value === 'belief_ledger' ||
    value === 'dual'
  );
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeEntry(entry: SessionContextStrategyEntry): SessionContextStrategyEntry {
  const thinkerModel = nonEmptyTrimmed(entry.thinkerModel);
  const thinkerEffort = nonEmptyTrimmed(entry.thinkerEffort);
  const thinkerAdvisorModel = nonEmptyTrimmed(entry.thinkerAdvisorModel);
  const thinkerAdvisorEffort = nonEmptyTrimmed(entry.thinkerAdvisorEffort);
  const advisorModel = nonEmptyTrimmed(entry.advisorModel);
  const advisorEffort = nonEmptyTrimmed(entry.advisorEffort);
  return {
    ...(isContextStrategyPreset(entry.contextMode) ? { contextMode: entry.contextMode } : {}),
    ...(isStageTrackingMode(entry.stages) ? { stages: entry.stages } : {}),
    ...(isContextCompressionStrategyId(entry.workerCompaction)
      ? { workerCompaction: entry.workerCompaction }
      : {}),
    ...(isContextCompressionStrategyId(entry.thinkerCompaction)
      ? { thinkerCompaction: entry.thinkerCompaction }
      : {}),
    ...(thinkerModel !== undefined ? { thinkerModel } : {}),
    ...(thinkerEffort !== undefined ? { thinkerEffort } : {}),
    ...(thinkerAdvisorModel !== undefined ? { thinkerAdvisorModel } : {}),
    ...(thinkerAdvisorEffort !== undefined ? { thinkerAdvisorEffort } : {}),
    ...(isAdvisorSessionMode(entry.advisorMode) ? { advisorMode: entry.advisorMode } : {}),
    ...(advisorModel !== undefined ? { advisorModel } : {}),
    ...(advisorEffort !== undefined ? { advisorEffort } : {}),
    ...(isAdvisorSource(entry.advisorSource) ? { advisorSource: entry.advisorSource } : {}),
    ...(isAdvisorReviewEverySteps(entry.advisorEverySteps)
      ? { advisorEverySteps: entry.advisorEverySteps }
      : {}),
    ...(isAdvisorCooldownSteps(entry.advisorCooldownSteps)
      ? { advisorCooldownSteps: entry.advisorCooldownSteps }
      : {}),
  };
}

function isEmptyEntry(entry: SessionContextStrategyEntry): boolean {
  return Object.keys(entry).length === 0;
}

/**
 * Per-session context, compaction, Thinker, and Advisor strategy registry:
 * one in-memory + optional sidecar-backed entry per Session so daemon mode
 * (`ncoded`) honors per-session CLI/ACP/SDK overrides without mutating
 * `process.env` or global `config.yaml`.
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
      const merged: SessionContextStrategyEntry = normalizeEntry({
        ...(current ?? {}),
        ...normalized,
      });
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
      const cloned: SessionContextStrategyEntry = { ...parent };
      entries.set(childSessionId, cloned);
      store?.write(childSessionId, cloned);
    },
    release: (sessionId) => {
      entries.delete(sessionId);
      store?.remove(sessionId);
    },
  };
}

/**
 * File-backed store: one JSON sidecar per Session under
 * `<dataDir>/v2/session-context-strategy/`. Backward-compatible with
 * `schemaVersion: 1` files; writes are atomic (tmp + rename).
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
        const raw = JSON.parse(text) as Record<string, unknown>;
        if (
          raw.schemaVersion !== STORE_SCHEMA_VERSION &&
          raw.schemaVersion !== LEGACY_STORE_SCHEMA_VERSION
        ) {
          return undefined;
        }
        const entry = normalizeEntry(raw as SessionContextStrategyEntry);
        return isEmptyEntry(entry) ? undefined : entry;
      } catch {
        return undefined;
      }
    },
    write: (sessionId, entry) => {
      const normalized = normalizeEntry(entry);
      const file = fileOf(sessionId);
      mkdirSync(directory, { recursive: true });
      const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      writeFileSync(
        temporary,
        `${JSON.stringify({
          schemaVersion: STORE_SCHEMA_VERSION,
          ...normalized,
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
