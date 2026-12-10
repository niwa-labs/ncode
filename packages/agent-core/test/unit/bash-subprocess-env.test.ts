import { describe, expect, it } from 'vitest';

import {
  createBashEnvSpawnHook,
  resolveBashEnvPolicy,
  sanitizeBashSubprocessEnv,
} from '../../src/bash-subprocess-env.js';

const providerEnv = {
  MCODE_PROVIDER_API_KEY: 'synthetic-provider-value',
  INPUT_MCODE_PROVIDER_API_KEY: 'synthetic-input-value',
  MCODE_PROVIDER_BASE_URL: 'https://provider.example.invalid',
  MCODE_PROVIDER_MODEL: 'synthetic-model',
  CUSTOM_PROVIDER_API_KEY: 'synthetic-custom-value',
  GH_TOKEN: 'synthetic-gh-value',
  GITHUB_TOKEN: 'synthetic-github-value',
  NPM_TOKEN: 'synthetic-npm-value',
};

describe('bash subprocess default provider credentials', () => {
  it.each([{ CI: 'true' }, { GITHUB_ACTIONS: 'true' }, { MAVIS_BASH_ENV_SANITIZE: 'scrub' }])(
    'scrubs both provider key names using policy %j',
    (markers) => {
      const original = { ...providerEnv, ...markers };
      const policy = resolveBashEnvPolicy(undefined, original);
      expect(policy.mode).toBe('scrub');
      const { env, removed } = sanitizeBashSubprocessEnv(original, policy);
      const { MCODE_PROVIDER_API_KEY, INPUT_MCODE_PROVIDER_API_KEY, ...preserved } = original;
      expect(env).toEqual(preserved);
      expect(removed).toEqual(['INPUT_MCODE_PROVIDER_API_KEY', 'MCODE_PROVIDER_API_KEY']);
      expect(original.MCODE_PROVIDER_API_KEY).toBe(MCODE_PROVIDER_API_KEY);
      expect(original.INPUT_MCODE_PROVIDER_API_KEY).toBe(INPUT_MCODE_PROVIDER_API_KEY);
    },
  );

  it('applies scrub to the actual spawn-hook environment without mutating its input', () => {
    const original = { command: 'echo synthetic', cwd: '.', env: { ...providerEnv } };
    const result = createBashEnvSpawnHook({ mode: 'scrub' })(original);
    expect(result.env).not.toHaveProperty('MCODE_PROVIDER_API_KEY');
    expect(result.env).not.toHaveProperty('INPUT_MCODE_PROVIDER_API_KEY');
    expect(result.command).toBe(original.command);
    expect(original.env).toEqual(providerEnv);
  });

  it('preserves credentials when off is explicitly selected, including in CI', () => {
    const policy = resolveBashEnvPolicy({ mode: 'off' }, { CI: 'true' });
    expect(sanitizeBashSubprocessEnv(providerEnv, policy)).toEqual({
      env: providerEnv,
      removed: [],
    });
  });

  it('continues to strip both provider names in strict mode', () => {
    const { env, removed } = sanitizeBashSubprocessEnv(providerEnv, { mode: 'strict' });
    expect(env).not.toHaveProperty('MCODE_PROVIDER_API_KEY');
    expect(env).not.toHaveProperty('INPUT_MCODE_PROVIDER_API_KEY');
    expect(removed).toContain('MCODE_PROVIDER_API_KEY');
    expect(removed).toContain('INPUT_MCODE_PROVIDER_API_KEY');
    expect(env.MCODE_PROVIDER_MODEL).toBe(providerEnv.MCODE_PROVIDER_MODEL);
    expect(env.MCODE_PROVIDER_BASE_URL).toBe(providerEnv.MCODE_PROVIDER_BASE_URL);
  });

  it('retains the explicit strict allowlist escape hatch', () => {
    const { env } = sanitizeBashSubprocessEnv(providerEnv, {
      mode: 'strict',
      allowlist: ['MCODE_PROVIDER_API_KEY', 'INPUT_MCODE_PROVIDER_API_KEY'],
    });
    expect(env.MCODE_PROVIDER_API_KEY).toBe(providerEnv.MCODE_PROVIDER_API_KEY);
    expect(env.INPUT_MCODE_PROVIDER_API_KEY).toBe(providerEnv.INPUT_MCODE_PROVIDER_API_KEY);
  });
});

