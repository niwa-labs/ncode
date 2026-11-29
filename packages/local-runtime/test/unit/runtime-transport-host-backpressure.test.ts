import { describe, expect, it, vi } from 'vitest';

import {
  createRuntimeTransportHost,
  type RuntimeTransportServerFrame,
} from '../../src/transport/runtime-transport-host.js';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('createRuntimeTransportHost output capacity backpressure and framing', () => {
  it('slices large finite responses to maxFrameBytes and awaits waitForOutputCapacity between slices', async () => {
    const frames: RuntimeTransportServerFrame[] = [];
    const gates: Array<ReturnType<typeof createDeferred<void>>> = [];
    const waitForOutputCapacity = vi.fn(async (signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      const gate = createDeferred<void>();
      gates.push(gate);
      await gate.promise;
    });

    const payload = new Uint8Array(150_000);
    for (let index = 0; index < payload.byteLength; index += 1) {
      payload[index] = index % 251;
    }

    const host = createRuntimeTransportHost({
      maxFrameBytes: 64 * 1024,
      coalesceIntervalMs: 0,
      waitForOutputCapacity,
      handleRequest: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(payload);
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'application/octet-stream' } },
        ),
      post: (frame) => frames.push(frame),
    });

    host.handleFrame({
      type: 'request',
      id: 'req-1',
      method: 'GET',
      url: '/mavis/api/v1/sessions/s1/messages',
      headers: {},
    });

    // Gate 1: before reading the body. While parked on wire capacity, blockingRequestCount is 0.
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    expect(host.inFlightCount()).toBe(1);
    expect(host.blockingRequestCount()).toBe(0);
    gates[0]!.resolve();

    // Slice 1 (64 KiB) emitted, then Gate 2 blocks before slice 2.
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    expect(frames.filter((frame) => frame.type === 'stream-chunk')).toHaveLength(1);
    expect(host.blockingRequestCount()).toBe(0);
    gates[1]!.resolve();

    // Slice 2 (64 KiB) emitted, then Gate 3 blocks before slice 3.
    await vi.waitFor(() => expect(gates).toHaveLength(3));
    expect(frames.filter((frame) => frame.type === 'stream-chunk')).toHaveLength(2);
    gates[2]!.resolve();

    // Gate 4: before next reader.read() that returns done=true.
    await vi.waitFor(() => expect(gates).toHaveLength(4));
    gates[3]!.resolve();

    await vi.waitFor(() =>
      expect(frames.some((frame) => frame.type === 'stream-done')).toBe(true),
    );

    const chunkFrames = frames.filter(
      (frame): frame is Extract<RuntimeTransportServerFrame, { type: 'stream-chunk' }> =>
        frame.type === 'stream-chunk',
    );
    expect(chunkFrames.map((frame) => frame.payload.byteLength)).toEqual([
      65_536,
      65_536,
      150_000 - 131_072,
    ]);
    const reassembled = new Uint8Array(
      chunkFrames.reduce((sum, frame) => sum + frame.payload.byteLength, 0),
    );
    let offset = 0;
    for (const frame of chunkFrames) {
      reassembled.set(frame.payload, offset);
      offset += frame.payload.byteLength;
    }
    expect(reassembled).toEqual(payload);
    expect(host.inFlightCount()).toBe(0);
    expect(host.blockingRequestCount()).toBe(0);
    host.close();
  });

  it('excludes GET text/event-stream requests from blockingRequestCount while counting active finite requests', async () => {
    const frames: RuntimeTransportServerFrame[] = [];
    const finishFinite = createDeferred<Response>();
    let sseStarted = false;

    const host = createRuntimeTransportHost({
      coalesceIntervalMs: 0,
      handleRequest: async (request) => {
        if (request.url.includes('/events')) {
          sseStarted = true;
          return new Response(
            new ReadableStream({
              start() {
                // Keep stream open until host closes.
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return finishFinite.promise;
      },
      post: (frame) => frames.push(frame),
    });

    host.handleFrame({
      type: 'request',
      id: 'sse-1',
      method: 'GET',
      url: '/mavis/api/v1/events',
      headers: {},
    });
    await vi.waitFor(() => expect(sseStarted).toBe(true));
    await vi.waitFor(() =>
      expect(frames.some((frame) => frame.type === 'response-start' && frame.id === 'sse-1')).toBe(
        true,
      ),
    );
    expect(host.inFlightCount()).toBe(1);
    expect(host.blockingRequestCount()).toBe(0);

    host.handleFrame({
      type: 'request',
      id: 'rpc-1',
      method: 'POST',
      url: '/mavis/api/v1/sessions',
      headers: {},
    });
    expect(host.inFlightCount()).toBe(2);
    expect(host.blockingRequestCount()).toBe(1);

    finishFinite.resolve(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await vi.waitFor(() =>
      expect(frames.some((frame) => frame.type === 'stream-done' && frame.id === 'rpc-1')).toBe(
        true,
      ),
    );
    expect(host.inFlightCount()).toBe(1);
    expect(host.blockingRequestCount()).toBe(0);

    host.close();
  });
});
