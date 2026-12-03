import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  open,
  lstat,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import { join } from 'node:path';

import type { DatabaseClient } from './client.js';
import type { StorageRetentionPolicy, StorageRetentionPolicyControls } from '../storage-retention/registry.js';

const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_BACKUP_RETENTION_DAYS = 3;
const DEFAULT_BACKUP_RETENTION_MS = DEFAULT_BACKUP_RETENTION_DAYS * DAY_MS;
/** Directory of pre-migration database backups, relative to dataDir. */
const BACKUP_DIRECTORY = join('v2', 'sqlite', 'backups');
const BACKUP_FILE_PREFIX = 'runtime-state-before-v2-migration';
/** `runtime-state-before-v2-migration-<createdAtMs>-<uuid>.sqlite`; group 1 is createdAtMs. */
export const BACKUP_FILE_PATTERN = new RegExp(
  `^${BACKUP_FILE_PREFIX}-(\\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.sqlite$`,
  'iu',
);
const BACKUP_META_SUFFIX = '.meta.json';
/** Files written next to a backup: SQLite journals of the copy and the reuse sidecar. */
export const BACKUP_SIDECAR_SUFFIXES: readonly string[] = [
  '-wal',
  '-shm',
  '-journal',
  BACKUP_META_SUFFIX,
];
/** Headroom over the current database size so WAL growth during the copy cannot ENOSPC mid-write. */
const BACKUP_DISK_SPACE_HEADROOM = 1.2;

const DATABASE_BACKUP_INITIALIZATION_ERROR_CODE = 'LOCAL_RUNTIME_V2_DATABASE_BACKUP_FAILED';
const DATABASE_BACKUP_DISK_SPACE_ERROR_CODE = 'LOCAL_RUNTIME_V2_DATABASE_BACKUP_DISK_SPACE';

class DatabaseBackupInitializationError extends Error {
  readonly code = DATABASE_BACKUP_INITIALIZATION_ERROR_CODE;

