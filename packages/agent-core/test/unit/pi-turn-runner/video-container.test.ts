import type { Message } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';

import {
  MAX_VIDEOS_PER_REQUEST,
  detectVideoContainerProblem,
  validateRequestVideos,
} from '../../../src/pi-turn-runner/video-container.js';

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
});
