import {
  SessionActivityItemKind,
  SessionActivityState,
  type GetSessionActivityResp,
} from '@mavis/local-runtime-v2/cli-service';
import { subscriptionWaitText } from '@mavis/shared/llm-retry-event';
import { compactionProgressText } from '@mavis/shared/global-events';
import type { MavisRegion } from '@mavis/config';
import { createLogger } from '@mavis/logging';
import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';

import * as acp from '@agentclientprotocol/sdk';

import { executeTuiInteractiveTurn } from '../application/interactive-turn-delivery.js';
import { TuiLoginRequiredError, requireTuiAgentAccess } from '../application/login-gate.js';
import { TuiRunCoordinator } from '../application/run-coordinator.js';
import type { TuiRunResult } from '../application/run-coordinator.js';
import { isTuiInternalSubagentSession } from '../runtime/delegation.js';
import {
  TuiSessionPermissionModeUnsupportedError,
  type TuiPlanClientIntent,
  type TuiRuntimeEvent,
  type TuiModel,
  type TuiModelSelection,
  type TuiSession,
  type TuiSessionMcpServer,
  type TuiSessionPermissionMode,
  type TuiSessionPermissionModeOrigin,
} from '../runtime/port.js';
import type { TuiMessage, TuiStreamEvent, TuiToolCall } from '../runtime/stream-events.js';
import type { TuiAcpRuntime } from './runtime.js';
import { availableSkillCommands, executeTuiAcpCommand, TUI_ACP_AVAILABLE_COMMANDS } from './commands.js';
import {
  CONTEXT_STRATEGY_PRESETS,
  STAGE_TRACKING_MODES,
  type ContextStrategyPreset,
  type StageTrackingMode,
} from '@mavis/protocol/local';
import {
  ACP_CONFIG_CONTEXT_MODE,
  ACP_CONFIG_MODEL,
  ACP_CONFIG_PERMISSION_MODE,
  ACP_CONFIG_STAGES,
  ACP_CONFIG_THINKING_EFFORT,
  ACP_MODE_DEFAULT,
  ACP_MODE_PLAN,
  getTuiAcpSessionControlState,
  parseModelConfigValue,
  usageUpdate,
} from './control-state.js';
import {
  acpBusyRequestError,
  acpDecisionBlockedRequestError,
  registerTuiAcpExtensions,
  resolveRootSessionId,
  supportsTuiAcpExtensionNotifications,
  TUI_ACP_EXTENSION_VERSION,
  tuiAcpExtensionCapabilities,
} from './extensions.js';
import { runTuiAcpInteractions, type TuiAcpRuntimeProjection } from './interactions.js';
import {
  LegacyHistoryUnsafeRootError,
  readLegacySessionHistoryFromDataDir,
} from './legacy-history.js';
import { modelSupportsVariant } from './model-selection.js';
import { TuiAcpPromptContinuation } from './prompt-continuation.js';
import { buildAcpPromptResponse } from './prompt-response.js';
import { summarizeSessionHealth } from './session-history-health.js';
import {
  bindAcpSessionToolPolicy,
  parseAcpToolPolicyMeta,
} from './tool-policy.js';
import { projectTuiAcpHistoryMessage, TuiAcpUpdateProjector } from './updates.js';

const AUTH_METHOD_LOGIN_CN = 'minimax-code-login';
const AUTH_METHOD_LOGIN_GLOBAL = 'minimax-code-login-global';
const AUTH_METHOD_API_KEY_CN = 'minimax-code-api-key';
const AUTH_METHOD_API_KEY_GLOBAL = 'minimax-code-api-key-global';
export const ACP_API_KEY_ENV = 'MCODE_PROVIDER_API_KEY';

const AUTH_METHODS: readonly acp.AuthMethod[] = [
  {
    type: 'terminal',
    id: AUTH_METHOD_LOGIN_CN,
    name: 'Sign in to NCode (Mainland China)',
    args: ['login', '--region', 'cn'],
  },
  {
    type: 'terminal',
    id: AUTH_METHOD_LOGIN_GLOBAL,
    name: 'Sign in to NCode (Global)',
    args: ['login', '--region', 'global'],
  },
  {
    type: 'env_var',
    id: AUTH_METHOD_API_KEY_CN,
    name: 'Use a MiniMax API key (Mainland China)',
    vars: [
      {
        name: ACP_API_KEY_ENV,
        label: 'MiniMax API key',
        secret: true,
      },
    ],
  },
  {
    type: 'env_var',
    id: AUTH_METHOD_API_KEY_GLOBAL,
    name: 'Use a MiniMax API key (Global)',
    vars: [
      {
        name: ACP_API_KEY_ENV,
        label: 'MiniMax API key',
        secret: true,
      },
    ],
  },
];

const AUTH_METHOD_REGIONS: ReadonlyMap<string, MavisRegion> = new Map([
  [AUTH_METHOD_LOGIN_CN, 'cn'],
  [AUTH_METHOD_LOGIN_GLOBAL, 'en'],
  [AUTH_METHOD_API_KEY_CN, 'cn'],
  [AUTH_METHOD_API_KEY_GLOBAL, 'en'],
]);

const API_KEY_AUTH_METHODS: ReadonlySet<string> = new Set([
  AUTH_METHOD_API_KEY_CN,
  AUTH_METHOD_API_KEY_GLOBAL,
]);
/** `_meta` key carrying the per-session permission mode (spec §2.2). */
const ACP_PERMISSION_MODE_META_KEY = 'minimax-code/permissionMode';
const ACP_PERMISSION_MODE_VALUES: readonly TuiSessionPermissionMode[] = [
  'default',
  'auto',
  'bypassPermissions',
];
const ACP_CONTEXT_MODE_META_KEYS = ['minimax-code/contextMode', 'ncode/contextMode'] as const;
const ACP_STAGES_META_KEYS = ['minimax-code/stages', 'ncode/stages'] as const;
const acpLog = createLogger('mcode:acp');
const AVAILABLE_COMMANDS_RETRY_DELAY_MS = 100;
const ACP_HISTORY_PAGE_SIZE = 100;
const ACP_HISTORY_MAX_PAGE_SIZE = 500;
const ACP_SESSION_HISTORY_SNAPSHOT_LIMIT = 4;
const ACP_SESSION_HISTORY_METHOD = 'session/history';
const ACP_SESSION_HISTORY_NOT_FOUND_CODE = -32002;
const MAX_DETACHED_LIFECYCLES_PER_SESSION = 2;
const MAX_DETACHED_LIFECYCLES_TOTAL = 32;
const MAX_ADMITTED_LIFECYCLES_PER_SESSION = 64;
const MAX_ADMITTED_LIFECYCLES_TOTAL = 256;
const MAX_ACTIVE_NEW_OPERATIONS = 8;
const MAX_ACTIVE_FORK_OPERATIONS = 8;

interface AcpPendingSession {
  readonly workspaceDir: string;
  model?: TuiModelSelection;
  contextMode?: ContextStrategyPreset;
  stages?: StageTrackingMode;
  written?: boolean;
  creation?: Promise<TuiSession>;
}

interface AcpSession {
  session: TuiSession;
  mcpServers: readonly TuiSessionMcpServer[];
  coordinator: TuiRunCoordinator;
  readonly attachmentController: AbortController;
  pending?: AcpPendingSession;
  lastPromptTurnIds?: ReadonlySet<string>;
  pendingModeIntent?: TuiPlanClientIntent;
  subscriptionWaitCallIds?: Set<string>;
  /**
   * The cancellation of a slash command the Prompt is running before the
   * Turn is admitted (`executeTuiAcpCommand`). A `/compact` there is a manual
   * compaction that takes seconds; `session/cancel` must reach it while it
   * runs, not once it returned.
   */
  commandAbort?: AbortController;
  activePrompt?: {
    readonly controller: AbortController;
    readonly continuation: TuiAcpPromptContinuation;
    readonly targetModeId: typeof ACP_MODE_DEFAULT | typeof ACP_MODE_PLAN;
    steerableTurnId?: string;
    cancellation?: Promise<boolean>;
  };
}

/**
 * READ-ONLY Session history entry for the `session/history` extension method.
 * Entries carry the durable history as stored; `custom` covers system markers
 * (kinds such as `compaction_start`, `review_result`, guard reminders).
 *
 * Assistant entries keep the tool round-trip reconstructable: `content` holds
 * `[{type:'thinking', thinking}, {type:'toolCall', id, name, arguments}]`
 * parts, and every tool call that already carries its output/error yields a
 * separate `{role:'toolResult', toolCallId, toolName, text, isError}` entry
 * (canonical toolResult records map one-to-one).
 */
export interface TuiAcpHistoryEntry {
  readonly role: 'user' | 'assistant' | 'toolResult' | 'custom' | 'compactionSummary';
  readonly text?: string;
  /** Structured content parts (thinking / toolCall) or custom payloads. */
  readonly content?: unknown;
  readonly toolName?: string;
  readonly toolCallId?: string;
  /** toolResult entries only: true when the tool reported an error. */
  readonly isError?: boolean;
  readonly timestamp?: number;
  readonly customType?: string;
}

/**
 * READ-ONLY context-health summary of the WHOLE Session (not just the page),
 * attached as `sessionMeta.health` to every `session/history` response. See
 * `session-history-health.ts` for the exact counting semantics.
 */
export interface TuiAcpSessionHealth {
  readonly schemaVersion: 1;
  /** 'durable' = full counters; 'legacy' = old messages.jsonl, per-Turn fields null. */
  readonly source: 'durable' | 'legacy';
  /** The Session is currently running a Turn (per `session.status`). */
  readonly running: boolean;
  readonly turns: number | null; // distinct turnIds; null when the source has none
  readonly lastTurnId?: string; // turnId of the newest record
  readonly llmCalls: number; // committed assistant records with usage
  readonly compactions: { readonly done: number; readonly failed: number; readonly open: number };
  readonly injections: {
    readonly steers: number | null; // user records INSIDE a Turn after the first
    readonly reminders: Readonly<Record<string, number>>; // hidden markers by customType
  };
  readonly resumedTurns: number | null; // Turns opened WITHOUT a user record
  /** The same counters scoped to the newest Turn — "what happened in this run". */
  readonly lastTurn?: {
    readonly turnId: string;
    readonly llmCalls: number;
    readonly compactions: number;
    readonly steers: number;
    readonly reminders: Readonly<Record<string, number>>;
    readonly resumed: boolean;
  };
}

export interface TuiAcpHistorySessionMeta {
  readonly sessionId: string;
  readonly title?: string;
  readonly createdAt?: string;
  readonly model?: {
    readonly providerId?: string;
    readonly modelId?: string;
    readonly variant?: string;
  };
  readonly health?: TuiAcpSessionHealth;
}

export interface TuiAcpSessionHistoryPage {
  readonly entries: readonly TuiAcpHistoryEntry[];
  /**
   * Entry count across the WHOLE Session, not just this page — counted over
   * the source the response was served from (durable history, or the legacy
   * `messages.jsonl` for pre-durable Sessions).
   */
  readonly totalEntries: number;
  readonly nextCursor?: string;
  readonly sessionMeta?: TuiAcpHistorySessionMeta;
}

interface TuiAcpSessionHistoryParams {
  readonly sessionId: string;
  readonly cursor?: string;
  readonly limit?: number;
}

const DEFAULT_SETTLE_MAX_WAIT_MS = 600_000;
const DEFAULT_SETTLE_POLL_MS = 1_000;
const DEFAULT_PROMPT_ADMISSION_MAX_WAIT_MS = 600_000;
const DEFAULT_PROMPT_ADMISSION_POLL_INTERVAL_MS = 25;
const DEFAULT_PROMPT_ADMISSION_MAX_POLL_INTERVAL_MS = 1_000;

export interface CreateTuiAcpAgentOptions {
  readonly runtime: TuiAcpRuntime;
  readonly version: string;
  readonly createTurnId?: () => string;
  readonly runtimeEventProjectionTimeoutMs?: number;
  readonly switchRegion?: (region: MavisRegion) => Promise<TuiAcpRuntime>;
  readonly rememberRegion?: (region: MavisRegion) => void;
  readonly authApiKey?: string;
  readonly settle?: {
    readonly maxWaitMs?: number;
    readonly pollMs?: number;
  };
  readonly promptAdmission?: {
    readonly maxWaitMs?: number;
    readonly pollIntervalMs?: number;
    readonly maxPollIntervalMs?: number;
  };
}

