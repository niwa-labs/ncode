import { Buffer } from 'node:buffer';

const DEFAULT_SERIALIZATION_ERROR = 'Context footprint input must be JSON serializable.';
const STRING_MEASURE_CHUNK_CHARS = 64 * 1_024;
const NULL_JSON_BYTES = 4; // "null"

/**
 * Computes the exact UTF-8 byte length of `JSON.stringify(messages)` one
 * message at a time so multi-hundred-MB image histories never allocate a
 * single whole-array JSON string (avoiding V8 `RangeError: Invalid string length`).
 *
 * If an individual message still exceeds V8's string limit, falls back to
 * streaming recursive UTF-8 JSON byte measurement over its structure.
 */
export function measureMessagesSerializedBytes(
  messages: readonly unknown[],
  errorMessage: string = DEFAULT_SERIALIZATION_ERROR,
): number {
  if (messages.length === 0) return 2; // "[]"
  let bytes = 2 + (messages.length - 1); // "[" + "," * (n - 1) + "]"
  for (let index = 0; index < messages.length; index += 1) {
    bytes += measureArrayElementBytes(messages[index], errorMessage);
  }
  return bytes;
}

/**
 * Computes the exact UTF-8 byte length of
 * `JSON.stringify({ systemPrompt, tools, messages })` without stringifying the
 * entire message list at once.
 */
export function measureRequestSerializedBytes(
  input: {
    readonly systemPrompt?: string;
    readonly tools?: readonly unknown[];
    readonly messages: readonly unknown[];
  },
  errorMessage: string = DEFAULT_SERIALIZATION_ERROR,
): number {
  const systemPromptBytes = measureJsonValueBytes(input.systemPrompt ?? '', errorMessage);
  const toolsBytes = measureJsonValueBytes(input.tools ?? [], errorMessage);
  const messagesBytes = measureMessagesSerializedBytes(input.messages, errorMessage);
  // {"systemPrompt":<sp>,"tools":<tools>,"messages":<messages>}
  return (
    Buffer.byteLength('{"systemPrompt":,"tools":,"messages":}', 'utf8') +
    systemPromptBytes +
    toolsBytes +
    messagesBytes
  );
}

/**
 * Computes the exact UTF-8 byte length of `JSON.stringify(record)` without
 * requiring a single contiguous JSON string for large `messages`/`input` arrays.
 */
export function measureObjectSerializedBytes(
  record: Record<string, unknown>,
  errorMessage: string = DEFAULT_SERIALIZATION_ERROR,
): number {
  const ancestors = new Set<object>([record]);
  let bytes = 2; // "{}"
  let emitted = 0;
  for (const key of Object.keys(record)) {
    const raw = record[key];
    if (raw === undefined || typeof raw === 'symbol') continue;
    if (typeof raw === 'function' && !hasCallableToJson(raw)) continue;
    const valueBytes =
      (key === 'messages' || key === 'input') && Array.isArray(raw)
        ? measureMessagesSerializedBytes(raw, errorMessage)
        : measurePropertyValueBytes(raw, key, ancestors, errorMessage);
    if (valueBytes === undefined) continue;
    if (emitted > 0) bytes += 1; // ","
    bytes += measureStringJsonBytes(key) + 1 + valueBytes; // "<key>":<val>
    emitted += 1;
  }
  return bytes;
}

/**
 * Computes the exact UTF-8 byte length of `JSON.stringify(value)` with
 * streaming fallback on `RangeError`. Throws `TypeError(errorMessage)` when
 * `value` is not JSON-serializable (matching fail-closed behavior).
 */
export function measureJsonValueBytes(
  value: unknown,
  errorMessage: string = DEFAULT_SERIALIZATION_ERROR,
): number {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new TypeError('value is undefined');
    }
    return Buffer.byteLength(serialized, 'utf8');
  } catch (cause) {
    if (cause instanceof RangeError) {
      const measured = measureValueStreaming(value, '', new Set<object>(), errorMessage);
      if (measured === undefined) {
        throw new TypeError(errorMessage, { cause });
      }
      return measured;
    }
    throw new TypeError(errorMessage, { cause });
  }
}

function measureArrayElementBytes(value: unknown, errorMessage: string): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? NULL_JSON_BYTES : Buffer.byteLength(serialized, 'utf8');
  } catch (cause) {
    if (cause instanceof RangeError) {
      const measured = measureValueStreaming(value, '', new Set<object>(), errorMessage);
      return measured ?? NULL_JSON_BYTES;
    }
    throw new TypeError(errorMessage, { cause });
  }
}

