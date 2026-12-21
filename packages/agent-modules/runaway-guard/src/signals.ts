import type {
  ReminderCandidates,
  RunawayGuardObservation,
  RunawayGuardOptions,
  RunawayGuardReminderSignalKind,
  RunawayGuardRunIdentity,
  RunawayGuardSignalKind,
} from './contracts.js';
import type { ProgressView, StepView } from './step-view.js';
import { recordMaxOccurrences, type ProgressStreak, type ShadowState } from './state.js';
import { isReminderSignalKind } from './reminder.js';

interface DetectionSinks {
  readonly ctx: RunawayGuardRunIdentity;
  readonly state: ShadowState;
  readonly observer: RunawayGuardOptions['onSignal'];
}

export function observeStep(
  view: StepView,
  sinks: DetectionSinks,
  remindAfterOccurrences?: number,
): ReminderCandidates {
  const reminderCandidates = new Set<RunawayGuardReminderSignalKind>();
  sinks.state.detectActionStreaks = observeRepeatedKeys(
    sinks.state.detectActionStreaks,
    view.detectActionKeys,
    'exact_action_repeat',
    sinks,
    remindAfterOccurrences,
    true,
    reminderCandidates,
  );
  sinks.state.pollingActionStreaks = observeRepeatedKeys(
    sinks.state.pollingActionStreaks,
    view.pollingActionKeys,
    'polling_repeat',
    sinks,
    remindAfterOccurrences,
    false,
    reminderCandidates,
    view.pollingActionRestartAfter,
  );
  sinks.state.detectResultStreaks = observeRepeatedKeys(
    sinks.state.detectResultStreaks,
    view.detectResultKeys,
    'exact_result_repeat',
    sinks,
    remindAfterOccurrences,
    false,
    reminderCandidates,
  );
  sinks.state.errorFamilyStreaks = observeRepeatedKeys(
    sinks.state.errorFamilyStreaks,
    view.errorFamilyKeys,
    'same_error_family',
    sinks,
    remindAfterOccurrences,
    view.remindableErrorFamilyKeys,
    reminderCandidates,
  );
  sinks.state.progressStreaks = observeProgress(
    view.progress,
    sinks,
    remindAfterOccurrences,
    reminderCandidates,
  );
  observeAbab(view.detectActionBatchKey, sinks);
  return reminderCandidates;
}

