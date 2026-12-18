import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';
import lockfile from 'proper-lockfile';
import {
  COMPACTION_BACKGROUND_PERCENT_MAX,
  COMPACTION_BACKGROUND_PERCENT_MIN,
  COMPACTION_BLOCKING_PERCENT_MAX,
  COMPACTION_BLOCKING_PERCENT_MIN,
  COMPACTION_KEEP_RECENT_TOKENS_MAX,
  COMPACTION_KEEP_RECENT_TOKENS_MIN,
  type CompactionRequestShape,
} from './compaction-config.js';

export interface CompactionAutoSettingsWriteInput {
  readonly autoCompact?: boolean;
  readonly proactive?: boolean;
  readonly backgroundPercent?: number;
  readonly blockingPercent?: number;
  readonly keepRecentTokens?: number;
  readonly retainUserMessages?: boolean;
  readonly requestShape?: CompactionRequestShape;
}

/**
 * Atomically update only the profile's auto-compaction settings under `compaction`,
 * preserving compaction model and all unrelated config.yaml keys.
 */
export async function writeCompactionAutoSettings(
  dataDir: string,
  input: CompactionAutoSettingsWriteInput,
): Promise<void> {
  const configPath = join(dataDir, 'config.yaml');
  let temporaryPath: string | undefined;
  let temporaryCreated = false;
  let release: (() => Promise<void>) | undefined;
  try {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(configPath, '', { flag: 'a', mode: 0o600 });
    await fs.chmod(configPath, 0o600);
    const targetPath = await fs.realpath(configPath);
    temporaryPath = join(dirname(targetPath), `.config-tmp-${randomBytes(6).toString('hex')}`);
    release = await lockfile.lock(targetPath, {
      stale: 10_000,
      retries: { retries: 20, factor: 1, minTimeout: 5, maxTimeout: 25 },
    });
    const parsed: unknown = yaml.load(await fs.readFile(targetPath, 'utf8'));
    const document = parsed ?? {};
    if (!isRecord(document)) throw new Error('Invalid config document');
    const compaction = document.compaction ?? {};
    if (!isRecord(compaction)) throw new Error('Invalid compaction settings');
    const nextCompaction: Record<string, unknown> = { ...compaction };
    if (input.autoCompact === undefined) delete nextCompaction.autoCompact;
    else nextCompaction.autoCompact = input.autoCompact;
    if (input.proactive === undefined) delete nextCompaction.proactive;
    else nextCompaction.proactive = input.proactive;
    if (
      typeof input.backgroundPercent === 'number' &&
      Number.isSafeInteger(input.backgroundPercent) &&
      input.backgroundPercent >= COMPACTION_BACKGROUND_PERCENT_MIN &&
      input.backgroundPercent <= COMPACTION_BACKGROUND_PERCENT_MAX
    ) {
      nextCompaction.backgroundPercent = input.backgroundPercent;
    } else {
      delete nextCompaction.backgroundPercent;
    }
    if (
      typeof input.blockingPercent === 'number' &&
      Number.isSafeInteger(input.blockingPercent) &&
      input.blockingPercent >= COMPACTION_BLOCKING_PERCENT_MIN &&
      input.blockingPercent <= COMPACTION_BLOCKING_PERCENT_MAX
    ) {
      nextCompaction.blockingPercent = input.blockingPercent;
    } else {
      delete nextCompaction.blockingPercent;
    }
    if (
      typeof input.keepRecentTokens === 'number' &&
      Number.isSafeInteger(input.keepRecentTokens) &&
      input.keepRecentTokens >= COMPACTION_KEEP_RECENT_TOKENS_MIN &&
      input.keepRecentTokens <= COMPACTION_KEEP_RECENT_TOKENS_MAX
    ) {
      nextCompaction.keepRecentTokens = input.keepRecentTokens;
    } else {
      delete nextCompaction.keepRecentTokens;
    }
    if (typeof input.retainUserMessages === 'boolean') {
      nextCompaction.retainUserMessages = input.retainUserMessages;
    } else {
      delete nextCompaction.retainUserMessages;
    }
    if (input.requestShape === 'isolated') {
      nextCompaction.requestShape = 'isolated';
    } else if (input.requestShape === 'shared_prefix') {
      nextCompaction.requestShape = 'shared_prefix';
    } else if ('requestShape' in input) {
      delete nextCompaction.requestShape;
    }
    const next: Record<string, unknown> = { ...document };
    if (Object.keys(nextCompaction).length === 0) {
      delete next.compaction;
    } else {
      next.compaction = nextCompaction;
    }
    const mode = 0o600;
    const temporary = await fs.open(temporaryPath, 'wx', mode);
    temporaryCreated = true;
    try {
      await temporary.writeFile(yaml.dump(next, { lineWidth: -1, noRefs: true }), 'utf8');
      await temporary.chmod(mode);
    } finally {
      await temporary.close();
    }
    await fs.rename(temporaryPath, targetPath);
  } catch {
    throw new Error(
      'Unable to save auto-compaction settings. Check config.yaml syntax and permissions.',
    );
  } finally {
    if (temporaryCreated && temporaryPath) await fs.unlink(temporaryPath).catch(() => undefined);
    await release?.().catch(() => undefined);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}
