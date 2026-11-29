import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, mkdir, open, readFile, readlink, rm, statfs } from 'node:fs/promises';
import { hostname, platform } from 'node:os';
import { join, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type {
  BrowserEvaluateOptions,
  BrowserAttachedFrame,
  BrowserPageTransport,
  BrowserTransportCommandOptions,
  BrowserTransportEvent,
  BrowserTransportEventListener,
} from '@mavis/browser-core';
import { ensureChromeForTesting, type EnsureChromeForTestingOptions } from './chrome-for-testing.js';
import { CdpConnection } from './headless-cdp-connection.js';

const DEFAULT_VIEWPORT = { width: 1280, height: 900 };
const STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;
const PROCESS_EXIT_TIMEOUT_MS = 3_000;
const MIN_SHARED_MEMORY_BYTES = 256 * 1024 * 1024;
const PREPARED_RELATED_PAGE_EXPIRY_MS = 180_000;
const MAX_PREPARED_RELATED_PAGES = 8;
const CHROME_PROFILE_LOCK_NAMES = ['SingletonCookie', 'SingletonLock', 'SingletonSocket'] as const;

export class ChromeStartupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ChromeStartupError';
  }
}

export function resolveChromeSandboxArgs(
  runtimePlatform: NodeJS.Platform,
  effectiveUserId: number | undefined,
): readonly string[] {
  // Chrome refuses to start as Linux root with its process sandbox enabled.
  // Prefer a usable native-headless provider and scope the compatibility flag
  // strictly to that platform/user combination.
  return runtimePlatform === 'linux' && effectiveUserId === 0 ? ['--no-sandbox'] : [];
}

/** Add `--disable-dev-shm-usage` on Linux containers with tiny `/dev/shm` (< 256 MiB). */
export async function resolveChromeSharedMemoryArgs(
  runtimePlatform: NodeJS.Platform = platform(),
): Promise<readonly string[]> {
  if (runtimePlatform !== 'linux') return [];
  try {
    const info = await statfs('/dev/shm');
    const totalBytes = Number(info.bsize) * Number(info.blocks);
    return Number.isFinite(totalBytes) && totalBytes > 0 && totalBytes < MIN_SHARED_MEMORY_BYTES
      ? ['--disable-dev-shm-usage']
      : [];
  } catch {
    return [];
  }
}

