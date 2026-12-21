import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { ReminderEmission } from '@mavis/agent-runtime';

import {
  CONTEXT_USAGE_PROMPT_KINDS,
  type AgentExecutionSnapshot,
} from '../preparation/contracts.js';
import type { LocalTurnExecutionInput } from '../runner/contracts.js';
import { rootSessionContextMode } from '../preparation/session-read.js';
import { readPromptOverrideTurnFacts } from '../preparation/prompt-override-turn-fields.js';
import { readAdvisorToolBinding } from '../assembly/local-turn-tool-catalog-source.js';
import type { SessionContext } from '../../contracts/session.js';
import {
  CORE_ALLOWED_TOOL_NAMES,
  MINI_ALLOWED_TOOL_NAMES,
  filterToolsForContextMode,
  isToolAllowedInContextMode,
  readToolName,
} from './context-mode-policy.js';
import type { LocalContextUsagePromptRange } from './contracts.js';
import { isCompleteSystemReminderBlock } from './model-hooks/system-reminder-tags.js';
import { readPtcTurnReminder } from './ptc/catalog.js';

/** Ultra-minimal pure-prior coding prompt (DS-mini style, ~12 tokens) for `--prompt mini`. */
export const MINI_SYSTEM_PROMPT = 'You are a helpful software engineer assistant.';

const CORE_WORKING_RULES = [
  'Working rules:',
  '- Use facts from the task, files, and command output (dates, versions, paths, data) over assumptions; read files before editing.',
  '- Keep edits minimal and idiomatic; preserve unrelated workspace changes and leave commits/destructive git unless explicitly requested.',
  '- Verify with real targeted checks before finishing; write new tests only when requested, required by the repo, or needed for a specific regression.',
  '- Reference exact `path:line` locations and state clearly if anything failed or stayed unverified.',
];

function coreSystemBody(admittedToolNames?: readonly string[]): string {
  const admitted = admittedToolNames === undefined ? undefined : new Set(admittedToolNames);
  const hasTool = (name: string) => admitted === undefined || admitted.has(name);
  const hasFileSearchTools = ['read', 'write', 'edit', 'apply_patch', 'grep', 'glob'].some(
    hasTool,
  );
  const environment = ['Environment:'];
  if (hasTool('bash')) {
    environment.push(
      hasFileSearchTools
        ? '- Prefer dedicated file/search tools over `bash`; batch independent calls in parallel.'
        : '- Batch independent `bash` calls in parallel when safe.',
      '- Each `bash` call uses a fresh shell: pass `workdir` instead of `cd`. Long output keeps head/tail with full output saved to a file.',
    );
    if (hasTool('task_output')) {
      environment.push(
        '- Run servers and long jobs with `run_in_background: true` rather than polling with `sleep` loops.',
      );
    }
  } else {
    environment.push(
      hasFileSearchTools
        ? '- Prefer the dedicated file and search tools available in this turn; batch independent calls in parallel.'
        : '- Batch independent tool calls in parallel when safe.',
    );
  }
  return [...environment, '', ...CORE_WORKING_RULES].join('\n');
}

const CORE_INTERACTIVE_LEAD =
  'Complete the task end-to-end, verify the result, and give a concise factual summary; ask only when blocked by a high-impact decision.';
const CORE_NON_INTERACTIVE_LEAD =
  'No one will answer questions: complete the task end-to-end, verify the result, and give a concise factual summary.';

/** Builds the focused `core` system prompt for interactive vs non-interactive surfaces. */
export function buildCoreSystemPrompt(
  interactiveSurface = true,
  admittedToolNames?: readonly string[],
): string {
  const lead = interactiveSurface ? CORE_INTERACTIVE_LEAD : CORE_NON_INTERACTIVE_LEAD;
  return [
    'You are Ncode, a software engineering agent in a terminal.',
    lead,
    '',
    coreSystemBody(admittedToolNames),
  ].join('\n');
}

/** Focused daily software-engineering system prompt (~260 tokens) for `--prompt core`. */
export const CORE_SYSTEM_PROMPT = buildCoreSystemPrompt(true);

