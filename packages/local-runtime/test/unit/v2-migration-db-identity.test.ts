import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { openLocalRuntimeDb } from '../../src/persistence/db.js';
import { resolveV2DirectoryContract } from '../../src/persistence/layout/v2-paths.js';
import { ensureCurrentLocalRuntimeDataMigratedToV2 } from '../../src/persistence/migration/v2-migration.js';

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function manifestFiles(dataDir: string): string[] {
  const root = resolveV2DirectoryContract(dataDir).migrationManifests;
  const walk = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? walk(join(directory, entry.name))
        : entry.name.startsWith('current-local-runtime-') && entry.name.endsWith('.json')
          ? [join(directory, entry.name)]
          : [],
    );
  return walk(root).sort();
}

function rewriteRecordedIdentity(
  dataDir: string,
  change: (identity: { dev: number; ino: number; birthtimeMs: number }) => void,
): void {
  for (const file of manifestFiles(dataDir)) {
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as {
      assetRefMigrationDbIdentity?: { dev: number; ino: number; birthtimeMs: number };
    };
    if (!manifest.assetRefMigrationDbIdentity) continue;
    change(manifest.assetRefMigrationDbIdentity);
    writeFileSync(file, JSON.stringify(manifest));
  }
}

function migratedDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'v2-mig-identity-'));
  cleanup.push(dataDir);
  openLocalRuntimeDb(dataDir);
  const first = ensureCurrentLocalRuntimeDataMigratedToV2({ dataDir });
  expect(first.errors).toEqual([]);
  return dataDir;
}

describe('asset-ref migration database identity', () => {
  it('stays current when only the device number differs, as after a reboot', () => {
    const dataDir = migratedDataDir();
    rewriteRecordedIdentity(dataDir, (identity) => {
      identity.dev += 1;
    });

    const second = ensureCurrentLocalRuntimeDataMigratedToV2({ dataDir });

    expect(second.errors).toEqual([]);
    expect(second.skipped).toContain('sqlite:asset-refs:migration-current');
  });

  it.each(['ino', 'birthtimeMs'] as const)('runs again when the %s differs', (field) => {
    const dataDir = migratedDataDir();
    rewriteRecordedIdentity(dataDir, (identity) => {
      identity[field] += 1;
    });

    const second = ensureCurrentLocalRuntimeDataMigratedToV2({ dataDir });

    expect(second.errors).toEqual([]);
    expect(second.skipped).not.toContain('sqlite:asset-refs:migration-current');
  });
});
