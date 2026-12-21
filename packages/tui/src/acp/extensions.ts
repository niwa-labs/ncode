import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import * as acp from '@agentclientprotocol/sdk';

import { pendingQuestionnaireForTurn } from '../application/pending-questionnaire.js';
import type { GlobalThreadGoal } from '@mavis/shared/global-events';
import type { TuiDelegationSnapshot, TuiSession } from '../runtime/port.js';
import { projectTuiAcpHistoryMessage } from './history-updates.js';
import type { TuiAcpRuntime } from './runtime.js';
import { readTuiAcpSessionTools } from './tool-policy.js';
import {
  ACP_SIDE_QUESTION_METHOD,
  MCODE_SIDE_QUESTION_METHOD,
  parseSideQuestionRequest,
  type TuiAcpSideQuestionResponse,
} from './side-question.js';
import { TuiAcpUpdateProjector } from './updates.js';

export const TUI_ACP_EXTENSION_VERSION = 1;
const DELEGATION_TRANSCRIPT_DEFAULT_LIMIT = 50;
const DELEGATION_TRANSCRIPT_MAX_LIMIT = 100;

const TUI_ACP_GOAL_METHODS = [
  'mcode/session/goal/get',
  'mcode/session/goal/create',
  'mcode/session/goal/patch',
  'mcode/session/goal/clear',
] as const;

export const TUI_ACP_EXTENSION_METHODS = [
  'session/activate',
  'session/history',
  'mcode/session/activate',
  'mcode/session/steer',
  MCODE_SIDE_QUESTION_METHOD,
  'mcode/session/queue/list',
  'mcode/session/queue/enqueue',
  'mcode/session/queue/update',
  'mcode/session/queue/delete',
  'mcode/session/queue/steer',
  'mcode/session/turn_status',
  'mcode/session/turn_result',
  'mcode/session/tools',
  ...TUI_ACP_GOAL_METHODS,
  'mcode/session/delegation/get',
  'mcode/session/delegation/stop',
  'mcode/session/delegation/message',
  'mcode/session/delegation/transcript',
] as const;

export const TUI_ACP_EXTENSION_NOTIFICATIONS = [
  'mcode/session/current_session_update',
  'mcode/session/queue_update',
  'mcode/session/goal_update',
  'mcode/session/delegation_update',
] as const;

export const TUI_ACP_GOAL_CAPABILITIES = {
  version: 1,
  perGoalLimits: ['tokenBudget', 'turnBudget', 'timeBudgetSeconds'],
  verifyCommand: true,
  verificationModes: ['none', 'evaluator', 'subagent'],
  promptMetaKeys: ['minimax-code/goal', 'ncode/goal'],
  deferKickoff: true,
  pauseOnRestart: true,
  cancelPausesGoal: true,
} as const;

export const ACP_GOAL_PROMPT_META_KEYS = ['minimax-code/goal', 'ncode/goal'] as const;

export function tuiAcpGoalCapabilities(): {
  readonly version: 1;
  readonly perGoalLimits: string[];
  readonly verifyCommand: true;
  readonly verificationModes: string[];
  readonly promptMetaKeys: string[];
  readonly deferKickoff: true;
  readonly pauseOnRestart: true;
  readonly cancelPausesGoal: true;
} {
  return {
    version: TUI_ACP_GOAL_CAPABILITIES.version,
    perGoalLimits: [...TUI_ACP_GOAL_CAPABILITIES.perGoalLimits],
    verifyCommand: TUI_ACP_GOAL_CAPABILITIES.verifyCommand,
    verificationModes: [...TUI_ACP_GOAL_CAPABILITIES.verificationModes],
    promptMetaKeys: [...TUI_ACP_GOAL_CAPABILITIES.promptMetaKeys],
    deferKickoff: TUI_ACP_GOAL_CAPABILITIES.deferKickoff,
    pauseOnRestart: TUI_ACP_GOAL_CAPABILITIES.pauseOnRestart,
    cancelPausesGoal: TUI_ACP_GOAL_CAPABILITIES.cancelPausesGoal,
  };
}

export function tuiAcpExtensionCapabilities(runtime: Pick<TuiAcpRuntime, 'isGoalEnabled'>): {
  readonly methods: readonly string[];
  readonly notifications: readonly string[];
} {
  const goalEnabled = runtime.isGoalEnabled();
  return {
    methods: goalEnabled
      ? TUI_ACP_EXTENSION_METHODS
      : TUI_ACP_EXTENSION_METHODS.filter(
          (method) => !TUI_ACP_GOAL_METHODS.some((goalMethod) => goalMethod === method),
        ),
    notifications: goalEnabled
      ? TUI_ACP_EXTENSION_NOTIFICATIONS
      : TUI_ACP_EXTENSION_NOTIFICATIONS.filter(
          (notification) => notification !== 'mcode/session/goal_update',
        ),
  };
}

export type TuiAcpPromptState = 'stopping' | 'steerable' | 'waiting' | 'none';

