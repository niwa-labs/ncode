/**
 * Fast closed-loop adaptive tool-output admission controller.
 *
 * Design invariants:
 *   1. Zero context-fill degradation: per-family thresholds `T_c` NEVER shrink as turn count
 *      or prompt tokens grow. Floor is strictly `B_c` (`T_c >= B_c` always).
 *   2. Per-family isolation: bumping `T_read_file` never inflates `T_bash_shell` or `T_search_grep_glob`.
 *   3. 100% append-only KV-cache safe: decisions execute once at `after_tool_call`, and
 *      `expand_evidence` feedback only affects future tool calls.
 *   4. Fast-up / slow-down closed loop: reacts on a single immediate sequential-slice regret
 *      expansion, ignores surgical `query` drill-downs and out-of-band huge outputs, and
 *      decays conservatively after 4 consecutive matured clean wins.
 *   5. Pure geometric structural blob fast-path: minified single-line JSON/HTML/log blobs are
 *      caught independently of normal line-oriented threshold bumps (capped at 16 KiB).
 */
import {
  classifyToolOutput,
  measureToolOutput,
  type LimitHint,
  type ToolFamily,
  type ToolOutputClassification,
  type ToolOutputGeometry,
} from './command-classifier.js';

export type AdaptiveToolFamily = Exclude<ToolFamily, 'exempt'>;

export type SessionKind = 'main' | 'subagent';

export interface FamilyBudget {
  readonly baseBytes: number;
  readonly ceilingBytes: number;
}

export const ADAPTIVE_THRESHOLD_MIN_FLOOR_BYTES = 4_096;
export const STRUCTURAL_BLOB_BASE_BYTES = 8_192;
export const STRUCTURAL_BLOB_CAP_BYTES = 16_384;
export const STRUCTURAL_BLOB_MAX_LINE_BYTES = 4_096;
export const STRUCTURAL_BLOB_AVG_LINE_BYTES = 1_024;
export const STRUCTURAL_BLOB_AVG_MAX_LINE_BYTES = 2_048;

export const STUB_MATURATION_AGE_STEPS = 5;
export const DECAY_CONSECUTIVE_WINS = 4;
export const DECAY_RETENTION_RATIO = 0.75;

export const LIMIT_HINT_MULTIPLIERS: Readonly<Record<LimitHint, number>> = {
  tight: 0.75,
  normal: 1.0,
  generous: 1.5,
};

interface FamilyBudgetSpec {
  readonly mainBaseBytes: number;
  readonly subagentBaseBytes: number;
  readonly ceilingBytes: number;
}

export const FAMILY_BUDGET_SPECS: Readonly<Record<AdaptiveToolFamily, FamilyBudgetSpec>> = {
  read_file: {
    mainBaseBytes: 24_576,
    subagentBaseBytes: 24_576,
    ceilingBytes: 49_152,
  },
  task_subagent: {
    mainBaseBytes: 24_576,
    subagentBaseBytes: 16_384,
    ceilingBytes: 49_152,
  },
  bash_shell: {
    mainBaseBytes: 12_288,
    subagentBaseBytes: 8_192,
    ceilingBytes: 32_768,
  },
  mcp_web: {
    mainBaseBytes: 12_288,
    subagentBaseBytes: 8_192,
    ceilingBytes: 24_576,
  },
  search_grep_glob: {
    mainBaseBytes: 8_192,
    subagentBaseBytes: 8_192,
    ceilingBytes: 24_576,
  },
  other: {
    mainBaseBytes: 12_288,
    subagentBaseBytes: 12_288,
    ceilingBytes: 32_768,
  },
};

export function getFamilyBudget(
  family: AdaptiveToolFamily,
  sessionKind: SessionKind = 'main',
): FamilyBudget {
  const spec = FAMILY_BUDGET_SPECS[family];
  return {
    baseBytes: sessionKind === 'subagent' ? spec.subagentBaseBytes : spec.mainBaseBytes,
    ceilingBytes: spec.ceilingBytes,
  };
}

/**
 * Applies the 3-level `limitHint` multiplier (`0.75 | 1.0 | 1.5`) to a family's
 * current threshold `T_c`, clamped cleanly to `[4 KiB, ceilingBytes]`.
 */
