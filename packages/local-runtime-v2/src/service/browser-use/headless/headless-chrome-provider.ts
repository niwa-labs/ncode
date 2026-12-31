import type {
  BrowserLifecycleEvent,
  LocalBrowserAdapter,
  LocalBrowserAdapterAction,
  LocalBrowserToolAction,
  LocalRuntimeToolContext,
} from '@mavis/agent-tools/desktop';
import { createHash } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';

import {
  BROWSER_READ_ACTIONS,
  BrowserCore,
  CARRYOVER_NOTICE,
  IsolatedClipboardProvider,
  SELF_CLOSED_POPUP_NOTICE,
  SUBAGENT_TAB_NOT_RETAINABLE_MESSAGE,
  TAB_ERROR_DETAILS,
  TabControl,
  formatTabFailureMessage,
  formatTabFailureResult,
  isRecord,
  parseTabId,
  stalePopupClosedResult,
  tabErrorResult,
  tabNotControlledError,
  withTimeout,
  type BrowserCoreSession,
  type BrowserEvaluateOptions,
  type BrowserAttachedFrame,
  type BrowserTransport,
  type BrowserTransportCommandOptions,
  type BrowserTransportEvent,
  type BrowserTransportEventListener,
  type ClipboardProvider,
} from '@mavis/browser-core';
import {
  HeadlessChromeBrowser,
  isChromeProfileLocked,
  resolveHeadlessDownloadDirectory,
  type HeadlessChromeLaunchOptions,
  type HeadlessChromePage,
  type TakeRelatedPageOptions,
} from './headless-chrome-transport.js';

const HEADLESS_ACTIONS = [
  'inspect',
  'query',
  'navigate',
  'open_tab',
  'list_tabs',
  'select_tab',
  'close_tab',
  'mark_tab',
  'back',
  'forward',
  'reload',
  'click',
  'click_and_wait_for_navigation',
  'double_click',
  'triple_click',
  'drag',
  'fill',
  'type',
  'press_key',
  'check',
  'uncheck',
  'select_option',
  'upload_files',
  'paste',
  'scroll',
  'hover',
  'wait',
  'wait_for',
  'get_dom',
  'screenshot',
  'verify_text',
  'inspect_editable_targets',
  'run_script',
  'get_js_dialog',
  'handle_js_dialog',
] as const satisfies readonly LocalBrowserToolAction[];

const MAX_PRESERVED_TABS_PER_SESSION = 8;
const MAX_LIVE_BROWSER_SESSIONS = 4;
const TAB_LIVENESS_TIMEOUT_MS = 1_000;
const DIALOG_DISMISS_TIMEOUT_MS = 1_000;
const DEFAULT_IDLE_CLOSE_MS = 30 * 60_000;

export type HeadlessProfileKind = 'persistent' | 'isolated';

interface SessionTabSet {
  readonly tabs: Map<number, BrowserCoreSession>;
  lastControlledTabId: number | null;
}

interface SessionTabTarget {
  readonly tabId: number;
  readonly session: BrowserCoreSession;
  readonly leaseReturnedTo?: number;
}

interface SessionProfileBinding {
  kind: HeadlessProfileKind;
  initialized: boolean;
}

interface IdleCloseTimer {
  readonly browser: Promise<HeadlessChromeBrowser>;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface HeadlessChromeBrowserProviderOptions extends HeadlessChromeLaunchOptions {
  /** Creates one isolated clipboard for each logical TUI session. */
  readonly clipboardProviderFactory?: (sessionId: string) => ClipboardProvider;
  /** Enable live form-state reads (beta.browserReadV2). */
  readonly browserReadV2?: boolean;
  /** Override idle close timer (defaults to 30 minutes). */
  readonly idleCloseMs?: number;
  /** Optional launch seam for deterministic unit testing. */
  readonly launchBrowser?: (
    options: HeadlessChromeLaunchOptions,
    signal?: AbortSignal,
  ) => Promise<HeadlessChromeBrowser>;
  /** Optional profile lock probe seam for deterministic unit testing. */
  readonly isProfileLocked?: (userDataDir: string) => Promise<boolean>;
}

/**
 * Native headless provider backed by the provider-neutral Browser Core and
 * shared TabControl state machine.
 */
export class HeadlessChromeBrowserProvider implements LocalBrowserAdapter {
  private readonly blankTabCreations = new Map<string, Promise<SessionTabTarget>>();
  private readonly tabSets = new Map<string, SessionTabSet>();
  private readonly control = new TabControl();
  private nextTabId = 1;
  private readonly ephemeralSessions = new Set<string>();
  private readonly core: BrowserCore<LocalBrowserToolAction>;
  private readonly browsers = new Map<string, Promise<HeadlessChromeBrowser>>();
  private readonly sessionInitializationControllers = new Map<string, AbortController>();
  private readonly browserExitDisposers = new Map<string, () => void>();
  private readonly clipboardProviders = new Map<string, ClipboardProvider>();
  private readonly sessionClosingPromises = new Map<string, Promise<void>>();
  private readonly sessionActivity = new Map<string, number>();
  private readonly activeExecutions = new Map<string, number>();
  private readonly idleCloseTimers = new Map<string, IdleCloseTimer>();
  private readonly sessionProfiles = new Map<string, SessionProfileBinding>();
  private readonly sessionDisposals = new Map<string, Promise<void>>();
  private activitySequence = 0;
  private persistentProfileOwner: string | undefined;
  private closed = false;
  private disposePromise: Promise<void> | undefined;

  constructor(private readonly options: HeadlessChromeBrowserProviderOptions) {
    this.core = new BrowserCore({
      provider: 'native-headless-chrome',
      version: 1,
      actions: HEADLESS_ACTIONS,
    });
  }

  getCapabilities() {
    return {
      ...this.core.getCapabilities(),
      interactiveTakeover: false,
      programOps: true,
    } as const;
  }

  disposeSession(
    sessionId: string,
    options: { readonly keepDownloads?: boolean } = {},
  ): Promise<void> {
    const existing = this.sessionDisposals.get(sessionId);
    if (existing) return existing;
    this.control.dropSession(sessionId);
    const disposal = (async () => {
      await this.closeSession(sessionId);
      await disposeHeadlessSessionStorage(this.options, sessionId, options);
      this.sessionProfiles.delete(sessionId);
      this.releasePersistentProfile(sessionId);
      this.ephemeralSessions.delete(sessionId);
    })();
    this.sessionDisposals.set(sessionId, disposal);
    void disposal.then(
      () => this.sessionDisposals.delete(sessionId),
      () => undefined,
    );
    return disposal;
  }

  notifyLifecycle(event: BrowserLifecycleEvent): void {
    const sessionId = event.sessionId.trim();
    if (!sessionId || this.closed || event.type !== 'turn_end') return;
    if (
      event.ephemeral === true ||
      this.control.isEphemeral(sessionId) ||
      this.ephemeralSessions.has(sessionId)
    ) {
      void this.disposeSession(sessionId, { keepDownloads: true }).catch(() => undefined);
      return;
    }
    if (this.control.peekSession(sessionId)) {
      void this.finalizeTurn(sessionId, event.turnId).catch(() => undefined);
    }
  }