/** Additional verification block appended to `core` for `--prompt deep`. */
export const DEEP_VERIFICATION_SECTION = [
  'Deep verification:',
  '- Check real entry points, compatibility with existing callers and persisted data, and behavior under partial failures, retries, or concurrency.',
  '- Add focused regression tests for non-trivial behavior and edge cases where the repo has test infrastructure.',
  '- Before finishing, check what you would still do next if the user replied "keep going", and explicitly note any untested boundaries.',
].join('\n');

/** Builds the `deep` system prompt by extending `core` with deep verification guidance. */
export function buildDeepSystemPrompt(
  interactiveSurface = true,
  admittedToolNames?: readonly string[],
): string {
  return joinPrompt(
    buildCoreSystemPrompt(interactiveSurface, admittedToolNames),
    DEEP_VERIFICATION_SECTION,
  );
}

/** Deep-verification system prompt (~355 tokens) for `--prompt deep`. */
export const DEEP_SYSTEM_PROMPT = buildDeepSystemPrompt(true);

const ADVISOR_GUIDANCE_BLOCK_RE = /<advisor>[\s\S]*?<\/advisor>/gu;

export {
  CORE_ALLOWED_TOOL_NAMES,
  MINI_ALLOWED_TOOL_NAMES,
  filterToolsForContextMode,
  isToolAllowedInContextMode,
  rootSessionContextMode,
};

export interface ProviderContext<TTool> {
  readonly systemPrompt: string;
  readonly tools: readonly TTool[];
  readonly contextUsagePromptRanges?: readonly LocalContextUsagePromptRange[];
}

export interface ResolveProviderContextModeOptions {
  readonly agentConfig?: Readonly<Record<string, unknown>>;
  readonly systemPromptPrefix?: string;
  readonly advisorActive?: boolean;
  readonly ptcActive?: boolean;
  readonly interactiveSurface?: boolean;
}

export function resolveProviderContextMode<TTool>(
  session: SessionContext,
  context: ProviderContext<TTool>,
  operation: 'turn' | 'compaction' = 'turn',
  options?: ResolveProviderContextModeOptions,
): ProviderContext<TTool> {
  if (operation === 'compaction') return context;
  const mode = rootSessionContextMode(session);
  if (mode === 'full') return context;
  const tools = filterToolsForContextMode(mode, context.tools, {
    ...(options?.advisorActive === undefined ? {} : { advisorActive: options.advisorActive }),
    ...(options?.ptcActive === undefined ? {} : { ptcActive: options.ptcActive }),
  });
  const agentConfig = options?.agentConfig;
  const extensionPromptsOff = agentConfig
    ? readPromptOverrideTurnFacts(agentConfig).extensionPromptsOff
    : false;
  const advisorActive =
    options?.advisorActive ??
    (tools.some((tool) => readToolName(tool) === 'advisor') ||
      Boolean(agentConfig && readAdvisorToolBinding(agentConfig.advisor)));
  const advisorGuidance =
    !extensionPromptsOff && advisorActive
      ? extractAdvisorGuidance(options?.systemPromptPrefix ?? '')
      : '';
  const rawSystemPrompt =
    readNonEmptyString(agentConfig?.promptOverrideRawSystemPrompt) ??
    readSystemPromptSection(agentConfig, 'raw');
  if (rawSystemPrompt) {
    const systemPrompt = joinPrompt(advisorGuidance, rawSystemPrompt);
    return {
      systemPrompt,
      tools,
      contextUsagePromptRanges: [],
    };
  }
  const customPrompt = readNonEmptyString(agentConfig?.promptOverrideCustomPrompt);
  const appendSystemPrompt =
    readNonEmptyString(agentConfig?.promptOverrideAppendSystemPrompt) ??
    readSystemPromptSection(agentConfig, 'append') ??
    '';
  const interactiveSurface = options?.interactiveSurface !== false;
  const admittedToolNames = tools
    .map((tool) => readToolName(tool))
    .filter((name): name is string => name !== undefined);
  const identity =
    customPrompt ??
    (mode === 'mini'
      ? MINI_SYSTEM_PROMPT
      : mode === 'deep'
        ? buildDeepSystemPrompt(interactiveSurface, admittedToolNames)
        : buildCoreSystemPrompt(interactiveSurface, admittedToolNames));
  const workspaceDir = typeof session.workspaceDir === 'string' ? session.workspaceDir.trim() : '';
  const workspaceLine = workspaceDir ? `Working directory: ${workspaceDir}` : '';
  const projectInstructions =
    mode === 'core' || mode === 'deep'
      ? readNonEmptyString(agentConfig?.projectInstructions)
      : undefined;
  const projectInstructionsBlock = projectInstructions
    ? `# Project Instructions\n\n${projectInstructions}`
    : '';
  const systemPrompt = joinPrompt(
    advisorGuidance,
    identity,
    workspaceLine,
    projectInstructionsBlock,
    appendSystemPrompt,
  );
  // Empty `promptRanges` keeps `ContextUsageTurnTracker` active for `core` / `mini` modes
  // while attributing 100% of `systemPrompt` to `SYSTEM_PROMPT` in `estimatePreparedContext`.
  return {
    systemPrompt,
    tools,
    contextUsagePromptRanges: [],
  };
}

