import { createHash } from 'node:crypto';
import type { Message } from '@earendil-works/pi-ai';

import {
  listRequestImages,
  replaceRequestImages,
  type RequestImage,
} from './request-image-limit.js';

export type VideoContainerProblem =
  | 'too_small'
  | 'not_a_media_container'
  | 'missing_moov'
  | 'no_video_track'
  | 'no_video_frames'
  | 'unreadable_first_sample'
  | 'no_keyframe';

export const MAX_VIDEOS_PER_REQUEST = 20;

const MIN_BOX_SIZE = 8;
const EXTENDED_BOX_HEADER_SIZE = 16;
const MAX_TOP_LEVEL_BOXES = 1024;
const MAX_CHILD_BOXES = 4096;
const MAX_KEYFRAME_SCAN_SAMPLES = 120_000;
const MAX_SEI_PAYLOAD_BYTES = 64 * 1024;
const MAX_VALIDATION_CACHE_ENTRIES = 512;

const ISOBMFF_BOX_TYPES = new Set([
  'ftyp',
  'moov',
  'mdat',
  'free',
  'skip',
  'wide',
  'pnot',
  'uuid',
  'styp',
  'sidx',
  'moof',
]);
const FOURCC_RE = /^[0-9A-Za-z ]{4}$/;
const RIFF_MEDIA_TYPES = new Set(['AVI ', 'AVIX', 'AMV ', 'WEBP']);
const KNOWN_CONTAINER_SIGNATURES: readonly (readonly number[])[] = [
  [0x1a, 0x45, 0xdf, 0xa3], // Matroska / WebM
  [0x46, 0x4c, 0x56, 0x01], // FLV
  [0x00, 0x00, 0x01], // MPEG-PS / elementary stream
  [0x00, 0x00, 0x00, 0x01], // Annex B H.264 / HEVC
  [0x4f, 0x67, 0x67, 0x53], // Ogg
  [0x30, 0x26, 0xb2, 0x75], // ASF / WMV
  [0x2e, 0x52, 0x4d, 0x46], // RMF
  [0x06, 0x0e, 0x2b, 0x34], // MXF
  [0x44, 0x4b, 0x49, 0x46], // IVF
  [0x59, 0x55, 0x56, 0x34, 0x4d, 0x50, 0x45, 0x47, 0x32], // YUV4MPEG2
  [0x49, 0x44, 0x33], // ID3
  [0xff, 0xd8, 0xff], // JPEG
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0x47, 0x49, 0x46, 0x38], // GIF
];
const MPEG_TS_PACKET_SIZES = [188, 192] as const;
const MPEG_TS_SYNC_BYTE = 0x47;

