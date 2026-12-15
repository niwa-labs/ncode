export interface StableJsonOptions {
  /**
   * Optional predicate to omit specific object keys during serialization.
   * Receives the key name and the owning object record.
   */
  readonly omitObjectKeys?: (
    key: string,
    record: Readonly<Record<string, unknown>>,
  ) => boolean;
}

function serializeStableJson(
  value: unknown,
  omitObjectKeys: StableJsonOptions['omitObjectKeys'],
  seen: WeakSet<object>,
): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const t = typeof value;
  if (t === 'boolean' || t === 'number') {
    return t === 'boolean' || Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  }
  if (t === 'string') return JSON.stringify(value);
  if (t === 'bigint') return JSON.stringify(String(value));
  if (t !== 'object') return 'null';

  const obj = value as object;
  if (seen.has(obj)) return '"[circular]"';
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return `[${obj.map((item) => serializeStableJson(item, omitObjectKeys, seen)).join(',')}]`;
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    const parts: string[] = [];
    for (const key of keys) {
      if (omitObjectKeys?.(key, rec)) continue;
      const entry = rec[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${serializeStableJson(entry, omitObjectKeys, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Canonical deterministic JSON serializer with recursively sorted object keys.
 * Guarantees byte-identical output regardless of JS property insertion order,
 * handles circular references safely, and supports selective key omission.
 */
export function stableJson(value: unknown, options?: StableJsonOptions): string {
  return serializeStableJson(value, options?.omitObjectKeys, new WeakSet<object>());
}
