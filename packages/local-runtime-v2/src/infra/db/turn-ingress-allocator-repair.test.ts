import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DatabaseClient } from './client.js';
import { initializeDatabase } from './initialize.js';

const SEQUENCE_TABLE = 'local_runtime_turn_ingress_sequences';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function openInitializedDatabase(): Promise<{ database: DatabaseClient; dataDir: string }> {
  const dataDir = await mkdtemp(join(tmpdir(), 'turn-ingress-allocator-repair-'));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const database = new DatabaseClient({ dataDir });
  cleanup.push(() => database.close());
  await initializeDatabase({ database, dataDir });
  return { database, dataDir };
}

function insertTurnIngress(
  database: DatabaseClient,
  input: { readonly turnId: string; readonly sessionId: string; readonly acceptedSequence: number },
): void {
  database.rawDb
    .prepare(
      `INSERT INTO local_runtime_turn_ingress (
         turn_id,
         session_id,
         source,
         input_json,
         status,
         accepted_at_ms,
         accepted_sequence
       ) VALUES (?, ?, 'user', '{}', 'completed', 1000, ?)`,
    )
    .run(input.turnId, input.sessionId, input.acceptedSequence);
}

function insertSessionAndAgentState(
  database: DatabaseClient,
  input: { readonly sessionId: string; readonly turnId: string; readonly turnSequence: number },
): void {
  database.rawDb
    .prepare(
      `INSERT INTO local_runtime_sessions (session_id, record_json, updated_at_ms)
       VALUES (?, '{}', 1000)`,
    )
    .run(input.sessionId);
  database.rawDb
    .prepare(
      `INSERT INTO local_runtime_session_agent_state (
         session_id,
         turn_id,
         turn_sequence,
         event_id,
         updated_at_ms
       ) VALUES (?, ?, ?, 'evt-1', 1000)`,
    )
    .run(input.sessionId, input.turnId, input.turnSequence);
}

function allocateNextSequence(database: DatabaseClient, turnId: string): number {
  const row = database.rawDb
    .prepare(
      `INSERT INTO ${SEQUENCE_TABLE}(turn_id) VALUES (?) RETURNING sequence`,
    )
    .get(turnId) as { readonly sequence: number };
  return row.sequence;
}

function readSequenceRow(database: DatabaseClient): { readonly seq: unknown } | undefined {
  return database.rawDb
    .prepare('SELECT seq FROM sqlite_sequence WHERE name = ?')
    .get(SEQUENCE_TABLE) as { readonly seq: unknown } | undefined;
}

