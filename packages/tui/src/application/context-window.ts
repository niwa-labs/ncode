const BINARY_K = 1_024;
const BINARY_M = BINARY_K * BINARY_K;

/** Short label for a context size: 400000 is 400K, and both 1000000 and 1048576 are 1M. */
export function formatContextWindow(value: number): string {
  if (value < 1_000) return String(value);
  const binary = value % 1_000 !== 0 && value % BINARY_K === 0;
  const million = binary ? BINARY_M : 1_000_000;
  const thousand = binary ? BINARY_K : 1_000;
  const thousands = Math.round(value / thousand);
  if (value >= million || thousands * thousand >= million) {
    return `${Number((value / million).toFixed(1))}M`;
  }
  return `${thousands}K`;
}

export function normalizeContextWindowOptions(values: readonly number[] | undefined): number[] {
  return [...new Set(values ?? [])].filter((value) => Number.isSafeInteger(value) && value > 0);
}
