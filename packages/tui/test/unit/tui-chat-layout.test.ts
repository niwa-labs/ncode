import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { Component, ScrollView } from '../../src/tui/engine/public.js';
import { renderLayoutFrame } from '../../src/tui/engine/layout.js';
import { TuiChatLayout, type TuiChatLayoutParts } from '../../src/tui/shell/chat-layout.js';
import { createTranscriptCell } from '../../src/tui/transcript/model.js';
import { TranscriptStore } from '../../src/tui/transcript/store.js';
import {
  type TranscriptViewAnchor,
  type TranscriptViewRowMap,
  TranscriptView,
} from '../../src/tui/transcript/view.js';

function layoutTerminal(columns: number, rows: number): ConstructorParameters<typeof TuiChatLayout>[0] {
  return { columns, rows } as unknown as ConstructorParameters<typeof TuiChatLayout>[0];
}

function linesComponent(lines: readonly string[] | (() => readonly string[])): Component {
  return {
    render: () => (typeof lines === 'function' ? [...lines()] : [...lines]),
    invalidate: () => undefined,
  };
}

function conversationParts(
  overrides: Partial<TuiChatLayoutParts> = {},
): TuiChatLayoutParts {
  const empty = linesComponent([]);
  return {
    surface: () => 'conversation',
    welcome: empty,
    transcript: empty,
    interaction: empty,
    activity: empty,
    followUp: empty,
    composer: linesComponent(['composer']),
    status: linesComponent(['status']),
    ...overrides,
  };
}

function transcriptFixture() {
  const store = new TranscriptStore([
    createTranscriptCell({
      id: 'user-1',
      turnId: 'turn-1',
      kind: 'user',
      status: 'succeeded',
      content: 'Question for the detached view',
      createdAtMs: 1,
    }),
    createTranscriptCell({
      id: 'assistant-1',
      turnId: 'turn-1',
      kind: 'assistant',
      status: 'succeeded',
      content:
        'TRANSCRIPTMARKER alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu',
      createdAtMs: 2,
    }),
  ]);
  return { store, view: new TranscriptView(store) };
}

describe('TuiChatLayout fullscreen row-map bridge', () => {
  it('bridges transcript row maps with welcome, inset and interaction offsets and clears the snapshot on both invalidation paths', () => {
    const terminal = layoutTerminal(60, 16);
    const { view } = transcriptFixture();
    const interaction = {
      render: () => ['INTERACTION'],
      invalidate: () => undefined,
      isActive: () => true,
    };
    const layout = new TuiChatLayout(
      terminal,
      conversationParts({
        welcome: linesComponent(['WELCOME']),
        transcript: view,
        interaction,
      }),
      () => 'fixed',
    );

    const wideFrame = renderLayoutFrame(layout.fullscreenLayoutRoot, 60, 10, () => undefined);
    const scrollView = wideFrame.primaryScrollView as ScrollView | undefined;
    expect(scrollView).toBeDefined();
    const bodyLines = (scrollView!.render(60) as string[]).map((line) =>
      stripVTControlCharacters(line).trimEnd(),
    );
    const welcomeRow = bodyLines.findIndex((line) => line.includes('WELCOME'));
    const transcriptRow = bodyLines.findIndex((line) => line.includes('TRANSCRIPTMARKER'));
    const interactionRow = bodyLines.findIndex((line) => line.includes('INTERACTION'));
    expect(welcomeRow).toBeGreaterThanOrEqual(0);
    expect(transcriptRow).toBeGreaterThan(welcomeRow);
    expect(interactionRow).toBeGreaterThan(transcriptRow);

    const body = (
      scrollView as unknown as {
        child: { getScrollSnapshot(): unknown; invalidate(): void };
      }
    ).child;
    expect(body.getScrollSnapshot()).toBeDefined();

    scrollView!.scrollTo(0, { disableFollow: true });
    renderLayoutFrame(layout.fullscreenLayoutRoot, 60, 10, () => undefined);
    renderLayoutFrame(layout.fullscreenLayoutRoot, 40, 10, () => undefined);
    expect(scrollView!.didLayoutWidthChange).toBe(true);
    const remap = scrollView!.getResizeRemap();
    expect(remap).toBeDefined();
    expect(remap!.remap(transcriptRow, 0)).toBeDefined();
    expect(remap!.remap(welcomeRow, 0)).toBeUndefined();
    expect(remap!.remap(interactionRow, 0)).toBeUndefined();

    layout.invalidate();
    expect(body.getScrollSnapshot()).toBeUndefined();
    renderLayoutFrame(layout.fullscreenLayoutRoot, 60, 10, () => undefined);
    expect(body.getScrollSnapshot()).toBeDefined();
    body.invalidate();
    expect(body.getScrollSnapshot()).toBeUndefined();
  });

  it('falls back to numeric clamping when the transcript is not row-map aware', () => {
    const terminal = layoutTerminal(60, 16);
    const layout = new TuiChatLayout(
      terminal,
      conversationParts({
        transcript: linesComponent(
          Array.from({ length: 12 }, (_, index) => `plain transcript line ${index}`),
        ),
      }),
      () => 'fixed',
    );
    const wideFrame = renderLayoutFrame(layout.fullscreenLayoutRoot, 60, 8, () => undefined);
    const scrollView = wideFrame.primaryScrollView as ScrollView | undefined;
    expect(scrollView).toBeDefined();
    scrollView!.scrollTo(2, { disableFollow: true });
    expect(() => renderLayoutFrame(layout.fullscreenLayoutRoot, 40, 8, () => undefined)).not.toThrow();
    expect(scrollView!.didLayoutWidthChange).toBe(true);
    expect(scrollView!.getResizeRemap()).toBeUndefined();
    expect(scrollView!.scrollTop).toBe(2);
  });

  it('maps bridge columns by exact padding 1 and 2 in both directions', () => {
    const terminal = layoutTerminal(60, 16);
    const raw = ['T1', 'T2', 'T3'];
    const rowMapTranscript = {
      render: () => raw,
      invalidate: () => undefined,
      getRowMap: () => identityRowMap(raw.length, raw),
    };
    const layout = new TuiChatLayout(
      terminal,
      conversationParts({ transcript: rowMapTranscript }),
      () => 'fixed',
    );

    const narrowFrame = renderLayoutFrame(layout.fullscreenLayoutRoot, 60, 10, () => undefined);
    const scrollView = narrowFrame.primaryScrollView as ScrollView | undefined;
    expect(scrollView).toBeDefined();
    scrollView!.scrollTo(0, { disableFollow: true });
    renderLayoutFrame(layout.fullscreenLayoutRoot, 60, 10, () => undefined);
    // Width 60 reserves a 3-column gutter, so the body lays out at 57 columns: standard padding 1.
    expect(visibleBodyLines(scrollView!, 60)[0]).toBe(' T1');

    renderLayoutFrame(layout.fullscreenLayoutRoot, 80, 10, () => undefined);
    expect(scrollView!.didLayoutWidthChange).toBe(true);
    const toWide = scrollView!.getResizeRemap();
    expect(toWide).toBeDefined();
    // Width 80 lays the body out at 77 columns: wide padding 2. Body column -> transcript col -> body col.
    expect(visibleBodyLines(scrollView!, 80)[0]).toBe('  T1');
    expect(toWide!.remap(1, 5)).toEqual({ row: 1, col: 6 });
    expect(toWide!.remap(1, 1)).toEqual({ row: 1, col: 2 });
    expect(toWide!.remap(1, 0)).toEqual({ row: 1, col: 2 });
    // Rows outside the bridged transcript stay unanchored.
    expect(toWide!.remap(3, 1)).toBeUndefined();

    renderLayoutFrame(layout.fullscreenLayoutRoot, 60, 10, () => undefined);
    expect(scrollView!.didLayoutWidthChange).toBe(true);
    const toNarrow = scrollView!.getResizeRemap();
    expect(toNarrow).toBeDefined();
    expect(toNarrow!.remap(1, 5)).toEqual({ row: 1, col: 4 });
    expect(toNarrow!.remap(1, 2)).toEqual({ row: 1, col: 1 });
    expect(toNarrow!.remap(1, 1)).toEqual({ row: 1, col: 1 });
    expect(toNarrow!.remap(1, 0)).toEqual({ row: 1, col: 1 });
  });
});

