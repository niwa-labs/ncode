import { isAdvisorCooldownSteps, isAdvisorReviewEverySteps } from '@mavis/shared/advisor-call';
import { detectDefaultRegion, readTrimmedNcodeEnv } from '@mavis/shared/env';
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
import { effectiveTuiProfileLabel, parseTuiProfileName } from '../runtime/profile.js';
import {
  TuiSessionPermissionModeUnsupportedError,
  type TuiPlanClientIntent,
  type TuiRuntimeEvent,
  type TuiSession,
  type TuiSessionMcpServer,
  type TuiSessionPermissionMode,
  type TuiSessionPermissionModeOrigin,
} from '../runtime/port.js';
import type { PendingRuntimeSession } from './reserved-session.js';
import type { TuiMessage, TuiStreamEvent, TuiToolCall } from '../runtime/stream-events.js';
import type { TuiAcpRuntime } from './runtime.js';
import {
  admissionWaitError,
  retriesAfterBusyWait,
  waitForRuntimeTurnToSettle,
  type RuntimeTurnWait,
  type RuntimeTurnWaitTiming,
} from './runtime-turn-wait.js';
import {
  availableSkillCommands,
  executeTuiAcpCommand,
  TUI_ACP_AVAILABLE_COMMANDS,
} from './commands.js';
import {
  ADVISOR_SESSION_MODES,
  ADVISOR_STREAM_SOURCES,
  CONTEXT_STRATEGY_PRESETS,
  STAGE_TRACKING_MODES,
  THINKER_COMPACTION_STRATEGIES,
  WORKER_COMPACTION_STRATEGIES,
  type AdvisorSessionMode,
  type AdvisorStreamSource,
  type ContextCompressionStrategyId,
  type ContextStrategyPreset,
  type SessionContextStrategyPayload,
  type StageTrackingMode,
} from '@mavis/protocol/local';
import {
  ACP_CONFIG_ADVISOR_MODE,
  ACP_CONFIG_ADVISOR_MODEL,
  ACP_CONFIG_ADVISOR_SOURCE,
  ACP_CONFIG_CONTEXT_MODE,
  ACP_CONFIG_MODEL,
  ACP_CONFIG_PERMISSION_MODE,
  ACP_CONFIG_STAGES,
  ACP_CONFIG_THINKER_ADVISOR_EFFORT,
  ACP_CONFIG_THINKER_ADVISOR_MODEL,
  ACP_CONFIG_THINKER_COMPACTION,
  ACP_CONFIG_THINKER_EFFORT,
  ACP_CONFIG_THINKER_MODEL,
  ACP_CONFIG_WORKER_COMPACTION,
  ACP_MODE_DEFAULT,
  ACP_MODE_PLAN,
  ACP_THINKER_EFFORT_LEVELS,
  getTuiAcpSessionControlState,
  usageUpdate,
  type TuiAcpSessionControlState,
} from './control-state.js';
import {
  createTuiAcpSessionAwaitingDecisionError,
  registerTuiAcpExtensions,
  resolveRootSessionId,
  supportsTuiAcpExtensionNotifications,
  TUI_ACP_EXTENSION_VERSION,
  tuiAcpExtensionCapabilities,
} from './extensions.js';
import { projectTuiAcpHistoryMessage } from './history-updates.js';
import { runTuiAcpInteractions, type TuiAcpRuntimeProjection } from './interactions.js';
import {
  LegacyHistoryUnsafeRootError,
  readLegacySessionHistoryFromDataDir,
} from './legacy-history.js';
import { createSessionPromptQueue } from './prompt-queue.js';
import {
  isContextWindowConfigId,
  isThinkingEffortConfigId,
  mutateAcpSessionContextWindow,
  mutateAcpSessionModel,
  mutateAcpSessionThinkingEffort,
  parseSetSessionModelParams,
} from './session-model-mutation.js';
import {
  assertLifecycleActive,
  createKeyedSerialExecutor,
  raceRequestWithCancellation,
} from './serial-executor.js';
import { executeTuiAcpSideQuestion, handleEphemeralSideSessionEvent } from './side-question.js';
import { TuiAcpPromptContinuation } from './prompt-continuation.js';
import {
  prepareTuiAcpPrompt,
  writeTuiAcpPromptAttachments,
  type TuiAcpPromptAttachments,
} from './prompt-content.js';
import { createTuiAcpPromptResponse } from './prompt-result.js';
import { summarizeSessionHealth } from './session-history-health.js';
import {
  isSessionTurnTerminal,
  settleTuiAcpSession,
  type TuiAcpSettleOptions,
} from './session-settle.js';
import {
  bindAcpSessionToolPolicy,
  parseAcpToolPolicyMeta,
} from './tool-policy.js';
import { TuiAcpUpdateProjector } from './updates.js';

