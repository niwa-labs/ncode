import { Script as VmScript } from 'node:vm';

import {
  asString,
  delay,
  describeCdpException,
  describeUnresolvedBrowserRef,
  isRecord,
  resolveBrowserSnapshotElement,
  type BrowserSessionState,
} from './browser-state.js';
import type { BrowserTransportEvent } from './browser-transport.js';
import { sanitizeNetworkDiagnosticUrl } from './cdp-diagnostic-helpers.js';
import { isBrowserOperationInterruption, withTimeout } from './operation-timeout.js';

const FETCH_COMMAND_TIMEOUT_MS = 2_000;
const FETCH_CLOSE_SETTLE_DELAY_MS = 20;
const FETCH_DRAIN_BUDGET_MS = 1_000;
const FETCH_STAGGLER_TIMEOUT_MS = 300;
const FETCH_POST_EVAL_SETTLE_MS = 40;
const PAGE_SCRIPT_MAX_RESULT_BYTES = 256 * 1024;
const PAGE_SCRIPT_DEFAULT_CALL_TIMEOUT_MS = 10_000;
const PAGE_SCRIPT_DEFAULT_POLL_TIMEOUT_MS = 30_000;
const PAGE_SCRIPT_POLL_INTERVAL_MS = 100;
const PAGE_SCRIPT_TIMEOUT_SLACK_MS = 2_000;
const PAGE_SCRIPT_MAX_ERROR_CHARS = 2_000;
const PAGE_SCRIPT_MAX_REQUESTS = 50;
const PAGE_SCRIPT_MAX_SOURCE_PREVIEW_CHARS = 500;
const PAGE_SCRIPT_ABANDON_TIMEOUT_MS = 1_500;

/** Common second-level country-code public suffix labels for eTLD+1 approximation. */
const SECOND_LEVEL_CCTLD_LABELS: Readonly<Record<string, true>> = {
  ac: true,
  co: true,
  com: true,
  edu: true,
  gov: true,
  ltd: true,
  ne: true,
  net: true,
  or: true,
  org: true,
  plc: true,
};

export interface PageScriptObservedRequest {
  readonly method: string;
  readonly url: string;
  readonly status?: number;
  readonly blocked?: boolean;
}

export interface PageScriptNavigationEffect {
  readonly detected: true;
  readonly url?: string;
  readonly committed?: boolean;
  readonly sameDocument?: boolean;
}

export interface PageScriptEffects {
  readonly origin: string;
  readonly durationMs: number;
  readonly mutations: number;
  readonly submits: number;
  readonly requests: readonly PageScriptObservedRequest[];
  readonly requestCount: number;
  readonly nonGetRequests: number;
  readonly blockedRequests: number;
  readonly navigation?: PageScriptNavigationEffect;
  readonly writeLike: boolean;
}

export interface PageScriptAggregateSummary {
  readonly origins: readonly string[];
  readonly durationMs: number;
  readonly mutations: number;
  readonly submits: number;
  readonly requestCount: number;
  readonly nonGetRequests: number;
  readonly blockedRequests: number;
  readonly writeLike: boolean;
  readonly requests: readonly PageScriptObservedRequest[];
  readonly navigation?: PageScriptNavigationEffect;
  readonly calls: number;
}

export interface BrowserProgramOpErrorOptions {
  readonly retryable?: boolean;
  readonly recovery?: string;
  readonly details?: Record<string, unknown>;
}

/** Structured Browser Program / Page JS error with machine-readable code & recovery. */
export class BrowserProgramOpError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly recovery?: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, options: BrowserProgramOpErrorOptions = {}) {
    super(message.startsWith(`${code}: `) ? message : `${code}: ${message}`);
    this.name = 'BrowserProgramOpError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.recovery) this.recovery = options.recovery;
    if (options.details) this.details = options.details;
  }
}

export function registrableSite(url: string): string | undefined {
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (!hostname) return undefined;
  if (hostname.startsWith('[') || /^\d+(?:\.\d+){3}$/u.test(hostname)) return hostname;
  const labels = hostname.replace(/\.$/u, '').split('.');
  if (labels.length <= 2) return labels.join('.');
  const tld = labels.at(-1) ?? '';
  const sld = labels.at(-2) ?? '';
  const take = tld.length === 2 && SECOND_LEVEL_CCTLD_LABELS[sld] === true ? 3 : 2;
  return labels.slice(-take).join('.');
}

export function formatPageOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin === 'null' ? parsed.protocol : parsed.origin;
  } catch {
    return url;
  }
}

export function isWebPageUrl(url: string): boolean {
  return /^https?:\/\//iu.test(url);
}

export function formatUnsupportedPageScriptMessage(origin: string): string {
  return `Page JavaScript runs only on web pages (http or https); this page is ${origin === 'null' ? 'a sandboxed frame with an opaque origin' : origin}.`;
}

export function unsupportedPageScriptError(origin: string): BrowserProgramOpError {
  return new BrowserProgramOpError(
    'PAGE_SCRIPT_UNSUPPORTED_PAGE',
    formatUnsupportedPageScriptMessage(origin),
    {
      retryable: false,
      recovery:
        'Open the web page first (page.goto), or read this page with locator methods: readAll(), textContent(), innerHTML().',
      details: { origin },
    },
  );
}

