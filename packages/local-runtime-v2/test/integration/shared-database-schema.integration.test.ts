import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, describe, expect, it } from 'vitest';

import {
  closeLocalRuntimeDb,
  withLocalRuntimeDb,
} from '../../../local-runtime/src/persistence/db.js';
import { DatabaseClient } from '../../src/infra/db/client.js';
import { initializeDatabase } from '../../src/infra/db/initialize.js';

const SCHEMA_DIR = new URL('../../src/infra/db/schema/', import.meta.url);

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function schemaTables(): Promise<SQLiteTable[]> {
  const files = (await readdir(SCHEMA_DIR)).filter(
    (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
  );
  const modules = await Promise.all(files.map((name) => import(new URL(name, SCHEMA_DIR).href)));
  return modules
    .flatMap((module) => Object.values(module as Record<string, unknown>))
    .filter((value): value is SQLiteTable => value instanceof SQLiteTable);
}

describe('database shared by local-runtime and local-runtime-v2', () => {
  it('has every column the v2 schema reads when only local-runtime opened it first', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'shared-database-schema-'));
    cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
    withLocalRuntimeDb(dataDir, () => undefined);
    cleanup.push(() => closeLocalRuntimeDb(dataDir));
    const database = new DatabaseClient({ dataDir });
    cleanup.push(() => database.close());
    await initializeDatabase({ database, dataDir });

    const tables = await schemaTables();
    expect(tables.length).toBeGreaterThan(20);
    const missing = tables.flatMap((table) => {
      const { name, columns } = getTableConfig(table);
      const present = new Set(
        database.rawDb
          .prepare('SELECT name FROM pragma_table_info(?)')
          .all(name)
          .map((row) => (row as { name: string }).name),
      );
      // Bunny's store and the lazily created tables live elsewhere.
      if (present.size === 0) return [];
      return columns
        .filter((column) => column.name !== 'rowid' && !present.has(column.name))
        .map((column) => `${name}.${column.name}`);
    });
    expect(missing).toEqual([]);
  });
});
