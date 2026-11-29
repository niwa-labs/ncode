import { describe, expect, it, afterEach } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  buildPtcScriptRoots,
  buildPtcScriptSource,
  createPtcScriptSaveSupport,
  createSaveRunCodeScriptTool,
  expandRunCodeScriptArguments,
  extractPtcScriptImports,
  findRefusedPtcScriptImport,
  formatLocalTaskParentReport,
  listPtcScripts,
  PTC_SCRIPT_SAVE_EXISTS,
  PTC_SCRIPT_SAVE_FAILED,
  readPtcScriptDescription,
  renderPtcScriptCatalog,
  resolveImportablePtcScriptRoots,
  RUN_CODE_DESCRIPTION_DEFAULTS,
  withDefaultRunCodeDescription,
} from '../../src/desktop/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('PTC script roots & symlink guards', () => {
  it('resolves project, user, and skill roots and omits project when default workspace or .minimax === dataDir', () => {
    const base = makeTempDir('ptc-roots-');
    const workspace = path.join(base, 'workspace');
    const dataDir = path.join(base, 'data');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const normal = buildPtcScriptRoots({
      workspaceDir: workspace,
      dataDir,
      homeDir: base,
      skillRoots: [path.join(dataDir, 'skills')],
    });
    expect(normal.project).toBe(path.join(workspace, '.minimax', 'ptc'));
    expect(normal.user).toBe(path.join(dataDir, 'ptc'));
    expect(normal.skills).toEqual([path.join(dataDir, 'skills')]);

    const defaultWs = buildPtcScriptRoots({
      workspaceDir: workspace,
      dataDir,
      homeDir: base,
      isDefaultWorkspace: true,
    });
    expect(defaultWs.project).toBeUndefined();

    const sameDataDir = buildPtcScriptRoots({
      workspaceDir: workspace,
      dataDir: path.join(workspace, '.minimax'),
      homeDir: base,
    });
    expect(sameDataDir.project).toBeUndefined();
  });

  it('drops project root from importable roots when .minimax is a symlink', () => {
    const base = makeTempDir('ptc-symlink-root-');
    const workspace = path.join(base, 'workspace');
    const outside = path.join(base, 'outside');
    const dataDir = path.join(base, 'data');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    symlinkSync(outside, path.join(workspace, '.minimax'));

    const importable = resolveImportablePtcScriptRoots({
      workspaceDir: workspace,
      dataDir,
      homeDir: base,
    });
    expect(importable.project).toBeUndefined();
    expect(importable.user).toBe(path.join(dataDir, 'ptc'));
  });
});

describe('PTC script import guard & header formatting', () => {
  it('extracts static and dynamic imports while ignoring comments and strings', () => {
    const src = `
      // import fs from 'fs';
      /* import path from "node:path"; */
      const literal = "import lodash from 'lodash'";
      import { helper } from './helper.mjs';
      export { run } from './sub/run.js';
      const dyn = await import('../other.mjs');
      obj.import('not-an-import');
    `;
    expect(extractPtcScriptImports(src)).toEqual(['./helper.mjs', './sub/run.js', '../other.mjs']);
    expect(findRefusedPtcScriptImport(src)).toBeUndefined();
  });

  it('refuses bare modules, URL schemes, and UNC paths', () => {
    expect(findRefusedPtcScriptImport(`import fs from 'node:fs';`)).toContain(
      'Saved scripts run inside run_code, not Node.js, so they cannot import node:fs.',
    );
    expect(findRefusedPtcScriptImport(`import _ from 'lodash';`)).toContain(
      'cannot import lodash.',
    );
    expect(
      findRefusedPtcScriptImport(`const m = await import(${JSON.stringify('\\\\server\\share\\a.mjs')});`),
    ).toContain('cannot import \\\\server\\share\\a.mjs.');
    expect(findRefusedPtcScriptImport(`const m = await import('file:///etc/passwd');`)).toContain(
      'cannot import file:///etc/passwd.',
    );
  });

  it('prepends or replaces // @description header cleanly', () => {
    const prepended = buildPtcScriptSource('export default async function () {}', 'Count   lines\nin repo');
    expect(prepended).toBe('// @description Count lines in repo\nexport default async function () {}');
    expect(readPtcScriptDescription(prepended)).toBe('Count lines in repo');

    const replaced = buildPtcScriptSource(prepended, 'Updated summary');
    expect(replaced).toBe('// @description Updated summary\nexport default async function () {}');
  });
});

