import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { applyPermissionUpdate, createToolPermissionContext } from '../../../src/context.js';
import { BashToolPermissionChecker } from '../../../src/tools/bash-checker.js';
import { extractFilePath } from '../../../src/tools/fs-input.js';
import { evaluateBashStatic } from '../../../src/tools/bash-permission.js';
import type { PermissionBehavior, PermissionRule } from '../../../src/types.js';

function bashRule(behavior: PermissionBehavior, content?: string): PermissionRule {
  return {
    source: 'session',
    ruleBehavior: behavior,
    ruleValue: { toolName: 'bash', ruleContent: content },
  };
}

describe.each(['default', 'auto', 'bypass'] as const)('bash rule precedence in %s mode', (mode) => {
  const commands = [
    'npm publish',
    'nohup npm publish',
    'timeout 30 npm publish',
    'nice -n 5 npm publish',
    'setsid npm publish',
    'xargs npm publish',
    'nohup timeout 30 npm publish',
    'CI=1 npm publish',
    'env CI=1 npm publish',
    'nohup /usr/bin/npm publish',
    'echo ready && nohup npm publish',
  ];

  describe.each(['deny', 'ask'] as const)('%s before allow', (behavior) => {
    it.each(commands)('enforces the restricted prefix for %s', (command) => {
      const rules = [bashRule('allow', 'npm:*'), bashRule(behavior, 'npm publish:*')];
      expect(evaluateBashStatic(command, rules, undefined, mode).verdict).toBe(behavior);
    });

    it.each(['npm publish', 'npm pub*'])('matches stripped exact/wildcard rule %s', (content) => {
      const rules = [bashRule('allow', 'npm:*'), bashRule(behavior, content)];
      expect(evaluateBashStatic('nohup npm publish', rules, undefined, mode).verdict).toBe(
        behavior,
      );
    });

    it('still matches raw wrapper rules', () => {
      const rules = [bashRule('allow', 'npm:*'), bashRule(behavior, 'nohup npm:*')];
      expect(evaluateBashStatic('nohup npm publish', rules, undefined, mode).verdict).toBe(
        behavior,
      );
    });

    it('still matches whole-tool rules', () => {
      const rules = [bashRule('allow', 'npm:*'), bashRule(behavior)];
      expect(evaluateBashStatic('nohup npm publish', rules, undefined, mode).verdict).toBe(
        behavior,
      );
    });
  });

  it('allows an unrestricted wrapped command in the same prefix family', () => {
    const rules = [bashRule('allow', 'npm:*'), bashRule('deny', 'npm publish:*')];
    expect(evaluateBashStatic('nohup npm install', rules, undefined, mode).verdict).toBe('allow');
  });

  it('keeps deny stronger than ask regardless of rule order', () => {
    const rules = [
      bashRule('ask', 'npm:*'),
      bashRule('allow', 'npm:*'),
      bashRule('deny', 'npm publish:*'),
    ];
    expect(evaluateBashStatic('nohup npm publish', rules, undefined, mode).verdict).toBe('deny');
  });
});

describe('permission context rule updates', () => {
  it.each(['addRules', 'replaceRules', 'removeRules'] as const)(
    '%s preserves local-script classification and the host file probe',
    (type) => {
      const workingDirectory = path.resolve('synthetic-workspace');
      const isFile = vi.fn((file: string) => file === path.join(workingDirectory, 'build.js'));
      const ctx = createToolPermissionContext({
        workingDirectory,
        dataDir: path.join(workingDirectory, 'data'),
        homeDir: path.join(workingDirectory, 'home'),
        platform: 'linux',
        shellFamily: 'posix',
        isFile,
        rules: [{ source: 'session', ruleBehavior: 'allow', ruleValue: { toolName: 'read' } }],
      });
      const checker = new BashToolPermissionChecker();
      const input = { command: 'echo ready && node ./build.js' };
      const before = checker.checkPermissions('bash', input, ctx);
      expect(isFile).toHaveBeenCalledWith(path.join(workingDirectory, 'build.js'));
      isFile.mockClear();

      const updated = applyPermissionUpdate(ctx, {
        type,
        source: 'session',
        destination: 'session',
        behavior: 'allow',
        rules: [{ toolName: 'read' }],
      });
      expect(checker.checkPermissions('bash', input, updated)).toEqual(before);
      expect(isFile).toHaveBeenCalledWith(path.join(workingDirectory, 'build.js'));
      expect(updated.isFile).toBe(isFile);
      expect(updated).not.toBe(ctx);
      expect(Object.isFrozen(updated)).toBe(true);
      expect(Object.isFrozen(updated.rules)).toBe(true);
      expect(ctx.rules).toHaveLength(1);
    },
  );
});