export function assertPageScriptExpression(source: string, label = 'The page script'): void {
  try {
    for (const wrapped of [`(\n${source}\n)`, `[\n${source}\n]`]) {
      new VmScript(wrapped, { filename: 'page-script.js' });
    }
  } catch (error) {
    throw new BrowserProgramOpError(
      'INVALID_OP',
      `${label} must be one function or expression: ${error instanceof Error ? error.message : String(error)}`,
      {
        recovery: 'Pass a function, for example page.evaluate(() => document.title).',
      },
    );
  }
}

/** Browser-side observer snippet measuring DOM mutations and form submits during page JS. */
export const PAGE_SCRIPT_OBSERVER_JS = `(() => {
  let mutations = 0;
  let submits = 0;
  let observer = null;
  try {
    observer = new MutationObserver((records) => { mutations += records.length; });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  } catch (error) { observer = null; }
  const onSubmit = () => { submits += 1; };
  let listening = false;
  try { document.addEventListener('submit', onSubmit, true); listening = true; } catch (error) { listening = false; }
  return (out) => {
    if (observer) { mutations += observer.takeRecords().length; observer.disconnect(); observer = null; }
    if (listening) { document.removeEventListener('submit', onSubmit, true); listening = false; }
    out.mutations = mutations;
    out.submits = submits;
    return out;
  };
})()`;

/** Wrapper used by BrowserScriptController (`run_script`) to execute guarded page JS. */
export const PAGE_SCRIPT_EVALUATE_WRAPPER_JS = `async (make, request) => {
  const pageOrigin = location.origin === 'null' ? location.protocol : location.origin;
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return { unsupportedPage: pageOrigin };
  if (pageOrigin !== request.origin) return { moved: pageOrigin };
  const done = ${PAGE_SCRIPT_OBSERVER_JS};
  try {
    const pending = Promise.resolve().then(make);
    if (request.timeoutMs > 0) {
      const expired = {};
      let timer;
      const value = await Promise.race([pending, new Promise((resolve) => { timer = setTimeout(() => resolve(expired), request.timeoutMs); })]);
      clearTimeout(timer);
      return done(value === expired ? { timedOut: true } : { value });
    }
    return done({ value: await pending });
  } catch (error) {
    return done({ thrown: String((error && (error.stack || error.message)) || error).slice(0, ${PAGE_SCRIPT_MAX_ERROR_CHARS}) });
  }
}`;

interface FetchGateTracking {
  mayBeOn: boolean;
  openGates: number;
}

const sessionFetchTracking = new WeakMap<BrowserSessionState, FetchGateTracking>();

function fetchTrackingFor(state: BrowserSessionState): FetchGateTracking {
  let entry = sessionFetchTracking.get(state);
  if (!entry) {
    entry = { mayBeOn: false, openGates: 0 };
    sessionFetchTracking.set(state, entry);
  }
  return entry;
}

async function disableFetchSafely(state: BrowserSessionState, timeoutMs: number): Promise<void> {
  try {
    await withTimeout(
      state.transport.send('Fetch.disable', {}, undefined, { timeoutMs }),
      timeoutMs,
      'Fetch.disable',
    );
    fetchTrackingFor(state).mayBeOn = false;
  } catch {
    // Best-effort cleanup; leaving mayBeOn true ensures the next gate retries disable.
  }
}

export async function ensureFetchDisabledWhenIdle(
  state: BrowserSessionState,
  timeoutMs = FETCH_COMMAND_TIMEOUT_MS,
): Promise<void> {
  const tracking = sessionFetchTracking.get(state);
  if (!tracking?.mayBeOn || tracking.openGates > 0) return;
  await disableFetchSafely(state, timeoutMs);
}

function isMainFrameNavigatedEvent(state: BrowserSessionState, event: BrowserTransportEvent): boolean {
  if (event.method !== 'Page.frameNavigated') return false;
  const params = isRecord(event.params) ? event.params : {};
  const frame = isRecord(params.frame) ? params.frame : {};
  if (asString(frame.parentId)) return false;
  const mainFrameId = state.cdpHelper.getMainFrameId();
  return mainFrameId
    ? asString(frame.id) === mainFrameId
    : !event.sessionId || event.sessionId === state.transport.sessionId;
}

function commandOptions(state: BrowserSessionState): { signal?: AbortSignal; timeoutMs?: number } {
  return {
    ...(state.commandSignal ? { signal: state.commandSignal } : {}),
    ...(state.commandTimeoutMs ? { timeoutMs: state.commandTimeoutMs } : {}),
  };
}

interface PendingPausedRequest {
  readonly requestId: string;
  readonly blocked: boolean;
  readonly sessionId?: string;
}

/**
 * CDP `Fetch.enable` request gate that blocks cross-site HTTP(S) requests
 * initiated during page JavaScript execution and records all observed requests.
 */
export class RequestGate {
  readonly seen: PageScriptObservedRequest[] = [];
  private readonly answers: Promise<void>[] = [];
  private readonly unanswered = new Map<string, PendingPausedRequest>();
  private disposeListener: (() => void) | undefined;
  private enabled = false;
  private disabled = false;
  private closing: Promise<void> | undefined;
  navigated = false;

  constructor(
    private readonly state: BrowserSessionState,
    private readonly pageSite: string | undefined,
    private readonly actionSignal: AbortSignal | undefined,
  ) {}

