import { describe, expect, it, vi } from 'vitest';
import { stripVTControlCharacters } from 'node:util';
import { createTranscriptCell } from '../../src/tui/transcript/model.js';
import { TranscriptStore } from '../../src/tui/transcript/store.js';
import { TranscriptVisibilityProjection } from '../../src/tui/transcript/presentation/visibility.js';
import { TranscriptView } from '../../src/tui/transcript/view.js';
import { TranscriptReplayCache } from '../../src/tui/transcript/replay-cache.js';
import { StreamingPresentationPacer } from '../../src/tui/transcript/streaming-presentation.js';
import { TranscriptPresentationController } from '../../src/tui/transcript/presentation/state.js';
import { TuiTurnProjection } from '../../src/tui/controller/projection/turn-projection.js';
import { TuiMainScreen } from '../../src/tui/engine/tui-main-screen.js';
import { renderLayoutFrame } from '../../src/tui/engine/layout.js';
import type { ScrollView } from '../../src/tui/engine/public.js';
import { TuiChatLayout } from '../../src/tui/shell/chat-layout.js';
import { tuiMarkdownTheme } from '../../src/tui/theme/runtime.js';
import { TuiTranscriptPanel } from '../../src/tui/features/transcript/panel.js';
import { TuiSessionHistoryExplorer } from '../../src/tui/features/session-mutation/history-explorer.js';

function createTranscript(count: number, start = 0) {
  return Array.from({ length: count }, (_, offset) => {
    const index = start + offset;
    return createTranscriptCell({
      id: `message-${index}`,
      turnId: `turn-${index}`,
      kind: 'final-summary',
      status: 'succeeded',
      content: `message ${index}`,
      createdAtMs: index,
    });
  });
}

describe('transcript performance boundaries', () => {
  it('does not serialize stable large cell payloads when the active tail changes', () => {
    const store = new TranscriptStore(createTranscript(3));
    const large = 'long tool output '.repeat(10_000);
    store.upsert({ id: 'message-0', detail: large });
    const view = new TranscriptView(store);
    view.render(80);
    store.upsert({ id: 'message-2', content: 'new tail' });
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      expect(view.render(80).join('\n')).toContain('new tail');
      expect(stringify.mock.calls.some(([value]) => Array.isArray(value) && value.includes(large))).toBe(false);
      expect(view.getPerformanceSnapshot().unitCacheHits).toBe(2);
    } finally {
      stringify.mockRestore();
    }
  });

  it('invalidates versioned cells on deltas, replacement and source switches', () => {
    const first = new TranscriptStore(createTranscript(1));
    const second = new TranscriptStore([{ ...createTranscript(1)[0]!, content: 'other source' }]);
    let source = first;
    const view = new TranscriptView(() => source);
    expect(view.render(80).join('\n')).toContain('message 0');
    first.queueTextDelta('message-0', ' delta');
    first.flushTextDeltas(1);
    expect(view.render(80).join('\n')).toContain('message 0 delta');
    source = second;
    expect(view.render(80).join('\n')).toContain('other source');
    second.clear();
    second.upsert({ ...createTranscript(1)[0]!, content: 'replacement' });
    expect(view.render(80).join('\n')).toContain('replacement');
  });

  it('skips projection when the Runtime-backed source revision is unchanged', () => {
    const store = new TranscriptStore(createTranscript(100));
    const cellAt = vi.spyOn(store, 'cellAt');
    const view = new TranscriptView(store);
    view.render(80);
    cellAt.mockClear();

    view.render(80);

    expect(cellAt).not.toHaveBeenCalled();
  });

  it('keeps projection and render caches bounded for a 12k-cell transcript', () => {
    const store = new TranscriptStore(createTranscript(12_000));
    const view = new TranscriptView(store, {
      maxInitialTurns: 30,
      maxProjectedTurns: 60,
    });

    expect(view.render(80).join('\n')).toContain('message 11999');
    expect(view.getPerformanceSnapshot()).toMatchObject({
      sourceUnits: 12_000,
      projectedUnits: 30,
      renderedUnits: 30,
      hiddenTurns: 11_970,
      projectionVisitedCells: 30,
      unitCacheEntries: 30,
      windowRolls: 0,
    });

    for (const cell of createTranscript(80, 12_000)) store.upsert(cell);
    expect(view.render(80).join('\n')).toContain('message 12079');
    expect(store.snapshot()).toHaveLength(12_080);
    expect(view.getPerformanceSnapshot()).toMatchObject({
      sourceUnits: 12_080,
      projectedUnits: 30,
      renderedUnits: 30,
      hiddenTurns: 12_050,
      projectionVisitedCells: 30,
      unitCacheEntries: 30,
      windowRolls: 1,
    });
  });

  it('reuses stable render units when only one transcript cell changes', () => {
    const store = new TranscriptStore(createTranscript(100));
    const view = new TranscriptView(store);
    view.render(80);

    store.upsert({
      id: 'message-99',
      content: 'message 99 updated',
      updatedAtMs: 101,
    });
    view.render(80);

    expect(view.getPerformanceSnapshot()).toMatchObject({
      projectedUnits: 30,
      unitCacheHits: 29,
      unitCacheMisses: 1,
    });
  });

  it('caps a dense multi-turn projection by cells as well as turns', () => {
    const store = new TranscriptStore(
      createTranscript(12_000).map((cell, index) => ({
        ...cell,
        turnId: `turn-${Math.floor(index / 40)}`,
      })),
    );
    const view = new TranscriptView(store);

    view.render(80);

    expect(view.getPerformanceSnapshot()).toMatchObject({
      sourceUnits: 12_000,
      projectedCells: 1_000,
      projectedUnits: 1_000,
      renderedUnits: 1_000,
      projectionVisitedCells: 1_000,
    });
  });
});

describe('assistant Markdown settlement', () => {
  const answer = [
    'Intro paragraph.',
    '',
    '```ts',
    'const first = 1;',
    '```',
    '',
    'Middle paragraph.',
    '',
    '```ts',
    'const second = 2;',
    '```',
    '',
    'Closing paragraph.',
  ].join('\n');

  function assistant(status: 'running' | 'succeeded') {
    return createTranscriptCell({
      id: 'assistant-1',
      turnId: 'turn-1',
      kind: 'assistant',
      status,
      content: answer,
      createdAtMs: 1,
    });
  }

  it('keeps streamed Markdown when the turn settles instead of rendering it again', () => {
    const store = new TranscriptStore([assistant('running')]);
    const view = new TranscriptView(store);
    view.render(80);
    const highlight = vi.spyOn(tuiMarkdownTheme, 'highlightCode');
    try {
      store.upsert({ id: 'assistant-1', status: 'succeeded' });
      const settled = view.render(80);

      expect(highlight).not.toHaveBeenCalled();
      expect(settled).toEqual(new TranscriptView(new TranscriptStore([assistant('succeeded')])).render(80));
    } finally {
      highlight.mockRestore();
    }
  });
});

