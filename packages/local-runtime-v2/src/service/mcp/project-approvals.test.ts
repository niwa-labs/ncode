import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_APPROVED_PROJECTS,
  MAX_APPROVED_SERVERS_PER_PROJECT,
  ProjectMcpApprovalStore,
} from './project-approvals.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const digest = (char: string) => char.repeat(64);

describe('ProjectMcpApprovalStore', () => {
  it('persists digest-pinned approvals with 0700 dir / 0600 file and supports revoke', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-approvals-'));
    roots.push(dataDir);
    const store = new ProjectMcpApprovalStore(() => dataDir, { nowMs: () => 1_700_000_000_000 });

    expect(await store.isApproved('/repo', 'tools', digest('a'))).toBe(false);
    await store.approve('/repo', 'tools', digest('a'));
    expect(await store.isApproved('/repo', 'tools', digest('a'))).toBe(true);
    expect(await store.isApproved('/repo', 'tools', digest('b'))).toBe(false);

    if (process.platform !== 'win32') {
      expect((await stat(store.directory)).mode & 0o777).toBe(0o700);
      expect((await stat(store.filePath)).mode & 0o777).toBe(0o600);
    }

    expect(await store.revoke('/repo', 'tools')).toBe(true);
    expect(await store.isApproved('/repo', 'tools', digest('a'))).toBe(false);
    expect(await store.revoke('/repo', 'tools')).toBe(false);
  });

  it('fails closed on corrupt, wrong-version, and oversized files', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-approvals-corrupt-'));
    roots.push(dataDir);
    const warn = vi.fn();
    const store = new ProjectMcpApprovalStore(() => dataDir, {
      logger: { info: () => undefined, warn, error: () => undefined },
    });
    await mkdir(store.directory, { recursive: true });

    await writeFile(store.filePath, '{not json');
    expect(await store.getApprovedDigests('/repo')).toEqual(new Map());
    expect(warn).toHaveBeenCalled();

    await writeFile(store.filePath, JSON.stringify({ version: 2, projects: {} }));
    expect(await store.getApprovedDigests('/repo')).toEqual(new Map());

    await writeFile(store.filePath, 'x'.repeat(4 * 1024 * 1024 + 1));
    expect(await store.getApprovedDigests('/repo')).toEqual(new Map());
  });

  it('evicts oldest projects and servers by LRU limits', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-approvals-lru-'));
    roots.push(dataDir);
    let clock = 1;
    const store = new ProjectMcpApprovalStore(() => dataDir, { nowMs: () => clock++ });

    // Server LRU within a single project.
    await mkdir(store.directory, { recursive: true });
    const servers: Record<string, string> = {};
    const serverOrder: string[] = [];
    for (let i = 0; i < MAX_APPROVED_SERVERS_PER_PROJECT; i += 1) {
      const name = `s${i}`;
      servers[name] = digest('a');
      serverOrder.push(name);
    }
    await writeFile(
      store.filePath,
      JSON.stringify({
        version: 1,
        projects: { '/proj': { servers, serverOrder, updatedAtMs: clock++ } },
      }),
    );
    await store.approve('/proj', 'overflow', digest('b'));
    const approved = await store.getApprovedDigests('/proj');
    expect(approved.size).toBe(MAX_APPROVED_SERVERS_PER_PROJECT);
    expect(approved.has('s0')).toBe(false);
    expect(approved.get('overflow')).toBe(digest('b'));

    // Project LRU across projects.
    const projects: Record<string, { servers: Record<string, string>; serverOrder: string[]; updatedAtMs: number }> = {};
    for (let i = 0; i < MAX_APPROVED_PROJECTS; i += 1) {
      projects[`/p${i}`] = { servers: { a: digest('c') }, serverOrder: ['a'], updatedAtMs: i + 1 };
    }
    await writeFile(store.filePath, JSON.stringify({ version: 1, projects }));
    await store.approve('/newest', 'a', digest('d'));
    expect(await store.isApproved('/p0', 'a', digest('c'))).toBe(false);
    expect(await store.isApproved('/newest', 'a', digest('d'))).toBe(true);
  });
});
