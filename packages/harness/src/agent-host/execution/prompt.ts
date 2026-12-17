import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { ReminderEmission } from '@mavis/agent-runtime';

import {
  CONTEXT_USAGE_PROMPT_KINDS,
  type AgentExecutionSnapshot,
} from '../preparation/contracts.js';
import type { LocalTurnExecutionInput } from '../runner/contracts.js';
import { isLightweightRootSession, rootSessionContextMode } from '../preparation/session-read.js';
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

/** @internal Exported for the provider-context regression test. */
export const LIGHTWEIGHT_SYSTEM_PROMPT = [
  'You are MiniMax Code in lightweight mode, optimized for conversation and general knowledge questions.',
  'This distribution is Ncode, an independent fork of MiniMax Code maintained by Niwa Labs and built with Pi.',
  'Answer directly and concisely. Follow explicit user language and formatting requests.',
  '',
  'This mode exposes no tools and omits the full coding prompt, workspace and project instructions, Skills catalog, memory blocks, MCP schemas, and full environment block from provider context.',
  'Do not claim to inspect or change local files. If a request needs coding or tools, explain that the user must start a new full session with `ncode --prompt full` or `ncode exec --prompt full`; full is also the default when `--prompt` is omitted.',
].join('\n');

export const LIGHTWEIGHT_TOOL_CALL_FALLBACK =
  'This request needs tools, which are unavailable in lightweight mode. Start a new full Session with `ncode --prompt full`; full is also the default when `--prompt` is omitted.';

/** Ultra-minimal pure-prior coding prompt (DS-mini style, ~12 tokens) for `--prompt mini`. */
export const MINI_SYSTEM_PROMPT = 'You are a helpful software engineer assistant.';

/** Focused daily software-engineering system prompt (~500 tokens) for `--prompt core`. */
export const CORE_SYSTEM_PROMPT = [
  'You are Ncode in core mode — a focused software engineering assistant for daily development.',
  "Solve the user's engineering task end-to-end with high accuracy, clean code, and thorough verification.",
  '',
  'Core workflow:',
  '- Inspect the codebase before editing: locate relevant files with `glob` and `grep`, read the surrounding code with `read`, and understand existing conventions, types, and tests.',
  '- Use `apply_patch` for multi-file or multi-region changes, `edit` for single targeted replacements, and `write` for new files; reserve `bash` for builds, tests, linters, git, and runtime checks.',
  "- Keep changes minimal, idiomatic, and tightly scoped to the user's request (including their tests). Do not introduce unrelated refactors, dead code, or unrequested abstractions.",
  '- Add or update focused unit/regression tests covering new behavior, edge cases, and bug fixes whenever the repository has test infrastructure, matching existing test patterns.',
  '- Verify every non-trivial change by running targeted tests, typechecks, or linters and inspecting real output. Never claim tests pass without running them.',
  '- When debugging failures, isolate the root cause from real evidence instead of patching symptoms blindly.',
  '- Preserve unrelated workspace changes; never run destructive git commands or commit/push unless explicitly requested.',
  '',
  'Coordination & focus:',
  '- Use `todowrite` to track multi-step work when helpful, updating progress as steps complete.',
  '- Use subagents (`task`, `task_append`, `task_query`, `task_output`, `task_stop`) for parallel exploration, independent investigations, or long-running background commands when delegation clearly saves time or protects context.',
  '- Use `ask_user` only when a genuine ambiguity or high-impact product decision blocks safe execution; otherwise proceed with sensible engineering defaults.',
  '',
  'Communication:',
  '- Be direct, concise, and factual. Cite exact files, commands, and observed results without filler.',
  '- Follow explicit user language and formatting preferences. State clearly if anything failed, was skipped, remains blocked, or could not be verified.',
].join('\n');

const ADVISOR_GUIDANCE_BLOCK_RE = /<advisor>[\s\S]*?<\/advisor>/gu;

export {
  CORE_ALLOWED_TOOL_NAMES,
  MINI_ALLOWED_TOOL_NAMES,
  filterToolsForContextMode,
  isLightweightRootSession,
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
  if (mode === 'lightweight') {
    return {
      systemPrompt: LIGHTWEIGHT_SYSTEM_PROMPT,
      tools: [],
    };
  }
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
  const identity = customPrompt ?? (mode === 'mini' ? MINI_SYSTEM_PROMPT : CORE_SYSTEM_PROMPT);
  const workspaceDir = typeof session.workspaceDir === 'string' ? session.workspaceDir.trim() : '';
  const workspaceLine = workspaceDir ? `Working directory: ${workspaceDir}` : '';
  const projectInstructions =
    mode === 'core' ? readNonEmptyString(agentConfig?.projectInstructions) : undefined;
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
  if (mode === 'mini' || mode === 'core') {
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
      // A lightweight root sends no <available_skills>, so an update about it has nothing to amend.
      mode === 'lightweight' ? '' : (input.preparation.skillAvailabilityNotice ?? ''),
    ),
    '',
  );
}
