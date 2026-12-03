import type { SessionRepository } from '../repo/contract.js';
import type {
  SessionProcessRestartRecovery,
  SessionProcessRestartRecoveryResult,
} from './recovery-contract.js';

export const SESSION_INTERRUPTION_MESSAGE =
  'This session was interrupted because the previous local runtime stopped.';
const SESSION_CRASH_RECOVERY_SOURCE = 'crash-recovery';

const DEFAULT_RECOVERY_BATCH_SIZE = 1000;

export interface SessionRecoveryServiceOptions {
  readonly sessions: Pick<SessionRepository, 'listStalePiSessions' | 'update'>;
  readonly batchSize?: number;
}

/**
 * One startup-only Session recovery policy.
 *
 * Runtime reads and later Turn admission never mutate stale state. The owner
 * invokes this before HTTP starts, while the new process has admitted no work.
 */
export class SessionRecoveryService implements SessionProcessRestartRecovery {
  private readonly batchSize: number;

  constructor(private readonly options: SessionRecoveryServiceOptions) {
    this.batchSize = normalizeBatchSize(options.batchSize);
  }

  async recoverPreviousProcess(input: {
    readonly processStartedAtMs: number;
    readonly protectedSessionIds?: readonly string[];
  }): Promise<SessionProcessRestartRecoveryResult> {
    if (!Number.isFinite(input.processStartedAtMs)) {
      throw new TypeError('processStartedAtMs must be finite');
    }
    const interruptedSessionIds: string[] = [];
    let candidates;
    do {
      candidates = await this.options.sessions.listStalePiSessions({
        updatedBeforeMs: input.processStartedAtMs,
        ...(input.protectedSessionIds?.length
          ? { excludedSessionIds: input.protectedSessionIds }
          : {}),
        limit: this.batchSize,
      });
      for (const candidate of candidates) {
        if (await this.markSessionInterrupted(candidate.sessionId)) {
          interruptedSessionIds.push(candidate.sessionId);
        }
      }
    } while (candidates.length === this.batchSize);
    return { interruptedSessionIds };
  }

  private async markSessionInterrupted(sessionId: string): Promise<boolean> {
    const updated = await this.options.sessions.update(sessionId, {
      status: 'interrupted',
      errorMessage: SESSION_INTERRUPTION_MESSAGE,
      errorCode: undefined,
      errorSource: SESSION_CRASH_RECOVERY_SOURCE,
      errorDetail: undefined,
      errorProviderId: undefined,
    });
    return updated?.status === 'interrupted';
  }
}

function normalizeBatchSize(value: number | undefined): number {
  if (value === undefined) return DEFAULT_RECOVERY_BATCH_SIZE;
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError('Session recovery batchSize must be positive');
  }
  return Math.min(Math.floor(value), DEFAULT_RECOVERY_BATCH_SIZE);
}
