/**
 * W4 reopen-gate e2e (round 2, finding 2): "окно закрыто посреди хода →
 * открытие окна его показывает" — the PRODUCT chain, composed:
 *
 *   TuiRemoteCliService (the port adapter) → real McodedClient → real
 *   McodedDaemon on a real unix socket → CliBridge attach filtering.
 *
 * A window that NEVER streamed a turn attaches by VIEWING the session
 * (`getSession`), after which (a) the ask-push fallback reaches it, (b) the
 * daemon-filtered `listPendingPermissions` snapshot shows the approval and
 * feeds the reply map, and (c) `replyPermission` re-attaches the session id
 * the daemon requires. Before the view, all three hide the approval — that
 * ordering IS the test.
 *
 * @module
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CliBridge,
  EchoRuntimeAdapter,
  MCODED_TOKEN_BASENAME,
  McodedClient,
  McodedDaemon,
  PushableIterable,
  RemoteCliService,
  writeDaemonManifest,
} from '@mavis/mcoded';

import {
  createRemoteRuntimeHost,
  TuiRemoteCliService,
  type RemoteSessionOwnership,
} from '../../src/runtime/remote-host.js';

/** CliService double: the daemon bridge only touches these members. */
function fakeRuntimeCli(events: PushableIterable<unknown>) {
  return {
    calls: [] as Array<{ method: string; args: unknown[] }>,
    getSession: async (req: unknown) => ({ session: { id: (req as { id: string }).id } }),
    listPendingPermissions: async () => ({
      requests: [{ requestId: 'req-open', sessionId: 's9', toolName: 'bash' }],
    }),
    replyPermission: async (req: unknown) => {
      thisCalls.push({ method: 'replyPermission', args: [req] });
      events.push({
        type: 'permission.resolved',
        payload: { requestId: (req as { requestId: string }).requestId, sessionId: 's9', decision: 'allowOnce' },
      });
      return { success: true };
    },
    sendMessage: async () => ({ ok: true, source: (async function* () {})() }),
    resumeSession: async () => ({ ok: true, source: (async function* () {})() }),
    isGoalEnabled: () => false,
    getSessionPublishStaleSessions: () => [] as readonly string[],
  };
}
const thisCalls: Array<{ method: string; args: unknown[] }> = [];

