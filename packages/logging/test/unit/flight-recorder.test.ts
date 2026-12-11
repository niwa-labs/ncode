import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  _initFlightRecorderForTests,
  isFlightRecorderEnabled,
  markFlightEventRecorded,
  recordFlightEvent,
  setFlightRecorderRole,
  wasFlightEventRecorded,
  type FlightEventRecord,
} from '../../src/index.js';
import { isSecretKey } from '../../src/env.js';

function base64OfBytes(n: number): { encoded: string; buf: Buffer } {
  const buf = Buffer.alloc(n, 1);
  for (let i = 0; i < n; i += 1) buf[i] = (i * 43 + 7) % 256;
  return { encoded: buf.toString('base64'), buf };
}

function readRecords(filePath: string): FlightEventRecord[] {
  const raw = readFileSync(filePath, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as FlightEventRecord);
}

describe('Flight Recorder (NCODE_FLIGHT_RECORDER)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'mavis-flight-recorder-'));
    _initFlightRecorderForTests({});
  });

  afterEach(() => {
    _initFlightRecorderForTests({});
    rmSync(dir, { recursive: true, force: true });
  });

  it('is a zero-I/O no-op when unset or blank', () => {
    const target = path.join(dir, 'never-created.jsonl');
    _initFlightRecorderForTests({});
    expect(isFlightRecorderEnabled()).toBe(false);
    expect(() => recordFlightEvent('tool.dispatch', { toolName: 'read' })).not.toThrow();
    expect(existsSync(target)).toBe(false);

    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: '   ' });
    expect(isFlightRecorderEnabled()).toBe(false);

    // Explicit empty NCODE_FLIGHT_RECORDER disables even when legacy MCODE_FLIGHT_RECORDER is set.
    _initFlightRecorderForTests({
      NCODE_FLIGHT_RECORDER: '',
      MCODE_FLIGHT_RECORDER: target,
    });
    expect(isFlightRecorderEnabled()).toBe(false);
    recordFlightEvent('tool.dispatch', { toolName: 'read' });
    expect(existsSync(target)).toBe(false);
  });

  it('falls back to MCODE_FLIGHT_RECORDER when NCODE_FLIGHT_RECORDER is unset', () => {
    const target = path.join(dir, 'legacy-fallback', 'trace.jsonl');
    _initFlightRecorderForTests({ MCODE_FLIGHT_RECORDER: `  ${target}  ` });
    expect(isFlightRecorderEnabled()).toBe(true);
    recordFlightEvent('llm.request', { model: 'm1' });
    const records = readRecords(target);
    expect(records).toHaveLength(1);
    expect(records[0]?.kind).toBe('llm.request');
    expect(records[0]?.data).toEqual({ model: 'm1' });
  });

  it('emits valid JSONL schema with monotonic seq, role tagging, and optional session/turn meta', () => {
    const target = path.join(dir, 'nested', 'dir', 'flight.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: target });
    expect(isFlightRecorderEnabled()).toBe(true);

    recordFlightEvent('tool.dispatch', { route: 'direct', toolName: 'read' });
    setFlightRecorderRole('daemon');
    recordFlightEvent(
      'tool.outcome',
      { route: 'direct', toolName: 'read', isError: false },
      { sessionId: 'ses-1', turnId: 'turn-1' },
    );
    setFlightRecorderRole('cli');
    recordFlightEvent('tui.state', { mode: 'regular', cols: 80, rows: 24 }, { sessionId: 'ses-1' });

    const records = readRecords(target);
    expect(records).toHaveLength(3);

    expect(records[0]).toMatchObject({
      pid: process.pid,
      seq: 1,
      kind: 'tool.dispatch',
      data: { route: 'direct', toolName: 'read' },
    });
    expect('role' in records[0]!).toBe(false);
    expect('sessionId' in records[0]!).toBe(false);
    expect('turnId' in records[0]!).toBe(false);
    expect(Number.isNaN(Date.parse(records[0]!.ts))).toBe(false);

    expect(records[1]).toMatchObject({
      pid: process.pid,
      seq: 2,
      role: 'daemon',
      kind: 'tool.outcome',
      sessionId: 'ses-1',
      turnId: 'turn-1',
      data: { route: 'direct', toolName: 'read', isError: false },
    });

    expect(records[2]).toMatchObject({
      pid: process.pid,
      seq: 3,
      role: 'cli',
      kind: 'tui.state',
      sessionId: 'ses-1',
      data: { mode: 'regular', cols: 80, rows: 24 },
    });
    expect('turnId' in records[2]!).toBe(false);
  });

  it('redacts all sensitive secret/header keys at every depth while keeping safe keys', () => {
    const sensitiveKeys = [
      'mcp-session-id',
      'Mcp-Session-Id',
      'last-event-id',
      'Last-Event-ID',
      'cookie',
      'set-cookie',
      'Set-Cookie',
      'authorization',
      'Authorization',
      'proxy-authorization',
      'x-api-key',
      'X-API-Key',
      'apiKey',
      'token',
      'secret',
      'password',
      'private_key',
    ];
    for (const key of sensitiveKeys) {
      expect(isSecretKey(key), `expected isSecretKey(${key}) === true`).toBe(true);
    }
    expect(isSecretKey('tokenring')).toBe(false);
    expect(isSecretKey('maxTokens')).toBe(false);

    const target = path.join(dir, 'secrets.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: target });

    const canaries: string[] = [];
    const nestedHeaders: Record<string, string> = {};
    const topData: Record<string, unknown> = {
      safeModel: 'minimax-m2',
      maxTokens: 4096,
      headers: nestedHeaders,
    };
    sensitiveKeys.forEach((key, idx) => {
      const canary = `CANARY_SECRET_${idx}_VALUE`;
      canaries.push(canary);
      topData[key] = canary;
      nestedHeaders[key] = `NESTED_${canary}`;
    });

    recordFlightEvent('mcp.redirect', topData);

    const raw = readFileSync(target, 'utf8');
    for (const canary of canaries) {
      expect(raw).not.toContain(canary);
    }
    const [record] = readRecords(target);
    expect(record?.data).toEqual({
      safeModel: 'minimax-m2',
      maxTokens: 4096,
      headers: {},
    });
  });

  it('redacts base64 bodies and truncates strings longer than 2048 chars without recursion', () => {
    const target = path.join(dir, 'bloat.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: target });

    const { encoded, buf } = base64OfBytes(3000);
    const longProse = `Hello world! `.repeat(300); // > 2048 chars, not base64
    const exactBoundary = 'x.'.repeat(1024); // 2048 chars exactly, non-base64 prose

    recordFlightEvent('llm.request', {
      imageBlob: encoded,
      longText: longProse,
      boundaryText: exactBoundary,
    });

    const raw = readFileSync(target, 'utf8');
    expect(raw).not.toContain(encoded.slice(0, 64));

    const [record] = readRecords(target);
    const data = record!.data as {
      imageBlob: { redactedBase64: { bytes: number; sha256: string } };
      longText: string;
      boundaryText: string;
    };
    expect(data.imageBlob).toEqual({
      redactedBase64: {
        bytes: buf.byteLength,
        sha256: createHash('sha256').update(buf).digest('hex').slice(0, 12),
      },
    });
    expect(data.longText).toBe(
      `${longProse.slice(0, 2048)}…[truncated ${longProse.length} chars]`,
    );
    expect(data.boundaryText).toBe(exactBoundary);
  });

  it('handles circular references, Error objects, and bigints safely', () => {
    const target = path.join(dir, 'hostile.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: target });

    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const err = new Error('boom');

    expect(() =>
      recordFlightEvent('tool.outcome', {
        circular,
        err,
        big: 9007199254740993n,
      }),
    ).not.toThrow();

    const [record] = readRecords(target);
    expect(record?.data).toMatchObject({
      circular: { ok: true, self: '[circular]' },
      err: { name: 'Error', message: 'boom' },
      big: '9007199254740993',
    });
  });

  it('fails open silently when target path is unwritable', () => {
    // Place a regular file where the parent directory would need to be created.
    const blockerFile = path.join(dir, 'not-a-directory');
    writeFileSync(blockerFile, 'occupied', 'utf8');
    const unwritable = path.join(blockerFile, 'sub', 'trace.jsonl');

    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: unwritable });
    expect(isFlightRecorderEnabled()).toBe(true);
    expect(() => recordFlightEvent('tool.dispatch', { toolName: 'bash' })).not.toThrow();
    expect(() => recordFlightEvent('tool.outcome', { toolName: 'bash' })).not.toThrow();
  });

  it('tracks recorded tokens without mutating the object shape', () => {
    const decision = { block: true, reason: 'Plan Mode policy denied write' };
    expect(wasFlightEventRecorded(decision)).toBe(false);
    expect(wasFlightEventRecorded(null)).toBe(false);
    markFlightEventRecorded(decision);
    expect(wasFlightEventRecorded(decision)).toBe(true);
    expect(Object.keys(decision)).toEqual(['block', 'reason']);
  });
});
