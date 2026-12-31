import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { ReminderEmission } from '@mavis/agent-runtime';

import {
  CONTEXT_USAGE_PROMPT_KINDS,
  type AgentExecutionSnapshot,
  type CredentialedTurnPreparation,
} from '../preparation/contracts.js';
import type { LocalTurnExecutionInput } from '../runner/contracts.js';
import { applyProcessLocalToolResultPolicy } from '../runner/policy/process-local-tool-result-policy.js';
import { rootSessionContextMode } from '../preparation/session-read.js';
import { readPromptOverrideTurnFacts } from '../preparation/prompt-override-turn-fields.js';
import { readAdvisorToolBinding } from '../assembly/local-turn-tool-catalog-source.js';
import { resolveTurnWakeReasons } from '../preparation/turn-wake-reasons.js';
import type { SessionContext } from '../../contracts/session.js';
import {
  CORE_ALLOWED_TOOL_NAMES,
  MINI_ALLOWED_TOOL_NAMES,
  filterToolsForContextMode,
  isToolAllowedInContextMode,
  readToolName,
} from './context-mode-policy.js';
import type { LocalContextUsagePromptRange } from './contracts.js';
import { RESUMED_TASKS_REMINDER_TAG } from '../history/background/resumed-task-reminder.js';
import type { RequestToolPreparationPolicy } from '../contracts.js';
import type { LocalTurnExecutionPreparation } from './contracts.js';
import {
  hasStaticTemplateBody,
  hasTrackedStaticWindow,
  isLegacyInlinedStartWindow,
  isStaticWindowLockedWithDifferentPtc,
  resolveAnnouncedMediaOutputReminder,
} from './model-hooks/static-first-user-message.js';
import { isCompleteSystemReminderBlock } from './model-hooks/system-reminder-tags.js';
import { readPtcTurnReminder } from './ptc/catalog.js';
import {
  parsePluginAgentsBlock,
  PLUGIN_AGENTS_REMINDER_ID,
  readPluginAgentTurnRoster,
  renderPluginAgentsClearedReminder,
  renderPluginAgentsUpdateReminder,
  samePluginAgentLines,
  type PluginAgentsAnnouncement,
} from '../assembly/host-capability/plugin-agent-turn-roster.js';
import {
  readWindowPluginAgentsAnnouncement,
  type PluginAgentsRosterTurn,
} from '../runner/reminder/plugin-agents-roster-reminder.js';
import { canConsumeNativeTaskOutputInTools, readPtcChildTools } from './ptc/catalog.js';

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
  const hasFileSearchTools = ['read', 'write', 'edit', 'apply_patch', 'grep', 'glob'].some(hasTool);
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

interface AdmittedRequestTools {
  readonly admittedTools: readonly RuntimeTool[];
  readonly ptcTools: readonly RuntimeTool[] | undefined;
  readonly canConsumeNativeTaskOutput: boolean;
  readonly standardTools: readonly RuntimeTool[];
}

function validateRoutedTurnTools(tools: readonly RuntimeTool[]): readonly RuntimeTool[] {
  return tools.reduce<RuntimeTool[]>((catalog, tool) => {
    if (catalog.some((candidate) => candidate.def.name === tool.def.name)) {
      throw new Error(`Duplicate tool name '${tool.def.name}' after v2 tool routing.`);
    }
    return [...catalog, tool];
  }, []);
}

function admitRequestTools(
  assemblyTools: readonly RuntimeTool[],
  policy: RequestToolPreparationPolicy = {},
  agentShell?: SessionContext['agentShell'],
  admitForContextMode: (tools: readonly RuntimeTool[]) => readonly RuntimeTool[] = (tools) => tools,
): AdmittedRequestTools {
  const cliProductPolicy = policy.cliProductPolicy === true;
  const admittedTools = admitForContextMode(
    applyProcessLocalToolResultPolicy(validateRoutedTurnTools(assemblyTools), cliProductPolicy),
  );
  const rawPtcTools = admittedTools.some((tool) => tool.def.name === 'run_code')
    ? readPtcChildTools(assemblyTools)
    : undefined;
  const ptcTools = rawPtcTools
    ? admitForContextMode(applyProcessLocalToolResultPolicy(rawPtcTools, cliProductPolicy))
    : undefined;
  const canConsumeNativeTaskOutput = canConsumeNativeTaskOutputInTools(ptcTools ?? admittedTools);
  const prepareBashTools = policy.prepareBashTools ?? ((tools) => tools);
  const standardTools = prepareBashTools(
    admittedTools,
    canConsumeNativeTaskOutput,
    policy.nativeDelete?.() === true,
    agentShell,
  );
  return {
    admittedTools,
    ptcTools,
    canConsumeNativeTaskOutput,
    standardTools,
  };
}

