import { AGENT_BUILTIN_TOOL_IDS, type ResolvedAgentCapabilities } from '@mavis/config';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { AgentCoordinationConfig } from '@mavis/shared/agent-coordination';

import type { LocalAgentExecutionProfile } from '../preparation/contracts.js';
import {
  filterLocalTurnCapabilityInventory,
  isLocalTurnBuiltinToolAllowed,
  type LocalTurnAgentProfileFacts,
} from './local-turn-tool-catalog.js';

/**
 * The runtime facts that decide which tool names are admitted for a prompt.
 * Prompt templates gate on these names; callers must pass the same authority,
 * capability, selector, surface, and memory facts the tool catalog uses.
 */
export interface PromptToolAdmissionInput {
  readonly capabilities: ResolvedAgentCapabilities;
  readonly surface: LocalAgentExecutionProfile['surface'];
  readonly trustedBuiltin: boolean;
  readonly canonicalRole?: string;
  readonly coordination?: AgentCoordinationConfig;
  readonly configSelection?: LocalTurnAgentProfileFacts['configSelection'];
  readonly excludeAgentResources?: boolean;
  readonly isForkedTask?: boolean;
  readonly memoryEnabled?: boolean;
  readonly memoryReadEnabled?: boolean;
  readonly memoryWriteEnabled?: boolean;
  /** Omitted means legacy/anonymous memory scope; an empty list disables agent scoped memory. */
  readonly memoryReadAgentNames?: readonly string[];
}

/**
 * Resolves the real admitted tool names for a prompt, including `task` and
 * `memory` only when the runtime admits those tools. No tool name is added
 * from a capability flag alone.
 */
export function resolveAdmittedPromptToolNames(input: PromptToolAdmissionInput): readonly string[] {
  const facts = toLocalTurnAgentProfileFacts(input);
  const probes = [...AGENT_BUILTIN_TOOL_IDS, 'task', 'memory'].map(probeTool);
  const admitted = new Set(
    filterLocalTurnCapabilityInventory({
      sources: {
        nativeTools: probes,
        mcpEntries: [],
        threadGoalTools: [],
        cuRuntimeAvailable: false,
      },
      agentProfile: facts,
    }).nativeTools.map((tool) => tool.def.name),
  );
  const names = AGENT_BUILTIN_TOOL_IDS.filter((name) => admitted.has(name));
  if (admitted.has('task')) names.push('task');
  if (admitted.has('memory') && isPromptMemoryToolAdmitted(input, facts)) names.push('memory');
  return names;
}

export function isPromptMemoryToolAdmitted(
  input: PromptToolAdmissionInput,
  facts: LocalTurnAgentProfileFacts = toLocalTurnAgentProfileFacts(input),
): boolean {
  if (input.memoryEnabled !== true) return false;
  if (input.memoryReadEnabled === false && input.memoryWriteEnabled === false) return false;
  if (input.excludeAgentResources === true) return false;
  if (input.surface === 'task-child' && input.isForkedTask !== true) return false;
  if (input.memoryReadAgentNames !== undefined && input.memoryReadAgentNames.length === 0) {
    return false;
  }
  return isLocalTurnBuiltinToolAllowed('memory', facts);
}

function toLocalTurnAgentProfileFacts(input: PromptToolAdmissionInput): LocalTurnAgentProfileFacts {
  return {
    capabilityCeiling: {
      personaEnabled: input.capabilities.persona.enabled,
      ...(input.capabilities.tools ? { tools: [...input.capabilities.tools] } : {}),
      ...(input.capabilities.builtinTools
        ? { builtinTools: [...input.capabilities.builtinTools] }
        : {}),
      ...(input.capabilities.skills ? { skills: [...input.capabilities.skills] } : {}),
      features: { ...input.capabilities.features },
    },
    trustedBuiltin: input.trustedBuiltin,
    ...(input.trustedBuiltin && input.canonicalRole ? { canonicalRole: input.canonicalRole } : {}),
    ...(input.coordination ? { coordination: input.coordination } : {}),
    surface: input.surface,
    ...(input.configSelection ? { configSelection: input.configSelection } : {}),
    ...(input.excludeAgentResources === true ? { excludeAgentResources: true } : {}),
    ...(input.isForkedTask === true ? { isForkedTask: true } : {}),
  };
}

function probeTool(name: string): RuntimeTool {
  return {
    def: { name, description: '', schema: {} as RuntimeTool['def']['schema'] },
    impl: {
      execute: () => Promise.reject(new Error('Capability probe tools are never executed.')),
    },
    source: 'builtin',
  };
}