describe('streaming assistant presentation pacing', () => {
  function fakeClock() {
    let nowMs = 0;
    const timers: { dueMs: number; callback: () => void }[] = [];
    return {
      timers,
      clock: {
        now: () => nowMs,
        setTimeout: (callback: () => void, delayMs: number) => {
          const timer = { dueMs: nowMs + delayMs, callback };
          timers.push(timer);
          return timer;
        },
        clearTimeout: (handle: unknown) => {
          const index = timers.indexOf(handle as (typeof timers)[number]);
          if (index >= 0) timers.splice(index, 1);
        },
      },
      advance(ms: number) {
        nowMs += ms;
        for (const timer of timers.filter((entry) => entry.dueMs <= nowMs)) {
          timers.splice(timers.indexOf(timer), 1);
          timer.callback();
        }
      },
    };
  }

  function streamingTranscript() {
    return new TranscriptStore([
      createTranscriptCell({
        id: 'assistant-1',
        turnId: 'turn-1',
        kind: 'assistant',
        status: 'running',
        content: 'first',
        createdAtMs: 1,
      }),
      createTranscriptCell({
        id: 'status-1',
        turnId: 'turn-1',
        kind: 'final-summary',
        status: 'succeeded',
        content: 'status one',
        createdAtMs: 2,
      }),
    ]);
  }

  it('re-presents streaming text between commits and delivers the newest text in a trailing frame', () => {
    const time = fakeClock();
    const requestRender = vi.fn();
    const store = streamingTranscript();
    const view = new TranscriptView(store, {
      requestRender,
      streamingPresentationClock: time.clock,
    });
    expect(view.render(80).join('\n')).toContain('first');

    store.upsert({ id: 'assistant-1', content: 'first second' });
    store.upsert({ id: 'status-1', content: 'status two' });
    const held = view.render(80).join('\n');
    // Only the streaming unit is paced; the rest of the transcript is current.
    expect(held).not.toContain('second');
    expect(held).toContain('status two');
    store.upsert({ id: 'assistant-1', content: 'first second third' });
    view.render(80);
    expect(time.timers).toHaveLength(1);

    time.advance(16);
    expect(requestRender).toHaveBeenCalledTimes(1);
    expect(view.render(80).join('\n')).toContain('first second third');
  });

  it('shows the complete answer as soon as the reply settles', () => {
    const time = fakeClock();
    const requestRender = vi.fn();
    const store = streamingTranscript();
    const view = new TranscriptView(store, {
      requestRender,
      streamingPresentationClock: time.clock,
    });
    view.render(80);
    store.upsert({ id: 'assistant-1', content: 'first second' });
    view.render(80);

    store.upsert({ id: 'assistant-1', status: 'succeeded', content: 'first second final' });
    expect(view.render(80).join('\n')).toContain('first second final');
    expect(time.timers).toHaveLength(0);
  });

  it('renders streaming text immediately after a width change', () => {
    const time = fakeClock();
    const store = streamingTranscript();
    const view = new TranscriptView(store, {
      requestRender: vi.fn(),
      streamingPresentationClock: time.clock,
    });
    view.render(80);
    store.upsert({ id: 'assistant-1', content: 'first second' });
    expect(view.render(60).join('\n')).toContain('first second');
  });

  it('never holds streaming text when the view cannot schedule a trailing frame', () => {
    const store = streamingTranscript();
    const view = new TranscriptView(store);
    view.render(80);
    store.upsert({ id: 'assistant-1', content: 'first second' });
    expect(view.render(80).join('\n')).toContain('first second');
  });

  it('sizes the hold from the render cost within one frame and a quarter second', () => {
    const time = fakeClock();
    const pacer = new StreamingPresentationPacer(vi.fn(), time.clock);
    const due = (costMs: number) => {
      pacer.commit('unit', 80, ['line'], costMs);
      let elapsed = 0;
      while (pacer.held('unit', 80)) {
        time.advance(1);
        elapsed += 1;
      }
      return elapsed;
    };
    expect(due(1)).toBe(16);
    expect(due(40)).toBe(80);
    expect(due(5_000)).toBe(250);
  });
});

// Full replay after append-only trimming used to highlight every discarded code block again.
it('reuses trimmed code rows on history replay while still reflecting edits and width changes', () => {
  const store = new TranscriptStore(Array.from({ length: 12 }, (_, i) => createTranscriptCell({
    id: `replay-${i}`, turnId: `turn-${i}`, kind: 'assistant', status: 'succeeded',
    content: `Block ${i}\n\n\`\`\`ts\nconst value = ${i};\n\`\`\``, createdAtMs: i,
  })));
  const view = new TranscriptView(store, { appendOnly: () => true, retainedRows: { high: 20, low: 10 } });
  view.render(80);
  view.render(80);
  store.upsert({ id: 'replay-11', content: 'Latest block\n\n```ts\nconst tail = 11;\n```' });
  view.render(80); // A later update prunes the prefix now owned by native history.
  const full = new TranscriptView(store, { maxInitialTurns: 100 }).render(80);
  expect(view.isTrimmed()).toBe(true);
  const highlight = vi.spyOn(tuiMarkdownTheme, 'highlightCode');
  try {
    view.resetNativeHistory();
    expect(view.render(80)).toEqual(full);
    expect(highlight).not.toHaveBeenCalled();
    view.render(80);
    view.render(80);
    store.upsert({ id: 'replay-0', content: 'Edited\n\n```ts\nconst changed = 42;\n```' });
    view.resetNativeHistory();
    expect(view.render(80)).toEqual(new TranscriptView(store, { maxInitialTurns: 100 }).render(80));
    highlight.mockClear();
    view.resetNativeHistory();
    const resized = view.render(40);
    expect(highlight).toHaveBeenCalled();
    expect(resized).toEqual(new TranscriptView(store, { maxInitialTurns: 100 }).render(40));
    view.render(40);
    store.upsert({ id: 'replay-11', content: 'Tail update after resize' });
    view.render(40);
    view.invalidate(); // Theme changes invalidate both live and archived rows.
    highlight.mockClear();
    view.resetNativeHistory();
    const invalidated = view.render(40);
    expect(highlight).toHaveBeenCalled();
    expect(invalidated).toEqual(new TranscriptView(store, { maxInitialTurns: 100 }).render(40));
    view.dispose();
    store.clear();
    store.upsert(createTranscriptCell({ id: 'replay-0', kind: 'assistant', status: 'succeeded', content: 'Replacement session', createdAtMs: 99 }));
    expect(view.render(40).join('\n')).toContain('Replacement session');
    expect(view.render(40).join('\n')).not.toContain('const changed');
  } finally { highlight.mockRestore(); view.dispose(); }
});

it('bounds replay retention by payload and entry count and releases consumed rows', () => {
  const unit = { width: 80, signature: 'settled', lines: ['rendered row'] };
  const countBound = new TranscriptReplayCache(100_000, 2);
  countBound.set('old', unit);
  countBound.set('middle', unit);
  countBound.set('new', unit);
  expect(countBound.take('old')).toBeUndefined();
  expect(countBound.take('middle')).toEqual(unit);
  expect(countBound.take('middle')).toBeUndefined();
  countBound.clear();
  expect(countBound.take('new')).toBeUndefined();
  const payloadBound = new TranscriptReplayCache(1000, 100);
  const large = { ...unit, lines: ['x'.repeat(250)] };
  payloadBound.set('old', large);
  payloadBound.set('new', large);
  expect(payloadBound.take('old')).toBeUndefined();
  expect(payloadBound.take('new')).toEqual(large);
  payloadBound.set('too-large', { ...unit, signature: 's'.repeat(1000) });
  expect(payloadBound.take('too-large')).toBeUndefined();
});

