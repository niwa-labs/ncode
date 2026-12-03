import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { toRuntimeTool } from '@mavis/agent-core/tools';

import {
  PTC_SCRIPT_CATALOG_MAX_ENTRIES,
  PTC_SCRIPT_SAVE_EXISTS_CODE,
  createPtcMavisTools,
  createPtcScriptHost,
  createSavePtcScriptTool,
  formatLocalTaskParentReport,
  LocalMavisTool,
  ptcScriptDescriptionFromFirstLine,
  readPtcMavisChildTarget,
  readPtcScriptCatalog,
  renderPtcScriptCatalog,
  resolvePtcScriptRoots,
  withDescriptionHeader,
  type LocalMavisAgentAdapter,
  type LocalMavisSessionAdapter,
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

    const normal = resolvePtcScriptRoots({
      workspaceDir: workspace,
      dataDir,
      homeDir: base,
      skillRoots: [{ rootPath: path.join(dataDir, 'skills') }],
    });
    expect(normal.project).toBe(path.join(workspace, '.minimax', 'ptc'));
    expect(normal.user).toBe(path.join(dataDir, 'ptc'));
    expect(normal.skills).toEqual([path.join(dataDir, 'skills')]);

    const defaultWs = resolvePtcScriptRoots({
      workspaceDir: workspace,
      dataDir,
      homeDir: base,
      isDefaultWorkspace: true,
    });
    expect(defaultWs.project).toBeUndefined();

    const sameDataDir = resolvePtcScriptRoots({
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

    const host = createPtcScriptHost({
      dataDir: () => dataDir,
      homeDir: () => base,
      skillRoots: () => [],
      refusedImport: () => undefined,
    });
    const importable = host.importable({ workspaceDir: workspace, agentName: 'mavis' });
    expect(importable.project).toBeUndefined();
    expect(importable.user).toBe(path.join(dataDir, 'ptc'));
  });
});

describe('PTC script header formatting', () => {
  it('prepends or replaces // @description header cleanly', () => {
    const prepended = withDescriptionHeader('export default async function () {}', 'Count   lines\nin repo');
    expect(prepended).toBe('// @description Count lines in repo\nexport default async function () {}');
    expect(ptcScriptDescriptionFromFirstLine(prepended)).toBe('Count lines in repo');

    const replaced = withDescriptionHeader(prepended, 'Updated summary');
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

    const host = createPtcScriptHost({
      dataDir: () => dataDir,
      homeDir: () => base,
      skillRoots: () => [],
      refusedImport: (content) => (content.includes("'node:fs'") ? 'node:fs' : undefined),
    });
    const roots = host.resolve({ workspaceDir: workspace, agentName: 'mavis' });
    const tool = createSavePtcScriptTool({
      ...(roots.project ? { project: { directory: roots.project, boundary: roots.workspaceDir } } : {}),
      user: { directory: roots.user, boundary: dataDir },
      assertNoSymlink: host.assertNoSymlink,
      refusedImport: host.refusedImport,
    });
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
    expect(first.details).toMatchObject({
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
    expect(existsErr.details).toEqual({ code: PTC_SCRIPT_SAVE_EXISTS_CODE });

    const overwritten = await tool.impl.execute(ctx, {
      name: 'stats',
      scope: 'project',
      description: 'Updated stats',
      content: 'export default async function () { return 2; }\n',
      overwrite: true,
    });
    expect(overwritten.isError).toBeUndefined();
    expect(overwritten.details).toMatchObject({ overwritten: true });
    expect(readFileSync(savedPath, 'utf8')).toContain('// @description Updated stats');

    const badImport = await tool.impl.execute(ctx, {
      name: 'bad',
      scope: 'project',
      content: `import fs from 'node:fs'; export default () => fs;`,
    });
    expect(badImport.isError).toBe(true);
    expect(badImport.details).toEqual({ code: 'PTC_SCRIPT_SAVE_FAILED' });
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
    const userScript = path.join(userPtc, 'user-top.mjs');
    writeFileSync(userScript, '// @description Shared user script\nexport default () => 1;\n');
    const newest = new Date(1_700_001_000_000);
    utimesSync(userScript, newest, newest);

    // Symlink should be ignored
    symlinkSync(userScript, path.join(projectPtc, 'sym.mjs'));

    const roots = resolvePtcScriptRoots({ workspaceDir: workspace, dataDir, homeDir: base });
    const catalog = readPtcScriptCatalog(roots);
    expect(catalog.entries).toHaveLength(PTC_SCRIPT_CATALOG_MAX_ENTRIES);
    expect(catalog.hidden).toBe(3);
    expect(catalog.entries[0]?.display).toBe('.minimax/ptc/s-31.mjs');
    expect(catalog.entries[0]?.description).toBe('Script number 31');
    expect(catalog.entries.some((e) => e.display.includes('sym.mjs'))).toBe(false);

    const rendered = renderPtcScriptCatalog(catalog)!;
    expect(rendered).toContain('<system-reminder>');
    expect(rendered).toContain('<run-code-scripts>');
    expect(rendered).toContain('- .minimax/ptc/s-31.mjs: Script number 31');
    expect(rendered).toContain(
      '3 more are not listed. To see them, grep "@description" in these directories.',
    );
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

describe('mavis PTC split and session-messages projection', () => {
  it('splits mavis into direct and mavis_* run_code child tools and projects opt-in tool/thinking outputs', async () => {
    const listMessages = vi.fn(async () => ({
      messages: [
        {
          msg_id: 'm1',
          role: 'assistant',
          msg_content: 'Summary',
          thinking_content: 'Secret reasoning',
          tool_calls: [
            {
              tool_name: 'read',
              tool_call_id: 'tc1',
              tool_call_status: 2,
              tool_call_args: '{"path":"a.ts"}',
              tool_call_result_data: 'file body',
            },
          ],
        },
      ],
      hasMore: false,
    }));
    const mavis = toRuntimeTool(
      new LocalMavisTool(
        {} as LocalMavisAgentAdapter,
        undefined,
        { listMessages } as unknown as LocalMavisSessionAdapter,
      ),
    );
    const split = createPtcMavisTools(mavis);
    expect(split.direct.def.name).toBe('mavis');
    const sessionMessagesChild = split.children.find((c) => c.def.name === 'mavis_session_messages');
    expect(sessionMessagesChild).toBeDefined();
    expect(readPtcMavisChildTarget(sessionMessagesChild!)).toEqual({
      command: 'session messages',
      tool: mavis,
    });

    const result = await mavis.impl.execute(
      { sessionId: 's1', turnId: 't1', agentName: 'mavis', parentToolCallId: 'ptc-1' },
      {
        command: 'session messages',
        args: { session_id: 'me', include_tool_outputs: true, include_thinking: true },
      },
    );
    const parsed = JSON.parse(result.text);
    expect(parsed.response.messages[0]).toMatchObject({
      msg_id: 'm1',
      thinking_content: 'Secret reasoning',
      tool_calls: [
        {
          tool_name: 'read',
          tool_call_id: 'tc1',
          status: 'completed',
          args: '{"path":"a.ts"}',
          result: 'file body',
        },
      ],
    });
  });
});