describe('turn-sequence allocator repair at database open', () => {
  it('inserts a missing sqlite_sequence row so the next sequence allocation continues at highWater + 1', async () => {
    const { database, dataDir } = await openInitializedDatabase();
    insertTurnIngress(database, { turnId: 'turn-1', sessionId: 'sess-1', acceptedSequence: 7 });
    database.rawDb.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(SEQUENCE_TABLE);
    expect(readSequenceRow(database)).toBeUndefined();

    const result = await initializeDatabase({ database, dataDir });

    expect(result.repairedTurnIngressAllocator).toEqual({
      previousState: 'missing',
      repairedHighWater: 7,
    });
    expect(result.turnIngressAllocatorRepairError).toBeUndefined();
    expect(readSequenceRow(database)).toEqual({ seq: 7 });
    expect(allocateNextSequence(database, 'turn-next')).toBe(8);
  });

  it('raises a lagging sqlite_sequence row and reports previousState behind and previousHighWater', async () => {
    const { database, dataDir } = await openInitializedDatabase();
    insertTurnIngress(database, { turnId: 'turn-1', sessionId: 'sess-1', acceptedSequence: 12 });
    database.rawDb
      .prepare('INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)')
      .run(SEQUENCE_TABLE, 4);

    const result = await initializeDatabase({ database, dataDir });

    expect(result.repairedTurnIngressAllocator).toEqual({
      previousState: 'behind',
      previousHighWater: 4,
      repairedHighWater: 12,
    });
    expect(result.turnIngressAllocatorRepairError).toBeUndefined();
    expect(readSequenceRow(database)).toEqual({ seq: 12 });
    expect(allocateNextSequence(database, 'turn-next')).toBe(13);
  });

  it('repairs a malformed non-numeric sqlite_sequence row and reports previousState malformed', async () => {
    const { database, dataDir } = await openInitializedDatabase();
    insertTurnIngress(database, { turnId: 'turn-1', sessionId: 'sess-1', acceptedSequence: 9 });
    database.rawDb
      .prepare('INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)')
      .run(SEQUENCE_TABLE, 'corrupted-text');

    const result = await initializeDatabase({ database, dataDir });

    expect(result.repairedTurnIngressAllocator).toEqual({
      previousState: 'malformed',
      repairedHighWater: 9,
    });
    expect(result.turnIngressAllocatorRepairError).toBeUndefined();
    expect(readSequenceRow(database)).toEqual({ seq: 9 });
    expect(allocateNextSequence(database, 'turn-next')).toBe(10);
  });

  it('raises lagging duplicate sqlite_sequence rows without lowering ahead rows or numeric-string seqs', async () => {
    const { database, dataDir } = await openInitializedDatabase();
    insertTurnIngress(database, { turnId: 'turn-1', sessionId: 'sess-1', acceptedSequence: 9 });
    database.rawDb
      .prepare('INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)')
      .run(SEQUENCE_TABLE, 4);
    database.rawDb
      .prepare('INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)')
      .run(SEQUENCE_TABLE, 15);

    const dupResult = await initializeDatabase({ database, dataDir });
    expect(dupResult.repairedTurnIngressAllocator).toEqual({
      previousState: 'behind',
      previousHighWater: 4,
      repairedHighWater: 9,
    });
    const rowsAfterDup = database.rawDb
      .prepare('SELECT seq FROM sqlite_sequence WHERE name = ? ORDER BY seq ASC')
      .all(SEQUENCE_TABLE);
    expect(rowsAfterDup).toEqual([{ seq: 9 }, { seq: 15 }]);

    // Subsequent open must be healthy and take zero write transaction.
    const txSpyHealthy = vi.spyOn(database.rawDb, 'transaction');
    const secondResult = await initializeDatabase({ database, dataDir });
    expect(secondResult.repairedTurnIngressAllocator).toBeUndefined();
    expect(txSpyHealthy).not.toHaveBeenCalled();
    txSpyHealthy.mockRestore();

    // A string-typed numeric seq >= highWater resumes at 25 under SQLite CAST semantics,
    // so it is healthy and must never be rewritten lower.
    database.rawDb.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(SEQUENCE_TABLE);
    database.rawDb
      .prepare('INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)')
      .run(SEQUENCE_TABLE, '25');
    const txSpyNumericStr = vi.spyOn(database.rawDb, 'transaction');
    const strResult = await initializeDatabase({ database, dataDir });
    expect(strResult.repairedTurnIngressAllocator).toBeUndefined();
    expect(txSpyNumericStr).not.toHaveBeenCalled();
    txSpyNumericStr.mockRestore();
    expect(readSequenceRow(database)).toEqual({ seq: '25' });
  });

  it('leaves an equal or ahead sqlite_sequence row untouched and takes no write transaction', async () => {
    const { database, dataDir } = await openInitializedDatabase();
    insertTurnIngress(database, { turnId: 'turn-1', sessionId: 'sess-1', acceptedSequence: 5 });
    database.rawDb
      .prepare('INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)')
      .run(SEQUENCE_TABLE, 5);

    const txSpyEqual = vi.spyOn(database.rawDb, 'transaction');
    const equalResult = await initializeDatabase({ database, dataDir });
    expect(equalResult.repairedTurnIngressAllocator).toBeUndefined();
    expect(equalResult.turnIngressAllocatorRepairError).toBeUndefined();
    expect(readSequenceRow(database)).toEqual({ seq: 5 });
    expect(txSpyEqual).not.toHaveBeenCalled();
    txSpyEqual.mockRestore();

    database.rawDb
      .prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?')
      .run(25, SEQUENCE_TABLE);

    const txSpyAhead = vi.spyOn(database.rawDb, 'transaction');
    const aheadResult = await initializeDatabase({ database, dataDir });
    expect(aheadResult.repairedTurnIngressAllocator).toBeUndefined();
    expect(aheadResult.turnIngressAllocatorRepairError).toBeUndefined();
    expect(readSequenceRow(database)).toEqual({ seq: 25 });
    expect(txSpyAhead).not.toHaveBeenCalled();
    txSpyAhead.mockRestore();
  });

  it('raises sqlite_sequence to local_runtime_session_agent_state.turn_sequence when higher than turn_ingress', async () => {
    const { database, dataDir } = await openInitializedDatabase();
    insertTurnIngress(database, { turnId: 'turn-1', sessionId: 'sess-1', acceptedSequence: 6 });
    insertSessionAndAgentState(database, {
      sessionId: 'sess-1',
      turnId: 'turn-deleted',
      turnSequence: 19,
    });
    database.rawDb
      .prepare('INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)')
      .run(SEQUENCE_TABLE, 6);

    const result = await initializeDatabase({ database, dataDir });

    expect(result.repairedTurnIngressAllocator).toEqual({
      previousState: 'behind',
      previousHighWater: 6,
      repairedHighWater: 19,
    });
    expect(readSequenceRow(database)).toEqual({ seq: 19 });
    expect(allocateNextSequence(database, 'turn-next')).toBe(20);
  });

  it('absorbs repair errors into turnIngressAllocatorRepairError without failing initializeDatabase', async () => {
    const { database, dataDir } = await openInitializedDatabase();
    insertTurnIngress(database, { turnId: 'turn-1', sessionId: 'sess-1', acceptedSequence: 4 });

    const originalPrepare = database.rawDb.prepare.bind(database.rawDb);
    const prepareSpy = vi.spyOn(database.rawDb, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('sqlite_sequence')) {
        throw new Error('simulated sqlite_sequence failure');
      }
      return originalPrepare(sql);
    });

    try {
      const result = await initializeDatabase({ database, dataDir });
      expect(result.repairedTurnIngressAllocator).toBeUndefined();
      expect(result.turnIngressAllocatorRepairError).toBe('simulated sqlite_sequence failure');
    } finally {
      prepareSpy.mockRestore();
    }
  });
});