  async execute(
    ctx: LocalRuntimeToolContext,
    action: LocalBrowserAdapterAction,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (action === 'program_op') {
      return this.executeProgramOp(ctx, input, signal);
    }
    this.core.assertAction(action);
    this.core.assertNotAborted(signal);
    const sessionId = this.core.assertContext(ctx);
    if (this.closed) throw new Error('Headless browser provider is closed');
    const actionInput = normalizeHeadlessActionInput(action, input);
    this.markSessionActive(sessionId);
    let session: BrowserCoreSession | undefined;
    try {
      await this.beginAgentCall(sessionId, ctx, signal);
      switch (action) {
        case 'open_tab':
          return await this.openTab(sessionId, actionInput, signal);
        case 'list_tabs':
          return await this.listTabs(sessionId, signal);
        case 'select_tab':
          return await this.selectTab(sessionId, actionInput, signal);
        case 'close_tab':
          return await this.closeTab(sessionId, actionInput);
        case 'mark_tab':
          return this.markTab(sessionId, actionInput);
        default:
          break;
      }
      const isRead = BROWSER_READ_ACTIONS[action] === true;
      const target = await this.resolveTargetTab(sessionId, isRead, signal);
      session = target.session;
      if (!isRead && target.leaseReturnedTo !== undefined) {
        return stalePopupClosedResult(action, target.leaseReturnedTo);
      }
      const result = await this.executePageAction(sessionId, target, action, actionInput, signal);
      let leaseReturnedTo = target.leaseReturnedTo;
      const set = this.tabSets.get(sessionId);
      if (
        !isRead &&
        set &&
        this.control.controlledTabId(sessionId) === target.tabId &&
        this.control.tab(target.tabId)?.openerTabId !== undefined &&
        !(await isBrowserSessionAlive(target.session, signal))
      ) {
        leaseReturnedTo = await this.closeTabs(set, [target.tabId]);
      }
      if (leaseReturnedTo === undefined || !isRecord(result)) return result;
      return {
        ...result,
        leaseReturnedTo,
        controlledTabId: this.control.controlledTabId(sessionId),
        notice: SELF_CLOSED_POPUP_NOTICE,
      };
    } catch (error) {
      if (session?.requiresRecreation) await this.closeSession(sessionId);
      throw error;
    } finally {
      this.markSessionIdle(sessionId);
      await this.evictIdleSessions(sessionId);
    }
  }

  protected async executeProgramOp(
    ctx: LocalRuntimeToolContext,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.core.assertNotAborted(signal);
    const sessionId = this.core.assertContext(ctx);
    if (this.closed) throw new Error('Headless browser provider is closed');
    const opName = typeof input.op === 'string' ? input.op : '';
    this.markSessionActive(sessionId);
    let session: BrowserCoreSession | undefined;
    try {
      await this.beginAgentCall(sessionId, ctx, signal);
      switch (opName) {
        case 'tabs': {
          const listed = await this.listTabs(sessionId, signal);
          let currentTabId = listed.controlledTabId;
          const set = this.tabSet(sessionId);
          if (currentTabId === null && input.current !== false) {
            if (set.tabs.size === 0) {
              const created = await this.createBlankTab(sessionId, set, signal);
              this.grantLease(sessionId, set, created.tabId);
              currentTabId = created.tabId;
            } else {
              currentTabId = resolveFallbackReadTabId(set);
            }
          }
          const refreshed =
            listed.tabs.length === set.tabs.size ? listed : await this.listTabs(sessionId, signal);
          return {
            ok: true,
            value: {
              currentTabId,
              panelVisible: false,
              visibleTabId: null,
              tabs: refreshed.tabs.map((tab) => ({
                ...tab,
                current: tab.tabId === currentTabId,
                visible: false,
                asleep: false,
                takenOverLastTurn: false,
              })),
            },
          };
        }
        case 'newPage': {
          const opened = await this.openTab(sessionId, { url: input.url }, signal);
          return {
            ok: true,
            tabId: opened.tabId,
            value: { tabId: opened.tabId, url: opened.url, title: opened.title },
          };
        }
        case 'selectTab': {
          const selected = await this.selectTab(sessionId, { tabId: input.tabId }, signal);
          if (!selected.success) {
            return {
              ok: false,
              error: {
                code: selected.code ?? 'TAB_NOT_FOUND',
                message: selected.error ?? 'Tab not found.',
              },
            };
          }
          return { ok: true, tabId: selected.tabId, value: selected };
        }
        case 'closeTab': {
          const closed = await this.closeTab(sessionId, { tabId: input.tabId });
          if (!closed.success) {
            return {
              ok: false,
              error: {
                code: closed.code ?? 'TAB_NOT_FOUND',
                message: closed.error ?? 'Tab not found.',
              },
            };
          }
          return { ok: true, value: closed };
        }
        case 'keep': {
          const retention = input.deliverable === true ? 'deliverable' : 'carryover';
          const marked = this.markTab(sessionId, { tabId: input.tabId, retention });
          if (!marked.success) {
            return {
              ok: false,
              error: {
                code: marked.code ?? 'TAB_NOT_FOUND',
                message: marked.error ?? 'Tab not found.',
              },
            };
          }
          return {
            ok: true,
            tabId: marked.tabId,
            value: { tabId: marked.tabId, retention },
          };
        }
        case 'show':
          return {
            ok: true,
            value: {
              shown: false,
              panelVisible: false,
              notice: 'Headless Chrome has no visible panel.',
            },
          };
        default:
          break;
      }

      const set = this.tabSet(sessionId);
      const requestedTabId = parseTabId(input);
      let target: SessionTabTarget;
      if (requestedTabId !== null) {
        const found = set.tabs.get(requestedTabId);
        if (!found) {
          return {
            ok: false,
            error: {
              code: 'TAB_NOT_FOUND',
              message: `Tab ${requestedTabId} is not open in this session.`,
            },
          };
        }
        target = { tabId: requestedTabId, session: found };
      } else {
        const isRead =
          opName === 'read' ||
          opName === 'readAll' ||
          opName === 'rows' ||
          opName === 'url' ||
          opName === 'title' ||
          opName === 'observe' ||
          opName === 'screenshot' ||
          opName === 'waitFor' ||
          opName === 'waitForResponse' ||
          opName === 'networkCheckpoint';
        target = await this.resolveTargetTab(sessionId, isRead, signal);
      }
      session = target.session;

      const isClickOp = opName === 'click' || opName === 'dblclick' || opName === 'mouseClick';
      if (isClickOp) {
        const clicked = await this.runWithRelatedPage(
          sessionId,
          target,
          false,
          (opSignal) => target.session.executeOp(input, opSignal),
          signal,
        );
        return clicked;
      }

      const reply = await target.session.executeOp(input, signal);
      if (
        set.tabs.has(target.tabId) &&
        this.control.controlledTabId(sessionId) === target.tabId &&
        this.control.tab(target.tabId)?.openerTabId !== undefined &&
        !(await isBrowserSessionAlive(target.session, signal))
      ) {
        await this.closeTabs(set, [target.tabId]);
      }
      return {
        ...reply,
        tabId: target.tabId,
      };
    } catch (error) {
      if (session?.requiresRecreation) await this.closeSession(sessionId);
      const message = error instanceof Error ? error.message : String(error);
      const code =
        /^([A-Z][A-Z0-9_]+):/u.exec(message)?.[1] ??
        (isRecord(error) && typeof error.code === 'string' ? error.code : 'BROWSER_OP_FAILED');
      return {
        ok: false,
        error: { code, message },
      };
    } finally {
      this.markSessionIdle(sessionId);
      await this.evictIdleSessions(sessionId);
    }
  }

