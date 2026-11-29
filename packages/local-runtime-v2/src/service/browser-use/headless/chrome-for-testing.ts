import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import {
  access,
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { arch as osArch, platform as osPlatform } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { getRuntimeRegion, type MavisRegion } from '@mavis/config';
import JSZip from 'jszip';

export type ChromeForTestingPlatform = 'linux64' | 'mac-arm64' | 'mac-x64' | 'win32' | 'win64';

export interface ChromeForTestingArchiveSpec {
  readonly bytes: number;
  readonly md5: string;
}

export interface ChromeForTestingRelease {
  readonly version: string;
  readonly archives: Readonly<Record<ChromeForTestingPlatform, ChromeForTestingArchiveSpec>>;
}

export const CHROME_FOR_TESTING_RELEASE: ChromeForTestingRelease = {
  version: '156.0.8078.80',
  archives: {
    linux64: {
      bytes: 201_329_937,
      md5: 'ahWLp+AdoBbxmIuuBkPZ5Q==',
    },
    'mac-arm64': {
      bytes: 195_027_080,
      md5: 'O4kTNDLhGGYKefWdMUHMCQ==',
    },
    'mac-x64': {
      bytes: 205_782_188,
      md5: 'nmm/hkpsN8AHPQFqBZh/MQ==',
    },
    win32: {
      bytes: 188_578_294,
      md5: 'aFo7ReTmGiVy/v+oERHj6w==',
    },
    win64: {
      bytes: 208_152_768,
      md5: '15XTLfpFBuZ/btqLi5xU2A==',
    },
  },
};

const GOOGLEAPIS_BASE = 'https://storage.googleapis.com/chrome-for-testing-public';
const NPMMIRROR_BASE = 'https://cdn.npmmirror.com/binaries/chrome-for-testing';
const DEFAULT_STALL_TIMEOUT_MS = 30_000;
const INSTALLED_MARKER = '.mcode-installed';
const STAGING_PREFIX = '.staging-';
const STAGING_HEARTBEAT_MS = 300_000;
const STALE_STAGING_MS = 3_600_000;
const POSIX_SYMLINK_MODE = 0o120_000;
const POSIX_FILE_TYPE_MASK = 0o170_000;

const inFlightInstalls = new Map<string, Promise<string>>();

export interface EnsureChromeForTestingOptions {
  readonly cacheDir: string;
  readonly signal?: AbortSignal;
  readonly release?: ChromeForTestingRelease;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly region?: MavisRegion;
  readonly fetch?: typeof fetch;
  readonly stallTimeoutMs?: number;
}

export function resolveChromeForTestingPlatform(
  runtimePlatform: NodeJS.Platform = osPlatform(),
  runtimeArch: string = osArch(),
): ChromeForTestingPlatform | undefined {
  if (runtimePlatform === 'darwin') {
    if (runtimeArch === 'arm64') return 'mac-arm64';
    if (runtimeArch === 'x64') return 'mac-x64';
    return undefined;
  }
  if (runtimePlatform === 'linux') {
    return runtimeArch === 'x64' ? 'linux64' : undefined;
  }
  if (runtimePlatform === 'win32') {
    if (runtimeArch === 'ia32') return 'win32';
    if (runtimeArch === 'x64' || runtimeArch === 'arm64') return 'win64';
    return undefined;
  }
  return undefined;
}

export function resolveChromeForTestingExecutable(
  installDir: string,
  cftPlatform: ChromeForTestingPlatform,
): string {
  const root = join(installDir, `chrome-${cftPlatform}`);
  if (cftPlatform === 'mac-arm64' || cftPlatform === 'mac-x64') {
    return join(
      root,
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing',
    );
  }
  if (cftPlatform === 'linux64') {
    return join(root, 'chrome');
  }
  return join(root, 'chrome.exe');
}

export function resolveChromeForTestingUrls(
  version: string,
  cftPlatform: ChromeForTestingPlatform,
  region: MavisRegion = getRuntimeRegion(),
): readonly string[] {
  const bases =
    region === 'cn' ? [NPMMIRROR_BASE, GOOGLEAPIS_BASE] : [GOOGLEAPIS_BASE, NPMMIRROR_BASE];
  return bases.map((base) => `${base}/${version}/${cftPlatform}/chrome-${cftPlatform}.zip`);
}

export async function ensureChromeForTesting(
  options: EnsureChromeForTestingOptions,
): Promise<string> {
  if (options.signal?.aborted) {
    throw new Error('ABORTED: Chrome startup was cancelled');
  }
  const release = options.release ?? CHROME_FOR_TESTING_RELEASE;
  const runtimePlatform = options.platform ?? osPlatform();
  const runtimeArch = options.arch ?? osArch();
  const cftPlatform = resolveChromeForTestingPlatform(runtimePlatform, runtimeArch);
  const archive = cftPlatform ? release.archives[cftPlatform] : undefined;
  if (!cftPlatform || !archive) {
    throw new Error(
      `CHROME_FOR_TESTING_UNSUPPORTED: no Chrome for Testing build for ${runtimePlatform}-${runtimeArch}`,
    );
  }
  const installDir = join(options.cacheDir, release.version, cftPlatform);
  const executable = resolveChromeForTestingExecutable(installDir, cftPlatform);
  if (await isInstalled(installDir, executable, runtimePlatform)) {
    void cleanupCacheDirectory(options.cacheDir, release.version, false).catch(() => undefined);
    return executable;
  }
  let pending = inFlightInstalls.get(installDir);
  if (!pending) {
    pending = downloadAndInstall({
      cacheDir: options.cacheDir,
      installDir,
      executable,
      version: release.version,
      archive,
      urls: resolveChromeForTestingUrls(
        release.version,
        cftPlatform,
        options.region ?? getRuntimeRegion(),
      ),
      fetchImpl: options.fetch ?? fetch,
      stallTimeoutMs: options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS,
      runtimePlatform,
    }).finally(() => {
      inFlightInstalls.delete(installDir);
    });
    inFlightInstalls.set(installDir, pending);
  }
  return withAbort(pending, options.signal);
}

interface DownloadAndInstallParams {
  readonly cacheDir: string;
  readonly installDir: string;
  readonly executable: string;
  readonly version: string;
  readonly archive: ChromeForTestingArchiveSpec;
  readonly urls: readonly string[];
  readonly fetchImpl: typeof fetch;
  readonly stallTimeoutMs: number;
  readonly runtimePlatform: NodeJS.Platform;
}

async function downloadAndInstall(params: DownloadAndInstallParams): Promise<string> {
  await mkdir(params.cacheDir, { recursive: true });
  const stagingDir = join(params.cacheDir, `${STAGING_PREFIX}${process.pid}-${randomUUID()}`);
  await mkdir(stagingDir, { recursive: true });
  const heartbeat = setInterval(() => {
    const now = new Date();
    void utimes(stagingDir, now, now).catch(() => undefined);
  }, STAGING_HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    const zipPath = join(stagingDir, 'chrome.zip');
    const failures: string[] = [];
    let downloaded = false;
    for (const url of params.urls) {
      try {
        await downloadVerifiedArchive(
          url,
          zipPath,
          params.archive,
          params.fetchImpl,
          params.stallTimeoutMs,
        );
        downloaded = true;
        break;
      } catch (error) {
        failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!downloaded) {
      throw new Error(`CHROME_FOR_TESTING_DOWNLOAD_FAILED: ${failures.join('; ')}`);
    }

    const extractDir = join(stagingDir, 'install');
    await extractArchiveSafely(zipPath, extractDir);

    const stagedExecutable = join(
      extractDir,
      params.executable.slice(params.installDir.length + 1),
    );
    await chmod(stagedExecutable, 0o755).catch(() => undefined);
    if (!(await isExecutablePresent(stagedExecutable, params.runtimePlatform))) {
      throw new Error('CHROME_FOR_TESTING_INVALID_ARCHIVE: archive has no Chrome executable');
    }
    await writeFile(join(extractDir, INSTALLED_MARKER), `${params.version}\n`, 'utf8');
    await mkdir(dirname(params.installDir), { recursive: true });
    try {
      await rename(extractDir, params.installDir);
    } catch (error) {
      if (!(await isInstalled(params.installDir, params.executable, params.runtimePlatform))) {
        throw error;
      }
    }
    await cleanupCacheDirectory(params.cacheDir, params.version, true);
    return params.executable;
  } finally {
    clearInterval(heartbeat);
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function downloadVerifiedArchive(
  url: string,
  destinationPath: string,
  spec: ChromeForTestingArchiveSpec,
  fetchImpl: typeof fetch,
  stallTimeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const resetStallTimer = (): void => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      controller.abort(new Error(`no data for ${stallTimeoutMs}ms`));
    }, stallTimeoutMs);
    stallTimer.unref?.();
  };
  resetStallTimer();
  const handle = await open(destinationPath, 'w');
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }
    const hash = createHash('md5');
    let receivedBytes = 0;
    resetStallTimer();
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        resetStallTimer();
        receivedBytes += value.byteLength;
        if (receivedBytes > spec.bytes) {
          throw new Error(`archive exceeds ${spec.bytes} bytes`);
        }
        hash.update(value);
        await handle.write(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (receivedBytes !== spec.bytes) {
      throw new Error(`archive is ${receivedBytes} bytes, expected ${spec.bytes}`);
    }
    const digest = hash.digest('base64');
    if (digest !== spec.md5) {
      throw new Error(`archive md5 ${digest} does not match ${spec.md5}`);
    }
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason instanceof Error) {
      throw controller.signal.reason;
    }
    throw error;
  } finally {
    clearTimeout(stallTimer);
    await handle.close();
  }
}