interface IsoBox {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

interface StszTable {
  readonly count: number;
  size(index: number): number;
}

interface ChunkOffsetTable {
  readonly count: number;
  offset(index: number): number;
}

interface StscEntry {
  readonly firstChunk: number;
  readonly samplesPerChunk: number;
  readonly descriptionIndex: number;
}

interface VideoValidationCacheEntry {
  readonly problem?: VideoContainerProblem;
}

const validationCache = new Map<string, VideoValidationCacheEntry>();

export function videoContainerProblemReason(problem: VideoContainerProblem): string {
  switch (problem) {
    case 'too_small':
    case 'missing_moov':
      return 'the file is damaged or incomplete';
    case 'not_a_media_container':
      return 'the file content is not a video format the model provider can read; it may be another kind of file saved under a video name, such as an HTML error page from a failed download. Check what it is with `file` or `ffprobe`';
    case 'no_video_track':
      return 'the file has no video track (for example it is audio only), and the model provider only accepts videos that contain a picture. Read a file that has a video track';
    case 'no_video_frames':
      return 'its video track contains no frames, as left by a cut or export that produced an empty clip. Create the clip again and read the new file';
    case 'unreadable_first_sample':
      return 'its first frame cannot be read because the sample index points outside the frame data, as happens when a tool edits or moves the file structure without updating the index. Get a complete copy, or re-encode it, for example `ffmpeg -i <file> -c:v libx264 -pix_fmt yuv420p <new>.mp4`, and read the new file';
    case 'no_keyframe':
      return 'it has no keyframe, so none of its frames can be decoded; this happens when a clip is cut with `ffmpeg -ss ... -c copy` at a point that is not a keyframe. Cut it again with re-encoding (without `-c copy`) and read the new file';
  }
}

/**
 * Pure-JS media container inspection for outbound video payloads.
 * Fails open (`undefined`) whenever a container is unknown or ambiguous so
 * valid videos are never rejected due to parser limitations.
 */
export function detectVideoContainerProblem(bytes: Uint8Array): VideoContainerProblem | undefined {
  if (bytes.byteLength < MIN_BOX_SIZE) return 'too_small';
  try {
    if (ISOBMFF_BOX_TYPES.has(readFourCCFromBytes(bytes, 0))) {
      return inspectIsobmffContainer(bytes);
    }
    return isRecognizedMediaContainer(bytes) ? undefined : 'not_a_media_container';
  } catch {
    return undefined;
  }
}

export interface VideoValidationRejection {
  readonly kind: 'container';
  readonly problem: VideoContainerProblem;
  readonly reason: string;
}

/** Validate a base64-encoded video payload using the pure-JS container checker (LRU cached). */
export function validateVideoData(base64Data: string): VideoValidationRejection | undefined {
  const result = inspectBase64VideoCached(base64Data);
  if (!result.problem) return undefined;
  return {
    kind: 'container',
    problem: result.problem,
    reason: videoContainerProblemReason(result.problem),
  };
}

export interface RequestVideoValidationResult {
  readonly messages: Message[];
  readonly brokenCount: number;
  readonly limitedCount: number;
  readonly containerProblems: Record<string, number>;
}

/**
 * Replace provider-bound videos that fail pure-JS container validation or
 * exceed the 20-video-per-request ceiling with explanatory text placeholders.
 * Operates on the temporary request copy only.
 */
export function validateRequestVideos(messages: readonly Message[]): RequestVideoValidationResult {
  const replacements = new Map<string, string>();
  const containerProblems: Record<string, number> = {};
  const keptVideos: RequestImage[] = [];
  let brokenCount = 0;

  for (const item of listRequestImages(messages)) {
    if (!item.mimeType?.toLowerCase().startsWith('video/')) continue;
    const data = readBlockBase64Data(messages[item.messageIndex], item.blockIndex);
    if (data === undefined) continue;
    const cached = inspectBase64VideoCached(data);
    if (cached.problem) {
      replacements.set(
        item.key,
        omittedBrokenVideoText(videoContainerProblemReason(cached.problem), item.path),
      );
      containerProblems[cached.problem] = (containerProblems[cached.problem] ?? 0) + 1;
      brokenCount += 1;
      continue;
    }
    keptVideos.push(item);
  }

  const droppedForLimit = keptVideos.slice(0, Math.max(0, keptVideos.length - MAX_VIDEOS_PER_REQUEST));
  for (const item of droppedForLimit) {
    replacements.set(item.key, omittedEarlierVideoText(item.path));
  }

  if (replacements.size === 0) {
    return {
      messages: [...messages],
      brokenCount: 0,
      limitedCount: 0,
      containerProblems: {},
    };
  }

  return {
    messages: replaceRequestImages(messages, (item) => replacements.get(item.key)),
    brokenCount,
    limitedCount: droppedForLimit.length,
    containerProblems,
  };
}

function inspectBase64VideoCached(base64Data: string): VideoValidationCacheEntry {
  const hash = createHash('sha256').update(base64Data).digest('hex');
  const cached = validationCache.get(hash);
  if (cached !== undefined) {
    validationCache.delete(hash);
    validationCache.set(hash, cached);
    return cached;
  }
  const bytes = Buffer.from(base64Data, 'base64');
  const problem = detectVideoContainerProblem(bytes);
  const entry: VideoValidationCacheEntry = problem ? { problem } : {};
  validationCache.set(hash, entry);
  for (const key of validationCache.keys()) {
    if (validationCache.size <= MAX_VALIDATION_CACHE_ENTRIES) break;
    validationCache.delete(key);
  }
  return entry;
}

function readBlockBase64Data(message: Message | undefined, blockIndex: number): string | undefined {
  if (!message || !Array.isArray(message.content)) return undefined;
  const block = message.content[blockIndex];
  if (!block || typeof block !== 'object') return undefined;
  const data = (block as { data?: unknown }).data;
  return typeof data === 'string' ? data : undefined;
}

function omittedBrokenVideoText(reason: string, path: string | undefined): string {
  return path ? `[video omitted: ${reason}. Original file: ${path}]` : `[video omitted: ${reason}.]`;
}

function omittedEarlierVideoText(path: string | undefined): string {
  const detail = `the model provider accepts at most ${MAX_VIDEOS_PER_REQUEST} videos per request, so only the ${MAX_VIDEOS_PER_REQUEST} most recent are kept. Read it again if it is still needed`;
  return path
    ? `[Earlier video omitted: ${detail}. Original file: ${path}]`
    : `[Earlier video omitted: ${detail}.]`;
}

function isRecognizedMediaContainer(bytes: Uint8Array): boolean {
  const view = toDataView(bytes);
  const firstBoxSize = view.getUint32(0);
  if (
    FOURCC_RE.test(readFourCCFromBytes(bytes, 0)) &&
    (firstBoxSize === 1 || (firstBoxSize >= MIN_BOX_SIZE && firstBoxSize <= bytes.byteLength))
  ) {
    return true;
  }
  if (
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytes.byteLength >= 12 &&
    RIFF_MEDIA_TYPES.has(readFourCCFromView(view, 8))
  ) {
    return true;
  }
  if (KNOWN_CONTAINER_SIGNATURES.some((signature) => startsWithBytes(bytes, signature))) {
    return true;
  }
  return hasMpegTsSync(bytes);
}

function hasMpegTsSync(bytes: Uint8Array): boolean {
  return MPEG_TS_PACKET_SIZES.some((packetSize) => {
    for (let offset = 0; offset < packetSize && offset + 2 * packetSize < bytes.byteLength; offset += 1) {
      if (
        bytes[offset] === MPEG_TS_SYNC_BYTE &&
        bytes[offset + packetSize] === MPEG_TS_SYNC_BYTE &&
        bytes[offset + 2 * packetSize] === MPEG_TS_SYNC_BYTE
      ) {
        return true;
      }
    }
    return false;
  });
}

function inspectIsobmffContainer(bytes: Uint8Array): VideoContainerProblem | undefined {
  const view = toDataView(bytes);
  let moov: IsoBox | undefined;
  let hasMoof = false;
  let reachedEnd = false;
  let offset = 0;

  for (let count = 0; ; count += 1) {
    if (bytes.byteLength - offset < MIN_BOX_SIZE) {
      reachedEnd = true;
      break;
    }
    if (count === MAX_TOP_LEVEL_BOXES) {
      if (!moov) return undefined;
      break;
    }
    const type = readFourCCFromBytes(bytes, offset);
    const boxEnd = readBoxEnd(view, offset);
    if (boxEnd === undefined || boxEnd > bytes.byteLength) {
      if (!moov) return type === 'moov' ? undefined : 'missing_moov';
      break;
    }
    if (type === 'moov' && !moov) {
      moov = { type, start: offset + boxHeaderSize(view, offset), end: boxEnd };
    }
    if (type === 'moof') hasMoof = true;
    offset = boxEnd;
  }

  if (!moov) return 'missing_moov';
  const moovChildren = readChildBoxes(view, moov);
  if (!moovChildren || moovChildren.some((child) => child.type === 'cmov')) return undefined;
  const isFragmented =
    hasMoof || !reachedEnd || moovChildren.some((child) => child.type === 'mvex');

  const videoTracks: IsoBox[] = [];
  for (const track of moovChildren.filter((child) => child.type === 'trak')) {
    const handler = readTrackHandlerType(view, track);
    if (handler === undefined) return undefined;
    if (handler === 'vide') videoTracks.push(track);
  }
  if (videoTracks.length === 0) return 'no_video_track';

  let firstProblem: VideoContainerProblem | undefined;
  for (const track of videoTracks) {
    const problem = inspectVideoTrack(bytes, view, track, isFragmented);
    if (problem === undefined) return undefined;
    firstProblem ??= problem;
  }
  return firstProblem;
}

function readTrackHandlerType(view: DataView, track: IsoBox): string | undefined {
  const hdlr = findDescendantBox(view, track, ['mdia', 'hdlr']);
  if (!hdlr || hdlr.end - hdlr.start < 12) return undefined;
  return readFourCCFromView(view, hdlr.start + 8);
}

function inspectVideoTrack(
  bytes: Uint8Array,
  view: DataView,
  track: IsoBox,
  isFragmented: boolean,
): VideoContainerProblem | undefined {
  const minf = findDescendantBox(view, track, ['mdia', 'minf']);
  if (!minf) return undefined;
  const stbl = findDescendantBox(view, minf, ['stbl']);
  if (!stbl) return undefined;
  const stblChildren = readChildBoxes(view, stbl);
  if (!stblChildren) return undefined;
  const stsz = parseStsz(view, stblChildren.find((box) => box.type === 'stsz'));
  if (!stsz) return undefined;
  if (stsz.count === 0) return isFragmented ? undefined : 'no_video_frames';
  if (!allSelfContainedDataRefs(view, minf)) return undefined;
  const chunkOffsets = parseChunkOffsets(
    view,
    stblChildren.find((box) => box.type === 'stco' || box.type === 'co64'),
  );
  const stsc = parseStsc(view, stblChildren.find((box) => box.type === 'stsc'));
  if (!chunkOffsets || !stsc || stsc[0]?.firstChunk !== 1) return undefined;
  const nalConfig =
    stsc[0].descriptionIndex === 1 ? parseStsdNalConfig(view, stblChildren) : undefined;
  const firstOffset = chunkOffsets.offset(0);
  const firstSize = stsz.size(0);
  if (
    firstOffset + firstSize > bytes.byteLength ||
    (nalConfig?.size !== undefined &&
      firstSize > 0 &&
      !scanNalUnits(bytes, firstOffset, firstOffset + firstSize, nalConfig.size, () => false))
  ) {
    return 'unreadable_first_sample';
  }
  if (nalConfig?.size === undefined || !nalConfig.avc) return undefined;
  return hasKeyframeInAvcTrack(bytes, stsz, chunkOffsets, stsc, nalConfig.size) === false
    ? 'no_keyframe'
    : undefined;
}

function parseStsz(view: DataView, box: IsoBox | undefined): StszTable | undefined {
  if (!box || box.end - box.start < 12) return undefined;
  const fixedSize = view.getUint32(box.start + 4);
  const count = view.getUint32(box.start + 8);
  if (fixedSize !== 0) {
    return { count, size: () => fixedSize };
  }
  const tableStart = box.start + 12;
  if (count > (box.end - tableStart) / 4) return undefined;
  return {
    count,
    size: (index) => view.getUint32(tableStart + 4 * index),
  };
}

function parseChunkOffsets(view: DataView, box: IsoBox | undefined): ChunkOffsetTable | undefined {
  if (!box || box.end - box.start < 8) return undefined;
  const count = view.getUint32(box.start + 4);
  const tableStart = box.start + 8;
  const entrySize = box.type === 'co64' ? 8 : 4;
  if (count === 0 || count > (box.end - tableStart) / entrySize) return undefined;
  return {
    count,
    offset: (index) =>
      entrySize === 8
        ? Number(view.getBigUint64(tableStart + 8 * index))
        : view.getUint32(tableStart + 4 * index),
  };
}

function parseStsc(view: DataView, box: IsoBox | undefined): StscEntry[] | undefined {
  if (!box || box.end - box.start < 8) return undefined;
  const count = view.getUint32(box.start + 4);
  const tableStart = box.start + 8;
  if (count === 0 || count > (box.end - tableStart) / 12) return undefined;
  const entries: StscEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const entryOffset = tableStart + 12 * i;
    entries.push({
      firstChunk: view.getUint32(entryOffset),
      samplesPerChunk: view.getUint32(entryOffset + 4),
      descriptionIndex: view.getUint32(entryOffset + 8),
    });
  }
  return entries;
}

