import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { HeadlessChromeBrowserProvider } from './headless-chrome-provider.js';
import type {
  HeadlessChromeBrowser,
  HeadlessChromeLaunchOptions,
  HeadlessChromePage,
} from './headless-chrome-transport.js';

interface FakePageState {
  targetId: string;
  url: string;
  title: string;
  closed: boolean;
  alive: boolean;
  dialog?: Record<string, unknown>;
  listeners: Set<(event: { method: string; params?: unknown; sessionId?: string }) => void>;
}

function createFakeBrowser() {
  let targetCounter = 0;
  let closed = false;
  const pages: FakePageState[] = [];

  const makePage = (initialUrl: string): HeadlessChromePage => {
    const state: FakePageState = {
      targetId: `target-${++targetCounter}`,
      url: initialUrl,
      title: initialUrl === 'about:blank' ? '' : `Title for ${initialUrl}`,
      closed: false,
      alive: true,
      listeners: new Set(),
    };
    pages.push(state);
    const transport = {
      send: async (method: string, params?: Record<string, unknown>) => {
        if (state.closed || !state.alive) throw new Error('Target closed');
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: state.targetId } };
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'main', url: state.url } } };
        }
        if (method === 'Page.navigate') {
          state.url = String(params?.url ?? state.url);
          state.title = `Title for ${state.url}`;
          return { frameId: 'main' };
        }
        if (method === 'Page.handleJavaScriptDialog') {
          state.dialog = undefined;
          return {};
        }
        return {};
      },
      evaluate: async (expression: string) => {
        if (state.closed || !state.alive) throw new Error('Target closed');
        if (expression === 'document.title') return state.title;
        if (expression.includes('location.href')) {
          return { url: state.url, readyState: 'complete', title: state.title };
        }
        if (expression.includes('viewport')) {
          return {
            url: state.url,
            title: state.title,
            viewport: { width: 1280, height: 900 },
            scrollPosition: { x: 0, y: 0 },
            pageHeight: 900,
            pageWidth: 1280,
          };
        }
        return undefined;
      },
      onEvent: (listener: (event: { method: string; params?: unknown; sessionId?: string }) => void) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      stopLoading: async () => undefined,
      close: async () => {
        state.closed = true;
        state.alive = false;
      },
      pendingJavaScriptDialog: () => state.dialog,
    };
    return {
      targetId: state.targetId,
      transport: transport as never,
      pendingJavaScriptDialog: () => state.dialog,
      waitForReady: async () => ({ url: state.url, readyState: 'complete' }),
      resetConnection: async () => undefined,
      close: async () => {
        state.closed = true;
        state.alive = false;
      },
    };
  };

  const browser = {
    downloadDirectory: '/tmp/downloads',
    createPage: async (url = 'about:blank') => makePage(url),
    relatedPageCheckpoint: () => 0,
    takeRelatedPage: async () => undefined,
    watchRelatedPageDialog: () => ({ opened: new Promise<string>(() => undefined), dispose: () => undefined }),
    onUnexpectedExit: () => () => undefined,
    close: async () => {
      closed = true;
      for (const p of pages) {
        p.closed = true;
        p.alive = false;
      }
    },
  } as unknown as HeadlessChromeBrowser;

  return {
    browser,
    pages,
    isClosed: () => closed,
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('HeadlessChromeBrowserProvider controlled tabs, profiles, and idle close', () => {
  it('supports list_tabs, select_tab, close_tab, mark_tab, 9-tab limit, and turn-end retention cleanup', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'hcbp-tabs-'));
    tempDirs.push(dataDir);
    const launched: HeadlessChromeLaunchOptions[] = [];
    const fake = createFakeBrowser();
    const provider = new HeadlessChromeBrowserProvider({
      dataDir,
      isProfileLocked: async () => false,
      launchBrowser: async (opts) => {
        launched.push(opts);
        return fake.browser;
      },
    });

    const ctx1 = { sessionId: 'sess-1', turnId: 'turn-1' };
    // Open 3 tabs.
    const tab1 = (await provider.execute(ctx1, 'open_tab', { url: 'https://example.com/1' })) as Record<string, unknown>;
    const tab2 = (await provider.execute(ctx1, 'open_tab', { url: 'https://example.com/2' })) as Record<string, unknown>;
    const tab3 = (await provider.execute(ctx1, 'open_tab', { url: 'https://example.com/3' })) as Record<string, unknown>;
    expect(tab1.tabId).toBe(1);
    expect(tab2.tabId).toBe(2);
    expect(tab3.tabId).toBe(3);
    expect(launched[0]?.userDataDir).toBe(join(dataDir, 'browser', 'profile'));

    // Mark tab 2 carryover, tab 3 deliverable.
    const markCarry = (await provider.execute(ctx1, 'mark_tab', {
      tabId: 2,
      retention: 'carryover',
    })) as Record<string, unknown>;
    expect(markCarry).toMatchObject({ success: true, owner: 'agent', retention: 'carryover' });

    const markDeliv = (await provider.execute(ctx1, 'mark_tab', {
      tabId: 3,
      retention: 'deliverable',
    })) as Record<string, unknown>;
    expect(markDeliv).toMatchObject({ success: true, owner: 'user', retention: 'deliverable' });

    // End turn 1: tab 1 (temporary) closes, tab 2 downgrades to temporary, tab 3 stays as user.
    provider.notifyLifecycle({ type: 'turn_end', sessionId: 'sess-1', turnId: 'turn-1' });
    await new Promise((r) => setTimeout(r, 20));

    const ctx2 = { sessionId: 'sess-1', turnId: 'turn-2' };
    const listed = (await provider.execute(ctx2, 'list_tabs', {})) as {
      tabs: Array<{ tabId: number; owner: string; retention?: string }>;
      controlledTabId: number | null;
    };
    expect(listed.controlledTabId).toBeNull();
    expect(listed.tabs.map((t) => ({ id: t.tabId, owner: t.owner, retention: t.retention }))).toEqual([
      { id: 2, owner: 'agent', retention: 'temporary' },
      { id: 3, owner: 'user', retention: undefined },
    ]);

    // Write without controlled tab fails with TAB_NOT_CONTROLLED.
    await expect(
      provider.execute(ctx2, 'navigate', { url: 'https://example.com/blocked' }),
    ).rejects.toThrow('TAB_NOT_CONTROLLED');

    // Select tab 3 (user tab) returns notice and grants control.
    const selected = (await provider.execute(ctx2, 'select_tab', { tabId: 3 })) as Record<string, unknown>;
    expect(selected).toMatchObject({ success: true, controlledTabId: 3, owner: 'user' });
    expect(String(selected.notice)).toContain("user's tab");

    // Fill up to 9 tabs total (2 existing + 7 new = 9), then 10th throws TAB_LIMIT_REACHED.
    for (let i = 4; i <= 10; i += 1) {
      await provider.execute(ctx2, 'open_tab', { url: `https://example.com/${i}` });
    }
    await expect(
      provider.execute(ctx2, 'open_tab', { url: 'https://example.com/overflow' }),
    ).rejects.toThrow('TAB_LIMIT_REACHED');

    // Close controlled tab releases control.
    const closed = (await provider.execute(ctx2, 'close_tab', { tabId: 10 })) as Record<string, unknown>;
    expect(closed).toMatchObject({ success: true, releasedControl: true, controlledTabId: null });

    await provider.close();
  });

  it('enforces ephemeral subagent isolation, refuses mark_tab, and disposes on turn_end', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'hcbp-subagent-'));
    tempDirs.push(dataDir);
    const launched: HeadlessChromeLaunchOptions[] = [];
    const fake = createFakeBrowser();
    const provider = new HeadlessChromeBrowserProvider({
      dataDir,
      isProfileLocked: async () => false,
      launchBrowser: async (opts) => {
        launched.push(opts);
        return fake.browser;
      },
    });

    const subCtx = { sessionId: 'child-1', turnId: 't-sub', browserEphemeral: true };
    const opened = (await provider.execute(subCtx, 'open_tab', {
      url: 'https://example.com/sub',
    })) as Record<string, unknown>;
    expect(launched[0]?.userDataDir).toBeUndefined(); // isolated profile under session dataDir
    await expect(
      provider.execute(subCtx, 'mark_tab', { tabId: opened.tabId, retention: 'carryover' }),
    ).rejects.toThrow('SUBAGENT_TAB_NOT_RETAINABLE');

    provider.notifyLifecycle({
      type: 'turn_end',
      sessionId: 'child-1',
      turnId: 't-sub',
      ephemeral: true,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.isClosed()).toBe(true);
    await provider.close();
  });

  it('falls back to isolated profile if persistent profile is locked on new session, and closes idle session after idleCloseMs', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'hcbp-idle-'));
    tempDirs.push(dataDir);
    const launched: HeadlessChromeLaunchOptions[] = [];
    const fake = createFakeBrowser();
    const provider = new HeadlessChromeBrowserProvider({
      dataDir,
      idleCloseMs: 40,
      isProfileLocked: async () => true,
      launchBrowser: async (opts) => {
        launched.push(opts);
        return fake.browser;
      },
    });

    await provider.execute({ sessionId: 'sess-locked', turnId: 't1' }, 'open_tab', {
      url: 'https://example.com/a',
    });
    expect(launched[0]?.userDataDir).toBeUndefined();
    expect(fake.isClosed()).toBe(false);

    await new Promise((r) => setTimeout(r, 90));
    expect(fake.isClosed()).toBe(true);
    await provider.close();
  });
});