export interface RegisterTuiAcpExtensionsOptions {
  readonly app: acp.AgentApp;
  readonly runtime: TuiAcpRuntime;
  readonly resolveSession: (sessionId: string) => TuiSession | undefined;
  /**
   * Whether an attached ACP Session has no Runtime Session yet: session/new only reserves the
   * ID. Reads answer with the empty state such a Session has instead of creating it.
   */
  readonly isRuntimeSessionPending?: (sessionId: string) => boolean;
  /** Creates the Runtime Session of a pending ACP Session before a method changes its state. */
  readonly ensureRuntimeSession?: (sessionId: string) => Promise<void>;
  readonly activateSession: (sessionId: string) => void;
  readonly extensionNotificationsEnabled: () => boolean;
  readonly activePromptTurnId: (sessionId: string) => string | undefined;
  /** Distinguishes a questionnaire-waiting prompt from a cancelled prompt that is stopping. */
  readonly activePromptState?: (sessionId: string) => TuiAcpPromptState;
  /** Whether a Runtime Turn was started by the last ACP prompt of this Session (or its continuations). */
  readonly isLastPromptTurn?: (sessionId: string, turnId: string) => boolean;
  readonly askSideQuestion?: (
    sessionId: string,
    question: string,
    signal: AbortSignal,
  ) => Promise<TuiAcpSideQuestionResponse>;
  readonly createRequestId?: () => string;
}