function allSelfContainedDataRefs(view: DataView, minf: IsoBox): boolean {
  const dref = findDescendantBox(view, minf, ['dinf', 'dref']);
  if (!dref || dref.end - dref.start < 8) return false;
  const entries = readChildBoxes(view, {
    type: 'dref',
    start: dref.start + 8,
    end: dref.end,
  });
  if (!entries || entries.length === 0) return false;
  return entries.every(
    (entry) => entry.end - entry.start >= 4 && (view.getUint32(entry.start) & 1) === 1,
  );
}

function parseStsdNalConfig(
  view: DataView,
  stblChildren: readonly IsoBox[],
): { readonly size?: number; readonly avc: boolean } | undefined {
  const stsd = stblChildren.find((box) => box.type === 'stsd');
  if (!stsd || stsd.end - stsd.start < 8 + MIN_BOX_SIZE || view.getUint32(stsd.start + 4) === 0) {
    return undefined;
  }
  const entryStart = stsd.start + 8;
  const entryEnd = readBoxEnd(view, entryStart);
  if (entryEnd === undefined || entryEnd > stsd.end) return undefined;
  const codec = readFourCCFromView(view, entryStart + 4);
  const isAvc = codec === 'avc1' || codec === 'avc3';
  const isHevc = codec === 'hvc1' || codec === 'hev1';
  if (!isAvc && !isHevc) return { avc: false };
  const childStart = entryStart + boxHeaderSize(view, entryStart) + 78;
  if (childStart > entryEnd) return { avc: isAvc };
  const configBox = readChildBoxes(view, {
    type: codec,
    start: childStart,
    end: entryEnd,
  })?.find((box) => box.type === (isAvc ? 'avcC' : 'hvcC'));
  const lengthByteOffset = isAvc ? 4 : 21;
  if (!configBox || configBox.end - configBox.start <= lengthByteOffset) {
    return { avc: isAvc };
  }
  const nalLengthSize = (view.getUint8(configBox.start + lengthByteOffset) & 3) + 1;
  return nalLengthSize === 3 ? { avc: isAvc } : { size: nalLengthSize, avc: isAvc };
}

