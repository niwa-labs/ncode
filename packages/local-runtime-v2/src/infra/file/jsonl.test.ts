import { constants as fsConstants } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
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
import {
  appendJsonl,
  assertDataDirSupportsHardLinks,
  HARD_LINK_UNSUPPORTED_CODE,
  HardLinkUnsupportedError,
  isHardLinkUnsupportedError,
  publishFileIfAbsent,
  replaceFileAtomically,
} from './jsonl.js';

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

describe('jsonl hard-link startup probe and error wrapping', () => {
  let root: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    fsOverrides.open = undefined;
    fsOverrides.rename = undefined;
    fsOverrides.link = undefined;
    fsOverrides.mkdir = undefined;
    root = await mkdtemp(join(tmpdir(), 'jsonl-hardlink-'));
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

  it('succeeds on a supported directory and removes .hard-link-probe.* files', async () => {
    await expect(assertDataDirSupportsHardLinks(root)).resolves.toBeUndefined();

    const entries = await readdir(root);
    expect(entries.filter((name) => name.startsWith('.hard-link-probe.'))).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it.each(['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EISDIR', 'ENOSYS'] as const)(
    'throws HardLinkUnsupportedError immediately when link fails with %s',
    async (code) => {
      fsOverrides.link = async () => {
        throw errnoError(code);
      };

      let caught: unknown;
      try {
        await assertDataDirSupportsHardLinks(root);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(HardLinkUnsupportedError);
      expect(isHardLinkUnsupportedError(caught)).toBe(true);
      const err = caught as HardLinkUnsupportedError;
      expect(err.code).toBe(HARD_LINK_UNSUPPORTED_CODE);
      expect(err.directoryPath).toBe(root);
      expect(err.linkErrorCode).toBe(code);
      expect(err.message).toContain(root);
      expect(err.message).toContain('NTFS');

      const entries = await readdir(root);
      expect(entries.filter((name) => name.startsWith('.hard-link-probe.'))).toEqual([]);
    },
  );

  it('throws HardLinkUnsupportedError when link fails with EPERM after exhausting retries', async () => {
    let attempts = 0;
    fsOverrides.link = async () => {
      attempts += 1;
      throw errnoError('EPERM');
    };

    const probePromise = assertDataDirSupportsHardLinks(root);
    const caughtPromise = probePromise.then(
      () => undefined,
      (error: unknown) => error,
    );

    for (const [index, delayMs] of [50, 100, 200, 400, 800].entries()) {
      await waitFor(() => attempts === index + 1 && vi.getTimerCount() === 1);
      await vi.advanceTimersByTimeAsync(delayMs);
    }

    const caught = await caughtPromise;
    expect(attempts).toBe(6);
    expect(caught).toBeInstanceOf(HardLinkUnsupportedError);
    const err = caught as HardLinkUnsupportedError;
    expect(err.directoryPath).toBe(root);
    expect(err.linkErrorCode).toBe('EPERM');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'link-probe',
        code: 'EPERM',
        attempts: 6,
        waited_ms: 1550,
        outcome: 'exhausted',
      }),
      '[jsonl] file held by another process',
    );

    const entries = await readdir(root);
    expect(entries.filter((name) => name.startsWith('.hard-link-probe.'))).toEqual([]);
  });

  it('treats mkdir, open, or ENOSPC link failures as inconclusive without stopping startup', async () => {
    fsOverrides.mkdir = async () => {
      throw errnoError('EACCES');
    };
    await expect(assertDataDirSupportsHardLinks(root)).resolves.toBeUndefined();

    fsOverrides.mkdir = undefined;
    fsOverrides.open = async () => {
      throw errnoError('EROFS');
    };
    await expect(assertDataDirSupportsHardLinks(root)).resolves.toBeUndefined();

    fsOverrides.open = undefined;
    fsOverrides.link = async () => {
      throw errnoError('ENOSPC');
    };
    await expect(assertDataDirSupportsHardLinks(root)).resolves.toBeUndefined();

    const entries = await readdir(root);
    expect(entries.filter((name) => name.startsWith('.hard-link-probe.'))).toEqual([]);
  });

  it('wraps non-EEXIST link error in publishFileIfAbsent when probe confirms unsupported', async () => {
    const filePath = join(root, 'published.jsonl');
    const originalError = errnoError('EXDEV', 'cross-device link not permitted');
    fsOverrides.link = async () => {
      throw originalError;
    };

    let caught: unknown;
    try {
      await publishFileIfAbsent(filePath, '{"ok":true}\n');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HardLinkUnsupportedError);
    const err = caught as HardLinkUnsupportedError;
    expect(err.directoryPath).toBe(root);
    expect(err.linkErrorCode).toBe('EXDEV');
    expect(err.cause).toBe(originalError);
  });

  it('wraps non-EEXIST link error in publishInitialJsonl when probe confirms unsupported', async () => {
    const filePath = join(root, 'initial.jsonl');
    const originalError = errnoError('ENOTSUP', 'operation not supported');
    fsOverrides.link = async () => {
      throw originalError;
    };

    let caught: unknown;
    try {
      await appendJsonl(filePath, [{ first: true }]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HardLinkUnsupportedError);
    const err = caught as HardLinkUnsupportedError;
    expect(err.directoryPath).toBe(root);
    expect(err.linkErrorCode).toBe('ENOTSUP');
    expect(err.cause).toBe(originalError);
  });

  it('preserves the raw link error when the follow-up probe is supported or inconclusive', async () => {
    const filePathA = join(root, 'raw-supported.jsonl');
    const rawErrorA = errnoError('ENOSPC', 'no space left');
    let linkCall = 0;
    fsOverrides.link = async (actualLink: (...args: unknown[]) => Promise<void>, ...args: unknown[]) => {
      linkCall += 1;
      if (linkCall === 1) throw rawErrorA;
      return actualLink(...args);
    };

    await expect(publishFileIfAbsent(filePathA, '{"a":1}\n')).rejects.toBe(rawErrorA);

    const filePathB = join(root, 'raw-inconclusive.jsonl');
    const rawErrorB = errnoError('ENOSPC', 'disk full');
    fsOverrides.link = async () => {
      throw rawErrorB;
    };

    await expect(appendJsonl(filePathB, [{ b: 2 }])).rejects.toBe(rawErrorB);
  });
});
