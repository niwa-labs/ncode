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

const MAINLAND_CHINA_TIME_ZONES: ReadonlySet<string> = new Set([
  'asia/shanghai',
  'asia/chongqing',
  'asia/chungking',
  'asia/harbin',
  'asia/urumqi',
  'asia/kashgar',
  'prc',
]);

/**
 * Returns true when an IANA timezone name identifies Mainland China (`cn`).
 * Hong Kong, Macau, Taipei, Singapore, and other UTC+8 zones outside Mainland
 * China map to the Global (`en`) region.
 */
export function isMainlandChinaTimeZone(timeZone: string | undefined): boolean {
  if (!timeZone) return false;
  const normalized = timeZone.trim().replace(/^:+/u, '').toLowerCase();
  return MAINLAND_CHINA_TIME_ZONES.has(normalized);
}

/**
 * Detect the active IANA timezone name from an explicit `TZ` override or the
 * host runtime's `Intl.DateTimeFormat` configuration.
 */
export function detectSystemTimeZone(
  env: EnvRecord | undefined = typeof process !== 'undefined' ? process.env : undefined,
): string | undefined {
  const envTz = env?.TZ?.trim();
  if (envTz) return envTz;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the default MiniMax region from a timezone identifier: Mainland China
 * timezones default to `'cn'`, everywhere else defaults to `'en'` (Global).
 */
export function detectDefaultRegionFromTimeZone(
  timeZone: string | undefined = detectSystemTimeZone(),
): 'cn' | 'en' {
  return isMainlandChinaTimeZone(timeZone) ? 'cn' : 'en';
}

/**
 * Resolve the default MiniMax region for an environment using its `TZ` or the
 * host timezone.
 */
export function detectDefaultRegion(env?: EnvRecord): 'cn' | 'en' {
  return detectDefaultRegionFromTimeZone(detectSystemTimeZone(env));
}
