import { describe, expect, it } from 'vitest';

import {
  readBrowserUseBuiltinSkillAsset,
  readBrowserUseProgramSkillAsset,
  readBrowserUseShortSkillAsset,
  withBrowserToolName,
} from './assets/browser-skill-asset.js';

describe('browser-skill-asset variants', () => {
  it('builds all 4 built-in variants (full, short, program, program-short) cleanly', () => {
    const full = readBrowserUseBuiltinSkillAsset();
    const short = readBrowserUseShortSkillAsset();
    const program = readBrowserUseProgramSkillAsset(false);
    const programShort = readBrowserUseProgramSkillAsset(true);

    expect(full.name).toBe('control-in-app-browser');
    expect(full.title).toBe('Control In-App Browser');
    expect(full.content).toContain('## Scripted Input With run_script');
    expect(full.content).toContain('## Start With Inspect');
    expect(full.content).toContain('mark_tab');

    expect(short.content.length).toBeLessThan(full.content.length);
    expect(short.content).toContain('references/browser-details.md');

    for (const variant of [program, programShort]) {
      expect(variant.content).toContain('## Browser Programs');
      expect(variant.content).toContain('### Library Declarations');
      expect(variant.content).toContain('### Short Examples');
      expect(variant.content).not.toContain('## Scripted Input With run_script');
      expect(variant.content).toContain('A single step reads page data with `query`; a program reads with its locators:');
      expect(variant.content).toContain('On Electron, a `run_script` program works on your current HTTP(S) web page or Mini App tab.');
    }
    expect(programShort.content.length).toBeLessThan(program.content.length);
  });

  it('rewrites browser tool-call references for renamed host tools while keeping browser.page() intact', () => {
    const program = readBrowserUseProgramSkillAsset(false);
    const renamed = withBrowserToolName(program.content, 'mcp_browser');

    expect(renamed).toContain('## Browser Programs');
    expect(renamed).toContain('tools.mcp_browser(');
    expect(renamed).toContain('browser.page()');
    expect(renamed).toContain('`mcp_browser`');
  });
});