  async open(): Promise<void> {
    const { state } = this;
    if (state.commandSignal !== this.actionSignal || this.actionSignal?.aborted) {
      throw Object.assign(new Error('ABORTED: the action of this page JavaScript ended'), {
        code: 'ABORTED',
      });
    }
    this.disabled = false;
    this.navigated = false;
    this.closing = undefined;
    const tracking = fetchTrackingFor(state);
    const unsubscribe = state.transport.onEvent((event) => {
      if (isMainFrameNavigatedEvent(state, event)) {
        if (!this.enabled || this.navigated) return;
        this.navigated = true;
        setImmediate(() => {
          void this.close();
        });
        return;
      }
      if (event.method !== 'Fetch.requestPaused') return;
      const params = isRecord(event.params) ? event.params : {};
      const req = isRecord(params.request) ? params.request : {};
      const requestId = asString(params.requestId);
      if (!requestId) return;
      const rawUrl = asString(req.url);
      const method = asString(req.method, 'GET').toUpperCase();
      const targetSite = /^https?:/iu.test(rawUrl) ? registrableSite(rawUrl) : undefined;
      const blocked =
        !this.disabled &&
        !this.navigated &&
        targetSite !== undefined &&
        this.pageSite !== undefined &&
        targetSite !== this.pageSite;
      this.seen.push({
        method,
        url: sanitizeNetworkDiagnosticUrl(rawUrl),
        ...(blocked ? { blocked: true } : {}),
      });
      if (this.disabled) return;
      const entry: PendingPausedRequest = {
        requestId,
        blocked,
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      };
      this.unanswered.set(requestId, entry);
      this.answers.push(
        new Promise<void>((resolve) => {
          setImmediate(resolve);
        }).then(() => this.answer(entry, FETCH_COMMAND_TIMEOUT_MS)),
      );
    });
    tracking.openGates += 1;
    this.disposeListener = () => {
      unsubscribe();
      tracking.openGates = Math.max(0, tracking.openGates - 1);
    };
    tracking.mayBeOn = true;
    try {
      await state.transport.send(
        'Fetch.enable',
        { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
        undefined,
        commandOptions(state),
      );
      if (state.commandSignal !== this.actionSignal || this.actionSignal?.aborted) {
        throw Object.assign(new Error('ABORTED: the action of this page JavaScript ended'), {
          code: 'ABORTED',
        });
      }
      this.enabled = true;
    } catch (error) {
      this.disposeListener();
      this.disposeListener = undefined;
      if (isBrowserOperationInterruption(error)) {
        await disableFetchSafely(state, FETCH_COMMAND_TIMEOUT_MS);
        throw error;
      }
      throw new BrowserProgramOpError(
        'PAGE_SCRIPT_UNAVAILABLE',
        'Page JavaScript needs request interception, which this page does not allow.',
        {
          recovery: 'Read the page with locator methods instead.',
        },
      );
    }
  }

  close(): Promise<void> {
    this.closing ??= this.end();
    return this.closing;
  }

  private async end(): Promise<void> {
    if (this.enabled) {
      this.enabled = false;
      await withTimeout(
        this.state.transport.send('Fetch.enable', { patterns: [] }, undefined, {
          timeoutMs: FETCH_COMMAND_TIMEOUT_MS,
        }),
        FETCH_COMMAND_TIMEOUT_MS,
        'Fetch.enable',
      ).catch(() => undefined);
      await delay(FETCH_CLOSE_SETTLE_DELAY_MS).catch(() => undefined);
      await this.drainAnswers();
      this.disabled = true;
      await disableFetchSafely(this.state, FETCH_COMMAND_TIMEOUT_MS);
    }
    this.disposeListener?.();
    this.disposeListener = undefined;
  }

  async abandon(timeoutMs: number): Promise<void> {
    this.enabled = false;
    this.disabled = true;
    this.disposeListener?.();
    this.disposeListener = undefined;
    await disableFetchSafely(this.state, timeoutMs);
  }

  private async answer(entry: PendingPausedRequest, timeoutMs: number): Promise<void> {
    if (this.disabled) return;
    try {
      await withTimeout(
        this.state.transport.send(
          entry.blocked ? 'Fetch.failRequest' : 'Fetch.continueRequest',
          entry.blocked
            ? { requestId: entry.requestId, errorReason: 'BlockedByClient' }
            : { requestId: entry.requestId },
          entry.sessionId,
          { timeoutMs },
        ),
        timeoutMs,
        'the answer to a paused request',
      );
      this.unanswered.delete(entry.requestId);
    } catch {
      // Request may already have been cancelled or the target closed.
    }
  }

  private async drainAnswers(): Promise<void> {
    const deadline = Date.now() + FETCH_DRAIN_BUDGET_MS;
    let index = 0;
    for (
      let remaining = FETCH_DRAIN_BUDGET_MS;
      index < this.answers.length && remaining > 0;
      remaining = deadline - Date.now()
    ) {
      const batch = this.answers.slice(index);
      index = this.answers.length;
      await withTimeout(Promise.all(batch), remaining, 'the answers to paused requests').catch(
        () => undefined,
      );
    }
    await Promise.all(
      [...this.unanswered.values()].map((entry) => this.answer(entry, FETCH_STAGGLER_TIMEOUT_MS)),
    );
  }
}

interface PageNavigationWatchResult {
  readonly detected: boolean;
  readonly url?: string;
  readonly committed?: boolean;
  readonly sameDocument?: boolean;
}

interface PageNavigationWatcher {
  settle(): Promise<PageNavigationWatchResult>;
  dispose(): void;
}

function startPageNavigationWatcher(state: BrowserSessionState): PageNavigationWatcher {
  let detected = false;
  let url: string | undefined;
  let committed = false;
  let sameDocument = false;
  const dispose = state.transport.onEvent((event) => {
    const params = isRecord(event.params) ? event.params : {};
    if (isMainFrameNavigatedEvent(state, event)) {
      const frame = isRecord(params.frame) ? params.frame : {};
      detected = true;
      committed = true;
      sameDocument = false;
      const frameUrl = asString(frame.url);
      if (frameUrl) url = sanitizeNetworkDiagnosticUrl(frameUrl);
      return;
    }
    if (event.method === 'Page.navigatedWithinDocument') {
      const frameId = asString(params.frameId);
      const mainFrameId = state.cdpHelper.getMainFrameId();
      if (mainFrameId && frameId && frameId !== mainFrameId) return;
      detected = true;
      if (!committed) sameDocument = true;
      const navUrl = asString(params.url);
      if (navUrl) url = sanitizeNetworkDiagnosticUrl(navUrl);
    }
  });
  return {
    async settle(): Promise<PageNavigationWatchResult> {
      return {
        detected,
        ...(url ? { url } : {}),
        ...(committed ? { committed } : {}),
        ...(sameDocument ? { sameDocument } : {}),
      };
    },
    dispose,
  };
}

function mergeObservedRequests(
  state: BrowserSessionState,
  checkpoint: number | undefined,
  gateSeen: readonly PageScriptObservedRequest[],
): PageScriptObservedRequest[] {
  const merged: PageScriptObservedRequest[] =
    checkpoint === undefined
      ? []
      : state.cdpHelper
          .getNetworkDiagnostics({ afterSequence: checkpoint, limit: 200 })
          .entries.map((entry) => ({
            method: entry.method.toUpperCase(),
            url: entry.url,
            ...(entry.status === undefined ? {} : { status: entry.status }),
          }));
  for (const observed of gateSeen) {
    const index = merged.findIndex(
      (existing) =>
        existing.method === observed.method &&
        existing.url === observed.url &&
        existing.blocked !== true,
    );
    if (index >= 0 && observed.blocked) {
      merged[index] = { ...merged[index]!, blocked: true };
    } else if (index < 0) {
      merged.push(observed);
    }
  }
  return merged;
}

function summarizePageScriptEffects(input: {
  readonly origin: string;
  readonly durationMs: number;
  readonly mutations: number;
  readonly submits: number;
  readonly requests: readonly PageScriptObservedRequest[];
  readonly navigation: PageNavigationWatchResult;
}): PageScriptEffects {
  const nonGetRequests = input.requests.filter(
    (req) =>
      req.blocked !== true &&
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      req.method !== 'OPTIONS',
  ).length;
  const blockedRequests = input.requests.filter((req) => req.blocked === true).length;
  const navigation: PageScriptNavigationEffect | undefined = input.navigation.detected
    ? {
        detected: true,
        ...(input.navigation.url ? { url: input.navigation.url } : {}),
        ...(input.navigation.committed ? { committed: true } : {}),
        ...(input.navigation.sameDocument ? { sameDocument: true } : {}),
      }
    : undefined;
  const crossDocumentNavigation = navigation !== undefined && input.navigation.sameDocument !== true;
  return {
    origin: input.origin,
    durationMs: input.durationMs,
    mutations: input.mutations,
    submits: input.submits,
    requests: input.requests.slice(0, PAGE_SCRIPT_MAX_REQUESTS),
    requestCount: input.requests.length,
    nonGetRequests,
    blockedRequests,
    ...(navigation ? { navigation } : {}),
    writeLike: nonGetRequests > 0 || input.submits > 0 || crossDocumentNavigation,
  };
}

/** Coordinates one RequestGate + network diagnostic checkpoint + navigation watch. */
export class PageScriptRun {
  private readonly startedAt = Date.now();

