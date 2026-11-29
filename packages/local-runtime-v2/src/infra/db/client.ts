import { mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

export type AppDb = BetterSQLite3Database;

interface BetterSqlite3Statement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): BetterSqlite3RunResult;
}

interface BetterSqlite3RunResult {
  readonly changes: number;
}

interface BetterSqlite3BackupProgress {
  readonly totalPages: number;
  readonly remainingPages: number;
}

interface BetterSqlite3OpenOptions {
  readonly readonly?: boolean;
  readonly fileMustExist?: boolean;
  readonly timeout?: number;
}

export interface BetterSqlite3Instance {
  exec(sql: string): void;
  prepare(sql: string): BetterSqlite3Statement;
  backup(filename: string): Promise<BetterSqlite3BackupProgress>;
  transaction<T>(fn: () => T): BetterSqlite3Transaction<T>;
  close(): void;
}

interface BetterSqlite3Transaction<T> {
  (): T;
  immediate(): T;
}

export type BetterSqlite3Constructor = new (
  filename: string,
  options?: BetterSqlite3OpenOptions,
) => BetterSqlite3Instance;

const DB_FILE = 'runtime-state.sqlite';
const DB_RELATIVE_PATH = join('v2', 'sqlite', DB_FILE);
const AUTO_VACUUM_INCREMENTAL = 2;
const DEFAULT_RECLAIM_STEP_BYTES = 16 * 1024 * 1024;
const NEW_DB_AUTO_VACUUM_PRAGMA = 'PRAGMA auto_vacuum = INCREMENTAL;';
const COMMON_DB_PRAGMAS = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  PRAGMA journal_size_limit = 67108864;
`;

export interface ReclaimFreePagesControls {
  shouldStop(): boolean;
  yieldToOtherWriters(): Promise<void>;
  readonly stepBytes?: number;
}

export interface ReclaimFreePagesResult {
  readonly outcome: 'not_incremental' | 'reclaimed' | 'nothing_to_reclaim' | 'partial';
  readonly freedBytes: number;
}

export interface DatabaseClientOptions {
  readonly dataDir: string;
  /** Override the better-sqlite3 load path for Electron native rebuilds. */
  readonly sqlite3ModulePath?: string;
  readonly readonly?: boolean;
}

export class DatabaseClient {
  private rawDb_: BetterSqlite3Instance | null = null;
  private drizzleDb: AppDb | null = null;
  private readonly dbPath: string;
  private readonly options: DatabaseClientOptions;

  constructor(options: DatabaseClientOptions) {
    this.options = options;
    this.dbPath = join(options.dataDir, DB_RELATIVE_PATH);
  }

  get db(): AppDb {
    if (!this.drizzleDb) this.open();
    if (!this.drizzleDb) throw new Error('Database connection was not initialized');
    return this.drizzleDb;
  }

  /** Get the underlying better-sqlite3 handle for raw SQL / migrations. */
  get rawDb(): BetterSqlite3Instance {
    if (!this.rawDb_) this.open();
    const rawDb = this.rawDb_;
    if (!rawDb) throw new Error('Database connection was not initialized');
    return rawDb;
  }

  /** Save the current connection to the specified file using SQLite's online backup API. */
  async backup(destinationPath: string): Promise<void> {
    await this.rawDb.backup(destinationPath);
  }

  /** Validate the backup through an independent read-only connection; only a single `ok` row passes. */
  hasValidIntegrity(databasePath: string): boolean {
    const Database = loadSqlite3Constructor(this.options.sqlite3ModulePath);
    const verificationDb = new Database(databasePath, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const rows = verificationDb.prepare('PRAGMA integrity_check').all();
      return rows.length === 1 && isIntegrityOkRow(rows[0]);
    } finally {
      verificationDb.close();
    }
  }

  /** Incrementally reclaim free SQLite pages when the database uses `auto_vacuum = INCREMENTAL`. */
  async reclaimFreePages(controls: ReclaimFreePagesControls): Promise<ReclaimFreePagesResult> {
    if (this.options.readonly) {
      return { outcome: 'not_incremental', freedBytes: 0 };
    }
    const db = this.rawDb;
    if (readNumericPragma(db, 'auto_vacuum') !== AUTO_VACUUM_INCREMENTAL) {
      return { outcome: 'not_incremental', freedBytes: 0 };
    }
    const pageSize = readNumericPragma(db, 'page_size');
    if (pageSize <= 0) {
      return { outcome: 'nothing_to_reclaim', freedBytes: 0 };
    }
    const stepPages = Math.max(
      1,
      Math.floor((controls.stepBytes ?? DEFAULT_RECLAIM_STEP_BYTES) / pageSize),
    );
    let reclaimedPages = 0;
    for (
      let freePages = readNumericPragma(db, 'freelist_count');
      freePages > 0;
      freePages = readNumericPragma(db, 'freelist_count')
    ) {
      if (controls.shouldStop()) {
        return { outcome: 'partial', freedBytes: reclaimedPages * pageSize };
      }
      db.exec(`PRAGMA incremental_vacuum(${Math.min(stepPages, freePages)});`);
      const after = readNumericPragma(db, 'freelist_count');
      if (after >= freePages) {
        return { outcome: 'partial', freedBytes: reclaimedPages * pageSize };
      }
      reclaimedPages += freePages - after;
      if (after > 0) {
        await controls.yieldToOtherWriters();
      }
    }
    return {
      outcome: reclaimedPages > 0 ? 'reclaimed' : 'nothing_to_reclaim',
      freedBytes: reclaimedPages * pageSize,
    };
  }

  /** Close the connection and release resources. */
  close(): void {
    if (this.rawDb_) {
      this.rawDb_.close();
      this.rawDb_ = null;
      this.drizzleDb = null;
    }
  }

  private open(): BetterSqlite3Instance {
    if (!this.options.readonly) {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    const isNew = !this.options.readonly && isEmptyOrMissingFile(this.dbPath);
    const Database = loadSqlite3Constructor(this.options.sqlite3ModulePath);
    const sqlite = new Database(
      this.dbPath,
      this.options.readonly ? { readonly: true, fileMustExist: true } : undefined,
    );
    try {
      if (!this.options.readonly) {
        if (isNew) {
          sqlite.exec(NEW_DB_AUTO_VACUUM_PRAGMA);
        }
        // v1 and v2 temporarily access the same database through separate connections; keep PRAGMAs aligned.
        sqlite.exec(COMMON_DB_PRAGMAS);
      }
      const drizzleDb = drizzle({ client: sqlite as never });
      this.rawDb_ = sqlite;
      this.drizzleDb = drizzleDb;
      return sqlite;
    } catch (error) {
      try {
        sqlite.close();
      } catch {
        // Preserve the connection initialization error.
      }
      throw error;
    }
  }
}

function isEmptyOrMissingFile(filePath: string): boolean {
  try {
    return statSync(filePath).size === 0;
  } catch {
    return true;
  }
}

function readNumericPragma(db: BetterSqlite3Instance, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
  if (!isObject(row)) return 0;
  const value = row[pragma];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Resolve the native SQLite constructor for target and read-only source connections. */
export function loadSqlite3Constructor(overrideModulePath?: string): BetterSqlite3Constructor {
  const overridePath = overrideModulePath?.trim() || process.env.MAVIS_SQLITE3_MODULE_PATH?.trim();
  const require = createRequire(import.meta.url);
  if (overridePath) {
    const loaded: unknown = createRequire(join(overridePath, 'package.json'))('better-sqlite3');
    return resolveSqliteConstructor(loaded);
  }
  const loaded: unknown = require('better-sqlite3');
  return resolveSqliteConstructor(loaded);
}

function resolveSqliteConstructor(loaded: unknown): BetterSqlite3Constructor {
  if (typeof loaded === 'function') return loaded as BetterSqlite3Constructor;
  if (isObject(loaded) && typeof loaded.default === 'function') {
    return loaded.default as BetterSqlite3Constructor;
  }
  throw new TypeError('better-sqlite3 module does not export a database constructor');
}

function isIntegrityOkRow(row: unknown): boolean {
  return isObject(row) && row.integrity_check === 'ok';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
