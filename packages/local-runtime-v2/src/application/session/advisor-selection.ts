import type { LocalDefaultAdvisorWriteInput } from '@mavis/config';
import { getRuntimePresetKey, isAdvisorReleasedInConfig, resolveModelAvailability } from '@mavis/config';
import {
  LocalModelProviderError,
  formatModelKey,
  modelConfigForRef,
  parseSourceQualifiedModelKey,
  type LocalRuntimeConfig,
} from '../../service/model-system/index.js';
import type { SessionAdvisorSelection } from '../../service/session-system/index.js';

export interface AdvisorSelectionView {
  readonly enabled: boolean;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly thinking?: { readonly effort: string };
  readonly contextLimit?: number;
}

export interface SelectRuntimeAdvisorInput {
  readonly sessionId?: string;
  readonly enabled: boolean;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly thinking?: { readonly effort?: string } | null;
  readonly contextLimit?: number;
}

export interface AdvisorBinding {
  readonly providerId: string;
  readonly modelId: string;
  readonly effort?: string;
  readonly contextWindow?: number;
}

export interface AdvisorResolutionResult {
  readonly selection: SessionAdvisorSelection;
  readonly advisor?: AdvisorBinding;
  readonly dropped: readonly string[];
  readonly failure?: {
    readonly code: string;
    readonly message: string;
  };
}

const MAX_ADVISOR_CONTEXT_LIMIT = 2_147_483_647;

export function isAdvisorEnabledInConfig(config: Pick<LocalRuntimeConfig, 'beta'>): boolean {
  return isAdvisorReleasedInConfig({
    beta: (config.beta ?? {}) as Parameters<typeof isAdvisorReleasedInConfig>[0]['beta'],
  });
}

export function isAdvisorSwitchEnabled(config: Pick<LocalRuntimeConfig, 'beta' | 'advisor'>): boolean {
  return isAdvisorEnabledInConfig(config) && config.advisor?.enabled === true;
}

export function resolveAdvisorSelectionWrite(
  config: LocalRuntimeConfig,
  existing: SessionAdvisorSelection | undefined,
  rawInput: SelectRuntimeAdvisorInput,
): SessionAdvisorSelection {
  if (!isAdvisorEnabledInConfig(config)) {
    throw new LocalModelProviderError(
      403,
      'The advisor is turned off (beta.advisor: false in config.yaml).',
      'ADVISOR_DISABLED',
    );
  }
  const input = normalizeAdvisorWriteInput(rawInput);
  const modelKey = parseExplicitAdvisorModelPair(input) ?? existing?.model;
  if (!modelKey && requiresAdvisorModel(input)) {
    throw new LocalModelProviderError(
      400,
      'provider_id and model_id are required to enable the advisor or set its thinking or context_limit',
      'VALIDATION_ERROR',
    );
  }
  const inherited = modelKey !== undefined && modelKey === existing?.model ? existing : undefined;
  const thinking =
    input.thinking === undefined ? inherited?.thinking : (input.thinking ?? undefined);
  const contextWindow = input.contextLimit ?? inherited?.contextWindow;
  return {
    enabled: input.enabled,
    ...(modelKey === undefined ? {} : { model: modelKey }),
    ...(thinking?.effort ? { thinking: { effort: thinking.effort } } : {}),
    ...(contextWindow === undefined ? {} : { contextWindow }),
  };
}

export function toDefaultAdvisorWriteInput(
  selection: SessionAdvisorSelection,
): LocalDefaultAdvisorWriteInput {
  const effort = selection.thinking?.effort;
  return {
    enabled: selection.enabled,
    ...(selection.model === undefined ? {} : { model: selection.model }),
    ...(effort ? { thinking: { effort } } : {}),
    ...(selection.contextWindow === undefined ? {} : { contextWindow: selection.contextWindow }),
  };
}

export function projectAdvisorSelectionView(
  selection: SessionAdvisorSelection | undefined,
): AdvisorSelectionView {
  if (!selection) return { enabled: false };
  const parsed = parseSourceQualifiedModelKey(selection.model);
  if (!parsed) return { enabled: selection.enabled };
  const effort = selection.thinking?.effort;
  return {
    enabled: selection.enabled,
    providerId: parsed.providerId,
    modelId: parsed.modelId,
    ...(effort ? { thinking: { effort } } : {}),
    ...(selection.contextWindow === undefined ? {} : { contextLimit: selection.contextWindow }),
  };
}

