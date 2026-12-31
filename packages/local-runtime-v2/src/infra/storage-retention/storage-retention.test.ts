import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseSmartCleanupConfig, parseStorageRetentionConfig, resetConfig } from '@mavis/config';
import {
  FsLocalTaskOutputStore,
  SqliteLocalBackgroundTaskStore,
  SqliteLocalTurnDiffStore,
  updateLocalConfigFile,
} from '@mavis/local-runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBackgroundRuntime } from '../../background-runtime.js';
import { createDatabaseBackupIfPending } from '../db/backup.js';
import { DatabaseClient } from '../db/client.js';
import { initializeDatabase } from '../db/initialize.js';
import { fileHistoryMigrations, legacyPiHistoryRows } from '../db/schema/legacy-session.js';
import { sessions } from '../db/schema/sessions.js';
import { createSessionHistoryIoLane } from '../../service/session-system/messages/history/mutation/session-history-coordination.js';
import {
  createBackgroundTasksRetentionPolicy,
  createHistoryMutationReceiptsRetentionPolicy,
  createLegacyHistoryRetentionPolicy,
  createTurnDiffsRetentionPolicy,
} from '../../service/session-system/storage-retention.js';
import {
  createLogRetentionPolicy,
  createStorageRetentionRunner,
  validateProtectedSessionIds,
  type StorageRetentionPolicy,
} from './index.js';

import {
  createSqliteBackupRetentionPolicy,
  createStorageSmartCleanupService,
} from './sqlite-backup-expiry.js';

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const NOW_MS = Date.now();

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function setMtime(path: string, mtimeMs: number): Promise<void> {
  const date = new Date(mtimeMs);
  await utimes(path, date, date);
}

describe('config parsing and mutable update rules for smartCleanup & storageRetention', () => {
  it('parses smartCleanup enabled flag and defaults safely', () => {
    expect(parseSmartCleanupConfig({})).toEqual({});
    expect(parseSmartCleanupConfig({ smartCleanup: {} })).toEqual({});
    expect(parseSmartCleanupConfig({ smartCleanup: { enabled: false } })).toEqual({
      enabled: false,
    });
    expect(parseSmartCleanupConfig({ smartCleanup: { enabled: true } })).toEqual({ enabled: true });
    expect(parseSmartCleanupConfig({ smartCleanup: { enabled: 'nope' } })).toEqual({});
  });

  it('parses storageRetention without throwing and marks invalid fields NaN', () => {
    expect(
      parseStorageRetentionConfig({ storageRetention: { logsDays: 14, turnDiffsDays: 3 } }),
    ).toEqual({
      logsDays: 14,
      turnDiffsDays: 3,
    });
    const invalidLeaf = parseStorageRetentionConfig({
      storageRetention: { logsDays: '7', turnDiffsDays: 5 },
    });
    expect(Number.isNaN(invalidLeaf?.logsDays)).toBe(true);
    expect(invalidLeaf?.turnDiffsDays).toBe(5);

    const invalidRoot = parseStorageRetentionConfig({ storageRetention: 'bad' });
    expect(Number.isNaN(invalidRoot?.logsDays)).toBe(true);
    expect(Number.isNaN(invalidRoot?.turnDiffsDays)).toBe(true);
    expect(Number.isNaN(invalidRoot?.backgroundTasksDays)).toBe(true);
    expect(Number.isNaN(invalidRoot?.historyMutationReceiptsHours)).toBe(true);
    expect(Number.isNaN(invalidRoot?.legacyHistoryDays)).toBe(true);

    const invalidArray = parseStorageRetentionConfig({ storageRetention: [1, 2, 3] });
    expect(Number.isNaN(invalidArray?.logsDays)).toBe(true);
  });

  it('allows mutating smartCleanup.enabled via updateLocalConfigFile and rejects storageRetention', async () => {
    const dir = await makeTempDir('ncode-smart-cleanup-cfg-');
    const configPath = join(dir, 'config.yaml');
    await writeFile(configPath, 'model: default\n', 'utf8');
    const prevConfigPath = process.env.MCODE_CONFIG_PATH;
    process.env.MCODE_CONFIG_PATH = configPath;
    resetConfig();
    cleanup.push(() => {
      if (prevConfigPath === undefined) delete process.env.MCODE_CONFIG_PATH;
      else process.env.MCODE_CONFIG_PATH = prevConfigPath;
      resetConfig();
    });

    const updated = await updateLocalConfigFile({ smartCleanup: { enabled: false } });
    expect(updated.config.smartCleanup).toEqual({ enabled: false });

    await expect(updateLocalConfigFile({ smartCleanup: { enabled: 'false' } })).rejects.toThrow(
      'smartCleanup.enabled must be a boolean',
    );

    await expect(updateLocalConfigFile({ storageRetention: { logsDays: 3 } })).rejects.toThrow(
      'Local runtime cannot update config field "storageRetention"',
    );
  });
});