async function extractArchiveSafely(zipPath: string, destinationDir: string): Promise<void> {
  const zip = await JSZip.loadAsync(await readFile(zipPath));
  const root = resolve(destinationDir);
  await mkdir(root, { recursive: true });
  const realRoot = await realpath(root);
  for (const entry of Object.values(zip.files)) {
    const targetPath = resolve(root, entry.name);
    if (!isInsideDirectory(root, targetPath)) {
      throw new Error(`unsafe archive entry ${entry.name}`);
    }
    if (entry.dir) {
      await mkdir(targetPath, { recursive: true });
      const realDir = await realpath(targetPath);
      if (!isInsideDirectory(realRoot, realDir)) {
        throw new Error(`unsafe archive entry ${entry.name}`);
      }
      continue;
    }
    if (targetPath === root) {
      throw new Error(`unsafe archive entry ${entry.name}`);
    }
    const parentDir = dirname(targetPath);
    await mkdir(parentDir, { recursive: true });
    const realParent = await realpath(parentDir);
    if (!isInsideDirectory(realRoot, realParent)) {
      throw new Error(`unsafe archive entry ${entry.name}`);
    }
    const unixPermissions =
      typeof entry.unixPermissions === 'number' ? entry.unixPermissions : undefined;
    if (
      unixPermissions !== undefined &&
      (unixPermissions & POSIX_FILE_TYPE_MASK) === POSIX_SYMLINK_MODE
    ) {
      const linkTarget = await entry.async('string');
      if (
        isAbsolute(linkTarget) ||
        !isInsideDirectory(root, resolve(parentDir, linkTarget)) ||
        !isInsideDirectory(realRoot, resolve(realParent, linkTarget))
      ) {
        throw new Error(`unsafe archive symlink ${entry.name}`);
      }
      await symlink(linkTarget, targetPath);
      continue;
    }
    const mode = unixPermissions === undefined ? 0o644 : unixPermissions & 0o777;
    await pipeline(entry.nodeStream('nodebuffer'), createWriteStream(targetPath, { mode }));
    if (mode & 0o111) {
      await chmod(targetPath, mode);
    }
  }
}

