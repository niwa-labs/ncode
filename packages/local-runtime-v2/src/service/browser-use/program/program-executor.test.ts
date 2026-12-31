import { describe, expect, it } from 'vitest';

import {
  readBrowserProgramInput,
  type BrowserProgramOpOutcome,
} from '@mavis/agent-tools/desktop';

import { BrowserProgramStateStore, createBrowserProgramExecutor } from './index.js';

describe('browser-program-runner (quickjs-wasi worker)', () => {
  it('validates program input and rejects input.path and out-of-range timeouts', () => {
    expect(readBrowserProgramInput({ path: 'script.js' })).toEqual({
      error: 'Browser programs take the program as input.code; path is not available.',
    });
    expect(readBrowserProgramInput({ code: '   ' })).toEqual({
      error: 'run_script needs input.code: the program (an async function body).',
    });
    expect(readBrowserProgramInput({ code: 'return 1;', timeout: 500 })).toEqual({
      error: 'input.timeout must be an integer from 1000 to 600000 ms.',
    });
    expect(readBrowserProgramInput({ code: 'return 1;' })).toEqual({
      code: 'return 1;',
      timeoutMs: 120_000,
    });
  });

  it('executes a program in QuickJS-WASI with browser.page/tabs/panel/keep, console logs, and persisted state', async () => {
    const stateStore = new BrowserProgramStateStore();
    const runner = createBrowserProgramExecutor({ stateStore });
    const seenOps: Record<string, unknown>[] = [];

    const runOp = async (
      op: Record<string, unknown>,
    ): Promise<BrowserProgramOpOutcome> => {
      seenOps.push(op);
      switch (op.op) {
        case 'tabs':
          return {
            result: {
              ok: true,
              value: {
                currentTabId: 7,
                panelVisible: false,
                visibleTabId: null,
                tabs: [
                  {
                    tabId: 7,
                    url: 'https://shop.example/orders',
                    title: 'Orders',
                    surfaceKind: 'web',
                    owner: 'agent',
                    retention: 'temporary',
                    current: true,
                    visible: false,
                    asleep: false,
                    takenOverLastTurn: false,
                  },
                ],
              },
            },
          };
        case 'url':
          return { result: { ok: true, value: 'https://shop.example/orders' } };
        case 'keep':
          return {
            result: {
              ok: true,
              tabId: 7,
              value: { tabId: 7, retention: op.deliverable ? 'deliverable' : 'carryover' },
            },
          };
        default:
          return { result: { ok: true, value: { echoed: op.op } } };
      }
    };

    const first = await runner.run({
      ctx: { sessionId: 'sess-1', turnId: 'turn-1' },
      code: `
        const tabs = await browser.tabs();
        const panel = await browser.panel();
        const page = await browser.page();
        const url = await page.url();
        const kept = await page.keep({ deliverable: true });
        console.log('visited', url);
        state.savedPage = page;
        state.count = 42;
        return {
          tabCount: tabs.length,
          infoOwner: tabs[0].info.owner,
          infoFrozen: Object.isFrozen(tabs[0].info),
          panelVisible: panel.visible,
          url,
          kept,
        };
      `,
      timeoutMs: 15_000,
      runOp,
    });

    expect(first.isError).toBeUndefined();
    const firstData = (first.programmatic as { data: Record<string, unknown> }).data;
    expect(firstData.ok).toBe(true);
    expect(firstData.value).toEqual({
      tabCount: 1,
      infoOwner: 'agent',
      infoFrozen: true,
      panelVisible: false,
      url: 'https://shop.example/orders',
      kept: { tabId: 7, retention: 'deliverable' },
    });
    expect(first.text).toContain('visited https://shop.example/orders');
    expect(seenOps.map((o) => o.op)).toEqual(['tabs', 'tabs', 'tabs', 'url', 'keep']);

    // Second run revives Page from state and reads state.count.
    const second = await runner.run({
      ctx: { sessionId: 'sess-1', turnId: 'turn-2' },
      code: `
        const url = await state.savedPage.url();
        return { count: state.count, revivedTabId: state.savedPage.tabId, url };
      `,
      timeoutMs: 15_000,
      runOp,
    });

    expect(second.isError).toBeUndefined();
    expect((second.programmatic as { data: { value: unknown } }).data.value).toEqual({
      count: 42,
      revivedTabId: 7,
      url: 'https://shop.example/orders',
    });

    stateStore.clear();
  });

  it('enforces sleep bounds, blocks setInterval and tools, and reports state over 256 KiB', async () => {
    const stateStore = new BrowserProgramStateStore();
    const runner = createBrowserProgramExecutor({ stateStore });
    const noop = async (): Promise<BrowserProgramOpOutcome> => ({
      result: { ok: true, value: null },
    });

    const checks = await runner.run({
      ctx: { sessionId: 'sess-guards' },
      code: `
        const results = {};
        try { await sleep(120001); } catch (e) { results.sleepOver = e.name + ': ' + e.message; }
        try { setInterval(() => {}, 10); } catch (e) { results.interval = e.name + ': ' + e.message; }
        try { void tools; } catch (e) { results.tools = e.name + ': ' + e.message; }
        await sleep(5);
        state.huge = 'x'.repeat(270000);
        return results;
      `,
      timeoutMs: 15_000,
      runOp: noop,
    });

    expect(checks.isError).toBeUndefined();
    const data = (checks.programmatic as { data: Record<string, unknown> }).data;
    const value = data.value as Record<string, string>;
    expect(value.sleepOver).toContain('RangeError');
    expect(value.interval).toContain('ReferenceError');
    expect(value.tools).toContain('ReferenceError');
    expect(String(data.stateNote)).toContain('262144-byte limit');
    expect(stateStore.read('sess-guards').json).toBeUndefined();
    expect(stateStore.read('sess-guards').notSaved).toContain('262144-byte limit');
    stateStore.clear();
  });

  it('enforces maxOps limit and stops immediately on BROWSER_CONTROL_DISABLED without saving state', async () => {
    const stateStore = new BrowserProgramStateStore();
    const runner = createBrowserProgramExecutor({ stateStore, maxOps: 2 });

    const overLimit = await runner.run({
      ctx: { sessionId: 'sess-limit' },
      code: `
        const p = await browser.page();
        await p.url();
        await p.title();
      `,
      timeoutMs: 15_000,
      runOp: async (op) => ({
        result: {
          ok: true,
          value: op.op === 'tabs' ? { currentTabId: 1, tabs: [] } : 'ok',
        },
      }),
    });

    expect(overLimit.isError).toBe(true);
    expect(overLimit.text).toContain('BROWSER_OP_LIMIT');

    const disabled = await runner.run({
      ctx: { sessionId: 'sess-disabled' },
      code: `
        state.shouldNotPersist = true;
        await browser.page();
        return 'unreachable';
      `,
      timeoutMs: 15_000,
      runOp: async () => ({
        result: {
          ok: false,
          error: {
            code: 'BROWSER_CONTROL_DISABLED',
            message: 'Browser control disabled.',
          },
        },
      }),
    });

    expect(disabled.isError).toBe(true);
    expect(disabled.text).toContain('The Browser program was stopped: Browser control disabled.');
    expect(disabled.text).toContain('its state was not saved');
    expect(stateStore.read('sess-disabled').json).toBeUndefined();
    stateStore.clear();
  });
});