it('does not replay archived rows from a different source after native history reset', () => {
  const makeStore = (label: string) => new TranscriptStore(Array.from({ length: 12 }, (_, i) => createTranscriptCell({
    id: `source-${i}`, turnId: `turn-${i}`, kind: 'assistant', status: 'succeeded',
    content: `${label} ${i}\n\nparagraph`, createdAtMs: i,
  })));
  let source = makeStore('OLD');
  const view = new TranscriptView(() => source, { appendOnly: () => true, retainedRows: { high: 20, low: 10 } });
  view.render(80);
  view.render(80);
  source.upsert({ id: 'source-11', content: 'updated tail' });
  view.render(80);
  expect(view.isTrimmed()).toBe(true);
  source = makeStore('NEW');
  view.resetNativeHistory();
  const result = view.render(80);
  expect(result).toEqual(new TranscriptView(source, { maxInitialTurns: 100 }).render(80));
  expect(result.join('\n')).not.toContain('OLD');
});

describe('long-session production pipeline regressions (#685, #686)', () => {
  it('forwards cellRevision through TranscriptVisibilityProjection and skips snapshot() clones on ordinary streaming deltas', () => {
    const store = new TranscriptStore();
    const visibility = new TranscriptVisibilityProjection(store);
    const turnProjection = new TuiTurnProjection({
      transcript: store,
      now: () => 1_000,
      onChange: () => undefined,
    });
    const view = new TranscriptView(visibility, {
      displayModes: new TranscriptPresentationController(),
    });
    const largeThinking = 'thinking line '.repeat(2_000);
    const largeToolDetail = 'tool output payload '.repeat(3_000);

    turnProjection.beginTurn('turn-1', 1_000);
    turnProjection.applyStreamEvent('turn-1', {
      type: 'message',
      message: {
        id: 'msg-1',
        turnId: 'turn-1',
        role: 'assistant',
        thinking: largeThinking,
        thinkingDurationMs: 1_200,
        toolCalls: [
          {
            id: 'call-1',
            name: 'run_code',
            status: 2,
            input: '{"description":"batch 1"}',
            output: largeToolDetail,
            durationMs: 500,
          },
        ],
        timestamp: 1_010,
      },
    });
    view.render(100);

    const snapshotSpy = vi.spyOn(store, 'snapshot');
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      turnProjection.applyStreamEvent('turn-1', {
        type: 'delta',
        turnId: 'turn-1',
        messageId: 'msg-2',
        role: 'assistant',
        started: true,
        thinking: 'next step reasoning',
        timestamp: 1_020,
      });
      turnProjection.applyStreamEvent('turn-1', {
        type: 'delta',
        turnId: 'turn-1',
        messageId: 'msg-2',
        role: 'assistant',
        toolCalls: [{ id: 'call-2', name: 'run_code', status: 1, input: '{"description":"batch' }],
        timestamp: 1_025,
      });
      expect(snapshotSpy).not.toHaveBeenCalled();

      view.render(100);
      const serializedLarge = stringifySpy.mock.calls.some(
        ([value]) =>
          Array.isArray(value) &&
          (value.includes(largeThinking) || value.includes(largeToolDetail)),
      );
      expect(serializedLarge).toBe(false);
    } finally {
      stringifySpy.mockRestore();
      snapshotSpy.mockRestore();
    }
  });

  it('bounds appendOnly single-turn projection, hoists turnCount reads, and retains full offscreen thinking and tool payloads after trimming', () => {
    const store = new TranscriptStore();
    const visibility = new TranscriptVisibilityProjection(store);
    const turnProjection = new TuiTurnProjection({
      transcript: store,
      now: () => 1_000,
      onChange: () => undefined,
    });
    const view = new TranscriptView(visibility, {
      displayModes: new TranscriptPresentationController(),
      appendOnly: () => true,
      retainedRows: { high: 20, low: 10 },
    });
    const turnId = 'turn-proactive-advisor';
    turnProjection.projectOptimisticUserMessage('req-1', 'review all 500 files', 999);
    turnProjection.acceptOptimisticUserMessage('req-1', turnId, 1_000);
    turnProjection.beginTurn(turnId, 1_000);
    store.upsert({
      id: 'permission:denied-1',
      turnId,
      kind: 'permission',
      status: 'resolved',
      title: 'Bash',
      content: 'rm -rf dist',
      detail: 'Denied · rm -rf dist',
      createdAtMs: 1_001,
      updatedAtMs: 1_002,
    });
    store.upsert({
      id: 'shell:exit-1',
      turnId,
      kind: 'shell',
      status: 'failed',
      title: 'exit 2',
      content: 'false',
      detail: 'Command exited with code 2',
      createdAtMs: 1_003,
      updatedAtMs: 1_004,
    });

    for (let step = 1; step <= 30; step += 1) {
      const msgId = `msg-${step}`;
      const runId = `run-${step}`;
      turnProjection.applyStreamEvent(turnId, {
        type: 'message',
        message: {
          id: msgId,
          turnId,
          role: 'assistant',
          thinking: `step ${step} reasoning `.repeat(400),
          thinkingDurationMs: 1_500,
          toolCalls: [
            {
              id: runId,
              name: 'run_code',
              status: 2,
              input: JSON.stringify({ description: `Batch ${step}` }),
              output: `batch ${step} tool detail `.repeat(600),
              durationMs: 300,
            },
            {
              id: `child-${step}`,
              parentToolCallId: runId,
              name: 'read',
              status: step === 2 ? 1 : 2,
              input: JSON.stringify({ path: `file-${step}.md` }),
              output: `file ${step} content `.repeat(400),
              durationMs: 25,
            },
          ],
          timestamp: 1_000 + step * 10,
        },
      });
      view.render(100);
    }

    expect(view.isTrimmed()).toBe(true);
    // Trimming is a projection concern: canonical cells keep their full thinking and
    // tool detail for replay, the inspector, and search.
    const snapshot = store.snapshot();
    const firstThinking = snapshot.find(
      (cell) => cell.kind === 'thinking' && cell.sourceMessageId === 'msg-1',
    );
    expect(firstThinking?.durationMs).toBe(1_500);
    expect(firstThinking?.content).toContain('step 1 reasoning');
    expect(store.get('tool:turn-proactive-advisor:run-1')?.detail).toContain(
      'batch 1 tool detail',
    );
    expect(store.get('tool:turn-proactive-advisor:child-1')?.detail).toContain(
      'file 1 content',
    );
    // An unsettled PTC child under a settled run_code parent also keeps its detail.
    expect(store.get('tool:turn-proactive-advisor:child-2')?.status).toBe('running');
    expect(store.get('tool:turn-proactive-advisor:child-2')?.detail).toContain('file 2 content');
    // Non-tool receipt cells keep their detail across trimming and native-history replay
    // so denied receipts never flip to approved.
    expect(store.get('permission:denied-1')?.detail).toBe('Denied · rm -rf dist');
    expect(store.get('shell:exit-1')?.detail).toBe('Command exited with code 2');
    const replayView = new TranscriptView(visibility, {
      displayModes: new TranscriptPresentationController(),
      maxInitialTurns: 100,
      maxCellsPerTurn: 200,
    });
    const replayed = replayView.render(100).join('\n');
    expect(replayed).toContain('Denied · rm -rf dist');
    expect(replayed).toContain('batch 1 tool detail');
    // Active tail cells keep their full payloads.
    expect(store.get('tool:turn-proactive-advisor:run-30')?.detail).toContain(
      'batch 30 tool detail',
    );
    // Trimming skips the leading source prefix instead of rescanning historical cells.
    const mapGetSpy = vi.spyOn(Map.prototype, 'get');
    try {
      for (let step = 31; step <= 38; step += 1) {
        const runId = `run-${step}`;
        turnProjection.applyStreamEvent(turnId, {
          type: 'message',
          message: {
            id: `msg-${step}`,
            turnId,
            role: 'assistant',
            thinking: `step ${step} reasoning `.repeat(200),
            thinkingDurationMs: 500,
            toolCalls: [{ id: runId, name: 'run_code', status: 2, input: '{}', output: 'ok' }],
            timestamp: 1_000 + step * 10,
          },
        });
        view.render(100);
      }
      expect(
        mapGetSpy.mock.calls.some(([key]) => key === 'tool:turn-proactive-advisor:run-1'),
      ).toBe(false);
      expect(
        mapGetSpy.mock.calls.some(([key]) => key === 'tool:turn-proactive-advisor:run-3'),
      ).toBe(false);
    } finally {
      mapGetSpy.mockRestore();
    }
    // Settling the earlier running tool keeps its detail as well.
    store.upsert({
      id: 'tool:turn-proactive-advisor:child-2',
      status: 'succeeded',
      updatedAtMs: 1_500,
    });
    expect(store.get('tool:turn-proactive-advisor:child-2')?.status).toBe('succeeded');
    expect(store.get('tool:turn-proactive-advisor:child-2')?.detail).toContain('file 2 content');

    let turnCountReads = 0;
    const readTurnCount = Object.getOwnPropertyDescriptor(
      TranscriptVisibilityProjection.prototype,
      'turnCount',
    )?.get;
    if (!readTurnCount) throw new Error('Missing TranscriptVisibilityProjection.turnCount getter');
    const turnCountSpy = vi.spyOn(visibility, 'turnCount', 'get').mockImplementation(() => {
      turnCountReads += 1;
      return readTurnCount.call(visibility);
    });
    try {
      turnProjection.applyStreamEvent(turnId, {
        type: 'delta',
        turnId,
        messageId: 'msg-39',
        role: 'assistant',
        started: true,
        content: 'tail token',
        timestamp: 2_000,
      });
      view.render(100);
      expect(turnCountReads).toBeLessThanOrEqual(2);
      expect(view.getPerformanceSnapshot().projectionVisitedCells).toBeLessThan(store.length / 2);
    } finally {
      turnCountSpy.mockRestore();
    }
  });

  it('keeps live streaming decode window free of UI render backpressure across a 300-step 50KB PTC turn', async () => {
    const nullComponent = { render: () => [] as string[], invalidate: () => undefined };
    const terminal = {
      columns: 210,
      rows: 55,
      start() {},
      stop() {},
      write() {},
      hideCursor() {},
      showCursor() {},
      clearScreen() {},
      setTitle() {},
    };
    const tui = new TuiMainScreen(terminal as never);
    const store = new TranscriptStore();
    const visibility = new TranscriptVisibilityProjection(store);
    const view = new TranscriptView(visibility, {
      displayModes: new TranscriptPresentationController(),
      appendOnly: () => true,
      requestRender: () => tui.requestRender(),
    });
    const layout = new TuiChatLayout(
      terminal as never,
      {
        surface: () => 'conversation',
        welcome: nullComponent,
        transcript: view,
        interaction: nullComponent,
        activity: nullComponent,
        followUp: nullComponent,
        composer: nullComponent,
        status: nullComponent,
      },
      () => 'document',
    );
    tui.addChild(layout);
    (tui as unknown as { started: boolean }).started = true;
    const turnProjection = new TuiTurnProjection({
      transcript: store,
      now: Date.now,
      onChange: () => tui.requestRender(),
    });
    const turnId = 'turn-long-e2e';
    turnProjection.beginTurn(turnId, Date.now());

    const heavyOutput = 'batch verification output '.repeat(200);
    const heavyThinking = 'verifying invariants '.repeat(100);
    for (let step = 1; step <= 300; step += 1) {
      const runId = `run-${step}`;
      const calls = [
        {
          id: runId,
          name: 'run_code',
          status: 2,
          input: JSON.stringify({ description: `Step ${step}` }),
          output: heavyOutput,
          durationMs: 400,
        },
        ...Array.from({ length: 6 }, (_, c) => ({
          id: `child-${step}-${c}`,
          parentToolCallId: runId,
          name: 'read',
          status: 2,
          input: JSON.stringify({ path: `doc-${step}-${c}.md` }),
          output: heavyOutput,
          durationMs: 20,
        })),
      ];
      turnProjection.applyStreamEvent(turnId, {
        type: 'message',
        message: {
          id: `msg-${step}`,
          turnId,
          role: 'assistant',
          thinking: heavyThinking,
          thinkingDurationMs: 1_000,
          toolCalls: calls,
          timestamp: Date.now(),
        },
      });
      if (step === 1) tui.renderNow();
    }
    tui.renderNow();
    tui.renderNow();

    const snapshotSpy = vi.spyOn(store, 'snapshot');
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    let maxFrameMisses = 0;
    let minFrameHits = Number.POSITIVE_INFINITY;
    const origDoRender = (tui as unknown as { doRender: () => void }).doRender.bind(tui);
    (tui as unknown as { doRender: () => void }).doRender = () => {
      origDoRender();
      const perf = view.getPerformanceSnapshot();
      maxFrameMisses = Math.max(maxFrameMisses, perf.unitCacheMisses);
      minFrameHits = Math.min(minFrameHits, perf.unitCacheHits);
    };

    try {
      for (let index = 1; index <= 40; index += 1) {
        turnProjection.applyStreamEvent(turnId, {
          type: 'delta',
          turnId,
          messageId: 'msg-live',
          role: 'assistant',
          ...(index === 1 ? { started: true } : {}),
          thinking: `live token ${index} `,
          timestamp: 100_000 + index,
        });
        if (index % 8 === 0) tui.renderNow();
      }
      tui.stop({ preserveScreen: true });

      // Load-independent O(1) streaming invariants across a 300-step (~2,100-row) turn:
      // 0 transcript snapshot clones, 0 historical payload JSON serializations, and full
      // unit-cache reuse for all 300 settled steps on every interleaved frame.
      expect(snapshotSpy).not.toHaveBeenCalled();
      const serializedHistoricalPayload = stringifySpy.mock.calls.some(
        ([value]) =>
          Array.isArray(value) && (value.includes(heavyOutput) || value.includes(heavyThinking)),
      );
      expect(serializedHistoricalPayload).toBe(false);
      expect(minFrameHits).toBeGreaterThanOrEqual(300 * 2 - 1);
      expect(maxFrameMisses).toBeLessThanOrEqual(3);
    } finally {
      stringifySpy.mockRestore();
      snapshotSpy.mockRestore();
    }
  }, 30_000);
});