export function computeEffectiveThreshold(
  thresholdBytes: number,
  ceilingBytes: number,
  limitHint: LimitHint,
): number {
  const scaled = Math.floor(thresholdBytes * LIMIT_HINT_MULTIPLIERS[limitHint]);
  return Math.min(ceilingBytes, Math.max(ADAPTIVE_THRESHOLD_MIN_FLOOR_BYTES, scaled));
}

/**
 * Pure geometric structural-blob fast-path threshold:
 * `min(16 KiB, floor(8 KiB * sqrt(T_c / B_c)))`.
 */
export function computeBlobThresholdBytes(thresholdBytes: number, baseBytes: number): number {
  const ratio = Math.max(1, thresholdBytes) / Math.max(1, baseBytes);
  return Math.min(
    STRUCTURAL_BLOB_CAP_BYTES,
    Math.floor(STRUCTURAL_BLOB_BASE_BYTES * Math.sqrt(ratio)),
  );
}

/**
 * Pure geometric structural-blob predicate:
 * `bytes >= blobThreshold && (maxLineBytes >= 4096 || (avgLineBytes >= 1024 && maxLineBytes >= 2048))`.
 */
export function isStructuralBlob(
  geometry: ToolOutputGeometry,
  thresholdBytes: number,
  baseBytes: number,
): boolean {
  const blobThreshold = computeBlobThresholdBytes(thresholdBytes, baseBytes);
  return (
    geometry.bytes >= blobThreshold &&
    (geometry.maxLineBytes >= STRUCTURAL_BLOB_MAX_LINE_BYTES ||
      (geometry.avgLineBytes >= STRUCTURAL_BLOB_AVG_LINE_BYTES &&
        geometry.maxLineBytes >= STRUCTURAL_BLOB_AVG_MAX_LINE_BYTES))
  );
}

export type AdmissionDecisionReason =
  | 'exempt'
  | 'below_threshold'
  | 'size'
  | 'blob_fastpath'
  | 'manual_override';

export interface AdmissionDecisionInput {
  readonly sessionId: string;
  readonly toolName: string;
  readonly toolArgs?: unknown;
  readonly isError?: boolean;
  /** Full text of the tool result (optional if `geometry` is already computed). */
  readonly text?: string;
  readonly geometry?: ToolOutputGeometry;
  readonly sessionKind?: SessionKind;
  /** Explicit CLI/env `--tool-output-min-bytes` override when set by the user. */
  readonly manualMinBytes?: number;
}

export interface ThresholdDecayEvent {
  readonly family: AdaptiveToolFamily;
  readonly fromBytes: number;
  readonly toBytes: number;
}

export interface AdmissionDecision {
  readonly admitStub: boolean;
  readonly reason: AdmissionDecisionReason;
  readonly classification: ToolOutputClassification;
  readonly geometry: ToolOutputGeometry;
  readonly sessionKind: SessionKind;
  readonly step: number;
  readonly baseThresholdBytes: number;
  readonly familyThresholdBytes: number;
  readonly effectiveThresholdBytes: number;
  readonly blobThresholdBytes: number;
  readonly ceilingBytes: number;
  readonly decays: readonly ThresholdDecayEvent[];
}

export interface RecordStubAdmittedInput {
  readonly handle: string;
  readonly decision: AdmissionDecision;
  readonly admittedBytes: number;
}

export interface ExpandEvidenceObservation {
  readonly handle: string;
  readonly mode: 'slice' | 'query' | 'error';
  readonly returnedBytes: number;
  readonly offset?: number;
  readonly limit?: number;
  readonly query?: string;
}

export type FrictionLevel = 0 | 1 | 2;

export interface ExpandFeedbackResult {
  readonly handle: string;
  readonly family: AdaptiveToolFamily;
  readonly frictionLevel: FrictionLevel;
  readonly applied: boolean;
  readonly deltaSteps: number;
  readonly coverage: number;
  readonly thresholdBefore: number;
  readonly thresholdAfter: number;
}

export interface SessionControllerSnapshot {
  readonly sessionKind: SessionKind;
  readonly step: number;
  readonly thresholds: Readonly<Record<AdaptiveToolFamily, number>>;
  readonly unexpandedStreaks: Readonly<Record<AdaptiveToolFamily, number>>;
  readonly trackedStubs: number;
}

interface FamilyState {
  thresholdBytes: number;
  unexpandedStreak: number;
}

