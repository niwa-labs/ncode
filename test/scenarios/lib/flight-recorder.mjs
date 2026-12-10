// Reusable reader, filter, waiter, and secret-redaction asserter for Ncode's
// NCODE_FLIGHT_RECORDER JSONL trace format:
//   { ts, pid, seq, role?, kind, sessionId?, turnId?, data }
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

/**
 * Parse all valid JSONL flight-recorder events from `filePath`.
 * Tolerates missing files, empty files, blank lines, and incomplete trailing writes.
 */
export function readFlightEvents(filePath) {
  if (!filePath || !existsSync(filePath)) return [];
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  if (!raw) return [];

  const events = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed);
      }
    } catch {
      // Ignore partial or interleaved trailing line during concurrent reads.
    }
  }
  return events;
}

/**
 * Filter parsed flight-recorder events by kind, data.route, data.toolName,
 * sessionId, role, turnId, and/or custom predicate.
 */
export function filterFlightEvents(
  events,
  { kind, route, toolName, sessionId, role, turnId, predicate } = {},
) {
  if (!Array.isArray(events)) return [];
  return events.filter((ev) => {
    if (!ev || typeof ev !== 'object') return false;
    if (kind !== undefined) {
      if (typeof kind === 'string' && ev.kind !== kind) return false;
      if (Array.isArray(kind) && !kind.includes(ev.kind)) return false;
      if (kind instanceof RegExp && !kind.test(String(ev.kind ?? ''))) return false;
    }
    if (route !== undefined && ev.data?.route !== route) return false;
    if (toolName !== undefined && ev.data?.toolName !== toolName) return false;
    if (sessionId !== undefined) {
      const evSession = ev.sessionId ?? ev.data?.sessionId;
      if (evSession !== sessionId) return false;
    }
    if (role !== undefined && ev.role !== role) return false;
    if (turnId !== undefined) {
      const evTurn = ev.turnId ?? ev.data?.turnId;
      if (evTurn !== turnId) return false;
    }
    if (typeof predicate === 'function' && !predicate(ev)) return false;
    return true;
  });
}

/**
 * Poll `filePath` until an event satisfies `predicate` (a function or a filter
 * object accepted by `filterFlightEvents`).
 */
export async function waitForFlightEvent(filePath, predicate, timeoutMs = 10000) {
  const matcher = normalizeEventMatcher(predicate);
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const events = readFlightEvents(filePath);
    const hit = events.find(matcher);
    if (hit !== undefined) return hit;

    if (Date.now() >= deadline) {
      const kinds = events
        .slice(-20)
        .map((ev) => `${ev.kind}${ev.data?.route ? `(${ev.data.route})` : ''}`)
        .join(', ');
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for flight event in ${filePath} ` +
          `(seen ${events.length} events; recent kinds: ${kinds || 'none'})`,
      );
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 25);
      timer.unref?.();
    });
  }
}

/**
 * Verify none of the provided canary secrets/tokens appear anywhere in the raw
 * flight-recorder JSONL file.
 */
export function assertNoSecretValues(filePath, secrets) {
  const list = (typeof secrets === 'string' ? [secrets] : Array.from(secrets ?? [])).filter(
    (s) => typeof s === 'string' && s.length > 0,
  );
  assert.ok(
    list.length > 0,
    'assertNoSecretValues requires at least one non-empty secret string to check',
  );
  if (!filePath || !existsSync(filePath)) return;
  const raw = readFileSync(filePath, 'utf8');
  for (const secret of list) {
    assert.equal(
      raw.includes(secret),
      false,
      `Canary secret leaked into flight recorder file "${filePath}" (matched secret length ${secret.length})`,
    );
  }
}

function normalizeEventMatcher(predicate) {
  if (typeof predicate === 'function') return predicate;
  if (typeof predicate === 'string') return (ev) => ev?.kind === predicate;
  if (predicate instanceof RegExp) return (ev) => predicate.test(String(ev?.kind ?? ''));
  if (predicate && typeof predicate === 'object') {
    return (ev) => filterFlightEvents([ev], predicate).length > 0;
  }
  throw new TypeError(
    'waitForFlightEvent predicate must be a function, string, RegExp, or filter object',
  );
}
