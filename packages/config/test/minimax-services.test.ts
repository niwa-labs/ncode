import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAgentBuiltinToolEnabled, resolveAgentCapabilities } from '../src/agent-capabilities.js';
import { resolveConfigFromRaw } from '../src/config.js';
import {
  coordinatorMayUseMinimaxAccount,
  isSkillWithinMinimaxServices,
  linkSessionMinimaxServices,
  mayUseAccountTools,
  readSessionMinimaxServices,
  readToolSettings,
  recordSessionMinimaxServices,
  releaseSessionMinimaxServices,
  resolveDefaultMinimaxServicesAccess,
  resolveMinimaxServicesAccess,
  setSessionMinimaxServicesOverride,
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

  it('puts the choice of a launch before the environment and the config file', () => {
    const access = (sessionId: string, value?: string, enabled?: boolean) =>
      resolveMinimaxServicesAccess({
        providerId: CUSTOM,
        sessionId,
        config: { minimaxServices: { enabled } },
        env: { NCODE_MINIMAX_SERVICES: value },
      }).account;
    setSessionMinimaxServicesOverride('launched', true);
    linkSessionMinimaxServices('child', 'launched');
    linkSessionMinimaxServices('grandchild', 'child');
    expect(access('launched', '0', false)).toBe(true);
    expect(access('grandchild', '0', false)).toBe(true);
    expect(access('other', '0', false)).toBe(false);

    setSessionMinimaxServicesOverride('launched', false);
    expect(access('launched', '1', true)).toBe(false);
    expect(access('grandchild', '1', true)).toBe(false);

    // Resumed without the flag: the saved choice is back, whatever the parent was launched with.
    setSessionMinimaxServicesOverride('child', undefined);
    expect(access('child', undefined, true)).toBe(true);
    releaseSessionMinimaxServices('launched');
    expect(access('launched', undefined, true)).toBe(true);
  });

  it('takes away the tools of a group that is off, on every model', () => {
    const narrowed = (toolGroups: Record<string, boolean>, providerId = 'minimax') =>
      withMinimaxServicesAccess(
        resolveAgentCapabilities(),
        resolveMinimaxServicesAccess({ providerId, config: { toolGroups }, env: {} }),
      );
    expect(narrowed({ webSearch: false }).features.webSearch).toBe(false);
    expect(narrowed({ webSearch: false }).builtinTools).toBeUndefined();
    expect(narrowed({ media: false }).builtinTools).toEqual([]);
    expect(narrowed({ subagents: false }).features.delegation).toBe(false);
    const pages = narrowed({ webFetch: false });
    expect(isAgentBuiltinToolEnabled(pages, 'web_fetch')).toBe(false);
    expect(isAgentBuiltinToolEnabled(pages, 'read')).toBe(true);
    expect(isSkillWithinMinimaxServices('x-link-reader', pages.minimaxServices)).toBe(false);
    const cloud = narrowed({ cloudTools: false });
    expect(isAgentBuiltinToolEnabled(cloud, 'website_deploy')).toBe(false);
    expect(mayUseAccountTools(cloud.minimaxServices)).toBe(false);
    // Permission checks and reviews are not tools, so they stay.
    expect(cloud.minimaxServices?.account).toBe(true);
    // A group that is on gives a custom model no access to MiniMax.
    expect(narrowed({ webSearch: true }, CUSTOM).features.webSearch).toBe(false);
    expect(narrowed({}).minimaxServices).toBeUndefined();
  });

  it('reads the saved groups and says where the MiniMax choice comes from', () => {
    const config = resolveConfigFromRaw(
      { toolGroups: { media: false, webFetch: 'no', future: false } },
      '/tmp/minimax-services',
    );
    expect(config.toolGroups).toEqual({ media: false });
    expect(readToolSettings(config, undefined, {})).toEqual({
      minimaxServices: { enabled: false, saved: false, source: 'config' },
      groups: { webSearch: true, media: false, cloudTools: true, webFetch: true, subagents: true },
    });
    expect(
      readToolSettings(config, undefined, { NCODE_MINIMAX_SERVICES: '1' }).minimaxServices,
    ).toEqual({ enabled: true, saved: false, source: 'environment' });
  });
});
