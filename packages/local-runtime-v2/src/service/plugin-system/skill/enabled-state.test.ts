import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DatabaseClient } from '../../../infra/db/client.js';
import { initializeDatabase } from '../../../infra/db/initialize.js';
import { SkillEnabledState } from './enabled-state.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function openSharedDbPair(): Promise<{
  readonly first: SkillEnabledState;
  readonly second: SkillEnabledState;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ncode-skill-state-'));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const dbA = new DatabaseClient({ dataDir });
  cleanup.push(() => dbA.close());
  await initializeDatabase({ database: dbA, dataDir });

  const dbB = new DatabaseClient({ dataDir });
  cleanup.push(() => dbB.close());

  return {
    first: new SkillEnabledState(dbA.db),
    second: new SkillEnabledState(dbB.db),
  };
}

describe('SkillEnabledState multi-connection persistence', () => {
  it('reads fresh state from SQLite and preserves concurrent toggles across connections', async () => {
    const { first, second } = await openSharedDbPair();

    // Prime reads on both connections before mutations to prove neither retains a stale cache.
    expect([...(await first.getDisabledLocationUris())]).toEqual([]);
    expect([...(await second.getDisabledLocationUris())]).toEqual([]);

    await first.setEnabled('file:///skills/alpha/SKILL.md', false);
    // Second connection must observe first's write immediately and must not overwrite it.
    expect([...(await second.getDisabledLocationUris())]).toEqual([
      'file:///skills/alpha/SKILL.md',
    ]);

    await second.setEnabled('file:///skills/beta/SKILL.md', false);
    expect([...(await first.getDisabledLocationUris())].sort()).toEqual([
      'file:///skills/alpha/SKILL.md',
      'file:///skills/beta/SKILL.md',
    ]);
    expect([...(await second.getDisabledLocationUris())].sort()).toEqual([
      'file:///skills/alpha/SKILL.md',
      'file:///skills/beta/SKILL.md',
    ]);

    // Concurrent toggles from both connections on distinct skills keep both updates.
    await Promise.all([
      first.setEnabled('file:///skills/gamma/SKILL.md', false),
      second.setEnabled('file:///skills/alpha/SKILL.md', true),
    ]);
    expect([...(await first.getDisabledLocationUris())].sort()).toEqual([
      'file:///skills/beta/SKILL.md',
      'file:///skills/gamma/SKILL.md',
    ]);

    await first.forget('file:///skills/beta/SKILL.md');
    await second.forget('file:///skills/gamma/SKILL.md');
    expect([...(await first.getDisabledLocationUris())]).toEqual([]);
    expect([...(await second.getDisabledLocationUris())]).toEqual([]);
  });
});
