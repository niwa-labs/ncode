import { describe, expect, it } from 'vitest';

import {
  parseBrowserConfig,
  resolveBrowserReadV2,
  resolveBrowserScreenshotPtcAuto,
  resolveCompactInspect,
  resolveBetaFeature,
} from '../src/index.js';

describe('browser config switches', () => {
  it('parses chromePath, headless, screenshot.ptcAuto, and compactInspect', () => {
    expect(parseBrowserConfig(undefined)).toEqual({});
    expect(parseBrowserConfig([])).toEqual({});
    expect(
      parseBrowserConfig({
        chromePath: '  /usr/bin/chrome  ',
        headless: false,
        screenshot: { ptcAuto: false },
        compactInspect: false,
      }),
    ).toEqual({
      chromePath: '/usr/bin/chrome',
      headless: false,
      screenshot: { ptcAuto: false },
      compactInspect: false,
    });
    expect(
      parseBrowserConfig({
        chromePath: '   ',
        headless: 'false',
        screenshot: { ptcAuto: 'yes' },
        compactInspect: 1,
      }),
    ).toEqual({});
  });

  it('resolves ARCHON_BETA_BROWSER_READ_V2 over config beta.browserReadV2', () => {
    expect(resolveBrowserReadV2(undefined, {})).toBe(false);
    expect(resolveBrowserReadV2(true, {})).toBe(true);
    expect(resolveBrowserReadV2(false, { ARCHON_BETA_BROWSER_READ_V2: '1' })).toBe(true);
    expect(resolveBrowserReadV2(true, { ARCHON_BETA_BROWSER_READ_V2: 'off' })).toBe(false);
    expect(resolveBrowserReadV2(true, { ARCHON_BETA_BROWSER_READ_V2: 'invalid' })).toBe(true);
  });

  it('resolves ARCHON_BROWSER_COMPACT_INSPECT defaulting to true', () => {
    expect(resolveCompactInspect(undefined, {})).toBe(true);
    expect(resolveCompactInspect(false, {})).toBe(false);
    expect(resolveCompactInspect(false, { ARCHON_BROWSER_COMPACT_INSPECT: 'true' })).toBe(true);
    expect(resolveCompactInspect(true, { ARCHON_BROWSER_COMPACT_INSPECT: '0' })).toBe(false);
  });

  it('resolves browser.screenshot.ptcAuto defaulting to true', () => {
    expect(resolveBrowserScreenshotPtcAuto(undefined)).toBe(true);
    expect(resolveBrowserScreenshotPtcAuto({})).toBe(true);
    expect(resolveBrowserScreenshotPtcAuto({ ptcAuto: false })).toBe(false);
    expect(resolveBrowserScreenshotPtcAuto({ ptcAuto: true })).toBe(true);
  });

  it('defines beta.browserReadV2 default OFF and configurable online', () => {
    expect(resolveBetaFeature('browserReadV2', undefined, { buildEnv: 'prod' })).toBe(false);
    expect(resolveBetaFeature('browserReadV2', true, { buildEnv: 'prod' })).toBe(true);
  });
});
