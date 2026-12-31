import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadBetterSqlite3 } from '@mavis/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { DatabaseClient } from './client.js';
import { initializeDatabase } from './initialize.js';
import { runMigrations } from './migrate.js';
import { ALL_MIGRATIONS } from './migrations.js';
import {
  NCODE_MIGRATION_TABLE,
  runNcodeMigrations,
  type NcodeMigrationEntry,
} from './ncode-migrate.js';
import { NCODE_MIGRATIONS } from './ncode-migrations.js';

const LATEST_UPSTREAM_VERSION = Math.max(...ALL_MIGRATIONS.map(({ version }) => version));

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function openDatabase(): Promise<{ database: DatabaseClient; dataDir: string }> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ncode-migrations-'));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const database = new DatabaseClient({ dataDir });
  cleanup.push(() => database.close());
  return { database, dataDir };
}

function upstreamVersions(database: DatabaseClient): number[] {
  return database.rawDb
    .prepare('SELECT version FROM local_runtime_v2_schema_migrations ORDER BY version')
    .all()
    .map((row) => (row as { version: number }).version);
}

function ncodeIds(database: DatabaseClient): string[] {
  return database.rawDb
    .prepare(`SELECT id FROM ${NCODE_MIGRATION_TABLE} ORDER BY id`)
    .all()
    .map((row) => (row as { id: string }).id);
}

function hasIndex(database: DatabaseClient, name: string): boolean {
  return Boolean(
    database.rawDb
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(name),
  );
}

function hasFailureReason(database: DatabaseClient): boolean {
  return Boolean(
    database.rawDb
      .prepare(
        "SELECT 1 FROM pragma_table_info('local_runtime_turn_ingress') WHERE name = 'failure_reason'",
      )
      .get(),
  );
}

async function backupCount(dataDir: string): Promise<number> {
  const entries = await readdir(join(dataDir, 'v2', 'sqlite', 'backups')).catch(() => []);
  return entries.filter((name) => name.endsWith('.sqlite')).length;
}

function tableColumns(database: DatabaseClient): Map<string, string> {
  const tables = database.rawDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => (row as { name: string }).name);
  return new Map(
    tables.map((table) => [
      table,
      database.rawDb
        .prepare('SELECT name FROM pragma_table_info(?) ORDER BY name')
        .all(table)
        .map((row) => (row as { name: string }).name)
        .join(','),
    ]),
  );
}

/**
 * Compare a fresh database with the order an existing database sees: upstream
 * up to each fork change's base, the fork change, then later upstream changes.
 */
async function replayChangedTables(
  forkMigrations: readonly NcodeMigrationEntry[],
): Promise<string[]> {
  const { database: fresh } = await openDatabase();
  runMigrations(fresh.rawDb, ALL_MIGRATIONS);
  runNcodeMigrations(fresh.rawDb, forkMigrations);
  const expected = tableColumns(fresh);
  const changed = new Set<string>();
  for (const [index, forkMigration] of forkMigrations.entries()) {
    const { database } = await openDatabase();
    runMigrations(
      database.rawDb,
      ALL_MIGRATIONS.filter((migration) => migration.version <= forkMigration.baseUpstreamVersion),
    );
    runNcodeMigrations(database.rawDb, forkMigrations.slice(0, index + 1));
    runMigrations(database.rawDb, ALL_MIGRATIONS);
    runNcodeMigrations(database.rawDb, forkMigrations);
    for (const [table, columns] of tableColumns(database)) {
      if (expected.get(table) !== columns) changed.add(table);
    }
  }
  return [...changed].sort();
}

