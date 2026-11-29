import { randomUUID } from 'node:crypto';
import { mkdir, lstat, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import { join } from 'node:path';

import type { DatabaseClient } from './client.js';
import type { StorageRetentionPolicy, StorageRetentionPolicyControls } from '../storage-retention/registry.js';

const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_BACKUP_RETENTION_DAYS = 3;
const DEFAULT_BACKUP_RETENTION_MS = DEFAULT_BACKUP_RETENTION_DAYS * DAY_MS;
const BACKUP_DIRECTORY = join('v2', 'sqlite', 'backups');
const BACKUP_FILE_PREFIX = 'runtime-state-before-v2-migration';
const BACKUP_META_SUFFIX = '.meta.json';
const BACKUP_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal', BACKUP_META_SUFFIX] as const;
const BACKUP_FILE_PATTERN = new RegExp(
  `^${BACKUP_FILE_PREFIX}-(\\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.sqlite$`,
  'iu',
);

const DATABASE_BACKUP_INITIALIZATION_ERROR_CODE = 'LOCAL_RUNTIME_V2_DATABASE_BACKUP_FAILED';

class DatabaseBackupInitializationError extends Error {
  readonly code = DATABASE_BACKUP_INITIALIZATION_ERROR_CODE;

  constructor(cause?: unknown) {
    super('Local runtime database backup failed');
    this.name = 'DatabaseBackupInitializationError';
    if (cause !== undefined) this.cause = cause;
  }
}

export type DatabaseBackupResult =
  | { readonly created: false }
  | {
      readonly created: true;
      readonly backupId: string;
      readonly fileName: string;
      readonly createdAtMs: number;
      /** File metadata captured before the successful integrity check, valid only in this run. */
      readonly verifiedFileIdentity: string;
      /** Wall-clock cost of the online backup copy, for startup timing diagnostics. */
      readonly backupMs: number;
      /** Wall-clock cost of the post-copy integrity verification. */
      readonly integrityMs: number;
      /** Size of the produced backup file, or undefined when it could not be read. */
      readonly sizeBytes?: number;
    };

export type CreatedDatabaseBackup = Extract<DatabaseBackupResult, { readonly created: true }>;

interface DatabaseBackupPort {
  backup(destinationPath: string): Promise<void>;
  hasValidIntegrity(databasePath: string): boolean;
}

export interface CreateDatabaseBackupOptions {
  readonly database: Pick<DatabaseClient, keyof DatabaseBackupPort>;
  readonly dataDir: string;
  /** Determined by schema/data migration preflight results. */
  readonly pending: boolean;
}

export interface DatabaseBackupRetentionResult {
  readonly deleted: number;
  readonly retainedFileName?: string;
}

/**
 * Create a validated SQLite online backup when migration is pending. Return the backup identity and
 * file metadata from validation, without exposing user directories or database contents.
 */
export async function createDatabaseBackupIfPending(
  options: CreateDatabaseBackupOptions,
): Promise<DatabaseBackupResult> {
  if (!options.pending) return { created: false };

  const createdAtMs = Date.now();
  const backupId = randomUUID();
  const fileName = `${BACKUP_FILE_PREFIX}-${createdAtMs}-${backupId}.sqlite`;
  let resolvedDataDir: string | undefined;
  let destinationPath: string | undefined;

  try {
    resolvedDataDir = await resolveBackupDataDir(options.dataDir);
    if (!resolvedDataDir || !(await ensurePlainBackupDirectoryChain(resolvedDataDir))) {
      throw new Error('unsafe backup directory');
    }
    destinationPath = join(resolvedDataDir, BACKUP_DIRECTORY, fileName);
    const backupStartedAtMs = Date.now();
    await options.database.backup(destinationPath);
    const backupMs = Math.max(0, Date.now() - backupStartedAtMs);
    if (!(await hasPlainBackupDirectoryChain(resolvedDataDir))) {
      throw new Error('unsafe backup directory after write');
    }
    const integrityStartedAtMs = Date.now();
    const verifiedFileIdentity = await verifyCreatedBackup(options.database, destinationPath);
    const integrityMs = Math.max(0, Date.now() - integrityStartedAtMs);
    await writeBackupMetaSidecar(destinationPath, {
      schemaVersion: 1,
      verifiedFileIdentity,
      createdAtMs,
    });
    const sizeBytes = readIdentitySizeBytes(verifiedFileIdentity);
    return {
      created: true,
      backupId,
      fileName,
      createdAtMs,
      verifiedFileIdentity,
      backupMs,
      integrityMs,
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
    };
  } catch (error) {
    if (
      resolvedDataDir &&
      destinationPath &&
      (await hasPlainBackupDirectoryChain(resolvedDataDir))
    ) {
      await removeBackupFamily(destinationPath);
    }
    throw new DatabaseBackupInitializationError(error);
  }
}

/**
 * After all migrations and final schema validation succeed, authorize deletion only of the exact
 * backup created by this run. Never call on ordinary startup; retain all unknown files and files
 * with equal or newer timestamps.
 */
export async function pruneSupersededDatabaseBackups(options: {
  readonly dataDir: string;
  readonly retainedBackup: CreatedDatabaseBackup;
}): Promise<DatabaseBackupRetentionResult> {
  if (!validCreatedBackupIdentity(options.retainedBackup)) return { deleted: 0 };
  const resolvedDataDir = await resolveBackupDataDir(options.dataDir);
  if (!resolvedDataDir || !(await hasPlainBackupDirectoryChain(resolvedDataDir))) {
    return { deleted: 0 };
  }
  const directoryPath = join(resolvedDataDir, BACKUP_DIRECTORY);
  const retainedPath = join(directoryPath, options.retainedBackup.fileName);
  const verifiedIdentity = options.retainedBackup.verifiedFileIdentity;
  if (!verifiedIdentity || (await readBackupFileIdentity(retainedPath)) !== verifiedIdentity) {
    return { deleted: 0 };
  }
  let entries: Dirent[];
  try {
    entries = await readdir(directoryPath, { withFileTypes: true });
  } catch {
    return { deleted: 0 };
  }
  const candidates = entries
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink())
    .flatMap((entry) => {
      const match = BACKUP_FILE_PATTERN.exec(entry.name);
      const createdAtMs = match?.[1] ? Number(match[1]) : Number.NaN;
      return Number.isSafeInteger(createdAtMs) && createdAtMs >= 0
        ? [{ fileName: entry.name, createdAtMs }]
        : [];
    })
    .filter(
      (candidate) =>
        candidate.fileName !== options.retainedBackup.fileName &&
        candidate.createdAtMs < options.retainedBackup.createdAtMs,
    );
  const deleted = await candidates.reduce<Promise<number>>(async (countPromise, candidate) => {
    const count = await countPromise;
    if (!(await hasPlainBackupDirectoryChain(resolvedDataDir))) return count;
    if ((await readBackupFileIdentity(retainedPath)) !== verifiedIdentity) return count;
    const path = join(directoryPath, candidate.fileName);
    if (!(await removePlainFile(path))) return count;
    await removeBackupSidecars(path);
    return count + 1;
  }, Promise.resolve(0));
  return { deleted, retainedFileName: options.retainedBackup.fileName };
}

