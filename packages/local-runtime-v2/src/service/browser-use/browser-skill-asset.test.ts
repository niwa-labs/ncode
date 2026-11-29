import { describe, expect, it } from 'vitest';

import {
  appendBrowserProgramsSection,
  appendDeferredMcpBrowserHostNote,
  readBrowserUseBuiltinSkillAsset,
  readBrowserUseProgramBuiltinSkillAsset,
  readBrowserUseShortBuiltinSkillAsset,
} from './browser-skill-asset.js';

describe('browser-skill-asset variants', () => {
  it('builds all 4 built-in variants (full, short, program, program-short) cleanly', () => {
    const full = readBrowserUseBuiltinSkillAsset();
    const short = readBrowserUseShortBuiltinSkillAsset();
    const program = readBrowserUseProgramBuiltinSkillAsset(false);
    const programShort = readBrowserUseProgramBuiltinSkillAsset(true);

    expect(full.name).toBe('control-in-app-browser');
    expect(full.content).toContain('## Scripted Input With run_script');
    expect(full.content).toContain('## Controlled Tabs And Retention');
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

  it('appends Browser Programs section for renamed tools and deferred MCP host note', () => {
    const base = [
      '# Custom Browser Skill',
      '',
      '## Start With Inspect',
      'Inspect first.',
      '',
      '- Arbitrary JavaScript execution is unavailable and must not be simulated through another tool.',
      '',
    ].join('\n');

    const withPrograms = appendBrowserProgramsSection(base, 'mcp_browser');
    expect(withPrograms).toContain('## Browser Programs');
    expect(withPrograms).toContain('tools.mcp_browser(');
    expect(withPrograms).toContain("Page JavaScript runs only through a program's `page.evaluate` family");

    const withHostNote = appendDeferredMcpBrowserHostNote(withPrograms);
    expect(withHostNote).toContain('Host note for this app: `mcp_browser` is loaded on demand');
  });
});
