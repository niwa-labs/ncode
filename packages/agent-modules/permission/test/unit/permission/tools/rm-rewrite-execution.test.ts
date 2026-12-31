import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TRASH_SCRIPT_CONTENT } from '../../../../../../local-runtime-v2/src/infra/process/trash-script.js';
import { createToolPermissionContext } from '../../../../src/context.js';
import {
  createPermissionExecutionPlan,
  validatePermissionExecutionPlan,
} from '../../../../src/execution-plan.js';
import { BashToolPermissionChecker } from '../../../../src/tools/bash-checker.js';
import {
  readPosixTrashExecution,
  withPosixTrashExecution,
} from '../../../../src/tools/rm-shell-rewrite.js';

// Run the actual permission rewrite, validated execution plan and trash script.
// Native rm is the reference; every file and trash destination belongs to this fixture.
function execute(command: string, rewrite: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'rm-rewrite-'));
  try {
    const dataDir = join(root, 'runtime');
    const home = join(root, 'home');
    const work = join(root, 'work');
    mkdirSync(join(dataDir, 'bin'), { recursive: true });
    mkdirSync(join(home, '.Trash'), { recursive: true });
    mkdirSync(work);
    for (const file of ['old', 'a.tmp', 'b.tmp', '2>&1', '-f', '--', 'keep']) {
      writeFileSync(join(work, file), 'fixture');
    }
    writeFileSync(join(dataDir, 'bin', 'mavis-trash'), TRASH_SCRIPT_CONTENT, { mode: 0o755 });
    let effectiveCommand = command;
    if (rewrite) {
      const context = createToolPermissionContext({
        workingDirectory: root,
        mode: 'bypassPermissions',
        dataDir,
        homeDir: home,
        platform: process.platform,
      });
      const decision = new BashToolPermissionChecker().checkPermissions(
        'bash',
        { command },
        context,
      );
      expect(decision?.behavior).toBe('allow');
      const plan = createPermissionExecutionPlan({
        toolName: 'bash',
        input: { command },
        rewrittenInput: decision?.rewrittenInput,
        context: { workingDirectory: root, homeDir: home },
      });
      effectiveCommand = String(plan.effectiveInput.command);
    }
    const result = spawnSync('bash', ['-c', effectiveCommand], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60000,
      env: {
        ...process.env,
        // The reference must use system utilities, not an agent's rm shim.
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: home,
        XDG_DATA_HOME: join(home, '.local/share'),
        MAVIS_TRASH_FORCE_MV: '1',
        TARGET: './old',
      },
    });
    expect(result.error).toBeUndefined();
    return {
      status: result.status,
      remaining: readdirSync(work).sort(),
      stdoutMarkers: result.stdout.split('\n').filter((line) => /^(DONE|AFTER)$/.test(line)),
      stdoutHasMissing: result.stdout.includes('missing'),
      stderrHasMissing: result.stderr.includes('missing'),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === 'win32')(
  'rm cleanup rewrite keeps command sequencing',
  () => {
    it.each([
      // Missing cleanup paths before cd/mkdir/export: the trajectory failure.
      'cd ./work && rm -rf ./missing && mkdir -p ./export && cd ./export && echo DONE',
      'cd ./work && rm -f ./missing && echo DONE',
      'cd ./work && rm -rf ./missing; echo AFTER',
      'cd ./work && rm -f ./old ./missing && echo DONE',
      // FD redirection stays shell syntax after --, including pipelines.
      'cd ./work && rm -- ./old 2>&1 && echo DONE',
      'cd ./work && rm -- ./old 2>&1 | cat; echo AFTER',
      'cd ./work && rm -f -- ./old 2>&1 ./missing && echo DONE',
      'cd ./work && rm -- ./missing 2>&1; echo AFTER',
      // Real errors still stop &&; quoted/escaped syntax remains a filename.
      'cd ./work && rm ./missing && echo DONE',
      "cd ./work && rm -- '2>&1' && echo DONE",
      String.raw`cd ./work && rm -- 2\>\&1 && echo DONE`,
      'cd ./work && rm -fi ./missing && echo DONE',
      'cd ./work && rm -if ./missing && echo DONE',
      'cd ./work && rm -f ./*.tmp && echo DONE',
      'cd ./work && rm -f ./*.png 2>/dev/null && echo DONE',
      'cd ./work && rm -f "$TARGET" && echo DONE',
      'cd ./work && rm -- ./old 2>/dev/null && echo DONE',
      'cd ./work && rm ./old 2>/dev/null ./keep && echo DONE',
      'cd ./work && rm -f ./old ./old && echo DONE',
      'cd ./work && rm -f "" && echo DONE',
      'cd ./work && rm -f ./[ab].tmp && echo DONE',
      'cd ./work && rm -f -- -f -- && echo DONE',
      'cd ./work && touch ./new.tmp && rm -f ./*.tmp && echo DONE',
      'cd ./work && shopt -s nullglob && rm -f ./*.png && echo DONE',
      'cd ./work && rm ./missing 2>/dev/null || echo AFTER',
      'cd ./work && rm ./missing 2>/dev/null; echo AFTER',
    ])('%s', (command) => {
      expect(execute(command, true)).toEqual(execute(command, false));
    });

    it.each(['"$(rm -f ./keep; printf ./old)"'])(
      'keeps unsupported expansion %s literal without hiding failures',
      (target) => {
        const result = execute(`cd ./work && rm -f ${target} && echo DONE`, true);
        expect(result.status).not.toBe(0);
        expect(result.remaining).toEqual(expect.arrayContaining(['a.tmp', 'old', 'keep']));
        expect(result.stdoutMarkers).toEqual([]);
      },
    );

    it('keeps protected directories and sibling files even with force', () => {
      const result = execute('cd ./work && rm -rf ./old . && echo DONE', true);
      expect(result.status).not.toBe(0);
      expect(result.remaining).toContain('old');
      expect(result.stdoutMarkers).toEqual([]);
    });
  },
);

