import type { StreamFn } from '@earendil-works/pi-agent-core';
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Message,
  Model,
} from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import {
  MediaRejectionRegistry,
  fingerprintMedia,
  withMediaRejectionRetry,
} from '../../../src/pi-turn-runner/media-rejection-retry.js';
import { PiTurnMetrics } from '../../../src/pi-turn-runner/metrics.js';
import {
  MAX_VIDEOS_PER_REQUEST,
  detectVideoContainerProblem,
  validateRequestVideos,
} from '../../../src/pi-turn-runner/video-container.js';

const MODEL = {
  id: 'MiniMax-M2.5',
  name: 'MiniMax-M2.5',
  api: 'anthropic-messages',
  provider: 'minimax',
  baseUrl: 'https://api.example/anthropic',
  reasoning: false,
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 1024,
} as Model<any>;

function assistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 1,
    ...overrides,
  };
}

function fakeStream(
  events: readonly AssistantMessageEvent[],
  final: AssistantMessage,
): AssistantMessageEventStream {
  return {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          const event = events[index];
          index += 1;
          return event ? { value: event, done: false } : { value: undefined, done: true };
        },
      };
    },
    result: async () => final,
  } as AssistantMessageEventStream;
}

function errorStream(errorMessage: string): AssistantMessageEventStream {
  const errMsg = assistantMessage({ content: [], stopReason: 'error', errorMessage });
  return fakeStream(
    [
      { type: 'start', partial: errMsg },
      { type: 'error', reason: 'error', error: errMsg },
    ],
    errMsg,
  );
}

function okStream(text = 'recovered'): AssistantMessageEventStream {
  const partial = assistantMessage({ content: [] });
  const final = assistantMessage({ content: [{ type: 'text', text }] });
  return fakeStream(
    [
      { type: 'start', partial },
      { type: 'text_start', contentIndex: 0, partial },
      { type: 'text_delta', contentIndex: 0, delta: text, partial: final },
      { type: 'text_end', contentIndex: 0, content: text, partial: final },
      { type: 'done', reason: 'stop', message: final },
    ],
    final,
  );
}

async function drain(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
  const out: AssistantMessageEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

function makeIsoBox(type: string, payload: Buffer): Buffer {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 'latin1');
  payload.copy(out, 8);
  return out;
}

function makeFullBox(type: string, flags: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(flags & 0x00ffffff, 0);
  return makeIsoBox(type, Buffer.concat([header, payload]));
}

function buildMinimalMp4(options: {
  readonly handler?: string;
  readonly sampleCount?: number;
  readonly sampleData?: Buffer;
  readonly sampleOffsetOverride?: number;
  readonly codec?: 'avc1' | 'mp4v';
}): Buffer {
  const ftyp = makeIsoBox('ftyp', Buffer.from('isom\x00\x00\x02\x00isom', 'latin1'));
  const handler = options.handler ?? 'vide';
  const sampleCount = options.sampleCount ?? 1;
  const sampleData =
    options.sampleData ?? Buffer.from([0x00, 0x00, 0x00, 0x02, 0x65, 0x88]); // 4-byte len + IDR NAL (type 5)

  const hdlrPayload = Buffer.alloc(20);
  hdlrPayload.write(handler, 4, 'latin1');
  const hdlr = makeFullBox('hdlr', 0, hdlrPayload);

  const drefUrl = makeFullBox('url ', 1, Buffer.alloc(0));
  const drefCount = Buffer.alloc(4);
  drefCount.writeUInt32BE(1, 0);
  const dinf = makeIsoBox('dinf', makeFullBox('dref', 0, Buffer.concat([drefCount, drefUrl])));

  const codec = options.codec ?? 'avc1';
  const avcC = makeIsoBox('avcC', Buffer.from([1, 0x42, 0, 0x1e, 0xff])); // lengthSizeMinusOne = 3 -> 4 bytes
  const visualEntry = makeIsoBox(codec, Buffer.concat([Buffer.alloc(78), avcC]));
  const stsdCount = Buffer.alloc(4);
  stsdCount.writeUInt32BE(1, 0);
  const stsd = makeFullBox('stsd', 0, Buffer.concat([stsdCount, visualEntry]));

  const stszBody = Buffer.alloc(8 + sampleCount * 4);
  stszBody.writeUInt32BE(0, 0);
  stszBody.writeUInt32BE(sampleCount, 4);
  for (let i = 0; i < sampleCount; i += 1) {
    stszBody.writeUInt32BE(sampleData.length, 8 + i * 4);
  }
  const stsz = makeFullBox('stsz', 0, stszBody);

  const stscBody = Buffer.alloc(16);
  stscBody.writeUInt32BE(1, 0);
  stscBody.writeUInt32BE(1, 4);
  stscBody.writeUInt32BE(Math.max(1, sampleCount), 8);
  stscBody.writeUInt32BE(1, 12);
  const stsc = makeFullBox('stsc', 0, stscBody);

  const buildWithOffset = (offset: number): Buffer => {
    const stcoBody = Buffer.alloc(8);
    stcoBody.writeUInt32BE(1, 0);
    stcoBody.writeUInt32BE(offset, 4);
    const stco = makeFullBox('stco', 0, stcoBody);
    const stbl = makeIsoBox('stbl', Buffer.concat([stsd, stsz, stsc, stco]));
    const minf = makeIsoBox('minf', Buffer.concat([dinf, stbl]));
    const mdia = makeIsoBox('mdia', Buffer.concat([hdlr, minf]));
    const trak = makeIsoBox('trak', mdia);
    const moov = makeIsoBox('moov', trak);
    const mdat = makeIsoBox('mdat', sampleData);
    return Buffer.concat([ftyp, moov, mdat]);
  };

  const probe = buildWithOffset(0);
  const realOffset = options.sampleOffsetOverride ?? probe.length - sampleData.length;
  return buildWithOffset(realOffset);
}

