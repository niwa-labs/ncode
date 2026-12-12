import { InvalidArgumentError, Option, type Command } from 'commander';
import { assertValidProfileName } from '@mavis/config';
import {
  ADVISOR_SESSION_MODES,
  ADVISOR_STREAM_SOURCES,
  THINKER_COMPACTION_STRATEGIES,
  WORKER_COMPACTION_STRATEGIES,
  type AdvisorSessionMode,
  type AdvisorStreamSource,
  type ContextCompressionStrategyId,
  type SessionContextStrategyPayload,
} from '@mavis/protocol/local';
import { isAdvisorCooldownSteps, isAdvisorReviewEverySteps } from '@mavis/shared/advisor-call';
import { parseAdvisorOverride, parseHeadlessModelOverride } from '../headless/model-selection.js';
import type { TuiMode } from '../tui/engine/public.js';
import { parseTuiProfileName } from '../runtime/profile.js';
import { parseTuiStartupEnvironment } from './environment.js';
import type { TuiBuildEnvironment } from '../auth/environment.js';
import type { McodeContextMode } from '@mavis/shared/mcode-context-mode';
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

export type ContextStrategyCliValue = 'raw' | 'graph' | 'fold';
export type StageTrackingCliValue = 'off' | 'track' | 'steer';
export type StrategyEffortCliValue = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const STRATEGY_EFFORT_CLI_VALUES: readonly StrategyEffortCliValue[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export const CONTEXT_MODE_OPTION_DESCRIPTION =
  'context compression strategy: raw (default, no structured rewrite), graph (living nested_graph), or fold (fast tree_fold)';

export const STAGES_OPTION_DESCRIPTION =
  'companion stage progress & steering: off (default), track (read-only progress bar), or steer (progress bar + stage nudges)';

export const COMPACTION_OPTION_DESCRIPTION =
  'worker context compaction strategy: wire_verbatim, structured_graph, structured_fold, or off';

export const THINKER_COMPACTION_OPTION_DESCRIPTION =
  'companion Thinker self-compaction strategy: wire_verbatim, hybrid_rollover, or off';

export const THINKER_MODEL_OPTION_DESCRIPTION =
  'model for the companion Thinker in this Session (provider/model or same)';

export const THINKER_EFFORT_OPTION_DESCRIPTION =
  'reasoning effort for the companion Thinker (minimal, low, medium, high, xhigh, or max)';

export const THINKER_ADVISOR_OPTION_DESCRIPTION =
  'optional advisor model reviewing companion Thinker plans and turn folds (provider/model or off)';

export const THINKER_ADVISOR_EFFORT_OPTION_DESCRIPTION =
  'reasoning effort for the Thinker Advisor (minimal, low, medium, high, xhigh, or max)';

export const ADVISOR_MODE_OPTION_DESCRIPTION =
  'advisor mode for this Session: off, tool, triage, commit_gate, belief_ledger, dual, thinker_gated, or proactive';

export const ADVISOR_EFFORT_OPTION_DESCRIPTION =
  'reasoning effort for the Advisor (minimal, low, medium, high, xhigh, or max)';

export const ADVISOR_SOURCE_OPTION_DESCRIPTION =
  'stream inspected by the Advisor: auto, worker, thinker_raw, brief, or evidence';

export const ADVISOR_EVERY_STEPS_OPTION_DESCRIPTION =
  'proactive advisor review interval in assistant steps (1-1000)';

export const ADVISOR_COOLDOWN_STEPS_OPTION_DESCRIPTION =
  'minimum worker steps between advisor consultations in advisor modes (0-1000)';

export function parseContextStrategyCliOption(value: string): ContextStrategyCliValue {
  const v = value.trim().toLowerCase();
  if (v === 'raw' || v === 'default' || v === 'off') return 'raw';
  if (v === 'graph' || v === 'structured' || v === 'living') return 'graph';
  if (v === 'fold' || v === 'fast' || v === 'tree_fold') return 'fold';
  throw new InvalidArgumentError('context-mode must be graph, fold, or raw');
}

export function parseStagesCliOption(value: string): StageTrackingCliValue {
  const v = value.trim().toLowerCase();
  if (v === 'off' || v === 'track' || v === 'steer') return v;
  throw new InvalidArgumentError('stages must be steer, track, or off');
}

export function parseWorkerCompactionCliOption(value: string): ContextCompressionStrategyId {
  const v = value.trim().toLowerCase();
  const match = WORKER_COMPACTION_STRATEGIES.find((candidate) => candidate === v);
  if (match) return match;
  throw new InvalidArgumentError(
    `compaction must be one of ${WORKER_COMPACTION_STRATEGIES.join(', ')}`,
  );
}

export function parseThinkerCompactionCliOption(value: string): ContextCompressionStrategyId {
  const v = value.trim().toLowerCase();
  const match = THINKER_COMPACTION_STRATEGIES.find((candidate) => candidate === v);
  if (match) return match;
  throw new InvalidArgumentError(
    `thinker-compaction must be one of ${THINKER_COMPACTION_STRATEGIES.join(', ')}`,
  );
}

export function parseThinkerModelCliOption(value: string): string {
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === 'same') return 'same';
  const slash = trimmed.indexOf('/');
  if (slash < 1 || slash === trimmed.length - 1 || /\s/.test(trimmed)) {
    throw new InvalidArgumentError('--thinker-model must use provider/model or same');
  }
  const modelId = trimmed.slice(slash + 1);
  if (modelId.includes('#')) {
    throw new InvalidArgumentError('--thinker-model does not take a #variant; use provider/model or same');
  }
  return trimmed;
}

