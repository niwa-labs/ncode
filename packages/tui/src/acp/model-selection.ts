import {
  normalizeTuiEffortOptions,
  resolveTuiDefaultEffort,
} from '../application/model-effort.js';
import type { TuiModel, TuiSession } from '../runtime/port.js';

export interface TuiAcpModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
}

export interface TuiAcpModelThinkingMeta {
  readonly mode?: string;
  readonly defaultEffort?: string;
  readonly effortOptions?: readonly string[];
}

export interface TuiAcpModelMeta {
  readonly 'minimax-code/model': {
    readonly providerId: string;
    readonly modelId: string;
    readonly providerName?: string;
    readonly variant?: string;
    readonly contextLimit?: number;
    readonly thinking?: TuiAcpModelThinkingMeta;
  };
}

export interface TuiAcpModelCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly model: TuiModel;
  readonly selection: TuiAcpModelSelection;
  readonly efforts: readonly string[];
  readonly defaultEffort?: string;
  readonly meta: TuiAcpModelMeta;
}

export type TuiAcpSelectedCatalogResult =
  | { readonly kind: 'selected'; readonly entry: TuiAcpModelCatalogEntry }
  | { readonly kind: 'unadvertised' }
  | { readonly kind: 'empty' };

export function normalizeModelVariant(variant: string | undefined): string | undefined {
  return variant === 'none-thinking' ? '' : variant;
}

export function advertisedModelVariants(model: TuiModel): Array<string | undefined> {
  const raw = model.supportedVariants?.length
    ? model.supportedVariants
    : model.variant !== undefined
      ? [model.variant]
      : [];
  const unique = Array.from(new Set(raw.map((variant) => normalizeModelVariant(variant))));
  const mode = model.thinkingConfig?.mode;
  if (mode === 'forced_on') {
    const filtered = unique.filter((variant) => variant !== '');
    return filtered.length > 0 ? filtered : ['thinking'];
  }
  if (mode === 'forced_off') {
    const filtered = unique.filter((variant) => variant !== 'thinking');
    return filtered.length > 0 ? filtered : [''];
  }
  if (mode === 'hidden') {
    const filtered = unique.filter((variant) => variant !== '' && variant !== 'thinking');
    return filtered.length > 0 ? filtered : [normalizeModelVariant(model.variant)];
  }
  return unique.length > 0 ? unique : [undefined];
}

export function modelSupportsVariant(model: TuiModel, variant: string | undefined): boolean {
  const normalized = normalizeModelVariant(variant);
  const variants = advertisedModelVariants(model);
  return normalized === undefined
    ? variants.length === 1 || variants.includes(undefined)
    : variants.includes(normalized);
}

export function formatAcpModelId(
  selection: TuiAcpModelSelection,
  includeVariant: boolean,
): string {
  const base = `${selection.providerId}/${selection.modelId}`;
  if (!includeVariant || selection.variant === undefined) return base;
  const normalized = normalizeModelVariant(selection.variant);
  const suffix = normalized === '' ? 'none-thinking' : normalized;
  return `${base}#${suffix}`;
}

export function parseLegacyModelConfigValue(value: string): TuiAcpModelSelection | undefined {
  if (!value.startsWith('m:')) return undefined;
  const [prefix, provider, model, variantKind, variant, ...extra] = value.split(':');
  if (
    prefix !== 'm' ||
    !provider ||
    !model ||
    (variantKind !== 'u' && variantKind !== 'v') ||
    (variantKind === 'u' && variant !== undefined) ||
    (variantKind === 'v' && variant === undefined) ||
    extra.length > 0
  ) {
    throw new Error(`Invalid model config value: ${value}`);
  }
  try {
    return {
      providerId: decodeURIComponent(provider),
      modelId: decodeURIComponent(model),
      ...(variantKind === 'v' ? { variant: decodeURIComponent(variant ?? '') } : {}),
    };
  } catch {
    throw new Error(`Invalid model config value: ${value}`);
  }
}