/**
 * Shared stateless request prefix builder for both Turn execution (including
 * automatic before-LLM compaction) and standalone manual `/compact`, keeping
 * system prompt, admitted tools, Bash capabilities and lightweight-mode gating
 * byte-identical across both paths.
 */
export function prepareRequestProviderContext(input: {
  readonly session: SessionContext;
  readonly preparation: Pick<CredentialedTurnPreparation, 'agentConfig' | 'agentShell'>;
  readonly assembly: {
    readonly systemPromptPrefix: string;
    readonly tools: readonly RuntimeTool[];
  };
  readonly policy?: RequestToolPreparationPolicy;
  /** What the Turn has active, for a Session in a lean context mode. */
  readonly contextMode?: Pick<
    ResolveProviderContextModeOptions,
    'advisorActive' | 'ptcActive' | 'interactiveSurface'
  >;
}): AdmittedRequestTools & {
  readonly providerContext: ProviderContext<RuntimeTool>;
} {
  const admitted = admitRequestTools(
    input.assembly.tools,
    input.policy,
    input.preparation.agentShell,
    (tools) =>
      filterToolsForContextMode(rootSessionContextMode(input.session), tools, {
        ...(input.contextMode?.advisorActive === undefined
          ? {}
          : { advisorActive: input.contextMode.advisorActive }),
        ...(input.contextMode?.ptcActive === undefined
          ? {}
          : { ptcActive: input.contextMode.ptcActive }),
      }),
  );
  const baseSystemPrompt = readPreparedSystemPrompt(input.preparation.agentConfig);
  const providerContext = resolveProviderContextMode(
    input.session,
    {
      ...sentSystemPrompt(
        input.preparation.agentConfig,
        input.assembly.systemPromptPrefix,
        baseSystemPrompt,
      ),
      tools: admitted.standardTools,
    },
    'turn',
    {
      ...input.contextMode,
      agentConfig: input.preparation.agentConfig,
      systemPromptPrefix: input.assembly.systemPromptPrefix,
    },
  );
  return {
    ...admitted,
    providerContext,
  };
}