describe('storage retention registry', () => {
  it('skips invalid per-policy config while running sibling policies and emits bounded metrics', async () => {
    const metrics: Array<{ name: string; value: number; labels?: Record<string, string> }> = [];
    const warnings: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const infos: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const reclaimSpace = vi.fn(async () => ({ outcome: 'reclaimed' as const, freedBytes: 4096 }));

    const registry = createStorageRetentionRunner({
      nowMs: () => NOW_MS,
      readSettings: () => ({ logsDays: Number.NaN, turnDiffsDays: 5 }),
      reclaimSpace,
      metrics: {
        counter: (name, value, labels) => metrics.push({ name, value, labels }),
      },
      logger: {
        info: (fields, message) => infos.push({ fields, message }),
        warn: (fields, message) => warnings.push({ fields, message }),
      },
    });

    const ran: string[] = [];
    registry.register({
      name: 'logs',
      retention: { kind: 'age', setting: 'logsDays', defaultValue: 7, unitMs: DAY_MS },
      run: async () => {
        ran.push('logs');
        return { deletedEntries: 1, deletedBytes: 100 };
      },
    });
    registry.register({
      name: 'turn_diffs',
      retention: { kind: 'age', setting: 'turnDiffsDays', defaultValue: 7, unitMs: DAY_MS },
      run: async ({ cutoffMs }) => {
        ran.push(`turn_diffs:${String(cutoffMs)}`);
        return { deletedEntries: 2, deletedBytes: 512 };
      },
    });
    registry.register({
      name: 'llm_inspector',
      retention: { kind: 'manual' },
      run: async () => {
        ran.push('llm_inspector');
        return { deletedEntries: 1, deletedBytes: 64 };
      },
    });

    const summaries = await registry.run();
    expect(ran).toEqual([`turn_diffs:${String(NOW_MS - 5 * DAY_MS)}`]);
    expect(summaries).toEqual([
      {
        policy: 'logs',
        outcome: 'invalid_config',
        deletedEntries: 0,
        deletedBytes: 0,
        durationMs: 0,
      },
      { policy: 'turn_diffs', outcome: 'ok', deletedEntries: 2, deletedBytes: 512, durationMs: 0 },
    ]);
    expect(warnings).toContainEqual({
      fields: { policy: 'logs', setting: 'storageRetention.logsDays', value: 'NaN' },
      message: 'storage retention setting is invalid; policy skipped',
    });
    expect(reclaimSpace).toHaveBeenCalledTimes(1);
    expect(
      metrics.some(
        (m) => m.name === 'storage_retention_runs_total' && m.labels?.outcome === 'invalid_config',
      ),
    ).toBe(true);
    expect(
      metrics.some(
        (m) => m.name === 'storage_retention_freed_total' && m.labels?.freed_bucket === 'lt_10mib',
      ),
    ).toBe(true);
    expect(
      metrics.some(
        (m) => m.name === 'storage_space_reclaim_total' && m.labels?.outcome === 'reclaimed',
      ),
    ).toBe(true);
    expect(infos.some((i) => i.message === 'local-runtime-v2 storage space reclaimed')).toBe(true);

    // Manual mode skips age settings, uses cutoffMs = nowMs, and runs manual policies.
    const manualSummaries = await registry.run(undefined, 'manual', ['sess-protected']);
    expect(manualSummaries.map((s) => s.policy)).toEqual(['logs', 'turn_diffs', 'llm_inspector']);
    expect(manualSummaries.every((s) => s.outcome === 'ok')).toBe(true);
  });

  it('rejects duplicate registrations, registration after start, and invalid protectedSessionIds', async () => {
    const registry = createStorageRetentionRunner({ nowMs: () => NOW_MS });
    const policy: StorageRetentionPolicy = {
      name: 'logs',
      retention: { kind: 'manual' },
      run: async () => ({ deletedEntries: 0, deletedBytes: 0 }),
    };
    registry.register(policy);
    expect(() => registry.register(policy)).toThrow('already registered');
    await registry.run();
    expect(() =>
      registry.register({
        name: 'turn_diffs',
        retention: { kind: 'manual' },
        run: async () => ({ deletedEntries: 0, deletedBytes: 0 }),
      }),
    ).toThrow('already started');

    expect(validateProtectedSessionIds(undefined)).toEqual([]);
    expect(validateProtectedSessionIds(['s1', 's2'])).toEqual(['s1', 's2']);
    expect(() => validateProtectedSessionIds('not-array')).toThrow();
    expect(() => validateProtectedSessionIds([''])).toThrow();
    expect(() => validateProtectedSessionIds(['a'.repeat(513)])).toThrow();
    expect(() =>
      validateProtectedSessionIds(Array.from({ length: 101 }, (_, i) => `s-${String(i)}`)),
    ).toThrow();
  });

  it('aborts cleanly before subsequent policies and skips space reclaim', async () => {
    const controller = new AbortController();
    const reclaimSpace = vi.fn(async () => ({ outcome: 'reclaimed' as const, freedBytes: 1024 }));
    const registry = createStorageRetentionRunner({ nowMs: () => NOW_MS, reclaimSpace });
    const secondRun = vi.fn(async () => ({ deletedEntries: 0, deletedBytes: 0 }));

    registry.register({
      name: 'logs',
      retention: { kind: 'manual' },
      run: async () => {
        controller.abort();
        return { deletedEntries: 1, deletedBytes: 10 };
      },
    });
    registry.register({
      name: 'turn_diffs',
      retention: { kind: 'manual' },
      run: secondRun,
    });

    const summaries = await registry.run(controller.signal, 'manual');
    expect(summaries).toEqual([
      { policy: 'logs', outcome: 'partial', deletedEntries: 1, deletedBytes: 10, durationMs: 0 },
      {
        policy: 'turn_diffs',
        outcome: 'partial',
        deletedEntries: 0,
        deletedBytes: 0,
        durationMs: 0,
      },
    ]);
    expect(secondRun).not.toHaveBeenCalled();
    expect(reclaimSpace).not.toHaveBeenCalled();
  });
});