  private constructor(
    private readonly state: BrowserSessionState,
    private readonly checkpoint: number | undefined,
    private readonly gate: RequestGate,
    private readonly watch: PageNavigationWatcher,
  ) {}

  static async start(state: BrowserSessionState, pageUrl: string): Promise<PageScriptRun> {
    const actionSignal = state.commandSignal;
    await ensureFetchDisabledWhenIdle(state);
    const networkReady = await state.cdpHelper
      .ensureNetworkDiagnosticsReady(state.commandSignal)
      .catch((error) => {
        if (isBrowserOperationInterruption(error)) throw error;
        return false;
      });
    const checkpoint = networkReady
      ? state.cdpHelper.getNetworkDiagnostics({ limit: 1 }).lastSequence
      : undefined;
    return new PageScriptRun(
      state,
      checkpoint,
      new RequestGate(state, registrableSite(pageUrl), actionSignal),
      startPageNavigationWatcher(state),
    );
  }

  intercept(): Promise<void> {
    return this.gate.open();
  }

  get released(): boolean {
    return this.gate.navigated;
  }

  async pause(): Promise<void> {
    await delay(FETCH_POST_EVAL_SETTLE_MS).catch(() => undefined);
    await this.gate.close();
  }

  async finish(
    origin: string,
    counts: { readonly mutations: number; readonly submits: number },
  ): Promise<PageScriptEffects> {
    await delay(FETCH_POST_EVAL_SETTLE_MS).catch(() => undefined);
    await this.gate.close();
    return this.effects(origin, counts);
  }

