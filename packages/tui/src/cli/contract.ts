import { InvalidArgumentError, Option, type Command } from 'commander';
import {
  assertValidProfileName,
  findTaskMode,
  getConfig,
  resolveAvailableTaskModes,
  type TaskModeDefinition,
} from '@mavis/config';
import {
  ADVISOR_PLAN_STYLES,
  ADVISOR_SESSION_MODES,
  ADVISOR_STREAM_SOURCES,
  STAGE_TRACKING_MODES,
  THINKER_COMPACTION_STRATEGIES,
  TOOL_OUTPUT_ADMISSION_MODES,
  WORKER_COMPACTION_STRATEGIES,
  type AdvisorPlanStyle,
  type AdvisorSessionMode,
  type AdvisorStreamSource,
  type ContextCompressionStrategyId,
  type SessionContextStrategyPayload,
  type ToolOutputAdmissionMode,
} from '@mavis/protocol/local';
import {
  ADVISOR_MAX_COOLDOWN_STEPS,
  ADVISOR_REVIEW_MAX_EVERY_STEPS,
} from '@mavis/shared/advisor-call';
import { parseAdvisorOverride, parseHeadlessModelOverride } from '../headless/model-selection.js';
import type { TuiMode } from '../tui/engine/public.js';
import { parseTuiProfileName } from '../runtime/profile.js';
import { parseTuiStartupEnvironment } from './environment.js';
import type { TuiBuildEnvironment } from '../auth/environment.js';
import {
  isMcodeContextMode,
  type McodeContextMode,
} from '@mavis/shared/mcode-context-mode';
import {
  applySystemPromptCliOptions,
  resolveSystemPromptOverrides,
  type RawSystemPromptOptions,
  type SystemPromptOverrides,
} from './system-prompt-options.js';

const RETIRED_TOP_LEVEL_COMMAND_NAMES = new Set(['git', 'changes', 'projects']);

const PROFILE_OPTION_DESCRIPTION =
  'use a named profile with its own account, sessions, and settings';

export const PTC_OPTION_DESCRIPTION =
  'use Programmatic Tool Calling (run_code) for Sessions this process creates or compacts; config.yaml is unchanged';

export const TASK_MODE_OPTION_DESCRIPTION =
  'task mode: default, build, deep, explore, fast, or a custom mode from config.yaml; explicit flags override mode defaults';

export const PROMPT_TIER_OPTION_DESCRIPTION =
  'system prompt tier: full (default), core, mini, or lightweight';

export function resolveCliTaskMode(rawMode: string): TaskModeDefinition {
  const requested = rawMode.trim();
  if (!requested) {
    throw new Error('--mode cannot be empty.');
  }
  let modesConfig;
  try {
    modesConfig = getConfig().modes;
  } catch {
    modesConfig = undefined;
  }
  const match = findTaskMode(requested, modesConfig, { minimaxSubscribed: true });
  if (match) return match;
  const available = resolveAvailableTaskModes(modesConfig, { minimaxSubscribed: true });
  const list = available.length > 0 ? available.map((mode) => mode.id).join(', ') : 'none';
  throw new Error(`Unknown --mode "${requested}". Available modes: ${list}.`);
}