export function buildChromeLaunchArgs(options: {
  readonly userDataDir: string;
  readonly downloadDir: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly headless: boolean;
  readonly platformArgs: readonly string[];
  readonly extraArgs?: readonly string[];
}): string[] {
  return [
    ...(options.headless ? ['--headless=new'] : []),
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${options.userDataDir}`,
    `--download-default-directory=${options.downloadDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter',
    ...options.platformArgs,
    `--window-size=${options.viewport.width},${options.viewport.height}`,
    'about:blank',
    ...(options.extraArgs ?? []),
  ];
}

/** Create or repair a provider-owned Browser directory as private on POSIX hosts. */
export async function ensurePrivateBrowserDirectory(
  directory: string,
  runtimePlatform: NodeJS.Platform = platform(),
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (runtimePlatform !== 'win32') await chmod(directory, 0o700);
}

/** Probe a default Chrome candidate without reading the executable into memory. */
export async function isChromeExecutableCandidate(
  candidate: string,
  runtimePlatform: NodeJS.Platform = platform(),
): Promise<boolean> {
  try {
    await access(candidate, runtimePlatform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Check whether another live Chrome process currently holds this profile directory. */
export async function isChromeProfileLocked(
  userDataDir: string,
  runtimePlatform: NodeJS.Platform = platform(),
): Promise<boolean> {
  if (runtimePlatform === 'win32') {
    try {
      const handle = await open(join(userDataDir, 'lockfile'), 'r+');
      await handle.close();
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT';
    }
  }
  let target: string;
  try {
    target = await readlink(join(userDataDir, 'SingletonLock'));
  } catch {
    return false;
  }
  const separatorIndex = target.lastIndexOf('-');
  const pid = Number(target.slice(separatorIndex + 1));
  if (
    separatorIndex <= 0 ||
    target.slice(0, separatorIndex) !== hostname() ||
    !Number.isInteger(pid) ||
    pid <= 0
  ) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH';
  }
}

/** Parse the endpoint Chrome writes for its atomically allocated debugging port. */
export function parseDevToolsActivePort(contents: string): string | null {
  const [portLine, pathLine] = contents.split(/\r?\n/u);
  const port = Number(portLine?.trim());
  const endpointPath = pathLine?.trim() ?? '';
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  if (!/^\/devtools\/browser\/[^\s/]+$/u.test(endpointPath)) return null;
  return `ws://127.0.0.1:${port}${endpointPath}`;
}

export interface HeadlessChromeLaunchOptions {
  readonly chromePath?: string;
  readonly chromeForTestingDir?: string;
  readonly dataDir: string;
  readonly userDataDir?: string;
  readonly downloadDir?: string;
  readonly viewport?: { width: number; height: number };
  readonly headless?: boolean;
  readonly extraArgs?: readonly string[];
  readonly commandTimeoutMs?: number;
}

export function resolveHeadlessDownloadDirectory(options: {
  readonly dataDir: string;
  readonly downloadDir?: string;
}): string {
  return options.downloadDir ?? join(options.dataDir, 'browser', 'headless', 'downloads');
}

export interface ChromeResolutionStrategy {
  ensureChromeForTesting(options: EnsureChromeForTestingOptions): Promise<string>;
  findLocalChrome(): Promise<string | undefined>;
}

const defaultChromeResolutionStrategy: ChromeResolutionStrategy = {
  ensureChromeForTesting,
  findLocalChrome: async () => {
    for (const candidate of resolveDefaultChromeCandidates()) {
      if (await isChromeExecutableCandidate(candidate)) return candidate;
    }
    return undefined;
  },
};

const fallbackLocalChromeByCacheDir = new Map<string, string>();

export function resetChromeResolutionFallbackCacheForTest(): void {
  fallbackLocalChromeByCacheDir.clear();
}

export async function resolveChromeExecutable(
  options: { readonly chromePath?: string; readonly chromeForTestingDir?: string },
  signal?: AbortSignal,
  strategy: ChromeResolutionStrategy = defaultChromeResolutionStrategy,
): Promise<string> {
  if (options.chromePath?.trim()) return options.chromePath.trim();
  const cacheDir = options.chromeForTestingDir ?? '';
  const cachedFallback = fallbackLocalChromeByCacheDir.get(cacheDir);
  if (cachedFallback) return cachedFallback;

  let cftError: unknown;
  if (cacheDir) {
    try {
      return await strategy.ensureChromeForTesting({
        cacheDir,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throwIfAborted(signal);
      cftError = error;
    }
  }

  const localChrome = await strategy.findLocalChrome();
  if (localChrome) {
    if (cacheDir) fallbackLocalChromeByCacheDir.set(cacheDir, localChrome);
    return localChrome;
  }

  if (cftError !== undefined) {
    const reason = cftError instanceof Error ? cftError.message : String(cftError);
    throw new Error(
      `Chrome executable not found: Chrome for Testing is unavailable (${reason}) and no local Chrome was found; configure browser.chromePath or set MCODE_CHROME_PATH`,
      { cause: cftError },
    );
  }
  throw new Error(
    'Chrome executable not found; configure browser.chromePath or set MCODE_CHROME_PATH',
  );
}

async function resolveStartupFallbackChrome(
  error: unknown,
  context: {
    readonly chromePath: string;
    readonly chromeForTestingDir?: string;
    readonly userDataDir: string;
  },
  signal: AbortSignal | undefined,
  strategy: ChromeResolutionStrategy,
): Promise<string | undefined> {
  if (!(error instanceof ChromeStartupError) || signal?.aborted) return undefined;
  const cacheKey = context.chromeForTestingDir ?? '';
  if (fallbackLocalChromeByCacheDir.get(cacheKey) === context.chromePath) return undefined;
  if (await isChromeProfileLocked(context.userDataDir)) return undefined;
  const localChrome = await strategy.findLocalChrome();
  if (!localChrome || localChrome === context.chromePath) return undefined;
  if (cacheKey) fallbackLocalChromeByCacheDir.set(cacheKey, localChrome);
  return localChrome;
}

/** Only the page session or one of its known child-frame sessions is owned by a page. */
export function isHeadlessSessionEventOwned(
  eventSessionId: string | undefined,
  rootSessionId: string,
  isAttachedFrame: (sessionId: string) => boolean,
): boolean {
  return (
    eventSessionId === rootSessionId ||
    (typeof eventSessionId === 'string' && isAttachedFrame(eventSessionId))
  );
}

/** Navigation failures from a child OOPIF must not fail the root document. */
export function isHeadlessRootSessionEvent(
  eventSessionId: string | undefined,
  rootSessionId: string,
): boolean {
  return eventSessionId === rootSessionId;
}

/** Browser domain download events are emitted without a page session. */
export function isHeadlessBrowserDownloadEvent(
  method: string,
  eventSessionId: string | undefined,
): boolean {
  return (
    eventSessionId === undefined &&
    (method === 'Browser.downloadWillBegin' || method === 'Browser.downloadProgress')
  );
}

/** A missing old target session is the only safe idempotent detach failure. */
export function isHeadlessSessionAlreadyAbsentError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const protocolMessage = message.replace(/^CDP -?\d+: /u, '');
  return (
    /^Session with given id(?: [^\s]+)? not found\.?$/iu.test(protocolMessage) ||
    /^No session with given id(?: [^\s]+)?\.?$/iu.test(protocolMessage)
  );
}

export interface HeadlessChromePage {
  readonly targetId: string;
  readonly transport: BrowserPageTransport;
  pendingJavaScriptDialog(): Record<string, unknown> | undefined;
  waitForReady(
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ url: string; readyState: string }>;
  resetConnection(): Promise<void>;
  close(): Promise<void>;
}

interface PreparedRelatedPage {
  readonly openerTargetId: string;
  readonly page: HeadlessChromePageImpl;
  readonly ready: Promise<void>;
  readonly sequence: number;
  readonly expiry?: ReturnType<typeof setTimeout>;
}

export interface TakeRelatedPageOptions {
  readonly openedAfter: number;
  readonly targetId?: string;
  readonly signal?: AbortSignal;
}

/**
 * Small CDP browser owner used by the headless provider. It intentionally
 * speaks the browser-level protocol instead of depending on Playwright, so
 * the same page transport can be used by the Electron provider.
 */
export class HeadlessChromeBrowser {
  private readonly process: ChildProcess;
  private readonly connection: CdpConnection;
  private readonly pages = new Set<HeadlessChromePageImpl>();
  private readonly preparedRelatedPages = new Map<string, PreparedRelatedPage>();
  private relatedPageSequence = 0;
  private readonly unexpectedExitListeners = new Set<(error: Error) => void>();
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private processFailure: Error | undefined;
  private readonly processErrorListener = (error: Error): void => {
    this.recordUnexpectedProcessFailure(
      new Error(`CHROME_PROCESS_ERROR: ${error.message}`, { cause: error }),
    );
  };
  private readonly processExitListener = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void => {
    this.recordUnexpectedProcessFailure(
      new Error(
        `CHROME_PROCESS_EXITED: Chrome exited unexpectedly (${code !== null ? `code ${code}` : `signal ${signal ?? 'unknown'}`})`,
      ),
    );
  };

  private constructor(
    process: ChildProcess,
    connection: CdpConnection,
    private readonly downloadDir: string,
    private readonly userDataDir: string,
    private readonly headed = false,
  ) {
    this.process = process;
    this.connection = connection;
    this.process.on('error', this.processErrorListener);
    this.process.on('exit', this.processExitListener);
  }

  static async launch(
    options: HeadlessChromeLaunchOptions,
    signal?: AbortSignal,
    strategy: ChromeResolutionStrategy = defaultChromeResolutionStrategy,
  ): Promise<HeadlessChromeBrowser> {
    throwIfAborted(signal);
    const chromePath = await resolveChromeExecutable(
      {
        ...(options.chromePath ? { chromePath: options.chromePath } : {}),
        ...(options.chromeForTestingDir ? { chromeForTestingDir: options.chromeForTestingDir } : {}),
      },
      signal,
      strategy,
    );
    const userDataDir =
      options.userDataDir ?? join(options.dataDir, 'browser', 'headless', 'profile');
    try {
      return await HeadlessChromeBrowser.start(chromePath, userDataDir, options, signal);
    } catch (error) {
      if (options.chromePath?.trim()) throw error;
      const fallbackPath = await resolveStartupFallbackChrome(
        error,
        {
          chromePath,
          chromeForTestingDir: options.chromeForTestingDir,
          userDataDir,
        },
        signal,
        strategy,
      );
      if (!fallbackPath) throw error;
      try {
        return await HeadlessChromeBrowser.start(fallbackPath, userDataDir, options, signal);
      } catch (fallbackError) {
        throw new Error(
          `${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)} (local Chrome ${fallbackPath}, after Chrome for Testing ${chromePath} failed to start: ${error instanceof Error ? error.message : String(error)})`,
          { cause: error },
        );
      }
    }
  }

  private static async start(
    chromePath: string,
    userDataDir: string,
    options: HeadlessChromeLaunchOptions,
    signal?: AbortSignal,
  ): Promise<HeadlessChromeBrowser> {
    throwIfAborted(signal);
    const downloadDir = resolveHeadlessDownloadDirectory(options);
    await ensurePrivateBrowserDirectory(options.dataDir);
    await ensurePrivateBrowserDirectory(userDataDir);
    await ensurePrivateBrowserDirectory(downloadDir);
    const devToolsActivePortPath = join(userDataDir, 'DevToolsActivePort');
    await rm(devToolsActivePortPath, { force: true });
    const args = buildChromeLaunchArgs({
      userDataDir,
      downloadDir,
      viewport: options.viewport ?? DEFAULT_VIEWPORT,
      headless: options.headless !== false,
      platformArgs: [
        ...resolveChromeSandboxArgs(platform(), process.geteuid?.()),
        ...(await resolveChromeSharedMemoryArgs(platform())),
      ],
      ...(options.extraArgs ? { extraArgs: options.extraArgs } : {}),
    });
    const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'ignore'] });
    try {
      const endpoint = await waitForDevToolsEndpoint(child, devToolsActivePortPath, signal);
      const connection = await CdpConnection.connect(
        endpoint,
        options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        signal,
      );
      throwIfAborted(signal);
      const browser = new HeadlessChromeBrowser(
        child,
        connection,
        downloadDir,
        userDataDir,
        options.headless === false,
      );
      await browser.holdNewPagesUntilEnabled(signal);
      return browser;
    } catch (error) {
      await terminateChildProcess(child).catch(() => undefined);
      // This launch never acquired ownership when Chrome rejected an already
      // locked profile. Removing Singleton* here would delete the live
      // owner's locks and let a third Chrome corrupt the same profile.
      throw error;
    }
  }

  async createPage(url = 'about:blank', signal?: AbortSignal): Promise<HeadlessChromePage> {
    this.assertOpen();
    throwIfAborted(signal);
    let targetId: string | undefined;
    try {
      const created = await this.connection.send<{ targetId: string }>(
        'Target.createTarget',
        { url },
        undefined,
        { signal },
      );
      targetId = created.targetId;
      throwIfAborted(signal);
      const attached = await this.connection.send<{ sessionId: string }>(
        'Target.attachToTarget',
        { targetId, flatten: true },
        undefined,
        { signal },
      );
      throwIfAborted(signal);
      const page = new HeadlessChromePageImpl(
        this.connection,
        targetId,
        attached.sessionId,
        this.downloadDir,
        () => this.pages.size === 1,
        (closedPage) => this.pages.delete(closedPage),
      );
      this.pages.add(page);
      try {
        await page.enable(signal);
        throwIfAborted(signal);
        return page;
      } catch (error) {
        this.pages.delete(page);
        await page.close().catch(() => undefined);
        throw error;
      }
    } catch (error) {
      if (targetId) {
        await this.connection.send('Target.closeTarget', { targetId }).catch(() => undefined);
      }
      throw error;
    }
  }

  get downloadDirectory(): string {
    return this.downloadDir;
  }

  relatedPageCheckpoint(): number {
    return this.relatedPageSequence;
  }

  async takeRelatedPage(
    openerTargetId: string,
    options: TakeRelatedPageOptions | AbortSignal | undefined,
  ): Promise<HeadlessChromePage | undefined> {
    const normalized: TakeRelatedPageOptions =
      options && 'openedAfter' in options
        ? options
        : { openedAfter: 0, ...(options ? { signal: options } : {}) };
    this.assertOpen();
    throwIfAborted(normalized.signal);
    if (![...this.pages].some((page) => page.targetId === openerTargetId)) return undefined;
    const prepared = this.findPreparedRelatedPage(
      openerTargetId,
      normalized.openedAfter,
      normalized.targetId,
    );
    if (!prepared) return undefined;
    this.takePreparedRelatedPage(prepared.page.targetId);
    this.pages.add(prepared.page);
    try {
      await prepared.ready;
      throwIfAborted(normalized.signal);
      return prepared.page;
    } catch (error) {
      this.pages.delete(prepared.page);
      await prepared.page.close().catch(() => undefined);
      throw error;
    }
  }

  watchRelatedPageDialog(
    openerTargetId: string,
    openedAfter: number,
  ): { readonly opened: Promise<string>; readonly dispose: () => void } {
    let resolveOpened: (targetId: string) => void = () => undefined;
    const opened = new Promise<string>((resolvePromise) => {
      resolveOpened = resolvePromise;
    });
    const scan = (): void => {
      for (const prepared of this.preparedRelatedPages.values()) {
        if (
          prepared.openerTargetId === openerTargetId &&
          prepared.sequence > openedAfter &&
          prepared.page.pendingJavaScriptDialog()
        ) {
          resolveOpened(prepared.page.targetId);
          return;
        }
      }
    };
    const dispose = this.connection.onEvent((event) => {
      if (event.method === 'Page.javascriptDialogOpening') {
        queueMicrotask(scan);
      }
    });
    scan();
    return { opened, dispose };
  }

  onUnexpectedExit(listener: (error: Error) => void): () => void {
    this.unexpectedExitListeners.add(listener);
    const failure = this.processFailure;
    if (failure) {
      queueMicrotask(() => {
        if (this.unexpectedExitListeners.has(listener)) listener(failure);
      });
    }
    return () => this.unexpectedExitListeners.delete(listener);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = this.closeOwnedResources();
    return this.closePromise;
  }

  private async closeOwnedResources(): Promise<void> {
    try {
      const preparedPages = [...this.preparedRelatedPages.keys()].flatMap(
        (targetId) => this.takePreparedRelatedPage(targetId)?.page ?? [],
      );
      await Promise.allSettled([...this.pages, ...preparedPages].map((page) => page.close()));
      await this.connection.close().catch(() => undefined);
      await terminateChildProcess(this.process);
      await removeChromeProfileLocks(this.userDataDir, this.process.pid);
    } finally {
      this.process.removeListener('error', this.processErrorListener);
      this.process.removeListener('exit', this.processExitListener);
      this.unexpectedExitListeners.clear();
    }
  }

  private findPreparedRelatedPage(
    openerTargetId: string,
    openedAfter: number,
    targetId?: string,
  ): PreparedRelatedPage | undefined {
    for (const prepared of this.preparedRelatedPages.values()) {
      if (prepared.openerTargetId !== openerTargetId || prepared.sequence <= openedAfter) continue;
      if (targetId !== undefined && prepared.page.targetId !== targetId) continue;
      return prepared;
    }
    return undefined;
  }

  private takePreparedRelatedPage(targetId: string): PreparedRelatedPage | undefined {
    const prepared = this.preparedRelatedPages.get(targetId);
    if (!prepared) return undefined;
    this.preparedRelatedPages.delete(targetId);
    if (prepared.expiry) clearTimeout(prepared.expiry);
    return prepared;
  }

  private discardPreparedRelatedPage(targetId: string): void {
    void this.takePreparedRelatedPage(targetId)?.page.close().catch(() => undefined);
  }

  private async holdNewPagesUntilEnabled(signal?: AbortSignal): Promise<void> {
    this.connection.onEvent((event) => this.handleBrowserTargetEvent(event));
    await this.connection.send(
      'Target.setAutoAttach',
      {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'page' }],
      },
      undefined,
      signal ? { signal } : undefined,
    );
  }

  private handleBrowserTargetEvent(event: BrowserTransportEvent): void {
    if (event.sessionId) return;
    const params = asRecord(event.params);
    if (event.method === 'Target.detachedFromTarget') {
      const targetId = asString(params.targetId);
      if (targetId) this.discardPreparedRelatedPage(targetId);
      return;
    }
    if (event.method !== 'Target.attachedToTarget' || params.waitingForDebugger !== true) return;
    const childSessionId = asString(params.sessionId);
    const targetInfo = asRecord(params.targetInfo);
    const targetId = asString(targetInfo.targetId);
    const openerId = asString(targetInfo.openerId);
    if (!childSessionId || !targetId) return;

    const resumeTarget = () =>
      this.connection
        .send('Runtime.runIfWaitingForDebugger', undefined, childSessionId)
        .catch(() => undefined);

    if (this.closed || ![...this.pages].some((page) => page.targetId === openerId)) {
      void resumeTarget().then(() =>
        this.connection
          .send('Target.detachFromTarget', { sessionId: childSessionId })
          .catch(() => undefined),
      );
      return;
    }

    const page = new HeadlessChromePageImpl(
      this.connection,
      targetId,
      childSessionId,
      this.downloadDir,
      () => this.pages.size === 1,
      (closedPage) => this.pages.delete(closedPage),
    );
    const ready = page.enable(undefined, resumeTarget);
    void ready.catch(() => resumeTarget());
    this.relatedPageSequence += 1;
    const expiry = this.headed
      ? undefined
      : setTimeout(() => this.discardPreparedRelatedPage(targetId), PREPARED_RELATED_PAGE_EXPIRY_MS);
    expiry?.unref?.();
    this.preparedRelatedPages.set(targetId, {
      openerTargetId: openerId,
      page,
      ready,
      sequence: this.relatedPageSequence,
      ...(expiry ? { expiry } : {}),
    });
    if (!this.headed && this.preparedRelatedPages.size > MAX_PREPARED_RELATED_PAGES) {
      const [oldest] = this.preparedRelatedPages.keys();
      if (oldest) this.discardPreparedRelatedPage(oldest);
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Headless Chrome browser is closed');
    if (this.processFailure) throw this.processFailure;
    if (childProcessExited(this.process)) {
      throw new Error('CHROME_PROCESS_EXITED: Chrome is no longer running');
    }
  }

  private recordUnexpectedProcessFailure(error: Error): void {
    if (this.closed || this.processFailure) return;
    this.processFailure = error;
    for (const listener of this.unexpectedExitListeners) listener(error);
  }
}

