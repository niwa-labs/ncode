import { lstat, readdir, readFile } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';

import {
  canonicalActiveHistoryRevision,
  canonicalHistoryRevision,
  readVerifiedCanonicalSnapshot,
  type CanonicalHistoryEnvelope,
} from '../../../sessions/representation/canonical-history-contract.js';
import { createCanonicalHistoryFileAdapter } from '../../../sessions/representation/canonical-history.js';

const SNAPSHOT_NAME = /^g(\d{12})--([A-Za-z0-9][A-Za-z0-9._-]*)\.jsonl$/u;
const EXTERNAL_USER_ID = /^msg-user-v1-.+$/u;

type HistoryArtifactKind = 'snapshot' | 'active';

export interface CanonicalHistorySnapshotEntry {
  readonly messageId: string;
  readonly turnId: string;
  readonly role: string;
  readonly toolCallId?: string;
  readonly toolCallIds?: readonly string[];
}

export function toCanonicalHistorySnapshotEntry(
  envelope: CanonicalHistoryEnvelope,
): CanonicalHistorySnapshotEntry {
  const message = envelope.message;
  const base: CanonicalHistorySnapshotEntry = {
    messageId: envelope.message_id,
    turnId: envelope.turn_id,
    role: message.role,
  };
  if (message.role === 'toolResult' && typeof message['toolCallId'] === 'string') {
    return { ...base, toolCallId: message['toolCallId'] };
  }
  if (message.role !== 'assistant' || !Array.isArray(message['content'])) {
    return base;
  }
  const toolCallIds = message['content'].flatMap((block) =>
    isRecord(block) && block['type'] === 'toolCall' && typeof block['id'] === 'string'
      ? [block['id']]
      : [],
  );
  return toolCallIds.length > 0 ? { ...base, toolCallIds } : base;
}

export interface HistoryCatalogArtifactV1 {
  readonly generation: number;
  readonly kind: HistoryArtifactKind;
  readonly fileName: string;
  readonly revision: string;
  readonly byteLength: number;
  readonly messageCount: number;
}

export interface HistoryCatalogV1 {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly activeGeneration: number;
  readonly activeRevision: string;
  readonly artifacts: readonly HistoryCatalogArtifactV1[];
}

export interface UserMessageLocatorV1 {
  readonly schemaVersion: 1;
  readonly messageId: `msg-user-v1-${string}`;
  readonly generation: number;
  readonly lineNumber: number;
  readonly byteOffset: number;
  readonly artifactRevision: string;
}

export interface CanonicalHistoryScannerPaths {
  readonly activePath: string;
  readonly snapshotsPath: string;
  readonly sessionId: string;
}

export interface CanonicalHistoryScannerResult {
  readonly catalog: HistoryCatalogV1;
  readonly locators: readonly UserMessageLocatorV1[];
  readonly orphans: readonly string[];
  readonly snapshotEntries?: ReadonlyMap<string, readonly CanonicalHistorySnapshotEntry[]>;
}

export interface ScanCanonicalHistoryOptions {
  readonly locate?: LocateLines;
  readonly collectEntries?: boolean;
}

export class HistoryScannerError extends Error {
  constructor(
    readonly code: HistoryScannerErrorCode,
    cause?: unknown,
  ) {
    super(`Canonical history scan failed: ${code}`, { cause });
    this.name = 'HistoryScannerError';
  }
}

export type HistoryScannerErrorCode =
  | 'external-user-lineage-conflict'
  | 'artifact-revision-mismatch'
  | 'parent-mismatch'
  | 'parent-snapshot-missing'
  | 'invalid-generation-marker'
  | 'malformed-jsonl'
  | 'sequence-corruption'
  | 'unsafe-artifact';

