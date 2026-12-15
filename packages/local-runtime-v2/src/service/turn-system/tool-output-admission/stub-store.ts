import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  defineRuntimeTool,
  type RuntimeTool,
  type ToolExecutionContext,
  type ToolResult,
} from '@mavis/agent-core/tools';
import { EXPAND_EVIDENCE_TOOL_NAME } from '@mavis/harness';
import { Type } from '@sinclair/typebox';

import { isAsciiDigitsOnly } from '../env-parsing.js';
import {
  parseJsonPayload,
  type PreviewStrategy,
  type ToolOutputClassification,
} from './command-classifier.js';

export { EXPAND_EVIDENCE_TOOL_NAME };

export const CONTEXT_STUB_HEAD_MAX_LINES = 25;
export const CONTEXT_STUB_HEAD_MAX_BYTES = 1_536;
export const CONTEXT_STUB_TAIL_MAX_LINES = 25;
export const CONTEXT_STUB_TAIL_MAX_BYTES = 1_536;
export const CONTEXT_STUB_JSON_MAX_BYTES = 2_800;
export const EXPAND_EVIDENCE_MAX_BYTES = 12_288;
export const EXPAND_EVIDENCE_DEFAULT_LIMIT = 150;
export const EXPAND_EVIDENCE_MAX_LIMIT = 500;
export const EXPAND_EVIDENCE_QUERY_CONTEXT_LINES = 3;

const QUERY_SINGLE_LINE_LEAD_BYTES = 2_048;
const QUERY_NON_MATCH_CONTEXT_LINE_CAP_BYTES = 256;

interface LinePreviewBudget {
  readonly headMaxLines: number;
  readonly headMaxBytes: number;
  readonly tailMaxLines: number;
  readonly tailMaxBytes: number;
}

const PREVIEW_LINE_BUDGETS: Readonly<
  Record<Exclude<PreviewStrategy, 'json_structure'>, LinePreviewBudget>
> = {
  head_heavy: {
    headMaxLines: 40,
    headMaxBytes: 2_304,
    tailMaxLines: 8,
    tailMaxBytes: 512,
  },
  tail_heavy: {
    headMaxLines: 10,
    headMaxBytes: 640,
    tailMaxLines: 45,
    tailMaxBytes: 2_560,
  },
  head_tail: {
    headMaxLines: 22,
    headMaxBytes: 1_536,
    tailMaxLines: 22,
    tailMaxBytes: 1_536,
  },
};

const SUGGESTED_WINDOW_TARGET_BYTES = 8_192;
const SUGGESTED_WINDOW_MAX_LINES = 150;
const SUGGESTED_WINDOWS_DISPLAY_CAP = 8;
const STORE_SCHEMA_VERSION = 1;

/** Splits text on LF while stripping trailing CR from CRLF lines (zero regexes). */
export function splitLinesVerbatim(text: string): string[] {
  if (text.length === 0) return [];
  const raw = text.split('\n');
  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i]!;
    if (line.endsWith('\r')) {
      raw[i] = line.slice(0, -1);
    }
  }
  return raw;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

/** UTF-8 safe prefix slice capped to `maxBytes` without splitting surrogate pairs. */
export function takeUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let used = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    const charLen =
      isHighSurrogate(code) && end + 1 < text.length && isLowSurrogate(text.charCodeAt(end + 1))
        ? 2
        : 1;
    const stepBytes = Buffer.byteLength(text.slice(end, end + charLen), 'utf8');
    if (used + stepBytes > maxBytes) break;
    used += stepBytes;
    end += charLen;
  }
  return text.slice(0, end);
}

/** UTF-8 safe suffix slice capped to `maxBytes` without splitting surrogate pairs. */
export function takeUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let used = 0;
  let start = text.length;
  let cursor = text.length;
  while (cursor > 0) {
    const end = cursor;
    cursor -= 1;
    if (
      isLowSurrogate(text.charCodeAt(cursor)) &&
      cursor > 0 &&
      isHighSurrogate(text.charCodeAt(cursor - 1))
    ) {
      cursor -= 1;
    }
    const stepBytes = Buffer.byteLength(text.slice(cursor, end), 'utf8');
    if (used + stepBytes > maxBytes) break;
    used += stepBytes;
    start = cursor;
  }
  return text.slice(start);
}

/** Caps `text` strictly to `maxBytes` UTF-8 bytes, appending `suffix` when truncated. */
export function capUtf8WithSuffix(text: string, maxBytes: number, suffix: string): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes + 16) {
    return takeUtf8Prefix(text, maxBytes);
  }
  return `${takeUtf8Prefix(text, maxBytes - suffixBytes)}${suffix}`;
}

export interface ContextStubRecord {
  readonly handle: string;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly bytes: number;
  readonly totalLines: number;
  readonly sha256: string;
  readonly sha256Prefix: string;
  readonly text: string;
  readonly createdAtMs: number;
}

interface PersistedStubIndexEntry {
  readonly handle: string;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly bytes: number;
  readonly totalLines: number;
  readonly sha256: string;
  readonly createdAtMs: number;
}

interface SessionStubBucket {
  nextOrdinal: number;
  readonly byHandle: Map<string, ContextStubRecord>;
  readonly byContentKey: Map<string, string>;
}

export interface ContextStubStoreOptions {
  /** Optional disk directory for immutable CAS persistence across restarts. */
  readonly stateDir?: string;
  readonly nowMs?: () => number;
}

function contentKey(toolName: string, sha256: string): string {
  return `${toolName.trim().toLowerCase()}\u0000${sha256}`;
}

function normalizeHandle(handle: string): string {
  return handle.trim().toUpperCase();
}