export function registerTuiAcpExtensions(options: RegisterTuiAcpExtensionsOptions): void {
  const createRequestId = options.createRequestId ?? randomUUID;
  const resolve = (sessionId: string) => requireSession(options.resolveSession, sessionId);
  const isPending = (sessionId: string) => options.isRuntimeSessionPending?.(sessionId) === true;
  const ensureIfPending = async (sessionId: string): Promise<void> => {
    if (isPending(sessionId)) {
      await options.ensureRuntimeSession?.(sessionId);
    }
  };
  const resolveForWrite = async (sessionId: string) => {
    resolve(sessionId);
    await options.ensureRuntimeSession?.(sessionId);
    return resolve(sessionId);
  };
  /**
   * Durable session resolution for the queue family. Queue operations are
   * session-id operations against the Runtime's durable queue — they must
   * not depend on THIS process's ACP attachment map: a follow_up
   * integration (or a client after reconnect) enqueues into a session that
   * was created by another process or resumed elsewhere. Resolve the
   * attachment first (cheap, already authorized by load), then fall back to
   * the Runtime's durable record; only a session unknown to the Runtime is
   * a Resource not found. Mirrors the attachment-free semantics of
   * `mcode/session/steer` in this same file.
   */
  const resolvePersisted = async (sessionId: string): Promise<TuiSession> => {
    const attached = options.resolveSession(sessionId);
    if (attached) return attached;
    try {
      return await options.runtime.getSession(sessionId);
    } catch {
      throw acp.RequestError.resourceNotFound(sessionId);
    }
  };
  const requireGoalEnabled = () => {
    if (!options.runtime.isGoalEnabled()) {
      throw acp.RequestError.invalidParams(
        undefined,
        'Goal extensions are disabled by the Runtime feature configuration.',
      );
    }
  };
  const activateSession = async (sessionId: string, client: acp.AgentContext) => {
    resolve(sessionId);
    options.activateSession(sessionId);
    if (options.extensionNotificationsEnabled()) {
      await client
        .notify('mcode/session/current_session_update', { sessionId })
        .catch(() => undefined);
    }
    return { sessionId };
  };

  options.app.onRequest('session/activate', parseSessionRequest, ({ params, client }) =>
    activateSession(params.sessionId, client),
  );
  options.app.onRequest('mcode/session/activate', parseSessionRequest, ({ params, client }) =>
    activateSession(params.sessionId, client),
  );

  if (options.askSideQuestion) {
    const runSideQuestion = options.askSideQuestion;
    options.app.onRequest(
      ACP_SIDE_QUESTION_METHOD,
      parseSideQuestionRequest,
      ({ params, signal }) => runSideQuestion(params.sessionId, params.question, signal),
    );
    options.app.onRequest(
      MCODE_SIDE_QUESTION_METHOD,
      parseSideQuestionRequest,
      ({ params, signal }) => runSideQuestion(params.sessionId, params.question, signal),
    );
  }

  options.app.onRequest('mcode/session/steer', parseTextRequest, async ({ params }) => {
    resolve(params.sessionId);
    const steerViaRuntime = async (
      input: Parameters<TuiAcpRuntime['steer']>[0],
    ): Promise<Awaited<ReturnType<TuiAcpRuntime['steer']>>> => {
      try {
        // The Turn constraint travels as DATA (expectActiveTurnId), not as the
        // preDelivery callback: in daemon mode this input crosses a JSON wire
        // where a function is silently dropped, and the daemon then dies on
        // `preDelivery.accept is not a function` — the steer never arrives.
        // The runtime enforces the pin where the active Turn actually lives.
        return await options.runtime.steer(input);
      } catch (error) {
        // Surface WHY the steer was not delivered instead of the connection
        // layer's bare "Internal error". Class identity is lost over the wire,
        // so the refusal is recognized by its stable error name.
        const cause = error instanceof Error ? error.message : String(error);
        const remoteName = (error as { readonly errorName?: unknown }).errorName;
        const errorName =
          typeof remoteName === 'string' ? remoteName : error instanceof Error ? error.name : '';
        if (errorName === 'ConversationTurnRejectedError') {
          throw acp.RequestError.invalidParams(
            undefined,
            `Steering was not delivered to the active ACP prompt Turn: ${cause}`,
          );
        }
        throw acp.RequestError.internalError(undefined, cause);
      }
    };
    const unexpectedSteerResultError = (
      result: Awaited<ReturnType<TuiAcpRuntime['steer']>>,
    ): acp.RequestError => {
      if (result.mode === 'activated') {
        if (typeof result.completion?.catch === 'function') {
          void result.completion.catch(() => undefined);
        }
        return acp.RequestError.invalidParams(
          undefined,
          'Steering cannot activate a new Turn for an ACP prompt.',
        );
      }
      return acp.RequestError.invalidParams(
        undefined,
        'The steer result did not match the active ACP prompt Turn.',
      );
    };
    const expectedTurnId = options.activePromptTurnId(params.sessionId);
    if (expectedTurnId) {
      const result = await steerViaRuntime({
        sessionId: params.sessionId,
        source: 'api',
        message: { content: params.text },
        producerId: 'mcode-acp',
        idempotencyKey: params.clientRequestId ?? createRequestId(),
        expectActiveTurnId: expectedTurnId,
      });
      // The durable receipt is the AUTHORITATIVE answer to a replayed
      // clientRequestId: its original Turn may since have finished or been
      // superseded, so a duplicate reports that Turn as-is instead of
      // matching the currently active one. Only a NEW delivery ('steered')
      // must join the Turn this prompt pinned.
      if (
        result.mode === 'activated' ||
        (result.mode !== 'duplicate' && result.turnId !== expectedTurnId)
      ) {
        throw unexpectedSteerResultError(result);
      }
      return { turnId: result.turnId, mode: result.mode };
    }
    if (!params.clientRequestId || isPending(params.sessionId)) {
      throw await inactiveSteerRequestError(options, params.sessionId);
    }
    // No admitted prompt Turn for a NEW delivery — but a replayed
    // clientRequestId is answered by its durable receipt, which outlives the
    // prompt and its Turn (finished Turn, later Turn, reconnected client).
    // Probe the receipt read-only (receiptLookupOnly can neither deliver nor
    // activate a Turn); with no receipt the request is still refused and
    // consumes nothing.
    try {
      const probed = await steerViaRuntime({
        sessionId: params.sessionId,
        source: 'api',
        message: { content: params.text },
        producerId: 'mcode-acp',
        idempotencyKey: params.clientRequestId,
        receiptLookupOnly: true,
      });
      if (probed.mode !== 'duplicate') throw unexpectedSteerResultError(probed);
      return { turnId: probed.turnId, mode: probed.mode };
    } catch (error) {
      const busy = await maybeBusySteerRequestError(options, params.sessionId);
      if (busy) throw busy;
      throw error;
    }
  });

  options.app.onRequest('mcode/session/queue/list', parseSessionRequest, async ({ params }) => {
    if (isPending(params.sessionId)) return { items: [] };
    await resolvePersisted(params.sessionId);
    return { items: await options.runtime.listQueuedMessages(params.sessionId) };
  });

  options.app.onRequest('mcode/session/queue/enqueue', parseTextRequest, async ({ params }) => {
    await ensureIfPending(params.sessionId);
    await resolvePersisted(params.sessionId);
    return options.runtime.enqueueMessage(params.sessionId, params.text);
  });

  options.app.onRequest('mcode/session/queue/update', parseQueueTextRequest, async ({ params }) => {
    if (isPending(params.sessionId)) return { item: null };
    await resolvePersisted(params.sessionId);
    return {
      item:
        (await options.runtime.updateQueuedMessageContent(
          params.sessionId,
          params.itemId,
          params.text,
        )) ?? null,
    };
  });

  options.app.onRequest('mcode/session/queue/delete', parseQueueItemRequest, async ({ params }) => {
    if (isPending(params.sessionId)) return { item: null };
    await resolvePersisted(params.sessionId);
    return {
      item: (await options.runtime.deleteQueuedMessage(params.sessionId, params.itemId)) ?? null,
    };
  });

  options.app.onRequest('mcode/session/queue/steer', parseQueueItemRequest, async ({ params }) => {
    await ensureIfPending(params.sessionId);
    await resolvePersisted(params.sessionId);
    return options.runtime.steerQueuedMessage(params.sessionId, params.itemId);
  });

  // Durable liveness probe (incident 2026-11-15: a kagero run sat six
  // minutes on "active" with zero wire events and no cheap way to tell a
  // thinking model from a stalled stream). Resolves the session like the
  // queue family — an integrator polls THIS after a resume, on a session
  // another process created — and answers with the admitted active Turn,
  // the latest durable turn activity, and the queue depth in one read.
  options.app.onRequest('mcode/session/turn_status', parseSessionRequest, async ({ params }) => {
    if (isPending(params.sessionId)) {
      return {
        activeTurn: null,
        latestActivity: null,
        queue: { pendingCount: 0, paused: false },
      };
    }
    await resolvePersisted(params.sessionId);
    const [turnStatus, queue] = await Promise.all([
      options.runtime.getTurnStatus?.(params.sessionId),
      options.runtime.getQueueSnapshot(params.sessionId),
    ]);
    return {
      activeTurn: turnStatus?.activeTurn ?? null,
      latestActivity: turnStatus?.latestActivity ?? null,
      queue: { pendingCount: queue.pendingCount, paused: queue.paused },
    };
  });

  options.app.onRequest('mcode/session/turn_result', (value) => {
    const record = requireRecord(value);
    return {
      sessionId: requireText(record.sessionId, 'sessionId'),
      turnId: requireText(record.turnId, 'turnId'),
    };
  }, async ({ params }) => {
    if (isPending(params.sessionId)) return { status: 'missing' };
    const session = await resolvePersisted(params.sessionId);
    const status = await options.runtime.getTurnStatus?.(params.sessionId, params.turnId);
    const activity = status?.latestActivity;
    if (activity?.turnId !== params.turnId) return { status: 'missing' };
    if (!activity.outcome) return { status: 'pending' };
    if (activity.outcome === 'failed') {
      return { status: 'failed', reason: activity.failureReason ?? null };
    }
    if (activity.outcome === 'aborted') return { status: 'aborted' };
    if (await pendingQuestionnaireForTurn(options.runtime, params.sessionId, params.turnId, session.agentName)) {
      return { status: 'pending' };
    }
    const answer = await readCommittedTurnAnswer(options.runtime, params.sessionId, params.turnId);
    return { status: 'completed', answer };
  });

  // The built-in tool surface of one Session: the stable catalog (name +
  // source) and the effective set its policy keeps. Read-only; the policy
  // itself rides session/new|load|resume `_meta["minimax-code/toolPolicy"]`.
  options.app.onRequest('mcode/session/tools', parseSessionRequest, async ({ params }) => {
    const session = resolve(params.sessionId);
    return readTuiAcpSessionTools(options.runtime, session.sessionId);
  });

  options.app.onRequest('mcode/session/goal/get', parseSessionRequest, async ({ params }) => {
    requireGoalEnabled();
    resolve(params.sessionId);
    if (isPending(params.sessionId)) return { goal: null };
    return { goal: (await options.runtime.getGoal(params.sessionId)) ?? null };
  });

  options.app.onRequest('mcode/session/goal/create', parseGoalCreateRequest, async ({ params }) => {
    requireGoalEnabled();
    await resolveForWrite(params.sessionId);
    try {
      return {
        goal: await options.runtime.createGoal({
          sessionId: params.sessionId,
          objective: params.objective,
          ...(params.tokenBudget !== undefined ? { tokenBudget: params.tokenBudget } : {}),
          ...(params.turnBudget !== undefined ? { turnBudget: params.turnBudget } : {}),
          ...(params.timeBudgetSeconds !== undefined
            ? { timeBudgetSeconds: params.timeBudgetSeconds }
            : {}),
          ...(params.verifyCommand !== undefined ? { verifyCommand: params.verifyCommand } : {}),
          ...(params.verifyTimeoutSeconds !== undefined
            ? { verifyTimeoutSeconds: params.verifyTimeoutSeconds }
            : {}),
          ...(params.verificationMode !== undefined
            ? { verificationMode: params.verificationMode }
            : {}),
          ...(params.deferKickoff !== undefined ? { deferKickoff: params.deferKickoff } : {}),
        }),
      };
    } catch (error) {
      throw mapGoalRpcError(error);
    }
  });

  options.app.onRequest('mcode/session/goal/patch', parseGoalPatchRequest, async ({ params }) => {
    requireGoalEnabled();
    await resolveForWrite(params.sessionId);
    try {
      return {
        goal: await options.runtime.patchGoal(params.sessionId, {
          ...(params.status !== undefined ? { status: params.status } : {}),
          ...(params.objective !== undefined ? { objective: params.objective } : {}),
          ...(params.tokenBudget !== undefined ? { tokenBudget: params.tokenBudget } : {}),
          ...(params.turnBudget !== undefined ? { turnBudget: params.turnBudget } : {}),
          ...(params.timeBudgetSeconds !== undefined
            ? { timeBudgetSeconds: params.timeBudgetSeconds }
            : {}),
          ...(params.verifyCommand !== undefined ? { verifyCommand: params.verifyCommand } : {}),
          ...(params.verifyTimeoutSeconds !== undefined
            ? { verifyTimeoutSeconds: params.verifyTimeoutSeconds }
            : {}),
          ...(params.verificationMode !== undefined
            ? { verificationMode: params.verificationMode }
            : {}),
        }),
      };
    } catch (error) {
      throw mapGoalRpcError(error);
    }
  });

  options.app.onRequest('mcode/session/goal/clear', parseSessionRequest, async ({ params }) => {
    requireGoalEnabled();
    resolve(params.sessionId);
    if (isPending(params.sessionId)) return { cleared: false };
    try {
      return { cleared: await options.runtime.clearGoal(params.sessionId) };
    } catch (error) {
      if (isGoalNotFoundError(error)) return { cleared: false };
      throw mapGoalRpcError(error);
    }
  });

  /** A delegated agent is addressed through an attached Session of the same delegation tree. */
  const requireDelegatedAgent = async (sessionId: string, targetSessionId: string) => {
    const session = resolve(sessionId);
    const rootSessionId = isPending(sessionId)
      ? session.sessionId
      : await resolveRootSessionId(options.runtime, session);
    const snapshot = isPending(sessionId)
      ? emptyDelegationSnapshot(rootSessionId)
      : await options.runtime.getDelegationSnapshot(rootSessionId);
    if (!snapshot.members.some((member) => member.sessionId === targetSessionId)) {
      throw acp.RequestError.invalidParams(
        undefined,
        `targetSessionId ${targetSessionId} is not a delegated agent of root Session ${rootSessionId}.`,
      );
    }
    return rootSessionId;
  };

  options.app.onRequest(
    'mcode/session/delegation/get',
    parseDelegationTreeRequest,
    async ({ params }) => {
      const session = resolve(params.sessionId);
      if (isPending(params.sessionId)) {
        return { snapshot: emptyDelegationSnapshot(session.sessionId) };
      }
      const rootSessionId = await resolveRootSessionId(options.runtime, session);
      return { snapshot: await options.runtime.getDelegationSnapshot(rootSessionId) };
    },
  );

  options.app.onRequest(
    'mcode/session/delegation/stop',
    parseDelegationStopRequest,
    async ({ params }) => {
      if (params.targetSessionId === undefined) {
        const session = await resolveForWrite(params.sessionId);
        const rootSessionId = await resolveRootSessionId(options.runtime, session);
        return { receipt: await options.runtime.stopDelegation(rootSessionId) };
      }
      const rootSessionId = await requireDelegatedAgent(params.sessionId, params.targetSessionId);
      return {
        receipt: await options.runtime.stopDelegation(rootSessionId, {
          targetSessionId: params.targetSessionId,
        }),
      };
    },
  );

  options.app.onRequest(
    'mcode/session/delegation/message',
    parseDelegationMessageRequest,
    async ({ params }) => {
      await requireDelegatedAgent(params.sessionId, params.targetSessionId);
      const noRunningTurn = () =>
        acp.RequestError.invalidParams(
          undefined,
          'The delegated agent has no running Turn to receive this message.',
        );
      // Like `mcode/session/steer`: join the running Turn only. Starting a Turn here would
      // bypass the delegation that owns the agent, so its parent would never get the answer.
      // Check first: steering an idle Session admits a Turn before delivery runs.
      const activeRun = await options.runtime.getActiveRun(params.targetSessionId);
      if (!activeRun.turnId || !activeRun.actions.steer) throw noRunningTurn();
      let result: Awaited<ReturnType<TuiAcpRuntime['steer']>>;
      try {
        // Use wire-safe expectActiveTurnId (not in-process preDelivery) so the
        // Turn pin survives the daemon JSON wire without stripping functions.
        result = await options.runtime.steer({
          sessionId: params.targetSessionId,
          source: 'api',
          message: { content: params.text },
          producerId: 'mcode-acp',
          idempotencyKey: params.clientRequestId ?? createRequestId(),
          expectActiveTurnId: activeRun.turnId,
        });
      } catch (error) {
        const remoteName = (error as { readonly errorName?: unknown } | null)?.errorName;
        const errorName =
          typeof remoteName === 'string' ? remoteName : error instanceof Error ? error.name : '';
        if (errorName === 'ConversationTurnRejectedError' || isAbortError(error)) {
          throw noRunningTurn();
        }
        throw error;
      }
      if (result.mode === 'activated') {
        if (typeof result.completion?.catch === 'function') {
          void result.completion.catch(() => undefined);
        }
        throw noRunningTurn();
      }
      return { targetSessionId: params.targetSessionId, turnId: result.turnId, mode: result.mode };
    },
  );

  options.app.onRequest(
    'mcode/session/delegation/transcript',
    parseDelegationTranscriptRequest,
    async ({ params }) => {
      await requireDelegatedAgent(params.sessionId, params.targetSessionId);
      const page = await options.runtime.listMessagePage(params.targetSessionId, {
        limit: params.limit ?? DELEGATION_TRANSCRIPT_DEFAULT_LIMIT,
        ...(params.before ? { before: params.before } : {}),
      });
      const projector = new TuiAcpUpdateProjector();
      const updates: acp.SessionUpdate[] = [];
      for (const message of page.messages) {
        updates.push(...(await projectTuiAcpHistoryMessage(message, projector)));
      }
      return {
        targetSessionId: params.targetSessionId,
        updates,
        hasMore: page.hasMore,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    },
  );
}

export function supportsTuiAcpExtensionNotifications(
  capabilities: acp.ClientCapabilities,
): boolean {
  const extension = capabilities._meta?.['minimax-code/extensions'];
  return (
    extension === true ||
    (isRecord(extension) &&
      extension.version === TUI_ACP_EXTENSION_VERSION &&
      extension.notifications === true)
  );
}

export async function resolveRootSessionId(
  runtime: Pick<TuiAcpRuntime, 'getSession'>,
  session: TuiSession,
): Promise<string> {
  let current = session;
  const visited = new Set<string>();
  while (current.parentSessionId) {
    if (visited.has(current.sessionId)) {
      throw acp.RequestError.internalError(undefined, 'Session parent chain contains a cycle.');
    }
    visited.add(current.sessionId);
    current = await runtime.getSession(current.parentSessionId);
  }
  return current.sessionId;
}

async function readCommittedTurnAnswer(
  runtime: TuiAcpRuntime,
  sessionId: string,
  turnId: string,
): Promise<string | null> {
  let before: string | undefined;
  for (;;) {
    const page = await runtime.listMessagePage(sessionId, {
      limit: 100,
      ...(before ? { before } : {}),
    });
    const lastAssistant = page.messages.findLast(
      (message) =>
        message.turnId === turnId &&
        message.role === 'assistant' &&
        (message.kind === undefined || message.kind === 'final' || message.kind === 'preamble'),
    );
    if (lastAssistant) {
      const final =
        lastAssistant.kind === 'final' ||
        ['stop', 'end_turn', 'stop_sequence'].includes(lastAssistant.finishReason ?? '');
      if (!final || lastAssistant.kind === 'preamble' || lastAssistant.toolCalls?.length) {
        return null;
      }
      return lastAssistant.content?.trim() ? lastAssistant.content : null;
    }
    if (!page.hasMore || !page.nextCursor || page.nextCursor === before) return null;
    before = page.nextCursor;
  }
}

/** A Session that was never written has no delegated agents. */
function emptyDelegationSnapshot(rootSessionId: string): TuiDelegationSnapshot {
  return { schemaVersion: 1, rootSessionId, members: [] };
}

function requireSession(
  resolveSession: (sessionId: string) => TuiSession | undefined,
  sessionId: string,
): TuiSession {
  const session = resolveSession(sessionId);
  if (!session) throw acp.RequestError.resourceNotFound(sessionId);
  return session;
}

function parseSessionRequest(value: unknown): { sessionId: string } {
  const record = requireRecord(value);
  return { sessionId: requireText(record.sessionId, 'sessionId') };
}

/**
 * Delegation methods act on a tree or on one named member, so a field they do not read must
 * fail instead of being answered for a different target.
 */
function requireDelegationParams(
  value: unknown,
  supported: readonly string[],
): Record<string, unknown> {
  const record = requireRecord(value);
  for (const key of Object.keys(record)) {
    if (key !== '_meta' && !supported.includes(key)) {
      throw acp.RequestError.invalidParams(undefined, `${key} is not supported by this method.`);
    }
  }
  return record;
}

function parseDelegationTreeRequest(value: unknown): { sessionId: string } {
  const record = requireDelegationParams(value, ['sessionId']);
  return { sessionId: requireText(record.sessionId, 'sessionId') };
}

function parseDelegationStopRequest(value: unknown): {
  sessionId: string;
  targetSessionId?: string;
} {
  const record = requireDelegationParams(value, ['sessionId', 'targetSessionId']);
  return {
    sessionId: requireText(record.sessionId, 'sessionId'),
    ...(record.targetSessionId === undefined
      ? {}
      : { targetSessionId: requireText(record.targetSessionId, 'targetSessionId') }),
  };
}

function parseDelegationMessageRequest(value: unknown): {
  sessionId: string;
  targetSessionId: string;
  text: string;
  clientRequestId?: string;
} {
  const record = requireDelegationParams(value, [
    'sessionId',
    'targetSessionId',
    'text',
    'clientRequestId',
  ]);
  return {
    sessionId: requireText(record.sessionId, 'sessionId'),
    targetSessionId: requireText(record.targetSessionId, 'targetSessionId'),
    text: requireMessageText(record.text, 'text'),
    ...(record.clientRequestId === undefined
      ? {}
      : { clientRequestId: requireText(record.clientRequestId, 'clientRequestId') }),
  };
}

function parseDelegationTranscriptRequest(value: unknown): {
  sessionId: string;
  targetSessionId: string;
  limit?: number;
  before?: string;
} {
  const record = requireDelegationParams(value, [
    'sessionId',
    'targetSessionId',
    'limit',
    'before',
  ]);
  const limit = record.limit;
  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit <= 0 ||
      limit > DELEGATION_TRANSCRIPT_MAX_LIMIT)
  ) {
    throw acp.RequestError.invalidParams(
      undefined,
      `limit must be an integer from 1 to ${DELEGATION_TRANSCRIPT_MAX_LIMIT}.`,
    );
  }
  return {
    sessionId: requireText(record.sessionId, 'sessionId'),
    targetSessionId: requireText(record.targetSessionId, 'targetSessionId'),
    ...(limit === undefined ? {} : { limit }),
    ...(record.before === undefined ? {} : { before: requireText(record.before, 'before') }),
  };
}

