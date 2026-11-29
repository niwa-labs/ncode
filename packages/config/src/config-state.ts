import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { ConfigDocument, ConfigIssue } from './config-issues.js';
import { PRIVATE_CONFIG_FILE_MODE } from './private-config-file.js';

export const CONFIG_STATE_FILE = '.config-state.json';
export const CONFIG_STATE_LOCK_FILE = '.config-state.json.lock';
export const CONFIG_STATE_RECLAIM_FILE = '.config-state.json.lock.reclaim';
export const CONFIG_RESET_PENDING_FILE = '.config-reset-pending';

const LOCK_TIMEOUT_MS = 200;
const LOCK_RETRY_DELAY_MS = 5;
const MALFORMED_LOCK_STALE_MS = 10_000;
const STALE_LOCK_MS = 30_000;
const GUARD_STALE_MS = 30_000;

export const MISSING_CONFIG_ISSUE: ConfigIssue = {
  kind: 'missing',
  message: 'config.yaml was deleted; all settings use defaults',
};

export const EMPTY_CONFIG_ISSUE: ConfigIssue = {
  kind: 'empty',
  message: 'config.yaml is empty; all settings use defaults',
};

export interface ConfigStateRecord {
  readonly generatedSha256?: string;
  readonly hadUserSettings?: boolean;
  readonly lastUserSha256?: string;
  readonly emptyAcknowledged?: boolean;
  readonly acknowledgedReset?: string;
}

export interface ConfigEnsureMetadata {
  readonly generatedSha256?: string;
  readonly matchesDefaultsSha256?: string;
  readonly copied?: boolean;
  readonly rewrite?: {
    readonly fromSha256?: string;
    readonly toSha256?: string;
  };
}

export interface ConfigStateAcknowledgeFlags {
  readonly missing?: boolean;
  readonly empty?: boolean;
}

interface PendingAcknowledgement {
  readonly patch: Partial<ConfigStateRecord>;
  readonly token?: string;
  readonly clearPendingReset?: boolean;
}

const pendingAcknowledgements = new Map<string, PendingAcknowledgement>();

const ATOMIC_TEMP_SUFFIX =
  /^\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

export function isConfigStateArtifactName(fileName: string): boolean {
  return (
    fileName === CONFIG_STATE_FILE ||
    fileName === CONFIG_STATE_LOCK_FILE ||
    fileName === CONFIG_STATE_RECLAIM_FILE ||
    fileName === CONFIG_RESET_PENDING_FILE ||
    (fileName.startsWith(CONFIG_STATE_FILE) &&
      ATOMIC_TEMP_SUFFIX.test(fileName.slice(CONFIG_STATE_FILE.length)))
  );
}

function writeAtomicPrivateFileSync(targetPath: string, content: string): void {
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, {
      flag: 'wx',
      mode: PRIVATE_CONFIG_FILE_MODE,
    });
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function readConfigFileHashInfo(configPath: string): { text?: string; sha256?: string } {
  try {
    const text = fs.readFileSync(configPath, 'utf-8');
    return { text, sha256: sha256Text(text) };
  } catch {
    return {};
  }
}

export function captureConfigExistenceBeforeEnsure(configPath: string): { existed: boolean } {
  return { existed: fs.existsSync(configPath) };
}

