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

import type { SessionContextStrategyEntry } from '../session-strategy.js';
import type { WireCompactionBarrier } from './context-wire.js';

export interface WorkerWireCompressionInput {
  readonly role: 'worker' | 'subagent';
  readonly sessionId: string;
  readonly signal?: AbortSignal;
  readonly force?: boolean;
  readonly tokensBefore?: number;
}

export interface SegmentCompressionInput {
  readonly role: 'worker';
  readonly sessionId: string;
  readonly tokensBefore?: number;
  readonly run?: () => Promise<ContextCompressionResult>;
}

export interface RuntimeContextCompressorAdapters {
  readonly wireVerbatimWorker?: (
    input: WorkerWireCompressionInput,
  ) => Promise<ContextCompressionResult>;
  readonly segment?: {
    readonly onProfile?: (sessionId: string) => boolean;
    readonly compress?: (input: SegmentCompressionInput) => Promise<ContextCompressionResult>;
  };
  readonly defaults?: ContextCompressionPolicy;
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
 * Resolves the effective Worker / Subagent compression strategies for a session
 * from its `SessionContextStrategyEntry`. Legacy Thinker strategy strings are
 * coerced to `'wire_verbatim'` by `parseContextCompressionStrategyId`.
 */
export function resolveSessionCompressionPolicy(
  sessionStrategy?: SessionContextStrategyEntry,
  registry?: ContextCompressorRegistry,
): ContextCompressionPolicy {
  const worker: ContextCompressionStrategyId | undefined = sessionStrategy?.workerCompaction
    ? parseContextCompressionStrategyId(sessionStrategy.workerCompaction)
    : undefined;

  const overrides: Partial<ContextCompressionPolicy> = {
    ...(worker ? { worker } : {}),
  };

  if (registry) {
    return registry.resolvePolicy(overrides);
  }
  return {
    worker: overrides.worker ?? DEFAULT_CONTEXT_COMPRESSION_POLICY.worker,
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
 * for the active built-in strategies (`wire_verbatim`, `segment`, `off`) behind
 * `@mavis/context-compaction`'s shared interface.
 */
export function createRuntimeContextCompressorRegistry(
  adapters: RuntimeContextCompressorAdapters = {},
): ContextCompressorRegistry {
  const registry = createContextCompressorRegistry(
    [],
    adapters.defaults ?? DEFAULT_CONTEXT_COMPRESSION_POLICY,
  );

  registry.register<WorkerWireCompressionInput, unknown>({
    ...BUILTIN_CONTEXT_COMPRESSOR_DESCRIPTORS.wire_verbatim,
    evaluate: evaluateAdaptiveCompressionTrigger,
    compress: async (input) => {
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
