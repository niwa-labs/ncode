import {
  fingerprintAssembly,
  type AssemblyFingerprint,
} from '@mavis/agent-core/pi-turn-runner';
import {
  markToolRejection,
  type RuntimeTool,
  type ToolDefinition,
  type ToolResult,
} from '@mavis/agent-core/tools';
import {
  FORK_RECURSION_BLOCKED_CODE,
  FORK_RECURSION_BLOCKED_MESSAGE,
} from '@mavis/shared';

import type { ContextUsagePromptRange } from '../../preparation/contracts.js';

export interface ActiveTurnPrefixLlmIdentity {
  readonly provider: string;
  readonly modelId: string;
  readonly thinkingLevel?: string;
  /** Exact model-level thinking effort (e.g. 'low', 'high', 'max', 'off') when available. */
  readonly thinkingEffort?: string;
}

/**
 * Exact rendered prompt/tool prefix snapshot captured for an in-flight Turn
 * immediately after `resolveTurnPrefix`. Forked task subagents pin this exact
 * snapshot so their provider requests share the parent's warm KV prompt cache.
 */
export interface ActiveTurnPrefixSnapshot {
  readonly sessionId: string;
  readonly turnId: string;
  readonly systemPrompt: string;
  readonly systemPromptSections?: Readonly<Record<string, string>>;
  readonly promptMetadata?: Readonly<Record<string, unknown>>;
  readonly contextUsagePromptRanges?: readonly ContextUsagePromptRange[];
  readonly toolDefs: readonly ToolDefinition[];
  readonly llm: ActiveTurnPrefixLlmIdentity;
  readonly toolCallMode?: string;
  readonly fingerprint: AssemblyFingerprint;
}

export class ForkedTaskPrefixUnavailableError extends Error {
  readonly code = 'FORK_PREFIX_UNAVAILABLE' as const;

  constructor(sessionId: string, parentSessionId?: string) {
    super(
      parentSessionId
        ? `Cannot run forked task session ${sessionId}: no active parent turn prefix snapshot is available for parent session ${parentSessionId} (for example after a daemon restart). Start a fresh fork from an active turn.`
        : `Cannot run forked task session ${sessionId}: no active parent turn prefix snapshot is available. Start a fresh fork from an active turn.`,
    );
    this.name = 'ForkedTaskPrefixUnavailableError';
  }
}

export function fingerprintTurnPrefix(
  systemPrompt: string,
  toolDefs: readonly ToolDefinition[],
): AssemblyFingerprint {
  return fingerprintAssembly({
    systemPrompt,
    tools: toolDefs.map((def) => ({
      name: def.name,
      description: def.description,
      parameters: def.schema,
    })),
  });
}

/**
 * Creates a safe non-fatal stub for a parent tool declaration that has no
 * corresponding live executable tool in the forked child's turn catalog.
 * Preserves the exact parent `ToolDefinition` so serialized `tools` JSON
 * stays byte-identical for warm KV cache reuse.
 */
export function createForkedChildToolStub(def: ToolDefinition): RuntimeTool {
  const isDelegationTool = def.name === 'task' || def.name === 'task_append';
  return {
    def,
    impl: {
      async execute(): Promise<ToolResult> {
        if (isDelegationTool) {
          const tag = def.name === 'task_append' ? 'task_append_error' : 'task_error';
          const text = `<${tag} code="${FORK_RECURSION_BLOCKED_CODE}">${FORK_RECURSION_BLOCKED_MESSAGE}</${tag}>`;
          return markToolRejection(
            {
              tool_name: def.name,
              text,
              content: [{ type: 'text', text }],
              details: {
                status: 'rejected',
                error_code: FORK_RECURSION_BLOCKED_CODE,
                error_message: FORK_RECURSION_BLOCKED_MESSAGE,
              },
              isError: true,
            },
            'business',
          );
        }
        const text = `Tool '${def.name}' is not available inside a forked worker.`;
        return {
          tool_name: def.name,
          text,
          content: [{ type: 'text', text }],
          details: {
            status: 'unavailable',
            error_code: 'FORK_TOOL_UNAVAILABLE',
          },
          isError: true,
        };
      },
    },
  };
}