  private async beginAgentCall(
    sessionId: string,
    ctx: LocalRuntimeToolContext,
    signal?: AbortSignal,
  ): Promise<void> {
    const ephemeral = ctx.browserEphemeral === true;
    if (ephemeral) this.ephemeralSessions.add(sessionId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = this.control.beginAgentCall(
        sessionId,
        ctx.turnId,
        ephemeral ? { ephemeral: true } : {},
      );
      if (!outcome.unfinishedTurnId) break;
      await this.finalizeTurn(sessionId, outcome.unfinishedTurnId);
    }
    const disposal = this.sessionDisposals.get(sessionId);
    if (disposal) await disposal;
    const closing = this.sessionClosingPromises.get(sessionId);
    if (closing) await closing;
    throwIfAborted(signal);
    if (this.closed) throw new Error('Headless browser provider is closed');
  }

  private async finalizeTurn(sessionId: string, turnId: string | undefined): Promise<void> {
    const set = this.tabSets.get(sessionId);
    const outcome = this.control.finalizeTurn(sessionId, turnId, {
      visibleTabId: null,
      isMiniApp: () => false,
      sessionTabIds: set ? [...set.tabs.keys()] : [],
    });
    if (set && outcome.close.length > 0) {
      await this.closeTabs(set, outcome.close, 'agent');
    }
  }

  private async executePageAction(
    sessionId: string,
    target: SessionTabTarget,
    action: LocalBrowserToolAction,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const { session } = target;
    const expectsRelatedPage =
      action === 'click_and_wait_for_navigation' && isBlankTargetRef(session, input);
    const coreAction = expectsRelatedPage ? 'click' : action;
    if (
      action !== 'click' &&
      action !== 'double_click' &&
      action !== 'triple_click' &&
      !expectsRelatedPage
    ) {
      return session.execute(coreAction, input, signal);
    }
    return this.runWithRelatedPage(
      sessionId,
      target,
      expectsRelatedPage,
      (opSignal) => session.execute(coreAction, input, opSignal),
      signal,
    );
  }

  private async runWithRelatedPage(
    sessionId: string,
    target: SessionTabTarget,
    requireRelatedPage: boolean,
    runClick: (signal?: AbortSignal) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const browser = await this.getBrowser(sessionId, signal);
    const openerTargetId = target.session.transport.sessionId;
    const checkpoint = browser.relatedPageCheckpoint();
    const dialogWatch = browser.watchRelatedPageDialog(openerTargetId, checkpoint);
    const clickAbort = new AbortController();
    const clickPromise = runClick(
      signal ? AbortSignal.any([signal, clickAbort.signal]) : clickAbort.signal,
    );
    let raceResult: { result?: unknown; dialogTargetId?: string };
    try {
      raceResult = await Promise.race([
        clickPromise.then((result) => ({ result })),
        dialogWatch.opened.then((dialogTargetId) => ({ dialogTargetId })),
      ]);
    } finally {
      dialogWatch.dispose();
    }
    if (raceResult.dialogTargetId === undefined) {
      return this.adoptRelatedPage(sessionId, target, raceResult.result, requireRelatedPage, {
        openedAfter: checkpoint,
        ...(signal ? { signal } : {}),
      });
    }
    clickAbort.abort(new Error('RELATED_PAGE_DIALOG_OPENED'));
    await clickPromise.catch(() => undefined);
    return this.adoptRelatedPage(
      sessionId,
      target,
      {
        success: true,
        effect: { dispatched: true, verified: false, verificationRequired: true },
      },
      true,
      {
        openedAfter: checkpoint,
        targetId: raceResult.dialogTargetId,
        ...(signal ? { signal } : {}),
      },
    );
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.closed = true;
    for (const { timer } of this.idleCloseTimers.values()) {
      clearTimeout(timer);
    }
    this.idleCloseTimers.clear();
    this.disposePromise = this.disposeOwnedResources();
    return this.disposePromise;
  }

  private async disposeOwnedResources(): Promise<void> {
    const sessionIds = [
      ...new Set([
        ...this.blankTabCreations.keys(),
        ...this.tabSets.keys(),
        ...this.browsers.keys(),
        ...this.sessionInitializationControllers.keys(),
        ...this.sessionClosingPromises.keys(),
      ]),
    ];
    const failures: unknown[] = [];
    const sessionCleanupResults = await Promise.allSettled(
      sessionIds.map((sessionId) => this.closeSession(sessionId)),
    );
    for (const result of sessionCleanupResults) {
      if (result.status === 'rejected') failures.push(result.reason);
    }
    const browserCleanupResults = await Promise.allSettled(
      [...this.browsers.values()].map(async (pending) => {
        const browser = await pending.catch(() => undefined);
        if (!browser) return;
        await browser.close();
      }),
    );
    for (const result of browserCleanupResults) {
      if (result.status === 'rejected') failures.push(result.reason);
    }
    const disposalResults = await Promise.allSettled(this.sessionDisposals.values());
    for (const result of disposalResults) {
      if (result.status === 'rejected') failures.push(result.reason);
    }
    this.sessionDisposals.clear();
    this.sessionProfiles.clear();
    this.persistentProfileOwner = undefined;
    this.blankTabCreations.clear();
    this.tabSets.clear();
    this.browsers.clear();
    this.sessionInitializationControllers.clear();
    this.browserExitDisposers.clear();
    this.clipboardProviders.clear();
    this.sessionActivity.clear();
    this.activeExecutions.clear();
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Headless Browser provider cleanup failed');
    }
  }

  close(): Promise<void> {
    return this.dispose();
  }

  protected tabSet(sessionId: string): SessionTabSet {
    let set = this.tabSets.get(sessionId);
    if (!set) {
      set = { tabs: new Map(), lastControlledTabId: null };
      this.tabSets.set(sessionId, set);
    }
    return set;
  }

  protected addTab(
    sessionId: string,
    set: SessionTabSet,
    session: BrowserCoreSession,
    openerTabId?: number,
  ): number {
    const tabId = this.nextTabId;
    this.nextTabId += 1;
    set.tabs.set(tabId, session);
    this.control.registerTab(
      sessionId,
      tabId,
      'agent',
      openerTabId === undefined ? {} : { openerTabId },
    );
    return tabId;
  }