const CONTEXT_PRESETS = ['standard', 'guarded', 'distilled'] as const;
type ContextPreset = (typeof CONTEXT_PRESETS)[number];
export type ContextStrategyCliValue = 'raw' | 'graph' | 'fold' | 'tail';
export type StageTrackingCliValue = 'off' | 'track' | 'steer';
type StrategyEffortCliValue = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const STRATEGY_EFFORT_CLI_VALUES: readonly StrategyEffortCliValue[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

const MAX_ADVISOR_HORIZON_STEPS = 1_000;
const MAX_ADVISOR_MAX_CALLS = 100;
const MIN_TOOL_OUTPUT_MIN_BYTES = 256;
const MAX_TOOL_OUTPUT_MIN_BYTES = 1_048_576;

const CONTEXT_PRESET_OPTION_DESCRIPTION =
  'context & runtime preset: standard (raw history, raw tool outputs, guards off), guarded (stub tool outputs + structural guards), or distilled (semantic tool-output filter + structural guards); explicit flags override preset defaults';

const CONTEXT_MODE_OPTION_DESCRIPTION =
  'context compression strategy: raw (default, no structured rewrite), graph (living nested_graph), fold (fast tree_fold), or tail (append-only structured state tail, zero history rewrites)';

const STAGES_OPTION_DESCRIPTION =
  'companion stage progress & steering: off (default), track (read-only progress bar), or steer (progress bar + stage nudges)';

const TOOL_OUTPUT_MODE_OPTION_DESCRIPTION =
  'tool-result admission policy: raw (default), stub (immutable CAS stubs + expand_evidence), or filter (cheap-model semantic squeezer with stub fallback + expand_evidence)';

const TOOL_OUTPUT_MIN_BYTES_OPTION_DESCRIPTION =
  'minimum tool-result text bytes before admitting a stub or semantic filter (256-1048576)';

const TOOL_OUTPUT_FILTER_MODEL_OPTION_DESCRIPTION =
  'model for semantic tool-output filtering when --tool-output-mode filter is active (provider/model)';

const TOOL_OUTPUT_FILTER_EFFORT_OPTION_DESCRIPTION =
  'reasoning effort for semantic tool-output filtering (minimal, low, medium, high, xhigh, or max)';

const STRUCTURAL_GUARDS_OPTION_DESCRIPTION =
  'enable structural repeat/oscillation guard, zlib repetition stream breaker, and constant [budget] tool footer';

const NO_STRUCTURAL_GUARDS_OPTION_DESCRIPTION =
  'disable structural guards (overrides --context-preset)';

const COMPACTION_OPTION_DESCRIPTION =
  'worker context compaction strategy: wire_verbatim, structured_graph, structured_fold, structured_tail, or off';

const PROACTIVE_COMPACTION_OPTION_DESCRIPTION =
  'enable proactive background compaction ahead of the hard threshold (default: on in interactive TUI, off in ACP/exec)';

const NO_PROACTIVE_COMPACTION_OPTION_DESCRIPTION =
  'disable proactive background compaction (still compacts at the hard blocking threshold)';

const THINKER_COMPACTION_OPTION_DESCRIPTION =
  'companion Thinker self-compaction strategy: wire_verbatim, hybrid_rollover, or off';

const THINKER_MODEL_OPTION_DESCRIPTION =
  'model for the companion Thinker in this Session (provider/model or same)';

const THINKER_EFFORT_OPTION_DESCRIPTION =
  'reasoning effort for the companion Thinker (minimal, low, medium, high, xhigh, or max)';

const THINKER_ADVISOR_OPTION_DESCRIPTION =
  'optional advisor model reviewing companion Thinker plans and turn folds (provider/model or off)';

const THINKER_ADVISOR_EFFORT_OPTION_DESCRIPTION =
  'reasoning effort for the Thinker Advisor (minimal, low, medium, high, xhigh, or max)';

const ADVISOR_MODE_OPTION_DESCRIPTION =
  'advisor mode for this Session: off, tool, proactive, guarded, or adaptive';

const ADVISOR_EFFORT_OPTION_DESCRIPTION =
  'reasoning effort for the Advisor (minimal, low, medium, high, xhigh, or max)';

const ADVISOR_SOURCE_OPTION_DESCRIPTION =
  'stream inspected by the Advisor: auto, worker, thinker_raw, or evidence';

const ADVISOR_EVERY_STEPS_OPTION_DESCRIPTION =
  'proactive advisor review interval in assistant steps (1-1000)';

const ADVISOR_COOLDOWN_STEPS_OPTION_DESCRIPTION =
  'minimum worker steps between advisor consultations in advisor modes (0-1000)';

const ADVISOR_HORIZON_STEPS_OPTION_DESCRIPTION =
  'commit-horizon step threshold to fire an off-thread evidence advisor when zero repo edits occurred (0 disables, 1-1000)';

const ADVISOR_PLAN_STYLE_OPTION_DESCRIPTION =
  'off-thread evidence advisor output style: standard (default) or conditional (multi-branch decision tree)';

const ADVISOR_MAX_CALLS_OPTION_DESCRIPTION =
  'maximum counted off-thread advisor consultations per Session (1-100, default 4 for horizon/stall triggers)';

function parseEnumOption<T extends string>(
  value: string,
  flag: string,
  allowed: readonly T[],
): T {
  const normalized = value.trim().toLowerCase();
  const match = allowed.find((candidate) => candidate === normalized);
  if (match) return match;
  throw new InvalidArgumentError(`${flag} must be one of ${allowed.join(', ')}`);
}

function parseBoundedIntOption(
  value: string | number,
  flag: string,
  min: number,
  max: number,
): number {
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else {
    const trimmed = value.trim();
    if (!isAsciiDigitsString(trimmed)) {
      throw new InvalidArgumentError(`${flag} must be an integer between ${min} and ${max}`);
    }
    parsed = Number(trimmed);
  }
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new InvalidArgumentError(`${flag} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function parseProviderModelOption(
  value: string,
  flag: string,
  options: { readonly allowKeywords?: Readonly<Record<string, string>> } = {},
): string {
  const trimmed = value.trim();
  const keyword = options.allowKeywords?.[trimmed.toLowerCase()];
  if (keyword !== undefined) return keyword;
  const canonicalKeywords = options.allowKeywords
    ? [...new Set(Object.values(options.allowKeywords))]
    : [];
  const expected =
    canonicalKeywords.length > 0
      ? `provider/model or ${canonicalKeywords.join(' or ')}`
      : 'provider/model';
  const slash = trimmed.indexOf('/');
  if (slash < 1 || slash === trimmed.length - 1 || containsWhitespace(trimmed)) {
    throw new InvalidArgumentError(`${flag} must use ${expected}`);
  }
  if (trimmed.slice(slash + 1).includes('#')) {
    throw new InvalidArgumentError(`${flag} does not take a #variant; use ${expected}`);
  }
  return trimmed;
}

function parseContextStrategyCliOption(value: string): ContextStrategyCliValue {
  const v = value.trim().toLowerCase();
  if (v === 'raw' || v === 'default' || v === 'off') return 'raw';
  if (v === 'graph' || v === 'structured' || v === 'living') return 'graph';
  if (v === 'fold' || v === 'fast' || v === 'tree_fold') return 'fold';
  if (v === 'tail' || v === 'structured_tail' || v === 'aosst') return 'tail';
  throw new InvalidArgumentError('context-mode must be graph, fold, tail, or raw');
}

function parseContextPresetCliOption(value: string): ContextPreset {
  return parseEnumOption(value, 'context-preset', CONTEXT_PRESETS);
}

function parseStagesCliOption(value: string): StageTrackingCliValue {
  return parseEnumOption(value, 'stages', STAGE_TRACKING_MODES);
}

function parseToolOutputModeCliOption(value: string): ToolOutputAdmissionMode {
  return parseEnumOption(value, 'tool-output-mode', TOOL_OUTPUT_ADMISSION_MODES);
}

function parseWorkerCompactionCliOption(value: string): ContextCompressionStrategyId {
  return parseEnumOption(value, 'compaction', WORKER_COMPACTION_STRATEGIES);
}

function parseThinkerCompactionCliOption(value: string): ContextCompressionStrategyId {
  return parseEnumOption(value, 'thinker-compaction', THINKER_COMPACTION_STRATEGIES);
}

function parseStrategyEffortCliOption(
  value: string,
  flag = 'effort',
): StrategyEffortCliValue {
  return parseEnumOption(value, flag, STRATEGY_EFFORT_CLI_VALUES);
}

function parseAdvisorModeCliOption(value: string): AdvisorSessionMode {
  return parseEnumOption(value, 'advisor-mode', ADVISOR_SESSION_MODES);
}

function parseAdvisorSourceCliOption(value: string): AdvisorStreamSource {
  return parseEnumOption(value, 'advisor-source', ADVISOR_STREAM_SOURCES);
}

function parseAdvisorPlanStyleCliOption(value: string): AdvisorPlanStyle {
  return parseEnumOption(value, 'advisor-plan-style', ADVISOR_PLAN_STYLES);
}

function isAsciiDigitsString(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function containsWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12) {
      return true;
    }
  }
  return false;
}