/** @internal Exported for focused tests. */
export function resolveProviderContextMode<TTool>(
  session: SessionContext,
  context: ProviderContext<TTool>,
  _operation: 'turn' | 'compaction' = 'turn',
  options?: ResolveProviderContextModeOptions,
): ProviderContext<TTool> {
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

/** @internal Exported for focused tests. */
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
function sentSystemPrompt(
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

/**
 * Removes one block this Turn inlined into its assembly prefix (the PTC
 * declaration, the `<plugin-agents>` roster), wherever the prefix put it: the
 * executor moves such a block into the window's static first message instead.
 */
function stripInlinedBlock(userPromptPrefix: string, block?: string): string {
  const target = block?.trim();
  if (!target || !userPromptPrefix) return userPromptPrefix;
  if (userPromptPrefix === target) return '';
  if (userPromptPrefix.startsWith(`${target}\n\n`)) {
    return userPromptPrefix.slice(target.length + 2);
  }
  if (userPromptPrefix.endsWith(`\n\n${target}`)) {
    return userPromptPrefix.slice(0, -(target.length + 2));
  }
  const middle = `\n\n${target}\n\n`;
  const idx = userPromptPrefix.indexOf(middle);
  if (idx >= 0) {
    return `${userPromptPrefix.slice(0, idx)}\n\n${userPromptPrefix.slice(idx + middle.length)}`;
  }
  return userPromptPrefix;
}

/**
 * Whether this Turn moves the PTC declaration into the window's static first
 * message: lightweight mode never does, a Turn carrying static blocks always
 * does, and a Turn without them only when this process already froze the active
 * window.
 */
function shouldRoutePtcToStaticFirstMessage<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  staticReminderBlocks: readonly string[],
  lightweightMode: boolean,
): boolean {
  if (lightweightMode) return false;
  const messages = (input.runnerHistory ?? input.history)?.messages ?? [];
  return staticReminderBlocks.length > 0 || hasTrackedStaticWindow(input.lease.sessionId, messages);
}

/** The `<media-output-reminder>` block a Turn's static blocks carry, with its own tags. */
const MEDIA_OUTPUT_BLOCK_PATTERN = /<media-output-reminder>[\s\S]*?<\/media-output-reminder>/u;

function readMediaOutputBlock(blocks: readonly string[]): string | undefined {
  for (const block of blocks) {
    const match = MEDIA_OUTPUT_BLOCK_PATTERN.exec(block);
    if (match) return match[0];
  }
  return undefined;
}

/**
 * Re-sends the `<media-output-reminder>` block a static-first window froze but
 * never delivered: the marker this window last admitted fell back to the PTC
 * declaration alone, or to none at all, so the model read no static body at all
 * and the whole window lost the delivery reminder.
 *
 * One ordinary user Turn carries it back, and its persisted runtime prefix then
 * holds it, so every later Turn of the same window stays silent — no periodic
 * re-send. A continuation appends no user message, and a background wake must not
 * carry it into a Turn nobody asked for; both leave it for the next user Turn. A
 * Turn whose static blocks carry no such block (not the audience, or a development
 * override that left it out) never re-sends one.
 */
function resolveMediaOutputBackfill<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  baseStaticReminderBlocks: readonly string[],
  turn: {
    readonly routesToStaticFirstMessage: boolean;
    readonly staticPtcReminder: string | undefined;
  },
): string | undefined {
  if (!turn.routesToStaticFirstMessage) return undefined;
  if (input.request.executionMode === 'continuation') return undefined;
  if (isBackgroundAutoWakeTurn(input.request)) return undefined;
  const block = readMediaOutputBlock(baseStaticReminderBlocks);
  if (block === undefined) return undefined;
  const announced = resolveAnnouncedMediaOutputReminder({
    sessionId: input.lease.sessionId,
    messages: (input.runnerHistory ?? input.history)?.messages,
    modelKey: `${input.preparation.llm.model.provider}/${input.preparation.llm.model.id}`,
    ptcReminder: turn.staticPtcReminder,
    hasStaticTemplate: hasStaticTemplateBody(baseStaticReminderBlocks),
  });
  if (announced.windowRebuilt || announced.admittedStaticBody) return undefined;
  if (announced.announcedInRuntimePrefix) return undefined;
  return `<system-reminder>\n${block}\n</system-reminder>`;
}

export function resolveTurnUserPrefixFacts<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  preparedExecution: Pick<
    LocalTurnExecutionPreparation<never>,
    'staticReminderBlocks' | 'reminderBlocks' | 'resumedTaskReminderIds'
  >,
  lightweightMode: boolean,
  finalTools?: readonly RuntimeTool[],
) {
  const baseStaticReminderBlocks = lightweightMode
    ? []
    : (preparedExecution.staticReminderBlocks ?? []);
  const routesToStaticFirstMessage = shouldRoutePtcToStaticFirstMessage(
    input,
    baseStaticReminderBlocks,
    lightweightMode,
  );
  const staticPtcReminder = routesToStaticFirstMessage
    ? readPtcTurnReminder(input.assembly.tools)
    : undefined;
  const keepDynamicPtcOverride = isStaticWindowLockedWithDifferentPtc({
    sessionId: input.lease.sessionId,
    messages: (input.runnerHistory ?? input.history)?.messages,
    currentPtcReminder: staticPtcReminder,
  });
  const roster = resolveTurnPluginAgentRoster(input, lightweightMode);
  const userPromptPrefix = turnUserPromptPrefix(input, preparedExecution.reminderBlocks, {
    ...turnUserPromptPrefixOptions(
      roster,
      staticPtcReminder,
      keepDynamicPtcOverride,
      resolveMediaOutputBackfill(input, baseStaticReminderBlocks, {
        routesToStaticFirstMessage,
        staticPtcReminder,
      }),
    ),
    ...(finalTools ? { finalTools } : {}),
  });
  // A round may only be marked announced once its block really reached this
  // Turn's user message, so an unplaced block yields no confirmation candidates.
  const resumedTaskReminderIds = userPromptPrefix.includes(RESUMED_TASKS_REMINDER_TAG)
    ? (preparedExecution.resumedTaskReminderIds ?? [])
    : [];
  return {
    staticReminderBlocks: baseStaticReminderBlocks,
    staticPtcReminder,
    userPromptPrefix,
    resumedTaskReminderIds,
    pluginAgentsRoster: roster.durable,
  };
}