describe('Ncode fork migrations', () => {
  it('keeps upstream versions unchanged and records fork changes by name', async () => {
    const { database, dataDir } = await openDatabase();

    const first = await initializeDatabase({ database, dataDir });
    expect(first.pendingVersions).toEqual(ALL_MIGRATIONS.map((migration) => migration.version));
    expect(first.pendingNcodeMigrations).toEqual([
      '0001_add_turn_failure_reason',
      '0002_add_sidebar_query_indexes',
    ]);
    expect(Math.max(...upstreamVersions(database))).toBe(LATEST_UPSTREAM_VERSION);
    expect(upstreamVersions(database)).not.toContain(19);
    expect(ncodeIds(database)).toEqual(NCODE_MIGRATIONS.map((migration) => migration.id));
    expect(hasFailureReason(database)).toBe(true);
    expect(hasIndex(database, 'idx_ncode_projects_sidebar_position_v1')).toBe(true);
    expect(hasIndex(database, 'idx_ncode_sessions_project_root_recency_v1')).toBe(true);

    const second = await initializeDatabase({ database, dataDir });
    expect(second.pendingVersions).toEqual([]);
    expect(second.pendingNcodeMigrations).toEqual([]);
    expect(second.backup.created).toBe(false);
  });

  it('upgrades a database whose later upstream numbers came from a published build', async () => {
    const { database, dataDir } = await openDatabase();
    runMigrations(database.rawDb, ALL_MIGRATIONS);
    // Simulate a future published build that recorded newer versions with its own tables.
    const insertMarker = database.rawDb.prepare(
      'INSERT INTO local_runtime_v2_schema_migrations (version, applied_at_ms) VALUES (?, 1)',
    );
    for (let offset = 1; offset <= 17; offset += 1) {
      insertMarker.run(LATEST_UPSTREAM_VERSION + offset);
    }
    database.rawDb.exec(`
      CREATE TABLE local_runtime_v2_future_published_scopes (scope_id TEXT PRIMARY KEY, body TEXT);
      INSERT INTO local_runtime_v2_future_published_scopes VALUES ('scope-1', 'kept');
    `);
    expect(hasFailureReason(database)).toBe(false);

    const result = await initializeDatabase({ database, dataDir });

    expect(result.pendingVersions).toEqual([]);
    expect(result.pendingNcodeMigrations).toEqual([
      '0001_add_turn_failure_reason',
      '0002_add_sidebar_query_indexes',
    ]);
    expect(result.backup.created).toBe(true);
    expect(await backupCount(dataDir)).toBe(1);
    expect(hasFailureReason(database)).toBe(true);
    expect(hasIndex(database, 'idx_ncode_projects_sidebar_position_v1')).toBe(true);
    expect(hasIndex(database, 'idx_ncode_sessions_project_root_recency_v1')).toBe(true);
    expect(upstreamVersions(database).filter((version) => version > LATEST_UPSTREAM_VERSION)).toHaveLength(17);
    expect(
      database.rawDb.prepare('SELECT body FROM local_runtime_v2_future_published_scopes').all(),
    ).toEqual([{ body: 'kept' }]);
  });

  it('accepts a column that an upstream change already created', async () => {
    const { database, dataDir } = await openDatabase();
    runMigrations(database.rawDb, ALL_MIGRATIONS);
    database.rawDb.exec('ALTER TABLE local_runtime_turn_ingress ADD COLUMN failure_reason TEXT');

    await initializeDatabase({ database, dataDir });

    expect(ncodeIds(database)).toEqual([
      '0001_add_turn_failure_reason',
      '0002_add_sidebar_query_indexes',
    ]);
    expect(hasFailureReason(database)).toBe(true);
  });

  it('accepts sidebar indexes that already exist and supports legacy inserts without listed_at_ms', async () => {
    const { database, dataDir } = await openDatabase();
    runMigrations(database.rawDb, ALL_MIGRATIONS);
    database.rawDb.exec(`
      CREATE INDEX idx_ncode_projects_sidebar_position_v1
      ON local_runtime_projects(
        hidden,
        pinned DESC,
        order_index ASC,
        COALESCE(listed_at_ms, created_at_ms) DESC,
        project_id ASC
      );
      CREATE INDEX idx_ncode_sessions_project_root_recency_v1
      ON local_runtime_sessions(
        project_id,
        archived,
        updated_at_ms DESC,
        created_at_ms DESC,
        session_id ASC
      )
      WHERE columnar_version = 3 AND parent_session_id IS NULL;
    `);

    await initializeDatabase({ database, dataDir });

    expect(ncodeIds(database)).toEqual(NCODE_MIGRATIONS.map((migration) => migration.id));
    expect(hasIndex(database, 'idx_ncode_projects_sidebar_position_v1')).toBe(true);
    expect(hasIndex(database, 'idx_ncode_sessions_project_root_recency_v1')).toBe(true);

    // Simulate an older MCode build inserting a project row without setting `listed_at_ms`.
    database.rawDb
      .prepare(
        `INSERT INTO local_runtime_projects (project_kind, workspace_dir, created_at_ms, updated_at_ms)
         VALUES ('workspace', '/tmp/legacy-writer-workspace', 1000, 1000)`,
      )
      .run();
    const row = database.rawDb
      .prepare(
        `SELECT COALESCE(listed_at_ms, created_at_ms) AS pos FROM local_runtime_projects
         WHERE workspace_dir = '/tmp/legacy-writer-workspace'`,
      )
      .get() as { pos: number };
    expect(row.pos).toBe(1000);
  });

  it('keeps fork columns when later upstream migrations run after them', async () => {
    expect(await replayChangedTables(NCODE_MIGRATIONS)).toEqual([]);
  });

  it('detects an upstream rebuild that drops a fork column', async () => {
    // Upstream m26 rebuilds local_runtime_v2_cron_runs; a fork column added
    // against an earlier upstream base does not survive that rebuild.
    const probe: NcodeMigrationEntry = {
      id: '0001_probe_cron_run_column',
      baseUpstreamVersion: 25,
      up(db) {
        db.exec('ALTER TABLE local_runtime_v2_cron_runs ADD COLUMN ncode_probe TEXT');
      },
    };

    expect(await replayChangedTables([probe])).toEqual(['local_runtime_v2_cron_runs']);
  });

  it('rolls back a failed fork migration without recording it', async () => {
    const { database } = await openDatabase();
    const failing = {
      id: '0002_failing_change',
      baseUpstreamVersion: 36,
      up(db: { exec(sql: string): void }) {
        db.exec('CREATE TABLE ncode_partial_change (id INTEGER)');
        throw new Error('boom');
      },
    };

    expect(() => runNcodeMigrations(database.rawDb, [failing])).toThrow('boom');
    expect(ncodeIds(database)).toEqual([]);
    expect(
      database.rawDb
        .prepare("SELECT 1 FROM sqlite_master WHERE name = 'ncode_partial_change'")
        .get(),
    ).toBeUndefined();
  });

  it('rejects ambiguous fork registries', async () => {
    const { database } = await openDatabase();
    const entry = { id: '0002_change', baseUpstreamVersion: 36, up: () => undefined };

    expect(() => runNcodeMigrations(database.rawDb, [entry, entry])).toThrow('Duplicate');
    expect(() =>
      runNcodeMigrations(database.rawDb, [entry, { ...entry, id: '0001_earlier' }]),
    ).toThrow('ascending');
    expect(() => runNcodeMigrations(database.rawDb, [{ ...entry, id: '37' }])).toThrow(
      'Invalid Ncode migration id',
    );
  });
});

