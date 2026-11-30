import type { PiBeforeToolCallHook } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';

type BeforeToolCallContext = Parameters<PiBeforeToolCallHook>[0];

/**
 * Upstream mcode 0.7.10 direct-only control tools: kept at top-level on a PTC
 * turn and rejected if called programmatically from inside `run_code`.
 *
 * Ordinary working tools (`read`, `edit`, `write`, `grep`, `glob`, `bash`,
 * `todowrite`, `web_search`, `web_fetch`, `browser`, `computer_*`, MCP tools,
 * etc.) are NOT in this set: on a PTC turn they are removed from top-level and
 * callable ONLY inside `run_code` as `await tools.<name>(args)`.
 */
export const PTC_DIRECT_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'ask_user',
  'send_to_user',
  'working_state',
  'suggest_task',
  'session_send',
  'request_feature_enable',
  'request_plugin',
  'EnterPlanMode',
  'ExitPlanMode',
  'create_goal',
  'get_goal',
  'update_goal',
  'skill',
  'tool_search',
  'website_deploy',
  'task',
  'task_append',
  'code_review',
  'advisor',
  'run_code',
  'wrap_up',
]);

/**
 * `mavis` subcommands that stay top-level on a PTC turn and cannot be invoked
 * programmatically inside `run_code`.
 */
export const PTC_MAVIS_DIRECT_COMMANDS: ReadonlySet<string> = new Set([
  'agent create',
  'session send',
  'agent help',
  'session help',
]);

export const PTC_MCP_INVOKE_REFUSAL_MESSAGE =
  'This turn has no mcp_invoke. A tool found through tool_search is called inside run_code under its own name: await tools["<tool_name>"](args).';

export interface PtcToolPolicyDecision {
  readonly block: true;
  readonly reason: string;
}

export interface PtcChildToolPolicyInput {
  readonly context: Pick<BeforeToolCallContext, 'toolCall' | 'args'> & {
    readonly parentToolCallId?: string;
  };
  readonly tools: readonly RuntimeTool[];
  /** Original final child catalog carried by the visible `run_code` tool. */
  readonly ptcChildTools?: readonly RuntimeTool[];
}

export interface ResolvedPtcTarget {
  readonly name: string;
  readonly args?: unknown;
  readonly tool?: RuntimeTool;
}

export function isPtcDirectTool(tool: RuntimeTool): boolean {
  return PTC_DIRECT_ONLY_TOOL_NAMES.has(tool.def.name) || tool.def.name === 'mavis';
}

export function isPtcChildTool(tool: RuntimeTool): boolean {
  return !PTC_DIRECT_ONLY_TOOL_NAMES.has(tool.def.name);
}

export function isPtcMavisDirectCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const normalized = command.trim().replace(/\s+/gu, ' ');
  return PTC_MAVIS_DIRECT_COMMANDS.has(normalized);
}

export function evaluatePtcChildToolPolicy(
  input: PtcChildToolPolicyInput,
): PtcToolPolicyDecision | undefined {
  if (!input.ptcChildTools) return undefined;
  const resolved = resolvePtcTarget(input);
  return input.context.parentToolCallId
    ? evaluatePtcChildTargetPolicy(resolved)
    : evaluatePtcDirectToolPolicy(resolved, input.ptcChildTools);
}

export function evaluatePtcChildTargetPolicy(
  resolved: ResolvedPtcTarget,
): PtcToolPolicyDecision | undefined {
  if (
    (resolved.tool && !isPtcChildTool(resolved.tool)) ||
    PTC_DIRECT_ONLY_TOOL_NAMES.has(resolved.name)
  ) {
    return {
      block: true,
      reason: `PTC cannot invoke ${resolved.name} programmatically.`,
    };
  }
  if (resolved.name === 'mavis' && isPtcMavisDirectCommand(mavisCommand(resolved.args))) {
    return {
      block: true,
      reason: 'PTC cannot invoke this mavis command programmatically.',
    };
  }
  return undefined;
}

export function evaluatePtcDirectToolPolicy(
  resolved: ResolvedPtcTarget,
  ptcChildTools: readonly RuntimeTool[],
): PtcToolPolicyDecision | undefined {
  if (resolved.name === 'mcp_invoke') {
    return {
      block: true,
      reason: PTC_MCP_INVOKE_REFUSAL_MESSAGE,
    };
  }
  if (resolved.name === 'mavis' || PTC_DIRECT_ONLY_TOOL_NAMES.has(resolved.name)) {
    return undefined;
  }
  if (ptcChildTools.some((tool) => tool.def.name === resolved.name)) {
    return {
      block: true,
      reason: `${resolved.name} is only callable inside run_code in a PTC turn: await tools.${resolved.name}(args).`,
    };
  }
  return undefined;
}

function resolvePtcTarget(input: PtcChildToolPolicyInput): ResolvedPtcTarget {
  const name = input.context.toolCall.name;
  const tool =
    input.tools.find((entry) => entry.def.name === name) ??
    input.ptcChildTools?.find((entry) => entry.def.name === name);
  return {
    name,
    args: input.context.args,
    ...(tool ? { tool } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function mavisCommand(args: unknown): unknown {
  return asRecord(args).command;
}