function parseTextRequest(value: unknown): {
  sessionId: string;
  text: string;
  clientRequestId?: string;
} {
  const record = requireRecord(value);
  const text = requireMessageText(record.text, 'text');
  return {
    sessionId: requireText(record.sessionId, 'sessionId'),
    text,
    ...(record.clientRequestId === undefined
      ? {}
      : { clientRequestId: requireText(record.clientRequestId, 'clientRequestId') }),
  };
}

function parseQueueItemRequest(value: unknown): { sessionId: string; itemId: string } {
  const record = requireRecord(value);
  return {
    sessionId: requireText(record.sessionId, 'sessionId'),
    itemId: requireText(record.itemId, 'itemId'),
  };
}

function parseQueueTextRequest(value: unknown): {
  sessionId: string;
  itemId: string;
  text: string;
} {
  return {
    ...parseQueueItemRequest(value),
    text: requireMessageText(requireRecord(value).text, 'text'),
  };
}

export interface ParsedAcpPromptGoal {
  readonly objective: string;
  readonly tokenBudget?: number | null;
  readonly turnBudget?: number | null;
  readonly timeBudgetSeconds?: number | null;
  readonly verifyCommand?: string | null;
  readonly verifyTimeoutSeconds?: number | null;
  readonly verificationMode?: GlobalThreadGoal['verificationMode'];
}

