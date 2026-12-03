import { InvalidArgumentError, Option, type Command } from 'commander';
import { assertValidProfileName } from '@mavis/config';
import { parseAdvisorOverride, parseHeadlessModelOverride } from '../headless/model-selection.js';
import type { TuiMode } from '../tui/engine/public.js';
import { parseTuiStartupEnvironment } from './environment.js';
import type { TuiBuildEnvironment } from '../auth/environment.js';
import type { McodeContextMode } from '@mavis/protocol/local';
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

export const CONTEXT_MODE_OPTION_DESCRIPTION =
  'context compression strategy: raw (default, no structured rewrite), graph (living nested_graph), or fold (fast tree_fold)';

export const STAGES_OPTION_DESCRIPTION =
  'companion stage progress & steering: off (default), track (read-only progress bar), or steer (progress bar + stage nudges)';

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

export interface RawTuiInteractiveOptions extends RawSystemPromptOptions {
  readonly model?: string;
  readonly advisor?: string;
  readonly session?: string | boolean;
  readonly continue?: boolean;
  readonly resume?: string;
  readonly tuiMode?: TuiMode;
  readonly mode?: string;
  readonly contextMode?: ContextStrategyCliValue;
  readonly stages?: StageTrackingCliValue;
  readonly ptc?: boolean;
  readonly lane?: string;
  readonly profile?: string;
  readonly env?: TuiBuildEnvironment;
  /** Commander's negated `--no-daemon` flag (absent ⇒ true). */
  readonly daemon?: boolean;
}

/**
 * Add `--profile <name>` to a command.
 *
 * Commander does not inherit parent options, and the root program runs with
 * `enablePositionalOptions()`, so every subcommand needs its own copy for
 * `mcode exec --profile work` to parse. The value is validated here rather than
 * at use time: a profile name becomes a home-directory segment, so rejecting
 * `../../etc` before any action runs is a security boundary, not input tidying.
 */
export function applyProfileCliOption(command: Command): Command {
  return command.addOption(createProfileOption());
}

function createProfileOption(): Option {
  return new Option('--profile <name>', PROFILE_OPTION_DESCRIPTION).argParser(parseProfileOption);
}

export interface InteractiveCliContractOptions {
  readonly allowStartupEnvironmentSelection?: boolean;
  readonly exposeManagedBackendLane?: boolean;
  /** False in a package without the advisor (`beta.advisor`): `--advisor` is not registered. */
  readonly exposeAdvisor?: boolean;
}

export function applyInteractiveCliContract(
  command: Command,
  options: InteractiveCliContractOptions = {},
): Command {
  const configured = command
    .argument('[prompt]', 'task to execute in the interactive TUI')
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
  if (options.exposeManagedBackendLane !== false) {
    configured.addOption(
      new Option('--lane <lane>', 'managed backend lane for test or staging builds'),
    );
  }
  configured
    .addOption(createProfileOption())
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
    )
    .addOption(new Option('--ptc', PTC_OPTION_DESCRIPTION))
    .addOption(new Option('--resume <id>').hideHelp())
    .addOption(
      new Option(
        '--no-daemon',
        'run the agent in this process without the daemon (overrides MCODE_SERVER_MODE)',
      ),
    );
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
  const systemPromptOverrides = resolveSystemPromptOverrides(commandOptions);
  return {
    ...(prompt ? { initialPrompt: prompt } : {}),
    ...(model ? { model } : {}),
    ...(advisor ? { advisor } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(showSessionPicker ? { showSessionPicker: true } : {}),
    ...(commandOptions.continue ? { continueLatestSession: true } : {}),
    ...(commandOptions.tuiMode ? { tuiMode: commandOptions.tuiMode } : {}),
    ...(commandOptions.mode === 'lightweight' ? { contextMode: 'lightweight' as const } : {}),
    ...(commandOptions.contextMode ? { contextStrategy: commandOptions.contextMode } : {}),
    ...(commandOptions.stages ? { stages: commandOptions.stages } : {}),
    ...(commandOptions.ptc ? { ptc: true } : {}),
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
    .addOption(new Option('--model <provider/model>', 'override the model for this Run only'))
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
    )
    .addOption(
      new Option('--prompt-mode <mode>', 'Prompt mode: tui, coding, or work')
        .choices(['tui', 'coding', 'work'])
        .default('tui'),
    )
    .addOption(new Option('--session <id>', 'run in an existing active Session'))
    .addOption(new Option('--continue', 'continue the latest active Session in --cwd'))
    .addOption(new Option('--ptc', PTC_OPTION_DESCRIPTION))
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
  return applySystemPromptCliOptions(configured);
}

export function applyExecReviewCliContract(command: Command): Command {
  const configured = command
    .addOption(new Option('--cwd <path>', 'workspace directory'))
    .addOption(new Option('--model <provider/model>', 'override the model for this Run only'))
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
  return applySystemPromptCliOptions(configured).allowExcessArguments(false).showHelpAfterError();
}

function parseTuiMode(value: string): TuiMode {
  if (value === 'regular' || value === 'fullscreen') return value;
  throw new InvalidArgumentError('TUI mode must be regular or fullscreen');
}

function parseContextMode(value: string): McodeContextMode {
  if (value === 'standard' || value === 'lightweight') return value;
  throw new InvalidArgumentError('mode must be standard or lightweight');
}

function parseStartupEnvironmentOption(value: string): TuiBuildEnvironment {
  try {
    return parseTuiStartupEnvironment(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function parseProfileOption(value: string): string {
  try {
    return assertValidProfileName(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function collectOptionValue(value: string, previous: string[]): string[] {
  return [...previous, value];
}
