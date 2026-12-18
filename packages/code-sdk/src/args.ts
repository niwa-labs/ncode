import { resolve } from 'node:path';

import { processTimings } from './exec-process.js';
import { NcodeInvocationError } from './errors.js';
import type { RunOptions, ThreadOptions } from './types.js';

const PERMISSIONS = ['smart', 'full', 'off'] as const;
const PROMPT_TIERS = ['full', 'core', 'mini', 'lightweight'] as const;
const PROMPT_MODES = ['tui', 'coding', 'work'] as const;
const CONTEXT_PRESETS = ['standard', 'guarded', 'distilled'] as const;
const CONTEXT_STRATEGY_MODES = ['raw', 'graph', 'fold', 'tail'] as const;
const STAGE_MODES = ['off', 'track', 'steer'] as const;
const WORKER_COMPACTION_STRATEGIES = [
  'wire_verbatim',
  'structured_graph',
  'structured_fold',
  'structured_tail',
  'off',
] as const;
const THINKER_COMPACTION_STRATEGIES = ['wire_verbatim', 'hybrid_rollover', 'off'] as const;
const STRATEGY_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const ADVISOR_MODES = ['off', 'tool', 'verify', 'proactive', 'guarded', 'adaptive'] as const;
const ADVISOR_SOURCES = ['auto', 'worker', 'thinker_raw', 'evidence'] as const;
const ADVISOR_PLAN_STYLES = ['standard', 'conditional'] as const;
const TOOL_OUTPUT_MODES = ['raw', 'stub', 'filter'] as const;

const MAX_ADVISOR_EVERY_STEPS = 1_000;
const MAX_ADVISOR_COOLDOWN_STEPS = 1_000;
const MAX_ADVISOR_HORIZON_STEPS = 1_000;
const MAX_ADVISOR_MAX_CALLS = 100;
const MIN_TOOL_OUTPUT_MIN_BYTES = 256;
const MAX_TOOL_OUTPUT_MIN_BYTES = 1_048_576;

export interface ExecArgsInput {
  readonly configPath?: string;
  readonly thread: ThreadOptions;
  /** Existing Session to continue; `null` creates a new Session. */
  readonly sessionId: string | null;
  readonly run: RunOptions;
  readonly systemPromptFile?: string;
  readonly appendSystemPromptFile?: string;
}

/**
 * Builds `ncode exec` argv. The prompt travels over stdin and system prompts through temporary
 * files, so argv carries only SDK-generated flags, identifiers and paths. Values use the
 * `--flag=value` form so a value starting with `-` is never parsed as a flag.
 */
export function buildExecArgs(input: ExecArgsInput): string[] {
  const { thread, run } = input;
  const args = [
    'exec',
    '--output-format=stream-json',
    '--input=-',
    '--input-format=json',
    `--cwd=${resolve(thread.cwd ?? process.cwd())}`,
  ];
  const push = (flag: string, value: string | undefined): void => {
    if (value !== undefined) args.push(`${flag}=${value}`);
  };
  const pushInt = (flag: string, value: number | undefined): void => {
    if (value !== undefined) args.push(`${flag}=${String(value)}`);
  };
  push('--model', thread.model);
  push('--effort', thread.effort);
  push('--permission', thread.permission);
  push('--prompt-mode', thread.promptMode);
  push('--context-preset', thread.contextPreset);
  push('--context-mode', thread.contextMode);
  push('--stages', thread.stages);
  push('--compaction', thread.compaction);
  push('--thinker-compaction', thread.thinkerCompaction);
  push('--thinker-model', thread.thinkerModel);
  push('--thinker-effort', thread.thinkerEffort);
  push('--thinker-advisor', thread.thinkerAdvisor);
  push('--thinker-advisor-effort', thread.thinkerAdvisorEffort);
  push('--advisor', thread.advisor);
  push('--advisor-mode', thread.advisorMode);
  push('--advisor-effort', thread.advisorEffort);
  push('--advisor-source', thread.advisorSource);
  pushInt('--advisor-every-steps', thread.advisorEverySteps);
  pushInt('--advisor-cooldown-steps', thread.advisorCooldownSteps);
  pushInt('--advisor-horizon-steps', thread.advisorHorizonSteps);
  push('--advisor-plan-style', thread.advisorPlanStyle);
  pushInt('--advisor-max-calls', thread.advisorMaxCalls);
  if (thread.structuralGuards === true) {
    args.push('--structural-guards');
  } else if (thread.structuralGuards === false) {
    args.push('--no-structural-guards');
  }
  if (thread.proactiveCompaction === true) {
    args.push('--proactive-compaction');
  } else if (thread.proactiveCompaction === false) {
    args.push('--no-proactive-compaction');
  }
  push('--tool-output-mode', thread.toolOutputMode);
  pushInt('--tool-output-min-bytes', thread.toolOutputMinBytes);
  push('--tool-output-filter-model', thread.toolOutputFilterModel);
  push('--tool-output-filter-effort', thread.toolOutputFilterEffort);
  push('--config', input.configPath);
  // A continued Session keeps the task mode and prompt tier it was created with.
  if (input.sessionId === null) {
    push('--mode', thread.mode);
    push('--prompt', thread.prompt);
  } else {
    push('--session', input.sessionId);
  }
  push('--system-prompt-file', input.systemPromptFile);
  push('--append-system-prompt-file', input.appendSystemPromptFile);
  for (const file of run.files ?? []) push('--file', file);
  if (run.timeoutMs !== undefined) push('--timeout', `${String(run.timeoutMs)}ms`);
  pushInt('--max-steps', run.maxSteps);
  return args;
}