describe('DatabaseClient incremental auto_vacuum and reclaimFreePages', () => {
  it('enables auto_vacuum = INCREMENTAL and journal_size_limit on newly created databases and reclaims freed pages', async () => {
    const { database } = await openDatabase();
    expect(database.rawDb.pragma('auto_vacuum', { simple: true })).toBe(2);
    expect(database.rawDb.pragma('journal_size_limit', { simple: true })).toBe(67_108_864);

    database.rawDb.exec('CREATE TABLE junk (id INTEGER PRIMARY KEY, body TEXT)');
    const insert = database.rawDb.prepare('INSERT INTO junk (body) VALUES (?)');
    const payload = 'x'.repeat(4096);
    database.rawDb.transaction(() => {
      for (let i = 0; i < 60; i += 1) insert.run(payload);
    })();
    database.rawDb.exec('DELETE FROM junk');

    const freelistBefore = Number(database.rawDb.pragma('freelist_count', { simple: true }));
    expect(freelistBefore).toBeGreaterThan(0);

    let yields = 0;
    const result = await database.reclaimFreePages({
      shouldStop: () => false,
      yieldToOtherWriters: async () => {
        yields += 1;
      },
      stepBytes: 16 * 1024,
    });
    expect(result.outcome).toBe('reclaimed');
    expect(result.freedBytes).toBeGreaterThan(0);
    expect(yields).toBeGreaterThan(0);
    expect(Number(database.rawDb.pragma('freelist_count', { simple: true }))).toBe(0);

    const second = await database.reclaimFreePages({
      shouldStop: () => false,
      yieldToOtherWriters: async () => undefined,
    });
    expect(second).toEqual({ outcome: 'nothing_to_reclaim', freedBytes: 0 });
  });

  it('returns partial when shouldStop trips during reclaimFreePages', async () => {
    const { database } = await openDatabase();
    database.rawDb.exec('CREATE TABLE junk (id INTEGER PRIMARY KEY, body TEXT)');
    const insert = database.rawDb.prepare('INSERT INTO junk (body) VALUES (?)');
    const payload = 'y'.repeat(4096);
    database.rawDb.transaction(() => {
      for (let i = 0; i < 40; i += 1) insert.run(payload);
    })();
    database.rawDb.exec('DELETE FROM junk');

    const result = await database.reclaimFreePages({
      shouldStop: () => true,
      yieldToOtherWriters: async () => undefined,
    });
    expect(result).toEqual({ outcome: 'partial', freedBytes: 0 });
  });

  it('leaves existing non-empty NONE databases untouched and reports not_incremental', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ncode-legacy-db-'));
    cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
    const dbDir = join(dataDir, 'v2', 'sqlite');
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'runtime-state.sqlite');
    const Database = loadBetterSqlite3();
    const preExisting = new Database(dbPath);
    preExisting.pragma('auto_vacuum = NONE');
    preExisting.exec('CREATE TABLE existing_data (id INTEGER PRIMARY KEY, val TEXT)');
    preExisting.prepare('INSERT INTO existing_data (val) VALUES (?)').run('hello');
    preExisting.close();

    const database = new DatabaseClient({ dataDir });
    cleanup.push(() => database.close());

    expect(database.rawDb.pragma('auto_vacuum', { simple: true })).toBe(0);
    const reclaim = await database.reclaimFreePages({
      shouldStop: () => false,
      yieldToOtherWriters: async () => undefined,
    });
    expect(reclaim).toEqual({ outcome: 'not_incremental', freedBytes: 0 });
  });
});
