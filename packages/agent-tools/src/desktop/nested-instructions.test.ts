import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readHostToolReminders, type ToolResult } from '@mavis/agent-core/tools';
import { escapeQuotedTags } from '@mavis/system-reminder';

import { LocalEditTool, LocalReadTool, LocalWriteTool } from './local-pi-tools.js';
import { appendNestedDirectoryInstructions } from './nested-instructions.js';
import type { LocalRuntimeToolContext } from './types.js';

const REMINDER_OPEN = '<system-reminder>';
const REMINDER_CLOSE = '</system-reminder>';

function reminderText(result: ToolResult): string {
  return readHostToolReminders(result)
    .map((reminder) =>
      [
        reminder.header,
        ...reminder.sections.map((section) => `[${section.label}]\n${section.text}`),
      ].join('\n'),
    )
    .join('\n\n');
}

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
    expect(readHostToolReminders(first)).toHaveLength(1);
    expect(first.text).not.toContain(REMINDER_OPEN);
    expect(reminderText(first)).toContain('package ancestor rules');
    expect(reminderText(first)).toContain('app directory rules');
    expect(reminderText(first).indexOf('package ancestor rules')).toBeLessThan(
      reminderText(first).indexOf('app directory rules'),
    );

    const second = await read.execute(session, { file_path: 'packages/app/src/index.ts' });
    expect(reminderText(second)).not.toContain('package ancestor rules');
    expect(reminderText(second)).not.toContain('app directory rules');
    expect(reminderText(second)).not.toContain(REMINDER_OPEN);

    const sibling = await read.execute(session, { file_path: 'packages/app/other.ts' });
    expect(reminderText(sibling)).not.toContain('app directory rules');
  });

  it('remembers a directory even when it has no instruction file yet', async () => {
    const target = join(workspace, 'late', 'nested', 'file.ts');
    await file(target);
    const read = new LocalReadTool(workspace);
    const session = context('nested-late-file');

    const first = await read.execute(session, { file_path: 'late/nested/file.ts' });
    expect(reminderText(first)).not.toContain(REMINDER_OPEN);

    await instruction(join(workspace, 'late', 'nested'), 'AGENTS.md', 'late rules');
    const second = await read.execute(session, { file_path: 'late/nested/file.ts' });
    expect(reminderText(second)).not.toContain('late rules');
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
    expect(reminderText(claude)).toContain('legacy directory rules');

    const both = await read.execute(context('nested-both'), { file_path: 'both/file.ts' });
    expect(reminderText(both)).toContain('preferred legacy rules');
    expect(reminderText(both)).not.toContain('secondary agents rules');
  });

  it('isolates seen directories per session', async () => {
    await instruction(join(workspace, 'isolated'), 'AGENTS.md', 'isolated rules');
    await file(join(workspace, 'isolated', 'file.ts'));
    const read = new LocalReadTool(workspace);

    const first = await read.execute(context('nested-session-a'), {
      file_path: 'isolated/file.ts',
    });
    expect(reminderText(first)).toContain('isolated rules');

    const other = await read.execute(context('nested-session-b'), {
      file_path: 'isolated/file.ts',
    });
    expect(reminderText(other)).toContain('isolated rules');

    const again = await read.execute(context('nested-session-a'), {
      file_path: 'isolated/file.ts',
    });
    expect(reminderText(again)).not.toContain('isolated rules');
  });

  it('discovers directory instructions for write and edit as well', async () => {
    await instruction(join(workspace, 'written'), 'AGENTS.md', 'written directory rules');
    const write = new LocalWriteTool(workspace);
    const writeSession = context('nested-write');

    const written = await write.execute(writeSession, {
      file_path: 'written/new.txt',
      content: 'hello',
    });
    expect(reminderText(written)).toContain('written directory rules');
    const repeated = await write.execute(writeSession, {
      file_path: 'written/another.txt',
      content: 'hello again',
    });
    expect(reminderText(repeated)).not.toContain('written directory rules');

    await instruction(join(workspace, 'edited'), 'AGENTS.md', 'edited directory rules');
    await file(join(workspace, 'edited', 'existing.txt'), 'before\n');
    const edit = new LocalEditTool(workspace);
    const edited = await edit.execute(context('nested-edit'), {
      file_path: 'edited/existing.txt',
      old_string: 'before',
      new_string: 'after',
    });
    expect(reminderText(edited)).toContain('edited directory rules');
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
    expect(reminderText(result)).toContain('Keep these literal:');
    expect(reminderText(result).split(REMINDER_OPEN)).toHaveLength(1);
    expect(reminderText(result).split(REMINDER_CLOSE)).toHaveLength(1);
    expect(reminderText(result)).not.toContain('< /system-reminder >');
    expect(reminderText(result)).toContain('<\\system-reminder>');
    expect(reminderText(result)).toContain('<\\/system-reminder>');
  });

  it('bounds oversized instruction files before adding them to the result', async () => {
    await instruction(join(workspace, 'oversized'), 'AGENTS.md', 'x'.repeat(40 * 1024));
    await file(join(workspace, 'oversized', 'file.ts'));
    const read = new LocalReadTool(workspace);

    const result = await read.execute(context('nested-oversized'), {
      file_path: 'oversized/file.ts',
    });
    expect(reminderText(result)).toContain('content truncated by the local runtime');
    expect(reminderText(result).length).toBeLessThan(35 * 1024);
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
    expect(reminderText(result)).not.toContain('outside secret rules');
    expect(reminderText(result)).not.toContain(REMINDER_OPEN);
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
      expect(reminderText(directoryLink)).not.toContain('symlink outside rules');
      expect(reminderText(directoryLink)).not.toContain(REMINDER_OPEN);

      const fileLink = await read.execute(context('nested-symlink-file'), {
        file_path: 'linked-instruction/file.ts',
      });
      expect(reminderText(fileLink)).not.toContain('symlink outside rules');
      expect(reminderText(fileLink)).not.toContain(REMINDER_OPEN);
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
    expect(reminderText(result)).toContain('extra project rules');
    expect(reminderText(result)).toContain('extra nested rules');
    expect(reminderText(result).indexOf('extra project rules')).toBeLessThan(
      reminderText(result).indexOf('extra nested rules'),
    );

    const again = await read.execute(session, {
      file_path: join(extra, 'nested', 'file.ts'),
    });
    expect(reminderText(again)).not.toContain('extra project rules');
    expect(reminderText(again)).not.toContain('extra nested rules');
  });

  it('includes the canonical instruction path in the host reminder label', async () => {
    await instruction(join(workspace, 'paths'), 'AGENTS.md', 'path rules');
    await file(join(workspace, 'paths', 'file.ts'));
    const read = new LocalReadTool(workspace);

    const result = await read.execute(context('nested-path'), {
      file_path: 'paths/file.ts',
    });
    const canonicalWorkspace = await realpath(workspace);
    expect(reminderText(result)).toContain(join(canonicalWorkspace, 'paths', 'AGENTS.md'));
  });

  it('does not inject or consume directories on a rejected read', async () => {
    const directory = join(workspace, 'rejected-read');
    await instruction(directory, 'AGENTS.md', 'rejected read rules');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
    await file(join(directory, 'ok.ts'));
    const read = new LocalReadTool(workspace);
    const session = context('nested-rejected-read');

    const rejected = await read.execute(session, { file_path: 'rejected-read/binary.bin' });
    expect(rejected.isError).toBe(true);
    expect(readHostToolReminders(rejected)).toEqual([]);

    const next = await read.execute(session, { file_path: 'rejected-read/ok.ts' });
    expect(reminderText(next)).toContain('rejected read rules');
  });

  it('does not inject or consume directories on a write-guard rejection', async () => {
    const directory = join(workspace, 'guard-dir');
    await instruction(directory, 'AGENTS.md', 'guard rules');
    await file(join(directory, 'existing.txt'), 'old\n');
    await file(join(directory, 'other.txt'), 'other\n');
    const write = new LocalWriteTool(workspace);
    const read = new LocalReadTool(workspace);
    const session = context('nested-guard-rejected');

    const rejected = await write.execute(session, {
      file_path: 'guard-dir/existing.txt',
      content: 'new\n',
    });
    expect(rejected.isError).toBe(true);
    expect(readHostToolReminders(rejected)).toEqual([]);

    const next = await read.execute(session, { file_path: 'guard-dir/other.txt' });
    expect(reminderText(next)).toContain('guard rules');
  });

  it('does not inject or consume directories on a failed edit', async () => {
    const directory = join(workspace, 'edit-fail');
    await instruction(directory, 'AGENTS.md', 'edit fail rules');
    await file(join(directory, 'file.ts'), 'original\n');
    await file(join(directory, 'other.ts'), 'other\n');
    const edit = new LocalEditTool(workspace);
    const read = new LocalReadTool(workspace);
    const session = context('nested-edit-fail');

    let failed: ToolResult | undefined;
    try {
      failed = await edit.execute(session, {
        file_path: 'edit-fail/file.ts',
        old_string: 'missing',
        new_string: 'replacement',
      });
    } catch {
      // Pi's edit tool may throw for an unmatched replacement; either way the
      // directory must not be consumed as delivered.
    }
    if (failed) {
      expect(failed.isError).toBe(true);
      expect(readHostToolReminders(failed)).toEqual([]);
    }

    const next = await read.execute(session, { file_path: 'edit-fail/other.ts' });
    expect(reminderText(next)).toContain('edit fail rules');
  });

  it('does not inject or consume directories when the signal is aborted', async () => {
    const directory = join(workspace, 'aborted');
    await instruction(directory, 'AGENTS.md', 'aborted rules');
    await file(join(directory, 'file.ts'));
    const read = new LocalReadTool(workspace);
    const session = context('nested-aborted');
    const controller = new AbortController();
    controller.abort();
    const base: ToolResult = {
      tool_name: 'read',
      text: 'ok',
      content: [{ type: 'text', text: 'ok' }],
    };

    const skipped = await appendNestedDirectoryInstructions(
      base,
      { sessionId: session.sessionId, workspaceRoot: workspace },
      join(directory, 'file.ts'),
      controller.signal,
    );
    expect(skipped).toBe(base);
    expect(readHostToolReminders(skipped)).toEqual([]);

    const next = await read.execute(session, { file_path: 'aborted/file.ts' });
    expect(reminderText(next)).toContain('aborted rules');
  });

  it.skipIf(process.platform === 'win32')(
    'refuses in-workspace instruction symlinks to read-denied and blocked files',
    async () => {
      await writeFile(join(workspace, '.env'), 'SECRET_TOKEN=super-secret\n');
      await mkdir(join(workspace, 'linked-secret'), { recursive: true });
      await symlink(join(workspace, '.env'), join(workspace, 'linked-secret', 'AGENTS.md'));
      await file(join(workspace, 'linked-secret', 'file.ts'));

      await file(join(workspace, 'blocked-target.bin'), 'extension leak');
      await mkdir(join(workspace, 'linked-extension'), { recursive: true });
      await symlink(
        join(workspace, 'blocked-target.bin'),
        join(workspace, 'linked-extension', 'AGENTS.md'),
      );
      await file(join(workspace, 'linked-extension', 'file.ts'));

      const read = new LocalReadTool(workspace);
      const secret = await read.execute(context('nested-symlink-secret'), {
        file_path: 'linked-secret/file.ts',
      });
      expect(readHostToolReminders(secret)).toEqual([]);
      expect(secret.text).not.toContain('super-secret');

      const extension = await read.execute(context('nested-symlink-extension'), {
        file_path: 'linked-extension/file.ts',
      });
      expect(readHostToolReminders(extension)).toEqual([]);
      expect(extension.text).not.toContain('extension leak');
    },
  );

  it('shares idempotent host tag escaping without double escaping', () => {
    const text = 'keep <system-reminder>, </system-reminder> and < /system-reminder >';
    const once = escapeQuotedTags(text, ['system-reminder']);
    expect(once).toBe(
      'keep <\\system-reminder>, <\\/system-reminder> and <\\ /system-reminder >',
    );
    expect(escapeQuotedTags(once, ['system-reminder'])).toBe(once);
  });

  it('keeps empty-file and directory-instruction host reminders on the same result', async () => {
    await instruction(join(workspace, 'empty-dir'), 'AGENTS.md', 'empty directory rules');
    const target = join(workspace, 'empty-dir', 'empty.txt');
    await file(target, '');
    const read = new LocalReadTool(workspace);

    const result = await read.execute(context('nested-empty-file'), {
      file_path: 'empty-dir/empty.txt',
    });
    expect(readHostToolReminders(result)).toHaveLength(2);
    expect(reminderText(result)).toContain(
      'Warning: the file exists but the contents are empty.',
    );
    expect(reminderText(result)).toContain('empty directory rules');
    expect(result.text).not.toContain(REMINDER_OPEN);
    expect(result.content.every((block) => block.type !== 'text' || !block.text.includes(REMINDER_OPEN))).toBe(true);
  });

  it('keeps empty-notebook and directory-instruction host reminders on the same result', async () => {
    await instruction(join(workspace, 'notebook-dir'), 'AGENTS.md', 'notebook directory rules');
    const target = join(workspace, 'notebook-dir', 'empty.ipynb');
    await file(target, JSON.stringify({ cells: [] }));
    const read = new LocalReadTool(workspace);

    const result = await read.execute(context('nested-empty-notebook'), {
      file_path: 'notebook-dir/empty.ipynb',
    });
    expect(readHostToolReminders(result)).toHaveLength(2);
    expect(reminderText(result)).toContain(
      'Warning: the notebook exists but has no cells.',
    );
    expect(reminderText(result)).toContain('notebook directory rules');
    expect(result.text).not.toContain(REMINDER_OPEN);
  });
});