export const MAX_PINNED_CHILDREN = 256;

/**
 * Process-local registry tracking:
 * 1. Exact rendered prefixes of currently in-flight parent turns (keyed by
 *    `(sessionId, turnId)`, cleaned up in `finally` on turn end).
 * 2. Exact parent prefixes pinned to forked child sessions at fork-creation
 *    time (keyed by `childSessionId`, cleaned up on session disposal and
 *    bounded by LRU eviction at {@link MAX_PINNED_CHILDREN}) so background
 *    forks (`run_in_background: true`) still receive the exact parent prefix
 *    even if the parent turn finishes before child Turn 1 starts.
 */
export class ActiveTurnPrefixRegistry {
  private readonly activeTurns = new Map<string, ActiveTurnPrefixSnapshot>();
  private readonly activeTurnIdsBySession = new Map<string, string[]>();
  private readonly pinnedChildren = new Map<string, ActiveTurnPrefixSnapshot>();

  register(snapshot: ActiveTurnPrefixSnapshot): void {
    const key = turnKey(snapshot.sessionId, snapshot.turnId);
    this.activeTurns.set(key, snapshot);
    const list = this.activeTurnIdsBySession.get(snapshot.sessionId) ?? [];
    const existingIndex = list.indexOf(snapshot.turnId);
    if (existingIndex >= 0) list.splice(existingIndex, 1);
    list.push(snapshot.turnId);
    this.activeTurnIdsBySession.set(snapshot.sessionId, list);
  }

  unregister(sessionId: string, turnId: string): void {
    this.activeTurns.delete(turnKey(sessionId, turnId));
    const list = this.activeTurnIdsBySession.get(sessionId);
    if (!list) return;
    const index = list.indexOf(turnId);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) {
      this.activeTurnIdsBySession.delete(sessionId);
    }
  }

  get(sessionId: string, turnId?: string): ActiveTurnPrefixSnapshot | undefined {
    if (turnId) {
      return this.activeTurns.get(turnKey(sessionId, turnId));
    }
    const list = this.activeTurnIdsBySession.get(sessionId);
    if (!list || list.length === 0) return undefined;
    const latestTurnId = list[list.length - 1];
    return latestTurnId ? this.activeTurns.get(turnKey(sessionId, latestTurnId)) : undefined;
  }

  pinForChild(childSessionId: string, snapshot: ActiveTurnPrefixSnapshot): void {
    this.pinnedChildren.delete(childSessionId);
    this.pinnedChildren.set(childSessionId, snapshot);
    while (this.pinnedChildren.size > MAX_PINNED_CHILDREN) {
      const oldestKey = this.pinnedChildren.keys().next().value;
      if (oldestKey === undefined) break;
      this.pinnedChildren.delete(oldestKey);
    }
  }

  getForChild(
    childSessionId: string,
    parentSessionId?: string,
    parentTurnId?: string,
  ): ActiveTurnPrefixSnapshot | undefined {
    const pinned = this.pinnedChildren.get(childSessionId);
    if (pinned) {
      this.pinnedChildren.delete(childSessionId);
      this.pinnedChildren.set(childSessionId, pinned);
      return pinned;
    }
    return parentSessionId ? this.get(parentSessionId, parentTurnId) : undefined;
  }

  releaseChild(childSessionId: string): void {
    this.pinnedChildren.delete(childSessionId);
  }

  clear(): void {
    this.activeTurns.clear();
    this.activeTurnIdsBySession.clear();
    this.pinnedChildren.clear();
  }
}

function turnKey(sessionId: string, turnId: string): string {
  return `${sessionId}::${turnId}`;
}
