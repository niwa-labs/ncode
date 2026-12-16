export type EnvRecord = Readonly<Record<string, string | undefined>>;

/**
 * Read an environment variable preferring the primary `NCODE_*` key and falling
 * back to one or more legacy (`MINIMAX_*`, `MCODE_*`, `MAVIS_*`, `ARCHON_*`) keys.
 *
 * Returns the first raw value that is defined and non-empty after trimming.
 */
export function readNcodeEnv(
  env: EnvRecord | undefined,
  primary: string,
  ...fallbacks: readonly string[]
): string | undefined {
  if (!env) return undefined;
  for (const key of [primary, ...fallbacks]) {
    const raw = env[key];
    if (raw !== undefined && raw.trim() !== '') return raw;
  }
  return undefined;
}

/**
 * Same as {@link readNcodeEnv}, returning the trimmed string or `undefined`.
 */
export function readTrimmedNcodeEnv(
  env: EnvRecord | undefined,
  primary: string,
  ...fallbacks: readonly string[]
): string | undefined {
  const raw = readNcodeEnv(env, primary, ...fallbacks);
  return raw === undefined ? undefined : raw.trim();
}

/**
 * Same as {@link readNcodeEnv}, also reporting which environment variable key
 * supplied the value (useful for validation error messages).
 */
export function readNcodeEnvWithKey(
  env: EnvRecord | undefined,
  primary: string,
  ...fallbacks: readonly string[]
): { readonly key: string; readonly value: string } | undefined {
  if (!env) return undefined;
  for (const key of [primary, ...fallbacks]) {
    const raw = env[key];
    if (raw !== undefined && raw.trim() !== '') return { key, value: raw };
  }
  return undefined;
}

/**
 * Read an environment variable preferring the primary key where an explicit empty
 * string (`""`) is distinct from `undefined`.
 */
export function readDefinedNcodeEnv(
  env: EnvRecord | undefined,
  primary: string,
  ...fallbacks: readonly string[]
): string | undefined {
  if (!env) return undefined;
  for (const key of [primary, ...fallbacks]) {
    if (env[key] !== undefined) return env[key];
  }
  return undefined;
}
