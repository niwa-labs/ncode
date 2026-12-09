import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import type { ConversationModelSelection } from '@mavis/conversation-contract';
import type { BunnyService, BunnyTaskModel } from '../../service/bunny/index.js';
import {
  listLocalRuntimeModels,
  resolveSavedAgentModelReplacement,
  type LocalRuntimeConfig,
  type ModelProviderModelEntry,
} from '../../service/model-system/index.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import { withBunnyTaskEffort, type BunnyRemoteModelDefaults } from './bunny-model-defaults.js';
import { TaskModelLoginRequiredError } from './bunny-task-model-check.js';

export interface BunnyTaskModelOwners {
  /** Current model config; lets a retired task model fall back on its own provider. */
  readonly modelConfig?: () => LocalRuntimeConfig;
  /** Resolution-only task model check, run before a task is created and before a save. */
  readonly taskModelCheck?: (model: ConversationModelSelection) => Promise<void>;
}

function bunnyTaskSelection(
  model: BunnyTaskModel,
  config: LocalRuntimeConfig | undefined,
  logger: PluginServiceLogger,
) {
  const replacement = config ? resolveSavedAgentModelReplacement(config, model) : undefined;
  if (replacement) {
    logger.warn(
      {
        event: 'bunny_task_model_replaced',
        from: `${model.providerId}/${model.modelId}`,
        to: `${replacement.providerId}/${replacement.modelId}`,
      },
      'Bunny task model is no longer available; using the provider default',
    );
    return { ...replacement };
  }
  const { effort, ...selection } = model;
  return { ...selection, ...(effort ? { thinking: { effort } } : {}) };
}

/**
 * Validates an optional per-task model/effort override against the active model catalog.
 * Returns the validated selection when the requested model exists and is enabled; returns
 * `undefined` (falling back to the saved/default Bunny task model) when unavailable.
 */
export function resolveBunnyTaskModelOverride(
  config: LocalRuntimeConfig | undefined,
  named: ConversationModelSelection | undefined,
  logger: PluginServiceLogger,
): ConversationModelSelection | undefined {
  if (!named) return undefined;
  const providerId = named.providerId?.trim();
  const modelId = named.modelId?.trim();
  const requestedEffort = named.thinking?.effort?.trim();
  if (!providerId || !modelId) return undefined;
  if (!config) {
    return {
      providerId,
      modelId,
      ...(requestedEffort ? { thinking: { effort: requestedEffort } } : {}),
    };
  }
  const catalog = listLocalRuntimeModels(config, undefined);
  const match = findEnabledCatalogEntry(catalog, providerId, modelId);
  if (!match) {
    logger.warn(
      {
        event: 'bunny_task_model_override_unavailable',
        requested: `${providerId}/${modelId}`,
      },
      'Requested per-task Bunny model is not available in the active catalog; falling back to default task model',
    );
    return undefined;
  }
  const effort = resolveValidatedEffort(match, requestedEffort, logger);
  return {
    providerId: match.providerId,
    modelId: match.modelId,
    ...(effort ? { thinking: { effort } } : {}),
  };
}

function findEnabledCatalogEntry(
  catalog: readonly ModelProviderModelEntry[],
  providerId: string,
  modelId: string,
): ModelProviderModelEntry | undefined {
  return catalog.find(
    (entry) =>
      entry.enabled && entry.providerId === providerId && entry.modelId === modelId,
  );
}

function resolveValidatedEffort(
  entry: ModelProviderModelEntry,
  requestedEffort: string | undefined,
  logger: PluginServiceLogger,
): string | undefined {
  if (!requestedEffort) return undefined;
  const supported = entry.effortOptions;
  if (supported && supported.length > 0 && !supported.includes(requestedEffort)) {
    logger.warn(
      {
        event: 'bunny_task_effort_override_unsupported',
        model: `${entry.providerId}/${entry.modelId}`,
        effort: requestedEffort,
      },
      'Requested per-task Bunny effort is unsupported by the model; using model default effort',
    );
    return undefined;
  }
  return requestedEffort;
}

/** Saving a task model checks what a task would run: a retired official model as its replacement. */
export function withTaskModelCheck(owners: BunnyTaskModelOwners, logger: PluginServiceLogger) {
  const check = owners.taskModelCheck;
  if (!check) return {};
  return {
    validateTaskModel: async (model: BunnyTaskModel) => {
      try {
        await check(bunnyTaskSelection(model, owners.modelConfig?.(), logger));
      } catch (error) {
        // Signing in is the user's state, not the model's: the dispatch on it says so then.
        if (error instanceof TaskModelLoginRequiredError) return;
        throw error;
      }
    },
  };
}

/**
 * The model a task Bunny dispatches runs on: a valid per-task model/effort override when named,
 * else the task model the user saved, else Apollo's `agent_config.bunny.default_task_model`
 * while the setting was never written at all, else the Runtime default; with the task default
 * effort when none was chosen (requirement 5.1). A task model the user saved, or cleared on
 * purpose, is never replaced by the remote default. Other assigners keep the model they named.
 */
export function bunnyTaskModel(
  bunny: Pick<BunnyService, 'taskModelState'>,
  owners: Pick<BunnyTaskModelOwners, 'modelConfig'>,
  logger: PluginServiceLogger,
  remote: () => BunnyRemoteModelDefaults | undefined,
) {
  return async (agentName: string, named: ConversationModelSelection | undefined) => {
    if (!isBunnyAgentName(agentName)) return named;
    const config = owners.modelConfig?.();
    const override = resolveBunnyTaskModelOverride(config, named, logger);
    if (override) {
      return config ? withBunnyTaskEffort(config, override, undefined, logger) : override;
    }
    const { stored, model } = await bunny.taskModelState();
    const selection = model ? bunnyTaskSelection(model, config, logger) : undefined;
    const requestedEffort = named?.thinking?.effort?.trim();
    if (!config) {
      if (requestedEffort && selection) {
        return { ...selection, thinking: { effort: requestedEffort } };
      }
      return selection;
    }
    // A task model the user saved — or cleared on purpose — is never replaced by a remote default;
    // only a setting that was never written at all may take Apollo's.
    const resolved = withBunnyTaskEffort(config, selection, stored ? undefined : remote(), logger);
    if (!requestedEffort || !resolved?.providerId || !resolved.modelId) {
      return resolved;
    }
    const catalog = listLocalRuntimeModels(config, undefined);
    const match = findEnabledCatalogEntry(catalog, resolved.providerId, resolved.modelId);
    const effort = match ? resolveValidatedEffort(match, requestedEffort, logger) : undefined;
    return effort ? { ...resolved, thinking: { effort } } : resolved;
  };
}
