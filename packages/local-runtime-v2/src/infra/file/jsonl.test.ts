import { constants as fsConstants } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsOverrides = vi.hoisted(() => ({
  open: undefined as ((...args: unknown[]) => unknown) | undefined,
  rename: undefined as ((...args: unknown[]) => unknown) | undefined,
  link: undefined as ((...args: unknown[]) => unknown) | undefined,
  mkdir: undefined as ((...args: unknown[]) => unknown) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (...args: Parameters<typeof actual.open>) =>
      fsOverrides.open
        ? (fsOverrides.open(actual.open, ...args) as ReturnType<typeof actual.open>)
        : actual.open(...args),
    rename: (...args: Parameters<typeof actual.rename>) =>
      fsOverrides.rename
        ? (fsOverrides.rename(actual.rename, ...args) as ReturnType<typeof actual.rename>)
        : actual.rename(...args),
    link: (...args: Parameters<typeof actual.link>) =>
      fsOverrides.link
        ? (fsOverrides.link(actual.link, ...args) as ReturnType<typeof actual.link>)
        : actual.link(...args),
    mkdir: (...args: Parameters<typeof actual.mkdir>) =>
      fsOverrides.mkdir
        ? (fsOverrides.mkdir(actual.mkdir, ...args) as ReturnType<typeof actual.mkdir>)
        : actual.mkdir(...args),
  };
});

import { logger } from '../logging/index.js';
import { appendJsonl, replaceFileAtomically } from './jsonl.js';

function errnoError(code: string, message = `simulated ${code}`): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

const realSetTimeout = globalThis.setTimeout;

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => realSetTimeout(resolve, 1));
  }
  throw new Error('Timed out waiting for condition');
}