async function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (childProcessExited(child)) return;
  const gracefulExit = waitForChildExit(child, PROCESS_EXIT_TIMEOUT_MS);
  child.kill();
  if (await gracefulExit) return;
  const forcedExit = waitForChildExit(child, PROCESS_EXIT_TIMEOUT_MS);
  child.kill('SIGKILL');
  if (await forcedExit) return;
  throw new Error(
    `CHROME_PROCESS_CLEANUP_FAILED: Chrome pid ${child.pid ?? 'unknown'} did not exit`,
  );
}

function childProcessExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (childProcessExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(childProcessExited(child)), timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
  });
}

async function removeChromeProfileLocks(
  userDataDir: string,
  ownPid: number | undefined,
): Promise<void> {
  const lockTarget = await readlink(join(userDataDir, 'SingletonLock')).catch(() => undefined);
  const ownedBySelf = ownPid !== undefined && lockTarget === `${hostname()}-${ownPid}`;
  if (!ownedBySelf && (await isChromeProfileLocked(userDataDir))) return;
  await Promise.all(
    CHROME_PROFILE_LOCK_NAMES.map((name) =>
      rm(join(userDataDir, name), { force: true, recursive: true }).catch(() => undefined),
    ),
  );
}

class HeadlessChromePageImpl implements HeadlessChromePage {
  private closed = false;
  private readonly attachedFrames = new Map<string, BrowserAttachedFrame>();
  private eventDisposer: (() => void) | undefined;
  private openDialog: Record<string, unknown> | undefined;

