import { logger } from '@mavis/shared/local-runtime-logging';

import type {
  DiscoveredModel,
  LocalCustomProviderConfig,
  LocalCustomProvidersConfig,
  LocalModelConfig,
  UserModelInputView,
} from '../contracts.js';
import { normalizeProviderIdentityBaseUrl } from '../provider-identity.js';
import type { ModelProviderServiceContext } from './service-context.js';

/** Saving and testing must stay responsive when the model list hangs. */
const LEARN_TIMEOUT_MS = 5_000;

type InputDeclaration = Pick<LocalModelConfig | UserModelInputView, 'modalities' | 'capabilities'>;

/** Any explicit statement counts, `support_image: false` included. */
function declaresImageInput(model: InputDeclaration | undefined): boolean {
  return (
    model?.modalities?.input !== undefined || model?.capabilities?.support_image !== undefined
  );
}

/** Models whose server listing can still tell something the user did not. */
function needsServerFacts(
  model: UserModelInputView,
  existing: LocalModelConfig | undefined,
): boolean {
  if (existing) return !declaresImageInput(model) && !declaresImageInput(existing);
  // An imported model already carries what its server listed.
  return model.configurationSource !== 'discovered';
}

/**
 * Fills what the user left open with what the server lists. A saved model only
 * learns its input modalities: new limits or efforts would change how it runs.
 */
function withServerFacts(
  model: UserModelInputView,
  existing: LocalModelConfig | undefined,
  discovered: DiscoveredModel | undefined,
): UserModelInputView {
  if (!discovered || !needsServerFacts(model, existing)) return model;
  const modalities =
    discovered.input && !declaresImageInput(model)
      ? { modalities: { ...model.modalities, input: [...discovered.input] } }
      : {};
  if (existing) return { ...model, ...modalities };
  return { ...model, ...modalities, ...learnedLimit(model, discovered), ...learnedEfforts(model, discovered) };
}

function learnedLimit(
  model: UserModelInputView,
  discovered: DiscoveredModel,
): Pick<UserModelInputView, 'limit'> {
  const typed = model.limit;
  // A listed window smaller than the typed output budget would contradict it.
  const listedContext =
    typed?.output !== undefined && (discovered.contextWindow ?? 0) < typed.output
      ? undefined
      : discovered.contextWindow;
  const context = typed?.context ?? listedContext;
  const listedOutput =
    context !== undefined && (discovered.maxOutputTokens ?? 0) > context
      ? undefined
      : discovered.maxOutputTokens;
  const output = typed?.output ?? listedOutput;
  if (context === typed?.context && output === typed?.output) return {};
  return {
    limit: {
      ...(context !== undefined ? { context } : {}),
      ...(output !== undefined ? { output } : {}),
    },
  };
}

function learnedEfforts(
  model: UserModelInputView,
  discovered: DiscoveredModel,
): Pick<UserModelInputView, 'effortOptions'> {
  if (
    !discovered.reasoningEfforts?.length ||
    model.effortOptions !== undefined ||
    model.reasoning === false ||
    model.thinkingConfig?.mode
  ) {
    return {};
  }
  return { effortOptions: [...discovered.reasoningEfforts] };
}

/** The server's model list, or nothing: learning never fails or stalls its caller. */
async function listServerModels(
  context: ModelProviderServiceContext,
  provider: LocalCustomProviderConfig,
): Promise<Map<string, DiscoveredModel>> {
  const discoverer = context.deps.discoverer;
  if (!discoverer) return new Map();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      discoverer.discover(context.discoveryTargetForProvider(provider)),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), LEARN_TIMEOUT_MS);
      }),
    ]);
    if (!result?.ok) return new Map();
    return new Map(result.models.map((model) => [model.modelId.trim(), model]));
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

/** Completes model inputs about to be saved; the caller's explicit values always win. */
export async function completeModelInputs(
  context: ModelProviderServiceContext,
  provider: LocalCustomProviderConfig,
  models: UserModelInputView[],
  existingModels?: Record<string, LocalModelConfig>,
): Promise<UserModelInputView[]> {
  const existingFor = (model: UserModelInputView) => existingModels?.[model.modelId?.trim()];
  if (!models.some((model) => needsServerFacts(model, existingFor(model)))) return models;
  const listed = await listServerModels(context, provider);
  if (listed.size === 0) return models;
  return models.map((model) =>
    withServerFacts(model, existingFor(model), listed.get(model.modelId?.trim())),
  );
}

/**
 * Drops server-listed limits and efforts of a new model, keeping what the user
 * typed. Undefined when the model has none, so there is nothing to retry.
 */
export function withoutServerParameters(
  completed: UserModelInputView,
  typed: UserModelInputView,
): UserModelInputView | undefined {
  const base = typed.configurationSource === 'discovered' ? undefined : typed;
  if (completed.limit === base?.limit && completed.effortOptions === base?.effortOptions) {
    return undefined;
  }
  const { limit: _limit, effortOptions: _efforts, defaultEffort: _default, ...rest } = completed;
  return {
    ...rest,
    ...(base?.limit ? { limit: base.limit } : {}),
    ...(base?.effortOptions ? { effortOptions: base.effortOptions } : {}),
    ...(base?.defaultEffort ? { defaultEffort: base.defaultEffort } : {}),
  };
}

/** After a successful test, saved models without an image declaration learn it from the server. */
export async function learnSavedModelInputs(
  context: ModelProviderServiceContext,
  providerId: string,
): Promise<void> {
  try {
    const providerKey = context.requireExistingProviderKey(providerId);
    const provider = context.deps.configGetter().custom_provider?.[providerKey];
    const undeclared = (candidate: LocalCustomProviderConfig | undefined) =>
      Object.entries(candidate?.models ?? {}).filter(([, model]) => !declaresImageInput(model));
    if (!provider || provider.kind === 'oauth' || undeclared(provider).length === 0) return;
    const listed = await listServerModels(context, provider);
    const learnable = (candidate: LocalCustomProviderConfig | undefined) =>
      undeclared(candidate).filter(([modelId]) => listed.get(modelId)?.input);
    if (learnable(provider).length === 0) return;
    await context.deps.updateByokConfig((draft) => {
      const tree = (draft.custom_provider ?? {}) as LocalCustomProvidersConfig;
      const latest = tree[providerKey];
      // The list describes the endpoint it came from, not one edited meanwhile.
      if (!latest || !sameEndpoint(latest, provider)) return;
      for (const [modelId, model] of learnable(latest)) {
        const input = listed.get(modelId)?.input;
        if (!input) continue;
        model.modalities = {
          ...model.modalities,
          input: [...input] as NonNullable<LocalModelConfig['modalities']>['input'],
        };
      }
      draft.custom_provider = tree as Record<string, unknown>;
    });
  } catch {
    // The test already has its own outcome, which this must not change.
    logger.warn(
      { event: 'model_provider_learn_inputs_failed' },
      'Saved models could not learn their input modalities',
    );
  }
}

function sameEndpoint(a: LocalCustomProviderConfig, b: LocalCustomProviderConfig): boolean {
  const left = a.options?.baseURL;
  const right = b.options?.baseURL;
  return (
    Boolean(left && right) &&
    normalizeProviderIdentityBaseUrl(left!) === normalizeProviderIdentityBaseUrl(right!)
  );
}