export interface RawContextStrategyCliOptions {
  readonly contextPreset?: ContextPreset | string;
  readonly contextMode?: ContextStrategyCliValue;
  readonly stages?: StageTrackingCliValue;
  readonly compaction?: ContextCompressionStrategyId | string;
  readonly thinkerCompaction?: ContextCompressionStrategyId | string;
  readonly proactiveCompaction?: boolean;
  readonly thinkerModel?: string;
  readonly thinkerEffort?: string;
  readonly thinkerAdvisor?: string;
  readonly thinkerAdvisorEffort?: string;
  readonly advisor?: string;
  readonly advisorMode?: AdvisorSessionMode | string;
  readonly advisorEffort?: string;
  readonly advisorSource?: AdvisorStreamSource | string;
  readonly advisorEverySteps?: number | string;
  readonly advisorCooldownSteps?: number | string;
  readonly advisorHorizonSteps?: number | string;
  readonly advisorPlanStyle?: AdvisorPlanStyle | string;
  readonly advisorMaxCalls?: number | string;
  readonly structuralGuards?: boolean;
  readonly toolOutputMode?: ToolOutputAdmissionMode | string;
  readonly toolOutputMinBytes?: number | string;
  readonly toolOutputFilterModel?: string;
  readonly toolOutputFilterEffort?: string;
}

export const CONTEXT_STRATEGY_CLI_KEYS = [
  'contextPreset',
  'contextMode',
  'stages',
  'compaction',
  'thinkerCompaction',
  'proactiveCompaction',
  'thinkerModel',
  'thinkerEffort',
  'thinkerAdvisor',
  'thinkerAdvisorEffort',
  'advisor',
  'advisorMode',
  'advisorEffort',
  'advisorSource',
  'advisorEverySteps',
  'advisorCooldownSteps',
  'advisorHorizonSteps',
  'advisorPlanStyle',
  'advisorMaxCalls',
  'structuralGuards',
  'toolOutputMode',
  'toolOutputMinBytes',
  'toolOutputFilterModel',
  'toolOutputFilterEffort',
] as const satisfies readonly (keyof RawContextStrategyCliOptions)[];