describe('bash subprocess PATH management and dynamic policy sources', () => {
  const sep = process.platform === 'win32' ? ';' : ':';
  const managedBin = process.platform === 'win32' ? 'C:\\runtime\\bin' : '/runtime/bin';
  const shimDir = process.platform === 'win32' ? 'C:\\runtime\\shims' : '/runtime/shims';
  const userBin = process.platform === 'win32' ? 'C:\\usr\\bin' : '/usr/bin';
  const localBin = process.platform === 'win32' ? 'C:\\local\\bin' : '/usr/local/bin';

  it('moves already-present managed prependPath entries to the front and deduplicates them', () => {
    const original = {
      PATH: [localBin, shimDir, userBin, managedBin, shimDir].join(sep),
    };
    const { env } = sanitizeBashSubprocessEnv(original, {
      mode: 'off',
      prependPath: [managedBin, shimDir, managedBin, 'relative/ignored'],
    });
    expect(env.PATH).toBe([managedBin, shimDir, localBin, userBin].join(sep));
  });

  it('strips named absolute removePath entries while preserving every other PATH entry', () => {
    const trailingSlash = process.platform === 'win32' ? `${shimDir}\\` : `${shimDir}/`;
    const original = {
      PATH: [localBin, trailingSlash, userBin, 'relative/dir'].join(sep),
    };
    const { env } = sanitizeBashSubprocessEnv(original, {
      mode: 'off',
      removePath: [shimDir, 'relative/dir'],
    });
    expect(env.PATH).toBe([localBin, userBin, 'relative/dir'].join(sep));
  });

  it('strips removePath entries from Path casing as well', () => {
    const original = {
      Path: [shimDir, userBin].join(sep),
    };
    const { env } = sanitizeBashSubprocessEnv(original, {
      mode: 'off',
      removePath: [shimDir],
      prependPath: [managedBin],
    });
    expect(env.PATH).toBeUndefined();
    expect(env.Path).toBe([managedBin, userBin].join(sep));
  });

  it('supports live resolveRemovePath and resolvePrependPath toggles on the same policy', () => {
    let guardEnabled = true;
    const policy = resolveBashEnvPolicy({
      mode: 'off',
      resolvePrependPath: () => (guardEnabled ? [managedBin, shimDir] : [managedBin]),
      resolveRemovePath: () => (guardEnabled ? undefined : [shimDir]),
    });

    const first = sanitizeBashSubprocessEnv({ PATH: [userBin, shimDir].join(sep) }, policy);
    expect(first.env.PATH).toBe([managedBin, shimDir, userBin].join(sep));

    guardEnabled = false;
    const second = sanitizeBashSubprocessEnv({ PATH: first.env.PATH }, policy);
    expect(second.env.PATH).toBe([managedBin, userBin].join(sep));
  });

  it('evaluates BashEnvPolicySource callbacks fresh on every sanitize and spawn-hook call', () => {
    let dynamicMode: 'off' | 'scrub' = 'off';
    const source = () => ({
      mode: dynamicMode,
      prependPath: [managedBin],
      removePath: dynamicMode === 'scrub' ? [shimDir] : undefined,
    });
    const hook = createBashEnvSpawnHook(source);

    const first = hook({
      command: 'echo hi',
      cwd: '.',
      env: { PATH: [userBin, shimDir].join(sep), MCODE_PROVIDER_API_KEY: 'secret' },
    });
    expect(first.env.MCODE_PROVIDER_API_KEY).toBe('secret');
    expect(first.env.PATH).toBe([managedBin, userBin, shimDir].join(sep));

    dynamicMode = 'scrub';
    const second = hook({
      command: 'echo hi',
      cwd: '.',
      env: { PATH: [userBin, shimDir].join(sep), MCODE_PROVIDER_API_KEY: 'secret' },
    });
    expect(second.env.MCODE_PROVIDER_API_KEY).toBeUndefined();
    expect(second.env.PATH).toBe([managedBin, userBin].join(sep));
  });
});