function observeProgress(
  current: readonly ProgressView[],
  sinks: DetectionSinks,
  remindAfterOccurrences: number | undefined,
  reminderCandidates: Set<RunawayGuardReminderSignalKind>,
): Map<string, ProgressStreak> {
  const previous = sinks.state.progressStreaks;
  const next = new Map<string, ProgressStreak>(
    [...previous].filter(([, streak]) => streak.continuousPolling === true),
  );
  const pollingCandidates = new Set<string>();
  for (const view of current) {
    if (view.type === 'interrupt') {
      for (const [loopKey, streak] of next) {
        if (streak.continuousPolling) next.delete(loopKey);
      }
      pollingCandidates.clear();
      continue;
    }
    if (view.type === 'reset') {
      next.delete(view.loopKey);
      pollingCandidates.delete(view.loopKey);
      continue;
    }
    let prior = previous.get(view.loopKey);
    if (view.continuousPolling) {
      const continuous = next.get(view.loopKey);
      prior = continuous?.continuousPolling === true ? continuous : undefined;
    }
    const cursorAdvanced =
      view.continuousPolling &&
      view.cursor !== undefined &&
      prior?.cursor !== undefined &&
      view.cursor > prior.cursor;
    if (view.verifiedProgress || cursorAdvanced) {
      next.set(view.loopKey, {
        progressKey: view.progressKey,
        occurrences: 0,
        ...(view.continuousPolling ? { continuousPolling: true } : {}),
        ...(view.reminderEligible ? { reminderEligible: true } : {}),
        ...(view.cursor === undefined ? {} : { cursor: view.cursor }),
      });
      pollingCandidates.delete(view.loopKey);
      continue;
    }
    const sameStreak =
      view.continuousPolling || prior?.progressKey === view.progressKey;
    const restarted =
      view.kind === 'polling' &&
      view.restartCountAfter !== undefined &&
      sameStreak &&
      prior !== undefined &&
      prior.occurrences >= view.restartCountAfter;
    const baseOccurrences = restarted
      ? 0
      : view.continuousPolling
        ? (prior?.occurrences ?? 0)
        : prior?.progressKey === view.progressKey
          ? prior.occurrences
          : 0;
    const occurrences = baseOccurrences + 1;
    if (
      restarted &&
      view.continuousPolling &&
      view.reminderEligible &&
      sinks.state.lastReminderSignalKind === 'polling_repeat'
    ) {
      sinks.state.reminderFiredAtOccurrences = undefined;
    }
    next.set(view.loopKey, {
      progressKey: view.progressKey,
      occurrences,
      ...(view.continuousPolling ? { continuousPolling: true } : {}),
      ...(view.reminderEligible ? { reminderEligible: true } : {}),
      ...(view.cursor === undefined ? {} : { cursor: view.cursor }),
    });
    if (!view.continuousPolling && prior?.progressKey !== view.progressKey) {
      pollingCandidates.delete(view.loopKey);
    }
    const signalKind: RunawayGuardSignalKind =
      view.kind === 'polling' ? 'polling_repeat' : 'unchanged_progress_repeat';
    recordMaxOccurrences(sinks.state, signalKind, occurrences);
    if (baseOccurrences < 2 && occurrences >= 2) {
      emitObservation(sinks.observer, sinks.ctx, sinks.state, signalKind, 2);
    }
    if (
      remindAfterOccurrences !== undefined &&
      view.kind === 'detect' &&
      baseOccurrences < remindAfterOccurrences &&
      occurrences >= remindAfterOccurrences
    ) {
      addReminderCandidate(reminderCandidates, 'unchanged_progress_repeat');
    }
    if (
      remindAfterOccurrences !== undefined &&
      view.continuousPolling &&
      view.reminderEligible &&
      baseOccurrences < remindAfterOccurrences &&
      occurrences >= remindAfterOccurrences
    ) {
      pollingCandidates.add(view.loopKey);
    }
  }
  if (
    remindAfterOccurrences !== undefined &&
    [...pollingCandidates].some((loopKey) => {
      const streak = next.get(loopKey);
      return (
        streak?.continuousPolling === true &&
        streak.reminderEligible === true &&
        streak.occurrences >= remindAfterOccurrences
      );
    })
  ) {
    addReminderCandidate(reminderCandidates, 'polling_repeat');
  }
  return next;
}

function observeRepeatedKeys(
  previous: ReadonlyMap<string, number>,
  current: readonly string[],
  signalKind: RunawayGuardSignalKind,
  sinks: DetectionSinks,
  remindAfterOccurrences: number | undefined,
  reminderEligibility: boolean | ReadonlySet<string>,
  reminderCandidates: Set<RunawayGuardReminderSignalKind>,
  restartAfterByKey?: ReadonlyMap<string, number>,
): Map<string, number> {
  const counts = occurrenceCounts(current);
  const next = new Map<string, number>();
  for (const [key, count] of counts) {
    const prior = previous.get(key) ?? 0;
    const restartAfter = restartAfterByKey?.get(key);
    if (restartAfter !== undefined) {
      let running = prior;
      let reminded = false;
      for (let i = 0; i < count; i += 1) {
        const base = running >= restartAfter ? 0 : running;
        const occurrences = base + 1;
        running = occurrences;
        recordMaxOccurrences(sinks.state, signalKind, occurrences);
        if (base < 2 && occurrences >= 2) {
          emitObservation(sinks.observer, sinks.ctx, sinks.state, signalKind, 2);
        }
        if (
          !reminded &&
          remindAfterOccurrences !== undefined &&
          (reminderEligibility === true ||
            (reminderEligibility !== false && reminderEligibility.has(key))) &&
          base < remindAfterOccurrences &&
          occurrences >= remindAfterOccurrences
        ) {
          if (isReminderSignalKind(signalKind)) {
            addReminderCandidate(reminderCandidates, signalKind);
            reminded = true;
          }
        }
      }
      next.set(key, running);
      continue;
    }
    const occurrences = prior + count;
    next.set(key, occurrences);
    recordMaxOccurrences(sinks.state, signalKind, occurrences);
    if (prior < 2 && occurrences >= 2) {
      emitObservation(sinks.observer, sinks.ctx, sinks.state, signalKind, 2);
    }
    if (
      remindAfterOccurrences !== undefined &&
      (reminderEligibility === true ||
        (reminderEligibility !== false && reminderEligibility.has(key))) &&
      prior < remindAfterOccurrences &&
      occurrences >= remindAfterOccurrences
    ) {
      if (isReminderSignalKind(signalKind)) {
        addReminderCandidate(reminderCandidates, signalKind);
      }
    }
  }
  return next;
}