describe('logs retention policy', () => {
  it('deletes expired logs in automatic mode and truncates regular files in manual mode without following symlinks', async () => {
    const dataDir = await makeTempDir('ncode-logs-retention-');
    const logsDir = join(dataDir, 'logs');
    const debugDir = join(dataDir, 'debug');
    const outsideFile = join(dataDir, 'outside.txt');
    await mkdir(logsDir, { recursive: true });
    await mkdir(debugDir, { recursive: true });
    await writeFile(join(debugDir, 'dump.json'), '{}', 'utf8');
    await writeFile(outsideFile, 'do-not-touch', 'utf8');

    const oldLog = join(logsDir, 'old.log');
    const freshLog = join(logsDir, 'fresh.log');
    const symlinkLog = join(logsDir, 'link.log');
    await writeFile(oldLog, 'old-content', 'utf8');
    await writeFile(freshLog, 'fresh-content', 'utf8');
    await symlink(outsideFile, symlinkLog);
    await setMtime(oldLog, NOW_MS - 10 * DAY_MS);
    await setMtime(freshLog, NOW_MS - 1 * DAY_MS);

    const registry = createStorageRetentionRunner({ nowMs: () => NOW_MS });
    registry.register(createLogRetentionPolicy(dataDir));

    const autoSummaries = await registry.run();
    expect(autoSummaries[0]?.outcome).toBe('ok');
    expect(autoSummaries[0]?.deletedEntries).toBe(2); // old.log + debug dir
    await expect(stat(oldLog)).rejects.toThrow();
    await expect(stat(debugDir)).rejects.toThrow();
    expect(await readFile(freshLog, 'utf8')).toBe('fresh-content');
    expect(await readFile(outsideFile, 'utf8')).toBe('do-not-touch');

    const manualSummaries = await registry.run(undefined, 'manual');
    expect(manualSummaries[0]?.outcome).toBe('ok');
    expect(manualSummaries[0]?.deletedEntries).toBe(1);
    expect(manualSummaries[0]?.deletedBytes).toBe(Buffer.byteLength('fresh-content'));
    expect(await readFile(freshLog, 'utf8')).toBe('');
    expect(await readFile(outsideFile, 'utf8')).toBe('do-not-touch');
    expect((await lstat(symlinkLog)).isSymbolicLink()).toBe(true);
  });
});

