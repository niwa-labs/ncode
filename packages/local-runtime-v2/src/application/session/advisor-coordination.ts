import { ADVISOR_DEFAULT_COOLDOWN_STEPS } from '@mavis/shared/advisor-call';

export const DEFAULT_ADVISOR_COOLDOWN_STEPS = ADVISOR_DEFAULT_COOLDOWN_STEPS;
export const DEFAULT_ADVISOR_MAX_CALLS = 4;
export const COMMIT_HORIZON_LADDER_MULTIPLIER = 1.6;

export type AdvisorConsultationSource =
  | 'worker_tool'
  | 'proactive_review'
  | 'commit_gate'
  | 'belief_ledger'
  | 'commit_horizon'
  | 'structural_stall';

export interface PendingStructuralStall {
  readonly kind: 'repeat_notice' | 'repeat_blocked' | 'denied_repeat' | 'batch_repeat' | 'oscillation';
  readonly toolName?: string;
  readonly stepCount: number;
  readonly repeatHits: number;
  readonly steps: readonly number[];
  readonly decisionKey: string;
  readonly notice: string;
}

export interface AdvisorAcquireOptions {
  readonly cooldownSteps?: number;
  readonly currentEvidenceOrdinal?: number;
  readonly decisionKey?: string;
  readonly maxCalls?: number;
  readonly skipCoverageDedupe?: boolean;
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
      readonly reason: 'in_flight' | 'cooldown' | 'coverage_duplicate' | 'budget_exhausted';
      readonly stepsSinceLast?: number;
      readonly lastSource?: AdvisorConsultationSource;
      readonly lastEvidenceOrdinal?: number;
      readonly lastDecisionKey?: string;
      readonly cachedAdvice?: string;
      readonly lastVerdict?: string;
      readonly totalCalls?: number;
      readonly maxCalls?: number;
    };

interface SessionAdvisorCoordinationState {
  stepCount: number;
  repoMutationCount: number;
  totalCountedConsultations: number;
  inFlight: boolean;
  inFlightSource?: AdvisorConsultationSource;
  lastConsultationStep?: number;
  lastConsultationSource?: AdvisorConsultationSource;
  lastEvidenceOrdinal?: number;
  lastDecisionKey?: string;
  lastAdviceText?: string;
  lastVerdict?: string;
  readonly firedHorizonRungs: Set<number>;
  maxFiredHorizonRung: number;
  pendingStructuralStall?: PendingStructuralStall;
}

/**
 * Shared per-session anti-duplicate guard coordinating Worker `advisor()` tool calls,
 * synchronous pre-mutation commit gates, and belief-ledger escalations across
 * `guarded` and `adaptive` advisor modes.
 *
 * Guarantees at most one in-flight consultation per session, suppresses coverage duplicates
 * across sources on the same primary `E<n>` evidence frontier, and enforces step cooldown
 * only when explicitly configured (`cooldownSteps > 0`).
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

  /** Records one non-scratch repository mutation tool call in this session. */
  recordRepoMutation(sessionId: string): number {
    const state = this.ensureSession(sessionId);
    state.repoMutationCount += 1;
    return state.repoMutationCount;
  }

  getRepoMutationCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.repoMutationCount ?? 0;
  }

  getTotalConsultations(sessionId: string): number {
    return this.sessions.get(sessionId)?.totalCountedConsultations ?? 0;
  }

  /**
   * Computes the Commit-Horizon ladder rungs (`horizon`, `round(horizon * 1.6)`, ...)
   * and returns the next unfired rung due when `repoMutationCount === 0` and `step >= rung`.
   */
  nextDueHorizonRung(
    sessionId: string,
    horizonSteps: number,
    currentStepOverride?: number,
  ): number | undefined {
    if (!Number.isFinite(horizonSteps) || horizonSteps < 1) return undefined;
    const state = this.ensureSession(sessionId);
    if (state.repoMutationCount > 0) return undefined;
    const currentStep = currentStepOverride ?? state.stepCount;
    const base = Math.max(1, Math.floor(horizonSteps));
    let rung = base;
    for (let i = 0; i < 12; i += 1) {
      if (rung > currentStep) return undefined;
      if (rung > state.maxFiredHorizonRung && !state.firedHorizonRungs.has(rung)) {
        return rung;
      }
      rung = Math.max(rung + 1, Math.round(rung * COMMIT_HORIZON_LADDER_MULTIPLIER));
    }
    return undefined;
  }

  markHorizonRungFired(sessionId: string, rung: number): void {
    const state = this.ensureSession(sessionId);
    state.firedHorizonRungs.add(rung);
    if (rung > state.maxFiredHorizonRung) {
      state.maxFiredHorizonRung = rung;
    }
  }

  recordStructuralStall(sessionId: string, stall: PendingStructuralStall): void {
    const state = this.ensureSession(sessionId);
    state.pendingStructuralStall = stall;
  }

  peekStructuralStall(sessionId: string): PendingStructuralStall | undefined {
    return this.sessions.get(sessionId)?.pendingStructuralStall;
  }

  consumeStructuralStall(sessionId: string): PendingStructuralStall | undefined {
    const state = this.sessions.get(sessionId);
    if (!state || !state.pendingStructuralStall) return undefined;
    const stall = state.pendingStructuralStall;
    state.pendingStructuralStall = undefined;
    return stall;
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
   *    AND (`!decisionKey || !lastDecisionKey || decisionKey === lastDecisionKey`).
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

    if (
      options.maxCalls !== undefined &&
      Number.isFinite(options.maxCalls) &&
      options.maxCalls >= 1 &&
      state.totalCountedConsultations >= Math.floor(options.maxCalls)
    ) {
      return {
        allowed: false,
        reason: 'budget_exhausted',
        totalCalls: state.totalCountedConsultations,
        maxCalls: Math.floor(options.maxCalls),
        ...(state.lastConsultationSource ? { lastSource: state.lastConsultationSource } : {}),
      };
    }

    const { currentEvidenceOrdinal, decisionKey, skipCoverageDedupe } = options;
    if (
      !skipCoverageDedupe &&
      state.lastEvidenceOrdinal !== undefined &&
      currentEvidenceOrdinal !== undefined &&
      currentEvidenceOrdinal <= state.lastEvidenceOrdinal &&
      (!decisionKey || !state.lastDecisionKey || decisionKey === state.lastDecisionKey)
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
      state.totalCountedConsultations += 1;
      state.lastConsultationStep = state.stepCount;
      state.lastConsultationSource = source;
      if (facts?.evidenceOrdinal !== undefined) {
        state.lastEvidenceOrdinal = facts.evidenceOrdinal;
      }
      state.lastDecisionKey = facts?.decisionKey;
      state.lastAdviceText = facts?.adviceText;
      state.lastVerdict = facts?.verdict;
    }
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private ensureSession(sessionId: string): SessionAdvisorCoordinationState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        stepCount: 0,
        repoMutationCount: 0,
        totalCountedConsultations: 0,
        inFlight: false,
        firedHorizonRungs: new Set(),
        maxFiredHorizonRung: 0,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }
}