/** Session provider reuse is bounded to the last active file, never a freshness check. */
export function createCanonicalHistoryScanner() {
  let cached:
    | {
        path: string;
        bytes: Buffer;
        locations: readonly LineLocation[];
        nextLine: number;
        nextOffset: number;
      }
    | undefined;
  const locate: LocateLines = (path, bytes) => {
    const previous = cached?.path === path ? cached : undefined;
    if (previous && bytes.equals(previous.bytes)) return previous.locations;
    const reuse =
      previous &&
      previous.bytes.at(-1) === 10 &&
      bytes.length >= previous.bytes.length &&
      bytes.subarray(0, previous.bytes.length).equals(previous.bytes);
    const locations: LineLocation[] = reuse ? [...previous.locations] : [];
    const prefix = reuse ? previous.bytes.length : 0;
    // Match the original decoded UTF-8 offset convention, including replacement characters.
    let byteOffset = reuse ? previous.nextOffset : 0;
    let lineNumber = reuse ? previous.nextLine : 0;
    const lines = bytes.toString('utf8', prefix).split('\n');
    if (lines.at(-1) === '') lines.pop();
    for (const line of lines) {
      lineNumber++;
      const nextByteOffset = byteOffset + Buffer.byteLength(line, 'utf8') + 1;
      if (line.length > 0) locations.push({ lineNumber, byteOffset });
      byteOffset = nextByteOffset;
    }
    // Keep only one bounded active file. Large files retain no additional byte buffer.
    cached =
      bytes.length <= 4 * 1024 * 1024
        ? {
            path,
            bytes,
            locations,
            nextLine: lineNumber,
            nextOffset: byteOffset,
          }
        : undefined;
    return locations;
  };
  return (
    paths: CanonicalHistoryScannerPaths,
    files: ReturnType<typeof createCanonicalHistoryFileAdapter>,
  ) => scanCanonicalHistoryArtifacts(paths, files, locate);
}

interface LineLocation {
  readonly lineNumber: number;
  readonly byteOffset: number;
}
type LocateLines = (path: string, bytes: Buffer) => readonly LineLocation[];

export async function scanCanonicalHistoryArtifacts(
  paths: CanonicalHistoryScannerPaths,
  files = createCanonicalHistoryFileAdapter(),
  locateOrOptions?: LocateLines | ScanCanonicalHistoryOptions,
): Promise<CanonicalHistoryScannerResult> {
  const locate = typeof locateOrOptions === 'function' ? locateOrOptions : locateOrOptions?.locate;
  const collectEntries =
    typeof locateOrOptions === 'object' && locateOrOptions?.collectEntries === true;
  let activeBytes: Buffer | undefined;
  const activeRead =
    locate && files.readActiveWithBytes
      ? files.readActiveWithBytes(paths.activePath).then(({ records, bytes }) => {
          activeBytes = bytes;
          return records;
        })
      : files.readActiveStrict(paths.activePath);
  const activeBase = await readActiveArtifact(activeRead, paths.activePath);
  const activeGeneration = inferActiveGeneration(activeBase.records);
  const active = { ...activeBase, generation: activeGeneration };
  const activeMarker = readV2Marker(active.records[0], activeGeneration);
  const names = await listSnapshotNames(paths.snapshotsPath);
  const chain = await scanReachableSnapshots(
    active.generation,
    activeMarker,
    names,
    collectEntries,
  );
  const reachable: ScannedArtifact[] = [...chain.artifacts];
  const activeScanned: ScannedActiveArtifact = {
    ...active,
    generation: active.generation,
    fileName: 'messages.jsonl',
  };
  reachable.push(activeScanned);
  const locators = await collectUserMessageLocators(reachable, locate, activeBytes);
  return {
    catalog: {
      schemaVersion: 1,
      sessionId: paths.sessionId,
      activeGeneration: active.generation,
      activeRevision: active.revision,
      artifacts: reachable.map(toCatalogArtifact),
    },
    locators,
    orphans: names
      .filter((entry) => !chain.reachedNames.has(entry.fileName))
      .map((entry) => entry.fileName),
    ...(chain.snapshotEntries ? { snapshotEntries: chain.snapshotEntries } : {}),
  };
}