const ROW_MAP_OWNER = Symbol('bridge-row-map');

/** Transcript row map with identity row/column mapping for exact bridge column assertions. */
function identityRowMap(height: number, lines: readonly string[]): TranscriptViewRowMap {
  return {
    width: 1,
    height,
    lines,
    anchorAt: (row, col = 0) =>
      ({
        owner: ROW_MAP_OWNER,
        key: `row:${row}`,
        textBefore: row,
        columnDelta: col,
        place: { kind: 'text', atEnd: false },
      }) as TranscriptViewAnchor,
    positionOf: (anchor) => ({ row: anchor.textBefore, col: anchor.columnDelta }),
  };
}

function visibleBodyLines(scrollView: ScrollView, width: number): string[] {
  return scrollView.render(width).map((line) => stripVTControlCharacters(line).trimEnd());
}

describe('TuiChatLayout document inset cache', () => {
  it('keeps cache identity for the same raw transcript array and padding and clears on invalidate', () => {
    const terminal = layoutTerminal(80, 24);
    let raw = ['T1', 'T2', 'T3'];
    const transcript: Component = {
      render: () => raw,
      invalidate: () => undefined,
    };
    const layout = new TuiChatLayout(
      terminal,
      conversationParts({ transcript }),
      () => 'document',
    );
    const cache = layout as unknown as {
      cachedInsetTranscript?: {
        readonly raw: readonly string[];
        readonly padding: number;
        readonly lines: readonly string[];
      };
    };
    const first = layout.render(80);
    const firstCache = cache.cachedInsetTranscript;
    expect(firstCache).toBeDefined();
    expect(firstCache?.raw).toBe(raw);
    expect(firstCache?.padding).toBe(2);
    expect(first.some((line) => line.includes('  T1'))).toBe(true);

    const second = layout.render(80);
    expect(cache.cachedInsetTranscript).toBe(firstCache);
    expect(second).toEqual(first);

    raw = ['T1', 'T2'];
    layout.render(80);
    expect(cache.cachedInsetTranscript).not.toBe(firstCache);
    expect(cache.cachedInsetTranscript?.raw).toBe(raw);

    layout.invalidate();
    expect(cache.cachedInsetTranscript).toBeUndefined();
  });
});
