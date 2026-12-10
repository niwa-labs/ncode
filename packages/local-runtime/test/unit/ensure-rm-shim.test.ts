import { accessSync, constants, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { sanitizeBashSubprocessEnv } from '@mavis/agent-core/bash-subprocess-env';

import {
  resolveAgentBashEnvPolicy,
  resolveManagedBinDir,
  resolveRmShimDir,
} from '../../src/infra/ensure-rm-shim.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveAgentBashEnvPolicy', () => {
  const sep = process.platform === 'win32' ? ';' : ':';

  it('returns the base policy unchanged when dataDir is absent', () => {
    const policy = resolveAgentBashEnvPolicy(undefined);
    const { env } = sanitizeBashSubprocessEnv({ PATH: '/usr/bin' }, policy);
    expect(env.PATH).toBe('/usr/bin');
  });

  it.skipIf(process.platform === 'win32')(
    'moves managed bin and rm shim to the front when enabled and strips inherited shimDir when toggled off',
    () => {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'rm-shim-policy-'));
      tempDirs.push(dataDir);
      const binDir = resolveManagedBinDir(dataDir);
      const shimDir = resolveRmShimDir(dataDir);

      let guardEnabled = true;
      const policy = resolveAgentBashEnvPolicy(dataDir, process.platform, () => guardEnabled);

      // Guard enabled: preflight repairs/seeds the shim and moves [binDir, shimDir] to the front.
      const enabledEnv = sanitizeBashSubprocessEnv(
        { PATH: `/usr/local/bin${sep}${shimDir}${sep}/usr/bin${sep}${binDir}` },
        policy,
      ).env;
      expect(enabledEnv.PATH).toBe([binDir, shimDir, '/usr/local/bin', '/usr/bin'].join(sep));
      expect(() => accessSync(path.join(shimDir, 'rm'), constants.X_OK)).not.toThrow();

      // Guard disabled on the same live policy: skips preflight, strips inherited shimDir, keeps binDir first.
      guardEnabled = false;
      rmSync(path.join(shimDir, 'rm'), { force: true });
      const disabledEnv = sanitizeBashSubprocessEnv({ PATH: enabledEnv.PATH }, policy).env;
      expect(disabledEnv.PATH).toBe([binDir, '/usr/local/bin', '/usr/bin'].join(sep));
      expect(() => accessSync(path.join(shimDir, 'rm'), constants.X_OK)).toThrow();

      // Re-enabling re-seeds the shim and puts it back ahead of user PATH entries.
      guardEnabled = true;
      const reenabledEnv = sanitizeBashSubprocessEnv({ PATH: disabledEnv.PATH }, policy).env;
      expect(reenabledEnv.PATH).toBe([binDir, shimDir, '/usr/local/bin', '/usr/bin'].join(sep));
      expect(() => accessSync(path.join(shimDir, 'rm'), constants.X_OK)).not.toThrow();
    },
  );

  it('keeps managed bin on win32 and strips inherited shimDir when guard is disabled', () => {
    const dataDir = process.platform === 'win32' ? 'C:\\runtime\\data' : '/runtime/data';
    const binDir = resolveManagedBinDir(dataDir);
    const shimDir = resolveRmShimDir(dataDir);
    let guardEnabled = true;
    const policy = resolveAgentBashEnvPolicy(dataDir, 'win32', () => guardEnabled);

    const enabled = sanitizeBashSubprocessEnv(
      { PATH: ['/usr/bin', shimDir].join(sep) },
      policy,
    ).env;
    expect(enabled.PATH).toBe([binDir, '/usr/bin', shimDir].join(sep));

    guardEnabled = false;
    const disabled = sanitizeBashSubprocessEnv(
      { PATH: [binDir, '/usr/bin', shimDir].join(sep) },
      policy,
    ).env;
    expect(disabled.PATH).toBe([binDir, '/usr/bin'].join(sep));
  });
});
