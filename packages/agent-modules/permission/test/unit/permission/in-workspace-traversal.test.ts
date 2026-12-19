import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createToolPermissionContext } from '../../../src/context.js';
import { BashToolPermissionChecker } from '../../../src/tools/bash-checker.js';
import { FsToolPermissionChecker } from '../../../src/tools/fs-checker.js';
import { validateGlobPattern } from '../../../src/tools/fs-permission.js';

describe('in-workspace parent-path traversal polish', () => {
  let tmpRoot: string;
  let workspace: string;
  let outside: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ncode-traversal-'));
    workspace = path.join(tmpRoot, 'workspace');
    outside = path.join(tmpRoot, 'outside');
    fs.mkdirSync(path.join(workspace, 'packages', 'tui'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'packages', 'shared'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'packages', 'core'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'packages', 'shared', 'index.ts'), 'export {};\n');
    fs.writeFileSync(path.join(workspace, 'packages', 'core', 'index.ts'), 'export {};\n');
    fs.writeFileSync(path.join(workspace, 'packages', '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
    fs.symlinkSync(outside, path.join(workspace, 'packages', 'link-out'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('validateGlobPattern', () => {
    it('allows harmless relative .. prefixes that stay strictly inside workspaceRoot', () => {
      expect(
        validateGlobPattern('../shared/**/*.ts', {
          baseDir: path.join(workspace, 'packages', 'tui'),
          workspaceRoot: workspace,
        }),
      ).toEqual({ valid: true });

      expect(
        validateGlobPattern('packages/tui/../shared/*.ts', {
          baseDir: workspace,
          workspaceRoot: workspace,
        }),
      ).toEqual({ valid: true });
    });

    it('still blocks .. when no workspace context is provided', () => {
      expect(validateGlobPattern('../shared/**/*.ts').valid).toBe(false);
    });

    it('blocks .. escaping workspaceRoot, symlinks escaping workspaceRoot, and .. after glob magic', () => {
      expect(
        validateGlobPattern('../../../outside/*.txt', {
          baseDir: path.join(workspace, 'packages', 'tui'),
          workspaceRoot: workspace,
        }).valid,
      ).toBe(false);

      expect(
        validateGlobPattern('packages/link-out/../secret.txt', {
          baseDir: workspace,
          workspaceRoot: workspace,
        }).valid,
      ).toBe(false);

      expect(
        validateGlobPattern('*/../../outside/*.txt', {
          baseDir: path.join(workspace, 'packages', 'tui'),
          workspaceRoot: workspace,
        }).valid,
      ).toBe(false);

      expect(
        validateGlobPattern('packages/{tui,../..}/*.ts', {
          baseDir: workspace,
          workspaceRoot: workspace,
        }).valid,
      ).toBe(false);
    });

    it('integrates with FsToolPermissionChecker for in-workspace vs escaping glob patterns', () => {
      const ctx = createToolPermissionContext({
        workingDirectory: workspace,
        dataDir: path.join(tmpRoot, 'data'),
        homeDir: path.join(tmpRoot, 'home'),
        platform: 'linux',
        shellFamily: 'posix',
      });
      const checker = new FsToolPermissionChecker();

      expect(
        checker.checkPermissions(
          'glob',
          { path: path.join(workspace, 'packages', 'tui'), pattern: '../shared/**/*.ts' },
          ctx,
        )?.behavior,
      ).toBe('allow');

      expect(
        checker.checkPermissions(
          'glob',
          { path: path.join(workspace, 'packages', 'tui'), pattern: '../../../outside/*.txt' },
          ctx,
        )?.behavior,
      ).toBe('deny');
    });
  });

  describe('BashToolPermissionChecker cd/pushd with relative ..', () => {
    function makeCheckerAndCtx() {
      const ctx = createToolPermissionContext({
        workingDirectory: workspace,
        dataDir: path.join(tmpRoot, 'data'),
        homeDir: path.join(tmpRoot, 'home'),
        platform: process.platform,
        shellFamily: 'posix',
      });
      return { checker: new BashToolPermissionChecker(), ctx };
    }

    it('allows deterministic literal cd/pushd/popd && chains with relative .. inside workspace', () => {
      const { checker, ctx } = makeCheckerAndCtx();

      expect(
        checker.checkPermissions(
          'bash',
          { command: 'cd packages/tui && cat ../shared/index.ts' },
          ctx,
        )?.behavior,
      ).toBe('allow');

      expect(
        checker.checkPermissions(
          'bash',
          { command: 'cd packages/tui && cd ../shared && cat ../core/index.ts' },
          ctx,
        )?.behavior,
      ).toBe('allow');

      expect(
        checker.checkPermissions(
          'bash',
          { command: 'cd ../shared && cat ../core/index.ts', workdir: 'packages/tui' },
          ctx,
        )?.behavior,
      ).toBe('allow');

      // pushd/popd are not in SAFE_FIRST_WORDS by default; with explicit pushd/popd allow rules,
      // our tracker resolves the stacked cwd so the relative .. operand does not raise a traversal ask.
      const pushdCtx = createToolPermissionContext({
        workingDirectory: workspace,
        dataDir: path.join(tmpRoot, 'data'),
        homeDir: path.join(tmpRoot, 'home'),
        platform: process.platform,
        shellFamily: 'posix',
        rules: [
          { source: 'session', ruleBehavior: 'allow', ruleValue: { toolName: 'bash', ruleContent: 'pushd:*' } },
          { source: 'session', ruleBehavior: 'allow', ruleValue: { toolName: 'bash', ruleContent: 'popd:*' } },
        ],
      });
      expect(
        checker.checkPermissions(
          'bash',
          { command: 'pushd packages/tui && pushd ../shared && popd && cat ../core/index.ts' },
          pushdCtx,
        )?.behavior,
      ).toBe('allow');
    });

    it('still asks for escaping .., symlink escapes, dynamic cd targets, ;/|| chains, and sensitive files', () => {
      const { checker, ctx } = makeCheckerAndCtx();

      // Escapes workspace root
      expect(
        checker.checkPermissions(
          'bash',
          { command: 'cd packages/tui && cat ../../../outside/secret.txt' },
          ctx,
        )?.behavior,
      ).toBe('ask');

      // Symlink escape
      expect(
        checker.checkPermissions(
          'bash',
          { command: 'cd packages/link-out && cat ../secret.txt' },
          ctx,
        )?.behavior,
      ).toBe('ask');

      // Dynamic cd target
      expect(
        checker.checkPermissions(
          'bash',
          { command: 'cd "$SUBDIR" && cat ../shared/index.ts' },
          ctx,
        )?.behavior,
      ).toBe('ask');

      // Command substitution
      expect(
        checker.checkPermissions(
          'bash',
          { command: 'cd $(echo packages/tui) && cat ../shared/index.ts' },
          ctx,
        )?.behavior,
      ).toBe('ask');

      // Semicolon chain (cd failure still runs next command in old cwd)
      expect(
        checker.checkPermissions(
          'bash',
          { command: 'cd packages/tui; cat ../shared/index.ts' },
          ctx,
        )?.behavior,
      ).toBe('ask');

      // OR fallback chain
      expect(
        checker.checkPermissions(
          'bash',
          { command: 'cd packages/tui || cd /tmp && cat ../shared/index.ts' },
          ctx,
        )?.behavior,
      ).toBe('ask');

      // Sensitive file resolved inside workspace still asks!
      expect(
        checker.checkPermissions(
          'bash',
          { command: 'cd packages/tui && cat ../.env' },
          ctx,
        )?.behavior,
      ).toBe('ask');
    });
  });
});