export function mergeContextStrategyCliOptions(
  commandOpts: RawContextStrategyCliOptions,
  rootOpts: RawContextStrategyCliOptions,
): RawContextStrategyCliOptions {
  const merged: Record<string, unknown> = {};
  for (const key of CONTEXT_STRATEGY_CLI_KEYS) {
    const value = commandOpts[key] !== undefined ? commandOpts[key] : rootOpts[key];
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged as RawContextStrategyCliOptions;
}

export function addContextStrategyCliOptions(
  command: Command,
  options: { readonly includeAdvisor?: boolean } = {},
): Command {
  command
    .addOption(
      new Option('--context-preset <preset>', CONTEXT_PRESET_OPTION_DESCRIPTION).argParser(
        parseContextPresetCliOption,
      ),
    )
    .addOption(
      new Option('--context-mode <strategy>', CONTEXT_MODE_OPTION_DESCRIPTION).argParser(
        parseContextStrategyCliOption,
      ),
    )
    .addOption(
      new Option('--stages <mode>', STAGES_OPTION_DESCRIPTION).argParser(parseStagesCliOption),
    )
    .addOption(
      new Option('--tool-output-mode <mode>', TOOL_OUTPUT_MODE_OPTION_DESCRIPTION).argParser(
        parseToolOutputModeCliOption,
      ),
    )
    .addOption(
      new Option('--tool-output-min-bytes <bytes>', TOOL_OUTPUT_MIN_BYTES_OPTION_DESCRIPTION)
        .argParser((value) =>
          parseBoundedIntOption(
            value,
            'tool-output-min-bytes',
            MIN_TOOL_OUTPUT_MIN_BYTES,
            MAX_TOOL_OUTPUT_MIN_BYTES,
          ),
        )
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--tool-output-filter-model <provider/model>',
        TOOL_OUTPUT_FILTER_MODEL_OPTION_DESCRIPTION,
      )
        .argParser((value) => parseProviderModelOption(value, '--tool-output-filter-model'))
        .hideHelp(),
    )
    .addOption(
      new Option('--tool-output-filter-effort <level>', TOOL_OUTPUT_FILTER_EFFORT_OPTION_DESCRIPTION)
        .argParser((value) => parseStrategyEffortCliOption(value, 'tool-output-filter-effort'))
        .hideHelp(),
    )
    .addOption(new Option('--structural-guards', STRUCTURAL_GUARDS_OPTION_DESCRIPTION))
    .addOption(
      new Option('--no-structural-guards', NO_STRUCTURAL_GUARDS_OPTION_DESCRIPTION).hideHelp(),
    )
    .addOption(
      new Option('--compaction <strategy>', COMPACTION_OPTION_DESCRIPTION).argParser(
        parseWorkerCompactionCliOption,
      ),
    )
    .addOption(
      new Option('--proactive-compaction', PROACTIVE_COMPACTION_OPTION_DESCRIPTION),
    )
    .addOption(
      new Option('--no-proactive-compaction', NO_PROACTIVE_COMPACTION_OPTION_DESCRIPTION).hideHelp(),
    )
    .addOption(
      new Option(
        '--thinker-compaction <strategy>',
        THINKER_COMPACTION_OPTION_DESCRIPTION,
      ).argParser(parseThinkerCompactionCliOption),
    )
    .addOption(
      new Option('--thinker-model <provider/model|same>', THINKER_MODEL_OPTION_DESCRIPTION).argParser(
        (value) =>
          parseProviderModelOption(value, '--thinker-model', {
            allowKeywords: { same: 'same' },
          }),
      ),
    )
    .addOption(
      new Option('--thinker-effort <level>', THINKER_EFFORT_OPTION_DESCRIPTION).argParser((value) =>
        parseStrategyEffortCliOption(value, 'thinker-effort'),
      ),
    )
    .addOption(
      new Option(
        '--thinker-advisor <provider/model|off>',
        THINKER_ADVISOR_OPTION_DESCRIPTION,
      ).argParser((value) =>
        parseProviderModelOption(value, '--thinker-advisor', {
          allowKeywords: { off: 'off', none: 'off' },
        }),
      ),
    )
    .addOption(
      new Option(
        '--thinker-advisor-effort <level>',
        THINKER_ADVISOR_EFFORT_OPTION_DESCRIPTION,
      ).argParser((value) => parseStrategyEffortCliOption(value, 'thinker-advisor-effort')),
    );
  if (options.includeAdvisor) {
    command.addOption(
      new Option(
        '--advisor <provider/model|off>',
        'select the advisor for this Session only, or off; config.yaml is unchanged',
      ),
    );
  }
  return command
    .addOption(
      new Option('--advisor-mode <mode>', ADVISOR_MODE_OPTION_DESCRIPTION).argParser(
        parseAdvisorModeCliOption,
      ),
    )
    .addOption(
      new Option('--advisor-effort <level>', ADVISOR_EFFORT_OPTION_DESCRIPTION).argParser((value) =>
        parseStrategyEffortCliOption(value, 'advisor-effort'),
      ),
    )
    .addOption(
      new Option('--advisor-source <source>', ADVISOR_SOURCE_OPTION_DESCRIPTION).argParser(
        parseAdvisorSourceCliOption,
      ),
    )
    .addOption(
      new Option(
        '--advisor-every-steps <count>',
        ADVISOR_EVERY_STEPS_OPTION_DESCRIPTION,
      ).argParser((value) =>
        parseBoundedIntOption(value, 'advisor-every-steps', 1, ADVISOR_REVIEW_MAX_EVERY_STEPS),
      ),
    )
    .addOption(
      new Option(
        '--advisor-cooldown-steps <count>',
        ADVISOR_COOLDOWN_STEPS_OPTION_DESCRIPTION,
      ).argParser((value) =>
        parseBoundedIntOption(value, 'advisor-cooldown-steps', 0, ADVISOR_MAX_COOLDOWN_STEPS),
      ),
    )
    .addOption(
      new Option('--advisor-horizon-steps <count>', ADVISOR_HORIZON_STEPS_OPTION_DESCRIPTION)
        .argParser((value) =>
          parseBoundedIntOption(value, 'advisor-horizon-steps', 0, MAX_ADVISOR_HORIZON_STEPS),
        )
        .hideHelp(),
    )
    .addOption(
      new Option('--advisor-plan-style <style>', ADVISOR_PLAN_STYLE_OPTION_DESCRIPTION)
        .argParser(parseAdvisorPlanStyleCliOption)
        .hideHelp(),
    )
    .addOption(
      new Option('--advisor-max-calls <count>', ADVISOR_MAX_CALLS_OPTION_DESCRIPTION)
        .argParser((value) =>
          parseBoundedIntOption(value, 'advisor-max-calls', 1, MAX_ADVISOR_MAX_CALLS),
        )
        .hideHelp(),
    );
}