describe('dynamic POSIX rm safety gate and execution plan validation', () => {
  const checker = new BashToolPermissionChecker();

  it.each(['rm -f "$TARGET"', 'rm -f ./*.tmp', 'rm ~/tmp.log', 'printf a | xargs rm'])(
    'requires explicit approval and skips auto-classifier for dynamic %s without a sandbox',
    (command) => {
      const context = createToolPermissionContext({
        workingDirectory: '/workspace',
        dataDir: '/data',
        homeDir: '/home/user',
        platform: 'linux',
        shellFamily: 'posix',
        mode: 'default',
        sandboxEnabled: false,
      });
      const result = checker.checkPermissions('bash', { command }, context);
      expect(result?.behavior).toBe('ask');
      expect(result?.skipAutoClassifier).toBe(true);
      expect(readPosixTrashExecution(result?.rewrittenInput ?? {})).toEqual({
        launcher: '/data/bin/mavis-trash',
        dynamic: true,
      });
    },
  );

  it('sets skipAutoClassifier on path-capability pendingAsk carrying a dynamic rm rewrite', () => {
    const context = createToolPermissionContext({
      workingDirectory: '/workspace',
      dataDir: '/data',
      homeDir: '/home/user',
      platform: 'linux',
      shellFamily: 'posix',
      mode: 'default',
      sandboxEnabled: false,
    });
    const result = checker.checkPermissions(
      'bash',
      { command: 'rm -f "$TARGET" && echo hi > /outside/report.txt' },
      context,
    );
    expect(result?.behavior).toBe('ask');
    expect(result?.skipAutoClassifier).toBe(true);
    expect(readPosixTrashExecution(result?.rewrittenInput ?? {})?.dynamic).toBe(true);
  });

  it('allows dynamic rm inside workspace when sandbox or bypassPermissions is enabled', () => {
    for (const overrides of [
      { mode: 'default' as const, sandboxEnabled: true },
      { mode: 'bypassPermissions' as const, sandboxEnabled: false },
    ]) {
      const context = createToolPermissionContext({
        workingDirectory: '/workspace',
        dataDir: '/data',
        homeDir: '/home/user',
        platform: 'linux',
        shellFamily: 'posix',
        ...overrides,
      });
      const result = checker.checkPermissions('bash', { command: 'rm -f ./*.tmp' }, context);
      expect(result?.behavior).toBe('allow');
      expect(result?.skipAutoClassifier).toBeUndefined();
    }
  });

  it('validates recoverable-shell-delete plans and rejects tampered shell rewrites', () => {
    const input = { command: 'rm -f ./old.txt', timeout: 10 };
    const launcher = '/data/bin/mavis-trash';
    const rewrittenInput = withPosixTrashExecution(
      { ...input, command: `${launcher} --rm-compatible -f ./old.txt` },
      { launcher, dynamic: false },
    );
    const plan = createPermissionExecutionPlan({
      toolName: 'bash',
      input,
      rewrittenInput,
      shell: 'posix',
      context: { workingDirectory: '/workspace', homeDir: '/home/user' },
      nativeDelete: false,
    });
    expect(plan.transforms).toEqual([{ type: 'recoverable-shell-delete', launcher }]);
    expect(plan.nativeDelete).toBe(false);

    expect(() =>
      validatePermissionExecutionPlan(
        {
          ...plan,
          effectiveInput: withPosixTrashExecution(
            { ...input, command: `${launcher} --rm-compatible -f ./other.txt` },
            { launcher, dynamic: false },
          ),
        },
        input,
      ),
    ).toThrow(/Recoverable shell delete must preserve the original shell arguments/);

    expect(() =>
      validatePermissionExecutionPlan(
        {
          ...plan,
          effectiveInput: withPosixTrashExecution(
            { ...input, command: `${launcher} --rm-compatible -f ./old.txt`, timeout: 99 },
            { launcher, dynamic: false },
          ),
        },
        input,
      ),
    ).toThrow(/Recoverable shell delete must preserve other tool arguments/);
  });

  it('preserves requireRecoverableDelete invariant when a delete lacks a transform', () => {
    const input = { command: 'rm -f ./old.txt' };
    expect(() =>
      createPermissionExecutionPlan({
        toolName: 'bash',
        input,
        shell: 'posix',
        context: { workingDirectory: '/workspace', homeDir: '/home/user' },
      }),
    ).toThrow(/Delete execution plan requires a recoverable-delete transform/);

    const allowedNative = createPermissionExecutionPlan({
      toolName: 'bash',
      input,
      shell: 'posix',
      context: { workingDirectory: '/workspace', homeDir: '/home/user' },
      nativeDelete: true,
    });
    expect(allowedNative.transforms).toEqual([]);
    expect(allowedNative.nativeDelete).toBe(true);

    const allowedOptOut = createPermissionExecutionPlan({
      toolName: 'bash',
      input,
      shell: 'posix',
      context: { workingDirectory: '/workspace', homeDir: '/home/user' },
      requireRecoverableDelete: false,
    });
    expect(allowedOptOut.transforms).toEqual([]);
  });
});