describe('cached view anchor mapping', () => {
  function mappingStore() {
    return new TranscriptStore([
      ...Array.from({ length: 5 }, (_, index) =>
        createTranscriptCell({
          id: `old-${index}`,
          turnId: `old-turn-${index}`,
          kind: 'final-summary',
          status: 'succeeded',
          content: `old message ${index}`,
          createdAtMs: index,
        }),
      ),
      createTranscriptCell({
        id: 'user-visible',
        turnId: 'visible-turn',
        kind: 'user',
        status: 'succeeded',
        content: 'Question with map target',
        createdAtMs: 100,
      }),
      createTranscriptCell({
        id: 'assistant-visible',
        turnId: 'visible-turn',
        kind: 'assistant',
        status: 'succeeded',
        content: 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda',
        createdAtMs: 105,
      }),
      createTranscriptCell({
        id: 'read-1',
        turnId: 'visible-turn',
        kind: 'tool',
        status: 'succeeded',
        title: 'read',
        content: 'src/a.ts',
        createdAtMs: 110,
      }),
      createTranscriptCell({
        id: 'read-2',
        turnId: 'visible-turn',
        kind: 'tool',
        status: 'succeeded',
        title: 'read',
        content: 'src/b.ts',
        createdAtMs: 111,
      }),
      createTranscriptCell({
        id: 'run-1',
        turnId: 'visible-turn',
        kind: 'tool',
        status: 'succeeded',
        title: 'run_code',
        toolCallId: 'run-call',
        content: JSON.stringify({ description: 'batch' }),
        detail: 'tool output line',
        createdAtMs: 120,
      }),
      createTranscriptCell({
        id: 'child-1',
        turnId: 'visible-turn',
        kind: 'tool',
        status: 'succeeded',
        title: 'read',
        parentToolCallId: 'run-call',
        content: 'src/c.ts',
        createdAtMs: 121,
      }),
      createTranscriptCell({
        id: 'final-visible',
        turnId: 'visible-turn',
        kind: 'final-summary',
        status: 'succeeded',
        content: 'done',
        createdAtMs: 130,
      }),
    ]);
  }

  it('maps notices, groups and separators, keeps map identity on cache hits, and never renders for anchor calls', () => {
    const store = mappingStore();
    const view = new TranscriptView(store, { maxInitialTurns: 2, maxCellsPerTurn: 40 });
    const frame = view.render(80);
    const map = view.getRowMap();
    expect(map).toBeDefined();
    expect(map?.lines).toBe(frame);
    expect(map?.height).toBe(frame.length);

    const keys = frame.map((_, row) => view.anchorAt(row, 0)?.key);
    expect(keys[0]).toBe('notice:hidden-turns');
    expect(keys[1]).toBe('notice:hidden-turns');
    expect(keys.some((key) => key?.startsWith('read-group:'))).toBe(true);
    expect(keys.some((key) => key?.startsWith('ptc-group:'))).toBe(true);
    expect(keys.some((key) => key?.startsWith('separator:'))).toBe(true);

    const thetaRow = frame.findIndex((line) =>
      stripVTControlCharacters(line).includes('theta'),
    );
    expect(thetaRow).toBeGreaterThanOrEqual(0);
    const thetaCol = stripVTControlCharacters(frame[thetaRow]!).indexOf('theta');
    const thetaAnchor = view.anchorAt(thetaRow, thetaCol);
    expect(thetaAnchor).toBeDefined();
    expect(view.positionOf(thetaAnchor!)).toEqual({ row: thetaRow, col: thetaCol });

    const cellAtSpy = vi.spyOn(store, 'cellAt');
    const before = view.getPerformanceSnapshot();
    for (let row = 0; row < frame.length; row += 1) {
      const anchor = view.anchorAt(row, 0);
      expect(anchor).toBeDefined();
      const position = view.positionOf(anchor!);
      expect(position).toBeDefined();
      expect(position?.row).toBe(row);
    }
    expect(cellAtSpy).not.toHaveBeenCalled();
    expect(view.getPerformanceSnapshot()).toEqual(before);
    cellAtSpy.mockRestore();

    const cached = view.render(80);
    expect(cached).toBe(frame);
    expect(view.getRowMap()).toBe(map);

    const cellStore = new TranscriptStore(mappingStore().snapshot());
    const arrayView = new TranscriptView(() => cellStore.snapshot());
    const arrayFrame = arrayView.render(80);
    const arrayMap = arrayView.getRowMap();
    const arrayCached = arrayView.render(80);
    expect(arrayCached).toBe(arrayFrame);
    expect(arrayView.getRowMap()).toBe(arrayMap);
  });

  it('keeps each frame row map independent while resolving anchors across widths', () => {
    const store = new TranscriptStore([
      createTranscriptCell({
        id: 'wide-cell',
        kind: 'assistant',
        status: 'succeeded',
        content:
          'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau',
        createdAtMs: 1,
      }),
    ]);
    const view = new TranscriptView(store);
    const wide = view.render(100);
    const wideMap = view.getRowMap();
    expect(wideMap).toBeDefined();
    const widePlain = stripVTControlCharacters(wide.join('\n')).split('\n');
    const wideRow = widePlain.findIndex((line) => line.includes('theta'));
    const wideCol = widePlain[wideRow]!.indexOf('theta');
    expect(wideRow).toBeGreaterThanOrEqual(0);

    const narrow = view.render(32);
    const narrowMap = view.getRowMap();
    expect(narrowMap).toBeDefined();
    expect(narrowMap).not.toBe(wideMap);
    const narrowPlain = stripVTControlCharacters(narrow.join('\n')).split('\n');

    const cellAtSpy = vi.spyOn(store, 'cellAt');
    const before = view.getPerformanceSnapshot();
    // The scroll update measures the old frame only after the new width's frame replaced
    // the view cache, so snapshot A must measure its own lines and resolve through snapshot B.
    const anchorA = wideMap!.anchorAt(wideRow, wideCol);
    expect(anchorA).toBeDefined();
    expect(wideMap!.positionOf(anchorA!)).toEqual({ row: wideRow, col: wideCol });
    const narrowPosition = narrowMap!.positionOf(anchorA!);
    expect(narrowPosition).toBeDefined();
    expect(narrowPlain[narrowPosition!.row]!.slice(narrowPosition!.col)).toMatch(/^theta/u);
    expect(cellAtSpy).not.toHaveBeenCalled();
    expect(view.getPerformanceSnapshot()).toEqual(before);
    cellAtSpy.mockRestore();

    const cached = view.render(32);
    expect(cached).toBe(narrow);
    expect(view.getRowMap()).toBe(narrowMap);
    expect(narrowMap!.lines).toBe(narrow);
  });

  it('remaps a mid-row anchor across reflow and falls back for missing or truncated anchors', () => {
    const store = new TranscriptStore([
      createTranscriptCell({
        id: 'long-assistant',
        turnId: 'turn-1',
        kind: 'assistant',
        status: 'succeeded',
        content:
          'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau',
        createdAtMs: 1,
      }),
    ]);
    const view = new TranscriptView(store);
    const wide = view.render(100);
    const widePlain = stripVTControlCharacters(wide.join('\n')).split('\n');
    const wideRow = widePlain.findIndex((line) => line.includes('theta'));
    const wideCol = widePlain[wideRow]!.indexOf('theta');
    const anchor = view.anchorAt(wideRow, wideCol);
    expect(anchor).toBeDefined();
    expect(view.positionOf(anchor!)).toEqual({ row: wideRow, col: wideCol });

    const narrow = view.render(24);
    const narrowPlain = stripVTControlCharacters(narrow.join('\n')).split('\n');
    const narrowPosition = view.positionOf(anchor);
    expect(narrowPosition).toBeDefined();
    expect(narrowPosition?.row).not.toBe(wideRow);
    expect(narrowPosition?.col).not.toBe(wideCol);
    expect(narrowPlain[narrowPosition!.row]!.slice(narrowPosition!.col)).toMatch(/^theta/u);
    expect(view.anchorAt(-1, 0)).toBeUndefined();
    expect(view.anchorAt(narrow.length, 0)).toBeUndefined();

    const truncStore = new TranscriptStore([
      createTranscriptCell({
        id: 'truncated',
        kind: 'assistant',
        status: 'succeeded',
        content: 'one two three four five six seven eight nine ten',
        createdAtMs: 1,
      }),
    ]);
    const truncView = new TranscriptView(truncStore);
    truncView.render(30);
    const truncatedAnchor = truncView.anchorAt(0, 0);
    expect(truncatedAnchor).toBeDefined();
    truncStore.upsert({ id: 'truncated', content: 'short' });
    const shortened = truncView.render(30);
    const clamped = truncView.positionOf(truncatedAnchor!);
    expect(clamped).toBeDefined();
    expect(clamped!.row).toBeGreaterThanOrEqual(0);
    expect(clamped!.row).toBeLessThan(shortened.length);

    const removalStore = new TranscriptStore([
      createTranscriptCell({
        id: 'gone',
        kind: 'assistant',
        status: 'succeeded',
        content: 'removed unit',
        createdAtMs: 1,
      }),
    ]);
    const removalView = new TranscriptView(removalStore);
    removalView.render(60);
    const goneAnchor = removalView.anchorAt(0, 0);
    expect(goneAnchor?.key).toBe('cell:gone');
    removalStore.remove('gone');
    expect(removalView.render(60)).toEqual([]);
    expect(removalView.positionOf(goneAnchor!)).toBeUndefined();

    const firstSource = new TranscriptStore([
      createTranscriptCell({
        id: 'same-id',
        kind: 'assistant',
        status: 'succeeded',
        content: 'ALPHA',
        createdAtMs: 1,
      }),
    ]);
    const secondSource = new TranscriptStore([
      createTranscriptCell({
        id: 'same-id',
        kind: 'assistant',
        status: 'succeeded',
        content: 'BETA',
        createdAtMs: 1,
      }),
    ]);
    let activeSource = firstSource;
    const sourceView = new TranscriptView(() => activeSource);
    const firstSourceFrame = sourceView.render(80);
    const firstSourceMap = sourceView.getRowMap();
    const firstSourceAnchor = sourceView.anchorAt(0, 0);
    expect(stripVTControlCharacters(firstSourceFrame.join('\n'))).toContain('ALPHA');
    activeSource = secondSource;
    const secondSourceFrame = sourceView.render(80);
    expect(stripVTControlCharacters(secondSourceFrame.join('\n'))).toContain('BETA');
    expect(sourceView.positionOf(firstSourceAnchor!)).toBeUndefined();
    expect(firstSourceMap?.positionOf(firstSourceAnchor!)).toEqual({ row: 0, col: 0 });

    const reorderStore = new TranscriptStore([
      createTranscriptCell({
        id: 'first-cell',
        turnId: 'turn-reorder',
        kind: 'user',
        status: 'succeeded',
        content: 'FIRSTCELL',
        createdAtMs: 1,
      }),
      createTranscriptCell({
        id: 'second-cell',
        turnId: 'turn-reorder',
        kind: 'user',
        status: 'succeeded',
        content: 'SECONDCELL',
        createdAtMs: 2,
      }),
    ]);
    const reorderView = new TranscriptView(reorderStore);
    const beforeOrder = reorderView.render(60);
    const secondRow = beforeOrder.findIndex((line) =>
      stripVTControlCharacters(line).includes('SECONDCELL'),
    );
    const secondAnchor = reorderView.anchorAt(secondRow, 0);
    expect(secondAnchor?.key).toBe('cell:second-cell');
    reorderStore.moveBefore('second-cell', 'first-cell');
    const afterOrder = reorderView.render(60);
    const nextSecondRow = afterOrder.findIndex((line) =>
      stripVTControlCharacters(line).includes('SECONDCELL'),
    );
    expect(nextSecondRow).not.toBe(secondRow);
    expect(reorderView.positionOf(secondAnchor!)?.row).toBe(nextSecondRow);
  });

  it('keeps an atEnd boundary on the last text row before trailing blank rows', () => {
    const store = new TranscriptStore([
      createTranscriptCell({
        id: 'user-boundary',
        turnId: 'turn-1',
        kind: 'user',
        status: 'succeeded',
        content: 'boundary',
        createdAtMs: 1,
      }),
    ]);
    const view = new TranscriptView(store);
    const frame = view.render(40);
    const plain = frame.map((line) => stripVTControlCharacters(line));
    const row = plain.findIndex((line) => line.includes('boundary'));
    expect(row).toBeGreaterThanOrEqual(0);
    expect(plain[row + 1]).toBeDefined();
    const endCol = plain[row]!.indexOf('boundary') + 'boundary'.length;
    const anchor = view.anchorAt(row, endCol);
    expect(anchor).toBeDefined();
    expect(anchor?.place).toMatchObject({ kind: 'text', atEnd: true });
    expect(view.positionOf(anchor!)).toEqual({ row, col: endCol });
  });

  it('maps post-trim rows to the retained suffix and keeps old snapshots immutable across replay', () => {
    const store = new TranscriptStore(
      Array.from({ length: 10 }, (_, index) =>
        createTranscriptCell({
          id: `trim-cell-${index}`,
          turnId: `trim-turn-${index}`,
          kind: 'user',
          status: 'succeeded',
          content: `Turn ${index}\nSecond line of turn ${index}`,
          createdAtMs: index + 1,
        }),
      ),
    );
    const view = new TranscriptView(store, {
      appendOnly: () => true,
      retainedRows: { high: 10, low: 5 },
      maxInitialTurns: 8,
    });
    const full = view.render(80);
    const firstUnitRow = full.findIndex((line) =>
      stripVTControlCharacters(line).includes('Turn 2'),
    );
    const droppedAnchor = view.anchorAt(firstUnitRow, 0);
    expect(droppedAnchor).toBeDefined();
    const trimmed = view.render(80);
    expect(view.isTrimmed()).toBe(true);
    const map = view.getRowMap();
    expect(map?.lines).toBe(trimmed);
    expect(map?.height).toBe(trimmed.length);
    for (let row = 0; row < trimmed.length; row += 1) {
      const anchor = view.anchorAt(row, 0);
      expect(anchor).toBeDefined();
      expect(view.positionOf(anchor!)?.row).toBe(row);
    }
    expect(view.positionOf(droppedAnchor!)).toBeUndefined();
    expect(view.anchorAt(0, 0)?.key.startsWith('notice:')).toBe(false);

    const cached = view.render(80);
    expect(cached).toBe(trimmed);
    expect(view.getRowMap()).toBe(map);

    let retainedRow = -1;
    for (let row = trimmed.length - 1; row >= 0; row -= 1) {
      if (/Turn \d+/u.test(stripVTControlCharacters(trimmed[row] ?? ''))) {
        retainedRow = row;
        break;
      }
    }
    expect(retainedRow).toBeGreaterThanOrEqual(0);
    const retainedLabel = /Turn \d+/u.exec(
      stripVTControlCharacters(trimmed[retainedRow]!),
    )?.[0];
    expect(retainedLabel).toBeDefined();
    const retainedAnchor = view.anchorAt(retainedRow, 0);
    expect(retainedAnchor).toBeDefined();
    const reflowed = view.render(40);
    const reflowedPosition = view.positionOf(retainedAnchor!);
    expect(reflowedPosition).toBeDefined();
    expect(reflowedPosition!.row).toBeGreaterThanOrEqual(0);
    expect(reflowedPosition!.row).toBeLessThan(reflowed.length);

    view.resetNativeHistory();
    const replayed = view.render(80);
    expect(view.isTrimmed()).toBe(false);
    expect(replayed).not.toBe(trimmed);
    expect(map?.lines).toBe(trimmed);
    expect(map?.anchorAt(0, 0)).toBeDefined();
    expect(view.anchorAt(0, 0)?.key).toBe('notice:hidden-turns');
    const replayRow = replayed.findIndex((line) =>
      stripVTControlCharacters(line).includes(retainedLabel!),
    );
    expect(replayRow).toBeGreaterThanOrEqual(0);
    expect(view.positionOf(retainedAnchor!)?.row).toBe(replayRow);
  });
});