function measurePropertyValueBytes(
  value: unknown,
  key: string,
  ancestors: Set<object>,
  errorMessage: string,
): number | undefined {
  if (typeof value === 'object' && value !== null && ancestors.has(value)) {
    throw new TypeError(errorMessage, {
      cause: new TypeError('Converting circular structure to JSON'),
    });
  }
  // Fast path: stringify the property value directly (honors custom `toJSON(key)` via key wrapper
  // when needed, or direct stringify when there is no custom `toJSON`).
  if (hasCallableToJson(value)) {
    const resolved = invokeToJson(value, key, errorMessage);
    if (resolved === undefined || typeof resolved === 'symbol' || typeof resolved === 'function') {
      return undefined;
    }
    return measureResolvedValueBytes(resolved, ancestors, errorMessage);
  }
  return measureResolvedValueBytes(value, ancestors, errorMessage);
}

function measureResolvedValueBytes(
  value: unknown,
  ancestors: Set<object>,
  errorMessage: string,
): number | undefined {
  if (typeof value === 'object' && value !== null && ancestors.has(value)) {
    throw new TypeError(errorMessage, {
      cause: new TypeError('Converting circular structure to JSON'),
    });
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : Buffer.byteLength(serialized, 'utf8');
  } catch (cause) {
    if (cause instanceof RangeError) {
      return measureValueStreaming(value, '', ancestors, errorMessage, false);
    }
    throw new TypeError(errorMessage, { cause });
  }
}

function measureValueStreaming(
  value: unknown,
  key: string,
  ancestors: Set<object>,
  errorMessage: string,
  allowToJson: boolean = true,
): number | undefined {
  if (allowToJson && hasCallableToJson(value)) {
    const resolved = invokeToJson(value, key, errorMessage);
    return measureValueStreaming(resolved, '', ancestors, errorMessage, false);
  }
  if (value === null) return NULL_JSON_BYTES;
  const kind = typeof value;
  if (kind === 'undefined' || kind === 'symbol' || kind === 'function') return undefined;
  if (kind === 'boolean') return value ? 4 : 5;
  if (kind === 'number') {
    return Number.isFinite(value as number) ? Buffer.byteLength(String(value), 'utf8') : NULL_JSON_BYTES;
  }
  if (kind === 'bigint') {
    throw new TypeError(errorMessage, {
      cause: new TypeError('Do not know how to serialize a BigInt'),
    });
  }
  if (kind === 'string') {
    return measureStringJsonBytes(value as string);
  }
  const obj = value as object;
  if (obj instanceof Number || obj instanceof String || obj instanceof Boolean) {
    return measureValueStreaming(obj.valueOf(), '', ancestors, errorMessage);
  }
  if (ancestors.has(obj)) {
    throw new TypeError(errorMessage, {
      cause: new TypeError('Converting circular structure to JSON'),
    });
  }
  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (obj.length === 0) return 2;
      let bytes = 2 + (obj.length - 1);
      for (let index = 0; index < obj.length; index += 1) {
        const elementBytes = measureValueStreaming(
          obj[index],
          String(index),
          ancestors,
          errorMessage,
        );
        bytes += elementBytes ?? NULL_JSON_BYTES;
      }
      return bytes;
    }
    const record = obj as Record<string, unknown>;
    let bytes = 2;
    let emitted = 0;
    for (const propKey of Object.keys(record)) {
      const propValue = record[propKey];
      if (propValue === undefined || typeof propValue === 'symbol') continue;
      if (typeof propValue === 'function' && !hasCallableToJson(propValue)) continue;
      const propBytes = measureValueStreaming(propValue, propKey, ancestors, errorMessage);
      if (propBytes === undefined) continue;
      if (emitted > 0) bytes += 1;
      bytes += measureStringJsonBytes(propKey) + 1 + propBytes;
      emitted += 1;
    }
    return bytes;
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * Exact UTF-8 byte length of `JSON.stringify(text)` computed in bounded chunks
 * so arbitrarily long strings (e.g. giant base64 blobs) never exceed V8's max
 * string length when escaping.
 */
function measureStringJsonBytes(text: string): number {
  if (text.length <= STRING_MEASURE_CHUNK_CHARS) {
    return Buffer.byteLength(JSON.stringify(text), 'utf8');
  }
  let bytes = 2; // opening and closing quotes
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + STRING_MEASURE_CHUNK_CHARS);
    // Avoid splitting a surrogate pair across chunks so JSON.stringify doesn't escape it as \uXXXX.
    if (
      end < text.length &&
      isHighSurrogate(text.charCodeAt(end - 1)) &&
      isLowSurrogate(text.charCodeAt(end))
    ) {
      end -= 1;
    }
    const serialized = JSON.stringify(text.slice(offset, end));
    // Subtract 2 for the surrounding quotes added by JSON.stringify on each chunk.
    bytes += Buffer.byteLength(serialized, 'utf8') - 2;
    offset = end;
  }
  return bytes;
}

function hasCallableToJson(value: unknown): value is { toJSON(key: string): unknown } {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'toJSON' in value &&
    typeof Reflect.get(value, 'toJSON') === 'function'
  );
}

function invokeToJson(
  value: { toJSON(key: string): unknown },
  key: string,
  errorMessage: string,
): unknown {
  try {
    return value.toJSON(key);
  } catch (cause) {
    throw new TypeError(errorMessage, { cause });
  }
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}