function scanNalUnits(
  bytes: Uint8Array,
  start: number,
  end: number,
  nalLengthSize: number,
  visitor: (nalStart: number, nalEnd: number) => boolean,
): boolean {
  let nalCount = 0;
  let offset = start;
  while (offset < end) {
    if (end - offset < nalLengthSize) {
      return nalCount > 0 && allZero(bytes, offset, end);
    }
    let nalSize = 0;
    for (let i = 0; i < nalLengthSize; i += 1) {
      nalSize = nalSize * 256 + (bytes[offset + i] ?? 0);
    }
    offset += nalLengthSize;
    if (nalSize === 0) {
      if (allZero(bytes, offset, end)) return nalCount > 0;
      continue;
    }
    if (nalSize > end - offset || ((bytes[offset] ?? 0) & 0x80) !== 0) return false;
    nalCount += 1;
    if (visitor(offset, offset + nalSize)) return true;
    offset += nalSize;
  }
  return nalCount > 0;
}

function hasKeyframeInAvcTrack(
  bytes: Uint8Array,
  stsz: StszTable,
  chunkOffsets: ChunkOffsetTable,
  stsc: readonly StscEntry[],
  nalLengthSize: number,
): boolean | undefined {
  if (stsz.count > MAX_KEYFRAME_SCAN_SAMPLES) return undefined;
  let sampleIndex = 0;
  let totalSampleBytes = 0;
  for (let entryIndex = 0; entryIndex < stsc.length && sampleIndex < stsz.count; entryIndex += 1) {
    const entry = stsc[entryIndex];
    if (!entry) return undefined;
    const { firstChunk, samplesPerChunk } = entry;
    const nextFirstChunk = stsc[entryIndex + 1]?.firstChunk ?? chunkOffsets.count + 1;
    if (
      firstChunk < 1 ||
      nextFirstChunk <= firstChunk ||
      nextFirstChunk > chunkOffsets.count + 1
    ) {
      return undefined;
    }
    for (let chunk = firstChunk - 1; chunk < nextFirstChunk - 1 && sampleIndex < stsz.count; chunk += 1) {
      let sampleOffset = chunkOffsets.offset(chunk);
      for (let sampleInChunk = 0; sampleInChunk < samplesPerChunk && sampleIndex < stsz.count; sampleInChunk += 1) {
        const sampleSize = stsz.size(sampleIndex);
        totalSampleBytes += sampleSize;
        if (sampleOffset + sampleSize > bytes.byteLength || totalSampleBytes > bytes.byteLength) {
          return undefined;
        }
        const keyframe = sampleHasAvcKeyframe(
          bytes,
          sampleOffset,
          sampleOffset + sampleSize,
          nalLengthSize,
        );
        if (keyframe !== false) return keyframe;
        sampleOffset += sampleSize;
        sampleIndex += 1;
      }
    }
  }
  return sampleIndex === stsz.count ? false : undefined;
}

