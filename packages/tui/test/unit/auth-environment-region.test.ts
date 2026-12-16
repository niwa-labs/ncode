import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  detectDefaultRegionFromTimeZone,
  isMainlandChinaTimeZone,
} from '@mavis/shared/env';
import { readRuntimeRegion, resolveMcodeAuthEnvironment } from '../../src/auth/environment.js';
import { createDefaultMcodeAuthApplication } from '../../src/auth/factory.js';
import {
  getOrderedLoginRegions,
  TuiLoginRegionPicker,
} from '../../src/tui/features/auth/login-region-picker.js';
import {
  createFakeOAuthSessionRecorder,
  type CapturedSharedAuthSession,
} from '../helpers/fake-oauth-session.js';

describe('resolveMcodeAuthEnvironment region', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('maps MAVIS_REGION=en to the en region', () => {
    vi.stubEnv('MAVIS_REGION', 'en');
    expect(resolveMcodeAuthEnvironment().region).toBe('en');
  });

  it('maps MAVIS_REGION=cn to the cn region', () => {
    vi.stubEnv('MAVIS_REGION', 'cn');
    expect(resolveMcodeAuthEnvironment().region).toBe('cn');
  });

  it.each([[undefined], [''], ['us']] as const)(
    'falls back to cn in Mainland China timezones when MAVIS_REGION is %s',
    (value) => {
      vi.stubEnv('NCODE_REGION', undefined);
      vi.stubEnv('MAVIS_REGION', value);
      vi.stubEnv('TZ', 'Asia/Shanghai');
      expect(resolveMcodeAuthEnvironment().region).toBe('cn');
    },
  );

  it.each([[undefined], [''], ['us']] as const)(
    'falls back to en outside Mainland China timezones when MAVIS_REGION is %s',
    (value) => {
      vi.stubEnv('NCODE_REGION', undefined);
      vi.stubEnv('MAVIS_REGION', value);
      vi.stubEnv('TZ', 'Europe/Moscow');
      expect(resolveMcodeAuthEnvironment().region).toBe('en');
    },
  );

  it('maps Mainland China IANA timezones to cn and all other timezones (including UTC+8 outside Mainland China) to en', () => {
    expect(isMainlandChinaTimeZone('Asia/Shanghai')).toBe(true);
    expect(isMainlandChinaTimeZone(':Asia/Shanghai')).toBe(true);
    expect(isMainlandChinaTimeZone('Asia/Urumqi')).toBe(true);
    expect(isMainlandChinaTimeZone('PRC')).toBe(true);
    expect(isMainlandChinaTimeZone('Asia/Hong_Kong')).toBe(false);
    expect(isMainlandChinaTimeZone('Asia/Singapore')).toBe(false);
    expect(isMainlandChinaTimeZone('Europe/Moscow')).toBe(false);
    expect(isMainlandChinaTimeZone('UTC')).toBe(false);
    expect(detectDefaultRegionFromTimeZone('Asia/Shanghai')).toBe('cn');
    expect(detectDefaultRegionFromTimeZone('Europe/Moscow')).toBe('en');
    expect(detectDefaultRegionFromTimeZone('Asia/Taipei')).toBe('en');
  });

  it('prioritizes Global first in the login region picker outside Mainland China and China first inside Mainland China', () => {
    vi.stubEnv('NCODE_REGION', undefined);
    vi.stubEnv('MAVIS_REGION', undefined);
    vi.stubEnv('TZ', 'Europe/Moscow');
    expect(getOrderedLoginRegions().map((entry) => entry.value)).toEqual(['en', 'cn']);

    const selectedGlobal: string[] = [];
    const globalPicker = new TuiLoginRegionPicker(
      (region) => selectedGlobal.push(region),
      () => undefined,
    );
    globalPicker.handleInput('\r');
    expect(selectedGlobal).toEqual(['en']);

    vi.stubEnv('TZ', 'Asia/Shanghai');
    expect(getOrderedLoginRegions().map((entry) => entry.value)).toEqual(['cn', 'en']);

    const selectedChina: string[] = [];
    const chinaPicker = new TuiLoginRegionPicker(
      (region) => selectedChina.push(region),
      () => undefined,
    );
    chinaPicker.handleInput('\r');
    expect(selectedChina).toEqual(['cn']);
  });

  it('lets an explicit runtimeRegion beat MAVIS_REGION', () => {
    vi.stubEnv('MAVIS_REGION', 'en');
    expect(resolveMcodeAuthEnvironment({ runtimeRegion: 'cn' }).region).toBe('cn');
  });

  it('parses only the known regions', () => {
    expect(readRuntimeRegion('en')).toBe('en');
    expect(readRuntimeRegion('cn')).toBe('cn');
    expect(readRuntimeRegion(undefined)).toBeUndefined();
    expect(readRuntimeRegion('us')).toBeUndefined();
  });
});

describe('createDefaultMcodeAuthApplication region', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('resolves the prod/en scope and the en account origin under MAVIS_REGION=en', async () => {
    vi.stubEnv('MAVIS_REGION', 'en');
    vi.stubEnv('MAVIS_BUILD_ENV', 'prod');
    const dataDir = await mkdtemp(join(tmpdir(), 'mcode-auth-region-'));
    const captured: CapturedSharedAuthSession[] = [];
    try {
      const application = createDefaultMcodeAuthApplication({
        dataDir,
        createSharedSession: createFakeOAuthSessionRecorder(captured),
      });

      // The logout URL is built from the resolved scope, so it pins prod/en.
      await expect(application.logout()).resolves.toMatchObject({
        logoutUrl: expect.stringContaining('https://agent.minimax.io'),
      });
      expect(captured[0]).toMatchObject({ region: 'en', buildEnv: 'prod' });
      expect(captured[0]?.oauthEndpoints?.deviceAuthorizationEndpoint).toBe(
        'https://account.minimax.io/oauth2/device/code',
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