/** What this Turn's prefix leaves out (the PTC declaration, the roster) and what it adds. */
function turnUserPromptPrefixOptions(
  roster: TurnPluginAgentRoster,
  staticPtcReminder: string | undefined,
  keepDynamicPtcOverride: boolean,
  mediaOutputBackfill: string | undefined,
): {
  readonly omitPtcReminder?: string;
  readonly omitPluginAgentRoster?: string;
  readonly pluginAgentRosterUpdate?: string;
  readonly mediaOutputReminderBackfill?: string;
} {
  return {
    ...(staticPtcReminder && !keepDynamicPtcOverride ? { omitPtcReminder: staticPtcReminder } : {}),
    ...(roster.current ? { omitPluginAgentRoster: roster.current } : {}),
    ...(roster.dynamicUpdate ? { pluginAgentRosterUpdate: roster.dynamicUpdate } : {}),
    ...(mediaOutputBackfill ? { mediaOutputReminderBackfill: mediaOutputBackfill } : {}),
  };
}

/** Where this Turn's `<plugin-agents>` roster goes. */
interface TurnPluginAgentRoster {
  /** This Turn's roster, the exact string its catalog inlined in the assembly prefix. */
  readonly current: string | undefined;
  /** The one update this Turn's user message carries, when the enabled list changed. */
  readonly dynamicUpdate: string | undefined;
  /** What this Turn's durable hidden copy does; absent on a Turn the roster never leaves. */
  readonly durable: PluginAgentsRosterTurn | undefined;
}

const NO_TURN_PLUGIN_AGENT_ROSTER: TurnPluginAgentRoster = {
  current: undefined,
  dynamicUpdate: undefined,
  durable: undefined,
};

/**
 * Whether this Turn owns the roster at all: a lightweight Turn, an uncompacted
 * pre-split window and a development override that left the roster out all keep
 * it exactly where the assembly put it, and leave every copy the window already
 * carries untouched.
 */
function turnOwnsPluginAgentRoster<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  lightweightMode: boolean,
): boolean {
  if (lightweightMode) return false;
  if (isLegacyInlinedStartWindow((input.runnerHistory ?? input.history)?.messages)) return false;
  return !readPromptOverrideTurnFacts(input.preparation.agentConfig).remindersOff.has(
    PLUGIN_AGENTS_REMINDER_ID,
  );
}

/**
 * The roster leaves the per-Turn prefix for a durable hidden message in Canonical
 * History, which freezes it for the window: a restart, a released session or an
 * evicted entry can never rebuild it in front of a message that already carries a
 * thinking signature.
 *
 * A Turn whose catalog rendered no roster still compares against the window, so a
 * window that announced subagents learns once that none are enabled any more.
 */