export function buildAcpModelCatalog(models: readonly TuiModel[]): TuiAcpModelCatalogEntry[] {
  const seen = new Set<string>();
  const catalog: TuiAcpModelCatalogEntry[] = [];
  for (const model of models) {
    const variants = advertisedModelVariants(model);
    const hasMultipleVariants = variants.length > 1;
    for (const variant of variants) {
      const selection: TuiAcpModelSelection = {
        providerId: model.providerId,
        modelId: model.modelId,
        ...(variant !== undefined ? { variant } : {}),
      };
      const id = formatAcpModelId(selection, hasMultipleVariants);
      if (seen.has(id)) continue;
      seen.add(id);

      const suppressEffort =
        model.thinkingConfig?.mode === 'forced_off' ||
        (model.thinkingConfig?.mode === 'switchable' && variant === '') ||
        (hasMultipleVariants && variant === '');
      const efforts = suppressEffort ? [] : normalizeTuiEffortOptions(model.effortOptions);
      const defaultEffort = efforts.length > 0 ? resolveTuiDefaultEffort(model) : undefined;
      const thinking: TuiAcpModelThinkingMeta | undefined =
        model.thinkingConfig?.mode || efforts.length > 0
          ? {
              ...(model.thinkingConfig?.mode ? { mode: model.thinkingConfig.mode } : {}),
              ...(defaultEffort ? { defaultEffort } : {}),
              ...(efforts.length > 0 ? { effortOptions: efforts } : {}),
            }
          : undefined;
      const displayName = model.displayName ?? model.modelId;
      const name = hasMultipleVariants && variant ? `${displayName} · ${variant}` : displayName;
      const description = formatModelDescription(model, efforts);

      catalog.push({
        id,
        name,
        ...(description ? { description } : {}),
        model,
        selection,
        efforts,
        ...(defaultEffort ? { defaultEffort } : {}),
        meta: {
          'minimax-code/model': {
            providerId: model.providerId,
            modelId: model.modelId,
            ...(model.providerName ? { providerName: model.providerName } : {}),
            ...(variant !== undefined ? { variant } : {}),
            ...(model.contextLimit !== undefined ? { contextLimit: model.contextLimit } : {}),
            ...(thinking ? { thinking } : {}),
          },
        },
      });
    }
  }
  return catalog;
}

export function resolveSelectedCatalogEntry(
  session: TuiSession,
  models: readonly TuiModel[],
  catalog: readonly TuiAcpModelCatalogEntry[] = buildAcpModelCatalog(models),
): TuiAcpSelectedCatalogResult {
  if (catalog.length === 0) return { kind: 'empty' };
  if (session.model?.providerId && session.model.modelId) {
    const matched = matchCatalogEntry(
      catalog,
      session.model.providerId,
      session.model.modelId,
      session.model.variant,
      session.model.variant !== undefined,
    );
    return matched ? { kind: 'selected', entry: matched } : { kind: 'unadvertised' };
  }
  const selected = models.find((model) => model.selected);
  if (selected) {
    const matched = matchCatalogEntry(
      catalog,
      selected.providerId,
      selected.modelId,
      selected.variant,
      false,
    );
    if (matched) return { kind: 'selected', entry: matched };
  }
  return catalog.length === 1 && catalog[0]
    ? { kind: 'selected', entry: catalog[0] }
    : { kind: 'empty' };
}

export function resolveEffectiveCatalogEntry(
  session: TuiSession,
  models: readonly TuiModel[],
  catalog: readonly TuiAcpModelCatalogEntry[] = buildAcpModelCatalog(models),
): TuiAcpSelectedCatalogResult {
  const resolved = resolveSelectedCatalogEntry(session, models, catalog);
  if (resolved.kind !== 'empty' || catalog.length === 0) return resolved;
  const fallback = catalog[0];
  return fallback ? { kind: 'selected', entry: fallback } : { kind: 'empty' };
}

