import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';

import { LocalTurnInputPreparer } from '../assembly/local-turn-input-preparation.js';
import { prepareLocalInlineMedia } from './inline-media.js';

function pngHeaderBase64(width: number, height: number): string {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString('base64');
}

// Valid minimal 16x16 solid PNG created deterministically (valid CRC & IDAT) or Matroska video bytes
const VALID_WEBM_BASE64 = Buffer.from([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81,
]).toString('base64');

describe('prepareLocalInlineMedia', () => {
  it('records rejectedReasons for degenerate image dimensions and broken videos without inlining them', async () => {
    const result = await prepareLocalInlineMedia(
      [
        {
          key: '0:/tmp/tiny.png',
          id: 'tiny',
          mime: 'image/png',
          sizeBytes: 24,
          filePath: '/tmp/tiny.png',
          data: pngHeaderBase64(4, 20),
        },
        {
          key: '0:/tmp/elongated.png',
          id: 'elongated',
          mime: 'image/png',
          sizeBytes: 24,
          filePath: '/tmp/elongated.png',
          data: pngHeaderBase64(2500, 10),
        },
        {
          key: '0:/tmp/broken.mp4',
          id: 'broken',
          mime: 'video/mp4',
          sizeBytes: 32,
          filePath: '/tmp/broken.mp4',
          data: Buffer.from('<html>not a video</html>').toString('base64'),
        },
        {
          key: '0:/tmp/ok.mkv',
          id: 'ok',
          mime: 'video/x-matroska',
          sizeBytes: 12,
          filePath: '/tmp/ok.mkv',
          data: VALID_WEBM_BASE64,
        },
      ],
      { support_image: true, support_video: true },
    );

    expect(result.inlinedKeys).toEqual(new Set(['0:/tmp/ok.mkv']));
    expect(result.rejectedReasons.get('0:/tmp/tiny.png')).toContain('below the 8 px minimum edge');
    expect(result.rejectedReasons.get('0:/tmp/elongated.png')).toContain('aspect ratio of 250:1');
    expect(result.rejectedReasons.get('0:/tmp/broken.mp4')).toContain('not a video format');
  });
});

describe('LocalTurnInputPreparer attachment reminder numbering and rejection notes', () => {
  it('numbers inline media items sequentially and emits rejected/demoted instructions', async () => {
    const preparedByIndex = [
      {
        filePath: '/tmp/v1.mkv',
        fileName: 'v1.mkv',
        mimeType: 'video/x-matroska',
        kind: 'video' as const,
        inlineMedia: { id: 'v1', sizeBytes: 12, data: VALID_WEBM_BASE64 },
      },
      {
        filePath: '/tmp/tiny.png',
        fileName: 'tiny.png',
        mimeType: 'image/png',
        kind: 'image' as const,
        inlineMedia: { id: 'tiny', sizeBytes: 24, data: pngHeaderBase64(3, 10) },
      },
      {
        filePath: '/tmp/v2.mkv',
        fileName: 'v2.mkv',
        mimeType: 'video/x-matroska',
        kind: 'video' as const,
        inlineMedia: { id: 'v2', sizeBytes: 12, data: VALID_WEBM_BASE64 },
      },
      {
        filePath: '/tmp/huge.png',
        fileName: 'huge.png',
        mimeType: 'image/png',
        kind: 'image' as const,
        // No inlineMedia -> demoted image fallback instruction
      },
    ];

    const preparer = new LocalTurnInputPreparer({
      assets: {
        materialize: vi.fn(async ({ attachmentIndex }) => preparedByIndex[attachmentIndex]!),
      },
      reminders: {
        buildBackground: vi.fn(async () => ({ tasks: [], undeliveredTotal: 0, terminalTotal: 0 })),
        buildSystem: vi.fn(async () => ({ content: '' })),
        confirmBackgroundTaskReads: vi.fn(async () => []),
      },
    });

    const out = await preparer.prepare({
      lease: { sessionId: 's1', turnId: 't1', signal: new AbortController().signal } as never,
      session: { sessionId: 's1', workspaceDir: '/tmp' } as never,
      agent: {} as never,
      preparation: {
        agentConfig: {
          model: { capabilities: { support_image: true, support_video: true } },
        },
      } as never,
      canonicalUserInput: {
        text: 'look at these',
        messages: [
          {
            text: 'look at these',
            attachments: preparedByIndex.map((p) => ({
              type: p.kind,
              filePath: p.filePath,
              fileName: p.fileName,
              mimeType: p.mimeType,
            })),
          },
        ],
      } as never,
      genuineUserQueryText: 'look at these',
      provenance: { source: 'api' } as never,
    });

    const reminder = out.reminderBlocks[0]!;
    expect(reminder).toContain(
      'Attachments marked inline="true" are also attached to this message as media, in the order listed.',
    );
    expect(reminder).toContain(
      'This media attachment is also provided inline as media item 1 of this message.',
    );
    expect(reminder).toContain(
      'This media attachment is also provided inline as media item 2 of this message.',
    );
    expect(reminder).toContain(
      'This image is not provided inline because the model provider would reject it: 3x10 px is below the 8 px minimum edge required by the model provider.',
    );
    expect(reminder).toContain(
      "This image is not provided inline because it exceeds this model's inline media limits or its format is not supported.",
    );
  });
});