describe('save_run_code_script tool', () => {
  it('saves, blocks overwrite without flag, allows overwrite with flag, and refuses symlinks and bare imports', async () => {
    const base = makeTempDir('ptc-save-');
    const workspace = path.join(base, 'workspace');
    const dataDir = path.join(base, 'data');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const support = createPtcScriptSaveSupport({ workspaceDir: workspace, dataDir, homeDir: base });
    const tool = createSaveRunCodeScriptTool(support);
    const ctx = { sessionId: 's1', turnId: 't1' };

    const first = await tool.impl.execute(ctx, {
      name: 'stats',
      scope: 'project',
      description: 'Collect session stats',
      content: 'export default async function (args) { return args; }\n',
    });
    expect(first.isError).toBeUndefined();
    const savedPath = path.join(workspace, '.minimax', 'ptc', 'stats.mjs');
    expect(first.text).toBe(`Saved to ${savedPath}. Run it with run_code({ path, args, description }).`);
    expect(first.structuredContent).toMatchObject({
      path: savedPath,
      scope: 'project',
      overwritten: false,
    });
    expect(readFileSync(savedPath, 'utf8')).toContain('// @description Collect session stats');

    const existsErr = await tool.impl.execute(ctx, {
      name: 'stats',
      scope: 'project',
      content: 'export default async function () { return 2; }\n',
    });
    expect(existsErr.isError).toBe(true);
    expect(existsErr.details).toEqual({ code: PTC_SCRIPT_SAVE_EXISTS });

    const overwritten = await tool.impl.execute(ctx, {
      name: 'stats',
      scope: 'project',
      description: 'Updated stats',
      content: 'export default async function () { return 2; }\n',
      overwrite: true,
    });
    expect(overwritten.isError).toBeUndefined();
    expect(overwritten.structuredContent).toMatchObject({ overwritten: true });
    expect(readFileSync(savedPath, 'utf8')).toContain('// @description Updated stats');

    const badImport = await tool.impl.execute(ctx, {
      name: 'bad',
      scope: 'project',
      content: `import fs from 'node:fs'; export default () => fs;`,
    });
    expect(badImport.isError).toBe(true);
    expect(badImport.details).toEqual({ code: PTC_SCRIPT_SAVE_FAILED });
    expect(badImport.text).toContain('cannot import node:fs');

    // Symlink refusal
    const outside = path.join(base, 'outside.mjs');
    writeFileSync(outside, 'export default () => 0;');
    symlinkSync(outside, path.join(workspace, '.minimax', 'ptc', 'linked.mjs'));
    const symlinkErr = await tool.impl.execute(ctx, {
      name: 'linked',
      scope: 'project',
      content: 'export default () => 1;',
      overwrite: true,
    });
    expect(symlinkErr.isError).toBe(true);
    expect(symlinkErr.text).toContain('refuses to write through the symlink');
  });
});

