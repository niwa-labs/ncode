import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  renderCompactionSummaryText,
  resolveCompactionBackgroundThresholdRatio,
  resolveDefaultCompactionThresholds,
  type RetainedUserMessages,
} from '@mavis/context-compaction';

import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import { normalizeContext, type Api, type Context, type Model } from '@earendil-works/pi-ai/compat';

import { ContextOperationStore } from '../../src/service/turn-system/compaction/context-operation-store.js';
import {
  createDurableHistoryStorage,
  createDurableSessionSystemCanonicalHistoryProvider,
} from '../../src/service/session-system/messages/history/durable-canonical-history-provider.js';
import type { SessionHistoryLocationResolver } from '../../src/service/session-system/messages/history/session-history-location.js';
import type { SessionHistoryPaths } from '../../src/service/session-system/messages/history/session-history-paths.js';
import { createProductUnifiedCompaction } from '../../src/service/turn-system/compaction/product-unified-compaction.js';
import type { ProductUnifiedCompactionOptions } from '../../src/service/turn-system/compaction/product-unified-compaction.js';
import {
  createTurnContextWire,
  DEFAULT_MAX_PAYLOAD_BYTES,
  type ContextWireCommitInput,
  type TurnContextWire,
  type WireCompactionBarrier,
} from '../../src/service/turn-system/compaction/context-wire.js';
import {
  AutomaticContextCompactor,
  ContextUsageAnchorState,
  type CanonicalHistoryMessage,
} from '@mavis/harness/compaction';
import {
  createLlmContextOverflowRecovery,
  type AgentEventContext,
  type ContextCompactionObservation,
} from '@mavis/harness';
import {
  createAutomaticContextCompactionHook,
  ContextCompactionAttemptFactory,
  type AgentHostCompactionHookDependencies,
} from '../../../harness/src/agent-host/compaction/context-compaction.js';
import {
  AgentHostCompactionExecutor,
  type AgentHostCompactionExecutorDependencies,
} from '../../../harness/src/agent-host/compaction/agent-host-compaction-executor.js';
import { createTurnController } from '../../src/service/turn-system/execution/turn-controller/turn.controller.js';
import {
  contextWireMessages,
  type PiBeforeLlmCallHookDecision,
} from '@mavis/agent-core/pi-turn-runner';
import type { AgentExecutionSource } from '../../src/service/turn-system/agent-host/preparation/contracts.js';
import type { ProductionAgentPreparation } from '../../src/service/turn-system/production-composition.js';
import type { SessionRecord } from '../../src/service/session-system/index.js';

/**
 * Regression coverage for the compaction turn barrier.
 * Without the barrier, the following race can occur:
 *
 *   Even with an admission point awaited, the checkpoint of a mid-turn
 *   compaction reaches the CURRENT turn's wire projection only on the NEXT
 *   turn: the wire pipeline is fed only by the executor's seed
 *   (executor.ts:628) and the runner history hook (executor.ts:991-1010),
 *   while the unified compaction append commits through the canonical
 *   `compact` seam (product-unified-compaction.ts:379-392) — which never
 *   feeds the bridge. The synchronous layer is off in wire mode
 *   (production-composition.ts:573 disableContextTriggers), and the legacy
 *   before-LLM compaction hook is inert on the unified axes.
 *
 * The scenario: one turn — the executor-shaped seed (pre-turn history + the
 * resolved model), then committed deltas — crosses the BLOCKING byte
 * threshold of the unified double trigger mid-turn. The full current
 * before-LLM compaction chain runs (the production hook over the production
 * compactor wiring), the documented admission point resolves, the checkpoint
 * IS durably committed — and the next `project()` still compiles the
 * UNTRIMMED window. The В1 fix (blocking hook → runBlocking → replaceMessages
 * decision → reseed, context-wire.ts:977-981) must turn this test GREEN by
 * returning the checkpoint replacement as a replaceMessages decision; the
 * harness applies that decision through the same commit feed the runner uses.
 *
 * Composition provenance — every seam below is the production composition:
 * - `createProductUnifiedCompaction` + `createTurnContextWire` + the
 *   feed glue = production-composition.ts:428-445 (`feedUnifiedCompactionLog`,
 *   :849-865 — not exported, mirrored verbatim);
 * - the before-LLM hook = local-agent-host.ts:632 (`createAutomaticContextCompactionHook`
 *   over `dependencies.compaction`) with the production compactor option
 *   shape = production-composition.ts:559-586 (disableContextTriggers + the
 *   wire windowBytes byteTrigger on the payload guard);
 * - the stubbed boundaries are the provider transport (the summarizer's
 *   streamFn behind the preparation port) and the canonical `compact` port
 *   (recording; the real provider persists, and fact 1 does not depend on its
 *   internals — nothing on that path feeds the wire bridge) — an e2e harness
 *   cannot call a live provider.
 *
 * Test-scale deviation (documented, the plan's "отклонения с обоснованием"):
 * `createTurnContextWire({ maxBytes })` is scaled down to 600 КБ (production
 * composes the default 32 МБ payload guard) so the byte axis crosses in the
 * test with ~560 КБ of content instead of ~29 МБ; the trigger semantics
 * (75%/blocking ratio of the budget) are identical. The context window rides
 * the seed as the executor passes it (executor.ts:628 → turnWireModelContext).
 */

const SESSION = 'session-unified-barrier-e2e';
const TURN_ID = 'turn-unified-barrier-e2e';
/** Test-scale wire guard = the unified byte-axis budget (`pipeline.maxBytes`). */
const MAX_BYTES = 600_000;
/** The model window the seed carries; blocking ratio = (window − 16384)/window. */
const CONTEXT_WINDOW_TOKENS = 200_000;
const MODEL_MAX_TOKENS = 4096;
/** Phase 1: 20 × ~12 KB deltas stay below the product background threshold. */
const PHASE1_MESSAGES = 20;
const PHASE1_CHARS = 12_000;
/** Phase 2: ONE huge delta — jumps past the blocking line in a single commit. */
const PHASE2_CHARS = 340_000;

const SUMMARY_TEXT = 'Свернуто: длинная история fixture-хода сжата в краткое резюме.';

/**
 * Canonical user message — the exact shape the executor's history hook feeds:
 * a durable user message carries the immediate-send batch linkage
 * (`isCanonicalRuntimeMessage` requires it), so the checkpoint's kept list
 * stays canonical-valid for the В1 `replaceMessages` delivery.
 */
function userMessage(text: string, timestamp: number): CanonicalHistoryMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp,
    hostMetadata: { immediateSendBatchId: `fixture-batch-${timestamp}` },
  } as unknown as CanonicalHistoryMessage;
}

function fixtureSession(sessionId: string = SESSION): SessionRecord {
  return {
    sessionId,
    agentName: 'fixture',
    workspaceDir: '/tmp/unified-barrier-fixture',
    runtime: 'v2',
    sessionType: 'standard',
    sessionKind: 'session',
    archived: false,
    status: 'active',
    effectiveModel: 'fixture/fixture-model',
    createdAtMs: 1,
    updatedAtMs: 1,
  } as unknown as SessionRecord;
}

const FIXTURE_MODEL: Model<Api> = {
  id: 'fixture-model',
  name: 'Fixture model',
  api: 'openai-completions',
  provider: 'fixture',
  baseUrl: 'http://fixture.invalid/v1',
  reasoning: false,
  input: ['text'],
  contextWindow: CONTEXT_WINDOW_TOKENS,
  maxTokens: MODEL_MAX_TOKENS,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/**
 * Provider boundary stub: a short summary, whatever prompt arrives. Typed
 * loosely — the whole preparation port below is narrowed by the production
 * transport's actual usage (buildAgentConfig → resolveModel → streamFn).
 */
const fixtureStreamFn = async () => ({
  result: async () => ({
    content: [{ type: 'text', text: SUMMARY_TEXT }],
    stopReason: 'stop',
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
    api: FIXTURE_MODEL.api,
    provider: FIXTURE_MODEL.provider,
    model: FIXTURE_MODEL.id,
    timestamp: 1,
  }),
});

/** One canonical compaction commit recorded at the durable `compact` seam. */
type CompactionCommit = Parameters<
  ProductUnifiedCompactionOptions['canonicalHistory']['compact']
>[0];

interface TurnCompactionPath {
  readonly contextWire: TurnContextWire;
  /**
   * The full before-LLM compaction hook; returns its decision exactly as the
   * runner observes it (the harness applies a `replaceMessages` decision
   * through the same commit feed the runner's history hook uses).
   */
  readonly runBeforeLlmCompactionHook: (
    messages: readonly CanonicalHistoryMessage[],
    signal?: AbortSignal,
  ) => Promise<PiBeforeLlmCallHookDecision | undefined>;
  readonly compactCommits: CompactionCommit[];
  /** The unified byte-axis blocking ratio; readable only AFTER the turn seed. */
  readonly blockingBudgetRatio: () => number;
}

/**
 * Composes the production turn-compaction path: the product unified-compaction
 * seam over the canonical `compact` port + the context-wire bridge + the
 * production before-LLM compaction hook — the exact assembly
 * production-composition.ts:428-445/:541-545/:559-586 and
 * local-agent-host.ts:632 perform. `options.streamFn` overrides the summary
 * provider boundary (the Esc/refusal scenarios stub a hanging/failing one).
 */
function composeTurnCompactionPath(
  options: {
    readonly streamFn?: typeof fixtureStreamFn;
  } = {},
): TurnCompactionPath {
  const compactCommits: CompactionCommit[] = [];
  // The canonical store the commit-time baseline reads: the commit seam APPLIES
  // its replacement (the real provider persists; it does NOT feed the wire —
  // that is fact 1), and readActive serves the fresh history the unified
  // commit rebuilds its plan against.
  const canonicalStore: { messages: unknown[]; identityVector: string[] } = {
    messages: [],
    identityVector: [],
  };
  const unifiedCompaction = createProductUnifiedCompaction({
    sessions: { get: async (id) => (id === SESSION ? fixtureSession() : undefined) },
    agents: {
      getExecutionSnapshot: async () => ({ agentName: 'fixture', systemPrompt: 'fixture prompt' }),
    } as AgentExecutionSource,
    // The product preparation port, narrowed to what the summary transport
    // uses (buildAgentConfig → resolveModel → streamFn); the provider call
    // itself is the fixture stream above (or the scenario's override).
    preparation: {
      buildAgentConfig: async () => ({}),
      resolveModel: async () => ({ model: FIXTURE_MODEL, streamFn: options.streamFn ?? fixtureStreamFn }),
    } as unknown as ProductionAgentPreparation,
    canonicalHistory: {
      readActive: async () => ({
        messages: [...canonicalStore.messages],
        identityVector: [...canonicalStore.identityVector],
      }),
      compact: async (change) => {
        canonicalStore.messages = [...change.messages];
        canonicalStore.identityVector = change.messages.map(
          (_message, index) => `fixture-env-${index}`,
        );
        compactCommits.push(change);
        return change;
      },
    },
  });

  // Test-scale guard: production composes the 32 МБ default (see header).
  // compactionFor — production-composition.ts:440-442.
  const wire = createTurnContextWire({
    maxBytes: MAX_BYTES,
    compactionFor: unifiedCompaction.compactionFor,
  });
  // feedUnifiedCompactionLog — production-composition.ts:849-865 (not exported).
  const contextWire: TurnContextWire = {
    ...wire,
    seed: (input) => {
      canonicalStore.messages = [...input.messages];
      canonicalStore.identityVector = input.messages.map(
        (_message, index) => `fixture-env-${index}`,
      );
      unifiedCompaction.observeSeed(input);
      wire.seed(input);
    },
    observeCommit: (change) => {
      if (change.reason === 'replaceMessages') {
        canonicalStore.messages = [...change.messages];
        canonicalStore.identityVector = change.messages.map(
          (_message, index) => `fixture-env-${index}`,
        );
      } else {
        canonicalStore.messages.push(...change.messages);
        canonicalStore.identityVector.push(
          ...change.messages.map((_message, index) => `fixture-env-${canonicalStore.messages.length + index}`),
        );
      }
      unifiedCompaction.observeCommit(change);
      wire.observeCommit(change);
    },
    reseed: (sessionId, messages) => {
      unifiedCompaction.observeReseed(sessionId, messages);
      wire.reseed(sessionId, messages);
    },
  };

  // The production compactor wiring in wire mode
  // (production-composition.ts:559-586): the unified scheduler owns the
  // CONTEXT triggers; the legacy byteTrigger stays on the payload guard.
  // The tool-result archive axis and prompt snapshots are omitted — the
  // fixture window holds no tool results, the axis is inert either way.
  const automatic = new AutomaticContextCompactor(new ContextUsageAnchorState(), undefined, undefined, {
    disableContextTriggers: true,
    byteTrigger: {
      windowBytes: (sessionId) => contextWire.windowBytes(sessionId),
      byteBudget: DEFAULT_MAX_PAYLOAD_BYTES,
    },
  });
  // local-agent-host.ts:632 — the hook the before-LLM chain positions first
  // among the compaction hooks (executor.ts:714-727). В1: the hook receives
  // the wire compaction barrier exactly as the production composition does
  // (production-composition.ts `wireCompactionBarrier` over
  // `contextWire.compactionBarrier`) — the level-aware admission point.
  const runBeforeLlmCompactionHook = async (
    messages: readonly CanonicalHistoryMessage[],
    signal: AbortSignal = new AbortController().signal,
  ): Promise<PiBeforeLlmCallHookDecision | undefined> => {
    const hook = createAutomaticContextCompactionHook(
      {
        automatic,
        lifecycle: {
          completeCommittedHistory: async () => {},
          failCommittedHistory: async () => {},
        },
        wireCompactionBarrier: (sessionId) => contextWire.compactionBarrier(sessionId),
      } as AgentHostCompactionHookDependencies,
      {
        sessionId: SESSION,
        turnId: TURN_ID,
        turnSequence: 1,
      } as AgentEventContext,
      'lease-unified-barrier-e2e',
      { attempts: new ContextCompactionAttemptFactory() },
    );
    const decision = await hook({
      sessionId: SESSION,
      turnId: TURN_ID,
      phase: 'iteration',
      messages: [...messages] as unknown as AgentMessage[],
      canonicalMessages: [...messages] as unknown as AgentMessage[],
      model: FIXTURE_MODEL,
      thinkingLevel: 'off',
      signal,
    });
    // The runner applies a replaceMessages decision by committing the
    // replacement through the history hook — the feed of executor.ts:991-1010
    // that reseeds the wire pipeline (context-wire.ts:977-981).
    if (decision?.type === 'replaceMessages') {
      const change: ContextWireCommitInput = {
        sessionId: SESSION,
        reason: 'replaceMessages',
        messages: decision.messages as unknown as readonly CanonicalHistoryMessage[],
      };
      contextWire.observeCommit(change);
    }
    return decision;
  };

  return {
    contextWire,
    runBeforeLlmCompactionHook,
    compactCommits,
    // Readable only AFTER the turn seed (compactionFor resolves at seed time).
    blockingBudgetRatio: () =>
      unifiedCompaction.lastResolution(SESSION)?.budgets.blockingThresholdRatio ?? 0.9,
  };
}

/**
 * A summary request the provider refuses outright: the live answer of
 * 2026-11-28 to every summary of a blocking compaction (`400 invalid params,
 * model "MiniMax-M3.1-Flash" requires adaptive thinking`). Through the real
 * summarizer it is a `SummaryRejectedError` whose text starts with the status.
 */
const refusedStreamFn = async () => ({
  result: async () => ({
    content: [],
    stopReason: 'error',
    errorMessage:
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"invalid params, model "fixture-model" requires adaptive thinking; thinking.type="disabled" (including reasoning.effort=none) is not allowed (2013)"}}',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    api: FIXTURE_MODEL.api,
    provider: FIXTURE_MODEL.provider,
    model: FIXTURE_MODEL.id,
    timestamp: 1,
  }),
}) as unknown as typeof fixtureStreamFn;

