/**
 * Protected service state: what a write, edit or append is always refused for.
 *
 * Pins the port of the MiniMax Code 0.7.8 protected-state rule at the
 * matcher layer:
 *   - every protected first-level name under the data directory and `~/.minimax`
 *   - the names that stay writable (the `v2` exclusions, agent assets, other roots)
 *   - `~`, relative and symlinked targets reach the same decision
 *   - a trusted exact write target is left to the ordinary pipeline
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  formatProtectedServiceWriteRefusal,
  isProtectedServicePath,
  isProtectedServiceWriteTool,
  protectedServiceRoots,
  protectedServiceWrite,
} from '../../../src/tools/protected-service-paths.js';

const dataDir = '/synthetic/data';
const homeDir = '/synthetic/home';
const homeNcodeDir = path.join(homeDir, '.ncode');
const homeDataDir = path.join(homeDir, '.minimax');
const homeDurableDir = path.join(homeNcodeDir, 'durable');

function writeRequest(toolInput: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    toolName: 'write',
    toolInput,
    dataDir,
    homeDir,
    relativeBases: ['/synthetic/workspace'],
    ...overrides,
  };
}

describe('isProtectedServiceWriteTool', () => {
  it('checks the file tools that change a target', () => {
    for (const toolName of ['write', 'edit', 'append']) {
      expect(isProtectedServiceWriteTool(toolName)).toBe(true);
    }
    for (const toolName of ['read', 'glob', 'grep', 'list', 'bash', 'apply_patch']) {
      expect(isProtectedServiceWriteTool(toolName)).toBe(false);
    }
  });
});

describe('isProtectedServicePath', () => {
  it.each([
    ['the v2 tree', 'v2/sessions/session-a/artifacts/plan.md.bak'],
    ['a v2 database', 'v2/sqlite/runtime-state.sqlite-wal'],
    ['the auth tree', 'auth/prod/cn/client/auth.json'],
    ['a protected directory itself', 'background-tasks'],
    ['run state', 'run/turn-1/state.json'],
    ['cli auth', 'cli-auth/prod/cn/identity.json'],
    ['MCP OAuth tokens', 'mcp-oauth/server/token.json'],
    ['credentials', 'credentials/agent/platform.json'],
    ['the runtime auth context', 'local-runtime.auth.json'],
    ['the codex auth file', 'codex-auth.json'],
    ['the rule store', 'permission.json'],
    ['an agent rule store', 'agents/worker/permission.json'],
    ['an agent rule store glob', 'agents/*/permission.json'],
    ['an agent rule store filename glob', 'agents/worker/perm*.json'],
    ['a globbed agents segment targeting permission.json', 'agent*/worker/permission.json'],
    ['a known database', 'runtime-state.sqlite'],
    ['its write-ahead log', 'runtime-state.sqlite-wal'],
    ['the legacy database', 'sqlite.db'],
    ['its shared-memory file', 'sqlite.db-shm'],
    ['any sqlite file', 'usage-state.sqlite'],
    ['any db file', 'channels.db'],
    ['a db rollback journal', 'channels.db-journal'],
    ['a db side file', 'channels.db-shm'],
  ])('protects %s', (_label, relativePath) => {
    expect(isProtectedServicePath(dataDir, path.join(dataDir, relativePath))).toBe(true);
  });

  it('matches names without regard to case', () => {
    for (const relativePath of [
      'V2/sessions/x',
      'Auth/prod/x',
      'SQLite.DB',
      'STATE.Sqlite-WAL',
      'PERMISSION.JSON',
      'Agents/worker/Permission.JSON',
    ]) {
      expect(isProtectedServicePath(dataDir, path.join(dataDir, relativePath))).toBe(true);
    }
  });

  it.each([
    ['the v2 observability tree', 'v2/observability/logs/2026-11-28/run.log'],
    ['the v2 database backups', 'v2/sqlite/backups/runtime-state.sqlite'],
    ['the v2 plugin-dev tree', 'v2/plugin-dev/worker/plugin.json'],
    ['the v2 plugin-data tree', 'v2/plugin-data/plugin-id/state.json'],
    ['the v2 hook-data tree', 'v2/hook-data/hook-x/state.json'],
    ['the v2 exclusions in another case', 'v2/Observability/Logs/run.log'],
    ['a skill', 'skills/generated/SKILL.md'],
    ['memory', 'memory/MEMORY.md'],
    ['plans', 'plans/plan.md'],
    ['an agent workspace', 'agents/worker/workspace/report.txt'],
    ['an agent workspace permission.json copy', 'agents/worker/workspace/permission.json'],
    ['an agent skill', 'agents/worker/skills/x/SKILL.md'],
    ['a session default workspace', 'sessions/session-a/workspace/report.txt'],
    ['the config file', 'config.yaml'],
    ['a nested permission.json outside agents/<name>', 'notes/permission.json'],
    ['a nested credential path', '.aws/credentials'],
    ['a database name below the first level', 'skills/worker/sqlite.db'],
    ['an auth file name below the first level', 'notes/local-runtime.auth.json'],
    ['a v2 prefix that is not v2', 'v2x/sessions/x'],
    ['an auth prefix that is not auth', 'authentication/token.json'],
    ['an auth prefix that is not auth either', 'authority/keys.json'],
    ['a look-alike suffix', 'channels.dbx'],
    ['another look-alike suffix', 'channels.sqlite3'],
  ])('leaves %s writable', (_label, relativePath) => {
    expect(isProtectedServicePath(dataDir, path.join(dataDir, relativePath))).toBe(false);
  });

  it('protects nothing outside the root', () => {
    expect(isProtectedServicePath(dataDir, dataDir)).toBe(false);
    expect(isProtectedServicePath(dataDir, '/synthetic/data-dev/auth/auth.json')).toBe(false);
    expect(isProtectedServicePath(dataDir, '/synthetic/auth/auth.json')).toBe(false);
  });

  it.each([
    ['*', true],
    ['AUTH*', true],
    ['*.db', true],
    ['[v]2', true],
    ['?', false],
    ['x*', false],
    ['obs*', false],
    ['skill*', false],
  ])('treats the glob segment %j as matching a protected name: %s', (glob, expected) => {
    expect(isProtectedServicePath(dataDir, path.join(dataDir, glob))).toBe(expected);
    expect(isProtectedServicePath(dataDir, path.join(dataDir, glob, 'child'))).toBe(expected);
  });

  it('uses the win32 path API for a drive-letter root', () => {
    const root = 'C:\\Users\\worker\\.minimax';
    expect(isProtectedServicePath(root, 'C:\\Users\\worker\\.minimax\\auth\\auth.json')).toBe(true);
    expect(isProtectedServicePath(root, 'C:/Users/worker/.minimax/v2/sessions/x')).toBe(true);
    expect(isProtectedServicePath(root, 'D:\\Users\\worker\\.minimax\\auth\\auth.json')).toBe(
      false,
    );
  });
});

