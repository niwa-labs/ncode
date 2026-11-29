import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessTerminal, StdinBuffer } from '../../src/tui/engine/public.js';
import {
  ClipboardImageDraft,
  createPastedTextLease,
} from '../../src/tui/features/composer/clipboard-image-draft.js';
import { TuiComposerDraft } from '../../src/tui/features/composer/draft.js';
import { TuiComposerImagePreview } from '../../src/tui/features/composer/image-preview.js';
import { resolveTuiAttachment } from '../../src/tui/features/composer/attachments.js';
import { TuiInputFlow } from '../../src/tui/controller/interaction/input-flow.js';
import { parseTuiBashInput } from '../../src/tui/commands/bash-input.js';
import { stripAnsi } from '../../src/tui/rendering/text.js';
import { Editor } from '../../src/tui/widgets/editor/editor.js';

const startPaste = '\x1b[200~';
const endPaste = '\x1b[201~';
const identity = (text: string) => text;

function createHarness() {
  const stdin = Object.assign(new PassThrough(), {
    isRaw: false,
    setRawMode: vi.fn(),
  });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as typeof process.stdin);
  vi.spyOn(process, 'kill').mockReturnValue(true);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.stubEnv('TERM_PROGRAM', '');
  const editor = new Editor(
    { terminal: { rows: 24 }, requestRender: vi.fn() },
    {
      borderColor: identity,
      selectList: {
        selectedPrefix: identity, selectedText: identity, description: identity,
        scrollInfo: identity, noMatch: identity,
      },
    },
  );
  const submitted = vi.fn();
  editor.onSubmit = submitted;
  const terminal = new ProcessTerminal();
  const input = vi.fn((data: string) => editor.handleInput(data));
  const start = () => terminal.start(input, () => {});
  start();
  return { editor, submitted, terminal, input, output, stdin, start,
    send: (data: string) => stdin.emit('data', data) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('terminal text paste', () => {
  it.each(['\r', '\n', '\r\n'])('preserves unframed multiline chunks with %j line endings', (eol) => {
    const h = createHarness();
    try {
      h.send(`first${eol}第二行 😀${eol}last${eol}`);
      expect(h.submitted).not.toHaveBeenCalled();
      expect(h.editor.getExpandedText()).toBe('first\n第二行 😀\nlast\n');
      h.send('\r');
      expect(h.submitted.mock.calls.map(([text]) => text)).toEqual(['first\n第二行 😀\nlast']);
    } finally { h.terminal.stop(); }
  });

  it('retains immediate Enter and shortcut dispatch for ordinary key input', () => {
    const h = createHarness();
    try {
      for (const character of 'typed quickly') h.send(character);
      h.send('\r');
      h.send('batched text\r');
      expect(h.submitted.mock.calls.map(([text]) => text)).toEqual(['typed quickly', 'batched text']);
      h.send('\x1b[A\x03\x1b[13;2u');
      expect(h.input.mock.calls.slice(-3)).toEqual([['\x1b[A'], ['\x03'], ['\x1b[13;2u']]);
    } finally { h.terminal.stop(); }
  });

  it('uses the paste path for a large payload with tabs and Unicode', () => {
    const h = createHarness();
    const payload = Array.from({ length: 20 }, (_, i) => `line ${i}\t中文 😀`).join('\r\n');
    try {
      h.send(payload);
      expect(h.submitted).not.toHaveBeenCalled();
      expect(h.editor.getText()).toMatch(/^\[paste #1 /);
      expect(h.editor.getExpandedText()).toBe(payload.replace(/\r\n/g, '\n').replace(/\t/g, '    '));
    } finally { h.terminal.stop(); }
  });

  it('reassembles bracketed paste at every chunk boundary before accepting Enter', () => {
    const h = createHarness();
    const payload = 'first\r\n第二行\rlast\n';
    const wire = `${startPaste}${payload}${endPaste}`;
    try {
      for (let split = 1; split < wire.length; split++) {
        h.editor.setText('');
        h.submitted.mockClear();
        h.send(wire.slice(0, split));
        h.send(wire.slice(split));
        expect(h.submitted).not.toHaveBeenCalled();
        expect(h.editor.getExpandedText()).toBe('first\n第二行\nlast\n');
        h.send('\r');
        expect(h.submitted.mock.calls.map(([text]) => text)).toEqual(['first\n第二行\nlast']);
      }
    } finally { h.terminal.stop(); }
  });

  it('enables paste mode after restart and discards an unfinished previous paste', () => {
    const h = createHarness();
    try {
      expect(h.output).toHaveBeenCalledWith('\x1b[?2004h');
      h.send(`${startPaste}unfinished\r`);
      h.terminal.stop();
      expect(h.output).toHaveBeenCalledWith('\x1b[?2004l');
      expect(h.stdin.listenerCount('data')).toBe(0);
      h.output.mockClear();
      h.start();
      expect(h.output).toHaveBeenCalledWith('\x1b[?2004h');
      h.send(`${startPaste}new\r\ntext${endPaste}\r`);
      expect(h.submitted.mock.calls.map(([text]) => text)).toEqual(['new\ntext']);
    } finally { h.terminal.stop(); }
  });

  it('keeps control sequences and incomplete escape sequences out of the unframed fallback', () => {
    const buffer = new StdinBuffer();
    const paste = vi.fn();
    const data = vi.fn();
    buffer.on('paste', paste);
    buffer.on('data', data);
    try {
      buffer.process('first\r\x03last');
      expect(paste).not.toHaveBeenCalled();
      expect(data.mock.calls).toContainEqual(['\x03']);
      buffer.process('\x1b[');
      buffer.process('first\rlast');
      expect(paste).not.toHaveBeenCalled();
    } finally { buffer.destroy(); }
  });

  it('does not time out a bracketed payload or merge neighboring keyboard events into it', () => {
    vi.useFakeTimers();
    const buffer = new StdinBuffer();
    const events: string[][] = [];
    buffer.on('paste', (text) => events.push(['paste', text]));
    buffer.on('data', (text) => events.push(['data', text]));
    try {
      buffer.process(`a${startPaste}first\r`);
      vi.advanceTimersByTime(1_000);
      buffer.process(`\nsecond${endPaste}${startPaste}${endPaste}\r`);
      expect(events).toEqual([
        ['data', 'a'], ['paste', 'first\r\nsecond'], ['paste', ''], ['data', '\r'],
      ]);
    } finally {
      buffer.destroy();
      vi.useRealTimers();
    }
  });
});

describe('long text paste attachment (>= 5000 chars)', () => {
  it('creates a mode 0o600 pasted-text.txt lease and cleans it up on dispose', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'ncode-paste-test-'));
    try {
      const payload = `${'a'.repeat(2500)}\n${'b'.repeat(2500)}`;
      const lease = await createPastedTextLease(payload, { tempRoot });
      expect(lease.attachment).toMatchObject({
        type: 'file',
        fileName: 'pasted-text.txt',
        mimeType: 'text/plain',
        sizeBytes: Buffer.byteLength(payload, 'utf8'),
        pastedText: { lineCount: 2, charCount: 5001 },
      });
      expect(basename(dirname(lease.attachment.filePath))).toMatch(/^minimax-code-clipboard-/u);
      expect(await readFile(lease.attachment.filePath, 'utf8')).toBe(payload);
      if (process.platform !== 'win32') {
        const info = await stat(lease.attachment.filePath);
        expect(info.mode & 0o777).toBe(0o600);
      }
      await lease.dispose();
      await expect(stat(lease.attachment.filePath)).rejects.toThrow();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('attaches clipboard paste >= 5000 chars as pasted-text.txt and keeps < 5000 chars inline', async () => {
    const inserted: string[] = [];
    const warnings: string[] = [];
    const placeholdersHistory: Array<readonly { id: string; label: string }[]> = [];
    const shortText = 'x'.repeat(4_999);
    const longText = `${'line\n'.repeat(1_000)}`; // 5000 chars, 1001 lines
    let clipboardText = shortText;

    const draft = new TuiComposerDraft({
      workspaceDir: process.cwd(),
      resolveAttachment: resolveTuiAttachment,
      readClipboardText: async () => clipboardText,
      insertTextAtCursor: (text) => inserted.push(text),
      append: (msg) => warnings.push(msg),
      onChanged: () => undefined,
      onAttachmentPlaceholdersChanged: (p) => placeholdersHistory.push(p),
    });

    await draft.pasteClipboard();
    expect(inserted).toEqual([shortText]);
    expect(draft.snapshot().attachments).toHaveLength(0);

    clipboardText = longText;
    await draft.pasteClipboard();
    await vi.waitFor(() => {
      expect(draft.snapshot().attachments).toHaveLength(1);
    });
    const attachment = draft.snapshot().attachments[0]!;
    expect(attachment.fileName).toBe('pasted-text.txt');
    expect(attachment.pastedText).toEqual({ lineCount: 1001, charCount: 5000 });
    expect(placeholdersHistory.at(-1)?.[0]?.label).toBe('[Pasted text #1 +1001 lines]');
    expect(inserted).toEqual([shortText]);
    expect(warnings).toEqual([]);

    const savedPath = attachment.filePath;
    await draft.discard();
    await expect(stat(savedPath)).rejects.toThrow();
  });

  it('keeps long pastes inline when composer is in bash mode', async () => {
    const inserted: string[] = [];
    let editorText = '! echo ';
    const draft = new TuiComposerDraft({
      workspaceDir: process.cwd(),
      resolveAttachment: resolveTuiAttachment,
      acceptsPastedTextAttachment: () => !parseTuiBashInput(editorText),
      append: () => undefined,
      onChanged: () => undefined,
    });

    const longText = 'z'.repeat(5_500);
    expect(draft.pasteLongText(longText, (text) => inserted.push(text))).toBe(false);
    expect(draft.snapshot().attachments).toHaveLength(0);

    editorText = 'normal prompt ';
    expect(draft.pasteLongText(longText, (text) => inserted.push(text))).toBe(true);
    await vi.waitFor(() => {
      expect(draft.snapshot().attachments).toHaveLength(1);
    });
    await draft.discard();
  });

  it('warns and falls back to inline insertion when creating the pasted-text lease fails', async () => {
    const warnings: Array<{ message: string; kind?: string }> = [];
    const inlineFallback: string[] = [];
    const clipboard = new ClipboardImageDraft(
      undefined,
      undefined,
      undefined,
      undefined,
      async () => {
        throw new Error('disk full');
      },
    );
    const draft = new TuiComposerDraft({
      workspaceDir: process.cwd(),
      resolveAttachment: resolveTuiAttachment,
      clipboard,
      append: (message, kind) => warnings.push({ message, kind }),
      onChanged: () => undefined,
    });

    const longText = 'w'.repeat(5_001);
    expect(draft.pasteLongText(longText, (text) => inlineFallback.push(text))).toBe(true);
    await vi.waitFor(() => {
      expect(inlineFallback).toEqual([longText]);
    });
    expect(warnings).toEqual([
      {
        message:
          "Couldn't save the long paste as an attachment. It was kept in the message instead.",
        kind: 'warning',
      },
    ]);
    expect(draft.snapshot().attachments).toHaveLength(0);
  });

  it('renders a 3-line preview for pasted-text attachments and dismisses it on Esc via TuiInputFlow', async () => {
    const editor = new Editor(
      { terminal: { rows: 24 }, requestRender: vi.fn() },
      {
        borderColor: identity,
        selectList: {
          selectedPrefix: identity,
          selectedText: identity,
          description: identity,
          scrollInfo: identity,
          noMatch: identity,
        },
      },
    );
    editor.focused = true;
    const draft = new TuiComposerDraft({
      workspaceDir: process.cwd(),
      resolveAttachment: resolveTuiAttachment,
      append: () => undefined,
      onChanged: () => undefined,
      onAttachmentPlaceholdersChanged: (placeholders) =>
        editor.syncAttachmentPlaceholders(placeholders),
    });

    let inputListener: ((data: string) => unknown) | undefined;
    const flow = new TuiInputFlow({
      tui: {
        requestRender: vi.fn(),
        addInputListener: (fn: (data: string) => unknown) => {
          inputListener = fn;
          return () => {
            inputListener = undefined;
          };
        },
      } as never,
      editor,
      workspaceDir: process.cwd(),
      interaction: { isActive: () => false, scrollByPage: () => undefined } as never,
      interactionSurface: { show: vi.fn(), close: vi.fn() } as never,
      interactionFlow: { hasPending: () => false, showPending: vi.fn() } as never,
      featureFlow: {
        isFeatureScreenActive: () => false,
        toggleTranscriptDetails: vi.fn(),
      } as never,
      commandFlow: {
        catalog: { resolve: () => undefined },
        captureSubmissionSeed: vi.fn(),
        submit: vi.fn(),
        restoreFailedSeed: vi.fn(),
      } as never,
      permissionModeFlow: { cycle: vi.fn() } as never,
      composerDraft: draft,
      liveRunId: () => undefined,
      hasWaitingMessage: () => false,
      restoreWaitingMessage: async () => false,
      openQueueManager: vi.fn(),
      toggleTasks: vi.fn(),
      isStopped: () => false,
      abortLiveTurn: async () => false,
      leaveUi: async () => undefined,
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
      requestInteractionRender: vi.fn(),
    });
    const detach = flow.attach();
    try {
      const longText = `${'abcde'.repeat(1000)}\nsecond line`;
      editor.handleInput(`${startPaste}${longText}${endPaste}`);
      await vi.waitFor(() => {
        expect(draft.snapshot().attachments).toHaveLength(1);
      });
      expect(editor.getText()).toContain('[Pasted text #1 +2 lines]');

      const preview = new TuiComposerImagePreview({
        editor,
        terminalRows: () => 24,
        requestRender: vi.fn(),
      });
      preview.setAttachmentSource(() => draft.snapshot().attachments);
      const rendered = preview.render(80).map(stripAnsi);
      expect(rendered).toHaveLength(3);
      expect(rendered[0]).toContain('[Pasted text #1 +2 lines]');
      expect(rendered[1]).toContain('text/plain');
      expect(rendered[1]).toContain('2 lines');
      expect(rendered[2]).toContain('Sent as a text file');

      // Esc dismisses pasted-text preview
      const handled = inputListener?.('\x1b');
      expect(handled).toEqual({ consume: true });
      expect(preview.render(80)).toEqual([]);
      preview.dispose();
    } finally {
      detach();
      await draft.discard();
    }
  });

  it('pasteInline bypasses onPaste so fallback inserts text inline without recursing', () => {
    const editor = new Editor(
      { terminal: { rows: 24 }, requestRender: vi.fn() },
      {
        borderColor: identity,
        selectList: {
          selectedPrefix: identity,
          selectedText: identity,
          description: identity,
          scrollInfo: identity,
          noMatch: identity,
        },
      },
    );
    const onPaste = vi.fn(() => true);
    editor.onPaste = onPaste;
    editor.pasteInline('hello\nworld');
    expect(onPaste).not.toHaveBeenCalled();
    expect(editor.getExpandedText()).toBe('hello\nworld');
    expect(editor.onPaste).toBe(onPaste);
  });
});
