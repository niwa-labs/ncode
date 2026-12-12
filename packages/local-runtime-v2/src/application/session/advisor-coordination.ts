import { ADVISOR_DEFAULT_COOLDOWN_STEPS } from '@mavis/shared/advisor-call';

export const DEFAULT_ADVISOR_COOLDOWN_STEPS = ADVISOR_DEFAULT_COOLDOWN_STEPS;

export type AdvisorConsultationSource =
  | 'worker_tool'
  | 'thinker_promotion'
  | 'proactive_review'
  | 'triage_escalation'
  | 'commit_gate'
  | 'belief_ledger';

export interface AdvisorAcquireOptions {
  readonly cooldownSteps?: number;
  readonly currentEvidenceOrdinal?: number;
  readonly decisionKey?: string;
}

export interface AdvisorCompletionFacts {
  readonly evidenceOrdinal?: number;
  readonly decisionKey?: string;
  readonly adviceText?: string;
  readonly verdict?: string;
}

export interface AdvisorLastConsultationFacts {
  readonly lastSource?: AdvisorConsultationSource;
  readonly lastEvidenceOrdinal?: number;
  readonly lastDecisionKey?: string;
  readonly lastAdviceText?: string;
  readonly lastVerdict?: string;
}

export type AdvisorAcquireResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: 'in_flight' | 'cooldown' | 'coverage_duplicate';
      readonly stepsSinceLast?: number;
      readonly lastSource?: AdvisorConsultationSource;
      readonly lastEvidenceOrdinal?: number;
      readonly lastDecisionKey?: string;
      readonly cachedAdvice?: string;
      readonly lastVerdict?: string;
    };

interface SessionAdvisorCoordinationState {
  stepCount: number;
  inFlight: boolean;
  inFlightSource?: AdvisorConsultationSource;
  lastConsultationStep?: number;
  lastConsultationSource?: AdvisorConsultationSource;
  lastEvidenceOrdinal?: number;
  lastDecisionKey?: string;
  lastAdviceText?: string;
  lastVerdict?: string;
}

/**
 * Shared per-session anti-duplicate guard coordinating Worker `advisor()` tool calls,
 * pull-through triage escalations, synchronous pre-mutation commit gates, belief-ledger
 * escalations, and legacy Thinker promotions.
 *
 * Guarantees at most one in-flight consultation per session, suppresses coverage duplicates
 * when no new primary `E<n>` evidence has arrived for the same decision frontier, and
 * enforces step cooldown only when explicitly configured (`cooldownSteps > 0`).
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

  getLastConsultationFacts(sessionId: string): AdvisorLastConsultationFacts | undefined {
    const state = this.sessions.get(sessionId);
    if (!state) return undefined;
    return {
      ...(state.lastConsultationSource !== undefined
        ? { lastSource: state.lastConsultationSource }
        : {}),
      ...(state.lastEvidenceOrdinal !== undefined
        ? { lastEvidenceOrdinal: state.lastEvidenceOrdinal }
        : {}),
      ...(state.lastDecisionKey !== undefined ? { lastDecisionKey: state.lastDecisionKey } : {}),
      ...(state.lastAdviceText !== undefined ? { lastAdviceText: state.lastAdviceText } : {}),
      ...(state.lastVerdict !== undefined ? { lastVerdict: state.lastVerdict } : {}),
    };
  }

  /**
   * Attempts to acquire exclusive permission to run an advisor consultation for `sessionId`.
   * Rejects when:
   * 1. Another consultation is already `in_flight`.
   * 2. Coverage-based semantic dedupe matches: `currentEvidenceOrdinal <= lastEvidenceOrdinal`
   *    AND (`!decisionKey || decisionKey === lastDecisionKey`).
   * 3. Explicit `cooldownSteps > 0` has not elapsed since the previous counted consultation.
   */
  tryAcquire(
    sessionId: string,
    source: AdvisorConsultationSource,
    cooldownStepsOrOptions: number | AdvisorAcquireOptions = 0,
  ): AdvisorAcquireResult {
    const options: AdvisorAcquireOptions =
      typeof cooldownStepsOrOptions === 'number'
        ? { cooldownSteps: cooldownStepsOrOptions }
        : cooldownStepsOrOptions;
    const state = this.ensureSession(sessionId);
    if (state.inFlight) {
      return {
        allowed: false,
        reason: 'in_flight',
        ...(state.inFlightSource ? { lastSource: state.inFlightSource } : {}),
      };
    }

    const { currentEvidenceOrdinal, decisionKey } = options;
    if (
      state.lastEvidenceOrdinal !== undefined &&
      currentEvidenceOrdinal !== undefined &&
      currentEvidenceOrdinal <= state.lastEvidenceOrdinal &&
      (!decisionKey || decisionKey === state.lastDecisionKey)
    ) {
      return {
        allowed: false,
        reason: 'coverage_duplicate',
        ...(state.lastConsultationSource ? { lastSource: state.lastConsultationSource } : {}),
        lastEvidenceOrdinal: state.lastEvidenceOrdinal,
        ...(state.lastDecisionKey !== undefined ? { lastDecisionKey: state.lastDecisionKey } : {}),
        ...(state.lastAdviceText !== undefined ? { cachedAdvice: state.lastAdviceText } : {}),
        ...(state.lastVerdict !== undefined ? { lastVerdict: state.lastVerdict } : {}),
      };
    }

    const rawCooldown = options.cooldownSteps ?? 0;
    const effectiveCooldown = Number.isFinite(rawCooldown) ? Math.max(0, rawCooldown) : 0;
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
   * cooldown & coverage dedupe anchors (`lastConsultationStep`, `lastEvidenceOrdinal`,
   * `lastDecisionKey`, `lastAdviceText`, `lastVerdict`).
   */
  complete(
    sessionId: string,
    source: AdvisorConsultationSource,
    counted: boolean,
    facts?: AdvisorCompletionFacts,
  ): void {
    const state = this.ensureSession(sessionId);
    state.inFlight = false;
    state.inFlightSource = undefined;
    if (counted) {
      state.lastConsultationStep = state.stepCount;
      state.lastConsultationSource = source;
      if (facts?.evidenceOrdinal !== undefined) {
        state.lastEvidenceOrdinal = facts.evidenceOrdinal;
      }
      if (facts?.decisionKey !== undefined) {
        state.lastDecisionKey = facts.decisionKey;
      }
      if (facts?.adviceText !== undefined) {
        state.lastAdviceText = facts.adviceText;
      }
      if (facts?.verdict !== undefined) {
        state.lastVerdict = facts.verdict;
      }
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
