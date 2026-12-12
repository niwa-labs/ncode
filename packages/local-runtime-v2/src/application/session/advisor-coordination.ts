import { ADVISOR_DEFAULT_COOLDOWN_STEPS } from '@mavis/shared/advisor-call';

export const DEFAULT_ADVISOR_COOLDOWN_STEPS = ADVISOR_DEFAULT_COOLDOWN_STEPS;

export type AdvisorConsultationSource = 'worker_tool' | 'thinker_promotion' | 'proactive_review';

export type AdvisorAcquireResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: 'in_flight' | 'cooldown';
      readonly stepsSinceLast?: number;
      readonly lastSource?: AdvisorConsultationSource;
    };

interface SessionAdvisorCoordinationState {
  stepCount: number;
  inFlight: boolean;
  inFlightSource?: AdvisorConsultationSource;
  lastConsultationStep?: number;
  lastConsultationSource?: AdvisorConsultationSource;
}

/**
 * Shared per-session anti-duplicate guard coordinating Worker `advisor()` tool calls
 * and Thinker `promote_level` / runtime advisor escalations in `dual` and `thinker_gated` modes.
 *
 * Guarantees at most one in-flight consultation per session and enforces a step cooldown
 * across both consultation paths so Worker and Thinker never fire back-to-back duplicate M4 calls.
 */
export class AdvisorCoordinationGuard {
  private readonly sessions = new Map<string, SessionAdvisorCoordinationState>();

  /** Records one completed Worker tool-result step and returns the updated step count. */
  recordWorkerStep(sessionId: string): number {
    const state = this.ensureSession(sessionId);
    state.stepCount += 1;
    return state.stepCount;
  }

  getStepCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.stepCount ?? 0;
  }

  /**
   * Attempts to acquire exclusive permission to run an advisor consultation for `sessionId`.
   * Rejects when another consultation is already `in_flight` or when fewer than `cooldownSteps`
   * Worker steps have elapsed since the previous counted consultation.
   */
  tryAcquire(
    sessionId: string,
    source: AdvisorConsultationSource,
    cooldownSteps: number,
  ): AdvisorAcquireResult {
    const state = this.ensureSession(sessionId);
    if (state.inFlight) {
      return {
        allowed: false,
        reason: 'in_flight',
        ...(state.inFlightSource ? { lastSource: state.inFlightSource } : {}),
      };
    }
    const effectiveCooldown = Number.isFinite(cooldownSteps) ? Math.max(0, cooldownSteps) : 0;
    if (effectiveCooldown > 0 && state.lastConsultationStep !== undefined) {
      const stepsSinceLast = Math.max(0, state.stepCount - state.lastConsultationStep);
      if (stepsSinceLast < effectiveCooldown) {
        return {
          allowed: false,
          reason: 'cooldown',
          stepsSinceLast,
          ...(state.lastConsultationSource ? { lastSource: state.lastConsultationSource } : {}),
        };
      }
    }
    state.inFlight = true;
    state.inFlightSource = source;
    return { allowed: true };
  }

  /**
   * Releases the in-flight lock for `sessionId` and, when `counted` is true, updates the
   * cooldown anchor (`lastConsultationStep` and `lastConsultationSource`).
   */
  complete(sessionId: string, source: AdvisorConsultationSource, counted: boolean): void {
    const state = this.ensureSession(sessionId);
    state.inFlight = false;
    state.inFlightSource = undefined;
    if (counted) {
      state.lastConsultationStep = state.stepCount;
      state.lastConsultationSource = source;
    }
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private ensureSession(sessionId: string): SessionAdvisorCoordinationState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { stepCount: 0, inFlight: false };
      this.sessions.set(sessionId, state);
    }
    return state;
  }
}