function extractAdvisorGuidance(systemPromptPrefix: string): string {
  const matches = systemPromptPrefix.match(ADVISOR_GUIDANCE_BLOCK_RE);
  if (!matches || matches.length === 0) return '';
  return matches
    .map((block) => block.trim())
    .filter(Boolean)
    .join('\n\n');
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readSystemPromptSection(
  agentConfig: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  const sections = agentConfig?.system_prompt_sections;
  if (!sections || typeof sections !== 'object' || Array.isArray(sections)) return undefined;
  return readNonEmptyString(Reflect.get(sections, key));
}

export function renderAgentRuntimeReminders(reminders: readonly ReminderEmission[]): string {
  return reminders
    .map(({ providerName, reminder }) => {
      const content = reminder.content.trim();
      if (!isCompleteSystemReminderBlock(content)) {
        throw new Error(
          `AgentRuntime reminder provider '${providerName}' must emit one non-empty complete <system-reminder> block.`,
        );
      }
      return content;
    })
    .join('\n\n');
}

export function readPreparedSystemPrompt(agentConfig: Readonly<Record<string, unknown>>): string {
  const value = agentConfig.system_prompt;
  if (typeof value !== 'string') {
    throw new TypeError('Prepared AgentConfig.system_prompt must be a string.');
  }
  return value;
}

/** Accept sections only when they render the exact prompt admitted for this surface. */
export function readPreparedSystemPromptSections(
  agentConfig: Readonly<Record<string, unknown>>,
  prefix: string,
  systemPrompt: string,
): Readonly<Record<string, string>> | undefined {
  const value = agentConfig.system_prompt_sections;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !Object.values(value).every((text) => typeof text === 'string')
  ) {
    return undefined;
  }
  const sections = { extension: prefix.trim(), ...(value as Record<string, string>) };
  return Object.values(sections).filter(Boolean).join('\n\n') === systemPrompt
    ? sections
    : undefined;
}

/** @internal Exported for focused tests; requests use `sentSystemPrompt`. */
export function readPreparedContextUsagePromptRanges(
  agentConfig: Readonly<Record<string, unknown>>,
  systemPromptPrefix: string,
  baseSystemPrompt: string,
): readonly LocalContextUsagePromptRange[] | undefined {
  const value = agentConfig.contextUsagePromptRanges;
  if (!Array.isArray(value) || baseSystemPrompt !== baseSystemPrompt.trim()) return undefined;
  const ranges = value.map((candidate) => readContextUsagePromptRange(candidate, baseSystemPrompt));
  if (!ranges.every((range): range is LocalContextUsagePromptRange => range !== undefined)) {
    return undefined;
  }
  const prefix = systemPromptPrefix.trim();
  const offset = prefix ? prefix.length + 2 : 0;
  return ranges.map((range) => ({
    ...range,
    startOffset: range.startOffset + offset,
    endOffset: range.endOffset + offset,
  }));
}

