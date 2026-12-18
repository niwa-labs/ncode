import { resolveDefaultCompactionThresholds } from './thresholds.js';

/**
 * Canonical identifiers for every context compression strategy available across Ncode.
 *
 * Each role (`worker`, `thinker`, `subagent`) selects its own strategy through the
 * shared `ContextCompressorRegistry` interface rather than hardwiring compaction per site:
 * - `wire_verbatim`: Deterministic verbatim-first user archive + adaptive window thresholds
 *   + 0-latency precomputed swap + progressive 3-pass overflow recovery.
 * - `structured_graph`: Unified 2-tool Thinker (`patch_work_state` + `fold_turn`) projecting
 *   per-turn folded blocks with explicit trust headers into Worker history (`living/nested_graph`).
 * - `structured_fold`: Unified 2-tool Thinker in hierarchical `tree_fold` mode.
 * - `structured_tail`: Append-Only Structured State Tail (AOSST) — Thinker observes Worker
 *   stream and emits compact RFC-7386 deltas at the tail without ever rewriting Worker history.
 * - `hybrid_rollover`: Legacy Thinker companion rollover (native checkpoint summary + blocks).
 * - `segment`: Segment-profile compaction adapter (e.g. Bunny multi-segment sessions).
 * - `off`: Pass-through (no proactive compaction; emergency overflow safety net only).
 */
export const CONTEXT_COMPRESSION_STRATEGIES = [
  'wire_verbatim',
  'structured_graph',
  'structured_fold',
  'structured_tail',
  'hybrid_rollover',
  'segment',
  'off',
] as const;

export type ContextCompressionStrategyId = (typeof CONTEXT_COMPRESSION_STRATEGIES)[number];

export const WORKER_COMPRESSION_STRATEGIES = [
  'wire_verbatim',
  'structured_graph',
  'structured_fold',
  'structured_tail',
  'off',
] as const;

export type WorkerCompressionStrategyId = (typeof WORKER_COMPRESSION_STRATEGIES)[number];

export const THINKER_COMPRESSION_STRATEGIES = [
  'wire_verbatim',
  'hybrid_rollover',
  'off',
] as const;

export type ThinkerCompressionStrategyId = (typeof THINKER_COMPRESSION_STRATEGIES)[number];

export const CONTEXT_COMPRESSION_ROLES = ['worker', 'thinker', 'subagent'] as const;
export type ContextCompressionRole = (typeof CONTEXT_COMPRESSION_ROLES)[number];

export interface ContextCompressionPolicy {
  readonly worker: ContextCompressionStrategyId;
  readonly thinker: ContextCompressionStrategyId;
  readonly subagent: ContextCompressionStrategyId;
}

export const DEFAULT_CONTEXT_COMPRESSION_POLICY: ContextCompressionPolicy = {
  worker: 'wire_verbatim',
  thinker: 'wire_verbatim',
  subagent: 'wire_verbatim',
};

export interface ContextCompressionTriggerInput {
  readonly usedTokens: number;
  readonly contextWindowTokens: number;
  readonly backgroundRatio?: number;
  readonly blockingRatio?: number;
}

export interface ContextCompressionTriggerResult {
  readonly level: 'none' | 'background' | 'blocking';
  readonly usedTokens: number;
  readonly contextWindowTokens: number;
  readonly backgroundRatio: number;
  readonly blockingRatio: number;
  readonly backgroundThresholdTokens: number;
  readonly blockingThresholdTokens: number;
  readonly reason: string;
}

