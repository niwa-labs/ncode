import { resolve } from 'node:path';

import { processTimings } from './exec-process.js';
import { NcodeInvocationError } from './errors.js';
import type { RunOptions, ThreadOptions } from './types.js';

const PERMISSIONS = new Set(['smart', 'full', 'off']);
const CONTEXT_MODES = new Set(['standard', 'lightweight']);
const PROMPT_MODES = new Set(['tui', 'coding', 'work']);
const CONTEXT_STRATEGY_MODES = new Set(['raw', 'graph', 'fold']);
const STAGE_MODES = new Set(['off', 'track', 'steer']);
const WORKER_COMPACTION_STRATEGIES = new Set([
  'wire_verbatim',
  'structured_graph',
  'structured_fold',
  'off',
]);
const THINKER_COMPACTION_STRATEGIES = new Set(['wire_verbatim', 'hybrid_rollover', 'off']);
const STRATEGY_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const ADVISOR_MODES = new Set([
  'off',
  'tool',
  'proactive',
  'thinker_gated',
  'triage',
  'commit_gate',
  'belief_ledger',
  'dual',
]);
const ADVISOR_SOURCES = new Set(['auto', 'worker', 'thinker_raw', 'brief', 'evidence']);
const MAX_ADVISOR_EVERY_STEPS = 1_000;
const MAX_ADVISOR_COOLDOWN_STEPS = 1_000;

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
  push('--model', thread.model);
  push('--effort', thread.effort);
  push('--permission', thread.permission);
  push('--prompt-mode', thread.promptMode);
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
  if (thread.advisorEverySteps !== undefined) {
    push('--advisor-every-steps', String(thread.advisorEverySteps));
  }
  if (thread.advisorCooldownSteps !== undefined) {
    push('--advisor-cooldown-steps', String(thread.advisorCooldownSteps));
  }
  push('--config', input.configPath);
  // A continued Session keeps the context mode it was created with.
  if (input.sessionId === null) push('--mode', thread.mode);
  else push('--session', input.sessionId);
  push('--system-prompt-file', input.systemPromptFile);
  push('--append-system-prompt-file', input.appendSystemPromptFile);
  for (const file of run.files ?? []) push('--file', file);
  if (run.timeoutMs !== undefined) push('--timeout', `${String(run.timeoutMs)}ms`);
  if (run.maxSteps !== undefined) push('--max-steps', String(run.maxSteps));
  return args;
}

export function validateThreadOptions(options: ThreadOptions, resuming: boolean): void {
  if (options.permission !== undefined && !PERMISSIONS.has(options.permission)) {
    throw new NcodeInvocationError(
      `permission must be smart, full or off; received ${JSON.stringify(options.permission)}.`,
    );
  }
  if (options.mode !== undefined && !CONTEXT_MODES.has(options.mode)) {
    throw new NcodeInvocationError(
      `mode must be standard or lightweight; received ${JSON.stringify(options.mode)}.`,
    );
  }
  if (resuming && options.mode === 'lightweight') {
    throw new NcodeInvocationError(
      'mode "lightweight" requires a new Thread; it cannot be resumed.',
    );
  }
  if (options.promptMode !== undefined && !PROMPT_MODES.has(options.promptMode)) {
    throw new NcodeInvocationError(
      `promptMode must be tui, coding or work; received ${JSON.stringify(options.promptMode)}.`,
    );
  }
  if (options.contextMode !== undefined && !CONTEXT_STRATEGY_MODES.has(options.contextMode)) {
    throw new NcodeInvocationError(
      `contextMode must be raw, graph or fold; received ${JSON.stringify(options.contextMode)}.`,
    );
  }
  if (options.stages !== undefined && !STAGE_MODES.has(options.stages)) {
    throw new NcodeInvocationError(
      `stages must be off, track or steer; received ${JSON.stringify(options.stages)}.`,
    );
  }
  if (options.compaction !== undefined && !WORKER_COMPACTION_STRATEGIES.has(options.compaction)) {
    throw new NcodeInvocationError(
      `compaction must be wire_verbatim, structured_graph, structured_fold or off; received ${JSON.stringify(options.compaction)}.`,
    );
  }
  if (
    options.thinkerCompaction !== undefined &&
    !THINKER_COMPACTION_STRATEGIES.has(options.thinkerCompaction)
  ) {
    throw new NcodeInvocationError(
      `thinkerCompaction must be wire_verbatim, hybrid_rollover or off; received ${JSON.stringify(options.thinkerCompaction)}.`,
    );
  }
  if (options.thinkerEffort !== undefined && !STRATEGY_EFFORTS.has(options.thinkerEffort)) {
    throw new NcodeInvocationError(
      `thinkerEffort must be minimal, low, medium, high, xhigh or max; received ${JSON.stringify(options.thinkerEffort)}.`,
    );
  }
  if (
    options.thinkerAdvisorEffort !== undefined &&
    !STRATEGY_EFFORTS.has(options.thinkerAdvisorEffort)
  ) {
    throw new NcodeInvocationError(
      `thinkerAdvisorEffort must be minimal, low, medium, high, xhigh or max; received ${JSON.stringify(options.thinkerAdvisorEffort)}.`,
    );
  }
  if (options.advisorMode !== undefined && !ADVISOR_MODES.has(options.advisorMode)) {
    throw new NcodeInvocationError(
      `advisorMode must be off, tool, triage, commit_gate, belief_ledger, dual, thinker_gated or proactive; received ${JSON.stringify(options.advisorMode)}.`,
    );
  }
  if (options.advisorEffort !== undefined && !STRATEGY_EFFORTS.has(options.advisorEffort)) {
    throw new NcodeInvocationError(
      `advisorEffort must be minimal, low, medium, high, xhigh or max; received ${JSON.stringify(options.advisorEffort)}.`,
    );
  }
  if (options.advisorSource !== undefined && !ADVISOR_SOURCES.has(options.advisorSource)) {
    throw new NcodeInvocationError(
      `advisorSource must be auto, worker, thinker_raw, brief or evidence; received ${JSON.stringify(options.advisorSource)}.`,
    );
  }
  if (
    options.advisorEverySteps !== undefined &&
    (!isPositiveInteger(options.advisorEverySteps) ||
      options.advisorEverySteps > MAX_ADVISOR_EVERY_STEPS)
  ) {
    throw new NcodeInvocationError(
      `advisorEverySteps must be an integer between 1 and ${String(MAX_ADVISOR_EVERY_STEPS)}.`,
    );
  }
  if (
    options.advisorCooldownSteps !== undefined &&
    (!isNonNegativeInteger(options.advisorCooldownSteps) ||
      options.advisorCooldownSteps > MAX_ADVISOR_COOLDOWN_STEPS)
  ) {
    throw new NcodeInvocationError(
      `advisorCooldownSteps must be an integer between 0 and ${String(MAX_ADVISOR_COOLDOWN_STEPS)}.`,
    );
  }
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

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
