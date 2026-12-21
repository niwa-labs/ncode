import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalEditTool, LocalReadTool, LocalWriteTool } from './local-pi-tools.js';
import type { LocalRuntimeToolContext } from './types.js';

const REMINDER_OPEN = '<system-reminder>';
const REMINDER_CLOSE = '</system-reminder>';

function context(sessionId: string, workspaceRoots?: readonly string[]): LocalRuntimeToolContext {
  return {
    sessionId,
    turnId: 'turn-nested-instructions',
    ...(workspaceRoots ? { workspaceRoots } : {}),
  };
}

describe('lazy nested AGENTS.md / CLAUDE.md discovery', () => {
  let workspace: string;
  const cleanupDirectories: string[] = [];

  async function makeDirectory(prefix: string): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), prefix));
    cleanupDirectories.push(directory);
    return directory;
  }

  async function instruction(directory: string, filename: string, content: string): Promise<void> {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, filename), content);
  }

  async function file(path: string, content = 'target\n'): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  beforeEach(async () => {
    workspace = await makeDirectory('nested-instructions-workspace-');
  });

  afterEach(async () => {
    for (const directory of cleanupDirectories.splice(0).reverse()) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('discovers ancestors root-first once per session and directory', async () => {
    await instruction(join(workspace, 'packages'), 'AGENTS.md', 'package ancestor rules');
    await instruction(join(workspace, 'packages', 'app'), 'AGENTS.md', 'app directory rules');
    const target = join(workspace, 'packages', 'app', 'src', 'index.ts');
    await file(target);
    await file(join(workspace, 'packages', 'app', 'other.ts'));
    const read = new LocalReadTool(workspace);
    const session = context('nested-ancestors');

    const first = await read.execute(session, { file_path: 'packages/app/src/index.ts' });
    expect(first.text).toContain(REMINDER_OPEN);
    expect(first.text).toContain('package ancestor rules');
    expect(first.text).toContain('app directory rules');
    expect(first.text.indexOf('package ancestor rules')).toBeLessThan(
      first.text.indexOf('app directory rules'),
    );

    const second = await read.execute(session, { file_path: 'packages/app/src/index.ts' });
    expect(second.text).not.toContain('package ancestor rules');
    expect(second.text).not.toContain('app directory rules');
    expect(second.text).not.toContain(REMINDER_OPEN);

    const sibling = await read.execute(session, { file_path: 'packages/app/other.ts' });
    expect(sibling.text).not.toContain('app directory rules');
  });

  it('remembers a directory even when it has no instruction file yet', async () => {
    const target = join(workspace, 'late', 'nested', 'file.ts');
    await file(target);
    const read = new LocalReadTool(workspace);
    const session = context('nested-late-file');

    const first = await read.execute(session, { file_path: 'late/nested/file.ts' });
    expect(first.text).not.toContain(REMINDER_OPEN);

    await instruction(join(workspace, 'late', 'nested'), 'AGENTS.md', 'late rules');
    const second = await read.execute(session, { file_path: 'late/nested/file.ts' });
    expect(second.text).not.toContain('late rules');
  });

  it('falls back to CLAUDE.md and keeps the project instruction precedence', async () => {
    await instruction(join(workspace, 'claude-only'), 'CLAUDE.md', 'legacy directory rules');
    await file(join(workspace, 'claude-only', 'file.ts'));
    await instruction(join(workspace, 'both'), 'CLAUDE.md', 'preferred legacy rules');
    await instruction(join(workspace, 'both'), 'AGENTS.md', 'secondary agents rules');
    await file(join(workspace, 'both', 'file.ts'));
    const read = new LocalReadTool(workspace);

    const claude = await read.execute(context('nested-claude'), {
      file_path: 'claude-only/file.ts',
    });
    expect(claude.text).toContain('legacy directory rules');

    const both = await read.execute(context('nested-both'), { file_path: 'both/file.ts' });
    expect(both.text).toContain('preferred legacy rules');
    expect(both.text).not.toContain('secondary agents rules');
  });

  it('isolates seen directories per session', async () => {
    await instruction(join(workspace, 'isolated'), 'AGENTS.md', 'isolated rules');
    await file(join(workspace, 'isolated', 'file.ts'));
    const read = new LocalReadTool(workspace);

    const first = await read.execute(context('nested-session-a'), {
      file_path: 'isolated/file.ts',
    });
    expect(first.text).toContain('isolated rules');

    const other = await read.execute(context('nested-session-b'), {
      file_path: 'isolated/file.ts',
    });
    expect(other.text).toContain('isolated rules');

    const again = await read.execute(context('nested-session-a'), {
      file_path: 'isolated/file.ts',
    });
    expect(again.text).not.toContain('isolated rules');
  });

  it('discovers directory instructions for write and edit as well', async () => {
    await instruction(join(workspace, 'written'), 'AGENTS.md', 'written directory rules');
    const write = new LocalWriteTool(workspace);
    const writeSession = context('nested-write');

    const written = await write.execute(writeSession, {
      file_path: 'written/new.txt',
      content: 'hello',
    });
    expect(written.text).toContain('written directory rules');
    const repeated = await write.execute(writeSession, {
      file_path: 'written/another.txt',
      content: 'hello again',
    });
    expect(repeated.text).not.toContain('written directory rules');

    await instruction(join(workspace, 'edited'), 'AGENTS.md', 'edited directory rules');
    await file(join(workspace, 'edited', 'existing.txt'), 'before\n');
    const edit = new LocalEditTool(workspace);
    const edited = await edit.execute(context('nested-edit'), {
      file_path: 'edited/existing.txt',
      old_string: 'before',
      new_string: 'after',
    });
    expect(edited.text).toContain('edited directory rules');
    expect(await readFile(join(workspace, 'edited', 'existing.txt'), 'utf8')).toBe('after\n');
  });

  it('escapes system-reminder tags inside directory instructions', async () => {
    await instruction(
      join(workspace, 'escaped'),
      'AGENTS.md',
      [
        'Keep these literal:',
        REMINDER_OPEN,
        REMINDER_CLOSE,
        '< /system-reminder >',
        '<system-reminder attr="x">',
      ].join('\n'),
    );
    await file(join(workspace, 'escaped', 'file.ts'));
    const read = new LocalReadTool(workspace);

    const result = await read.execute(context('nested-escape'), {
      file_path: 'escaped/file.ts',
    });
    expect(result.text).toContain('Keep these literal:');
    expect(result.text.split(REMINDER_OPEN)).toHaveLength(2);
    expect(result.text.split(REMINDER_CLOSE)).toHaveLength(2);
    expect(result.text).not.toContain('< /system-reminder >');
    expect(result.text).toContain('<\\system-reminder>');
    expect(result.text).toContain('<\\/system-reminder>');
  });

  it('bounds oversized instruction files before adding them to the result', async () => {
    await instruction(join(workspace, 'oversized'), 'AGENTS.md', 'x'.repeat(40 * 1024));
    await file(join(workspace, 'oversized', 'file.ts'));
    const read = new LocalReadTool(workspace);

    const result = await read.execute(context('nested-oversized'), {
      file_path: 'oversized/file.ts',
    });
    expect(result.text).toContain('content truncated by the local runtime');
    expect(result.text.length).toBeLessThan(35 * 1024);
  });

  it('ignores instruction files outside the workspace and its project folders', async () => {
    const outside = await makeDirectory('nested-instructions-outside-');
    await instruction(outside, 'AGENTS.md', 'outside secret rules');
    const outsideFile = join(outside, 'outside.txt');
    await file(outsideFile);
    const read = new LocalReadTool(workspace);

    const result = await read.execute(context('nested-outside'), {
      file_path: outsideFile,
    });
    expect(result.text).toContain('target');
    expect(result.text).not.toContain('outside secret rules');
    expect(result.text).not.toContain(REMINDER_OPEN);
  });

  it.skipIf(process.platform === 'win32')(
    'does not follow symlinked directories or instruction files out of the workspace',
    async () => {
      const outside = await makeDirectory('nested-instructions-symlink-outside-');
      await instruction(outside, 'AGENTS.md', 'symlink outside rules');
      await file(join(outside, 'file.ts'));
      await mkdir(join(workspace, 'linked'), { recursive: true });
      await symlink(outside, join(workspace, 'linked', 'outside'));
      await mkdir(join(workspace, 'linked-instruction'), { recursive: true });
      await symlink(join(outside, 'AGENTS.md'), join(workspace, 'linked-instruction', 'AGENTS.md'));
      await file(join(workspace, 'linked-instruction', 'file.ts'));
      const read = new LocalReadTool(workspace);

      const directoryLink = await read.execute(context('nested-symlink-dir'), {
        file_path: 'linked/outside/file.ts',
      });
      expect(directoryLink.text).not.toContain('symlink outside rules');
      expect(directoryLink.text).not.toContain(REMINDER_OPEN);

      const fileLink = await read.execute(context('nested-symlink-file'), {
        file_path: 'linked-instruction/file.ts',
      });
      expect(fileLink.text).not.toContain('symlink outside rules');
      expect(fileLink.text).not.toContain(REMINDER_OPEN);
    },
  );

  it('loads instructions from an additional project folder root and its children', async () => {
    const extra = await makeDirectory('nested-instructions-extra-');
    await instruction(extra, 'AGENTS.md', 'extra project rules');
    await instruction(join(extra, 'nested'), 'AGENTS.md', 'extra nested rules');
    await file(join(extra, 'nested', 'file.ts'));
    const read = new LocalReadTool(workspace);
    const session = context('nested-extra-root', [extra]);

    const result = await read.execute(session, {
      file_path: join(extra, 'nested', 'file.ts'),
    });
    expect(result.text).toContain('extra project rules');
    expect(result.text).toContain('extra nested rules');
    expect(result.text.indexOf('extra project rules')).toBeLessThan(
      result.text.indexOf('extra nested rules'),
    );

    const again = await read.execute(session, {
      file_path: join(extra, 'nested', 'file.ts'),
    });
    expect(again.text).not.toContain('extra project rules');
    expect(again.text).not.toContain('extra nested rules');
  });

  it('includes the canonical instruction path in the host wrapper', async () => {
    await instruction(join(workspace, 'paths'), 'AGENTS.md', 'path rules');
    await file(join(workspace, 'paths', 'file.ts'));
    const read = new LocalReadTool(workspace);

    const result = await read.execute(context('nested-path'), {
      file_path: 'paths/file.ts',
    });
    const canonicalWorkspace = await realpath(workspace);
    expect(result.text).toContain(join(canonicalWorkspace, 'paths', 'AGENTS.md'));
  });
});
