import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import {
  canonicalActiveHistoryRevision,
  type CanonicalHistoryEnvelope,
} from '../../../sessions/representation/canonical-history-contract.js';
import { safeHistoryPathSegment, type SessionHistoryPaths } from '../session-history-paths.js';

export const HISTORY_MUTATION_STAGING_PREFIX = '.history-mutation-';
const PUBLISHED_MARKER_FILE = 'published.json';
const OWNERSHIP_MARKER_FILE = 'ownership.json';
const CURRENT_REWIND_MARKER_FILE = '.history-current-rewind.json';

export interface HistoryMutationStagingManifest {
  readonly schemaVersion: 1;
  readonly kind: 'rewind';
  readonly sessionId: string;
  readonly operationId: string;
  readonly sourceGeneration: number;
  readonly generation: number;
  readonly sourceRevision: string;
  readonly targetRevision: string;
  readonly snapshots: readonly HistoryMutationStagingSnapshot[];
  readonly operationData?: unknown;
  readonly previousRewindHash?: string | null;
}

interface HistoryMutationStagingSnapshot {
  readonly generation: number;
  readonly fileName: string;
  readonly revision: string;
}

interface RewindStagingInput {
  readonly sessionId: string;
  readonly operationId: string;
  readonly sourceGeneration?: number;
  readonly generation: number;
  readonly expectedRevision: string;
  readonly active: readonly CanonicalHistoryEnvelope[];
  readonly snapshots: readonly HistoryMutationStagingSnapshot[];
  readonly operationData?: unknown;
}

export function historyMutationStagingPaths(
  paths: SessionHistoryPaths,
  operationId: string,
): SessionHistoryPaths {
  const sessionDir = join(
    paths.sessionDir,
    `.history-mutation-${safeHistoryPathSegment(operationId)}`,
  );
  return {
    ...paths,
    sessionDir,
    manifest: join(sessionDir, 'manifest.json'),
    messages: join(sessionDir, 'messages.jsonl'),
    snapshots: join(sessionDir, 'snapshots'),
    reports: join(sessionDir, 'reports'),
  };
}

export function toHistoryMutationStagingManifest(
  input: RewindStagingInput,
): HistoryMutationStagingManifest {
  return {
    schemaVersion: 1,
    kind: 'rewind',
    sessionId: input.sessionId,
    operationId: input.operationId,
    sourceGeneration: input.sourceGeneration ?? input.generation,
    generation: input.generation,
    sourceRevision: input.expectedRevision,
    targetRevision: canonicalActiveHistoryRevision(input.active),
    snapshots: input.snapshots.map(({ generation, fileName, revision }) => ({
      generation,
      fileName,
      revision,
    })),
    ...(input.operationData === undefined ? {} : { operationData: input.operationData }),
  };
}

export function decodeHistoryMutationStagingManifest(
  raw: string,
  expected: { readonly sessionId: string; readonly operationId: string },
): HistoryMutationStagingManifest {
  const value = JSON.parse(raw) as unknown;
  if (!isManifest(value, expected)) {
    throw new Error('Invalid history mutation staging manifest');
  }
  const snapshots = value.snapshots.map(decodeSnapshot);
  return {
    schemaVersion: 1,
    kind: 'rewind',
    sessionId: expected.sessionId,
    operationId: expected.operationId,
    sourceGeneration: value.sourceGeneration ?? value.generation,
    generation: value.generation,
    sourceRevision: value.sourceRevision,
    targetRevision: value.targetRevision,
    snapshots,
    ...(value.operationData === undefined ? {} : { operationData: value.operationData }),
    ...(value.previousRewindHash === undefined
      ? {}
      : { previousRewindHash: value.previousRewindHash }),
  };
}

type EncodedManifest = Omit<HistoryMutationStagingManifest, 'snapshots' | 'sourceGeneration'> & {
  readonly sourceGeneration?: number;
  readonly snapshots: readonly unknown[];
};

function isManifest(
  value: unknown,
  expected: { readonly sessionId: string; readonly operationId: string },
): value is EncodedManifest {
  return isManifestIdentity(value, expected) && hasManifestPayload(value);
}

function isManifestIdentity(
  value: unknown,
  expected: { readonly sessionId: string; readonly operationId: string },
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    value.kind === 'rewind' &&
    value.sessionId === expected.sessionId &&
    value.operationId === expected.operationId
  );
}

function hasManifestPayload(value: Record<string, unknown>): value is EncodedManifest {
  return (
    typeof value.generation === 'number' &&
    Number.isSafeInteger(value.generation) &&
    (value.sourceGeneration === undefined ||
      (typeof value.sourceGeneration === 'number' &&
        Number.isSafeInteger(value.sourceGeneration) &&
        value.sourceGeneration >= 0)) &&
    typeof value.sourceRevision === 'string' &&
    typeof value.targetRevision === 'string' &&
    Array.isArray(value.snapshots) &&
    isNullableSha256Hex(value.previousRewindHash)
  );
}

function decodeSnapshot(value: unknown): HistoryMutationStagingSnapshot {
  if (!isSnapshot(value)) throw new Error('Invalid history mutation staging snapshot');
  return value;
}

