const ENV_VAR_REFERENCE_PATTERN = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

export interface ResolveProviderSecretInput {
  readonly field: string;
  readonly provider: string;
  readonly value: unknown;
  readonly env?: NodeJS.ProcessEnv;
}

export type ProviderSecretInspection =
  | { readonly configured: false }
  | {
      readonly configured: true;
      readonly source: 'env' | 'plaintext';
      readonly secret?: string;
    };

export function extractEnvVarReference(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return ENV_VAR_REFERENCE_PATTERN.exec(value.trim())?.[1];
}

export function isEnvVarReference(value: unknown): boolean {
  return extractEnvVarReference(value) !== undefined;
}

export function resolveProviderSecret(input: ResolveProviderSecretInput): string | undefined {
  const { field, provider, value } = input;
  if (value == null) return undefined;
  if (typeof value !== 'string') {
    throw new Error(
      `Provider "${provider}": ${field} must be a string or a \`\${NAME}\` environment variable reference, received ${describeType(value)}.`,
    );
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const envName = extractEnvVarReference(trimmed);
  if (!envName) return trimmed;
  const resolved = (input.env ?? process.env)[envName]?.trim();
  if (!resolved) {
    throw new Error(
      `Provider "${provider}": ${field} references environment variable "${envName}", which is not set.`,
    );
  }
  return resolved;
}

export function inspectProviderSecret(
  input: ResolveProviderSecretInput,
): ProviderSecretInspection {
  if (!(typeof input.value === 'string' && input.value.trim().length > 0)) {
    return { configured: false };
  }
  const source = isEnvVarReference(input.value) ? 'env' : 'plaintext';
  try {
    const secret = resolveProviderSecret(input);
    return {
      configured: true,
      source,
      ...(secret ? { secret } : {}),
    };
  } catch {
    return { configured: true, source };
  }
}

function describeType(value: unknown): string {
  return Array.isArray(value) ? 'a list' : `a ${typeof value}`;
}