export function readAdvisorSelectionView(
  config: LocalRuntimeConfig,
  stored: SessionAdvisorSelection | undefined,
  options?: { readonly applyReleaseGate?: boolean },
): AdvisorSelectionView {
  if (options?.applyReleaseGate && !isAdvisorEnabledInConfig(config)) {
    return { enabled: false };
  }
  if (!stored) return { enabled: false };
  return projectAdvisorSelectionView(resolveAdvisorBindingForTurn(config, stored).selection);
}

export function resolveAdvisorBindingForTurn(
  config: LocalRuntimeConfig,
  stored: SessionAdvisorSelection,
): AdvisorResolutionResult {
  if (!isAdvisorSwitchEnabled(config)) {
    return {
      selection: { ...stored, enabled: false },
      dropped: [],
    };
  }
  if (!stored.enabled) {
    return { selection: stored, dropped: [] };
  }
  const parsed = parseSourceQualifiedModelKey(stored.model);
  if (!parsed) {
    return {
      selection: { ...stored, enabled: false },
      dropped: [],
      failure: {
        code: 'MODEL_SELECTION_INVALID',
        message: 'Stored advisor model is missing or malformed.',
      },
    };
  }
  const availability = resolveModelAvailability({
    config,
    providerId: parsed.providerId,
    modelId: parsed.modelId,
    preset: getRuntimePresetKey(),
    source: 'session_override',
  });
  if (!availability.available) {
    return {
      selection: { ...stored, enabled: false },
      dropped: [],
      failure: {
        code: availability.code,
        message: availability.message,
      },
    };
  }
  const modelConfig = modelConfigForRef(config, parsed.providerId, parsed.modelId);
  const dropped: string[] = [];
  let effort = stored.thinking?.effort?.trim() || undefined;
  const effortOptions = modelConfig?.thinking?.effortOptions;
  if (effort && Array.isArray(effortOptions) && effortOptions.length > 0 && !effortOptions.includes(effort)) {
    dropped.push('thinking');
    effort = undefined;
  }
  let contextWindow = stored.contextWindow;
  const contextOptions = modelConfig?.contextWindowOptions;
  if (
    contextWindow !== undefined &&
    Array.isArray(contextOptions) &&
    contextOptions.length > 0 &&
    !contextOptions.includes(contextWindow)
  ) {
    dropped.push('contextWindow');
    contextWindow = undefined;
  }
  const normalizedSelection: SessionAdvisorSelection = {
    enabled: true,
    model: formatModelKey(parsed.providerId, parsed.modelId),
    ...(effort ? { thinking: { effort } } : {}),
    ...(contextWindow === undefined ? {} : { contextWindow }),
  };
  return {
    selection: normalizedSelection,
    advisor: {
      providerId: parsed.providerId,
      modelId: parsed.modelId,
      ...(effort ? { effort } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    },
    dropped,
  };
}

export function isActiveAdvisorSelection(selection: SessionAdvisorSelection): boolean {
  return Boolean(selection.model) && selection.enabled;
}

function normalizeAdvisorWriteInput(input: SelectRuntimeAdvisorInput): SelectRuntimeAdvisorInput {
  if (
    input.contextLimit !== undefined &&
    (!Number.isSafeInteger(input.contextLimit) ||
      input.contextLimit <= 0 ||
      input.contextLimit > MAX_ADVISOR_CONTEXT_LIMIT)
  ) {
    throw new LocalModelProviderError(
      400,
      'context_limit must be a positive integer no larger than 2147483647',
      'VALIDATION_ERROR',
    );
  }
  const trimmedEffort = input.thinking?.effort?.trim();
  if (!input.thinking || trimmedEffort === input.thinking.effort) return input;
  return {
    ...input,
    thinking: trimmedEffort ? { effort: trimmedEffort } : null,
  };
}

function requiresAdvisorModel(input: SelectRuntimeAdvisorInput): boolean {
  return input.enabled || input.thinking != null || input.contextLimit !== undefined;
}

function parseExplicitAdvisorModelPair(input: SelectRuntimeAdvisorInput): string | undefined {
  const providerId = input.providerId?.trim();
  const modelId = input.modelId?.trim();
  if (!providerId && !modelId) return undefined;
  if (!providerId || !modelId) {
    throw new LocalModelProviderError(
      400,
      'provider_id and model_id must be given together',
      'VALIDATION_ERROR',
    );
  }
  return formatModelKey(providerId, modelId);
}
