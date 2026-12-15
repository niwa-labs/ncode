import { describe, expect, it, vi } from 'vitest';
import { ActiveTurnPrefixRegistry, fingerprintTurnPrefix } from '@mavis/harness';
import {
  FORK_PLACEHOLDER_RESULT,
  buildForkedChildDirectivePrompt,
  isForkedTaskSession,
} from '@mavis/shared';

import {
  createHistoryMutationCapability,
  planOpenToolRoundFork,
} from '../../src/service/turn-system/lifecycle/history-mutation-capability.js';
import {
  ContextStubStore,
  createExpandEvidenceTool,
} from '../../src/service/turn-system/tool-output-admission/index.js';
import { ForkService, ForkServiceError } from '../../src/application/session/conversation-fork.js';
import { modelSources } from '../../src/application/session/task-agent-model-sources.js';
import type {
  CanonicalHistoryEnvelope,
  SessionHistoryMutationCapability,
  SessionRecord,
} from '../../src/service/session-system/index.js';

function makeEnvelope(
  messageId: string,
  turnId: string,
  message: CanonicalHistoryEnvelope['message'],
): CanonicalHistoryEnvelope {
  return { message_id: messageId, turn_id: turnId, message };
}

function makeParentSession(): SessionRecord {
  return {
    sessionId: 'sess-parent-1',
    agentName: 'mavis',
    workspaceDir: '/tmp/workspace',
    runtime: 'pi-agent',
    sessionType: 'root',
    sessionKind: 'conversation',
    archived: false,
    status: 'started',
    toolCallMode: 'native',
    effectiveModel: 'minimax/MiniMax-M3',
    effectiveModelVariant: 'thinking',
    effectiveModelThinking: { effort: 'high' } as SessionRecord['effectiveModelThinking'],
    effectiveModelContextWindow: 200_000,
    effectiveModelMaxOutputTokens: 16_000,
    sessionDataVersion: 3,
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
  };
}