describe('detached fullscreen resize with layout bridge', () => {
  it('keeps the top logical cell while streaming and retains canonical payloads', () => {
    const terminal = {
      columns: 60,
      rows: 16,
      start() {},
      stop() {},
      write() {},
      hideCursor() {},
      showCursor() {},
      clearScreen() {},
      setTitle() {},
    };
    const store = new TranscriptStore([
      createTranscriptCell({
        id: 'user-anchor',
        turnId: 'turn-anchor',
        kind: 'user',
        status: 'succeeded',
        content: 'Question before marker',
        createdAtMs: 1,
      }),
      createTranscriptCell({
        id: 'assistant-anchor',
        turnId: 'turn-anchor',
        kind: 'assistant',
        status: 'succeeded',
        content: 'DETACHEDMARKER alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi',
        createdAtMs: 2,
      }),
      createTranscriptCell({
        id: 'think-retain',
        turnId: 'turn-anchor',
        kind: 'thinking',
        status: 'succeeded',
        content: 'THINKRETAIN detailed reasoning',
        durationMs: 10,
        createdAtMs: 3,
      }),
      createTranscriptCell({
        id: 'tool-retain',
        turnId: 'turn-anchor',
        kind: 'tool',
        status: 'succeeded',
        title: 'bash',
        content: 'echo retained',
        detail: 'TOOLRETAIN detail output',
        createdAtMs: 4,
      }),
      ...Array.from({ length: 12 }, (_, index) =>
        createTranscriptCell({
          id: `filler-${index}`,
          turnId: `turn-filler-${index}`,
          kind: 'final-summary',
          status: 'succeeded',
          content: `Filler message ${index}\nsecond line of filler ${index}`,
          createdAtMs: 10 + index,
        }),
      ),
      createTranscriptCell({
        id: 'live-answer',
        turnId: 'turn-live',
        kind: 'assistant',
        status: 'running',
        content: 'streaming answer starts',
        createdAtMs: 100,
      }),
    ]);
    const view = new TranscriptView(store);
    const empty = { render: () => [] as string[], invalidate: () => undefined };
    const layout = new TuiChatLayout(
      terminal as never,
      {
        surface: () => 'conversation',
        welcome: empty,
        transcript: view,
        interaction: empty,
        activity: empty,
        followUp: empty,
        composer: empty,
        status: { render: () => ['status'], invalidate: () => undefined },
      },
      () => 'fixed',
    );

    const wide = renderLayoutFrame(layout.fullscreenLayoutRoot, 60, 12, () => undefined);
    const scrollView = wide.primaryScrollView as ScrollView | undefined;
    expect(scrollView).toBeDefined();
    const bodyLines = (scrollView!.render(60) as string[]).map((line) =>
      stripVTControlCharacters(line).trimEnd(),
    );
    const markerRow = bodyLines.findIndex((line) => line.includes('DETACHEDMARKER'));
    expect(markerRow).toBeGreaterThanOrEqual(0);

    scrollView!.scrollTo(markerRow, { disableFollow: true });
    const detached = renderLayoutFrame(layout.fullscreenLayoutRoot, 60, 12, () => undefined);
    expect(stripVTControlCharacters(detached.lines[0] ?? '')).toContain('DETACHEDMARKER');
    expect(scrollView!.isFollowingEnd).toBe(false);

    const narrow = renderLayoutFrame(layout.fullscreenLayoutRoot, 40, 12, () => undefined);
    expect(scrollView!.didLayoutWidthChange).toBe(true);
    expect(scrollView!.isFollowingEnd).toBe(false);
    expect(stripVTControlCharacters(narrow.lines[0] ?? '')).toContain('DETACHEDMARKER');

    store.upsert({
      id: 'live-answer',
      content: 'streaming answer starts and continues after resize',
      updatedAtMs: 200,
    });
    const streamingNarrow = renderLayoutFrame(layout.fullscreenLayoutRoot, 40, 12, () => undefined);
    expect(stripVTControlCharacters(streamingNarrow.lines[0] ?? '')).toContain('DETACHEDMARKER');
    expect(scrollView!.isFollowingEnd).toBe(false);
    const performance = view.getPerformanceSnapshot();
    expect(performance.unitCacheHits).toBeGreaterThan(0);
    expect(performance.unitCacheMisses).toBeLessThanOrEqual(2);
    expect(performance.projectionVisitedCells).toBeLessThanOrEqual(store.length);
    expect(store.get('think-retain')?.content).toContain('THINKRETAIN');
    expect(store.get('tool-retain')?.detail).toContain('TOOLRETAIN');
  });
});

