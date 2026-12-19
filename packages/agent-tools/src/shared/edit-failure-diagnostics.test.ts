import { posix } from 'node:path';

import type { ToolExecutionContext } from '@mavis/agent-core/tools';
import { describe, expect, it } from 'vitest';

import {
  CoreEditTool,
  type CoreToolFs,
  type CoreToolHost,
  type CoreToolStats,
} from '../core-tools/index.js';
import {
  findAlreadyAppliedLine,
  findClosestHunk,
  findMatchStartLines,
} from './edit-failure-diagnostics.js';

const MEM_ROOT = '/mem/workspace';
const CORE_CTX = {
  sessionId: 'sess-diag',
  turnId: 'turn-diag',
} satisfies ToolExecutionContext;

function createMemoryHost(seed: Record<string, string>): {
  host: CoreToolHost;
  counts: { reads: number; writes: number };
} {
  const files = new Map(
    Object.entries(seed).map(([name, text]) => [posix.join(MEM_ROOT, name), Buffer.from(text)]),
  );
  const dirs = new Set<string>([MEM_ROOT]);
  for (const full of files.keys()) {
    for (let dir = posix.dirname(full); dir !== '/'; dir = posix.dirname(dir)) {
      dirs.add(dir);
    }
  }
  const counts = { reads: 0, writes: 0 };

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
    readFile: async (filePath) => {
      counts.reads += 1;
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
    writeFile: async (filePath, data) => {
      counts.writes += 1;
      files.set(filePath, Buffer.from(data));
    },
    mkdir: async (filePath) => {
      dirs.add(filePath);
    },
  };

  return {
    host: {
      fs,
      runRg: async () => {
        throw new Error('rg unused');
      },
      homedir: () => '/mem/home',
    },
    counts,
  };
}

describe('edit-failure-diagnostics helpers', () => {
  it('computes 1-based starting line numbers with BOM and CRLF normalization', () => {
    const content = '\ufeffalpha\r\ntarget()\r\nbeta\r\ntarget()\r\ngamma\r\ntarget()\r\n';
    expect(findMatchStartLines(content, 'target()')).toEqual([2, 4, 6]);
  });

  it('matches fuzzy-normalized duplicate occurrences (trailing whitespace / smart quotes)', () => {
    const content = 'const a = “hi”;  \nconst b = 1;\nconst a = "hi";\n';
    expect(findMatchStartLines(content, 'const a = "hi";')).toEqual([1, 3]);
  });

  it('detects already-applied new_string with its line number', () => {
    const content = 'line 1\nconst enabled = true;\nline 3\n';
    expect(findAlreadyAppliedLine(content, 'const enabled = false;', 'const enabled = true;')).toBe(
      2,
    );
    expect(findAlreadyAppliedLine(content, 'const enabled = true;', 'const enabled = true;')).toBe(
      undefined,
    );
    expect(findAlreadyAppliedLine(content, 'const enabled = false;', '   ')).toBe(undefined);
  });

  it('returns the closest multi-line hunk with line numbers capped at 12 lines and 120 chars', () => {
    const longBody = 'x'.repeat(160);
    const lines = [
      'header line',
      ...Array.from({ length: 14 }, (_, idx) => `  const item${idx} = "${longBody}";`),
      'footer line',
    ];
    const query = [
      '  const item0 = "' + longBody + '";',
      '  const item1 = "DIFFERENT";',
      ...Array.from({ length: 12 }, (_, idx) => `  const item${idx + 2} = "${longBody}";`),
    ].join('\n');

    const hunk = findClosestHunk(lines.join('\n'), query);
    expect(hunk).toBeDefined();
    expect(hunk!.startLine).toBe(2);
    expect(hunk!.lines.length).toBe(12);
    expect(hunk!.lines[0]).toMatch(/^L2: /);
    expect(hunk!.lines[0]!.length).toBeLessThanOrEqual('L2: '.length + 120);
  });

  it('finds a single-line typo match without returning unrelated noise', () => {
    const content = [
      'export function computeTotalPrice(items: Item[], taxRate: number) {',
      '  const subtotal = items.reduce((sum, item) => sum + item.price, 0);',
      '  return subtotal * (1 + taxRate);',
      '}',
    ].join('\n');

    const close = findClosestHunk(
      content,
      'export function calculateTotalPrice(items: Item[], taxRate: number) {',
    );
    expect(close).toBeDefined();
    expect(close!.lines.some((line) => line.includes('computeTotalPrice'))).toBe(true);

    const unrelated = findClosestHunk(
      content,
      'import subprocess\nsubprocess.run(["uname", "-a"])\n}',
    );
    expect(unrelated).toBeUndefined();
  });

  it('skips closest-hunk search for files over 500 KB or over 10,000 lines', () => {
    const bigBytes = 'a'.repeat(501 * 1024);
    expect(findClosestHunk(bigBytes, 'aaaaaa')).toBeUndefined();

    const manyLines = Array.from({ length: 10_005 }, (_, i) => `const line${i} = ${i};`).join('\n');
    expect(findClosestHunk(manyLines, 'const line5000 = 5001;')).toBeUndefined();
  });
});

describe('CoreEditTool failure diagnostics integration', () => {
  it('reports exact line numbers for non_unique matches without extra reads', async () => {
    const lines = Array.from({ length: 15 }, (_, i) => `row-${i}\nmark()`).join('\n');
    const { host, counts } = createMemoryHost({ 'multi.ts': lines });
    const tool = new CoreEditTool(MEM_ROOT, host);

    let message = '';
    try {
      await tool.execute(CORE_CTX, {
        file_path: 'multi.ts',
        old_string: 'mark()',
        new_string: 'updated()',
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toMatch(/^Found 15 occurrences of the text in multi\.ts at lines /);
    expect(message).toContain('2, 4, 6, 8, 10, 12, 14, 16, 18, 20, ... (+5 more)');
    expect(message).toContain('replace_all: true');
    expect(counts).toEqual({ reads: 1, writes: 0 });
  });

  it('notes when new_string is already present on no_match without extra reads', async () => {
    const { host, counts } = createMemoryHost({
      'app.ts': 'const mode = "fast";\nexport default mode;\n',
    });
    const tool = new CoreEditTool(MEM_ROOT, host);

    await expect(
      tool.execute(CORE_CTX, {
        file_path: 'app.ts',
        old_string: 'const mode = "slow";',
        new_string: 'const mode = "fast";',
      }),
    ).rejects.toThrow(
      /Note: new_string is already present in the file \(line 1\); this edit may already be applied\./,
    );
    expect(counts).toEqual({ reads: 1, writes: 0 });
  });

  it('appends the closest hunk on no_match when new_string is absent', async () => {
    const { host, counts } = createMemoryHost({
      'service.ts': [
        'export function startService() {',
        '  const retries = 3;',
        '  return connect(retries);',
        '}',
      ].join('\n'),
    });
    const tool = new CoreEditTool(MEM_ROOT, host);

    await expect(
      tool.execute(CORE_CTX, {
        file_path: 'service.ts',
        old_string: 'export function startService() {\n  const retries = 5;\n  return connect(retries);\n}',
        new_string: 'export function startService() {\n  const retries = 10;\n  return connect(retries);\n}',
      }),
    ).rejects.toThrow(/Closest match in file \(lines 1-4\):\nL1: export function startService\(\) \{/);
    expect(counts).toEqual({ reads: 1, writes: 0 });
  });
});
