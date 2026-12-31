import { describe, expect, it } from 'vitest';

import {
  readBrowserUseBuiltinSkillAsset,
  readBrowserUseProgramSkillAsset,
  withBrowserToolName,
} from './assets/browser-skill-asset.js';

describe('browser-skill-asset variants', () => {
  it('builds the plain and program variants for every provider and for one surface', () => {
    const full = readBrowserUseBuiltinSkillAsset();
    expect(full.name).toBe('control-in-app-browser');
    expect(full.title).toBe('Control In-App Browser');
    expect(full.content).toContain('## Scripted Input With run_script');
    expect(full.content).toContain('## Start With Inspect');
    expect(full.content).toContain('mark_tab');

    const program = readBrowserUseProgramSkillAsset();
    const headless = readBrowserUseProgramSkillAsset({ provider: 'native-headless-chrome' });
    for (const variant of [program, headless]) {
      expect(variant.content).toContain('## Browser Programs');
      expect(variant.content).toContain('### Library Declarations');
      expect(variant.content).not.toContain('## Scripted Input With run_script');
    }
    // One provider reads only its own sections, once per runtime.
    expect(headless.content.length).toBeLessThan(program.content.length);
    expect(readBrowserUseProgramSkillAsset({ provider: 'native-headless-chrome' })).toBe(headless);
  });

  it('rewrites browser tool-call references for renamed host tools while keeping browser.page() intact', () => {
    const program = readBrowserUseProgramSkillAsset();
    const renamed = withBrowserToolName(program.content, 'mcp_browser');

    expect(renamed).toContain('## Browser Programs');
    expect(renamed).toContain('tools.mcp_browser(');
    expect(renamed).toContain('browser.page()');
    expect(renamed).toContain('`mcp_browser`');
  });
});