function parseHandleOrdinal(handle: string): number {
  const normalized = normalizeHandle(handle);
  if (!normalized.startsWith('S')) return 0;
  const digits = normalized.slice(1);
  if (!isAsciiDigitsOnly(digits)) return 0;
  const parsed = Number.parseInt(digits, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Per-session immutable CAS store for admission-time tool-output stubs (`S1, S2, ...`).
 *
 * Full verbatim tool results are stored once under a content-addressed blob and
 * referenced by stable session handle. Re-observing the exact same `(toolName, sha256)`
 * returns the same immutable handle so identical tool outputs remain byte-identical.
 * Warm-cache forked child sessions inherit parent handle mappings via `inherit()`.
 */
export class ContextStubStore {
  private readonly sessions = new Map<string, SessionStubBucket>();
  private readonly stateDir: string | undefined;
  private readonly nowMs: () => number;

  constructor(options: ContextStubStoreOptions = {}) {
    this.stateDir = options.stateDir?.trim() ? options.stateDir : undefined;
    this.nowMs = options.nowMs ?? Date.now;
  }

  private blobPath(sha256: string): string | undefined {
    if (!this.stateDir) return undefined;
    return join(this.stateDir, 'blobs', `${sha256}.txt`);
  }

  private sessionIndexPath(sessionId: string): string | undefined {
    if (!this.stateDir) return undefined;
    const encoded = Buffer.from(sessionId, 'utf8').toString('base64url');
    return join(this.stateDir, 'sessions', `${encoded}.json`);
  }

  private writeBlobAtomic(sha256: string, text: string): void {
    const file = this.blobPath(sha256);
    if (!file) return;
    try {
      if (existsSync(file)) return;
      mkdirSync(join(this.stateDir!, 'blobs'), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      writeFileSync(tmp, text, 'utf8');
      renameSync(tmp, file);
    } catch {
      // Memory store stays authoritative; disk persistence is best-effort.
    }
  }

  private persistSessionIndex(sessionId: string, bucket: SessionStubBucket): void {
    const file = this.sessionIndexPath(sessionId);
    if (!file) return;
    try {
      mkdirSync(join(this.stateDir!, 'sessions'), { recursive: true });
      const entries: PersistedStubIndexEntry[] = [];
      for (const rec of bucket.byHandle.values()) {
        entries.push({
          handle: rec.handle,
          toolName: rec.toolName,
          toolCallId: rec.toolCallId,
          bytes: rec.bytes,
          totalLines: rec.totalLines,
          sha256: rec.sha256,
          createdAtMs: rec.createdAtMs,
        });
      }
      const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      writeFileSync(
        tmp,
        `${JSON.stringify({ schemaVersion: STORE_SCHEMA_VERSION, entries })}\n`,
        'utf8',
      );
      renameSync(tmp, file);
    } catch {
      // Best-effort disk durability.
    }
  }

  private loadSessionFromDisk(sessionId: string): SessionStubBucket | undefined {
    const file = this.sessionIndexPath(sessionId);
    if (!file || !existsSync(file)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as {
        schemaVersion?: unknown;
        entries?: unknown;
      };
      if (raw.schemaVersion !== STORE_SCHEMA_VERSION || !Array.isArray(raw.entries)) {
        return undefined;
      }
      const bucket: SessionStubBucket = {
        nextOrdinal: 1,
        byHandle: new Map(),
        byContentKey: new Map(),
      };
      for (const item of raw.entries) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as Partial<PersistedStubIndexEntry>;
        if (
          typeof entry.handle !== 'string' ||
          typeof entry.toolName !== 'string' ||
          typeof entry.toolCallId !== 'string' ||
          typeof entry.sha256 !== 'string' ||
          typeof entry.bytes !== 'number' ||
          typeof entry.totalLines !== 'number'
        ) {
          continue;
        }
        const blobFile = this.blobPath(entry.sha256);
        if (!blobFile || !existsSync(blobFile)) continue;
        const text = readFileSync(blobFile, 'utf8');
        const handle = normalizeHandle(entry.handle);
        const ordinal = parseHandleOrdinal(handle);
        if (ordinal >= bucket.nextOrdinal) {
          bucket.nextOrdinal = ordinal + 1;
        }
        const record: ContextStubRecord = {
          handle,
          toolName: entry.toolName,
          toolCallId: entry.toolCallId,
          bytes: entry.bytes,
          totalLines: entry.totalLines,
          sha256: entry.sha256,
          sha256Prefix: entry.sha256.slice(0, 12),
          text,
          createdAtMs:
            typeof entry.createdAtMs === 'number' && Number.isFinite(entry.createdAtMs)
              ? entry.createdAtMs
              : this.nowMs(),
        };
        bucket.byHandle.set(handle, record);
        const key = contentKey(record.toolName, record.sha256);
        if (!bucket.byContentKey.has(key)) {
          bucket.byContentKey.set(key, handle);
        }
      }
      return bucket;
    } catch {
      return undefined;
    }
  }

  private ensureBucket(sessionId: string): SessionStubBucket {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const restored = this.loadSessionFromDisk(sessionId);
    if (restored) {
      this.sessions.set(sessionId, restored);
      return restored;
    }
    const created: SessionStubBucket = {
      nextOrdinal: 1,
      byHandle: new Map(),
      byContentKey: new Map(),
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  private readBucket(sessionId: string): SessionStubBucket | undefined {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const restored = this.loadSessionFromDisk(sessionId);
    if (restored) {
      this.sessions.set(sessionId, restored);
    }
    return restored;
  }

  store(
    sessionId: string,
    input: {
      readonly toolName: string;
      readonly toolCallId: string;
      readonly text: string;
    },
  ): ContextStubRecord {
    const bucket = this.ensureBucket(sessionId);
    const sha256 = createHash('sha256').update(input.text, 'utf8').digest('hex');
    const key = contentKey(input.toolName, sha256);
    const existingHandle = bucket.byContentKey.get(key);
    if (existingHandle) {
      const existing = bucket.byHandle.get(existingHandle);
      if (existing) return existing;
    }
    const handle = `S${bucket.nextOrdinal}`;
    bucket.nextOrdinal += 1;
    const bytes = Buffer.byteLength(input.text, 'utf8');
    const totalLines = splitLinesVerbatim(input.text).length;
    const record: ContextStubRecord = {
      handle,
      toolName: input.toolName,
      toolCallId: input.toolCallId,
      bytes,
      totalLines,
      sha256,
      sha256Prefix: sha256.slice(0, 12),
      text: input.text,
      createdAtMs: this.nowMs(),
    };
    bucket.byHandle.set(handle, record);
    bucket.byContentKey.set(key, handle);
    this.writeBlobAtomic(sha256, input.text);
    this.persistSessionIndex(sessionId, bucket);
    return record;
  }

  /**
   * Clones immutable handle mappings (`S1, S2, ...`) from `parentSessionId` into
   * `childSessionId`, pointing to the exact same immutable CAS blobs so forked
   * child sessions can call `expand_evidence` on inherited parent handles.
   */
  inherit(childSessionId: string, parentSessionId: string): void {
    if (!childSessionId || !parentSessionId || childSessionId === parentSessionId) return;
    const parent = this.readBucket(parentSessionId);
    if (!parent || parent.byHandle.size === 0) return;
    const child = this.ensureBucket(childSessionId);
    let changed = false;
    for (const [handle, record] of parent.byHandle.entries()) {
      if (!child.byHandle.has(handle)) {
        child.byHandle.set(handle, record);
        const key = contentKey(record.toolName, record.sha256);
        if (!child.byContentKey.has(key)) {
          child.byContentKey.set(key, handle);
        }
        const ordinal = parseHandleOrdinal(handle);
        if (ordinal >= child.nextOrdinal) {
          child.nextOrdinal = ordinal + 1;
        }
        changed = true;
      }
    }
    if (parent.nextOrdinal > child.nextOrdinal) {
      child.nextOrdinal = parent.nextOrdinal;
      changed = true;
    }
    if (changed) {
      this.persistSessionIndex(childSessionId, child);
    }
  }

  get(sessionId: string, handle: string): ContextStubRecord | undefined {
    const normalized = normalizeHandle(handle);
    if (!normalized) return undefined;
    return this.readBucket(sessionId)?.byHandle.get(normalized);
  }

  listHandles(sessionId: string): readonly string[] {
    const bucket = this.readBucket(sessionId);
    return bucket ? [...bucket.byHandle.keys()] : [];
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    const file = this.sessionIndexPath(sessionId);
    if (file) {
      try {
        rmSync(file, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

export interface SuggestedReadWindow {
  readonly offset: number;
  readonly limit: number;
}

/**
 * Precomputes bounded `{ offset, limit }` chunks across `[startLine..endLine]`
 * so each chunk stays safely inside `expand_evidence`'s 12 KiB return cap.
 */
export function computeSuggestedReadWindows(
  lines: readonly string[],
  startLine = 1,
  endLine = lines.length,
  targetChunkBytes = SUGGESTED_WINDOW_TARGET_BYTES,
  maxChunkLines = SUGGESTED_WINDOW_MAX_LINES,
): readonly SuggestedReadWindow[] {
  const total = lines.length;
  if (total === 0) return [];
  const first = Math.max(1, startLine);
  const last = Math.min(total, endLine);
  if (first > last) return [];

  const windows: SuggestedReadWindow[] = [];
  let cursor = first;
  while (cursor <= last) {
    let chunkBytes = 0;
    let count = 0;
    while (cursor + count <= last && count < maxChunkLines) {
      const lineText = lines[cursor + count - 1] ?? '';
      const lineBytes = Buffer.byteLength(lineText, 'utf8') + 12;
      if (count > 0 && chunkBytes + lineBytes > targetChunkBytes) {
        break;
      }
      chunkBytes += lineBytes;
      count += 1;
    }
    const effectiveCount = Math.max(1, count);
    windows.push({ offset: cursor, limit: effectiveCount });
    cursor += effectiveCount;
  }
  return windows;
}

function buildHeadPreview(
  lines: readonly string[],
  maxLineCount: number = CONTEXT_STUB_HEAD_MAX_LINES,
  maxBytes: number = CONTEXT_STUB_HEAD_MAX_BYTES,
): {
  readonly rendered: string;
  readonly endLine: number;
  readonly lineClipped: boolean;
} {
  if (lines.length === 0 || maxLineCount <= 0 || maxBytes <= 0) {
    return { rendered: '', endLine: 0, lineClipped: false };
  }
  const out: string[] = [];
  let usedBytes = 0;
  let endLine = 0;
  let lineClipped = false;
  const maxLines = Math.min(lines.length, maxLineCount);
  for (let i = 0; i < maxLines; i += 1) {
    const lineNo = i + 1;
    const prefix = `${lineNo}: `;
    const rawLine = lines[i]!;
    const fullEntry = `${prefix}${rawLine}`;
    const entryBytes = Buffer.byteLength(fullEntry, 'utf8') + (out.length > 0 ? 1 : 0);
    if (usedBytes + entryBytes <= maxBytes) {
      out.push(fullEntry);
      usedBytes += entryBytes;
      endLine = lineNo;
    } else {
      const remaining =
        maxBytes -
        usedBytes -
        (out.length > 0 ? 1 : 0) -
        Buffer.byteLength(prefix, 'utf8') -
        3;
      if (out.length === 0 || remaining >= 48) {
        const clipped = takeUtf8Prefix(rawLine, Math.max(16, remaining));
        out.push(`${prefix}${clipped}...`);
        endLine = lineNo;
        lineClipped = true;
      }
      break;
    }
  }
  return { rendered: out.join('\n'), endLine, lineClipped };
}

function buildTailPreview(
  lines: readonly string[],
  afterLine: number,
  singleLineFallback: boolean,
  maxLineCount: number = CONTEXT_STUB_TAIL_MAX_LINES,
  maxBytes: number = CONTEXT_STUB_TAIL_MAX_BYTES,
): {
  readonly rendered: string;
  readonly startLine: number;
  readonly endLine: number;
} {
  const total = lines.length;
  if (total === 0 || maxLineCount <= 0 || maxBytes <= 0) {
    return { rendered: '', startLine: 0, endLine: 0 };
  }
  if (afterLine >= total) {
    if (!singleLineFallback) {
      return { rendered: '', startLine: 0, endLine: 0 };
    }
    const lastLine = lines[total - 1]!;
    const prefix = `${total}: ...`;
    const budget = Math.max(32, maxBytes - Buffer.byteLength(prefix, 'utf8'));
    const suffix = takeUtf8Suffix(lastLine, budget);
    return {
      rendered: `${prefix}${suffix}`,
      startLine: total,
      endLine: total,
    };
  }

  const firstEligible = Math.max(afterLine + 1, total - maxLineCount + 1);
  const collected: string[] = [];
  let usedBytes = 0;
  let startLine = total + 1;
  for (let lineNo = total; lineNo >= firstEligible; lineNo -= 1) {
    const prefix = `${lineNo}: `;
    const rawLine = lines[lineNo - 1]!;
    const fullEntry = `${prefix}${rawLine}`;
    const entryBytes = Buffer.byteLength(fullEntry, 'utf8') + (collected.length > 0 ? 1 : 0);
    if (usedBytes + entryBytes <= maxBytes) {
      collected.push(fullEntry);
      usedBytes += entryBytes;
      startLine = lineNo;
    } else {
      const remaining =
        maxBytes -
        usedBytes -
        (collected.length > 0 ? 1 : 0) -
        Buffer.byteLength(prefix, 'utf8') -
        3;
      if (collected.length === 0 || remaining >= 48) {
        const clipped = takeUtf8Suffix(rawLine, Math.max(16, remaining));
        collected.push(`${prefix}...${clipped}`);
        startLine = lineNo;
      }
      break;
    }
  }
  collected.reverse();
  return {
    rendered: collected.join('\n'),
    startLine: collected.length > 0 ? startLine : 0,
    endLine: collected.length > 0 ? total : 0,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function formatJsonKey(key: string): string {
  const capped = Buffer.byteLength(key, 'utf8') > 64 ? `${takeUtf8Prefix(key, 61)}...` : key;
  return JSON.stringify(capped);
}

function formatJsonScalarPreview(value: unknown, maxStringBytes: number): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    const singleLine = value.replaceAll('\r', '\\r').replaceAll('\n', '\\n');
    const bytes = Buffer.byteLength(singleLine, 'utf8');
    if (bytes <= maxStringBytes) return JSON.stringify(singleLine);
    const prefix = takeUtf8Prefix(singleLine, Math.max(16, maxStringBytes - 3));
    return `${JSON.stringify(`${prefix}...`)} (len=${value.length})`;
  }
  return typeof value;
}

function collectSampleKeys(items: readonly unknown[], limit = 10): string[] {
  const seen: string[] = [];
  const sampleCount = Math.min(items.length, 5);
  for (let i = 0; i < sampleCount; i += 1) {
    const item = items[i];
    if (!isPlainObject(item)) continue;
    for (const key of Object.keys(item)) {
      if (!seen.includes(key)) {
        seen.push(key);
        if (seen.length >= limit) return seen;
      }
    }
  }
  return seen;
}

function formatJsonInlineValue(value: unknown, depth: number, maxBytes: number): string {
  if (value === null || typeof value !== 'object') {
    return formatJsonScalarPreview(value, Math.min(96, maxBytes));
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (depth >= 2) return `array[${value.length}]`;
    const sampleKeys = collectSampleKeys(value, 6);
    if (sampleKeys.length > 0) {
      const more = sampleKeys.length >= 6 ? ', ...' : '';
      return `array[${value.length}] of objects {${sampleKeys.join(', ')}${more}}`;
    }
    const elems: string[] = [];
    const show = Math.min(value.length, 4);
    for (let i = 0; i < show; i += 1) {
      elems.push(formatJsonInlineValue(value[i], depth + 1, 48));
    }
    const tail = value.length > show ? `, ... (+${value.length - show})` : '';
    return capUtf8WithSuffix(`[${elems.join(', ')}${tail}]`, maxBytes, '...]');
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return '{}';
  if (depth >= 2) {
    const keys = entries.slice(0, 6).map(([k]) => k);
    const more = entries.length > 6 ? `, +${entries.length - 6}` : '';
    return `object(${entries.length} keys: ${keys.join(', ')}${more})`;
  }
  const fields: string[] = [];
  const show = Math.min(entries.length, 6);
  for (let i = 0; i < show; i += 1) {
    const [k, v] = entries[i]!;
    fields.push(`${formatJsonKey(k)}: ${formatJsonInlineValue(v, depth + 1, 64)}`);
  }
  const more = entries.length > show ? `, ... (+${entries.length - show} keys)` : '';
  return capUtf8WithSuffix(`{${fields.join(', ')}${more}}`, maxBytes, '...}');
}

function buildJsonStructurePreview(
  text: string,
  maxBytes: number = CONTEXT_STUB_JSON_MAX_BYTES,
): { readonly shapeSummary: string; readonly rendered: string } | undefined {
  const parsed = parseJsonPayload(text);
  if (parsed === undefined) return undefined;

  const lines: string[] = [];
  let usedBytes = 0;
  const pushLine = (line: string): boolean => {
    const safeLine = capUtf8WithSuffix(line, Math.max(80, maxBytes - usedBytes - 2), '...');
    const needed = Buffer.byteLength(safeLine, 'utf8') + (lines.length > 0 ? 1 : 0);
    if (lines.length > 0 && usedBytes + needed > maxBytes) return false;
    lines.push(safeLine);
    usedBytes += needed;
    return true;
  };

  if (Array.isArray(parsed)) {
    const len = parsed.length;
    const shapeSummary = `array, ${len} items`;
    if (len === 0) {
      return { shapeSummary, rendered: '[]' };
    }
    const sampleKeys = collectSampleKeys(parsed, 12);
    if (sampleKeys.length > 0) {
      pushLine(`item keys: ${sampleKeys.join(', ')}`);
    }
    const headCount = Math.min(len, 2);
    for (let i = 0; i < headCount; i += 1) {
      const item = parsed[i];
      if (isPlainObject(item)) {
        if (!pushLine(`[${i}]: object (${Object.keys(item).length} keys)`)) break;
        const entries = Object.entries(item);
        const fieldLimit = Math.min(entries.length, 10);
        for (let f = 0; f < fieldLimit; f += 1) {
          const [k, v] = entries[f]!;
          if (!pushLine(`  ${formatJsonKey(k)}: ${formatJsonInlineValue(v, 1, 220)}`)) break;
        }
        if (entries.length > fieldLimit) {
          pushLine(`  ... (+${entries.length - fieldLimit} more keys)`);
        }
      } else {
        if (!pushLine(`[${i}]: ${formatJsonInlineValue(item, 0, 320)}`)) break;
      }
    }
    if (len > headCount + 1) {
      pushLine(`... (${len - headCount - 1} middle items omitted) ...`);
    }
    if (len > headCount) {
      const last = parsed[len - 1];
      if (isPlainObject(last)) {
        const lastKeys = Object.keys(last);
        const preview = formatJsonInlineValue(last, 1, 320);
        pushLine(`[${len - 1}] (last, ${lastKeys.length} keys): ${preview}`);
      } else {
        pushLine(`[${len - 1}] (last): ${formatJsonInlineValue(last, 0, 320)}`);
      }
    }
    return {
      shapeSummary,
      rendered: capUtf8WithSuffix(lines.join('\n'), maxBytes, '\n...'),
    };
  }

  const entries = Object.entries(parsed);
  const shapeSummary = `object, ${entries.length} keys`;
  if (entries.length === 0) {
    return { shapeSummary, rendered: '{}' };
  }

  let renderedCount = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const [key, val] = entries[i]!;
    const formattedKey = formatJsonKey(key);
    if (Array.isArray(val)) {
      const sampleKeys = collectSampleKeys(val, 8);
      const header =
        val.length === 0
          ? `${formattedKey}: []`
          : sampleKeys.length > 0
            ? `${formattedKey}: array[${val.length}] of objects {${sampleKeys.join(', ')}}`
            : `${formattedKey}: ${formatJsonInlineValue(val, 1, 240)}`;
      if (!pushLine(header)) break;
      renderedCount += 1;
      if (val.length > 0 && isPlainObject(val[0]) && usedBytes + 260 < maxBytes) {
        pushLine(`  [0]: ${formatJsonInlineValue(val[0], 1, 240)}`);
        if (val.length >= 2 && usedBytes + 260 < maxBytes) {
          const lastIdx = val.length - 1;
          pushLine(
            `  [${lastIdx}]${lastIdx > 1 ? ' (last)' : ''}: ${formatJsonInlineValue(val[lastIdx], 1, 220)}`,
          );
        }
      }
    } else if (isPlainObject(val)) {
      const subEntries = Object.entries(val);
      if (subEntries.length === 0) {
        if (!pushLine(`${formattedKey}: {}`)) break;
      } else if (subEntries.length <= 4) {
        if (!pushLine(`${formattedKey}: ${formatJsonInlineValue(val, 1, 260)}`)) break;
      } else {
        const subKeys = subEntries.slice(0, 8).map(([k]) => k);
        const extra = subEntries.length > 8 ? `, +${subEntries.length - 8}` : '';
        if (!pushLine(`${formattedKey}: object(${subEntries.length} keys: ${subKeys.join(', ')}${extra})`)) {
          break;
        }
        // Show first 2 scalar/compact fields when budget allows.
        let shownSub = 0;
        for (const [sk, sv] of subEntries) {
          if (shownSub >= 2 || usedBytes + 180 >= maxBytes) break;
          if (sv === null || typeof sv !== 'object') {
            if (pushLine(`  ${formatJsonKey(sk)}: ${formatJsonScalarPreview(sv, 96)}`)) {
              shownSub += 1;
            }
          }
        }
      }
      renderedCount += 1;
    } else {
      if (!pushLine(`${formattedKey}: ${formatJsonScalarPreview(val, 160)}`)) break;
      renderedCount += 1;
    }
  }

  if (renderedCount < entries.length) {
    const remainingKeys = entries.slice(renderedCount).map(([k]) => k);
    const previewKeys = remainingKeys.slice(0, 12).join(', ');
    const more = remainingKeys.length > 12 ? `, ...` : '';
    pushLine(`... (+${remainingKeys.length} more keys: ${previewKeys}${more})`);
  }

  return {
    shapeSummary,
    rendered: capUtf8WithSuffix(lines.join('\n'), maxBytes, '\n...'),
  };
}

export interface FormatImmutableContextStubOptions {
  readonly isError?: boolean;
  readonly previewStrategy?: PreviewStrategy;
  readonly classification?: ToolOutputClassification;
}

function formatSuggestedWindowsLine(windows: readonly SuggestedReadWindow[]): string {
  if (windows.length === 0) return '';
  if (windows.length <= SUGGESTED_WINDOWS_DISPLAY_CAP) {
    return `Suggested chunks: ${windows.map((w) => `{"offset":${w.offset},"limit":${w.limit}}`).join(', ')}`;
  }
  const head = windows.slice(0, 4).map((w) => `{"offset":${w.offset},"limit":${w.limit}}`);
  const tail = windows.slice(-2).map((w) => `{"offset":${w.offset},"limit":${w.limit}}`);
  return `Suggested chunks (${windows.length} total): ${head.join(', ')}, ..., ${tail.join(', ')}`;
}

/**
 * Builds the immutable compact admission stub written once to the Worker wire
 * when a tool result exceeds its admission threshold. Never rewritten later (100% append-only).
 *
 * Supports 4 deterministic preview strategies:
 *   - `head_heavy`: ~40 head lines (2,304 B) + ~8 tail lines (512 B)
 *   - `tail_heavy`: ~10 head lines (640 B) + ~45 tail lines (2,560 B)
 *   - `head_tail`: balanced ~22 head lines (1,536 B) + ~22 tail lines (1,536 B)
 *   - `json_structure`: deterministic compact JSON outline (~2.8 KiB), falling back cleanly to `head_tail`
 */
export function formatImmutableContextStub(
  record: ContextStubRecord,
  options: FormatImmutableContextStubOptions = {},
): string {
  const strategy: PreviewStrategy =
    options.previewStrategy ?? options.classification?.previewStrategy ?? 'head_tail';
  const lines = splitLinesVerbatim(record.text);
  const errorTag = options.isError ? ' isError=true' : '';
  const header = `[context-stub handle=${record.handle} tool=${record.toolName} bytes=${record.bytes} lines=${record.totalLines} sha256=${record.sha256Prefix}${errorTag}]`;

  if (strategy === 'json_structure') {
    const jsonPreview = buildJsonStructurePreview(record.text, CONTEXT_STUB_JSON_MAX_BYTES);
    if (jsonPreview) {
      const parts: string[] = [
        header,
        `--- json outline (${jsonPreview.shapeSummary}) ---\n${jsonPreview.rendered}`,
      ];
      if (record.totalLines > 1) {
        const windowsLine = formatSuggestedWindowsLine(
          computeSuggestedReadWindows(lines, 1, record.totalLines),
        );
        if (windowsLine) parts.push(windowsLine);
      }
      parts.push(
        `Note: Call expand_evidence(handle="${record.handle}", query="<key or substring>") for exact matching snippets (+/-3 lines context, centered on match for single-line JSON) or expand_evidence(handle="${record.handle}", offset=<line>, limit=<lines>) for verbatim line slices.`,
      );
      return parts.join('\n');
    }
  }

  const lineStrategy: Exclude<PreviewStrategy, 'json_structure'> =
    strategy === 'json_structure' ? 'head_tail' : strategy;
  const budget = PREVIEW_LINE_BUDGETS[lineStrategy];
  const head = buildHeadPreview(lines, budget.headMaxLines, budget.headMaxBytes);
  const tail = buildTailPreview(
    lines,
    head.endLine,
    head.lineClipped,
    budget.tailMaxLines,
    budget.tailMaxBytes,
  );

  const middleStart = head.lineClipped ? head.endLine : head.endLine + 1;
  const middleEnd =
    tail.startLine > 0 && !head.lineClipped ? tail.startLine - 1 : record.totalLines;
  const windows =
    middleStart <= middleEnd
      ? computeSuggestedReadWindows(lines, middleStart, middleEnd)
      : computeSuggestedReadWindows(lines, 1, record.totalLines);

  const parts: string[] = [header];

  if (head.rendered.length > 0) {
    parts.push(`--- head (L1-L${head.endLine}) ---\n${head.rendered}`);
  }

  const omittedLines =
    tail.startLine > 0 && head.endLine > 0 ? Math.max(0, tail.startLine - head.endLine - 1) : 0;
  if (omittedLines > 0) {
    parts.push(
      `... [${omittedLines} middle lines omitted; full verbatim payload stored at ${record.handle}] ...`,
    );
  } else if (head.lineClipped) {
    parts.push(`... [long line(s) clipped; full verbatim payload stored at ${record.handle}] ...`);
  }

  if (tail.rendered.length > 0) {
    parts.push(`--- tail (L${tail.startLine}-L${tail.endLine}) ---\n${tail.rendered}`);
  }

  const windowsLine = formatSuggestedWindowsLine(windows);
  if (windowsLine) {
    parts.push(windowsLine);
  }

  parts.push(
    `Note: Call expand_evidence(handle="${record.handle}", offset=<line>, limit=<lines>) for exact verbatim slices or expand_evidence(handle="${record.handle}", query="<substring>") for exact matching lines (+/-3 lines context).`,
  );

  return parts.join('\n');
}

export interface ExpandEvidenceRequest {
  readonly handle: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly query?: string;
}

export interface ExpandEvidenceResult {
  readonly ok: boolean;
  readonly text: string;
  readonly mode: 'slice' | 'query' | 'error';
  readonly bytes: number;
  readonly totalLines?: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly matchCount?: number;
  readonly truncated?: boolean;
}

/**
 * Deterministically retrieves exact line-numbered slices or literal-substring matches
 * (`+/-3` lines context) from an immutable `ContextStubRecord`, strictly capped to 12 KiB.
 * Zero regexes.
 */
export function expandContextStubRecord(
  record: ContextStubRecord,
  request: {
    readonly offset?: number;
    readonly limit?: number;
    readonly query?: string;
  },
): ExpandEvidenceResult {
  const lines = splitLinesVerbatim(record.text);
  const totalLines = lines.length;
  const query =
    typeof request.query === 'string' && request.query.length > 0 ? request.query : undefined;

  if (query !== undefined) {
    return expandByQuery(record, lines, query, request.offset, request.limit);
  }
  return expandBySlice(record, lines, totalLines, request.offset, request.limit);
}

function expandBySlice(
  record: ContextStubRecord,
  lines: readonly string[],
  totalLines: number,
  rawOffset: number | undefined,
  rawLimit: number | undefined,
): ExpandEvidenceResult {
  const startLine =
    typeof rawOffset === 'number' && Number.isSafeInteger(rawOffset) && rawOffset >= 1
      ? rawOffset
      : 1;
  const requestedLimit =
    typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit >= 1
      ? Math.min(rawLimit, EXPAND_EVIDENCE_MAX_LIMIT)
      : EXPAND_EVIDENCE_DEFAULT_LIMIT;

  if (totalLines === 0) {
    const text = `[expand_evidence handle=${record.handle} tool=${record.toolName} lines=0/0 bytes=0 sha256=${record.sha256Prefix}]\n(empty payload)`;
    return { ok: true, text, mode: 'slice', bytes: Buffer.byteLength(text, 'utf8'), totalLines: 0 };
  }

  if (startLine > totalLines) {
    const text = `[expand_evidence handle=${record.handle} tool=${record.toolName} totalLines=${totalLines} sha256=${record.sha256Prefix}]\nRequested offset ${startLine} exceeds totalLines (${totalLines}).`;
    return {
      ok: true,
      text,
      mode: 'slice',
      bytes: Buffer.byteLength(text, 'utf8'),
      totalLines,
      startLine,
      endLine: totalLines,
      truncated: false,
    };
  }

  const maxEndLine = Math.min(totalLines, startLine + requestedLimit - 1);
  const reservedOverheadBytes = 320;
  const bodyBudgetBytes = Math.max(1_024, EXPAND_EVIDENCE_MAX_BYTES - reservedOverheadBytes);
  const bodyLines: string[] = [];
  let usedBodyBytes = 0;
  let actualEndLine = startLine - 1;
  let truncatedByBytes = false;

  for (let lineNo = startLine; lineNo <= maxEndLine; lineNo += 1) {
    const rawLine = lines[lineNo - 1]!;
    const prefix = `${lineNo}: `;
    const formatted = `${prefix}${rawLine}`;
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + (bodyLines.length > 0 ? 1 : 0);
    if (usedBodyBytes + lineBytes <= bodyBudgetBytes) {
      bodyLines.push(formatted);
      usedBodyBytes += lineBytes;
      actualEndLine = lineNo;
    } else if (bodyLines.length === 0) {
      const suffix = ` ... [line ${lineNo} clipped at 12 KiB cap; full line bytes=${Buffer.byteLength(rawLine, 'utf8')}]`;
      const avail = Math.max(
        64,
        bodyBudgetBytes - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(suffix, 'utf8'),
      );
      bodyLines.push(`${prefix}${takeUtf8Prefix(rawLine, avail)}${suffix}`);
      actualEndLine = lineNo;
      truncatedByBytes = true;
      break;
    } else {
      truncatedByBytes = true;
      break;
    }
  }

  const header = `[expand_evidence handle=${record.handle} tool=${record.toolName} lines=${startLine}-${actualEndLine}/${totalLines} bytes=${record.bytes} sha256=${record.sha256Prefix}]`;
  const remainingLines = Math.max(0, totalLines - actualEndLine);
  const footer =
    remainingLines > 0
      ? `\n[... ${remainingLines} lines remaining${truncatedByBytes ? ' (capped at 12 KiB)' : ''}; next: expand_evidence(handle="${record.handle}", offset=${actualEndLine + 1}, limit=${requestedLimit})]`
      : '';
  let text = `${header}\n${bodyLines.join('\n')}${footer}`;
  if (Buffer.byteLength(text, 'utf8') > EXPAND_EVIDENCE_MAX_BYTES) {
    text = takeUtf8Prefix(text, EXPAND_EVIDENCE_MAX_BYTES);
  }
  return {
    ok: true,
    text,
    mode: 'slice',
    bytes: Buffer.byteLength(text, 'utf8'),
    totalLines,
    startLine,
    endLine: actualEndLine,
    truncated: truncatedByBytes || remainingLines > 0,
  };
}

function sliceUtf8ByteWindow(
  text: string,
  startByte: number,
  maxBytes: number,
): {
  readonly slice: string;
  readonly actualStartByte: number;
  readonly actualEndByte: number;
  readonly totalBytes: number;
} {
  const buf = Buffer.from(text, 'utf8');
  const totalBytes = buf.length;
  if (maxBytes <= 0 || totalBytes === 0) {
    return { slice: '', actualStartByte: 0, actualEndByte: 0, totalBytes };
  }
  let start = Math.max(0, Math.min(startByte, totalBytes));
  // Step back to a UTF-8 lead byte so we never cut mid-codepoint.
  while (start > 0 && start < totalBytes && (buf[start]! & 0xc0) === 0x80) {
    start -= 1;
  }
  let end = Math.min(totalBytes, start + maxBytes);
  // Step back end so the slice ends on a complete UTF-8 codepoint.
  while (end > start && end < totalBytes && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    slice: buf.subarray(start, end).toString('utf8'),
    actualStartByte: start,
    actualEndByte: end,
    totalBytes,
  };
}

function formatCenteredQueryLine(
  lineNo: number,
  rawLine: string,
  query: string,
  caseInsensitive: boolean,
  maxEntryBytes: number,
): string {
  const prefix = `${lineNo}: `;
  const matchCharIdx = caseInsensitive
    ? rawLine.toLowerCase().indexOf(query.toLowerCase())
    : rawLine.indexOf(query);
  const rawBytes = Buffer.byteLength(rawLine, 'utf8');
  if (matchCharIdx < 0) {
    const suffix = ` ... [line ${lineNo} clipped at 12 KiB cap]`;
    const avail = Math.max(
      64,
      maxEntryBytes - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(suffix, 'utf8'),
    );
    return `${prefix}${takeUtf8Prefix(rawLine, avail)}${suffix}`;
  }

  const safeCharIdx = Math.min(matchCharIdx, rawLine.length);
  const matchByteOffset = Buffer.byteLength(rawLine.slice(0, safeCharIdx), 'utf8');
  const queryBytes = Buffer.byteLength(query, 'utf8');
  const suffix = ` ... [line ${lineNo} centered at byte ${matchByteOffset}/${rawBytes}; clipped at 12 KiB cap]`;
  const leadEllipsis = '...';
  const avail = Math.max(
    64,
    maxEntryBytes -
      Buffer.byteLength(prefix, 'utf8') -
      Buffer.byteLength(suffix, 'utf8') -
      leadEllipsis.length,
  );
  const leadBytes = Math.min(
    QUERY_SINGLE_LINE_LEAD_BYTES,
    Math.max(0, Math.floor((avail - Math.min(avail, queryBytes)) * 0.25)),
  );
  let startByte = Math.max(0, matchByteOffset - leadBytes);
  if (startByte + avail > rawBytes) {
    startByte = Math.max(0, rawBytes - avail);
  }
  if (startByte > matchByteOffset) {
    startByte = matchByteOffset;
  }
  const win = sliceUtf8ByteWindow(rawLine, startByte, avail);
  const leading = win.actualStartByte > 0 ? leadEllipsis : '';
  return `${prefix}${leading}${win.slice}${suffix}`;
}

function expandByQuery(
  record: ContextStubRecord,
  lines: readonly string[],
  query: string,
  rawOffset: number | undefined,
  rawLimit: number | undefined,
): ExpandEvidenceResult {
  const totalLines = lines.length;
  const minLine =
    typeof rawOffset === 'number' && Number.isSafeInteger(rawOffset) && rawOffset >= 1
      ? rawOffset
      : 1;
  const maxShownLines =
    typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit >= 1
      ? Math.min(rawLimit, EXPAND_EVIDENCE_MAX_LIMIT)
      : EXPAND_EVIDENCE_MAX_LIMIT;

  const startIndex = Math.max(0, minLine - 1);
  let caseInsensitive = false;
  const matchIndices: number[] = [];
  for (let i = startIndex; i < totalLines; i += 1) {
    if (lines[i]!.includes(query)) {
      matchIndices.push(i);
    }
  }
  if (matchIndices.length === 0) {
    const queryLower = query.toLowerCase();
    for (let i = startIndex; i < totalLines; i += 1) {
      if (lines[i]!.toLowerCase().includes(queryLower)) {
        matchIndices.push(i);
      }
    }
    if (matchIndices.length > 0) {
      caseInsensitive = true;
    }
  }

  if (matchIndices.length === 0) {
    const text =
      `[expand_evidence handle=${record.handle} tool=${record.toolName} query=${JSON.stringify(query)} matches=0 totalLines=${totalLines} sha256=${record.sha256Prefix}]\n` +
      `No lines matched ${JSON.stringify(query)}${minLine > 1 ? ` from line ${minLine}` : ''}.`;
    return {
      ok: true,
      text,
      mode: 'query',
      bytes: Buffer.byteLength(text, 'utf8'),
      totalLines,
      matchCount: 0,
      truncated: false,
    };
  }

  const matchIndexSet = new Set(matchIndices);
  const hunks: { start: number; end: number }[] = [];
  for (const idx of matchIndices) {
    const s = Math.max(0, idx - EXPAND_EVIDENCE_QUERY_CONTEXT_LINES);
    const e = Math.min(totalLines - 1, idx + EXPAND_EVIDENCE_QUERY_CONTEXT_LINES);
    const prev = hunks[hunks.length - 1];
    if (prev && s <= prev.end + 1) {
      if (e > prev.end) prev.end = e;
    } else {
      hunks.push({ start: s, end: e });
    }
  }

  const reservedOverheadBytes = 360;
  const bodyBudgetBytes = Math.max(1_024, EXPAND_EVIDENCE_MAX_BYTES - reservedOverheadBytes);
  const outLines: string[] = [];
  let usedBodyBytes = 0;
  let emittedContentLines = 0;
  let lastEmittedLineNo = 0;
  let truncated = false;

  outer: for (let h = 0; h < hunks.length; h += 1) {
    const hunk = hunks[h]!;
    if (h > 0) {
      const sepBytes = 3;
      if (usedBodyBytes + sepBytes > bodyBudgetBytes) {
        truncated = true;
        break;
      }
      outLines.push('--');
      usedBodyBytes += sepBytes;
    }
    for (let idx = hunk.start; idx <= hunk.end; idx += 1) {
      if (emittedContentLines >= maxShownLines) {
        truncated = true;
        break outer;
      }
      const lineNo = idx + 1;
      const rawLine = lines[idx]!;
      const isMatchLine = matchIndexSet.has(idx);
      const prefix = `${lineNo}: `;
      const formatted = `${prefix}${rawLine}`;
      const lineBytes = Buffer.byteLength(formatted, 'utf8') + (outLines.length > 0 ? 1 : 0);
      if (usedBodyBytes + lineBytes <= bodyBudgetBytes) {
        outLines.push(formatted);
        usedBodyBytes += lineBytes;
        emittedContentLines += 1;
        lastEmittedLineNo = lineNo;
      } else if (!isMatchLine && lineBytes > QUERY_NON_MATCH_CONTEXT_LINE_CAP_BYTES) {
        // Never let a giant non-matching context line starve the actual match line.
        const sep = outLines.length > 0 ? 1 : 0;
        const remaining = bodyBudgetBytes - usedBodyBytes - sep;
        if (remaining < 96) {
          truncated = true;
          break outer;
        }
        const ctxCap = Math.min(QUERY_NON_MATCH_CONTEXT_LINE_CAP_BYTES, remaining);
        const entry = capUtf8WithSuffix(formatted, ctxCap, '... [context line clipped]');
        outLines.push(entry);
        usedBodyBytes += Buffer.byteLength(entry, 'utf8') + sep;
        emittedContentLines += 1;
        lastEmittedLineNo = lineNo;
      } else if (emittedContentLines === 0 || (isMatchLine && bodyBudgetBytes - usedBodyBytes >= 512)) {
        const sep = outLines.length > 0 ? 1 : 0;
        const entryBudget = Math.max(256, bodyBudgetBytes - usedBodyBytes - sep);
        const entry = formatCenteredQueryLine(lineNo, rawLine, query, caseInsensitive, entryBudget);
        outLines.push(entry);
        usedBodyBytes += Buffer.byteLength(entry, 'utf8') + sep;
        emittedContentLines += 1;
        lastEmittedLineNo = lineNo;
        truncated = true;
        break outer;
      } else {
        truncated = true;
        break outer;
      }
    }
  }

  const modeNote = caseInsensitive ? ' mode=case_insensitive' : ' mode=exact';
  const header = `[expand_evidence handle=${record.handle} tool=${record.toolName} query=${JSON.stringify(query)} matches=${matchIndices.length}${modeNote} totalLines=${totalLines} sha256=${record.sha256Prefix}]`;
  const nextMatchLine = matchIndices.find((idx) => idx + 1 > lastEmittedLineNo);
  const footer =
    truncated && nextMatchLine !== undefined
      ? `\n[... output capped at 12 KiB; continue with expand_evidence(handle="${record.handle}", query=${JSON.stringify(query)}, offset=${nextMatchLine + 1})]`
      : '';
  let text = `${header}\n${outLines.join('\n')}${footer}`;
  if (Buffer.byteLength(text, 'utf8') > EXPAND_EVIDENCE_MAX_BYTES) {
    text = takeUtf8Prefix(text, EXPAND_EVIDENCE_MAX_BYTES);
  }
  return {
    ok: true,
    text,
    mode: 'query',
    bytes: Buffer.byteLength(text, 'utf8'),
    totalLines,
    matchCount: matchIndices.length,
    truncated,
  };
}

const EXPAND_EVIDENCE_TOOL_SCHEMA = Type.Object(
  {
    handle: Type.String({
      description: 'Immutable context stub handle (e.g. "S1") from a stubbed tool result.',
    }),
    offset: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          '1-based starting line number (default: 1). With query, starts searching from this line.',
      }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: EXPAND_EVIDENCE_MAX_LIMIT,
        description:
          'Maximum number of lines to return (default: 150, always bounded to 12 KiB per call).',
      }),
    ),
    query: Type.Optional(
      Type.String({
        description:
          'Exact literal substring to locate in the stored output; returns matching lines with +/-3 lines of context (bounded to 12 KiB).',
      }),
    ),
  },
  { additionalProperties: false },
);

/**
 * Lightweight read-only tool registered ONLY when `toolOutputMode !== 'raw'` (`stub` or `filter`).
 */
export function createExpandEvidenceTool<TCtx extends ToolExecutionContext = ToolExecutionContext>(
  store: ContextStubStore,
): RuntimeTool<typeof EXPAND_EVIDENCE_TOOL_SCHEMA, TCtx> {
  return defineRuntimeTool<typeof EXPAND_EVIDENCE_TOOL_SCHEMA, TCtx>({
    name: EXPAND_EVIDENCE_TOOL_NAME,
    description:
      'Read exact line-numbered slices or literal substring matches (+/-3 lines context) from an immutable context stub handle (e.g. "S1") stored during this session. Read-only and bounded to 12 KiB per call.',
    schema: EXPAND_EVIDENCE_TOOL_SCHEMA,
    executionMode: 'parallel',
    source: 'builtin',
    execute: async (ctx, input): Promise<ToolResult> => {
      const handle = typeof input.handle === 'string' ? input.handle.trim() : '';
      const record = store.get(ctx.sessionId, handle);
      if (!record) {
        const available = store.listHandles(ctx.sessionId);
        const availNote =
          available.length > 0
            ? `Available handles: ${available.join(', ')}.`
            : 'No context stubs stored in this session yet.';
        const text = `Unknown context stub handle ${JSON.stringify(handle)}. ${availNote}`;
        return {
          tool_name: EXPAND_EVIDENCE_TOOL_NAME,
          text,
          content: [{ type: 'text', text }],
          details: { handle, found: false, availableHandles: available },
          isError: true,
        };
      }
      const expanded = expandContextStubRecord(record, {
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.query !== undefined ? { query: input.query } : {}),
      });
      return {
        tool_name: EXPAND_EVIDENCE_TOOL_NAME,
        text: expanded.text,
        content: [{ type: 'text', text: expanded.text }],
        details: {
          handle: record.handle,
          toolName: record.toolName,
          mode: expanded.mode,
          bytes: expanded.bytes,
          totalLines: record.totalLines,
          ...(expanded.startLine !== undefined ? { startLine: expanded.startLine } : {}),
          ...(expanded.endLine !== undefined ? { endLine: expanded.endLine } : {}),
          ...(expanded.matchCount !== undefined ? { matchCount: expanded.matchCount } : {}),
          ...(expanded.truncated !== undefined ? { truncated: expanded.truncated } : {}),
        },
      };
    },
  });
}