function resolveTurnPluginAgentRoster<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  lightweightMode: boolean,
): TurnPluginAgentRoster {
  if (!turnOwnsPluginAgentRoster(input, lightweightMode)) return NO_TURN_PLUGIN_AGENT_ROSTER;
  const messages = (input.runnerHistory ?? input.history)?.messages ?? [];
  const current = readPluginAgentTurnRoster(input.assembly.tools);
  const announced = readWindowPluginAgentsAnnouncement(messages);
  const backgroundWake = isBackgroundAutoWakeTurn(input.request);
  const ordinaryUserTurn = input.request.executionMode !== 'continuation' && !backgroundWake;
  return {
    current,
    dynamicUpdate: ordinaryUserTurn
      ? resolvePluginAgentRosterUpdate(current, announced)
      : undefined,
    durable: {
      current,
      // Only a window that never announced a roster gets its first copy; one that
      // did keeps that copy byte for byte.
      places: ordinaryUserTurn && announced === undefined && current !== undefined,
      restores: current !== undefined && !backgroundWake,
    },
  };
}

/**
 * The one update a user Turn carries: a window that already announced a roster
 * keeps what it announced, so a change is announced once, on the next ordinary
 * user Turn, and stays silent after that. A window that announced nothing gets
 * its durable copy instead, and a continuation appends no user message while a
 * background wake must not carry roster changes into a Turn nobody asked for;
 * both leave the change for the next ordinary user Turn, which reads the same
 * window state again.
 */
function resolvePluginAgentRosterUpdate(
  current: string | undefined,
  announced: PluginAgentsAnnouncement | undefined,
): string | undefined {
  if (!announced) return undefined;
  const currentLines = (current ? parsePluginAgentsBlock(current) : undefined)?.lines ?? [];
  if (samePluginAgentLines(currentLines, announced.lines)) return undefined;
  return currentLines.length > 0
    ? renderPluginAgentsUpdateReminder(currentLines)
    : renderPluginAgentsClearedReminder();
}

/**
 * A Turn the background task store woke on its own, with no user input riding
 * along: its wake reasons are all `background_task`, or its producer says so and
 * it carries no queued user input.
 */
function isBackgroundAutoWakeTurn(request: LocalTurnExecutionInput['request']): boolean {
  const reasons = resolveTurnWakeReasons(request);
  if (reasons.length > 0) return reasons.every((reason) => reason === 'background_task');
  return request.provenance?.source === 'background-task' && !request.input?.queuedMessages?.length;
}

/**
 * The current user message prefix: assembly prefix, Runtime reminders, reminder blocks, plugin hook context and the skill-availability update.
 * @internal Exported for focused tests.
 */
export function turnUserPromptPrefix<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  reminderBlocks: readonly string[],
  options?: {
    readonly finalTools?: readonly RuntimeTool[];
    readonly omitPtcReminder?: string;
    readonly omitPluginAgentRoster?: string;
    readonly pluginAgentRosterUpdate?: string;
    readonly mediaOutputReminderBackfill?: string;
  },
): string {
  const mode = rootSessionContextMode(input.session);
  if (mode === 'mini' || mode === 'core' || mode === 'deep') {
    const activeTools = options?.finalTools ?? input.assembly.tools;
    const hasRunCode = activeTools.some((tool) => tool.def.name === 'run_code');
    const ptcReminder = hasRunCode ? (readPtcTurnReminder(input.assembly.tools) ?? '') : '';
    return joinUserPrompt(ptcReminder, '', reminderBlocks.join('\n\n'), '');
  }
  return joinUserPrompt(
    stripInlinedBlock(
      stripInlinedBlock(input.assembly.userPromptPrefix, options?.omitPtcReminder),
      options?.omitPluginAgentRoster,
    ),
    renderAgentRuntimeReminders(
      input.assembly.reminders.filter(({ reminder }) => !reminder.requestOnly),
    ),
    joinPrompt(
      joinPrompt(
        [
          reminderBlocks.join('\n\n'),
          options?.pluginAgentRosterUpdate ?? '',
          options?.mediaOutputReminderBackfill ?? '',
        ]
          .filter(Boolean)
          .join('\n\n'),
        input.pluginHookContext
          ? `<plugin-hook-context>\n${input.pluginHookContext}\n</plugin-hook-context>`
          : '',
      ),
      input.preparation.skillAvailabilityNotice ?? '',
    ),
    '',
  );
}