  async abandon(
    origin: string,
    counts: { readonly mutations: number; readonly submits: number },
    timeoutMs: number,
  ): Promise<PageScriptEffects> {
    await this.gate.abandon(timeoutMs);
    return this.effects(origin, counts);
  }

  private async effects(
    origin: string,
    counts: { readonly mutations: number; readonly submits: number },
  ): Promise<PageScriptEffects> {
    const navigation = await this.watch.settle();
    this.watch.dispose();
    return summarizePageScriptEffects({
      origin,
      durationMs: Date.now() - this.startedAt,
      mutations: counts.mutations,
      submits: counts.submits,
      requests: mergeObservedRequests(this.state, this.checkpoint, this.gate.seen),
      navigation,
    });
  }
}

interface ActiveScriptWindow {
  readonly opened: Promise<{ readonly window: PageScriptRun; readonly url: string; readonly origin: string }>;
  window?: PageScriptRun;
  readonly ended: Promise<void>;
  readonly end: () => void;
  mutations: number;
  submits: number;
}

/**
 * Refcounted PageScriptRun windows for `BrowserScriptController` (`run_script`).
 * Concurrent `page.evaluate` calls share one RequestGate window and aggregate
 * their side-effect summaries and write-like flags.
 */
export class PageScriptWindows {
  private current: ActiveScriptWindow | undefined;
  private users = 0;
  private closing: Promise<void> = Promise.resolve();
  private readonly origins = new Set<string>();
  private readonly requests: PageScriptObservedRequest[] = [];
  private readonly totals = {
    durationMs: 0,
    mutations: 0,
    submits: 0,
    requestCount: 0,
    nonGetRequests: 0,
    blockedRequests: 0,
    writeLike: false,
  };
  private navigation: PageScriptNavigationEffect | undefined;
  calls = 0;

  constructor(
    private readonly state: BrowserSessionState,
    private readonly readUrl: () => Promise<string>,
    private readonly recordWrite: (url: string) => void,
  ) {}

  async enter(): Promise<string> {
    for (;;) {
      const prevClosing = this.closing;
      await prevClosing;
      if (prevClosing !== this.closing) continue;
      const active = this.current;
      if (!active?.window?.released) break;
      await active.ended;
    }
    this.users += 1;
    if (!this.current) {
      let end = () => {};
      const ended = new Promise<void>((resolve) => {
        end = resolve;
      });
      const active: ActiveScriptWindow = {
        opened: this.readUrl().then((url) => this.open(url, formatPageOrigin(url))),
        ended,
        end,
        mutations: 0,
        submits: 0,
      };
      active.opened.then(
        (opened) => {
          active.window = opened.window;
        },
        () => undefined,
      );
      this.current = active;
    }
    try {
      return (await this.current.opened).origin;
    } catch (error) {
      await this.leave({ mutations: 0, submits: 0 });
      throw error;
    }
  }

  async leave(counts: { readonly mutations: number; readonly submits: number }): Promise<void> {
    const active = this.current;
    if (!active) return;
    active.mutations += counts.mutations;
    active.submits += counts.submits;
    this.users -= 1;
    if (this.users > 0) return;
    this.current = undefined;
    const closing = this.close(active).finally(active.end);
    this.closing = closing;
    await closing;
  }

  async finish(): Promise<PageScriptAggregateSummary | undefined> {
    const active = this.users > 0 ? this.current : undefined;
    if (active) {
      this.current = undefined;
      this.users = 0;
      try {
        const opened = await withTimeout(
          active.opened,
          PAGE_SCRIPT_ABANDON_TIMEOUT_MS,
          'the page JavaScript window',
        ).catch(() => undefined);
        if (opened) {
          this.add(
            opened,
            await opened.window.abandon(opened.origin, active, PAGE_SCRIPT_ABANDON_TIMEOUT_MS),
          );
        } else {
          await disableFetchSafely(this.state, PAGE_SCRIPT_ABANDON_TIMEOUT_MS);
        }
      } finally {
        active.end();
      }
    }
    if (this.origins.size === 0 && this.calls === 0) return undefined;
    return {
      origins: [...this.origins],
      ...this.totals,
      requests: this.requests,
      ...(this.navigation ? { navigation: this.navigation } : {}),
      calls: this.calls,
    };
  }

  private async open(
    url: string,
    origin: string,
  ): Promise<{ readonly window: PageScriptRun; readonly url: string; readonly origin: string }> {
    if (!isWebPageUrl(url)) {
      throw unsupportedPageScriptError(origin);
    }
    const run = await PageScriptRun.start(this.state, url);
    try {
      await run.intercept();
    } catch (error) {
      await run.finish(origin, { mutations: 0, submits: 0 });
      throw error;
    }
    return { window: run, url, origin };
  }

  private async close(active: ActiveScriptWindow): Promise<void> {
    let opened: { readonly window: PageScriptRun; readonly url: string; readonly origin: string };
    try {
      opened = await active.opened;
    } catch {
      return;
    }
    this.add(
      opened,
      await opened.window.finish(opened.origin, {
        mutations: active.mutations,
        submits: active.submits,
      }),
    );
  }