describe('sqlite_backups retention policy and preview', () => {
  it('expires old backup families while preserving newest in auto mode and honors verification in manual mode', async () => {
    const dataDir = await makeTempDir('ncode-backups-retention-');
    const backupDir = join(dataDir, 'v2', 'sqlite', 'backups');
    await mkdir(backupDir, { recursive: true });

    const oldId = `runtime-state-before-v2-migration-${String(NOW_MS - 5 * DAY_MS)}-${randomUUID()}.sqlite`;
    const newerOldId = `runtime-state-before-v2-migration-${String(NOW_MS - 4 * DAY_MS)}-${randomUUID()}.sqlite`;
    const youngUnverifiedId = `runtime-state-before-v2-migration-${String(NOW_MS - 1 * DAY_MS)}-${randomUUID()}.sqlite`;

    await writeFile(join(backupDir, oldId), 'old-sqlite-bytes');
    await writeFile(join(backupDir, `${oldId}-wal`), 'wal-bytes');
    await writeFile(join(backupDir, `${oldId}.meta.json`), '{"schemaVersion":1}');
    await writeFile(join(backupDir, newerOldId), 'newer-old-bytes');
    await writeFile(join(backupDir, youngUnverifiedId), 'young-bytes');

    await setMtime(join(backupDir, oldId), NOW_MS - 5 * DAY_MS);
    await setMtime(join(backupDir, `${oldId}-wal`), NOW_MS - 5 * DAY_MS);
    await setMtime(join(backupDir, `${oldId}.meta.json`), NOW_MS - 5 * DAY_MS);
    await setMtime(join(backupDir, newerOldId), NOW_MS - 4 * DAY_MS);
    await setMtime(join(backupDir, youngUnverifiedId), NOW_MS - 1 * DAY_MS);

    const previewer = createStorageSmartCleanupService({
      dataDir,
      nowMs: () => NOW_MS,
    });
    const preview = await previewer.preview();
    expect(preview.removable.map((item) => item.id).sort()).toEqual([newerOldId, oldId].sort());
    expect(preview.kept.map((item) => item.id)).toEqual([youngUnverifiedId]);
    expect(preview.removableBytes).toBeGreaterThan(0);

    const registry = createStorageRetentionRunner({ nowMs: () => NOW_MS });
    registry.register(createSqliteBackupRetentionPolicy({ dataDir }));
    const autoRun = await registry.run();
    expect(autoRun[0]?.outcome).toBe('ok');
    expect(autoRun[0]?.deletedEntries).toBe(2); // oldId and newerOldId removed; youngUnverifiedId is newest & recent
    await expect(stat(join(backupDir, oldId))).rejects.toThrow();
    await expect(stat(join(backupDir, `${oldId}-wal`))).rejects.toThrow();
    await expect(stat(join(backupDir, `${oldId}.meta.json`))).rejects.toThrow();
    await expect(stat(join(backupDir, newerOldId))).rejects.toThrow();
    expect((await stat(join(backupDir, youngUnverifiedId))).isFile()).toBe(true);

    // Create a real verified backup (with .meta.json) and verify manual cleanup deletes verified young backup
    // while keeping unverified young backup (`in_use`) and `backupToKeep`.
    const db = new DatabaseClient({ dataDir });
    cleanup.push(() => db.close());
    const verified = await createDatabaseBackupIfPending({
      database: db,
      dataDir,
      pending: true,
    });
    expect(verified.created).toBe(true);
    if (!verified.created) throw new Error('expected backup');

    const manualRegistry = createStorageRetentionRunner({ nowMs: () => Date.now() + 1_000 });
    manualRegistry.register(createSqliteBackupRetentionPolicy({ dataDir }));
    const manualRun = await manualRegistry.run(undefined, 'manual');
    expect(manualRun[0]?.outcome).toBe('ok');
    expect(manualRun[0]?.deletedEntries).toBe(1); // verified backup removed; youngUnverifiedId skipped as in_use
    await expect(stat(join(backupDir, verified.fileName))).rejects.toThrow();
    expect((await stat(join(backupDir, youngUnverifiedId))).isFile()).toBe(true);
  });
});