function validCreatedBackupIdentity(backup: CreatedDatabaseBackup): boolean {
  if (!Number.isSafeInteger(backup.createdAtMs) || backup.createdAtMs < 0) return false;
  const expectedFileName = `${BACKUP_FILE_PREFIX}-${String(backup.createdAtMs)}-${backup.backupId}.sqlite`;
  return backup.fileName === expectedFileName && BACKUP_FILE_PATTERN.test(backup.fileName);
}

async function resolveBackupDataDir(dataDir: string): Promise<string | undefined> {
  try {
    const resolved = await realpath(dataDir);
    return (await isPlainDirectory(resolved)) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

async function ensurePlainBackupDirectoryChain(dataDir: string): Promise<boolean> {
  const paths = backupDirectoryChain(dataDir);
  for (const [index, path] of paths.entries()) {
    if (!(await ensurePlainDirectory(path, index > 0))) return false;
  }
  return true;
}

async function ensurePlainDirectory(path: string, createIfMissing: boolean): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch (error) {
    if (!createIfMissing || !hasCode(error, 'ENOENT')) return false;
  }
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) return false;
  }
  return isPlainDirectory(path);
}

async function removeBackupFamily(databasePath: string): Promise<void> {
  await removePlainFile(databasePath);
  await removeBackupSidecars(databasePath);
}