  protected grantLease(
    sessionId: string,
    set: SessionTabSet,
    tabId: number,
    options: { readonly bumpRevision?: boolean } = {},
  ): void {
    this.control.grantLease(sessionId, tabId, options);
    set.lastControlledTabId = tabId;
  }

  protected async closeTabs(
    set: SessionTabSet,
    tabIds: readonly number[],
    closedBy?: 'agent' | 'user',
  ): Promise<number | undefined> {
    let leaseReturnedTo: number | undefined;
    const sessionsToClose: BrowserCoreSession[] = [];
    for (const tabId of tabIds) {
      const session = set.tabs.get(tabId);
      set.tabs.delete(tabId);
      if (set.lastControlledTabId === tabId) set.lastControlledTabId = null;
      const outcome = this.control.forgetTab(tabId, {
        ...(closedBy ? { closedBy } : {}),
        isAlive: (openerId) => set.tabs.has(openerId),
      });
      if (outcome.leaseReturnedTo !== undefined) {
        leaseReturnedTo = outcome.leaseReturnedTo;
        set.lastControlledTabId = leaseReturnedTo;
      }
      if (session) sessionsToClose.push(session);
    }
    await Promise.all(
      sessionsToClose.map(async (session) => {
        session.dispose();
        await session.transport.close().catch(() => undefined);
      }),
    );
    return leaseReturnedTo;
  }

  private async resolveTargetTab(
    sessionId: string,
    isRead: boolean,
    signal?: AbortSignal,
  ): Promise<SessionTabTarget> {
    const set = this.tabSet(sessionId);
    const controlledTabId = this.control.controlledTabId(sessionId);
    if (controlledTabId !== null) {
      const session = set.tabs.get(controlledTabId);
      if (session && (await isBrowserSessionAlive(session, signal))) {
        return { tabId: controlledTabId, session };
      }
      if (session) {
        const returnedTo = await this.closeTabs(set, [controlledTabId]);
        const opener = returnedTo === undefined ? undefined : set.tabs.get(returnedTo);
        if (opener && returnedTo !== undefined) {
          return { tabId: returnedTo, session: opener, leaseReturnedTo: returnedTo };
        }
      } else {
        this.control.releaseLease(sessionId);
      }
    }
    if (set.tabs.size === 0) {
      const created = await this.createBlankTab(sessionId, set, signal);
      this.grantLease(sessionId, set, created.tabId);
      return created;
    }
    if (isRead) {
      const readTabId = resolveFallbackReadTabId(set);
      const readSession = readTabId === null ? undefined : set.tabs.get(readTabId);
      if (readTabId !== null && readSession) {
        return { tabId: readTabId, session: readSession };
      }
    }
    throw tabNotControlledError();
  }

  protected async openTab(
    sessionId: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const url = typeof input.url === 'string' ? input.url.trim() : '';
    if (!/^https?:\/\//iu.test(url)) {
      throw new Error('Only http(s) URLs are supported for open_tab');
    }
    const set = this.tabSet(sessionId);
    if (set.tabs.size > MAX_PRESERVED_TABS_PER_SESSION) {
      throw new Error(
        formatTabFailureMessage({
          code: 'TAB_LIMIT_REACHED',
          reason: `Headless Browser keeps at most ${MAX_PRESERVED_TABS_PER_SESSION + 1} tabs per session.`,
          next: TAB_ERROR_DETAILS.TAB_LIMIT_REACHED.next,
        }),
      );
    }
    const browser = await this.getBrowser(sessionId, signal);
    const page = await browser.createPage('about:blank', signal);
    let nextSession: BrowserCoreSession | undefined;
    try {
      throwIfAborted(signal);
      const transport = this.createTransport(page, browser.downloadDirectory);
      nextSession = this.createCoreSession(sessionId, transport);
      const profile = this.sessionProfiles.get(sessionId);
      if (profile) profile.initialized = true;
      const navigationResult = await nextSession.execute('navigate', { ...input, url }, signal);
      throwIfAborted(signal);
      if (!isRecord(navigationResult) || navigationResult.success !== true) {
        throw new Error('NAVIGATION_FAILED: Browser Core did not confirm the new tab navigation');
      }
      const previousTabId = this.control.controlledTabId(sessionId);
      const tabId = this.addTab(sessionId, set, nextSession);
      this.grantLease(sessionId, set, tabId);
      return {
        ...navigationResult,
        tabId,
        previousTabId,
        controlledTabId: tabId,
        owner: 'agent',
        retention: 'temporary',
        openedInNewTab: true,
        preservedTabs: set.tabs.size - 1,
      };
    } catch (error) {
      nextSession?.dispose();
      await page.close().catch(() => undefined);
      throw error;
    }
  }

  protected describeTab(
    sessionId: string,
    tabId: number,
    info: { readonly url: string; readonly title: string },
  ) {
    const owner = this.control.ownerOf(tabId);
    return {
      tabId,
      surfaceKind: 'web' as const,
      url: info.url,
      title: info.title,
      owner,
      ...(owner === 'agent'
        ? { retention: this.control.tab(tabId)?.retention ?? 'temporary' }
        : {}),
      ...(this.control.controlledTabId(sessionId) === tabId ? { controlled: true as const } : {}),
    };
  }

  protected async listTabs(sessionId: string, signal?: AbortSignal) {
    const set = this.tabSets.get(sessionId);
    const probed = set
      ? await Promise.all(
          [...set.tabs].map(async ([tabId, session]) => ({
            tabId,
            info: await readTabInfo(session, signal),
          })),
        )
      : [];
    const deadTabIds = probed.flatMap(({ tabId, info }) => (info ? [] : [tabId]));
    if (set && deadTabIds.length > 0) {
      await this.closeTabs(set, deadTabIds);
    }
    return {
      success: true as const,
      tabs: probed.flatMap(({ tabId, info }) =>
        info ? [this.describeTab(sessionId, tabId, info)] : [],
      ),
      controlledTabId: this.control.controlledTabId(sessionId),
    };
  }

  protected async selectTab(
    sessionId: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const set = this.tabSets.get(sessionId);
    const tabId = parseTabId(input);
    const session = tabId === null ? undefined : set?.tabs.get(tabId);
    if (tabId === null || !set || !session) {
      return tabErrorResult('TAB_NOT_FOUND', tabId);
    }
    const info = await readTabInfo(session, signal);
    if (!info) {
      await this.closeTabs(set, [tabId]);
      return tabErrorResult('TAB_NOT_FOUND', tabId);
    }
    const previousTabId = this.control.controlledTabId(sessionId);
    this.grantLease(sessionId, set, tabId, { bumpRevision: true });
    const described = this.describeTab(sessionId, tabId, info);
    return {
      success: true as const,
      ...described,
      controlled: true as const,
      previousTabId,
      controlledTabId: tabId,
      ...(described.owner === 'user'
        ? {
            notice:
              "This is the user's tab: navigate replaces its page. Use open_tab for other URLs unless the user asked to change this page.",
          }
        : {}),
    };
  }