/** Verifies that staged active records link cleanly to the declared contiguous snapshot chain. */
export function assertStagedGenerationReachable(
  generation: number,
  active: readonly CanonicalHistoryEnvelope[],
  snapshots: readonly {
    readonly generation: number;
    readonly fileName: string;
    readonly revision: string;
  }[],
): void {
  let marker: Marker | undefined;
  try {
    if (inferActiveGeneration(active) !== generation) {
      throw stagedGenerationUnreachableError();
    }
    marker = readV2Marker(active[0], generation);
  } catch (error) {
    throw stagedGenerationUnreachableError(error);
  }
  const generations = snapshots.map((snapshot) => snapshot.generation).sort((a, b) => a - b);
  if (generations.length !== generation || generations.some((value, index) => value !== index)) {
    throw stagedGenerationUnreachableError();
  }
  if (generation === 0) return;
  const parent = snapshots.find((snapshot) => snapshot.generation === generation - 1);
  if (
    !parent ||
    marker?.parentSnapshot.generation !== parent.generation ||
    marker.parentSnapshot.compactionId !== SNAPSHOT_NAME.exec(parent.fileName)?.[2] ||
    marker.parentSnapshot.revision !== parent.revision
  ) {
    throw stagedGenerationUnreachableError();
  }
}

function stagedGenerationUnreachableError(cause?: unknown): Error {
  return new Error(
    'Staged canonical history generation is not reachable',
    cause === undefined ? undefined : { cause },
  );
}

type SnapshotName = Awaited<ReturnType<typeof listSnapshotNames>>[number];

async function scanReachableSnapshots(
  activeGeneration: number,
  activeMarker: Marker | undefined,
  names: readonly SnapshotName[],
  collectEntries: boolean,
): Promise<{
  readonly artifacts: readonly ScannedSnapshotArtifact[];
  readonly reachedNames: Set<string>;
  readonly snapshotEntries?: ReadonlyMap<string, readonly CanonicalHistorySnapshotEntry[]>;
}> {
  const byGeneration = groupSnapshotsByGeneration(names);
  const artifacts: ScannedSnapshotArtifact[] = [];
  const reachedNames = new Set<string>();
  const snapshotEntries = collectEntries
    ? new Map<string, readonly CanonicalHistorySnapshotEntry[]>()
    : undefined;
  let generation = activeGeneration;
  let marker = activeMarker;
  while (generation > 0) {
    const parent = await readReachableParent({
      generation,
      marker,
      byGeneration,
      reachedNames,
      collectEntries,
    });
    artifacts.unshift(parent.artifact);
    if (snapshotEntries && parent.entries) {
      snapshotEntries.set(parent.artifact.fileName, parent.entries);
    }
    generation = parent.artifact.generation;
    marker = parent.marker;
  }
  return {
    artifacts,
    reachedNames,
    ...(snapshotEntries ? { snapshotEntries } : {}),
  };
}

function groupSnapshotsByGeneration(
  names: readonly SnapshotName[],
): ReadonlyMap<number, readonly SnapshotName[]> {
  const grouped = new Map<number, SnapshotName[]>();
  for (const entry of names) {
    const entries = grouped.get(entry.generation) ?? [];
    entries.push(entry);
    grouped.set(entry.generation, entries);
  }
  return grouped;
}

async function readReachableParent(input: {
  readonly generation: number;
  readonly marker: Marker | undefined;
  readonly byGeneration: ReadonlyMap<number, readonly SnapshotName[]>;
  readonly reachedNames: Set<string>;
  readonly collectEntries: boolean;
}): Promise<{
  readonly artifact: ScannedSnapshotArtifact;
  readonly marker: Marker | undefined;
  readonly entries?: readonly CanonicalHistorySnapshotEntry[];
}> {
  const { generation, marker, byGeneration, reachedNames, collectEntries } = input;
  if (!marker) throw new HistoryScannerError('invalid-generation-marker');
  const parent = marker.parentSnapshot;
  if (parent.generation !== generation - 1) throw new HistoryScannerError('parent-mismatch');
  const snapshot = byGeneration
    .get(parent.generation)
    ?.find((entry) => entry.compactionId === parent.compactionId);
  if (!snapshot) throw new HistoryScannerError('parent-snapshot-missing');
  if (!snapshot.regular) throw new HistoryScannerError('unsafe-artifact');
  if (reachedNames.has(snapshot.fileName)) {
    throw new HistoryScannerError('invalid-generation-marker');
  }
  reachedNames.add(snapshot.fileName);
  const scanned = await readSnapshotArtifact(snapshot.path, parent.revision, collectEntries);
  return {
    artifact: {
      ...scanned.artifact,
      generation: snapshot.generation,
      fileName: snapshot.fileName,
    },
    marker: readV2Marker(scanned.firstEnvelope, snapshot.generation),
    ...(scanned.entries ? { entries: scanned.entries } : {}),
  };
}