export function hasAcpPromptGoalMeta(meta: unknown): boolean {
  if (!isRecord(meta)) return false;
  return (
    meta[ACP_GOAL_PROMPT_META_KEYS[0]] !== undefined ||
    meta[ACP_GOAL_PROMPT_META_KEYS[1]] !== undefined
  );
}

export function parseAcpPromptGoalMeta(
  meta: unknown,
  fallbackObjective: string,
): ParsedAcpPromptGoal | undefined {
  if (!isRecord(meta)) return undefined;
  const primary = meta[ACP_GOAL_PROMPT_META_KEYS[0]];
  const alias = meta[ACP_GOAL_PROMPT_META_KEYS[1]];
  if (primary === undefined && alias === undefined) return undefined;
  if (primary !== undefined && alias !== undefined && !isDeepStrictEqual(primary, alias)) {
    throw acp.RequestError.invalidParams(
      undefined,
      'Conflicting Goal metadata keys: minimax-code/goal and ncode/goal must match.',
    );
  }
  const raw = primary !== undefined ? primary : alias;
  if (!isRecord(raw)) {
    throw acp.RequestError.invalidParams(
      undefined,
      'Prompt Goal metadata must be an object.',
    );
  }
  const objective =
    raw.objective === undefined
      ? requireText(fallbackObjective, 'objective')
      : requireText(raw.objective, 'objective');
  return {
    objective,
    ...parseGoalLimitAndVerificationFields(raw),
  };
}

