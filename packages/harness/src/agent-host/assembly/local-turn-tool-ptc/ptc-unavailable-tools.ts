/**
 * What a PTC Turn answers for a name it offers no tool for inside run_code.
 * Each refusal replaces QuickJS's "not a function", which names neither the
 * tool nor what to do instead, and each is a hidden child: callable, never
 * listed in the SDK, the reminder or `Object.keys(tools)`.
 */

import {
  markAnswersWithoutRunning,
  type RuntimeTool,
  type ToolResult,
} from '@mavis/agent-core/tools';
import { createMcpInvokeTool } from '@mavis/agent-tools/mcp-disclosure';
import {
  coordinatorHiddenToolNames,
  coordinatorHiddenToolRefusal,
} from '@mavis/agent-tools/namespaced-tools';

import type { LocalRuntimeTurnToolContext } from '../../execution/contracts.js';

/**
 * Arguments these refusals never read: they are about the name, and a call
 * that never ran has no arguments worth validating. The mcp_invoke schema is
 * borrowed as the permissive one — every property optional, extra properties
 * allowed — so whatever the model sent for the name it reached for still
 * validates and still reads the refusal instead of an argument error. Reusing
 * a real schema keeps this module inside the agent-host import boundary,
 * which admits no schema library.
 */
const REFUSAL_ARGUMENTS = createMcpInvokeTool(new Map()).def.schema;

/**
 * There is no mcp_invoke on a PTC Turn: Tool Search hands the model a
 * definition, and the tool behind it is called by its own name inside the
 * program. The same wording answers a top-level `mcp_invoke` call.
 */
export const PTC_MCP_INVOKE_UNAVAILABLE_MESSAGE = [
  'This turn has no mcp_invoke.',
  'A tool found through tool_search is called inside run_code under its own name: await tools["<tool_name>"](args).',
].join(' ');

/** The hidden child and the missing-tool answer for an `mcp_invoke` call. */
export function ptcMcpInvokeRefusalTool(): RuntimeTool {
  const text = PTC_MCP_INVOKE_UNAVAILABLE_MESSAGE;
  return refusalTool({
    name: 'mcp_invoke',
    event: 'ptc mcp_invoke refused',
    result: () => ({
      tool_name: 'mcp_invoke',
      text,
      content: [{ type: 'text', text }],
      isError: true,
      // The metric label and the failure log read the bounded code from here.
      details: { ok: false, errorCode: 'INVALID_ARGUMENT' },
    }),
  });
}

/** Exact guidance text when a hidden PTC tool is called directly at the top level. */
export function ptcHiddenToolDirectCallMessage(name: string): string {
  const lines = [
    `${name} is not a top-level tool in this turn, so this call did not run.`,
    name === 'bash'
      ? 'Call it inside run_code instead: await tools.bash({ command: ... }).'
      : `Call it inside run_code instead: await tools[${JSON.stringify(name)}]({ ... }).`,
  ];
  if (name === 'read') {
    lines.push('The file text is in r.data.content; r.output carries line numbers.');
  }
  lines.push('Put your next tool calls in one run_code program.');
  return lines.join('\n');
}

/** Synthetic refusal tool returned for a top-level call to a tool hidden inside run_code. */
export function ptcHiddenToolRefusalTool(name: string): RuntimeTool {
  const text = ptcHiddenToolDirectCallMessage(name);
  return refusalTool({
    name,
    result: () => ({
      tool_name: name,
      text,
      content: [{ type: 'text', text }],
      isError: true,
      details: { ok: false, errorCode: 'INVALID_ARGUMENT' },
    }),
  });
}

/**
 * One refusal per namespaced tool a trusted coordinator must not call. The
 * result is the executor guard's own answer for that name
 * (`coordinatorHiddenToolRefusal`), so a program reads exactly what the tool
 * would have said — including the assignment tool a session command moved to,
 * and the reason the Agent roster is the user's. Without these the name is not
 * a function at all, which is what made the coordinator search for another way
 * to send.
 */
export function coordinatorHiddenToolRefusalTools(): readonly RuntimeTool[] {
  return coordinatorHiddenToolNames().map((name) =>
    refusalTool({
      name,
      event: 'ptc coordinator hidden tool refused',
      result: () => coordinatorHiddenToolRefusal(name),
    }),
  );
}

function refusalTool(input: {
  readonly name: string;
  readonly event?: string;
  readonly result: () => ToolResult;
}): RuntimeTool {
  return markAnswersWithoutRunning({
    def: {
      name: input.name,
      description: `Refuses a ${input.name} call this turn cannot serve.`,
      schema: REFUSAL_ARGUMENTS,
    },
    source: 'builtin',
    impl: {
      execute: async (context: LocalRuntimeTurnToolContext) => {
        if (input.event) logRefusal(context, input.event, input.name);
        return input.result();
      },
    },
  });
}

/** One line per refused call; the tool name only, never arguments. */
function logRefusal(
  context: Pick<LocalRuntimeTurnToolContext, 'sessionId' | 'turnId' | 'ptcLogger'>,
  event: string,
  toolName: string,
): void {
  try {
    context.ptcLogger?.info?.(
      { session_id: context.sessionId, turn_id: context.turnId, tool: toolName },
      event,
    );
  } catch {
    // Diagnostics must not change the tool call.
  }
}