describe('protectedServiceRoots', () => {
  it('is the data directory, ~/.ncode, legacy ~/.minimax, and ~/.ncode/durable, without duplicates', () => {
    const roots = protectedServiceRoots(dataDir, homeDir);
    expect(roots.map((root) => root.resolvedRoot)).toEqual([
      dataDir,
      homeNcodeDir,
      homeDataDir,
      homeDurableDir,
    ]);
    expect(roots[3]?.wholeTree).toBe(true);
    expect(protectedServiceRoots(homeNcodeDir, homeDir).map((root) => root.resolvedRoot)).toEqual([
      homeNcodeDir,
      homeDataDir,
      homeDurableDir,
    ]);
    // A per-data-dir control root inside ~/.ncode/durable collapses into ~/.ncode/durable.
    expect(
      protectedServiceRoots(dataDir, homeDir, [path.join(homeDurableDir, 'dd-0123456789abcdef')]).map(
        (root) => root.resolvedRoot,
      ),
    ).toEqual([dataDir, homeNcodeDir, homeDataDir, homeDurableDir]);
    // A named-profile durable root is kept alongside ~/.ncode/durable.
    const profileDurable = path.join(homeNcodeDir, 'profiles', 'work', 'durable');
    expect(
      protectedServiceRoots(dataDir, homeDir, [profileDurable]).map((root) => root.resolvedRoot),
    ).toEqual([dataDir, homeNcodeDir, homeDataDir, homeDurableDir, profileDurable]);
  });

  it('resolves the root with its symlinks', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'protected-service-roots-'));
    try {
      const [resolved] = protectedServiceRoots(root, path.join(root, 'home'));
      expect(resolved?.canonicalRoot).toBe(realpathSync(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('protectedServiceWrite', () => {
  it.each([
    [
      'write',
      { path: path.join(dataDir, 'v2', 'sessions', 'session-a', 'artifacts', 'plan.md.bak') },
      dataDir,
    ],
    [
      'edit',
      { file_path: path.join(dataDir, 'auth', 'prod', 'cn', 'client', 'auth.json') },
      dataDir,
    ],
    [
      'append',
      { filePath: path.join(homeDataDir, 'background-tasks', 'task-1', 'state.json') },
      homeDataDir,
    ],
  ])('refuses %s into service state', (toolName, toolInput, rootDirectory) => {
    expect(protectedServiceWrite(writeRequest(toolInput, { toolName }))).toEqual({ rootDirectory });
  });

  it('checks every target field', () => {
    const request = writeRequest({
      path: '/synthetic/workspace/notes.md',
      file_path: path.join(dataDir, 'credentials', 'agent', 'platform.json'),
    });
    expect(protectedServiceWrite(request)).toEqual({ rootDirectory: dataDir });
  });

  it('ignores other tools and inputs without a target', () => {
    const target = path.join(dataDir, 'v2', 'sqlite', 'runtime-state.sqlite');
    expect(
      protectedServiceWrite(writeRequest({ path: target }, { toolName: 'read' })),
    ).toBeUndefined();
    expect(
      protectedServiceWrite(writeRequest({ path: target }, { toolName: 'bash' })),
    ).toBeUndefined();
    expect(protectedServiceWrite(writeRequest({ content: '# no path' }))).toBeUndefined();
    expect(protectedServiceWrite(writeRequest({ path: 42 }))).toBeUndefined();
    expect(protectedServiceWrite(writeRequest({ path: '' }))).toBeUndefined();
  });

  it('leaves a target outside the protected names to the ordinary pipeline', () => {
    expect(
      protectedServiceWrite(writeRequest({ path: '/synthetic/workspace/notes.md' })),
    ).toBeUndefined();
    expect(
      protectedServiceWrite(
        writeRequest({ path: path.join(dataDir, 'skills', 'generated', 'SKILL.md') }),
      ),
    ).toBeUndefined();
    expect(
      protectedServiceWrite(
        writeRequest({ path: path.join(dataDir, 'v2', 'observability', 'logs', 'run.log') }),
      ),
    ).toBeUndefined();
  });

  it('refuses writes anywhere under ~/.ncode/durable, profile durable dirs, or an explicit durable root', () => {
    for (const target of [
      '~/.ncode/durable/runtime.db',
      '~/.ncode/durable/sessions.g1.db',
      '~/.ncode/durable/cas/ab/cd',
      '~/.ncode/durable/ncoded.sock',
      '~/.ncode/durable/dd-0123456789abcdef/sessions.g1.db',
      '~/.ncode/profiles/default/durable/runtime.db',
      '~/.ncode/profiles/work/durable/cas/blob',
    ]) {
      expect(protectedServiceWrite(writeRequest({ path: target }))).toEqual({
        rootDirectory: homeNcodeDir,
      });
    }
    const customDurable = path.join(homeDir, 'custom-durable-work');
    expect(
      protectedServiceWrite(
        writeRequest(
          { path: path.join(customDurable, 'cas', 'blob') },
          { durableRoots: [customDurable] },
        ),
      ),
    ).toEqual({ rootDirectory: customDurable });
    expect(
      protectedServiceWrite(writeRequest({ path: path.join(homeDir, 'unrelated-dir', 'x') })),
    ).toBeUndefined();
  });

  it('expands ~ the way the file tools do', () => {
    const request = writeRequest({ path: '~/.minimax/auth/prod/cn/client/auth.json' });
    expect(protectedServiceWrite(request)).toEqual({ rootDirectory: homeDataDir });
    // `~user` is not expanded, so it stays a relative target under the workspace.
    expect(
      protectedServiceWrite(writeRequest({ path: '~worker/.minimax/auth/prod/x.json' })),
    ).toBeUndefined();
  });

  it('resolves a relative target under every base', () => {
    const inTheDataTree = writeRequest({ path: 'v2/worktrees/wt/notes.md' });
    expect(protectedServiceWrite(inTheDataTree)).toBeUndefined();
    expect(
      protectedServiceWrite(writeRequest(inTheDataTree.toolInput, { relativeBases: [dataDir] })),
    ).toEqual({ rootDirectory: dataDir });

    // The run location is a base of its own, even when the workspace is elsewhere.
    const runLocation = path.join(dataDir, 'v2', 'worktrees', 'wt');
    const besideTheRunLocation = writeRequest(
      { path: 'auth.json' },
      { relativeBases: ['/synthetic/workspace', runLocation] },
    );
    expect(protectedServiceWrite(besideTheRunLocation)).toEqual({ rootDirectory: dataDir });

    expect(
      protectedServiceWrite(writeRequest({ path: 'v2/x.db' }, { relativeBases: [] })),
    ).toBeUndefined();
  });

  it('leaves a trusted exact write target to the ordinary pipeline', () => {
    const planPath = path.join(dataDir, 'v2', 'sessions', 'session-a', 'artifacts', 'plan.md');
    expect(protectedServiceWrite(writeRequest({ path: planPath }))).toEqual({
      rootDirectory: dataDir,
    });
    expect(
      protectedServiceWrite(
        writeRequest({ path: planPath }, { trustedExactWritePaths: [planPath] }),
      ),
    ).toBeUndefined();
    // The trust covers that file only.
    expect(
      protectedServiceWrite(
        writeRequest({ path: `${planPath}.bak` }, { trustedExactWritePaths: [planPath] }),
      ),
    ).toEqual({ rootDirectory: dataDir });
    expect(
      protectedServiceWrite(
        writeRequest(
          { path: path.join(dataDir, 'auth', 'auth.json') },
          { trustedExactWritePaths: [planPath] },
        ),
      ),
    ).toEqual({ rootDirectory: dataDir });
  });

  it('refuses a glob target that matches a protected name', () => {
    expect(protectedServiceWrite(writeRequest({ path: path.join(dataDir, '*') }))).toEqual({
      rootDirectory: dataDir,
    });
    expect(
      protectedServiceWrite(writeRequest({ path: path.join(dataDir, 'skill*') })),
    ).toBeUndefined();
  });
});

describe.skipIf(process.platform === 'win32')('symlinked targets', () => {
  function fixture() {
    const root = mkdtempSync(path.join(tmpdir(), 'protected-service-'));
    const realDataDir = path.join(root, 'data');
    const workspace = path.join(root, 'workspace');
    mkdirSync(path.join(realDataDir, 'auth'), { recursive: true });
    mkdirSync(workspace);
    const request = (toolInput: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
      writeRequest(toolInput, {
        dataDir: realDataDir,
        homeDir: path.join(root, 'home'),
        relativeBases: [workspace],
        ...overrides,
      });
    return { root, realDataDir, workspace, request };
  }

  it('refuses a workspace link that leads into service state', () => {
    const { root, realDataDir, workspace, request } = fixture();
    try {
      symlinkSync(path.join(realDataDir, 'auth'), path.join(workspace, 'link'), 'dir');
      // The target is the link's destination once symlinks are resolved.
      expect(
        protectedServiceWrite(request({ path: path.join(workspace, 'link', 'token.json') })),
      ).toEqual({ rootDirectory: realDataDir });
      expect(protectedServiceWrite(request({ path: 'link/token.json' }))).toEqual({
        rootDirectory: realDataDir,
      });

      // A link to somewhere harmless stays writable.
      mkdirSync(path.join(root, 'elsewhere'));
      symlinkSync(path.join(root, 'elsewhere'), path.join(workspace, 'other'), 'dir');
      expect(
        protectedServiceWrite(request({ path: path.join(workspace, 'other', 'token.json') })),
      ).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('matches a data directory reached through its real path', () => {
    const { root, request } = fixture();
    try {
      const alias = path.join(root, 'alias');
      symlinkSync(path.join(root, 'data'), alias, 'dir');
      const throughTheRealPath = request(
        { path: path.join(root, 'data', 'auth', 'token.json') },
        { dataDir: alias },
      );
      expect(protectedServiceWrite(throughTheRealPath)).toEqual({ rootDirectory: alias });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('follows a link to the trusted file', () => {
    const { root, realDataDir, workspace, request } = fixture();
    try {
      const planPath = path.join(
        realDataDir,
        'v2',
        'sessions',
        'session-a',
        'artifacts',
        'plan.md',
      );
      mkdirSync(path.dirname(planPath), { recursive: true });
      writeFileSync(planPath, '# Plan\n');
      symlinkSync(planPath, path.join(workspace, 'plan-link'));
      const trusted = { trustedExactWritePaths: [realpathSync(planPath)] };
      // Spelled either way, the Plan document is not service state to refuse.
      expect(protectedServiceWrite(request({ path: planPath }, trusted))).toBeUndefined();
      expect(
        protectedServiceWrite(request({ path: path.join(workspace, 'plan-link') }, trusted)),
      ).toBeUndefined();

      // The trust does not reach the directory around it.
      const siblingPath = path.join(path.dirname(planPath), 'other.md');
      writeFileSync(siblingPath, '# Other\n');
      symlinkSync(siblingPath, path.join(workspace, 'other-link'));
      expect(
        protectedServiceWrite(request({ path: path.join(workspace, 'other-link') }, trusted)),
      ).toEqual({ rootDirectory: realDataDir });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('formatProtectedServiceWriteRefusal', () => {
  it('names the tool, the protected directory and the way out', () => {
    const refusal = formatProtectedServiceWriteRefusal('write', homeDataDir);
    expect(refusal).toMatch(/^Local hard safety policy blocked write: /);
    expect(refusal).toContain(`under "${homeDataDir}"`);
    expect(refusal).toContain(
      'No Session may write, move or delete it, in any permission mode, and no rule can allow it.',
    );
    expect(refusal).toContain('Reading it is fine');
    expect(refusal).toContain('ask them to quit Ncode and do it themselves');
    expect(refusal).not.toContain('MiniMax');
  });
});
