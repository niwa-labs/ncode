/**
 * W4 (§4.6, review round 2 п.1): the daemon-connection bridge is ALIVE —
 * the state reaches the shell state the status line renders.
 *
 * Three seams of the bridge, each with its own assertion:
 * 1. the surface holder adopts `CreatedTuiRuntime.connection` whenever it
 *    resolves (the app starts composing before the runtime exists) and
 *    re-fires on every `onChange`; a runtime WITHOUT `connection`
 *    (`MCODE_SERVER_MODE=off`) stays silent forever;
 * 2. the projection carries `daemonConnection` into `presentation.shell`;
 * 3. `TuiChromeFlow` reads the getter on every update and the composed
 *    shell lands in the STATUS component (the thing that renders).
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';

import {
  createTuiDaemonConnectionSurface,
  type TuiDaemonConnectionState,
  type TuiSessionOwnership,
} from '../../src/tui/daemon-connection-surface.js';
import { TuiChromeFlow } from '../../src/tui/controller/product/chrome-flow.js';
import { resolveTuiVisiblePresentation } from '../../src/tui/controller/projection/visible-presentation.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type ConnectionLike = {
  state(): TuiDaemonConnectionState;
  onChange(listener: (state: TuiDaemonConnectionState) => void): () => void;
  sessionOwnership?(sessionId: string): TuiSessionOwnership | undefined;
  onSessionOwnershipChange?(listener: (ownership: TuiSessionOwnership) => void): () => void;
  onReconcileNeeded?(listener: () => void): () => void;
};

describe('daemon connection surface (the holder)', () => {
  it('adopts the state when the runtime resolves and re-fires on change', async () => {
    const listeners: Array<(state: TuiDaemonConnectionState) => void> = [];
    const connection: ConnectionLike = {
      state: () => 'connecting',
      onChange: (listener) => {
        listeners.push(listener);
        return () => undefined;
      },
    };
    const runtime = deferred<{ connection?: ConnectionLike }>();
    const surface = createTuiDaemonConnectionSurface(runtime.promise as never);
    expect(surface.getState()).toBeUndefined(); // nothing known yet — no line
    runtime.resolve({ connection });

    await vi.waitFor(() => expect(surface.getState()).toBe('connecting'));

    const updates: Array<TuiDaemonConnectionState | undefined> = [];
    surface.subscribe(() => updates.push(surface.getState()));
    listeners.forEach((listener) => listener('reconnecting'));
    expect(surface.getState()).toBe('reconnecting');
    expect(updates).toEqual(['reconnecting']); // the chrome re-projects promptly
  });

  it('a runtime without connection (server mode off) never fabricates a state', async () => {
    const runtime = deferred<{ connection?: ConnectionLike }>();
    const surface = createTuiDaemonConnectionSurface(runtime.promise as never);
    runtime.resolve({ connection: undefined });
    await vi.waitFor(() => expect(surface.getState()).toBeUndefined());
  });

  it('dispose detaches from the runtime', async () => {
    const listeners: Array<(state: TuiDaemonConnectionState) => void> = [];
    const connection: ConnectionLike = {
      state: () => 'ready',
      onChange: (listener) => {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
    };
    const runtime = deferred<{ connection?: ConnectionLike }>();
    const surface = createTuiDaemonConnectionSurface(runtime.promise as never);
    runtime.resolve({ connection });
    await vi.waitFor(() => expect(listeners).toHaveLength(1));
    surface.dispose();
    listeners.forEach((listener) => listener('closed'));
    expect(surface.getState()).toBe('ready'); // detached: no further adoption
  });

  it('tracks session ownership changes, reads initial ownership, forwards reconcile, and cleans up on dispose', async () => {
    const stateListeners: Array<(state: TuiDaemonConnectionState) => void> = [];
    const ownershipListeners: Array<(ownership: TuiSessionOwnership) => void> = [];
    const reconcileListeners: Array<() => void> = [];
    const initialOwnership: TuiSessionOwnership = {
      sessionId: 'sess-initial',
      isMaster: false,
      otherWindows: 1,
      pendingDecision: 'permission',
    };
    const connection: ConnectionLike = {
      state: () => 'ready',
      onChange: (listener) => {
        stateListeners.push(listener);
        return () => {
          const index = stateListeners.indexOf(listener);
          if (index >= 0) stateListeners.splice(index, 1);
        };
      },
      sessionOwnership: (sessionId) =>
        sessionId === 'sess-initial' ? initialOwnership : undefined,
      onSessionOwnershipChange: (listener) => {
        ownershipListeners.push(listener);
        return () => {
          const index = ownershipListeners.indexOf(listener);
          if (index >= 0) ownershipListeners.splice(index, 1);
        };
      },
      onReconcileNeeded: (listener) => {
        reconcileListeners.push(listener);
        return () => {
          const index = reconcileListeners.indexOf(listener);
          if (index >= 0) reconcileListeners.splice(index, 1);
        };
      },
    };
    const runtime = deferred<{ connection?: ConnectionLike }>();
    const surface = createTuiDaemonConnectionSurface(runtime.promise as never);

    // Register listeners BEFORE the runtime resolves (same order as app.ts).
    const onSurfaceChange = vi.fn();
    const onReconcileEarly = vi.fn();
    surface.subscribe(onSurfaceChange);
    const unsubEarlyReconcile = surface.onReconcileNeeded(onReconcileEarly);
    expect(surface.getSessionOwnership('sess-initial')).toBeUndefined();

    runtime.resolve({ connection });
    await vi.waitFor(() => expect(surface.getState()).toBe('ready'));
    expect(onSurfaceChange).toHaveBeenCalledTimes(1);
    expect(surface.getSessionOwnership('sess-initial')).toEqual(initialOwnership);

    // Pushing an ownership update stores it and notifies subscribers immediately.
    const updatedOwnership: TuiSessionOwnership = {
      sessionId: 'sess-2',
      isMaster: false,
      otherWindows: 2,
      pendingDecision: 'questionnaire',
    };
    ownershipListeners.forEach((listener) => listener(updatedOwnership));
    expect(surface.getSessionOwnership('sess-2')).toEqual(updatedOwnership);
    expect(onSurfaceChange).toHaveBeenCalledTimes(2);

    // Register a second reconcile listener AFTER resolution.
    const onReconcileLate = vi.fn();
    surface.onReconcileNeeded(onReconcileLate);
    reconcileListeners.forEach((listener) => listener());
    expect(onReconcileEarly).toHaveBeenCalledTimes(1);
    expect(onReconcileLate).toHaveBeenCalledTimes(1);
    // Reconcile clears stale locally cached AND pre-reconcile fallback ownership until fresh notices arrive.
    expect(surface.getSessionOwnership('sess-2')).toBeUndefined();
    expect(surface.getSessionOwnership('sess-initial')).toBeUndefined();

    // Unsubscribing one reconcile listener leaves the other active.
    unsubEarlyReconcile();
    reconcileListeners.forEach((listener) => listener());
    expect(onReconcileEarly).toHaveBeenCalledTimes(1);
    expect(onReconcileLate).toHaveBeenCalledTimes(2);

    // State transition to reconnecting also drops stale cached and fallback ownership.
    ownershipListeners.forEach((listener) => listener(updatedOwnership));
    expect(surface.getSessionOwnership('sess-2')).toEqual(updatedOwnership);
    stateListeners.forEach((listener) => listener('reconnecting'));
    expect(surface.getSessionOwnership('sess-2')).toBeUndefined();
    expect(surface.getSessionOwnership('sess-initial')).toBeUndefined();

    // Dispose detaches all runtime subscriptions and clears surface listeners.
    ownershipListeners.forEach((listener) => listener(updatedOwnership));
    surface.dispose();
    expect(stateListeners).toHaveLength(0);
    expect(ownershipListeners).toHaveLength(0);
    expect(reconcileListeners).toHaveLength(0);
    expect(surface.getSessionOwnership('sess-initial')).toBeUndefined();
    expect(surface.getSessionOwnership('sess-2')).toBeUndefined();
  });

  it('ignores late runtime resolution if disposed before runtime resolves', async () => {
    const onChange = vi.fn(() => () => undefined);
    const onSessionOwnershipChange = vi.fn(() => () => undefined);
    const onReconcileNeeded = vi.fn(() => () => undefined);
    const runtime = deferred<{ connection?: ConnectionLike }>();
    const surface = createTuiDaemonConnectionSurface(runtime.promise as never);
    surface.dispose();
    runtime.resolve({
      connection: {
        state: () => 'ready',
        onChange,
        onSessionOwnershipChange,
        onReconcileNeeded,
      },
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(onChange).not.toHaveBeenCalled();
    expect(onSessionOwnershipChange).not.toHaveBeenCalled();
    expect(onReconcileNeeded).not.toHaveBeenCalled();
    expect(surface.getState()).toBeUndefined();
  });
});

const presentationBase = {
  snapshot: {
    status: 'ready',
    sessions: [],
  },
  connection: { phase: 'connected', generation: 0, lastError: undefined },
  surface: 'welcome' as const,
  transcript: {
    snapshot: () => [] as unknown[],
    latestSettledFailure: () => undefined,
  },
  runtimeQueuedCount: 0,
  queueEnabled: false,
  activePermission: false,
  activeQuestionnaire: false,
  compacting: false,
  attachmentCount: 0,
  version: 'test',
  workspace: '/repo',
};

describe('the daemon state reaches the shell (composition)', () => {
  it('the projection carries daemonConnection into the shell state', () => {
    const presentation = resolveTuiVisiblePresentation({
      ...presentationBase,
      daemonConnection: 'reconnecting',
    } as never);
    expect(presentation.shell.daemonConnection).toBe('reconnecting');
  });

  it('the off path (no daemonConnection) leaves the shell silent', () => {
    const presentation = resolveTuiVisiblePresentation(presentationBase as never);
    expect(presentation.shell.daemonConnection).toBeUndefined();
  });

  it('TuiChromeFlow reads the getter on every update and pushes the shell to the STATUS component', () => {
    const shells: Array<Record<string, unknown>> = [];
    const sink = {
      setState: (state: Record<string, unknown>) => {
        shells.push(state);
      },
    };
    let current: TuiDaemonConnectionState | undefined = 'reconnecting';
    const flow = new TuiChromeFlow({
      version: 'test',
      workspace: '/repo',
      queueEnabled: false,
      isStarted: () => true,
      isStopped: () => false,
      setTerminalTitle: () => undefined,
      setProgramStatus: () => undefined,
      connection: () => ({ phase: 'connected', generation: 0 }),
      liveRunId: () => undefined,
      runProjection: () => ({ queuedCount: 0, stoppingRuntimeTurnId: undefined }),
      transcript: {
        length: 0,
        findVisibleError: () => undefined,
        latestSettledFailure: () => undefined,
        hasConcreteTurnActivity: () => false,
      } as never,
      shouldResumeDraftAfterLogin: () => false,
      activePermission: () => false,
      activeQuestionnaire: () => false,
      agentInteraction: () => undefined,
      attachmentCount: () => 0,
      expandedDraft: () => '',
      selectedModel: () => undefined,
      permissionMode: () => undefined,
      // THE BRIDGE: the surface getter, exactly as app.ts passes it.
      daemonConnection: () => current,
      welcome: sink,
      status: sink,
      activity: sink,
      composer: sink,
    } as never);
    flow.update({ status: 'ready', sessions: [] } as never);
    expect(shells.some((shell) => shell.daemonConnection === 'reconnecting')).toBe(true);

    // The state change flows through the same getter on the next update.
    current = 'ready';
    flow.update({ status: 'ready', sessions: [] } as never);
    const last = shells[shells.length - 1];
    expect(last.daemonConnection).toBeUndefined(); // ready → no news, no line
  });

  it('projects sessionOwnership into shell state and updates it on session switch', () => {
    const ownershipA: TuiSessionOwnership = {
      sessionId: 'sess-a',
      isMaster: false,
      otherWindows: 1,
      pendingDecision: 'questionnaire',
    };
    const ownershipB: TuiSessionOwnership = {
      sessionId: 'sess-b',
      isMaster: true,
      otherWindows: 0,
      pendingDecision: null,
    };
    const presentation = resolveTuiVisiblePresentation({
      ...presentationBase,
      sessionOwnership: ownershipA,
    } as never);
    expect(presentation.shell.sessionOwnership).toEqual(ownershipA);
    expect(resolveTuiVisiblePresentation(presentationBase as never).shell.sessionOwnership).toBeUndefined();

    const statusShells: Array<Record<string, unknown>> = [];
    const sessionOwnership = vi.fn((sessionId: string) =>
      sessionId === 'sess-a' ? ownershipA : sessionId === 'sess-b' ? ownershipB : undefined,
    );
    const noopSink = { setState: () => undefined };
    const flow = new TuiChromeFlow({
      version: 'test',
      workspace: '/repo',
      queueEnabled: false,
      isStarted: () => true,
      isStopped: () => false,
      setTerminalTitle: () => undefined,
      setProgramStatus: () => undefined,
      connection: () => ({ phase: 'connected', generation: 0 }),
      liveRunId: () => undefined,
      runProjection: () => ({ queuedCount: 0, stoppingRuntimeTurnId: undefined }),
      transcript: {
        length: 0,
        findVisibleError: () => undefined,
        latestSettledFailure: () => undefined,
        hasConcreteTurnActivity: () => false,
      } as never,
      shouldResumeDraftAfterLogin: () => false,
      activePermission: () => false,
      activeQuestionnaire: () => false,
      agentInteraction: () => undefined,
      attachmentCount: () => 0,
      expandedDraft: () => '',
      selectedModel: () => undefined,
      permissionMode: () => undefined,
      sessionOwnership,
      welcome: noopSink,
      status: {
        setState: (state: Record<string, unknown>) => {
          statusShells.push(state);
        },
      },
      activity: noopSink,
      composer: noopSink,
    } as never);

    // No active session: getter must NOT be invoked.
    flow.update({ status: 'ready', sessions: [] } as never);
    expect(sessionOwnership).not.toHaveBeenCalled();
    expect(statusShells.at(-1)?.sessionOwnership).toBeUndefined();

    // Active session A → non-master ownership lands in status shell.
    flow.update({ status: 'ready', sessions: [], session: { sessionId: 'sess-a' } } as never);
    expect(sessionOwnership).toHaveBeenCalledWith('sess-a');
    expect(statusShells.at(-1)?.sessionOwnership).toEqual(ownershipA);

    // Switching to session B updates status shell with session B's ownership.
    flow.update({ status: 'ready', sessions: [], session: { sessionId: 'sess-b' } } as never);
    expect(sessionOwnership).toHaveBeenCalledWith('sess-b');
    expect(statusShells.at(-1)?.sessionOwnership).toEqual(ownershipB);
  });
});