/**
 * The system field a request sends, with its Context Usage ranges: the
 * extension prompts, unless the development override turned them off for the
 * Turn, then the prepared system prompt.
 */
export function sentSystemPrompt(
  agentConfig: Readonly<Record<string, unknown>>,
  systemPromptPrefix: string,
  baseSystemPrompt: string,
): Pick<ProviderContext<never>, 'systemPrompt' | 'contextUsagePromptRanges'> {
  const off = readPromptOverrideTurnFacts(agentConfig).extensionPromptsOff;
  const prefix = off ? '' : systemPromptPrefix;
  const ranges = readPreparedContextUsagePromptRanges(agentConfig, prefix, baseSystemPrompt);
  return {
    systemPrompt: joinPrompt(prefix, baseSystemPrompt),
    ...(ranges === undefined ? {} : { contextUsagePromptRanges: ranges }),
  };
}

/** @internal Exported for focused tests. */
export function joinPrompt(...contributions: readonly string[]): string {
  return contributions
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n\n');
}

export function joinUserPrompt(
  prefix: string,
  runtimeReminders: string,
  hostReminders: string,
  canonicalUserText: string,
): string {
  const leading = joinPrompt(prefix, runtimeReminders, hostReminders);
  if (!leading) return canonicalUserText;
  return canonicalUserText ? `${leading}\n\n${canonicalUserText}` : leading;
}

function readContextUsagePromptRange(
  value: unknown,
  systemPrompt: string,
): LocalContextUsagePromptRange | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const kind = Reflect.get(value, 'kind');
  const startOffset = Reflect.get(value, 'startOffset');
  const endOffset = Reflect.get(value, 'endOffset');
  if (!isContextUsagePromptKind(kind)) return undefined;
  if (!isValidPromptRange(startOffset, endOffset, systemPrompt.length)) return undefined;
  return { kind, startOffset, endOffset };
}

function isContextUsagePromptKind(value: unknown): value is LocalContextUsagePromptRange['kind'] {
  return CONTEXT_USAGE_PROMPT_KINDS.some((kind) => kind === value);
}

function isValidPromptRange(
  startOffset: unknown,
  endOffset: unknown,
  promptLength: number,
): boolean {
  if (typeof startOffset !== 'number' || typeof endOffset !== 'number') return false;
  return (
    Number.isInteger(startOffset) &&
    Number.isInteger(endOffset) &&
    startOffset >= 0 &&
    endOffset > startOffset &&
    endOffset <= promptLength
  );
}

/** The current user message prefix: assembly prefix, Runtime reminders, reminder blocks, plugin hook context and the skill-availability update. */
export function turnUserPromptPrefix<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  reminderBlocks: readonly string[],
  options?: { readonly finalTools?: readonly RuntimeTool[] },
): string {
  const mode = rootSessionContextMode(input.session);
  if (mode === 'mini' || mode === 'core' || mode === 'deep') {
    const activeTools = options?.finalTools ?? input.assembly.tools;
    const hasRunCode = activeTools.some((tool) => tool.def.name === 'run_code');
    const ptcReminder = hasRunCode ? (readPtcTurnReminder(input.assembly.tools) ?? '') : '';
    return joinUserPrompt(ptcReminder, '', reminderBlocks.join('\n\n'), '');
  }
  return joinUserPrompt(
    input.assembly.userPromptPrefix,
    renderAgentRuntimeReminders(
      input.assembly.reminders.filter(({ reminder }) => !reminder.requestOnly),
    ),
    joinPrompt(
      joinPrompt(
        reminderBlocks.join('\n\n'),
        input.pluginHookContext
          ? `<plugin-hook-context>\n${input.pluginHookContext}\n</plugin-hook-context>`
          : '',
      ),
      input.preparation.skillAvailabilityNotice ?? '',
    ),
    '',
  );
}
