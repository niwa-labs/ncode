import { createHash } from 'node:crypto';

/**
 * Sections of a serialized model request, in the order a compaction request
 * and the main request before it are compared (spec 8.2 of the dogfood fixes):
 * the system prompt, the tools, the thinking parameters, then the messages one
 * by one. Only digests are kept, never the text.
 */
export interface RequestFingerprint {
  readonly systemPrompt: string;
  readonly tools: string;
  readonly thinking: string;
  readonly messages: readonly string[];
}

/** Where a compaction request first differs from the main request before it. */
type RequestDifferenceSection =
  | 'system_prompt'
  | 'tools'
  | 'thinking'
  | 'messages'
  | 'identical'
  /** No main request was seen in this process since the history last changed hands. */
  | 'main_request_unknown';

export interface RequestDifference {
  readonly section: RequestDifferenceSection;
  /** For `messages`: the first message index that differs, or where the shorter list ends. */
  readonly messageIndex?: number;
  readonly mainMessageCount?: number;
}

/** Payload keys that carry thinking or effort settings, by protocol. */
const THINKING_KEYS = ['thinking', 'output_config', 'reasoning', 'reasoning_effort'] as const;
/** Chat-style protocols open their message list with the system prompt. */
const SYSTEM_ROLES = new Set(['system', 'developer']);

/**
 * Digests of a provider payload's sections. Cache breakpoints are markers, not
 * content: `cache_control` is left out, so moving the breakpoint to the new
 * last message does not read as a difference. Undefined when the payload
 * cannot be read.
 */
export function fingerprintRequest(payload: unknown): RequestFingerprint | undefined {
  try {
    return sectionDigests(payload);
  } catch {
    // A diagnostic never changes the request it describes.
    return undefined;
  }
}

function sectionDigests(payload: unknown): RequestFingerprint {
  const body = isRecord(payload) ? payload : {};
  const listed = messageList(body);
  const separate = body.system ?? body.instructions;
  const leading = listed.findIndex((message) => !isSystemMessage(message));
  // Without a separate system prompt, the leading system messages are it.
  const systemCount = separate !== undefined || leading < 0 ? 0 : leading;
  return {
    systemPrompt: digest(separate ?? listed.slice(0, systemCount)),
    tools: digest(body.tools ?? []),
    thinking: digest(Object.fromEntries(THINKING_KEYS.map((key) => [key, body[key] ?? null]))),
    messages: listed.slice(systemCount).map(digest),
  };
}

/** `messages` in chat-style and Messages protocol bodies, `input` in responses-style ones. */
function messageList(body: Record<string, unknown>): readonly unknown[] {
  if (Array.isArray(body.messages)) return body.messages;
  return Array.isArray(body.input) ? body.input : [];
}

/** The first section of `compaction` that differs from `main`; messages are compared in order. */
export function firstRequestDifference(
  main: RequestFingerprint | undefined,
  compaction: RequestFingerprint,
): RequestDifference {
  if (!main) return { section: 'main_request_unknown' };
  if (main.systemPrompt !== compaction.systemPrompt) return { section: 'system_prompt' };
  if (main.tools !== compaction.tools) return { section: 'tools' };
  if (main.thinking !== compaction.thinking) return { section: 'thinking' };
  const mainMessageCount = main.messages.length;
  const shorter = Math.min(mainMessageCount, compaction.messages.length);
  let index = 0;
  while (index < shorter && main.messages[index] === compaction.messages[index]) index += 1;
  if (index === mainMessageCount && index === compaction.messages.length) {
    return { section: 'identical', mainMessageCount };
  }
  return { section: 'messages', messageIndex: index, mainMessageCount };
}

function isSystemMessage(message: unknown): boolean {
  return isRecord(message) && typeof message.role === 'string' && SYSTEM_ROLES.has(message.role);
}

function digest(value: unknown): string {
  const hash = createHash('sha256');
  const write = (chunk: string) => {
    hash.update(chunk, 'utf8');
  };
  writeCanonicalJson(value, '', new Set<object>(), false, write);
  return hash.digest('hex').slice(0, 32);
}

const STRING_HASH_CHUNK_CHARS = 16_384;

/**
 * Streams JSON with sorted keys and without `cache_control` directly into the
 * SHA-256 hash so large payloads never allocate a single giant string.
 */
function writeCanonicalJson(
  value: unknown,
  key: string,
  ancestors: Set<object>,
  inArray: boolean,
  write: (chunk: string) => void,
  allowToJson: boolean = true,
): boolean {
  if (allowToJson && hasCallableToJson(value)) {
    return writeCanonicalJson(value.toJSON(key), '', ancestors, inArray, write, false);
  }
  if (value === null) {
    write('null');
    return true;
  }
  const kind = typeof value;
  if (kind === 'undefined' || kind === 'symbol' || kind === 'function') {
    if (inArray) {
      write('null');
      return true;
    }
    return false;
  }
  if (kind === 'boolean' || kind === 'number') {
    write(JSON.stringify(value));
    return true;
  }
  if (kind === 'string') {
    writeChunkedJsonString(value as string, write);
    return true;
  }
  if (kind === 'bigint') {
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  const obj = value as object;
  if (obj instanceof Number || obj instanceof String || obj instanceof Boolean) {
    return writeCanonicalJson(obj.valueOf(), '', ancestors, inArray, write);
  }
  if (ancestors.has(obj)) {
    throw new TypeError('Converting circular structure to JSON');
  }
  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      write('[');
      for (let index = 0; index < obj.length; index += 1) {
        if (index > 0) write(',');
        writeCanonicalJson(obj[index], String(index), ancestors, true, write);
      }
      write(']');
      return true;
    }
    const record = obj as Record<string, unknown>;
    write('{');
    let emitted = 0;
    const keys = Object.keys(record)
      .filter((name) => name !== 'cache_control')
      .sort();
    for (const name of keys) {
      const raw = record[name];
      const resolved = hasCallableToJson(raw) ? raw.toJSON(name) : raw;
      if (resolved === undefined || typeof resolved === 'symbol' || typeof resolved === 'function') {
        continue;
      }
      if (emitted > 0) write(',');
      write(`${JSON.stringify(name)}:`);
      writeCanonicalJson(resolved, '', ancestors, false, write, false);
      emitted += 1;
    }
    write('}');
    return true;
  } finally {
    ancestors.delete(obj);
  }
}

function writeChunkedJsonString(text: string, write: (chunk: string) => void): void {
  if (text.length <= STRING_HASH_CHUNK_CHARS) {
    write(JSON.stringify(text));
    return;
  }
  write('"');
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + STRING_HASH_CHUNK_CHARS);
    if (
      end < text.length &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff &&
      text.charCodeAt(end) >= 0xdc00 &&
      text.charCodeAt(end) <= 0xdfff
    ) {
      end -= 1;
    }
    const escaped = JSON.stringify(text.slice(offset, end));
    write(escaped.slice(1, -1));
    offset = end;
  }
  write('"');
}

function hasCallableToJson(value: unknown): value is { toJSON(key: string): unknown } {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'toJSON' in value &&
    typeof Reflect.get(value, 'toJSON') === 'function'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