  protected async closeTab(sessionId: string, input: Record<string, unknown>) {
    const set = this.tabSets.get(sessionId);
    const tabId = parseTabId(input);
    if (tabId === null || !set?.tabs.has(tabId)) {
      return tabErrorResult('TAB_NOT_FOUND', tabId);
    }
    const releasedControl = this.control.controlledTabId(sessionId) === tabId;
    await this.closeTabs(set, [tabId], 'agent');
    return {
      success: true as const,
      closedTabIds: [tabId],
      releasedControl,
      controlledTabId: this.control.controlledTabId(sessionId),
      ...(releasedControl
        ? {
            notice:
              'The controlled tab is closed. Call select_tab or open_tab before the next page-changing action.',
          }
        : {}),
    };
  }

  protected markTab(sessionId: string, input: Record<string, unknown>) {
    if (this.control.isEphemeral(sessionId)) {
      throw new Error(SUBAGENT_TAB_NOT_RETAINABLE_MESSAGE);
    }
    const tabId = parseTabId(input);
    if (tabId === null || !this.tabSets.get(sessionId)?.tabs.has(tabId)) {
      return tabErrorResult('TAB_NOT_FOUND', tabId);
    }
    const retention = input.retention;
    if (retention !== 'carryover' && retention !== 'deliverable') {
      throw new Error('retention must be "carryover" or "deliverable"');
    }
    if (this.control.ownerOf(tabId) === 'user') {
      return {
        success: true as const,
        tabId,
        owner: 'user' as const,
        notice: "This is the user's tab; it never closes at turn end. No mark is needed.",
      };
    }
    if (retention === 'deliverable') {
      this.control.promoteToUser(tabId);
      return {
        success: true as const,
        tabId,
        owner: 'user' as const,
        retention: 'deliverable' as const,
      };
    }
    this.control.setRetention(tabId, 'carryover');
    return {
      success: true as const,
      tabId,
      owner: 'agent' as const,
      retention: 'carryover' as const,
      notice: CARRYOVER_NOTICE,
    };
  }

  protected async adoptRelatedPage(
    sessionId: string,
    current: SessionTabTarget,
    actionResult: unknown,
    requireRelatedPage: boolean,
    options: TakeRelatedPageOptions,
  ): Promise<unknown> {
    const { signal } = options;
    const browser = await this.getBrowser(sessionId, signal);
    const page = await browser.takeRelatedPage(current.session.transport.sessionId, options);
    if (!page) {
      if (!requireRelatedPage) return actionResult;
      return {
        ...(isRecord(actionResult) ? actionResult : {}),
        success: false,
        code: 'ACTION_TIMEOUT',
        error: 'The click did not open the expected related Browser page.',
        recovery: 'Inspect the current page before deciding whether to retry.',
      };
    }
    const set = this.tabSet(sessionId);
    if (set.tabs.size > MAX_PRESERVED_TABS_PER_SESSION) {
      await page.close().catch(() => undefined);
      return {
        ...(isRecord(actionResult) ? actionResult : {}),
        ...formatTabFailureResult({
          code: 'TAB_LIMIT_REACHED',
          reason: `Headless Browser keeps at most ${MAX_PRESERVED_TABS_PER_SESSION + 1} tabs per session; the related popup was closed.`,
          next: TAB_ERROR_DETAILS.TAB_LIMIT_REACHED.next,
        }),
      };
    }
    let nextSession: BrowserCoreSession | undefined;
    try {
      const ready = await page.waitForReady(undefined, signal);
      throwIfAborted(signal);
      nextSession = this.createCoreSession(
        sessionId,
        this.createTransport(page, browser.downloadDirectory),
      );
      const jsDialog = nextSession.jsDialog;
      const tabId = this.addTab(sessionId, set, nextSession, current.tabId);
      this.grantLease(sessionId, set, tabId);
      const title = jsDialog
        ? ''
        : await nextSession.transport
            .evaluate<string>('document.title', {
              returnByValue: true,
              timeoutMs: TAB_LIVENESS_TIMEOUT_MS,
              ...(signal ? { signal } : {}),
            })
            .catch(() => '');
      return {
        ...(isRecord(actionResult) ? actionResult : {}),
        tabId,
        openedInNewTab: true,
        preservedTabs: set.tabs.size - 1,
        openedTab: {
          tabId,
          url: ready.url,
          title: typeof title === 'string' ? title : '',
        },
        previousTabId: current.tabId,
        controlledTabId: tabId,
        notice:
          'The page opened a new tab; it is now the controlled tab. Inspect it before acting.',
        ...(jsDialog ? { jsDialog } : {}),
      };
    } catch (error) {
      nextSession?.dispose();
      await page.close().catch(() => undefined);
      throw error;
    }
  }

  protected createBlankTab(
    sessionId: string,
    set: SessionTabSet,
    signal?: AbortSignal,
  ): Promise<SessionTabTarget> {
    const existing = this.blankTabCreations.get(sessionId);
    if (existing) return existing;
    const initializationController = new AbortController();
    this.sessionInitializationControllers.set(sessionId, initializationController);
    const initializationSignal = signal
      ? AbortSignal.any([signal, initializationController.signal])
      : initializationController.signal;
    let browser: HeadlessChromeBrowser | undefined;
    let page: HeadlessChromePage | undefined;
    const pending = (async (): Promise<SessionTabTarget> => {
      try {
        throwIfAborted(initializationSignal);
        browser = await this.getBrowser(sessionId, initializationSignal);
        throwIfAborted(initializationSignal);
        page = await browser.createPage('about:blank', initializationSignal);
        throwIfAborted(initializationSignal);
        const profile = this.sessionProfiles.get(sessionId);
        if (!profile) {
          throw new Error('Browser profile was released during session initialization');
        }
        const transport = this.createTransport(page, browser.downloadDirectory);
        const coreSession = this.createCoreSession(sessionId, transport);
        profile.initialized = true;
        return {
          tabId: this.addTab(sessionId, set, coreSession),
          session: coreSession,
        };
      } catch (error) {
        await page?.close().catch(() => undefined);
        if (browser) {
          this.browserExitDisposers.get(sessionId)?.();
          this.browserExitDisposers.delete(sessionId);
          const closedCleanly = await browser.close().then(
            () => true,
            () => false,
          );
          this.browsers.delete(sessionId);
          if (closedCleanly && !this.sessionProfiles.get(sessionId)?.initialized) {
            this.sessionProfiles.delete(sessionId);
            this.releasePersistentProfile(sessionId);
          }
        }
        throw error;
      } finally {
        if (this.sessionInitializationControllers.get(sessionId) === initializationController) {
          this.sessionInitializationControllers.delete(sessionId);
        }
      }
    })();
    this.blankTabCreations.set(sessionId, pending);
    void pending.then(
      () => {
        if (this.blankTabCreations.get(sessionId) === pending) {
          this.blankTabCreations.delete(sessionId);
        }
      },
      () => {
        if (this.blankTabCreations.get(sessionId) === pending) {
          this.blankTabCreations.delete(sessionId);
        }
        this.clipboardProviders.delete(sessionId);
      },
    );
    return pending;
  }