async function collectUserMessageLocators(
  artifacts: readonly ScannedArtifact[],
  locate?: LocateLines,
  activeBytes?: Buffer,
): Promise<readonly UserMessageLocatorV1[]> {
  const lineage = new Map<
    string,
    { readonly fingerprint: string; readonly lastGeneration: number }
  >();
  const locators: UserMessageLocatorV1[] = [];
  for (const artifact of artifacts) {
    if (artifact.kind === 'snapshot') {
      for (const externalUser of artifact.externalUsers) {
        recordExternalUserLocator(artifact, externalUser, lineage, locators);
      }
      continue;
    }
    if (locate) {
      const bytes = activeBytes ?? (await readFile(artifact.path));
      const locations = locate(artifact.path, bytes);
      for (const [index, location] of locations.entries()) {
        collectRecordLocator(artifact, artifact.records[index], location, lineage, locators);
      }
    } else {
      const raw = await readFile(artifact.path, 'utf8');
      collectArtifactLocators(artifact, raw, lineage, locators);
    }
  }
  return locators;
}

function collectArtifactLocators(
  artifact: ScannedActiveArtifact,
  raw: string,
  lineage: Map<string, { readonly fingerprint: string; readonly lastGeneration: number }>,
  locators: UserMessageLocatorV1[],
): void {
  let offset = 0;
  let recordIndex = 0;
  raw.split('\n').forEach((line, index) => {
    if (line.length > 0) {
      const parsed = artifact.records[recordIndex];
      recordIndex += 1;
      collectRecordLocator(
        artifact,
        parsed,
        { lineNumber: index + 1, byteOffset: offset },
        lineage,
        locators,
      );
    }
    offset += Buffer.byteLength(line, 'utf8') + 1;
  });
}

interface ScannedExternalUserRecord {
  readonly messageId: `msg-user-v1-${string}`;
  readonly role: string;
  readonly fingerprint: string;
  readonly lineNumber: number;
  readonly byteOffset: number;
}

function collectRecordLocator(
  artifact: ScannedArtifact,
  parsed: CanonicalHistoryEnvelope | undefined,
  location: { readonly lineNumber: number; readonly byteOffset: number },
  lineage: Map<string, { readonly fingerprint: string; readonly lastGeneration: number }>,
  locators: UserMessageLocatorV1[],
): void {
  if (parsed && isExternalUserId(parsed.message_id)) {
    recordExternalUserLocator(
      artifact,
      {
        messageId: parsed.message_id,
        role: parsed.message.role,
        fingerprint: externalUserFingerprint(parsed),
        lineNumber: location.lineNumber,
        byteOffset: location.byteOffset,
      },
      lineage,
      locators,
    );
  }
}

function recordExternalUserLocator(
  artifact: ScannedArtifact,
  record: ScannedExternalUserRecord,
  lineage: Map<string, { readonly fingerprint: string; readonly lastGeneration: number }>,
  locators: UserMessageLocatorV1[],
): void {
  if (record.role !== 'user') {
    throw new HistoryScannerError('external-user-lineage-conflict');
  }
  const previous = lineage.get(record.messageId);
  if (
    previous &&
    (previous.fingerprint !== record.fingerprint || previous.lastGeneration + 1 !== artifact.generation)
  ) {
    throw new HistoryScannerError('external-user-lineage-conflict');
  }
  lineage.set(record.messageId, {
    fingerprint: record.fingerprint,
    lastGeneration: artifact.generation,
  });
  if (!previous) {
    locators.push({
      schemaVersion: 1,
      messageId: record.messageId,
      generation: artifact.generation,
      lineNumber: record.lineNumber,
      byteOffset: record.byteOffset,
      artifactRevision: artifact.revision,
    });
  }
}