describe('turn_diffs retention policy with protectedSessionIds', () => {
  it('prunes expired turn diffs while preserving protected sessions', async () => {
    const dataDir = await makeTempDir('ncode-turndiff-retention-');
    const diffStore = new SqliteLocalTurnDiffStore(dataDir);
    const expiredAt = NOW_MS - 10 * DAY_MS;

    await diffStore.upsert({
      changeSetId: 'cs-1',
      sessionId: 'sess-expired',
      turnId: 'turn-1',
      workspaceDir: dataDir,
      capturedAtMs: expiredAt,
      updatedAtMs: expiredAt,
      status: 'captured',
      fileChanges: [],
      undoable: false,
    });
    await diffStore.upsert({
      changeSetId: 'cs-2',
      sessionId: 'sess-protected',
      turnId: 'turn-2',
      workspaceDir: dataDir,
      capturedAtMs: expiredAt,
      updatedAtMs: expiredAt,
      status: 'captured',
      fileChanges: [],
      undoable: false,
    });

    const registry = createStorageRetentionRunner({ nowMs: () => NOW_MS });
    registry.register(
      createTurnDiffsRetentionPolicy({
        pruneTurnDiffs: async (cutoffMs, batchSize, protectedIds) => {
          const result = await diffStore.pruneExpired(cutoffMs, batchSize, protectedIds);
          return result.diffs + result.journalRows + result.rewindOperations;
        },
      }),
    );

    const summaries = await registry.run(undefined, 'automatic', ['sess-protected']);
    expect(summaries[0]?.outcome).toBe('ok');
    expect(summaries[0]?.deletedEntries).toBeGreaterThan(0);
    expect(await diffStore.getByTurn('sess-expired', 'turn-1')).toBeUndefined();
    expect(await diffStore.getByTurn('sess-protected', 'turn-2')).toBeDefined();
  });
});

describe('background_tasks retention policy', () => {
  it('deletes settled tasks and old orphan dirs while preserving protected sessions and undelivered bash tasks', async () => {
    const dataDir = await makeTempDir('ncode-bgtask-retention-');
    const db = new DatabaseClient({ dataDir });
    cleanup.push(() => db.close());
    await initializeDatabase({ database: db, dataDir });

    const tasks = new SqliteLocalBackgroundTaskStore(dataDir, () => NOW_MS);
    const outputs = new FsLocalTaskOutputStore(dataDir);
    const oldAt = NOW_MS - 10 * DAY_MS;

    // Insert a live session row so undelivered bash guard sees owner session exists.
    db.db
      .insert(sessions)
      .values({
        sessionId: 'sess-live',
        recordJson: '{}',
        updatedAtMs: NOW_MS,
      })
      .run();

    await tasks.create({
      taskId: 'bg_expired_delivered',
      kind: 'bash',
      status: 'succeeded',
      ownerSessionId: 'sess-live',
      createdAt: oldAt,
      updatedAt: oldAt,
      endedAt: oldAt,
      deliveredAt: oldAt,
    });
    await outputs.append({ taskId: 'bg_expired_delivered', content: 'done-output' });

    await tasks.create({
      taskId: 'bg_undelivered_bash',
      kind: 'bash',
      status: 'succeeded',
      ownerSessionId: 'sess-live',
      createdAt: oldAt,
      updatedAt: oldAt,
      endedAt: oldAt,
    });
    await outputs.append({ taskId: 'bg_undelivered_bash', content: 'keep-me' });

    await tasks.create({
      taskId: 'bg_protected',
      kind: 'subagent',
      status: 'succeeded',
      ownerSessionId: 'sess-protected',
      createdAt: oldAt,
      updatedAt: oldAt,
      endedAt: oldAt,
      deliveredAt: oldAt,
    });

    // Orphan directories: one expired, one fresh.
    const oldOrphanDir = join(dataDir, 'background-tasks', 'bg_orphan_old');
    const freshOrphanDir = join(dataDir, 'background-tasks', 'bg_orphan_fresh');
    await mkdir(oldOrphanDir, { recursive: true });
    await mkdir(freshOrphanDir, { recursive: true });
    await writeFile(join(oldOrphanDir, 'output.log'), 'orphan-old', 'utf8');
    await writeFile(join(freshOrphanDir, 'output.log'), 'orphan-fresh', 'utf8');
    await setMtime(join(oldOrphanDir, 'output.log'), oldAt);
    await setMtime(oldOrphanDir, oldAt);
    await setMtime(join(freshOrphanDir, 'output.log'), NOW_MS - 1 * DAY_MS);
    await setMtime(freshOrphanDir, NOW_MS - 1 * DAY_MS);

    const registry = createStorageRetentionRunner({ nowMs: () => NOW_MS });
    registry.register(createBackgroundTasksRetentionPolicy({ tasks, outputs }));

    const summaries = await registry.run(undefined, 'automatic', ['sess-protected']);
    expect(summaries[0]?.outcome).toBe('ok');
    expect(summaries[0]?.deletedEntries).toBe(2); // bg_expired_delivered + bg_orphan_old
    expect(await tasks.get('bg_expired_delivered')).toBeUndefined();
    expect(await tasks.get('bg_undelivered_bash')).toBeDefined();
    expect(await tasks.get('bg_protected')).toBeDefined();
    await expect(stat(oldOrphanDir)).rejects.toThrow();
    expect((await stat(freshOrphanDir)).isDirectory()).toBe(true);
  });
});

