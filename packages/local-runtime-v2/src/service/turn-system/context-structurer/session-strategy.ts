import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  COMPACTION_BACKGROUND_PERCENT_MAX,
  COMPACTION_BACKGROUND_PERCENT_MIN,
  COMPACTION_BLOCKING_PERCENT_MAX,
  COMPACTION_BLOCKING_PERCENT_MIN,
  COMPACTION_KEEP_RECENT_TOKENS_MAX,
  COMPACTION_KEEP_RECENT_TOKENS_MIN,
  isAdvisorCooldownSteps,
  isAdvisorReviewEverySteps,
  isAdvisorSource,
} from '@mavis/config';
import { isContextCompressionStrategyId } from '@mavis/context-compaction';
import type {
  AdvisorPlanStyle,
  AdvisorSessionMode,
  ContextStrategyPreset,
  SessionContextStrategyPayload,
  StageTrackingMode,
  ToolOutputAdmissionMode,
} from '@mavis/protocol/local';

const STORE_SCHEMA_VERSION = 2;
const LEGACY_STORE_SCHEMA_VERSION = 1;

export type SessionContextStrategyEntry = SessionContextStrategyPayload;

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
  return value === 'raw' || value === 'graph' || value === 'fold' || value === 'tail';
}

function isAdvisorPlanStyle(value: unknown): value is AdvisorPlanStyle {
  return value === 'standard' || value === 'conditional';
}

function isToolOutputAdmissionMode(value: unknown): value is ToolOutputAdmissionMode {
  return value === 'raw' || value === 'stub' || value === 'filter';
}

function isNonNegativeBoundedInt(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function isPositiveBoundedInt(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max;
}

function isBoundedInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isStageTrackingMode(value: unknown): value is StageTrackingMode {
  return value === 'off' || value === 'track' || value === 'steer';
}

function isAdvisorSessionMode(value: unknown): value is AdvisorSessionMode {
  return (
    value === 'off' ||
    value === 'tool' ||
    value === 'verify' ||
    value === 'proactive' ||
    value === 'guarded' ||
    value === 'adaptive'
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
  const toolOutputFilterModel = nonEmptyTrimmed(entry.toolOutputFilterModel);
  const toolOutputFilterEffort = nonEmptyTrimmed(entry.toolOutputFilterEffort);
  const rawBlockingPercent = isBoundedInt(
    entry.compactionBlockingPercent,
    COMPACTION_BLOCKING_PERCENT_MIN,
    COMPACTION_BLOCKING_PERCENT_MAX,
  )
    ? entry.compactionBlockingPercent
    : undefined;
  const rawBackgroundPercent = isBoundedInt(
    entry.compactionBackgroundPercent,
    COMPACTION_BACKGROUND_PERCENT_MIN,
    COMPACTION_BACKGROUND_PERCENT_MAX,
  )
    ? entry.compactionBackgroundPercent
    : undefined;
  const compactionBackgroundPercent =
    rawBackgroundPercent !== undefined && rawBlockingPercent !== undefined
      ? Math.min(rawBackgroundPercent, Math.max(COMPACTION_BACKGROUND_PERCENT_MIN, rawBlockingPercent - 1))
      : rawBackgroundPercent;
  const compactionKeepRecentTokens = isBoundedInt(
    entry.compactionKeepRecentTokens,
    COMPACTION_KEEP_RECENT_TOKENS_MIN,
    COMPACTION_KEEP_RECENT_TOKENS_MAX,
  )
    ? entry.compactionKeepRecentTokens
    : undefined;
  const compactionRequestShape =
    entry.compactionRequestShape === 'shared_prefix' || entry.compactionRequestShape === 'isolated'
      ? entry.compactionRequestShape
      : undefined;
  return {
    ...(isContextStrategyPreset(entry.contextMode) ? { contextMode: entry.contextMode } : {}),
    ...(isStageTrackingMode(entry.stages) ? { stages: entry.stages } : {}),
    ...(isContextCompressionStrategyId(entry.workerCompaction)
      ? { workerCompaction: entry.workerCompaction }
      : {}),
    ...(isContextCompressionStrategyId(entry.thinkerCompaction)
      ? { thinkerCompaction: entry.thinkerCompaction }
      : {}),
    ...(typeof entry.proactiveCompaction === 'boolean'
      ? { proactiveCompaction: entry.proactiveCompaction }
      : {}),
    ...(compactionBackgroundPercent !== undefined ? { compactionBackgroundPercent } : {}),
    ...(rawBlockingPercent !== undefined ? { compactionBlockingPercent: rawBlockingPercent } : {}),
    ...(compactionKeepRecentTokens !== undefined ? { compactionKeepRecentTokens } : {}),
    ...(typeof entry.compactionRetainUserMessages === 'boolean'
      ? { compactionRetainUserMessages: entry.compactionRetainUserMessages }
      : {}),
    ...(compactionRequestShape !== undefined ? { compactionRequestShape } : {}),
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
    ...(isNonNegativeBoundedInt(entry.advisorHorizonSteps, 1_000)
      ? { advisorHorizonSteps: entry.advisorHorizonSteps }
      : {}),
    ...(isAdvisorPlanStyle(entry.advisorPlanStyle)
      ? { advisorPlanStyle: entry.advisorPlanStyle }
      : {}),
    ...(isPositiveBoundedInt(entry.advisorMaxCalls, 100)
      ? { advisorMaxCalls: entry.advisorMaxCalls }
      : {}),
    ...(typeof entry.structuralGuards === 'boolean'
      ? { structuralGuards: entry.structuralGuards }
      : {}),
    ...(isToolOutputAdmissionMode(entry.toolOutputMode)
      ? { toolOutputMode: entry.toolOutputMode }
      : {}),
    ...(isPositiveBoundedInt(entry.toolOutputMinBytes, 10_485_760)
      ? { toolOutputMinBytes: entry.toolOutputMinBytes }
      : {}),
    ...(toolOutputFilterModel !== undefined ? { toolOutputFilterModel } : {}),
    ...(toolOutputFilterEffort !== undefined ? { toolOutputFilterEffort } : {}),
    ...(isPositiveBoundedInt(entry.maxSteps, 10_000)
      ? { maxSteps: entry.maxSteps }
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
      const base: Record<string, unknown> = { ...(current ?? {}) };
      if (Array.isArray(entry.clearFields)) {
        for (const field of entry.clearFields) {
          if (typeof field === 'string' && field !== 'clearFields') {
            delete base[field];
          }
        }
      }
      if (entry.proactiveCompaction === null) {
        delete base.proactiveCompaction;
      }
      if (entry.compactionBackgroundPercent === null) {
        delete base.compactionBackgroundPercent;
      }
      if (entry.compactionBlockingPercent === null) {
        delete base.compactionBlockingPercent;
      }
      if (entry.compactionKeepRecentTokens === null) {
        delete base.compactionKeepRecentTokens;
      }
      if (entry.compactionRetainUserMessages === null) {
        delete base.compactionRetainUserMessages;
      }
      if (entry.compactionRequestShape === null) {
        delete base.compactionRequestShape;
      }
      const merged: SessionContextStrategyEntry = normalizeEntry({
        ...(base as SessionContextStrategyEntry),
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
