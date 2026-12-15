import type { McodeContextMode } from '@mavis/protocol/local';
import type { TuiPermissionMode } from '../../application/permission-mode.js';
import type {
  TuiContextStructurerSnapshot,
  TuiContextUsageSnapshot,
  TuiTokenPlanQuota,
  TuiWorkspaceGitMetadata,
} from '../../runtime/port.js';
import type { TuiAgentStatus } from './status-protocol.js';
import type { TuiStatusLineItem } from './status-line-items.js';
import type { TuiSessionOwnership } from '../daemon-connection-surface.js';

export type { TuiSessionOwnership };

export type TuiRuntimeStatus = 'starting' | 'ready' | 'offline' | 'error';

export interface TuiShellState {
  version: string;
  /**
   * Configured status line items, in display order. When omitted the status
   * line falls back to the default item order. Naming `build-mode` opts into
   * the machine-readable status protocol.
   */
  statusLineItems?: readonly TuiStatusLineItem[];
  workspace: string;
  workspaceGit?: TuiWorkspaceGitMetadata;
  runtimeStatus: TuiRuntimeStatus;
  /**
   * W4 (§4.6): the daemon connection state in server mode (`auto`/`required`).
   * Rendered as an honest status-line line whenever it is not `ready` —
   * plain text, never a spinner pretending a turn is alive. Absent on the
   * default in-process path (`MCODE_SERVER_MODE=off`).
   */
  daemonConnection?: 'disconnected' | 'connecting' | 'ready' | 'reconnecting' | 'closed';
  /**
   * Multi-window session ownership in server mode (`auto`/`required`).
   * Absent in embedded mode (`MCODE_SERVER_MODE=off`) or before attachment.
   */
  sessionOwnership?: TuiSessionOwnership;
  agentStatus?: TuiAgentStatus;
  /** Base-36 sequence, incremented only when the machine-readable tuple changes. */
  agentSeq?: string;
  /** Raw ids are kept inside the TUI projection and hashed only while rendering `[V]`. */
  agentSessionId?: string;
  agentRunId?: string;
  agentRequestId?: string;
  /** Active delegated Sessions (queued/running/waiting) in the current root Session. */
  agentActiveCount?: number;
  /** All delegated Sessions currently projected for the current root Session. */
  agentTotalCount?: number;
  /** Delegated Sessions blocked on a user decision; a subset of `agentActiveCount`. */
  agentWaitingCount?: number;
  /** Root-session background Tasks (bash/workflow/custom) not yet settled into a durable root Turn. */
  agentBackgroundCount?: number;
  homeDir?: string;
  sessionTitle?: string;
  /** Visible only when the active Session carries the exact lightweight purpose marker. */
  lightweightMode?: boolean;
  /** Visible only when the active Session carries an exact non-standard context-mode purpose marker. */
  contextMode?: Exclude<McodeContextMode, 'standard'>;
  /** Active task-routing preset id when chosen via `--preset` or `/preset`. */
  activePreset?: string;
  sessionRole?: 'root' | 'subagent';
  sessionAgentName?: string;
  parentSessionTitle?: string;
  model?: string;
  thinking?: 'on' | 'off';
  /** Think effort level of the selected model; absent when it exposes none. */
  effort?: string;
  /** Advisor model as `provider/model` while the advisor is on; absent when it is off. */
  advisor?: string;
  accountStatus?: string;
  sessionCount?: number;
  /** Aggregate cache-read share of prompt tokens for the active Session. */
  sessionCacheReadRatio?: number;
  busy?: boolean;
  permissionMode?: TuiPermissionMode;
  permissionModeUpdating?: boolean;
  planMode?: 'default' | 'plan';
  planModeTransition?: 'next-message' | 'submitting';
  tokenPlanQuotaState?: 'available' | 'not-subscribed' | 'unavailable';
  tokenPlanQuota?: TuiTokenPlanQuota;
  /** Latest known context usage for the active Session. */
  contextUsage?: TuiShellContextUsage;
  /** True only when Thinker / structured-context mode is explicitly enabled. */
  thinkerEnabled?: boolean;
  /** Latest known companion (2nd session) context structurer snapshot. */
  contextStructurer?: TuiContextStructurerSnapshot;
  /** Live companion (2nd session) activity phase when Thinker is currently taking a turn. */
  contextStructurerActivity?: 'planning' | 'updating' | 'structuring' | 'idle';
  /** Saved/selected Thinker model override (`provider/model`), or undefined to reuse Worker model. */
  thinkerModel?: string;
  /** Saved/selected Thinker effort level (defaults to `xhigh`). */
  thinkerEffort?: string;
  /** Current Session window, or the welcome model selection; used when usage omits one. */
  contextWindowTokens?: number;
  /**
   * Latest successful output of the configured custom status command (first
   * stdout line). Absent until a run succeeds; an empty string means the last
   * run deliberately blanked the item.
   */
  customStatusText?: string;
}

/** Minimal context usage projection the status line needs. */
export interface TuiShellContextUsage {
  readonly usedTokens: number;
  readonly contextWindowTokens?: number;
  readonly components?: TuiContextUsageSnapshot['components'];
}