function sampleHasAvcKeyframe(
  bytes: Uint8Array,
  start: number,
  end: number,
  nalLengthSize: number,
): boolean | undefined {
  let verdict: boolean | undefined = false;
  const valid = scanNalUnits(bytes, start, end, nalLengthSize, (nalStart, nalEnd) => {
    verdict = isAvcNalKeyframe(bytes, nalStart, nalEnd);
    return verdict !== false;
  });
  return valid ? verdict : undefined;
}

function isAvcNalKeyframe(
  bytes: Uint8Array,
  start: number,
  end: number,
): boolean | undefined {
  const nalType = (bytes[start] ?? 0) & 0x1f;
  if (nalType === 5) return true;
  if (nalType === 1 || nalType === 2) {
    const reader = new ExpGolombBitReader(bytes, start + 1, Math.min(end, start + 1 + 64));
    if (reader.readUe() === undefined) return undefined;
    const sliceType = reader.readUe();
    if (sliceType === undefined || sliceType > 9) return undefined;
    return sliceType % 5 === 2 || sliceType % 5 === 4;
  }
  if (nalType === 6) return seiHasRecoveryPoint(bytes, start + 1, end);
  return false;
}

function seiHasRecoveryPoint(bytes: Uint8Array, start: number, end: number): boolean {
  if (end - start > MAX_SEI_PAYLOAD_BYTES) return true;
  const rbsp = stripEmulationPreventionBytes(bytes, start, end);
  let index = 0;
  while (index < rbsp.length && rbsp[index] !== 0x80) {
    let payloadType = 0;
    while (rbsp[index] === 0xff) {
      payloadType += 255;
      index += 1;
    }
    if (index >= rbsp.length) return true;
    payloadType += rbsp[index] ?? 0;
    index += 1;
    let payloadSize = 0;
    while (rbsp[index] === 0xff) {
      payloadSize += 255;
      index += 1;
    }
    if (index >= rbsp.length) return true;
    payloadSize += rbsp[index] ?? 0;
    index += 1;
    if (payloadType === 6) return true;
    index += payloadSize;
    if (index > rbsp.length) return true;
  }
  return false;
}

