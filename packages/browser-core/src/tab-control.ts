export type BrowserTabOwner = 'agent' | 'user';
export type BrowserTabRetention = 'temporary' | 'carryover' | 'deliverable';
export type BrowserControlMode = 'idle' | 'agent' | 'user';

export interface BrowserControlTakeover {
  readonly tabId: number;
  readonly at: number;
  readonly reason: string;
  readonly turnId?: string;
}

export interface BrowserControlSessionRecord {
  mode: BrowserControlMode;
  revision: number;
  controlledTabId: number | null;
  turnId?: string;
  ephemeral: boolean;
  takeover?: BrowserControlTakeover;
  finalizedTurnIds?: string[];
}

export interface BrowserControlTabRecord {
  sessionId: string;
  owner: BrowserTabOwner;
  retention: BrowserTabRetention;
  openerTabId?: number;
  userTouched?: boolean;
  userViewed?: boolean;
  takenOverAt?: number;
  takenOverTurnId?: string;
}

export interface BrowserControlSessionSnapshot {
  readonly mode: BrowserControlMode;
  readonly revision: number;
  readonly controlledTabId: number | null;
}

export const TAB_ERROR_DETAILS = {
  TAB_NOT_FOUND: {
    reason: 'No open Browser tab in this session has that tabId.',
    next: 'Call list_tabs for the current tabs.',
  },
  TAB_LIMIT_REACHED: {
    reason: 'This session already keeps the maximum number of Browser tabs.',
    next: 'Call list_tabs, close a tab you no longer need with close_tab { tabId }, then retry.',
  },
} as const;

export const PROGRAM_TAB_ERROR_NEXT = {
  TAB_NOT_FOUND:
    'The page is closed (pages a program opened close when the turn ends unless page.keep() kept them). Call browser.tabs() for the open pages, or open one with browser.newPage(url).',
  TAB_LIMIT_REACHED:
    'Call browser.tabs(), close a page you no longer need with page.close(), then retry.',
} as const;

export const BROWSER_USER_TAKEOVER_MESSAGE =
  'BROWSER_USER_TAKEOVER: The user has taken over the browser. Stop browser actions for this turn. In your reply, tell the user in plain words which step you stopped at and what they can do next, then end the turn; do not call ask_user to ask whether to continue (its answer does not return control). Do not retry or reacquire control in this turn; you can continue after the user sends a new message.';

export const TAB_NOT_CONTROLLED_MESSAGE =
  'TAB_NOT_CONTROLLED: No tab is selected for Agent control. Call list_tabs, then select_tab an existing tab or open_tab a new one before this action.';

export const SUBAGENT_TAB_NOT_RETAINABLE_MESSAGE =
  "SUBAGENT_TAB_NOT_RETAINABLE: A sub-Agent's pages close when it ends and cannot be kept";

export const CARRYOVER_NOTICE =
  "Kept for the next turn only: there it is listed as temporary again and closes at that turn's end unless you select_tab it and mark it again.";

export const PROGRAM_CARRYOVER_NOTICE =
  "Kept for the next turn only: there it is temporary again and closes at that turn's end unless you call keep() on it again.";

export const SELF_CLOSED_POPUP_NOTICE =
  'The opened tab closed itself; control returned to the tab that opened it.';

export const BROWSER_READ_ACTIONS: Readonly<Record<string, true>> = {
  inspect: true,
  query: true,
  screenshot: true,
  wait: true,
  wait_for: true,
  get_dom: true,
  verify_text: true,
  inspect_editable_targets: true,
  get_js_dialog: true,
};

export const BROWSER_PROGRAM_READ_OPS: Readonly<Record<string, true>> = {
  read: true,
  readAll: true,
  rows: true,
  waitFor: true,
  waitForResponse: true,
  observe: true,
  url: true,
  title: true,
  screenshot: true,
  networkCheckpoint: true,
};

export const BROWSER_PROGRAM_TAB_OPS: Readonly<Record<string, true>> = {
  newPage: true,
  tabs: true,
  selectTab: true,
  closeTab: true,
  keep: true,
  show: true,
};