describe('MediaRejectionRegistry and fingerprintMedia', () => {
  it('enforces LRU eviction and promotes entries on hit', () => {
    const registry = new MediaRejectionRegistry(2);
    registry.record('m', 'a', { verdict: 'accepted' });
    registry.record('m', 'b', { verdict: 'rejected', error: 'bad' });
    // Promote 'a' so 'b' becomes LRU
    expect(registry.verdict('m', 'a')).toEqual({ verdict: 'accepted' });
    registry.record('m', 'c', { verdict: 'accepted' });
    expect(registry.verdict('m', 'b')).toBeUndefined();
    expect(registry.verdict('m', 'a')).toEqual({ verdict: 'accepted' });
    expect(registry.verdict('m', 'c')).toEqual({ verdict: 'accepted' });
  });

  it('hashes full small payloads and head/mid/tail slices for large payloads', () => {
    const small = 'A'.repeat(1024);
    expect(fingerprintMedia(small, 'image/png')).toBe(fingerprintMedia(small, 'IMAGE/PNG'));
    expect(fingerprintMedia(small, 'image/png')).not.toBe(fingerprintMedia(small, 'image/jpeg'));

    const largeA = 'A'.repeat(260_000);
    const largeB = `${'A'.repeat(70_000)}B${'A'.repeat(189_999)}`; // between head and mid slice
    expect(fingerprintMedia(largeA, 'video/mp4')).toBe(fingerprintMedia(largeB, 'video/mp4'));
    const largeMidChanged = `${'A'.repeat(130_000)}B${'A'.repeat(129_999)}`;
    expect(fingerprintMedia(largeA, 'video/mp4')).not.toBe(
      fingerprintMedia(largeMidChanged, 'video/mp4'),
    );
  });
});