  constructor(cause?: unknown) {
    super('Local runtime database backup failed');
    this.name = 'DatabaseBackupInitializationError';
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * Fail-stop error raised before any backup bytes are written when the backup
 * volume cannot hold a full copy of the database. Migrating without a backup
 * or leaving a truncated copy behind are both unacceptable, so this aborts
 * initialization with its own stable code instead of the generic backup error.
 */
class DatabaseBackupDiskSpaceError extends Error {
  readonly code = DATABASE_BACKUP_DISK_SPACE_ERROR_CODE;
  readonly requiredBytes: number;
  readonly availableBytes: number;

  constructor(requiredBytes: number, availableBytes: number) {
    super('Local runtime database backup needs more free disk space');
    this.name = 'DatabaseBackupDiskSpaceError';
    this.requiredBytes = requiredBytes;
    this.availableBytes = availableBytes;
  }
}

/**
 * One backup per migration campaign: the campaign key binds the source
 * database file identity to the exact applied/pending version state, so a
 * crash-retry loop reuses the first verified backup instead of stacking
 * whole-database copies.
 */
interface DatabaseBackupCampaign {
  readonly appliedMaxVersion: number;
  readonly pendingVersions: readonly number[];
  readonly pendingNcodeMigrations?: readonly string[];
}

type SourceDbIdentity =
  | { readonly dev: number; readonly ino: number; readonly birthtimeMs: number }
  | 'missing';

interface DatabaseBackupSidecar {
  readonly schemaVersion: 1;
  readonly campaignKey: string;
  readonly sourceDbIdentity: SourceDbIdentity;
  readonly verifiedFileIdentity: string;
  readonly appliedMaxVersion: number;
  readonly pendingVersions: readonly number[];
  readonly createdAtMs: number;
}

export type DatabaseBackupResult =
  | { readonly created: false; readonly reused?: false }
  | ReusedDatabaseBackup
  | CreatedDatabaseBackup;

interface ReusedDatabaseBackup {
  readonly created: false;
  readonly reused: true;
  /** Non-fatal: this boot must keep the backup even if its age could not be refreshed. */
  readonly retentionRefreshError?: string;
  readonly fileName: string;
  readonly campaignKey: string;
  /** Creation time recorded by the sidecar of the reused backup. */
  readonly createdAtMs: number;
}

export interface CreatedDatabaseBackup {
  readonly created: true;
  readonly reused?: false;
  readonly backupId: string;
  readonly fileName: string;
  readonly campaignKey: string;
  readonly createdAtMs: number;
  /** File metadata captured before the successful integrity check, valid only in this run. */
  readonly verifiedFileIdentity: string;
  /** Wall-clock cost of the online backup copy, for startup timing diagnostics. */
  readonly backupMs: number;
  /** Wall-clock cost of the post-copy integrity verification. */
  readonly integrityMs: number;
  /** Size of the produced backup file, or undefined when it could not be read. */
  readonly sizeBytes?: number;
}

interface DatabaseBackupPort {
  readonly databasePath: string;
  backup(destinationPath: string): Promise<void>;
  hasValidIntegrity(databasePath: string): boolean;
}

export interface CreateDatabaseBackupOptions {
  readonly database: Pick<DatabaseClient, keyof DatabaseBackupPort>;
  readonly dataDir: string;
  /** Determined by migration preflight; undefined means no pending migrations and no backup. */
  readonly campaign?: DatabaseBackupCampaign;
  /** Legacy compatibility switch when a caller only knows that migrations are pending. */
  readonly pending?: boolean;
}

export interface DatabaseBackupRetentionResult {
  readonly deleted: number;
  readonly retainedFileName?: string;
}

/** Creates or reuses a verified online SQLite backup for the current migration campaign. */
export async function createDatabaseBackupIfPending(
  options: CreateDatabaseBackupOptions,
): Promise<DatabaseBackupResult> {
  const campaign =
    options.campaign ??
    (options.pending ? { appliedMaxVersion: 0, pendingVersions: [] } : undefined);
  if (!campaign) return { created: false };

  const createdAtMs = Date.now();
  const backupId = randomUUID();
  const fileName = `${BACKUP_FILE_PREFIX}-${createdAtMs}-${backupId}.sqlite`;
  let resolvedDataDir: string | undefined;
  let destinationPath: string | undefined;

  try {
    resolvedDataDir = await resolveVerifiedBackupRoot(options.dataDir);
    const directoryPath = join(resolvedDataDir, BACKUP_DIRECTORY);
    const sourceDbIdentity = await readSourceDbIdentity(options.database.databasePath);
    const campaignKey = computeCampaignKey(campaign, sourceDbIdentity);
    const reusable = await findReusableCampaignBackup(directoryPath, campaignKey);
    if (reusable) {
      try {
        await refreshReusedBackupSidecar(
          join(directoryPath, `${reusable.fileName}${BACKUP_META_SUFFIX}`),
        );
        return reusable;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        return {
          ...reusable,
          retentionRefreshError: typeof code === 'string' ? code : 'refresh_failed',
        };
      }
    }
    await assertBackupDiskSpace(options.database.databasePath, directoryPath);
    destinationPath = join(directoryPath, fileName);
    return await writeVerifiedCampaignBackup({
      database: options.database,
      resolvedDataDir,
      destinationPath,
      campaign,
      campaignKey,
      sourceDbIdentity,
      backupId,
      fileName,
      createdAtMs,
    });
  } catch (error) {
    await removeFailedBackupFamily(resolvedDataDir, destinationPath);
    if (error instanceof DatabaseBackupDiskSpaceError) throw error;
    throw new DatabaseBackupInitializationError(error);
  }
}

/** Resolves the dataDir and validates/creates the backup directory chain. */
async function resolveVerifiedBackupRoot(dataDir: string): Promise<string> {
  const resolved = await resolveBackupDataDir(dataDir);
  if (!resolved || !(await ensurePlainBackupDirectoryChain(resolved))) {
    throw new Error('unsafe backup directory');
  }
  return resolved;
}

/** Copies the database, verifies integrity, and records the campaign sidecar. */
async function writeVerifiedCampaignBackup(input: {
  readonly database: CreateDatabaseBackupOptions['database'];
  readonly resolvedDataDir: string;
  readonly destinationPath: string;
  readonly campaign: DatabaseBackupCampaign;
  readonly campaignKey: string;
  readonly sourceDbIdentity: SourceDbIdentity;
  readonly backupId: string;
  readonly fileName: string;
  readonly createdAtMs: number;
}): Promise<CreatedDatabaseBackup> {
  const backupStartedAtMs = Date.now();
  await input.database.backup(input.destinationPath);
  const backupMs = Math.max(0, Date.now() - backupStartedAtMs);
  if (!(await hasPlainBackupDirectoryChain(input.resolvedDataDir))) {
    throw new Error('unsafe backup directory after write');
  }
  const integrityStartedAtMs = Date.now();
  const verifiedFileIdentity = await verifyCreatedBackup(input.database, input.destinationPath);
  const integrityMs = Math.max(0, Date.now() - integrityStartedAtMs);
  const sizeBytes = readIdentitySizeBytes(verifiedFileIdentity);
  await writeCampaignSidecar(input.destinationPath, {
    schemaVersion: 1,
    campaignKey: input.campaignKey,
    sourceDbIdentity: input.sourceDbIdentity,
    verifiedFileIdentity,
    appliedMaxVersion: input.campaign.appliedMaxVersion,
    pendingVersions: sortedVersions(input.campaign.pendingVersions),
    createdAtMs: input.createdAtMs,
  });
  return {
    created: true,
    backupId: input.backupId,
    fileName: input.fileName,
    campaignKey: input.campaignKey,
    createdAtMs: input.createdAtMs,
    verifiedFileIdentity,
    backupMs,
    integrityMs,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
  };
}

/** Best-effort removal of a half-written backup family after a failure. */
async function removeFailedBackupFamily(
  resolvedDataDir: string | undefined,
  destinationPath: string | undefined,
): Promise<void> {
  if (!resolvedDataDir || !destinationPath) return;
  if (!(await hasPlainBackupDirectoryChain(resolvedDataDir))) return;
  await removeBackupFamily(destinationPath);
}

function computeCampaignKey(
  campaign: DatabaseBackupCampaign,
  sourceDbIdentity: SourceDbIdentity,
): string {
  // Stable JSON: fixed property order, sorted pending versions, floored
  // birthtime. Every field is deterministic for an unchanged campaign.
  const material = JSON.stringify({
    appliedMaxVersion: campaign.appliedMaxVersion,
    pendingVersions: sortedVersions(campaign.pendingVersions),
    ...(campaign.pendingNcodeMigrations && campaign.pendingNcodeMigrations.length > 0
      ? { pendingNcodeMigrations: [...campaign.pendingNcodeMigrations].sort() }
      : {}),
    source:
      sourceDbIdentity === 'missing'
        ? 'missing'
        : {
            dev: sourceDbIdentity.dev,
            ino: sourceDbIdentity.ino,
            birthtimeMs: sourceDbIdentity.birthtimeMs,
          },
  });
  return createHash('sha256').update(material, 'utf8').digest('hex');
}

function sortedVersions(versions: readonly number[]): number[] {
  return [...versions].sort((left, right) => left - right);
}

async function readSourceDbIdentity(databasePath: string): Promise<SourceDbIdentity> {
  try {
    const info = await stat(databasePath);
    if (!info.isFile()) return 'missing';
    return { dev: info.dev, ino: info.ino, birthtimeMs: Math.floor(info.birthtimeMs) };
  } catch {
    return 'missing';
  }
}

/** Prechecks disk headroom (1.2x DB + WAL) before copying; skips if statfs is unavailable. */
async function assertBackupDiskSpace(databasePath: string, directoryPath: string): Promise<void> {
  let availableBytes: number;
  try {
    const stats = await statfs(directoryPath);
    availableBytes = Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return;
  }
  if (!Number.isFinite(availableBytes) || availableBytes < 0) return;
  const requiredBytes = Math.ceil(
    ((await readFileSizeBytes(databasePath)) + (await readFileSizeBytes(`${databasePath}-wal`))) *
      BACKUP_DISK_SPACE_HEADROOM,
  );
  if (availableBytes < requiredBytes) {
    throw new DatabaseBackupDiskSpaceError(requiredBytes, availableBytes);
  }
}

async function readFileSizeBytes(path: string): Promise<number> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

/** Scans backup .meta.json sidecars for the earliest verified backup of the same campaign. */
async function findReusableCampaignBackup(
  directoryPath: string,
  campaignKey: string,
): Promise<ReusedDatabaseBackup | undefined> {
  let entries: Dirent[];
  try {
    entries = await readdir(directoryPath, { withFileTypes: true });
  } catch {
    return undefined;
  }
  let earliest: ReusedDatabaseBackup | undefined;
  for (const entry of entries) {
    const candidate = await readReusableCampaignBackup(directoryPath, entry, campaignKey);
    if (!candidate) continue;
    if (!earliest || candidate.createdAtMs < earliest.createdAtMs) earliest = candidate;
  }
  return earliest;
}

/** Evaluates one directory entry as a reusable same-campaign backup sidecar. */
async function readReusableCampaignBackup(
  directoryPath: string,
  entry: Dirent,
  campaignKey: string,
): Promise<ReusedDatabaseBackup | undefined> {
  if (!entry.isFile() || entry.isSymbolicLink()) return undefined;
  if (!entry.name.endsWith(BACKUP_META_SUFFIX)) return undefined;
  const backupFileName = entry.name.slice(0, -BACKUP_META_SUFFIX.length);
  if (!BACKUP_FILE_PATTERN.test(backupFileName)) return undefined;
  const sidecar = await readCampaignSidecar(join(directoryPath, entry.name));
  if (!sidecar || sidecar.campaignKey !== campaignKey) return undefined;
  const backupIdentity = await readBackupFileIdentity(join(directoryPath, backupFileName));
  if (!backupIdentity || backupIdentity !== sidecar.verifiedFileIdentity) return undefined;
  return {
    created: false,
    reused: true,
    fileName: backupFileName,
    campaignKey,
    createdAtMs: sidecar.createdAtMs,
  };
}

/** Refresh retention without changing the verified database file or its identity. */
async function refreshReusedBackupSidecar(path: string): Promise<void> {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('unsafe backup sidecar');
  const file = await open(path, 'r+');
  try {
    const current = await file.stat();
    if (!current.isFile() || backupFileIdentity(current) !== backupFileIdentity(before)) {
      throw new Error('backup sidecar changed before reuse');
    }
    const reusedAt = new Date(Date.now());
    await file.utimes(reusedAt, reusedAt);
  } finally {
    await file.close();
  }
}

async function readCampaignSidecar(path: string): Promise<DatabaseBackupSidecar | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) return undefined;
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return isDatabaseBackupSidecar(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isDatabaseBackupSidecar(value: unknown): value is DatabaseBackupSidecar {
  if (!value || typeof value !== 'object') return false;
  const sidecar = value as Partial<DatabaseBackupSidecar>;
  return (
    sidecar.schemaVersion === 1 &&
    typeof sidecar.campaignKey === 'string' &&
    sidecar.campaignKey.length > 0 &&
    typeof sidecar.verifiedFileIdentity === 'string' &&
    sidecar.verifiedFileIdentity.length > 0 &&
    typeof sidecar.createdAtMs === 'number' &&
    Number.isSafeInteger(sidecar.createdAtMs)
  );
}

/** Writes the campaign sidecar best-effort after integrity verification succeeds. */
async function writeCampaignSidecar(
  destinationPath: string,
  sidecar: DatabaseBackupSidecar,
): Promise<void> {
  try {
    await writeFile(`${destinationPath}${BACKUP_META_SUFFIX}`, `${JSON.stringify(sidecar)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    });
  } catch {
    // Reuse metadata is best-effort; the verified backup itself stays valid.
  }
}

/**
 * 在完整 migration 与最终 schema 校验成功后，仅以本次创建的精确备份
 * 为删除授权。普通启动不得调用；未知、同时间或更新的文件一律保留。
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
      const createdAtMs = backupCreatedAtMs(entry.name);
      return createdAtMs !== undefined ? [{ fileName: entry.name, createdAtMs }] : [];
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
  // A copy killed mid-write leaves its rollback journal next to it; drop it
  // with the copy so no orphan outlives the backup it belonged to.
  await Promise.all(
    BACKUP_SIDECAR_SUFFIXES.map((suffix) => removePlainFile(`${databasePath}${suffix}`)),
  );
}

export async function removePlainFile(path: string): Promise<boolean> {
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

/** Shared file-change check for migration reuse and expiration cleanup. */
function backupFileIdentity(
  info: Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'ctimeMs'>,
): string {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
}

interface BackupFileStat {
  readonly size: number;
  readonly mtimeMs: number;
  readonly identity: string;
}

/** A plain backup member and the identity shared by reuse and retention. */
export async function readBackupFile(path: string): Promise<BackupFileStat | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
    return { size: info.size, mtimeMs: info.mtimeMs, identity: backupFileIdentity(info) };
  } catch {
    return undefined;
  }
}

async function readBackupFileIdentity(path: string): Promise<string | undefined> {
  return (await readBackupFile(path))?.identity;
}

/** Validate the full sidecar schema before accepting proof that a backup finished. */
export async function readVerifiedSidecarIdentity(path: string): Promise<string | undefined> {
  return (await readCampaignSidecar(path))?.verifiedFileIdentity;
}

export function backupCreatedAtMs(name: string): number | undefined {
  const match = BACKUP_FILE_PATTERN.exec(name);
  const value = match?.[1] ? Number(match[1]) : Number.NaN;
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Resolve the same plain directory chain used when creating and rotating backups. */
export async function resolvePlainBackupDirectory(dataDir: string): Promise<string | undefined> {
  const root = await resolveBackupDataDir(dataDir);
  return root && (await hasPlainBackupDirectoryChain(root))
    ? join(root, BACKUP_DIRECTORY)
    : undefined;
}

async function readVerifiedIdentityFromMeta(metaPath: string): Promise<string | undefined> {
  const campaignIdentity = await readVerifiedSidecarIdentity(metaPath);
  if (campaignIdentity) return campaignIdentity;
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
  const directory = await resolvePlainBackupDirectory(options.dataDir);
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
  const directory = await resolvePlainBackupDirectory(options.dataDir);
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
      const directory = await resolvePlainBackupDirectory(options.dataDir);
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

function parseBackupBaseName(fileName: string): string | undefined {
  const suffix = BACKUP_SIDECAR_SUFFIXES.find((candidate) => fileName.endsWith(candidate));
  const baseName = suffix ? fileName.slice(0, -suffix.length) : fileName;
  return BACKUP_FILE_PATTERN.test(baseName) ? baseName : undefined;
}

async function statBackupMember(
  directory: string,
  name: string,
): Promise<BackupFamilyMember | undefined> {
  const path = join(directory, name);
  const info = await readBackupFile(path);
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
      createdAtMs: backupCreatedAtMs(baseName) ?? Number.POSITIVE_INFINITY,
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
        createdAtMs: backupCreatedAtMs(baseName) ?? Number.POSITIVE_INFINITY,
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