export function buildContextStrategyPayloadFromCli(
  raw: RawContextStrategyCliOptions,
): SessionContextStrategyPayload | undefined {
  const payload: {
    -readonly [K in keyof SessionContextStrategyPayload]: SessionContextStrategyPayload[K];
  } = {};

  if (raw.contextPreset !== undefined) {
    const preset = parseContextPresetCliOption(String(raw.contextPreset));
    if (preset === 'standard') {
      payload.contextMode = 'raw';
      payload.toolOutputMode = 'raw';
      payload.structuralGuards = false;
    } else if (preset === 'guarded') {
      payload.toolOutputMode = 'stub';
      payload.structuralGuards = true;
    } else {
      payload.toolOutputMode = 'filter';
      payload.structuralGuards = true;
    }
  }

  if (raw.contextMode !== undefined) {
    payload.contextMode = parseContextStrategyCliOption(raw.contextMode);
  }
  if (raw.stages !== undefined) {
    payload.stages = parseStagesCliOption(raw.stages);
  }
  if (raw.compaction !== undefined) {
    payload.workerCompaction = parseWorkerCompactionCliOption(String(raw.compaction));
  }
  if (raw.thinkerCompaction !== undefined) {
    payload.thinkerCompaction = parseThinkerCompactionCliOption(String(raw.thinkerCompaction));
  }
  if (raw.proactiveCompaction !== undefined) {
    payload.proactiveCompaction = raw.proactiveCompaction;
  }
  if (raw.thinkerModel !== undefined) {
    payload.thinkerModel = parseProviderModelOption(raw.thinkerModel, '--thinker-model', {
      allowKeywords: { same: 'same' },
    });
  }
  if (raw.thinkerEffort !== undefined) {
    payload.thinkerEffort = parseStrategyEffortCliOption(raw.thinkerEffort, 'thinker-effort');
  }
  if (raw.thinkerAdvisor !== undefined) {
    payload.thinkerAdvisorModel = parseProviderModelOption(
      raw.thinkerAdvisor,
      '--thinker-advisor',
      { allowKeywords: { off: 'off', none: 'off' } },
    );
  }
  if (raw.thinkerAdvisorEffort !== undefined) {
    payload.thinkerAdvisorEffort = parseStrategyEffortCliOption(
      raw.thinkerAdvisorEffort,
      'thinker-advisor-effort',
    );
  }
  if (raw.advisor !== undefined) {
    const parsedAdvisor = parseAdvisorOverride(raw.advisor);
    if (parsedAdvisor.enabled) {
      payload.advisorModel = `${parsedAdvisor.providerId}/${parsedAdvisor.modelId}`;
      if (raw.advisorMode === undefined) {
        payload.advisorMode = 'tool';
      }
    } else {
      payload.advisorModel = 'off';
      if (raw.advisorMode === undefined) {
        payload.advisorMode = 'off';
      }
    }
  }
  if (raw.advisorMode !== undefined) {
    payload.advisorMode = parseAdvisorModeCliOption(String(raw.advisorMode));
  }
  if (raw.advisorEffort !== undefined) {
    payload.advisorEffort = parseStrategyEffortCliOption(raw.advisorEffort, 'advisor-effort');
  }
  if (raw.advisorSource !== undefined) {
    payload.advisorSource = parseAdvisorSourceCliOption(String(raw.advisorSource));
  }
  if (raw.advisorEverySteps !== undefined) {
    payload.advisorEverySteps = parseBoundedIntOption(
      raw.advisorEverySteps,
      'advisor-every-steps',
      1,
      ADVISOR_REVIEW_MAX_EVERY_STEPS,
    );
  }
  if (raw.advisorCooldownSteps !== undefined) {
    payload.advisorCooldownSteps = parseBoundedIntOption(
      raw.advisorCooldownSteps,
      'advisor-cooldown-steps',
      0,
      ADVISOR_MAX_COOLDOWN_STEPS,
    );
  }
  if (raw.advisorHorizonSteps !== undefined) {
    payload.advisorHorizonSteps = parseBoundedIntOption(
      raw.advisorHorizonSteps,
      'advisor-horizon-steps',
      0,
      MAX_ADVISOR_HORIZON_STEPS,
    );
  }
  if (raw.advisorPlanStyle !== undefined) {
    payload.advisorPlanStyle = parseAdvisorPlanStyleCliOption(String(raw.advisorPlanStyle));
  }
  if (raw.advisorMaxCalls !== undefined) {
    payload.advisorMaxCalls = parseBoundedIntOption(
      raw.advisorMaxCalls,
      'advisor-max-calls',
      1,
      MAX_ADVISOR_MAX_CALLS,
    );
  }
  if (raw.structuralGuards !== undefined) {
    payload.structuralGuards = raw.structuralGuards;
  }
  if (raw.toolOutputMode !== undefined) {
    payload.toolOutputMode = parseToolOutputModeCliOption(String(raw.toolOutputMode));
  }
  if (raw.toolOutputMinBytes !== undefined) {
    payload.toolOutputMinBytes = parseBoundedIntOption(
      raw.toolOutputMinBytes,
      'tool-output-min-bytes',
      MIN_TOOL_OUTPUT_MIN_BYTES,
      MAX_TOOL_OUTPUT_MIN_BYTES,
    );
  }
  if (raw.toolOutputFilterModel !== undefined) {
    payload.toolOutputFilterModel = parseProviderModelOption(
      raw.toolOutputFilterModel,
      '--tool-output-filter-model',
    );
  }
  if (raw.toolOutputFilterEffort !== undefined) {
    payload.toolOutputFilterEffort = parseStrategyEffortCliOption(
      raw.toolOutputFilterEffort,
      'tool-output-filter-effort',
    );
  }

  return Object.keys(payload).length > 0 ? payload : undefined;
}

export function hasExtendedContextStrategyFields(
  payload: SessionContextStrategyPayload | undefined,
): payload is SessionContextStrategyPayload {
  if (!payload) return false;
  return Object.entries(payload).some(
    ([key, value]) => key !== 'contextMode' && key !== 'stages' && value !== undefined,
  );
}

export function applyContextStrategyEnv(options: {
  readonly contextMode?: string;
  readonly stages?: string;
}): void {
  if (options.contextMode) {
    process.env.NCODE_CONTEXT_MODE = options.contextMode;
  }
  if (options.stages) {
    process.env.NCODE_STAGES = options.stages;
  }
}

export interface TuiInteractiveLaunchRequest {
  readonly initialPrompt?: string;
  readonly bunny?: boolean;
  readonly mode?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly contextLimit?: number;
  /** `--advisor`: provider/model or off for the startup Session only; the default is unchanged. */
  readonly advisor?: string;
  readonly sessionId?: string;
  readonly showSessionPicker?: boolean;
  readonly continueLatestSession?: boolean;
  readonly workspaceDir?: string;
  readonly resumeDraftAfterLogin?: boolean;
  readonly tuiMode?: TuiMode;
  readonly contextMode?: McodeContextMode;
  readonly contextStrategy?: ContextStrategyCliValue;
  readonly stages?: StageTrackingCliValue;
  readonly contextStrategyPayload?: SessionContextStrategyPayload;
  /**
   * `--ptc` (true) or `--no-ptc` (false): Programmatic Tool Calling for new Sessions in this
   * process only; absent leaves config.yaml and the surface default in charge.
   */
  readonly ptc?: boolean;
  readonly lane?: string;
  /** Explicit `--profile <name>`; travels with the request into the daemon targets. */
  readonly profile?: string;
  /**
   * Explicit `--no-daemon`: the agent runs in THIS process (tool spawns are
   * children of the caller — what isolated/wrapper runs need). Overrides
   * MCODE_SERVER_MODE for this invocation.
   */
  readonly noDaemon?: boolean;
  readonly systemPromptOverrides?: SystemPromptOverrides;
}

