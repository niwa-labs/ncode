import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  getConfig,
  isAdvisorReleasedInConfig,
  parseAdvisorConfig,
  parseDefaultAdvisorConfig,
  readExplicitBetaFeatureFromFile,
  resetConfig,
  resolveAdvisorSwitch,
  resolveBetaFeature,
  updateLocalDefaultAdvisor,
  withEffectiveAdvisor,
} from '../src/index.js';
import { updateLocalConfigFile } from '../../local-runtime/src/config/update.js';

const tempDirs: string[] = [];
const originalDataDir = process.env.MAVIS_DATA_DIR;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncode-advisor-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetConfig();
  if (originalDataDir === undefined) delete process.env.MAVIS_DATA_DIR;
  else process.env.MAVIS_DATA_DIR = originalDataDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('advisor config & beta flag', () => {
  it('defaults beta.advisor to true online and honors explicit false', () => {
    expect(resolveBetaFeature('advisor', undefined, { buildEnv: 'prod' })).toBe(true);
    expect(resolveBetaFeature('advisor', false, { buildEnv: 'prod' })).toBe(false);
    expect(isAdvisorReleasedInConfig({ beta: { advisor: false } })).toBe(false);
    expect(isAdvisorReleasedInConfig({ beta: { advisor: true } })).toBe(true);
  });

  it('parses advisor and defaultAdvisor safely with bounds validation', () => {
    expect(parseAdvisorConfig({ advisor: { enabled: true } })).toEqual({ enabled: true });
    expect(parseAdvisorConfig({ advisor: { enabled: 'yes' } })).toEqual({});

    expect(
      parseDefaultAdvisorConfig({
        defaultAdvisor: {
          enabled: true,
          model: 'openai/gpt-5',
          thinking: { effort: 'high' },
          contextWindow: 200_000,
        },
      }),
    ).toEqual({
      enabled: true,
      model: 'openai/gpt-5',
      thinking: { effort: 'high' },
      contextWindow: 200_000,
    });

    // Drops invalid model key and out-of-range contextWindow.
    expect(
      parseDefaultAdvisorConfig({
        defaultAdvisor: {
          enabled: true,
          model: 'invalid-without-slash',
          contextWindow: 2_147_483_648,
        },
      }),
    ).toEqual({ enabled: true });

    expect(parseDefaultAdvisorConfig({ defaultAdvisor: { enabled: 'true' } })).toBeUndefined();
  });

  it('resolves advisor switch from explicit flag, custom providers, or advisorRecommended managed models', () => {
    expect(
      resolveAdvisorSwitch({
        advisor: { enabled: false },
        custom_provider: {
          acme: { models: { 'm-1': { enabled: true } } },
        },
      }),
    ).toBe(false);

    expect(
      resolveAdvisorSwitch({
        custom_provider: {
          acme: { models: { 'm-1': { enabled: true } } },
        },
      }),
    ).toBe(true);

    expect(
      resolveAdvisorSwitch(
        {
          provider: {
            minimax: {
              models: {
                'MiniMax-M2.7': { enabled: true, advisorRecommended: true },
              },
            },
          },
        },
        'cn-prod',
      ),
    ).toBe(true);

    expect(
      resolveAdvisorSwitch(
        {
          provider: {
            minimax: {
              models: {
                'MiniMax-M2.7': { enabled: true },
              },
            },
          },
        },
        'cn-prod',
      ),
    ).toBe(false);
  });

  it('computes effective advisor.enabled via withEffectiveAdvisor', () => {
    const released = withEffectiveAdvisor({
      beta: { advisor: true },
      custom_provider: { acme: { models: { 'm-1': { enabled: true } } } },
    });
    expect(released.advisor?.enabled).toBe(true);

    const hidden = withEffectiveAdvisor({
      beta: { advisor: false },
      advisor: { enabled: true },
      custom_provider: { acme: { models: { 'm-1': { enabled: true } } } },
    });
    expect(hidden.advisor?.enabled).toBe(false);
  });

  it('reads explicit beta.advisor from YAML file', () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, 'config.yaml');
    fs.writeFileSync(configPath, 'beta:\n  advisor: false\n', 'utf-8');
    expect(readExplicitBetaFeatureFromFile(configPath, 'advisor')).toBe(false);

    fs.writeFileSync(configPath, 'beta:\n  advisor: true\n', 'utf-8');
    expect(readExplicitBetaFeatureFromFile(configPath, 'advisor')).toBe(true);

    fs.writeFileSync(configPath, 'permissionMode: default\n', 'utf-8');
    expect(readExplicitBetaFeatureFromFile(configPath, 'advisor')).toBeUndefined();
  });

  it('validates and persists advisor.enabled and defaultAdvisor', async () => {
    const dir = makeTempDir();
    process.env.MAVIS_DATA_DIR = dir;
    resetConfig();

    await expect(
      updateLocalConfigFile({ field: 'advisor.enabled', set: 'yes' }),
    ).rejects.toThrow('advisor.enabled must be a boolean');

    await updateLocalConfigFile({ field: 'advisor.enabled', set: true });
    expect(getConfig().advisor?.enabled).toBe(true);

    await expect(
      updateLocalDefaultAdvisor({ enabled: 'yes' as unknown as boolean }),
    ).rejects.toThrow('Invalid default advisor');
    await expect(
      updateLocalDefaultAdvisor({ enabled: true, model: 'no-slash' }),
    ).rejects.toThrow('Invalid default advisor model');
    await expect(
      updateLocalDefaultAdvisor({ enabled: true, model: 'openai/gpt-5', contextWindow: 0 }),
    ).rejects.toThrow('Invalid default advisor context');
    await expect(
      updateLocalDefaultAdvisor({
        enabled: true,
        model: 'openai/gpt-5',
        thinking: { effort: '   ' },
      }),
    ).rejects.toThrow('Invalid default advisor effort');

    const written = await updateLocalDefaultAdvisor({
      enabled: true,
      model: 'openai/gpt-5',
      thinking: { effort: 'medium' },
      contextWindow: 128_000,
    });
    expect(written.config.defaultAdvisor).toEqual({
      enabled: true,
      model: 'openai/gpt-5',
      thinking: { effort: 'medium' },
      contextWindow: 128_000,
    });
  });
});
