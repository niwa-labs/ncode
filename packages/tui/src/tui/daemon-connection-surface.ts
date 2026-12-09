/**
 * The W4 daemon-connection bridge (§4.6): carries the thin-client's honest
 * connection state from the lifecycle (`CreatedTuiRuntime.connection`) into
 * the shell state (`TuiShellState.daemonConnection`) so the status line can
 * render `reconnecting`/offline as plain text.
 *
 * The runtime resolves AFTER the app starts composing, so the surface is a
 * small holder: it starts empty (no line — nothing is known yet), adopts the
 * first state when the runtime arrives, and re-fires its listeners on every
 * `onChange` so the chrome re-projects. Absent entirely in server mode `off`
 * (the default): the launcher never constructs the surface.
 *
 * @module
 */

import type { CreatedTuiRuntime } from '../runtime/lifecycle.js';

/** The honest connection states (mirrors `McodedClientState`). */
export type TuiDaemonConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'ready'
  | 'reconnecting'
  | 'closed';

/** Multi-window ownership state for a session attached to the mcoded daemon. */
export interface TuiSessionOwnership {
  readonly sessionId: string;
  readonly isMaster: boolean;
  readonly otherWindows: number;
  readonly pendingDecision?: 'permission' | 'questionnaire' | null;
}

/** What the app options carry; `getState()` is `undefined` until known. */
export interface TuiDaemonConnectionSurface {
  getState(): TuiDaemonConnectionState | undefined;
  getSessionOwnership(sessionId: string): TuiSessionOwnership | undefined;
  /** Fires on every state or ownership change (and once when the surface adopts the runtime). */
  subscribe(listener: () => void): () => void;
  /** Fires when the daemon reconnects or reports a replay gap requiring reconciliation. */
  onReconcileNeeded(listener: () => void): () => void;
  /** Detach from the runtime (app teardown). */
  dispose(): void;
}

export function createTuiDaemonConnectionSurface(
  runtime: Promise<CreatedTuiRuntime>,
): TuiDaemonConnectionSurface {
  let disposed = false;
  let state: TuiDaemonConnectionState | undefined;
  let ownershipCleared = false;
  let resolvedConnection: CreatedTuiRuntime['connection'];
  let unsubscribeState: (() => void) | undefined;
  let unsubscribeOwnership: (() => void) | undefined;
  let unsubscribeReconcile: (() => void) | undefined;
  const ownershipBySession = new Map<string, TuiSessionOwnership>();
  const listeners: Array<() => void> = [];
  const reconcileListeners: Array<() => void> = [];
  const fire = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const fireReconcile = (): void => {
    for (const listener of [...reconcileListeners]) listener();
  };
  void runtime
    .then((created) => {
      if (disposed) return;
      const connection = created.connection;
      if (!connection) return; // server mode off: no daemon state exists
      resolvedConnection = connection;
      state = connection.state();
      unsubscribeState = connection.onChange((next) => {
        if (disposed) return;
        state = next;
        if (next === 'reconnecting' || next === 'disconnected' || next === 'closed') {
          ownershipBySession.clear();
          ownershipCleared = true;
        }
        fire();
      });
      unsubscribeOwnership = connection.onSessionOwnershipChange?.((ownership) => {
        if (disposed) return;
        ownershipBySession.set(ownership.sessionId, ownership);
        fire();
      });
      unsubscribeReconcile = connection.onReconcileNeeded?.(() => {
        if (disposed) return;
        ownershipBySession.clear();
        ownershipCleared = true;
        fire();
        fireReconcile();
      });
      fire(); // adopt the initial state (the app may already be rendering)
    })
    .catch(() => undefined); // a failed runtime never fabricates a state
  return {
    getState: () => state,
    getSessionOwnership: (sessionId) => {
      const local = ownershipBySession.get(sessionId);
      if (local !== undefined) return local;
      if (ownershipCleared || state !== 'ready') return undefined;
      return resolvedConnection?.sessionOwnership?.(sessionId);
    },
    subscribe: (listener) => {
      if (disposed) return () => undefined;
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    onReconcileNeeded: (listener) => {
      if (disposed) return () => undefined;
      reconcileListeners.push(listener);
      return () => {
        const index = reconcileListeners.indexOf(listener);
        if (index >= 0) reconcileListeners.splice(index, 1);
      };
    },
    dispose: () => {
      disposed = true;
      unsubscribeState?.();
      unsubscribeState = undefined;
      unsubscribeOwnership?.();
      unsubscribeOwnership = undefined;
      unsubscribeReconcile?.();
      unsubscribeReconcile = undefined;
      resolvedConnection = undefined;
      ownershipBySession.clear();
      listeners.length = 0;
      reconcileListeners.length = 0;
    },
  };
}
