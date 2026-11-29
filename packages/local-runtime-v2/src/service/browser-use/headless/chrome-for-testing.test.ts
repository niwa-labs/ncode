import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CHROME_FOR_TESTING_RELEASE,
  ensureChromeForTesting,
  isOlderVersion,
  resolveChromeForTestingExecutable,
  resolveChromeForTestingPlatform,
  resolveChromeForTestingUrls,
} from './chrome-for-testing.js';
import {
  buildChromeLaunchArgs,
  resetChromeResolutionFallbackCacheForTest,
  resolveChromeExecutable,
} from './headless-chrome-transport.js';
import {
  disposeHeadlessSessionStorage,
  resolveHeadlessSessionLaunchOptions,
  resolvePersistentProfileDir,
} from './headless-chrome-provider.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetChromeResolutionFallbackCacheForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('Chrome for Testing installer and launch options', () => {
  it('pins version 156.0.8078.80 and prefers npmmirror in cn region', () => {
    expect(CHROME_FOR_TESTING_RELEASE.version).toBe('156.0.8078.80');
    expect(resolveChromeForTestingPlatform('darwin', 'arm64')).toBe('mac-arm64');
    expect(resolveChromeForTestingPlatform('linux', 'x64')).toBe('linux64');
    expect(resolveChromeForTestingPlatform('win32', 'x64')).toBe('win64');
    expect(resolveChromeForTestingUrls('156.0.8078.80', 'mac-arm64', 'cn')[0]).toContain(
      'cdn.npmmirror.com',
    );
    expect(resolveChromeForTestingUrls('156.0.8078.80', 'mac-arm64', 'global')[0]).toContain(
      'storage.googleapis.com',
    );
    expect(isOlderVersion('155.0.0.0', '156.0.8078.80')).toBe(true);
    expect(isOlderVersion('156.0.8078.80', '156.0.8078.80')).toBe(false);
  });

  it('downloads, verifies byte count and MD5, extracts via JSZip, and reuses cached install', async () => {
    const cacheDir = await makeTempDir('cft-cache-');
    const zip = new JSZip();
    const relExec =
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
    zip.file(relExec, '#!/bin/sh\necho ok\n', { unixPermissions: 0o100755 });
    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer' });
    const md5 = createHash('md5').update(zipBuffer).digest('base64');

    let fetchCount = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCount += 1;
      return new Response(new Uint8Array(zipBuffer), { status: 200 });
    };

    const release = {
      version: '156.0.8078.80',
      archives: {
        ...CHROME_FOR_TESTING_RELEASE.archives,
        'mac-arm64': { bytes: zipBuffer.byteLength, md5 },
      },
    };

    const execPath = await ensureChromeForTesting({
      cacheDir,
      release,
      platform: 'darwin',
      arch: 'arm64',
      region: 'global',
      fetch: mockFetch,
    });
    expect(execPath).toBe(
      resolveChromeForTestingExecutable(join(cacheDir, '156.0.8078.80', 'mac-arm64'), 'mac-arm64'),
    );
    expect(existsSync(execPath)).toBe(true);
    expect(existsSync(join(cacheDir, '156.0.8078.80', 'mac-arm64', '.mcode-installed'))).toBe(true);
    const info = await stat(execPath);
    expect(info.mode & 0o111).not.toBe(0);
    expect(fetchCount).toBe(1);

    // Second call uses cache without fetching.
    const cachedPath = await ensureChromeForTesting({
      cacheDir,
      release,
      platform: 'darwin',
      arch: 'arm64',
      region: 'global',
      fetch: mockFetch,
    });
    expect(cachedPath).toBe(execPath);
    expect(fetchCount).toBe(1);
  });

  it('rejects MD5 mismatch and unsafe path traversal archive entries', async () => {
    const cacheDir = await makeTempDir('cft-bad-');
    const zip = new JSZip();
    zip.file('../escape.txt', 'bad');
    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer' });
    const md5 = createHash('md5').update(zipBuffer).digest('base64');

    const badMd5Release = {
      version: '156.0.8078.80',
      archives: {
        ...CHROME_FOR_TESTING_RELEASE.archives,
        linux64: { bytes: zipBuffer.byteLength, md5: 'AAAAAAAAAAAAAAAAAAAAAA==' },
      },
    };
    await expect(
      ensureChromeForTesting({
        cacheDir,
        release: badMd5Release,
        platform: 'linux',
        arch: 'x64',
        fetch: async () => new Response(new Uint8Array(zipBuffer), { status: 200 }),
      }),
    ).rejects.toThrow('CHROME_FOR_TESTING_DOWNLOAD_FAILED');

    const traversalRelease = {
      version: '156.0.8078.80',
      archives: {
        ...CHROME_FOR_TESTING_RELEASE.archives,
        linux64: { bytes: zipBuffer.byteLength, md5 },
      },
    };
    await expect(
      ensureChromeForTesting({
        cacheDir,
        release: traversalRelease,
        platform: 'linux',
        arch: 'x64',
        fetch: async () => new Response(new Uint8Array(zipBuffer), { status: 200 }),
      }),
    ).rejects.toThrow('unsafe archive entry');

    // Also reject a two-step symlink chain where lexical paths stay inside root
    // but the resolved realpath escapes the destination directory.
    const symlinkChainZip = new JSZip();
    symlinkChainZip.file('dir/sub', '..', { unixPermissions: 0o120777 });
    symlinkChainZip.file('dir/sub/esc', '..', { unixPermissions: 0o120777 });
    const chainBuffer = await symlinkChainZip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
    const chainMd5 = createHash('md5').update(chainBuffer).digest('base64');
    await expect(
      ensureChromeForTesting({
        cacheDir,
        release: {
          version: '156.0.8078.80',
          archives: {
            ...CHROME_FOR_TESTING_RELEASE.archives,
            linux64: { bytes: chainBuffer.byteLength, md5: chainMd5 },
          },
        },
        platform: 'linux',
        arch: 'x64',
        fetch: async () => new Response(new Uint8Array(chainBuffer), { status: 200 }),
      }),
    ).rejects.toThrow('unsafe archive symlink');
  });

  it('falls back to local Chrome when Chrome for Testing download fails and omits --headless=new in headed mode', async () => {
    const resolved = await resolveChromeExecutable(
      { chromeForTestingDir: '/tmp/cft-dir' },
      undefined,
      {
        ensureChromeForTesting: async () => {
          throw new Error('network down');
        },
        findLocalChrome: async () => '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
      },
    );
    expect(resolved).toBe(
      '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
    );

    const headlessArgs = buildChromeLaunchArgs({
      userDataDir: '/tmp/p',
      downloadDir: '/tmp/d',
      viewport: { width: 1280, height: 900 },
      headless: true,
      platformArgs: [],
    });
    expect(headlessArgs).toContain('--headless=new');

    const headedArgs = buildChromeLaunchArgs({
      userDataDir: '/tmp/p',
      downloadDir: '/tmp/d',
      viewport: { width: 1280, height: 900 },
      headless: false,
      platformArgs: [],
    });
    expect(headedArgs).not.toContain('--headless=new');
  });

  it('resolves persistent vs isolated profile paths and preserves downloads when keepDownloads is true', async () => {
    const dataDir = await makeTempDir('cft-storage-');
    expect(resolvePersistentProfileDir({ dataDir })).toBe(join(dataDir, 'browser', 'profile'));
    const persistent = resolveHeadlessSessionLaunchOptions({ dataDir }, 'sess-1', 'persistent');
    expect(persistent.userDataDir).toBe(join(dataDir, 'browser', 'profile'));
    expect(persistent.chromeForTestingDir).toBe(join(dataDir, 'browser', 'chrome-for-testing'));

    const isolated = resolveHeadlessSessionLaunchOptions({ dataDir }, 'sess-1', 'isolated');
    const profileDir = join(isolated.dataDir, 'browser', 'headless', 'profile');
    const downloadDir = join(isolated.dataDir, 'browser', 'headless', 'downloads');
    await mkdir(profileDir, { recursive: true });
    await mkdir(downloadDir, { recursive: true });
    await writeFile(join(profileDir, 'state.txt'), 'temp', 'utf8');
    await writeFile(join(downloadDir, 'report.pdf'), 'pdf', 'utf8');

    await disposeHeadlessSessionStorage({ dataDir }, 'sess-1', { keepDownloads: true });
    expect(existsSync(profileDir)).toBe(false);
    expect(existsSync(join(downloadDir, 'report.pdf'))).toBe(true);
  });
});
