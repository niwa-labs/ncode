import type { Message } from '@earendil-works/pi-ai/compat';
import {
  BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS,
  DEFAULT_CONTEXT_COMPRESSION_POLICY,
  createContextCompressorRegistry,
  createOffContextCompressor,
  evaluateAdaptiveCompressionTrigger,
  hasExplicitCompactionBackgroundThresholdEnv,
  parseContextCompressionStrategyId,
  resolveCompactionModeEnv,
  resolveCompactionProactiveOverride,
  type ContextCompressionPolicy,
  type ContextCompressionResult,
  type ContextCompressionStrategyId,
  type ContextCompressorRegistry,
} from '@mavis/context-compaction';

import type {
  SessionContextStrategyEntry,
  ThinkerSelfCompactionInput,
} from '../context-structurer/index.js';
import type { WireCompactionBarrier } from './context-wire.js';

export interface WorkerWireCompressionInput {
  readonly role: 'worker' | 'subagent';
  readonly sessionId: string;
  readonly signal?: AbortSignal;
  readonly force?: boolean;
  readonly tokensBefore?: number;
}

export interface StructuredWorkerCompressionInput {
  readonly role: 'worker';
  readonly sessionId: string;
  readonly strategyId?: 'structured_graph' | 'structured_fold' | 'structured_tail';
  readonly tokensBefore?: number;
}

export interface SegmentCompressionInput {
  readonly role: 'worker';
  readonly sessionId: string;
  readonly tokensBefore?: number;
  readonly run?: () => Promise<ContextCompressionResult>;
}

export type RuntimeWireVerbatimInput = ThinkerSelfCompactionInput | WorkerWireCompressionInput;

export interface RuntimeContextCompressorAdapters {
  readonly wireVerbatimWorker?: (
    input: WorkerWireCompressionInput,
  ) => Promise<ContextCompressionResult>;
  readonly wireVerbatimThinker?: (
    input: ThinkerSelfCompactionInput,
  ) => Promise<ContextCompressionResult<Message>>;
  readonly structuredGraph?: (
    input: StructuredWorkerCompressionInput,
  ) => Promise<ContextCompressionResult>;
  readonly structuredFold?: (
    input: StructuredWorkerCompressionInput,
  ) => Promise<ContextCompressionResult>;
  readonly structuredTail?: (
    input: StructuredWorkerCompressionInput,
  ) => Promise<ContextCompressionResult>;
  readonly hybridRolloverThinker?: (
    input: ThinkerSelfCompactionInput,
  ) => Promise<ContextCompressionResult<Message>>;
  readonly segment?: {
    readonly onProfile?: (sessionId: string) => boolean;
    readonly compress?: (input: SegmentCompressionInput) => Promise<ContextCompressionResult>;
  };
  readonly defaults?: ContextCompressionPolicy;
}

function isThinkerInput(input: RuntimeWireVerbatimInput): input is ThinkerSelfCompactionInput {
  return input.role === 'thinker';
}

/**
 * Resolves whether proactive background compaction (ahead of the blocking threshold)
 * is enabled for a session:
 * 1. Explicit per-session override (`--proactive-compaction` / `--no-proactive-compaction`,
 *    ACP `_meta`, SDK, `/autocompact`) always wins.
 * 2. Explicit `config.yaml` `compaction.proactive` (`true` = Always bg everywhere;
 *    `false` = On swap everywhere; `undefined` = Auto) wins over ambient defaults.
 * 3. Explicit environment override (`NCODE_COMPACTION_PROACTIVE` / `MCODE_COMPACTION_PROACTIVE`,
 *    `NCODE_COMPACTION_MODE` / `MCODE_COMPACTION_MODE`, or explicit
 *    `NCODE_COMPACTION_BG_THRESHOLD` / `MCODE_COMPACTION_BG_THRESHOLD`).
 *    `NCODE_COMPACTION_MODE=auto` explicitly delegates to `interactiveSurface`.
 * 4. Default (`Auto`): enabled only for interactive human TUI sessions
 *    (`input.interactiveSurface === true`) for 0ms swap; disabled in ACP/headless/exec
 *    runs to avoid wasted background compactions — both keep the same runway-matched
 *    live verbatim tail via `resolveBlockingKeepRecentTokens`.
 */