export function parseThinkerAdvisorCliOption(value: string): string {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'off' || lower === 'none') return 'off';
  const slash = trimmed.indexOf('/');
  if (slash < 1 || slash === trimmed.length - 1 || /\s/.test(trimmed)) {
    throw new InvalidArgumentError('--thinker-advisor must use provider/model or off');
  }
  const modelId = trimmed.slice(slash + 1);
  if (modelId.includes('#')) {
    throw new InvalidArgumentError(
      '--thinker-advisor does not take a #variant; use provider/model or off',
    );
  }
  return trimmed;
}

export function parseStrategyEffortCliOption(value: string, flag = 'effort'): StrategyEffortCliValue {
  const v = value.trim().toLowerCase();
  const match = STRATEGY_EFFORT_CLI_VALUES.find((candidate) => candidate === v);
  if (match) return match;
  throw new InvalidArgumentError(
    `${flag} must be one of ${STRATEGY_EFFORT_CLI_VALUES.join(', ')}`,
  );
}

export function parseAdvisorModeCliOption(value: string): AdvisorSessionMode {
  const v = value.trim().toLowerCase();
  const match = ADVISOR_SESSION_MODES.find((candidate) => candidate === v);
  if (match) return match;
  throw new InvalidArgumentError(
    `advisor-mode must be one of ${ADVISOR_SESSION_MODES.join(', ')}`,
  );
}

export function parseAdvisorSourceCliOption(value: string): AdvisorStreamSource {
  const v = value.trim().toLowerCase();
  const match = ADVISOR_STREAM_SOURCES.find((candidate) => candidate === v);
  if (match) return match;
  throw new InvalidArgumentError(
    `advisor-source must be one of ${ADVISOR_STREAM_SOURCES.join(', ')}`,
  );
}

export function parseAdvisorEveryStepsCliOption(value: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new InvalidArgumentError('advisor-every-steps must be an integer between 1 and 1000');
  }
  const parsed = Number(trimmed);
  if (!isAdvisorReviewEverySteps(parsed)) {
    throw new InvalidArgumentError('advisor-every-steps must be an integer between 1 and 1000');
  }
  return parsed;
}

export function parseAdvisorCooldownStepsCliOption(value: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new InvalidArgumentError('advisor-cooldown-steps must be an integer between 0 and 1000');
  }
  const parsed = Number(trimmed);
  if (!isAdvisorCooldownSteps(parsed)) {
    throw new InvalidArgumentError('advisor-cooldown-steps must be an integer between 0 and 1000');
  }
  return parsed;
}

export interface RawContextStrategyCliOptions {
  readonly contextMode?: ContextStrategyCliValue;
  readonly stages?: StageTrackingCliValue;
  readonly compaction?: ContextCompressionStrategyId | string;
  readonly thinkerCompaction?: ContextCompressionStrategyId | string;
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
}