export interface ContextCompressionResult<TMessage = unknown> {
  readonly changed: boolean;
  readonly strategyId: ContextCompressionStrategyId;
  readonly method: string;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly messages?: readonly TMessage[];
  readonly summaryText?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ContextCompressorDescriptor {
  readonly id: ContextCompressionStrategyId;
  readonly name: string;
  readonly description: string;
  readonly supportedRoles: readonly ContextCompressionRole[];
  readonly defaultForRoles?: readonly ContextCompressionRole[];
}

export interface ContextCompressor<TInput = unknown, TMessage = unknown>
  extends ContextCompressorDescriptor {
  evaluate?(input: ContextCompressionTriggerInput): ContextCompressionTriggerResult;
  compress(input: TInput): Promise<ContextCompressionResult<TMessage>>;
}

export interface ContextCompressorRegistry {
  register<TInput, TMessage>(compressor: ContextCompressor<TInput, TMessage>): void;
  get<TInput = unknown, TMessage = unknown>(
    id: ContextCompressionStrategyId,
  ): ContextCompressor<TInput, TMessage> | undefined;
  list(role?: ContextCompressionRole): readonly ContextCompressor[];
  listDescriptors(role?: ContextCompressionRole): readonly ContextCompressorDescriptor[];
  resolveForRole<TInput = unknown, TMessage = unknown>(
    role: ContextCompressionRole,
    requested?: ContextCompressionStrategyId,
  ): ContextCompressor<TInput, TMessage>;
  resolvePolicy(overrides?: Partial<ContextCompressionPolicy>): ContextCompressionPolicy;
}

export const BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS: Readonly<
  Record<ContextCompressionStrategyId, ContextCompressorDescriptor>
> = {
  wire_verbatim: {
    id: 'wire_verbatim',
    name: 'Wire Verbatim',
    description:
      'Deterministic verbatim-first user archive + adaptive window thresholds + precomputed swap + 3-pass overflow recovery.',
    supportedRoles: ['worker', 'thinker', 'subagent'],
    defaultForRoles: ['worker', 'thinker', 'subagent'],
  },
  structured_graph: {
    id: 'structured_graph',
    name: 'Structured Graph',
    description:
      'Unified 2-tool Thinker (patch_work_state + fold_turn) with per-turn trust-header folded Worker blocks (living/nested_graph).',
    supportedRoles: ['worker'],
  },
  structured_fold: {
    id: 'structured_fold',
    name: 'Structured Fold',
    description:
      'Unified 2-tool Thinker with hierarchical tree_fold Worker compression and per-turn trust headers.',
    supportedRoles: ['worker'],
  },
  structured_tail: {
    id: 'structured_tail',
    name: 'Structured Tail',
    description:
      'Append-Only Structured State Tail (AOSST): Thinker observes Worker stream and appends compact state deltas without rewriting Worker history.',
    supportedRoles: ['worker'],
  },
  hybrid_rollover: {
    id: 'hybrid_rollover',
    name: 'Hybrid Rollover',
    description:
      'Companion Thinker self-rollover combining native checkpoint summary with structured state blocks.',
    supportedRoles: ['thinker'],
  },
  segment: {
    id: 'segment',
    name: 'Segment',
    description: 'Segment-profile aware compaction coordinator for segmented sessions.',
    supportedRoles: ['worker'],
  },
  off: {
    id: 'off',
    name: 'Off',
    description: 'Proactive compaction disabled; emergency overflow safety net only.',
    supportedRoles: ['worker', 'thinker', 'subagent'],
  },
};

export function isContextCompressionStrategyId(
  value: unknown,
): value is ContextCompressionStrategyId {
  return (
    typeof value === 'string' &&
    (CONTEXT_COMPRESSION_STRATEGIES as readonly string[]).includes(value)
  );
}

export function parseContextCompressionStrategyId(
  raw: string | undefined,
): ContextCompressionStrategyId | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase().replace(/-/g, '_');
  if (v === 'wire_verbatim' || v === 'wire' || v === 'verbatim' || v === 'default' || v === 'raw') {
    return 'wire_verbatim';
  }
  if (v === 'structured_graph' || v === 'graph' || v === 'living') {
    return 'structured_graph';
  }
  if (v === 'structured_fold' || v === 'fold' || v === 'tree_fold') {
    return 'structured_fold';
  }
  if (v === 'structured_tail' || v === 'tail' || v === 'aosst') {
    return 'structured_tail';
  }
  if (v === 'hybrid_rollover' || v === 'hybrid' || v === 'rollover') {
    return 'hybrid_rollover';
  }
  if (v === 'segment' || v === 'bunny') {
    return 'segment';
  }
  if (v === 'off' || v === 'none' || v === 'disabled') {
    return 'off';
  }
  return undefined;
}

/**
 * Shared adaptive window threshold evaluator used consistently by Worker wire compaction,
 * Thinker companion self-compaction, and TUI `/context` threshold visualization.
 */
export function evaluateAdaptiveCompressionTrigger(
  input: ContextCompressionTriggerInput,
): ContextCompressionTriggerResult {
  const windowTokens = Math.max(0, Math.floor(input.contextWindowTokens));
  const usedTokens = Math.max(0, Math.floor(input.usedTokens));
  const defaults = resolveDefaultCompactionThresholds(windowTokens);
  const blockingRatio =
    input.blockingRatio !== undefined &&
    Number.isFinite(input.blockingRatio) &&
    input.blockingRatio > 0 &&
    input.blockingRatio <= 0.99
      ? input.blockingRatio
      : defaults.blockingThresholdRatio;
  const rawBackgroundRatio =
    input.backgroundRatio !== undefined &&
    Number.isFinite(input.backgroundRatio) &&
    input.backgroundRatio > 0 &&
    input.backgroundRatio < 1
      ? input.backgroundRatio
      : defaults.backgroundThresholdRatio;
  const backgroundRatio = Math.min(rawBackgroundRatio, blockingRatio);

  const backgroundThresholdTokens = Math.floor(windowTokens * backgroundRatio);
  const blockingThresholdTokens = Math.floor(windowTokens * blockingRatio);

  if (windowTokens <= 0) {
    return {
      level: 'none',
      usedTokens,
      contextWindowTokens: windowTokens,
      backgroundRatio,
      blockingRatio,
      backgroundThresholdTokens: 0,
      blockingThresholdTokens: 0,
      reason: 'unknown_window',
    };
  }
  if (usedTokens >= blockingThresholdTokens) {
    return {
      level: 'blocking',
      usedTokens,
      contextWindowTokens: windowTokens,
      backgroundRatio,
      blockingRatio,
      backgroundThresholdTokens,
      blockingThresholdTokens,
      reason: `used (${usedTokens}) >= blocking (${blockingThresholdTokens}, ${Math.round(blockingRatio * 100)}%)`,
    };
  }
  if (usedTokens >= backgroundThresholdTokens) {
    return {
      level: 'background',
      usedTokens,
      contextWindowTokens: windowTokens,
      backgroundRatio,
      blockingRatio,
      backgroundThresholdTokens,
      blockingThresholdTokens,
      reason: `used (${usedTokens}) >= background (${backgroundThresholdTokens}, ${Math.round(backgroundRatio * 100)}%)`,
    };
  }
  return {
    level: 'none',
    usedTokens,
    contextWindowTokens: windowTokens,
    backgroundRatio,
    blockingRatio,
    backgroundThresholdTokens,
    blockingThresholdTokens,
    reason: `below_background (${usedTokens}/${backgroundThresholdTokens})`,
  };
}