export function mapGoalRpcError(error: unknown): acp.RequestError {
  if (error instanceof acp.RequestError) return error;
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'Goal request failed.';
  const record = isRecord(error) ? error : undefined;
  const rawCode = record?.code;
  const code = typeof rawCode === 'string' ? rawCode : undefined;
  const rawStatus = record?.status ?? record?.statusCode;
  const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus) ? rawStatus : undefined;
  const data =
    code !== undefined || status !== undefined
      ? {
          ...(code !== undefined ? { code } : {}),
          ...(status !== undefined ? { status } : {}),
        }
      : undefined;
  return acp.RequestError.internalError(data, message);
}

function parseGoalLimitAndVerificationFields(record: Record<string, unknown>): {
  tokenBudget?: number | null;
  turnBudget?: number | null;
  timeBudgetSeconds?: number | null;
  verifyCommand?: string | null;
  verifyTimeoutSeconds?: number | null;
  verificationMode?: GlobalThreadGoal['verificationMode'];
} {
  return {
    ...(record.tokenBudget === undefined
      ? {}
      : { tokenBudget: optionalPositiveInt(record.tokenBudget, 'tokenBudget') }),
    ...(record.turnBudget === undefined
      ? {}
      : { turnBudget: optionalPositiveInt(record.turnBudget, 'turnBudget') }),
    ...(record.timeBudgetSeconds === undefined
      ? {}
      : { timeBudgetSeconds: optionalPositiveInt(record.timeBudgetSeconds, 'timeBudgetSeconds') }),
    ...(record.verifyCommand === undefined
      ? {}
      : { verifyCommand: optionalVerifyCommand(record.verifyCommand) }),
    ...(record.verifyTimeoutSeconds === undefined
      ? {}
      : {
          verifyTimeoutSeconds: optionalPositiveInt(
            record.verifyTimeoutSeconds,
            'verifyTimeoutSeconds',
          ),
        }),
    ...(record.verificationMode === undefined
      ? {}
      : { verificationMode: optionalVerificationMode(record.verificationMode) }),
  };
}