export interface RawTuiInteractiveOptions
  extends RawSystemPromptOptions,
    RawContextStrategyCliOptions {
  readonly bunny?: boolean;
  readonly mode?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly session?: string | boolean;
  readonly continue?: boolean;
  readonly resume?: string;
  readonly tuiMode?: TuiMode;
  readonly prompt?: string;
  readonly ptc?: boolean;
  readonly lane?: string;
  readonly profile?: string;
  readonly env?: TuiBuildEnvironment;
  /** Commander's negated `--no-daemon` flag (absent ⇒ true). */
  readonly daemon?: boolean;
}

export interface InteractiveCliContractOptions {
  readonly allowStartupEnvironmentSelection?: boolean;
  readonly exposeManagedBackendLane?: boolean;
  /** False in a package without the advisor (`beta.advisor`): `--advisor` is not registered. */
  readonly exposeAdvisor?: boolean;
  /** Registered in packages that expose the Bunny CLI shortcut (internal builds). */
  readonly exposeBunny?: boolean;
}

export function applyInteractiveCliContract(
  command: Command,
  options: InteractiveCliContractOptions = {},
): Command {
  command.argument('[prompt]', 'task to execute in the interactive TUI');
  if (options.exposeManagedBackendLane) {
    command.addOption(
      new Option('--lane <lane>', 'managed backend lane for test or staging builds'),
    );
  }
  if (options.exposeBunny) {
    command.addOption(new Option('--bunny', 'open Bunny mode in the interactive TUI'));
  }
  const configured = command
    .addOption(new Option('--mode <name>', TASK_MODE_OPTION_DESCRIPTION))
    .addOption(
      new Option('-m, --model <provider/model>', 'select the model for this Session only'),
    )
    .addOption(
      new Option('--effort <level>', 'override the reasoning effort for this Session only'),
    );
  if (options.exposeAdvisor !== false) {
    configured.addOption(
      new Option(
        '--advisor <provider/model|off>',
        'select the advisor for this Session only, or off; the default is unchanged, and a model turns the advisor switch on',
      ),
    );
  }
  configured
    .addOption(
      new Option('--session [id]', 'open a Session by id, or browse Sessions when id is omitted'),
    )
    .addOption(new Option('-c, --continue', 'continue the latest Session in the current workspace'))
    .addOption(
      new Option('--tui-mode <mode>', 'TUI mode: regular (default) or fullscreen').argParser(
        parseTuiMode,
      ),
    )
    .addOption(
      new Option('--prompt <tier>', PROMPT_TIER_OPTION_DESCRIPTION).argParser(parseContextMode),
    );
  addContextStrategyCliOptions(configured);
  configured
    .addOption(new Option('--resume <id>').hideHelp())
    .addOption(
      new Option(
        '--no-daemon',
        'run the agent in this process without the daemon (overrides NCODE_SERVER_MODE)',
      ),
    );
  applyPtcCliOptions(configured);
  applyProfileCliOption(configured);
  applySystemPromptCliOptions(configured).allowExcessArguments(false).showHelpAfterError();
  if (options.allowStartupEnvironmentSelection) {
    configured.addOption(
      new Option(
        '--env <environment>',
        'startup environment for the internal package: test, staging (pre), or prod',
      ).argParser(parseStartupEnvironmentOption),
    );
  }
  return configured;
}

