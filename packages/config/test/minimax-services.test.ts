import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAgentCapabilities } from '../src/agent-capabilities.js';
import { resolveConfigFromRaw } from '../src/config.js';
import {
  coordinatorMayUseMinimaxAccount,
  isSkillWithinMinimaxServices,
  readSessionMinimaxServices,
  recordSessionMinimaxServices,
  resolveDefaultMinimaxServicesAccess,
  resolveMinimaxServicesAccess,
  withMinimaxServicesAccess,
} from '../src/minimax-services.js';

const ALL = { account: true, matrix: true };
const NONE = { account: false, matrix: false };
const CUSTOM = 'custom_provider:fixture';

afterEach(() => vi.unstubAllEnvs());

describe('MiniMax services access', () => {
  it.each([
    // provider, environment, config key, expected
    ['minimax', undefined, undefined, true],
    ['minimax', '0', false, true],
    ['minimax_api', undefined, undefined, true],
    [CUSTOM, undefined, undefined, false],
    ['openai-codex', undefined, undefined, false],
    [undefined, undefined, undefined, false],
    [CUSTOM, undefined, true, true],
    [CUSTOM, undefined, false, false],
    [CUSTOM, '1', undefined, true],
    [CUSTOM, ' ON ', false, true],
    [CUSTOM, '0', true, false],
    [CUSTOM, 'maybe', true, true],
    [CUSTOM, 'maybe', undefined, false],
    [CUSTOM, '', true, true],
  ])('provider %s, env %s, config %s: %s', (providerId, value, enabled, expected) => {
    expect(
      resolveMinimaxServicesAccess({
        providerId,
        config: { minimaxServices: { enabled } },
        env: { NCODE_MINIMAX_SERVICES: value },
      }),
    ).toEqual(expected ? ALL : NONE);
  });

  it('treats a Matrix endpoint of the user as a choice for Matrix tools only', () => {
    expect(
      resolveMinimaxServicesAccess({
        providerId: CUSTOM, config: {}, ownMatrixEndpoint: true, env: {},
      }),
    ).toEqual({ account: false, matrix: true });
  });

  it('reads only a boolean from the config file', () => {
    const read = (value: unknown) =>
      resolveConfigFromRaw({ minimaxServices: value }, '/tmp/minimax-services').minimaxServices;
    expect(read({ enabled: true })).toEqual({ enabled: true });
    expect(read({ enabled: false })).toEqual({ enabled: false });
    expect(read({ enabled: 'true' })?.enabled).toBeUndefined();
    expect(read(undefined)?.enabled).toBeUndefined();
  });

  it('lets the default model decide outside a Turn', () => {
    vi.stubEnv('NCODE_MINIMAX_SERVICES', '');
    expect(resolveDefaultMinimaxServicesAccess({})).toEqual(ALL);
    expect(resolveDefaultMinimaxServicesAccess({ defaultModel: 'minimax/MiniMax-M3' })).toEqual(ALL);
    expect(resolveDefaultMinimaxServicesAccess({ defaultModel: `${CUSTOM}/m` })).toEqual(NONE);
  });

  it('narrows capabilities only when something is off limits', () => {
    const capabilities = resolveAgentCapabilities();
    expect(withMinimaxServicesAccess(capabilities, ALL)).toBe(capabilities);
    expect(withMinimaxServicesAccess(capabilities, NONE)).toMatchObject({
      builtinTools: [], features: { webSearch: false }, minimaxServices: NONE,
    });
    const own = withMinimaxServicesAccess(capabilities, { account: false, matrix: true });
    expect(own.builtinTools).toEqual(capabilities.builtinTools);
    expect(own.features.webSearch).toBe(capabilities.features.webSearch);
  });

  it('keeps Skills that need no MiniMax account', () => {
    for (const name of ['mcode-tools-master', 'deploy-website', 'edit-deployed-website']) {
      expect(isSkillWithinMinimaxServices(name, NONE)).toBe(false);
      expect(isSkillWithinMinimaxServices(name, undefined)).toBe(true);
    }
    expect(isSkillWithinMinimaxServices('skill-creator', NONE)).toBe(true);
  });

  it('lets a coordinator use the account only while all of its Sessions may', () => {
    vi.stubEnv('NCODE_MINIMAX_SERVICES', '');
    expect(coordinatorMayUseMinimaxAccount({ defaultModel: `${CUSTOM}/m` })).toBe(false);
    expect(coordinatorMayUseMinimaxAccount({})).toBe(true);
    recordSessionMinimaxServices('own', NONE);
    expect(coordinatorMayUseMinimaxAccount({})).toBe(true);
    recordSessionMinimaxServices('root', ALL, true);
    recordSessionMinimaxServices('task', NONE, true);
    expect(coordinatorMayUseMinimaxAccount({})).toBe(false);
    recordSessionMinimaxServices('task', ALL, true);
    expect(coordinatorMayUseMinimaxAccount({})).toBe(true);
    expect(readSessionMinimaxServices('own')).toEqual(NONE);
    expect(readSessionMinimaxServices('unknown')).toBeUndefined();
  });
});
