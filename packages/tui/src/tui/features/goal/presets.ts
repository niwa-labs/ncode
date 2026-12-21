import type { GlobalThreadGoal } from '@mavis/shared/global-events';

export type TuiGoalPresetId =
  | 'quick'
  | 'work'
  | 'night'
  | 'day'
  | 'marathon'
  | 'unlimited';

export type TuiGoalPresetDisplayId = TuiGoalPresetId | 'custom';

export interface TuiGoalPreset {
  readonly id: TuiGoalPresetId;
  readonly label: string;
  readonly timeBudgetSeconds: number | null;
  readonly turnBudget: number | null;
  readonly tokenBudget: number | null;
  readonly description: string;
}

export interface TuiGoalDraftConfig {
  readonly objective: string;
  readonly timeBudgetSeconds: number | null;
  readonly turnBudget: number | null;
  readonly tokenBudget: number | null;
  readonly verifyCommand: string | null;
  readonly verifyTimeoutSeconds: number;
  readonly verificationMode: GlobalThreadGoal['verificationMode'];
}

export const DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS = 120;

export const GOAL_PRESETS: readonly TuiGoalPreset[] = [
  {
    id: 'quick',
    label: 'Quick',
    timeBudgetSeconds: 1_800,
    turnBudget: 15,
    tokenBudget: null,
    description: 'Short focused run: 30m active time · 15 turns · uncapped fresh tokens.',
  },
  {
    id: 'work',
    label: 'Work',
    timeBudgetSeconds: 7_200,
    turnBudget: 50,
    tokenBudget: null,
    description: 'Standard work session: 2h active time · 50 turns · uncapped fresh tokens.',
  },
  {
    id: 'night',
    label: 'Night',
    timeBudgetSeconds: 43_200,
    turnBudget: 200,
    tokenBudget: null,
    description: 'Overnight autonomous run: 12h active time · 200 turns · uncapped fresh tokens.',
  },
  {
    id: 'day',
    label: 'Day',
    timeBudgetSeconds: 86_400,
    turnBudget: 400,
    tokenBudget: null,
    description: 'Full-day run: 24h active time · 400 turns · uncapped fresh tokens.',
  },
  {
    id: 'marathon',
    label: 'Marathon',
    timeBudgetSeconds: 172_800,
    turnBudget: 800,
    tokenBudget: null,
    description: 'Multi-day push: 48h active time · 800 turns · uncapped fresh tokens.',
  },
  {
    id: 'unlimited',
    label: 'Unlimited',
    timeBudgetSeconds: null,
    turnBudget: null,
    tokenBudget: null,
    description: 'No time, turn, or fresh-token caps. Runs until verified complete or stopped.',
  },
];

const PRESET_ALIAS_MAP: Readonly<Record<string, TuiGoalPresetId>> = {
  quick: 'quick',
  work: 'work',
  night: 'night',
  overnight: 'night',
  day: 'day',
  marathon: 'marathon',
  unlimited: 'unlimited',
};

export const GOAL_TIME_SCALE: readonly (number | null)[] = [
  null,
  1_800,
  3_600,
  7_200,
  14_400,
  28_800,
  43_200,
  86_400,
  172_800,
  259_200,
];

export const GOAL_TURN_SCALE: readonly (number | null)[] = [
  null,
  10,
  25,
  50,
  100,
  200,
  400,
  800,
  1_500,
];

export const GOAL_TOKEN_SCALE: readonly (number | null)[] = [
  null,
  2_000_000,
  5_000_000,
  15_000_000,
  30_000_000,
  50_000_000,
  100_000_000,
  250_000_000,
  500_000_000,
];

export const GOAL_VERIFY_TIMEOUT_SCALE: readonly number[] = [
  60,
  120,
  300,
  600,
  1_200,
  1_800,
  3_600,
];

export const GOAL_VERIFICATION_MODE_SCALE: readonly GlobalThreadGoal['verificationMode'][] = [
  null,
  'subagent',
  'evaluator',
  'none',
];

export function resolveGoalPresetByName(raw: string): TuiGoalPreset | undefined {
  const id = PRESET_ALIAS_MAP[raw.trim().toLowerCase()];
  if (!id) return undefined;
  return GOAL_PRESETS.find((preset) => preset.id === id);
}

export function detectGoalPreset(config: {
  readonly timeBudgetSeconds: number | null;
  readonly turnBudget: number | null;
  readonly tokenBudget: number | null;
}): TuiGoalPresetDisplayId {
  const matched = GOAL_PRESETS.find(
    (preset) =>
      preset.timeBudgetSeconds === config.timeBudgetSeconds &&
      preset.turnBudget === config.turnBudget &&
      preset.tokenBudget === config.tokenBudget,
  );
  return matched?.id ?? 'custom';
}

export function createGoalDraftFromExisting(
  goal: GlobalThreadGoal | undefined,
  fallbackObjective = '',
): TuiGoalDraftConfig {
  if (!goal || goal.status === 'complete') {
    return {
      objective: fallbackObjective.trim(),
      timeBudgetSeconds: null,
      turnBudget: null,
      tokenBudget: null,
      verifyCommand: null,
      verifyTimeoutSeconds: DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS,
      verificationMode: null,
    };
  }
  return {
    objective: goal.objective,
    timeBudgetSeconds: goal.timeBudgetSeconds ?? null,
    turnBudget: goal.turnBudget ?? null,
    tokenBudget: goal.tokenBudget ?? null,
    verifyCommand: goal.verifyCommand ?? null,
    verifyTimeoutSeconds: goal.verifyTimeoutSeconds ?? DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS,
    verificationMode: goal.verificationMode ?? null,
  };
}