interface StubTrace {
  readonly handle: string;
  readonly family: AdaptiveToolFamily;
  readonly origBytes: number;
  readonly admittedBytes: number;
  readonly totalLines: number;
  readonly createdStep: number;
  readonly thresholdAtCreation: number;
  readonly wasBlobFastPath: boolean;
  sliceCalls: number;
  queryCalls: number;
  cumExpandedBytes: number;
  maxFrictionApplied: FrictionLevel;
  matured: boolean;
}

interface SessionControllerState {
  readonly sessionKind: SessionKind;
  step: number;
  readonly families: Map<AdaptiveToolFamily, FamilyState>;
  readonly stubs: Map<string, StubTrace>;
}

const ALL_ADAPTIVE_FAMILIES: readonly AdaptiveToolFamily[] = [
  'read_file',
  'task_subagent',
  'bash_shell',
  'mcp_web',
  'search_grep_glob',
  'other',
];

function normalizeHandle(handle: string): string {
  return handle.trim().toUpperCase();
}

/**
 * Pure in-memory per-session controller tracking adaptive family thresholds `T_c`
 * and `expand_evidence` closed-loop feedback.
 */
export class ToolAdmissionController {
  private readonly sessions = new Map<string, SessionControllerState>();

  private ensureSession(
    sessionId: string,
    sessionKind: SessionKind = 'main',
  ): SessionControllerState {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const created: SessionControllerState = {
      sessionKind,
      step: 0,
      families: new Map(),
      stubs: new Map(),
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  private ensureFamily(
    state: SessionControllerState,
    family: AdaptiveToolFamily,
  ): { familyState: FamilyState; budget: FamilyBudget } {
    const budget = getFamilyBudget(family, state.sessionKind);
    let familyState = state.families.get(family);
    if (!familyState) {
      familyState = {
        thresholdBytes: budget.baseBytes,
        unexpandedStreak: 0,
      };
      state.families.set(family, familyState);
    }
    return { familyState, budget };
  }

  private maturePendingStubs(state: SessionControllerState): ThresholdDecayEvent[] {
    const decays: ThresholdDecayEvent[] = [];
    for (const stub of state.stubs.values()) {
      if (stub.matured) continue;
      if (state.step - stub.createdStep < STUB_MATURATION_AGE_STEPS) continue;
      stub.matured = true;
      if (stub.maxFrictionApplied !== 0) continue;

      const { familyState, budget } = this.ensureFamily(state, stub.family);
      if (familyState.thresholdBytes <= budget.baseBytes) {
        familyState.unexpandedStreak = 0;
        continue;
      }
      familyState.unexpandedStreak += 1;
      if (familyState.unexpandedStreak >= DECAY_CONSECUTIVE_WINS) {
        const fromBytes = familyState.thresholdBytes;
        const nextBytes = Math.max(
          budget.baseBytes,
          Math.floor(budget.baseBytes + DECAY_RETENTION_RATIO * (fromBytes - budget.baseBytes)),
        );
        familyState.thresholdBytes = nextBytes;
        familyState.unexpandedStreak = 0;
        if (nextBytes !== fromBytes) {
          decays.push({ family: stub.family, fromBytes, toBytes: nextBytes });
        }
      }
    }
    return decays;
  }

  /**
   * Decides whether a tool result should be admitted raw or as a stub/filter summary.
   * Advances the session's monotonic step counter for every non-exempt tool output.
   */
  decideAdmission(input: AdmissionDecisionInput): AdmissionDecision {
    const geometry = input.geometry ?? measureToolOutput(input.text ?? '');
    const classification = classifyToolOutput({
      toolName: input.toolName,
      toolArgs: input.toolArgs,
      isError: input.isError,
      geometry,
    });
    const state = this.ensureSession(input.sessionId, input.sessionKind ?? 'main');

    if (classification.family === 'exempt') {
      return {
        admitStub: false,
        reason: 'exempt',
        classification,
        geometry,
        sessionKind: state.sessionKind,
        step: state.step,
        baseThresholdBytes: Number.POSITIVE_INFINITY,
        familyThresholdBytes: Number.POSITIVE_INFINITY,
        effectiveThresholdBytes: Number.POSITIVE_INFINITY,
        blobThresholdBytes: Number.POSITIVE_INFINITY,
        ceilingBytes: Number.POSITIVE_INFINITY,
        decays: [],
      };
    }

    state.step += 1;
    const decays = this.maturePendingStubs(state);
    const { familyState, budget } = this.ensureFamily(state, classification.family);

    if (
      typeof input.manualMinBytes === 'number' &&
      Number.isFinite(input.manualMinBytes) &&
      input.manualMinBytes >= 1
    ) {
      const admitStub = geometry.bytes >= input.manualMinBytes;
      return {
        admitStub,
        reason: admitStub ? 'manual_override' : 'below_threshold',
        classification,
        geometry,
        sessionKind: state.sessionKind,
        step: state.step,
        baseThresholdBytes: budget.baseBytes,
        familyThresholdBytes: familyState.thresholdBytes,
        effectiveThresholdBytes: input.manualMinBytes,
        blobThresholdBytes: Number.POSITIVE_INFINITY,
        ceilingBytes: budget.ceilingBytes,
        decays,
      };
    }

    const effectiveThresholdBytes = computeEffectiveThreshold(
      familyState.thresholdBytes,
      budget.ceilingBytes,
      classification.limitHint,
    );
    const blobThresholdBytes = computeBlobThresholdBytes(
      familyState.thresholdBytes,
      budget.baseBytes,
    );
    const exceedsSize = geometry.bytes >= effectiveThresholdBytes;
    const blobHit =
      !exceedsSize && isStructuralBlob(geometry, familyState.thresholdBytes, budget.baseBytes);
    const admitStub = exceedsSize || blobHit;

    return {
      admitStub,
      reason: exceedsSize ? 'size' : blobHit ? 'blob_fastpath' : 'below_threshold',
      classification,
      geometry,
      sessionKind: state.sessionKind,
      step: state.step,
      baseThresholdBytes: budget.baseBytes,
      familyThresholdBytes: familyState.thresholdBytes,
      effectiveThresholdBytes,
      blobThresholdBytes,
      ceilingBytes: budget.ceilingBytes,
      decays,
    };
  }

  /**
   * Registers an admitted stub handle so subsequent `expand_evidence` calls can
   * drive closed-loop threshold feedback and maturation decay.
   */
  recordStubAdmitted(sessionId: string, input: RecordStubAdmittedInput): void {
    const { decision } = input;
    if (
      !decision.admitStub ||
      decision.reason === 'manual_override' ||
      decision.classification.family === 'exempt'
    ) {
      return;
    }
    const handle = normalizeHandle(input.handle);
    if (!handle) return;
    const state = this.ensureSession(sessionId, decision.sessionKind);
    // Preserve prior friction/call counters if CAS dedup returned an already-tracked handle.
    if (state.stubs.has(handle)) return;
    state.stubs.set(handle, {
      handle,
      family: decision.classification.family,
      origBytes: decision.geometry.bytes,
      admittedBytes: Math.max(0, input.admittedBytes),
      totalLines: decision.geometry.totalLines,
      createdStep: decision.step,
      thresholdAtCreation: decision.familyThresholdBytes,
      wasBlobFastPath: decision.reason === 'blob_fastpath',
      sliceCalls: 0,
      queryCalls: 0,
      cumExpandedBytes: 0,
      maxFrictionApplied: 0,
      matured: false,
    });
  }

  /**
   * Observes an `expand_evidence` result and applies asymmetric fast-up feedback
   * when the expansion indicates stubbing friction (reacts on 1st immediate regret).
   */
  observeExpandEvidence(
    sessionId: string,
    input: ExpandEvidenceObservation,
  ): ExpandFeedbackResult | undefined {
    if (input.mode === 'error') return undefined;
    const state = this.sessions.get(sessionId);
    if (!state) return undefined;
    const handle = normalizeHandle(input.handle);
    if (!handle) return undefined;
    const stub = state.stubs.get(handle);
    if (!stub) return undefined;

    const returnedBytes = Math.max(0, input.returnedBytes);
    const deltaSteps = Math.max(0, state.step - stub.createdStep);
    stub.cumExpandedBytes += returnedBytes;
    if (input.mode === 'query') {
      stub.queryCalls += 1;
    } else {
      stub.sliceCalls += 1;
    }

    const origBytes = Math.max(1, stub.origBytes);
    const coverage = (stub.admittedBytes + stub.cumExpandedBytes) / origBytes;
    const queryCoverage = stub.cumExpandedBytes / origBytes;

    const { familyState, budget } = this.ensureFamily(state, stub.family);
    const currentT = familyState.thresholdBytes;
    const ceil = budget.ceilingBytes;

    let frictionLevel: FrictionLevel = 0;
    const nonFriction =
      (input.mode === 'query' && queryCoverage < 0.5) ||
      deltaSteps > 6 ||
      stub.origBytes > ceil ||
      (stub.origBytes > 2.5 * currentT && coverage < 0.5);

    if (!nonFriction && input.mode === 'slice') {
      const effectiveOffset =
        typeof input.offset === 'number' && Number.isFinite(input.offset) ? input.offset : 1;
      const missingBytes = Math.max(1, stub.origBytes - stub.admittedBytes);
      const isStrong =
        deltaSteps <= 3 &&
        stub.origBytes <= Math.min(ceil, 2.5 * currentT) &&
        (coverage >= 0.55 ||
          stub.sliceCalls >= 2 ||
          (effectiveOffset <= 35 && returnedBytes >= 0.35 * missingBytes));

      if (isStrong) {
        frictionLevel = 2;
      } else if (
        deltaSteps <= 6 &&
        stub.origBytes <= Math.min(ceil, 2.0 * currentT) &&
        coverage >= 0.35
      ) {
        frictionLevel = 1;
      }
    }

    const thresholdBefore = familyState.thresholdBytes;
    let applied = false;
    if (frictionLevel > stub.maxFrictionApplied) {
      stub.maxFrictionApplied = frictionLevel;
      applied = true;
      const nextT =
        frictionLevel === 2
          ? Math.min(ceil, Math.max(Math.ceil(1.5 * currentT), Math.ceil(1.2 * stub.origBytes)))
          : Math.min(ceil, Math.max(Math.ceil(1.25 * currentT), Math.ceil(1.1 * stub.origBytes)));
      familyState.thresholdBytes = Math.max(budget.baseBytes, nextT);
      familyState.unexpandedStreak = 0;
    }

    return {
      handle,
      family: stub.family,
      frictionLevel,
      applied,
      deltaSteps,
      coverage,
      thresholdBefore,
      thresholdAfter: familyState.thresholdBytes,
    };
  }

  /**
   * Deep-copies parent threshold state and stub traces into a warm-cache forked child
   * session so the child inherits learned thresholds and can expand parent handles
   * without mutating parent state.
   */
  inherit(childSessionId: string, parentSessionId: string): void {
    if (!childSessionId || !parentSessionId || childSessionId === parentSessionId) return;
    const parent = this.sessions.get(parentSessionId);
    if (!parent) return;

    const childFamilies = new Map<AdaptiveToolFamily, FamilyState>();
    for (const [family, fState] of parent.families.entries()) {
      childFamilies.set(family, {
        thresholdBytes: fState.thresholdBytes,
        unexpandedStreak: fState.unexpandedStreak,
      });
    }
    const childStubs = new Map<string, StubTrace>();
    for (const [handle, trace] of parent.stubs.entries()) {
      childStubs.set(handle, { ...trace });
    }
    this.sessions.set(childSessionId, {
      sessionKind: parent.sessionKind,
      step: parent.step,
      families: childFamilies,
      stubs: childStubs,
    });
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  getSessionSnapshot(
    sessionId: string,
    defaultSessionKind: SessionKind = 'main',
  ): SessionControllerSnapshot {
    const state = this.sessions.get(sessionId);
    const kind = state?.sessionKind ?? defaultSessionKind;
    const thresholds = {} as Record<AdaptiveToolFamily, number>;
    const unexpandedStreaks = {} as Record<AdaptiveToolFamily, number>;
    for (const family of ALL_ADAPTIVE_FAMILIES) {
      const fState = state?.families.get(family);
      thresholds[family] = fState?.thresholdBytes ?? getFamilyBudget(family, kind).baseBytes;
      unexpandedStreaks[family] = fState?.unexpandedStreak ?? 0;
    }
    return {
      sessionKind: kind,
      step: state?.step ?? 0,
      thresholds,
      unexpandedStreaks,
      trackedStubs: state?.stubs.size ?? 0,
    };
  }
}