describe('PTC script catalog listing & rendering', () => {
  it('sorts newest first, caps at 30 with overflow line, and ignores symlinks', () => {
    const base = makeTempDir('ptc-catalog-');
    const workspace = path.join(base, 'workspace');
    const dataDir = path.join(base, 'data');
    const projectPtc = path.join(workspace, '.minimax', 'ptc');
    const userPtc = path.join(dataDir, 'ptc');
    mkdirSync(projectPtc, { recursive: true });
    mkdirSync(userPtc, { recursive: true });

    for (let i = 0; i < 32; i += 1) {
      const file = path.join(projectPtc, `s-${String(i).padStart(2, '0')}.mjs`);
      writeFileSync(file, `// @description Script number ${i}\nexport default () => ${i};\n`);
      const t = new Date(1_700_000_000_000 + i * 1_000);
      utimesSync(file, t, t);
    }
    // User script newest of all
    const userScript = path.join(userPtc, 'user-top.mjs');
    writeFileSync(userScript, '// @description Shared user script\nexport default () => 1;\n');
    const newest = new Date(1_700_001_000_000);
    utimesSync(userScript, newest, newest);

    // Symlink should be ignored
    symlinkSync(userScript, path.join(projectPtc, 'sym.mjs'));

    const roots = buildPtcScriptRoots({ workspaceDir: workspace, dataDir, homeDir: base });
    const listed = listPtcScripts(roots);
    expect(listed.entries).toHaveLength(30);
    expect(listed.hidden).toBe(3);
    expect(listed.entries[0]?.displayPath).toBe('~/data/ptc/user-top.mjs');
    expect(listed.entries[0]?.description).toBe('Shared user script');
    expect(listed.entries[1]?.displayPath).toBe('.minimax/ptc/s-31.mjs');
    expect(listed.entries.some((e) => e.displayPath.includes('sym.mjs'))).toBe(false);

    const rendered = renderPtcScriptCatalog(listed)!;
    expect(rendered).toContain('<system-reminder>');
    expect(rendered).toContain('<run-code-scripts>');
    expect(rendered).toContain('- ~/data/ptc/user-top.mjs: Shared user script');
    expect(rendered).toContain(
      '3 more are not listed. To see them, grep "@description" in these directories.',
    );
  });
});

describe('run_code argument expansion & subagent report block', () => {
  it('expands { path, args } and rejects invalid combinations', () => {
    const expanded = expandRunCodeScriptArguments({
      path: '.minimax/ptc/stats.mjs',
      args: { limit: 5 },
      description: 'Run stats',
    }) as { code: string; description: string };
    expect(expanded.code).toContain('const __m = await import(".minimax/ptc/stats.mjs");');
    expect(expanded.code).toContain('return await __m.default(JSON.parse("{\\"limit\\":5}"));');
    expect(expanded.description).toBe('Run stats');

    expect(() =>
      expandRunCodeScriptArguments({ code: 'return 1;', path: '.minimax/ptc/a.mjs' }),
    ).toThrow('run_code takes either code or path, not both.');
    expect(() => expandRunCodeScriptArguments({ path: 123 })).toThrow(
      'run_code path must be a non-empty string.',
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() =>
      expandRunCodeScriptArguments({ path: '.minimax/ptc/a.mjs', args: circular }),
    ).toThrow('run_code args must be JSON-serializable.');

    expect(withDefaultRunCodeDescription({ code: 'return 1;' })).toEqual({
      code: 'return 1;',
      description: RUN_CODE_DESCRIPTION_DEFAULTS.missing,
    });
    expect(withDefaultRunCodeDescription({ code: 'return 1;', description: '   ' })).toEqual({
      code: 'return 1;',
      description: RUN_CODE_DESCRIPTION_DEFAULTS.blank,
    });
    expect(withDefaultRunCodeDescription({ code: 'return 1;', description: 42 })).toEqual({
      code: 'return 1;',
      description: RUN_CODE_DESCRIPTION_DEFAULTS.non_string,
    });
  });

  it('includes <saved-run-code-scripts> in subagent parent report when scripts were saved', () => {
    const report = formatLocalTaskParentReport({
      status: 'succeeded',
      requestedAgentName: 'worker',
      finalText: 'done',
      savedPtcScripts: [
        {
          path: '.minimax/ptc/report.mjs',
          scope: 'project',
          overwritten: false,
          description: 'Build report',
        },
      ],
    });
    expect(report).toContain('<saved-run-code-scripts>');
    expect(report).toContain('- .minimax/ptc/report.mjs (project, created): Build report');
  });
});