export function createTuiAcpAgent(options: CreateTuiAcpAgentOptions): acp.AgentApp {
  let authApiKey = options.authApiKey;
  const requireApiKey = (): string => {
    authApiKey ??= takeAcpApiKey();
    if (!authApiKey) {
      throw acp.RequestError.invalidParams(
        undefined,
        `MiniMax API key is missing. Set ${ACP_API_KEY_ENV} for this ACP process.`,
      );
    }
    return authApiKey;
  };
  let currentRuntime = options.runtime;
  let currentRegion: MavisRegion | undefined = currentAcpRegion();
  const runtime: TuiAcpRuntime = new Proxy({} as TuiAcpRuntime, {
    get(_target, prop) {
      const value = Reflect.get(currentRuntime, prop, currentRuntime);
      return typeof value === 'function' ? value.bind(currentRuntime) : value;
    },
  });
  const sessions = new Map<string, AcpSession>();
  const provisionalNewSessions = new Map<
    string,
    { readonly token: symbol; readonly settled: Promise<void> }
  >();
  const runtimeParentSessionIds = new Map<string, string>();
  const activePlans = new Map<
    string,
    { readonly delivered: Promise<boolean>; readonly attachment: AcpSession }
  >();
  const planAttachments = new Map<string, AcpSession>();
  const runSessionLifecycle = createKeyedSerialExecutor();
  const runSessionMcpMutation = createKeyedSerialExecutor();
  const runSessionConfigMutation = createKeyedSerialExecutor();
  const runPermissionMutation = createKeyedSerialExecutor();
  const promptCancelEpochs = new Map<string, number>();
  const promptCancelLatches = new Set<string>();
  const promptAdmissionWaitControllers = new Map<string, AbortController>();
  const admissionConfig: PromptAdmissionConfig = {
    maxWaitMs: options.promptAdmission?.maxWaitMs ?? DEFAULT_PROMPT_ADMISSION_MAX_WAIT_MS,
    pollIntervalMs:
      options.promptAdmission?.pollIntervalMs ?? DEFAULT_PROMPT_ADMISSION_POLL_INTERVAL_MS,
    maxPollIntervalMs:
      options.promptAdmission?.maxPollIntervalMs ?? DEFAULT_PROMPT_ADMISSION_MAX_POLL_INTERVAL_MS,
  };
  // READ-ONLY `session/history` snapshots (see markSessionHistoryTurnStarted):
  // one full traversal serves every later page request of the same Session
  // until a history commit drops the entry. LRU-bounded, reset per Session on
  // detach/close and wholesale when the connection closes.
  const sessionHistorySnapshots = new Map<string, readonly TuiMessage[]>();
  const sessionHistoryActiveTurns = new Set<string>();
  const createTurnId = options.createTurnId ?? randomUUID;
  let activeAcpSessionId: string | undefined;
  let activeNewOperations = 0;
  let activeForkOperations = 0;
  let hasConnected = false;
  let activeConnection: acp.AgentConnection | undefined;
  let clientCapabilities: acp.ClientCapabilities = {};
  let pendingPermissionBroadcast: readonly (readonly [string, AcpSession])[] | undefined;
  let permissionBroadcastRunning = false;
  const app = acp.agent({ name: 'minimax-code' });

  const advertiseAvailableCommands = (client: acp.AgentContext, sessionId: string): void => {
    const attachment = sessions.get(sessionId);
    if (!attachment) return;
    let commands: acp.AvailableCommand[] = [...TUI_ACP_AVAILABLE_COMMANDS];
    const isCurrent = () =>
      sessions.get(sessionId) === attachment && !attachment.attachmentController.signal.aborted;
    const notify = () => {
      if (!isCurrent()) return;
      void client
        .notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: commands,
          },
        })
        .catch(() => undefined);
    };

    // Preserve immediate native command discovery even if Skill discovery fails or stalls.
    setImmediate(() => {
      if (!isCurrent()) return;
      notify();
      void (async () => {
        const skills = await runtime.listSkills(
          attachment.session.agentName,
          undefined,
          attachment.session.workspaceDir,
        );
        if (!isCurrent()) return;
        commands = [...TUI_ACP_AVAILABLE_COMMANDS, ...availableSkillCommands(skills)];
        notify();
      })().catch(() => undefined);
    });
    // Some clients attach their notification listener after receiving the Session response.
    // Retry the latest roster, so a late native-only update cannot erase discovered Skills.
    const retry = setTimeout(notify, AVAILABLE_COMMANDS_RETRY_DELAY_MS);
    retry.unref();
  };

  const schedulePermissionBroadcast = (
    client: acp.AgentContext,
    attachments: readonly (readonly [string, AcpSession])[],
  ) => {
    pendingPermissionBroadcast = attachments;
    if (permissionBroadcastRunning) return;
    permissionBroadcastRunning = true;
    void (async () => {
      try {
        while (pendingPermissionBroadcast) {
          const pending = pendingPermissionBroadcast;
          pendingPermissionBroadcast = undefined;
          try {
            await notifyPermissionConfigUpdates(
              runtime,
              client,
              sessions,
              pending,
              options.runtimeEventProjectionTimeoutMs ?? 5_000,
            );
          } catch (error) {
            pendingPermissionBroadcast = undefined;
            activeConnection?.close(
              error instanceof Error ? error : new Error('ACP permission state broadcast failed.'),
            );
            return;
          }
        }
      } finally {
        permissionBroadcastRunning = false;
        if (pendingPermissionBroadcast) {
          schedulePermissionBroadcast(client, pendingPermissionBroadcast);
        }
      }
    })().catch(() => undefined);
  };

  const retireAttachmentPlans = (
    sessionId: string,
    attachment: AcpSession,
    client: acp.AgentContext,
  ) => {
    const prefix = `${sessionId}\0`;
    const connection = activeConnection;
    for (const [key, candidate] of planAttachments) {
      if (key.startsWith(prefix) && candidate === attachment) planAttachments.delete(key);
    }
    for (const [key, record] of activePlans) {
      if (!key.startsWith(prefix) || record.attachment !== attachment) continue;
      activePlans.delete(key);
      const planId = key.slice(prefix.length);
      void notifyWithDeadline(
        record.delivered.then(async (delivered) => {
          if (!delivered) return;
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: { sessionUpdate: 'plan_removed', planId },
          });
        }),
        options.runtimeEventProjectionTimeoutMs ?? 5_000,
      ).catch((error) => {
        connection?.close(
          error instanceof Error ? error : new Error('ACP required Plan removal delivery failed.'),
        );
      });
    }
  };

  const clearDetachedClientState = (
    sessionId: string,
    client: acp.AgentContext,
    attachment?: AcpSession,
  ) => {
    if (attachment) retireAttachmentPlans(sessionId, attachment, client);
    else {
      deleteActivePlansForSession(activePlans, sessionId);
      deletePlanAttachmentsForSession(planAttachments, sessionId);
    }
    if (activeAcpSessionId !== sessionId) return;
    activeAcpSessionId = undefined;
    if (supportsTuiAcpExtensionNotifications(clientCapabilities)) {
      void client
        .notify('mcode/session/current_session_update', { sessionId: null })
        .catch(() => undefined);
    }
  };

  const detachAttachment = (
    sessionId: string,
    attachment: AcpSession | undefined,
    reason: string,
    client: acp.AgentContext,
  ): boolean => {
    if (!attachment) return false;
    attachment.attachmentController.abort(new Error(reason));
    if (sessions.get(sessionId) !== attachment) return false;
    sessions.delete(sessionId);
    resetSessionHistorySnapshot(sessionHistorySnapshots, sessionHistoryActiveTurns, sessionId);
    clearDetachedClientState(sessionId, client, attachment);
    return true;
  };

  const materializeSession = createRuntimeSessionMaterializer(runtime);

  registerTuiAcpExtensions({
    app,
    runtime,
    resolveSession: (sessionId) => sessions.get(sessionId)?.session,
    activateSession: (sessionId) => {
      activeAcpSessionId = sessionId;
    },
    extensionNotificationsEnabled: () => supportsTuiAcpExtensionNotifications(clientCapabilities),
    activePromptTurnId: (sessionId) => {
      const prompt = sessions.get(sessionId)?.activePrompt;
      return prompt && !prompt.controller.signal.aborted ? prompt.steerableTurnId : undefined;
    },
    activePromptState: (sessionId) => {
      const prompt = sessions.get(sessionId)?.activePrompt;
      if (!prompt) return 'none';
      if (prompt.controller.signal.aborted) return 'stopping';
      return prompt.steerableTurnId ? 'steerable' : 'waiting';
    },
    isLastPromptTurn: (sessionId, turnId) =>
      sessions.get(sessionId)?.lastPromptTurnIds?.has(turnId) === true,
    isRuntimeSessionPending: (sessionId) => sessions.get(sessionId)?.pending !== undefined,
    ensureRuntimeSession: async (sessionId) => {
      await runSessionLifecycle(sessionId, async (signal) => {
        assertLifecycleActive(signal);
        const active = requireAttachedSession(sessions, sessionId);
        if (!active.pending) return;
        await materializeSession(active);
        assertLifecycleActive(signal);
      });
    },
  });

  const attachPersistedSession = async (
    params: acp.LoadSessionRequest | acp.ResumeSessionRequest,
    signal: AbortSignal,
    client: acp.AgentContext,
    onOverlayMutationStart?: (attachment: AcpSession | undefined, runtimeSessionId: string) => void,
    onAttachmentPrepared?: (attachment: AcpSession) => void,
  ): Promise<AcpSession> => {
    assertLifecycleActive(signal);
    assertNoAdditionalDirectories(params.additionalDirectories);
    await assertAuthenticated(runtime);
    assertLifecycleActive(signal);
    for (
      let provisionalNewSession = provisionalNewSessions.get(params.sessionId);
      provisionalNewSession;
      provisionalNewSession = provisionalNewSessions.get(params.sessionId)
    ) {
      await provisionalNewSession.settled;
      assertLifecycleActive(signal);
    }
    await runSessionMcpMutation(params.sessionId, async (mcpSignal) => {
      assertLifecycleActive(signal);
      assertLifecycleActive(mcpSignal);
    });
    assertLifecycleActive(signal);
    await runSessionConfigMutation(params.sessionId, async (configSignal) => {
      assertLifecycleActive(signal);
      assertLifecycleActive(configSignal);
    });
    assertLifecycleActive(signal);
    const existing = sessions.get(params.sessionId);
    if (existing?.activePrompt) {
      throw acp.RequestError.invalidParams(
        undefined,
        'A prompt is already active for this session.',
      );
    }
    if (existing?.pending) {
      await materializeSession(existing);
      assertLifecycleActive(signal);
    }
    const session = await getPersistedSession(runtime, params.sessionId);
    assertLifecycleActive(signal);
    assertAcpSessionUsable(session);
    assertMatchingCwd(session, params.cwd);
    await hydrateRuntimeAncestry(
      runtime,
      runtimeParentSessionIds,
      session.sessionId,
      signal,
    );
    const mcpServers = mapClientMcpServers(params.mcpServers ?? []);
    try {
      await runSessionMcpMutation(params.sessionId, async (mcpSignal) => {
        try {
          assertLifecycleActive(signal);
          assertLifecycleActive(mcpSignal);
          onOverlayMutationStart?.(existing, session.sessionId);
          await runtime.clearSessionMcpServers(session.sessionId);
          assertLifecycleActive(signal);
          assertLifecycleActive(mcpSignal);
          if (mcpServers.length > 0) {
            await runtime.configureSessionMcpServers(session.sessionId, mcpServers);
            assertLifecycleActive(signal);
            assertLifecycleActive(mcpSignal);
          }
        } catch (error) {
          detachAttachment(
            params.sessionId,
            existing,
            'ACP Session attachment invalidated by MCP overlay failure.',
            client,
          );
          await runtime.clearSessionMcpServers(session.sessionId).catch(() => undefined);
          throw error;
        }
      });
    } catch (error) {
      detachAttachment(
        params.sessionId,
        existing,
        'ACP Session attachment invalidated by MCP overlay failure.',
        client,
      );
      throw error;
    }
    const active = {
      session,
      mcpServers,
      coordinator: new TuiRunCoordinator(runtime),
      attachmentController: new AbortController(),
    };
    onAttachmentPrepared?.(active);
    assertLifecycleActive(signal);
    if (existing) {
      existing.attachmentController.abort(new Error('ACP Session attachment replaced.'));
      retireAttachmentPlans(params.sessionId, existing, client);
    }
    sessions.set(params.sessionId, active);
    return active;
  };

  let activeInteractions:
    | { readonly runtime: TuiAcpRuntime; readonly controller: AbortController }
    | undefined;

  const attachInteractions = (
    connection: acp.AgentConnection,
    targetRuntime: TuiAcpRuntime,
  ): void => {
    if (activeInteractions?.runtime === targetRuntime) return;
    const previous = activeInteractions;
    const controller = new AbortController();
    activeInteractions = { runtime: targetRuntime, controller };
    void runTuiAcpInteractions({
      runtime: targetRuntime,
      connection,
      signal: controller.signal,
      resolveSession: (runtimeSessionId) => {
        const resolved = resolveOwnedRuntimeSession(
          sessions,
          runtimeParentSessionIds,
          runtimeSessionId,
        );
        if (!resolved) return undefined;
        const [acpSessionId, active] = resolved;
        return {
          acpSessionId,
          session: active.session,
          attachmentSignal: active.attachmentController.signal,
          isCurrent: () =>
            !active.attachmentController.signal.aborted && sessions.get(acpSessionId) === active,
        };
      },
      clientCapabilities: () => clientCapabilities,
      onRuntimeEvent: (event) => {
        if (event.type === 'session.created' && event.sessionId && event.parentSessionId) {
          runtimeParentSessionIds.set(event.sessionId, event.parentSessionId);
        } else if (event.type === 'session.deleted' && event.sessionId) {
          runtimeParentSessionIds.delete(event.sessionId);
        }
        observeSessionHistoryCommitEvent(sessionHistorySnapshots, sessionHistoryActiveTurns, event);
        for (const session of sessions.values()) session.activePrompt?.continuation.observe(event);
      },
      createRuntimeEventProjections: (event) =>
        createRuntimeControlProjections({
          runtime,
          client: connection.client,
          clientCapabilities,
          sessions,
          activePlans,
          planAttachments,
          runtimeParentSessionIds,
          event,
        }),
      projectionTimeoutMs: options.runtimeEventProjectionTimeoutMs,
      onQuestionnaireSettled: ({ sessionId, requestId, continued }) => {
        sessions
          .get(sessionId)
          ?.activePrompt?.continuation.settleQuestionnaire(requestId, continued);
        const key = planKey(sessionId, requestId);
        const attachment = planAttachments.get(key);
        if (!attachment) return [];
        planAttachments.delete(key);
        const activePlan = activePlans.get(key);
        if (!activePlan) return [];
        activePlans.delete(key);
        return [
          {
            key: planProjectionKey(sessionId, requestId),
            required: true,
            run: async (signal: AbortSignal) => {
              const delivered = await activePlan.delivered;
              if (!delivered || signal.aborted) return;
              await connection.client.notify(acp.methods.client.session.update, {
                sessionId,
                update: { sessionUpdate: 'plan_removed', planId: requestId },
              });
            },
          },
        ];
      },
    });
    previous?.controller.abort(new Error('ACP Runtime was replaced by a region switch.'));
  };

  app.onConnect((connection) => {
    if (hasConnected) {
      connection.close(new Error('NCode ACP supports exactly one Client connection per process.'));
      return;
    }
    hasConnected = true;
    activeConnection = connection;
    connection.signal.addEventListener(
      'abort',
      () => {
        sessionHistorySnapshots.clear();
        sessionHistoryActiveTurns.clear();
      },
      { once: true },
    );
    attachInteractions(connection, currentRuntime);
  });

  app.onRequest(acp.methods.agent.initialize, ({ params }) => {
    clientCapabilities = params.clientCapabilities ?? {};
    const extensionCapabilities = tuiAcpExtensionCapabilities(runtime);
    const supportsTerminalAuth =
      clientCapabilities.auth?.terminal === true ||
      clientCapabilities._meta?.['terminal-auth'] === true;
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: {
          http: true,
          sse: true,
        },
        promptCapabilities: {
          image: false,
          audio: false,
          embeddedContext: false,
        },
        sessionCapabilities: {
          list: {},
          fork: {},
          resume: {},
          close: {},
        },
      },
      ...(supportsTerminalAuth
        ? {
            authMethods: [...AUTH_METHODS],
          }
        : {}),
      agentInfo: {
        name: 'minimax-code',
        title: 'Ncode by Niwa Labs · MiniMax Code fork',
        version: options.version,
      },
      _meta: {
        'minimax-code/extensions': {
          version: TUI_ACP_EXTENSION_VERSION,
          methods: [...extensionCapabilities.methods],
          notifications: [...extensionCapabilities.notifications],
        },
      },
    };
  });

  app.onRequest(acp.methods.agent.authenticate, async ({ params }) => {
    const region = AUTH_METHOD_REGIONS.get(params.methodId);
    if (!region) {
      throw acp.RequestError.invalidParams(undefined, 'Unknown authentication method.');
    }
    const apiKey = API_KEY_AUTH_METHODS.has(params.methodId) ? requireApiKey() : undefined;
    if (currentRegion !== region) {
      if (!options.switchRegion) {
        throw acp.RequestError.invalidParams(
          undefined,
          'Authentication region changed; restart the ACP process before continuing.',
        );
      }
      currentRegion = undefined;
      const nextRuntime = await options.switchRegion(region);
      currentRuntime = nextRuntime;
      currentRegion = region;
      if (activeConnection) attachInteractions(activeConnection, nextRuntime);
    }
    if (apiKey) {
      await runtime.upsertMiniMaxApiKey({ apiKey, saveAndUse: true });
      options.rememberRegion?.(region);
    }
    await assertAuthenticated(runtime);
    return {};
  });

  app.onRequest(acp.methods.agent.session.new, async (context) => {
    if (activeNewOperations >= MAX_ACTIVE_NEW_OPERATIONS) {
      throw acp.RequestError.requestCancelled(
        undefined,
        'Too many ACP Session creation operations are already running.',
      );
    }
    activeNewOperations += 1;
    const { params } = context;
    let session: TuiSession | undefined;
    let attachment: AcpSession | undefined;
    let provisional: { readonly token: symbol; readonly settle: () => void } | undefined;
    let delivered = false;
    let cleanupPromise: Promise<void> | undefined;
    const settleProvisional = () => {
      if (!session || !provisional) return;
      if (provisionalNewSessions.get(session.sessionId)?.token === provisional.token) {
        provisionalNewSessions.delete(session.sessionId);
      }
      provisional.settle();
      provisional = undefined;
    };
    const cleanup = (): Promise<void> => {
      if (cleanupPromise) return cleanupPromise;
      if (!session) return Promise.resolve();
      const current = sessions.get(session.sessionId);
      if (current && current !== attachment) {
        cleanupPromise = Promise.resolve();
        return cleanupPromise;
      }
      detachAttachment(
        session.sessionId,
        attachment,
        'ACP Session creation was cancelled or failed.',
        context.client,
      );
      // Lazy reservation wrote nothing to durable storage; only detach local state.
      cleanupPromise = Promise.resolve();
      return cleanupPromise;
    };
    let rejectCancelled!: (error: unknown) => void;
    const cancelled = new Promise<never>((_, reject) => {
      rejectCancelled = reject;
    });
    const onAbort = () => {
      if (delivered) return;
      if (session) {
        void cleanup().then(settleProvisional, (error) => {
          activeConnection?.close(
            error instanceof Error
              ? error
              : new Error('Failed to clean up a cancelled ACP Session creation.'),
          );
        });
      }
      rejectCancelled(
        acp.RequestError.requestCancelled(undefined, 'ACP Session creation was cancelled.'),
      );
    };
    context.signal.addEventListener('abort', onAbort, { once: true });
    const operation = (async () => {
      try {
        assertLifecycleActive(context.signal);
        assertNoAdditionalDirectories(params.additionalDirectories);
        await assertAuthenticated(runtime);
        assertLifecycleActive(context.signal);
        const permissionModeRequest = parseAcpPermissionModeMeta(params._meta);
        assertAcpPermissionModeMetaValid(permissionModeRequest);
        const contextStrategyRequest = parseAcpContextStrategyMeta(params._meta);
        // Validated before the Session exists: a policy naming an unknown tool
        // must refuse the whole creation, never create and then restrict.
        const toolPolicyRequest = parseAcpToolPolicyMeta(params._meta);
        const mcpServers = mapClientMcpServers(params.mcpServers);
        const reservedSessionId =
          runtime.newSessionId?.() ?? `mvs_${randomUUID().replaceAll('-', '')}`;
        session = {
          sessionId: reservedSessionId,
          workspaceDir: params.cwd,
        };
        // §2.2: bind BEFORE the Session is attached/answered — a Session the
        // client cannot get in its requested mode is not created at all.
        const requested =
          permissionModeRequest.mode !== undefined
            ? { mode: permissionModeRequest.mode, origin: 'new-explicit' as const }
            : await resolveNewSessionPermissionMode(runtime);
        await bindAcpSessionPermissionMode(
          runtime,
          session.sessionId,
          requested.mode,
          requested.origin,
        );
        // The tool policy binds on the same boundary: an unsupported runtime
        // refuses the creation (fail closed), an absent key stays legacy. The
        // MCP server names of this same request ride along — under an exact
        // policy only those servers stay reachable for the Session.
        await bindAcpSessionToolPolicy(
          runtime,
          session.sessionId,
          toolPolicyRequest,
          'new-explicit',
          mcpServers.map((server) => server.name),
        );
        const provisionalToken = Symbol(session.sessionId);
        let resolveProvisional!: () => void;
        const provisionalSettled = new Promise<void>((settle) => {
          resolveProvisional = settle;
        });
        provisional = { token: provisionalToken, settle: resolveProvisional };
        provisionalNewSessions.set(session.sessionId, {
          token: provisionalToken,
          settled: provisionalSettled,
        });
        assertLifecycleActive(context.signal);
        attachment = {
          session,
          mcpServers,
          coordinator: new TuiRunCoordinator(runtime),
          attachmentController: new AbortController(),
          pending: {
            workspaceDir: params.cwd,
            ...(contextStrategyRequest.contextMode !== undefined
              ? { contextMode: contextStrategyRequest.contextMode }
              : {}),
            ...(contextStrategyRequest.stages !== undefined
              ? { stages: contextStrategyRequest.stages }
              : {}),
          },
        };
        const control = await getTuiAcpSessionControlState(runtime, session, {
          persisted: false,
          ...(contextStrategyRequest.contextMode !== undefined ||
          contextStrategyRequest.stages !== undefined
            ? { pendingStrategy: contextStrategyRequest }
            : {}),
        });
        assertLifecycleActive(context.signal);
        if (sessions.has(session.sessionId)) {
          throw acp.RequestError.invalidParams(
            undefined,
            `Session ${session.sessionId} was attached before creation completed.`,
          );
        }
        sessions.set(session.sessionId, attachment);
        advertiseAvailableCommands(context.client, session.sessionId);
        delivered = true;
        settleProvisional();
        return { sessionId: session.sessionId, ...control };
      } catch (error) {
        try {
          await cleanup();
          settleProvisional();
        } catch {
          throw acp.RequestError.internalError(
            undefined,
            session
              ? `Failed to complete new Session ${session.sessionId}, and cleanup failed.`
              : 'Failed to create a new ACP Session.',
          );
        }
        throw error;
      }
    })();
    void operation.then(
      () => {
        activeNewOperations -= 1;
      },
      () => {
        activeNewOperations -= 1;
      },
    );
    if (context.signal.aborted) onAbort();
    try {
      return await Promise.race([operation, cancelled]);
    } finally {
      context.signal.removeEventListener('abort', onAbort);
    }
  });

  app.onRequest(acp.methods.agent.session.list, async ({ params }) => {
    await assertAuthenticated(runtime);
    if (params.cwd && !isAbsolute(params.cwd)) {
      throw acp.RequestError.invalidParams(undefined, 'Session list cwd must be absolute.');
    }
    const page = await runtime.listSessionPage({
      includeArchived: true,
      ...(params.cwd ? { workspaceDir: params.cwd } : {}),
      ...(params.cursor ? { cursor: params.cursor } : {}),
    });
    return {
      sessions: page.sessions.flatMap(toAcpSessionInfo),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  });

  // Read-only history lookup.
  // never attaches the Session, never mutates state. Primary source is the
  // durable history of the daemon that owns the Session; Sessions that predate
  // the durable store fall back to the old-format v2 `messages.jsonl` of THIS
  // profile's dataDir (never a symlinked root). Remote-safe: it only calls
  // `getSession`/`getMessages`/`getRuntimeDiagnostics`, all already allowlisted
  // thin-client methods.
  // Paging readers issue one request per page; each snapshot below is the ONE
  // full traversal they all serve from (read-only — entries are sliced out,
  // the history itself is never mutated).
  const loadSessionHistorySnapshot = async (
    sessionId: string,
    signal: AbortSignal,
  ): Promise<readonly TuiMessage[]> => {
    const cached = readSessionHistorySnapshot(sessionHistorySnapshots, sessionId);
    if (cached) return cached;
    const messages = await loadCompleteHistory(
      runtime,
      sessionId,
      signal,
      ACP_HISTORY_MAX_PAGE_SIZE,
    );
    storeSessionHistorySnapshot(
      sessionHistorySnapshots,
      sessionHistoryActiveTurns,
      sessionId,
      messages,
    );
    return messages;
  };

  app.onRequest(
    ACP_SESSION_HISTORY_METHOD,
    parseSessionHistoryRequest,
    async ({ params, signal }) => {
      await assertAuthenticated(runtime);
      const pendingAttachment = sessions.get(params.sessionId);
      if (pendingAttachment?.pending) {
        return sessionHistoryPage(params, pendingAttachment.session, [], {
          source: 'durable',
          running: false,
        });
      }
      let session: TuiSession | undefined;
      try {
        session = await runtime.getSession(params.sessionId);
      } catch (error) {
        if (!isSessionMissingError(error)) {
          // An unreachable daemon is NOT "no such Session": surface the real
          // failure instead of masquerading it as session_not_found.
          throw acp.RequestError.internalError(
            undefined,
            `Session history is unavailable: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        session = undefined;
      }
      if (session) {
        const messages = await loadSessionHistorySnapshot(params.sessionId, signal);
        // `running` mirrors the serving daemon's `session.status` ('started'
        // while a Turn runs; every other value is a settled Session).
        return sessionHistoryPage(params, session, messages, {
          source: 'durable',
          running: session.status === 'started',
        });
      }
      const legacyMessages = await readLegacySessionHistory(runtime, params.sessionId);
      if (!legacyMessages) throw sessionHistoryNotFound(params.sessionId);
      // The legacy branch answered only because `getSession` saw no Session:
      // no daemon status exists to consult, so `running` is false.
      return sessionHistoryPage(params, { sessionId: params.sessionId }, legacyMessages, {
        source: 'legacy',
        running: false,
      });
    },
  );

  app.onRequest(acp.methods.agent.session.fork, async (context) => {
    if (activeForkOperations >= MAX_ACTIVE_FORK_OPERATIONS) {
      throw acp.RequestError.requestCancelled(
        undefined,
        'Too many ACP Session fork operations are already running.',
      );
    }
    activeForkOperations += 1;
    const operation = (async () => {
      const { params } = context;
      assertNoAdditionalDirectories(params.additionalDirectories);
      await assertAuthenticated(runtime);
      assertLifecycleActive(context.signal);
      if (sessions.get(params.sessionId)?.pending) {
        await runSessionLifecycle(params.sessionId, async (lifecycleSignal) => {
          const requestSignal = AbortSignal.any([lifecycleSignal, context.signal]);
          assertLifecycleActive(requestSignal);
          const pendingSource = sessions.get(params.sessionId);
          if (pendingSource?.pending) {
            await materializeSession(pendingSource);
            assertLifecycleActive(requestSignal);
          }
        });
        assertLifecycleActive(context.signal);
      }
      const source = await getPersistedSession(runtime, params.sessionId);
      assertLifecycleActive(context.signal);
      assertAcpSessionUsable(source);
      assertMatchingCwd(source, params.cwd);
      const mcpServers =
        params.mcpServers === undefined
          ? (sessions.get(source.sessionId)?.mcpServers ?? [])
          : mapClientMcpServers(params.mcpServers);
      const forkOptions = await runtime.getSessionForkOptions(source.sessionId);
      assertLifecycleActive(context.signal);
      if (!forkOptions.canFork) {
        throw acp.RequestError.invalidParams(
          undefined,
          forkOptions.unavailableReason ?? 'Runtime rejected this Session fork.',
        );
      }
      const result = await runtime.forkSession({
        sessionId: source.sessionId,
        clientRequestId: randomUUID(),
        useSuggestedTitle: true,
        createIsolatedWorktree: false,
      });
      return runSessionLifecycle.reserved(result.session.sessionId, async (lifecycleSignal) => {
        const existing = sessions.get(result.session.sessionId);
        let existingOverlayTouched = false;
        try {
          const requestSignal = AbortSignal.any([lifecycleSignal, context.signal]);
          assertLifecycleActive(requestSignal);
          if (existing?.activePrompt) {
            throw acp.RequestError.invalidParams(
              undefined,
              'A prompt is already active for the forked session.',
            );
          }
          await runSessionMcpMutation(result.session.sessionId, async (mcpSignal) => {
            const mutationSignal = AbortSignal.any([requestSignal, mcpSignal]);
            assertLifecycleActive(mutationSignal);
            if (existing) {
              existingOverlayTouched = true;
              await runtime.clearSessionMcpServers(result.session.sessionId);
              assertLifecycleActive(mutationSignal);
            }
            if (mcpServers.length > 0) {
              await runtime.configureSessionMcpServers(
                result.session.sessionId,
                mcpServers,
              );
              assertLifecycleActive(mutationSignal);
            }
          });
          const control = await getTuiAcpSessionControlState(runtime, result.session);
          assertLifecycleActive(requestSignal);
          const active = {
            session: result.session,
            mcpServers,
            coordinator: new TuiRunCoordinator(runtime),
            attachmentController: new AbortController(),
          };
          if (existing) {
            existing.attachmentController.abort(new Error('ACP Session attachment replaced.'));
            retireAttachmentPlans(result.session.sessionId, existing, context.client);
          }
          sessions.set(result.session.sessionId, active);
          advertiseAvailableCommands(context.client, result.session.sessionId);
          return { sessionId: result.session.sessionId, ...control };
        } catch (error) {
          if (!existing) {
            try {
              await runtime.deleteSession(result.session.sessionId);
            } catch {
              throw acp.RequestError.internalError(
                undefined,
                `Failed to complete forked Session ${result.session.sessionId}, and cleanup failed.`,
              );
            }
            throw error;
          }
          if (existingOverlayTouched) {
            const detached = detachAttachment(
              result.session.sessionId,
              existing,
              'ACP fork initialization invalidated a concurrent attachment.',
              context.client,
            );
            if (detached) {
              void runSessionMcpMutation(result.session.sessionId, async () => {
                await runtime.clearSessionMcpServers(result.session.sessionId);
              }).catch(() => undefined);
            }
          }
          throw error;
        }
      });
    })();
    void operation.then(
      () => {
        activeForkOperations -= 1;
      },
      () => {
        activeForkOperations -= 1;
      },
    );
    return raceRequestWithCancellation(
      operation,
      context.signal,
      'ACP Session fork was cancelled while waiting for Runtime I/O.',
    );
  });

  app.onRequest(acp.methods.agent.session.load, async (context) => {
    const permissionModeRequest = parseAcpPermissionModeMeta(context.params._meta);
    assertAcpPermissionModeMetaValid(permissionModeRequest);
    const contextStrategyRequest = parseAcpContextStrategyMeta(context.params._meta);
    const toolPolicyRequest = parseAcpToolPolicyMeta(context.params._meta);
    return runSessionLifecycle(context.params.sessionId, async (signal) => {
      const requestSignal = AbortSignal.any([signal, context.signal]);
      let active: AcpSession | undefined;
      let overlayAttachment: AcpSession | undefined;
      let overlayMutationStarted = false;
      let runtimeSessionId = context.params.sessionId;
      let cleanupQueued = false;
      const invalidateAttachment = (reason: string, cleanupStartedOverlay = false) => {
        if (cleanupQueued) return;
        const current = sessions.get(context.params.sessionId);
        const attachment =
          current === active ? active : current === overlayAttachment ? current : undefined;
        const detached = detachAttachment(
          context.params.sessionId,
          attachment,
          reason,
          context.client,
        );
        if (!detached && !(cleanupStartedOverlay && overlayMutationStarted)) return;
        cleanupQueued = true;
        void runSessionMcpMutation(context.params.sessionId, async () => {
          await runtime.clearSessionMcpServers(runtimeSessionId);
        }).catch(() => undefined);
      };
      const onAbort = () => invalidateAttachment('ACP Session load was cancelled.', true);
      requestSignal.addEventListener('abort', onAbort, { once: true });
      try {
        return await runSessionLifecycle.race(
          context.params.sessionId,
          async () => {
            active = await attachPersistedSession(
              context.params,
              requestSignal,
              context.client,
              (attachment, attachedRuntimeSessionId) => {
                overlayMutationStarted = true;
                overlayAttachment = attachment;
                runtimeSessionId = attachedRuntimeSessionId;
                if (requestSignal.aborted) onAbort();
              },
              (attachment) => {
                active = attachment;
                if (requestSignal.aborted) onAbort();
              },
            );
            runtimeSessionId = active.session.sessionId;
            // §2.2: load re-binds the mode (explicit `_meta` or `default`)
            // and lifts the lock; the lock re-arms on the first prompt after
            // the load.
            await bindAcpSessionPermissionMode(
              runtime,
              runtimeSessionId,
              permissionModeRequest.mode ?? 'default',
              permissionModeRequest.mode !== undefined ? 'load-explicit' : 'load-default',
            );
            // A load re-binds the tool policy the same way: an explicit list
            // narrows monotonically in the registry (never widens), an absent
            // key keeps the Session's previous mode (restored from the
            // durable store after a process restart). The servers of this
            // same request narrow the Session's reachable server set.
            await bindAcpSessionToolPolicy(
              runtime,
              runtimeSessionId,
              toolPolicyRequest,
              'load-explicit',
              mapClientMcpServers(context.params.mcpServers ?? []).map((server) => server.name),
            );
            if (
              contextStrategyRequest.contextMode !== undefined ||
              contextStrategyRequest.stages !== undefined
            ) {
              await runtime.setSessionContextStrategy?.(
                runtimeSessionId,
                contextStrategyRequest,
              );
            }
            const attachment = active;
            const messages = await loadCompleteHistory(
              runtime,
              attachment.session.sessionId,
              requestSignal,
            );
            assertLifecycleActive(requestSignal);
            await replayHistory(context.client, context.params.sessionId, messages, () =>
              isCurrentAttachment(sessions, context.params.sessionId, attachment, requestSignal),
            );
            assertLifecycleActive(requestSignal);
            advertiseAvailableCommands(context.client, context.params.sessionId);
            const control = await getTuiAcpSessionControlState(runtime, attachment.session);
            assertLifecycleActive(requestSignal);
            return control;
          },
          requestSignal,
        );
      } catch (error) {
        invalidateAttachment('ACP Session load failed.');
        throw error;
      } finally {
        requestSignal.removeEventListener('abort', onAbort);
      }
    });
  });

  app.onRequest(acp.methods.agent.session.resume, async (context) => {
    const permissionModeRequest = parseAcpPermissionModeMeta(context.params._meta);
    assertAcpPermissionModeMetaValid(permissionModeRequest);
    const contextStrategyRequest = parseAcpContextStrategyMeta(context.params._meta);
    const toolPolicyRequest = parseAcpToolPolicyMeta(context.params._meta);
    return runSessionLifecycle(context.params.sessionId, async (signal) => {
      const requestSignal = AbortSignal.any([signal, context.signal]);
      let active: AcpSession | undefined;
      let overlayAttachment: AcpSession | undefined;
      let overlayMutationStarted = false;
      let runtimeSessionId = context.params.sessionId;
      let cleanupQueued = false;
      const invalidateAttachment = (reason: string, cleanupStartedOverlay = false) => {
        if (cleanupQueued) return;
        const current = sessions.get(context.params.sessionId);
        const attachment =
          current === active ? active : current === overlayAttachment ? current : undefined;
        const detached = detachAttachment(
          context.params.sessionId,
          attachment,
          reason,
          context.client,
        );
        if (!detached && !(cleanupStartedOverlay && overlayMutationStarted)) return;
        cleanupQueued = true;
        void runSessionMcpMutation(context.params.sessionId, async () => {
          await runtime.clearSessionMcpServers(runtimeSessionId);
        }).catch(() => undefined);
      };
      const onAbort = () => invalidateAttachment('ACP Session resume was cancelled.', true);
      requestSignal.addEventListener('abort', onAbort, { once: true });
      try {
        return await runSessionLifecycle.race(
          context.params.sessionId,
          async () => {
            active = await attachPersistedSession(
              context.params,
              requestSignal,
              context.client,
              (attachment, attachedRuntimeSessionId) => {
                overlayMutationStarted = true;
                overlayAttachment = attachment;
                runtimeSessionId = attachedRuntimeSessionId;
                if (requestSignal.aborted) onAbort();
              },
              (attachment) => {
                active = attachment;
                if (requestSignal.aborted) onAbort();
              },
            );
            runtimeSessionId = active.session.sessionId;
            // §2.2: resume re-binds exactly like load.
            await bindAcpSessionPermissionMode(
              runtime,
              runtimeSessionId,
              permissionModeRequest.mode ?? 'default',
              permissionModeRequest.mode !== undefined ? 'load-explicit' : 'load-default',
            );
            // Resume keeps the tool-policy rules of load: an explicit list can
            // only narrow, an absent key keeps the previous mode.
            await bindAcpSessionToolPolicy(
              runtime,
              runtimeSessionId,
              toolPolicyRequest,
              'load-explicit',
              mapClientMcpServers(context.params.mcpServers ?? []).map((server) => server.name),
            );
            if (
              contextStrategyRequest.contextMode !== undefined ||
              contextStrategyRequest.stages !== undefined
            ) {
              await runtime.setSessionContextStrategy?.(
                runtimeSessionId,
                contextStrategyRequest,
              );
            }
            advertiseAvailableCommands(context.client, context.params.sessionId);
            const control = await getTuiAcpSessionControlState(runtime, active.session);
            assertLifecycleActive(requestSignal);
            return control;
          },
          requestSignal,
        );
      } catch (error) {
        invalidateAttachment('ACP Session resume failed.');
        throw error;
      } finally {
        requestSignal.removeEventListener('abort', onAbort);
      }
    });
  });

  app.onRequest(acp.methods.agent.session.close, async ({ params, client }) => {
    resetSessionHistorySnapshot(
      sessionHistorySnapshots,
      sessionHistoryActiveTurns,
      params.sessionId,
    );
    const reason = new Error('ACP Session attachment closed.');
    const hadLifecycleWork = runSessionLifecycle.reset(params.sessionId, reason);
    const active = sessions.get(params.sessionId);
    if (!active && !hadLifecycleWork) {
      throw acp.RequestError.resourceNotFound(params.sessionId);
    }
    promptCancelEpochs.delete(params.sessionId);
    promptCancelLatches.delete(params.sessionId);
    promptAdmissionWaitControllers.get(params.sessionId)?.abort(new Error('ACP session closed.'));
    promptAdmissionWaitControllers.delete(params.sessionId);
    if (active) {
      active.attachmentController.abort(new Error('ACP Session attachment closed.'));
      active.activePrompt?.controller.abort(new Error('ACP session closed.'));
      void active.coordinator.abort().catch(() => false);
      if (sessions.get(params.sessionId) === active) sessions.delete(params.sessionId);
    }
    clearDetachedClientState(params.sessionId, client, active);
    if (active && !active.pending) {
      void runSessionMcpMutation(params.sessionId, async () => {
        await runtime.clearSessionMcpServers(active.session.sessionId);
      }).catch(() => undefined);
    }
    return {};
  });

  app.onRequest(acp.methods.agent.session.setMode, async ({ params }) => {
    return runSessionLifecycle(params.sessionId, async (signal) => {
      assertLifecycleActive(signal);
      const active = requireAttachedSession(sessions, params.sessionId);
      if (!active.pending) {
        const refreshed = await runtime.getSession(active.session.sessionId);
        assertLifecycleActive(signal);
        active.session = refreshed;
      }
      const state = await getTuiAcpSessionControlState(runtime, active.session, {
        persisted: !active.pending,
      });
      assertLifecycleActive(signal);
      if (!state.modes.availableModes.some((mode) => mode.id === params.modeId)) {
        throw acp.RequestError.invalidParams(
          undefined,
          `Unsupported Session mode: ${params.modeId}`,
        );
      }
      const currentMode = state.modes.currentModeId;
      const activePromptTarget = active.activePrompt?.targetModeId;
      if (activePromptTarget && params.modeId !== activePromptTarget) {
        active.pendingModeIntent = params.modeId === ACP_MODE_PLAN ? 'plan-entry' : 'plan-exit';
      } else if (params.modeId === currentMode || params.modeId === activePromptTarget) {
        active.pendingModeIntent = undefined;
      } else {
        active.pendingModeIntent = params.modeId === ACP_MODE_PLAN ? 'plan-entry' : 'plan-exit';
      }
      return {
        _meta: {
          'minimax-code/transition': active.pendingModeIntent ? 'next_prompt' : 'settled',
        },
      };
    });
  });

  app.onRequest(acp.methods.agent.session.setConfigOption, async (context) => {
    return runSessionLifecycle(context.params.sessionId, async (signal) => {
      assertLifecycleActive(signal);
      const { params } = context;
      const active = requireAttachedSession(sessions, params.sessionId);
      if (typeof params.value !== 'string') {
        throw acp.RequestError.invalidParams(
          undefined,
          'NCode ACP configuration options are select controls.',
        );
      }

      if (params.configId === ACP_CONFIG_PERMISSION_MODE) {
        // §6.6: parsePermissionMode admits only the three ACP modes — `off`
        // is rejected there, so an ACP Session never runs in it.
        const permissionMode = parsePermissionMode(params.value);
        await runPermissionMutation('permission-mode', async (mutationSignal) => {
          assertLifecycleActive(signal);
          assertLifecycleActive(mutationSignal);
          // §2.2: the option is Session-scoped — the process mode is not
          // touched, and the change is refused once the first prompt locked it.
          const result = await callAcpSessionPermissionMode(runtime, (port) => {
            if (typeof port.setSessionPermissionMode !== 'function') {
              throw new TuiSessionPermissionModeUnsupportedError();
            }
            return port.setSessionPermissionMode(active.session.sessionId, permissionMode);
          });
          if (!result.ok) {
            throw acp.RequestError.invalidParams(
              { currentValue: result.error.currentValue },
              'permissionMode is fixed for the session after the first prompt',
            );
          }
        });
        schedulePermissionBroadcast(context.client, [...sessions.entries()]);
        assertLifecycleActive(signal);
      } else if (params.configId === ACP_CONFIG_MODEL) {
        let selection;
        try {
          selection = parseModelConfigValue(params.value);
        } catch (error) {
          throw acp.RequestError.invalidParams(
            undefined,
            error instanceof Error ? error.message : 'Invalid model selection.',
          );
        }
        await runSessionConfigMutation(params.sessionId, async (mutationSignal) => {
          assertLifecycleActive(signal);
          assertLifecycleActive(mutationSignal);
          const models = active.pending
            ? await runtime.listModels()
            : await runtime.listModels(active.session.sessionId);
          assertLifecycleActive(signal);
          if (!isAdvertisedModelSelection(models, selection)) {
            throw acp.RequestError.invalidParams(undefined, 'Model selection is not advertised.');
          }
          if (active.pending) {
            stagePendingModelSelection(active, selection);
          } else if (!(await runtime.selectSessionModel(selection, active.session.sessionId))) {
            throw acp.RequestError.invalidParams(
              undefined,
              'Runtime rejected the model selection.',
            );
          }
        });
        assertLifecycleActive(signal);
      } else if (params.configId === ACP_CONFIG_THINKING_EFFORT) {
        await runSessionConfigMutation(params.sessionId, async (mutationSignal) => {
          assertLifecycleActive(signal);
          assertLifecycleActive(mutationSignal);
          const models = active.pending
            ? await runtime.listModels()
            : await runtime.listModels(active.session.sessionId);
          assertLifecycleActive(signal);
          const session = active.pending
            ? sessionWithDefaultModel(active.session, models)
            : await runtime.getSession(active.session.sessionId);
          assertLifecycleActive(signal);
          if (!session.model?.providerId || !session.model.modelId) {
            throw acp.RequestError.invalidParams(
              undefined,
              'Select a Session model before changing thinking effort.',
            );
          }
          const selectedModel = models.find(
            (model) =>
              model.providerId === session.model?.providerId &&
              model.modelId === session.model.modelId &&
              modelSupportsVariant(model, session.model.variant),
          );
          if (!selectedModel?.effortOptions?.includes(params.value)) {
            throw acp.RequestError.invalidParams(
              undefined,
              `Thinking effort is not advertised for the selected model: ${params.value}`,
            );
          }
          const selection: TuiModelSelection = {
            providerId: session.model.providerId,
            modelId: session.model.modelId,
            ...(session.model.variant !== undefined ? { variant: session.model.variant } : {}),
            thinking: { effort: params.value },
          };
          if (active.pending) {
            stagePendingModelSelection(active, selection);
          } else if (!(await runtime.selectSessionModel(selection, session.sessionId))) {
            throw acp.RequestError.invalidParams(undefined, 'Runtime rejected thinking effort.');
          }
        });
        assertLifecycleActive(signal);
      } else if (params.configId === ACP_CONFIG_CONTEXT_MODE) {
        const contextMode = parseAcpContextModeValue(params.value);
        if (!contextMode) {
          throw acp.RequestError.invalidParams(
            { allowed: [...CONTEXT_STRATEGY_PRESETS] },
            `Invalid ${ACP_CONFIG_CONTEXT_MODE}: ${params.value}`,
          );
        }
        await runSessionConfigMutation(params.sessionId, async (mutationSignal) => {
          assertLifecycleActive(signal);
          assertLifecycleActive(mutationSignal);
          if (active.pending) {
            active.pending.contextMode = contextMode;
          } else {
            await runtime.setSessionContextStrategy?.(active.session.sessionId, { contextMode });
          }
        });
        assertLifecycleActive(signal);
      } else if (params.configId === ACP_CONFIG_STAGES) {
        const stages = parseAcpStagesValue(params.value);
        if (!stages) {
          throw acp.RequestError.invalidParams(
            { allowed: [...STAGE_TRACKING_MODES] },
            `Invalid ${ACP_CONFIG_STAGES}: ${params.value}`,
          );
        }
        await runSessionConfigMutation(params.sessionId, async (mutationSignal) => {
          assertLifecycleActive(signal);
          assertLifecycleActive(mutationSignal);
          if (active.pending) {
            active.pending.stages = stages;
          } else {
            await runtime.setSessionContextStrategy?.(active.session.sessionId, { stages });
          }
        });
        assertLifecycleActive(signal);
      } else {
        throw acp.RequestError.invalidParams(
          undefined,
          `Unsupported Session configuration option: ${params.configId}`,
        );
      }

      if (!active.pending) {
        active.session = await runtime.getSession(active.session.sessionId);
        assertLifecycleActive(signal);
      }
      const pendingStrategy = active.pending
        ? {
            ...(active.pending.contextMode !== undefined
              ? { contextMode: active.pending.contextMode }
              : {}),
            ...(active.pending.stages !== undefined ? { stages: active.pending.stages } : {}),
          }
        : undefined;
      const control = await getTuiAcpSessionControlState(runtime, active.session, {
        persisted: !active.pending,
        ...(pendingStrategy &&
        (pendingStrategy.contextMode !== undefined || pendingStrategy.stages !== undefined)
          ? { pendingStrategy }
          : {}),
      });
      assertLifecycleActive(signal);
      if (params.configId !== ACP_CONFIG_PERMISSION_MODE) {
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: control.configOptions,
          },
        });
      }
      return { configOptions: control.configOptions };
    });
  });

  app.onRequest(acp.methods.agent.session.prompt, async (context) => {
    const contextStrategyRequest = parseAcpContextStrategyMeta(context.params._meta);
    if (promptCancelLatches.delete(context.params.sessionId)) {
      return { stopReason: 'cancelled' };
    }
    const admissionCancelEpoch = promptCancelEpochs.get(context.params.sessionId) ?? 0;
    const admission = await runSessionLifecycle(context.params.sessionId, async (signal) => {
      const isCancelled = () =>
        signal.aborted ||
        context.signal.aborted ||
        (promptCancelEpochs.get(context.params.sessionId) ?? 0) !== admissionCancelEpoch;
      if (isCancelled()) return { cancelled: true as const };
      const active = sessions.get(context.params.sessionId);
      if (!active) {
        throw acp.RequestError.resourceNotFound(context.params.sessionId);
      }
      if (active.activePrompt) {
        throw acp.RequestError.invalidParams(
          undefined,
          'A prompt is already active for this session.',
        );
      }
      if (active.pending) {
        if (contextStrategyRequest.contextMode !== undefined) {
          active.pending.contextMode = contextStrategyRequest.contextMode;
        }
        if (contextStrategyRequest.stages !== undefined) {
          active.pending.stages = contextStrategyRequest.stages;
        }
        await materializeSession(active);
        if (isCancelled()) return { cancelled: true as const };
      } else if (
        contextStrategyRequest.contextMode !== undefined ||
        contextStrategyRequest.stages !== undefined
      ) {
        await runtime.setSessionContextStrategy?.(
          active.session.sessionId,
          contextStrategyRequest,
        );
      }
      if (active.lastPromptTurnIds) {
        const waitController = new AbortController();
        promptAdmissionWaitControllers.set(context.params.sessionId, waitController);
        let outcome: TurnSettleOutcome = 'unknown';
        try {
          outcome = await waitForTurnSettle(
            runtime,
            active.session.sessionId,
            AbortSignal.any([signal, context.signal, waitController.signal]),
            admissionConfig,
          );
        } catch {
          outcome = 'unknown';
        } finally {
          if (promptAdmissionWaitControllers.get(context.params.sessionId) === waitController) {
            promptAdmissionWaitControllers.delete(context.params.sessionId);
          }
        }
        if (isCancelled()) return { cancelled: true as const };
        const waitError = admissionWaitError(outcome, admissionConfig.maxWaitMs);
        if (waitError) throw waitError;
      }

      // A slash command may run a manual compaction, which takes seconds. The
      // Prompt's cancellation must reach it while it runs: the listener for
      // the Turn is attached only after admission, so the command phase has
      // its own.
      const commandAbort = new AbortController();
      active.commandAbort = commandAbort;
      const cancelCommand = () => commandAbort.abort(context.signal.reason);
      context.signal.addEventListener('abort', cancelCommand, { once: true });
      if (context.signal.aborted) cancelCommand();
      let command: Awaited<ReturnType<typeof executeTuiAcpCommand>>;
      try {
        command = await executeTuiAcpCommand({
          runtime,
          sessionId: active.session.sessionId,
          agentName: active.session.agentName,
          workspaceDir: active.session.workspaceDir,
          prompt: context.params.prompt,
          signal: commandAbort.signal,
        });
      } finally {
        context.signal.removeEventListener('abort', cancelCommand);
        if (active.commandAbort === commandAbort) active.commandAbort = undefined;
      }
      if (isCancelled()) return { cancelled: true as const };
      if (command.handled) {
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: command.output },
          },
        });
        return { handled: true as const };
      }

      const submittedModeIntent = active.pendingModeIntent;
      const previousMode =
        active.session.interactionMode === 'plan' ? ACP_MODE_PLAN : ACP_MODE_DEFAULT;
      const requestedTurnId = context.params._meta?.['minimax-code/turnId'];
      if (
        requestedTurnId !== undefined &&
        (typeof requestedTurnId !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestedTurnId))
      ) {
        throw acp.RequestError.invalidParams(undefined, 'Invalid native Turn ID.');
      }
      const turnId = requestedTurnId ?? createTurnId();
      const promptController = new AbortController();
      const activePrompt: NonNullable<AcpSession['activePrompt']> = {
        controller: promptController,
        continuation: new TuiAcpPromptContinuation(active.session.sessionId, turnId),
        targetModeId:
          submittedModeIntent === 'plan-entry'
            ? ACP_MODE_PLAN
            : submittedModeIntent === 'plan-exit'
              ? ACP_MODE_DEFAULT
              : previousMode,
      };
      active.activePrompt = activePrompt;
      // This Prompt's Turn commits history without per-commit events; mark the
      // Session live so history reads stay per-request fresh until it settles.
      markSessionHistoryTurnStarted(
        sessionHistorySnapshots,
        sessionHistoryActiveTurns,
        context.params.sessionId,
      );
      return {
        handled: false as const,
        active,
        activePrompt,
        previousMode,
        promptController,
        submittedModeIntent,
        turnId,
      };
    });
    if ('cancelled' in admission) {
      return { stopReason: 'cancelled' };
    }
    if (admission.handled) {
      return { stopReason: 'end_turn' };
    }

    const { active, activePrompt, previousMode, promptController, submittedModeIntent, turnId } =
      admission;
    let modeIntentAccepted = false;
    const cancel = () => {
      promptController.abort(context.signal.reason);
      activePrompt.cancellation ??= active.coordinator.abort();
    };
    context.signal.addEventListener('abort', cancel, { once: true });
    if (context.signal.aborted) cancel();
    const pendingUpdates: Promise<void>[] = [];
    const projector = new TuiAcpUpdateProjector();
    const onSessionEvent = (event: TuiStreamEvent) => {
      for (const update of projector.project(event)) {
        pendingUpdates.push(
          context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update,
          }),
        );
      }
    };

    const promptStartedAt = Date.now();
    const respond = async (
      stopReason: 'end_turn' | 'cancelled' | 'max_turn_requests',
      outcome: TuiRunResult['outcome'],
      continuationTurnIds: readonly string[] = [],
    ): Promise<acp.PromptResponse> => {
      try {
        return await buildAcpPromptResponse({
          runtime,
          sessionId: context.params.sessionId,
          stopReason,
          outcome,
          continuationTurnIds,
          durationMs: Date.now() - promptStartedAt,
        });
      } catch {
        // Usage is an extra. A failure to read it must never fail the prompt.
        return { stopReason };
      }
    };

    const continuationTurnIds: string[] = [];
    const recordContinuationTurn = (continuationTurnId: string | undefined): void => {
      if (continuationTurnId && !continuationTurnIds.includes(continuationTurnId)) {
        continuationTurnIds.push(continuationTurnId);
      }
      if (!promptController.signal.aborted && active.activePrompt === activePrompt) {
        activePrompt.steerableTurnId = continuationTurnId;
      }
    };
    const settlePrompt = async (
      stopReason: 'end_turn' | 'cancelled',
    ): Promise<'end_turn' | 'cancelled'> => {
      if (stopReason !== 'end_turn') return stopReason;
      return followSettledTurns({
        runtime,
        sessionId: active.session.sessionId,
        followedTurnIds: [turnId, ...continuationTurnIds],
        signal: promptController.signal,
        continuation: activePrompt.continuation,
        onSessionEvent,
        onFollowTurn: recordContinuationTurn,
        settle: options.settle ?? {},
      });
    };

    try {
      if (promptController.signal.aborted) return { stopReason: 'cancelled' };
      const onRunAccepted = () => {
        modeIntentAccepted = true;
        if (!promptController.signal.aborted && active.activePrompt === activePrompt) {
          activePrompt.steerableTurnId = turnId;
        }
      };
      let result: TuiRunResult;
      let retryWaitOutcome: TurnSettleOutcome | undefined;
      for (let attempt = 0; ; attempt += 1) {
        result = await executeTuiInteractiveTurn({
          request: {
            turnId,
            session: Promise.resolve(active.session),
            content: promptToText(context.params.prompt),
            workspace: active.session.workspaceDir ?? process.cwd(),
            version: options.version,
            ...(submittedModeIntent ? { clientIntent: submittedModeIntent } : {}),
          },
          coordinator: active.coordinator,
          isActive: () =>
            !promptController.signal.aborted &&
            sessions.get(context.params.sessionId) === active &&
            active.activePrompt === activePrompt,
          onSessionEvent,
          onRunAccepted,
        });
        if (!isSessionBusyResult(result) || attempt >= 1) break;
        retryWaitOutcome = await waitForTurnSettle(
          runtime,
          active.session.sessionId,
          promptController.signal,
          admissionConfig,
        );
        if (promptController.signal.aborted || !canRetryAfterWait(retryWaitOutcome)) break;
      }
      activePrompt.steerableTurnId = undefined;
      if (promptController.signal.aborted && isSessionBusyResult(result)) {
        await Promise.all(pendingUpdates);
        return respond('cancelled', result.outcome, continuationTurnIds);
      }
      if (retryWaitOutcome === 'decision-blocked' && isSessionBusyResult(result)) {
        await Promise.all(pendingUpdates);
        throw acpDecisionBlockedRequestError();
      }
      if (isQuestionnaireContinuation(result)) {
        const followed = await followQuestionnaireContinuations({
          runtime,
          sessionId: active.session.sessionId,
          initialTurnId: turnId,
          signal: promptController.signal,
          continuation: activePrompt.continuation,
          onSessionEvent,
          onSteerableTurnChange: recordContinuationTurn,
        });
        const settledStopReason = await settlePrompt(followed.stopReason);
        await Promise.all(pendingUpdates);
        return respond(settledStopReason, result.outcome, continuationTurnIds);
      }
      if (result.status === 'succeeded') {
        const settledStopReason = await settlePrompt('end_turn');
        await Promise.all(pendingUpdates);
        return respond(settledStopReason, result.outcome, continuationTurnIds);
      }
      await Promise.all(pendingUpdates);
      if (result.status === 'cancelled') return respond('cancelled', result.outcome);
      if (result.status === 'limit_exceeded') return respond('max_turn_requests', result.outcome);
      const failure = result.outcome.error;
      // Wave 2 (incident 2026-11-05, verdict §2.2в): the turn window closed
      // before the turn ended and the reattach failed. The turn may STILL be
      // running — this is NEVER `end_turn` and never a plain runtime failure:
      // a structured `turn_detached` error lets the client decide (wait, read
      // history, retry).
      if (failure?.code === 'TURN_DETACHED') {
        throw acp.RequestError.internalError(
          {
            code: 'turn_detached',
            sessionId: context.params.sessionId,
            turnId,
            resumable: true,
          },
          `NCode lost the turn window (turn may still be running): ${
            result.error ?? failure.message
          }`,
        );
      }
      const status = await runtime.getTurnStatus?.(context.params.sessionId, turnId)
        .catch(() => undefined);
      const activity = status?.latestActivity;
      if (activity?.turnId === turnId && activity.outcome === 'failed') {
        const reason = activity.failureReason ?? null;
        throw acp.RequestError.internalError(
          { code: 'turn_failed', turnId, reason },
          reason ?? 'NCode Runtime failed.',
        );
      }
      const busyDetails = busyErrorDetails(result);
      if (busyDetails) {
        throw acp.RequestError.internalError(
          busyDetails,
          failure?.code !== undefined
            ? `NCode refused the prompt (${failure.code}): ${result.error ?? failure.message}`
            : result.error
              ? `NCode Runtime failed: ${result.error}`
              : 'NCode Runtime failed.',
        );
      }
      // Structured reason (incident 2026-11-05): an admission-class refusal
      // (e.g. a busy session, `code: 'local_session_busy'`) is NOT a runtime
      // failure — surface its code in `data` and say "refused", keeping the
      // old prefix only for codeless runtime failures.
      if (failure?.code !== undefined) {
        throw acp.RequestError.internalError(
          { code: failure.code, retryable: failure.retryable === true },
          `NCode refused the prompt (${failure.code}): ${result.error ?? failure.message}`,
        );
      }
      throw acp.RequestError.internalError(
        undefined,
        result.error
          ? `NCode Runtime failed: ${result.error}`
          : 'NCode Runtime failed.',
      );
    } finally {
      // The local reader can close before the daemon has released its Turn.
      // A cancelled response must not invite the next prompt into that gap.
      await activePrompt.cancellation;
      context.signal.removeEventListener('abort', cancel);
      active.lastPromptTurnIds = new Set([turnId, ...continuationTurnIds]);
      markSessionHistoryTurnSettled(
        sessionHistorySnapshots,
        sessionHistoryActiveTurns,
        context.params.sessionId,
      );
      if (active.activePrompt === activePrompt) active.activePrompt = undefined;
      if (modeIntentAccepted && active.pendingModeIntent === submittedModeIntent) {
        active.pendingModeIntent = undefined;
      }
      try {
        const refreshed = await runtime.getSession(active.session.sessionId);
        const isCurrent = () => sessions.get(context.params.sessionId) === active;
        if (isCurrent()) active.session = refreshed;
        const currentMode = refreshed.interactionMode === 'plan' ? ACP_MODE_PLAN : ACP_MODE_DEFAULT;
        if (isCurrent() && currentMode !== previousMode) {
          await context.client.notify(acp.methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: { sessionUpdate: 'current_mode_update', currentModeId: currentMode },
          });
        }
        await notifyUsageUpdate(
          runtime,
          context.client,
          context.params.sessionId,
          active.session.sessionId,
          isCurrent,
        );
      } catch {
        // Control-plane refresh is fail-open after the Prompt has already settled.
      }
    }
  });

  app.onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
    const active = sessions.get(params.sessionId);
    if (!active && !runSessionLifecycle.has(params.sessionId)) return;
    promptCancelEpochs.set(params.sessionId, (promptCancelEpochs.get(params.sessionId) ?? 0) + 1);
    promptAdmissionWaitControllers
      .get(params.sessionId)
      ?.abort(new Error('ACP session cancelled.'));
    if (!active?.activePrompt) {
      // No Turn is admitted yet: a slash command may still be running, and a
      // `/compact` among them is a compaction the cancel must stop now.
      active?.commandAbort?.abort(new Error('ACP session cancelled.'));
      promptCancelLatches.add(params.sessionId);
      const clear = setImmediate(() => promptCancelLatches.delete(params.sessionId));
      clear.unref();
      return;
    }
    const prompt = active.activePrompt;
    prompt.cancellation ??= active.coordinator.abort();
    prompt.controller.abort(new Error('ACP session cancelled.'));
    await prompt.cancellation;
  });

  return app;
}

function createRuntimeControlProjections(options: {
  readonly runtime: TuiAcpRuntime;
  readonly client: acp.AgentContext;
  readonly clientCapabilities: acp.ClientCapabilities;
  readonly sessions: Map<string, AcpSession>;
  readonly activePlans: Map<
    string,
    { readonly delivered: Promise<boolean>; readonly attachment: AcpSession }
  >;
  readonly planAttachments: Map<string, AcpSession>;
  readonly runtimeParentSessionIds: ReadonlyMap<string, string>;
  readonly event: TuiRuntimeEvent;
}): readonly TuiAcpRuntimeProjection[] {
  const projections: TuiAcpRuntimeProjection[] = [];
  const resolved = resolveAttachedRuntimeSession(options.sessions, options.event.sessionId);
  if (resolved) {
    const [acpSessionId, active] = resolved;
    if (options.event.type === 'session.llm_retry' &&
      ((options.event.status === 'waiting' && options.event.error?.reason === 'usage_limit') || active.subscriptionWaitCallIds?.has(options.event.callId))) {
      const event = options.event;
      active.subscriptionWaitCallIds ??= new Set();
      if (event.status === 'waiting') active.subscriptionWaitCallIds.add(event.callId);
      else active.subscriptionWaitCallIds.delete(event.callId);
      projections.push({
        key: `${acpSessionId}\0subscription-wait:${event.callId}:${event.status}`,
        run: async (signal) => {
          if (!isCurrentAttachment(options.sessions, acpSessionId, active, signal)) return;
          await options.client.notify(acp.methods.client.session.update, {
            sessionId: acpSessionId,
            update: { sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `\n${subscriptionWaitText(event)}\n` },
              _meta: { informational: true, severity: event.status === 'waiting' ? 'warning' : 'info',
                subscriptionStatus: event.status, nextRetryAtMs: event.nextRetryAtMs } },
          });
        },
      });
    }
    if (options.event.type === 'session.compaction.progress') {
      const event = options.event;
      projections.push({
        key: `${acpSessionId}\0compaction-progress:${event.progressId}`,
        run: async (signal) => {
          if (!isCurrentAttachment(options.sessions, acpSessionId, active, signal)) return;
          await options.client.notify(acp.methods.client.session.update, {
            sessionId: acpSessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `\n${compactionProgressText(event.stage)}\n` },
              _meta: { compactionStage: event.stage, informational: true },
            },
          });
        },
      });
    }
    if (options.event.type === 'session.title_updated' || isSessionActivityEvent(options.event)) {
      const event = options.event;
      projections.push({
        key:
          event.type === 'session.title_updated'
            ? `${acpSessionId}\0session-title`
            : `${acpSessionId}\0session-activity`,
        run: async (signal) => {
          if (!isCurrentAttachment(options.sessions, acpSessionId, active, signal)) return;
          if (event.type === 'session.title_updated') {
            active.session = { ...active.session, title: event.title };
          }
          await options.client.notify(acp.methods.client.session.update, {
            sessionId: acpSessionId,
            update: {
              sessionUpdate: 'session_info_update',
              ...(event.type === 'session.title_updated' ? { title: event.title } : {}),
              updatedAt: new Date(event.timestampMs).toISOString(),
            },
          });
        },
      });
    }
    if (shouldRefreshMode(options.event)) {
      projections.push({
        key: `${acpSessionId}\0session-state`,
        run: (signal) =>
          refreshAttachedMode(options.runtime, options.client, acpSessionId, active, () =>
            isCurrentAttachment(options.sessions, acpSessionId, active, signal),
          ),
      });
    }
    if (
      options.event.type === 'session.finish' ||
      options.event.type === 'session.compaction.completed'
    ) {
      const runtimeSessionId = active.session.sessionId;
      projections.push({
        key: `${acpSessionId}\0usage`,
        run: (signal) =>
          notifyUsageUpdate(options.runtime, options.client, acpSessionId, runtimeSessionId, () =>
            isCurrentAttachment(options.sessions, acpSessionId, active, signal),
          ),
      });
    }
  }

  if (
    options.clientCapabilities.plan &&
    options.event.type === 'questionnaire.ask' &&
    options.event.request.mode === 'plan' &&
    options.event.request.modePayload?.planReview
  ) {
    const planResolved = resolveOwnedRuntimeSession(
      options.sessions,
      options.runtimeParentSessionIds,
      options.event.request.requester?.sessionId ?? options.event.sessionId,
    );
    if (planResolved) {
      const [sessionId, attachment] = planResolved;
      const planId = options.event.request.id;
      const key = planKey(sessionId, planId);
      const markdown = options.event.request.modePayload.planReview.markdown;
      options.planAttachments.set(key, attachment);
      projections.push({
        key: planProjectionKey(sessionId, planId),
        run: async (signal) => {
          if (
            !isCurrentAttachment(options.sessions, sessionId, attachment, signal) ||
            options.planAttachments.get(key) !== attachment
          ) {
            return;
          }
          const record = {
            attachment,
            delivered: options.client
              .notify(acp.methods.client.session.update, {
                sessionId,
                update: {
                  sessionUpdate: 'plan_update',
                  plan: { type: 'markdown', planId, content: markdown },
                },
              })
              .then(
                () => true,
                () => false,
              ),
          };
          options.activePlans.set(key, record);
          if (!(await record.delivered) && options.activePlans.get(key) === record) {
            options.activePlans.delete(key);
          }
        },
      });
    }
  }

  if (!supportsTuiAcpExtensionNotifications(options.clientCapabilities)) return projections;
  if (resolved && options.event.type === 'session.queue.updated') {
    const [acpSessionId, active] = resolved;
    const runtimeSessionId = active.session.sessionId;
    projections.push({
      key: `${acpSessionId}\0queue`,
      run: async (signal) => {
        const isCurrent = () => isCurrentAttachment(options.sessions, acpSessionId, active, signal);
        if (!isCurrent()) return;
        const items = await options.runtime.listQueuedMessages(runtimeSessionId);
        if (!isCurrent()) return;
        await options.client.notify('mcode/session/queue_update', {
          sessionId: acpSessionId,
          items,
        });
      },
    });
  }
  const goalEnabled = options.runtime.isGoalEnabled();
  if (goalEnabled && resolved && options.event.type === 'thread_goal.updated') {
    const [acpSessionId, active] = resolved;
    const goal = options.event.goal;
    projections.push({
      key: `${acpSessionId}\0goal`,
      run: async (signal) => {
        if (!isCurrentAttachment(options.sessions, acpSessionId, active, signal)) return;
        await options.client.notify('mcode/session/goal_update', {
          sessionId: acpSessionId,
          goal,
        });
      },
    });
  }
  if (goalEnabled && resolved && options.event.type === 'thread_goal.cleared') {
    const [acpSessionId, active] = resolved;
    const goalId = options.event.goalId;
    projections.push({
      key: `${acpSessionId}\0goal`,
      run: async (signal) => {
        if (!isCurrentAttachment(options.sessions, acpSessionId, active, signal)) return;
        await options.client.notify('mcode/session/goal_update', {
          sessionId: acpSessionId,
          goal: null,
          goalId,
        });
      },
    });
  }
  if (isDelegationRefreshEvent(options.event)) {
    const attachments = [...options.sessions.entries()];
    projections.push({
      key: 'delegation',
      run: (signal) =>
        notifyDelegationUpdates(
          options.runtime,
          options.client,
          options.sessions,
          attachments,
          signal,
        ),
    });
  }
  return projections;
}

function planKey(sessionId: string, planId: string): string {
  return `${sessionId}\0${planId}`;
}

function planProjectionKey(sessionId: string, planId: string): string {
  return `${sessionId}\0plan\0${planId}`;
}

async function notifyDelegationUpdates(
  runtime: TuiAcpRuntime,
  client: acp.AgentContext,
  sessions: ReadonlyMap<string, AcpSession>,
  attachments: readonly (readonly [string, AcpSession])[],
  signal: AbortSignal,
): Promise<void> {
  const snapshots = new Map<string, Awaited<ReturnType<TuiAcpRuntime['getDelegationSnapshot']>>>();
  for (const [acpSessionId, active] of attachments) {
    const isCurrent = () => !signal.aborted && sessions.get(acpSessionId) === active;
    if (!isCurrent()) continue;
    const rootSessionId = await resolveRootSessionId(runtime, active.session);
    if (!isCurrent()) continue;
    let snapshot = snapshots.get(rootSessionId);
    if (!snapshot) {
      snapshot = await runtime.getDelegationSnapshot(rootSessionId);
      snapshots.set(rootSessionId, snapshot);
    }
    if (!isCurrent()) continue;
    await client.notify('mcode/session/delegation_update', {
      sessionId: acpSessionId,
      snapshot,
    });
  }
}

async function notifyPermissionConfigUpdates(
  runtime: TuiAcpRuntime,
  client: acp.AgentContext,
  sessions: ReadonlyMap<string, AcpSession>,
  attachments: readonly (readonly [string, AcpSession])[],
  timeoutMs: number,
): Promise<void> {
  for (const [sessionId, attached] of attachments) {
    if (sessions.get(sessionId) !== attached) continue;
    await notifyWithDeadline(
      (async () => {
        if (sessions.get(sessionId) !== attached) return;
        const control = await getTuiAcpSessionControlState(runtime, attached.session, {
          persisted: !attached.pending,
        });
        if (sessions.get(sessionId) !== attached) return;
        await client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: control.configOptions,
          },
        });
      })(),
      timeoutMs,
    );
  }
}

async function notifyWithDeadline(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('ACP required notification delivery timed out.')),
          Math.max(0, timeoutMs),
        );
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function refreshAttachedMode(
  runtime: TuiAcpRuntime,
  client: acp.AgentContext,
  acpSessionId: string,
  active: AcpSession,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent()) return;
  const previous = active.session.interactionMode === 'plan' ? ACP_MODE_PLAN : ACP_MODE_DEFAULT;
  const session = await runtime.getSession(active.session.sessionId);
  if (!isCurrent()) return;
  active.session = { ...active.session, interactionMode: session.interactionMode };
  const current = session.interactionMode === 'plan' ? ACP_MODE_PLAN : ACP_MODE_DEFAULT;
  if (current === previous) return;
  if (!isCurrent()) return;
  await client.notify(acp.methods.client.session.update, {
    sessionId: acpSessionId,
    update: { sessionUpdate: 'current_mode_update', currentModeId: current },
  });
}

async function notifyUsageUpdate(
  runtime: TuiAcpRuntime,
  client: acp.AgentContext,
  acpSessionId: string,
  runtimeSessionId: string,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent()) return;
  const snapshot = await runtime.getContextSnapshot(runtimeSessionId);
  if (!isCurrent()) return;
  const usage = await runtime.getSessionUsage(runtimeSessionId);
  if (!isCurrent()) return;
  const update = usageUpdate(snapshot, usage);
  if (!update) return;
  if (!isCurrent()) return;
  await client.notify(acp.methods.client.session.update, {
    sessionId: acpSessionId,
    update: { sessionUpdate: 'usage_update', ...update },
  });
}

function resolveAttachedRuntimeSession(
  sessions: ReadonlyMap<string, AcpSession>,
  runtimeSessionId: string | undefined,
): [string, AcpSession] | undefined {
  if (!runtimeSessionId) return undefined;
  for (const entry of sessions) {
    if (entry[1].session.sessionId === runtimeSessionId) return entry;
  }
  return undefined;
}

function resolveOwnedRuntimeSession(
  sessions: ReadonlyMap<string, AcpSession>,
  runtimeParentSessionIds: ReadonlyMap<string, string>,
  runtimeSessionId: string | undefined,
): [string, AcpSession] | undefined {
  const visited = new Set<string>();
  let current = runtimeSessionId;
  while (current && !visited.has(current)) {
    visited.add(current);
    const resolved = resolveAttachedRuntimeSession(sessions, current);
    if (resolved) return resolved;
    current = runtimeParentSessionIds.get(current);
  }
  return undefined;
}

async function hydrateRuntimeAncestry(
  runtime: TuiAcpRuntime,
  runtimeParentSessionIds: Map<string, string>,
  rootSessionId: string,
  signal: AbortSignal,
): Promise<void> {
  const snapshot = await runtime.getDelegationSnapshot(rootSessionId);
  assertLifecycleActive(signal);
  const staleDescendants = [...runtimeParentSessionIds.keys()].filter((sessionId) =>
    hasRuntimeAncestor(runtimeParentSessionIds, sessionId, rootSessionId),
  );
  for (const sessionId of staleDescendants) runtimeParentSessionIds.delete(sessionId);
  for (const member of snapshot.members) {
    runtimeParentSessionIds.set(member.sessionId, member.parentSessionId);
  }
}

function hasRuntimeAncestor(
  runtimeParentSessionIds: ReadonlyMap<string, string>,
  sessionId: string,
  ancestorSessionId: string,
): boolean {
  const visited = new Set<string>();
  let current: string | undefined = sessionId;
  while (current && !visited.has(current)) {
    if (current === ancestorSessionId) return true;
    visited.add(current);
    current = runtimeParentSessionIds.get(current);
  }
  return false;
}

function isCurrentAttachment(
  sessions: ReadonlyMap<string, AcpSession>,
  acpSessionId: string,
  active: AcpSession,
  signal: AbortSignal,
): boolean {
  return !signal.aborted && sessions.get(acpSessionId) === active;
}

function requireAttachedSession(
  sessions: ReadonlyMap<string, AcpSession>,
  sessionId: string,
): AcpSession {
  const active = sessions.get(sessionId);
  if (!active) throw acp.RequestError.resourceNotFound(sessionId);
  return active;
}

function parsePermissionMode(value: string): TuiSessionPermissionMode {
  if (value === 'default' || value === 'auto' || value === 'bypassPermissions') return value;
  throw acp.RequestError.invalidParams(undefined, `Unsupported permission mode: ${value}`);
}

/** `_meta["minimax-code/permissionMode"]` — absent, valid, or invalid (spec §2.2). */
function parseAcpPermissionModeMeta(
  meta: unknown,
): { readonly mode?: TuiSessionPermissionMode; readonly invalid?: unknown } {
  const raw =
    typeof meta === 'object' && meta !== null && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)[ACP_PERMISSION_MODE_META_KEY]
      : undefined;
  if (raw === undefined) return {};
  const mode = ACP_PERMISSION_MODE_VALUES.find((candidate) => candidate === raw);
  return mode ? { mode } : { invalid: raw };
}

function assertAcpPermissionModeMetaValid(
  request: ReturnType<typeof parseAcpPermissionModeMeta>,
): void {
  if (request.invalid === undefined) return;
  throw acp.RequestError.invalidParams(
    { allowed: [...ACP_PERMISSION_MODE_VALUES] },
    `invalid ${ACP_PERMISSION_MODE_META_KEY}`,
  );
}

function parseAcpContextModeValue(raw: unknown): ContextStrategyPreset | undefined {
  return typeof raw === 'string'
    ? CONTEXT_STRATEGY_PRESETS.find((candidate) => candidate === raw)
    : undefined;
}

function parseAcpStagesValue(raw: unknown): StageTrackingMode | undefined {
  return typeof raw === 'string'
    ? STAGE_TRACKING_MODES.find((candidate) => candidate === raw)
    : undefined;
}

function readFirstMetaValue(
  meta: unknown,
  keys: readonly string[],
): { readonly key: string; readonly value: unknown } | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined;
  const record = meta as Record<string, unknown>;
  for (const key of keys) {
    if (record[key] !== undefined) {
      return { key, value: record[key] };
    }
  }
  return undefined;
}

/** `_meta["minimax-code/contextMode"]` / `ncode/contextMode` and `stages`. */
function parseAcpContextStrategyMeta(meta: unknown): {
  readonly contextMode?: ContextStrategyPreset;
  readonly stages?: StageTrackingMode;
} {
  const modeEntry = readFirstMetaValue(meta, ACP_CONTEXT_MODE_META_KEYS);
  let contextMode: ContextStrategyPreset | undefined;
  if (modeEntry !== undefined) {
    contextMode = parseAcpContextModeValue(modeEntry.value);
    if (!contextMode) {
      throw acp.RequestError.invalidParams(
        { allowed: [...CONTEXT_STRATEGY_PRESETS] },
        `invalid ${modeEntry.key} (expected graph, fold, or raw)`,
      );
    }
  }
  const stagesEntry = readFirstMetaValue(meta, ACP_STAGES_META_KEYS);
  let stages: StageTrackingMode | undefined;
  if (stagesEntry !== undefined) {
    stages = parseAcpStagesValue(stagesEntry.value);
    if (!stages) {
      throw acp.RequestError.invalidParams(
        { allowed: [...STAGE_TRACKING_MODES] },
        `invalid ${stagesEntry.key} (expected steer, track, or off)`,
      );
    }
  }
  return {
    ...(contextMode !== undefined ? { contextMode } : {}),
    ...(stages !== undefined ? { stages } : {}),
  };
}

/** `session/new` without `_meta` snapshots the process mode (§2.2). */
async function resolveNewSessionPermissionMode(
  runtime: TuiAcpRuntime,
): Promise<{ readonly mode: TuiSessionPermissionMode; readonly origin: 'new-default' }> {
  const processMode = await runtime.getPermissionMode().catch(() => undefined);
  if (processMode === 'off') {
    // §6.6: an ACP Session can never run in `off`; the operator's "checks
    // off" intent maps to `bypassPermissions`.
    acpLog.info('permission.mode_snapshot_mapped', { from: 'off', to: 'bypassPermissions' });
    return { mode: 'bypassPermissions', origin: 'new-default' };
  }
  return {
    mode: processMode === 'auto' || processMode === 'bypassPermissions' ? processMode : 'default',
    origin: 'new-default',
  };
}

/** Binds the Session's permission mode; maps registry/runtime errors onto ACP errors. */
async function bindAcpSessionPermissionMode(
  runtime: TuiAcpRuntime,
  sessionId: string,
  mode: TuiSessionPermissionMode,
  origin: TuiSessionPermissionModeOrigin,
): Promise<void> {
  const result = await callAcpSessionPermissionMode(runtime, (port) => {
    if (typeof port.bindSessionPermissionMode !== 'function') {
      throw new TuiSessionPermissionModeUnsupportedError();
    }
    return port.bindSessionPermissionMode(sessionId, mode, origin);
  });
  if (!result.ok) {
    throw acp.RequestError.invalidParams(
      { currentValue: result.error.currentValue },
      result.error.code === 'turn_active'
        ? 'a turn is active in this session; retry with its current permissionMode or after the turn ends'
        : 'permissionMode is fixed for this session',
    );
  }
}

async function callAcpSessionPermissionMode<T>(
  runtime: TuiAcpRuntime,
  call: (port: TuiAcpRuntime) => Promise<T>,
): Promise<T> {
  try {
    return await call(runtime);
  } catch (error) {
    if (error instanceof TuiSessionPermissionModeUnsupportedError) {
      throw acp.RequestError.internalError(undefined, error.message);
    }
    throw error;
  }
}

function isAdvertisedModelSelection(
  models: readonly TuiModel[],
  selection: { readonly providerId: string; readonly modelId: string; readonly variant?: string },
): boolean {
  return models.some(
    (model) =>
      model.providerId === selection.providerId &&
      model.modelId === selection.modelId &&
      modelSupportsVariant(model, selection.variant),
  );
}

function isSessionActivityEvent(event: TuiRuntimeEvent): boolean {
  return (
    event.type === 'session.start' ||
    event.type === 'session.finish' ||
    event.type === 'session.error' ||
    event.type === 'session.abort' ||
    event.type === 'session.queue.updated' ||
    event.type === 'session.compaction.completed'
  );
}

function shouldRefreshMode(event: TuiRuntimeEvent): boolean {
  return (
    event.type === 'session.start' ||
    event.type === 'session.finish' ||
    event.type === 'session.abort' ||
    event.type === 'questionnaire.ask' ||
    event.type === 'questionnaire.dismiss' ||
    event.type === 'questionnaire.superseded'
  );
}

function isDelegationRefreshEvent(event: TuiRuntimeEvent): boolean {
  return (
    event.type === 'session.created' ||
    event.type === 'session.start' ||
    event.type === 'session.finish' ||
    event.type === 'session.error' ||
    event.type === 'session.abort' ||
    event.type === 'session.active_run.action' ||
    event.type === 'permission.ask' ||
    event.type === 'permission.resolved' ||
    event.type === 'questionnaire.ask' ||
    event.type === 'questionnaire.dismiss' ||
    event.type === 'questionnaire.superseded'
  );
}

function assertNoAdditionalDirectories(directories: readonly string[] | undefined): void {
  if (!directories?.length) return;
  throw acp.RequestError.invalidParams(
    undefined,
    'Additional directories are not supported by NCode ACP.',
  );
}

async function getPersistedSession(runtime: TuiAcpRuntime, sessionId: string): Promise<TuiSession> {
  try {
    return await runtime.getSession(sessionId);
  } catch {
    throw acp.RequestError.resourceNotFound(sessionId);
  }
}

function assertMatchingCwd(session: TuiSession, requestedCwd: string): void {
  if (!isAbsolute(requestedCwd)) {
    throw acp.RequestError.invalidParams(
      undefined,
      `Requested cwd must be an absolute path: ${requestedCwd}.`,
    );
  }
  const persistedCwd = session.workspaceDir;
  if (!persistedCwd) {
    throw acp.RequestError.invalidParams(
      undefined,
      `Session ${session.sessionId} has no persisted workspace; cannot verify the requested cwd ${requestedCwd}.`,
    );
  }
  if (normalizeComparablePath(persistedCwd) !== normalizeComparablePath(requestedCwd)) {
    // Direct constructor (not invalidParams) so the wire message is exactly the
    // guidance text; invalidParams would prefix it with "Invalid params: ".
    throw new acp.RequestError(
      -32602,
      `Requested cwd ${requestedCwd} does not match the persisted session workspace ${persistedCwd}. ` +
        `Resume with cwd: "${persistedCwd}" or omit cwd.`,
      { code: 'session_cwd_mismatch', requestedCwd, persistedCwd },
    );
  }
}

function assertAcpSessionUsable(session: TuiSession): void {
  if (!isTuiInternalSubagentSession(session)) return;
  throw acp.RequestError.invalidParams(
    undefined,
    'Sub-agent Sessions are internal and cannot be opened.',
  );
}

function normalizeComparablePath(value: string): string {
  const normalized = resolve(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function toAcpSessionInfo(session: TuiSession): acp.SessionInfo[] {
  if (isTuiInternalSubagentSession(session)) return [];
  const cwd = session.workspaceDir;
  if (!cwd || !isAbsolute(cwd)) return [];
  const updatedAt = toIsoTimestamp(session.updatedAt);
  return [
    {
      sessionId: session.sessionId,
      cwd,
      ...(session.title ? { title: session.title } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    },
  ];
}

function toIsoTimestamp(value: number | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const numeric = typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  const timestamp =
    typeof value === 'number' ? value : Number.isFinite(numeric) ? numeric : Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  return new Date(timestamp).toISOString();
}

async function loadCompleteHistory(
  runtime: TuiAcpRuntime,
  sessionId: string,
  signal: AbortSignal,
  pageSize = ACP_HISTORY_PAGE_SIZE,
): Promise<TuiMessage[]> {
  const pages: TuiMessage[][] = [];
  const seenCursors = new Set<string>();
  let before: string | undefined;
  for (;;) {
    assertLifecycleActive(signal);
    const page = await runtime.listMessagePage(sessionId, {
      limit: pageSize,
      ...(before ? { before } : {}),
    });
    assertLifecycleActive(signal);
    pages.unshift(page.messages);
    if (!page.hasMore || !page.nextCursor || seenCursors.has(page.nextCursor)) break;
    seenCursors.add(page.nextCursor);
    before = page.nextCursor;
  }
  return pages.flat();
}

/**
 * READ-ONLY snapshot cache for `session/history` page requests: one full
 * traversal per Session serves every later page of the same read, so paging a
 * whole Session costs one walk instead of one walk per page request.
 *
 * Coherence is publish-driven, never time-driven (no TTL): a snapshot is
 * dropped the moment the Runtime event stream reports a history-affecting
 * commit for the Session — Turn start/terminal, rewind, compaction, delete —
 * plus per-Session reset on detach/close. While a Turn runs, message commits
 * publish no events, so such Sessions are marked active and simply not
 * cached: live readers keep today's per-request freshness and pay today's
 * per-request traversal only for the Turn's duration.
 */
function observeSessionHistoryCommitEvent(
  snapshots: Map<string, readonly TuiMessage[]>,
  activeTurns: Set<string>,
  event: TuiRuntimeEvent,
): void {
  if (event.type === 'session.start') {
    markSessionHistoryTurnStarted(snapshots, activeTurns, event.sessionId);
  } else if (
    event.type === 'session.finish' ||
    event.type === 'session.error' ||
    event.type === 'session.abort'
  ) {
    markSessionHistoryTurnSettled(snapshots, activeTurns, event.sessionId);
  } else if (event.type === 'session.deleted') {
    resetSessionHistorySnapshot(snapshots, activeTurns, event.sessionId);
  } else if (event.type === 'message.rewind' || event.type === 'session.compaction.completed') {
    invalidateSessionHistorySnapshot(snapshots, event.sessionId);
  }
}

function markSessionHistoryTurnStarted(
  snapshots: Map<string, readonly TuiMessage[]>,
  activeTurns: Set<string>,
  sessionId: string | undefined,
): void {
  if (!sessionId) return;
  snapshots.delete(sessionId);
  activeTurns.add(sessionId);
}

function markSessionHistoryTurnSettled(
  snapshots: Map<string, readonly TuiMessage[]>,
  activeTurns: Set<string>,
  sessionId: string | undefined,
): void {
  if (!sessionId) return;
  snapshots.delete(sessionId);
  activeTurns.delete(sessionId);
}

function invalidateSessionHistorySnapshot(
  snapshots: Map<string, readonly TuiMessage[]>,
  sessionId: string | undefined,
): void {
  if (sessionId) snapshots.delete(sessionId);
}

function resetSessionHistorySnapshot(
  snapshots: Map<string, readonly TuiMessage[]>,
  activeTurns: Set<string>,
  sessionId: string | undefined,
): void {
  if (!sessionId) return;
  snapshots.delete(sessionId);
  activeTurns.delete(sessionId);
}

function readSessionHistorySnapshot(
  snapshots: Map<string, readonly TuiMessage[]>,
  sessionId: string,
): readonly TuiMessage[] | undefined {
  const cached = snapshots.get(sessionId);
  if (cached === undefined) return undefined;
  // LRU refresh: re-insertion moves the Session to the most-recent end.
  snapshots.delete(sessionId);
  snapshots.set(sessionId, cached);
  return cached;
}

function storeSessionHistorySnapshot(
  snapshots: Map<string, readonly TuiMessage[]>,
  activeTurns: ReadonlySet<string>,
  sessionId: string,
  messages: readonly TuiMessage[],
): void {
  // A Session with a running Turn stays uncached (see the docblock above).
  if (activeTurns.has(sessionId)) return;
  snapshots.set(sessionId, messages);
  while (snapshots.size > ACP_SESSION_HISTORY_SNAPSHOT_LIMIT) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined) break;
    snapshots.delete(oldest);
  }
}

function sessionHistoryNotFound(sessionId: string): acp.RequestError {
  return new acp.RequestError(
    ACP_SESSION_HISTORY_NOT_FOUND_CODE,
    `Session not found: ${sessionId}.`,
    { code: 'session_not_found', sessionId },
  );
}

/**
 * True when the runtime itself answered that no such Session exists — as
 * opposed to the daemon being unreachable (a transport failure must not be
 * reported as `session_not_found`). Covers the daemon's `SESSION_NOT_FOUND`
 * AppError (key survives locally, message text survives the remote bridge)
 * and the thin client's belt for an empty-but-successful response.
 */
function isSessionMissingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Connection-level failures never mean "absent".
  if (error.name === 'McodedConnectionError') return false;
  const code = (error as { code?: unknown }).code;
  const key = (error as { key?: unknown }).key;
  if (code === 'SESSION_NOT_FOUND' || key === 'SESSION_NOT_FOUND') return true;
  return (
    /^session not found:/i.test(error.message) || /did not return session/i.test(error.message)
  );
}

/**
 * Legacy (pre-durable) history of one Session, read from THIS runtime's
 * dataDir. `undefined` = no legacy session on disk (the caller reports
 * `session_not_found`).
 */
async function readLegacySessionHistory(
  runtime: TuiAcpRuntime,
  sessionId: string,
): Promise<TuiMessage[] | undefined> {
  let dataDir: string | undefined;
  try {
    dataDir = (await runtime.getRuntimeDiagnostics()).dataDir;
  } catch {
    dataDir = undefined;
  }
  if (!dataDir) return undefined;
  try {
    return readLegacySessionHistoryFromDataDir(dataDir, sessionId);
  } catch (error) {
    if (error instanceof LegacyHistoryUnsafeRootError) {
      throw acp.RequestError.internalError(
        { code: 'unsafe_history_root', root: error.root },
        error.message,
      );
    }
    throw error;
  }
}

/**
 * Slices the requested page out of the complete chronological history,
 * reproducing the durable repository's bounded-page semantics: a page is the
 * newest `limit` entries strictly before the cursor's anchor, presented
 * chronologically, with `nextCursor` pointing at the page's oldest entry.
 *
 * `sessionMeta.health` summarizes the WHOLE snapshot (one O(n) pass over the
 * already-loaded history), so every page of one read reports the same
 * Session-wide counters — identical on all pages by construction.
 */
function sessionHistoryPage(
  params: TuiAcpSessionHistoryParams,
  session: TuiSession,
  messages: readonly TuiMessage[],
  health: { readonly source: 'durable' | 'legacy'; readonly running: boolean },
): TuiAcpSessionHistoryPage {
  const limit = sessionHistoryPageLimit(params.limit);
  const cursor = decodeHistoryCursor(params.cursor);
  const anchorIndex =
    cursor === undefined
      ? messages.length
      : messages.findIndex((message) => message.id === cursor.before);
  if (cursor !== undefined && anchorIndex < 0) {
    throw acp.RequestError.invalidParams(
      undefined,
      'Session history cursor does not match the Session history.',
    );
  }
  const page = messages.slice(Math.max(0, anchorIndex - limit), anchorIndex);
  const hasMore = anchorIndex - page.length > 0;
  const oldestId = page[0]?.id;
  return {
    entries: page.flatMap(toAcpHistoryEntries),
    // Source-record count: derived toolResult entries split out of assistant
    // records do not inflate it (canonical toolResult records count as records).
    totalEntries: messages.length,
    ...(hasMore && oldestId ? { nextCursor: encodeHistoryCursor(oldestId) } : {}),
    sessionMeta: {
      ...toAcpHistorySessionMeta(session),
      health: summarizeSessionHealth(messages, health),
    },
  };
}

function sessionHistoryPageLimit(limit: number | undefined): number {
  if (limit === undefined) return ACP_HISTORY_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1) {
    throw acp.RequestError.invalidParams(
      undefined,
      'Session history limit must be a positive integer.',
    );
  }
  return Math.min(limit, ACP_HISTORY_MAX_PAGE_SIZE);
}

/**
 * Maps one source record onto its wire entries: the record's own entry plus,
 * for assistant records whose tool calls carry their output/error inline
 * (the durable projection stores them inside `toolCalls`), one separate
 * `toolResult` entry per resolved call — readers glue the round-trip by
 * `toolCallId`.
 */
function toAcpHistoryEntries(message: TuiMessage): TuiAcpHistoryEntry[] {
  const timestamp = typeof message.timestamp === 'number' ? message.timestamp : undefined;
  const text = message.content ? { text: message.content } : {};
  const at = timestamp !== undefined ? { timestamp } : {};
  if (message.toolResult) {
    return [
      {
        role: 'toolResult',
        toolCallId: message.toolResult.toolCallId,
        ...(message.toolResult.toolName ? { toolName: message.toolResult.toolName } : {}),
        ...(message.toolResult.isError === true ? { isError: true } : {}),
        ...text,
        ...at,
      },
    ];
  }
  if (message.kind === 'compaction') {
    return [{ role: 'compactionSummary', ...text, ...at }];
  }
  if (message.role === 'user' || message.role === 'assistant') {
    const parts = assistantHistoryContentParts(message);
    const entry: TuiAcpHistoryEntry = {
      role: message.role,
      ...(parts.length > 0 ? { content: parts } : {}),
      ...text,
      ...at,
    };
    const toolResults = resolvedToolResultEntries(message, timestamp);
    return toolResults.length > 0 ? [entry, ...toolResults] : [entry];
  }
  const customType =
    message.customType ??
    message.kind ??
    (message.role !== 'unknown' ? message.role : undefined);
  return [
    {
      role: 'custom',
      ...(customType ? { customType } : {}),
      ...text,
      ...at,
    },
  ];
}

/**
 * Structured assistant content parts in the canonical block vocabulary:
 * thinking text as `{type:'thinking', thinking}` and every tool call as
 * `{type:'toolCall', id, name, arguments}` — collected from `toolCalls` and
 * `parts` tool blocks (deduplicated by call id).
 */
function assistantHistoryContentParts(message: TuiMessage): unknown[] {
  const thinkingTexts = new Set<string>();
  const parts: unknown[] = [];
  const addThinking = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (!trimmed || thinkingTexts.has(trimmed)) return;
    thinkingTexts.add(trimmed);
    parts.push({ type: 'thinking', thinking: value });
  };
  const seenCallIds = new Set<string>();
  const calls: TuiToolCall[] = [];
  const addCall = (toolCall: TuiToolCall | undefined): void => {
    if (!toolCall?.name) return;
    if (toolCall.id !== undefined && seenCallIds.has(toolCall.id)) return;
    if (toolCall.id !== undefined) seenCallIds.add(toolCall.id);
    calls.push(toolCall);
  };
  addThinking(message.thinking);
  for (const part of message.parts ?? []) {
    if (part.type === 'thinking') addThinking(part.content);
  }
  for (const toolCall of message.toolCalls ?? []) addCall(toolCall);
  for (const part of message.parts ?? []) {
    if (part.type === 'tool') addCall(part.toolCall);
  }
  for (const toolCall of calls) {
    parts.push({
      type: 'toolCall',
      ...(toolCall.id !== undefined ? { id: toolCall.id } : {}),
      name: toolCall.name,
      arguments: toolCall.input ?? {},
    });
  }
  return parts;
}

/** Tool result text: strings pass through, everything else is JSON-encoded. */
function toolResultText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

/** Separate `toolResult` entries for calls whose output/error is inline. */
function resolvedToolResultEntries(
  message: TuiMessage,
  timestamp: number | undefined,
): TuiAcpHistoryEntry[] {
  if (message.role !== 'assistant') return [];
  const entries: TuiAcpHistoryEntry[] = [];
  for (const toolCall of assistantHistoryToolCalls(message)) {
    if (!toolCall.id) continue;
    const hasError = toolCall.error !== undefined;
    const output = hasError ? toolCall.error : toolCall.output;
    if (output === undefined) continue;
    entries.push({
      role: 'toolResult',
      toolCallId: toolCall.id,
      ...(toolCall.name ? { toolName: toolCall.name } : {}),
      text: toolResultText(output),
      ...(hasError ? { isError: true } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
    });
  }
  return entries;
}

/** Every tool call of the record: `toolCalls` plus `parts` tool blocks. */
function assistantHistoryToolCalls(message: TuiMessage): TuiToolCall[] {
  const calls: TuiToolCall[] = [];
  const seen = new Set<string>();
  for (const toolCall of [...(message.toolCalls ?? []), ...assistantPartToolCalls(message)]) {
    if (toolCall.id !== undefined) {
      if (seen.has(toolCall.id)) continue;
      seen.add(toolCall.id);
    }
    calls.push(toolCall);
  }
  return calls;
}

function assistantPartToolCalls(message: TuiMessage): TuiToolCall[] {
  return (message.parts ?? []).flatMap((part) => (part.type === 'tool' ? [part.toolCall] : []));
}

function toAcpHistorySessionMeta(session: TuiSession): TuiAcpHistorySessionMeta {
  const createdAt = toIsoTimestamp(session.createdAt);
  return {
    sessionId: session.sessionId,
    ...(session.title ? { title: session.title } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(session.model?.providerId && session.model?.modelId
      ? {
          model: {
            providerId: session.model.providerId,
            modelId: session.model.modelId,
            ...(session.model.variant !== undefined ? { variant: session.model.variant } : {}),
          },
        }
      : {}),
  };
}

function parseSessionHistoryRequest(value: unknown): TuiAcpSessionHistoryParams {
  const record =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  if (!record || typeof record.sessionId !== 'string' || !record.sessionId.trim()) {
    throw acp.RequestError.invalidParams(undefined, 'sessionId must be a non-empty string.');
  }
  if (record.cursor !== undefined && typeof record.cursor !== 'string') {
    throw acp.RequestError.invalidParams(undefined, 'cursor must be a string.');
  }
  if (record.limit !== undefined && typeof record.limit !== 'number') {
    throw acp.RequestError.invalidParams(undefined, 'limit must be a number.');
  }
  return {
    sessionId: record.sessionId,
    ...(record.cursor ? { cursor: record.cursor } : {}),
    ...(record.limit !== undefined ? { limit: record.limit } : {}),
  };
}

interface TuiAcpHistoryCursor {
  readonly before: string;
}

/** Opaque page cursor; the envelope mirrors the Session list cursor style. */
function encodeHistoryCursor(before: string): string {
  return Buffer.from(JSON.stringify({ v: 1, k: 'session-history', before })).toString('base64url');
}

function decodeHistoryCursor(value: string | undefined): TuiAcpHistoryCursor | undefined {
  if (!value) return undefined;
  let before: unknown;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString());
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Not a session history cursor.');
    }
    const record = parsed as Record<string, unknown>;
    if (record.v !== 1 || record.k !== 'session-history') {
      throw new Error('Not a session history cursor.');
    }
    before = record.before;
  } catch {
    throw acp.RequestError.invalidParams(undefined, 'Session history cursor is not valid.');
  }
  if (typeof before !== 'string' || !before) {
    throw acp.RequestError.invalidParams(undefined, 'Session history cursor is not valid.');
  }
  return { before };
}

async function replayHistory(
  client: acp.AgentContext,
  sessionId: string,
  messages: readonly TuiMessage[],
  isCurrent: () => boolean,
): Promise<void> {
  const projector = new TuiAcpUpdateProjector();
  for (const message of messages) {
    const updates = projectTuiAcpHistoryMessage(message, projector);
    for (const update of updates) {
      assertReplayCurrent(isCurrent);
      await client.notify(acp.methods.client.session.update, { sessionId, update });
      assertReplayCurrent(isCurrent);
    }
  }
}

function assertReplayCurrent(isCurrent: () => boolean): void {
  if (!isCurrent()) {
    throw acp.RequestError.requestCancelled(undefined, 'ACP Session history replay was cancelled.');
  }
}

function mapClientMcpServers(servers: readonly acp.McpServer[]): readonly TuiSessionMcpServer[] {
  return servers.map((server) => {
    if ('command' in server) {
      return {
        name: server.name,
        type: 'stdio',
        command: server.command,
        args: [...server.args],
        ...(server.env.length > 0
          ? { env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])) }
          : {}),
      };
    }
    if (server.type === 'http' || server.type === 'sse') {
      return {
        name: server.name,
        type: server.type,
        url: server.url,
        ...(server.headers.length > 0
          ? { headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) }
          : {}),
      };
    }
    throw acp.RequestError.invalidParams(
      undefined,
      `Unsupported client MCP transport: ${server.type}.`,
    );
  });
}

interface KeyedSerialExecutor {
  <T>(key: string, task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  reserved<T>(key: string, task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  race<T>(key: string, task: () => Promise<T>, signal: AbortSignal): Promise<T>;
  abort(key: string, reason: Error): boolean;
  reset(key: string, reason: Error): boolean;
  has(key: string): boolean;
}

function createKeyedSerialExecutor(): KeyedSerialExecutor {
  const tails = new Map<string, Promise<void>>();
  const controllers = new Map<string, Set<AbortController>>();
  const detachedGenerations = new Map<string, number>();
  let detachedGenerationCount = 0;
  const admittedByKey = new Map<string, number>();
  let admittedCount = 0;
  const canDetach = (key: string) =>
    (detachedGenerations.get(key) ?? 0) < MAX_DETACHED_LIFECYCLES_PER_SESSION &&
    detachedGenerationCount < MAX_DETACHED_LIFECYCLES_TOTAL;
  const releaseDetached = (key: string) => {
    const remaining = (detachedGenerations.get(key) ?? 1) - 1;
    if (remaining > 0) detachedGenerations.set(key, remaining);
    else detachedGenerations.delete(key);
    detachedGenerationCount -= 1;
  };
  const trackDetached = (key: string, operation: Promise<unknown>) => {
    detachedGenerations.set(key, (detachedGenerations.get(key) ?? 0) + 1);
    detachedGenerationCount += 1;
    void operation.then(
      () => releaseDetached(key),
      () => releaseDetached(key),
    );
  };
  const execute = async <T>(
    key: string,
    task: (signal: AbortSignal) => Promise<T>,
    reserved: boolean,
  ): Promise<T> => {
    if (!reserved) {
      if (
        (detachedGenerations.get(key) ?? 0) >= MAX_DETACHED_LIFECYCLES_PER_SESSION ||
        detachedGenerationCount >= MAX_DETACHED_LIFECYCLES_TOTAL
      ) {
        throw acp.RequestError.requestCancelled(
          undefined,
          'Too many cancelled ACP Session operations are still waiting for Runtime I/O.',
        );
      }
      if (
        (admittedByKey.get(key) ?? 0) >= MAX_ADMITTED_LIFECYCLES_PER_SESSION ||
        admittedCount >= MAX_ADMITTED_LIFECYCLES_TOTAL
      ) {
        throw acp.RequestError.requestCancelled(
          undefined,
          'Too many ACP Session operations are already waiting for admission.',
        );
      }
    }
    admittedByKey.set(key, (admittedByKey.get(key) ?? 0) + 1);
    admittedCount += 1;
    const previous = tails.get(key);
    const controller = new AbortController();
    const keyedControllers = controllers.get(key) ?? new Set<AbortController>();
    keyedControllers.add(controller);
    controllers.set(key, keyedControllers);
    let release!: () => void;
    const current = new Promise<void>((complete) => {
      release = complete;
    });
    tails.set(key, current);
    try {
      await previous;
      return await task(controller.signal);
    } finally {
      release();
      keyedControllers.delete(controller);
      if (keyedControllers.size === 0 && controllers.get(key) === keyedControllers) {
        controllers.delete(key);
      }
      if (tails.get(key) === current) tails.delete(key);
      const remainingAdmitted = (admittedByKey.get(key) ?? 1) - 1;
      if (remainingAdmitted > 0) admittedByKey.set(key, remainingAdmitted);
      else admittedByKey.delete(key);
      admittedCount -= 1;
    }
  };
  const run = (<T>(key: string, task: (signal: AbortSignal) => Promise<T>) =>
    execute(key, task, false)) as KeyedSerialExecutor;
  run.reserved = <T>(key: string, task: (signal: AbortSignal) => Promise<T>) =>
    execute(key, task, true);
  run.abort = (key: string, reason: Error) => {
    const keyedControllers = controllers.get(key);
    if (!keyedControllers) return false;
    for (const controller of keyedControllers) controller.abort(reason);
    return true;
  };
  run.race = async <T>(key: string, task: () => Promise<T>, signal: AbortSignal) => {
    assertLifecycleActive(signal);
    const operation = Promise.resolve().then(task);
    const settled = operation.then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );
    let onAbort!: () => void;
    const aborted = new Promise<{ status: 'aborted' }>((resolveAbort) => {
      onAbort = () => resolveAbort({ status: 'aborted' });
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      const outcome = await Promise.race([settled, aborted]);
      if (outcome.status === 'fulfilled') return outcome.value;
      if (outcome.status === 'rejected') throw outcome.error;
      if (canDetach(key)) trackDetached(key, operation);
      else await settled;
      throw acp.RequestError.requestCancelled(
        undefined,
        'ACP Session operation was cancelled while waiting for Runtime I/O.',
      );
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };
  run.reset = (key: string, reason: Error) => {
    const detachedTail = tails.get(key);
    const hadWork = detachedTail !== undefined || controllers.has(key);
    run.abort(key, reason);
    tails.delete(key);
    controllers.delete(key);
    if (detachedTail) trackDetached(key, detachedTail);
    return hadWork;
  };
  run.has = (key: string) => tails.has(key) || controllers.has(key);
  return run;
}

function assertLifecycleActive(signal: AbortSignal): void {
  if (signal.aborted) {
    throw acp.RequestError.requestCancelled(undefined, 'ACP Session operation was cancelled.');
  }
}

async function raceRequestWithCancellation<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  message: string,
): Promise<T> {
  assertLifecycleActive(signal);
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(acp.RequestError.requestCancelled(undefined, message));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function deleteActivePlansForSession(
  activePlans: Map<
    string,
    { readonly delivered: Promise<boolean>; readonly attachment: AcpSession }
  >,
  sessionId: string,
): void {
  const prefix = `${sessionId}\0`;
  for (const key of activePlans.keys()) {
    if (key.startsWith(prefix)) activePlans.delete(key);
  }
}

function deletePlanAttachmentsForSession(
  planAttachments: Map<string, AcpSession>,
  sessionId: string,
): void {
  const prefix = `${sessionId}\0`;
  for (const key of planAttachments.keys()) {
    if (key.startsWith(prefix)) planAttachments.delete(key);
  }
}

async function followQuestionnaireContinuations(options: {
  readonly runtime: TuiAcpRuntime;
  readonly sessionId: string;
  readonly initialTurnId: string;
  readonly signal: AbortSignal;
  readonly continuation: TuiAcpPromptContinuation;
  readonly onSessionEvent: (event: TuiStreamEvent) => void;
  readonly onSteerableTurnChange: (turnId: string | undefined) => void;
}): Promise<{ stopReason: 'end_turn' | 'cancelled'; continuationTurnIds: readonly string[] }> {
  let turnId = options.initialTurnId;
  let requireQuestion = true;
  // Turns the prompt followed after the first one; they belong to this response.
  const continuationTurnIds: string[] = [];
  try {
    while (!options.signal.aborted) {
      const transition = await options.continuation.waitForTransition(turnId, options.signal, {
        requireQuestion,
      });
      requireQuestion = false;
      if (transition.kind === 'end') return { stopReason: 'end_turn', continuationTurnIds };
      if (transition.kind === 'cancelled') return { stopReason: 'cancelled', continuationTurnIds };
      if (transition.kind === 'failed') {
        throw acp.RequestError.internalError(
          undefined,
          transition.message
            ? `NCode Runtime continuation failed: ${transition.message}`
            : 'NCode Runtime continuation failed.',
        );
      }

      turnId = transition.turnId;
      continuationTurnIds.push(turnId);
      options.onSteerableTurnChange(turnId);
      try {
        for await (const event of options.runtime.watchSessionTurn(
          options.sessionId,
          turnId,
          options.signal,
        )) {
          options.onSessionEvent(event);
          if (isSessionTurnTerminal(event)) break;
        }
      } finally {
        options.onSteerableTurnChange(undefined);
      }
    }
    return { stopReason: 'cancelled', continuationTurnIds };
  } catch (error) {
    if (options.signal.aborted) return { stopReason: 'cancelled', continuationTurnIds };
    if (error instanceof acp.RequestError) throw error;
    throw acp.RequestError.internalError(
      undefined,
      `NCode Runtime continuation failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function isQuestionnaireContinuation(result: TuiRunResult): boolean {
  if (result.status !== 'awaiting-user-continuation') return false;
  const error = result.outcome.error;
  return (
    error?.code === 'QUESTIONNAIRE_REQUIRED' ||
    error?.code === 'QUESTION_REQUIRED' ||
    error?.message.includes('Questionnaire requires user input') === true
  );
}

async function followSettledTurns(input: {
  readonly runtime: TuiAcpRuntime;
  readonly sessionId: string;
  readonly followedTurnIds: readonly string[];
  readonly signal: AbortSignal;
  readonly continuation: TuiAcpPromptContinuation;
  readonly onSessionEvent: (event: TuiStreamEvent) => void;
  readonly onFollowTurn: (turnId: string | undefined) => void;
  readonly settle: { readonly maxWaitMs?: number; readonly pollMs?: number };
  readonly now?: () => number;
}): Promise<'end_turn' | 'cancelled'> {
  const now = input.now ?? Date.now;
  const pollMs = input.settle.pollMs ?? DEFAULT_SETTLE_POLL_MS;
  const deadline = now() + (input.settle.maxWaitMs ?? DEFAULT_SETTLE_MAX_WAIT_MS);
  const followed = new Set(input.followedTurnIds);
  let seenActivity = false;

  while (!input.signal.aborted) {
    let turnId = input.continuation.takeStartedTurn(followed);
    if (!turnId) {
      if (typeof input.runtime.getSessionActivity !== 'function') return 'end_turn';
      let activity: GetSessionActivityResp | undefined;
      try {
        activity = await input.runtime.getSessionActivity(input.sessionId);
      } catch {
        if (!seenActivity) return 'end_turn';
      }
      if (!activity && !seenActivity) return 'end_turn';
      seenActivity = true;
      if (activity) {
        turnId = activity.items?.find(
          (item) =>
            item.kind === SessionActivityItemKind.Turn &&
            item.sessionId === input.sessionId &&
            item.refId !== undefined &&
            !followed.has(item.refId),
        )?.refId;
        if (
          !turnId &&
          !hasPendingActivity(activity, deadline) &&
          !input.continuation.hasOpenQuestionnaire()
        ) {
          return 'end_turn';
        }
      }
    }
    if (turnId) {
      followed.add(turnId);
      await followTurn(input, turnId);
      continue;
    }
    if (now() >= deadline) return 'end_turn';
    await input.continuation.waitForEvent(input.signal, pollMs);
  }
  return 'cancelled';
}

async function followTurn(
  input: {
    readonly runtime: TuiAcpRuntime;
    readonly sessionId: string;
    readonly signal: AbortSignal;
    readonly onSessionEvent: (event: TuiStreamEvent) => void;
    readonly onFollowTurn: (turnId: string | undefined) => void;
  },
  turnId: string,
): Promise<void> {
  input.onFollowTurn(turnId);
  try {
    for await (const event of input.runtime.watchSessionTurn(
      input.sessionId,
      turnId,
      input.signal,
    )) {
      input.onSessionEvent(event);
      if (isSessionTurnTerminal(event)) return;
    }
  } catch (error) {
    if (!input.signal.aborted) throw error;
  } finally {
    input.onFollowTurn(undefined);
    if (input.signal.aborted) {
      await input.runtime
        .abortSession({ id: input.sessionId, turnId })
        .catch(() => undefined);
    }
  }
}

function hasPendingActivity(activity: GetSessionActivityResp, deadlineMs: number): boolean {
  if (activity.truncated === true) return true;
  const items = activity.items ?? [];
  switch (activity.state) {
    case SessionActivityState.Idle:
      return false;
    case SessionActivityState.WaitingForUser:
      return items.some(
        (item) =>
          item.kind === SessionActivityItemKind.Questionnaire ||
          item.kind === SessionActivityItemKind.Permission,
      );
    case SessionActivityState.Scheduled:
      return items.some(
        (item) =>
          item.kind === SessionActivityItemKind.CronSchedule &&
          item.detail === 'self_reminder' &&
          item.atMs !== undefined &&
          Number(item.atMs) <= deadlineMs,
      );
    default:
      return true;
  }
}

function isSessionTurnTerminal(event: TuiStreamEvent): boolean {
  if (event.type === 'done' || event.type === 'error') return true;
  return (
    event.type === 'session-status' &&
    (event.status === 'finished' ||
      event.status === 'error' ||
      event.status === 'aborted' ||
      event.status === 'interrupted')
  );
}

function currentAcpRegion(): MavisRegion {
  return process.env.MAVIS_REGION === 'en' ? 'en' : 'cn';
}

export function takeAcpApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[ACP_API_KEY_ENV];
  if (value === undefined) return undefined;
  delete env[ACP_API_KEY_ENV];
  return value.trim() || undefined;
}

interface PromptAdmissionConfig {
  readonly maxWaitMs: number;
  readonly pollIntervalMs: number;
  readonly maxPollIntervalMs: number;
}

type TurnSettleOutcome =
  | 'settled'
  | 'unknown'
  | 'cancelled'
  | 'timed-out'
  | 'running-elsewhere'
  | 'decision-blocked';

function admissionWaitError(
  outcome: TurnSettleOutcome,
  maxWaitMs: number,
): acp.RequestError | undefined {
  switch (outcome) {
    case 'settled':
    case 'unknown':
    case 'cancelled':
      return undefined;
    case 'timed-out':
      return acpBusyRequestError(
        'turn-wait-timeout',
        `The prompt waited ${maxWaitMs} ms for the active Runtime Turn; nothing was sent.`,
      );
    case 'running-elsewhere':
      return acpBusyRequestError(
        'turn-running-elsewhere',
        'Another NCode process runs this Session Turn; nothing was sent.',
      );
    case 'decision-blocked':
      return acpDecisionBlockedRequestError();
  }
}

function canRetryAfterWait(outcome: TurnSettleOutcome): boolean {
  switch (outcome) {
    case 'settled':
    case 'unknown':
      return true;
    case 'cancelled':
    case 'timed-out':
    case 'running-elsewhere':
    case 'decision-blocked':
      return false;
  }
}

function isQuestionnaireStreamEvent(event: TuiStreamEvent): boolean {
  return (
    event.type === 'generic' &&
    (event.eventType === 'questionnaire.ask' ||
      (event.eventType === 'runtime.action-required' && event.data.kind === 'questionnaire'))
  );
}

async function waitForTurnSettle(
  runtime: TuiAcpRuntime,
  sessionId: string,
  signal: AbortSignal,
  config: PromptAdmissionConfig,
): Promise<TurnSettleOutcome> {
  if (!runtime.getActiveRun) return 'unknown';
  const timeout = AbortSignal.timeout(config.maxWaitMs);
  const combined = AbortSignal.any([signal, timeout]);
  const abortOutcome = (): 'cancelled' | 'timed-out' | undefined =>
    signal.aborted ? 'cancelled' : timeout.aborted ? 'timed-out' : undefined;
  let pollMs = config.pollIntervalMs;
  while (!combined.aborted) {
    let run;
    try {
      run = await runtime.getActiveRun(sessionId);
    } catch {
      return 'unknown';
    }
    if (!run.turnId || run.state === 'idle' || run.state === 'terminal') return 'settled';
    if (run.state === 'decision-blocked') return 'decision-blocked';
    if (run.runningElsewhere) return 'running-elsewhere';
    const watch = await watchActiveTurnUntilChange(
      runtime,
      sessionId,
      run.turnId,
      combined,
      config.maxPollIntervalMs,
    );
    if (watch === 'failed') return abortOutcome() ?? 'unknown';
    if (combined.aborted) break;
    if (watch !== 'state-changed') {
      await delayWithAbort(pollMs, combined);
      pollMs = Math.min(pollMs * 2, config.maxPollIntervalMs);
    }
  }
  return abortOutcome() ?? 'cancelled';
}

async function watchActiveTurnUntilChange(
  runtime: TuiAcpRuntime,
  sessionId: string,
  turnId: string,
  signal: AbortSignal,
  recheckIntervalMs: number,
): Promise<'ended' | 'state-changed' | 'failed'> {
  if (signal.aborted) return 'ended';
  const local = new AbortController();
  const onAbort = () => local.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  let iterator: AsyncIterator<TuiStreamEvent> | undefined;
  let pendingNext: Promise<IteratorResult<TuiStreamEvent>> | undefined;
  try {
    iterator = runtime.watchSessionTurn(sessionId, turnId, local.signal)[Symbol.asyncIterator]();
    for (;;) {
      if (!pendingNext) {
        pendingNext = iterator.next();
        void pendingNext.catch(() => undefined);
      }
      const next = await raceWithTimer(pendingNext, recheckIntervalMs, signal);
      if (next === 'aborted') return 'ended';
      if (next === 'timer') {
        if (signal.aborted) return 'ended';
        if (!runtime.getActiveRun) return 'failed';
        let run;
        try {
          run = await runtime.getActiveRun(sessionId);
        } catch {
          return 'failed';
        }
        if (
          !(
            run.turnId === turnId &&
            run.state !== 'idle' &&
            run.state !== 'terminal' &&
            run.state !== 'decision-blocked' &&
            !run.runningElsewhere
          )
        ) {
          return 'state-changed';
        }
        continue;
      }
      pendingNext = undefined;
      if (next.done || isSessionTurnTerminal(next.value) || isQuestionnaireStreamEvent(next.value)) {
        return 'ended';
      }
    }
  } catch {
    return 'failed';
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (pendingNext) {
      local.abort();
    } else {
      await iterator?.return?.(undefined).catch(() => undefined);
    }
  }
}

function raceWithTimer<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T | 'timer' | 'aborted'> {
  if (signal.aborted) return Promise.resolve('aborted');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<'timer' | 'aborted'>((finish) => {
    onAbort = () => finish('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish('timer'), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  });
}

function delayWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      done();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function isSessionBusyResult(result: TuiRunResult): boolean {
  return (
    result.status === 'failed' &&
    (result.outcome.error?.code === 'local_session_busy' ||
      result.error?.includes('local_session_busy') === true ||
      result.error?.includes('Session already has an active Turn') === true)
  );
}

function busyErrorDetails(
  result: TuiRunResult,
):
  | { readonly code: 'local_session_busy'; readonly retryable: true; readonly reason: 'runtime-busy' }
  | { readonly code: 'local_session_queue_paused'; readonly retryable: false }
  | undefined {
  if (isSessionBusyResult(result)) {
    return { code: 'local_session_busy', retryable: true, reason: 'runtime-busy' };
  }
  if (result.status === 'failed' && result.outcome.error?.code === 'local_session_queue_paused') {
    return { code: 'local_session_queue_paused', retryable: false };
  }
  return undefined;
}

function createRuntimeSessionMaterializer(
  runtime: TuiAcpRuntime,
): (attachment: AcpSession) => Promise<TuiSession> {
  return (attachment) => {
    const pending = attachment.pending;
    if (!pending) return Promise.resolve(attachment.session);
    if (pending.creation) return pending.creation;
    const creation = materializePendingRuntimeSession(runtime, attachment, pending);
    pending.creation = creation;
    void creation.catch(() => {
      if (attachment.pending === pending && pending.creation === creation) {
        pending.creation = undefined;
      }
    });
    return creation;
  };
}

async function materializePendingRuntimeSession(
  runtime: TuiAcpRuntime,
  attachment: AcpSession,
  pending: AcpPendingSession,
): Promise<TuiSession> {
  const sessionId = attachment.session.sessionId;
  if (attachment.attachmentController.signal.aborted) {
    throw acp.RequestError.resourceNotFound(sessionId);
  }
  const created = pending.written
    ? await runtime.getSession(sessionId)
    : await runtime.createSession({
        workspaceDir: pending.workspaceDir,
        sessionId,
        ...(pending.contextMode !== undefined ? { contextMode: pending.contextMode } : {}),
        ...(pending.stages !== undefined ? { stages: pending.stages } : {}),
      });
  if (created.sessionId !== sessionId) {
    throw acp.RequestError.internalError(
      undefined,
      `Runtime created Session ${created.sessionId} instead of the reserved ${sessionId}.`,
    );
  }
  pending.written = true;
  try {
    if (attachment.mcpServers.length > 0) {
      await runtime.configureSessionMcpServers(sessionId, attachment.mcpServers);
    }
    if (pending.model && !(await runtime.selectSessionModel(pending.model, sessionId))) {
      throw acp.RequestError.invalidParams(undefined, 'Runtime rejected the model selection.');
    }
    const finalSession = pending.model ? await runtime.getSession(sessionId) : created;
    if (attachment.attachmentController.signal.aborted) {
      throw acp.RequestError.resourceNotFound(sessionId);
    }
    attachment.session = finalSession;
    attachment.pending = undefined;
    return finalSession;
  } catch (error) {
    try {
      await runtime.deleteSession(sessionId);
      pending.written = false;
    } catch {
      // Best-effort rollback of a failed lazy materialization.
    }
    throw error;
  }
}

function stagePendingModelSelection(
  attachment: AcpSession,
  selection: TuiModelSelection,
): void {
  if (!attachment.pending) return;
  attachment.pending.model = selection;
  attachment.session = {
    ...attachment.session,
    model: {
      providerId: selection.providerId,
      modelId: selection.modelId,
      ...(selection.variant !== undefined ? { variant: selection.variant } : {}),
      ...(selection.thinking ? { thinking: selection.thinking } : {}),
    },
  };
}

function sessionWithDefaultModel(
  session: TuiSession,
  models: readonly TuiModel[],
): TuiSession {
  if (session.model?.providerId && session.model.modelId) return session;
  const selected = models.find((model) => model.selected);
  if (!selected) return session;
  return {
    ...session,
    model: {
      providerId: selected.providerId,
      modelId: selected.modelId,
      ...(selected.variant !== undefined ? { variant: selected.variant } : {}),
    },
  };
}

async function assertAuthenticated(runtime: TuiAcpRuntime): Promise<void> {
  try {
    await requireTuiAgentAccess(runtime);
  } catch (error) {
    if (error instanceof TuiLoginRequiredError) {
      throw acp.RequestError.authRequired(undefined, 'Run `ncode login` and try again.');
    }
    throw error;
  }
}

function promptToText(blocks: readonly acp.ContentBlock[]): string {
  return blocks
    .map((block) => {
      if (block.type === 'text') return block.text;
      if (block.type === 'resource_link') {
        return `Referenced resource: ${block.title ?? block.name} (${block.uri})`;
      }
      throw acp.RequestError.invalidParams(
        undefined,
        `Prompt content type ${block.type} is not supported in ACP P0.`,
      );
    })
    .join('\n\n');
}