  private add(
    opened: { readonly url: string; readonly origin: string },
    effects: PageScriptEffects,
  ): void {
    if (effects.writeLike) this.recordWrite(opened.url);
    this.origins.add(opened.origin);
    this.totals.durationMs += effects.durationMs;
    this.totals.mutations += effects.mutations;
    this.totals.submits += effects.submits;
    this.totals.requestCount += effects.requestCount;
    this.totals.nonGetRequests += effects.nonGetRequests;
    this.totals.blockedRequests += effects.blockedRequests;
    this.totals.writeLike ||= effects.writeLike;
    this.requests.push(
      ...effects.requests.slice(0, Math.max(0, PAGE_SCRIPT_MAX_REQUESTS - this.requests.length)),
    );
    this.navigation ??= effects.navigation;
  }
}

export interface ProgramEvaluateHost {
  readonly state: BrowserSessionState;
  readPageUrl(): Promise<string>;
  recordPageScriptWrite(url: string): void;
  invalidate(): void;
  invalidateObservation(): void;
}

export interface ProgramEvaluateRequest {
  readonly source: string;
  readonly arg?: unknown;
  readonly target?: { readonly chain: readonly Record<string, unknown>[] };
  readonly all?: boolean;
  readonly poll?: boolean;
  readonly timeoutMs?: number;
  /** Optional page-side locator helper JS expression for chained element evaluation. */
  readonly locatorHelperJs?: string;
}

export interface ProgramEvaluateResult {
  readonly success: true;
  readonly url: string;
  readonly value: {
    readonly value: unknown;
    readonly undefined?: true;
    readonly effects: PageScriptEffects;
  };
  readonly pageScript: PageScriptEffects & {
    readonly source: string;
    readonly sourceTruncated?: true;
    readonly calls?: number;
  };
}

function buildProgramEvaluateFunction(source: string, locatorHelperJs: string): string {
  return `function (request) {
  const make = () => (
${source}
);
  return (async function (request) {
  if (location.origin === 'null') return { unsupportedPage: 'null' };
  if (location.origin !== request.origin) return request.scoped ? { otherFrame: location.origin } : { moved: location.origin };
  const locatorHelper = ${locatorHelperJs};
  const done = ${PAGE_SCRIPT_OBSERVER_JS};
  const stringify = JSON.stringify;
  try {
    let subject;
    if (request.chain) {
      if (request.all) {
        subject = locatorHelper.call(this, { kind: 'elements', chain: request.chain });
      } else {
        const picked = locatorHelper.call(this, { kind: 'pick', chain: request.chain });
        if (!picked.element) return done({ locator: picked.error === 'ambiguous' ? { error: 'ambiguous', count: picked.count, candidates: picked.candidates } : { error: 'not_found' } });
        subject = picked.element;
      }
    }
    const fn = make();
    const call = () => request.chain ? fn(subject, request.arg) : (typeof fn === 'function' ? fn(request.arg) : fn);
    const expired = {};
    let timer;
    const value = await Promise.race([
      Promise.resolve().then(call),
      new Promise((resolve) => { timer = setTimeout(() => resolve(expired), request.timeoutMs); }),
    ]);
    clearTimeout(timer);
    if (value === expired) return done({ timedOut: true });
    const json = value === undefined ? undefined : stringify(value);
    if (json === undefined) return done({ undefined: true });
    if (json.length > request.maxChars) return done({ tooLarge: json.length });
    return done({ json });
  } catch (error) {
    return done({ thrown: String((error && (error.stack || error.message)) || error).slice(0, ${PAGE_SCRIPT_MAX_ERROR_CHARS}) });
  }
  }).call(this, request);
}`;
}

const DEFAULT_LOCATOR_HELPER_JS = `function (req) {
  const root = this && this.querySelectorAll ? this : document;
  const steps = Array.isArray(req.chain) ? req.chain : [];
  let list = [root];
  for (const step of steps) {
    if (step.by === 'css') {
      const next = [];
      for (const el of list) {
        const found = el.querySelectorAll ? Array.from(el.querySelectorAll(step.selector)) : [];
        for (const f of found) if (!next.includes(f)) next.push(f);
      }
      list = next;
    } else if (step.by === 'nth') {
      const idx = step.index < 0 ? list.length + step.index : step.index;
      list = idx >= 0 && idx < list.length ? [list[idx]] : [];
    }
  }
  if (req.kind === 'elements') return list;
  if (list.length === 0) return { error: 'not_found' };
  if (list.length > 1) return { error: 'ambiguous', count: list.length, candidates: [] };
  return { element: list[0] };
}`;

async function resolveEvaluateRefTarget(
  state: BrowserSessionState,
  target: ProgramEvaluateRequest['target'],
): Promise<{
  readonly objectId?: string;
  readonly sessionId?: string;
  readonly chain?: readonly Record<string, unknown>[];
}> {
  const chain = target?.chain;
  if (!chain || chain.length === 0) return {};
  const [first, ...rest] = chain;
  if (first?.by !== 'ref' || typeof first.ref !== 'string') {
    return { chain };
  }
  const resolved = resolveBrowserSnapshotElement(state, first.ref);
  if (!resolved) {
    throw new Error(describeUnresolvedBrowserRef(state, first.ref));
  }
  const commandSessionId = resolved.element.commandSessionId;
  const nodeResult = (await state.transport
    .send(
      'DOM.resolveNode',
      { backendNodeId: resolved.element.backendNodeId },
      commandSessionId,
      commandOptions(state),
    )
    .catch(() => ({ object: undefined }))) as { object?: { objectId?: string } };
  const objectId = nodeResult.object?.objectId;
  if (!objectId) {
    throw new BrowserProgramOpError(
      'STALE_ELEMENT_REF',
      'The element of this ref was replaced or removed.',
      {
        recovery: 'Call page.observe() again and use the new ref, or use a role or text locator.',
      },
    );
  }
  return {
    objectId,
    ...(commandSessionId ? { sessionId: commandSessionId } : {}),
    ...(rest.length > 0 ? { chain: rest } : {}),
  };
}

async function stopPageExecutionBestEffort(state: BrowserSessionState): Promise<boolean> {
  await state.transport
    .send('Runtime.terminateExecution', {}, undefined, { timeoutMs: 2_000 })
    .catch(() => undefined);
  try {
    await state.transport.send(
      'Runtime.evaluate',
      { expression: '0', returnByValue: true },
      undefined,
      { timeoutMs: 2_000 },
    );
    return true;
  } catch {
    return false;
  }
}

async function evaluateOnceInPage(
  state: BrowserSessionState,
  request: ProgramEvaluateRequest,
  origin: string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const signal = state.commandSignal;
  const target = await resolveEvaluateRefTarget(state, request.target);
  const payload = {
    origin,
    timeoutMs,
    maxChars: PAGE_SCRIPT_MAX_RESULT_BYTES,
    ...(target.chain ? { chain: target.chain } : {}),
    ...(target.objectId ? { scoped: true } : {}),
    ...(request.all === true ? { all: true } : {}),
    ...(request.arg === undefined ? {} : { arg: request.arg }),
  };
  const fnSource = buildProgramEvaluateFunction(
    request.source,
    request.locatorHelperJs ?? DEFAULT_LOCATOR_HELPER_JS,
  );
  const cdpOpts = {
    ...(signal ? { signal } : {}),
    timeoutMs: timeoutMs + PAGE_SCRIPT_TIMEOUT_SLACK_MS,
  };
  let response: {
    result?: { value?: unknown };
    exceptionDetails?: unknown;
  };
  try {
    response = (target.objectId
      ? await state.transport.send(
          'Runtime.callFunctionOn',
          {
            objectId: target.objectId,
            functionDeclaration: fnSource,
            arguments: [{ value: payload }],
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
          },
          target.sessionId,
          cdpOpts,
        )
      : await state.transport.send(
          'Runtime.evaluate',
          {
            expression: `(${fnSource}).call(null, ${JSON.stringify(payload)})`,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
          },
          undefined,
          cdpOpts,
        )) as { result?: { value?: unknown }; exceptionDetails?: unknown };
  } catch (error) {
    if (!isBrowserOperationInterruption(error) || signal?.aborted) throw error;
    if (!(await stopPageExecutionBestEffort(state))) {
      throw error;
    }
    return { timedOut: true };
  } finally {
    if (target.objectId) {
      await state.transport
        .send('Runtime.releaseObject', { objectId: target.objectId }, target.sessionId, {
          timeoutMs: 2_000,
        })
        .catch(() => undefined);
    }
  }
  if (response.exceptionDetails) {
    throw new BrowserProgramOpError(
      'PAGE_SCRIPT_FAILED',
      describeCdpException(response.exceptionDetails, 'The page script failed'),
      {
        recovery: 'Fix the function; it runs in the page, where only page globals exist.',
      },
    );
  }
  return isRecord(response.result?.value) ? response.result.value : {};
}

function decodeEvaluateResponse(
  raw: Record<string, unknown>,
  origin: string,
  timeoutMs: number,
): { readonly value: unknown } {
  if (typeof raw.unsupportedPage === 'string') {
    throw unsupportedPageScriptError(raw.unsupportedPage);
  }
  if (typeof raw.otherFrame === 'string') {
    throw new BrowserProgramOpError(
      'PAGE_SCRIPT_UNSUPPORTED_PAGE',
      `The element of this ref is in a frame on ${raw.otherFrame}; page JavaScript runs only in documents of the page's origin, ${origin}.`,
      {
        retryable: false,
        recovery:
          'Read the element with locator methods instead: textContent(), innerHTML(), getAttribute().',
      },
    );
  }
  if (typeof raw.moved === 'string') {
    throw new BrowserProgramOpError(
      'PAGE_LOADING',
      `The page moved from ${origin} to ${raw.moved} as the page script started; it did not run.`,
      {
        recovery:
          'Wait with page.waitForLoadState("load"), check the page, then run the page script again.',
      },
    );
  }
  if (isRecord(raw.locator)) {
    if (raw.locator.error === 'ambiguous') {
      const count = typeof raw.locator.count === 'number' ? raw.locator.count : 2;
      throw new BrowserProgramOpError(
        'LOCATOR_AMBIGUOUS',
        `Locator matched ${count} elements; an action needs exactly one.`,
        {
          recovery: 'Narrow the locator with .first(), .last(), .nth(i), or .filter({ hasText }).',
          details: {
            count,
            candidates: Array.isArray(raw.locator.candidates) ? raw.locator.candidates : [],
          },
        },
      );
    }
    throw new BrowserProgramOpError('LOCATOR_NOT_FOUND', 'Locator matched no elements.', {
      recovery: 'Check the selector or call page.observe() to inspect the current page.',
    });
  }
  if (raw.timedOut === true) {
    throw new BrowserProgramOpError(
      'PAGE_SCRIPT_TIMEOUT',
      `The page script did not finish within ${timeoutMs} ms.`,
      {
        recovery:
          'Do less per call. An async function may still continue in the page; read the page before relying on it.',
      },
    );
  }
  if (typeof raw.thrown === 'string') {
    throw new BrowserProgramOpError('PAGE_SCRIPT_FAILED', raw.thrown.split('\n')[0] ?? '', {
      recovery: 'Fix the function; it runs in the page, where only page globals exist.',
      details: { stack: raw.thrown },
    });
  }
  const json = typeof raw.json === 'string' ? raw.json : undefined;
  const bytes =
    typeof raw.tooLarge === 'number'
      ? raw.tooLarge
      : json === undefined
        ? 0
        : Buffer.byteLength(json, 'utf8');
  if (bytes > PAGE_SCRIPT_MAX_RESULT_BYTES) {
    throw new BrowserProgramOpError(
      'PAGE_SCRIPT_RESULT_TOO_LARGE',
      `The page script returned ${bytes} bytes of JSON; the limit is ${PAGE_SCRIPT_MAX_RESULT_BYTES}.`,
      {
        recovery: 'Return only what the program needs (filter or summarize in the function).',
      },
    );
  }
  if (raw.undefined === true || json === undefined) {
    return { value: undefined };
  }
  return { value: JSON.parse(json) as unknown };
}

/** Run guarded page JavaScript for Browser Programs (`page.evaluate`, `$eval`, `$$eval`, `waitForFunction`). */
export async function runProgramEvaluate(
  host: ProgramEvaluateHost,
  request: ProgramEvaluateRequest,
): Promise<ProgramEvaluateResult> {
  const { state } = host;
  const pollTimeoutMs = request.timeoutMs ?? PAGE_SCRIPT_DEFAULT_POLL_TIMEOUT_MS;
  const deadline = Date.now() + (request.poll ? pollTimeoutMs : 0);
  assertPageScriptExpression(request.source);

  const pageUrl = await host.readPageUrl();
  const origin = formatPageOrigin(pageUrl);
  if (!isWebPageUrl(pageUrl)) {
    throw unsupportedPageScriptError(origin);
  }

  const run = await PageScriptRun.start(state, pageUrl);
  let totalMutations = 0;
  let totalSubmits = 0;
  let calls = 0;
  let decoded: { readonly value: unknown } | undefined;
  let caught: unknown;

  try {
    for (;;) {
      await run.intercept();
      const budget = request.poll
        ? deadline - Date.now()
        : (request.timeoutMs ?? PAGE_SCRIPT_DEFAULT_CALL_TIMEOUT_MS);
      const callTimeoutMs = Math.max(1, Math.min(PAGE_SCRIPT_DEFAULT_CALL_TIMEOUT_MS, budget));
      calls += 1;
      const raw = await evaluateOnceInPage(state, request, origin, callTimeoutMs);
      totalMutations += typeof raw.mutations === 'number' ? raw.mutations : 0;
      totalSubmits += typeof raw.submits === 'number' ? raw.submits : 0;
      const next = decodeEvaluateResponse(raw, origin, callTimeoutMs);
      if (!request.poll || next.value) {
        decoded = next;
        break;
      }
      if (Date.now() + PAGE_SCRIPT_POLL_INTERVAL_MS >= deadline) {
        throw new BrowserProgramOpError(
          'TIMEOUT',
          `Waiting for the page function to return a truthy value timed out after ${pollTimeoutMs} ms.`,
          {
            recovery: 'Read the page to see what it shows now, or wait longer with { timeout }.',
          },
        );
      }
      await run.pause();
      await delay(PAGE_SCRIPT_POLL_INTERVAL_MS, state.commandSignal);
    }
  } catch (error) {
    caught = error;
  }

  const effects = await run.finish(origin, {
    mutations: totalMutations,
    submits: totalSubmits,
  });
  if (effects.writeLike) {
    host.recordPageScriptWrite(pageUrl);
  }
  if (effects.navigation) {
    host.invalidate();
  } else if (effects.mutations > 0) {
    host.invalidateObservation();
  }

  const pageScript = {
    ...effects,
    source: request.source.slice(0, PAGE_SCRIPT_MAX_SOURCE_PREVIEW_CHARS),
    ...(request.source.length > PAGE_SCRIPT_MAX_SOURCE_PREVIEW_CHARS
      ? { sourceTruncated: true as const }
      : {}),
    ...(calls > 1 ? { calls } : {}),
  };

  if (caught !== undefined) {
    if (caught instanceof BrowserProgramOpError) {
      throw new BrowserProgramOpError(
        caught.code,
        caught.message.replace(/^[A-Z0-9_]+: /u, ''),
        {
          ...(caught.recovery ? { recovery: caught.recovery } : {}),
          retryable: caught.retryable,
          details: {
            ...caught.details,
            pageScript,
          },
        },
      );
    }
    throw caught;
  }

  return {
    success: true,
    url: pageUrl,
    value: {
      value: decoded?.value ?? null,
      ...(decoded?.value === undefined ? { undefined: true as const } : {}),
      effects,
    },
    pageScript,
  };
}
