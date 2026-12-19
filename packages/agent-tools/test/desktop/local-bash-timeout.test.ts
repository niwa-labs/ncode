import { mkdtemp, realpath, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { validateRuntimeToolInput } from '@mavis/agent-core/tools';
import {
  LocalBashToolDef,
  LocalEditToolDef,
  LocalGrepToolDef,
  LocalReadToolDef,
  LocalWriteToolDef,
} from '../../src/desktop/builtin-defs.js';
import { buildGrepArgs } from '../../src/core-tools/grep-tool.js';
import { createLocalBashToolDefinition } from '../../src/desktop/local-bash-contract.js';
import { LocalBashTool } from '../../src/desktop/local-pi-tools.js';
import {
  resolveLocalBashTiming,
  withForegroundBashTimeoutHint,
} from '../../src/desktop/local-bash-timing.js';
import {
  DEFAULT_BACKGROUND_BASH_MAX_RUN_MS,
  resolveBackgroundBashMaxRunMs,
} from '../../../local-runtime/src/background-task/bash-runner-limits.js';
import { createLocalBackgroundBashExecutor } from '../../../local-runtime-v2/src/service/background-bash/executor.js';

const context = { sessionId: 'test-session', turnId: 'test-turn', canConsumeBackgroundBashOutput: true };

describe('managed Bash timeout_ms admission', () => {
  it.each([
    [undefined, 3600], [7_000, 7], [3_600_000, 3600], [7_200_000, 3600],
    [3_000_000_000, 3600], [0, 3600], [-5_000, 3600], [NaN, 3600], [Infinity, 3600],
  ])('forwards the effective timeout for %s ms to the running command', async (timeout_ms, effective) => {
    const runManagedForeground = vi.fn(async () => ({ status: 'completed' as const, taskId: 'task', text: 'ok' }));
    const tool = new LocalBashTool('/tmp/test-workspace', { startBackground: vi.fn(), runManagedForeground }, { mode: 'off' });
    const result = await tool.execute(context, { command: 'echo ok', timeout_ms });
    expect(runManagedForeground).toHaveBeenCalledWith(
      context, { command: 'echo ok', description: 'echo ok', timeout: effective }, 60_000, undefined,
    );
    expect(result.details?.timing).toMatchObject({ commandTimeoutSeconds: effective });
  });

  it('rejects bare legacy timeout arguments in every host shape', () => {
    for (const background of [true, false]) {
      const { schema } = createLocalBashToolDefinition({ background, shell: 'bash' });
      expect(validateRuntimeToolInput(schema, { command: 'make', timeout_ms: 600_000 })).toEqual({ valid: true });
      expect(validateRuntimeToolInput(schema, { command: 'make', timeout: 600 }).valid).toBe(false);
    }
  });

  it('preserves the task identity after automatic promotion', async () => {
    const startBackground = vi.fn();
    const tool = new LocalBashTool('/tmp/test-workspace', {
      startBackground,
      runManagedForeground: vi.fn(async () => ({ status: 'auto_promoted' as const, taskId: 'original-task' })),
    }, { mode: 'off' });
    const result = await tool.execute(context, { command: 'sleep 65' });
    expect(result.details).toMatchObject({ task_id: 'original-task', timing: { commandTimeoutSeconds: 3600 } });
    expect(startBackground).not.toHaveBeenCalled();
    expect(result.text).toContain('without restarting it');
  });

  it('keeps explicit background timeout_ms input up to 24 hours separate from the default 1-hour watchdog', async () => {
    const startBackground = vi.fn(async () => ({ status: 'started' as const, taskId: 'explicit-task' }));
    const tool = new LocalBashTool('/tmp/test-workspace', { startBackground }, { mode: 'off' });
    await tool.execute(context, { command: 'echo ok', run_in_background: true });
    expect(startBackground.mock.calls[0]?.[1]).not.toHaveProperty('timeout');
    expect(DEFAULT_BACKGROUND_BASH_MAX_RUN_MS).toBe(3_600_000);
    expect(resolveBackgroundBashMaxRunMs(undefined)).toBe(3_600_000);
    expect(resolveBackgroundBashMaxRunMs(7)).toBe(3_600_000);
    expect(resolveBackgroundBashMaxRunMs(7200)).toBe(7_200_000);
    expect(resolveLocalBashTiming(7, 'explicit_background').commandTimeoutSeconds).toBe(7);
    expect(resolveLocalBashTiming(86_400, 'explicit_background').commandTimeoutSeconds).toBe(86_400);
    expect(resolveLocalBashTiming(172_800, 'explicit_background').commandTimeoutSeconds).toBe(86_400);
  });

  it('retains direct foreground limits and rejects invalid explicit background timeouts', () => {
    expect(resolveLocalBashTiming(undefined, 'direct_foreground').commandTimeoutSeconds).toBe(120);
    expect(resolveLocalBashTiming(7_200, 'direct_foreground').commandTimeoutSeconds).toBe(300);
    for (const mode of ['direct_foreground', 'explicit_background'] as const) {
      for (const timeout of [0, -5, NaN, Infinity]) expect(() => resolveLocalBashTiming(timeout, mode)).toThrow();
    }
  });

  it('advertises timeout_ms limits to the model', () => {
    expect(LocalBashToolDef.schema.properties.timeout_ms.description).toContain('3600000ms');
    expect(createLocalBashToolDefinition({ background: true, shell: 'bash' }).schema.properties.timeout_ms.description).toContain('86400000ms');
  });

  it('appends actionable hints on foreground bash timeouts and open-stdio early shell exits', () => {
    const plainTimeout = withForegroundBashTimeoutHint(
      {
        tool_name: 'bash',
        text: 'Command timed out after 12 seconds',
        content: [{ type: 'text', text: 'Command timed out after 12 seconds' }],
        isError: true,
        details: { execution: { status: 'failed', reason: 'command_timeout', exitCode: null } },
      },
      { commandTimeoutSeconds: 12 },
    );
    expect(plainTimeout.text).toContain('waited 12s (12000ms)');
    expect(plainTimeout.text).toContain('timeout_ms');
    expect(plainTimeout.text).toContain('run_in_background: true');

    const pipeTimeout = withForegroundBashTimeoutHint(
      {
        tool_name: 'bash',
        text: 'Command timed out after 5 seconds. The shell exited with code 0 after 0.1 seconds, but background processes it started kept writing output until the timeout.',
        content: [
          {
            type: 'text',
            text: 'Command timed out after 5 seconds. The shell exited with code 0 after 0.1 seconds, but background processes it started kept writing output until the timeout.',
          },
        ],
        isError: true,
        details: {
          execution: {
            status: 'failed',
            reason: 'command_timeout',
            exitCode: null,
            shellExit: { exitCode: 0, afterSeconds: 0.1 },
          },
        },
      },
      { commandTimeoutSeconds: 5 },
    );
    expect(pipeTimeout.text).toContain('waited 5s (5000ms)');
    expect(pipeTimeout.text).toContain('stdio pipes open');
    expect(pipeTimeout.text).toContain('run_in_background: true');
  });

  it('maps safe path/file_path aliases on read/write/edit without aliasing timeout to timeout_ms', () => {
    expect(LocalReadToolDef.prepareArguments({ path: 'a.ts' })).toEqual({ file_path: 'a.ts' });
    expect(LocalWriteToolDef.prepareArguments({ path: 'a.ts', content: 'x' })).toEqual({
      file_path: 'a.ts',
      content: 'x',
    });
    // Conflicting keys stay untouched on read/write/edit.
    expect(LocalReadToolDef.prepareArguments({ path: 'a.ts', file_path: 'b.ts' })).toEqual({
      path: 'a.ts',
      file_path: 'b.ts',
    });
    expect(
      LocalEditToolDef.prepareArguments({ path: '/w/a.ts', old_string: 'a', new_string: 'b' }),
    ).toEqual({
      file_path: '/w/a.ts',
      old_string: 'a',
      new_string: 'b',
    });
    // Conflicting keys stay untouched so validation surfaces the mistake.
    expect(
      LocalEditToolDef.prepareArguments({
        path: '/w/one.ts',
        file_path: '/w/two.ts',
        old_string: 'a',
        new_string: 'b',
      }),
    ).toEqual({
      path: '/w/one.ts',
      file_path: '/w/two.ts',
      old_string: 'a',
      new_string: 'b',
    });
    // Never alias timeout -> timeout_ms (different units).
    const bashPrepared = LocalBashToolDef.prepareArguments({ command: 'ls', timeout: 5 });
    expect(bashPrepared).toEqual({ command: 'ls', timeout: 5 });
    expect(bashPrepared).not.toHaveProperty('timeout_ms');
  });

  it('standardizes grep ignoreCase -> ignore_case with backward-compatible alias', () => {
    expect(LocalGrepToolDef.schema.properties).toHaveProperty('ignore_case');
    expect(LocalGrepToolDef.schema.properties).not.toHaveProperty('ignoreCase');
    expect(LocalGrepToolDef.prepareArguments({ pattern: 'abc', ignoreCase: true })).toEqual({
      pattern: 'abc',
      ignore_case: true,
    });
    expect(
      LocalGrepToolDef.prepareArguments({ pattern: 'abc', ignore_case: false, ignoreCase: true }),
    ).toEqual({
      pattern: 'abc',
      ignore_case: false,
      ignoreCase: true,
    });
    expect(buildGrepArgs({ pattern: 'abc', ignore_case: true }, 10)).toContain('--ignore-case');
    expect(buildGrepArgs({ pattern: 'abc', ignore_case: false }, 10)).not.toContain(
      '--ignore-case',
    );
  });

  it('drops string "false" for run_in_background on foreground-only bash turns', () => {
    const { schema } = createLocalBashToolDefinition({ background: false, shell: 'bash' });
    const prepared = LocalBashToolDef.prepareArguments({
      command: 'echo ok',
      run_in_background: 'false',
    });
    expect(prepared).toEqual({ command: 'echo ok' });
    expect(validateRuntimeToolInput(schema, prepared)).toEqual({ valid: true });
  });

  it('preserves optional workdir in foreground-only and background bash schemas and executes in workdir', async () => {
    for (const background of [true, false]) {
      const { schema } = createLocalBashToolDefinition({ background, shell: 'bash' });
      expect(schema.properties).toHaveProperty('workdir');
      expect(validateRuntimeToolInput(schema, { command: 'pwd', workdir: 'sub' })).toEqual({
        valid: true,
      });
    }

    const root = await mkdtemp(join(tmpdir(), 'bash-workdir-'));
    try {
      const sub = join(root, 'nested');
      const other = await mkdtemp(join(tmpdir(), 'bash-workdir-abs-'));
      const file = join(root, 'not-a-dir.txt');
      await mkdir(sub);
      await writeFile(file, 'hi');
      try {
        const tool = new LocalBashTool(root, undefined, { mode: 'off' });

        // Relative workdir resolves against workspace root.
        const relRes = await tool.execute(context, { command: 'pwd', workdir: 'nested' });
        expect(relRes.isError).toBeFalsy();
        expect(relRes.text.trim()).toBe(await realpath(sub));

        // Absolute workdir executes there and overrides toolEnv.cwd.
        const absRes = await tool.execute(
          { ...context, toolEnv: { cwd: root } },
          { command: 'pwd', workdir: other },
        );
        expect(absRes.isError).toBeFalsy();
        expect(absRes.text.trim()).toBe(await realpath(other));

        // Missing workdir returns a clear tool error.
        const missingRes = await tool.execute(context, { command: 'pwd', workdir: 'missing-dir' });
        expect(missingRes.isError).toBe(true);
        expect(missingRes.text).toContain('workdir does not exist');

        // Non-directory workdir returns a clear tool error.
        const fileRes = await tool.execute(context, { command: 'pwd', workdir: 'not-a-dir.txt' });
        expect(fileRes.isError).toBe(true);
        expect(fileRes.text).toContain('workdir is not a directory');

        // Explicit background forwards resolved workdir.
        const startBackground = vi.fn(async () => ({
          status: 'started' as const,
          taskId: 'bg-workdir',
        }));
        const bgTool = new LocalBashTool(root, { startBackground }, { mode: 'off' });
        await bgTool.execute(context, {
          command: 'pwd',
          workdir: 'nested',
          run_in_background: true,
        });
        expect(startBackground).toHaveBeenCalledWith(
          context,
          expect.objectContaining({ command: 'pwd', workdir: sub, run_in_background: true }),
          undefined,
        );

        // Background executor keeps workspaceRoot for sandbox policy while passing workdir as cwd.
        let createdWorkspaceRoot: string | undefined;
        let execCwd: string | undefined;
        const executor = createLocalBackgroundBashExecutor(
          {
            create: (createInput) => {
              createdWorkspaceRoot = createInput.workspaceRoot;
              return {
                separatesOutputStreams: false,
                exec: async (_command, cwd) => {
                  execCwd = cwd;
                  return { exitCode: 0 };
                },
              };
            },
          },
          { mode: 'off' },
        );
        await executor.execute({
          identity: {
            operationClass: 'explicit_background',
            invocationId: 'inv-1',
            sessionId: 's-1',
            turnId: 't-1',
          },
          workspaceRoot: root,
          workdir: sub,
          command: 'pwd',
          signal: new AbortController().signal,
        });
        expect(createdWorkspaceRoot).toBe(root);
        expect(execCwd).toBe(sub);
      } finally {
        await rm(other, { recursive: true, force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
