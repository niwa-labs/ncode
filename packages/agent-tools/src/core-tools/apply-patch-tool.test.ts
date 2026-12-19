import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { toRuntimeTool, type ToolExecutionContext } from '@mavis/agent-core/tools';
import { filterCanonicalNativeToolCeiling } from '../desktop/canonical-tool-policy.js';
import { LocalApplyPatchTool, LocalEditTool, LocalReadTool } from '../desktop/local-pi-tools.js';
import { applyHunks, parsePatch, PatchParseError } from './apply-patch-engine.js';
import { CoreApplyPatchTool } from './apply-patch-tool.js';
import { LocalApplyPatchToolDef } from './defs.js';
import { localCoreToolHost } from '../desktop/local-core-tool-host.js';

const ctx: ToolExecutionContext = {
  sessionId: 'apply-patch-test',
  turnId: 'turn-1',
};

describe('apply-patch-engine', () => {
  it('parses add, update, move, and delete operations including heredoc wrappers', () => {
    const ops = parsePatch(
      [
        "<<'EOF'",
        '*** Begin Patch',
        '*** Add File: src/new.ts',
        '+export const answer = 42;',
        '*** Update File: src/old.ts',
        '*** Move to: src/renamed.ts',
        '@@ export function greet',
        ' export function greet() {',
        '-  return "hi";',
        '+  return "hello";',
        ' }',
        '*** Delete File: src/obsolete.ts',
        '*** End Patch',
        'EOF',
      ].join('\n'),
    );

    expect(ops).toHaveLength(3);
    expect(ops[0]).toMatchObject({ kind: 'add', path: 'src/new.ts', content: 'export const answer = 42;\n' });
    expect(ops[1]).toMatchObject({ kind: 'update', path: 'src/old.ts', moveTo: 'src/renamed.ts' });
    expect(ops[2]).toMatchObject({ kind: 'delete', path: 'src/obsolete.ts' });
  });

  it('throws PatchParseError with line numbers on malformed syntax', () => {
    expect(() => parsePatch('not a patch')).toThrow(PatchParseError);
    expect(() =>
      parsePatch(['*** Begin Patch', '*** Update File: a.ts', '*** End Patch'].join('\n')),
    ).toThrow(/requires at least one hunk/i);
  });

  it('matches hunks across whitespace and unicode punctuation passes and supports EOF anchoring', () => {
    const before = 'const title = \u201Chello\u201D;\nconst x = 1;   \nconst tail = true;\n';
    const ops = parsePatch(
      [
        '*** Begin Patch',
        '*** Update File: demo.ts',
        '@@',
        '-const title = "hello";',
        '+const title = "world";',
        ' const x = 1;',
        '@@',
        '-const tail = true;',
        '+const tail = false;',
        '*** End of File',
        '*** End Patch',
      ].join('\n'),
    );
    const update = ops[0]!;
    expect(update.kind).toBe('update');
    if (update.kind !== 'update') return;
    const res = applyHunks(before, update.hunks);
    expect(res).toEqual({
      ok: true,
      after: 'const title = "world";\nconst x = 1;\nconst tail = false;\n',
    });
  });
});