function siblingPath(configPath: string, fileName: string): string {
  return path.join(path.dirname(configPath), fileName);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

type LockReadResult =
  | { readonly kind: 'held'; readonly holder: string; readonly mtimeMs: number }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unreadable' };

function readLockFile(lockPath: string): LockReadResult {
  try {
    const { mtimeMs } = fs.statSync(lockPath);
    return {
      kind: 'held',
      holder: fs.readFileSync(lockPath, 'utf8'),
      mtimeMs,
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { kind: 'gone' }
      : { kind: 'unreadable' };
  }
}

function readLockHolder(lockPath: string): string | undefined {
  const result = readLockFile(lockPath);
  return result.kind === 'held' ? result.holder : undefined;
}

function isLockStale(
  lock: Extract<LockReadResult, { kind: 'held' }>,
  pidAlive: (pid: number) => boolean,
): boolean {
  const age = Date.now() - lock.mtimeMs;
  const pidMatch = /^(\d+) \S+$/.exec(lock.holder)?.[1];
  if (pidMatch === undefined) return age > MALFORMED_LOCK_STALE_MS;
  return !pidAlive(Number(pidMatch)) || age > STALE_LOCK_MS;
}

function openGuardLock(guardPath: string, deadline: number): number | undefined {
  for (;;) {
    try {
      return fs.openSync(guardPath, 'wx', PRIVATE_CONFIG_FILE_MODE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') return undefined;
      const existing = readLockFile(guardPath);
      if (existing.kind === 'held' && Date.now() - existing.mtimeMs > GUARD_STALE_MS) {
        fs.rmSync(guardPath, { force: true });
      }
      if (Date.now() >= deadline) return undefined;
      sleepSync(LOCK_RETRY_DELAY_MS);
    }
  }
}

function withReclaimGuard(guardPath: string, deadline: number, fn: () => void): boolean {
  const fd = openGuardLock(guardPath, deadline);
  if (fd === undefined) return false;
  const holder = `${process.pid} ${randomUUID()}`;
  try {
    fs.writeSync(fd, holder);
    fn();
  } finally {
    fs.closeSync(fd);
    if (readLockHolder(guardPath) === holder) {
      fs.rmSync(guardPath, { force: true });
    }
  }
  return true;
}

function tryReclaimStaleLock(
  paths: { readonly lockPath: string; readonly guardPath: string },
  deadline: number,
  pidAlive: (pid: number) => boolean,
): boolean {
  const existing = readLockFile(paths.lockPath);
  if (existing.kind === 'gone') return true;
  if (existing.kind === 'unreadable' || !isLockStale(existing, pidAlive)) return false;
  let reclaimed = false;
  withReclaimGuard(paths.guardPath, deadline, () => {
    const current = readLockFile(paths.lockPath);
    if (
      current.kind === 'held' &&
      current.holder === existing.holder &&
      current.mtimeMs === existing.mtimeMs
    ) {
      fs.rmSync(paths.lockPath, { force: true });
      reclaimed = true;
    }
  });
  return reclaimed;
}

function markLockStale(fd: number): void {
  try {
    fs.futimesSync(fd, 0, 0);
  } catch {
    // Ignore timestamp errors on platforms that disallow futimes.
  }
}

function releaseLock(
  paths: { readonly lockPath: string; readonly guardPath: string },
  fd: number,
  holder: string,
  deadline: number,
): void {
  try {
    const released = withReclaimGuard(paths.guardPath, deadline, () => {
      if (readLockHolder(paths.lockPath) === holder) {
        fs.rmSync(paths.lockPath, { force: true });
      }
    });
    if (!released) markLockStale(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function withConfigStateLock(
  configPath: string,
  fn: (handle: { readonly stillHeld: () => boolean }) => void,
  pidAlive: (pid: number) => boolean = isProcessAlive,
): boolean {
  const paths = {
    lockPath: siblingPath(configPath, CONFIG_STATE_LOCK_FILE),
    guardPath: siblingPath(configPath, CONFIG_STATE_RECLAIM_FILE),
  };
  const holder = `${process.pid} ${randomUUID()}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd: number | undefined;
  try {
    while (fd === undefined) {
      try {
        fd = fs.openSync(paths.lockPath, 'wx', PRIVATE_CONFIG_FILE_MODE);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST' || Date.now() >= deadline) {
          return false;
        }
        if (tryReclaimStaleLock(paths, deadline, pidAlive)) continue;
        sleepSync(LOCK_RETRY_DELAY_MS);
      }
    }
    try {
      fs.writeSync(fd, holder);
    } catch {
      markLockStale(fd);
      fs.closeSync(fd);
      return false;
    }
    try {
      fn({ stillHeld: () => readLockHolder(paths.lockPath) === holder });
      return true;
    } finally {
      releaseLock(paths, fd, holder, deadline);
    }
  } catch {
    return false;
  }
}

export function readConfigState(configPath: string): ConfigStateRecord {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(siblingPath(configPath, CONFIG_STATE_FILE), 'utf-8'),
    );
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.generatedSha256 === 'string'
        ? { generatedSha256: record.generatedSha256 }
        : {}),
      ...(typeof record.hadUserSettings === 'boolean'
        ? { hadUserSettings: record.hadUserSettings }
        : {}),
      ...(typeof record.lastUserSha256 === 'string'
        ? { lastUserSha256: record.lastUserSha256 }
        : {}),
      ...(typeof record.emptyAcknowledged === 'boolean'
        ? { emptyAcknowledged: record.emptyAcknowledged }
        : {}),
      ...(typeof record.acknowledgedReset === 'string'
        ? { acknowledgedReset: record.acknowledgedReset }
        : {}),
    };
  } catch {
    return {};
  }
}

function writeConfigStatePatch(
  configPath: string,
  patch: Partial<ConfigStateRecord>,
  afterWrite?: () => void,
  guard?: () => boolean,
): boolean {
  let committed = false;
  withConfigStateLock(configPath, (handle) => {
    if (guard && !guard()) {
      committed = true;
      return;
    }
    const next: Record<string, unknown> = {
      ...readConfigState(configPath),
      ...patch,
    };
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) delete next[key];
    }
    if (handle.stillHeld()) {
      writeAtomicPrivateFileSync(
        siblingPath(configPath, CONFIG_STATE_FILE),
        `${JSON.stringify(next)}\n`,
      );
      committed = true;
      afterWrite?.();
    }
  });
  return committed;
}

export function readPendingResetToken(configPath: string): string | undefined {
  const pendingPath = siblingPath(configPath, CONFIG_RESET_PENDING_FILE);
  if (!fs.existsSync(pendingPath)) return undefined;
  try {
    return fs.readFileSync(pendingPath, 'utf-8').trim();
  } catch {
    return '';
  }
}

function createPendingResetMarker(configPath: string): string | undefined {
  const token = randomUUID();
  try {
    fs.writeFileSync(siblingPath(configPath, CONFIG_RESET_PENDING_FILE), `${token}\n`, {
      flag: 'wx',
      mode: PRIVATE_CONFIG_FILE_MODE,
    });
    return token;
  } catch {
    return undefined;
  }
}

function clearPendingResetMarker(configPath: string): void {
  try {
    fs.rmSync(siblingPath(configPath, CONFIG_RESET_PENDING_FILE), { force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

function recordPendingResetIfHadUserSettings(configPath: string): void {
  const locked = withConfigStateLock(configPath, () => {
    if (readConfigState(configPath).hadUserSettings) {
      createPendingResetMarker(configPath);
    }
  });
  if (locked) return;
  const token = readConfigState(configPath).hadUserSettings
    ? createPendingResetMarker(configPath)
    : undefined;
  if (
    token &&
    !readConfigState(configPath).hadUserSettings &&
    readPendingResetToken(configPath) === token
  ) {
    clearPendingResetMarker(configPath);
  }
}

function flushAcknowledgement(configPath: string, pending: PendingAcknowledgement): void {
  const { patch, token, clearPendingReset } = pending;
  const fullPatch: Partial<ConfigStateRecord> = token
    ? { ...patch, acknowledgedReset: token }
    : patch;
  const committed = writeConfigStatePatch(
    configPath,
    fullPatch,
    clearPendingReset ? () => clearPendingResetMarker(configPath) : undefined,
    () => token === undefined || readPendingResetToken(configPath) === token,
  );
  if (committed) {
    pendingAcknowledgements.delete(configPath);
  } else {
    pendingAcknowledgements.set(configPath, pending);
  }
}

export function acknowledgeConfigStateIssues(
  configPath: string,
  flags: ConfigStateAcknowledgeFlags,
): void {
  if (flags.missing) {
    flushAcknowledgement(configPath, {
      patch: {
        hadUserSettings: false,
        lastUserSha256: undefined,
      },
      token: readPendingResetToken(configPath) || undefined,
      clearPendingReset: true,
    });
  } else if (flags.empty) {
    flushAcknowledgement(configPath, {
      patch: {
        emptyAcknowledged: true,
      },
    });
  }
}

export function reconcileConfigState(
  configPath: string,
  beforeEnsure: { readonly existed: boolean },
  ensureMeta: ConfigEnsureMetadata,
  document: ConfigDocument,
): ConfigIssue[] {
  const queuedAck = pendingAcknowledgements.get(configPath);
  if (queuedAck) flushAcknowledgement(configPath, queuedAck);

  const state = readConfigState(configPath);
  const sha256 = document.sha256;
  const patch: {
    generatedSha256?: string;
    hadUserSettings?: boolean;
    lastUserSha256?: string;
    emptyAcknowledged?: boolean;
  } = {};

  const defaultSha256 = ensureMeta.generatedSha256 ?? ensureMeta.matchesDefaultsSha256;
  if (defaultSha256 !== undefined && sha256 === defaultSha256) {
    patch.generatedSha256 = sha256;
  } else if (
    ensureMeta.rewrite?.toSha256 &&
    ensureMeta.rewrite.fromSha256 !== undefined &&
    ensureMeta.rewrite.fromSha256 === state.generatedSha256
  ) {
    patch.generatedSha256 = ensureMeta.rewrite.toSha256;
  }

  const effectiveGeneratedSha256 = patch.generatedSha256 ?? state.generatedSha256;
  const exists = document.exists;
  const noFileIssues = document.issues.length === 0;
  const isEmpty = exists && noFileIssues && Object.keys(document.raw).length === 0;
  const hasUserSettingsNow =
    sha256 !== undefined &&
    !isEmpty &&
    (ensureMeta.copied === true || sha256 !== effectiveGeneratedSha256);

  if ((!beforeEnsure.existed || !exists) && state.hadUserSettings) {
    recordPendingResetIfHadUserSettings(configPath);
  }

  const pendingToken = readPendingResetToken(configPath);
  let resetPending = pendingToken !== undefined;
  const resetAlreadyAcknowledged =
    pendingToken !== undefined && pendingToken !== '' && pendingToken === state.acknowledgedReset;
  if (
    resetPending &&
    (resetAlreadyAcknowledged || (hasUserSettingsNow && sha256 === state.lastUserSha256))
  ) {
    clearPendingResetMarker(configPath);
    resetPending = false;
  }

  const issues: ConfigIssue[] = [];
  const activeAck = pendingAcknowledgements.get(configPath);
  const suppressed =
    activeAck !== undefined && (activeAck.token === undefined || activeAck.token === pendingToken);

  if (!suppressed && isEmpty && state.hadUserSettings && !state.emptyAcknowledged) {
    issues.push(EMPTY_CONFIG_ISSUE);
  } else if (!suppressed && resetPending) {
    issues.push(
      hasUserSettingsNow ? { ...MISSING_CONFIG_ISSUE, fileInUse: true } : MISSING_CONFIG_ISSUE,
    );
  }

  if (hasUserSettingsNow) {
    if (!state.hadUserSettings) patch.hadUserSettings = true;
    if (state.lastUserSha256 !== sha256) patch.lastUserSha256 = sha256;
    if (state.emptyAcknowledged) patch.emptyAcknowledged = false;
  }

  if (Object.keys(patch).length > 0) {
    writeConfigStatePatch(configPath, patch);
  }

  return issues;
}

/**
 * Read-only check for `missing` / `empty` state issues without mutating
 * `.config-state.json` or `.config-reset-pending`. Used by `inspectConfigIssues`.
 */
export function inspectPendingConfigStateIssues(
  configPath: string,
  document: ConfigDocument,
): ConfigIssue[] {
  const state = readConfigState(configPath);
  const sha256 = document.sha256;
  const isEmpty =
    document.exists && document.issues.length === 0 && Object.keys(document.raw).length === 0;
  const hasUserSettingsNow =
    sha256 !== undefined && !isEmpty && sha256 !== state.generatedSha256;
  const pendingToken = readPendingResetToken(configPath);
  const resetPending =
    pendingToken !== undefined &&
    !(pendingToken !== '' && pendingToken === state.acknowledgedReset) &&
    !(hasUserSettingsNow && sha256 === state.lastUserSha256);

  const activeAck = pendingAcknowledgements.get(configPath);
  const suppressed =
    activeAck !== undefined && (activeAck.token === undefined || activeAck.token === pendingToken);
  if (suppressed) return [];

  if (isEmpty && state.hadUserSettings && !state.emptyAcknowledged) {
    return [EMPTY_CONFIG_ISSUE];
  }
  if (resetPending) {
    return [
      hasUserSettingsNow ? { ...MISSING_CONFIG_ISSUE, fileInUse: true } : MISSING_CONFIG_ISSUE,
    ];
  }
  if (!document.exists && state.hadUserSettings) {
    return [MISSING_CONFIG_ISSUE];
  }
  return [];
}

export function collectStateResetIssueFlags(
  issues: readonly ConfigIssue[],
): ConfigStateAcknowledgeFlags {
  let missing = false;
  let empty = false;
  for (const issue of issues) {
    if (issue.kind === 'missing') missing = true;
    if (issue.kind === 'empty') empty = true;
  }
  return {
    ...(missing ? { missing: true } : {}),
    ...(empty ? { empty: true } : {}),
  };
}
