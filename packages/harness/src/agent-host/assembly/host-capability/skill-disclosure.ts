import type { PiOnLlmCallPreparedHook } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';

import type { HostCapabilityReferenceTarget } from './contracts.js';

const HOST_TOOL_CONTRACTS_HEADING = '## Host tool contracts';

/** Marker attached to the wrapped `skill` tool so the executor can sync disclosed contracts. */
export const HOST_SKILL_CONTRACTS_SYMBOL = Symbol('host-skill-contracts');

interface HostSkillContractsTracker {
  syncFromPreparedMessages(messages: readonly unknown[]): void;
  hasContractKey(key: string): boolean;
  recordContractKey(key: string): void;
}

type HostSkillContractsWrappedTool = RuntimeTool & {
  readonly [HOST_SKILL_CONTRACTS_SYMBOL]?: HostSkillContractsTracker;
};

/** Disclose admitted contracts as tool-result data, never as Skill file text or tools[] definitions. */
export function withHostSkillContracts(
  tools: readonly RuntimeTool[],
  references: ReadonlyMap<string, HostCapabilityReferenceTarget>,
  options: {
    /** PTC Turn: the target is called by name inside run_code, not through a tool_ref. */
    readonly ptc?: boolean;
  } = {},
): readonly RuntimeTool[] {
  if (references.size === 0) return tools;
  return tools.map((tool) => {
    if (tool.def.name !== 'skill') return tool;
    const tracker = createHostSkillContractsTracker();
    const wrapped: HostSkillContractsWrappedTool = {
      ...tool,
      [HOST_SKILL_CONTRACTS_SYMBOL]: tracker,
      impl: {
        async execute(ctx, input, signal, onUpdate) {
          const result = await tool.impl.execute(ctx, input, signal, onUpdate);
          const details = result.details;
          const name = requestedSkillName(input);
          if (
            result.isError ||
            details?.kind !== 'skill' ||
            details.source !== 'desktop-plugin' ||
            details.found !== true ||
            details.readable !== true ||
            details.skill !== name
          ) {
            return result;
          }
          const matchedContracts = [...references]
            .filter(
              ([, target]) =>
                name !== undefined && target.requiredSkillRuntimeNames.includes(name),
            )
            .map(([toolRef, target]) =>
              options.ptc
                ? {
                    key: contractKey('tool_name', target.tool.def.name),
                    contract: {
                      tool_name: target.tool.def.name,
                      arguments_schema: target.inputSchema,
                      call: `await tools[${JSON.stringify(target.tool.def.name)}](args)`,
                    },
                  }
                : {
                    key: contractKey('tool_ref', toolRef),
                    contract: {
                      tool_ref: toolRef,
                      arguments_schema: target.inputSchema,
                      arguments_transport: 'arguments_json' as const,
                    },
                  },
            );
          const undisclosed = matchedContracts.filter(
            ({ key }) => !tracker.hasContractKey(key),
          );
          if (undisclosed.length === 0) return result;
          const contracts = undisclosed.map(({ contract }) => contract);
          for (const { key } of undisclosed) {
            tracker.recordContractKey(key);
          }
          const text = `${HOST_TOOL_CONTRACTS_HEADING}
${
  options.ptc
    ? 'Host-generated for this turn, separate from the Skill file. Call each tool inside run_code exactly as its call field shows, with an object matching arguments_schema. Keep arrays, booleans, and numbers as their native JSON types. These schemas do not grant permission; runtime safety checks still apply.'
    : 'Host-generated for this turn, separate from the Skill file. Call mcp_invoke with the exact tool_ref, omit arguments, and set arguments_json to a JSON-encoded object matching arguments_schema. Keep arrays, booleans, and numbers as their native JSON types inside that string. These schemas do not grant permission; runtime safety checks still apply.'
}
${JSON.stringify(contracts)}`;
          return {
            ...result,
            text: `${result.text}\n\n${text}`,
            content: [...result.content, { type: 'text' as const, text }],
            details: { ...details, hostToolContracts: contracts },
          };
        },
      },
    };
    return wrapped;
  });
}

