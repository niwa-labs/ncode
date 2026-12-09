import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { LocalGlobTool, withPrivateRuntimeRoots } from '../../src/desktop/local-glob.js';
import { LocalGrepTool } from '../../src/desktop/local-grep.js';
import {
  buildPrivateRuntimeExcludeArgs,
  escapeRipgrepGlob,
  resolvePrivateRuntimeRoots,
} from '../../src/desktop/private-runtime-excludes.js';

const testCtx = {
  sessionId: 'sess-private-excludes',
  turnId: 'turn-private-excludes',
  agentName: 'mavis',
};

describe('private-runtime-excludes', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('escapes ripgrep glob metacharacters and emits --glob or --iglob pairs', () => {
    expect(escapeRipgrepGlob('dir[1]/a*b?{c}')).toBe('dir\\[1\\]/a\\*b\\?\\{c\\}');

    const fakeHome = makeTempDir('ncode-rg-excl-');
    const ncodeDir = path.join(fakeHome, '.ncode');
    const minimaxDir = path.join(fakeHome, '.minimax');
    fs.mkdirSync(ncodeDir, { recursive: true });
    fs.mkdirSync(minimaxDir, { recursive: true });

    const sensitiveArgs = buildPrivateRuntimeExcludeArgs(fakeHome, [ncodeDir, minimaxDir], {
      caseInsensitive: false,
      homeDir: fakeHome,
    });
    expect(sensitiveArgs).toEqual([
      '--glob',
      '!/.ncode',
      '--glob',
      '!/.ncode/**',
      '--glob',
      '!/.minimax',
      '--glob',
      '!/.minimax/**',
    ]);

    const insensitiveArgs = buildPrivateRuntimeExcludeArgs(fakeHome, [ncodeDir, minimaxDir], {
      caseInsensitive: true,
      homeDir: fakeHome,
    });
    expect(insensitiveArgs).toEqual([
      '--iglob',
      '!/.ncode',
      '--iglob',
      '!/.ncode/**',
      '--iglob',
      '!/.minimax',
      '--iglob',
      '!/.minimax/**',
    ]);
  });

  it('always includes ~/.minimax alongside explicit dataDir roots and handles non-existent roots', () => {
    const fakeHome = makeTempDir('ncode-roots-');
    const customDataDir = path.join(fakeHome, '.ncode-work');
    const resolved = resolvePrivateRuntimeRoots([customDataDir], fakeHome);
    expect(resolved).toContain(path.resolve(customDataDir));
    expect(resolved).toContain(path.resolve(fakeHome, '.minimax'));

    const missingRoot = path.join(fakeHome, '.does-not-exist');
    expect(() =>
      buildPrivateRuntimeExcludeArgs(fakeHome, [customDataDir, missingRoot], {
        caseInsensitive: false,
        homeDir: fakeHome,
      }),
    ).not.toThrow();
  });

  it('omits a private root when searchDir is already at or inside that root', () => {
    const fakeHome = makeTempDir('ncode-inside-');
    const ncodeDir = path.join(fakeHome, '.ncode');
    const skillsDir = path.join(ncodeDir, 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });

    const args = buildPrivateRuntimeExcludeArgs(skillsDir, [ncodeDir], {
      caseInsensitive: false,
      homeDir: fakeHome,
    });
    expect(args).toEqual([]);
  });

  it('excludes files inside fake $HOME/.ncode, $HOME/.minimax, and symlinks in grep and glob while allowing explicit inside-root searches', async () => {
    const fakeHome = makeTempDir('ncode-fake-home-');
    const ncodeDir = path.join(fakeHome, '.ncode');
    const minimaxDir = path.join(fakeHome, '.minimax');
    const projectDir = path.join(fakeHome, 'project');
    const skillsDir = path.join(ncodeDir, 'skills', 'demo');

    fs.mkdirSync(path.join(ncodeDir, 'auth'), { recursive: true });
    fs.mkdirSync(path.join(minimaxDir, 'auth'), { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });

    const needle = 'UNIQUE_RUNTIME_EXCLUDE_SENTINEL_42';
    fs.writeFileSync(path.join(projectDir, 'visible.txt'), `${needle} visible\n`);
    fs.writeFileSync(path.join(ncodeDir, 'auth', 'ncode-secret.txt'), `${needle} ncode-secret\n`);
    fs.writeFileSync(
      path.join(minimaxDir, 'auth', 'minimax-secret.txt'),
      `${needle} minimax-secret\n`,
    );
    fs.writeFileSync(path.join(skillsDir, 'SKILL.md'), `${needle} skill-doc\n`);
    fs.symlinkSync(minimaxDir, path.join(fakeHome, 'minimax-alias'), 'dir');

    const privateRuntimeRoots = [
      ncodeDir,
      minimaxDir,
      path.join(fakeHome, '.nonexistent-profile'),
    ];

    const grepTool = new LocalGrepTool(fakeHome, { privateRuntimeRoots });
    const globTool = new LocalGlobTool(fakeHome, { privateRuntimeRoots });

    const grepHome = await grepTool.execute(testCtx, {
      pattern: needle,
      path: fakeHome,
      output_mode: 'files_with_matches',
    });
    expect(grepHome.text).toContain('project/visible.txt');
    expect(grepHome.text).not.toContain('ncode-secret.txt');
    expect(grepHome.text).not.toContain('minimax-secret.txt');
    expect(grepHome.text).not.toContain('minimax-alias');
    expect(grepHome.text).not.toContain('SKILL.md');

    const globHome = await globTool.execute(testCtx, {
      pattern: '**/*.txt',
      path: fakeHome,
    });
    expect(globHome.text).toContain('project/visible.txt');
    expect(globHome.text).not.toContain('ncode-secret.txt');
    expect(globHome.text).not.toContain('minimax-secret.txt');
    expect(globHome.text).not.toContain('minimax-alias');

    // Explicit search rooted directly inside $HOME/.ncode/skills MUST still find files there.
    const grepInside = await grepTool.execute(testCtx, {
      pattern: needle,
      path: path.join(ncodeDir, 'skills'),
      output_mode: 'files_with_matches',
    });
    expect(grepInside.text).toContain('SKILL.md');

    const globInside = await globTool.execute(testCtx, {
      pattern: '**/*.md',
      path: path.join(ncodeDir, 'skills'),
    });
    expect(globInside.text).toContain('SKILL.md');

    // Case-variant root path still excluded on case-insensitive FS (macOS/Windows).
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const upperRootGrep = new LocalGrepTool(fakeHome, {
        privateRuntimeRoots: [path.join(fakeHome, '.NCODE'), path.join(fakeHome, '.MINIMAX')],
      });
      const res = await upperRootGrep.execute(testCtx, {
        pattern: needle,
        path: fakeHome,
        output_mode: 'files_with_matches',
      });
      expect(res.text).toContain('project/visible.txt');
      expect(res.text).not.toContain('ncode-secret.txt');
      expect(res.text).not.toContain('minimax-secret.txt');
    }

    // Host wrapper `withPrivateRuntimeRoots` threads roots via context symbol cleanly.
    const bareGrep = new LocalGrepTool(fakeHome);
    const wrappedTool = withPrivateRuntimeRoots(
      {
        def: { name: 'grep' } as never,
        impl: bareGrep as never,
      },
      [ncodeDir, minimaxDir],
    );
    const wrappedResult = await wrappedTool.impl.execute(testCtx, {
      pattern: needle,
      path: fakeHome,
      output_mode: 'files_with_matches',
    });
    expect(wrappedResult.text).toContain('project/visible.txt');
    expect(wrappedResult.text).not.toContain('ncode-secret.txt');
    expect(wrappedResult.text).not.toContain('minimax-secret.txt');
  });
});