  constructor(
    private readonly connection: CdpConnection,
    public readonly targetId: string,
    private sessionId: string,
    private readonly downloadDir: string,
    private readonly canRouteBrowserDownloadEvent: () => boolean,
    private readonly onClosed: (page: HeadlessChromePageImpl) => void,
  ) {}

  get transport(): BrowserPageTransport {
    return this;
  }

  pendingJavaScriptDialog(): Record<string, unknown> | undefined {
    return this.openDialog;
  }

  async enable(signal?: AbortSignal, onEnabled?: () => Promise<unknown>): Promise<void> {
    this.eventDisposer?.();
    this.eventDisposer = this.connection.onEvent((event) => {
      this.trackAttachedTarget(event);
      this.trackOpenDialog(event);
    });
    const options = signal ? { signal } : undefined;
    const ignoreUnlessAborted = (error: unknown): void => {
      if (signal?.aborted) throw error;
    };
    const steps: Promise<unknown>[] = [
      // Keep auto-attach scoped to this already-attached page session.
      this.send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        undefined,
        options,
      ),
      this.send('Page.enable', undefined, undefined, options),
      this.send('Runtime.enable', undefined, undefined, options),
      this.send('DOM.enable', undefined, undefined, options),
      this.send('Network.enable', undefined, undefined, options).catch(ignoreUnlessAborted),
      this.send('Page.setLifecycleEventsEnabled', { enabled: true }, undefined, options),
      this.send(
        'Page.setDownloadBehavior',
        { behavior: 'allow', downloadPath: this.downloadDir },
        undefined,
        options,
      ).catch(ignoreUnlessAborted),
    ];
    if (onEnabled) steps.push(onEnabled());
    await Promise.all(steps);
  }

  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    options?: BrowserTransportCommandOptions,
  ): Promise<T> {
    this.assertOpen();
    return this.connection.send<T>(method, params, sessionId ?? this.sessionId, options);
  }

  evaluate<T = unknown>(expression: string, options: BrowserEvaluateOptions = {}): Promise<T> {
    return this.evaluateInSession<T>(this.sessionId, expression, options);
  }

  evaluateInAllFrames<T = unknown>(
    expression: string,
    options: BrowserEvaluateOptions = {},
  ): Promise<readonly T[]> {
    return Promise.all(
      [this.sessionId, ...this.attachedFrames.keys()].map((sessionId) =>
        this.evaluateInSession<T>(sessionId, expression, options),
      ),
    );
  }

  listAttachedFrames(): readonly BrowserAttachedFrame[] {
    return [...this.attachedFrames.values()];
  }

  private evaluateInSession<T>(
    sessionId: string,
    expression: string,
    options: BrowserEvaluateOptions,
  ): Promise<T> {
    return this.send<Record<string, unknown>>(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: options.awaitPromise ?? true,
        returnByValue: options.returnByValue ?? true,
        userGesture: options.userGesture ?? true,
      },
      sessionId,
      { signal: options.signal, timeoutMs: options.timeoutMs },
    ).then((payload) => {
      const exception = payload.exceptionDetails;
      if (exception && typeof exception === 'object') {
        const details = exception as Record<string, unknown>;
        throw new Error(String(details.text ?? 'Page evaluation failed'));
      }
      const result = payload.result;
      if (!result || typeof result !== 'object') return undefined as T;
      const remote = result as Record<string, unknown>;
      if ('value' in remote) return remote.value as T;
      if (remote.unserializableValue === 'undefined') return undefined as T;
      return remote.description as T;
    });
  }

  onEvent(listener: BrowserTransportEventListener): () => void {
    return this.connection.onEvent((event) => {
      if (isHeadlessBrowserDownloadEvent(event.method, event.sessionId)) {
        if (!this.canRouteBrowserDownloadEvent()) return;
      } else if (
        event.sessionId !== this.sessionId &&
        !this.attachedFrames.has(event.sessionId ?? '')
      ) {
        return;
      }
      listener(event);
    });
  }

  stopLoading(): Promise<void> {
    return this.send('Page.stopLoading').then(() => undefined);
  }

  async waitForReady(
    timeoutMs = DEFAULT_NAVIGATION_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<{
    url: string;
    readyState: string;
  }> {
    this.assertOpen();
    throwIfAborted(signal);
    const deadline = Date.now() + Math.max(1_000, Math.min(120_000, Math.floor(timeoutMs)));
    let navigationFailure: string | undefined;
    let pollAbort = new AbortController();
    const dispose = this.onEvent((event) => {
      if (!isHeadlessRootSessionEvent(event.sessionId, this.sessionId)) return;
      if (event.method === 'Page.javascriptDialogOpening') {
        pollAbort.abort();
        return;
      }
      if (event.method !== 'Network.loadingFailed') return;
      const params = asRecord(event.params);
      if (asString(params.type) !== 'Document' || params.canceled === true) return;
      navigationFailure = asString(params.errorText) || 'Document navigation failed';
    });
    try {
      while (Date.now() <= deadline) {
        throwIfAborted(signal);
        if (navigationFailure) throw new Error(`NAVIGATION_FAILED: ${navigationFailure}`);
        if (this.openDialog) {
          return {
            url: asString(this.openDialog.url),
            readyState: 'dialog',
          };
        }
        pollAbort = new AbortController();
        try {
          const state = await this.evaluate<{ url: string; readyState: string }>(
            '({ url: location.href, readyState: document.readyState })',
            {
              timeoutMs: Math.min(5_000, Math.max(1, deadline - Date.now())),
              signal: signal ? AbortSignal.any([signal, pollAbort.signal]) : pollAbort.signal,
            },
          );
          if (
            (state.readyState === 'interactive' || state.readyState === 'complete') &&
            state.url !== 'about:blank'
          ) {
            return state;
          }
        } catch {
          // A navigation can replace the execution context between polls.
        }
        await delay(50);
      }
      if (navigationFailure) throw new Error(`NAVIGATION_FAILED: ${navigationFailure}`);
      throw new Error(`ACTION_TIMEOUT: Browser navigation was not DOM-ready within ${timeoutMs}ms`);
    } finally {
      dispose();
    }
  }

  async resetConnection(): Promise<void> {
    this.assertOpen();
    const previousSessionId = this.sessionId;
    try {
      await this.connection.send('Target.detachFromTarget', { sessionId: previousSessionId });
    } catch (error) {
      if (!isHeadlessSessionAlreadyAbsentError(error)) throw error;
    }
    const attached = await this.connection.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId: this.targetId,
      flatten: true,
    });
    this.sessionId = attached.sessionId;
    this.attachedFrames.clear();
    this.openDialog = undefined;
    await this.enable();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.eventDisposer?.();
      this.eventDisposer = undefined;
      this.attachedFrames.clear();
      await this.connection
        .send('Target.closeTarget', { targetId: this.targetId })
        .catch(() => undefined);
    } finally {
      this.onClosed(this);
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Headless Chrome page is closed');
  }

  private trackOpenDialog(event: BrowserTransportEvent): void {
    if (!isHeadlessRootSessionEvent(event.sessionId, this.sessionId)) return;
    if (event.method === 'Page.javascriptDialogOpening') {
      this.openDialog = asRecord(event.params);
    } else if (event.method === 'Page.javascriptDialogClosed') {
      this.openDialog = undefined;
    } else if (
      event.method === 'Page.frameNavigated' &&
      !asRecord(asRecord(event.params).frame).parentId
    ) {
      this.openDialog = undefined;
    }
  }

  private trackAttachedTarget(event: BrowserTransportEvent): void {
    if (event.method === 'Target.attachedToTarget') {
      const parentSessionId = event.sessionId;
      if (
        !isHeadlessSessionEventOwned(parentSessionId, this.sessionId, (sessionId) =>
          this.attachedFrames.has(sessionId),
        )
      )
        return;
      const params = asRecord(event.params);
      const childSessionId = asString(params.sessionId);
      const targetInfo = asRecord(params.targetInfo);
      const frameId = asString(targetInfo.targetId);
      if (!childSessionId || !frameId || asString(targetInfo.type) !== 'iframe') return;
      this.attachedFrames.set(childSessionId, {
        sessionId: childSessionId,
        frameId,
        ...(parentSessionId !== this.sessionId ? { parentSessionId } : {}),
        ...(asString(targetInfo.url) ? { url: asString(targetInfo.url) } : {}),
      });
      void this.connection
        .send(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          childSessionId,
        )
        .catch(() => undefined);
      return;
    }
    if (event.method === 'Target.detachedFromTarget') {
      const childSessionId = asString(asRecord(event.params).sessionId);
      if (childSessionId) this.attachedFrames.delete(childSessionId);
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

async function waitForDevToolsEndpoint(
  child: ChildProcess,
  devToolsActivePortPath: string,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let lastError: unknown;
  let processError: Error | undefined;
  const onProcessError = (error: Error): void => {
    processError = error;
  };
  child.once('error', onProcessError);
  try {
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      if (processError) {
        throw new ChromeStartupError(`CHROME_START_FAILED: ${processError.message}`);
      }
      if (childProcessExited(child)) {
        throw new ChromeStartupError(
          `Chrome exited during startup (${child.exitCode !== null ? `code ${child.exitCode}` : `signal ${child.signalCode ?? 'unknown'}`})`,
        );
      }
      try {
        const endpoint = parseDevToolsActivePort(await readFile(devToolsActivePortPath, 'utf8'));
        if (endpoint) return endpoint;
      } catch (error) {
        if (signal?.aborted) throw new Error('ABORTED: Chrome startup was cancelled');
        lastError = error;
      }
      await delay(100);
    }
    if (processError) throw new ChromeStartupError(`CHROME_START_FAILED: ${processError.message}`);
    throw new ChromeStartupError(
      `Timed out waiting for Chrome DevTools${lastError ? `: ${String(lastError)}` : ''}`,
    );
  } finally {
    child.removeListener('error', onProcessError);
  }
}

export function resolveDefaultChromeCandidates(
  runtimePlatform: NodeJS.Platform = platform(),
  environment: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  if (runtimePlatform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      // Chrome Beta is a first-class discovery candidate: machines that only
      // carry the Beta channel (no stable app) must still compose the Browser
      // tooling instead of silently degrading to no browser tool.
      '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  }
  if (runtimePlatform !== 'win32') {
    return [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-beta',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ];
  }

  const programFiles = environment.PROGRAMFILES?.trim() || 'C:\\Program Files';
  const programFilesX86 = environment['PROGRAMFILES(X86)']?.trim() || 'C:\\Program Files (x86)';
  const localAppData =
    environment.LOCALAPPDATA?.trim() ||
    (environment.USERPROFILE?.trim()
      ? win32.join(environment.USERPROFILE.trim(), 'AppData', 'Local')
      : undefined);
  const candidates = [
    win32.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    win32.join(programFiles, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'),
    win32.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    win32.join(programFilesX86, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'),
    win32.join(programFiles, 'Chromium', 'Application', 'chrome.exe'),
    win32.join(programFilesX86, 'Chromium', 'Application', 'chrome.exe'),
  ];
  if (localAppData) {
    candidates.push(
      win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      win32.join(localAppData, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'),
      win32.join(localAppData, 'Chromium', 'Application', 'chrome.exe'),
    );
  }
  return candidates;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('ABORTED: Chrome startup was cancelled');
}

export type { CdpEvent } from './headless-cdp-connection.js';
