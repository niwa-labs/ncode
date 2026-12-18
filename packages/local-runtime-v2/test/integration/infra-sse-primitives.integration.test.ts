import { describe, expect, it } from 'vitest';

describe('transport-neutral SSE primitives', () => {
  it('deduplicates ring identities and reports cursor eviction', async () => {
    const { BoundedRing } = await loadSsePrimitives();
    const ring = new BoundedRing({
      maxItems: 2,
      maxBytes: 10,
      cursorScope: 'test',
      cursorEpoch: 'epoch-a',
    });

    expect(ring.append({ identity: 'a', value: 'aa' })).toMatchObject({
      appended: true,
      cursor: cursor(1),
    });
    expect(ring.append({ identity: 'a', value: 'ignored' })).toMatchObject({
      appended: false,
      cursor: cursor(1),
    });
    ring.append({ identity: 'b', value: 'bbb' });
    ring.append({ identity: 'c', value: 'cccc' });

    expect(ring.replay(cursor(1))).toEqual({
      status: 'ok',
      entries: [
        expect.objectContaining({ cursor: cursor(2), value: 'bbb' }),
        expect.objectContaining({ cursor: cursor(3), value: 'cccc' }),
      ],
    });
    expect(ring.replay(cursor(0))).toEqual({ status: 'evicted', entries: [] });
    expect(ring.replay(cursor(4))).toEqual({ status: 'invalid-cursor', entries: [] });
  });

  it('marks an oversized unretained frame as a replay gap', async () => {
    const { BoundedRing } = await loadSsePrimitives();
    const ring = new BoundedRing({
      maxItems: 5,
      maxBytes: 3,
      cursorScope: 'test',
      cursorEpoch: 'epoch-a',
    });
    ring.append({ identity: 'a', value: 'aa' });

    expect(ring.append({ identity: 'large', value: 'too-large' })).toMatchObject({
      cursor: cursor(2),
      retained: false,
    });
    expect(ring.replay(cursor(1))).toEqual({ status: 'evicted', entries: [] });
    expect(ring.replay(cursor(2))).toEqual({ status: 'ok', entries: [] });
  });

  it('rejects cursors from another epoch or scope', async () => {
    const { BoundedRing } = await loadSsePrimitives();
    const first = new BoundedRing({ cursorScope: 'session-a', cursorEpoch: 'epoch-a' });
    const second = new BoundedRing({ cursorScope: 'session-a', cursorEpoch: 'epoch-b' });
    const other = new BoundedRing({ cursorScope: 'session-b', cursorEpoch: 'epoch-a' });
    const firstCursor = first.append({ identity: 'first', value: 'one' }).cursor;
    const secondCursor = second.append({ identity: 'second', value: 'two' }).cursor;
    const otherCursor = other.append({ identity: 'other', value: 'three' }).cursor;

    expect(first.replay(secondCursor)).toEqual({ status: 'invalid-cursor', entries: [] });
    expect(first.replay(otherCursor)).toEqual({ status: 'invalid-cursor', entries: [] });
    expect(first.replay('1')).toEqual({ status: 'invalid-cursor', entries: [] });
    const nextCursor = first.append({ identity: 'next', value: 'next' }).cursor;
    expect(first.isAfter(nextCursor, firstCursor)).toBe(true);
    expect(first.isAfter(secondCursor, firstCursor)).toBe(false);
  });

  it('closes only the item-overflowed subscriber while another subscriber continues', async () => {
    const { SubscriberRegistry } = await loadSsePrimitives();
    const registry = new SubscriberRegistry({ maxItems: 2, maxBytes: 20 });
    const slow = registry.subscribe();
    const fast = registry.subscribe({ maxItems: 4 });

    registry.publish('one');
    registry.publish('two');
    expect(await fast.next()).toEqual({ done: false, value: 'one' });
    registry.publish('three');

    await expect(slow.next()).rejects.toMatchObject({
      name: 'SubscriberOverflowError',
      droppedItems: 3,
    });
    await expect(fast.next()).resolves.toEqual({ done: false, value: 'two' });
    await expect(fast.next()).resolves.toEqual({ done: false, value: 'three' });
  });

  it('closes only the byte-overflowed subscriber and keeps publish non-blocking', async () => {
    const { SubscriberRegistry } = await loadSsePrimitives();
    const registry = new SubscriberRegistry({ maxItems: 10, maxBytes: 20 });
    const slow = registry.subscribe({ maxBytes: 5 });
    const fast = registry.subscribe();

    registry.publish('aaa');
    registry.publish('bbb');

    await expect(slow.next()).rejects.toMatchObject({
      name: 'SubscriberOverflowError',
      droppedItems: 2,
      droppedBytes: 6,
    });
    await expect(fast.next()).resolves.toEqual({ done: false, value: 'aaa' });
    await expect(fast.next()).resolves.toEqual({ done: false, value: 'bbb' });
  });

  it('filters buffered values when a reservation binds to one turn', async () => {
    const { SubscriberRegistry } = await loadSsePrimitives();
    const registry = new SubscriberRegistry();
    const subscription = registry.subscribe();
    registry.publish({ turnId: 'turn-a', data: 'first' });
    registry.publish({ turnId: 'turn-b', data: 'other' });

    subscription.setFilter((frame: { turnId: string }) => frame.turnId === 'turn-a');
    await expect(subscription.next()).resolves.toEqual({
      done: false,
      value: { turnId: 'turn-a', data: 'first' },
    });
    subscription.close();
    await expect(subscription.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it('gracefully completes after draining queued values while close still cancels immediately', async () => {
    const { SubscriberRegistry } = await loadSsePrimitives();
    const registry = new SubscriberRegistry();
    const completed = registry.subscribe();
    registry.publish('one');
    registry.publish('two');

    (completed as typeof completed & { complete(): void }).complete();
    registry.publish('late');

    await expect(completed.next()).resolves.toEqual({ done: false, value: 'one' });
    await expect(completed.next()).resolves.toEqual({ done: false, value: 'two' });
    await expect(completed.next()).resolves.toEqual({ done: true, value: undefined });

    const cancelled = registry.subscribe();
    registry.publish('discarded');
    cancelled.close();
    await expect(cancelled.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it('passes a stable entries view to evictionPolicy without shallow-cloning on every append', async () => {
    const { BoundedRing } = await loadSsePrimitives();
    const seenArrays: Array<readonly unknown[]> = [];
    const ring = new BoundedRing(
      { maxItems: 64, maxBytes: 4096, cursorScope: 'test', cursorEpoch: 'epoch-a' },
      (snapshot: { readonly entries: readonly { readonly identity: string }[] }) => {
        seenArrays.push(snapshot.entries);
        return snapshot.entries.length > 4 ? snapshot.entries.length - 4 : 0;
      },
    );

    for (let index = 1; index <= 6; index += 1) {
      ring.append({ identity: `f-${index}`, value: `payload-${index}` });
    }

    expect(seenArrays.length).toBeGreaterThanOrEqual(6);
    // Consecutive retention checks must reuse the ring's backing array view rather than
    // allocating `[...this.entries]` on every append.
    expect(new Set(seenArrays).size).toBe(1);
    expect(
      ring.replay(cursor(2)).entries.map((entry: { readonly identity: string }) => entry.identity),
    ).toEqual([
      'f-3',
      'f-4',
      'f-5',
      'f-6',
    ]);
  });

  it('evicts a policy-selected prefix with consistent cursor and byte accounting', async () => {
    const { BoundedRing } = await loadSsePrimitives();
    const ring = new BoundedRing(
      { maxItems: 8, maxBytes: 25, cursorScope: 'test', cursorEpoch: 'epoch-a' },
      (snapshot: { readonly entries: readonly { readonly identity: string }[] }) =>
        snapshot.entries.length > 4 ? 2 : 0,
    );

    for (const identity of ['a', 'b', 'c', 'd', 'e']) {
      ring.append({ identity, value: identity, byteSize: 5 });
    }

    // The fifth frame crosses the policy threshold, so the two oldest entries
    // leave as one prefix and the dropped cursor watermark lands on 'b'.
    expect(ring.replay(cursor(1))).toEqual({ status: 'evicted', entries: [] });
    expect(
      ring.replay(cursor(2)).entries.map((entry: { readonly identity: string }) => entry.identity),
    ).toEqual(['c', 'd', 'e']);

    // Retained bytes must drop with the evicted prefix: 15 retained + 5 new bytes
    // stays within the 25-byte bound instead of evicting 'e' on stale accounting.
    expect(ring.append({ identity: 'f', value: 'f', byteSize: 5 })).toMatchObject({
      appended: true,
      retained: true,
      evictedCount: 0,
    });
    expect(
      ring.replay(cursor(2)).entries.map((entry: { readonly identity: string }) => entry.identity),
    ).toEqual(['c', 'd', 'e', 'f']);
  });

  it('clamps an oversized policy count and re-appends identities after a prefix eviction', async () => {
    const { BoundedRing } = await loadSsePrimitives();
    const ring = new BoundedRing(
      { maxItems: 10, maxBytes: 100, cursorScope: 'test', cursorEpoch: 'epoch-a' },
      (snapshot: { readonly entries: readonly unknown[] }) =>
        snapshot.entries.length > 2 ? 99 : 0,
    );

    for (const identity of ['a', 'b', 'c']) ring.append({ identity, value: identity });

    // 99 is clamped to the three retained entries, so every identity is evicted
    // and its cursor watermark lands on the last evicted entry.
    expect(ring.replay(cursor(2))).toEqual({ status: 'evicted', entries: [] });
    expect(ring.replay(cursor(3))).toEqual({ status: 'ok', entries: [] });

    // Evicted identities are forgotten, so appending 'a' again creates a fresh entry.
    expect(ring.append({ identity: 'a', value: 'again' })).toMatchObject({
      appended: true,
      retained: true,
      evictedCount: 0,
      cursor: cursor(4),
    });
    expect(
      ring.replay(cursor(3)).entries.map((entry: { readonly identity: string }) => entry.identity),
    ).toEqual(['a']);
  });
});

async function loadSsePrimitives() {
  const specifier = '../../src/infra/sse/index.js';
  return import(specifier);
}

function cursor(sequence: number): string {
  return `sse1:test:epoch-a:${sequence}`;
}