describe('canonical transcript search after trimming', () => {
  function trimmedSearchFixture() {
    const store = new TranscriptStore([
      createTranscriptCell({
        id: 'user-early',
        turnId: 'turn-0',
        kind: 'user',
        status: 'succeeded',
        content: 'FORKPROMPTNEEDLE inspect old work',
        createdAtMs: 1,
      }),
      createTranscriptCell({
        id: 'think-early',
        turnId: 'turn-0',
        kind: 'thinking',
        status: 'succeeded',
        content: 'THINKNEEDLE careful analysis',
        durationMs: 10,
        createdAtMs: 2,
      }),
      createTranscriptCell({
        id: 'tool-early',
        turnId: 'turn-0',
        kind: 'tool',
        status: 'succeeded',
        title: 'bash',
        content: 'echo old',
        detail: 'TOOLNEEDLE detail output',
        createdAtMs: 3,
      }),
      ...Array.from({ length: 8 }, (_, index) =>
        createTranscriptCell({
          id: `filler-${index}`,
          turnId: `turn-${index + 1}`,
          kind: 'user',
          status: 'succeeded',
          content: `Filler ${index}\nsecond line`,
          createdAtMs: 10 + index,
        }),
      ),
    ]);
    const view = new TranscriptView(store, {
      appendOnly: () => true,
      retainedRows: { high: 10, low: 5 },
    });
    view.render(80);
    view.render(80);
    view.render(80);
    expect(view.isTrimmed()).toBe(true);
    const visible = stripVTControlCharacters(view.render(80).join('\n'));
    expect(visible).not.toContain('TOOLNEEDLE');
    expect(visible).not.toContain('THINKNEEDLE');
    return { store, view };
  }

  it('/transcript search finds trimmed-off thinking and tool detail and selects the canonical cell', () => {
    const { store } = trimmedSearchFixture();
    const panel = new TuiTranscriptPanel({
      source: store,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });
    panel.handleInput('/');
    for (const char of 'toolneedle') panel.handleInput(char);
    const rendered = stripVTControlCharacters(panel.render(80).join('\n'));
    expect(rendered).toContain('/ toolneedle');
    expect(rendered).toContain('1 match');
    const selected = (
      panel as unknown as { selectedCell(): { id: string } | undefined }
    ).selectedCell();
    expect(selected?.id).toBe('tool-early');

    const thinkingPanel = new TuiTranscriptPanel({
      source: store,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });
    thinkingPanel.handleInput('/');
    for (const char of 'thinkneedle') thinkingPanel.handleInput(char);
    const thinkingRendered = stripVTControlCharacters(thinkingPanel.render(80).join('\n'));
    expect(thinkingRendered).toContain('/ thinkneedle');
    expect(thinkingRendered).toContain('1 match');
    const thinkingSelected = (
      thinkingPanel as unknown as { selectedCell(): { id: string } | undefined }
    ).selectedCell();
    expect(thinkingSelected?.id).toBe('think-early');
  });

  it('/fork history search keeps using canonical user prompts after the view trims them', () => {
    const { store } = trimmedSearchFixture();
    const earlyUser = store.snapshot().find((cell) => cell.id === 'user-early');
    expect(earlyUser?.content).toContain('FORKPROMPTNEEDLE');
    const explorer = new TuiSessionHistoryExplorer({
      summaries: [
        {
          userMessageId: 'user-early',
          assistantMessageId: 'assistant-early',
          contentHead: earlyUser?.content,
          timestamp: 1,
          fileChangeCount: 0,
        },
        {
          userMessageId: 'user-later',
          assistantMessageId: 'assistant-later',
          contentHead: 'later unrelated prompt',
          timestamp: 2,
          fileChangeCount: 0,
        },
      ],
      mutationAvailable: true,
      onAction: vi.fn(),
      onCancel: vi.fn(),
      requestRender: vi.fn(),
      nowMs: () => 1_000,
    });
    for (const char of 'forkpromptneedle') explorer.handleInput(char);
    const rendered = stripVTControlCharacters(explorer.render(80).join('\n'));
    expect(rendered.toLocaleLowerCase()).toContain('forkpromptneedle');
    expect(rendered.toLocaleLowerCase()).not.toContain('later unrelated');
  });
});

