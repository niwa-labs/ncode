import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import process from 'node:process';

import { base64Stats, isBase64Candidate, safeStringify, type SafeStringifyOptions } from './render.js';

/** Maximum character length for string values inside Flight Recorder events. */
export const FLIGHT_RECORDER_MAX_STRING_CHARS = 2048;

export type FlightRecorderRole = 'daemon' | 'cli' | 'worker';

export type FlightEventKind =
  | 'tool.dispatch'
  | 'tool.outcome'
  | 'tool.permission'
  | 'bash.spawn'
  | 'llm.request'
  | 'llm.response'
  | 'llm.retry'
  | 'turn.settlement'
  | 'compaction.decision'
  | 'mcp.redirect'
  | 'stop.cascade'
  | 'tui.state';

export interface FlightEventMeta {
  readonly sessionId?: string;
  readonly turnId?: string;
}

export interface FlightEventRecord {
  readonly ts: string;
  readonly pid: number;
  readonly seq: number;
  readonly role?: FlightRecorderRole;
  readonly kind: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly data: Record<string, unknown>;
}

function resolveFlightRecorderPath(env: Record<string, string | undefined>): string | undefined {
  const raw =
    env.NCODE_FLIGHT_RECORDER !== undefined
      ? env.NCODE_FLIGHT_RECORDER
      : env.MCODE_FLIGHT_RECORDER;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function transformFlightString(s: string): unknown {
  if (isBase64Candidate(s)) return { redactedBase64: base64Stats(s) };
  if (s.length > FLIGHT_RECORDER_MAX_STRING_CHARS) {
    return `${s.slice(0, FLIGHT_RECORDER_MAX_STRING_CHARS)}…[truncated ${s.length} chars]`;
  }
  return s;
}

const FLIGHT_STRINGIFY_OPTIONS: SafeStringifyOptions = {
  filterSecrets: true,
  transformString: transformFlightString,
};

let targetPath: string | undefined = resolveFlightRecorderPath(process.env);
let currentRole: FlightRecorderRole | undefined;
let dirPrepared = false;
let seq = 0;
const recordedTokens = new WeakSet<object>();

/** Marks an internal result object as already recorded by a higher-level Flight Recorder site. */
export function markFlightEventRecorded(token: object): void {
  recordedTokens.add(token);
}

/** Returns `true` when `token` was already recorded via `markFlightEventRecorded`. */
export function wasFlightEventRecorded(token: unknown): boolean {
  return typeof token === 'object' && token !== null && recordedTokens.has(token);
}

/**
 * Cheap cached check: returns `true` only when `NCODE_FLIGHT_RECORDER` (or
 * legacy `MCODE_FLIGHT_RECORDER`) is configured to a non-empty file path.
 */
export function isFlightRecorderEnabled(): boolean {
  return targetPath !== undefined;
}

/** Tags subsequent Flight Recorder lines emitted by this process with `role`. */
export function setFlightRecorderRole(role: FlightRecorderRole): void {
  currentRole = role;
}

/**
 * Appends a single compact JSONL Flight Recorder event synchronously.
 *
 * - Zero overhead no-op when Flight Recorder is disabled.
 * - Redacts secrets (at every nesting depth), base64 payloads, and strings
 *   longer than 2048 chars via `safeStringify`.
 * - Durable across abrupt `process.exit()` and safe for concurrent multi-process
 *   writes via POSIX `O_APPEND` (`appendFileSync`).
 * - Fail-open: never throws and never disrupts runtime execution.
 */
export function recordFlightEvent(
  kind: FlightEventKind | string,
  data: Record<string, unknown>,
  meta?: FlightEventMeta,
): void {
  const filePath = targetPath;
  if (filePath === undefined) return;
  try {
    if (!dirPrepared) {
      mkdirSync(dirname(filePath), { recursive: true });
      dirPrepared = true;
    }
    seq += 1;
    const record: FlightEventRecord = {
      ts: new Date().toISOString(),
      pid: process.pid,
      seq,
      ...(currentRole !== undefined ? { role: currentRole } : {}),
      kind,
      ...(typeof meta?.sessionId === 'string' && meta.sessionId.length > 0
        ? { sessionId: meta.sessionId }
        : {}),
      ...(typeof meta?.turnId === 'string' && meta.turnId.length > 0
        ? { turnId: meta.turnId }
        : {}),
      data,
    };
    const line = safeStringify(record, FLIGHT_STRINGIFY_OPTIONS);
    appendFileSync(filePath, `${line}\n`, 'utf8');
  } catch {
    // Fail-open by contract: Flight Recorder must never throw or break runtime.
  }
}

/**
 * Test seam: reinitializes cached Flight Recorder env state, sequence counter,
 * directory cache, and process role.
 */
export function _initFlightRecorderForTests(env: Record<string, string | undefined>): void {
  targetPath = resolveFlightRecorderPath(env);
  currentRole = undefined;
  dirPrepared = false;
  seq = 0;
}
