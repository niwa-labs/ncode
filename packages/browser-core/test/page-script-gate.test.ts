import { describe, expect, it } from 'vitest';

import {
  BrowserCore,
  RequestGate,
  WriteLedger,
  assertPageScriptExpression,
  registrableSite,
  runProgramEvaluate,
  unverifiedWriteRetryError,
  type BrowserSessionState,
  type BrowserTransport,
  type BrowserTransportEvent,
  type BrowserTransportEventListener,
} from '../src/index.js';
import { CDPHelper } from '../src/cdp-helper.js';
import { ElementMapManager } from '../src/element-map-manager.js';

function createStubTransport(options: {
  readonly url: string;
  readonly onSend?: (
    method: string,
    params?: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
}) {
  const listeners = new Set<BrowserTransportEventListener>();
  const sent: Array<{ readonly method: string; readonly params?: Record<string, unknown> }> = [];
  const transport: BrowserTransport = {
    sessionId: 'tab-1',
    async start() {},
    async send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
      sent.push({ method, params });
      if (options.onSend) {
        const custom = await options.onSend(method, params);
        if (custom !== undefined) return custom as T;
      }
      if (method === 'Runtime.evaluate' && params?.expression === 'location.href') {
        return { result: { value: options.url } } as T;
      }
      return {} as T;
    },
    async evaluate<T = unknown>(): Promise<T> {
      return undefined as T;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async waitForEvent() {
      return undefined;
    },
    async stopLoading() {},
    async close() {},
  };
  return {
    transport,
    sent,
    emit(event: BrowserTransportEvent) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

function createState(transport: BrowserTransport): BrowserSessionState {
  return {
    transport,
    cdpHelper: new CDPHelper(transport),
    elementMap: new ElementMapManager(),
    generation: 0,
  };
}

describe('page-script-gate & WriteLedger', () => {
  it('computes registrableSite across standard domains, ccTLD second-level labels, and IPs', () => {
    expect(registrableSite('https://app.sub.example.com/path')).toBe('example.com');
    expect(registrableSite('https://shop.example.co.uk/orders')).toBe('example.co.uk');
    expect(registrableSite('http://127.0.0.1:8080/api')).toBe('127.0.0.1');
    expect(registrableSite('http://[::1]:3000/')).toBe('[::1]');
    expect(registrableSite('about:blank')).toBeUndefined();
  });

  it('validates single page script expressions and rejects multi-statement blocks', () => {
    expect(() => assertPageScriptExpression('() => document.title')).not.toThrow();
    expect(() => assertPageScriptExpression('document.title')).not.toThrow();
    expect(() => assertPageScriptExpression('const a = 1; return a;')).toThrow(/INVALID_OP/);
  });

  it('blocks cross-site requests with BlockedByClient, continues same-site requests, and disables Fetch on close', async () => {
    const { transport, sent, emit } = createStubTransport({ url: 'https://app.example.com/' });
    const state = createState(transport);
    const gate = new RequestGate(state, registrableSite('https://app.example.com/'), undefined);

    await gate.open();
    emit({
      method: 'Fetch.requestPaused',
      params: {
        requestId: 'req-same',
        request: { url: 'https://api.example.com/items?secret=1', method: 'POST' },
      },
    });
    emit({
      method: 'Fetch.requestPaused',
      params: {
        requestId: 'req-cross',
        request: { url: 'https://evil.other.org/exfil?token=abc', method: 'POST' },
      },
    });
    await gate.close();

    expect(sent.some((cmd) => cmd.method === 'Fetch.enable')).toBe(true);
    expect(
      sent.find(
        (cmd) => cmd.method === 'Fetch.continueRequest' && cmd.params?.requestId === 'req-same',
      ),
    ).toBeDefined();
    expect(
      sent.find(
        (cmd) =>
          cmd.method === 'Fetch.failRequest' &&
          cmd.params?.requestId === 'req-cross' &&
          cmd.params?.errorReason === 'BlockedByClient',
      ),
    ).toBeDefined();
    expect(sent.some((cmd) => cmd.method === 'Fetch.disable')).toBe(true);
    expect(gate.seen).toEqual([
      { method: 'POST', url: 'https://api.example.com/items' },
      { method: 'POST', url: 'https://evil.other.org/exfil', blocked: true },
    ]);
  });

  it('rejects non-http(s) pages with PAGE_SCRIPT_UNSUPPORTED_PAGE before enabling Fetch', async () => {
    const { transport, sent } = createStubTransport({ url: 'about:blank' });
    const state = createState(transport);

    await expect(
      runProgramEvaluate(
        {
          state,
          readPageUrl: async () => 'about:blank',
          recordPageScriptWrite: () => undefined,
          invalidate: () => undefined,
          invalidateObservation: () => undefined,
        },
        { source: '() => document.title' },
      ),
    ).rejects.toMatchObject({
      code: 'PAGE_SCRIPT_UNSUPPORTED_PAGE',
    });
    expect(sent.some((cmd) => cmd.method === 'Fetch.enable')).toBe(false);
  });

  it('blocks a write after a write-like page script with UNVERIFIED_WRITE_RETRY until a read clears it', async () => {
    const ledger = new WriteLedger();
    ledger.record(
      'page.evaluate',
      {},
      { outcome: 'uncertain', reason: 'page_script' },
      { url: 'https://app.example.com', anyTarget: true },
    );

    const pending = ledger.repeatedBy('click', { ref: 'r1' });
    expect(pending?.reason).toBe('page_script');
    expect(unverifiedWriteRetryError('click', pending!).message).toContain(
      'UNVERIFIED_WRITE_RETRY',
    );

    // Clearing via pageRead() unblocks subsequent writes.
    ledger.pageRead();
    expect(ledger.repeatedBy('click', { ref: 'r1' })).toBeUndefined();

    // Verify BrowserCoreSession enforces UNVERIFIED_WRITE_RETRY directly too.
    const { transport } = createStubTransport({ url: 'https://app.example.com' });
    const core = new BrowserCore({
      provider: 'test',
      version: 1,
      actions: ['click', 'get_js_dialog'],
    });
    const session = core.createSession(transport);
    session.recordPageScriptWrite('https://app.example.com');

    await expect(session.execute('click', { position: { x: 10, y: 10 } })).rejects.toThrow(
      /UNVERIFIED_WRITE_RETRY/,
    );

    // A read action clears the unverified write marker.
    const dialog = await session.execute('get_js_dialog', {});
    expect(dialog).toMatchObject({ success: true, dialog: null });
    session.dispose();
  });
});
