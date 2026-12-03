import { chmod, mkdir, open, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import type { CodemodeStoreWrites } from '@mavis/codemode-host';

import { SandboxSessionTempManager } from '../../../sandbox/invocation-context.js';

export const PTC_STORE_MAX_KEY_LENGTH = 256;
export const PTC_STORE_MAX_DESC_LENGTH = 1_024;
export const PTC_STORE_REMINDER_DESC_MAX_CHARS = 100;
export const PTC_STORE_MAX_VALUE_BYTES = 16 * 1024 * 1024;

export type PtcStoreValueType = 'Array' | 'Object' | 'String' | 'Boolean' | 'null' | 'Number';

export interface PtcStoreWriteEntry {
  readonly key: string;
  readonly valueJson: string;
  readonly desc?: string;
}

export interface PtcStoreIndexEntry {
  readonly key: string;
  readonly type: PtcStoreValueType;
  readonly bytes: number;
  readonly desc?: string;
}

export interface PtcStoreCommitResult {
  readonly keys: readonly string[];
  readonly bytes: number;
}

export interface PtcStoreCommitOptions {
  readonly isStillCommitted?: () => boolean;
  readonly onPublished?: (result: PtcStoreCommitResult) => void;
}

export interface PtcSessionStoreLogger {
  warn(message: string, context?: Record<string, unknown>): void;
}

export interface PtcStoreFilePort {
  ensureDirectory(sessionId: string): Promise<void>;
  append(sessionId: string, chunk: Uint8Array): Promise<void>;
  size(sessionId: string): Promise<number>;
  read(sessionId: string, offset: number, length: number): Promise<string>;
  truncate(sessionId: string, length: number): Promise<void>;
  removeSession(sessionId: string): Promise<void>;
  close?(): Promise<void>;
}

export interface PtcSessionStoreOptions {
  readonly files?: PtcStoreFilePort;
  readonly tempManager?: SandboxSessionTempManager;
  readonly readLiveTurnIds?: (sessionId: string) => Promise<ReadonlySet<string>>;
  readonly now?: () => number;
  readonly logger?: PtcSessionStoreLogger;
}

interface PtcStoreRecord {
  readonly seq: number;
  readonly turnId: string;
  readonly key: string;
  readonly type: PtcStoreValueType;
  readonly bytes: number;
  readonly desc?: string;
  readonly offset: number;
}

interface SessionStoreState {
  records: PtcStoreRecord[];
  nextSeq: number;
  fileBytes: number;
  tail: Promise<void>;
  poisoned?: boolean;
  needsRebuild?: boolean;
}

function classifyJsonType(valueJson: string): PtcStoreValueType {
  const trimmed = valueJson.trimStart();
  const first = trimmed[0];
  if (first === '[') return 'Array';
  if (first === '{') return 'Object';
  if (first === '"') return 'String';
  if (first === 't' || first === 'f') return 'Boolean';
  if (first === 'n') return 'null';
  return 'Number';
}

function normalizeDesc(desc: string | undefined): string | undefined {
  if (desc === undefined) return undefined;
  const compact = desc.replace(/\s+/gu, ' ').trim();
  if (!compact) return undefined;
  return compact.length > PTC_STORE_MAX_DESC_LENGTH
    ? compact.slice(0, PTC_STORE_MAX_DESC_LENGTH)
    : compact;
}

function clipReminderDesc(desc: string): string {
  if (desc.length <= PTC_STORE_REMINDER_DESC_MAX_CHARS) return desc;
  return `${desc.slice(0, PTC_STORE_REMINDER_DESC_MAX_CHARS - 1)}…`;
}

export function formatPtcStoreBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/u, '')} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/u, '')} KiB`;
  return `${bytes} B`;
}

export function validatePtcStoreWrite(
  write: PtcStoreWriteEntry,
  maxBytes: number = PTC_STORE_MAX_VALUE_BYTES,
): void {
  if (typeof write.key !== 'string' || write.key.length === 0) {
    throw new Error('PTC store key must be a non-empty string.');
  }
  if (write.key.length > PTC_STORE_MAX_KEY_LENGTH) {
    throw new Error(`PTC store key is longer than ${PTC_STORE_MAX_KEY_LENGTH} characters.`);
  }
  if (typeof write.valueJson !== 'string') {
    throw new Error('PTC store value must be JSON text.');
  }
  if (write.desc !== undefined && typeof write.desc !== 'string') {
    throw new Error('PTC store desc must be a string.');
  }
  const valueBytes = Buffer.byteLength(write.valueJson, 'utf8');
  if (valueBytes > maxBytes) {
    throw new Error(
      `PTC stored value is ${valueBytes} bytes, over the ${maxBytes}-byte limit; store a smaller value.`,
    );
  }
  try {
    JSON.parse(write.valueJson);
  } catch {
    throw new Error('PTC store value must be JSON text.');
  }
}

export class PtcSessionStore {
  readonly #files?: PtcStoreFilePort;
  readonly #tempManager: SandboxSessionTempManager;
  readonly #ownsTempManager: boolean;
  readonly #readLiveTurnIds?: (sessionId: string) => Promise<ReadonlySet<string>>;
  readonly #now: () => number;
  readonly #logger?: PtcSessionStoreLogger;
  readonly #sessions = new Map<string, SessionStoreState>();
  #initialized?: Promise<void>;

  constructor(options: PtcSessionStoreOptions = {}) {
    this.#files = options.files;
    this.#ownsTempManager = options.files === undefined && options.tempManager === undefined;
    this.#tempManager = options.tempManager ?? new SandboxSessionTempManager();
    this.#readLiveTurnIds = options.readLiveTurnIds;
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger;
  }

  async #ensureInitialized(): Promise<void> {
    this.#initialized ??= this.#tempManager.initialize();
    await this.#initialized;
  }

  #getOrCreateState(sessionId: string): SessionStoreState {
    let state = this.#sessions.get(sessionId);
    if (!state) {
      state = { records: [], nextSeq: 1, fileBytes: 0, tail: Promise.resolve() };
      this.#sessions.set(sessionId, state);
    }
    return state;
  }

  async #storeDir(sessionId: string): Promise<string> {
    await this.#ensureInitialized();
    const sessionDir = await this.#tempManager.sessionDir(sessionId);
    const dir = join(sessionDir, 'ptc-var');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    return dir;
  }

  async #storeFilePath(sessionId: string): Promise<string> {
    return join(await this.#storeDir(sessionId), 'store.jsonl');
  }

  async #fileSize(filePath: string): Promise<number> {
    try {
      return (await stat(filePath)).size;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return 0;
      throw error;
    }
  }

  async #appendBuffer(filePath: string, buffer: Buffer): Promise<void> {
    const handle = await open(filePath, 'a', 0o600);
    try {
      let writtenTotal = 0;
      while (writtenTotal < buffer.length) {
        const { bytesWritten } = await handle.write(
          buffer,
          writtenTotal,
          buffer.length - writtenTotal,
        );
        if (bytesWritten <= 0) {
          throw new Error(`PTC store append made no progress at ${writtenTotal} bytes.`);
        }
        writtenTotal += bytesWritten;
      }
    } finally {
      await handle.close();
    }
  }

  async #readValueBytes(filePath: string, offset: number, bytes: number): Promise<string> {
    const handle = await open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(bytes);
      let readTotal = 0;
      while (readTotal < bytes) {
        const { bytesRead } = await handle.read(
          buffer,
          readTotal,
          bytes - readTotal,
          offset + readTotal,
        );
        if (bytesRead <= 0) {
          throw new Error(`PTC store read ${readTotal} of ${bytes} bytes at offset ${offset}.`);
        }
        readTotal += bytesRead;
      }
      return buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  }

  #enqueue<T>(sessionId: string, fn: (state: SessionStoreState) => Promise<T>): Promise<T> {
    const state = this.#getOrCreateState(sessionId);
    const run = state.tail.then(() => fn(state));
    state.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Prepare session store state before starting a `run_code` execution.
   * Rebuilds surviving turns after a `/rewind` context reset.
   */
  async prepare(sessionId: string): Promise<void> {
    await this.#enqueue(sessionId, async (state) => {
      if (!state.needsRebuild) return;
      state.needsRebuild = false;
      if (!this.#readLiveTurnIds) {
        state.records = [];
        return;
      }
      try {
        const liveTurns = await this.#readLiveTurnIds(sessionId);
        state.records = state.records.filter((record) => liveTurns.has(record.turnId));
      } catch (error) {
        this.#logger?.warn('ptc session store rebuild could not read the surviving turns', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        state.records = [];
      }
    });
  }

  /** Latest deduplicated index of stored keys for `sessionId`. */
  index(sessionId: string): readonly PtcStoreIndexEntry[] {
    const state = this.#sessions.get(sessionId);
    if (!state || state.needsRebuild || state.records.length === 0) return [];
    const latest = new Map<string, PtcStoreRecord>();
    for (const record of state.records) {
      latest.delete(record.key);
      latest.set(record.key, record);
    }
    return [...latest.values()].map((record) => ({
      key: record.key,
      type: record.type,
      bytes: record.bytes,
      ...(record.desc !== undefined ? { desc: record.desc } : {}),
    }));
  }

  /** Read the current key -> parsed JSON value snapshot from `store.jsonl`. */
  async snapshot(sessionId: string): Promise<Record<string, unknown>> {
    await this.prepare(sessionId);
    return this.#enqueue(sessionId, async (state) => {
      if (state.records.length === 0) return {};
      const filePath = this.#files ? undefined : await this.#storeFilePath(sessionId);
      const latest = new Map<string, PtcStoreRecord>();
      for (const record of state.records) {
        latest.set(record.key, record);
      }
      const out: Record<string, unknown> = {};
      for (const [key, record] of latest) {
        const raw = this.#files
          ? await this.#files.read(sessionId, record.offset, record.bytes)
          : await this.#readValueBytes(filePath!, record.offset, record.bytes);
        out[key] = JSON.parse(raw);
      }
      return out;
    });
  }

  /** Read a single key's raw JSON text from `store.jsonl`, or `undefined` if missing. */
  async readRaw(sessionId: string, key: string): Promise<string | undefined> {
    await this.prepare(sessionId);
    return this.#enqueue(sessionId, async (state) => {
      let matched: PtcStoreRecord | undefined;
      for (let i = state.records.length - 1; i >= 0; i -= 1) {
        if (state.records[i]!.key === key) {
          matched = state.records[i];
          break;
        }
      }
      if (!matched) return undefined;
      if (this.#files) {
        return this.#files.read(sessionId, matched.offset, matched.bytes);
      }
      const filePath = await this.#storeFilePath(sessionId);
      return this.#readValueBytes(filePath, matched.offset, matched.bytes);
    });
  }

  /** Append validated writes to `<sessionTempDir>/ptc-var/store.jsonl`. */
  async commit(
    sessionId: string,
    turnId: string,
    writes: readonly PtcStoreWriteEntry[],
    options: PtcStoreCommitOptions = {},
  ): Promise<PtcStoreCommitResult> {
    if (writes.length === 0) return { keys: [], bytes: 0 };
    for (const write of writes) validatePtcStoreWrite(write);

    return this.#enqueue(sessionId, async (state) => {
      if (state.poisoned) {
        throw new Error('PTC session store offsets are no longer trustworthy for this session.');
      }
      const filePath = this.#files ? undefined : await this.#storeFilePath(sessionId);
      const actualSize = this.#files
        ? await this.#files.size(sessionId)
        : await this.#fileSize(filePath!);
      if (actualSize !== state.fileBytes) {
        this.#logger?.warn('ptc session store file changed outside the store', {
          sessionId,
          expectedBytes: state.fileBytes,
          actualBytes: actualSize,
        });
        state.records = [];
        state.fileBytes = actualSize;
      }

      const previousDescByKey = new Map<string, string>();
      for (const record of state.records) {
        if (record.desc !== undefined) previousDescByKey.set(record.key, record.desc);
      }

      const startOffset = state.fileBytes;
      let cursor = startOffset;
      let nextSeq = state.nextSeq;
      const ts = this.#now();
      const buffers: Buffer[] = [];
      const newRecords: PtcStoreRecord[] = [];
      let totalValueBytes = 0;

      for (const write of writes) {
        const desc = normalizeDesc(write.desc) ?? previousDescByKey.get(write.key);
        if (desc !== undefined) previousDescByKey.set(write.key, desc);
        const prefix =
          `{"seq":${nextSeq},"turn_id":${JSON.stringify(turnId)},` +
          `"key":${JSON.stringify(write.key)},"desc":${desc === undefined ? 'null' : JSON.stringify(desc)},` +
          `"ts":${ts},"value":`;
        const prefixBuf = Buffer.from(prefix, 'utf8');
        const valueBuf = Buffer.from(write.valueJson, 'utf8');
        const suffixBuf = Buffer.from('}\n', 'utf8');
        const valueOffset = cursor + prefixBuf.length;

        buffers.push(prefixBuf, valueBuf, suffixBuf);
        cursor += prefixBuf.length + valueBuf.length + suffixBuf.length;
        totalValueBytes += valueBuf.length;

        newRecords.push({
          seq: nextSeq,
          turnId,
          key: write.key,
          type: classifyJsonType(write.valueJson),
          bytes: valueBuf.length,
          ...(desc !== undefined ? { desc } : {}),
          offset: valueOffset,
        });
        nextSeq += 1;
      }

      if (options.isStillCommitted && !options.isStillCommitted()) {
        return { keys: [], bytes: 0 };
      }

      const payload = Buffer.concat(buffers);
      if (this.#files) {
        await this.#files.ensureDirectory(sessionId);
        await this.#files.append(sessionId, payload);
      } else {
        await this.#appendBuffer(filePath!, payload);
      }

      if (options.isStillCommitted && !options.isStillCommitted()) {
        try {
          if (this.#files) {
            await this.#files.truncate(sessionId, startOffset);
          } else {
            await truncate(filePath!, startOffset);
          }
        } catch {
          state.poisoned = true;
        }
        return { keys: [], bytes: 0 };
      }

      state.records.push(...newRecords);
      state.nextSeq = nextSeq;
      state.fileBytes = cursor;
      const result: PtcStoreCommitResult = {
        keys: [...new Set(newRecords.map((r) => r.key))],
        bytes: totalValueBytes,
      };
      options.onPublished?.(result);
      return result;
    });
  }

  /** Commit `CodemodeStoreWrites` returned by `executeCodemodeScript`. */
  async commitCodemodeWrites(
    sessionId: string,
    turnId: string,
    writes: CodemodeStoreWrites,
    options: PtcStoreCommitOptions = {},
  ): Promise<PtcStoreCommitResult> {
    if (options.isStillCommitted && !options.isStillCommitted()) {
      return { keys: [], bytes: 0 };
    }
    const entries: PtcStoreWriteEntry[] = [];
    for (const [key, value] of Object.entries(writes.set)) {
      const valueJson = JSON.stringify(value);
      if (valueJson === undefined) continue;
      const desc = writes.descriptions?.[key];
      entries.push({ key, valueJson, ...(desc !== undefined ? { desc } : {}) });
    }
    for (const entry of entries) validatePtcStoreWrite(entry);

    let removedRecords: PtcStoreRecord[] = [];
    if (writes.delete.length > 0) {
      const deleted = new Set(writes.delete);
      await this.#enqueue(sessionId, async (state) => {
        if (options.isStillCommitted && !options.isStillCommitted()) return;
        removedRecords = state.records.filter((record) => deleted.has(record.key));
        state.records = state.records.filter((record) => !deleted.has(record.key));
      });
    }
    if (entries.length === 0) return { keys: [], bytes: 0 };
    const committed = await this.commit(sessionId, turnId, entries, options);
    if (
      removedRecords.length > 0 &&
      committed.keys.length === 0 &&
      options.isStillCommitted &&
      !options.isStillCommitted()
    ) {
      await this.#enqueue(sessionId, async (state) => {
        state.records = [...state.records, ...removedRecords].sort((a, b) => a.seq - b.seq);
      });
    }
    return committed;
  }

  /** Mark session for turn-survival rebuild on next `prepare()` (e.g. after `/rewind`). */
  markContextReset(sessionId: string): void {
    const state = this.#sessions.get(sessionId);
    if (state) state.needsRebuild = true;
  }

  /** Copy surviving stored values into a forked session. */
  async copySession(
    fromSessionId: string,
    toSessionId: string,
    survivingTurnIds?: ReadonlySet<string>,
  ): Promise<void> {
    const sourceState = this.#sessions.get(fromSessionId);
    if (!sourceState || sourceState.records.length === 0) return;
    await this.prepare(fromSessionId);
    const sourceRecords = await this.#enqueue(fromSessionId, async (state) => {
      const filtered = survivingTurnIds
        ? state.records.filter((record) => survivingTurnIds.has(record.turnId))
        : [...state.records];
      if (filtered.length === 0) return [];
      const filePath = this.#files ? undefined : await this.#storeFilePath(fromSessionId);
      const copied: { turnId: string; write: PtcStoreWriteEntry }[] = [];
      for (const record of filtered) {
        const valueJson = this.#files
          ? await this.#files.read(fromSessionId, record.offset, record.bytes)
          : await this.#readValueBytes(filePath!, record.offset, record.bytes);
        copied.push({
          turnId: record.turnId,
          write: {
            key: record.key,
            valueJson,
            ...(record.desc !== undefined ? { desc: record.desc } : {}),
          },
        });
      }
      return copied;
    });
    for (const item of sourceRecords) {
      await this.commit(toSessionId, item.turnId, [item.write]);
    }
  }

  /** Delete in-memory index and on-disk `ptc-var` directory for `sessionId`. */
  async deleteSession(sessionId: string): Promise<void> {
    const existing = this.#sessions.get(sessionId);
    if (existing) {
      await existing.tail;
      this.#sessions.delete(sessionId);
    }
    if (this.#files) {
      try {
        await this.#files.removeSession(sessionId);
      } catch {
        // Best-effort cleanup on session deletion.
      }
      return;
    }
    if (!this.#initialized) return;
    try {
      await this.#initialized;
      const sessionDir = await this.#tempManager.sessionDir(sessionId);
      await rm(join(sessionDir, 'ptc-var'), { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on session deletion.
    }
  }

  /** Render the compaction reminder block for surviving stored values, or `undefined` if empty. */
  renderCompactionReminder(sessionId: string): string | undefined {
    const state = this.#sessions.get(sessionId);
    if (!state || state.needsRebuild) return undefined;
    const entries = this.index(sessionId);
    if (entries.length === 0) return undefined;
    const lines = [
      'PTC stored values:',
      ...entries.map((entry) => {
        const sizeText = formatPtcStoreBytes(entry.bytes);
        const descSuffix = entry.desc ? `, ${clipReminderDesc(entry.desc)}` : '';
        return `- ${entry.key}: ${entry.type}, ${sizeText}${descSuffix}`;
      }),
    ];
    return lines.join('\n');
  }

  /** Dispose store state and close the underlying temp manager or files port. */
  async close(): Promise<void> {
    this.#sessions.clear();
    if (this.#files) {
      await this.#files.close?.();
      return;
    }
    if (this.#ownsTempManager && this.#initialized) {
      try {
        await this.#initialized;
      } catch {
        // Ignore init error during close.
      }
      await this.#tempManager.close();
    }
  }
}