export function stepNullableNumberScale(
  scale: readonly (number | null)[],
  current: number | null,
  delta: -1 | 1,
): number | null {
  const exactIndex = scale.indexOf(current);
  if (exactIndex !== -1) {
    return scale[(exactIndex + delta + scale.length) % scale.length] ?? null;
  }
  // When stepping from a custom value (e.g. 45m or 12M), land on the adjacent bucket.
  const numericEntries = scale
    .map((value, index) => ({ value, index }))
    .filter((entry): entry is { value: number; index: number } => entry.value !== null);
  if (current === null) {
    return scale[delta > 0 ? 1 : scale.length - 1] ?? null;
  }
  if (delta > 0) {
    const next = numericEntries.find((entry) => entry.value > current);
    return next ? next.value : null;
  }
  for (let i = numericEntries.length - 1; i >= 0; i -= 1) {
    if (numericEntries[i]!.value < current) return numericEntries[i]!.value;
  }
  return null;
}

export function stepTimeoutScale(
  current: number,
  delta: -1 | 1,
): number {
  const exactIndex = GOAL_VERIFY_TIMEOUT_SCALE.indexOf(current);
  if (exactIndex !== -1) {
    return (
      GOAL_VERIFY_TIMEOUT_SCALE[
        (exactIndex + delta + GOAL_VERIFY_TIMEOUT_SCALE.length) %
          GOAL_VERIFY_TIMEOUT_SCALE.length
      ] ?? DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS
    );
  }
  if (delta > 0) {
    const next = GOAL_VERIFY_TIMEOUT_SCALE.find((value) => value > current);
    return next ?? GOAL_VERIFY_TIMEOUT_SCALE[0]!;
  }
  for (let i = GOAL_VERIFY_TIMEOUT_SCALE.length - 1; i >= 0; i -= 1) {
    if (GOAL_VERIFY_TIMEOUT_SCALE[i]! < current) return GOAL_VERIFY_TIMEOUT_SCALE[i]!;
  }
  return GOAL_VERIFY_TIMEOUT_SCALE[GOAL_VERIFY_TIMEOUT_SCALE.length - 1]!;
}

export function stepVerificationMode(
  current: GlobalThreadGoal['verificationMode'],
  delta: -1 | 1,
): GlobalThreadGoal['verificationMode'] {
  const idx = GOAL_VERIFICATION_MODE_SCALE.indexOf(current ?? null);
  const start = idx === -1 ? 0 : idx;
  return (
    GOAL_VERIFICATION_MODE_SCALE[
      (start + delta + GOAL_VERIFICATION_MODE_SCALE.length) %
        GOAL_VERIFICATION_MODE_SCALE.length
    ] ?? null
  );
}

export function formatGoalTimeLimit(seconds: number | null): string {
  if (seconds === null) return 'Unlimited';
  const total = Math.max(0, Math.round(seconds));
  if (total % 3_600 === 0 && total >= 3_600) return `${total / 3_600}h`;
  if (total >= 3_600) {
    const hours = Math.floor(total / 3_600);
    const mins = Math.floor((total % 3_600) / 60);
    return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  }
  if (total % 60 === 0 && total >= 60) return `${total / 60}m`;
  if (total >= 60) {
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}m${secs}s`;
  }
  return `${total}s`;
}

export function formatGoalTimeCompact(rawSeconds: number): string {
  const total = Math.max(0, Math.floor(rawSeconds));
  if (total < 60) return `${total}s`;
  if (total < 3_600) {
    const mins = Math.floor(total / 60);
    return `${mins}m`;
  }
  const hours = Math.floor(total / 3_600);
  const mins = Math.floor((total % 3_600) / 60);
  return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
}

export function formatGoalTurnLimit(turns: number | null): string {
  if (turns === null) return 'Unlimited';
  return String(Math.max(0, Math.round(turns)));
}

export function formatGoalTokenLimit(tokens: number | null): string {
  if (tokens === null) return 'Unlimited';
  const value = Math.max(0, Math.round(tokens));
  if (value >= 1_000_000_000) return `${formatCompactDecimal(value / 1_000_000_000)}B`;
  if (value >= 1_000_000) return `${formatCompactDecimal(value / 1_000_000)}M`;
  if (value >= 1_000) return `${formatCompactDecimal(value / 1_000)}K`;
  return String(value);
}

export function formatGoalVerifyTimeout(seconds: number | null): string {
  return formatGoalTimeLimit(seconds ?? DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS);
}

export function formatGoalVerificationMode(
  mode: GlobalThreadGoal['verificationMode'] | undefined,
): string {
  if (mode === 'subagent') return 'Subagent';
  if (mode === 'evaluator') return 'Evaluator';
  if (mode === 'none') return 'Off';
  return 'Default';
}

function formatCompactDecimal(value: number): string {
  return value >= 10 || Number.isInteger(value) ? String(Math.round(value)) : value.toFixed(1);
}