function externalUserFingerprint(envelope: CanonicalHistoryEnvelope): string {
  const semanticEnvelope: CanonicalHistoryEnvelope = {
    message_id: envelope.message_id,
    turn_id: envelope.turn_id,
    message: envelope.message,
    ...(envelope.turn_config ? { turn_config: envelope.turn_config } : {}),
  };
  return canonicalHistoryRevision([semanticEnvelope]);
}

interface ScannedArtifactBase {
  readonly path: string;
  readonly revision: string;
  readonly generation: number;
  readonly fileName: string;
  readonly byteLength: number;
  readonly messageCount: number;
}

interface ScannedActiveArtifact extends ScannedArtifactBase {
  readonly kind: 'active';
  readonly records: readonly CanonicalHistoryEnvelope[];
}

interface ScannedSnapshotArtifact extends ScannedArtifactBase {
  readonly kind: 'snapshot';
  readonly externalUsers: readonly ScannedExternalUserRecord[];
}

type ScannedArtifact = ScannedActiveArtifact | ScannedSnapshotArtifact;

function toCatalogArtifact(artifact: ScannedArtifact): HistoryCatalogArtifactV1 {
  return {
    generation: artifact.generation,
    kind: artifact.kind,
    fileName: artifact.fileName,
    revision: artifact.revision,
    byteLength: artifact.byteLength,
    messageCount: artifact.messageCount,
  };
}

async function readActiveArtifact(
  promise: Promise<readonly CanonicalHistoryEnvelope[]>,
  path: string,
): Promise<ScannedActiveArtifact> {
  let records: readonly CanonicalHistoryEnvelope[];
  try {
    records = await promise;
  } catch (error) {
    throw classifyScanReadError(error);
  }
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new HistoryScannerError('unsafe-artifact');
  const byteLength = info.size;
  return {
    path,
    records,
    revision: canonicalActiveHistoryRevision(records),
    generation: 0,
    kind: 'active',
    fileName: '',
    byteLength,
    messageCount: records.length,
  };
}

async function readSnapshotArtifact(
  path: string,
  expectedRevision: string,
  collectEntries: boolean,
): Promise<{
  readonly artifact: ScannedSnapshotArtifact;
  readonly firstEnvelope: CanonicalHistoryEnvelope | undefined;
  readonly entries?: readonly CanonicalHistorySnapshotEntry[];
}> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new HistoryScannerError('unsafe-artifact');
  let firstEnvelope: CanonicalHistoryEnvelope | undefined;
  const entries = collectEntries ? ([] as CanonicalHistorySnapshotEntry[]) : undefined;
  const externalUsers: ScannedExternalUserRecord[] = [];
  let messageCount = 0;
  try {
    const streamed = await readVerifiedCanonicalSnapshot(
      path,
      expectedRevision,
      (envelope, index, location) => {
        if (index === 0) firstEnvelope = envelope;
        entries?.push(toCanonicalHistorySnapshotEntry(envelope));
        if (isExternalUserId(envelope.message_id)) {
          externalUsers.push({
            messageId: envelope.message_id,
            role: envelope.message.role,
            fingerprint: externalUserFingerprint(envelope),
            lineNumber: location.lineNumber,
            byteOffset: location.byteOffset,
          });
        }
      },
    );
    messageCount = streamed.messageCount;
  } catch (error) {
    if (isRecord(error) && error['code'] === 'artifact-revision-mismatch') {
      throw new HistoryScannerError('artifact-revision-mismatch', error);
    }
    throw classifyScanReadError(error);
  }
  return {
    artifact: {
      path,
      revision: expectedRevision,
      generation: 0,
      kind: 'snapshot',
      fileName: '',
      byteLength: info.size,
      messageCount,
      externalUsers,
    },
    firstEnvelope,
    ...(entries ? { entries } : {}),
  };
}