describe('history_mutation_receipts and legacy_history retention policies', () => {
  it('removes expired published mutation receipts while keeping unpublished and protected sessions', async () => {
    const dataDir = await makeTempDir('ncode-receipts-retention-');
    const ioLane = createSessionHistoryIoLane();
    const oldAt = NOW_MS - 48 * HOUR_MS;

    const makeSessionReceipt = async (
      sessionId: string,
      opId: string,
      published: boolean,
      mtimeMs: number,
    ) => {
      const sessionDir = join(
        dataDir,
        'v2',
        'sessions',
        '2026',
        '11',
        '28',
        `10-00-00-000-${sessionId}`,
      );
      const stagingDir = join(sessionDir, `.history-mutation-${opId}`);
      await mkdir(stagingDir, { recursive: true });
      await writeFile(
        join(sessionDir, 'manifest.json'),
        JSON.stringify({ sessionId, createdAtMs: oldAt }),
        'utf8',
      );
      await writeFile(
        join(stagingDir, 'manifest.json'),
        JSON.stringify({
          schemaVersion: 1,
          kind: 'rewind',
          sessionId,
          operationId: opId,
          generation: 1,
          sourceRevision: 'rev-0',
          targetRevision: 'rev-1',
          snapshots: [],
        }),
        'utf8',
      );
      if (published) {
        await writeFile(
          join(stagingDir, 'published.json'),
          JSON.stringify({ targetRevision: 'rev-1' }),
          'utf8',
        );
      }
      await setMtime(stagingDir, mtimeMs);
      return stagingDir;
    };

    const expiredPublished = await makeSessionReceipt('sess-a', 'op-published', true, oldAt);
    const expiredUnpublished = await makeSessionReceipt('sess-a', 'op-pending', false, oldAt);
    const protectedPublished = await makeSessionReceipt('sess-protected', 'op-prot', true, oldAt);

    const registry = createStorageRetentionRunner({ nowMs: () => NOW_MS });
    registry.register(createHistoryMutationReceiptsRetentionPolicy({ dataDir, ioLane }));

    const summaries = await registry.run(undefined, 'automatic', ['sess-protected']);
    expect(summaries[0]?.outcome).toBe('ok');
    expect(summaries[0]?.deletedEntries).toBe(1);
    await expect(stat(expiredPublished)).rejects.toThrow();
    expect((await stat(expiredUnpublished)).isDirectory()).toBe(true);
    expect((await stat(protectedPublished)).isDirectory()).toBe(true);
  });

  it('cleans legacy history copies and legacy_pi_history_rows only after verifying migrated files', async () => {
    const dataDir = await makeTempDir('ncode-legacy-history-retention-');
    const db = new DatabaseClient({ dataDir });
    cleanup.push(() => db.close());
    await initializeDatabase({ database: db, dataDir });

    const createdAtMs = NOW_MS - 60 * DAY_MS;
    const migratedAtMs = NOW_MS - 40 * DAY_MS; // > 30d old and > 60s after createdAtMs
    const relativeDir = '2026/09/30/00-00-00-000-session_test';
    const sessionDir = join(dataDir, 'v2', 'sessions', ...relativeDir.split('/'));
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(sessionDir, 'manifest.json'),
      JSON.stringify({ sessionId: 'sess-legacy', createdAtMs }),
      'utf8',
    );
    await writeFile(join(sessionDir, 'messages.jsonl'), '{"type":"message"}\n', 'utf8');
    await writeFile(join(sessionDir, 'ledger.jsonl'), 'legacy-ledger', 'utf8');
    await writeFile(join(sessionDir, 'snapshot.json'), '{}', 'utf8');
    await writeFile(join(sessionDir, 'display.jsonl'), 'legacy-display', 'utf8');

    db.db
      .insert(sessions)
      .values({
        sessionId: 'sess-legacy',
        recordJson: '{}',
        createdAtMs,
        updatedAtMs: migratedAtMs,
        historyRelativeDir: relativeDir,
      })
      .run();
    db.db
      .insert(fileHistoryMigrations)
      .values({
        sessionId: 'sess-legacy',
        migratedAtMs,
        source: 'legacy',
        messageCount: 1,
        targetRevision: 'rev-1',
      })
      .run();
    db.rawDb.exec(`
      CREATE TABLE IF NOT EXISTS local_runtime_pi_history_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT,
        created_at_ms INTEGER NOT NULL,
        data_json TEXT NOT NULL
      )
    `);
    db.db
      .insert(legacyPiHistoryRows)
      .values({
        sessionId: 'sess-legacy',
        role: 'user',
        createdAtMs,
        dataJson: '{"hello":"world"}',
      })
      .run();

    const registry = createStorageRetentionRunner({ nowMs: () => NOW_MS });
    registry.register(createLegacyHistoryRetentionPolicy({ db: db.db, dataDir }));

    const summaries = await registry.run();
    expect(summaries[0]?.outcome).toBe('ok');
    expect(summaries[0]?.deletedEntries).toBe(4); // 3 files + 1 db row
    await expect(stat(join(sessionDir, 'ledger.jsonl'))).rejects.toThrow();
    await expect(stat(join(sessionDir, 'snapshot.json'))).rejects.toThrow();
    await expect(stat(join(sessionDir, 'display.jsonl'))).rejects.toThrow();
    expect((await stat(join(sessionDir, 'messages.jsonl'))).isFile()).toBe(true);
    expect(db.db.select().from(legacyPiHistoryRows).all()).toHaveLength(0);
  });
});

