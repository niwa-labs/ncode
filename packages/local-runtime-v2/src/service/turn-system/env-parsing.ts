export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const VALID_EFFORTS: ReadonlySet<ReasoningEffort> = new Set<ReasoningEffort>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

/** Parses an explicit boolean env var (`1/true/on/yes` -> `true`, `0/false/off/no` -> `false`, else `undefined`). */
export function parseOptionalBoolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  return undefined;
}

/** Parses a boolean env var; returns `true` only for `1`/`true`/`on`/`yes` (case-insensitive). */
export function parseBoolEnv(value: string | undefined): boolean {
  return parseOptionalBoolEnv(value) === true;
}

/** Returns true iff `value` is a non-empty string of ASCII decimal digits (`0`-`9`). Zero regexes. */
export function isAsciiDigitsOnly(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

/**
 * Parses an unsigned decimal integer env var with optional inclusive bounds (`min` defaults to `1`).
 * Rejects non-digit strings, decimals, negative numbers, and out-of-range values.
 */
export function parsePositiveIntEnv(
  value: string | undefined,
  opts?: { readonly min?: number; readonly max?: number },
): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!isAsciiDigitsOnly(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return undefined;
  const min = opts?.min ?? 1;
  if (parsed < min) return undefined;
  if (opts?.max !== undefined && parsed > opts.max) return undefined;
  return parsed;
}

/** Normalizes a reasoning effort string against `VALID_EFFORTS`, returning `undefined` when invalid. */
export function normalizeEffort(value: string | undefined): ReasoningEffort | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  return VALID_EFFORTS.has(normalized as ReasoningEffort)
    ? (normalized as ReasoningEffort)
    : undefined;
}