async function removeBackupSidecars(databasePath: string): Promise<void> {
  await Promise.all(
    BACKUP_SIDECAR_SUFFIXES.map((suffix) => removePlainFile(`${databasePath}${suffix}`)),
  );
}

async function removePlainFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return false;
    await rm(path);
    return true;
  } catch {
    return false;
  }
}

async function hasPlainBackupDirectoryChain(dataDir: string): Promise<boolean> {
  for (const path of backupDirectoryChain(dataDir)) {
    try {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function isPlainDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function verifyCreatedBackup(database: DatabaseBackupPort, path: string): Promise<string> {
  const identity = await readBackupFileIdentity(path);
  if (!identity || !database.hasValidIntegrity(path)) throw new Error('integrity check failed');
  return identity;
}

async function readBackupFileIdentity(path: string): Promise<string | undefined> {
  return (await statBackupFile(path))?.identity;
}

function formatFileIdentity(info: Stats): string {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
}

interface BackupFileStat {
  readonly size: number;
  readonly mtimeMs: number;
  readonly identity: string;
}

async function statBackupFile(path: string): Promise<BackupFileStat | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
    return {
      size: info.size,
      mtimeMs: info.mtimeMs,
      identity: formatFileIdentity(info),
    };
  } catch {
    return undefined;
  }
}

interface BackupMetaSidecar {
  readonly schemaVersion: 1;
  readonly verifiedFileIdentity: string;
  readonly createdAtMs: number;
}

async function writeBackupMetaSidecar(
  databasePath: string,
  meta: BackupMetaSidecar,
): Promise<void> {
  try {
    await writeFile(`${databasePath}${BACKUP_META_SUFFIX}`, `${JSON.stringify(meta)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    });
  } catch {
    // Sidecar metadata is best-effort and must not fail a verified backup.
  }
}

async function readVerifiedIdentityFromMeta(metaPath: string): Promise<string | undefined> {
  try {
    const info = await lstat(metaPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) return undefined;
    const parsed = JSON.parse(await readFile(metaPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const record = parsed as Record<string, unknown>;
    if (
      record.schemaVersion === 1 &&
      typeof record.verifiedFileIdentity === 'string' &&
      record.verifiedFileIdentity.length > 0 &&
      typeof record.createdAtMs === 'number' &&
      Number.isSafeInteger(record.createdAtMs)
    ) {
      return record.verifiedFileIdentity;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export interface DatabaseBackupPreviewLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface DatabaseBackupPreviewOptions {
  readonly dataDir: string;
  readonly backupToKeep?: string;
  readonly retentionMs?: number;
  readonly nowMs?: () => number;
  readonly logger?: DatabaseBackupPreviewLogger;
}

export interface DatabaseBackupPreviewItem {
  readonly id: string;
  readonly bytes: number;
  readonly fileCount: number;
  readonly hasDatabaseFile: boolean;
  readonly lastWrittenAtMs: number;
}

export interface DatabaseBackupKeptItem extends DatabaseBackupPreviewItem {
  readonly reason: 'too_recent';
}

export interface DatabaseBackupPreviewResult {
  readonly retentionMs: number;
  readonly generatedAtMs: number;
  readonly removable: readonly DatabaseBackupPreviewItem[];
  readonly kept: readonly DatabaseBackupKeptItem[];
  readonly removableBytes: number;
}

export type DatabaseBackupDeleteResult =
  | { readonly id: string; readonly status: 'not_found'; readonly freedBytes: 0 }
  | {
      readonly id: string;
      readonly status: 'skipped';
      readonly freedBytes: 0;
      readonly reason: 'too_recent' | 'in_use' | 'changed';
    }
  | { readonly id: string; readonly status: 'removed'; readonly freedBytes: number }
  | { readonly id: string; readonly status: 'failed'; readonly freedBytes: number };

interface BackupFamilyMember extends BackupFileStat {
  readonly name: string;
  readonly path: string;
}

interface BackupFamily {
  readonly id: string;
  readonly createdAtMs: number;
  readonly members: BackupFamilyMember[];
}

export async function previewExpiredDatabaseBackups(
  options: DatabaseBackupPreviewOptions,
): Promise<DatabaseBackupPreviewResult> {
  const nowMs = (options.nowMs ?? Date.now)();
  const retentionMs = options.retentionMs ?? DEFAULT_BACKUP_RETENTION_MS;
  const directory = await resolveBackupDirectory(options.dataDir);
  const families = directory ? [...(await scanBackupFamilies(directory)).families.values()] : [];
  const removable: DatabaseBackupPreviewItem[] = [];
  const kept: DatabaseBackupKeptItem[] = [];
  for (const summary of families.map(summarizeBackupFamily)) {
    if (summary.id !== options.backupToKeep && isFamilyExpired(summary, nowMs, retentionMs)) {
      removable.push(summary);
    } else {
      kept.push({ ...summary, reason: 'too_recent' });
    }
  }
  removable.sort((left, right) => right.bytes - left.bytes);
  return {
    retentionMs,
    generatedAtMs: nowMs,
    removable,
    kept,
    removableBytes: removable.reduce((sum, item) => sum + item.bytes, 0),
  };
}

export async function deleteExpiredDatabaseBackup(
  options: DatabaseBackupPreviewOptions & {
    readonly id: string;
    readonly requireVerified?: boolean;
  },
): Promise<DatabaseBackupDeleteResult> {
  const notFound: DatabaseBackupDeleteResult = {
    id: options.id,
    status: 'not_found',
    freedBytes: 0,
  };
  if (parseBackupBaseName(options.id) !== options.id) return notFound;
  const directory = await resolveBackupDirectory(options.dataDir);
  const family = directory ? await loadBackupFamily(directory, options.id) : undefined;
  if (!directory || !family || family.members.length === 0) return notFound;

  const nowMs = (options.nowMs ?? Date.now)();
  const summary = summarizeBackupFamily(family);
  const retentionMs = options.retentionMs ?? DEFAULT_BACKUP_RETENTION_MS;
  if (family.id === options.backupToKeep || !isFamilyExpired(summary, nowMs, retentionMs)) {
    return { id: options.id, status: 'skipped', freedBytes: 0, reason: 'too_recent' };
  }
  if (
    options.requireVerified &&
    !isFamilyExpired(summary, nowMs, DEFAULT_BACKUP_RETENTION_MS) &&
    !(await isVerifiedBackupFamily(directory, family))
  ) {
    return { id: options.id, status: 'skipped', freedBytes: 0, reason: 'in_use' };
  }
  if (!(await verifyFamilyUnchanged(directory, family))) {
    return { id: family.id, status: 'skipped', freedBytes: 0, reason: 'changed' };
  }
  options.logger?.info(
    {
      backup: family.id,
      bytes: summary.bytes,
      files: summary.fileCount,
      ageDays: Math.floor((nowMs - summary.lastWrittenAtMs) / DAY_MS),
    },
    'Deleting expired SQLite backup',
  );
  return removeBackupFamilyMembers(family, options.logger);
}

/**
 * Creates the `sqlite_backups` storage retention policy.
 * Automatic mode expires backup families older than 3 days while always keeping the
 * newest complete `.sqlite` backup family. Manual mode honors `backupToKeep` and
 * checks `.meta.json` verification for backups younger than 3 days.
 */
export function createSqliteBackupsRetentionPolicy(
  options: DatabaseBackupPreviewOptions,
): StorageRetentionPolicy {
  return {
    name: 'sqlite_backups',
    retention: {
      kind: 'age',
      defaultValue: DEFAULT_BACKUP_RETENTION_DAYS,
      unitMs: DAY_MS,
    },
    async run(controls) {
      const directory = await resolveBackupDirectory(options.dataDir);
      if (!directory) return { deletedEntries: 0, deletedBytes: 0 };
      const { families, truncated } = await scanBackupFamilies(directory, controls);
      const newestCompleteId = [...families.values()]
        .filter((family) => family.members.some((member) => member.name === family.id))
        .sort((left, right) => right.createdAtMs - left.createdAtMs)[0]?.id;
      let deletedEntries = 0;
      let deletedBytes = 0;
      const deleteOptions: DatabaseBackupPreviewOptions & { readonly requireVerified: boolean } = {
        ...options,
        nowMs: () => controls.nowMs,
        retentionMs: controls.manual ? 0 : controls.nowMs - controls.cutoffMs,
        requireVerified: controls.manual === true,
      };
      for (const id of families.keys()) {
        if (!controls.manual && id === newestCompleteId) continue;
        if (controls.shouldStop()) {
          return { deletedEntries, deletedBytes, truncated: true };
        }
        const outcome = await deleteExpiredDatabaseBackup({ ...deleteOptions, id });
        if (outcome.status === 'removed') deletedEntries += 1;
        deletedBytes += outcome.freedBytes;
      }
      return {
        deletedEntries,
        deletedBytes,
        ...(truncated ? { truncated: true } : {}),
      };
    },
  };
}

export function createSqliteBackupPreviewer(options: DatabaseBackupPreviewOptions): {
  preview(): Promise<DatabaseBackupPreviewResult>;
} {
  return {
    preview: () => previewExpiredDatabaseBackups(options),
  };
}

async function resolveBackupDirectory(dataDir: string): Promise<string | undefined> {
  const resolved = await resolveBackupDataDir(dataDir);
  return resolved && (await hasPlainBackupDirectoryChain(resolved))
    ? join(resolved, BACKUP_DIRECTORY)
    : undefined;
}

function parseBackupBaseName(fileName: string): string | undefined {
  const suffix = BACKUP_SIDECAR_SUFFIXES.find((candidate) => fileName.endsWith(candidate));
  const baseName = suffix ? fileName.slice(0, -suffix.length) : fileName;
  return BACKUP_FILE_PATTERN.test(baseName) ? baseName : undefined;
}

function parseBackupCreatedAtMs(baseName: string): number | undefined {
  const match = BACKUP_FILE_PATTERN.exec(baseName);
  const createdAtMs = match?.[1] ? Number(match[1]) : Number.NaN;
  return Number.isSafeInteger(createdAtMs) && createdAtMs >= 0 ? createdAtMs : undefined;
}

async function statBackupMember(
  directory: string,
  name: string,
): Promise<BackupFamilyMember | undefined> {
  const path = join(directory, name);
  const info = await statBackupFile(path);
  return info ? { name, path, ...info } : undefined;
}

async function scanBackupFamilies(
  directory: string,
  controls?: Pick<StorageRetentionPolicyControls, 'shouldStop' | 'consumeEntry'>,
): Promise<{ readonly families: Map<string, BackupFamily>; readonly truncated: boolean }> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return { families: new Map(), truncated: false };
  }
  const families = new Map<string, BackupFamily>();
  let truncated = false;
  for (const entry of entries) {
    const baseName = parseBackupBaseName(entry.name);
    if (!baseName || !entry.isFile() || entry.isSymbolicLink()) continue;
    if (!families.has(baseName) && controls && (controls.shouldStop() || !controls.consumeEntry())) {
      truncated = true;
      break;
    }
    const member = await statBackupMember(directory, entry.name);
    if (!member) continue;
    const family = families.get(baseName) ?? {
      id: baseName,
      createdAtMs: parseBackupCreatedAtMs(baseName) ?? Number.POSITIVE_INFINITY,
      members: [],
    };
    family.members.push(member);
    families.set(baseName, family);
  }
  return { families, truncated };
}

async function loadBackupFamily(
  directory: string,
  baseName: string,
): Promise<BackupFamily | undefined> {
  const candidateNames = [baseName, ...BACKUP_SIDECAR_SUFFIXES.map((suffix) => `${baseName}${suffix}`)];
  const members = (
    await Promise.all(candidateNames.map((name) => statBackupMember(directory, name)))
  ).filter((member): member is BackupFamilyMember => member !== undefined);
  return members.length > 0
    ? {
        id: baseName,
        createdAtMs: parseBackupCreatedAtMs(baseName) ?? Number.POSITIVE_INFINITY,
        members,
      }
    : undefined;
}

function summarizeBackupFamily(family: BackupFamily): DatabaseBackupPreviewItem {
  const maxMtimeMs = Math.max(...family.members.map((member) => member.mtimeMs));
  return {
    id: family.id,
    bytes: family.members.reduce((sum, member) => sum + member.size, 0),
    fileCount: family.members.length,
    hasDatabaseFile: family.members.some((member) => member.name === family.id),
    lastWrittenAtMs: Math.max(maxMtimeMs, family.createdAtMs),
  };
}

function isFamilyExpired(
  summary: DatabaseBackupPreviewItem,
  nowMs: number,
  retentionMs: number,
): boolean {
  return Number.isFinite(summary.lastWrittenAtMs) && nowMs - summary.lastWrittenAtMs > retentionMs;
}

async function isVerifiedBackupFamily(directory: string, family: BackupFamily): Promise<boolean> {
  const dbMember = family.members.find((member) => member.name === family.id);
  if (!dbMember) return false;
  const metaIdentity = await readVerifiedIdentityFromMeta(
    join(directory, `${family.id}${BACKUP_META_SUFFIX}`),
  );
  return metaIdentity !== undefined && metaIdentity === dbMember.identity;
}

async function verifyFamilyUnchanged(directory: string, family: BackupFamily): Promise<boolean> {
  for (const member of family.members) {
    const current = await statBackupMember(directory, member.name);
    if (!current || current.identity !== member.identity) return false;
  }
  return true;
}

async function removeBackupFamilyMembers(
  family: BackupFamily,
  logger: DatabaseBackupPreviewLogger | undefined,
): Promise<DatabaseBackupDeleteResult> {
  let freedBytes = 0;
  try {
    for (const member of family.members) {
      if (!(await removePlainFile(member.path))) {
        throw new Error('backup_member_not_removed');
      }
      freedBytes += member.size;
    }
  } catch (error) {
    logger?.warn(
      {
        backup: family.id,
        error: error instanceof Error ? error.message : String(error),
      },
      'Expired SQLite backup could not be deleted',
    );
    return { id: family.id, status: 'failed', freedBytes };
  }
  return { id: family.id, status: 'removed', freedBytes };
}

/**
 * Recovers the size component from an already-captured identity string so the
 * timing diagnostics never issue an extra stat against the backup file.
 */
function readIdentitySizeBytes(identity: string): number | undefined {
  const size = Number(identity.split(':')[2]);
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

function backupDirectoryChain(dataDir: string): readonly string[] {
  return [
    dataDir,
    join(dataDir, 'v2'),
    join(dataDir, 'v2', 'sqlite'),
    join(dataDir, BACKUP_DIRECTORY),
  ];
}

function hasCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && Reflect.get(error, 'code') === code);
}
