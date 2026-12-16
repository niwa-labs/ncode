import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  getTuiDataDirPath,
  prepareTuiDataDir,
  resolveDefaultTuiDataDir,
} from '../../src/runtime/data-dir.js';

describe('TUI data directory', () => {
  it.each(['dev', 'test', 'staging', 'prod'] as const)(
    'uses ~/.ncode/profiles/default for %s builds',
    (buildEnv) => {
      expect(resolveDefaultTuiDataDir(buildEnv, undefined, () => null)).toBe(
        join(homedir(), '.ncode', 'profiles', 'default'),
      );
    },
  );

  it('uses ~/.ncode/profiles/<name> for named profiles', () => {
    expect(resolveDefaultTuiDataDir('prod', undefined, () => 'smoke')).toBe(
      join(homedir(), '.ncode', 'profiles', 'smoke'),
    );
  });

  it('honors NCODE_HOME when resolving default and named profiles', () => {
    expect(
      resolveDefaultTuiDataDir(
        'prod',
        undefined,
        () => 'smoke',
        undefined,
        { NCODE_HOME: '/srv/ncode-home' },
      ),
    ).toBe(join('/srv/ncode-home', 'profiles', 'smoke'));
  });

  it.each([
    [{}, '/default'],
    [{ NCODE_DATA_DIR: ' ', MINIMAX_DATA_DIR: '  ', MAVIS_DATA_DIR: ' ' }, '/default'],
    [{ NCODE_DATA_DIR: ' /ncode ', MINIMAX_DATA_DIR: '/public', MAVIS_DATA_DIR: '/legacy' }, '/ncode'],
    [{ MINIMAX_DATA_DIR: ' /public ', MAVIS_DATA_DIR: '/legacy' }, '/public'],
    [{ MINIMAX_DATA_DIR: ' ', MAVIS_DATA_DIR: ' /legacy ' }, '/legacy'],
  ])('preserves override precedence for %j', (environment, expected) => {
    expect(getTuiDataDirPath(environment, () => '/default')).toBe(expected);
  });

  it('passes the selected directory to runtime initialization', async () => {
    const configureRuntimeEnvironment = vi.fn();
    await expect(prepareTuiDataDir({
      environment: { NCODE_DATA_DIR: ' /selected ' },
      getBuildEnv: () => 'prod',
      configureRuntimeEnvironment,
    })).resolves.toBe('/selected');
    expect(configureRuntimeEnvironment).toHaveBeenCalledWith({ dataDir: '/selected' });
  });

  describe('explicit profile selector (flag beats env)', () => {
    const originalNcodeProfile = process.env.NCODE_PROFILE;
    const originalEnvProfile = process.env.MINIMAX_PROFILE;

    afterEach(() => {
      if (originalNcodeProfile === undefined) delete process.env.NCODE_PROFILE;
      else process.env.NCODE_PROFILE = originalNcodeProfile;
      if (originalEnvProfile === undefined) delete process.env.MINIMAX_PROFILE;
      else process.env.MINIMAX_PROFILE = originalEnvProfile;
    });

    function prepare(profile?: string) {
      return prepareTuiDataDir({
        environment: {},
        getBuildEnv: () => 'prod',
        configureRuntimeEnvironment: vi.fn(),
        ...(profile === undefined ? {} : { profile }),
      });
    }

    it.each([
      ['default', join('.ncode', 'profiles', 'default')],
      ['cedar', join('.ncode', 'profiles', 'cedar')],
    ])('resolves profile %j to %s while the environment selects cedar', async (profile, relPath) => {
      process.env.NCODE_PROFILE = 'cedar';
      await expect(prepare(profile)).resolves.toBe(join(homedir(), relPath));
    });

    it('prefers NCODE_PROFILE over legacy MINIMAX_PROFILE when the selector is absent', async () => {
      process.env.NCODE_PROFILE = 'cedar';
      process.env.MINIMAX_PROFILE = 'legacy';
      await expect(prepare()).resolves.toBe(join(homedir(), '.ncode', 'profiles', 'cedar'));
    });

    it('keeps the legacy environment profile when NCODE_PROFILE and selector are absent', async () => {
      delete process.env.NCODE_PROFILE;
      process.env.MINIMAX_PROFILE = 'cedar';
      await expect(prepare()).resolves.toBe(join(homedir(), '.ncode', 'profiles', 'cedar'));
    });

    it('falls back to the default directory without an environment profile', async () => {
      delete process.env.NCODE_PROFILE;
      delete process.env.MINIMAX_PROFILE;
      await expect(prepare()).resolves.toBe(join(homedir(), '.ncode', 'profiles', 'default'));
    });
  });
});