function addReminderCandidate(
  candidates: Set<RunawayGuardReminderSignalKind>,
  signalKind: RunawayGuardReminderSignalKind,
): void {
  candidates.add(signalKind);
}

const MAX_ACTION_CYCLE_PERIOD = 5;
const MAX_ACTION_CYCLE_WINDOW = MAX_ACTION_CYCLE_PERIOD * 2;
const MIN_PERIOD_ONE_REPEATS = 3;

function canonicalCycleKey(cycle: readonly string[]): string {
  const len = cycle.length;
  if (len === 0) return '';
  let best = cycle.join('\u0000');
  for (let shift = 1; shift < len; shift += 1) {
    const rotated = [...cycle.slice(shift), ...cycle.slice(0, shift)].join('\u0000');
    if (rotated < best) best = rotated;
  }
  return `${len}\u0000${best}`;
}

function detectActionCycle(
  recent: readonly string[],
): { readonly period: number; readonly cycles: number; readonly key: string } | undefined {
  const len = recent.length;
  for (let k = 1; k <= MAX_ACTION_CYCLE_PERIOD; k += 1) {
    if (k === 1) {
      if (len < MIN_PERIOD_ONE_REPEATS) continue;
      const last = recent[len - 1];
      if (!last) continue;
      let match = true;
      for (let i = 2; i <= MIN_PERIOD_ONE_REPEATS; i += 1) {
        if (recent[len - i] !== last) {
          match = false;
          break;
        }
      }
      if (match) {
        return { period: 1, cycles: MIN_PERIOD_ONE_REPEATS, key: canonicalCycleKey([last]) };
      }
      continue;
    }
    const needed = 2 * k;
    if (len < needed) continue;
    let match = true;
    const cycle: string[] = [];
    for (let i = 0; i < k; i += 1) {
      const a = recent[len - needed + i];
      const b = recent[len - k + i];
      if (!a || !b || a !== b) {
        match = false;
        break;
      }
      cycle.push(a);
    }
    if (!match) continue;
    // Reject degenerate all-identical sequences for k >= 2 so minimal period k=1 owns them.
    if (new Set(cycle).size <= 1) continue;
    return { period: k, cycles: 2, key: canonicalCycleKey(cycle) };
  }
  return undefined;
}

function observeAbab(current: string | undefined, sinks: DetectionSinks): void {
  if (!current) {
    sinks.state.recentActionBatches = [];
    sinks.state.activeAbabKey = undefined;
    return;
  }
  sinks.state.recentActionBatches.push(current);
  if (sinks.state.recentActionBatches.length > MAX_ACTION_CYCLE_WINDOW) {
    sinks.state.recentActionBatches.splice(
      0,
      sinks.state.recentActionBatches.length - MAX_ACTION_CYCLE_WINDOW,
    );
  }
  const detected = detectActionCycle(sinks.state.recentActionBatches);
  if (!detected) {
    sinks.state.activeAbabKey = undefined;
    return;
  }
  if (sinks.state.activeAbabKey === detected.key) return;
  sinks.state.activeAbabKey = detected.key;
  emitObservation(
    sinks.observer,
    sinks.ctx,
    sinks.state,
    'abab_action_cycle',
    detected.cycles,
  );
}

function emitObservation(
  observer: RunawayGuardOptions['onSignal'],
  ctx: RunawayGuardRunIdentity,
  state: ShadowState,
  signalKind: RunawayGuardSignalKind,
  occurrences: number,
): void {
  const stats = state.signalStats[signalKind];
  stats.episodeCount += 1;
  stats.firstStepIndex ??= state.stepIndex;
  stats.lastStepIndex = state.stepIndex;
  recordMaxOccurrences(state, signalKind, occurrences);
  if (!observer) return;
  const observation: RunawayGuardObservation = {
    schemaVersion: 1,
    sessionId: ctx.sessionId,
    turnId: ctx.turnId,
    agentName: ctx.agentName,
    signalKind,
    stepIndex: state.stepIndex,
    occurrences,
  };
  notifyBestEffort(observer, observation);
}

function notifyBestEffort<T>(
  observer: ((observation: T) => void | Promise<void>) | undefined,
  observation: T,
): void {
  if (!observer) return;
  try {
    Promise.resolve(observer(observation)).catch(() => undefined);
  } catch {
    // Observer failures are intentionally disconnected from Turn execution.
  }
}

function occurrenceCounts(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}
