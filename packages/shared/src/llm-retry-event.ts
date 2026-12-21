import type { LLMMetricErrorKind } from './llm-error-classifier.js';

export const SESSION_LLM_RETRY_EVENT_TYPE = 'session.llm_retry' as const;

export type SessionLLMRetryScope = 'agent' | 'compaction' | 'title' | 'archive-title' | 'advisor';
export type SessionLLMRetryStatus = 'waiting' | 'recovered' | 'exhausted' | 'cancelled';
/** What a `waiting` retry waits for beyond its backoff; absent for an ordinary backoff. */
export type SessionLLMRetryWaitingFor = 'network';
/** Retry trigger reasons plus the bounded final-attempt reason on terminal events. */
export type SessionLLMRetryReason = LLMMetricErrorKind;

export interface SessionLLMRetryEventPayload {
  schemaVersion: 1;
  sessionId: string;
  turnId: string;
  callId: string;
  scope: SessionLLMRetryScope;
  status: SessionLLMRetryStatus;
  retryAttempt: number;
  maxRetries: number;
  requestAttempt: number;
  delayMs?: number;
  nextRetryAtMs?: number;
  /**
   * `network`: the device is offline. The retry does not count against
   * `maxRetries` and resumes once the network is back.
   */
  waitingFor?: SessionLLMRetryWaitingFor;
  error?: {
    reason: SessionLLMRetryReason;
    code?: number;
    message: string;
    /**
     * The user-configured custom provider (`custom_provider:<id>`) the call
     * went to. Absent for MiniMax routes, so clients only blame a third-party
     * provider when the Runtime says so.
     */
    providerId?: string;
  };
}

/** Informational product text; these notices are never conversation input. */
export function subscriptionWaitText(event: Pick<SessionLLMRetryEventPayload, 'status' | 'nextRetryAtMs'>): string {
  if (event.status === 'recovered') return 'Subscription access restored. Resuming the current turn.';
  if (event.status === 'cancelled') return 'Subscription wait cancelled.';
  if (event.status === 'exhausted') return event.nextRetryAtMs !== undefined
    ? `Subscription usage limit reached. Resets at ${new Date(event.nextRetryAtMs).toLocaleString()}.`
    : 'Subscription wait ended.';
  const next = event.nextRetryAtMs !== undefined ? ` Next automatic attempt: ${new Date(event.nextRetryAtMs).toLocaleString()}.` : '';
  return `Subscription usage limit reached. Waiting to resume the current turn automatically.${next} Stop to cancel.`;
}