export function isProactiveBackgroundCompactionEnabled(input: {
  readonly sessionOverride?: boolean | undefined;
  readonly configProactive?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly interactiveSurface?: boolean | undefined;
}): boolean {
  if (typeof input.sessionOverride === 'boolean') return input.sessionOverride;
  if (typeof input.configProactive === 'boolean') return input.configProactive;
  const env = input.env ?? process.env;
  const envOverride = resolveCompactionProactiveOverride(env);
  if (envOverride !== undefined) return envOverride;
  if (resolveCompactionModeEnv(env) === 'auto') return input.interactiveSurface === true;
  if (hasExplicitCompactionBackgroundThresholdEnv(env)) return true;
  return input.interactiveSurface === true;
}

/**
 * Resolves the effective Worker / Thinker / Subagent compression strategies for a session
 * from its `SessionContextStrategyEntry`, honoring explicit `workerCompaction` /
 * `thinkerCompaction` overrides and backward-compatible `contextMode` presets.
 */
export function resolveSessionCompressionPolicy(
  sessionStrategy?: SessionContextStrategyEntry,
  registry?: ContextCompressorRegistry,
): ContextCompressionPolicy {
  let worker: ContextCompressionStrategyId | undefined;
  if (sessionStrategy?.workerCompaction) {
    worker = parseContextCompressionStrategyId(sessionStrategy.workerCompaction);
  } else if (sessionStrategy?.contextMode === 'graph') {
    worker = 'structured_graph';
  } else if (sessionStrategy?.contextMode === 'fold') {
    worker = 'structured_fold';
  } else if (sessionStrategy?.contextMode === 'tail') {
    worker = 'structured_tail';
  } else if (sessionStrategy?.contextMode === 'raw') {
    worker = 'wire_verbatim';
  }

  const thinker = sessionStrategy?.thinkerCompaction
    ? parseContextCompressionStrategyId(sessionStrategy.thinkerCompaction)
    : undefined;

  const overrides: Partial<ContextCompressionPolicy> = {
    ...(worker ? { worker } : {}),
    ...(thinker ? { thinker } : {}),
  };

  if (registry) {
    return registry.resolvePolicy(overrides);
  }
  return {
    worker: overrides.worker ?? DEFAULT_CONTEXT_COMPRESSION_POLICY.worker,
    thinker: overrides.thinker ?? DEFAULT_CONTEXT_COMPRESSION_POLICY.thinker,
    subagent: DEFAULT_CONTEXT_COMPRESSION_POLICY.subagent,
  };
}

/**
 * Adapts a session's `WireCompactionBarrier` into a universal `wire_verbatim` Worker
 * compressor callback so manual or direct invocations run through the same registry.
 */