describe('background-runtime smartCleanup integration', () => {
  it('skips automatic storage retention when smartCleanup.enabled is false and still supports manual run', async () => {
    const dataDir = await makeTempDir('ncode-bg-smartcleanup-');
    const db = new DatabaseClient({ dataDir });
    cleanup.push(() => db.close());
    await initializeDatabase({ database: db, dataDir });

    const infos: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const ran = vi.fn(async () => ({ deletedEntries: 1, deletedBytes: 12 }));

    const background = await createBackgroundRuntime({
      db: db.db,
      dataDir,
      enableScheduler: false,
      nowMs: () => NOW_MS,
      isStorageCleanupEnabled: () => false,
      logger: {
        info: (fields, message) => infos.push({ fields, message }),
        warn: () => undefined,
      },
    });
    cleanup.push(() => background.close());
    background.registerRetentionPolicy({
      name: 'llm_inspector',
      retention: { kind: 'age', defaultValue: 1, unitMs: DAY_MS },
      run: ran,
    });

    background.startMaintenance();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).not.toHaveBeenCalled();
    expect(infos).toContainEqual({
      fields: { maintenance: ['storage-retention'] },
      message: 'local-runtime-v2 storage retention skipped: smart cleanup is off',
    });

    expect(background.storageSmartCleanup).toBeDefined();
    const preview = await background.storageSmartCleanup!.preview();
    expect(preview.removable).toEqual([]);
    const manual = await background.storageSmartCleanup!.run();
    expect(ran).toHaveBeenCalledTimes(1);
    expect(
      manual.some((summary) => summary.policy === 'llm_inspector' && summary.outcome === 'ok'),
    ).toBe(true);
  });
});
