import type {
  ConversationTaskModelSelection,
  RuntimeConversation,
} from '@mavis/conversation-contract';
import type { MetricsClient } from '../common/metrics.js';
import type { LocalBashCompletion } from '../runtime/bash-completion-correlation.js';
import type { AgentReferenceResolver } from '../agent/port.js';
import type { SubagentTelemetryHost } from '../agent/subagent-telemetry.js';
import type { LocalBackgroundTaskService } from '../background-task/service.js';
import type { LocalRuntimeConfig } from '../config/types.js';
import type { LocalSessionRecord } from '../sessions/controller.js';
import type { LocalRuntimeApiHostOptions } from './host-helpers.js';
import type { LocalNativeTaskWaits } from './native-task-wait.js';

export interface LocalForkTaskSessionInput {
  readonly operationId: string;
  readonly parentSessionId: string;
  readonly parentTurnId: string;
  readonly toolCallId?: string;
  readonly title: string;
  readonly purpose?: string;
}

/** Product capabilities used by Task and background Bash adapters. */
export interface LocalTaskRunnerHost extends SubagentTelemetryHost {
  readonly agentResolver: AgentReferenceResolver;
  readonly runtimeConversation?: RuntimeConversation;
  /**
   * Native task-wait binding (verdict 09 §1.4), late-bound by the durable V2
   * runtime once its steering composition exists. Absent (jsonl mode,
   * embeddings): the foreground task tool keeps the legacy always-inline
   * contract and never releases on owner input.
   */
  readonly nativeTaskWaits?: LocalNativeTaskWaits;
  /**
   * Per-session permission-mode registry (spec §2.5): task child Sessions
   * inherit the parent's mode at creation. Late-bound by the V2 runtime;
   * absent hosts keep today's behavior (children follow the process mode).
   */
  readonly sessionPermissionModes?: {
    inherit(childSessionId: string, parentSessionId: string): void;
  };
  /** Per-session PTC override registry: task child Sessions inherit the parent's override. */
  readonly sessionPtcModes?: {
    inherit(childSessionId: string, parentSessionId: string): void;
  };
  /**
   * Warm-cache mid-tool-round fork entry point (`task` with `fork: true`),
   * late-bound by the V2 runtime once its conversation-mutation workflow exists.
   */
  readonly forkTaskSession?: (
    input: LocalForkTaskSessionInput,
  ) => Promise<{ readonly child: LocalSessionRecord; readonly historyRevision: string }>;
  readonly agentRoutes: {
    createSession(input: {
      agentName?: string;
      /** Trusted Plugin Agent of the Task; the Session is stored under the builtin owner. */
      pluginAgentDefinition?: import('@mavis/conversation-contract').ConversationPluginAgentDefinition;
      workspaceDir: string;
      sessionType?: 'root' | 'branch';
      sessionKind?: 'task';
      title?: string | null;
      parentSessionId?: string | null;
      visibility?: 'visible' | 'hidden';
      purpose?: string;
      runLocation?: LocalSessionRecord['runLocation'];
      appMode?: LocalSessionRecord['appMode'];
      isDefaultWorkspace?: LocalSessionRecord['isDefaultWorkspace'];
      effectiveModel?: LocalSessionRecord['effectiveModel'];
      effectiveModelVariant?: LocalSessionRecord['effectiveModelVariant'];
      taskModelSelection?: ConversationTaskModelSelection;
    }): Promise<LocalSessionRecord>;
    listLocalAgents(): Promise<Array<{ name: string; displayName: string }>>;
  };
  readonly backgroundTaskService: LocalBackgroundTaskService;
  readonly metricsClient?: MetricsClient;
  readonly matrixLogger?: LocalRuntimeApiHostOptions['matrixLogger'];
  readonly recordSessionBashCompletion?: (
    sessionId: string,
    completion: LocalBashCompletion,
  ) => void;
  configGetter(): LocalRuntimeConfig;
  nowMs(): number;
  resolveDefaultWorkspaceDir(): string;
}

export interface LocalTaskRunnerHostWithSessionLookup extends LocalTaskRunnerHost {
  getSessionById(sessionId: string): Promise<LocalSessionRecord | undefined>;
}

export function requireTaskConversation(host: LocalTaskRunnerHost): RuntimeConversation {
  if (!host.runtimeConversation) {
    throw new Error('Local task execution requires a local session conversation');
  }
  return host.runtimeConversation;
}