describe('withMediaRejectionRetry', () => {
  it('retries without rejected media, updates LRU, and omits offender up front on next call', async () => {
    const registry = new MediaRejectionRegistry();
    const logger = { warn: vi.fn() };
    const beforeResend = vi.fn();
    const seenMessages: Message[][] = [];
    const inner: StreamFn = (async (_model, context) => {
      seenMessages.push(context.messages);
      const hasBadVideo = context.messages.some(
        (m) =>
          Array.isArray(m.content) &&
          m.content.some((b) => b.type === 'image' && b.data === 'BAD_VIDEO_DATA'),
      );
      if (hasBadVideo) {
        return errorStream('invalid params, video decode failed (2013)');
      }
      return okStream('clean');
    }) as StreamFn;

    const wrapped = withMediaRejectionRetry(inner, {
      logger,
      sessionId: 's1',
      turnId: 't1',
      registry,
      beforeResend,
    });

    const context = {
      systemPrompt: 'sys',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'check' },
            { type: 'image', data: 'GOOD_IMG', mimeType: 'image/png' },
            { type: 'image', data: 'BAD_VIDEO_DATA', mimeType: 'video/mp4' },
          ],
          timestamp: 1,
        },
      ],
    } as Parameters<StreamFn>[1];

    const stream1 = await wrapped(MODEL, context);
    const events1 = await drain(stream1);
    expect(events1.at(-1)?.type).toBe('done');
    expect(seenMessages).toHaveLength(2);
    expect(beforeResend).toHaveBeenCalledTimes(1);
    expect(
      (seenMessages[1]![0]!.content as Array<{ type: string; text?: string }>)[2],
    ).toMatchObject({
      type: 'text',
      text: expect.stringContaining('[video omitted: the model provider rejected the request'),
    });

    // Second request with the same bad video omits it up front (only 1 provider call)
    const stream2 = await wrapped(MODEL, context);
    const events2 = await drain(stream2);
    expect(events2.at(-1)?.type).toBe('done');
    expect(seenMessages).toHaveLength(3);
    expect(
      (seenMessages[2]![0]!.content as Array<{ type: string; text?: string }>)[2],
    ).toMatchObject({
      type: 'text',
      text: expect.stringContaining('rejected an earlier request'),
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'outbound_rejected_media_omitted',
        omitted_video_count: 1,
        omitted_image_count: 0,
      }),
      expect.any(String),
    );
  });

  it('recovers from media count limit errors and remembers the limit for future calls', async () => {
    const registry = new MediaRejectionRegistry();
    const logger = { warn: vi.fn() };
    const seenVideoCounts: number[] = [];
    const inner: StreamFn = (async (_model, context) => {
      const videos = context.messages.flatMap((m) =>
        Array.isArray(m.content)
          ? m.content.filter((b) => b.type === 'image' && b.mimeType === 'video/mp4')
          : [],
      );
      seenVideoCounts.push(videos.length);
      if (videos.length > 1) {
        return errorStream('the num of videos is larger than the limit: 1');
      }
      return okStream('accepted');
    }) as StreamFn;

    const wrapped = withMediaRejectionRetry(inner, {
      logger,
      sessionId: 's1',
      turnId: 't1',
      registry,
    });

    const context = {
      systemPrompt: 'sys',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', data: 'VID_1', mimeType: 'video/mp4' },
            { type: 'image', data: 'VID_2', mimeType: 'video/mp4' },
          ],
          timestamp: 1,
        },
      ],
    } as Parameters<StreamFn>[1];

    const s1 = await wrapped(MODEL, context);
    expect((await drain(s1)).at(-1)?.type).toBe('done');
    expect(seenVideoCounts).toEqual([2, 1]);
    expect(registry.countLimit('minimax/MiniMax-M2.5', 'video')).toBe(1);

    const s2 = await wrapped(MODEL, context);
    expect((await drain(s2)).at(-1)?.type).toBe('done');
    expect(seenVideoCounts).toEqual([2, 1, 1]);
  });

  it('escalates cumulative content plans (newest -> all primary -> all) and delivers first failure if unrecovered', async () => {
    const registry = new MediaRejectionRegistry();
    const logger = { warn: vi.fn() };
    const omittedCounts: number[] = [];
    const inner: StreamFn = (async (_model, context) => {
      const blocks = context.messages[0]!.content as Array<{ type: string; text?: string }>;
      omittedCounts.push(blocks.filter((b) => b.type === 'text').length);
      return errorStream(
        omittedCounts.length === 1
          ? 'invalid params, 410 (2013)'
          : 'invalid params, 500 (2013)',
      );
    }) as StreamFn;

    const wrapped = withMediaRejectionRetry(inner, {
      logger,
      sessionId: 's1',
      turnId: 't1',
      registry,
    });

    const context = {
      systemPrompt: 'sys',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', data: 'IMG_1', mimeType: 'image/png' },
            { type: 'image', data: 'IMG_2', mimeType: 'image/png' },
            { type: 'image', data: 'VID_1', mimeType: 'video/mp4' },
          ],
          timestamp: 1,
        },
      ],
    } as Parameters<StreamFn>[1];

    const stream = await wrapped(MODEL, context);
    const events = await drain(stream);
    // Attempt 0 (0 omitted) -> Retry 1 (1 omitted: newest image) -> Retry 2 (2 omitted: all images) -> Retry 3 (3 omitted: all)
    expect(omittedCounts).toEqual([0, 1, 2, 3]);
    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent?.type === 'error' ? errorEvent.error.errorMessage : undefined).toBe(
      'invalid params, 410 (2013)',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'llm_media_rejection_unrecovered', retries: 3 }),
      expect.any(String),
    );
  });
});