function classifyScanReadError(error: unknown): HistoryScannerError {
  return new HistoryScannerError(
    error instanceof Error && /sequence|tool|history ends/iu.test(error.message)
      ? 'sequence-corruption'
      : 'malformed-jsonl',
    error,
  );
}

async function listSnapshotNames(path: string): Promise<
  Array<{
    generation: number;
    compactionId: string;
    fileName: string;
    path: string;
    regular: boolean;
  }>
> {
  let entries: Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true, encoding: 'utf8' });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const result: Array<{
    generation: number;
    compactionId: string;
    fileName: string;
    path: string;
    regular: boolean;
  }> = [];
  for (const entry of entries) {
    const fileName = entry.name;
    const match = SNAPSHOT_NAME.exec(fileName);
    if (!match) continue;
    const generationText = match[1];
    const compactionId = match[2];
    if (generationText === undefined || compactionId === undefined) continue;
    result.push({
      generation: Number(generationText),
      compactionId,
      fileName,
      path: join(path, fileName),
      regular: entry.isFile() && !entry.isSymbolicLink(),
    });
  }
  return result.sort((left, right) => left.fileName.localeCompare(right.fileName));
}

function readV2Marker(
  firstEnvelope: CanonicalHistoryEnvelope | undefined,
  generation: number,
): Marker | undefined {
  const artifact = firstEnvelope?.history_artifact;
  if (artifact !== undefined) {
    if (artifact.generation !== generation) {
      throw new HistoryScannerError('invalid-generation-marker');
    }
    return artifact;
  }
  const value = firstEnvelope?.message.archonCompaction;
  if (value === undefined) {
    if (generation > 0) throw new HistoryScannerError('invalid-generation-marker');
    return undefined;
  }
  if (isLegacyCompactionMarker(value)) {
    if (generation > 0 || firstEnvelope?.message.role !== 'user') {
      throw new HistoryScannerError('invalid-generation-marker');
    }
    return undefined;
  }
  if (!isMarker(value, generation) || firstEnvelope?.message.role !== 'user') {
    throw new HistoryScannerError('invalid-generation-marker');
  }
  return value;
}

function isMarker(value: unknown, generation: number): value is Marker {
  if (!isRecord(value) || value.schemaVersion !== 2 || value.generation !== generation) {
    return false;
  }
  const parent = value.parentSnapshot;
  return (
    isRecord(parent) &&
    isNonNegativeInteger(parent.generation) &&
    typeof parent.compactionId === 'string' &&
    parent.compactionId.length > 0 &&
    typeof parent.revision === 'string' &&
    /^sha256:[a-f0-9]{64}$/u.test(parent.revision)
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function inferActiveGeneration(records: readonly CanonicalHistoryEnvelope[]): number {
  const artifact = records[0]?.history_artifact;
  if (artifact !== undefined) return artifact.generation;
  const value = records[0]?.message.archonCompaction;
  if (value === undefined) return 0;
  if (isLegacyCompactionMarker(value)) return 0;
  if (
    !isRecord(value) ||
    value.schemaVersion !== 2 ||
    typeof value.generation !== 'number' ||
    !Number.isInteger(value.generation) ||
    value.generation < 1
  )
    throw new HistoryScannerError('invalid-generation-marker');
  return value.generation;
}

function isLegacyCompactionMarker(value: unknown): boolean {
  return isRecord(value) && value.schemaVersion === 1 && typeof value.summary === 'string';
}

type Marker = {
  readonly generation: number;
  readonly parentSnapshot: {
    readonly generation: number;
    readonly compactionId: string;
    readonly revision: string;
  };
};
function isExternalUserId(value: string): value is `msg-user-v1-${string}` {
  return EXTERNAL_USER_ID.test(value);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}