/** A provider outage: an error stop with no status, transient by shape. */
const outageStreamFn = async () => ({
  result: async () => ({
    content: [],
    stopReason: 'error',
    errorMessage: 'fixture summarizer outage',
    usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
    api: FIXTURE_MODEL.api,
    provider: FIXTURE_MODEL.provider,
    model: FIXTURE_MODEL.id,
    timestamp: 1,
  }),
}) as unknown as typeof fixtureStreamFn;

/** A turn seeded and fed up to a single commit that crosses the blocking line. */
function turnAtTheBlockingLine(path: TurnCompactionPath): number {
  const tailTimestamp = PHASE1_MESSAGES + 2;
  path.contextWire.seed({
    sessionId: SESSION,
    messages: [userMessage('fixture seed history', 1)],
    model: {
      provider: FIXTURE_MODEL.provider,
      modelId: FIXTURE_MODEL.id,
      contextWindowTokens: CONTEXT_WINDOW_TOKENS,
      maxOutputTokens: MODEL_MAX_TOKENS,
    },
  });
  const feed = (text: string, timestamp: number): void => {
    path.contextWire.observeCommit({
      sessionId: SESSION,
      reason: 'messageDelta',
      messages: [userMessage(text, timestamp)],
    });
  };
  for (let turn = 1; turn <= PHASE1_MESSAGES; turn += 1) {
    feed(`chunk-${turn}-${'x'.repeat(PHASE1_CHARS)}`, turn + 1);
  }
  feed(`tail-${'x'.repeat(PHASE2_CHARS)}`, tailTimestamp);
  expect(path.contextWire.windowBytes(SESSION) ?? 0).toBeGreaterThanOrEqual(
    MAX_BYTES * path.blockingBudgetRatio(),
  );
  return tailTimestamp;
}

