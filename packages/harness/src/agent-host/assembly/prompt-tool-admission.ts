import { AGENT_BUILTIN_TOOL_IDS, type ResolvedAgentCapabilities } from '@mavis/config';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { AgentCoordinationConfig } from '@mavis/shared/agent-coordination';
import type { IModelCapabilities } from '@mavis/protocol';

import type { LocalAgentExecutionProfile } from '../preparation/contracts.js';
import {
  filterLocalTurnCapabilityInventory,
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
  readonly builtinToolAllowlist?: ReadonlySet<string>;
  readonly modelCapabilities?: IModelCapabilities;
  readonly advisorBound?: boolean;
  readonly externalToolsOnly?: boolean;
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
  if (input.externalToolsOnly === true) return [];
  const facts = toLocalTurnAgentProfileFacts(input);
  const probes = [...AGENT_BUILTIN_TOOL_IDS, 'task', 'memory'].map(probeTool);
  const admitted = new Set(
    filterProbes(probes, input, facts).map((tool) => tool.def.name),
  );
  const names: string[] = AGENT_BUILTIN_TOOL_IDS.filter((name) => admitted.has(name));
  if (admitted.has('task')) names.push('task');
  if (admitted.has('memory') && isPromptMemoryToolAdmitted(input, facts)) names.push('memory');
  return names;
}

export function isPromptMemoryToolAdmitted(
  input: PromptToolAdmissionInput,
  facts: LocalTurnAgentProfileFacts = toLocalTurnAgentProfileFacts(input),
): boolean {
  if (input.externalToolsOnly === true) return false;
  if ((input.memoryEnabled ?? input.capabilities.features.mavis) !== true) return false;
  if (input.memoryReadEnabled === false && input.memoryWriteEnabled === false) return false;
  if (input.excludeAgentResources === true) return false;
  if (input.surface === 'task-child' && input.isForkedTask !== true) return false;
  if (input.memoryReadAgentNames !== undefined && input.memoryReadAgentNames.length === 0) {
    return false;
  }
  return filterProbes([probeTool('memory')], input, facts).length > 0;
}

function filterProbes(
  probes: readonly RuntimeTool[],
  input: PromptToolAdmissionInput,
  facts: LocalTurnAgentProfileFacts,
): readonly RuntimeTool[] {
  return filterLocalTurnCapabilityInventory({
    sources: {
      nativeTools: probes,
      mcpEntries: [],
      threadGoalTools: [],
      cuRuntimeAvailable: false,
      ...(input.externalToolsOnly === true ? { externalToolsOnly: true } : {}),
    },
    ...(input.modelCapabilities === undefined
      ? {}
      : { modelCapabilities: input.modelCapabilities }),
    ...(input.builtinToolAllowlist === undefined
      ? {}
      : { builtinToolAllowlist: input.builtinToolAllowlist }),
    ...(input.advisorBound === undefined ? {} : { advisorBound: input.advisorBound }),
    agentProfile: facts,
  }).nativeTools;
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
