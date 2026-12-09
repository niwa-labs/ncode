import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Type } from '@sinclair/typebox';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';

import { buildLocalTurnToolCatalog } from './local-turn-tool-catalog.js';
import { ContextUsageAnchorState } from '../../compaction/execution/usage-anchor.js';
import {
  createPtcScriptCatalogReminder,
  PTC_SCRIPT_CATALOG_REMINDER_CUSTOM_TYPE,
} from '../runner/reminder/ptc-script-catalog-reminder.js';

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

function echoTool(): RuntimeTool {
  return {
    def: {
      name: 'echo',
      description: 'Echoes text.',
      schema: Type.Object({ text: Type.String() }),
    },
    impl: {
      execute: async (_ctx, input: { text: string }) => ({
        tool_name: 'echo',
        text: `echo:${input.text}`,
        content: [{ type: 'text', text: `echo:${input.text}` }],
      }),
    },
  };
}

const MODEL = { provider: 'synthetic', id: 'offline', contextWindow: 128_000 };

describe('Item 26A: PTC Scripts end-to-end in QuickJS worker', () => {
  it('saves scripts via save_run_code_script inside run_code, executes via { path, args } with relative imports, and enforces directory boundaries', async () => {
    const base = makeTempDir('ptc-e2e-');
    const workspaceDir = path.join(base, 'workspace');
    const dataDir = path.join(base, 'data');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const catalog = buildLocalTurnToolCatalog({
      sessionId: 'ses-ptc-scripts',
      llmModel: MODEL,
      sources: {
        nativeTools: [echoTool()],
        mcpEntries: [],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      beta: { runCode: true, ptcScripts: true },
      ptcScripts: { workspaceDir, dataDir, homeDir: base },
    });

    // save_run_code_script is NOT exposed as a top-level tool — only inside run_code.
    expect(catalog.tools.map((t) => t.def.name)).not.toContain('save_run_code_script');
    const runCode = catalog.tools.find((t) => t.def.name === 'run_code')!;
    expect(runCode).toBeDefined();

    // 1. Save a helper module and a main script from inside run_code.
    const saveResult = await runCode.impl.execute(
      { sessionId: 'ses-ptc-scripts', turnId: 'turn-1', toolCallId: 'rc-1' },
      {
        code: `
          await tools.save_run_code_script({
            name: 'math-helper',
            scope: 'project',
            description: 'Doubles a number',
            content: 'export function double(n) { return n * 2; }\\n',
          });
          await tools.save_run_code_script({
            name: 'compute',
            scope: 'project',
            description: 'Doubles args.x and echoes it',
            content: [
              'import { double } from "./math-helper.mjs";',
              'export default async function (args) {',
              '  const doubled = double(args.x);',
              '  const echoed = await tools.echo({ text: String(doubled) });',
              '  return { doubled, echoed };',
              '}',
            ].join('\\n'),
          });
          return 'saved';
        `,
      } as never,
    );
    expect(saveResult.isError).toBeUndefined();
    expect(saveResult.text).toContain('saved');

    // 2. Run the saved script via prepareArguments -> run_code({ path, args }).
    const prepared = runCode.def.prepareArguments!({
      path: '.minimax/ptc/compute.mjs',
      args: { x: 21 },
    });
    const execResult = await runCode.impl.execute(
      { sessionId: 'ses-ptc-scripts', turnId: 'turn-2', toolCallId: 'rc-2' },
      prepared as never,
    );
    expect(execResult.isError).toBeUndefined();
    expect(execResult.text).toContain('"doubled":42');
    expect(execResult.text).toContain('"echoed":"echo:42"');

    // 3. Rejects importing a file outside the allowed directories.
    const secretFile = path.join(base, 'outside.mjs');
    writeFileSync(secretFile, 'export default () => "secret";\n');
    const outsideResult = await runCode.impl.execute(
      { sessionId: 'ses-ptc-scripts', turnId: 'turn-3', toolCallId: 'rc-3' },
      { code: `return await import(${JSON.stringify(secretFile)});` } as never,
    );
    expect(outsideResult.isError).toBe(true);
    expect(outsideResult.text).toContain('outside the allowed directories');

    // 4. Rejects importing a bare module name inside run_code.
    const bareResult = await runCode.impl.execute(
      { sessionId: 'ses-ptc-scripts', turnId: 'turn-4', toolCallId: 'rc-4' },
      { code: `return await import("lodash");` } as never,
    );
    expect(bareResult.isError).toBe(true);
    expect(bareResult.text).toContain('bare module name lodash');
  }, 30_000);

  it('injects <run-code-scripts> before current user, deduplicates unchanged catalog, and refreshes after compaction', async () => {
    const content = [
      '<system-reminder>',
      '<run-code-scripts>',
      '- .minimax/ptc/inspect.mjs: Inspect project files',
      '</run-code-scripts>',
      '</system-reminder>',
    ].join('\n');
    const usageAnchor = new ContextUsageAnchorState();
    const reminder = createPtcScriptCatalogReminder(
      async () => ({
        status: 'enabled',
        load: async () => ({ content, entries: 1, truncated: false }),
      }),
      usageAnchor,
    );

    const firstPrepared = await reminder.prepare({
      hookInput: {
        sessionId: 'ses-1',
        turnId: 't1',
        phase: 'initial',
        messages: [],
        canonicalMessages: [],
      } as unknown as PiBeforeLlmCallHookInput,
    });
    expect(firstPrepared.beforeUserMessages).toHaveLength(1);
    const firstMsg = firstPrepared.beforeUserMessages[0]!;
    expect(firstMsg).toMatchObject({
      role: 'custom',
      customType: PTC_SCRIPT_CATALOG_REMINDER_CUSTOM_TYPE,
      display: false,
    });
    expect(String(firstMsg.content)).toContain('<run-code-scripts>');
    expect(String(firstMsg.content)).toContain('- .minimax/ptc/inspect.mjs: Inspect project files');

    // Unchanged catalog in same window is deduplicated.
    const secondPrepared = await reminder.prepare({
      hookInput: {
        sessionId: 'ses-1',
        turnId: 't2',
        phase: 'initial',
        messages: [firstMsg],
        canonicalMessages: [firstMsg],
      } as unknown as PiBeforeLlmCallHookInput,
    });
    expect(secondPrepared.beforeUserMessages).toHaveLength(0);

    // After compaction summary, the catalog refreshes.
    const afterCompaction = await reminder.prepare({
      hookInput: {
        sessionId: 'ses-1',
        turnId: 't3',
        phase: 'initial',
        messages: [],
        canonicalMessages: [
          firstMsg,
          { role: 'compactionSummary', summary: 'compacted', timestamp: 10 },
        ],
      } as unknown as PiBeforeLlmCallHookInput,
    });
    expect(afterCompaction.beforeUserMessages).toHaveLength(1);
  });

  it('exposes path/args in run_code schema only when ptcScripts is on and propagates parentToolCallId to nested calls', async () => {
    const base = makeTempDir('ptc-schema-');
    const workspaceDir = path.join(base, 'workspace');
    const dataDir = path.join(base, 'data');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    let observedParentToolCallId: string | undefined;
    const probeTool: RuntimeTool = {
      def: {
        name: 'probe_ctx',
        description: 'Records parentToolCallId.',
        schema: Type.Object({}),
      },
      impl: {
        execute: async (ctx) => {
          observedParentToolCallId = ctx.parentToolCallId;
          return {
            tool_name: 'probe_ctx',
            text: ctx.parentToolCallId ?? 'none',
            content: [{ type: 'text', text: ctx.parentToolCallId ?? 'none' }],
          };
        },
      },
    };

    const withScripts = buildLocalTurnToolCatalog({
      sessionId: 'ses-schema',
      llmModel: MODEL,
      sources: {
        nativeTools: [probeTool],
        mcpEntries: [],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      beta: { runCode: true, ptcScripts: true },
      ptcScripts: { workspaceDir, dataDir, homeDir: base },
    });
    const runCodeWith = withScripts.tools.find((t) => t.def.name === 'run_code')!;
    const propsWith = (runCodeWith.def.schema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(Object.keys(propsWith)).toEqual(expect.arrayContaining(['code', 'path', 'args', 'description']));
    expect(() => runCodeWith.def.prepareArguments!({})).toThrow('run_code requires either code or path.');

    const res = await runCodeWith.impl.execute(
      { sessionId: 'ses-schema', turnId: 'turn-1', toolCallId: 'rc-parent-42' },
      { code: 'return await tools.probe_ctx({});' } as never,
    );
    expect(res.isError).toBeUndefined();
    expect(observedParentToolCallId).toBe('rc-parent-42');

    const withoutScripts = buildLocalTurnToolCatalog({
      sessionId: 'ses-schema-off',
      llmModel: MODEL,
      sources: {
        nativeTools: [probeTool],
        mcpEntries: [],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      beta: { runCode: true, ptcScripts: false },
      ptcScripts: { workspaceDir, dataDir, homeDir: base },
    });
    const runCodeWithout = withoutScripts.tools.find((t) => t.def.name === 'run_code')!;
    const propsWithout =
      (runCodeWithout.def.schema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(propsWithout.path).toBeUndefined();
    expect(propsWithout.args).toBeUndefined();
  }, 30_000);
});