describe('В1 ШАГ 0: the mid-turn blocking compaction barrier through the production composition', () => {
  it('a summary the provider refuses outright gives way to the deterministic cut: the request goes on, on a window that fits', { timeout: 60_000 }, async () => {
    // Live on 2026-11-28 (a 200 000-token window at 256 039 tokens): the
    // refusal was classed transient, the barrier failed open, the main
    // request went out on a window that could not fit, and the turn failed.
    // The same request is refused again on every retry, so the breaker opens
    // with the refusal and the blocking edge cuts through the deterministic
    // summary, which asks nothing of the provider.
    const path = composeTurnCompactionPath({ streamFn: refusedStreamFn });
    const tailTimestamp = turnAtTheBlockingLine(path);
    // The crossing commit's notification asked the provider once; it refused.
    await path.contextWire.whenCompactionIdle(SESSION);
    expect(path.compactCommits).toHaveLength(0);

    const decision = await path.runBeforeLlmCompactionHook([
      userMessage('tail', tailTimestamp),
    ]);

    expect(decision?.type, 'the blocking barrier must hand over the deterministic cut').toBe(
      'replaceMessages',
    );
    expect(path.compactCommits.map((commit) => commit.method)).toEqual([
      'deterministic_fallback',
    ]);
    const summary = path.compactCommits[0]!.messages[0] as { role?: string; summary?: string };
    expect(summary.role).toBe('compactionSummary');
    expect(summary.summary).toContain('## Recent Assistant Progress');
    // The request goes on a window below the blocking line.
    expect(path.contextWire.windowBytes(SESSION) ?? 0).toBeLessThan(
      MAX_BYTES * path.blockingBudgetRatio(),
    );
    const prepared = path.contextWire.projection(SESSION)?.project();
    expect(prepared).toBeDefined();
    expect(prepared!.records.length).toBeGreaterThan(0);
  });

  it('stops at the Context compaction wall when a refused summary leaves the deterministic cut above the blocking line', { timeout: 60_000 }, async () => {
    // Round-3 review MINOR 1: when a provider refusal opens the breaker and
    // the kept tail itself exceeds the blocking line (~560 KB on a 600 KB
    // budget, above the 91.8% 200K blocking ceiling), the deterministic cut
    // commits and the barrier stops the turn at the Context compaction wall.
    const path = composeTurnCompactionPath({ streamFn: refusedStreamFn });
    path.contextWire.seed({
      sessionId: SESSION,
      messages: [userMessage('fixture seed history', 1)],
      model: {
        provider: FIXTURE_MODEL.provider,
        modelId: FIXTURE_MODEL.id,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        maxOutputTokens: MODEL_MAX_TOKENS,
      },
    });
    path.contextWire.observeCommit({
      sessionId: SESSION,
      reason: 'messageDelta',
      messages: [userMessage(`oversized-tail-${'x'.repeat(560_000)}`, 2)],
    });
    await path.contextWire.whenCompactionIdle(SESSION);
    expect(path.compactCommits).toHaveLength(0);

    const decision = await path.runBeforeLlmCompactionHook([
      userMessage('oversized-tail', 2),
    ]);

    expect(decision?.type).toBe('abort');
    expect(decision?.reason).toContain('Context compaction wall');
    expect(path.compactCommits.map((commit) => commit.method)).toEqual([
      'deterministic_fallback',
    ]);
  });

  it('after a refused summary fails the barrier open, the overflow recovery cuts through the deterministic summary and the turn goes on', { timeout: 60_000 }, async () => {
    // The sequence of 2026-11-28: an outage first (the barrier fails open on
    // a transient answer), then the provider refuses the summary the barrier
    // itself asked for; the main request overflows; the recovery compacts
    // once and retries once.
    const answers: Array<typeof fixtureStreamFn> = [outageStreamFn, refusedStreamFn];
    const unexpected = async () => {
      throw new Error('the provider must not be asked for a summary again');
    };
    let providerCalls = 0;
    const streamFn = (async (...args: Parameters<typeof fixtureStreamFn>) => {
      providerCalls += 1;
      const next = answers.shift() ?? unexpected;
      return next(...args);
    }) as unknown as typeof fixtureStreamFn;
    const path = composeTurnCompactionPath({ streamFn });
    const tailTimestamp = turnAtTheBlockingLine(path);
    // The crossing commit's notification: the outage. The barrier then asks
    // itself, is refused, and fails open: the request proceeds on the window
    // that cannot fit.
    await path.contextWire.whenCompactionIdle(SESSION);
    const decision = await path.runBeforeLlmCompactionHook([
      userMessage('tail', tailTimestamp),
    ]);
    expect(decision?.type, 'the refused barrier fails open').toBe('continue');
    expect(path.compactCommits).toHaveLength(0);
    expect(providerCalls).toBe(2);

    // The request overflows; its failed response is committed, as the runner
    // commits it, and the recovery compacts once and retries once
    // (production-composition.ts: createLlmContextOverflowRecovery over the
    // session's barrier and the wire reseed).
    path.contextWire.observeCommit({
      sessionId: SESSION,
      reason: 'messageDelta',
      messages: [
        {
          role: 'assistant',
          content: [],
          api: FIXTURE_MODEL.api,
          provider: FIXTURE_MODEL.provider,
          model: FIXTURE_MODEL.id,
          stopReason: 'error',
          errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"invalid params, context window exceeds limit (2013)"}}',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          timestamp: tailTimestamp + 1,
        } as unknown as CanonicalHistoryMessage,
      ],
    });
    let continuations = 0;
    const recovery = createLlmContextOverflowRecovery({
      sessionId: SESSION,
      barrier: () => path.contextWire.compactionBarrier(SESSION),
      reseed: (messages) => path.contextWire.reseed(SESSION, messages),
    });
    await recovery.recover(async () => {
      continuations += 1;
    }, {
      error: new Error(
        '400 {"type":"error","error":{"type":"invalid_request_error","message":"invalid params, context window exceeds limit (2013)"}}',
      ),
    });

    expect(continuations, 'exactly one retried request').toBe(1);
    expect(path.compactCommits.map((commit) => commit.method)).toEqual([
      'deterministic_fallback',
    ]);
    // The outage and the refusal: the provider was not asked a third time.
    expect(providerCalls).toBe(2);
    // The retried request compiles a window that starts with the summary and
    // sits below the blocking line.
    const records = path.contextWire.projection(SESSION)?.project()?.records ?? [];
    expect(records.length).toBeGreaterThan(0);
    expect(path.contextWire.windowBytes(SESSION) ?? 0).toBeLessThan(
      MAX_BYTES * path.blockingBudgetRatio(),
    );
  });

  it('a blocking crossing mid-turn must cut the window BEFORE the next project() (fact 1: falls until the В1 hook lands)', { timeout: 60_000 }, async () => {
    const path = composeTurnCompactionPath();

    // Turn seed (executor.ts:628): pre-turn history + the resolved model.
    path.contextWire.seed({
      sessionId: SESSION,
      messages: [userMessage('fixture seed history', 1)],
      model: {
        provider: FIXTURE_MODEL.provider,
        modelId: FIXTURE_MODEL.id,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        maxOutputTokens: MODEL_MAX_TOKENS,
      },
    });
    // The seed resolved the unified seam: the byte-axis blocking line is the
    // W05 trigger ratio over the test-scale wire budget.
    const blockingBytes = MAX_BYTES * path.blockingBudgetRatio();
    expect(blockingBytes, 'the seed must resolve the unified compaction budgets').toBeGreaterThan(0);

    const feed = (text: string, timestamp: number): void => {
      path.contextWire.observeCommit({
        sessionId: SESSION,
        reason: 'messageDelta',
        messages: [userMessage(text, timestamp)],
      });
    };

    // Phase 1: the long first stretch of the turn — under the background line.
    for (let turn = 1; turn <= PHASE1_MESSAGES; turn += 1) {
      feed(`chunk-${turn}-${'x'.repeat(PHASE1_CHARS)}`, turn + 1);
    }
    const backgroundBytes = MAX_BYTES * resolveCompactionBackgroundThresholdRatio();
    const beforeCrossing = path.contextWire.windowBytes(SESSION) ?? 0;
    expect(
      beforeCrossing,
      `phase 1 must stay under the background line (got ${beforeCrossing}, background ${backgroundBytes})`,
    ).toBeLessThan(backgroundBytes);

    // Phase 2: ONE delta that crosses the BLOCKING line in a single commit —
    // the blocking пересечение посреди хода.
    feed(`tail-${'x'.repeat(PHASE2_CHARS)}`, PHASE1_MESSAGES + 2);
    const atCrossing = path.contextWire.windowBytes(SESSION) ?? 0;
    expect(
      atCrossing,
      `phase 2 must cross the blocking line (got ${atCrossing}, blocking ${blockingBytes})`,
    ).toBeGreaterThanOrEqual(blockingBytes);

    // The full current before-LLM compaction chain — its В1 admission point
    // (the wire compaction barrier: blocking level → runBlocking → the
    // `replaceMessages` decision) runs inside the hook; the trailing
    // `whenCompactionIdle` here is only a diagnostics drain. Then the runner
    // feed of the hook's replaceMessages decision.
    const requestView = [...(path.contextWire.projection(SESSION)?.project()?.records ?? [])];
    expect(requestView.length, 'the request view must be live before the barrier').toBeGreaterThan(0);
    const decision = await path.runBeforeLlmCompactionHook([userMessage('tail', PHASE1_MESSAGES + 2)]);
    expect(
      decision?.type,
      'the blocking barrier must return the checkpoint replacement as replaceMessages',
    ).toBe('replaceMessages');
    await path.contextWire.whenCompactionIdle(SESSION);

    // Precondition: the unified compaction REALLY published its checkpoint
    // through the canonical `compact` seam mid-turn.
    expect(
      path.compactCommits.length,
      'the crossing must have produced a committed compaction checkpoint',
    ).toBeGreaterThanOrEqual(1);
    const commit = path.compactCommits.at(-1)!;
    expect(commit.reason).toBe('replaceMessages');
    expect(commit.method).toBe('llm_checkpoint');
    expect(commit.messages.length).toBeGreaterThanOrEqual(2);
    expect((commit.messages[0] as { role?: string }).role).toBe('compactionSummary');

    // THE В1 VERDICT (fact 1): the next request's project() must compile the
    // CUT window — below the blocking threshold. On the current code the
    // checkpoint never reaches this turn's wire pipeline, so the window is
    // still the uncut one and this assert FAILS.
    const windowBytesAfter = path.contextWire.windowBytes(SESSION) ?? 0;
    expect(
      windowBytesAfter,
      `fact 1 CONFIRMED only if this fails: the committed checkpoint must reach the current turn's wire projection (windowBytes ${windowBytesAfter} >= blocking ${blockingBytes})`,
    ).toBeLessThan(blockingBytes);

    const prepared = path.contextWire.projection(SESSION)?.project();
    expect(prepared).toBeDefined();
    // The projection port serves records + totalBytes (context-wire.ts:1027);
    // the manifest-side windowBytes above is the trigger axis truth.
    expect(prepared!.totalBytes).toBeLessThan(blockingBytes);
  });

  it('a BACKGROUND crossing never blocks the request (fire-and-forget; the checkpoint lands harmlessly later)', { timeout: 60_000 }, async () => {
    // A 250мс summarizer delay makes the non-blocking proof deterministic:
    // the hook must return BEFORE the background job's summarizer resolves.
    const SUMMARIZER_DELAY_MS = 250;
    const delayedStreamFn = (async () => {
      await new Promise((resolve) => setTimeout(resolve, SUMMARIZER_DELAY_MS));
      return fixtureStreamFn();
    }) as unknown as typeof fixtureStreamFn;
    const path = composeTurnCompactionPath({ streamFn: delayedStreamFn });
    path.contextWire.seed({
      sessionId: SESSION,
      messages: [userMessage('fixture seed history', 1)],
      model: {
        provider: FIXTURE_MODEL.provider,
        modelId: FIXTURE_MODEL.id,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        maxOutputTokens: MODEL_MAX_TOKENS,
      },
    });

    // Cross only the configured background line, staying below blocking.
    const backgroundBytes =
      MAX_BYTES * resolveCompactionBackgroundThresholdRatio(undefined, CONTEXT_WINDOW_TOKENS);
    const blockingBytes = MAX_BYTES * path.blockingBudgetRatio();
    const feeds = Math.floor(backgroundBytes / (PHASE1_CHARS + 64)) + 4; // a few past the line
    for (let turn = 1; turn <= feeds; turn += 1) {
      path.contextWire.observeCommit({
        sessionId: SESSION,
        reason: 'messageDelta',
        messages: [userMessage(`bg-chunk-${turn}-${'x'.repeat(PHASE1_CHARS)}`, turn + 1)],
      });
      const bytes = path.contextWire.windowBytes(SESSION) ?? 0;
      expect(bytes, `feed ${turn} must stay under the blocking line`).toBeLessThan(blockingBytes);
    }
    const atCrossing = path.contextWire.windowBytes(SESSION) ?? 0;
    expect(atCrossing).toBeGreaterThanOrEqual(backgroundBytes);
    expect(atCrossing).toBeLessThan(blockingBytes);

    // The hook must NOT wait for the background job it finds in flight: it
    // returns the ordinary continue decision while the job is still running.
    const startedAtMs = Date.now();
    const decision = await path.runBeforeLlmCompactionHook([userMessage('bg-tail', feeds + 2)]);
    const elapsedMs = Date.now() - startedAtMs;
    expect(decision?.type, 'a background crossing must not produce a replacement').not.toBe(
      'replaceMessages',
    );
    expect(
      elapsedMs,
      `the hook must return before the background summarizer resolves (took ${elapsedMs}мс, delay ${SUMMARIZER_DELAY_MS}мс)`,
    ).toBeLessThan(SUMMARIZER_DELAY_MS);
    // The hook resolved BEFORE the background job's checkpoint committed.
    expect(path.compactCommits.length).toBe(0);

    // The background job was running fire-and-forget: it settles on its own,
    // and its checkpoint is the harmless background write it always was.
    await path.contextWire.whenCompactionIdle(SESSION);
    expect(path.compactCommits.length).toBeGreaterThanOrEqual(1);
    const commit = path.compactCommits.at(-1)!;
    expect(commit.reason).toBe('replaceMessages');
    expect(commit.method).toBe('llm_checkpoint');
  });

  it('Esc during a blocking compaction returns control within the 2-с user-stop budget', { timeout: 60_000 }, async () => {
    // A summary provider call that hangs until its request signal aborts —
    // the exec streamFn has no idle timeout, so the turn signal is what must
    // stop it (the В1 setSummarySignal wiring).
    let seenRequestSignal: AbortSignal | undefined;
    const hangingStreamFn = (async (_model: unknown, _context: unknown, streamOptions: { signal?: AbortSignal }) => {
      seenRequestSignal = streamOptions?.signal;
      return {
        result: () =>
          new Promise<never>((_resolve, reject) => {
            const signal = streamOptions?.signal;
            if (signal === undefined) return; // would hang forever — the assert below catches it
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      };
    }) as unknown as typeof fixtureStreamFn;

    const path = composeTurnCompactionPath({ streamFn: hangingStreamFn });
    path.contextWire.seed({
      sessionId: SESSION,
      messages: [userMessage('fixture seed history', 1)],
      model: {
        provider: FIXTURE_MODEL.provider,
        modelId: FIXTURE_MODEL.id,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        maxOutputTokens: MODEL_MAX_TOKENS,
      },
    });
    for (let turn = 1; turn <= PHASE1_MESSAGES; turn += 1) {
      path.contextWire.observeCommit({
        sessionId: SESSION,
        reason: 'messageDelta',
        messages: [userMessage(`chunk-${turn}-${'x'.repeat(PHASE1_CHARS)}`, turn + 1)],
      });
    }
    path.contextWire.observeCommit({
      sessionId: SESSION,
      reason: 'messageDelta',
      messages: [userMessage(`tail-${'x'.repeat(PHASE2_CHARS)}`, PHASE1_MESSAGES + 2)],
    });
    expect(path.contextWire.windowBytes(SESSION) ?? 0).toBeGreaterThanOrEqual(
      MAX_BYTES * path.blockingBudgetRatio(),
    );

    // Esc fires 100 мс into the blocking wait — far inside the 2-с budget.
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const startedAtMs = Date.now();
    const decision = await path.runBeforeLlmCompactionHook(
      [userMessage('tail', PHASE1_MESSAGES + 2)],
      controller.signal,
    );
    const elapsedMs = Date.now() - startedAtMs;
    expect(
      elapsedMs,
      `the aborted wait must fit the user-stop budget (took ${elapsedMs}мс)`,
    ).toBeLessThan(2_000);
    // The barrier's skip decision returns control; the turn unwinds.
    expect(decision?.type).toBe('skip');
    expect(decision).toMatchObject({ reason: 'context_compaction_barrier_aborted' });
    // The turn's signal rode the summary request (the hang is stoppable).
    expect(seenRequestSignal, 'the summary request must carry the turn signal').toBeDefined();
    expect(seenRequestSignal!.aborted).toBe(true);
    // Nothing was published: an aborted summary never becomes a checkpoint.
    expect(path.compactCommits.length).toBe(0);
  });

  it('Esc on a regular turn joining an already-dispatched background request_fork aborts the in-flight provider signal', { timeout: 60_000 }, async () => {
    const path = await composeWindowFittingPath({ holdSummaries: true, abortableSummaries: true });
    try {
      path.seed([userMessage('ping', 1), measuredAnswer('pong', 7, 1)]);
      path.feed([userMessage('x'.repeat(LONG_MESSAGE_CHARS), 2)]);
      const second = await path.request({ turn: 'C2', phase: 'initial' });
      path.feed([second]);
      await path.gate.requested;
      const inFlight = path.sent.filter((call) => call.kind === 'summary');
      expect(inFlight).toHaveLength(1);
      const forkSignal = inFlight[0]!.signal;
      expect(forkSignal).toBeDefined();
      expect(forkSignal!.aborted).toBe(false);

      const controller = new AbortController();
      const waiting = path.contextWire
        .compactionBarrier(FIT_SESSION)!
        .runBlocking(controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 0));

      controller.abort(new DOMException('Esc pressed', 'AbortError'));
      await expect(waiting).resolves.toBeNull();
      expect(forkSignal!.aborted, 'regular turn Esc must abort the joined in-flight summary').toBe(true);
      expect(forkSignal!.reason?.name).toBe('AbortError');

      path.gate.release();
      await path.contextWire.whenCompactionIdle(FIT_SESSION).catch(() => undefined);
      expect(path.compactCommits).toHaveLength(0);
    } finally {
      path.gate.release();
      await path.contextWire.whenCompactionIdle(FIT_SESSION).catch(() => undefined);
      await path.dispose?.();
      rmSync(path.root, { recursive: true, force: true });
    }
  });

  it('a summarizer refusal keeps the request going on the current window (the turn does not fail)', { timeout: 60_000 }, async () => {
    // The provider answers with an error stop — `getSummarizationFailure`
    // rejects it, no checkpoint is published, and the barrier fails OPEN.
    const failingStreamFn = async () => ({
      result: async () => ({
        content: [],
        stopReason: 'error',
        errorMessage: 'fixture summarizer outage',
        usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
        api: FIXTURE_MODEL.api,
        provider: FIXTURE_MODEL.provider,
        model: FIXTURE_MODEL.id,
        timestamp: 1,
      }),
    }) as unknown as typeof fixtureStreamFn;

    const path = composeTurnCompactionPath({ streamFn: failingStreamFn });
    path.contextWire.seed({
      sessionId: SESSION,
      messages: [userMessage('fixture seed history', 1)],
      model: {
        provider: FIXTURE_MODEL.provider,
        modelId: FIXTURE_MODEL.id,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        maxOutputTokens: MODEL_MAX_TOKENS,
      },
    });
    for (let turn = 1; turn <= PHASE1_MESSAGES; turn += 1) {
      path.contextWire.observeCommit({
        sessionId: SESSION,
        reason: 'messageDelta',
        messages: [userMessage(`chunk-${turn}-${'x'.repeat(PHASE1_CHARS)}`, turn + 1)],
      });
    }
    path.contextWire.observeCommit({
      sessionId: SESSION,
      reason: 'messageDelta',
      messages: [userMessage(`tail-${'x'.repeat(PHASE2_CHARS)}`, PHASE1_MESSAGES + 2)],
    });
    expect(path.contextWire.windowBytes(SESSION) ?? 0).toBeGreaterThanOrEqual(
      MAX_BYTES * path.blockingBudgetRatio(),
    );

    // The hook must not throw and must not replace: the request proceeds on
    // the current (still-fitting) window; the turn survives.
    const decision = await path.runBeforeLlmCompactionHook([
      userMessage('tail', PHASE1_MESSAGES + 2),
    ]);
    expect(decision?.type, 'the refusal must fail open to the ordinary request').toBe('continue');
    expect(path.compactCommits.length, 'a rejected summary publishes nothing').toBe(0);
    // The projection is still live for the request that goes out.
    const prepared = path.contextWire.projection(SESSION)?.project();
    expect(prepared).toBeDefined();
    expect(prepared!.records.length).toBeGreaterThan(0);
  });

  it('owner input appended while the summarizer runs survives the commit (the steering race, incident 2026-11-07)', { timeout: 60_000 }, async () => {
    // The owner's live shape: the byte axis crossed, the summarizer runs
    // 20-30s, the owner steers mid-job — the commit-time baseline must keep
    // the steer in the retained tail instead of dropping it (or, before the
    // fix, failing the one-summary validation forever).
    const STEER_DELAY_MS = 120;
    const delayedStreamFn = (async () => {
      await new Promise((resolve) => setTimeout(resolve, STEER_DELAY_MS));
      return fixtureStreamFn();
    }) as unknown as typeof fixtureStreamFn;
    const path = composeTurnCompactionPath({ streamFn: delayedStreamFn });
    path.contextWire.seed({
      sessionId: SESSION,
      messages: [userMessage('fixture seed history', 1)],
      model: {
        provider: FIXTURE_MODEL.provider,
        modelId: FIXTURE_MODEL.id,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        maxOutputTokens: MODEL_MAX_TOKENS,
      },
    });
    const backgroundBytes = MAX_BYTES * resolveCompactionBackgroundThresholdRatio();
    const feeds = Math.floor(backgroundBytes / (PHASE1_CHARS + 64)) + 4;
    for (let turn = 1; turn <= feeds; turn += 1) {
      path.contextWire.observeCommit({
        sessionId: SESSION,
        reason: 'messageDelta',
        messages: [userMessage(`chunk-${turn}-${'x'.repeat(PHASE1_CHARS)}`, turn + 1)],
      });
    }

    // The job starts (background); the owner steers WHILE the summarizer runs.
    const steer = userMessage('steer: change of plans mid-job', feeds + 10);
    setTimeout(() => {
      path.contextWire.observeCommit({
        sessionId: SESSION,
        reason: 'messageDelta',
        messages: [steer],
      });
    }, STEER_DELAY_MS / 2);

    await path.contextWire.whenCompactionIdle(SESSION);
    expect(path.compactCommits.length, 'the crossing must still commit a checkpoint').toBeGreaterThanOrEqual(1);
    const commit = path.compactCommits.at(-1)!;
    expect(commit.method).toBe('llm_checkpoint');
    expect((commit.messages[0] as { role?: string }).role).toBe('compactionSummary');
    // THE FIX: the steer is IN the committed replacement's retained tail, with
    // its source lineage — nothing appended mid-job was dropped.
    const committedMessages = commit.messages as readonly { role?: string; content?: unknown }[];
    const steerInTail = committedMessages.some(
      (message) =>
        message.role === 'user' &&
        JSON.stringify(message.content ?? '').includes('change of plans mid-job'),
    );
    expect(steerInTail, 'the mid-job owner input must survive in the kept tail').toBe(true);
    const sourceIndexes = (commit as { replacementSourceIndexes?: readonly number[] })
      .replacementSourceIndexes;
    expect(Array.isArray(sourceIndexes), 'the kept tail carries its source lineage').toBe(true);
    expect(sourceIndexes!.length).toBe(commit.messages.length - 1);
  });
});