export function applyExtendedContextStrategyCliOptions(
  command: Command,
  options: { readonly includeAdvisor?: boolean } = {},
): Command {
  command
    .addOption(
      new Option('--compaction <strategy>', COMPACTION_OPTION_DESCRIPTION).argParser(
        parseWorkerCompactionCliOption,
      ),
    )
    .addOption(
      new Option(
        '--thinker-compaction <strategy>',
        THINKER_COMPACTION_OPTION_DESCRIPTION,
      ).argParser(parseThinkerCompactionCliOption),
    )
    .addOption(
      new Option('--thinker-model <provider/model|same>', THINKER_MODEL_OPTION_DESCRIPTION).argParser(
        parseThinkerModelCliOption,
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
      ).argParser(parseThinkerAdvisorCliOption),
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
      ).argParser(parseAdvisorEveryStepsCliOption),
    )
    .addOption(
      new Option(
        '--advisor-cooldown-steps <count>',
        ADVISOR_COOLDOWN_STEPS_OPTION_DESCRIPTION,
      ).argParser(parseAdvisorCooldownStepsCliOption),
    );
}

export function buildContextStrategyPayloadFromCli(
  raw: RawContextStrategyCliOptions,
): SessionContextStrategyPayload | undefined {
  const payload: {
    contextMode?: ContextStrategyCliValue;
    stages?: StageTrackingCliValue;
    workerCompaction?: ContextCompressionStrategyId;
    thinkerCompaction?: ContextCompressionStrategyId;
    thinkerModel?: string;
    thinkerEffort?: string;
    thinkerAdvisorModel?: string;
    thinkerAdvisorEffort?: string;
    advisorMode?: AdvisorSessionMode;
    advisorModel?: string;
    advisorEffort?: string;
    advisorSource?: AdvisorStreamSource;
    advisorEverySteps?: number;
    advisorCooldownSteps?: number;
  } = {};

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
  if (raw.thinkerModel !== undefined) {
    payload.thinkerModel = parseThinkerModelCliOption(raw.thinkerModel);
  }
  if (raw.thinkerEffort !== undefined) {
    payload.thinkerEffort = parseStrategyEffortCliOption(raw.thinkerEffort, 'thinker-effort');
  }
  if (raw.thinkerAdvisor !== undefined) {
    payload.thinkerAdvisorModel = parseThinkerAdvisorCliOption(raw.thinkerAdvisor);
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
    payload.advisorEverySteps =
      typeof raw.advisorEverySteps === 'number'
        ? (() => {
            if (!isAdvisorReviewEverySteps(raw.advisorEverySteps)) {
              throw new InvalidArgumentError(
                'advisor-every-steps must be an integer between 1 and 1000',
              );
            }
            return raw.advisorEverySteps;
          })()
        : parseAdvisorEveryStepsCliOption(raw.advisorEverySteps);
  }
  if (raw.advisorCooldownSteps !== undefined) {
    payload.advisorCooldownSteps =
      typeof raw.advisorCooldownSteps === 'number'
        ? (() => {
            if (!isAdvisorCooldownSteps(raw.advisorCooldownSteps)) {
              throw new InvalidArgumentError(
                'advisor-cooldown-steps must be an integer between 0 and 1000',
              );
            }
            return raw.advisorCooldownSteps;
          })()
        : parseAdvisorCooldownStepsCliOption(raw.advisorCooldownSteps);
  }

  return Object.keys(payload).length > 0 ? payload : undefined;
}

