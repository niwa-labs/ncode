import type { TuiTokenPlanQuotaWindow } from '../runtime/port.js';

export interface FiveHourQuotaVisibilityInput {
  readonly fiveHour?: Pick<
    TuiTokenPlanQuotaWindow,
    'unlimited' | 'remainingPercent' | 'resetAtMs'
  >;
  readonly subscriptionType?: string;
  readonly tier?: string;
  readonly modelId?: string;
}

/**
 * True when the 5-hour quota window must stay hidden for the current plan
 * and model:
 * - the server reports the window as unlimited (`current_interval_status` 3);
 * - the window carries no usable quota values;
 * - M Plan Scale has a weekly window only;
 * - on M Plan Go / Explore / Build, M4, DeepSeek V4.1 Flash and image/video
 *   models consume only the weekly quota.
 *
 * Legacy Token Plan keeps its 5-hour window for every model.
 */
export function shouldHideFiveHourQuota(input: FiveHourQuotaVisibilityInput): boolean {
  const window = input.fiveHour;
  if (!window || window.unlimited) return true;
  const hasPercent =
    typeof window.remainingPercent === 'number' && Number.isFinite(window.remainingPercent);
  const hasReset = typeof window.resetAtMs === 'number' && Number.isFinite(window.resetAtMs);
  if (!hasPercent && !hasReset) return true;
  if (!isMPlan(input.subscriptionType, input.tier)) return false;
  if (normalizeTokenPlanTier(input.tier) === 'scale') return true;
  return isWeeklyOnlyMPlanModel(input.modelId);
}

/** Normalized plan tier label (`go` / `explore` / `build` / `scale`), when it is not a bare SKU id. */
export function normalizeTokenPlanTier(tier: string | undefined): string | undefined {
  const label = tier
    ?.trim()
    .toLowerCase()
    .replace(/token\s*plan|m\s*plan|plan/gu, '')
    .replace(/[\s_-]+/gu, '');
  return label && !/^\d+$/u.test(label) ? label : undefined;
}

function isMPlan(subscriptionType: string | undefined, tier: string | undefined): boolean {
  const type = subscriptionType?.trim().toLowerCase();
  if (type === 'mplan') return true;
  if (type && type !== 'unknown') return false;
  // Older responses omit or cannot resolve `subscription_type`; Go / Explore / Build / Scale are
  // tier names unique to M Plan, so they still identify the family.
  const label = normalizeTokenPlanTier(tier);
  return label === 'go' || label === 'explore' || label === 'build' || label === 'scale';
}

function isWeeklyOnlyMPlanModel(modelId: string | undefined): boolean {
  const normalized = normalizeModelId(modelId);
  if (!normalized) return false;
  if (
    normalized === 'm4' ||
    normalized === 'minimax-m4' ||
    normalized === 'minimax-m4-priority'
  ) {
    return true;
  }
  if (
    normalized.startsWith('deepseek-flash') ||
    normalized.includes('deepseek-v4.1-flash')
  ) {
    return true;
  }
  return normalized.includes('image') || normalized.includes('video');
}

function normalizeModelId(modelId: string | undefined): string | undefined {
  const raw = modelId?.trim().toLowerCase();
  if (!raw) return undefined;
  const slash = raw.lastIndexOf('/');
  const base = slash >= 0 ? raw.slice(slash + 1) : raw;
  return base.replace(/[\s_]+/gu, '-');
}