function stripEmulationPreventionBytes(
  bytes: Uint8Array,
  start: number,
  end: number,
): number[] {
  const out: number[] = [];
  let zeros = 0;
  for (let i = start; i < end; i += 1) {
    const byte = bytes[i] ?? 0;
    if (zeros >= 2 && byte === 0x03) {
      zeros = 0;
      continue;
    }
    zeros = byte === 0 ? zeros + 1 : 0;
    out.push(byte);
  }
  return out;
}

class ExpGolombBitReader {
  private readonly bytes: readonly number[];
  private bitOffset = 0;

  constructor(source: Uint8Array, start: number, end: number) {
    this.bytes = stripEmulationPreventionBytes(source, start, end);
  }

  readUe(): number | undefined {
    let leadingZeros = 0;
    for (;;) {
      const bit = this.readBit();
      if (bit === undefined) return undefined;
      if (bit === 1) break;
      leadingZeros += 1;
      if (leadingZeros > 31) return undefined;
    }
    let suffix = 0;
    for (let i = 0; i < leadingZeros; i += 1) {
      const bit = this.readBit();
      if (bit === undefined) return undefined;
      suffix = suffix * 2 + bit;
    }
    return 2 ** leadingZeros - 1 + suffix;
  }

  private readBit(): number | undefined {
    const byte = this.bytes[this.bitOffset >> 3];
    if (byte === undefined) return undefined;
    const bit = (byte >> (7 - (this.bitOffset & 7))) & 1;
    this.bitOffset += 1;
    return bit;
  }
}