function parseGoalCreateRequest(value: unknown): {
  sessionId: string;
  objective: string;
  tokenBudget?: number | null;
  turnBudget?: number | null;
  timeBudgetSeconds?: number | null;
  verifyCommand?: string | null;
  verifyTimeoutSeconds?: number | null;
  verificationMode?: GlobalThreadGoal['verificationMode'];
  deferKickoff?: boolean;
} {
  const record = requireRecord(value);
  const deferKickoff = record.deferKickoff;
  if (deferKickoff !== undefined && typeof deferKickoff !== 'boolean') {
    throw acp.RequestError.invalidParams(undefined, 'deferKickoff must be a boolean.');
  }
  return {
    sessionId: requireText(record.sessionId, 'sessionId'),
    objective: requireText(record.objective, 'objective'),
    ...parseGoalLimitAndVerificationFields(record),
    ...(deferKickoff === undefined ? {} : { deferKickoff }),
  };
}

const GOAL_STATUSES = [
  'active',
  'paused',
  'blocked',
  'complete',
  'budget_limited',
  'usage_limited',
] as const;
type GoalStatus = (typeof GOAL_STATUSES)[number];

const GOAL_VERIFICATION_MODES = ['none', 'evaluator', 'subagent'] as const;

function parseGoalPatchRequest(value: unknown): {
  sessionId: string;
  status?: GoalStatus;
  objective?: string;
  tokenBudget?: number | null;
  turnBudget?: number | null;
  timeBudgetSeconds?: number | null;
  verifyCommand?: string | null;
  verifyTimeoutSeconds?: number | null;
  verificationMode?: GlobalThreadGoal['verificationMode'];
} {
  const record = requireRecord(value);
  const status = record.status;
  if (status !== undefined && !GOAL_STATUSES.some((candidate) => candidate === status)) {
    throw acp.RequestError.invalidParams(undefined, 'status is not a supported Goal status.');
  }
  const patch = {
    ...(status === undefined ? {} : { status: status as GoalStatus }),
    ...(record.objective === undefined
      ? {}
      : { objective: requireText(record.objective, 'objective') }),
    ...parseGoalLimitAndVerificationFields(record),
  };
  if (Object.keys(patch).length === 0) {
    throw acp.RequestError.invalidParams(undefined, 'Goal patch must change at least one field.');
  }
  return { sessionId: requireText(record.sessionId, 'sessionId'), ...patch };
}

function isGoalNotFoundError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.code === 'GOAL_NOT_FOUND' || error.status === 404 || error.statusCode === 404;
}

function optionalPositiveInt(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw acp.RequestError.invalidParams(
      undefined,
      `${label} must be null or a positive integer.`,
    );
  }
  return value;
}

function optionalVerifyCommand(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim()) {
    throw acp.RequestError.invalidParams(
      undefined,
      'verifyCommand must be null or a non-empty string.',
    );
  }
  return value.trim();
}