it('keeps pending-steer and question auxiliary indexes aligned with snapshot order', () => {
  const store = new TranscriptStore();
  store.upsert({
    id: 'steer-1',
    turnId: 'turn-1',
    kind: 'user',
    status: 'pending',
    userPresentation: 'pending-steer',
    content: 'one',
    createdAtMs: 1,
  });
  store.upsert({
    id: 'question-late',
    turnId: 'turn-1',
    kind: 'question',
    status: 'blocked',
    content: 'q2',
    createdAtMs: 20,
  });
  store.upsert({
    id: 'other',
    turnId: 'turn-1',
    kind: 'assistant',
    status: 'succeeded',
    content: 'x',
    createdAtMs: 3,
  });
  store.upsert({
    id: 'steer-2',
    turnId: 'turn-1',
    kind: 'user',
    status: 'running',
    userPresentation: 'pending-steer',
    content: 'two',
    createdAtMs: 4,
  });
  store.upsert({
    id: 'question-early',
    turnId: 'turn-1',
    kind: 'question',
    status: 'blocked',
    content: 'q1',
    createdAtMs: 10,
  });

  const snapshotSpy = vi.spyOn(store, 'snapshot');
  store.keepPendingSteersTrailing();
  expect(store.findTurnQuestion('turn-1')).toEqual({
    id: 'question-late',
    createdAtMs: 20,
  });
  expect(snapshotSpy).not.toHaveBeenCalled();
  snapshotSpy.mockRestore();
  expect(store.snapshot().map((cell) => cell.id)).toEqual([
    'question-late',
    'other',
    'question-early',
    'steer-1',
    'steer-2',
  ]);

  store.remove('question-late');
  expect(store.findTurnQuestion('turn-1')).toEqual({
    id: 'question-early',
    createdAtMs: 10,
  });
  expect(store.findTurnQuestion('other-turn')).toBeUndefined();
  store.upsert({
    id: 'steer-1',
    status: 'succeeded',
    updatedAtMs: 5,
  });
  store.keepPendingSteersTrailing();
  expect(store.snapshot().map((cell) => cell.id)).toEqual([
    'other',
    'question-early',
    'steer-1',
    'steer-2',
  ]);
});