describe('W4 reopen gate: a late window sees and answers the pending approval', () => {
  let root: string;

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('view attaches; the snapshot, the push and the reply all follow (product composition)', { timeout: 30_000 }, async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'w4-reopen-')));
    writeFileSync(join(root, MCODED_TOKEN_BASENAME), 'test-token');
    const events = new PushableIterable<unknown>();
    const cli = fakeRuntimeCli(events) as never;
    const daemon = new McodedDaemon({
      root,
      adapter: new EchoRuntimeAdapter(),
      durableLayout: false,
      listenFd: null,
      handshake: { token: 'test-token', dataDir: root },
      hub: {
        bridge: new CliBridge({ cliService: () => cli }),
        globalEvents: events,
      },
    });
    await daemon.start();
    try {
      const client = new McodedClient({
        socketPath: daemon.socketPath,
        handshake: { token: 'test-token', dataDir: root, clientInstanceId: 'win-late' },
        readyTimeoutMs: 10_000,
      });
      await client.connect();
      const tui = new TuiRemoteCliService(client, new RemoteCliService(client));

      // BEFORE the view: no attach → the daemon hides everything (§4.5).
      const hidden = await tui.listPendingPermissions({});
      expect(hidden.requests ?? []).toEqual([]);

      // The window opens the session — the VIEW is the attach.
      await tui.getSession({ id: 's9' });

      // (a) the snapshot now shows the pending approval…
      const shown = await tui.listPendingPermissions({});
      expect((shown.requests ?? []).map((request) => request.requestId)).toEqual(['req-open']);

      // (b) …and the push (no initiator: nobody streamed a turn) reaches it.
      events.push({ type: 'permission.ask', payload: { requestId: 'req-push', sessionId: 's9', toolName: 'bash' } });
      const watch = tui.watchEvents();
      const pushSeen = await Promise.race([
        (async () => {
          for await (const event of watch) {
            if ((event as { type?: string }).type === 'permission.ask') return true;
          }
          return false;
        })(),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 3_000)),
      ]);
      expect(pushSeen).toBe(true);

      // (c) the reply re-attaches the session id the daemon's rule requires.
      await tui.replyPermission({ name: 'a', requestId: 'req-open', reply: 0 });
      expect(thisCalls.some((call) => call.method === 'replyPermission')).toBe(true);
      const reply = thisCalls.find((call) => call.method === 'replyPermission');
      expect(reply?.args[0]).toMatchObject({ requestId: 'req-open', sessionId: 's9' });

      client.close();
    } finally {
      await daemon.shutdown();
    }
  });

  it('surfaces sessionOwnership, onSessionOwnershipChange, and onReconcileNeeded end to end on RemoteRuntimeHost', { timeout: 30_000 }, async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'w4-ownership-e2e-')));
    writeFileSync(join(root, MCODED_TOKEN_BASENAME), 'test-token');
    const eventsV1 = new PushableIterable<unknown>();
    const cli = fakeRuntimeCli(eventsV1) as never;
    const daemonV1 = new McodedDaemon({
      root,
      adapter: new EchoRuntimeAdapter(),
      durableLayout: false,
      listenFd: null,
      handshake: { token: 'test-token', dataDir: root },
      hub: {
        bridge: new CliBridge({ cliService: () => cli }),
        globalEvents: eventsV1,
      },
    });
    await daemonV1.start();
    writeDaemonManifest(root, {
      pid: process.pid,
      buildId: 'test',
      protocol: 2,
      socketPath: daemonV1.socketPath,
      dataDir: root,
      profile: null,
      region: 'global',
      buildEnv: 'prod',
      startedAt: new Date().toISOString(),
      state: 'ready',
    });

    let daemonV2: McodedDaemon | undefined;
    try {
      const hostA = await createRemoteRuntimeHost(
        {
          dataDir: root,
          daemonTargets: { controlRoot: root, dataDir: root, profile: null },
          autoSpawn: false,
          readyTimeoutMs: 10_000,
        },
        { clientInstanceId: 'win-host-a' },
      );
      const hostB = await createRemoteRuntimeHost(
        {
          dataDir: root,
          daemonTargets: { controlRoot: root, dataDir: root, profile: null },
          autoSpawn: false,
          readyTimeoutMs: 10_000,
        },
        { clientInstanceId: 'win-host-b' },
      );
      await hostA.ready;
      await hostB.ready;

      const aUpdates: RemoteSessionOwnership[] = [];
      const bUpdates: RemoteSessionOwnership[] = [];
      const aReconciles: number[] = [];
      hostA.onSessionOwnershipChange((ownership) => aUpdates.push(ownership));
      hostB.onSessionOwnershipChange((ownership) => bUpdates.push(ownership));
      hostA.onReconcileNeeded(() => aReconciles.push(1));

      await hostA.cliService.getSession({ id: 's-host' } as never);
      await hostB.cliService.getSession({ id: 's-host' } as never);
      await hostA.cliService.sendMessage({ id: 's-host', content: 'hi' } as never);

      await vi.waitFor(() => {
        expect(hostA.sessionOwnership('s-host')).toEqual({
          sessionId: 's-host',
          isMaster: true,
          otherWindows: 1,
          pendingDecision: null,
        });
        expect(hostB.sessionOwnership('s-host')).toEqual({
          sessionId: 's-host',
          isMaster: false,
          otherWindows: 1,
          pendingDecision: null,
        });
      });

      // Questionnaire ask & superseded update non-master pendingDecision.
      eventsV1.push({
        type: 'questionnaire.ask',
        payload: { requestId: 'q-host', sessionId: 's-host', request: { id: 'q-host' } },
      });
      await vi.waitFor(() =>
        expect(hostB.sessionOwnership('s-host')?.pendingDecision).toBe('questionnaire'),
      );
      eventsV1.push({
        type: 'questionnaire.superseded',
        payload: {
          requestId: 'q-host',
          sessionId: 's-host',
          keepRequestId: 'q-next',
          supersededAt: Date.now(),
        },
      });
      await vi.waitFor(() => expect(hostB.sessionOwnership('s-host')?.pendingDecision).toBeNull());

      // Master transfer via second window opening sendMessage, then resumeSession back, then disconnect fallback.
      await hostB.cliService.sendMessage({ id: 's-host', content: 'takeover' } as never);
      await vi.waitFor(() => {
        expect(hostB.sessionOwnership('s-host')?.isMaster).toBe(true);
        expect(hostA.sessionOwnership('s-host')?.isMaster).toBe(false);
      });

      await hostA.cliService.resumeSession({ id: 's-host' } as never);
      await vi.waitFor(() => {
        expect(hostA.sessionOwnership('s-host')?.isMaster).toBe(true);
        expect(hostB.sessionOwnership('s-host')?.isMaster).toBe(false);
      });

      // Transfer to B and close B so A falls back to master.
      await hostB.cliService.sendMessage({ id: 's-host', content: 'takeover-2' } as never);
      await vi.waitFor(() => expect(hostA.sessionOwnership('s-host')?.isMaster).toBe(false));
      await hostB.apiHost.close();
      await vi.waitFor(() => {
        expect(hostA.sessionOwnership('s-host')).toEqual({
          sessionId: 's-host',
          isMaster: true,
          otherWindows: 0,
          pendingDecision: null,
        });
      });
      expect(aUpdates.length).toBeGreaterThan(0);
      expect(bUpdates.length).toBeGreaterThan(0);

      // Daemon crash + restart: hostA reconnects, fires onReconcileNeeded, and refreshes ownership.
      await daemonV1.crash();
      await vi.waitFor(() => expect(hostA.connectionState()).toBe('reconnecting'), {
        timeout: 5_000,
      });
      const eventsV2 = new PushableIterable<unknown>();
      daemonV2 = new McodedDaemon({
        root,
        adapter: new EchoRuntimeAdapter(),
        durableLayout: false,
        listenFd: null,
        handshake: { token: 'test-token', dataDir: root },
        hub: {
          bridge: new CliBridge({ cliService: () => fakeRuntimeCli(eventsV2) as never }),
          globalEvents: eventsV2,
        },
      });
      await daemonV2.start();

      await vi.waitFor(() => expect(hostA.connectionState()).toBe('ready'), { timeout: 10_000 });
      await vi.waitFor(() => expect(aReconciles.length).toBeGreaterThanOrEqual(1));
      await vi.waitFor(() =>
        expect(hostA.sessionOwnership('s-host')).toEqual({
          sessionId: 's-host',
          isMaster: true,
          otherWindows: 0,
          pendingDecision: null,
        }),
      );

      await hostA.apiHost.close();
    } finally {
      await daemonV2?.shutdown().catch(() => undefined);
      await daemonV1.shutdown().catch(() => undefined);
    }
  });
});