async function cleanupCacheDirectory(
  cacheDir: string,
  currentVersion: string,
  removeOlderVersions: boolean,
): Promise<void> {
  const entries = await readdir(cacheDir).catch(() => []);
  await Promise.all(
    entries.map(async (entryName) => {
      const fullPath = join(cacheDir, entryName);
      if (entryName.startsWith(STAGING_PREFIX)) {
        const mtimeMs = await stat(fullPath).then(
          (info) => info.mtimeMs,
          () => Date.now(),
        );
        if (Date.now() - mtimeMs < STALE_STAGING_MS) return;
      } else if (!removeOlderVersions || !isOlderVersion(entryName, currentVersion)) {
        return;
      }
      await rm(fullPath, { recursive: true, force: true }).catch(() => undefined);
    }),
  );
}

export function isOlderVersion(candidate: string, current: string): boolean {
  if (!/^\d+(?:\.\d+)*$/u.test(candidate)) return false;
  const left = candidate.split('.').map(Number);
  const right = current.split('.').map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff < 0;
  }
  return false;
}

async function isInstalled(
  installDir: string,
  executablePath: string,
  runtimePlatform: NodeJS.Platform,
): Promise<boolean> {
  try {
    await access(join(installDir, INSTALLED_MARKER), constants.F_OK);
  } catch {
    return false;
  }
  return isExecutablePresent(executablePath, runtimePlatform);
}

async function isExecutablePresent(
  executablePath: string,
  runtimePlatform: NodeJS.Platform,
): Promise<boolean> {
  try {
    await access(executablePath, runtimePlatform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isInsideDirectory(root: string, candidate: string): boolean {
  return (
    candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
  );
}

function withAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => rejectPromise(new Error('ABORTED: Chrome startup was cancelled'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolvePromise(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(error);
      },
    );
  });
}