function findDescendantBox(
  view: DataView,
  parent: IsoBox,
  path: readonly string[],
): IsoBox | undefined {
  let current: IsoBox | undefined = parent;
  for (const segment of path) {
    current = readChildBoxes(view, current)?.find((box) => box.type === segment);
    if (!current) return undefined;
  }
  return current;
}

function readChildBoxes(view: DataView, parent: IsoBox): IsoBox[] | undefined {
  const children: IsoBox[] = [];
  let offset = parent.start;
  while (parent.end - offset >= MIN_BOX_SIZE) {
    if (children.length === MAX_CHILD_BOXES) return undefined;
    const end = view.getUint32(offset) === 0 ? parent.end : readBoxEnd(view, offset);
    if (end === undefined || end > parent.end) return undefined;
    children.push({
      type: readFourCCFromView(view, offset + 4),
      start: offset + boxHeaderSize(view, offset),
      end,
    });
    offset = end;
  }
  if (offset !== parent.end && !(parent.end - offset === 4 && view.getUint32(offset) === 0)) {
    return undefined;
  }
  return children;
}

function toDataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.byteLength >= prefix.length && prefix.every((value, index) => bytes[index] === value);
}

function allZero(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function readFourCCFromBytes(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset + 4] ?? 0,
    bytes[offset + 5] ?? 0,
    bytes[offset + 6] ?? 0,
    bytes[offset + 7] ?? 0,
  );
}

function readFourCCFromView(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function boxHeaderSize(view: DataView, offset: number): number {
  return view.getUint32(offset) === 1 ? EXTENDED_BOX_HEADER_SIZE : MIN_BOX_SIZE;
}

function readBoxEnd(view: DataView, offset: number): number | undefined {
  const size = view.getUint32(offset);
  if (size === 0) return view.byteLength;
  if (size === 1) {
    if (view.byteLength - offset < EXTENDED_BOX_HEADER_SIZE) return undefined;
    const extendedSize = Number(view.getBigUint64(offset + MIN_BOX_SIZE));
    return extendedSize >= EXTENDED_BOX_HEADER_SIZE ? offset + extendedSize : undefined;
  }
  return size >= MIN_BOX_SIZE ? offset + size : undefined;
}

export {
  detectVideoContainerProblem as findVideoContainerProblem,
  videoContainerProblemReason as describeVideoContainerProblem,
};