const AUTH_METHOD_ID = 'minimax-code-login';
const AUTH_METHOD_ID_GLOBAL = 'minimax-code-login-global';
const AUTH_METHOD_ID_API_KEY = 'minimax-code-api-key';
const AUTH_METHOD_ID_API_KEY_GLOBAL = 'minimax-code-api-key-global';
export const ACP_API_KEY_ENV = 'NCODE_PROVIDER_API_KEY';
export const LEGACY_ACP_API_KEY_ENV = 'MCODE_PROVIDER_API_KEY';
const AUTH_METHODS = [
  {
    type: 'terminal' as const,
    id: AUTH_METHOD_ID,
    name: 'Sign in to NCode (Mainland China)',
    // Keep the default CLI login region explicit: ACP auth must not inherit a
    // stale Global preference when the client selected the default method.
    args: ['login', '--region', 'cn'],
  },
  {
    type: 'terminal' as const,
    id: AUTH_METHOD_ID_GLOBAL,
    name: 'Sign in to NCode (Global)',
    args: ['login', '--region', 'global'],
  },
  {
    type: 'env_var' as const,
    id: AUTH_METHOD_ID_API_KEY,
    name: 'Use a MiniMax API key (Mainland China)',
    vars: [{ name: ACP_API_KEY_ENV, label: 'MiniMax API key', secret: true }],
  },
  {
    type: 'env_var' as const,
    id: AUTH_METHOD_ID_API_KEY_GLOBAL,
    name: 'Use a MiniMax API key (Global)',
    vars: [{ name: ACP_API_KEY_ENV, label: 'MiniMax API key', secret: true }],
  },
] satisfies readonly acp.AuthMethod[];
// Mainland China and Global accounts, keys and hosts are separate, so every method names its
// region explicitly instead of inheriting whichever region the process happened to start in.
const AUTH_METHOD_REGIONS: ReadonlyMap<string, MavisRegion> = new Map([
  [AUTH_METHOD_ID, 'cn'],
  [AUTH_METHOD_ID_GLOBAL, 'en'],
  [AUTH_METHOD_ID_API_KEY, 'cn'],
  [AUTH_METHOD_ID_API_KEY_GLOBAL, 'en'],
]);
const AUTH_API_KEY_METHOD_IDS: ReadonlySet<string> = new Set([
  AUTH_METHOD_ID_API_KEY,
  AUTH_METHOD_ID_API_KEY_GLOBAL,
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
const ACP_WORKER_COMPACTION_META_KEYS = [
  'minimax-code/workerCompaction',
  'ncode/workerCompaction',
] as const;
const ACP_THINKER_COMPACTION_META_KEYS = [
  'minimax-code/thinkerCompaction',
  'ncode/thinkerCompaction',
] as const;
const ACP_PROACTIVE_COMPACTION_META_KEYS = [
  'minimax-code/proactiveCompaction',
  'ncode/proactiveCompaction',
] as const;
const ACP_THINKER_MODEL_META_KEYS = [
  'minimax-code/thinkerModel',
  'ncode/thinkerModel',
] as const;
const ACP_THINKER_EFFORT_META_KEYS = [
  'minimax-code/thinkerEffort',
  'ncode/thinkerEffort',
] as const;
const ACP_THINKER_ADVISOR_MODEL_META_KEYS = [
  'minimax-code/thinkerAdvisorModel',
  'ncode/thinkerAdvisorModel',
] as const;
const ACP_THINKER_ADVISOR_EFFORT_META_KEYS = [
  'minimax-code/thinkerAdvisorEffort',
  'ncode/thinkerAdvisorEffort',
] as const;
const ACP_ADVISOR_MODE_META_KEYS = ['minimax-code/advisorMode', 'ncode/advisorMode'] as const;
const ACP_ADVISOR_MODEL_META_KEYS = ['minimax-code/advisorModel', 'ncode/advisorModel'] as const;
const ACP_ADVISOR_EFFORT_META_KEYS = [
  'minimax-code/advisorEffort',
  'ncode/advisorEffort',
] as const;
const ACP_ADVISOR_SOURCE_META_KEYS = [
  'minimax-code/advisorSource',
  'ncode/advisorSource',
] as const;
const ACP_ADVISOR_EVERY_STEPS_META_KEYS = [
  'minimax-code/advisorEverySteps',
  'ncode/advisorEverySteps',
] as const;
const ACP_ADVISOR_COOLDOWN_STEPS_META_KEYS = [
  'minimax-code/advisorCooldownSteps',
  'ncode/advisorCooldownSteps',
] as const;
const ACP_CLOSE_USAGE_FLUSH_TIMEOUT_MS = 250;
const acpLog = createLogger('mcode:acp');
const AVAILABLE_COMMANDS_RETRY_DELAY_MS = 100;
const ACP_HISTORY_PAGE_SIZE = 100;
const ACP_HISTORY_MAX_PAGE_SIZE = 500;
const ACP_SESSION_HISTORY_SNAPSHOT_LIMIT = 4;
const ACP_SESSION_HISTORY_METHOD = 'session/history';
const ACP_SESSION_HISTORY_NOT_FOUND_CODE = -32002;
const MAX_ACTIVE_NEW_OPERATIONS = 8;
const MAX_ACTIVE_FORK_OPERATIONS = 8;
/**
 * Bound on a new prompt waiting for an active Runtime Turn before admission. It matches the
 * settle bound (session-settle.ts) so one prompt never waits on Runtime-owned work longer.
 */
const DEFAULT_PROMPT_ADMISSION_MAX_WAIT_MS = 600_000;
/**
 * Re-read spacing while that wait sees the Turn still active after a watch round: starts short so
 * a cancel-then-prompt steer is admitted right after settlement, doubles each round, and caps at
 * the settle poll interval (1 s), so a 10-minute wait reads the Runtime at most ~600 times.
 */
const DEFAULT_PROMPT_ADMISSION_POLL_INTERVAL_MS = 25;
const DEFAULT_PROMPT_ADMISSION_MAX_POLL_INTERVAL_MS = 1_000;

interface AcpPendingSession extends PendingRuntimeSession {
  contextStrategy?: SessionContextStrategyPayload;
}

interface AcpSession {
  session: TuiSession;
  /** Present until the reserved Runtime Session is created; see {@link PendingRuntimeSession}. */
  pending?: AcpPendingSession;
  mcpServers: readonly TuiSessionMcpServer[];
  coordinator: TuiRunCoordinator;
  readonly attachmentController: AbortController;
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
  /**
   * Turns the last ACP prompt started: its admitted Turn plus every continuation it followed.
   * Present once a prompt ran, so the next prompt fences on a late Runtime Turn first; steer uses
   * it to tell the cancelled prompt's own settling Turn from a Turn another entry started.
   */
  lastPromptTurnIds?: ReadonlySet<string>;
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

export interface CreateTuiAcpAgentOptions {
  readonly runtime: TuiAcpRuntime;
  readonly version: string;
  readonly profile?: string | null;
  readonly createTurnId?: () => string;
  readonly runtimeEventProjectionTimeoutMs?: number;
  /** Timing of the wait for work the admitted Turn leaves behind; defaults in production. */
  readonly settle?: TuiAcpSettleOptions;
  /** Bound and re-read spacing of a new prompt waiting for an active Runtime Turn. */
  readonly promptAdmission?: Partial<RuntimeTurnWaitTiming>;
  /** Rebuilds the ACP Runtime when authentication selects another account region. */
  readonly switchRegion?: (region: MavisRegion) => Promise<TuiAcpRuntime>;
  /**
   * Remembers the region of a saved API key for later ACP and CLI starts, as
   * `mcode login --region` does for its own login. It must not throw.
   */
  readonly rememberRegion?: (region: MavisRegion) => void;
  /**
   * The `MCODE_PROVIDER_API_KEY` value `mcode acp` already took out of the process environment
   * with {@link takeAcpAuthApiKeyFromEnvironment} before the Runtime started.
   */
  readonly authApiKey?: string;
  /** Default per-session context/thinker/compaction/advisor strategy configured by CLI flags. */
  readonly defaultContextStrategy?: SessionContextStrategyPayload;
}

export function createTuiAcpAgent(options: CreateTuiAcpAgentOptions): acp.AgentApp {
  // Kept only in memory: a retry after a failed region switch, or a second API key
  // authentication, reuses it after the environment variable is gone.
  let authApiKey = options.authApiKey;
  const readAuthApiKey = (): string => {
    // A caller that did not take the key at start (an embedder or a test) still must not leave it
    // in the environment, so the first read takes it out as well.
    authApiKey ??= takeAcpAuthApiKeyFromEnvironment();
    if (!authApiKey) {
      throw acp.RequestError.invalidParams(
        undefined,
        `MiniMax API key is missing. Set ${ACP_API_KEY_ENV} for this ACP process.`,
      );
    }
    return authApiKey;
  };
  let activeRuntime = options.runtime;
  // The region activeRuntime was started for. After a failed rebuild process.env may already
  // name the requested region while activeRuntime is the stopped one, so it cannot decide.
  let activeRuntimeRegion: MavisRegion | undefined = currentAcpRegion();
  const runtime = new Proxy({} as TuiAcpRuntime, {
    get(_target, property) {
      const value = Reflect.get(activeRuntime, property, activeRuntime);
      return typeof value === 'function' ? value.bind(activeRuntime) : value;
    },
  });
  const sessions = new Map<string, AcpSession>();
  const provisionalNewSessions = new Map<
    string,
    { readonly token: symbol; readonly settled: Promise<void> }
  >();
  const runtimeParentSessionIds = new Map<string, string>();
  const ephemeralSideSessions = new Map<string, string>();
  const promptQueue = createSessionPromptQueue();
  const explicitAuthProfile = options.profile ? parseTuiProfileName(options.profile) : null;
  const profileLabel = effectiveTuiProfileLabel(options.profile);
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
  /** A Prompt waiting in admission for a Runtime Turn to settle; session/cancel ends the wait. */
  const promptAdmissionWaits = new Map<string, AbortController>();
  // READ-ONLY `session/history` snapshots (see markSessionHistoryTurnStarted):
  // one full traversal serves every later page request of the same Session
  // until a history commit drops the entry. LRU-bounded, reset per Session on
  // detach/close and wholesale when the connection closes.
  const sessionHistorySnapshots = new Map<string, readonly TuiMessage[]>();
  const sessionHistoryActiveTurns = new Set<string>();
  const createTurnId = options.createTurnId ?? randomUUID;
  const promptAdmissionWait: RuntimeTurnWaitTiming = {
    maxWaitMs: options.promptAdmission?.maxWaitMs ?? DEFAULT_PROMPT_ADMISSION_MAX_WAIT_MS,
    pollIntervalMs:
      options.promptAdmission?.pollIntervalMs ?? DEFAULT_PROMPT_ADMISSION_POLL_INTERVAL_MS,
    maxPollIntervalMs:
      options.promptAdmission?.maxPollIntervalMs ?? DEFAULT_PROMPT_ADMISSION_MAX_POLL_INTERVAL_MS,
  };
  let activeAcpSessionId: string | undefined;
  let activeNewOperations = 0;
  let activeForkOperations = 0;
  let hasConnected = false;
  let activeConnection: acp.AgentConnection | undefined;
  let clientCapabilities: acp.ClientCapabilities = {};
  let pendingPermissionBroadcast: readonly (readonly [string, AcpSession])[] | undefined;
  let permissionBroadcastRunning = false;
  // The Runtime event loop. It is the one long-lived subscription, so unlike per-call methods it
  // cannot go through the proxy: it is bound to one concrete Runtime and replaced on a switch.
  let runtimeEventLoop:
    | { readonly runtime: TuiAcpRuntime; readonly controller: AbortController }
    | undefined;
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

  // Writes the Runtime Session an attachment reserved at session/new (see reserved-session.ts).
  const materializeSession = createAcpRuntimeSessionMaterializer(runtime);

  const runSideQuestion = (acpSessionId: string, question: string, signal: AbortSignal) => {
    const active = sessions.get(acpSessionId);
    if (!active) throw acp.RequestError.resourceNotFound(acpSessionId);
    return executeTuiAcpSideQuestion({
      runtime,
      parentSession: active.session,
      isParentPending: active.pending !== undefined,
      mcpServers: active.mcpServers,
      question,
      version: options.version,
      createTurnId,
      registerEphemeralSideSession: (sideSessionId, agentName) => {
        ephemeralSideSessions.set(sideSessionId, agentName);
        runtimeParentSessionIds.delete(sideSessionId);
      },
      unregisterEphemeralSideSession: (sideSessionId) => {
        ephemeralSideSessions.delete(sideSessionId);
        runtimeParentSessionIds.delete(sideSessionId);
      },
      signal: AbortSignal.any([signal, active.attachmentController.signal]),
    });
  };

  registerTuiAcpExtensions({
    app,
    runtime,
    resolveSession: (sessionId) => sessions.get(sessionId)?.session,
    isRuntimeSessionPending: (sessionId) => sessions.get(sessionId)?.pending !== undefined,
    ensureRuntimeSession: async (sessionId) => {
      if (!sessions.get(sessionId)?.pending) return;
      // Same lane as set_config_option, so a concurrent model choice is not lost.
      await runSessionLifecycle(sessionId, async (signal) => {
        assertLifecycleActive(signal);
        const attachment = sessions.get(sessionId);
        if (attachment?.pending) await materializeSession(attachment);
      });
    },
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
    askSideQuestion: runSideQuestion,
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
      // Loading the ID this process reserved writes the Session it names first.
      await materializeSession(existing);
      assertLifecycleActive(signal);
    }
    const session = await getPersistedSession(runtime, params.sessionId);
    assertLifecycleActive(signal);
    assertAcpSessionUsable(session);
    assertMatchingCwd(session, params.cwd);
    await hydrateRuntimeAncestry(runtime, runtimeParentSessionIds, session.sessionId, signal);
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

  /**
   * Subscribes the connection to one Runtime's events and ends the previous subscription. A
   * region switch replaces the Runtime, and the stopped Runtime never relays the new Runtime's
   * permission or questionnaire requests. The new loop subscribes before the old one is
   * aborted, both in the same synchronous step that publishes the Runtime to per-call methods,
   * so no request routed to the new Runtime can run before its events are observed.
   */
  const watchRuntimeEvents = (connection: acp.AgentConnection, eventRuntime: TuiAcpRuntime) => {
    if (runtimeEventLoop?.runtime === eventRuntime) return;
    const previous = runtimeEventLoop;
    const controller = new AbortController();
    runtimeEventLoop = { runtime: eventRuntime, controller };
    void runTuiAcpInteractions({
      runtime: eventRuntime,
      connection,
      signal: controller.signal,
      resolveSession: (runtimeSessionId) => {
        if (ephemeralSideSessions.has(runtimeSessionId)) return undefined;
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
        if (handleEphemeralSideSessionEvent(eventRuntime, ephemeralSideSessions, event)) return;
        if (event.type === 'session.created' && event.sessionId && event.parentSessionId) {
          runtimeParentSessionIds.set(event.sessionId, event.parentSessionId);
        } else if (event.type === 'session.deleted' && event.sessionId) {
          runtimeParentSessionIds.delete(event.sessionId);
        }
        observeSessionHistoryCommitEvent(sessionHistorySnapshots, sessionHistoryActiveTurns, event);
        for (const session of sessions.values()) session.activePrompt?.continuation.observe(event);
      },
      createRuntimeEventProjections: (event) =>
        event.sessionId && ephemeralSideSessions.has(event.sessionId)
          ? []
          : createRuntimeControlProjections({
              runtime: eventRuntime,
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
    // Its own schedulers close with it and cancel its unanswered interactions; the replacement
    // loop above already has new ones.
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
    watchRuntimeEvents(connection, activeRuntime);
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
          image: true,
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
      ...(supportsTerminalAuth ? { authMethods: buildAuthMethods(explicitAuthProfile) } : {}),
      agentInfo: {
        name: 'minimax-code',
        title: 'Ncode by Niwa Labs · MiniMax Code fork',
        version: options.version,
      },
      _meta: {
        'minimax-code/profile': profileLabel,
        promptQueueing: { supported: true },
        sideQuestion: { supported: true },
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
    // Read before any switch: a missing key leaves the Runtime and its region untouched.
    const apiKey = AUTH_API_KEY_METHOD_IDS.has(params.methodId) ? readAuthApiKey() : undefined;

    if (activeRuntimeRegion !== region) {
      if (!options.switchRegion) {
        throw acp.RequestError.invalidParams(
          undefined,
          'Authentication region changed; restart the ACP process before continuing.',
        );
      }
      activeRuntimeRegion = undefined;
      // A failed switch throws here and leaves activeRuntime and its event loop untouched.
      const switched = await options.switchRegion(region);
      // Per-call methods reach the new Runtime through the proxy from here on; its event stream
      // is subscribed in the same step. Before a connection exists, onConnect subscribes it.
      activeRuntime = switched;
      activeRuntimeRegion = region;
      if (activeConnection) watchRuntimeEvents(activeConnection, switched);
    }

    if (apiKey) {
      // Saved through the Runtime of the key's own region: the key only works against that API host.
      await runtime.upsertMiniMaxApiKey({ apiKey, saveAndUse: true });
      // Terminal login remembers its region in the login process; an API key has no such process.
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
      // A reserved Session was never written to the Runtime.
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
        // Reserve the identity only; materializeSession writes the Runtime Session on first use.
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
        const initialContextStrategy = mergeContextStrategy(
          options.defaultContextStrategy,
          contextStrategyRequest,
        );
        attachment = {
          session,
          mcpServers,
          coordinator: new TuiRunCoordinator(runtime),
          attachmentController: new AbortController(),
          pending: {
            workspaceDir: params.cwd,
            ...(initialContextStrategy ? { contextStrategy: initialContextStrategy } : {}),
          },
        };
        const control = await getTuiAcpSessionControlState(runtime, session, {
          persisted: false,
          ...(initialContextStrategy ? { pendingStrategy: initialContextStrategy } : {}),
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
              await runtime.configureSessionMcpServers(result.session.sessionId, mcpServers);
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
            if (hasStrategyEntries(contextStrategyRequest)) {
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
            if (hasStrategyEntries(contextStrategyRequest)) {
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
    promptAdmissionWaits.get(params.sessionId)?.abort(reason);
    promptAdmissionWaits.delete(params.sessionId);
    promptQueue.detach(params.sessionId);
    if (active) {
      active.attachmentController.abort(new Error('ACP Session attachment closed.'));
      active.activePrompt?.controller.abort(new Error('ACP session closed.'));
      void active.coordinator.abort().catch(() => false);
      if (sessions.get(params.sessionId) === active) sessions.delete(params.sessionId);
    }
    clearDetachedClientState(params.sessionId, client, active);
    // A reserved Session has no Runtime overlay; an in-flight creation removes itself on detach.
    if (active && !active.pending) {
      void runSessionMcpMutation(params.sessionId, async () => {
        await runtime.clearSessionMcpServers(active.session.sessionId);
      }).catch(() => undefined);
      // Best-effort final usage_update (including full multi-agent _meta breakdown) before close.
      await notifyFinalUsageUpdateOnClose(
        runtime,
        client,
        params.sessionId,
        active.session.sessionId,
        () => !sessions.has(params.sessionId),
      );
    }
    return {};
  });

  app.onRequest(acp.methods.agent.session.setMode, async ({ params }) => {
    return runSessionLifecycle(params.sessionId, async (signal) => {
      assertLifecycleActive(signal);
      const active = requireAttachedSession(sessions, params.sessionId);
      const refreshed = active.pending
        ? active.session
        : await runtime.getSession(active.session.sessionId);
      assertLifecycleActive(signal);
      active.session = refreshed;
      const state = await getTuiAcpSessionControlState(runtime, refreshed, {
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

  const runModelConfigMutation = (
    sessionId: string,
    signal: AbortSignal,
    task: (assertActive: () => void) => Promise<void>,
  ): Promise<void> =>
    runSessionConfigMutation(sessionId, async (mutationSignal) => {
      const assertActive = () => {
        assertLifecycleActive(signal);
        assertLifecycleActive(mutationSignal);
      };
      await task(assertActive);
    });

  const refreshAndNotifySessionControl = async (
    sessionId: string,
    active: AcpSession,
    client: acp.AgentContext,
    signal: AbortSignal,
    notifyUpdate = true,
  ): Promise<TuiAcpSessionControlState> => {
    if (!active.pending) active.session = await runtime.getSession(active.session.sessionId);
    assertLifecycleActive(signal);
    const pendingStrategy = hasStrategyEntries(active.pending?.contextStrategy)
      ? active.pending?.contextStrategy
      : undefined;
    const control = await getTuiAcpSessionControlState(runtime, active.session, {
      persisted: !active.pending,
      ...(pendingStrategy ? { pendingStrategy } : {}),
    });
    assertLifecycleActive(signal);
    if (notifyUpdate) {
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: control.configOptions,
        },
      });
    }
    return control;
  };

  app.onRequest('session/set_model', parseSetSessionModelParams, async (context) => {
    return runSessionLifecycle(context.params.sessionId, async (signal) => {
      assertLifecycleActive(signal);
      const active = requireAttachedSession(sessions, context.params.sessionId);
      await runModelConfigMutation(context.params.sessionId, signal, (assertActive) =>
        mutateAcpSessionModel({
          runtime,
          active,
          rawModelValue: context.params.modelId,
          assertActive,
        }),
      );
      const control = await refreshAndNotifySessionControl(
        context.params.sessionId,
        active,
        context.client,
        signal,
      );
      return {
        ...(control.models ? { models: control.models } : {}),
        configOptions: control.configOptions,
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
        await runModelConfigMutation(params.sessionId, signal, (assertActive) =>
          mutateAcpSessionModel({ runtime, active, rawModelValue: params.value as string, assertActive }),
        );
        assertLifecycleActive(signal);
      } else if (isThinkingEffortConfigId(params.configId)) {
        await runModelConfigMutation(params.sessionId, signal, (assertActive) =>
          mutateAcpSessionThinkingEffort({ runtime, active, effort: params.value as string, assertActive }),
        );
        assertLifecycleActive(signal);
      } else if (isContextWindowConfigId(params.configId)) {
        await runModelConfigMutation(params.sessionId, signal, (assertActive) =>
          mutateAcpSessionContextWindow({ runtime, active, rawValue: params.value as string, assertActive }),
        );
        assertLifecycleActive(signal);
      } else if (isAcpContextStrategyConfigId(params.configId)) {
        const patch = parseAcpContextStrategyConfigPatch(params.configId, params.value);
        await runSessionConfigMutation(params.sessionId, async (mutationSignal) => {
          assertLifecycleActive(signal);
          assertLifecycleActive(mutationSignal);
          if (active.pending) {
            active.pending.contextStrategy = mergeContextStrategy(
              active.pending.contextStrategy,
              patch,
            );
          } else {
            await runtime.setSessionContextStrategy?.(active.session.sessionId, patch);
          }
        });
        assertLifecycleActive(signal);
      } else {
        throw acp.RequestError.invalidParams(
          undefined,
          `Unsupported Session configuration option: ${params.configId}`,
        );
      }

      const control = await refreshAndNotifySessionControl(
        params.sessionId,
        active,
        context.client,
        signal,
        params.configId !== ACP_CONFIG_PERMISSION_MODE,
      );
      return { configOptions: control.configOptions };
    });
  });

  app.onRequest(acp.methods.agent.session.prompt, async (context) => {
    const contextStrategyRequest = parseAcpContextStrategyMeta(context.params._meta);
    if (
      !promptQueue.isActive(context.params.sessionId) &&
      promptCancelLatches.delete(context.params.sessionId)
    ) {
      return { stopReason: 'cancelled' };
    }
    const preparedPrompt = prepareTuiAcpPrompt(context.params.prompt);
    const slot = await promptQueue.acquire(
      context.params.sessionId,
      context.signal,
      () => sessions.get(context.params.sessionId)?.attachmentController.signal,
      preparedPrompt.estimatedImageBytes,
    );
    if (!slot.acquired) {
      if (slot.reason === 'detached') {
        throw acp.RequestError.resourceNotFound(context.params.sessionId);
      }
      return { stopReason: 'cancelled' };
    }
    try {
      const prompt = preparedPrompt.decode();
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
          if (hasStrategyEntries(contextStrategyRequest)) {
            active.pending.contextStrategy = mergeContextStrategy(
              active.pending.contextStrategy,
              contextStrategyRequest,
            );
          }
          await materializeSession(active);
          if (isCancelled()) return { cancelled: true as const };
        } else if (hasStrategyEntries(contextStrategyRequest)) {
          await runtime.setSessionContextStrategy?.(
            active.session.sessionId,
            contextStrategyRequest,
          );
        }
        if (active.lastPromptTurnIds) {
          // The fence waits for whatever Turn the Runtime reports active on this Session: the
          // Runtime does not say which entry started a Turn, so a late continuation of the last
          // prompt and another entry's Turn on the same Runtime look alike. Only a Turn another
          // MCode process runs is known not to be ours, and a Turn waiting for a decision cannot
          // settle on its own; both fail fast instead of waiting.
          const admissionWait = new AbortController();
          promptAdmissionWaits.set(context.params.sessionId, admissionWait);
          let wait: RuntimeTurnWait = 'unknown';
          try {
            wait = await waitForRuntimeTurnToSettle(
              runtime,
              active.session.sessionId,
              AbortSignal.any([signal, context.signal, admissionWait.signal]),
              promptAdmissionWait,
            );
          } catch {
            // A failed activity read is fail-open here; the direct send path below
            // still has a bounded local_session_busy retry.
          } finally {
            if (promptAdmissionWaits.get(context.params.sessionId) === admissionWait) {
              promptAdmissionWaits.delete(context.params.sessionId);
            }
          }
          if (isCancelled()) return { cancelled: true as const };
          const admissionError = admissionWaitError(wait, promptAdmissionWait.maxWaitMs);
          if (admissionError) throw admissionError;
        }

        // A slash command may run a manual compaction or a side question, which takes seconds.
        // The Prompt's cancellation must reach it while it runs: the listener for the Turn is
        // attached only after admission, so the command phase has its own.
        const commandAbort = new AbortController();
        active.commandAbort = commandAbort;
        promptAdmissionWaits.set(context.params.sessionId, commandAbort);
        const cancelCommand = () => commandAbort.abort(context.signal.reason);
        context.signal.addEventListener('abort', cancelCommand, { once: true });
        if (context.signal.aborted) cancelCommand();
        let command: Awaited<ReturnType<typeof executeTuiAcpCommand>>;
        try {
          const commandSignal = AbortSignal.any([signal, context.signal, commandAbort.signal]);
          command = await executeTuiAcpCommand({
            runtime,
            sessionId: active.session.sessionId,
            agentName: active.session.agentName,
            workspaceDir: active.session.workspaceDir,
            prompt: context.params.prompt,
            signal: commandSignal,
            askSideQuestion: async (question) =>
              (await runSideQuestion(context.params.sessionId, question, commandSignal)).answer,
          });
        } catch (error) {
          if (isCancelled()) return { cancelled: true as const };
          throw error;
        } finally {
          context.signal.removeEventListener('abort', cancelCommand);
          if (active.commandAbort === commandAbort) active.commandAbort = undefined;
          if (promptAdmissionWaits.get(context.params.sessionId) === commandAbort) {
            promptAdmissionWaits.delete(context.params.sessionId);
          }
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
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
              requestedTurnId,
            ))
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
        promptCancelLatches.delete(context.params.sessionId);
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

      let promptAttachments: TuiAcpPromptAttachments | undefined;
      const continuationTurnIds: string[] = [];
      const recordContinuationTurn = (continuationTurnId: string | undefined): void => {
        if (continuationTurnId && !continuationTurnIds.includes(continuationTurnId)) {
          continuationTurnIds.push(continuationTurnId);
        }
        if (!promptController.signal.aborted && active.activePrompt === activePrompt) {
          activePrompt.steerableTurnId = continuationTurnId;
        }
      };
      try {
        if (promptController.signal.aborted) return { stopReason: 'cancelled' };
        promptAttachments = await writeTuiAcpPromptAttachments(prompt);
        if (promptController.signal.aborted) return { stopReason: 'cancelled' };
        const runStartedAt = Date.now();
        const settle = async (stopReason: acp.StopReason): Promise<acp.StopReason> => {
          if (stopReason !== 'end_turn') return stopReason;
          return settleTuiAcpSession({
            runtime,
            sessionId: active.session.sessionId,
            followedTurnIds: [turnId, ...continuationTurnIds],
            continuation: activePrompt.continuation,
            signal: promptController.signal,
            settle: options.settle ?? {},
            isIgnoredSessionId: (id) => ephemeralSideSessions.has(id),
            onSessionEvent,
            onFollowTurn: recordContinuationTurn,
          });
        };
        const respond = async (
          stopReason: acp.StopReason,
          outcome: TuiRunResult['outcome'],
        ): Promise<acp.PromptResponse> => {
          try {
            return await createTuiAcpPromptResponse({
              runtime,
              sessionId: active.session.sessionId,
              stopReason,
              outcome,
              continuationTurnIds,
              durationMs: Date.now() - runStartedAt,
            });
          } catch {
            // Usage is an extra. A failure to read it must never fail the prompt.
            return { stopReason };
          }
        };
        const onRunAccepted = () => {
          modeIntentAccepted = true;
          if (!promptController.signal.aborted && active.activePrompt === activePrompt) {
            activePrompt.steerableTurnId = turnId;
          }
        };
        let result: TuiRunResult;
        let retryWait: RuntimeTurnWait | undefined;
        for (let attempt = 0; ; attempt += 1) {
          result = await executeTuiInteractiveTurn({
            request: {
              turnId,
              session: Promise.resolve(active.session),
              content: prompt.content,
              ...(promptAttachments.attachments.length > 0
                ? { attachments: promptAttachments.attachments }
                : {}),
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
          if (!isLocalSessionBusyResult(result) || attempt >= 1) break;
          retryWait = await waitForRuntimeTurnToSettle(
            runtime,
            active.session.sessionId,
            promptController.signal,
            promptAdmissionWait,
          );
          if (promptController.signal.aborted || !retriesAfterBusyWait(retryWait)) break;
        }
        activePrompt.steerableTurnId = undefined;
        // session/cancel during the busy retry wait finds no coordinator run to stop, so the busy
        // result of the rejected attempt is still here. The user cancelled: answer `cancelled`
        // (nothing ran) instead of a retryable busy error that would make the Client resend it.
        if (promptController.signal.aborted && isLocalSessionBusyResult(result)) {
          await Promise.all(pendingUpdates);
          return await respond('cancelled', result.outcome);
        }
        // The lock holder waits for a decision this Client cannot answer: say so instead of the
        // retryable `runtime-busy` error, which would invite a resend into the same block.
        if (retryWait === 'decision-blocked' && isLocalSessionBusyResult(result)) {
          await Promise.all(pendingUpdates);
          throw createTuiAcpSessionAwaitingDecisionError();
        }
        if (isQuestionnaireContinuation(result)) {
          const stopReason = await followQuestionnaireContinuations({
            runtime,
            sessionId: active.session.sessionId,
            initialTurnId: turnId,
            signal: promptController.signal,
            continuation: activePrompt.continuation,
            onSessionEvent,
            onSteerableTurnChange: recordContinuationTurn,
          });
          const settledStopReason = await settle(stopReason);
          await Promise.all(pendingUpdates);
          return await respond(settledStopReason, result.outcome);
        }
        if (result.status === 'succeeded') {
          const stopReason = await settle('end_turn');
          await Promise.all(pendingUpdates);
          return await respond(stopReason, result.outcome);
        }
        await Promise.all(pendingUpdates);
        if (result.status === 'cancelled') return await respond('cancelled', result.outcome);
        if (result.status === 'limit_exceeded') {
          return await respond('max_turn_requests', result.outcome);
        }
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
        const status = await runtime
          .getTurnStatus?.(context.params.sessionId, turnId)
          .catch(() => undefined);
        const activity = status?.latestActivity;
        if (activity?.turnId === turnId && activity.outcome === 'failed') {
          const reason = activity.failureReason ?? null;
          throw acp.RequestError.internalError(
            { code: 'turn_failed', turnId, reason },
            reason ?? 'NCode Runtime failed.',
          );
        }
        const failureData = runFailureData(result);
        if (failureData) {
          throw acp.RequestError.internalError(
            failureData,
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
          result.error ? `NCode Runtime failed: ${result.error}` : 'NCode Runtime failed.',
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
        await promptAttachments?.dispose().catch(() => undefined);
        try {
          const refreshed = await runtime.getSession(active.session.sessionId);
          const isCurrent = () => sessions.get(context.params.sessionId) === active;
          if (isCurrent()) active.session = refreshed;
          const currentMode =
            refreshed.interactionMode === 'plan' ? ACP_MODE_PLAN : ACP_MODE_DEFAULT;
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
    } finally {
      slot.release();
    }
  });

  app.onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
    const active = sessions.get(params.sessionId);
    const hasActiveSlot = promptQueue.isActive(params.sessionId);
    if (!active && !runSessionLifecycle.has(params.sessionId) && !hasActiveSlot) return;
    promptQueue.cancelWaiting(params.sessionId);
    promptCancelEpochs.set(params.sessionId, (promptCancelEpochs.get(params.sessionId) ?? 0) + 1);
    // A Prompt still in admission or running a pre-turn slash command ends its wait now.
    promptAdmissionWaits.get(params.sessionId)?.abort(new Error('ACP session cancelled.'));
    if (!active?.activePrompt) {
      // No Turn is admitted yet: a slash command may still be running, and a
      // `/compact` among them is a compaction the cancel must stop now.
      active?.commandAbort?.abort(new Error('ACP session cancelled.'));
      if (!hasActiveSlot) {
        promptCancelLatches.add(params.sessionId);
        const clear = setImmediate(() => promptCancelLatches.delete(params.sessionId));
        clear.unref();
      }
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
          ...(hasStrategyEntries(attached.pending?.contextStrategy)
            ? { pendingStrategy: attached.pending?.contextStrategy }
            : {}),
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

async function notifyFinalUsageUpdateOnClose(
  runtime: TuiAcpRuntime,
  client: acp.AgentContext,
  acpSessionId: string,
  runtimeSessionId: string,
  canNotify: () => boolean,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      notifyUsageUpdate(runtime, client, acpSessionId, runtimeSessionId, canNotify),
      new Promise<void>((done) => {
        timer = setTimeout(done, ACP_CLOSE_USAGE_FLUSH_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch {
    // Best-effort final usage emission must never block or fail session/close.
  } finally {
    if (timer) clearTimeout(timer);
  }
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

function hasStrategyEntries(
  strategy: SessionContextStrategyPayload | undefined,
): strategy is SessionContextStrategyPayload {
  return strategy !== undefined && Object.values(strategy).some((value) => value !== undefined);
}

function mergeContextStrategy(
  base: SessionContextStrategyPayload | undefined,
  override: SessionContextStrategyPayload | undefined,
): SessionContextStrategyPayload | undefined {
  if (!hasStrategyEntries(base) && !hasStrategyEntries(override)) return undefined;
  return {
    ...base,
    ...override,
  };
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

function parseAcpWorkerCompactionValue(raw: unknown): ContextCompressionStrategyId | undefined {
  return typeof raw === 'string'
    ? WORKER_COMPACTION_STRATEGIES.find((candidate) => candidate === raw)
    : undefined;
}

function parseAcpThinkerCompactionValue(raw: unknown): ContextCompressionStrategyId | undefined {
  return typeof raw === 'string'
    ? THINKER_COMPACTION_STRATEGIES.find((candidate) => candidate === raw)
    : undefined;
}

function parseAcpBooleanValue(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  return undefined;
}

function parseAcpEffortValue(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  return ACP_THINKER_EFFORT_LEVELS.find((candidate) => candidate === normalized);
}

function parseAcpAdvisorModeValue(raw: unknown): AdvisorSessionMode | undefined {
  return typeof raw === 'string'
    ? ADVISOR_SESSION_MODES.find((candidate) => candidate === raw)
    : undefined;
}

function parseAcpAdvisorSourceValue(raw: unknown): AdvisorStreamSource | undefined {
  return typeof raw === 'string'
    ? ADVISOR_STREAM_SOURCES.find((candidate) => candidate === raw)
    : undefined;
}

function parseAcpModelRefValue(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  return trimmed;
}

function isAcpContextStrategyConfigId(configId: string): boolean {
  return (
    configId === ACP_CONFIG_CONTEXT_MODE ||
    configId === ACP_CONFIG_STAGES ||
    configId === ACP_CONFIG_WORKER_COMPACTION ||
    configId === ACP_CONFIG_THINKER_COMPACTION ||
    configId === ACP_CONFIG_THINKER_MODEL ||
    configId === ACP_CONFIG_THINKER_EFFORT ||
    configId === ACP_CONFIG_THINKER_ADVISOR_MODEL ||
    configId === ACP_CONFIG_THINKER_ADVISOR_EFFORT ||
    configId === ACP_CONFIG_ADVISOR_MODE ||
    configId === ACP_CONFIG_ADVISOR_SOURCE ||
    configId === ACP_CONFIG_ADVISOR_MODEL
  );
}

function parseAcpContextStrategyConfigPatch(
  configId: string,
  value: string,
): SessionContextStrategyPayload {
  if (configId === ACP_CONFIG_CONTEXT_MODE) {
    const contextMode = parseAcpContextModeValue(value);
    if (!contextMode) {
      throw acp.RequestError.invalidParams(
        { allowed: [...CONTEXT_STRATEGY_PRESETS] },
        `Invalid ${ACP_CONFIG_CONTEXT_MODE}: ${value}`,
      );
    }
    return { contextMode };
  }
  if (configId === ACP_CONFIG_STAGES) {
    const stages = parseAcpStagesValue(value);
    if (!stages) {
      throw acp.RequestError.invalidParams(
        { allowed: [...STAGE_TRACKING_MODES] },
        `Invalid ${ACP_CONFIG_STAGES}: ${value}`,
      );
    }
    return { stages };
  }
  if (configId === ACP_CONFIG_WORKER_COMPACTION) {
    const workerCompaction = parseAcpWorkerCompactionValue(value);
    if (!workerCompaction) {
      throw acp.RequestError.invalidParams(
        { allowed: [...WORKER_COMPACTION_STRATEGIES] },
        `Invalid ${ACP_CONFIG_WORKER_COMPACTION}: ${value}`,
      );
    }
    return { workerCompaction };
  }
  if (configId === ACP_CONFIG_THINKER_COMPACTION) {
    const thinkerCompaction = parseAcpThinkerCompactionValue(value);
    if (!thinkerCompaction) {
      throw acp.RequestError.invalidParams(
        { allowed: [...THINKER_COMPACTION_STRATEGIES] },
        `Invalid ${ACP_CONFIG_THINKER_COMPACTION}: ${value}`,
      );
    }
    return { thinkerCompaction };
  }
  if (configId === ACP_CONFIG_THINKER_MODEL) {
    const thinkerModel = parseAcpModelRefValue(value);
    if (!thinkerModel) {
      throw acp.RequestError.invalidParams(
        undefined,
        `Invalid ${ACP_CONFIG_THINKER_MODEL}: ${value}`,
      );
    }
    return { thinkerModel };
  }
  if (configId === ACP_CONFIG_THINKER_EFFORT) {
    const thinkerEffort = parseAcpEffortValue(value);
    if (!thinkerEffort) {
      throw acp.RequestError.invalidParams(
        { allowed: [...ACP_THINKER_EFFORT_LEVELS] },
        `Invalid ${ACP_CONFIG_THINKER_EFFORT}: ${value}`,
      );
    }
    return { thinkerEffort };
  }
  if (configId === ACP_CONFIG_THINKER_ADVISOR_MODEL) {
    const thinkerAdvisorModel = parseAcpModelRefValue(value);
    if (!thinkerAdvisorModel) {
      throw acp.RequestError.invalidParams(
        undefined,
        `Invalid ${ACP_CONFIG_THINKER_ADVISOR_MODEL}: ${value}`,
      );
    }
    return { thinkerAdvisorModel };
  }
  if (configId === ACP_CONFIG_THINKER_ADVISOR_EFFORT) {
    const thinkerAdvisorEffort = parseAcpEffortValue(value);
    if (!thinkerAdvisorEffort) {
      throw acp.RequestError.invalidParams(
        { allowed: [...ACP_THINKER_EFFORT_LEVELS] },
        `Invalid ${ACP_CONFIG_THINKER_ADVISOR_EFFORT}: ${value}`,
      );
    }
    return { thinkerAdvisorEffort };
  }
  if (configId === ACP_CONFIG_ADVISOR_MODE) {
    const advisorMode = parseAcpAdvisorModeValue(value);
    if (!advisorMode) {
      throw acp.RequestError.invalidParams(
        { allowed: [...ADVISOR_SESSION_MODES] },
        `Invalid ${ACP_CONFIG_ADVISOR_MODE}: ${value}`,
      );
    }
    return { advisorMode };
  }
  if (configId === ACP_CONFIG_ADVISOR_SOURCE) {
    const advisorSource = parseAcpAdvisorSourceValue(value);
    if (!advisorSource) {
      throw acp.RequestError.invalidParams(
        { allowed: [...ADVISOR_STREAM_SOURCES] },
        `Invalid ${ACP_CONFIG_ADVISOR_SOURCE}: ${value}`,
      );
    }
    return { advisorSource };
  }
  const advisorModel = parseAcpModelRefValue(value);
  if (!advisorModel) {
    throw acp.RequestError.invalidParams(
      undefined,
      `Invalid ${ACP_CONFIG_ADVISOR_MODEL}: ${value}`,
    );
  }
  return { advisorModel };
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

/** Parses all per-session context/thinker/compaction/advisor `_meta` keys (`minimax-code/*` and `ncode/*`). */
function parseAcpContextStrategyMeta(meta: unknown): SessionContextStrategyPayload {
  const result: {
    contextMode?: ContextStrategyPreset;
    stages?: StageTrackingMode;
    workerCompaction?: ContextCompressionStrategyId;
    thinkerCompaction?: ContextCompressionStrategyId;
    proactiveCompaction?: boolean;
    thinkerModel?: string;
    thinkerEffort?: string;
    thinkerAdvisorModel?: string;
    thinkerAdvisorEffort?: string;
    advisorMode?: AdvisorSessionMode;
    advisorModel?: string;
    advisorEffort?: string;
    advisorSource?: AdvisorStreamSource;
    advisorEverySteps?: number;
    advisorCooldownSteps?: number;
  } = {};

  const modeEntry = readFirstMetaValue(meta, ACP_CONTEXT_MODE_META_KEYS);
  if (modeEntry !== undefined) {
    const contextMode = parseAcpContextModeValue(modeEntry.value);
    if (!contextMode) {
      throw acp.RequestError.invalidParams(
        { allowed: [...CONTEXT_STRATEGY_PRESETS] },
        `invalid ${modeEntry.key} (expected graph, fold, or raw)`,
      );
    }
    result.contextMode = contextMode;
  }

  const stagesEntry = readFirstMetaValue(meta, ACP_STAGES_META_KEYS);
  if (stagesEntry !== undefined) {
    const stages = parseAcpStagesValue(stagesEntry.value);
    if (!stages) {
      throw acp.RequestError.invalidParams(
        { allowed: [...STAGE_TRACKING_MODES] },
        `invalid ${stagesEntry.key} (expected steer, track, or off)`,
      );
    }
    result.stages = stages;
  }

  const workerCompactionEntry = readFirstMetaValue(meta, ACP_WORKER_COMPACTION_META_KEYS);
  if (workerCompactionEntry !== undefined) {
    const workerCompaction = parseAcpWorkerCompactionValue(workerCompactionEntry.value);
    if (!workerCompaction) {
      throw acp.RequestError.invalidParams(
        { allowed: [...WORKER_COMPACTION_STRATEGIES] },
        `invalid ${workerCompactionEntry.key} (expected ${WORKER_COMPACTION_STRATEGIES.join(', ')})`,
      );
    }
    result.workerCompaction = workerCompaction;
  }

  const thinkerCompactionEntry = readFirstMetaValue(meta, ACP_THINKER_COMPACTION_META_KEYS);
  if (thinkerCompactionEntry !== undefined) {
    const thinkerCompaction = parseAcpThinkerCompactionValue(thinkerCompactionEntry.value);
    if (!thinkerCompaction) {
      throw acp.RequestError.invalidParams(
        { allowed: [...THINKER_COMPACTION_STRATEGIES] },
        `invalid ${thinkerCompactionEntry.key} (expected ${THINKER_COMPACTION_STRATEGIES.join(', ')})`,
      );
    }
    result.thinkerCompaction = thinkerCompaction;
  }

  const proactiveCompactionEntry = readFirstMetaValue(meta, ACP_PROACTIVE_COMPACTION_META_KEYS);
  if (proactiveCompactionEntry !== undefined) {
    const proactiveCompaction = parseAcpBooleanValue(proactiveCompactionEntry.value);
    if (proactiveCompaction === undefined) {
      throw acp.RequestError.invalidParams(
        { allowed: [true, false] },
        `invalid ${proactiveCompactionEntry.key} (expected boolean true/false)`,
      );
    }
    result.proactiveCompaction = proactiveCompaction;
  }

  const thinkerModelEntry = readFirstMetaValue(meta, ACP_THINKER_MODEL_META_KEYS);
  if (thinkerModelEntry !== undefined) {
    const thinkerModel = parseAcpModelRefValue(thinkerModelEntry.value);
    if (!thinkerModel) {
      throw acp.RequestError.invalidParams(
        undefined,
        `invalid ${thinkerModelEntry.key} (expected provider/model or same)`,
      );
    }
    result.thinkerModel = thinkerModel;
  }

  const thinkerEffortEntry = readFirstMetaValue(meta, ACP_THINKER_EFFORT_META_KEYS);
  if (thinkerEffortEntry !== undefined) {
    const thinkerEffort = parseAcpEffortValue(thinkerEffortEntry.value);
    if (!thinkerEffort) {
      throw acp.RequestError.invalidParams(
        { allowed: [...ACP_THINKER_EFFORT_LEVELS] },
        `invalid ${thinkerEffortEntry.key} (expected ${ACP_THINKER_EFFORT_LEVELS.join(', ')})`,
      );
    }
    result.thinkerEffort = thinkerEffort;
  }

  const thinkerAdvisorModelEntry = readFirstMetaValue(meta, ACP_THINKER_ADVISOR_MODEL_META_KEYS);
  if (thinkerAdvisorModelEntry !== undefined) {
    const thinkerAdvisorModel = parseAcpModelRefValue(thinkerAdvisorModelEntry.value);
    if (!thinkerAdvisorModel) {
      throw acp.RequestError.invalidParams(
        undefined,
        `invalid ${thinkerAdvisorModelEntry.key} (expected provider/model or off)`,
      );
    }
    result.thinkerAdvisorModel = thinkerAdvisorModel;
  }

  const thinkerAdvisorEffortEntry = readFirstMetaValue(meta, ACP_THINKER_ADVISOR_EFFORT_META_KEYS);
  if (thinkerAdvisorEffortEntry !== undefined) {
    const thinkerAdvisorEffort = parseAcpEffortValue(thinkerAdvisorEffortEntry.value);
    if (!thinkerAdvisorEffort) {
      throw acp.RequestError.invalidParams(
        { allowed: [...ACP_THINKER_EFFORT_LEVELS] },
        `invalid ${thinkerAdvisorEffortEntry.key} (expected ${ACP_THINKER_EFFORT_LEVELS.join(', ')})`,
      );
    }
    result.thinkerAdvisorEffort = thinkerAdvisorEffort;
  }

  const advisorModeEntry = readFirstMetaValue(meta, ACP_ADVISOR_MODE_META_KEYS);
  if (advisorModeEntry !== undefined) {
    const advisorMode = parseAcpAdvisorModeValue(advisorModeEntry.value);
    if (!advisorMode) {
      throw acp.RequestError.invalidParams(
        { allowed: [...ADVISOR_SESSION_MODES] },
        `invalid ${advisorModeEntry.key} (expected ${ADVISOR_SESSION_MODES.join(', ')})`,
      );
    }
    result.advisorMode = advisorMode;
  }

  const advisorModelEntry = readFirstMetaValue(meta, ACP_ADVISOR_MODEL_META_KEYS);
  if (advisorModelEntry !== undefined) {
    const advisorModel = parseAcpModelRefValue(advisorModelEntry.value);
    if (!advisorModel) {
      throw acp.RequestError.invalidParams(
        undefined,
        `invalid ${advisorModelEntry.key} (expected provider/model or off)`,
      );
    }
    result.advisorModel = advisorModel;
  }

  const advisorEffortEntry = readFirstMetaValue(meta, ACP_ADVISOR_EFFORT_META_KEYS);
  if (advisorEffortEntry !== undefined) {
    const advisorEffort = parseAcpEffortValue(advisorEffortEntry.value);
    if (!advisorEffort) {
      throw acp.RequestError.invalidParams(
        { allowed: [...ACP_THINKER_EFFORT_LEVELS] },
        `invalid ${advisorEffortEntry.key} (expected ${ACP_THINKER_EFFORT_LEVELS.join(', ')})`,
      );
    }
    result.advisorEffort = advisorEffort;
  }

  const advisorSourceEntry = readFirstMetaValue(meta, ACP_ADVISOR_SOURCE_META_KEYS);
  if (advisorSourceEntry !== undefined) {
    const advisorSource = parseAcpAdvisorSourceValue(advisorSourceEntry.value);
    if (!advisorSource) {
      throw acp.RequestError.invalidParams(
        { allowed: [...ADVISOR_STREAM_SOURCES] },
        `invalid ${advisorSourceEntry.key} (expected ${ADVISOR_STREAM_SOURCES.join(', ')})`,
      );
    }
    result.advisorSource = advisorSource;
  }

  const advisorEveryStepsEntry = readFirstMetaValue(meta, ACP_ADVISOR_EVERY_STEPS_META_KEYS);
  if (advisorEveryStepsEntry !== undefined) {
    if (!isAdvisorReviewEverySteps(advisorEveryStepsEntry.value)) {
      throw acp.RequestError.invalidParams(
        undefined,
        `invalid ${advisorEveryStepsEntry.key} (expected integer between 1 and 1000)`,
      );
    }
    result.advisorEverySteps = advisorEveryStepsEntry.value;
  }

  const advisorCooldownStepsEntry = readFirstMetaValue(
    meta,
    ACP_ADVISOR_COOLDOWN_STEPS_META_KEYS,
  );
  if (advisorCooldownStepsEntry !== undefined) {
    if (!isAdvisorCooldownSteps(advisorCooldownStepsEntry.value)) {
      throw acp.RequestError.invalidParams(
        undefined,
        `invalid ${advisorCooldownStepsEntry.key} (expected integer between 0 and 1000)`,
      );
    }
    result.advisorCooldownSteps = advisorCooldownStepsEntry.value;
  }

  return result;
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
    const updates = await projectTuiAcpHistoryMessage(message, projector);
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

function isLocalSessionBusyResult(result: TuiRunResult): boolean {
  return (
    result.status === 'failed' &&
    (result.outcome.error?.code === 'local_session_busy' ||
      result.error?.includes('local_session_busy') === true ||
      result.error?.includes('Session already has an active Turn') === true)
  );
}

/**
 * Structured data for a failed prompt the Client can act on:
 * - `local_session_busy`: a Turn still held the Session lock after the bounded retry; retryable.
 * - `local_session_queue_paused`: a stop or failure paused the Session queue over pending items.
 *   ACP never queues input itself, so another entry paused it; only that entry's Continue or
 *   clear resumes direct sends, so retrying the same prompt does not help.
 */
function runFailureData(result: TuiRunResult): Record<string, unknown> | undefined {
  if (isLocalSessionBusyResult(result)) {
    return { code: 'local_session_busy', retryable: true, reason: 'runtime-busy' };
  }
  if (result.status === 'failed' && result.outcome.error?.code === 'local_session_queue_paused') {
    return { code: 'local_session_queue_paused', retryable: false };
  }
  return undefined;
}

async function followQuestionnaireContinuations(options: {
  readonly runtime: TuiAcpRuntime;
  readonly sessionId: string;
  readonly initialTurnId: string;
  readonly signal: AbortSignal;
  readonly continuation: TuiAcpPromptContinuation;
  readonly onSessionEvent: (event: TuiStreamEvent) => void;
  readonly onSteerableTurnChange: (turnId: string | undefined) => void;
}): Promise<'end_turn' | 'cancelled'> {
  let turnId = options.initialTurnId;
  let requireQuestion = true;
  try {
    while (!options.signal.aborted) {
      const transition = await options.continuation.waitForTransition(turnId, options.signal, {
        requireQuestion,
      });
      requireQuestion = false;
      if (transition.kind === 'end') return 'end_turn';
      if (transition.kind === 'cancelled') return 'cancelled';
      if (transition.kind === 'failed') {
        throw acp.RequestError.internalError(
          undefined,
          transition.message
            ? `NCode Runtime continuation failed: ${transition.message}`
            : 'NCode Runtime continuation failed.',
        );
      }

      turnId = transition.turnId;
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
    return 'cancelled';
  } catch (error) {
    if (options.signal.aborted) return 'cancelled';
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

function currentAcpRegion(): MavisRegion {
  const raw = readTrimmedNcodeEnv(process.env, 'NCODE_REGION', 'MAVIS_REGION');
  if (raw === 'en' || raw === 'cn') return raw;
  return detectDefaultRegion(process.env);
}

/**
 * Takes `NCODE_PROVIDER_API_KEY` (and legacy `MCODE_PROVIDER_API_KEY`) out of the process
 * environment and returns its trimmed value, or `undefined` when missing or blank.
 *
 * The embedded Runtime runs model Bash commands as children of this process. Their environment
 * is cleaned by `BASH_SUBPROCESS_SCRUB` only in CI or with `NCODE_BASH_ENV_SANITIZE` /
 * `MAVIS_BASH_ENV_SANITIZE`; the interactive default is `off`, so a key left in `process.env`
 * would be readable from any Bash command (`env`, `node -e`). The key is used from memory afterwards.
 */
export function takeAcpAuthApiKeyFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const primary = env[ACP_API_KEY_ENV];
  const legacy = env[LEGACY_ACP_API_KEY_ENV];
  delete env[ACP_API_KEY_ENV];
  delete env[LEGACY_ACP_API_KEY_ENV];
  return primary?.trim() || legacy?.trim() || undefined;
}

export function takeAcpApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return takeAcpAuthApiKeyFromEnvironment(env);
}

function createAcpRuntimeSessionMaterializer(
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
  const pendingStrategy = hasStrategyEntries(pending.contextStrategy)
    ? pending.contextStrategy
    : undefined;
  const created = pending.written
    ? await runtime.getSession(sessionId)
    : await runtime.createSession({
        workspaceDir: pending.workspaceDir,
        sessionId,
        ...(pendingStrategy?.contextMode !== undefined
          ? { contextMode: pendingStrategy.contextMode }
          : {}),
        ...(pendingStrategy?.stages !== undefined ? { stages: pendingStrategy.stages } : {}),
        ...(pendingStrategy ? { contextStrategy: pendingStrategy } : {}),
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

function buildAuthMethods(profile: string | null): acp.AuthMethod[] {
  if (!profile) return [...AUTH_METHODS];
  return AUTH_METHODS.map((method) =>
    method.type === 'terminal'
      ? { ...method, args: [...method.args, '--profile', profile] }
      : method,
  );
}