describe('bypass mode quote-aware delete-verb guard', () => {
  it.each([
    "git log HEAD..origin/master --oneline -i --grep='disable\\|turn off\\|hidden\\|hide\\|remove.*tool\\|dropped'",
    "rg 'foo|rm|del|remove|rmdir' packages/",
    'grep -E "a|remove|erase" README.md',
    'git commit -m "chore: clean up; remove old flag"',
    "echo 'a && rmdir /tmp/test; remove foo'",
    "echo '[System.IO.File]::Delete'",
    "cat <<'EOF'\nrm -rf ./tmp\nEOF",
  ])('allows quoted delete words in read/text arguments under bypass: %s', (command) => {
    const result = evaluateBashStatic(command, [], undefined, 'bypass');
    expect(result.verdict).toBe('allow');
  });

  it('keeps recoverable rm-rewrite for compound rm under bypass', () => {
    const result = evaluateBashStatic('echo hi && rm ./old', [], undefined, 'bypass');
    expect(result.verdict).toBe('allow');
    expect(result.reason.type).toBe('subcommandResults');
    if (result.reason.type === 'subcommandResults') {
      expect(result.reason.reasons.get('rm ./old')?.reason).toMatchObject({ type: 'rmRewrite' });
    }
  });

  it.each([
    'echo hi; rmdir ./old',
    'echo hi && sudo rm ./old',
    'echo hi && /bin/rm ./old',
    'echo "$(rm ./old)"',
    'echo `rmdir ./old`',
    'find . -name "*.tmp" -exec rm {} +',
    'powershell -Command "Get-ChildItem | Remove-Item"',
    `powershell -EncodedCommand ${Buffer.from('Remove-Item ./old', 'utf16le').toString('base64')}`,
    'powershell -Command "[System.IO.File]::Delete(\'old.txt\')"',
    'eval "rmdir ./old"',
    "eval 'rm ./old'",
    "bash <<'EOF'\nrm ./old\nEOF",
    'cat <<EOF\n$(rm ./old)\nEOF',
  ])('still denies real delete verbs in executable positions under bypass: %s', (command) => {
    const result = evaluateBashStatic(command, [], undefined, 'bypass');
    expect(result.verdict).toBe('deny');
  });
});

describe('tool schema conventions in permission checks', () => {
  it('prefers canonical file_path on read/write/edit and path on grep/glob', () => {
    expect(extractFilePath('read', { file_path: '/secret', path: '/safe' })).toBe('/secret');
    expect(extractFilePath('write', { file_path: '/secret', path: '/safe' })).toBe('/secret');
    expect(extractFilePath('edit', { file_path: '/secret', path: '/safe' })).toBe('/secret');
    expect(extractFilePath('read', { path: '/legacy' })).toBe('/legacy');
    expect(extractFilePath('write', { path: '/legacy' })).toBe('/legacy');
    expect(extractFilePath('grep', { path: '/root', file_path: '/other' })).toBe('/root');
    expect(extractFilePath('glob', { path: '/root', file_path: '/other' })).toBe('/root');
  });

  it('reviews bash workdir against the session workspace boundary and resolves relative operands from workdir', () => {
    const checker = new BashToolPermissionChecker();
    const ctx = createToolPermissionContext({
      workingDirectory: '/workspace',
      mode: 'default',
    });

    const inside = checker.checkPermissions(
      'bash',
      { command: 'cat note.txt', workdir: 'sub' },
      ctx,
    );
    expect(inside?.behavior).not.toBe('ask');
    expect(inside?.behavior).not.toBe('deny');

    const outside = checker.checkPermissions(
      'bash',
      { command: 'echo ok', workdir: '/etc' },
      ctx,
    );
    expect(outside?.behavior).toBe('ask');

    const escapedRelative = checker.checkPermissions(
      'bash',
      { command: 'cat ../../secret.txt', workdir: 'sub' },
      ctx,
    );
    expect(escapedRelative?.behavior).toBe('ask');

    const sensitiveRelative = checker.checkPermissions(
      'bash',
      { command: 'cat ../.env', workdir: 'sub' },
      ctx,
    );
    expect(sensitiveRelative?.behavior).toBe('ask');
  });
});