// ── The blocking barrier against a window that cannot fit ────────────────────
//
// Live on 2026-11-29 (default model: window 512 000, 128 000 output tokens per
// main request, background line 256 000, blocking line 384 000). A session
// above the background line — a 1.2 MB message the provider measured at
// 285 844 tokens — and then a 500 KB message that crosses the blocking line.
// Five runs of seven failed. The barrier at phase `initial` joined the
// background-level job and took its checkpoint, which keeps the 1.2 MB message
// (a cut drops what lies before the message that crosses `keepRecentTokens`),
// logged it as "committed the blocking checkpoint" and released the request.
// The new prompt was in no measurement of that cut: the next projection read
// 425 235 tokens, the provider ended the request with `length`, and the three
// retries went out on the same window after the blocking checkpoint had
// committed.
//
// The composition is the production shape of
// `unified-compaction-durable-ready.e2e.test.ts` — the durable ready store and
// the request fork composed, the wire guard at its default so that the byte
// axis stays quiet and the token axis alone decides — with this file's
// production before-LLM hook in front of the request. The provider is a
// fixture that accepts every request and measures one token per four
// characters of what it is sent. When that input plus the output tokens the
// request asks for exceed the window, it answers a `length` stop with one
// output token and no text. It records what it was sent.

const FIT_SESSION = 'session-unified-barrier-fit';
const FIT_TURN_ID = 'turn-unified-barrier-fit';
/** The default model's window; fixture main requests leave room below blocking without dynamic clamping. */
const FIT_WINDOW_TOKENS = 512_000;
const FIT_MAIN_MAX_TOKENS = 48_000;
/** Adaptive 512K blocking line (85%, 435.2K); background sits 40K earlier (~77.19%, ~395.2K). */
const FIT_BLOCKING_TOKENS = Math.floor(
  FIT_WINDOW_TOKENS * resolveDefaultCompactionThresholds(FIT_WINDOW_TOKENS).blockingThresholdRatio,
);
/** Turn C2's message (400K tokens, inside 395.2K..435.2K background band); turn C3's pushes past blocking. */
const LONG_MESSAGE_CHARS = 1_600_000;
const NEW_MESSAGE_CHARS = 300_000;
/** The provider's measurement of the answer to the 1.60 MB message. */
const MEASURED_LONG_TURN = 400_009;
const FIT_SUMMARY_TEXT = 'SUMMARY OF THE EARLIER CONVERSATION';
const FIT_SYSTEM_PROMPT = 'fixture system prompt';
/** The M2.7 shape of round 3: a 200 000 window and two 440 KB turns. */
const NARROW_WINDOW_TOKENS = 200_000;
const NARROW_MAIN_MAX_TOKENS = 4096;
const NARROW_BLOCKING_TOKENS = Math.floor(
  NARROW_WINDOW_TOKENS * resolveDefaultCompactionThresholds(NARROW_WINDOW_TOKENS).blockingThresholdRatio,
);
const HALF_MB_CHARS = 440_000;
/** The in-flight shape: a large early exchange (330K) + recent (75K) = 405K (background), then steer (75K) -> blocking. */
const EARLY_MESSAGE_CHARS = 1_320_000;
const RECENT_MESSAGE_CHARS = 300_000;
const SMALL_MESSAGE_CHARS = 10_000;
const STEER_MESSAGE_CHARS = 300_000;
/** The provider's measurement of the answer to the recent message. */
const MEASURED_RECENT_TURN = 405_008;

const FIT_MODEL: Model<Api> = {
  id: 'fixture-model',
  name: 'Fixture model',
  api: 'anthropic-messages',
  provider: 'fixture',
  baseUrl: 'http://fixture.invalid',
  reasoning: false,
  input: ['text'],
  contextWindow: FIT_WINDOW_TOKENS,
  maxTokens: FIT_MAIN_MAX_TOKENS,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/** The Session's own model (`prepareCompaction` resolves it: no per-turn override). */
const SESSION_MODEL: Model<Api> = { ...FIT_MODEL, id: 'session-model' };
/** The model a `--model` turn named: the turn and its background summary run on it. */
const TURN_MODEL: TurnWireModel = {
  provider: FIT_MODEL.provider,
  modelId: 'turn-model',
  contextWindowTokens: FIT_WINDOW_TOKENS,
  maxOutputTokens: FIT_MAIN_MAX_TOKENS,
};

/** One request as the fixture provider received it. */
interface SentRequest {
  readonly kind: 'main' | 'summary';
  /** The turn whose request path was running. */
  readonly turn: string;
  /** The fixture's measurement: one token per four characters of the request's text. */
  readonly inputTokens: number;
  /** Output tokens the request asked for. */
  readonly maxTokens: number;
  /** Roles of every message of the request, in order. */
  readonly roles: readonly string[];
  /** Characters of every user message, in order. */
  readonly userMessageChars: readonly number[];
  readonly stopReason: string;
  /** The session's unified measure when the request went out. */
  readonly windowTokens: number;
  /** Checkpoints committed through the canonical `compact` seam when the request went out. */
  readonly checkpoints: number;
  /** The abort signal the request carried, if any. */
  readonly signal: AbortSignal | undefined;
  /** The model the request went to. */
  readonly model: string;
}

/** Holds the fixture's answers of one kind until released: a request in flight. */
interface RequestGate {
  /** Resolves when the first request of that kind has reached the provider. */
  readonly requested: Promise<void>;
  /** Records a request and resolves when the gate releases its answers. */
  arrive(): Promise<void>;
  release(): void;
}

function createRequestGate(held: boolean): RequestGate {
  let release!: () => void;
  let signalArrival!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    signalArrival = resolve;
  });
  if (!held) release();
  return {
    requested,
    release,
    arrive: () => {
      signalArrival();
      return released;
    },
  };
}

/** Text of a message's content, whatever shape the adapter normalized it to. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.reduce<string>((text, block: unknown) => {
    if (!block || typeof block !== 'object' || Reflect.get(block, 'type') !== 'text') return text;
    const part = Reflect.get(block, 'text');
    return text + (typeof part === 'string' ? part : '');
  }, '');
}

/** Rejects with the signal's reason when it aborts; never settles without a signal. */
function rejectOnAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal === undefined) return;
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** An answer the provider measured: its usage anchors the trigger once committed. */
function measuredAnswer(text: string, inputTokens: number, timestamp: number): AgentMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: FIT_MODEL.api,
    provider: FIT_MODEL.provider,
    model: FIT_MODEL.id,
    stopReason: 'stop',
    timestamp,
    usage: {
      input: inputTokens,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: inputTokens + 1,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  } as unknown as AgentMessage;
}

/** The result of the tool call a fixture answer makes. */
function toolResult(timestamp: number): CanonicalHistoryMessage {
  return {
    role: 'toolResult',
    toolCallId: 'fit-call',
    toolName: 'lookup',
    content: [{ type: 'text', text: 'found' }],
    isError: false,
    timestamp,
  } as unknown as CanonicalHistoryMessage;
}

/** A response the provider refused for the size of its window, as the runner commits it. */
function overflowedAnswer(timestamp: number): CanonicalHistoryMessage {
  return {
    role: 'assistant',
    content: [],
    api: FIT_MODEL.api,
    provider: FIT_MODEL.provider,
    model: FIT_MODEL.id,
    stopReason: 'error',
    errorMessage: OVERFLOW_ERROR.message,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    timestamp,
  } as unknown as CanonicalHistoryMessage;
}

const OVERFLOW_ERROR = new Error(
  '400 {"type":"error","error":{"type":"invalid_request_error","message":"invalid params, context window exceeds limit (2013)"}}',
);

type BoundProjection = ReturnType<ReturnType<typeof createProductUnifiedCompaction>['bindRequestFork']>;

/**
 * A real durable canonical-history provider over a temporary data directory,
 * as the daemon composes it (durable-canonical-history-provider.test.ts
 * builds its fixture the same way). Its writer validates a compaction plan
 * against the event log's segments; the in-memory seam of the harness does
 * not.
 */