export function resolveAcpModelSelection(
  models: readonly TuiModel[],
  rawValue: string,
): TuiAcpModelCatalogEntry | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed) throw new Error('Model selection cannot be empty.');
  const catalog = buildAcpModelCatalog(models);

  const legacy = parseLegacyModelConfigValue(trimmed);
  if (legacy) {
    return matchCatalogEntry(
      catalog,
      legacy.providerId,
      legacy.modelId,
      legacy.variant,
      legacy.variant !== undefined,
    );
  }

  const exact = catalog.find((entry) => entry.id === trimmed);
  if (exact) return exact;

  const slashIndex = trimmed.indexOf('/');
  if (slashIndex === 0 || slashIndex === trimmed.length - 1) {
    throw new Error(`Invalid model config value: ${rawValue}`);
  }
  if (slashIndex > 0) {
    const providerId = trimmed.slice(0, slashIndex);
    const remainder = trimmed.slice(slashIndex + 1);
    const { modelId, variant, hasVariant } = splitModelVariant(remainder, rawValue);
    if (!providerId || !modelId) {
      throw new Error(`Invalid model config value: ${rawValue}`);
    }
    return matchCatalogEntry(catalog, providerId, modelId, variant, hasVariant);
  }

  const { modelId, variant, hasVariant } = splitModelVariant(trimmed, rawValue);
  if (!modelId) throw new Error(`Invalid model config value: ${rawValue}`);
  const matchingProviders = Array.from(
    new Set(
      catalog
        .filter((entry) => entry.selection.modelId === modelId)
        .map((entry) => entry.selection.providerId),
    ),
  );
  if (matchingProviders.length > 1) {
    const qualified = matchingProviders.map((provider) => `${provider}/${modelId}`).join(', ');
    throw new Error(`Ambiguous model selection '${modelId}'; specify a provider (${qualified}).`);
  }
  const [providerId] = matchingProviders;
  if (!providerId) return undefined;
  return matchCatalogEntry(catalog, providerId, modelId, variant, hasVariant);
}

function splitModelVariant(
  value: string,
  original: string,
): { readonly modelId: string; readonly variant?: string; readonly hasVariant: boolean } {
  const hashIndex = value.lastIndexOf('#');
  if (hashIndex === -1) return { modelId: value, hasVariant: false };
  const modelId = value.slice(0, hashIndex);
  const rawVariant = value.slice(hashIndex + 1);
  if (!modelId || !rawVariant) {
    throw new Error(`Invalid model config value: ${original}`);
  }
  const normalized = normalizeModelVariant(rawVariant);
  return {
    modelId,
    ...(normalized !== undefined ? { variant: normalized } : {}),
    hasVariant: true,
  };
}

function matchCatalogEntry(
  catalog: readonly TuiAcpModelCatalogEntry[],
  providerId: string,
  modelId: string,
  variant: string | undefined,
  explicitVariant: boolean,
): TuiAcpModelCatalogEntry | undefined {
  const candidates = catalog.filter(
    (entry) => entry.selection.providerId === providerId && entry.selection.modelId === modelId,
  );
  if (candidates.length === 0) return undefined;
  const normalized = normalizeModelVariant(variant);
  if (explicitVariant) {
    return candidates.find((entry) => entry.selection.variant === normalized);
  }
  if (normalized !== undefined) {
    const matched = candidates.find((entry) => entry.selection.variant === normalized);
    if (matched) return matched;
  }
  const modelDefault = normalizeModelVariant(candidates[0]?.model.variant);
  if (modelDefault !== undefined) {
    const matched = candidates.find((entry) => entry.selection.variant === modelDefault);
    if (matched) return matched;
  }
  return candidates[0];
}

function formatModelDescription(model: TuiModel, efforts: readonly string[]): string | undefined {
  const parts: string[] = [];
  const providerName = model.providerName?.trim();
  if (providerName) parts.push(providerName);
  if (efforts.length > 0) parts.push(`efforts: ${efforts.join('/')}`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
