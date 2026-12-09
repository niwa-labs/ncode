import { createHash, type Hash } from 'node:crypto';

const UTF8_CHUNK_CODE_UNITS = 8 * 1_024;

/** Native SHA-256 with bounded batching and independent UTF-8 update boundaries. */
export class IncrementalSha256 {
  private readonly hash = createHash('sha256');
  private finalized = false;
  private pending = '';

  update(value: string): void {
    if (this.finalized) throw new Error('SHA-256 digest is already finalized.');
    let offset = 0;
    while (offset < value.length) {
      const end = safeUtf8ChunkEnd(value, offset);
      let chunk = value.slice(offset, end);
      // Each update encodes separately. A trailing high surrogate must not pair
      // with a low surrogate supplied by a later update when we batch strings.
      if (isHighSurrogate(chunk.charCodeAt(chunk.length - 1))) {
        chunk = `${chunk.slice(0, -1)}\ufffd`;
      }
      if (this.pending.length + chunk.length > UTF8_CHUNK_CODE_UNITS) this.flush();
      this.pending += chunk;
      if (this.pending.length === UTF8_CHUNK_CODE_UNITS) this.flush();
      offset = end;
    }
  }

  digestHex(): string {
    return this.finish().digest('hex');
  }

  digestBase64Url(): string {
    return this.finish().digest('base64url');
  }

  private finish(): Hash {
    if (this.finalized) throw new Error('SHA-256 digest is already finalized.');
    this.flush();
    this.finalized = true;
    return this.hash;
  }

  private flush(): void {
    if (this.pending.length === 0) return;
    this.hash.update(this.pending, 'utf8');
    this.pending = '';
  }
}

function safeUtf8ChunkEnd(value: string, offset: number): number {
  let end = Math.min(value.length, offset + UTF8_CHUNK_CODE_UNITS);
  const last = value.charCodeAt(end - 1);
  const next = value.charCodeAt(end);
  if (end < value.length && isHighSurrogate(last) && isLowSurrogate(next)) end -= 1;
  return end;
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff;
}

export interface IncrementalHistoryHasher {
  push(message: unknown): void;
  digest(): string;
}

/**
 * Incrementally hashes a history array (`[m0,m1,...]`) into `sha256:<hex>`
 * without allocating a single whole-array `JSON.stringify` string, respecting
 * `toJSON()` and streaming individual values when `JSON.stringify` hits V8's
 * string length limit.
 */
export function createIncrementalHistoryHasher(): IncrementalHistoryHasher {
  const hash = new IncrementalSha256();
  let count = 0;
  let finalized = false;
  hash.update('[');
  return {
    push(message: unknown): void {
      if (finalized) throw new Error('History hasher is already finalized.');
      if (count > 0) hash.update(',');
      writeJsonValueToHash(hash, message, String(count), new Set<object>(), true);
      count += 1;
    },
    digest(): string {
      if (finalized) throw new Error('History hasher is already finalized.');
      finalized = true;
      hash.update(']');
      return `sha256:${hash.digestHex()}`;
    },
  };
}

export function hashHistoryMessages(messages: readonly unknown[]): string {
  const hasher = createIncrementalHistoryHasher();
  for (const message of messages) {
    hasher.push(message);
  }
  return hasher.digest();
}

function writeJsonValueToHash(
  hash: IncrementalSha256,
  value: unknown,
  key: string,
  ancestors: Set<object>,
  inArray: boolean,
  allowToJson: boolean = true,
): boolean {
  if (allowToJson && hasCallableToJson(value)) {
    const resolved = value.toJSON(key);
    return writeJsonValueToHash(hash, resolved, '', ancestors, inArray, false);
  }
  if (value === null) {
    hash.update('null');
    return true;
  }
  const kind = typeof value;
  if (kind === 'undefined' || kind === 'symbol' || kind === 'function') {
    if (inArray) {
      hash.update('null');
      return true;
    }
    return false;
  }
  if (kind === 'boolean' || kind === 'number' || kind === 'string') {
    if (kind === 'string' && (value as string).length > UTF8_CHUNK_CODE_UNITS) {
      writeChunkedJsonString(hash, value as string);
      return true;
    }
    hash.update(JSON.stringify(value));
    return true;
  }
  if (kind === 'bigint') {
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  // Fast path: stringify one element at a time; fall back to streaming walk on RangeError.
  if (ancestors.size === 0) {
    try {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) {
        if (inArray) {
          hash.update('null');
          return true;
        }
        return false;
      }
      hash.update(serialized);
      return true;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  const obj = value as object;
  if (obj instanceof Number || obj instanceof String || obj instanceof Boolean) {
    return writeJsonValueToHash(hash, obj.valueOf(), '', ancestors, inArray);
  }
  if (ancestors.has(obj)) {
    throw new TypeError('Converting circular structure to JSON');
  }
  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      hash.update('[');
      for (let index = 0; index < obj.length; index += 1) {
        if (index > 0) hash.update(',');
        writeJsonValueToHash(hash, obj[index], String(index), ancestors, true);
      }
      hash.update(']');
      return true;
    }
    const record = obj as Record<string, unknown>;
    hash.update('{');
    let emitted = 0;
    for (const propKey of Object.keys(record)) {
      const raw = record[propKey];
      const resolved = hasCallableToJson(raw) ? raw.toJSON(propKey) : raw;
      if (resolved === undefined || typeof resolved === 'symbol' || typeof resolved === 'function') {
        continue;
      }
      if (emitted > 0) hash.update(',');
      hash.update(`${JSON.stringify(propKey)}:`);
      writeJsonValueToHash(hash, resolved, '', ancestors, false, false);
      emitted += 1;
    }
    hash.update('}');
    return true;
  } finally {
    ancestors.delete(obj);
  }
}

function writeChunkedJsonString(hash: IncrementalSha256, text: string): void {
  hash.update('"');
  let offset = 0;
  while (offset < text.length) {
    const end = safeUtf8ChunkEnd(text, offset);
    const escaped = JSON.stringify(text.slice(offset, end));
    hash.update(escaped.slice(1, -1));
    offset = end;
  }
  hash.update('"');
}

function hasCallableToJson(value: unknown): value is { toJSON(key: string): unknown } {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'toJSON' in value &&
    typeof Reflect.get(value, 'toJSON') === 'function'
  );
}