export function resolveInteractiveLaunchRequest(
  prompt: string | undefined,
  commandOptions: RawTuiInteractiveOptions,
): TuiInteractiveLaunchRequest {
  if (prompt && RETIRED_TOP_LEVEL_COMMAND_NAMES.has(prompt)) {
    throw new Error('too many arguments');
  }
  const explicitSessionId =
    typeof commandOptions.session === 'string' ? commandOptions.session.trim() : undefined;
  const compatibilitySessionId = commandOptions.resume?.trim();
  const showSessionPicker = commandOptions.session === true;
  const requestedModes = [
    Boolean(explicitSessionId || showSessionPicker),
    Boolean(compatibilitySessionId),
    commandOptions.continue === true,
  ].filter(Boolean).length;
  if (requestedModes > 1) {
    throw new Error('--session, --continue, and --resume cannot be combined');
  }
  const resolvedMode =
    commandOptions.mode !== undefined ? resolveCliTaskMode(commandOptions.mode) : undefined;
  const requestedContextMode = commandOptions.prompt ?? resolvedMode?.prompt;
  if (
    requestedContextMode !== undefined &&
    requestedContextMode !== 'full' &&
    (explicitSessionId || compatibilitySessionId || showSessionPicker || commandOptions.continue)
  ) {
    throw new Error(`--prompt ${requestedContextMode} requires a new Session`);
  }
  const sessionId = explicitSessionId || compatibilitySessionId;
  const rawModel = commandOptions.model ?? resolvedMode?.model;
  const model = rawModel?.trim();
  if (rawModel !== undefined) {
    parseHeadlessModelOverride(model ?? '');
    if (showSessionPicker) {
      throw new Error(
        '--model requires a Session id with --session; use --session <id> or --continue.',
      );
    }
  }
  const rawEffort =
    commandOptions.effort !== undefined
      ? commandOptions.effort
      : commandOptions.model === undefined
        ? resolvedMode?.effort
        : undefined;
  const effort = rawEffort?.trim();
  if (commandOptions.effort !== undefined && !effort) {
    throw new Error('--effort cannot be empty.');
  }
  const rawAdvisor = commandOptions.advisor ?? resolvedMode?.advisor;
  const advisor = rawAdvisor?.trim();
  if (rawAdvisor !== undefined) {
    parseAdvisorOverride(advisor ?? '');
    if (showSessionPicker) {
      throw new Error(
        '--advisor requires a Session id with --session; use --session <id> or --continue.',
      );
    }
  }
  const mergedStrategyOptions: RawContextStrategyCliOptions = {
    ...commandOptions,
    ...(advisor !== undefined ? { advisor } : {}),
    ...(commandOptions.advisorEffort === undefined &&
    commandOptions.advisor === undefined &&
    resolvedMode?.advisorEffort !== undefined
      ? { advisorEffort: resolvedMode.advisorEffort }
      : {}),
    ...(commandOptions.advisorMode === undefined &&
    commandOptions.advisor === undefined &&
    resolvedMode?.advisorMode !== undefined
      ? { advisorMode: resolvedMode.advisorMode }
      : {}),
  };
  const contextStrategyPayload = buildContextStrategyPayloadFromCli(mergedStrategyOptions);
  const systemPromptOverrides = resolveSystemPromptOverrides(commandOptions);
  validateBunnyStartup({
    bunny: commandOptions.bunny,
    showSessionPicker,
    contextMode: requestedContextMode,
  });
  const effectiveContextLimit =
    commandOptions.model === undefined ? resolvedMode?.contextLimit : undefined;
  const effectivePtc =
    typeof commandOptions.ptc === 'boolean' ? commandOptions.ptc : resolvedMode?.ptc;
  return {
    ...(prompt ? { initialPrompt: prompt } : {}),
    ...(commandOptions.bunny ? { bunny: true } : {}),
    ...(resolvedMode ? { mode: resolvedMode.id } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(effectiveContextLimit !== undefined ? { contextLimit: effectiveContextLimit } : {}),
    ...(advisor ? { advisor } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(showSessionPicker ? { showSessionPicker: true } : {}),
    ...(commandOptions.continue ? { continueLatestSession: true } : {}),
    ...(commandOptions.tuiMode ? { tuiMode: commandOptions.tuiMode } : {}),
    ...(requestedContextMode &&
    requestedContextMode !== 'full' &&
    isMcodeContextMode(requestedContextMode)
      ? { contextMode: requestedContextMode }
      : {}),
    ...(contextStrategyPayload?.contextMode
      ? { contextStrategy: contextStrategyPayload.contextMode }
      : {}),
    ...(contextStrategyPayload?.stages ? { stages: contextStrategyPayload.stages } : {}),
    ...(contextStrategyPayload ? { contextStrategyPayload } : {}),
    ...(typeof effectivePtc === 'boolean' ? { ptc: effectivePtc } : {}),
    ...(commandOptions.lane ? { lane: commandOptions.lane } : {}),
    ...(commandOptions.profile ? { profile: commandOptions.profile } : {}),
    ...(commandOptions.daemon === false ? { noDaemon: true } : {}),
    ...(systemPromptOverrides ? { systemPromptOverrides } : {}),
  };
}

export function applyExecCliContract(
  command: Command,
  options: Pick<InteractiveCliContractOptions, 'exposeAdvisor'> = {},
): Command {
  const configured = command
    .argument('[prompt]', 'task to execute')
    .addOption(new Option('--input <source>', 'read explicit input; only "-" is supported'))
    .addOption(new Option('--input-format <format>', 'input format: text or json').default('text'))
    .addOption(new Option('--cwd <path>', 'workspace directory'))
    .addOption(
      new Option('--file <path>', 'attach a file (repeatable)')
        .argParser(collectOptionValue)
        .default([]),
    )
    .addOption(new Option('--mode <name>', TASK_MODE_OPTION_DESCRIPTION))
    .addOption(new Option('-m, --model <provider/model>', 'override the model for this Run only'))
    .addOption(new Option('--effort <level>', 'override the reasoning effort for this Run only'));
  if (options.exposeAdvisor !== false) {
    configured.addOption(
      new Option(
        '--advisor <provider/model|off>',
        "set the advisor of this Run's Session, or off; the default is unchanged, and a model turns the advisor switch on",
      ),
    );
  }
  configured.addOption(
    new Option('--prompt <tier>', PROMPT_TIER_OPTION_DESCRIPTION).argParser(parseContextMode),
  );
  addContextStrategyCliOptions(configured);
  configured
    .addOption(
      new Option('--prompt-mode <mode>', 'Prompt mode: tui, coding, or work')
        .choices(['tui', 'coding', 'work'])
        .default('tui'),
    )
    .addOption(new Option('--session <id>', 'run in an existing active Session'))
    .addOption(new Option('-c, --continue', 'continue the latest active Session in --cwd'))
    .addOption(
      new Option('--config <path>', 'use an explicit Runtime config file for this process'),
    )
    .addOption(
      new Option(
        '--permission <policy>',
        'permission policy: smart, full, or off (ask requires TUI/ACP)',
      ).default('smart'),
    )
    .addOption(new Option('--timeout <duration>', 'Run timeout, for example 30s or 2m'))
    .addOption(new Option('--max-steps <count>', 'maximum assistant steps'))
    .addOption(new Option('--output-format <format>', 'output format: text, json, or stream-json'))
    .addOption(
      new Option(
        '--diagnostics-dir <path>',
        'save bounded execution diagnostics to a fresh directory',
      ),
    )
    .addOption(
      new Option(
        '--output-schema <schema>',
        'JSON Schema file or inline object for the final answer',
      ),
    )
    .addOption(
      new Option('-o, --output-last-message <path>', 'write the final agent message to a file'),
    )
    .addOption(
      new Option(
        '--no-daemon',
        'run the agent in this process without the daemon (overrides NCODE_SERVER_MODE)',
      ),
    )
    .addOption(
      new Option(
        '--no-builtin-tools',
        'disable every built-in tool; only MCP servers remain (implies --no-daemon)',
      ),
    );
  applyPtcCliOptions(configured);
  applyProfileCliOption(configured);
  return applySystemPromptCliOptions(configured);
}

export function applyExecReviewCliContract(command: Command): Command {
  const configured = command
    .addOption(new Option('--cwd <path>', 'workspace directory'))
    .addOption(new Option('-m, --model <provider/model>', 'override the model for this Run only'))
    .addOption(
      new Option('--advisor <provider/model|off>', 'select the advisor model for this Session only, or off'),
    )
    .addOption(new Option('--effort <level>', 'override the reasoning effort for this Run only'))
    .addOption(
      new Option('--config <path>', 'use an explicit Runtime config file for this process'),
    )
    .addOption(
      new Option(
        '--permission <policy>',
        'permission policy: smart, full, or off (ask requires TUI/ACP)',
      ).default('smart'),
    )
    .addOption(new Option('--timeout <duration>', 'Run timeout, for example 30s or 2m'))
    .addOption(new Option('--max-steps <count>', 'maximum assistant steps'))
    .addOption(new Option('--output-format <format>', 'output format: text, json, or stream-json'))
    .addOption(
      new Option('-o, --output-last-message <path>', 'write the final review result to a file'),
    );
  applyProfileCliOption(configured);
  return applySystemPromptCliOptions(configured).allowExcessArguments(false).showHelpAfterError();
}

export function applyPtcCliOptions(command: Command): Command {
  command
    .addOption(new Option('--ptc', PTC_OPTION_DESCRIPTION))
    .addOption(
      new Option(
        '--no-ptc',
        'call tools directly instead of through run_code for Sessions this process creates or compacts; config.yaml is unchanged',
      ),
    );
  rejectCombinedPtcFlags(command);
  return command;
}

export function inheritPtcOption(
  command: Command,
  options: { readonly ptc?: boolean },
): boolean | undefined {
  if (command.getOptionValueSource('ptc') === 'cli') return options.ptc;
  for (let parent = command.parent; parent; parent = parent.parent) {
    if (parent.getOptionValueSource('ptc') === 'cli') {
      return parent.getOptionValue('ptc') as boolean;
    }
  }
  return undefined;
}

export function applyProfileCliOption(command: Command): Command {
  return command.addOption(
    new Option('--profile <name>', PROFILE_OPTION_DESCRIPTION).argParser(parseProfileCliOption),
  );
}

export function inheritProfileOption(command: Command): string | undefined {
  for (let current: Command | null = command; current; current = current.parent) {
    if (current.getOptionValueSource('profile') === 'cli') {
      return current.getOptionValue('profile') as string;
    }
  }
  return undefined;
}

export function rejectUnsupportedProfileOption(command: Command): void {
  if (command.options.some((option) => option.attributeName() === 'profile')) return;
  for (let parent = command.parent; parent; parent = parent.parent) {
    if (parent.getOptionValueSource('profile') !== 'cli') continue;
    const path: string[] = [];
    for (let current: Command | null = command; current?.parent; current = current.parent) {
      path.unshift(current.name());
    }
    command.error(`error: option '--profile <name>' is not supported by '${path.join(' ')}'`, {
      code: 'commander.unknownOption',
    });
  }
}

/**
 * `--ptc` and `--no-ptc` share one value, so Commander alone would let the last one win;
 * passing both is a mistake to report instead of a choice to guess.
 */
function rejectCombinedPtcFlags(command: Command): void {
  const seen = new Set<string>();
  const record = (flag: '--ptc' | '--no-ptc'): void => {
    seen.add(flag);
    if (seen.size > 1) {
      command.error("error: options '--ptc' and '--no-ptc' cannot be used together", {
        code: 'commander.conflictingOption',
      });
    }
  };
  command.on('option:ptc', () => record('--ptc'));
  command.on('option:no-ptc', () => record('--no-ptc'));
}

function parseTuiMode(value: string): TuiMode {
  if (value === 'regular' || value === 'fullscreen') return value;
  throw new InvalidArgumentError('TUI mode must be regular or fullscreen');
}

export function parseContextMode(value: string): McodeContextMode {
  if (isMcodeContextMode(value)) return value;
  throw new InvalidArgumentError('prompt must be full, core, mini, or lightweight');
}

function parseProfileCliOption(value: string): string {
  try {
    assertValidProfileName(value);
    return parseTuiProfileName(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function parseStartupEnvironmentOption(value: string): TuiBuildEnvironment {
  try {
    return parseTuiStartupEnvironment(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

export function validateBunnyStartup(options: {
  readonly bunny?: boolean;
  readonly showSessionPicker?: boolean;
  readonly contextMode?: string;
}): void {
  if (!options.bunny) return;
  if (options.showSessionPicker) {
    throw new Error(
      '--bunny cannot be combined with the Session picker; omit --session or pass --session <id>.',
    );
  }
  if (options.contextMode !== undefined && options.contextMode !== 'full') {
    throw new Error('--bunny requires full prompt tier.');
  }
}

function collectOptionValue(value: string, previous: string[]): string[] {
  return [...previous, value];
}