/**
 * Creates an `onLlmCallPreparedHook` that inspects prepared `toolResult`
 * messages for already-emitted `## Host tool contracts` sections so repeated
 * `skill` reads do not duplicate large contract blocks while still allowing
 * re-disclosure if compaction removed earlier tool results.
 */
export function createHostSkillContractsDedupHook(
  tools: readonly RuntimeTool[],
): PiOnLlmCallPreparedHook | undefined {
  const trackers: HostSkillContractsTracker[] = [];
  for (const tool of tools) {
    const tracker = (tool as HostSkillContractsWrappedTool)[HOST_SKILL_CONTRACTS_SYMBOL];
    if (tracker && !trackers.includes(tracker)) {
      trackers.push(tracker);
    }
  }
  if (trackers.length === 0) return undefined;
  return (prepared) => {
    for (const tracker of trackers) {
      tracker.syncFromPreparedMessages(prepared.messages);
    }
  };
}

function createHostSkillContractsTracker(): HostSkillContractsTracker {
  const disclosedKeys = new Set<string>();
  return {
    syncFromPreparedMessages(messages) {
      disclosedKeys.clear();
      for (const message of messages) {
        for (const key of extractDisclosedContractKeys(message)) {
          disclosedKeys.add(key);
        }
      }
    },
    hasContractKey(key) {
      return disclosedKeys.has(key);
    },
    recordContractKey(key) {
      disclosedKeys.add(key);
    },
  };
}

function extractDisclosedContractKeys(message: unknown): string[] {
  if (!isRecord(message) || message.role !== 'toolResult' || message.isError === true) {
    return [];
  }
  if (typeof message.toolName === 'string' && message.toolName !== 'skill') {
    return [];
  }
  const keys = new Set<string>();
  const details = isRecord(message.details) ? message.details : undefined;
  if (details && Array.isArray(details.hostToolContracts)) {
    for (const entry of details.hostToolContracts) {
      const key = contractKeyFromEntry(entry);
      if (key) keys.add(key);
    }
  }
  for (const text of readToolResultTextBlocks(message.content)) {
    for (const key of parseContractsFromSectionText(text)) {
      keys.add(key);
    }
  }
  return [...keys];
}

function readToolResultTextBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const blocks: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      blocks.push(part.text);
    }
  }
  return blocks;
}

function parseContractsFromSectionText(text: string): string[] {
  let cursor = text.indexOf(HOST_TOOL_CONTRACTS_HEADING);
  if (cursor < 0) return [];
  const keys: string[] = [];
  while (cursor >= 0) {
    const afterHeading = text.slice(cursor + HOST_TOOL_CONTRACTS_HEADING.length);
    const jsonStart = afterHeading.indexOf('\n[');
    if (jsonStart >= 0) {
      const candidate = afterHeading.slice(jsonStart + 1).trim();
      const firstLine = candidate.split('\n', 1)[0]?.trim() ?? '';
      const parsed = tryParseJsonArray(candidate) ?? tryParseJsonArray(firstLine);
      if (parsed) {
        for (const entry of parsed) {
          const key = contractKeyFromEntry(entry);
          if (key) keys.push(key);
        }
      }
    }
    cursor = text.indexOf(HOST_TOOL_CONTRACTS_HEADING, cursor + HOST_TOOL_CONTRACTS_HEADING.length);
  }
  return keys;
}

function tryParseJsonArray(raw: string): readonly unknown[] | undefined {
  if (!raw.startsWith('[')) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function contractKeyFromEntry(entry: unknown): string | undefined {
  if (!isRecord(entry)) return undefined;
  if (typeof entry.tool_ref === 'string' && entry.tool_ref.length > 0) {
    return contractKey('tool_ref', entry.tool_ref);
  }
  if (typeof entry.tool_name === 'string' && entry.tool_name.length > 0) {
    return contractKey('tool_name', entry.tool_name);
  }
  return undefined;
}

function contractKey(kind: 'tool_ref' | 'tool_name', id: string): string {
  return `${kind}:${id}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function requestedSkillName(input: unknown): string | undefined {
  return input && typeof input === 'object' && 'name' in input && typeof input.name === 'string'
    ? input.name.trim()
    : undefined;
}
