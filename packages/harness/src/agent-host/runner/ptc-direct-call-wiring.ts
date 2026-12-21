/**
 * PTC direct-call wiring for a Turn's tool config: the run_code children the
 * model called by their real name. Split out of `local-agent-turn-runner.ts`
 * for the layout budget; the runner still owns attempt ordering and the safety
 * writer.
 *
 * The non-PTC Tool Search `directCall` wiring lives in
 * `policy/deferred-tool-direct-call-policy.ts`, which also chains the two
 * resolvers.
 */
import type { PiTurnRunnerOptions, RunTurnInput } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';

import type {
  LocalRuntimeTurnRunnerInput,
  LocalRuntimeTurnToolContext,
} from '../execution/executor.js';
import { legacyMavisToolRefusal } from './policy/mavis-moved-refusal.js';
import {
  ptcHiddenToolRefusalTool,
  ptcMcpInvokeRefusalTool,
} from '../assembly/local-turn-tool-ptc/ptc-unavailable-tools.js';

type PiRunTurnInput = RunTurnInput<LocalRuntimeTurnToolContext>;

/**
 * PTC-Turn wiring for direct calls of run_code children: refuses hidden tool
 * calls immediately without running them or prompting for permission, and
 * answers `mcp_invoke` with where its targets went.
 */
export function directPtcChildCallWiring(
  _input: LocalRuntimeTurnRunnerInput,
  ptcTools: readonly RuntimeTool[] | undefined,
  context: LocalRuntimeTurnToolContext,
  metrics: PiTurnRunnerOptions['metricsClient'],
): {
  readonly input: Pick<PiRunTurnInput, 'hooks'>;
  readonly toolConfig: Pick<PiRunTurnInput['toolConfig'], 'ptcTools' | 'resolveMissingTool'>;
} {
  if (!ptcTools)
    return {
      input: {},
      toolConfig: {
        resolveMissingTool: (toolCall) =>
          legacyMavisToolRefusal(toolCall.name, metrics, context.coordination),
      },
    };
  return {
    input: {},
    toolConfig: {
      ptcTools,
      resolveMissingTool: (toolCall) =>
        resolveDirectPtcChildTool(toolCall, ptcTools, context, { metrics }),
    },
  };
}

/**
 * A top-level call to a tool hidden inside `run_code` is immediately refused
 * with a synthetic tool marked `answersWithoutRunning: true` so it never runs
 * and never triggers a permission prompt.
 */
function resolveDirectPtcChildTool(
  toolCall: { readonly id: string; readonly name: string; readonly arguments: unknown },
  childTools: readonly RuntimeTool[],
  context: LocalRuntimeTurnToolContext,
  deps: {
    readonly metrics: PiTurnRunnerOptions['metricsClient'];
  },
): RuntimeTool | undefined {
  const { metrics } = deps;
  const tool = childTools.find((candidate) => candidate.def.name === toolCall.name);
  if (!tool) {
    const legacy = legacyMavisToolRefusal(toolCall.name, metrics, context.coordination);
    if (legacy) {
      writePtcDirectCallEvent(context, 'ptc mavis called directly', {
        tool: toolCall.name,
        tool_call_id: toolCall.id,
      });
      return legacy;
    }
    if (toolCall.name !== 'mcp_invoke') return undefined;
    writePtcDirectCallEvent(context, 'ptc mcp_invoke called directly', {
      tool: toolCall.name,
      tool_call_id: toolCall.id,
    });
    return ptcMcpInvokeRefusalTool();
  }
  const call = { tool: toolCall.name, tool_call_id: toolCall.id };
  writePtcDirectCallEvent(context, 'ptc hidden tool called directly', call);
  context.ptcObserver?.directCallRefused?.(toolCall.name);
  return ptcHiddenToolRefusalTool(toolCall.name);
}

function writePtcDirectCallEvent(
  context: LocalRuntimeTurnToolContext,
  event: string,
  fields: Readonly<Record<string, unknown>>,
): void {
  try {
    context.ptcLogger?.info?.(
      { session_id: context.sessionId, turn_id: context.turnId, ...fields },
      event,
    );
  } catch {
    // Diagnostics must not change the tool call.
  }
}