export function createOffContextCompressor<TInput = { readonly tokensBefore?: number }>(
  overrides: Partial<Pick<ContextCompressorDescriptor, 'description'>> = {},
): ContextCompressor<TInput, never> {
  return {
    ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.off,
    ...(overrides.description ? { description: overrides.description } : {}),
    evaluate: (input) => ({
      ...evaluateAdaptiveCompressionTrigger(input),
      level: 'none',
      reason: 'strategy_off',
    }),
    compress: async (input) => {
      const tokensBefore =
        typeof (input as { readonly tokensBefore?: unknown } | null)?.tokensBefore === 'number'
          ? ((input as { readonly tokensBefore: number }).tokensBefore)
          : 0;
      return {
        changed: false,
        strategyId: 'off',
        method: 'noop',
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    },
  };
}

export function createContextCompressorRegistry(
  initial: readonly ContextCompressor[] = [],
  defaults: ContextCompressionPolicy = DEFAULT_CONTEXT_COMPRESSION_POLICY,
): ContextCompressorRegistry {
  const byId = new Map<ContextCompressionStrategyId, ContextCompressor>();
  // Always ensure `off` is available as a safe fallback.
  byId.set('off', createOffContextCompressor());
  for (const item of initial) {
    byId.set(item.id, item);
  }

  const supportsRole = (c: ContextCompressor, role: ContextCompressionRole): boolean =>
    c.supportedRoles.includes(role);

  return {
    register: (compressor) => {
      byId.set(compressor.id, compressor as ContextCompressor);
    },
    get: <TInput = unknown, TMessage = unknown>(id: ContextCompressionStrategyId) =>
      byId.get(id) as ContextCompressor<TInput, TMessage> | undefined,
    list: (role) => {
      const all = [...byId.values()];
      return role ? all.filter((c) => supportsRole(c, role)) : all;
    },
    listDescriptors: (role) => {
      const all = [...byId.values()];
      const filtered = role ? all.filter((c) => supportsRole(c, role)) : all;
      return filtered.map(({ id, name, description, supportedRoles, defaultForRoles }) => ({
        id,
        name,
        description,
        supportedRoles: [...supportedRoles],
        ...(defaultForRoles ? { defaultForRoles: [...defaultForRoles] } : {}),
      }));
    },
    resolveForRole: <TInput = unknown, TMessage = unknown>(
      role: ContextCompressionRole,
      requested?: ContextCompressionStrategyId,
    ): ContextCompressor<TInput, TMessage> => {
      if (requested) {
        const match = byId.get(requested);
        if (match && supportsRole(match, role)) {
          return match as ContextCompressor<TInput, TMessage>;
        }
      }
      const defaultId = defaults[role];
      const fallback = byId.get(defaultId);
      if (fallback && supportsRole(fallback, role)) {
        return fallback as ContextCompressor<TInput, TMessage>;
      }
      const anyForRole = [...byId.values()].find((c) => supportsRole(c, role));
      return (anyForRole ?? byId.get('off')!) as ContextCompressor<TInput, TMessage>;
    },
    resolvePolicy: (overrides = {}) => {
      const pick = (
        role: ContextCompressionRole,
        requested: ContextCompressionStrategyId | undefined,
      ): ContextCompressionStrategyId => {
        if (requested) {
          const desc = byId.get(requested) ?? BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS[requested];
          if (desc && desc.supportedRoles.includes(role)) {
            return requested;
          }
        }
        return defaults[role];
      };
      return {
        worker: pick('worker', overrides.worker),
        thinker: pick('thinker', overrides.thinker),
        subagent: pick('subagent', overrides.subagent),
      };
    },
  };
}