describe('pure-JS video-container validator and 20-video ceiling', () => {
  it('detects damaged/non-media/audio-only/empty/unreadable/no-keyframe containers and accepts valid MP4 + Matroska', () => {
    expect(detectVideoContainerProblem(Buffer.from('123'))).toBe('too_small');
    expect(detectVideoContainerProblem(Buffer.from('<html>404 Not Found</html>'))).toBe(
      'not_a_media_container',
    );
    expect(
      detectVideoContainerProblem(makeIsoBox('ftyp', Buffer.from('isom\x00\x00\x02\x00isom'))),
    ).toBe('missing_moov');
    expect(detectVideoContainerProblem(buildMinimalMp4({ handler: 'soun' }))).toBe(
      'no_video_track',
    );
    expect(detectVideoContainerProblem(buildMinimalMp4({ sampleCount: 0 }))).toBe(
      'no_video_frames',
    );
    expect(detectVideoContainerProblem(buildMinimalMp4({ sampleOffsetOverride: 999_999 }))).toBe(
      'unreadable_first_sample',
    );
    // Non-IDR P-slice (NAL type 1, first_mb_in_slice=0 (1), slice_type=0 (1) -> 0b11000000 = 0xc0)
    expect(
      detectVideoContainerProblem(
        buildMinimalMp4({ sampleData: Buffer.from([0x00, 0x00, 0x00, 0x02, 0x41, 0xc0]) }),
      ),
    ).toBe('no_keyframe');
    // Valid AVC IDR keyframe MP4
    expect(detectVideoContainerProblem(buildMinimalMp4({}))).toBeUndefined();
    // Recognized Matroska/WebM magic
    expect(
      detectVideoContainerProblem(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04])),
    ).toBeUndefined();
  });

  it('replaces broken videos and enforces the 20-video ceiling keeping the newest 20', () => {
    const validBase64 = buildMinimalMp4({}).toString('base64');
    const brokenBase64 = Buffer.from('<html>broken download</html>').toString('base64');
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'image', data: brokenBase64, mimeType: 'video/mp4' },
          ...Array.from({ length: MAX_VIDEOS_PER_REQUEST + 2 }, () => ({
            type: 'image' as const,
            data: validBase64,
            mimeType: 'video/mp4',
          })),
        ],
        timestamp: 1,
      },
    ];
    const result = validateRequestVideos(messages);
    expect(result.brokenCount).toBe(1);
    expect(result.limitedCount).toBe(2);
    expect(result.containerProblems).toEqual({ not_a_media_container: 1 });
    const blocks = result.messages[0]!.content as Array<{ type: string; text?: string }>;
    expect(blocks[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('[video omitted: the file content is not a video format'),
    });
    expect(blocks[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(
        `[Earlier video omitted: the model provider accepts at most ${MAX_VIDEOS_PER_REQUEST} videos per request`,
      ),
    });
    expect(blocks[2]).toMatchObject({ type: 'text' });
    expect(blocks.slice(3).every((b) => b.type === 'image')).toBe(true);
  });

  it('terminates safely on malformed MP4 box sizes (0, 1, truncated extended header, and tiny boxes)', () => {
    // Top-level box with size=0 (extends to EOF) and no moov
    const zeroSizeFtyp = Buffer.alloc(16);
    zeroSizeFtyp.writeUInt32BE(0, 0);
    zeroSizeFtyp.write('ftyp', 4, 'latin1');
    expect(detectVideoContainerProblem(zeroSizeFtyp)).toBe('missing_moov');

    // Top-level box with size=1 and truncated extended header (< 16 bytes)
    const truncatedExt = Buffer.alloc(12);
    truncatedExt.writeUInt32BE(1, 0);
    truncatedExt.write('ftyp', 4, 'latin1');
    expect(detectVideoContainerProblem(truncatedExt)).toBe('missing_moov');

    // Top-level box with size=1 and extendedSize=0 (invalid < 16)
    const zeroExt = Buffer.alloc(16);
    zeroExt.writeUInt32BE(1, 0);
    zeroExt.write('ftyp', 4, 'latin1');
    zeroExt.writeBigUInt64BE(0n, 8);
    expect(detectVideoContainerProblem(zeroExt)).toBe('missing_moov');

    // Top-level box with invalid small size (2..7)
    const tinyBox = Buffer.alloc(16);
    tinyBox.writeUInt32BE(4, 0);
    tinyBox.write('ftyp', 4, 'latin1');
    expect(detectVideoContainerProblem(tinyBox)).toBe('missing_moov');

    // Nested child box inside moov with size=0 (extends to moov end) and size=1 truncated
    const ftyp = makeIsoBox('ftyp', Buffer.from('isom\x00\x00\x02\x00isom', 'latin1'));
    const childZero = Buffer.alloc(12);
    childZero.writeUInt32BE(0, 0);
    childZero.write('free', 4, 'latin1');
    const moovWithZeroChild = makeIsoBox('moov', childZero);
    expect(detectVideoContainerProblem(Buffer.concat([ftyp, moovWithZeroChild]))).toBe(
      'no_video_track',
    );

    const childExtInvalid = Buffer.alloc(16);
    childExtInvalid.writeUInt32BE(1, 0);
    childExtInvalid.write('trak', 4, 'latin1');
    childExtInvalid.writeBigUInt64BE(8n, 8);
    const moovWithInvalidExtChild = makeIsoBox('moov', childExtInvalid);
    // Fails open when moov children cannot be parsed cleanly
    expect(detectVideoContainerProblem(Buffer.concat([ftyp, moovWithInvalidExtChild]))).toBeUndefined();
  });

  it('clears stale LLM terminal failure metrics on media-rejection recovery without losing non-LLM failures', async () => {
    const counters: Array<{ name: string; value: number; labels?: Record<string, string> }> = [];
    const metricsHost = new PiTurnMetrics(
      {
        counter: (name, value, labels) => counters.push({ name, value, labels }),
        histogram: () => {},
        gauge: () => {},
      },
      () => 1_000,
    );
    const logger = { warn: vi.fn() };
    const turnMetrics = metricsHost.beginTurn('cli', MODEL, {
      sessionId: 's-metrics',
      turnId: 't-metrics',
      logger,
    });
    const registry = new MediaRejectionRegistry();
    let callCount = 0;
    const baseInner = vi.fn(async () => {
      callCount += 1;
      return callCount === 1 ? errorStream('invalid params, 410 (2013)') : okStream('fixed');
    }) as StreamFn;
    const logical = turnMetrics.wrapLogicalStreamFn(baseInner, { recordTerminalFailure: true });
    const wrapped = withMediaRejectionRetry(logical, {
      logger,
      sessionId: 's-metrics',
      turnId: 't-metrics',
      registry,
      beforeResend: () => turnMetrics.forgetLLMFailureObservation(),
    });
    const context = {
      systemPrompt: 'sys',
      messages: [
        {
          role: 'user',
          content: [{ type: 'image', data: 'CORRUPT', mimeType: 'image/png' }],
          timestamp: 1,
        },
      ],
    } as Parameters<StreamFn>[1];

    const stream = await wrapped(MODEL, context);
    await drain(stream);
    await turnMetrics.settle();
    expect(turnMetrics.getLLMFailureObservation()).toBeUndefined();
    turnMetrics.finish({ kind: 'completed' });
    expect(counters.filter((c) => c.name === 'pi_turn_error_total')).toEqual([]);
    expect(counters.filter((c) => c.name === 'pi_turn_failure_total')).toEqual([]);

    // Non-LLM terminal failure is preserved if forgetLLMFailureObservation() runs
    const counters2: Array<{ name: string; value: number; labels?: Record<string, string> }> = [];
    const metricsHost2 = new PiTurnMetrics(
      {
        counter: (name, value, labels) => counters2.push({ name, value, labels }),
        histogram: () => {},
        gauge: () => {},
      },
      () => 1_000,
    );
    const turnMetrics2 = metricsHost2.beginTurn('cli', MODEL, {
      sessionId: 's-metrics-2',
      turnId: 't-metrics-2',
      logger,
    });
    turnMetrics2.tryRecordTerminalFailure({ errorSource: 'tool', errorKind: 'tool_error' });
    turnMetrics2.forgetLLMFailureObservation();
    turnMetrics2.finish({ kind: 'failed' });
    expect(counters2.filter((c) => c.name === 'pi_turn_failure_total')).toEqual([
      {
        name: 'pi_turn_failure_total',
        value: 1,
        labels: { caller: 'cli', errorSource: 'tool', errorKind: 'tool_error' },
      },
    ]);
  });
});
