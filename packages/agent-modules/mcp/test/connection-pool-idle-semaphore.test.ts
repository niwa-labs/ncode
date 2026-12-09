import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpConnectionPool } from '../src/runtime/connection-pool.js';
import type {
  McpConnection,
  McpToolCallResult,
  McpToolInfo,
  ResolvedMcpServer,
} from '../src/runtime/types.js';

function stubLookup(server: ResolvedMcpServer): { getResolvedServer: () => ResolvedMcpServer } {
  return { getResolvedServer: () => server };
}

describe('McpConnectionPool — busy idle eviction & semaphore lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not evict a busy connection during idle cleanup and updates lastUsed on completion', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const server: ResolvedMcpServer = {
      name: 'slow-server',
      enabled: true,
      transport: { type: 'http', url: 'https://example.invalid/mcp' },
      timeout: 600_000,
    };
    const pool = new McpConnectionPool(stubLookup(server), {
      idleTimeoutMs: 1_000,
      maxConcurrency: 1,
    });

    let closeCount = 0;
    let resolveToolCall: ((value: McpToolCallResult) => void) | undefined;
    const fakeClient = {
      async callTool(): Promise<McpToolCallResult> {
        return new Promise<McpToolCallResult>((resolve) => {
          resolveToolCall = resolve;
        });
      },
      async close(): Promise<void> {
        closeCount += 1;
      },
    };
    const key = JSON.stringify(['slow-server', null]);
    const conn: McpConnection = {
      key,
      name: 'slow-server',
      state: 'connected',
      client: fakeClient as unknown as McpConnection['client'],
      transport: null,
      tools: [] as McpToolInfo[],
      lastUsed: Date.now(),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (pool as any).connections.set(key, conn);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (pool as any).connectionServerNames.set(key, 'slow-server');

    const callPromise = pool.callTool('slow-server', 'long_op', {});
    await Promise.resolve();
    await Promise.resolve();
    expect(pool.getStats('slow-server').active).toBe(1);

    // Advance well past idleTimeoutMs while the tool call is still in flight.
    vi.advanceTimersByTime(10_000);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (pool as any).cleanupIdleConnections();
    await Promise.resolve();

    expect(closeCount).toBe(0);
    expect(conn.state).toBe('connected');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((pool as any).connections.has(key)).toBe(true);

    // Completing the call must refresh lastUsed to completion time.
    const completionTime = Date.now();
    resolveToolCall?.({ content: [{ type: 'text', text: 'done' }] });
    await callPromise;
    expect(conn.lastUsed).toBe(completionTime);

    // Immediately after completion (before idleTimeoutMs elapses again), still NOT evicted.
    vi.advanceTimersByTime(500);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (pool as any).cleanupIdleConnections();
    await Promise.resolve();
    expect(closeCount).toBe(0);

    // Once idleTimeoutMs passes after completion, the idle connection IS evicted.
    vi.advanceTimersByTime(600);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (pool as any).cleanupIdleConnections();
    await Promise.resolve();
    await Promise.resolve();
    expect(closeCount).toBe(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((pool as any).connections.has(key)).toBe(false);

    await pool.shutdown();
  });

  it('preserves semaphore serialization across disconnect while waiters are queued and cleans up once idle', async () => {
    const server: ResolvedMcpServer = {
      name: 'serial-server',
      enabled: true,
      transport: { type: 'http', url: 'https://example.invalid/mcp' },
    };
    const pool = new McpConnectionPool(stubLookup(server), { maxConcurrency: 1 });
    const key = JSON.stringify(['serial-server', null]);

    let activeCalls = 0;
    let peakActiveCalls = 0;
    const pendingResolvers: Array<() => void> = [];
    let connectCount = 0;

    const makeConnection = (): McpConnection => {
      connectCount += 1;
      const fakeClient = {
        async callTool(): Promise<McpToolCallResult> {
          activeCalls += 1;
          peakActiveCalls = Math.max(peakActiveCalls, activeCalls);
          return new Promise<McpToolCallResult>((resolve) => {
            pendingResolvers.push(() => {
              activeCalls -= 1;
              resolve({ content: [{ type: 'text', text: `ok-${connectCount}` }] });
            });
          });
        },
        async close(): Promise<void> {},
      };
      return {
        key,
        name: 'serial-server',
        state: 'connected',
        client: fakeClient as unknown as McpConnection['client'],
        transport: null,
        tools: [] as McpToolInfo[],
        lastUsed: Date.now(),
      };
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (pool as any).doConnect = async () => makeConnection();

    // Start call 1 (acquires sole permit and enters client.callTool) and queue call 2 on the semaphore.
    const call1 = pool.callTool('serial-server', 'op', {});
    await vi.waitFor(() => expect(activeCalls).toBe(1));
    const call2 = pool.callTool('serial-server', 'op', {});
    await vi.waitFor(() =>
      expect(pool.getStats('serial-server')).toMatchObject({ active: 1, pending: 1 }),
    );

    // Disconnect mid-flight while call 1 is active and call 2 is queued.
    await pool.disconnect('serial-server');

    // A 3rd concurrent caller must share the SAME busy semaphore (never bypass maxConcurrency=1).
    const call3 = pool.callTool('serial-server', 'op', {});
    await vi.waitFor(() =>
      expect(pool.getStats('serial-server')).toMatchObject({ active: 1, pending: 2 }),
    );
    expect(peakActiveCalls).toBe(1);

    // Drain calls 1, 2, 3 sequentially.
    pendingResolvers.shift()?.();
    await call1;
    await vi.waitFor(() => expect(pendingResolvers).toHaveLength(1));
    expect(peakActiveCalls).toBe(1);

    pendingResolvers.shift()?.();
    await call2;
    await vi.waitFor(() => expect(pendingResolvers).toHaveLength(1));
    expect(peakActiveCalls).toBe(1);

    // Disconnect again so after call 3 completes no connection remains cached;
    // releasing the last permit must clean up the semaphore map entry.
    await pool.disconnect('serial-server');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((pool as any).semaphores.has(key)).toBe(true);

    pendingResolvers.shift()?.();
    await call3;
    expect(peakActiveCalls).toBe(1);
    expect(pool.getStats('serial-server')).toMatchObject({ active: 0, pending: 0 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((pool as any).semaphores.has(key)).toBe(false);

    await pool.shutdown();
  });
});