export function createWireBarrierCompressorAdapter(
  resolveBarrier: (sessionId: string) => WireCompactionBarrier | undefined,
): (input: WorkerWireCompressionInput) => Promise<ContextCompressionResult> {
  return async (input) => {
    const barrier = resolveBarrier(input.sessionId);
    const tokensBefore = input.tokensBefore ?? 0;
    if (!barrier) {
      return {
        changed: false,
        strategyId: 'wire_verbatim',
        method: 'wire_barrier_unavailable',
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    }
    const checkpoint = await barrier.runBlocking(
      input.signal,
      input.force ? { force: true } : undefined,
    );
    if (!checkpoint) {
      return {
        changed: false,
        strategyId: 'wire_verbatim',
        method: 'wire_barrier_noop',
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    }
    return {
      changed: true,
      strategyId: 'wire_verbatim',
      method: checkpoint.deterministic ? 'deterministic_fallback' : 'wire_verbatim',
      tokensBefore: checkpoint.tokensBefore,
      tokensAfter: checkpoint.tokensAfter,
      messages: checkpoint.replacement,
      summaryText: checkpoint.summary,
      metadata: {
        compactionId: checkpoint.compactionId,
        messagesBefore: checkpoint.messagesBefore,
        messagesAfter: checkpoint.messagesAfter,
      },
    };
  };
}

/**
 * Creates the runtime's universal `ContextCompressorRegistry`, registering concrete adapters
 * for all six built-in strategies (`wire_verbatim`, `structured_graph`, `structured_fold`,
 * `hybrid_rollover`, `segment`, `off`) behind `@mavis/context-compaction`'s shared interface.
 */
export function createRuntimeContextCompressorRegistry(
  adapters: RuntimeContextCompressorAdapters = {},
): ContextCompressorRegistry {
  const registry = createContextCompressorRegistry(
    [],
    adapters.defaults ?? DEFAULT_CONTEXT_COMPRESSION_POLICY,
  );

  registry.register<RuntimeWireVerbatimInput, unknown>({
    ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.wire_verbatim,
    evaluate: evaluateAdaptiveCompressionTrigger,
    compress: async (input) => {
      if (isThinkerInput(input)) {
        if (adapters.wireVerbatimThinker) {
          return adapters.wireVerbatimThinker(input);
        }
        return {
          changed: false,
          strategyId: 'wire_verbatim',
          method: 'thinker_wire_verbatim_unbound',
          tokensBefore: input.tokensBefore,
          tokensAfter: input.tokensBefore,
        };
      }
      if (adapters.wireVerbatimWorker) {
        return adapters.wireVerbatimWorker(input);
      }
      const tokensBefore = input.tokensBefore ?? 0;
      return {
        changed: false,
        strategyId: 'wire_verbatim',
        method: 'worker_wire_verbatim_unbound',
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    },
  });

  registry.register<StructuredWorkerCompressionInput, unknown>({
    ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.structured_graph,
    evaluate: evaluateAdaptiveCompressionTrigger,
    compress: async (input) => {
      if (adapters.structuredGraph) {
        return adapters.structuredGraph({ ...input, strategyId: 'structured_graph' });
      }
      const tokensBefore = input.tokensBefore ?? 0;
      return {
        changed: false,
        strategyId: 'structured_graph',
        method: 'structured_graph_extension_managed',
        tokensBefore,
        tokensAfter: tokensBefore,
        metadata: {
          sessionId: input.sessionId,
          managedByExtension: 'context-structurer',
        },
      };
    },
  });

  registry.register<StructuredWorkerCompressionInput, unknown>({
    ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.structured_fold,
    evaluate: evaluateAdaptiveCompressionTrigger,
    compress: async (input) => {
      if (adapters.structuredFold) {
        return adapters.structuredFold({ ...input, strategyId: 'structured_fold' });
      }
      const tokensBefore = input.tokensBefore ?? 0;
      return {
        changed: false,
        strategyId: 'structured_fold',
        method: 'structured_fold_extension_managed',
        tokensBefore,
        tokensAfter: tokensBefore,
        metadata: {
          sessionId: input.sessionId,
          managedByExtension: 'context-structurer',
        },
      };
    },
  });

  registry.register<StructuredWorkerCompressionInput, unknown>({
    ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.structured_tail,
    evaluate: evaluateAdaptiveCompressionTrigger,
    compress: async (input) => {
      if (adapters.structuredTail) {
        return adapters.structuredTail({ ...input, strategyId: 'structured_tail' });
      }
      const tokensBefore = input.tokensBefore ?? 0;
      return {
        changed: false,
        strategyId: 'structured_tail',
        method: 'structured_tail_append_only',
        tokensBefore,
        tokensAfter: tokensBefore,
        metadata: {
          sessionId: input.sessionId,
          managedByExtension: 'context-structurer',
        },
      };
    },
  });

  registry.register<ThinkerSelfCompactionInput, Message>({
    ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.hybrid_rollover,
    evaluate: evaluateAdaptiveCompressionTrigger,
    compress: async (input) => {
      if (adapters.hybridRolloverThinker) {
        return adapters.hybridRolloverThinker(input);
      }
      return {
        changed: false,
        strategyId: 'hybrid_rollover',
        method: 'thinker_hybrid_rollover_unbound',
        tokensBefore: input.tokensBefore,
        tokensAfter: input.tokensBefore,
      };
    },
  });

  registry.register<SegmentCompressionInput, unknown>({
    ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.segment,
    evaluate: evaluateAdaptiveCompressionTrigger,
    compress: async (input) => {
      const tokensBefore = input.tokensBefore ?? 0;
      if (adapters.segment?.onProfile && !adapters.segment.onProfile(input.sessionId)) {
        return {
          changed: false,
          strategyId: 'segment',
          method: 'segment_profile_inactive',
          tokensBefore,
          tokensAfter: tokensBefore,
        };
      }
      if (adapters.segment?.compress) {
        return adapters.segment.compress(input);
      }
      if (input.run) {
        return input.run();
      }
      return {
        changed: false,
        strategyId: 'segment',
        method: 'segment_coordinator_managed',
        tokensBefore,
        tokensAfter: tokensBefore,
        metadata: {
          sessionId: input.sessionId,
          onProfile: adapters.segment?.onProfile?.(input.sessionId) ?? true,
        },
      };
    },
  });

  registry.register(createOffContextCompressor());

  return registry;
}
