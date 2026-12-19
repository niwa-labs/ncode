import { posix } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CoreReadTool,
  type CoreReadContext,
  type CoreToolFs,
  type CoreToolHost,
  type CoreToolStats,
} from '../core-tools/index.js';
import { suggestReadPaths } from './read-error-hints.js';

const MEM_ROOT = '/mem/ncode';
const READ_CTX: CoreReadContext = {
  sessionId: 'sess-read',
  turnId: 'turn-read',
};

function createReadMemoryHost(seed: {
  files?: Record<string, string>;
  dirs?: string[];
}): CoreToolHost {
  const files = new Map(
    Object.entries(seed.files ?? {}).map(([rel, text]) => [
      rel.startsWith('/') ? rel : posix.join(MEM_ROOT, rel),
      Buffer.from(text),
    ]),
  );
  const dirs = new Set<string>([MEM_ROOT, ...(seed.dirs ?? []).map((d) => posix.join(MEM_ROOT, d))]);
  for (const full of files.keys()) {
    for (let dir = posix.dirname(full); dir !== '/'; dir = posix.dirname(dir)) {
      dirs.add(dir);
    }
  }

  const enoent = (filePath: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`ENOENT: no such file or directory, '${filePath}'`), {
      code: 'ENOENT',
    });

  const stats = (size: number, kind: 'file' | 'dir'): CoreToolStats => ({
    size,
    mtimeMs: 0,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isFIFO: () => false,
    isSocket: () => false,
    isBlockDevice: () => false,
  });

  const fs: CoreToolFs = {
    access: async (filePath) => {
      if (!files.has(filePath) && !dirs.has(filePath)) throw enoent(filePath);
    },
    open: async (filePath) => {
      const data = files.get(filePath);
      if (!data) throw enoent(filePath);
      return {
        read: async (buffer, offset, length, position) => ({
          bytesRead: data.copy(buffer, offset, position, position + length),
        }),
        close: async () => undefined,
      };
    },
    readdir: async (dirPath) => {
      if (!dirs.has(dirPath)) throw enoent(dirPath);
      const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
      const names = new Set<string>();
      for (const full of [...files.keys(), ...dirs]) {
        if (!full.startsWith(prefix)) continue;
        const rest = full.slice(prefix.length);
        if (!rest) continue;
        const seg = rest.split('/')[0];
        if (seg) names.add(seg);
      }
      return [...names].sort();
    },
    readFile: async (filePath) => {
      const data = files.get(filePath);
      if (!data) throw enoent(filePath);
      return data;
    },
    realpath: async (filePath) => {
      if (!files.has(filePath) && !dirs.has(filePath)) throw enoent(filePath);
      return filePath;
    },
    stat: async (filePath) => {
      if (dirs.has(filePath)) return stats(0, 'dir');
      const data = files.get(filePath);
      if (!data) throw enoent(filePath);
      return stats(data.length, 'file');
    },
    writeFile: async () => undefined,
    mkdir: async () => undefined,
  };

  return {
    fs,
    runRg: async () => {
      throw new Error('rg unused');
    },
    homedir: () => '/mem/home',
  };
}

describe('read-error-hints', () => {
  it('prioritizes same-stem extension, case-insensitive exact, then Levenshtein <= 2, capped at 3', async () => {
    const host = createReadMemoryHost({
      files: {
        'src/foo.ts': 'export const a = 1;\n',
        'src/foo.tsx': 'export const b = 2;\n',
        'src/FOO.js': 'export const c = 3;\n',
        'src/fooo.js': 'export const d = 4;\n',
        'src/completely-unrelated.md': 'nope\n',
      },
    });

    const suggestions = await suggestReadPaths(
      'src/foo.js',
      posix.join(MEM_ROOT, 'src/foo.js'),
      MEM_ROOT,
      host.fs,
    );
    expect(suggestions).toEqual(['src/foo.ts', 'src/foo.tsx', 'src/FOO.js']);
  });

  it('skips Levenshtein fuzzy matching for basenames shorter than 4 chars', async () => {
    const host = createReadMemoryHost({
      files: {
        'src/bar.ts': '1',
        'src/baz.ts': '2',
      },
    });

    const suggestions = await suggestReadPaths(
      'src/ab',
      posix.join(MEM_ROOT, 'src/ab'),
      MEM_ROOT,
      host.fs,
    );
    expect(suggestions).toEqual([]);
  });

  it('skips directory scanning when parent directory has more than 500 entries', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 501; i += 1) {
      files[`big/file-${i}.ts`] = '';
    }
    files['big/target.ts'] = '';
    const host = createReadMemoryHost({ files });

    const suggestions = await suggestReadPaths(
      'big/target.js',
      posix.join(MEM_ROOT, 'big/target.js'),
      MEM_ROOT,
      host.fs,
    );
    expect(suggestions).toEqual([]);
  });

  it('suggests stripping a redundant leading cwd basename segment', async () => {
    const host = createReadMemoryHost({
      files: {
        'packages/tui/index.ts': 'export {};\n',
      },
    });

    const suggestions = await suggestReadPaths(
      'ncode/packages/tui/index.ts',
      posix.join(MEM_ROOT, 'ncode/packages/tui/index.ts'),
      MEM_ROOT,
      host.fs,
    );
    expect(suggestions).toEqual(['packages/tui/index.ts']);
  });
});

describe('CoreReadTool error hygiene', () => {
  it('returns a clear error for directories without listing entries', async () => {
    const host = createReadMemoryHost({
      files: {
        'src/secret-entry.ts': 'export {};\n',
      },
      dirs: ['src'],
    });
    const tool = new CoreReadTool(MEM_ROOT, host);

    const res = await tool.execute(READ_CTX, { file_path: 'src' });
    expect(res.isError).toBe(true);
    expect(res.text).toBe(
      'Path is a directory, not a file: src. Use glob or bash (ls) to inspect directory entries.',
    );
    expect(res.text).not.toContain('secret-entry.ts');
  });

  it('appends Did you mean suggestions on ENOENT without auto-reading', async () => {
    const host = createReadMemoryHost({
      files: {
        'src/index.ts': 'export const ok = true;\n',
      },
    });
    const tool = new CoreReadTool(MEM_ROOT, host);

    await expect(tool.execute(READ_CTX, { file_path: 'src/index.js' })).rejects.toThrow(
      /Did you mean: src\/index\.ts\?/,
    );
  });

  it('leaves ENOENT error clean when no close match exists', async () => {
    const host = createReadMemoryHost({
      files: {
        'src/alpha.ts': 'export const ok = true;\n',
      },
    });
    const tool = new CoreReadTool(MEM_ROOT, host);

    let message = '';
    try {
      await tool.execute(READ_CTX, { file_path: 'src/zzzzzzzz.py' });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/ENOENT/);
    expect(message).not.toContain('Did you mean');
  });

  it('preserves existing past-EOF error behavior', async () => {
    const host = createReadMemoryHost({
      files: {
        'notes.txt': 'one\ntwo\n',
      },
    });
    const tool = new CoreReadTool(MEM_ROOT, host);

    await expect(tool.execute(READ_CTX, { file_path: 'notes.txt', offset: 10 })).rejects.toThrow(
      /Offset 10 is beyond end of file/,
    );
  });
});