export function validateThreadOptions(options: ThreadOptions, resuming: boolean): void {
  assertEnum(options.permission, 'permission', PERMISSIONS);
  assertNonEmptyString(options.mode, 'mode');
  if (resuming && options.mode !== undefined) {
    throw new NcodeInvocationError(
      `mode "${options.mode}" requires a new Thread; it cannot be resumed.`,
    );
  }
  assertEnum(options.prompt, 'prompt', PROMPT_TIERS);
  if (resuming && options.prompt !== undefined && options.prompt !== 'full') {
    throw new NcodeInvocationError(
      `prompt "${options.prompt}" requires a new Thread; it cannot be resumed.`,
    );
  }
  assertEnum(options.promptMode, 'promptMode', PROMPT_MODES);
  assertEnum(options.contextPreset, 'contextPreset', CONTEXT_PRESETS);
  assertEnum(options.contextMode, 'contextMode', CONTEXT_STRATEGY_MODES);
  assertEnum(options.stages, 'stages', STAGE_MODES);
  assertEnum(options.compaction, 'compaction', WORKER_COMPACTION_STRATEGIES);
  assertEnum(options.thinkerCompaction, 'thinkerCompaction', THINKER_COMPACTION_STRATEGIES);
  assertEnum(options.thinkerEffort, 'thinkerEffort', STRATEGY_EFFORTS);
  assertEnum(options.thinkerAdvisorEffort, 'thinkerAdvisorEffort', STRATEGY_EFFORTS);
  assertEnum(options.advisorMode, 'advisorMode', ADVISOR_MODES);
  assertEnum(options.advisorEffort, 'advisorEffort', STRATEGY_EFFORTS);
  assertEnum(options.advisorSource, 'advisorSource', ADVISOR_SOURCES);
  assertBoundedInt(options.advisorEverySteps, 'advisorEverySteps', 1, MAX_ADVISOR_EVERY_STEPS);
  assertBoundedInt(
    options.advisorCooldownSteps,
    'advisorCooldownSteps',
    0,
    MAX_ADVISOR_COOLDOWN_STEPS,
  );
  assertBoundedInt(
    options.advisorHorizonSteps,
    'advisorHorizonSteps',
    0,
    MAX_ADVISOR_HORIZON_STEPS,
  );
  assertEnum(options.advisorPlanStyle, 'advisorPlanStyle', ADVISOR_PLAN_STYLES);
  assertBoundedInt(options.advisorMaxCalls, 'advisorMaxCalls', 1, MAX_ADVISOR_MAX_CALLS);
  assertBoolean(options.structuralGuards, 'structuralGuards');
  assertBoolean(options.proactiveCompaction, 'proactiveCompaction');
  assertEnum(options.toolOutputMode, 'toolOutputMode', TOOL_OUTPUT_MODES);
  assertBoundedInt(
    options.toolOutputMinBytes,
    'toolOutputMinBytes',
    MIN_TOOL_OUTPUT_MIN_BYTES,
    MAX_TOOL_OUTPUT_MIN_BYTES,
  );
  assertProviderModel(options.toolOutputFilterModel, 'toolOutputFilterModel');
  assertEnum(options.toolOutputFilterEffort, 'toolOutputFilterEffort', STRATEGY_EFFORTS);
}

/**
 * Largest accepted `timeoutMs`: the SDK backstop timer (`timeoutMs + backstopExtraMs`) must fit
 * in a Node timer, whose delay is a signed 32-bit integer (about 24.8 days).
 */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1 - processTimings.backstopExtraMs;

export function validateRunOptions(options: RunOptions): void {
  if (
    options.timeoutMs !== undefined &&
    (!isPositiveInteger(options.timeoutMs) || options.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new NcodeInvocationError(
      `timeoutMs must be a positive integer number of milliseconds no greater than ${String(MAX_TIMEOUT_MS)}.`,
    );
  }
  if (options.maxSteps !== undefined && !isPositiveInteger(options.maxSteps)) {
    throw new NcodeInvocationError('maxSteps must be a positive integer.');
  }
}

function assertNonEmptyString(value: unknown, field: string): void {
  if (value === undefined) return;
  if (typeof value === 'string' && value.trim().length > 0) return;
  throw new NcodeInvocationError(`${field} must be a non-empty string.`);
}

function assertEnum(value: unknown, field: string, allowed: readonly string[]): void {
  if (value === undefined) return;
  if (typeof value === 'string' && allowed.includes(value)) return;
  throw new NcodeInvocationError(
    `${field} must be ${formatChoiceList(allowed)}; received ${JSON.stringify(value)}.`,
  );
}

function assertBoundedInt(value: unknown, field: string, min: number, max: number): void {
  if (value === undefined) return;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max) {
    return;
  }
  throw new NcodeInvocationError(
    `${field} must be an integer between ${String(min)} and ${String(max)}.`,
  );
}

function assertProviderModel(value: unknown, field: string): void {
  if (value === undefined) return;
  if (typeof value !== 'string') {
    throw new NcodeInvocationError(`${field} must use provider/model.`);
  }
  const trimmed = value.trim();
  const slash = trimmed.indexOf('/');
  const hasWhitespace = /\s/u.test(trimmed);
  if (
    slash < 1 ||
    slash === trimmed.length - 1 ||
    hasWhitespace ||
    trimmed.slice(slash + 1).includes('#')
  ) {
    throw new NcodeInvocationError(`${field} must use provider/model.`);
  }
}

function assertBoolean(value: unknown, field: string): void {
  if (value === undefined) return;
  if (typeof value === 'boolean') return;
  throw new NcodeInvocationError(`${field} must be a boolean.`);
}

function formatChoiceList(choices: readonly string[]): string {
  if (choices.length <= 1) return choices[0] ?? '';
  return `${choices.slice(0, -1).join(', ')} or ${choices.at(-1)}`;
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