function isSnapshot(value: unknown): value is HistoryMutationStagingSnapshot {
  return (
    isRecord(value) &&
    typeof value.generation === 'number' &&
    Number.isSafeInteger(value.generation) &&
    typeof value.fileName === 'string' &&
    typeof value.revision === 'string'
  );
}

export function isHistoryMutationStagingDirName(name: string): boolean {
  if (!name.startsWith(HISTORY_MUTATION_STAGING_PREFIX)) return false;
  const suffix = name.slice(HISTORY_MUTATION_STAGING_PREFIX.length);
  return suffix.length > 0 && safeHistoryPathSegment(suffix) === suffix;
}

export function historyMutationStagingDirName(operationId: string): string {
  return `${HISTORY_MUTATION_STAGING_PREFIX}${safeHistoryPathSegment(operationId)}`;
}

export interface InspectedHistoryMutationReceipt {
  readonly manifest: HistoryMutationStagingManifest;
  readonly published: boolean;
  readonly superseded: boolean;
}

export async function inspectHistoryMutationReceipt(
  stagingDir: string,
  sessionId: string,
): Promise<InspectedHistoryMutationReceipt | undefined> {
  try {
    const status = await readReceiptStatus(stagingDir);
    if (!status) return undefined;
    const manifest = await readStagingManifest(stagingDir, sessionId);
    if (!manifest) return undefined;
    const published = status.publishedRevision === manifest.targetRevision;
    const superseded = isSupersededOwnership(status.ownership, manifest);
    return published || superseded ? { manifest, published, superseded } : undefined;
  } catch {
    return undefined;
  }
}

interface OwnershipMarker {
  readonly schemaVersion: 1;
  readonly operationIdHash: string;
  readonly previousRewindHash: string | null;
}

async function readReceiptStatus(
  stagingDir: string,
): Promise<{ readonly publishedRevision?: string; readonly ownership?: OwnershipMarker } | undefined> {
  const published = await readJsonFile(join(stagingDir, PUBLISHED_MARKER_FILE), 64 * 1024);
  if (isRecord(published) && typeof published.targetRevision === 'string') {
    return { publishedRevision: published.targetRevision };
  }
  const ownership = await readJsonFile(join(stagingDir, OWNERSHIP_MARKER_FILE), 1024);
  if (!isOwnershipMarker(ownership)) return undefined;
  const currentRewindHash = await readCurrentRewindHash(dirname(stagingDir));
  if (
    currentRewindHash === undefined ||
    isCurrentOrPredecessor(currentRewindHash, ownership.operationIdHash, ownership.previousRewindHash)
  ) {
    return undefined;
  }
  return { ownership };
}

async function readStagingManifest(
  stagingDir: string,
  sessionId: string,
): Promise<HistoryMutationStagingManifest | undefined> {
  const raw = await readUtf8File(join(stagingDir, 'manifest.json'));
  if (raw === undefined) return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (
    !isRecord(parsed) ||
    typeof parsed.operationId !== 'string' ||
    historyMutationStagingDirName(parsed.operationId) !== basename(stagingDir)
  ) {
    return undefined;
  }
  return decodeHistoryMutationStagingManifest(raw, {
    sessionId,
    operationId: parsed.operationId,
  });
}

function isSupersededOwnership(
  ownership: OwnershipMarker | undefined,
  manifest: HistoryMutationStagingManifest,
): boolean {
  if (!ownership) return false;
  if (isRecord(manifest.operationData) && manifest.operationData.semanticMutation === 'retract-turn') {
    return false;
  }
  return (
    ownership.operationIdHash === sha256Hex(manifest.operationId) &&
    ownership.previousRewindHash === manifest.previousRewindHash
  );
}

async function readCurrentRewindHash(sessionDir: string): Promise<string | undefined> {
  const markerPath = join(sessionDir, CURRENT_REWIND_MARKER_FILE);
  const parsed = await readJsonFile(markerPath, 1024);
  if (parsed === undefined) return undefined;
  if (isRecord(parsed) && parsed.schemaVersion === 1) {
    if (isSha256Hex(parsed.operationIdHash)) return parsed.operationIdHash;
    if (typeof parsed.operationId === 'string') return sha256Hex(parsed.operationId);
  }
  return undefined;
}

function isCurrentOrPredecessor(
  currentHash: string | undefined,
  operationHash: string,
  previousHash: string | null | undefined,
): boolean {
  return (
    currentHash === operationHash ||
    (currentHash === undefined ? previousHash == null : currentHash === previousHash)
  );
}

function isOwnershipMarker(value: unknown): value is OwnershipMarker {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    isSha256Hex(value.operationIdHash) &&
    value.previousRewindHash !== undefined &&
    isNullableSha256Hex(value.previousRewindHash)
  );
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function isNullableSha256Hex(value: unknown): value is string | null {
  return value == null || isSha256Hex(value);
}

async function readJsonFile(path: string, maxBytes: number): Promise<unknown> {
  try {
    const raw = await readUtf8File(path, maxBytes);
    return raw === undefined ? undefined : (JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

async function readUtf8File(
  path: string,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<string | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) return undefined;
    return await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