function optionalVerificationMode(value: unknown): GlobalThreadGoal['verificationMode'] {
  if (value === null) return null;
  if (
    typeof value !== 'string' ||
    !GOAL_VERIFICATION_MODES.some((candidate) => candidate === value)
  ) {
    throw acp.RequestError.invalidParams(
      undefined,
      'verificationMode must be null, "none", "evaluator", or "subagent".',
    );
  }
  return value as GlobalThreadGoal['verificationMode'];
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw acp.RequestError.invalidParams(undefined, `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function requireMessageText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw acp.RequestError.invalidParams(undefined, `${label} must be a non-empty string.`);
  }
  return value;
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw acp.RequestError.invalidParams(undefined, 'Extension params must be an object.');
  }
  return value;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
  );
}

/**
 * Why an ACP request met a Session whose Runtime Turn it must not join or queue behind:
 * - `prompt-turn-stopping`: session/cancel stopped the prompt Turn and it has not returned yet;
 * - `prompt-turn-settling`: the cancelled prompt returned, but the Runtime still settles its Turn;
 * - `turn-wait-timeout`: a new prompt waited for an active Runtime Turn up to its bound;
 * - `turn-running-elsewhere`: another live MCode process runs the Session Turn;
 * - `runtime-busy`: the Runtime rejected the direct send because a Turn holds the Session lock;
 * - `turn-awaiting-decision`: the Session Turn waits for an answer to a questionnaire or a
 *   permission request (not retryable, see `createTuiAcpSessionAwaitingDecisionError`).
 */
export type TuiAcpSessionBusyReason =
  | 'prompt-turn-stopping'
  | 'prompt-turn-settling'
  | 'turn-wait-timeout'
  | 'turn-running-elsewhere'
  | 'runtime-busy'
  | 'turn-awaiting-decision';

/**
 * The retryable "Session busy" error ACP Clients already handle: the same -32603 message the
 * Runtime `local_session_busy` rejection produces, plus structured data. Nothing was delivered or
 * queued, so the Client may send the same content again.
 */
export function createTuiAcpSessionBusyError(
  reason: TuiAcpSessionBusyReason,
  detail: string,
): acp.RequestError {
  return acp.RequestError.internalError(
    { code: 'local_session_busy', retryable: true, reason },
    `NCode Runtime failed: Session already has an active Turn. ${detail}`,
  );
}

/**
 * The Session Turn waits for a person to answer a questionnaire or a permission request. ACP
 * forwards those only inside an active prompt (elicitation / request_permission), so a Client
 * between prompts cannot see or answer this one, and waiting or retrying cannot clear it: it is
 * not retryable. The message names the blocker instead of the generic busy text, so Clients that
 * resend on "Session already has an active Turn" do not resend into the same block.
 */
export function createTuiAcpSessionAwaitingDecisionError(): acp.RequestError {
  return acp.RequestError.internalError(
    { code: 'local_session_busy', retryable: false, reason: 'turn-awaiting-decision' },
    'NCode Runtime failed: This session is waiting for an answer to a pending question or permission request that this client cannot display. Nothing was sent; send the message again after that request is answered or dismissed.',
  );
}

export function acpBusyRequestError(reason: string, detail: string): acp.RequestError {
  return acp.RequestError.internalError(
    { code: 'local_session_busy', retryable: true, reason },
    `NCode Runtime failed: Session already has an active Turn. ${detail}`,
  );
}

export function acpDecisionBlockedRequestError(): acp.RequestError {
  return createTuiAcpSessionAwaitingDecisionError();
}

/**
 * Steering without a steerable ACP prompt Turn never falls back to the Runtime queue.
 *
 * Runtime settlement pauses the queue whenever a foreground Turn ends aborted by `user_stop` (or
 * fails) while any item is pending (execution.coordinator.ts `terminalQueuePauseCause`,
 * turn-priority-fence.ts `settledInTransaction`). ACP cannot prove a running Turn will settle
 * otherwise, and its own session/cancel is exactly a `user_stop`: one queued item would pause the
 * queue, every later direct send would be rejected as queue-paused, and ACP has no Continue to
 * resume it. A Turn this Session's prompts did not start must not get queued input either: it would
 * run outside any prompt as a hidden Turn. So only the reason differs:
 * - the cancelled prompt Turn still stopping or settling: retryable busy error, nothing queued;
 * - anything else (no prompt, a questionnaire/permission wait, a Turn of another entry): the
 *   original invalid-params rejection.
 */
async function maybeBusySteerRequestError(
  options: Pick<
    RegisterTuiAcpExtensionsOptions,
    'runtime' | 'activePromptState' | 'isLastPromptTurn'
  >,
  sessionId: string,
): Promise<acp.RequestError | undefined> {
  const state = options.activePromptState?.(sessionId) ?? 'none';
  if (state === 'stopping') {
    return createTuiAcpSessionBusyError(
      'prompt-turn-stopping',
      'The cancelled ACP prompt Turn is still stopping; nothing was queued. Send the message as a new session/prompt once the cancelled prompt returns.',
    );
  }
  if (state === 'none' && (await lastPromptTurnStillSettling(options, sessionId))) {
    return createTuiAcpSessionBusyError(
      'prompt-turn-settling',
      'The Runtime is still settling the last ACP prompt Turn; nothing was queued. Send the message as a new session/prompt; it waits for the settlement.',
    );
  }
  return undefined;
}

async function inactiveSteerRequestError(
  options: Pick<
    RegisterTuiAcpExtensionsOptions,
    'runtime' | 'activePromptState' | 'isLastPromptTurn'
  >,
  sessionId: string,
): Promise<acp.RequestError> {
  return (
    (await maybeBusySteerRequestError(options, sessionId)) ??
    acp.RequestError.invalidParams(
      undefined,
      'Steering requires an admitted, active ACP prompt Turn for this Session.',
    )
  );
}

/** The Runtime still runs a Turn that the last ACP prompt of this Session started. */
async function lastPromptTurnStillSettling(
  options: Pick<RegisterTuiAcpExtensionsOptions, 'runtime' | 'isLastPromptTurn'>,
  sessionId: string,
): Promise<boolean> {
  if (!options.isLastPromptTurn || !options.runtime.getActiveRun) return false;
  try {
    const activeRun = await options.runtime.getActiveRun(sessionId);
    // A decision-blocked Turn waits for a person, not for settlement; it keeps the plain rejection.
    return (
      activeRun.turnId !== undefined &&
      activeRun.state === 'running' &&
      options.isLastPromptTurn(sessionId, activeRun.turnId)
    );
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
