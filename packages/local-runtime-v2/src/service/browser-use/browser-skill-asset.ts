import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import yaml from 'yaml';
import {
  BROWSER_PROGRAM_DECLARATIONS,
  BROWSER_PROGRAM_EXAMPLES,
  CONTROL_IN_APP_BROWSER_SKILL_NAME,
} from '@mavis/agent-tools/desktop';

import type { BrowserUseBuiltinSkillDescriptor } from './contracts.js';

const SCRIPTED_INPUT_HEADING = '## Scripted Input With run_script\n';
const SCREENSHOT_VISIBILITY_HEADING = '## Screenshot Visibility Boundary\n';
const START_WITH_INSPECT_HEADING = '## Start With Inspect\n';

const PROGRAM_LIBRARY_APPENDIX = `### Library Declarations

\`\`\`ts
${BROWSER_PROGRAM_DECLARATIONS}
\`\`\`

### Short Examples

\`\`\`js
${BROWSER_PROGRAM_EXAMPLES}
\`\`\`
`;

const PROGRAM_PAGE_JS_SAFETY_RULE = `- Page JavaScript runs only through a program's \`page.evaluate\` family under "Page JavaScript"
  above. Never simulate JavaScript execution through another tool.
`;

const LEGACY_NO_JS_SAFETY_RULE = `- Arbitrary JavaScript execution is unavailable and must not be simulated through another tool.
`;

const PROGRAM_SKILL_REPLACEMENTS: readonly (readonly [string, string])[] = [
  [
    'Read page data with `query`, not a `run_script` that reads the DOM:\n',
    'A single step reads page data with `query`; a program reads with its locators:\n',
  ],
  [
    '- Arbitrary JavaScript execution is unavailable outside `run_script`: when the active provider\n  exposes `run_script`, page JavaScript runs only through its `page.evaluate` under the evidence\n  rules above; otherwise it is unavailable entirely. Never simulate JavaScript execution through\n  another tool.\n',
    PROGRAM_PAGE_JS_SAFETY_RULE,
  ],
  [
    'When this turn exposes Browser only inside `run_code`, "one at a time" means awaiting each Browser\ncall in order inside the program, not one model response per action. Put one whole bounded step in a\nsingle program: fill the related fields, type a search term with `observe.waitForText`, click the\nmatching option from that observation, and read the form back. Check',
    'Single-step Browser calls inside `run_code` run one at a time; Browser Programs above says what\nbelongs in one program. Check',
  ],
  [
    'Use [run_script](#scripted-input-with-run_script)\nfor multi-step input or page checks.',
    'Use a `run_script` program (Browser Programs below)\nfor multi-step input or page checks.',
  ],
  [
    'including\nthe writes of a Browser program)',
    'including\nthe writes of a Browser program; a program takes control as "Pages And Control" in\nBrowser Programs says)',
  ],
  [
    'On Electron, `run_script` works on your current HTTP(S) web page or Mini App tab. It uses the same\n`page` API, real keyboard/mouse input, screenshots, timeout and input release as the headless provider.\n',
    'On Electron, a `run_script` program works on your current HTTP(S) web page or Mini App tab. A\nprogram cannot open a Mini App: open it with the single-step `open_tab` first (it becomes the\ntab you control), then use `browser.page()`.\n',
  ],
];

const DEFERRED_MCP_BROWSER_HOST_NOTE =
  'Host note for this app: `mcp_browser` is loaded on demand and is not in your tool list. Load it with `tool_search` using the exact name `mcp_browser`, then call it through `mcp_invoke` (inside `run_code`: `await tools.mcp_browser({ action, input })`). This note overrides any statement above that `mcp_browser` is in `tools[]`, that Browser control is unavailable when it is not listed, or that the client must be updated.';

let cachedFull: BrowserUseBuiltinSkillDescriptor | undefined;
let cachedShort: BrowserUseBuiltinSkillDescriptor | undefined;
let cachedProgram: BrowserUseBuiltinSkillDescriptor | undefined;
let cachedProgramShort: BrowserUseBuiltinSkillDescriptor | undefined;
let cachedProgramsSection: string | undefined;

/** Reads the package-owned Browser Skill and fails closed when packaging is incomplete. */
export function readBrowserUseBuiltinSkillAsset(): BrowserUseBuiltinSkillDescriptor {
  cachedFull ??= loadBrowserUseBuiltinSkillAsset();
  return cachedFull;
}

/** Reads the compact-inspect shortened variant of the built-in Browser Skill. */
export function readBrowserUseShortBuiltinSkillAsset(): BrowserUseBuiltinSkillDescriptor {
  cachedShort ??= buildShortSkillVariant();
  return cachedShort;
}

/** Reads the Browser Programs variant (`program` or `program-short`) of the built-in Skill. */
export function readBrowserUseProgramBuiltinSkillAsset(
  short = false,
): BrowserUseBuiltinSkillDescriptor {
  if (short) {
    cachedProgramShort ??= buildProgramSkillVariant(readBrowserUseShortBuiltinSkillAsset());
    return cachedProgramShort;
  }
  cachedProgram ??= buildProgramSkillVariant(readBrowserUseBuiltinSkillAsset());
  return cachedProgram;
}