export function parseTabId(input: Readonly<Record<string, unknown>>): number | null {
  const value = input.tabId;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

export function formatTabFailureResult(input: {
  readonly code: string;
  readonly reason: string;
  readonly next: string;
}): {
  readonly success: false;
  readonly code: string;
  readonly error: string;
  readonly recovery: string;
} {
  return {
    success: false,
    code: input.code,
    error: input.reason,
    recovery: input.next,
  };
}

export function formatTabFailureMessage(input: {
  readonly code: string;
  readonly reason: string;
  readonly next: string;
}): string {
  return `${input.code}: ${input.reason} ${input.next}`;
}

export function tabErrorResult(
  code: keyof typeof TAB_ERROR_DETAILS,
  tabId: number | null,
): {
  readonly success: false;
  readonly code: keyof typeof TAB_ERROR_DETAILS;
  readonly error: string;
  readonly recovery: string;
  readonly tabId: number | null;
} {
  return {
    ...formatTabFailureResult({ code, ...TAB_ERROR_DETAILS[code] }),
    code,
    tabId,
  };
}

export function programTabErrorResult(
  code: keyof typeof PROGRAM_TAB_ERROR_NEXT,
  tabId: number | null,
): {
  readonly success: false;
  readonly code: keyof typeof PROGRAM_TAB_ERROR_NEXT;
  readonly error: string;
  readonly recovery: string;
  readonly tabId: number | null;
} {
  const reason =
    code === 'TAB_NOT_FOUND'
      ? `No open page in this session has tabId ${tabId ?? 'null'}.`
      : 'This session already keeps the maximum number of Browser pages.';
  return {
    ...formatTabFailureResult({ code, reason, next: PROGRAM_TAB_ERROR_NEXT[code] }),
    code,
    tabId,
  };
}

export function userTakeoverError(): Error & { code: 'BROWSER_USER_TAKEOVER' } {
  return Object.assign(new Error(BROWSER_USER_TAKEOVER_MESSAGE), {
    code: 'BROWSER_USER_TAKEOVER' as const,
  });
}

export function tabNotControlledError(detail?: string): Error & { code: 'TAB_NOT_CONTROLLED' } {
  return Object.assign(
    new Error(detail ? `TAB_NOT_CONTROLLED: ${detail}` : TAB_NOT_CONTROLLED_MESSAGE),
    { code: 'TAB_NOT_CONTROLLED' as const },
  );
}

export function programTabNotControlledError(
  tabId: number | null,
): Error & { code: 'TAB_NOT_CONTROLLED'; recovery: string } {
  const message =
    tabId === null
      ? 'No page is under Agent control, so a program cannot write.'
      : `Page ${tabId} is the user's page and not under Agent control, so a program cannot write it.`;
  const recovery =
    tabId === null
      ? 'Pick a page from browser.tabs() and call page.bringToFront() on it, or open one with browser.newPage(url).'
      : 'Call page.bringToFront() on it first to take control, or open your own page with browser.newPage(url).';
  return Object.assign(new Error(`TAB_NOT_CONTROLLED: ${message}`), {
    code: 'TAB_NOT_CONTROLLED' as const,
    recovery,
  });
}

export function stalePopupClosedResult(action: string, leaseReturnedTo: number) {
  return {
    success: false as const,
    code: 'STALE_SNAPSHOT' as const,
    error: `${action} was not run: the tab you controlled closed itself; control returned to tab ${leaseReturnedTo}. Inspect it before writing.`,
    recovery: `Inspect tab ${leaseReturnedTo} before writing.`,
    leaseReturnedTo,
    controlledTabId: leaseReturnedTo,
    notice: SELF_CLOSED_POPUP_NOTICE,
  };
}

export function parseProgramKeepInput(input: Readonly<Record<string, unknown>>): {
  readonly tabId: number;
  readonly retention: 'carryover' | 'deliverable';
} {
  const tabId = parseTabId(input);
  if (tabId === null) {
    throw Object.assign(new Error('INVALID_OP: keep needs the tabId of a page.'), {
      code: 'INVALID_OP',
      recovery:
        'Call keep() on a page from browser.page(), browser.tabs() or browser.newPage(url).',
    });
  }
  return {
    tabId,
    retention: input.deliverable === true ? 'deliverable' : 'carryover',
  };
}

/**
 * Provider-neutral tab control state machine shared across headless Chrome
 * and interactive in-app Browser providers.
 */
export class TabControl {
  private readonly sessions = new Map<string, BrowserControlSessionRecord>();
  private readonly tabs = new Map<number, BrowserControlTabRecord>();

  constructor(
    private readonly onChange?: (
      sessionId: string,
      snapshot: BrowserControlSessionSnapshot,
    ) => void,
  ) {}

  session(sessionId: string): BrowserControlSessionRecord {
    let record = this.sessions.get(sessionId);
    if (!record) {
      record = {
        mode: 'idle',
        revision: 0,
        controlledTabId: null,
        ephemeral: false,
      };
      this.sessions.set(sessionId, record);
    }
    return record;
  }

  peekSession(sessionId: string): BrowserControlSessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  snapshot(sessionId: string): BrowserControlSessionSnapshot {
    const record = this.sessions.get(sessionId);
    return {
      mode: record?.mode ?? 'idle',
      revision: record?.revision ?? 0,
      controlledTabId: record?.controlledTabId ?? null,
    };
  }

  isEphemeral(sessionId: string): boolean {
    return typeof sessionId === 'string' && this.sessions.get(sessionId)?.ephemeral === true;
  }

  markEphemeral(sessionId: string): void {
    this.session(sessionId).ephemeral = true;
  }

  registerTab(
    sessionId: string,
    tabId: number,
    owner: BrowserTabOwner,
    options: { readonly openerTabId?: number } = {},
  ): BrowserControlTabRecord {
    const record: BrowserControlTabRecord = {
      sessionId,
      owner,
      retention: 'temporary',
      ...(options.openerTabId !== undefined ? { openerTabId: options.openerTabId } : {}),
    };
    this.tabs.set(tabId, record);
    return record;
  }

  tab(tabId: number): BrowserControlTabRecord | undefined {
    return this.tabs.get(tabId);
  }

  ownerOf(tabId: number): BrowserTabOwner {
    return this.tabs.get(tabId)?.owner ?? 'user';
  }

  setRetention(tabId: number, retention: BrowserTabRetention): void {
    const record = this.tabs.get(tabId);
    if (record) record.retention = retention;
  }

  promoteToUser(tabId: number): void {
    const record = this.tabs.get(tabId);
    if (record) {
      record.owner = 'user';
      record.retention = 'temporary';
    }
  }

  noteUserTouched(tabId: number): void {
    const record = this.tabs.get(tabId);
    if (record) record.userTouched = true;
  }

  noteUserViewed(tabId: number): void {
    const record = this.tabs.get(tabId);
    if (record) record.userViewed = true;
  }

  consumeTakenOver(tabId: number): boolean {
    const record = this.tabs.get(tabId);
    if (!record?.takenOverAt) return false;
    delete record.takenOverAt;
    delete record.takenOverTurnId;
    return true;
  }

  forgetTab(
    tabId: number,
    options: {
      readonly closedBy?: 'agent' | 'user';
      readonly isAlive?: (openerTabId: number, sessionId: string) => boolean;
    } = {},
  ): {
    readonly sessionId?: string;
    readonly wasControlled: boolean;
    readonly leaseReturnedTo?: number;
  } {
    const tab = this.tabs.get(tabId);
    this.tabs.delete(tabId);
    for (const [sessionId, session] of this.sessions) {
      if (session.controlledTabId !== tabId) continue;
      const opener = tab?.openerTabId;
      const openerSession =
        opener === undefined ? undefined : (this.tabs.get(opener)?.sessionId ?? tab?.sessionId);
      if (
        options.closedBy === undefined &&
        opener !== undefined &&
        openerSession === sessionId &&
        (options.isAlive?.(opener, sessionId) ?? true)
      ) {
        session.controlledTabId = opener;
        this.emit(sessionId);
        return { sessionId, wasControlled: true, leaseReturnedTo: opener };
      }
      session.controlledTabId = null;
      this.emit(sessionId);
      return { sessionId, wasControlled: true };
    }
    return {
      ...(tab ? { sessionId: tab.sessionId } : {}),
      wasControlled: false,
    };
  }

  beginAgentCall(
    sessionId: string,
    turnId: string | undefined,
    options: { readonly ephemeral?: boolean } = {},
  ): { readonly newTurn: boolean; readonly unfinishedTurnId?: string } {
    const session = this.session(sessionId);
    if (options.ephemeral) session.ephemeral = true;
    if (!turnId || session.turnId === turnId) {
      if (session.mode === 'idle') {
        session.mode = 'agent';
        this.emit(sessionId);
      }
      return { newTurn: false };
    }
    if (session.turnId !== undefined && session.mode === 'agent') {
      return { newTurn: false, unfinishedTurnId: session.turnId };
    }
    session.turnId = turnId;
    session.revision += 1;
    session.mode = 'agent';
    delete session.takeover;
    this.emit(sessionId);
    return { newTurn: true };
  }

  assertNotTakenOver(sessionId: string): void {
    if (this.sessions.get(sessionId)?.mode === 'user') {
      throw userTakeoverError();
    }
  }

  controlledTabId(sessionId: string): number | null {
    return this.sessions.get(sessionId)?.controlledTabId ?? null;
  }

  grantLease(
    sessionId: string,
    tabId: number,
    options: { readonly bumpRevision?: boolean } = {},
  ): void {
    const session = this.session(sessionId);
    if (session.mode === 'idle') session.mode = 'agent';
    if (session.controlledTabId === tabId && !options.bumpRevision) return;
    session.controlledTabId = tabId;
    if (options.bumpRevision) session.revision += 1;
    this.emit(sessionId);
  }

  releaseLease(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.controlledTabId === null) return;
    session.controlledTabId = null;
    this.emit(sessionId);
  }

  shouldBlockUserInput(tabId: number): boolean {
    const sessionId = this.tabs.get(tabId)?.sessionId ?? this.sessionOfControlledTab(tabId);
    if (!sessionId) return false;
    const session = this.sessions.get(sessionId);
    return session?.mode === 'agent' && session.controlledTabId === tabId && !session.ephemeral;
  }

  private sessionOfControlledTab(tabId: number): string | undefined {
    for (const [sessionId, session] of this.sessions) {
      if (session.controlledTabId === tabId) return sessionId;
    }
    return undefined;
  }

  takeover(sessionId: string, tabId: number, reason: string, at: number): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.mode !== 'agent' || session.controlledTabId !== tabId) return false;
    session.mode = 'user';
    session.revision += 1;
    session.takeover = {
      tabId,
      at,
      reason,
      ...(session.turnId ? { turnId: session.turnId } : {}),
    };
    if (reason === 'close') session.controlledTabId = null;
    const tab = this.tabs.get(tabId);
    if (tab) {
      tab.owner = 'user';
      tab.retention = 'temporary';
      tab.takenOverAt = at;
      if (session.turnId) tab.takenOverTurnId = session.turnId;
      else delete tab.takenOverTurnId;
    }
    this.emit(sessionId);
    return true;
  }

  releaseControl(sessionId: string, tabId?: number): number | null {
    const session = this.sessions.get(sessionId);
    const controlled = session?.controlledTabId ?? null;
    if (!session || controlled === null) return null;
    if (tabId !== undefined && tabId !== controlled) {
      throw tabNotControlledError('release_tab names a tab you do not control');
    }
    const tab = this.tabs.get(controlled);
    if (tab?.owner === 'agent' && tab.retention === 'temporary') {
      tab.retention = 'carryover';
    }
    session.controlledTabId = null;
    this.emit(sessionId);
    return controlled;
  }

  finalizeTurn(
    sessionId: string,
    turnId: string | undefined,
    env: {
      readonly visibleTabId: number | null;
      readonly isMiniApp: (tabId: number) => boolean;
      readonly sessionTabIds: readonly number[];
    },
  ): { readonly close: number[]; readonly promoteToUser: number[] } {
    const session = this.sessions.get(sessionId);
    const isAgent = session?.mode === 'agent';
    if (session && turnId) {
      if (session.turnId && session.turnId !== turnId && isAgent) {
        return { close: [], promoteToUser: [] };
      }
      if (session.finalizedTurnIds?.includes(turnId)) {
        if (isAgent) this.releaseTurn(sessionId, session);
        return { close: [], promoteToUser: [] };
      }
      session.finalizedTurnIds = [...(session.finalizedTurnIds ?? []).slice(-7), turnId];
    }
    if (turnId && session?.turnId !== turnId && !isAgent) {
      return { close: [], promoteToUser: [] };
    }
    const close: number[] = [];
    const promoteToUser: number[] = [];
    for (const tabId of env.sessionTabIds) {
      const tab = this.tabs.get(tabId);
      if (!tab || tab.sessionId !== sessionId) continue;
      const touched =
        tab.userTouched === true ||
        tab.takenOverAt !== undefined ||
        (tab.userViewed === true && env.visibleTabId === tabId);
      delete tab.userTouched;
      delete tab.userViewed;
      if (tab.takenOverAt !== undefined && tab.takenOverTurnId !== turnId) {
        delete tab.takenOverAt;
        delete tab.takenOverTurnId;
      }
      if (tab.owner !== 'user' && !env.isMiniApp(tabId) && !session?.ephemeral) {
        if (tab.retention === 'deliverable' || touched) {
          tab.owner = 'user';
          tab.retention = 'temporary';
          promoteToUser.push(tabId);
          continue;
        }
        if (tab.retention === 'carryover') {
          tab.retention = 'temporary';
          continue;
        }
        close.push(tabId);
      }
    }
    if (session) this.releaseTurn(sessionId, session);
    return { close, promoteToUser };
  }

  private releaseTurn(sessionId: string, session: BrowserControlSessionRecord): void {
    session.controlledTabId = null;
    if (session.mode !== 'user') session.mode = 'idle';
    this.emit(sessionId);
  }

  moveSession(fromSessionId: string, toSessionId: string): void {
    if (fromSessionId === toSessionId) return;
    for (const tab of this.tabs.values()) {
      if (tab.sessionId === fromSessionId) tab.sessionId = toSessionId;
    }
    const session = this.sessions.get(fromSessionId);
    if (!session) return;
    this.sessions.delete(fromSessionId);
    if (!this.sessions.has(toSessionId)) {
      this.sessions.set(toSessionId, session);
      this.emit(toSessionId);
    }
  }

  dropSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    for (const [tabId, tab] of this.tabs) {
      if (tab.sessionId === sessionId) this.tabs.delete(tabId);
    }
  }

  private emit(sessionId: string): void {
    try {
      this.onChange?.(sessionId, this.snapshot(sessionId));
    } catch {
      // Listener errors must never corrupt control state.
    }
  }
}
