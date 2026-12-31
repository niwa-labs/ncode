import Handlebars from 'handlebars';
import yaml from 'yaml';
import {
  AGENT_BUILTIN_TOOL_IDS,
  resolveAdmittedBuiltinToolNames,
  type ResolvedAgentCapabilities,
} from '@mavis/config';
import { roleDirectoryText } from '@mavis/agent-tools/desktop/subagent-roles';
import { formatPtcFileToolList } from '@mavis/agent-tools/ptc';

import type { BuiltinRenderInput } from './definitions.js';

const BUILTIN_HANDLEBARS = Handlebars.create();

/**
 * The file tools this Turn's `run_code` really has, as one English list for the PTC
 * section's first bullet; empty when the Turn has none of them. Handlebars cannot join a
 * conditional list on its own, so this only adapts the template's `tools` object to the
 * capability predicate the shared formatter takes; the section must never name a tool
 * this Turn does not have.
 */
function ptcFileTools(tools: unknown): string {
  return formatPtcFileToolList(
    (name) =>
      typeof tools === 'object' &&
      tools !== null &&
      (tools as Record<string, unknown>)[name] === true,
  );
}

BUILTIN_HANDLEBARS.registerHelper('ptcFileTools', ptcFileTools);

export function createBuiltinPromptContext(
  input: BuiltinRenderInput,
  featurePrompts: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const capabilities: ResolvedAgentCapabilities = input.capabilities;
  const admitted = new Set(
    input.admittedToolNames ?? resolveAdmittedBuiltinToolNames(capabilities),
  );
  const tools = Object.fromEntries(
    AGENT_BUILTIN_TOOL_IDS.map((toolName) => [toolName, admitted.has(toolName)]),
  ) as Record<string, boolean>;
  tools.task =
    capabilities.features.delegation &&
    (input.admittedToolNames === undefined
      ? capabilities.tools === undefined ||
        ['task_query', 'task_output', 'task_stop'].some((name) => admitted.has(name))
      : admitted.has('task'));
  const memoryPolicyAllows =
    input.memoryReadEnabled !== false || input.memoryWriteEnabled !== false;
  const memoryRequested = input.memoryEnabled === true && memoryPolicyAllows;
  tools.memory = input.admittedToolNames === undefined ? memoryRequested : admitted.has('memory');
  const skills = Object.fromEntries(
    (capabilities.skills ?? []).map((skill) => [skill, true]),
  ) as Record<string, boolean>;
  skills.mavis = capabilities.features.mavis;
  return {
    tools,
    persona: capabilities.persona,
    profile: { tui: input.promptProfile === 'tui' },
    features: capabilities.features,
    skills,
    // Keep legacy `coding`/`work` booleans false so strict Handlebars still renders
    // any older saved session template without throwing.
    mode: {
      coding: false,
      work: false,
      tui: true,
    },
    memory: { enabled: memoryRequested && tools.memory && surfaceInteractive(input) },
    cron: { enabled: input.cronEnabled ?? capabilities.features.mavis },
    surface: {
      interactive: surfaceInteractive(input),
      taskChild: input.surface === 'task-child' && input.isForkedTask !== true,
      cli: input.surface === 'cli',
    },
    featurePrompts,
    // Templates must read this only through `lookup` (see _v2/tui/SYSTEM.md.hbs):
    // online prompts are shared by every client version, older contexts have
    // no `ptc`, and strict mode throws on `ptc.enabled` when it is missing.
    ptc: { enabled: input.ptc !== undefined, section: input.ptc?.section ?? '' },
    // Always present (strict mode throws on a missing field): the PTC section reads it
    // to decide whether to name `store`, and no other template uses it.
    ptcStore: input.ptcStoreRequested === true || input.ptcStore === true,
    DATA_DIR: input.dataDirToken ?? '{{DATA_DIR}}',
    ROLE_DIRECTORY: roleDirectoryText(),
  };
}

function surfaceInteractive(input: BuiltinRenderInput): boolean {
  return (
    (input.surface !== 'task-child' || input.isForkedTask === true) &&
    input.interactiveSurface !== false
  );
}

export function renderBuiltinTemplate(
  template: string,
  context: Record<string, unknown>,
  source: string,
): string {
  try {
    return BUILTIN_HANDLEBARS.compile(template, { noEscape: true, strict: true })(context);
  } catch (error) {
    throw new Error(`Invalid V2 built-in Agent prompt ${source}: ${describeError(error)}`, {
      cause: error,
    });
  }
}

export function parseFrontmatter(raw: string): {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(raw);
  if (!match) return { frontmatter: {}, body: raw };
  const parsed = parseYaml(match[1] ?? '');
  return {
    frontmatter:
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {},
    body: raw.slice(match[0].length),
  };
}

export function stripFrontmatter(raw: string): string {
  return parseFrontmatter(raw).body;
}

function parseYaml(raw: string): unknown {
  return yaml.parse(raw);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
