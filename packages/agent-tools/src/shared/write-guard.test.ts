import { mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalEditTool, LocalReadTool, LocalWriteTool } from '../desktop/local-pi-tools.js';
import {
  FileReadRegistry,
  WRITE_GUARD_MAX_FILES_PER_SESSION,
  WRITE_GUARD_MAX_SESSIONS,
  WriteGuardRejectedError,
} from './write-guard.js';

const context = (sessionId: string) => ({ sessionId, turnId: 'turn-1' });

describe('write guard through the local tools', () => {
  let directory: string;
  let registry: FileReadRegistry;
  let read: LocalReadTool;
  let write: LocalWriteTool;
  let edit: LocalEditTool;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'write-guard-'));
    registry = new FileReadRegistry();
    read = new LocalReadTool(directory, registry);
    write = new LocalWriteTool(directory, registry);
    edit = new LocalEditTool(directory, registry);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const doWrite = (sessionId: string, path: string, content: string) =>
    write.execute(context(sessionId), { path, content });
  const doRead = (sessionId: string, path: string, extra: object = {}) =>
    read.execute(context(sessionId), { path, ...extra });

  it('refuses to overwrite a file the session has not read', async () => {
    const file = join(directory, 'a.txt');
    await writeFile(file, 'original\n');

    const result = await doWrite('s1', 'a.txt', 'replacement\n');

    expect(result.isError).toBe(true);
    expect(result.details).toEqual({
      status: 'write_guard_rejected',
      error_code: 'WRITE_NOT_READ',
      path: 'a.txt',
    });
    expect(result.text).toContain(
      'Refusing to overwrite a.txt: this session has not read the file. Nothing was written.',
    );
    expect(result.text).toContain('<system-reminder>Read the file with the read tool first');
    expect(await readFile(file, 'utf8')).toBe('original\n');
  });

  it('allows the overwrite after a read, and again after its own write', async () => {
    const file = join(directory, 'a.txt');
    await writeFile(file, 'original\n');
    await doRead('s1', 'a.txt');

    const first = await doWrite('s1', 'a.txt', 'one\n');
    const second = await doWrite('s1', 'a.txt', 'two\n');

    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    expect(first.text).toContain('(overwrote existing file)');
    expect(await readFile(file, 'utf8')).toBe('two\n');
  });

  it('counts a partial read', async () => {
    const file = join(directory, 'long.txt');
    await writeFile(file, Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n'));
    await doRead('s1', 'long.txt', { offset: 10, limit: 5 });

    const result = await doWrite('s1', 'long.txt', 'short\n');

    expect(result.isError).toBeUndefined();
    expect(await readFile(file, 'utf8')).toBe('short\n');
  });

  it('refuses when the file changed after the read', async () => {
    const file = join(directory, 'a.txt');
    await writeFile(file, 'original\n');
    await doRead('s1', 'a.txt');
    await writeFile(file, 'changed by someone else\n');
    const later = new Date(Date.now() + 5000);
    await utimes(file, later, later);

    const result = await doWrite('s1', 'a.txt', 'replacement\n');

    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ error_code: 'WRITE_STALE_READ' });
    expect(result.text).toContain('the file changed after this session last read it');
    expect(await readFile(file, 'utf8')).toBe('changed by someone else\n');
  });

  it('does not accept a read made by another session', async () => {
    await writeFile(join(directory, 'a.txt'), 'original\n');
    await doRead('s1', 'a.txt');

    const result = await doWrite('s2', 'a.txt', 'replacement\n');

    expect(result.details).toMatchObject({ error_code: 'WRITE_NOT_READ' });
  });

  it('finds the read through a symlink', async () => {
    await writeFile(join(directory, 'real.txt'), 'original\n');
    await symlink(join(directory, 'real.txt'), join(directory, 'link.txt'));
    await doRead('s1', 'link.txt');

    const result = await doWrite('s1', 'real.txt', 'replacement\n');

    expect(result.isError).toBeUndefined();
  });

  it('does not record a failed read', async () => {
    await writeFile(join(directory, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 0, 0]));
    const failed = await doRead('s1', 'blob.bin');
    expect(failed.isError).toBe(true);

    const result = await doWrite('s1', 'blob.bin', 'text\n');

    expect(result.details).toMatchObject({ error_code: 'WRITE_NOT_READ' });
  });

  it('creates new files without a read, and can overwrite them afterwards', async () => {
    const created = await doWrite('s1', 'new.txt', 'first\n');
    const overwritten = await doWrite('s1', 'new.txt', 'second\n');

    expect(created.isError).toBeUndefined();
    expect(created.details).toMatchObject({ created: true });
    expect(overwritten.isError).toBeUndefined();
    expect(await readFile(join(directory, 'new.txt'), 'utf8')).toBe('second\n');
  });

  it('does not require a read for edit, and keeps a current read current', async () => {
    const file = join(directory, 'a.txt');
    await writeFile(file, 'alpha\nbeta\n');
    const unread = await edit.execute(context('s1'), {
      file_path: 'a.txt',
      old_string: 'alpha',
      new_string: 'ALPHA',
    });
    expect(unread.isError).toBeUndefined();
    // The edit alone is not a read: a write is still refused.
    expect((await doWrite('s1', 'a.txt', 'x\n')).details).toMatchObject({
      error_code: 'WRITE_NOT_READ',
    });

    await doRead('s1', 'a.txt');
    await edit.execute(context('s1'), {
      file_path: 'a.txt',
      old_string: 'beta',
      new_string: 'BETA',
    });
    const result = await doWrite('s1', 'a.txt', 'rewritten\n');

    expect(result.isError).toBeUndefined();
  });

  it('does not let an edit hide an outside change from a stale read', async () => {
    const file = join(directory, 'a.txt');
    await writeFile(file, 'alpha\nbeta\n');
    await doRead('s1', 'a.txt');
    await writeFile(file, 'alpha\nbeta\ngamma\n');
    const later = new Date(Date.now() + 5000);
    await utimes(file, later, later);
    await edit.execute(context('s1'), {
      file_path: 'a.txt',
      old_string: 'beta',
      new_string: 'BETA',
    });

    const result = await doWrite('s1', 'a.txt', 'rewritten\n');

    expect(result.details).toMatchObject({ error_code: 'WRITE_STALE_READ' });
  });
});