it('clears and rebuilds pending-steer and question indexes on clear and replaceDurableProjection', () => {
  const store = new TranscriptStore();
  store.upsert({
    id: 'durable-old',
    turnId: 'turn-1',
    kind: 'assistant',
    status: 'succeeded',
    content: 'old',
    createdAtMs: 1,
  });
  store.upsert({
    id: 'question-old',
    turnId: 'turn-1',
    kind: 'question',
    status: 'blocked',
    content: 'old question',
    createdAtMs: 2,
  });
  store.upsert({
    id: 'steer-old',
    turnId: 'turn-1',
    kind: 'user',
    status: 'running',
    userPresentation: 'pending-steer',
    content: 'old steer',
    createdAtMs: 3,
  });
  store.upsert({
    id: 'question-ephemeral',
    turnId: 'turn-2',
    kind: 'question',
    status: 'blocked',
    content: 'ephemeral question',
    ephemeral: true,
    createdAtMs: 4,
  });
  store.upsert({
    id: 'steer-ephemeral',
    turnId: 'turn-2',
    kind: 'user',
    status: 'pending',
    userPresentation: 'pending-steer',
    content: 'ephemeral steer',
    ephemeral: true,
    createdAtMs: 5,
  });
  const indexes = store as unknown as {
    readonly questionIds: Set<string>;
    readonly pendingSteerIds: Set<string>;
  };
  expect([...indexes.questionIds]).toEqual(['question-old', 'question-ephemeral']);
  expect([...indexes.pendingSteerIds]).toEqual(['steer-old', 'steer-ephemeral']);

  const moveSpy = vi.spyOn(store, 'moveToEnd');
  store.replaceDurableProjection(() => {
    store.upsert({
      id: 'durable-new',
      turnId: 'turn-3',
      kind: 'assistant',
      status: 'succeeded',
      content: 'new',
      createdAtMs: 10,
    });
  });
  expect([...indexes.questionIds]).toEqual(['question-ephemeral']);
  expect([...indexes.pendingSteerIds]).toEqual(['steer-ephemeral']);
  expect(store.findTurnQuestion('turn-1')).toBeUndefined();
  expect(store.findTurnQuestion('turn-2')).toEqual({
    id: 'question-ephemeral',
    createdAtMs: 4,
  });
  store.keepPendingSteersTrailing();
  expect(moveSpy.mock.calls.map(([id]) => id)).toEqual(['steer-ephemeral']);

  moveSpy.mockClear();
  store.clear();
  expect(indexes.questionIds.size).toBe(0);
  expect(indexes.pendingSteerIds.size).toBe(0);
  store.keepPendingSteersTrailing();
  expect(moveSpy).not.toHaveBeenCalled();
  moveSpy.mockRestore();
});