describe('CoreApplyPatchTool', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'ncode-apply-patch-'));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('declares sequential execution mode and input parameter name', () => {
    expect(LocalApplyPatchToolDef.name).toBe('apply_patch');
    expect(LocalApplyPatchToolDef.executionMode).toBe('sequential');
    expect(Object.keys(LocalApplyPatchToolDef.schema.properties)).toEqual(['input']);
  });

  it('applies multi-file add, update, move, and delete operations and preserves CRLF + BOM', async () => {
    await writeFile(join(workspace, 'crlf.txt'), '\uFEFFalpha\r\nbeta\r\ngamma\r\n');
    await writeFile(join(workspace, 'move-me.txt'), 'one\ntwo\n');
    await writeFile(join(workspace, 'remove-me.txt'), 'bye\n');

    const tool = new CoreApplyPatchTool(workspace, localCoreToolHost);
    const result = await tool.execute(ctx, {
      input: [
        '*** Begin Patch',
        '*** Add File: nested/created.txt',
        '+line 1',
        '+line 2',
        '*** Update File: crlf.txt',
        '@@',
        ' alpha',
        '-beta',
        '+BETA',
        ' gamma',
        '*** Update File: move-me.txt',
        '*** Move to: moved/final.txt',
        '@@',
        ' one',
        '-two',
        '+TWO',
        '*** Delete File: remove-me.txt',
        '*** End Patch',
      ].join('\n'),
    });

    expect(result.isError).not.toBe(true);
    expect(result.text).toBe(
      [
        'Success. Updated the following files:',
        'A nested/created.txt (+2/-0)',
        'M crlf.txt (+1/-1)',
        'R move-me.txt -> moved/final.txt (+1/-1)',
        'D remove-me.txt (+0/-1)',
      ].join('\n'),
    );
    expect(result.text).not.toContain('--- crlf.txt');
    expect(result.text).not.toContain('-beta');
    expect(result.text).not.toContain('+BETA');
    expect(result.text).not.toContain('--- move-me.txt');
    expect(result.text).not.toContain('+++ moved/final.txt');

    expect(await readFile(join(workspace, 'nested/created.txt'), 'utf8')).toBe('line 1\nline 2\n');
    expect(await readFile(join(workspace, 'crlf.txt'), 'utf8')).toBe('\uFEFFalpha\r\nBETA\r\ngamma\r\n');
    expect(await readFile(join(workspace, 'moved/final.txt'), 'utf8')).toBe('one\nTWO\n');
    await expect(readFile(join(workspace, 'move-me.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(workspace, 'remove-me.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('validates the whole patch before writing so a later hunk failure leaves earlier files untouched', async () => {
    await writeFile(join(workspace, 'first.txt'), 'keep me\n');
    await writeFile(join(workspace, 'second.txt'), 'actual content\n');

    const tool = new CoreApplyPatchTool(workspace, localCoreToolHost);
    const result = await tool.execute(ctx, {
      input: [
        '*** Begin Patch',
        '*** Add File: never-created.txt',
        '+nope',
        '*** Update File: first.txt',
        '@@',
        '-keep me',
        '+changed',
        '*** Update File: second.txt',
        '@@',
        '-missing line that does not exist',
        '+replacement',
        '*** End Patch',
      ].join('\n'),
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("Failed to match hunk");
    expect(await readFile(join(workspace, 'first.txt'), 'utf8')).toBe('keep me\n');
    await expect(readFile(join(workspace, 'never-created.txt'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('returns concise per-file line counts without unified diff previews for large updates', async () => {
    const before = Array.from({ length: 120 }, (_, i) => `row_${i} = ${'x'.repeat(30)}_${i}`).join('\n') + '\n';
    const after = Array.from({ length: 120 }, (_, i) => `row_${i} = ${'y'.repeat(30)}_${i}`).join('\n') + '\n';
    await writeFile(join(workspace, 'large.txt'), before);

    const patchLines = [
      '*** Begin Patch',
      '*** Update File: large.txt',
      '@@',
      ...before.trimEnd().split('\n').map((line) => `-${line}`),
      ...after.trimEnd().split('\n').map((line) => `+${line}`),
      '*** End Patch',
    ];
    const result = await new CoreApplyPatchTool(workspace, localCoreToolHost).execute(ctx, {
      input: patchLines.join('\n'),
    });

    expect(result.isError).not.toBe(true);
    expect(result.text).toBe('Success. Updated the following files:\nM large.txt (+120/-120)');
    expect(result.text).not.toContain('--- large.txt');
    expect(result.text).not.toContain('diff preview truncated');
    expect(result.details).toMatchObject({ ok: true, modified: ['large.txt'], files_changed: 1 });
  });

  it('blocks apply_patch on read-only canonical subagents (explore / verifier)', () => {
    const tools = [
      toRuntimeTool(new LocalReadTool(workspace)),
      toRuntimeTool(new LocalEditTool(workspace)),
      toRuntimeTool(new LocalApplyPatchTool(workspace)),
    ];
    expect(filterCanonicalNativeToolCeiling(tools, 'explore', true).map((t) => t.def.name)).toEqual([
      'read',
    ]);
    expect(filterCanonicalNativeToolCeiling(tools, 'verifier', true).map((t) => t.def.name)).toEqual([
      'read',
    ]);
    expect(filterCanonicalNativeToolCeiling(tools, 'worker', true).map((t) => t.def.name)).toEqual([
      'read',
      'edit',
      'apply_patch',
    ]);
  });
});