describe('write guard and the file mutation queue', () => {
  class GatedRegistry extends FileReadRegistry {
    gate: Promise<void> | undefined;
    entered: (() => void) | undefined;

    override async assertWritable(sessionId: string, path: string) {
      if (sessionId === 'other' && this.gate) {
        this.entered?.();
        await this.gate;
      }
      return super.assertWritable(sessionId, path);
    }
  }

  it('judges an edit against the file as the queue hands it over, not as it was when the edit was submitted', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'write-guard-queue-'));
    try {
      const registry = new GatedRegistry();
      const read = new LocalReadTool(directory, registry);
      const write = new LocalWriteTool(directory, registry);
      const edit = new LocalEditTool(directory, registry);
      const file = join(directory, 'a.txt');
      await writeFile(file, 'alpha\nbeta\n');
      await read.execute(context('mine'), { path: 'a.txt' });
      await read.execute(context('other'), { path: 'a.txt' });

      // The other session's write takes the file's queue slot and holds it.
      let release!: () => void;
      registry.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const held = new Promise<void>((resolve) => {
        registry.entered = resolve;
      });
      const otherWrite = write.execute(context('other'), {
        path: 'a.txt',
        content: 'alpha\nbeta\nadded by the other session\n',
      });
      await held;
      // My edit is submitted while the file still looks unchanged to me.
      const myEdit = edit.execute(context('mine'), {
        file_path: 'a.txt',
        old_string: 'alpha',
        new_string: 'ALPHA',
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      await otherWrite;
      expect((await myEdit).isError).toBeUndefined();
      expect(await readFile(file, 'utf8')).toBe('ALPHA\nbeta\nadded by the other session\n');

      // The edit must not have absorbed the other session's change.
      const result = await write.execute(context('mine'), { path: 'a.txt', content: 'mine\n' });

      expect(result.details).toMatchObject({ error_code: 'WRITE_STALE_READ' });
      expect(await readFile(file, 'utf8')).toBe('ALPHA\nbeta\nadded by the other session\n');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('FileReadRegistry limits', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'write-guard-limits-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const readable = async (name: string): Promise<string> => {
    const path = join(directory, name);
    await writeFile(path, name);
    return path;
  };

  it('forgets the least recently used file of a session beyond its cap', async () => {
    const registry = new FileReadRegistry();
    const first = await readable('first');
    await registry.record('s', first);
    // Fill the session with other entries without creating thousands of files.
    const other = await readable('other');
    for (let i = 0; i < WRITE_GUARD_MAX_FILES_PER_SESSION; i += 1) {
      registry.remember('s', {
        key: `${other}#${i}`,
        version: { mtimeMs: i, size: 1, ino: i, ctimeMs: i },
      });
    }

    await expect(registry.assertWritable('s', first)).rejects.toBeInstanceOf(
      WriteGuardRejectedError,
    );
  });

  it('keeps a file that was used again while the session filled up', async () => {
    const registry = new FileReadRegistry();
    const first = await readable('first');
    await registry.record('s', first);
    const other = await readable('other');
    for (let i = 0; i < WRITE_GUARD_MAX_FILES_PER_SESSION - 1; i += 1) {
      registry.remember('s', {
        key: `${other}#${i}`,
        version: { mtimeMs: i, size: 1, ino: i, ctimeMs: i },
      });
    }
    await expect(registry.assertWritable('s', first)).resolves.toBe('allowed');
    registry.remember('s', {
      key: `${other}#last`,
      version: { mtimeMs: 1, size: 1, ino: 1, ctimeMs: 1 },
    });

    await expect(registry.assertWritable('s', first)).resolves.toBe('allowed');
  });

  it('forgets the least recently used session beyond its cap', async () => {
    const registry = new FileReadRegistry();
    const file = await readable('shared');
    for (let i = 0; i <= WRITE_GUARD_MAX_SESSIONS; i += 1) {
      await registry.record(`session-${i}`, file);
    }

    await expect(registry.assertWritable('session-0', file)).rejects.toMatchObject({
      code: 'WRITE_NOT_READ',
    });
    await expect(
      registry.assertWritable(`session-${WRITE_GUARD_MAX_SESSIONS}`, file),
    ).resolves.toBe('allowed');
  });
});
