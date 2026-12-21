export type ProviderAuthMode = 'managed-login' | 'api-key' | 'oauth';

export type ProviderAuthModeSource = 'explicit' | 'inferred-managed-base-url' | 'default-api-key';

export interface ResolveProviderAuthModeInput {
  authMode?: unknown;
  baseURL?: unknown;
  /** Suppress only the trusted-host warning; the URL is still reported as unmanaged. */
  allowManagedBaseURLOverride?: boolean;
}

export interface ResolvedProviderAuthMode {
  authMode: ProviderAuthMode;
  source: ProviderAuthModeSource;
  managedBaseURL: boolean;
  warnings: string[];
}

const MANAGED_PROVIDER_HOSTS = [
  'code.minimax.io',
  'code.minimax.cn',
  'agent.minimax.io',
  'agent.minimax.cn',
  // Retain the historical China origin so existing user config migrates as managed.
  'agent.minimaxi.com',
] as const;

const MANAGED_PROVIDER_ORIGINS = new Set(MANAGED_PROVIDER_HOSTS.map((host) => `https://${host}`));

export type UnifiedModelProviderKind = 'minimax-managed' | 'minimax-api-key' | 'oauth' | 'custom';

export interface ResolveCustomProviderKindInput {
  providerKey?: string;
  baseURL?: unknown;
  kind?: unknown;
  authMode?: unknown;
}

export interface ResolveBuiltinProviderKindInput {
  authMode?: unknown;
  baseURL?: unknown;
  usesMinimaxApiKeyRoute?: boolean;
}

/** Recognizes generated MiniMax aliases (both prefixed and bare keys), including dangling refs, while preserving custom endpoints. */
export function isLegacyManagedMinimaxProvider(providerId: string, baseURL?: string): boolean {
  return (
    /^(?:custom_provider:)?minimax-legacy(?:-\d+)?$/u.test(providerId) &&
    (!baseURL || isManagedProviderBaseUrl(baseURL))
  );
}

/**
 * Unified custom-provider kind resolution shared by model catalogs and
 * content-safety routing so `list-models.ts` and `catalog.ts` never disagree.
 */
export function resolveCustomProviderKind(
  input: ResolveCustomProviderKindInput,
): UnifiedModelProviderKind {
  if (input.kind === 'oauth' || input.authMode === 'oauth') return 'oauth';
  const baseURL = typeof input.baseURL === 'string' ? input.baseURL.trim() : undefined;
  if (input.providerKey && isLegacyManagedMinimaxProvider(input.providerKey, baseURL)) {
    return 'minimax-managed';
  }
  if (input.authMode === 'managed-login') return 'minimax-managed';
  return 'custom';
}

/**
 * Unified built-in provider kind resolution shared by model catalogs and
 * content-safety routing.
 */
export function resolveBuiltinProviderKind(
  input: ResolveBuiltinProviderKindInput,
): UnifiedModelProviderKind {
  const authMode = resolveProviderAuthMode({
    authMode: input.authMode,
    baseURL: input.baseURL,
  }).authMode;
  if (authMode === 'oauth') return 'oauth';
  return authMode === 'managed-login' && !input.usesMinimaxApiKeyRoute
    ? 'minimax-managed'
    : 'minimax-api-key';
}

export function isManagedProviderBaseUrl(baseURL: string): boolean {
  try {
    const parsed = new URL(baseURL);
    // URL credentials change the authority string the user intended to trust.
    // Treat them as untrusted even when the host portion matches an allowlisted
    // managed MiniMax origin, matching the preview opencode plugin contract.
    if (parsed.username || parsed.password) return false;
    return MANAGED_PROVIDER_ORIGINS.has(parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

function parseExplicitAuthMode(value: unknown): ProviderAuthMode | undefined {
  if (value !== 'managed-login' && value !== 'api-key' && value !== 'oauth') return undefined;
  return value;
}

export function resolveProviderAuthMode(
  input: ResolveProviderAuthModeInput | undefined,
): ResolvedProviderAuthMode {
  const baseURL = typeof input?.baseURL === 'string' ? input.baseURL.trim() : '';
  const managedBaseURL = baseURL.length > 0 && isManagedProviderBaseUrl(baseURL);
  const explicitAuthMode = parseExplicitAuthMode(input?.authMode);
  const warnings: string[] = [];

  if (typeof input?.authMode === 'string' && !explicitAuthMode) {
    warnings.push(
      `Unknown provider authMode "${input.authMode}"; falling back to compatibility resolution.`,
    );
  }

  if (explicitAuthMode) {
    if (
      explicitAuthMode === 'managed-login' &&
      baseURL.length > 0 &&
      !managedBaseURL &&
      !input?.allowManagedBaseURLOverride
    ) {
      warnings.push(
        'Provider authMode is managed-login but baseURL is not a known managed MiniMax host.',
      );
    }
    return {
      authMode: explicitAuthMode,
      source: 'explicit',
      managedBaseURL,
      warnings,
    };
  }

  if (managedBaseURL) {
    warnings.push(
      'Provider authMode is inferred from a managed MiniMax baseURL; set options.authMode: managed-login to make this explicit.',
    );
    return {
      authMode: 'managed-login',
      source: 'inferred-managed-base-url',
      managedBaseURL,
      warnings,
    };
  }

  return {
    authMode: 'api-key',
    source: 'default-api-key',
    managedBaseURL,
    warnings,
  };
}