describe('jsonl transient file contention retries', () => {
  let root: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    fsOverrides.open = undefined;
    fsOverrides.rename = undefined;
    fsOverrides.link = undefined;
    fsOverrides.mkdir = undefined;
    root = await mkdtemp(join(tmpdir(), 'jsonl-retry-'));
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    warnSpy.mockRestore();
    fsOverrides.open = undefined;
    fsOverrides.rename = undefined;
    fsOverrides.link = undefined;
    fsOverrides.mkdir = undefined;
    await rm(root, { recursive: true, force: true });
  });

  it('retries rename across EPERM/EACCES/EBUSY with exact backoff delays and logs recovery', async () => {
    const filePath = join(root, 'messages.jsonl');
    const codes = ['EPERM', 'EACCES', 'EBUSY', 'EPERM', 'EBUSY'] as const;
    const expectedDelays = [50, 100, 200, 400, 800] as const;
    let attempts = 0;

    fsOverrides.rename = async (actualRename: (...args: unknown[]) => Promise<void>, ...args: unknown[]) => {
      attempts += 1;
      const code = codes[attempts - 1];
      if (code !== undefined) throw errnoError(code);
      return actualRename(...args);
    };

    const writePromise = replaceFileAtomically(filePath, '{"ok":true}\n');

    for (const [index, delayMs] of expectedDelays.entries()) {
      await waitFor(() => attempts === index + 1 && vi.getTimerCount() === 1);
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(attempts).toBe(index + 1);
      await vi.advanceTimersByTimeAsync(1);
    }

    await writePromise;

    expect(attempts).toBe(6);
    expect(await readFile(filePath, 'utf8')).toBe('{"ok":true}\n');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      {
        operation: 'rename',
        code: 'EBUSY',
        attempts: 6,
        waited_ms: 1550,
        outcome: 'recovered',
        file: basename(filePath),
      },
      '[jsonl] file held by another process',
    );
  });

  it('retries append-open across EPERM/EACCES/EBUSY with exact backoff delays and logs recovery', async () => {
    const filePath = join(root, 'history.jsonl');
    await replaceFileAtomically(filePath, '{"n":1}\n');
    warnSpy.mockClear();

    const codes = ['EBUSY', 'EPERM', 'EACCES', 'EBUSY', 'EPERM'] as const;
    const expectedDelays = [50, 100, 200, 400, 800] as const;
    const appendFlags = fsConstants.O_RDWR | fsConstants.O_APPEND;
    let appendOpenAttempts = 0;

    fsOverrides.open = async (actualOpen: (...args: unknown[]) => Promise<unknown>, ...args: unknown[]) => {
      if (args[0] === filePath && args[1] === appendFlags) {
        appendOpenAttempts += 1;
        const code = codes[appendOpenAttempts - 1];
        if (code !== undefined) throw errnoError(code);
      }
      return actualOpen(...args);
    };

    const appendPromise = appendJsonl(filePath, [{ n: 2 }]);

    for (const [index, delayMs] of expectedDelays.entries()) {
      await waitFor(() => appendOpenAttempts === index + 1 && vi.getTimerCount() === 1);
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(appendOpenAttempts).toBe(index + 1);
      await vi.advanceTimersByTimeAsync(1);
    }

    await appendPromise;

    expect(appendOpenAttempts).toBe(6);
    expect(await readFile(filePath, 'utf8')).toBe('{"n":1}\n{"n":2}\n');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      {
        operation: 'append-open',
        code: 'EPERM',
        attempts: 6,
        waited_ms: 1550,
        outcome: 'recovered',
        file: basename(filePath),
      },
      '[jsonl] file held by another process',
    );
  });

  it('fails immediately on attempt 1 for a non-transient error with no warning log', async () => {
    const filePath = join(root, 'non-transient.jsonl');
    let attempts = 0;

    fsOverrides.rename = async () => {
      attempts += 1;
      throw errnoError('EIO');
    };

    await expect(replaceFileAtomically(filePath, '{"ok":true}\n')).rejects.toMatchObject({
      code: 'EIO',
    });
    expect(attempts).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('throws and logs outcome exhausted after 6 transient failures (1550ms total)', async () => {
    const filePath = join(root, 'exhausted.jsonl');
    let attempts = 0;

    fsOverrides.rename = async () => {
      attempts += 1;
      throw errnoError('EACCES');
    };

    const writePromise = replaceFileAtomically(filePath, '{"ok":true}\n');
    const expectation = expect(writePromise).rejects.toMatchObject({ code: 'EACCES' });

    for (const [index, delayMs] of [50, 100, 200, 400, 800].entries()) {
      await waitFor(() => attempts === index + 1 && vi.getTimerCount() === 1);
      await vi.advanceTimersByTimeAsync(delayMs);
    }

    await expectation;
    expect(attempts).toBe(6);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      {
        operation: 'rename',
        code: 'EACCES',
        attempts: 6,
        waited_ms: 1550,
        outcome: 'exhausted',
        file: basename(filePath),
      },
      '[jsonl] file held by another process',
    );
  });

  it('logs outcome failed with the prior transient code when a non-transient error follows', async () => {
    const filePath = join(root, 'mixed-failure.jsonl');
    let attempts = 0;

    fsOverrides.rename = async () => {
      attempts += 1;
      if (attempts === 1) throw errnoError('EBUSY');
      throw errnoError('EIO');
    };

    const writePromise = replaceFileAtomically(filePath, '{"ok":true}\n');
    const expectation = expect(writePromise).rejects.toMatchObject({ code: 'EIO' });

    await waitFor(() => attempts === 1 && vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(50);

    await expectation;
    expect(attempts).toBe(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      {
        operation: 'rename',
        code: 'EBUSY',
        attempts: 2,
        waited_ms: 50,
        outcome: 'failed',
        file: basename(filePath),
      },
      '[jsonl] file held by another process',
    );
  });

  it('emits no warning on clean attempt-1 success for replace and append', async () => {
    const filePath = join(root, 'clean.jsonl');

    await replaceFileAtomically(filePath, '{"n":1}\n');
    await appendJsonl(filePath, [{ n: 2 }]);

    expect(await readFile(filePath, 'utf8')).toBe('{"n":1}\n{"n":2}\n');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
