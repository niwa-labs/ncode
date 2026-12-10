import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { _initFlightRecorderForTests } from '@mavis/logging';

import {
  DurableCanonicalHistoryStore,
  type DurableCanonicalHistoryProvider,
} from './durable-canonical-history-store.js';
import type { SettleTurnTailMutation, TurnHistoryMutationCommit } from './contracts.js';

const COMMIT: TurnHistoryMutationCommit = {
  status: 'committed',
  revision: 'rev-1',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 }],
  identityVector: ['msg-user-1'],
  deletedMessageIds: ['msg-assistant-1'],
};

function createStore() {
  const settleTurnTail = vi.fn(async (_mutation: SettleTurnTailMutation) => COMMIT);
  const provider: DurableCanonicalHistoryProvider = {
    read: async () => COMMIT,
    readActive: async () => COMMIT,
    append: async () => COMMIT,
    replace: async () => COMMIT,
    settleTurnTail,
  };
  return { store: new DurableCanonicalHistoryStore(provider), settleTurnTail };
}

describe('DurableCanonicalHistoryStore.settleTurnTail', () => {
  it.each([
    { mode: 'abort' as const, kind: 'abort-reconcile' as const, variant: undefined },
    { mode: 'network' as const, kind: 'network-reconcile' as const, variant: 'network' as const },
    { mode: 'safety' as const, kind: 'safety-reconcile' as const, variant: undefined },
    { mode: 'reply' as const, kind: 'reply-reconcile' as const, variant: undefined },
  ])('accepts $mode settlement with matching $kind operation', async ({ mode, kind, variant }) => {
    const { store, settleTurnTail } = createStore();
    const result = await store.settleTurnTail({
      kind: 'settle-turn-tail',
      sessionId: 'session-1',
      turnId: 'turn-1',
      mode,
      approvedContent: '',
      operation: {
        id: `agent-host:turn-1:history:${kind}`,
        kind,
        ...(variant ? { variant } : {}),
      },
    });
    expect(result.status).toBe('committed');
    expect(settleTurnTail).toHaveBeenCalledTimes(1);
    expect(settleTurnTail.mock.calls[0]?.[0]?.mode).toBe(mode);
  });

  it.each([
    { mode: 'safety' as const, kind: 'network-reconcile' as const, variant: undefined },
    { mode: 'reply' as const, kind: 'network-reconcile' as const, variant: undefined },
    { mode: 'safety' as const, kind: 'safety-reconcile' as const, variant: 'network' as const },
    { mode: 'network' as const, kind: 'network-reconcile' as const, variant: undefined },
  ])(
    'rejects mismatched settlement operation ($mode / $kind / $variant)',
    async ({ mode, kind, variant }) => {
      const { store, settleTurnTail } = createStore();
      expect(() =>
        store.settleTurnTail({
          kind: 'settle-turn-tail',
          sessionId: 'session-1',
          turnId: 'turn-1',
          mode,
          approvedContent: '',
          operation: {
            id: `agent-host:turn-1:history:${kind}`,
            kind,
            ...(variant ? { variant } : {}),
          },
        }),
      ).toThrowError('Turn history settlement operation is invalid.');
      expect(settleTurnTail).not.toHaveBeenCalled();
    },
  );

  it.each([
    { mode: 'bogus', kind: 'bogus-reconcile', variant: undefined },
    { mode: 'constructor', kind: 'constructor-reconcile', variant: undefined },
    { mode: 'toString', kind: 'toString-reconcile', variant: undefined },
  ])(
    'rejects unknown runtime settlement mode ($mode) even when operation.kind matches ${mode}-reconcile',
    ({ mode, kind, variant }) => {
      const { store, settleTurnTail } = createStore();
      expect(() =>
        store.settleTurnTail({
          kind: 'settle-turn-tail',
          sessionId: 'session-1',
          turnId: 'turn-1',
          mode: mode as SettleTurnTailMutation['mode'],
          approvedContent: '',
          operation: {
            id: `agent-host:turn-1:history:${kind}`,
            kind: kind as SettleTurnTailMutation['operation']['kind'],
            ...(variant ? { variant } : {}),
          },
        }),
      ).toThrowError('Turn history settlement operation is invalid.');
      expect(settleTurnTail).not.toHaveBeenCalled();
    },
  );

  it('emits turn.settlement Flight Recorder events for accepted and rejected settlements', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mavis-settlement-flight-'));
    const tracePath = path.join(dir, 'flight.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: tracePath });
    try {
      const { store } = createStore();
      await store.settleTurnTail({
        kind: 'settle-turn-tail',
        sessionId: 'session-flight',
        turnId: 'turn-flight-1',
        mode: 'network',
        approvedContent: '',
        operation: {
          id: 'agent-host:turn-flight-1:history:network-reconcile',
          kind: 'network-reconcile',
          variant: 'network',
        },
      });
      expect(() =>
        store.settleTurnTail({
          kind: 'settle-turn-tail',
          sessionId: 'session-flight',
          turnId: 'turn-flight-2',
          mode: 'safety',
          approvedContent: '',
          operation: {
            id: 'agent-host:turn-flight-2:history:network-reconcile',
            kind: 'network-reconcile',
          },
        }),
      ).toThrowError('Turn history settlement operation is invalid.');

      const events = readFileSync(tracePath, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              kind: string;
              sessionId?: string;
              turnId?: string;
              data: Record<string, unknown>;
            },
        )
        .filter((ev) => ev.kind === 'turn.settlement');

      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        kind: 'turn.settlement',
        sessionId: 'session-flight',
        turnId: 'turn-flight-1',
        data: { mode: 'network', variant: 'network', accepted: true },
      });
      expect(events[1]).toMatchObject({
        kind: 'turn.settlement',
        sessionId: 'session-flight',
        turnId: 'turn-flight-2',
        data: { mode: 'safety', accepted: false, reason: 'invalid_settlement_operation' },
      });
    } finally {
      _initFlightRecorderForTests({});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