async function openDurableHistory(sessionId: string): Promise<{
  readonly provider: ReturnType<typeof createDurableSessionSystemCanonicalHistoryProvider>;
  readonly dispose: () => Promise<void>;
}> {
  const root = mkdtempSync(join(tmpdir(), 'ncode-barrier-fit-history-'));
  const storage = await createDurableHistoryStorage({ dataDir: root, ownsSystemRoot: true });
  if (!storage.system) throw new Error('the durable history storage opened without its system log');
  const pathsFor = (id: string): SessionHistoryPaths => ({
    sessionDir: join(root, 'sessions', id),
    manifest: join(root, 'sessions', id, 'manifest.json'),
    messages: join(root, 'sessions', id, 'messages.jsonl'),
    snapshots: join(root, 'sessions', id, 'snapshots'),
    reports: join(root, 'sessions', id, 'reports'),
  });
  const session = (id: string) =>
    ({
      sessionId: id,
      createdAtMs: 0,
      historyRelativeDir: `sessions/${id}`,
      workspaceDir: join(root, 'workspaces', id),
      agentName: 'root',
    }) as unknown as SessionRecord;
  const locations: SessionHistoryLocationResolver = {
    resolve: async (record) => pathsFor(record.sessionId),
    allocate: async (record) => pathsFor(record.sessionId),
    ensure: async (record) => pathsFor(record.sessionId),
    inspect: async (record) => pathsFor(record.sessionId),
    inspectSession: async (id) => ({ session: session(id), paths: pathsFor(id) }),
    resolveSession: async (id) => ({ session: session(id), paths: pathsFor(id) }),
  };
  return {
    provider: createDurableSessionSystemCanonicalHistoryProvider({
      storage,
      dataDir: root,
      sessions: { get: async (id: string) => session(id) },
      locations,
    }),
    dispose: async () => {
      await storage.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

interface WindowFittingPath {
  /** The session's feed; replaced by `restartWire()`. */
  readonly contextWire: TurnContextWire;
  readonly operations: ContextOperationStore;
  /** The canonical history the commit seam reads and replaces. */
  readonly canonical: { messages: unknown[] };
  readonly compactCommits: CompactionCommit[];
  /** Every request the fixture provider received, in order. */
  readonly sent: SentRequest[];
  /** The gate of the summary requests. */
  readonly gate: RequestGate;
  /** The gate of the main requests. */
  readonly mainGate: RequestGate;
  /** The before-LLM hook's last decision. */
  lastDecision: PiBeforeLlmCallHookDecision | undefined;
  /**
   * Resolves when a job has read the log and asked the provider for a summary
   * (the production `preparing` progress): everything committed before that
   * moment is in the job's snapshot, everything after it is not.
   */
  readonly preparing: Promise<void>;
  /** The fixture store's directory, removed after the test. */
  readonly root: string;
  /** The messages the durable canonical-history store holds; absent without the durable seam. */
  readonly durableHistory?: () => Promise<readonly unknown[]>;
  /** Releases the durable store, when one was composed. */
  readonly dispose?: () => Promise<void>;
  /** A turn's seed (executor.ts:711): the pre-turn history and the resolved model. A second argument is the model a `--model` turn named. */
  seed(messages: readonly CanonicalHistoryMessage[], turnModel?: TurnWireModel): void;
  /**
   * A daemon restart between turns, as far as the compaction path sees it:
   * the session's wire state is gone, while the durable ready store and the
   * canonical history remain. Returns the fresh feed.
   */
  restartWire(): TurnContextWire;
  /** production-composition.ts `prepareManualWireCompaction`: the route of a Session without wire state. */
  routeManualCompaction(sessionId: string, turnId: string): Promise<WireCompactionBarrier | undefined>;
  /** A committed delta of the turn, as the runner's history hook feeds it. */
  feed(messages: readonly CanonicalHistoryMessage[]): void;
  /**
   * One request of the turn the way the runner makes it: the production
   * before-LLM hook (a `replaceMessages` decision is applied through the same
   * commit feed the runner's history hook uses), then the provider request over
   * the wire projection. Resolves the provider's answer.
   */
  request(input: { readonly turn: string; readonly phase: 'initial' | 'iteration' }): Promise<AgentMessage>;
}

/**
 * The production assembly: the product binding over the durable ready store
 * and the request fork, the context wire at the default guard, the feed glue
 * (production-composition.ts `feedUnifiedCompactionLog`), and the production
 * before-LLM hook over the session's barrier. The canonical-history seam is an
 * in-memory mirror; with `durable` it is also a real durable provider, whose
 * writer validates every compaction plan.
 */
async function composeWindowFittingPath(
  options: {
    readonly holdSummaries?: boolean;
    /** Holds the main requests at the provider until `mainGate.release()`. */
    readonly holdMain?: boolean;
    /** The fixture's main answers make a tool call instead of ending the turn. */
    readonly toolCallAnswers?: boolean;
    /** The model's window; defaults to the default model's 512 000. */
    readonly windowTokens?: number;
    /** Output tokens a main request asks for; defaults to 128 000. */
    readonly mainMaxTokens?: number;
    /** Backs the canonical-history seam with a real durable provider. */
    readonly durable?: boolean;
    /** A held summary request is abandoned when the signal it carries fires. */
    readonly abortableSummaries?: boolean;
  } = {},
): Promise<WindowFittingPath> {
  const root = mkdtempSync(join(tmpdir(), 'ncode-barrier-fit-'));
  const operations = new ContextOperationStore(join(root, 'context-operations'));
  const durable = options.durable === true ? await openDurableHistory(FIT_SESSION) : undefined;
  const windowTokens = options.windowTokens ?? FIT_WINDOW_TOKENS;
  const mainMaxTokens = options.mainMaxTokens ?? FIT_MAIN_MAX_TOKENS;
  const model: Model<Api> = { ...FIT_MODEL, contextWindow: windowTokens, maxTokens: mainMaxTokens };
  /** The model the latest turn's seed named: the summarizer identity of the seam. */
  let seedModel: TurnWireModel = {
    provider: SESSION_MODEL.provider,
    modelId: SESSION_MODEL.id,
    contextWindowTokens: windowTokens,
    maxOutputTokens: mainMaxTokens,
  };
  const canonical: { messages: unknown[] } = { messages: [] };
  const compactCommits: CompactionCommit[] = [];
  const sent: SentRequest[] = [];
  const gate = createRequestGate(options.holdSummaries === true);
  const mainGate = createRequestGate(options.holdMain === true);
  const current = { turn: '' };
  let signalPreparing!: () => void;
  const preparing = new Promise<void>((resolve) => {
    signalPreparing = resolve;
  });
  // Canonical writes the durable store must see before its next read. The
  // mirror records them synchronously (it is the runner's transcript); the
  // store receives them lazily, before the binding reads or compacts — the
  // order of production, where the runner's history hook feeds the wire
  // first and the store second.
  const pending: Array<() => Promise<void>> = [];
  let operationsSeen = 0;
  let seeded = false;
  const operation = (kind: 'append' | 'replace', id: string) => ({
    id: `${kind}-${String(++operationsSeen)}-${id}`,
    kind,
  });
  const flush = async (): Promise<void> => {
    while (pending.length > 0) await pending.shift()!();
  };
  let contextWire: TurnContextWire;
  let bound: BoundProjection | undefined;
  const provider = (async (
    model: Model<Api>,
    context: Context,
    streamOptions?: {
      readonly maxTokens?: number;
      readonly signal?: AbortSignal;
      readonly onPayload?: (payload: unknown, requestModel: Model<Api>) => Promise<unknown>;
    },
  ) => {
    await streamOptions?.onPayload?.(
      { model: model.id, max_tokens: streamOptions?.maxTokens, messages: structuredClone(context.messages) },
      model,
    );
    const last = context.messages[context.messages.length - 1];
    const summary = last?.role === 'user' && /summar/i.test(messageText(last.content));
    const inputTokens = Math.ceil(
      context.messages.reduce<number>((chars, message) => chars + messageText(message.content).length, 0) / 4,
    );
    const maxTokens = streamOptions?.maxTokens ?? 0;
    const overflow = inputTokens + maxTokens > windowTokens;
    const toolCall = !summary && options.toolCallAnswers === true && !overflow;
    const stopReason = overflow ? 'length' : toolCall ? 'toolUse' : 'stop';
    sent.push({
      kind: summary ? 'summary' : 'main',
      turn: current.turn,
      inputTokens,
      maxTokens,
      roles: context.messages.map((message) => message.role),
      userMessageChars: context.messages
        .filter((message) => message.role === 'user')
        .map((message) => messageText(message.content).length),
      stopReason,
      windowTokens: contextWire.contextMeasure(FIT_SESSION)?.tokens ?? 0,
      checkpoints: compactCommits.length,
      signal: streamOptions?.signal,
      model: model.id,
    });
    if (summary && options.abortableSummaries === true) {
      // A held summary request is abandoned when its signal fires, as the
      // provider transport abandons it.
      await Promise.race([gate.arrive(), rejectOnAbort(streamOptions?.signal)]);
    } else {
      await (summary ? gate : mainGate).arrive();
    }
    return {
      result: async () => ({
        role: 'assistant',
        ...(overflow
          ? { content: [] }
          : {
              content: [
                { type: 'text', text: summary ? FIT_SUMMARY_TEXT : 'pong' },
                ...(toolCall ? [{ type: 'toolCall', id: 'fit-call', name: 'lookup', arguments: {} }] : []),
              ],
            }),
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason,
        timestamp: 1,
        usage: {
          input: inputTokens,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: inputTokens + 1,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      }),
    };
  }) as unknown as StreamFn;
  const preparation = {
    buildAgentConfig: async () => ({}),
    // The summary request goes to the model the turn's seed named.
    resolveModel: async () => ({
      model: { ...model, provider: seedModel.provider, id: seedModel.modelId },
      streamFn: provider,
    }),
    // local-agent-preparation-service.ts `prepareCompaction`: the Session's
    // own model, with no per-turn override.
    prepareCompaction: async () => ({ llm: { model: SESSION_MODEL } }),
  } as unknown as ProductionAgentPreparation;
  const unifiedCompaction = createProductUnifiedCompaction({
    // The production shape (production-composition.ts): the durable ready
    // store and the request fork are composed.
    requestFork: true,
    operations,
    sessions: { get: async (id) => (id === FIT_SESSION ? fixtureSession(FIT_SESSION) : undefined) },
    agents: {
      getExecutionSnapshot: async () => ({ agentName: 'fixture', systemPrompt: FIT_SYSTEM_PROMPT }),
    } as AgentExecutionSource,
    preparation,
    canonicalHistory: {
      readActive: async () => {
        await flush();
        const messages = durable === undefined
          ? [...canonical.messages]
          : [...(await durable.provider.readActive(FIT_SESSION)).messages];
        return { messages, identityVector: [] };
      },
      compact: async (change) => {
        await flush();
        if (durable !== undefined) await durable.provider.compact(change as never);
        canonical.messages = [...change.messages];
        compactCommits.push(change);
        return change;
      },
    },
    onProgress: (_sessionId, stage) => {
      if (stage === 'preparing') signalPreparing();
    },
  });
  // production-composition.ts `feedUnifiedCompactionLog`: the feed over the
  // session's wire; a restart replaces the wire under the same feed.
  let wire = createTurnContextWire({ compactionFor: unifiedCompaction.compactionFor });
  contextWire = fedWire();
  function fedWire(): TurnContextWire {
    return {
      ...wire,
      seed: (input) => {
        canonical.messages = [...input.messages];
        unifiedCompaction.observeSeed(input);
        wire.seed(input);
      },
      observeCommit: (change: ContextWireCommitInput) => {
        canonical.messages =
          change.reason === 'replaceMessages'
            ? [...change.messages]
            : [...canonical.messages, ...change.messages];
        unifiedCompaction.observeCommit(change);
        wire.observeCommit(change);
      },
      // The В1 overflow recovery's reseed, through the same feed glue.
      reseed: (sessionId, messages) => {
        unifiedCompaction.observeReseed(sessionId, messages);
        wire.reseed(sessionId, messages);
      },
    };
  }
  const path: WindowFittingPath = {
    get contextWire() {
      return contextWire;
    },
    operations,
    canonical,
    compactCommits,
    sent,
    gate,
    mainGate,
    lastDecision: undefined,
    preparing,
    root,
    ...(durable === undefined
      ? {}
      : {
          durableHistory: async () => {
            await flush();
            return [...(await durable.provider.readActive(FIT_SESSION)).messages];
          },
          dispose: durable.dispose,
        }),
    seed: (messages, turnModel) => {
      // The first seed is the history the store starts from; a later seed
      // repeats what the store already holds.
      if (durable !== undefined && !seeded) {
        seeded = true;
        const history = [...messages];
        pending.push(() =>
          durable.provider.append({
            sessionId: FIT_SESSION,
            turnId: `${FIT_TURN_ID}:seed`,
            reason: 'messageDelta',
            messages: history,
            operation: operation('append', 'seed'),
          }),
        );
      }
      seedModel = turnModel ?? {
        provider: SESSION_MODEL.provider,
        modelId: SESSION_MODEL.id,
        contextWindowTokens: windowTokens,
        maxOutputTokens: mainMaxTokens,
      };
      path.contextWire.seed({
        sessionId: FIT_SESSION,
        messages,
        model: seedModel,
      });
      // Resolved after the seed, as the executor resolves the runner's port.
      bound ??= unifiedCompaction.bindRequestFork(FIT_SESSION, wire.projection(FIT_SESSION)!);
    },
    restartWire: () => {
      wire = createTurnContextWire({ compactionFor: unifiedCompaction.compactionFor });
      contextWire = fedWire();
      bound = undefined;
      return contextWire;
    },
    // production-composition.ts `prepareManualWireCompaction`: the manual
    // route of a Session without wire state (a daemon restart) seeds the
    // Session's wire from the durable history under the Session's model.
    routeManualCompaction: async (sessionId: string, turnId: string) => {
      const existing = path.contextWire.compactionBarrier(sessionId);
      if (existing) return existing;
      const history = { messages: [...canonical.messages] };
      const prepared = await preparation.prepareCompaction({
        session: fixtureSession(sessionId),
        agent: { agentName: 'fixture' },
        history,
        turnId,
      });
      const preparedModel = prepared.llm.model;
      path.seed(history.messages, {
        provider: preparedModel.provider,
        modelId: preparedModel.id,
        contextWindowTokens: preparedModel.contextWindow,
        maxOutputTokens: preparedModel.maxTokens,
      });
      return path.contextWire.compactionBarrier(sessionId);
    },
    feed: (messages) => {
      path.contextWire.observeCommit({ sessionId: FIT_SESSION, reason: 'messageDelta', messages });
      if (durable !== undefined) {
        const delta = [...messages];
        const change = operation('append', current.turn);
        pending.push(() =>
          durable.provider.append({
            sessionId: FIT_SESSION,
            turnId: FIT_TURN_ID,
            reason: 'messageDelta',
            messages: delta,
            operation: change,
          }),
        );
      }
      void bound!.commitResponses?.(messages);
    },
    request: async (input) => {
      current.turn = input.turn;
      // local-agent-host.ts:632 — the production hook, with no legacy
      // compactor (wire mode composes none) and the session's barrier.
      const hook = createAutomaticContextCompactionHook(
        {
          lifecycle: {
            completeCommittedHistory: async () => {},
            failCommittedHistory: async () => {},
          },
          wireCompactionBarrier: (sessionId) => path.contextWire.compactionBarrier(sessionId),
        } as AgentHostCompactionHookDependencies,
        {
          sessionId: FIT_SESSION,
          turnId: FIT_TURN_ID,
          turnSequence: 1,
        } as AgentEventContext,
        'lease-unified-barrier-fit',
        { attempts: new ContextCompactionAttemptFactory() },
      );
      const transcript = [...canonical.messages] as unknown as AgentMessage[];
      const decision = await hook({
        sessionId: FIT_SESSION,
        turnId: FIT_TURN_ID,
        phase: input.phase,
        messages: [...transcript],
        canonicalMessages: [...transcript],
        model,
        thinkingLevel: 'off',
        maxTokens: mainMaxTokens,
        signal: new AbortController().signal,
      });
      path.lastDecision = decision;
      if (decision?.type === 'replaceMessages') {
        path.contextWire.observeCommit({
          sessionId: FIT_SESSION,
          reason: 'replaceMessages',
          messages: decision.messages as unknown as readonly CanonicalHistoryMessage[],
        });
        if (durable !== undefined) {
          // The runner's delivery of the decision, as its history hook
          // commits it: the metadata names the checkpoint already committed.
          const delivery = {
            sessionId: FIT_SESSION,
            turnId: FIT_TURN_ID,
            reason: 'replaceMessages' as const,
            messages: [...decision.messages] as unknown as unknown[],
            operation: { id: `replace-${decision.metadata.replacementId}`, kind: 'replace' as const },
            metadata: decision.metadata as unknown as Record<string, unknown>,
          };
          pending.push(() => durable.provider.replace(delivery as never));
        }
      }
      // The runner's provider request: the wire projection's payload, hydrated
      // to messages behind the system prompt, through the stream wrapper that
      // captures the request's fork. The request runs on the model the turn's
      // seed named, and so does the summary that forks from it.
      const request = bound!.project();
      expect(request).toBeDefined();
      const mainModel: Model<Api> = { ...model, provider: seedModel.provider, id: seedModel.modelId };
      const context = normalizeContext({
        messages: [
          { role: 'system', content: FIT_SYSTEM_PROMPT, timestamp: 0 },
          ...contextWireMessages(request!, mainModel),
        ],
      });
      const hostStream = bound!.wrapProviderStreamFn(provider, { turnId: input.turn, kind: 'agent' });
      const summaryStream = bound!.wrapProviderStreamFn(provider, { turnId: input.turn, kind: 'compaction' });
      const stream = bound!.wrapStreamFn!(summaryStream, hostStream);
      return (await (await stream(mainModel, context, { maxTokens: mainMaxTokens })).result()) as never;
    },
  };
  return path;
}

function renderedSummaryLength(path: WindowFittingPath): number {
  const summary = path.compactCommits.at(-1)!.messages[0] as {
    summary: string;
    retainedUserMessages?: RetainedUserMessages;
  };
  return renderCompactionSummaryText(summary).length;
}

/**
 * The verdict on the first main request of a turn: it went out only after the
 * blocking cut, and it carries the cut window.
 */
function expectRequestOnTheCutWindow(
  path: WindowFittingPath,
  turn: string,
  expectedRoles: readonly string[] = ['compactionSummary', 'user'],
): void {
  const main = path.sent.filter((call) => call.kind === 'main' && call.turn === turn);
  expect(main, `${turn} makes one main request`).toHaveLength(1);
  const first = main[0]!;
  expect(
    first.windowTokens,
    `the first main request of ${turn} went out while the session's window measured ${String(first.windowTokens)} tokens ` +
      `(blocking line ${String(FIT_BLOCKING_TOKENS)}; ${String(first.checkpoints)} checkpoint(s) committed): ` +
      `the provider received ${String(first.inputTokens)} tokens with ${String(first.maxTokens)} output tokens asked for ` +
      `and answered "${first.stopReason}"`,
  ).toBeLessThan(FIT_BLOCKING_TOKENS);
  expect(first.stopReason, 'the provider ends the request normally').toBe('stop');
  // The cut window: the rendered summary (summary + bounded verbatim user
  // retention) leads, then the new message. The 1.2 MB message is gone.
  const summaryChars = renderedSummaryLength(path);
  expect(summaryChars).toBeGreaterThanOrEqual(FIT_SUMMARY_TEXT.length);
  expect(summaryChars).toBeLessThan(LONG_MESSAGE_CHARS / 4);
  expect(first.userMessageChars).toEqual([summaryChars, NEW_MESSAGE_CHARS]);
  expect(first.inputTokens).toBeLessThan(FIT_BLOCKING_TOKENS);
  const committed = path.compactCommits.at(-1)!;
  expect(committed.messages.map((message) => Reflect.get(message, 'role'))).toEqual(expectedRoles);
}

describe('the blocking barrier must not release a request on a window it has not cut', () => {
  const paths: WindowFittingPath[] = [];
  afterEach(async () => {
    // A job the unfixed barrier leaves behind must finish before its store goes.
    for (const path of paths.splice(0)) {
      path.gate.release();
      await path.contextWire.whenCompactionIdle(FIT_SESSION).catch(() => undefined);
      await path.dispose?.();
      rmSync(path.root, { recursive: true, force: true });
    }
  });

  it('a background summary in flight: the first main request waits for the blocking cut and carries the cut window', { timeout: 60_000 }, async () => {
    const path = await composeWindowFittingPath({ holdSummaries: true });
    paths.push(path);
    // Turns C1 and C2 are history. The provider measured the answer to the
    // 1.2 MB message at 300 009 tokens: above the background line.
    path.seed([
      userMessage('ping', 1),
      measuredAnswer('pong', 7, 1),
      userMessage('x'.repeat(LONG_MESSAGE_CHARS), 2),
      measuredAnswer('pong', MEASURED_LONG_TURN - 1, 2),
    ]);
    // Turn C3 starts. The seed's notification crosses the background line and
    // starts the background job: it reads the history without the new message
    // and, the request fork composed, waits for the main request's anchor.
    const barrier = path.contextWire.compactionBarrier(FIT_SESSION)!;
    expect(barrier.evaluate().level).toBe('background');
    expect(path.contextWire.contextMeasure(FIT_SESSION)?.usageAnchorTokens).toBe(MEASURED_LONG_TURN);
    await path.preparing;

    // The new message pushes the projected window past the blocking line.
    path.feed([userMessage('y'.repeat(NEW_MESSAGE_CHARS), 3)]);
    expect(barrier.evaluate().level).toBe('blocking');
    expect(path.contextWire.contextMeasure(FIT_SESSION)?.tokens).toBeGreaterThanOrEqual(FIT_BLOCKING_TOKENS);

    // The turn's first request. The barrier joins the background job, whose
    // summary request is at the provider and held there.
    const first = path.request({ turn: 'C3', phase: 'initial' });
    await path.gate.requested;
    expect(path.sent.filter((call) => call.kind === 'main'), 'the request waits for the barrier').toHaveLength(0);
    path.gate.release();
    await first;

    expectRequestOnTheCutWindow(path, 'C3', ['compactionSummary', 'assistant', 'user']);
    // The background summary served a cut planned without the new message:
    // with `keepRecentTokens = 0`, it keeps only the trailing `pong` reply and
    // summarizes the 1.6 MB prompt (leaving `['compactionSummary', 'assistant', 'user']`).
    // One checkpoint lands; nothing was answered `length`.
    const summaries = path.sent.filter((call) => call.turn === 'C3');
    expect(summaries.map((call) => call.kind)).toEqual(['summary', 'summary', 'main']);
    expect(summaries.map((call) => call.stopReason)).toEqual(['stop', 'stop', 'stop']);
    expect(path.compactCommits.map((commit) => commit.messages.length)).toEqual([3]);
  });

  it('a summary held ready: the first main request waits for the blocking cut and carries the cut window', { timeout: 60_000 }, async () => {
    const path = await composeWindowFittingPath();
    paths.push(path);
    // Turn C2: its message crosses the background line. The background job
    // waits for the main request's anchor, then prepares a summary through the
    // request fork; the store holds it.
    path.seed([userMessage('ping', 1), measuredAnswer('pong', 7, 1)]);
    path.feed([userMessage('x'.repeat(LONG_MESSAGE_CHARS), 2)]);
    expect(path.contextWire.compactionBarrier(FIT_SESSION)!.evaluate().level).toBe('background');
    const second = await path.request({ turn: 'C2', phase: 'initial' });
    expect(second.stopReason).toBe('stop');
    path.feed([second]);
    await path.contextWire.whenCompactionIdle(FIT_SESSION);
    expect(await path.operations.readyStore(FIT_SESSION).load()).toMatchObject({
      version: 1,
      outcome: { summary: FIT_SUMMARY_TEXT },
    });
    expect(path.compactCommits, 'a held summary changes no history').toHaveLength(0);
    expect(path.contextWire.contextMeasure(FIT_SESSION)?.usageAnchorTokens).toBe(MEASURED_LONG_TURN);

    // Turn C3 starts on the history above the background line, the summary
    // still held.
    path.seed(path.canonical.messages as CanonicalHistoryMessage[]);
    await path.contextWire.whenCompactionIdle(FIT_SESSION);
    expect(await path.operations.readyStore(FIT_SESSION).load()).toBeDefined();
    path.feed([userMessage('y'.repeat(NEW_MESSAGE_CHARS), 3)]);
    expect(path.contextWire.compactionBarrier(FIT_SESSION)!.evaluate().level).toBe('blocking');

    // The crossing commit's notification installs the held summary — the
    // background-level cut — and the turn's first request finds that job.
    await path.request({ turn: 'C3', phase: 'initial' });

    expectRequestOnTheCutWindow(path, 'C3');
    // Turn C3 asked one summary, for its own cut over the whole history: the
    // held one keeps the 1.2 MB message and was declined at the admission.
    const summaries = path.sent.filter((call) => call.turn === 'C3');
    expect(summaries.map((call) => call.kind)).toEqual(['summary', 'main']);
    expect(summaries.map((call) => call.stopReason)).toEqual(['stop', 'stop']);
    expect(path.compactCommits.map((commit) => commit.messages.length)).toEqual([2]);
    expect(await path.operations.readyStore(FIT_SESSION).load()).toBeUndefined();
  });

  it('a window no background job cut before the crossing: one summary request and one main request, nothing more', { timeout: 60_000 }, async () => {
    // The M2.7 shape of round 3: a 200 000 window, two 500 KB turns in one
    // session. No background-level job cut this window before the crossing —
    // the first turn has nothing older than its own message to summarize — so
    // the checkpoint the barrier joins already brings the window below the
    // blocking line. The barrier must not ask for a second cut.
    const path = await composeWindowFittingPath({
      windowTokens: NARROW_WINDOW_TOKENS,
      mainMaxTokens: NARROW_MAIN_MAX_TOKENS,
    });
    paths.push(path);
    path.seed([]);
    path.feed([userMessage('a'.repeat(HALF_MB_CHARS), 1)]);
    const first = await path.request({ turn: 'A', phase: 'initial' });
    path.feed([first]);
    await path.contextWire.whenCompactionIdle(FIT_SESSION);
    path.seed(path.canonical.messages as CanonicalHistoryMessage[]);
    await path.contextWire.whenCompactionIdle(FIT_SESSION);
    expect(await path.operations.readyStore(FIT_SESSION).load()).toBeUndefined();
    path.feed([userMessage('b'.repeat(HALF_MB_CHARS), 2)]);
    expect(path.contextWire.compactionBarrier(FIT_SESSION)!.evaluate().level).toBe('blocking');
    await path.request({ turn: 'B', phase: 'initial' });

    expect(path.sent.map((call) => `${call.turn}:${call.kind}`)).toEqual(['A:main', 'B:summary', 'B:main']);
    expect(path.sent.map((call) => call.stopReason)).toEqual(['stop', 'stop', 'stop']);
    expect(path.compactCommits).toHaveLength(1);
    const second = path.sent[2]!;
    expect(second.windowTokens).toBeLessThan(NARROW_BLOCKING_TOKENS);
    expect(second.userMessageChars).toEqual([renderedSummaryLength(path), HALF_MB_CHARS]);
  });

  it('a checkpoint committed while a request of the turn is in flight: the next request compiles the cut history', { timeout: 60_000 }, async () => {
    // The retries of the live turn. The turn's request is out, below the
    // blocking line. The owner steers while it is in flight; the steer crosses
    // the line, the background job that waited for the request's anchor is
    // promoted, and it commits before the answer returns. The level gate then
    // reads the cut window and asks nothing, while the turn still holds the
    // window that was sent: every later request of the turn carries it.
    const path = await composeWindowFittingPath({ holdSummaries: true, holdMain: true, toolCallAnswers: true });
    paths.push(path);
    path.seed([
      userMessage('x'.repeat(EARLY_MESSAGE_CHARS), 1),
      measuredAnswer('pong', 7, 1),
      userMessage('a'.repeat(RECENT_MESSAGE_CHARS), 2),
      measuredAnswer('pong', MEASURED_RECENT_TURN - 1, 2),
    ]);
    const barrier = path.contextWire.compactionBarrier(FIT_SESSION)!;
    await path.preparing;
    expect(barrier.evaluate().level).toBe('background');
    path.feed([userMessage('b'.repeat(SMALL_MESSAGE_CHARS), 3)]);
    expect(barrier.evaluate().level).toBe('background');
    const first = path.request({ turn: 'C3', phase: 'initial' });
    await path.mainGate.requested;
    // The steer, while the request is in flight.
    path.feed([userMessage('c'.repeat(STEER_MESSAGE_CHARS), 4)]);
    expect(barrier.evaluate().level).toBe('blocking');
    await path.gate.requested;
    path.gate.release();
    await path.contextWire.whenCompactionIdle(FIT_SESSION);
    expect(path.compactCommits, 'the checkpoint commits before the answer returns').toHaveLength(1);
    expect(path.contextWire.contextMeasure(FIT_SESSION)?.tokens).toBeLessThan(FIT_BLOCKING_TOKENS);
    expect(path.sent.filter((call) => call.kind === 'main'), 'the request is still in flight').toHaveLength(1);

    // The answer returns with a tool call, the tool result is committed, and
    // the turn makes its next request.
    path.mainGate.release();
    path.feed([await first]);
    path.feed([toolResult(5)]);
    await path.request({ turn: 'C3', phase: 'iteration' });

    const next = path.sent.at(-1)!;
    expect(
      next.userMessageChars.join(', '),
      `the next request of the turn must compile the cut history; it went out with these user texts (characters) ` +
        `and the provider answered "${next.stopReason}"`,
    ).toBe([renderedSummaryLength(path), SMALL_MESSAGE_CHARS, STEER_MESSAGE_CHARS].join(', '));
    // With `keepRecentTokens = 0` on background compaction, the cut keeps the
    // trailing reply, the turn's message, the steer, the answer and its tool result.
    expect(next.roles).toEqual(['system', 'user', 'assistant', 'user', 'user', 'assistant', 'toolResult']);
    expect(next.stopReason).toBe('toolUse');
    expect(path.sent.map((call) => call.kind)).toEqual(['main', 'summary', 'summary', 'main']);
    expect(path.lastDecision?.type).toBe('replaceMessages');
  });

  it('a checkpoint the overflow recovery already reseeded is not delivered a second time', { timeout: 60_000 }, async () => {
    // The В1 overflow recovery brings its cut to the turn by reseeding the
    // wire pipeline itself, without the failed response. The hook must not
    // deliver that checkpoint again: its replacement ends with the failed
    // response, which the retry must not re-send.
    const path = await composeWindowFittingPath({ holdSummaries: true });
    paths.push(path);
    path.seed([
      userMessage('ping', 1),
      measuredAnswer('pong', 7, 1),
      userMessage('x'.repeat(LONG_MESSAGE_CHARS), 2),
      measuredAnswer('pong', MEASURED_LONG_TURN - 1, 2),
    ]);
    path.feed([userMessage('y'.repeat(NEW_MESSAGE_CHARS), 3)]);
    await path.preparing;
    // The request overflowed; the runner committed the failed response and
    // the recovery compacts once (production-composition.ts:
    // createLlmContextOverflowRecovery over the session's barrier and reseed).
    path.feed([overflowedAnswer(4)]);
    let continuations = 0;
    const recovery = createLlmContextOverflowRecovery({
      sessionId: FIT_SESSION,
      barrier: () => path.contextWire.compactionBarrier(FIT_SESSION),
      reseed: (messages) => path.contextWire.reseed(FIT_SESSION, messages),
    });
    const recovering = recovery.recover(
      async () => {
        continuations += 1;
      },
      { error: OVERFLOW_ERROR },
    );
    path.gate.release();
    await recovering;
    expect(continuations).toBe(1);
    expect(path.compactCommits).toHaveLength(1);

    // The retry's request goes through the before-LLM hook.
    await path.request({ turn: 'C3', phase: 'iteration' });
    expect(path.lastDecision?.type, 'the recovery already brought the cut to the turn').toBe('continue');
    const retry = path.sent.at(-1)!;
    expect(retry.roles).toEqual(['system', 'user', 'user']);
    expect(retry.userMessageChars).toEqual([renderedSummaryLength(path), NEW_MESSAGE_CHARS]);
    expect(retry.stopReason).toBe('stop');
    expect(path.sent.map((call) => call.kind)).toEqual(['summary', 'main']);
  });

  it('a checkpoint the history replaced is not delivered', { timeout: 60_000 }, async () => {
    // A checkpoint lands behind the turn as above, and then a replacement the
    // turn delivers rewrites the history without it (a lifecycle replacement
    // through the runner's history hook). The canonical writer refuses a
    // delivery of a checkpoint the history no longer holds, and that refusal
    // fails the turn; the stale checkpoint must not be handed over.
    const path = await composeWindowFittingPath({ holdSummaries: true, holdMain: true });
    paths.push(path);
    path.seed([
      userMessage('x'.repeat(EARLY_MESSAGE_CHARS), 1),
      measuredAnswer('pong', 7, 1),
      userMessage('a'.repeat(RECENT_MESSAGE_CHARS), 2),
      measuredAnswer('pong', MEASURED_RECENT_TURN - 1, 2),
    ]);
    const barrier = path.contextWire.compactionBarrier(FIT_SESSION)!;
    await path.preparing;
    path.feed([userMessage('b'.repeat(SMALL_MESSAGE_CHARS), 3)]);
    const first = path.request({ turn: 'C3', phase: 'initial' });
    await path.mainGate.requested;
    path.feed([userMessage('c'.repeat(STEER_MESSAGE_CHARS), 4)]);
    await path.gate.requested;
    path.gate.release();
    await path.contextWire.whenCompactionIdle(FIT_SESSION);
    expect(path.compactCommits).toHaveLength(1);
    path.mainGate.release();
    await first;
    expect(barrier.undeliveredCheckpoint?.()).toBeDefined();

    // The replacement: the history without the checkpoint's summary.
    const replacement = [userMessage('a fresh start', 9)];
    path.contextWire.observeCommit({ sessionId: FIT_SESSION, reason: 'replaceMessages', messages: replacement });
    expect(barrier.undeliveredCheckpoint?.(), 'the checkpoint left the history').toBeUndefined();

    await path.request({ turn: 'C3', phase: 'iteration' });
    expect(path.lastDecision?.type).toBe('continue');
    expect(path.sent.at(-1)!.userMessageChars).toEqual(['a fresh start'.length]);
    expect(path.compactCommits).toHaveLength(1);
  });

  it('on the durable log: the third turn commits one cut over the uncut history and its request carries the cut window', { timeout: 60_000 }, async () => {
    // The first case over a real durable canonical-history provider. A
    // `compaction.replace` event carries one ascending seq interval, and
    // after a first cut the summary segment leads the list with the highest
    // seq: a second cut inside that cut's kept tail is refused by design
    // (history-event-log.ts `resolveSegmentRange`). Live on 2026-11-29 the
    // barrier's second summary succeeded and its commit was refused —
    // "cannot cover 4 envelopes as a contiguous seq range (uncovered segment
    // 7 sits inside [5..10])" — and the request went out uncut. The
    // background cut that sets that trap is declined, so the one cut that
    // lands covers the whole history before the new message.
    const path = await composeWindowFittingPath({ holdSummaries: true, durable: true });
    paths.push(path);
    path.seed([
      userMessage('ping', 1),
      measuredAnswer('pong', 7, 1),
      userMessage('x'.repeat(LONG_MESSAGE_CHARS), 2),
      measuredAnswer('pong', MEASURED_LONG_TURN - 1, 2),
    ]);
    const barrier = path.contextWire.compactionBarrier(FIT_SESSION)!;
    expect(barrier.evaluate().level).toBe('background');
    await path.preparing;
    path.feed([userMessage('y'.repeat(NEW_MESSAGE_CHARS), 3)]);
    expect(barrier.evaluate().level).toBe('blocking');
    const first = path.request({ turn: 'C3', phase: 'initial' });
    await path.gate.requested;
    path.gate.release();
    await first;

    expectRequestOnTheCutWindow(path, 'C3', ['compactionSummary', 'assistant', 'user']);
    expect(path.sent.map((call) => call.kind)).toEqual(['summary', 'summary', 'main']);
    expect(path.compactCommits.map((commit) => commit.messages.length)).toEqual([3]);
    // The store itself holds the cut: the summary, the trailing `pong` reply, then the new message.
    const stored = await path.durableHistory!();
    expect(stored.map((message) => Reflect.get(message, 'role'))).toEqual([
      'compactionSummary',
      'assistant',
      'user',
    ]);
  });
});

// ── The manual `/compact` and its lease ──────────────────────────────────────
//
// The runtime's manual path (`AgentHostCompactionExecutor.compact` → the
// session's barrier, `runBlocking(lease.signal, { force: true })`) over the
// production composition above. The lease's signal is a real controller
// entry's (`createTurnController`, registered with `busyReason:
// 'compaction'`), and the user's stop is the controller's abort of the
// session's active entry — what `turn-execution.service.ts` `abort` does.

describe('a manual /compact and its lease', () => {
  const paths: WindowFittingPath[] = [];
  afterEach(async () => {
    for (const path of paths.splice(0)) {
      path.gate.release();
      await path.contextWire.whenCompactionIdle(FIT_SESSION).catch(() => undefined);
      await path.dispose?.();
      rmSync(path.root, { recursive: true, force: true });
    }
  });

  /**
   * The runtime's manual path: the real executor over the session's barrier,
   * the lease from a real controller entry. With `cold` the Session has no
   * wire state (a daemon restart): the route production takes is
   * `prepareManualWireCompaction` (production-composition.ts), mirrored here.
   */
  function manualCompaction(path: WindowFittingPath, options: { readonly cold?: boolean } = {}) {
    const controller = createTurnController({ renew: async () => true, renewalIntervalMs: 60_000 });
    const observations: ContextCompactionObservation[] = [];
    const lease = controller.register({
      sessionId: FIT_SESSION,
      turnId: `${FIT_TURN_ID}:compact`,
      leaseId: 'lease-unified-barrier-fit-compact',
      acceptedSequence: 1,
      acceptedAtMs: 1,
      busyReason: 'compaction',
    });
    const executor = new AgentHostCompactionExecutor(
      {
        compaction: {
          control: { beginClose: () => ({ closed: true }) },
          lifecycle: {
            completeCommittedHistory: async () => {},
            failCommittedHistory: async () => {},
          },
          observer: {
            observe: (fact) => {
              observations.push(fact);
            },
          },
          wireCompactionBarrier: (sessionId) => path.contextWire.compactionBarrier(sessionId),
          ...(options.cold === true
            ? { prepareManualWireCompaction: path.routeManualCompaction }
            : {}),
        },
        assertReady: () => {},
      } as unknown as AgentHostCompactionExecutorDependencies,
      {} as never,
    );
    return {
      lease,
      observations,
      run: () => executor.compact({ lease, reason: 'ui_request' }),
      /** The user's stop: aborts the session's compaction entry, as a cancelled `/compact` names it. Resolves when the lease closes. */
      stop: () =>
        controller.abort({ sessionId: FIT_SESSION, reason: 'compaction_cancel', busyReason: 'compaction' }),
      /** The execution layer's settlement of the lease (`settleCompaction`). */
      release: () => controller.complete(lease),
    };
  }

  const summaryRequests = (path: WindowFittingPath): SentRequest[] =>
    path.sent.filter((call) => call.kind === 'summary');

  it('its own summary request is abandoned, nothing is installed, the outcome is aborted and the lease closes', { timeout: 60_000 }, async () => {
    // Case C of the live report (nothing prepared): the manual cut is the
    // admission's own summary request.
    const path = await composeWindowFittingPath({ holdSummaries: true, abortableSummaries: true });
    paths.push(path);
    path.seed([userMessage('ping', 1), measuredAnswer('pong', 7, 1)]);
    path.feed([userMessage('x'.repeat(NEW_MESSAGE_CHARS), 2)]);
    expect(path.contextWire.compactionBarrier(FIT_SESSION)!.evaluate().level).toBe('none');
    const manual = manualCompaction(path);

    const compacting = manual.run();
    await path.gate.requested;
    const ownSignal = summaryRequests(path)[0]!.signal;
    expect(ownSignal, 'the summary request carries a combined timeout+lease signal').toBeDefined();
    expect(ownSignal!.aborted).toBe(false);

    const stopping = manual.stop();
    const stoppedAtMs = Date.now();
    const outcome = await compacting;

    expect(Date.now() - stoppedAtMs, 'the surface returns within the user-stop budget').toBeLessThan(2_000);
    expect(ownSignal!.aborted, 'stopping the manual lease aborts its own summary request').toBe(true);
    expect(ownSignal!.reason).toBe(manual.lease.signal.reason);
    expect(outcome).toEqual({ status: 'aborted', reason: 'compaction_cancel' });
    expect(path.compactCommits).toHaveLength(0);
    path.gate.release();
    await path.contextWire.whenCompactionIdle(FIT_SESSION);
    expect(path.compactCommits, 'nothing is installed once the stop landed').toHaveLength(0);
    expect(await path.operations.readyStore(FIT_SESSION).load()).toBeUndefined();
    manual.release();
    expect(await stopping).toEqual({ status: 'aborted', turnId: manual.lease.turnId });
    expect(manual.observations.map((fact) => fact.status)).toContain('aborted');
  });

  it('stopped while it only joined a background job whose request is in flight: the wait ends, the job finishes and holds its summary', { timeout: 60_000 }, async () => {
    // Case B of the live report (a summary in flight): the manual call joins
    // the background job and makes no request of its own. The stop ends the
    // wait; the background job finishes and holds its summary as before.
    const path = await composeWindowFittingPath({ holdSummaries: true, abortableSummaries: true });
    paths.push(path);
    path.seed([userMessage('ping', 1), measuredAnswer('pong', 7, 1)]);
    path.feed([userMessage('x'.repeat(LONG_MESSAGE_CHARS), 2)]);
    // The turn's request settles: the background job forks from it and asks.
    const second = await path.request({ turn: 'C2', phase: 'initial' });
    path.feed([second]);
    await path.gate.requested;
    expect(summaryRequests(path)).toHaveLength(1);
    const joinedSignal = summaryRequests(path)[0]!.signal;
    expect(joinedSignal, 'the background job carries only the wall-clock timeout signal').toBeDefined();
    expect(joinedSignal!.aborted).toBe(false);
    const manual = manualCompaction(path);

    // Let the manual call reach the barrier: it joins the in-flight job and
    // waits there (nothing new reaches the provider).
    let settled = false;
    const compacting = manual.run().then((outcome) => {
      settled = true;
      return outcome;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled, 'the manual call waits on the job it joined').toBe(false);
    expect(summaryRequests(path)).toHaveLength(1);

    const stopping = manual.stop();
    const stoppedAtMs = Date.now();
    const outcome = await compacting;

    expect(Date.now() - stoppedAtMs, 'the wait ends at once').toBeLessThan(2_000);
    expect(joinedSignal!.aborted, 'stopping the manual call must not abort the joined background job').toBe(false);
    expect(outcome).toEqual({ status: 'aborted', reason: 'compaction_cancel' });
    expect(summaryRequests(path), 'the manual admission made no request of its own').toHaveLength(1);
    path.gate.release();
    await path.contextWire.whenCompactionIdle(FIT_SESSION);
    expect(
      await path.operations.readyStore(FIT_SESSION).load(),
      'the background job finishes and holds its summary',
    ).toMatchObject({ version: 1, outcome: { summary: FIT_SUMMARY_TEXT } });
    expect(path.compactCommits, 'a stopped manual call installs nothing').toHaveLength(0);
    manual.release();
    expect(await stopping).toEqual({ status: 'aborted', turnId: manual.lease.turnId });
  });

  it('stopped while it only joined a background job parked at the anchor wait: the job goes on, under no signal of the stopped admission', { timeout: 60_000 }, async () => {
    // The background job asked for its summary and waits for the main
    // request's anchor. The manual call promotes it (the job makes a cold
    // request) and joins it. That request is not the admission's: the stop
    // must neither abandon it nor cancel what it produces.
    const path = await composeWindowFittingPath({ holdSummaries: true, abortableSummaries: true });
    paths.push(path);
    path.seed([
      userMessage('ping', 1),
      measuredAnswer('pong', 7, 1),
      userMessage('x'.repeat(LONG_MESSAGE_CHARS), 2),
      measuredAnswer('pong', MEASURED_LONG_TURN - 1, 2),
    ]);
    await path.preparing;
    expect(summaryRequests(path), 'the background job parks before its request').toHaveLength(0);
    const manual = manualCompaction(path);

    const compacting = manual.run();
    await path.gate.requested;
    const parkedSignal = summaryRequests(path)[0]!.signal;
    expect(parkedSignal, 'a joined job carries only the wall-clock timeout signal').toBeDefined();
    expect(parkedSignal!.aborted).toBe(false);

    const stopping = manual.stop();
    const outcome = await compacting;
    expect(parkedSignal!.aborted, 'stopping the manual call must not abort the joined background job').toBe(false);
    expect(outcome).toEqual({ status: 'aborted', reason: 'compaction_cancel' });
    path.gate.release();
    await path.contextWire.whenCompactionIdle(FIT_SESSION);
    expect(
      await path.operations.readyStore(FIT_SESSION).load(),
      'the background job finishes and holds its summary',
    ).toMatchObject({
      version: 1,
      outcome: { summary: expect.stringContaining(FIT_SUMMARY_TEXT) },
    });
    expect(path.compactCommits).toHaveLength(0);
    // Split-turn cold fallback at keepRecentTokens = 0 issues history + turn-prefix summaries.
    expect(summaryRequests(path)).toHaveLength(2);
    manual.release();
    expect(await stopping).toEqual({ status: 'aborted', turnId: manual.lease.turnId });
  });

  // ── Taking an existing automatic compaction ─────────────────────────────
  //
  // The owner's second request: when an automatic compaction already exists,
  // the manual one should take it quickly. Live on 2026-11-29: 0.133 s with a
  // held summary (case A), 0.625 s with a summary in flight (case B), against
  // 10 to 35 s for a cold one.

  /** Case A of the live report: a small turn, a 1.2 MB turn, then the wait until the background job holds its summary. */
  async function pathWithHeldSummary(turnModel?: TurnWireModel): Promise<WindowFittingPath> {
    const path = await composeWindowFittingPath({ holdSummaries: true });
    paths.push(path);
    path.seed([userMessage('ping', 1), measuredAnswer('pong', 7, 1)], turnModel);
    path.feed([userMessage('x'.repeat(LONG_MESSAGE_CHARS), 2)]);
    // The turn's request settles: the background job forks from it and asks.
    const second = await path.request({ turn: 'C2', phase: 'initial' });
    path.feed([second]);
    await path.gate.requested;
    path.gate.release();
    await path.contextWire.whenCompactionIdle(FIT_SESSION);
    expect(await path.operations.readyStore(FIT_SESSION).load()).toMatchObject({ version: 1 });
    expect(path.compactCommits, 'a held summary installs nothing').toHaveLength(0);
    expect(summaryRequests(path)).toHaveLength(1);
    return path;
  }

  const rolesOfLastCommit = (path: WindowFittingPath): string[] =>
    path.compactCommits.at(-1)!.messages.map((message) => String(Reflect.get(message, 'role')));

  it('takes a held background summary and asks the provider for nothing', { timeout: 60_000 }, async () => {
    const path = await pathWithHeldSummary();
    const manual = manualCompaction(path);

    const outcome = await manual.run();

    expect(outcome).toMatchObject({ status: 'completed' });
    expect(summaryRequests(path), 'no summarizer call for the manual compaction').toHaveLength(1);
    // The adopted cut keeps the recent messages whole: the summary, then the
    // 1.2 MB message and the answer to it.
    expect(rolesOfLastCommit(path)).toEqual(['compactionSummary', 'user', 'assistant']);
    expect(await path.operations.readyStore(FIT_SESSION).load()).toBeUndefined();
    manual.release();
  });

  it('joins a background job whose summary is in flight and takes its checkpoint, with the one summary request', { timeout: 60_000 }, async () => {
    const path = await composeWindowFittingPath({ holdSummaries: true });
    paths.push(path);
    path.seed([userMessage('ping', 1), measuredAnswer('pong', 7, 1)]);
    path.feed([userMessage('x'.repeat(LONG_MESSAGE_CHARS), 2)]);
    const second = await path.request({ turn: 'C2', phase: 'initial' });
    path.feed([second]);
    await path.gate.requested; // the forked summary request is in flight, held
    const manual = manualCompaction(path);

    let settled = false;
    const compacting = manual.run().then((value) => {
      settled = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled, 'the manual call waits on the job it joined').toBe(false);
    path.gate.release();

    expect(await compacting).toMatchObject({ status: 'completed' });
    expect(summaryRequests(path)).toHaveLength(1);
    expect(rolesOfLastCommit(path)).toEqual(['compactionSummary', 'user', 'assistant']);
    expect(await path.operations.readyStore(FIT_SESSION).load()).toBeUndefined();
    manual.release();
  });

  // The identity rule of the held summary (scheduler.ts `runCompaction`): it
  // is discarded when the summarizer identity moved. The identity is the
  // model of the Session's latest turn seed. A `--model` turn seeds the model
  // it named; the manual path of a Session without wire state seeds the
  // Session's own model (`prepareCompaction` has no per-turn override).
  it('after a turn on another model, a manual /compact still takes the summary that model made', { timeout: 60_000 }, async () => {
    // The turn's wire state still exists: the manual path reuses it, and the
    // summarizer identity is the one the background job used.
    const path = await pathWithHeldSummary(TURN_MODEL);
    expect(summaryRequests(path)[0]!.model).toBe('turn-model');
    const manual = manualCompaction(path);

    expect(await manual.run()).toMatchObject({ status: 'completed' });

    expect(summaryRequests(path), 'adopted: no summarizer call').toHaveLength(1);
    expect(rolesOfLastCommit(path)).toEqual(['compactionSummary', 'user', 'assistant']);
    manual.release();
  });

  it('after a daemon restart, a manual /compact still takes the summary the Session’s own model made', { timeout: 60_000 }, async () => {
    const path = await pathWithHeldSummary();
    path.restartWire();
    expect(path.contextWire.compactionBarrier(FIT_SESSION), 'the Session has no wire state').toBeUndefined();
    const manual = manualCompaction(path, { cold: true });

    expect(await manual.run()).toMatchObject({ status: 'completed' });

    expect(summaryRequests(path), 'adopted: no summarizer call').toHaveLength(1);
    expect(rolesOfLastCommit(path)).toEqual(['compactionSummary', 'user', 'assistant']);
    manual.release();
  });

  it('after a daemon restart, the summary a turn on another model made is discarded and the manual cut goes cold on the Session’s model', { timeout: 60_000 }, async () => {
    // The finding, pinned as it is: the manual route seeds the Session's own
    // model, the identity of a `--model` turn's summary no longer matches,
    // and the manual compaction asks the Session's model for a new summary.
    const path = await pathWithHeldSummary(TURN_MODEL);
    path.restartWire();
    const manual = manualCompaction(path, { cold: true });

    expect(await manual.run()).toMatchObject({ status: 'completed' });

    // Split-turn cold fallback at keepRecentTokens = 0 issues history + turn-prefix summaries on session-model.
    expect(summaryRequests(path).map((call) => call.model)).toEqual([
      'turn-model',
      'session-model',
      'session-model',
    ]);
    expect(path.compactCommits).toHaveLength(1);
    expect(await path.operations.readyStore(FIT_SESSION).load()).toBeUndefined();
    manual.release();
  });
});
