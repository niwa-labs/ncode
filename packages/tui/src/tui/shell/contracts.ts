import type { McodeContextMode } from '@mavis/protocol/local';
import type { TuiPermissionMode } from '../../application/permission-mode.js';
import type {
  TuiCompactionBufferState,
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
  /** Visible only when the active Session carries an exact non-full prompt-tier purpose marker. */
  contextMode?: Exclude<McodeContextMode, 'full'>;
  /** Active task mode id when chosen via `--mode` or `/mode`. */
  activeMode?: string;
  /** Effective Programmatic Tool Calling (`run_code`) state for the current session/process. */
  ptcEnabled?: boolean;
  sessionRole?: 'root' | 'subagent';
  sessionAgentName?: string;
  parentSessionTitle?: string;
  model?: string;
  thinking?: 'on' | 'off';
  /** Think effort level of the selected model; absent when it exposes none. */
  effort?: string;
  /** Advisor model as `provider/model` while the advisor is on; absent when it is off. */
  advisor?: string;
  /** Think effort level of the active advisor (`low`, `high`, `xhigh`, `max`); absent when advisor is off or uses default. */
  advisorEffort?: string;
  /** Active advisor consultation mode when advisor is enabled (`tool`, `verify`, `proactive`, `guarded`, `adaptive`). */
  advisorMode?: import('@mavis/protocol/local').AdvisorSessionMode;
  /** Review cadence in steps when advisor runs in `proactive` (`Regular reviews`) mode. */
  advisorReviewEverySteps?: number;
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
  /** Live background compaction buffer state (`preparing` / `ready` with step count). */
  compactionBuffer?: TuiCompactionBufferState;
  /** Whether automatic compaction is enabled (`false` disables both background and swap thresholds). */
  autoCompactionEnabled?: boolean;
  /** Session-level proactive background compaction toggle (`false` hides the bg threshold zone). */
  proactiveCompaction?: boolean;
  /** Custom background compaction threshold override in integer percent (40..94). */
  compactionBackgroundPercent?: number;
  /** Custom blocking/auto-swap compaction threshold override in integer percent (50..96). */
  compactionBlockingPercent?: number;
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