/** Inject the Browser Programs section into an external/plugin Browser Skill body. */
export function appendBrowserProgramsSection(content: string, toolName: string): string {
  const section = readBrowserProgramsSection()
    .replaceAll('`browser({', `\`${toolName}({`)
    .replaceAll('tools.browser(', `tools.${toolName}(`)
    .replaceAll('"query": "browser"', `"query": "${toolName}"`);
  const insertAt = content.indexOf(START_WITH_INSPECT_HEADING);
  const merged =
    insertAt < 0
      ? `${content.trimEnd()}\n\n${section}`
      : `${content.slice(0, insertAt)}${section}\n${content.slice(insertAt)}`;
  return merged.replace(LEGACY_NO_JS_SAFETY_RULE, PROGRAM_PAGE_JS_SAFETY_RULE);
}

/** Append the deferred MCP Browser host note when `mcp_browser` is loaded on demand. */
export function appendDeferredMcpBrowserHostNote(content: string): string {
  return `${content.trimEnd()}\n\n${DEFERRED_MCP_BROWSER_HOST_NOTE}\n`;
}

function readBrowserProgramsSection(): string {
  if (cachedProgramsSection === undefined) {
    const programsPath = join(
      dirname(resolveBrowserUseSkillAssetPath()),
      'references',
      'browser-programs.md',
    );
    const body = readFileSync(programsPath, 'utf8').trimEnd();
    cachedProgramsSection = `${body}\n\n${PROGRAM_LIBRARY_APPENDIX}`;
  }
  return cachedProgramsSection;
}

function buildShortSkillVariant(): BrowserUseBuiltinSkillDescriptor {
  const base = readBrowserUseBuiltinSkillAsset();
  const shortPath = join(
    dirname(resolveBrowserUseSkillAssetPath()),
    'references',
    'skill-short.md',
  );
  const sections = readFileSync(shortPath, 'utf8')
    .split(/^(?=## )/mu)
    .filter((section) => section.startsWith('## '));
  const content = sections.reduce((current, section) => {
    const headingLine = section.slice(0, section.indexOf('\n') + 1);
    const start = requireSubstringIndex(current, `\n${headingLine}`) + 1;
    const end = requireSubstringIndex(current.slice(start), '\n## ') + start;
    return `${current.slice(0, start)}${section.trimEnd()}\n${current.slice(end)}`;
  }, base.content);
  return Object.freeze({
    ...base,
    content,
  });
}

function buildProgramSkillVariant(
  base: BrowserUseBuiltinSkillDescriptor,
): BrowserUseBuiltinSkillDescriptor {
  const programs = readBrowserProgramsSection();
  const scriptStart = requireSubstringIndex(base.content, SCRIPTED_INPUT_HEADING);
  const scriptEnd = requireSubstringIndex(base.content, SCREENSHOT_VISIBILITY_HEADING);
  const withoutLegacyScript = base.content.slice(0, scriptStart) + base.content.slice(scriptEnd);
  const inspectStart = requireSubstringIndex(withoutLegacyScript, START_WITH_INSPECT_HEADING);
  const withPrograms = `${withoutLegacyScript.slice(0, inspectStart)}${programs}\n${withoutLegacyScript.slice(inspectStart)}`;
  const content = PROGRAM_SKILL_REPLACEMENTS.reduce((current, [target, replacement]) => {
    requireSubstringIndex(current, target);
    return current.replace(target, replacement);
  }, withPrograms);
  return Object.freeze({
    ...base,
    content,
  });
}

function requireSubstringIndex(text: string, needle: string): number {
  const index = text.indexOf(needle);
  if (index < 0) {
    throw new Error(`Browser Use built-in Skill has no "${needle.trim()}".`);
  }
  return index;
}

function loadBrowserUseBuiltinSkillAsset(): BrowserUseBuiltinSkillDescriptor {
  const location = resolveBrowserUseSkillAssetPath();
  const content = readFileSync(location, 'utf8');
  const frontmatter = parseFrontmatter(content);
  if (frontmatter.name !== CONTROL_IN_APP_BROWSER_SKILL_NAME) {
    throw new Error('Browser Use built-in Skill has an invalid name.');
  }
  const description =
    typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
  if (!description) throw new Error('Browser Use built-in Skill has no description.');
  return Object.freeze({
    name: CONTROL_IN_APP_BROWSER_SKILL_NAME,
    description,
    content,
    location: pathToFileURL(location).href.replace(/^file:/u, 'files:'),
    sourceKind: 'builtin',
  });
}

function resolveBrowserUseSkillAssetPath(): string {
  const relative = join('mavis', 'skills', CONTROL_IN_APP_BROWSER_SKILL_NAME, 'SKILL.md');
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../../assets/agents', relative),
    resolve(here, 'assets/agents', relative),
    resolve(process.cwd(), 'packages/local-runtime-v2/assets/agents', relative),
    resolve(process.cwd(), 'assets/agents', relative),
  ];
  for (const candidate of candidates) {
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      // Continue through source, compiled package, and bundled package layouts.
    }
  }
  throw new Error('Browser Use built-in Skill asset is missing.');
}

function parseFrontmatter(content: string): Readonly<Record<string, unknown>> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
  if (!match) throw new Error('Browser Use built-in Skill has no frontmatter.');
  const value: unknown = yaml.parse(match[1] ?? '');
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Browser Use built-in Skill frontmatter is invalid.');
  }
  return value as Readonly<Record<string, unknown>>;
}