describe('Mid-tool-round forkOpenToolRound & ForkService.forkTaskSession', () => {
  it('produces byte-identical canonical history prefixes across 2 sequential sibling forks, discarding sibling #1 real toolResult', async () => {
    const ancestorHistory: CanonicalHistoryEnvelope[] = [
      makeEnvelope('msg-user-v1-1', 'turn-0', {
        role: 'user',
        content: [{ type: 'text', text: 'Investigate module A and module B in parallel.' }],
        timestamp: 1_700_000_000_000,
      }),
      makeEnvelope('msg-asst-0', 'turn-0', {
        role: 'assistant',
        content: [{ type: 'text', text: 'Sure, let me inspect the workspace first.' }],
        timestamp: 1_700_000_000_500,
      }),
      makeEnvelope('msg-user-v1-2', 'turn-parent-1', {
        role: 'user',
        content: [{ type: 'text', text: 'Fork two workers now.' }],
        timestamp: 1_700_000_001_000,
      }),
      makeEnvelope('msg-asst-open', 'turn-parent-1', {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'call-sibling-1',
            name: 'task',
            arguments: {
              description: 'Check module A',
              prompt: 'Audit module A',
              fork: true,
            },
          },
          {
            type: 'toolCall',
            id: 'call-sibling-2',
            name: 'task',
            arguments: {
              description: 'Check module B',
              prompt: 'Audit module B',
              fork: true,
            },
          },
        ],
        timestamp: 1_700_000_005_000,
      }),
    ];

    // Current live active history of parent session; mutated between sibling #1 and sibling #2
    // to simulate sequential tool execution where sibling #1 commits its real toolResult before
    // sibling #2 starts!
    let parentActive: CanonicalHistoryEnvelope[] = [...ancestorHistory];
    const stagedByTarget = new Map<string, readonly CanonicalHistoryEnvelope[]>();

    const sessionsCapability = {
      compactionBarrier: {} as never,
      read: vi.fn(),
      readSnapshotRecords: vi.fn(),
      readFrozen: vi.fn(async (_sessionId, capture) =>
        capture(
          {
            activeGeneration: 0,
            active: parentActive,
            snapshots: [],
            revision: 'rev-parent',
            activeSettled: false,
          },
          {} as never,
        ),
      ),
      stageUnpersisted: vi.fn(),
      stageFork: vi.fn(async (input) => ({
        publish: async () => {
          stagedByTarget.set(input.targetSessionId, input.active);
        },
      })),
      stageRewind: vi.fn(),
    } as unknown as SessionHistoryMutationCapability;

    const historyMutation = createHistoryMutationCapability({
      sessions: sessionsCapability,
      harnessHistory: {} as never,
      forkProjections: { forkPrefix: vi.fn(async () => undefined) },
      rewindProjections: {} as never,
    });

    const activeTurnPrefixes = new ActiveTurnPrefixRegistry();
    const parentPrefixSnapshot = {
      sessionId: 'sess-parent-1',
      turnId: 'turn-parent-1',
      systemPrompt: 'EXACT PARENT SYSTEM PROMPT',
      toolDefs: [],
      llm: { provider: 'minimax', modelId: 'MiniMax-M3', thinkingLevel: 'high' },
      toolCallMode: 'native',
      fingerprint: fingerprintTurnPrefix('EXACT PARENT SYSTEM PROMPT', []),
    };
    activeTurnPrefixes.register(parentPrefixSnapshot);

    const parent = makeParentSession();
    const createdSessions = new Map<string, SessionRecord>([[parent.sessionId, parent]]);
    const inheritPermissionModes = vi.fn();
    const inheritToolPolicy = vi.fn();
    const inheritPtcModes = vi.fn();
    const inheritContextStrategies = vi.fn();
    const contextStubStore = new ContextStubStore();
    const parentStubText = 'parent-evidence-line-1\nparent-evidence-line-2: target_symbol';
    const parentStub = contextStubStore.store(parent.sessionId, {
      toolName: 'bash',
      toolCallId: 'call-parent-stub',
      text: parentStubText,
    });
    expect(parentStub.handle).toBe('S1');
    const stateCopy = vi.fn(async () => undefined);
    let childCounter = 0;

    const forkService = new ForkService({
      boundary: {} as never,
      sessions: {
        get: async (sessionId) => createdSessions.get(sessionId),
        create: async (input) => {
          childCounter += 1;
          const child: SessionRecord = {
            sessionId: `sess-fork-child-${childCounter}`,
            agentName: input.agentName,
            workspaceDir: input.workspaceDir,
            runtime: 'pi-agent',
            sessionType: 'branch',
            sessionKind: input.sessionKind ?? 'task',
            parentSessionId: input.parentSessionId ?? null,
            visibility: input.visibility ?? 'hidden',
            purpose: input.purpose,
            title: input.title,
            toolCallMode: input.toolCallMode,
            effectiveModel: input.effectiveModel,
            effectiveModelVariant: input.effectiveModelVariant,
            effectiveModelThinking: input.effectiveModelThinking,
            effectiveModelContextWindow: input.effectiveModelContextWindow,
            effectiveModelMaxOutputTokens: input.effectiveModelMaxOutputTokens,
            archived: false,
            status: 'idle',
            createdAtMs: 3_000 + childCounter,
            updatedAtMs: 3_000 + childCounter,
          };
          createdSessions.set(child.sessionId, child);
          return child;
        },
        update: vi.fn(),
        delete: vi.fn(async (id) => {
          createdSessions.delete(id);
        }),
      },
      display: {
        list: vi.fn(async () => []),
        copyPrefix: vi.fn(async () => undefined),
        appendForkOrigin: vi.fn(async () => undefined),
        deleteSession: vi.fn(async () => undefined),
      },
      history: {
        fork: async (req) => {
          const res = await historyMutation.fork(req);
          return { historyRevision: res.historyRevision };
        },
      },
      operations: {
        get: vi.fn(async () => undefined),
        put: vi.fn(async () => undefined),
      },
      state: {
        copy: stateCopy,
        compensate: vi.fn(async () => undefined),
      },
      sessionPermissionModes: { inherit: inheritPermissionModes },
      sessionToolPolicy: { inherit: inheritToolPolicy },
      sessionPtcModes: { inherit: inheritPtcModes },
      sessionContextStrategies: { inherit: inheritContextStrategies },
      contextStubStore,
      activeTurnPrefixes,
      sessionDataVersion: 3,
    });

    // Sibling #1 forks BEFORE sibling #1's real toolResult exists.
    const fork1 = await forkService.forkTaskSession({
      operationId: 'op-fork-1',
      parentSessionId: parent.sessionId,
      parentTurnId: 'turn-parent-1',
      toolCallId: 'call-sibling-1',
      title: 'Check module A',
    });

    // Sequential tool execution: parent now commits sibling #1's REAL toolResult!
    parentActive = [
      ...ancestorHistory,
      makeEnvelope('msg-real-tool-result-1', 'turn-parent-1', {
        role: 'toolResult',
        toolCallId: 'call-sibling-1',
        toolName: 'task',
        content: [{ type: 'text', text: '<task_result>REAL SIBLING 1 RESULT MUST BE DISCARDED</task_result>' }],
        isError: false,
        timestamp: 1_700_000_009_999,
      }),
    ];

    // Sibling #2 forks AFTER sibling #1's real toolResult was committed to parent history.
    const fork2 = await forkService.forkTaskSession({
      operationId: 'op-fork-2',
      parentSessionId: parent.sessionId,
      parentTurnId: 'turn-parent-1',
      toolCallId: 'call-sibling-2',
      title: 'Check module B',
    });

    const sibling1History = stagedByTarget.get(fork1.child.sessionId);
    const sibling2History = stagedByTarget.get(fork2.child.sessionId);
    expect(sibling1History).toBeDefined();
    expect(sibling2History).toBeDefined();

    // Critical warm-cache parity invariant: sibling #1 and sibling #2 share 100% BYTE-IDENTICAL
    // canonical history prefixes (sibling #2 discarded sibling #1's real toolResult!).
    expect(JSON.stringify(sibling2History)).toBe(JSON.stringify(sibling1History));
    expect(fork2.historyRevision).toBe(fork1.historyRevision);

    // Exact structure: 4 ancestor envelopes + 2 deterministic placeholder toolResults.
    expect(sibling1History).toHaveLength(6);
    expect(sibling1History!.slice(0, 4)).toEqual(ancestorHistory);
    const [placeholder1, placeholder2] = sibling1History!.slice(4);
    expect(placeholder1?.message).toEqual({
      role: 'toolResult',
      toolCallId: 'call-sibling-1',
      toolName: 'task',
      content: [{ type: 'text', text: FORK_PLACEHOLDER_RESULT }],
      isError: false,
      timestamp: 1_700_000_005_000,
    });
    expect(placeholder2?.message).toEqual({
      role: 'toolResult',
      toolCallId: 'call-sibling-2',
      toolName: 'task',
      content: [{ type: 'text', text: FORK_PLACEHOLDER_RESULT }],
      isError: false,
      timestamp: 1_700_000_005_000,
    });
    expect(JSON.stringify(sibling2History)).not.toContain('REAL SIBLING 1 RESULT');

    // Appending each child's Turn 1 user message differs ONLY in the final directive message!
    const wire1 = [
      ...sibling1History!.map((e) => e.message),
      { role: 'user', content: [{ type: 'text', text: buildForkedChildDirectivePrompt('Audit module A') }] },
    ];
    const wire2 = [
      ...sibling2History!.map((e) => e.message),
      { role: 'user', content: [{ type: 'text', text: buildForkedChildDirectivePrompt('Audit module B') }] },
    ];
    expect(JSON.stringify(wire1.slice(0, -1))).toBe(JSON.stringify(wire2.slice(0, -1)));
    expect(wire1.at(-1)).not.toEqual(wire2.at(-1));

    // Session metadata, policies, state, and pinned prefix snapshot verified.
    for (const child of [fork1.child, fork2.child]) {
      expect(child.sessionType).toBe('branch');
      expect(child.sessionKind).toBe('task');
      expect(child.visibility).toBe('hidden');
      expect(child.parentSessionId).toBe(parent.sessionId);
      expect(isForkedTaskSession(child)).toBe(true);
      expect(child.toolCallMode).toBe('native');
      expect(child.effectiveModel).toBe('minimax/MiniMax-M3');
      expect(child.effectiveModelVariant).toBe('thinking');
      expect(child.effectiveModelThinking).toEqual({ effort: 'high' });
      expect(activeTurnPrefixes.getForChild(child.sessionId)).toBe(parentPrefixSnapshot);
    }
    expect(inheritPermissionModes).toHaveBeenCalledTimes(2);
    expect(inheritToolPolicy).toHaveBeenCalledTimes(2);
    expect(inheritPtcModes).toHaveBeenCalledTimes(2);
    expect(inheritContextStrategies).toHaveBeenCalledTimes(2);
    expect(stateCopy).toHaveBeenCalledTimes(2);

    // Warm-cache forked children inherit parent's immutable S1 stub handle and can expand verbatim via expand_evidence!
    const expandTool = createExpandEvidenceTool(contextStubStore);
    for (const child of [fork1.child, fork2.child]) {
      expect(contextStubStore.get(child.sessionId, 'S1')?.text).toBe(parentStubText);
      const expanded = await expandTool.impl.execute(
        { sessionId: child.sessionId, turnId: 'turn-child-1', workspaceDir: '/tmp/workspace' } as never,
        { handle: 'S1', query: 'target_symbol' },
      );
      expect(expanded.isError).not.toBe(true);
      expect(expanded.text).toContain('2: parent-evidence-line-2: target_symbol');
    }
  });

  it('fails cleanly when the open assistant round or live parent prefix snapshot cannot be found', async () => {
    // 1. Pure planner rejects closed/missing open tool round.
    const settledOnly: CanonicalHistoryEnvelope[] = [
      makeEnvelope('msg-user-v1-1', 'turn-1', {
        role: 'user',
        content: [{ type: 'text', text: 'hi' }],
        timestamp: 100,
      }),
      makeEnvelope('msg-asst-1', 'turn-1', {
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
        timestamp: 200,
      }),
    ];
    expect(() =>
      planOpenToolRoundFork(settledOnly, { parentTurnId: 'turn-1', toolCallId: 'call-1' }),
    ).toThrow('Open tool round for parent turn turn-1 was not found');

    // 2. ForkService.forkTaskSession rejects cleanly when parent prefix snapshot is absent (e.g. after daemon restart).
    const emptyPrefixes = new ActiveTurnPrefixRegistry();
    const deleteSession = vi.fn(async () => undefined);
    const service = new ForkService({
      boundary: {} as never,
      sessions: {
        get: vi.fn(async () => makeParentSession()),
        create: vi.fn(),
        update: vi.fn(),
        delete: deleteSession,
      },
      display: {
        list: vi.fn(async () => []),
        copyPrefix: vi.fn(async () => undefined),
        appendForkOrigin: vi.fn(async () => undefined),
        deleteSession: vi.fn(async () => undefined),
      },
      history: { fork: vi.fn() },
      operations: { get: vi.fn(), put: vi.fn() },
      activeTurnPrefixes: emptyPrefixes,
      sessionDataVersion: 3,
    });

    await expect(
      service.forkTaskSession({
        operationId: 'op-restart',
        parentSessionId: 'sess-parent-1',
        parentTurnId: 'turn-lost-after-restart',
        title: 'Stale fork',
      }),
    ).rejects.toThrow(ForkServiceError);
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it('inherits parent turn model and exact thinkingEffort (e.g. per-run --effort max) when session effectiveModelThinking is null', async () => {
    const activeTurnPrefixes = new ActiveTurnPrefixRegistry();
    activeTurnPrefixes.register({
      sessionId: 'sess-parent-1',
      turnId: 'turn-max-1',
      systemPrompt: 'PARENT PROMPT',
      toolDefs: [],
      llm: {
        provider: 'minimax',
        modelId: 'MiniMax-M4',
        thinkingLevel: 'xhigh',
        thinkingEffort: 'max',
      },
      toolCallMode: 'native',
      fingerprint: fingerprintTurnPrefix('PARENT PROMPT', []),
    });
    const parent = {
      ...makeParentSession(),
      effectiveModel: undefined,
      effectiveModelThinking: null,
    };
    const createSession = vi.fn(async (input) => ({
      sessionId: 'sess-fork-max',
      agentName: input.agentName,
      workspaceDir: input.workspaceDir,
      runtime: 'pi-agent' as const,
      sessionType: 'branch' as const,
      sessionKind: input.sessionKind ?? ('task' as const),
      parentSessionId: input.parentSessionId ?? null,
      visibility: input.visibility ?? ('hidden' as const),
      purpose: input.purpose,
      title: input.title,
      toolCallMode: input.toolCallMode,
      effectiveModel: input.effectiveModel,
      effectiveModelVariant: input.effectiveModelVariant,
      effectiveModelThinking: input.effectiveModelThinking,
      archived: false,
      status: 'idle' as const,
      createdAtMs: 5_000,
      updatedAtMs: 5_000,
    }));
    const service = new ForkService({
      boundary: {} as never,
      sessions: {
        get: async () => parent,
        create: createSession,
        update: vi.fn(),
        delete: vi.fn(),
      },
      display: {
        list: vi.fn(async () => []),
        copyPrefix: vi.fn(async () => undefined),
        appendForkOrigin: vi.fn(async () => undefined),
        deleteSession: vi.fn(async () => undefined),
      },
      history: {
        fork: vi.fn(async () => ({ historyRevision: 'rev-1' })),
      },
      operations: { get: vi.fn(async () => undefined), put: vi.fn(async () => undefined) },
      activeTurnPrefixes,
      sessionDataVersion: 3,
    });

    const { child } = await service.forkTaskSession({
      operationId: 'op-fork-max',
      parentSessionId: parent.sessionId,
      parentTurnId: 'turn-max-1',
      title: 'Check max effort parity',
    });

    expect(child.effectiveModel).toBe('minimax/MiniMax-M4');
    expect(child.effectiveModelThinking).toEqual({ effort: 'max' });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        effectiveModel: 'minimax/MiniMax-M4',
        effectiveModelThinking: { effort: 'max' },
      }),
    );

    // Regression: task-agent binding capture must keep the forked child's pinned turn model/effort
    // rather than clobbering it with stale parent session defaults (e.g. parent config effort=medium).
    const sources = modelSources({
      config: {} as never,
      historical: false,
      profile: { configSelection: undefined } as never,
      session: {
        ...child,
        effectiveModel: 'minimax/MiniMax-M4',
        effectiveModelThinking: { effort: 'low' },
      },
      parent: {
        ...parent,
        effectiveModel: 'minimax/MiniMax-M4',
        effectiveModelThinking: { effort: 'medium' },
      },
      legacyTaskCapture: false,
    });
    expect(sources).toEqual([
      {
        source: 'session-requested-model',
        selection: {
          model: 'minimax/MiniMax-M4',
          variant: 'thinking',
          effort: 'low',
        },
        requireCatalog: false,
      },
    ]);
  });
});