export function hasExtendedContextStrategyFields(
  payload: SessionContextStrategyPayload | undefined,
): payload is SessionContextStrategyPayload {
  if (!payload) return false;
  return (
    payload.workerCompaction !== undefined ||
    payload.thinkerCompaction !== undefined ||
    payload.thinkerModel !== undefined ||
    payload.thinkerEffort !== undefined ||
    payload.thinkerAdvisorModel !== undefined ||
    payload.thinkerAdvisorEffort !== undefined ||
    payload.advisorMode !== undefined ||
    payload.advisorModel !== undefined ||
    payload.advisorEffort !== undefined ||
    payload.advisorSource !== undefined ||
    payload.advisorEverySteps !== undefined ||
    payload.advisorCooldownSteps !== undefined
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
  readonly model?: string;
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
  readonly model?: string;
  readonly session?: string | boolean;
  readonly continue?: boolean;
  readonly resume?: string;
  readonly tuiMode?: TuiMode;
  readonly mode?: string;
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
    .addOption(
      new Option('-m, --model <provider/model>', 'select the model for this Session only'),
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
      new Option('--mode <mode>', 'Context mode: standard (default) or lightweight').argParser(
        parseContextMode,
      ),
    )
    .addOption(
      new Option('--context-mode <strategy>', CONTEXT_MODE_OPTION_DESCRIPTION).argParser(
        parseContextStrategyCliOption,
      ),
    )
    .addOption(
      new Option('--stages <mode>', STAGES_OPTION_DESCRIPTION).argParser(parseStagesCliOption),
    );
  applyExtendedContextStrategyCliOptions(configured);
  configured
    .addOption(new Option('--resume <id>').hideHelp())
    .addOption(
      new Option(
        '--no-daemon',
        'run the agent in this process without the daemon (overrides MCODE_SERVER_MODE)',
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
  if (
    commandOptions.mode === 'lightweight' &&
    (explicitSessionId || compatibilitySessionId || showSessionPicker || commandOptions.continue)
  ) {
    throw new Error('--mode lightweight requires a new Session');
  }
  const sessionId = explicitSessionId || compatibilitySessionId;
  const model = commandOptions.model?.trim();
  if (commandOptions.model !== undefined) {
    parseHeadlessModelOverride(model ?? '');
    if (showSessionPicker) {
      throw new Error(
        '--model requires a Session id with --session; use --session <id> or --continue.',
      );
    }
  }
  const advisor = commandOptions.advisor?.trim();
  if (commandOptions.advisor !== undefined) {
    parseAdvisorOverride(advisor ?? '');
    if (showSessionPicker) {
      throw new Error(
        '--advisor requires a Session id with --session; use --session <id> or --continue.',
      );
    }
  }
  const contextStrategyPayload = buildContextStrategyPayloadFromCli(commandOptions);
  const systemPromptOverrides = resolveSystemPromptOverrides(commandOptions);
  validateBunnyStartup({
    bunny: commandOptions.bunny,
    showSessionPicker,
    contextMode: commandOptions.mode,
  });
  return {
    ...(prompt ? { initialPrompt: prompt } : {}),
    ...(commandOptions.bunny ? { bunny: true } : {}),
    ...(model ? { model } : {}),
    ...(advisor ? { advisor } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(showSessionPicker ? { showSessionPicker: true } : {}),
    ...(commandOptions.continue ? { continueLatestSession: true } : {}),
    ...(commandOptions.tuiMode ? { tuiMode: commandOptions.tuiMode } : {}),
    ...(commandOptions.mode === 'lightweight' ? { contextMode: 'lightweight' as const } : {}),
    ...(commandOptions.contextMode ? { contextStrategy: commandOptions.contextMode } : {}),
    ...(commandOptions.stages ? { stages: commandOptions.stages } : {}),
    ...(contextStrategyPayload ? { contextStrategyPayload } : {}),
    ...(typeof commandOptions.ptc === 'boolean' ? { ptc: commandOptions.ptc } : {}),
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
  configured
    .addOption(
      new Option('--mode <mode>', 'Context mode: standard (default) or lightweight').argParser(
        parseContextMode,
      ),
    )
    .addOption(
      new Option('--context-mode <strategy>', CONTEXT_MODE_OPTION_DESCRIPTION).argParser(
        parseContextStrategyCliOption,
      ),
    )
    .addOption(
      new Option('--stages <mode>', STAGES_OPTION_DESCRIPTION).argParser(parseStagesCliOption),
    );
  applyExtendedContextStrategyCliOptions(configured);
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
        'run the agent in this process without the daemon (overrides MCODE_SERVER_MODE)',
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

function parseContextMode(value: string): McodeContextMode {
  if (value === 'standard' || value === 'lightweight') return value;
  throw new InvalidArgumentError('mode must be standard or lightweight');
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
  if (options.contextMode === 'lightweight') {
    throw new Error('--bunny requires standard context mode.');
  }
}

function collectOptionValue(value: string, previous: string[]): string[] {
  return [...previous, value];
}