  private createTransport(page: HeadlessChromePage, downloadDirectory: string): BrowserTransport {
    return new CoreTransport(page, downloadDirectory);
  }

  private createCoreSession(sessionId: string, transport: BrowserTransport): BrowserCoreSession {
    return this.core.createSession(transport, {
      clipboardProvider: this.getClipboardProvider(sessionId),
      commandTimeoutMs: this.options.commandTimeoutMs,
      ...(this.options.browserReadV2 ? { readLiveFormState: () => true } : {}),
    });
  }

  private getClipboardProvider(sessionId: string): ClipboardProvider {
    const existing = this.clipboardProviders.get(sessionId);
    if (existing) return existing;
    const created =
      this.options.clipboardProviderFactory?.(sessionId) ?? new IsolatedClipboardProvider();
    this.clipboardProviders.set(sessionId, created);
    return created;
  }

  protected async getBrowser(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<HeadlessChromeBrowser> {
    if (this.sessionDisposals.has(sessionId)) {
      throw new Error('Headless browser session is being disposed');
    }
    const closing = this.sessionClosingPromises.get(sessionId);
    if (closing) {
      await closing;
      throwIfAborted(signal);
      if (this.closed) throw new Error('Headless browser provider is closed');
    }
    const existing = this.browsers.get(sessionId);
    if (existing) return existing;
    const promise = this.launchBrowser(sessionId, signal).then((browser) => {
      const disposer = browser.onUnexpectedExit(() => {
        this.evictCrashedBrowser(sessionId, promise, browser);
      });
      this.browserExitDisposers.set(sessionId, disposer);
      return browser;
    });
    this.browsers.set(sessionId, promise);
    void promise.catch(() => {
      if (this.browsers.get(sessionId) === promise) this.browsers.delete(sessionId);
    });
    return promise;
  }

  private async launchBrowser(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<HeadlessChromeBrowser> {
    const existing = this.sessionProfiles.get(sessionId);
    const binding: SessionProfileBinding = existing ?? {
      kind:
        this.persistentProfileOwner === undefined && !this.ephemeralSessions.has(sessionId)
          ? 'persistent'
          : 'isolated',
      initialized: false,
    };
    if (!existing) {
      this.sessionProfiles.set(sessionId, binding);
      if (binding.kind === 'persistent') this.persistentProfileOwner = sessionId;
    }
    const checkLocked = this.options.isProfileLocked ?? isChromeProfileLocked;
    try {
      if (
        binding.kind === 'persistent' &&
        (await checkLocked(resolvePersistentProfileDir(this.options)))
      ) {
        if (existing) {
          throw new Error(
            "This session's browser profile is in use by another Chrome process; close that process and retry. The session will not switch profiles.",
          );
        }
        this.releasePersistentProfile(sessionId);
        binding.kind = 'isolated';
      }
      const launchOptions = resolveHeadlessSessionLaunchOptions(
        this.options,
        sessionId,
        binding.kind,
      );
      return await (this.options.launchBrowser
        ? this.options.launchBrowser(launchOptions, signal)
        : HeadlessChromeBrowser.launch(launchOptions, signal));
    } catch (error) {
      if (!existing) {
        this.sessionProfiles.delete(sessionId);
        this.releasePersistentProfile(sessionId);
      }
      throw error;
    }
  }

  private releasePersistentProfile(sessionId: string): void {
    if (this.persistentProfileOwner === sessionId) {
      this.persistentProfileOwner = undefined;
    }
  }

  private evictCrashedBrowser(
    sessionId: string,
    browserPromise: Promise<HeadlessChromeBrowser>,
    browser: HeadlessChromeBrowser,
  ): void {
    if (this.browsers.get(sessionId) !== browserPromise) return;
    this.browsers.delete(sessionId);
    this.clearIdleCloseTimer(sessionId);
    this.browserExitDisposers.get(sessionId)?.();
    this.browserExitDisposers.delete(sessionId);

    const pending = this.blankTabCreations.get(sessionId);
    this.blankTabCreations.delete(sessionId);
    const set = this.tabSets.get(sessionId);
    const sessions = [...(set?.tabs.values() ?? [])];
    for (const tabId of set?.tabs.keys() ?? []) {
      this.control.forgetTab(tabId, { closedBy: 'agent' });
    }
    this.tabSets.delete(sessionId);
    this.clipboardProviders.delete(sessionId);
    this.sessionActivity.delete(sessionId);

    const cleanup = (async () => {
      const current = await pending?.catch(() => undefined);
      const coreSessions = uniqueSessions(current?.session, sessions);
      for (const coreSession of coreSessions) {
        coreSession.dispose();
      }
      await browser.close();
    })();
    this.trackSessionCleanup(sessionId, cleanup);
  }

  private closeSession(sessionId: string): Promise<void> {
    const existingCleanup = this.sessionClosingPromises.get(sessionId);
    if (existingCleanup) return existingCleanup;

    const browserPending = this.browsers.get(sessionId);
    const initializationController = this.sessionInitializationControllers.get(sessionId);
    const pending = this.blankTabCreations.get(sessionId);
    const set = this.tabSets.get(sessionId);
    const clipboardProvider = this.clipboardProviders.get(sessionId);
    const exitDisposer = this.browserExitDisposers.get(sessionId);
    this.sessionActivity.delete(sessionId);
    this.clearIdleCloseTimer(sessionId);

    initializationController?.abort();
    if (this.sessionInitializationControllers.get(sessionId) === initializationController) {
      this.sessionInitializationControllers.delete(sessionId);
    }
    if (this.blankTabCreations.get(sessionId) === pending) {
      this.blankTabCreations.delete(sessionId);
    }
    if (this.tabSets.get(sessionId) === set) {
      this.tabSets.delete(sessionId);
    }
    for (const tabId of set?.tabs.keys() ?? []) {
      this.control.forgetTab(tabId, { closedBy: 'agent' });
    }
    if (this.clipboardProviders.get(sessionId) === clipboardProvider) {
      this.clipboardProviders.delete(sessionId);
    }
    if (this.browserExitDisposers.get(sessionId) === exitDisposer) {
      exitDisposer?.();
      this.browserExitDisposers.delete(sessionId);
    }
    if (this.browsers.get(sessionId) === browserPending) {
      this.browsers.delete(sessionId);
    }

    const cleanup = (async (): Promise<void> => {
      const blankTab = await pending?.catch(() => undefined);
      const coreSessions = uniqueSessions(blankTab?.session, [...(set?.tabs.values() ?? [])]);
      await Promise.all(coreSessions.map((coreSession) => dismissJsDialogBestEffort(coreSession)));
      for (const coreSession of coreSessions) {
        coreSession.dispose();
      }
      await Promise.all(
        coreSessions.map((coreSession) => coreSession.transport.close().catch(() => undefined)),
      );
      const browser = await browserPending?.catch(() => undefined);
      if (browser) await browser.close();
    })();
    return this.trackSessionCleanup(sessionId, cleanup);
  }

  protected markSessionActive(sessionId: string): void {
    this.activitySequence += 1;
    this.sessionActivity.set(sessionId, this.activitySequence);
    this.activeExecutions.set(sessionId, (this.activeExecutions.get(sessionId) ?? 0) + 1);
    this.clearIdleCloseTimer(sessionId);
  }

  private clearIdleCloseTimer(sessionId: string): void {
    const existingTimer = this.idleCloseTimers.get(sessionId);
    if (existingTimer) {
      clearTimeout(existingTimer.timer);
      this.idleCloseTimers.delete(sessionId);
    }
  }

  protected markSessionIdle(sessionId: string): void {
    const remaining = (this.activeExecutions.get(sessionId) ?? 1) - 1;
    if (remaining > 0) {
      this.activeExecutions.set(sessionId, remaining);
      return;
    }
    this.activeExecutions.delete(sessionId);
    this.scheduleIdleClose(sessionId);
  }

  private scheduleIdleClose(sessionId: string): void {
    const browser = this.browsers.get(sessionId);
    if (this.closed || !browser) return;
    const entry: IdleCloseTimer = {
      browser,
      timer: setTimeout(() => {
        void this.closeIdleSession(sessionId, entry).catch(() => undefined);
      }, this.options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS),
    };
    entry.timer.unref?.();
    this.idleCloseTimers.set(sessionId, entry);
  }

  private async closeIdleSession(sessionId: string, entry: IdleCloseTimer): Promise<void> {
    const blankTab = await this.blankTabCreations.get(sessionId)?.catch(() => undefined);
    if (this.idleCloseTimers.get(sessionId) !== entry) return;
    this.idleCloseTimers.delete(sessionId);
    if (this.browsers.get(sessionId) !== entry.browser) return;
    const sessions = uniqueSessions(blankTab?.session, [
      ...(this.tabSets.get(sessionId)?.tabs.values() ?? []),
    ]);
    if (sessions.some((coreSession) => coreSession.jsDialog !== null)) {
      this.scheduleIdleClose(sessionId);
      return;
    }
    await this.closeSession(sessionId);
  }

  protected async evictIdleSessions(protectedSessionId: string): Promise<void> {
    while (this.browsers.size > MAX_LIVE_BROWSER_SESSIONS) {
      const candidate = [...this.browsers.keys()]
        .filter(
          (sessionId) => sessionId !== protectedSessionId && !this.activeExecutions.has(sessionId),
        )
        .sort(
          (left, right) =>
            (this.sessionActivity.get(left) ?? 0) - (this.sessionActivity.get(right) ?? 0),
        )[0];
      if (!candidate) return;
      await this.closeSession(candidate).catch(() => undefined);
    }
  }

  private trackSessionCleanup(sessionId: string, cleanup: Promise<void>): Promise<void> {
    this.sessionClosingPromises.set(sessionId, cleanup);
    void cleanup.then(
      () => {
        if (this.sessionClosingPromises.get(sessionId) === cleanup) {
          this.sessionClosingPromises.delete(sessionId);
        }
      },
      () => undefined,
    );
    return cleanup;
  }
}

function isBlankTargetRef(session: BrowserCoreSession, input: Record<string, unknown>): boolean {
  const ref = typeof input.ref === 'string' ? input.ref : '';
  return ref !== '' && session.resolveOpaqueRef(ref)?.attributes.target?.toLowerCase() === '_blank';
}

function uniqueSessions(
  active: BrowserCoreSession | undefined,
  sessions: readonly BrowserCoreSession[],
): BrowserCoreSession[] {
  return [...new Set([...(active ? [active] : []), ...sessions])];
}

function resolveFallbackReadTabId(set: SessionTabSet): number | null {
  if (set.lastControlledTabId !== null && set.tabs.has(set.lastControlledTabId)) {
    return set.lastControlledTabId;
  }
  return [...set.tabs.keys()].at(-1) ?? null;
}

async function isBrowserSessionAlive(
  session: BrowserCoreSession,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await session.transport.send('Target.getTargetInfo', undefined, undefined, {
      ...(signal ? { signal } : {}),
      timeoutMs: TAB_LIVENESS_TIMEOUT_MS,
    });
    return true;
  } catch (error) {
    if (signal?.aborted) throw error;
    return isRecord(error) && error.code === 'BROWSER_OPERATION_TIMEOUT';
  }
}

async function dismissJsDialogBestEffort(session: BrowserCoreSession): Promise<void> {
  await withTimeout(
    () => session.dismissJsDialog(),
    DIALOG_DISMISS_TIMEOUT_MS,
    'Headless JavaScript dialog dismiss',
  ).catch(() => false);
}

async function readTabInfo(
  session: BrowserCoreSession,
  signal?: AbortSignal,
): Promise<{ readonly url: string; readonly title: string } | undefined> {
  const options = {
    ...(signal ? { signal } : {}),
    timeoutMs: TAB_LIVENESS_TIMEOUT_MS,
  };
  let frameTreeResult: unknown;
  try {
    frameTreeResult = await session.transport.send(
      'Page.getFrameTree',
      undefined,
      undefined,
      options,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    return isRecord(error) && error.code === 'BROWSER_OPERATION_TIMEOUT'
      ? { url: '', title: '' }
      : undefined;
  }
  const frame =
    isRecord(frameTreeResult) &&
    isRecord(frameTreeResult.frameTree) &&
    isRecord(frameTreeResult.frameTree.frame)
      ? frameTreeResult.frameTree.frame
      : {};
  const url =
    typeof frame.url === 'string'
      ? `${frame.url}${typeof frame.urlFragment === 'string' ? frame.urlFragment : ''}`
      : '';
  const title = session.jsDialog
    ? ''
    : await session.transport
        .evaluate<string>('document.title', { returnByValue: true, ...options })
        .catch(() => '');
  return {
    url,
    title: typeof title === 'string' ? title : '',
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('ABORTED: Browser action was cancelled');
}

class CoreTransport implements BrowserTransport {
  readonly sessionId: string;
  readonly downloadDirectory?: string;

  constructor(
    private readonly page: HeadlessChromePage,
    downloadDirectory?: string,
  ) {
    this.sessionId = page.targetId;
    this.downloadDirectory = downloadDirectory;
  }

  start(): Promise<void> {
    return Promise.resolve();
  }

  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    options?: BrowserTransportCommandOptions,
  ): Promise<T> {
    return this.page.transport.send<T>(method, params, sessionId, options);
  }

  evaluate<T = unknown>(expression: string, options?: BrowserEvaluateOptions): Promise<T> {
    return this.page.transport.evaluate<T>(expression, options);
  }

  evaluateInAllFrames<T = unknown>(
    expression: string,
    options?: BrowserEvaluateOptions,
  ): Promise<readonly T[]> {
    return this.page.transport.evaluateInAllFrames
      ? this.page.transport.evaluateInAllFrames<T>(expression, options)
      : this.page.transport.evaluate<T>(expression, options).then((value) => [value]);
  }

  listAttachedFrames(): readonly BrowserAttachedFrame[] {
    return this.page.transport.listAttachedFrames?.() ?? [];
  }

  pendingJavaScriptDialog(): Record<string, unknown> | undefined {
    return this.page.pendingJavaScriptDialog();
  }

  onEvent(listener: BrowserTransportEventListener): () => void {
    return this.page.transport.onEvent(listener);
  }

  waitForEvent(
    method: string,
    timeoutMs = 5_000,
    options?: Pick<BrowserTransportCommandOptions, 'signal'>,
  ): Promise<unknown> {
    return new Promise((resolve) => {
      let done = false;
      const unsubscribe = this.onEvent((event: BrowserTransportEvent) => {
        if (event.method !== method) return;
        finish(event.params);
      });
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      const finish = (value: unknown): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        unsubscribe();
        resolve(value);
      };
      const onAbort = (): void => finish(undefined);
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      if (options?.signal?.aborted) onAbort();
    });
  }

  stopLoading(): Promise<void> {
    return this.page.transport.stopLoading();
  }

  resetConnection(): Promise<void> {
    return this.page.resetConnection();
  }

  close(): Promise<void> {
    return this.page.close();
  }
}

/**
 * Keep profile paths readable while retaining a collision-resistant identity.
 * Session IDs are untrusted input and two IDs may normalize to the same path.
 */
export function safeSessionId(value: string): string {
  const readable = value.replace(/[^a-zA-Z0-9._-]+/gu, '-').slice(0, 64) || 'session';
  const digest = createHash('sha256').update(value).digest('hex').slice(0, 16);
  return `${readable}-${digest}`;
}

/** Resolve the single persistent Chrome profile directory owned by this dataDir. */
export function resolvePersistentProfileDir(options: {
  readonly dataDir: string;
  readonly userDataDir?: string;
}): string {
  return options.userDataDir
    ? join(options.userDataDir, 'persistent')
    : join(options.dataDir, 'browser', 'profile');
}

/** Resolve Chrome paths for one logical session (`isolated` or shared `persistent`). */
export function resolveHeadlessSessionLaunchOptions(
  options: HeadlessChromeBrowserProviderOptions,
  sessionId: string,
  profileKind: HeadlessProfileKind = 'isolated',
): HeadlessChromeLaunchOptions {
  const suffix = safeSessionId(sessionId);
  const userDataDir =
    profileKind === 'persistent'
      ? resolvePersistentProfileDir(options)
      : options.userDataDir
        ? join(options.userDataDir, suffix)
        : undefined;
  return {
    dataDir: join(options.dataDir, 'sessions', suffix),
    ...(options.chromePath ? { chromePath: options.chromePath } : {}),
    chromeForTestingDir:
      options.chromeForTestingDir ?? join(options.dataDir, 'browser', 'chrome-for-testing'),
    ...(userDataDir ? { userDataDir } : {}),
    ...(options.downloadDir ? { downloadDir: join(options.downloadDir, suffix) } : {}),
    ...(options.viewport ? { viewport: options.viewport } : {}),
    ...(options.extraArgs ? { extraArgs: options.extraArgs } : {}),
    ...(options.commandTimeoutMs !== undefined
      ? { commandTimeoutMs: options.commandTimeoutMs }
      : {}),
    ...(options.headless === false ? { headless: false } : {}),
  };
}

/** Remove only the isolated storage roots owned by one logical Headless Browser session. */
export async function disposeHeadlessSessionStorage(
  options: HeadlessChromeBrowserProviderOptions,
  sessionId: string,
  { keepDownloads = false }: { readonly keepDownloads?: boolean } = {},
): Promise<void> {
  const launchOptions = resolveHeadlessSessionLaunchOptions(options, sessionId, 'isolated');
  const downloadDir = resolveHeadlessDownloadDirectory(launchOptions);
  const sessionDirectories = new Set([
    launchOptions.dataDir,
    ...(launchOptions.userDataDir ? [launchOptions.userDataDir] : []),
    downloadDir,
  ]);
  if (keepDownloads) sessionDirectories.delete(downloadDir);
  for (const directory of sessionDirectories) {
    if (keepDownloads && downloadDir.startsWith(`${directory}${sep}`)) {
      await removeDirectoryExcept(directory, downloadDir);
    } else {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

async function removeDirectoryExcept(directory: string, keepPath: string): Promise<void> {
  const entries = await readdir(directory).catch(() => []);
  for (const entry of entries) {
    const fullPath = join(directory, entry);
    if (fullPath === keepPath) continue;
    if (keepPath.startsWith(`${fullPath}${sep}`)) {
      await removeDirectoryExcept(fullPath, keepPath);
    } else {
      await rm(fullPath, { recursive: true, force: true });
    }
  }
}

/**
 * Accept both the compact TUI wait_for schema and the canonical Core wait
 * kinds. The browser tool schema intentionally keeps selector/text/state
 * fields flat, while direct provider and eval callers may still send
 * kind-based input. Normalize at the adapter boundary so Browser Core only
 * evaluates one semantic contract.
 */
export function normalizeHeadlessWaitInput(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const withDefaultTimeout = Object.hasOwn(input, 'timeout')
    ? input
    : { ...input, timeout: 30_000 };
  const kind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : '';
  if (!kind) {
    const timeoutOnly =
      typeof input.timeout === 'number' &&
      Number.isFinite(input.timeout) &&
      input.selector === undefined &&
      input.text === undefined &&
      input.url === undefined &&
      input.load === undefined &&
      input.state === undefined;
    return timeoutOnly ? { ...input, kind: 'timeout' } : withDefaultTimeout;
  }
  switch (kind) {
    case 'timeout':
      return { kind, timeout: withDefaultTimeout.timeout };
    case 'selector':
      return {
        ...withDefaultTimeout,
        kind,
        state:
          typeof input.state === 'string' && input.state.trim().length > 0
            ? input.state
            : 'visible',
      };
    case 'text':
    case 'url':
    case 'load':
    case 'network':
      return { ...withDefaultTimeout, kind, ...(kind === 'load' ? { load: true } : {}) };
    default:
      throw new Error(`Unsupported Browser wait kind: ${kind}`);
  }
}

/** Keep local file/data URL support out of the model-facing TUI provider. */
export function normalizeHeadlessActionInput(
  action: LocalBrowserToolAction,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (action === 'navigate' || action === 'open_tab') {
    const url = typeof input.url === 'string' ? input.url.trim() : '';
    if (!/^https?:\/\//iu.test(url)) {
      throw new Error(`Only http(s) URLs are supported for ${action}`);
    }
    return url === input.url ? input : { ...input, url };
  }
  return action === 'wait' || action === 'wait_for' ? normalizeHeadlessWaitInput(input) : input;
}
