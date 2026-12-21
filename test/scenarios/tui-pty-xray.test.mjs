import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { createWorld } from './lib/world.mjs';
import { filterFlightEvents } from './lib/flight-recorder.mjs';
import { spawnTuiPty } from './lib/pty-client.mjs';
import { assertNoStaleDivergences, isBackgroundTitlePrompt } from './lib/oracles.mjs';

after(() => {
  assertNoStaleDivergences();
});

const CRASH_RE =
  /(?:UnhandledPromiseRejection|Uncaught\s+\w*Error|ReferenceError:|TypeError:|RangeError:|SyntaxError:|FATAL ERROR)/u;

function assertNoCrashOutput(pty, label) {
  const clean = pty.cleanOutput();
  const match = CRASH_RE.exec(clean);
  assert.equal(
    match,
    null,
    `${label}: detected unexpected error/crash in PTY output: "${match?.[0]}"\n${pty.screenshot()}`,
  );
}

function assertViewportBounds(pty, expectedCols, expectedRows, label) {
  const lines = pty.viewportLines();
  const widths = pty.viewportWidths();
  assert.equal(
    lines.length,
    expectedRows,
    `${label}: expected ${expectedRows} viewport rows, got ${lines.length}\n${pty.screenshot()}`,
  );
  for (let i = 0; i < lines.length; i += 1) {
    assert.ok(
      widths[i] <= expectedCols,
      `${label}: row ${i + 1} exceeded ${expectedCols} display columns (${widths[i]}): ${JSON.stringify(lines[i])}\n${pty.screenshot()}`,
    );
  }
  const cur = pty.cursor();
  assert.ok(
    cur.x >= 0 && cur.x <= expectedCols && cur.y >= 0 && cur.y < expectedRows,
    `${label}: cursor out of bounds (${cur.x},${cur.y}) for ${expectedCols}x${expectedRows}\n${pty.screenshot()}`,
  );
}

function assertNoShutdownLogSpam(pty, label) {
  const clean = pty.cleanOutput();
  assert.doesNotMatch(
    clean,
    /\bINFO\s+\[mcode:/u,
    `${label}: --no-daemon TUI leaked raw INFO shutdown logs onto TTY:\n${clean.slice(-1500)}`,
  );
}

function assertIntactExitPlaceholder(pty, label) {
  const text = pty.scrollbackLines().join('\n');
  assert.doesNotMatch(
    text,
    /›\s+sk Ncode to do anything/u,
    `${label}: exit overwrote first character of composer placeholder:\n${pty.screenshot()}`,
  );
}

async function waitForTuiReady(pty) {
  // Welcome header ("Ncode") renders on first frame; model name ("fixture-model") appears
  // in the status rail once runtime initialization settles and the startup spinner stops.
  await pty.waitForScreen(/Ncode/u, 15000);
  await pty.waitForScreen(
    (screen) => /fixture-model/u.test(screen) && !/Starting server/u.test(screen),
    15000,
  );
  await sleep(150);
}

async function exitTuiCleanly(pty) {
  const beforeLen = pty.cleanOutput().length;
  pty.sendKey('ctrl-c');
  try {
    await pty.waitFor(/Ctrl\+C again|bye~/iu, { timeoutMs: 4000, since: beforeLen });
  } catch {
    // Some states exit on first Ctrl+C or display a truncated narrow hint.
  }
  if (!pty.exited) {
    await sleep(80);
    pty.sendKey('ctrl-c');
  }
  const exitInfo = await pty.waitForExit(10000);
  await pty.flushScreen();
  assert.equal(
    exitInfo.code,
    0,
    `Expected clean TUI exit code 0, got code=${exitInfo.code}, signal=${exitInfo.signal}\n${pty.screenshot()}`,
  );
  return exitInfo;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

test('TUI-PTY-1: narrow terminal (34x20) resilience with @xterm/headless 2D width bounds, streaming, and tool update', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'off',
    flightRecorder: true,
    workspace: {
      'narrow-note.txt': 'NARROW_FILE_MARKER_77\n',
    },
  });

  const notePath = path.join(world.workspace, 'narrow-note.txt');
  let step = 0;
  world.server.llm.onPrompt(/narrow-check/u, ({ systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Narrow Check' };
    step += 1;
    if (step === 1) {
      return {
        toolCalls: [
          {
            id: 'narrow-read-1',
            name: 'read',
            args: { path: notePath },
          },
        ],
      };
    }
    return {
      chunks: [
        'NARROW_LINE_ONE\n',
        'NARROW_LINE_TWO with extra words that wrap cleanly across 34 columns.\n',
        'NARROW_DONE_OK',
      ],
      chunkDelayMs: 25,
    };
  });

  const pty = await spawnTuiPty(world, ['--no-daemon', '--no-ptc'], {
    cols: 34,
    rows: 20,
  });
  try {
    await waitForTuiReady(pty);
    assert.equal(pty.bufferType(), 'normal', 'Regular narrow mode must use normal screen buffer');
    assertViewportBounds(pty, 34, 20, 'narrow 34x20 startup');

    pty.write('narrow-check');
    await sleep(60);
    pty.sendKey('enter');

    await pty.waitForScreen('NARROW_DONE_OK', 20000);
    assertViewportBounds(pty, 34, 20, 'narrow 34x20 after reply');
    assert.ok(
      pty.scrollbackLines().length >= 20,
      `Expected >= 20 scrollback lines, got ${pty.scrollbackLines().length}`,
    );
    const hit = pty.findText('NARROW_DONE_OK');
    assert.ok(hit && hit.row >= 1 && hit.row <= 20 && hit.col >= 1 && hit.col <= 34, 'Expected NARROW_DONE_OK in 2D viewport');
    assert.match(pty.screenshot(), /PTY 34x20 \| buffer=normal/u);
    assertNoCrashOutput(pty, 'narrow 34x20');
    assert.ok(step >= 2, `Expected tool call + final streamed reply, got ${step} step(s)`);

    await exitTuiCleanly(pty);
    assertNoCrashOutput(pty, 'narrow 34x20 after exit');

    const events = world.readFlightEvents();
    const tuiStates = filterFlightEvents(events, { kind: 'tui.state' });
    assert.ok(
      tuiStates.some((ev) => ev.data?.mode === 'regular' && ev.data?.cols === 34 && ev.data?.rows === 20),
      `Expected Flight Recorder tui.state with mode=regular 34x20, saw: ${JSON.stringify(tuiStates.map((e) => e.data))}`,
    );
    assert.ok(
      filterFlightEvents(events, { kind: 'tool.dispatch', toolName: 'read' }).length >= 1,
      'Expected Flight Recorder tool.dispatch for narrow TUI read tool call',
    );
  } finally {
    await pty.close();
  }
});

test('TUI-PTY-2: ZWJ emoji and Unicode round-trip in 80x24 regular mode', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'off',
    flightRecorder: true,
  });

  const unicodePrompt = '👨‍👩‍👧‍👦 проверка';
  let observedUserPrompt = '';
  world.server.llm.onPrompt(/проверка/u, ({ lastUserText, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Unicode Check' };
    observedUserPrompt = lastUserText;
    return {
      text: 'Ответ готов: 👨‍👩‍👧‍👦 **успешно** ✅ UNICODE_ROUNDTRIP_OK',
    };
  });

  const pty = await spawnTuiPty(world, ['--no-daemon', '--tui-mode', 'regular'], {
    cols: 80,
    rows: 24,
  });
  try {
    await waitForTuiReady(pty);
    assert.equal(pty.bufferType(), 'normal', 'Regular mode must use normal screen buffer');
    assert.equal(pty.viewportLines().length, 24);
    assert.ok(
      pty.viewportLines()[0].includes('███╗   ██╗'),
      `Expected top row of NCODE wordmark visible at row 1 on 80x24 regular startup:\n${pty.screenshot()}`,
    );

    pty.write(unicodePrompt);
    await sleep(80);
    pty.sendKey('enter');

    await pty.waitForScreen('UNICODE_ROUNDTRIP_OK', 20000);
    const screenText = pty.screen();
    assert.ok(
      observedUserPrompt.includes('👨‍👩‍👧‍👦') && observedUserPrompt.includes('проверка'),
      `Expected LLM to receive exact ZWJ emoji + Cyrillic prompt, got: ${JSON.stringify(observedUserPrompt)}`,
    );
    assert.ok(
      screenText.includes('👨‍👩‍👧‍👦'),
      `Expected ZWJ emoji in rendered 2D viewport:\n${pty.screenshot()}`,
    );
    assert.ok(
      screenText.includes('успешно'),
      `Expected Cyrillic markdown reply in rendered 2D viewport:\n${pty.screenshot()}`,
    );
    const pos = pty.findText('UNICODE_ROUNDTRIP_OK');
    assert.ok(
      pos && pos.row >= 1 && pos.row <= 24 && pos.col >= 1 && pos.col <= 80,
      `Expected valid 1-based 2D coords for UNICODE_ROUNDTRIP_OK, got ${JSON.stringify(pos)}`,
    );
    assertNoCrashOutput(pty, 'unicode 80x24');

    await exitTuiCleanly(pty);
    assertNoCrashOutput(pty, 'unicode 80x24 after exit');
    assertNoShutdownLogSpam(pty, 'unicode 80x24 --no-daemon exit');
    assertIntactExitPlaceholder(pty, 'unicode 80x24 regular exit');
  } finally {
    await pty.close();
  }
});

test('TUI-PTY-3: interactive /suggestions off and /suggestions on persist to config.yaml', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'off',
    flightRecorder: true,
    config: {
      promptSuggestion: { enabled: true },
    },
  });

  const pty = await spawnTuiPty(world, ['--no-daemon', '--tui-mode', 'regular'], {
    cols: 80,
    rows: 24,
  });
  try {
    await waitForTuiReady(pty);
    assert.equal(pty.bufferType(), 'normal');

    // Toggle /suggestions off (press Esc to close any slash-argument menu while keeping draft, then Enter).
    pty.write('/suggestions off');
    await sleep(100);
    pty.sendKey('esc');
    await sleep(60);
    pty.sendKey('enter');

    await pty.waitForScreen(/Next-message suggestions off/u, 15000);
    assert.ok(
      pty.findText(/Next-message suggestions off/u),
      `Expected off confirmation in 2D viewport:\n${pty.screenshot()}`,
    );
    const configAfterOff = world.readData('config.yaml');
    assert.match(
      configAfterOff,
      /promptSuggestion:\s*\n\s+enabled:\s*false/u,
      `Expected config.yaml to persist promptSuggestion.enabled=false, got:\n${configAfterOff}`,
    );

    // Toggle /suggestions on and verify restored persistence.
    pty.write('/suggestions on');
    await sleep(100);
    pty.sendKey('esc');
    await sleep(60);
    pty.sendKey('enter');

    await pty.waitForScreen(/Next-message suggestions on/u, 15000);
    assert.ok(
      pty.findText(/Next-message suggestions on/u),
      `Expected on confirmation in 2D viewport:\n${pty.screenshot()}`,
    );
    const configAfterOn = world.readData('config.yaml');
    assert.match(
      configAfterOn,
      /promptSuggestion:\s*\n\s+enabled:\s*true/u,
      `Expected config.yaml to persist promptSuggestion.enabled=true, got:\n${configAfterOn}`,
    );

    assertNoCrashOutput(pty, '/suggestions 80x24');
    await exitTuiCleanly(pty);
  } finally {
    await pty.close();
  }
});

test('TUI-PTY-4: fullscreen mode (--tui-mode fullscreen) alt-screen buffer, SGR mouse click/scroll, mid-session resize (80x24 -> 60x20), and clean exit', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'off',
    flightRecorder: true,
  });

  const manyLines = [
    ...Array.from({ length: 28 }, (_, i) => `FS_ROW_${String(i + 1).padStart(2, '0')} fullscreen viewport scroll check`),
    'FULLSCREEN_INITIAL_REPLY_OK',
  ].join('\n');

  world.server.llm.onPrompt(/fullscreen-initial/u, ({ systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Fullscreen' };
    return { text: manyLines };
  });
  world.server.llm.onPrompt(/fullscreen-after-resize/u, ({ systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Fullscreen Resize' };
    return { text: 'FULLSCREEN_AFTER_RESIZE_OK' };
  });

  const pty = await spawnTuiPty(
    world,
    ['--no-daemon', '--tui-mode', 'fullscreen', '-m', 'custom_provider:fixture/fixture-model'],
    {
      cols: 80,
      rows: 24,
    },
  );
  try {
    await waitForTuiReady(pty);
    assert.equal(
      pty.bufferType(),
      'alternate',
      `Expected fullscreen mode to switch @xterm/headless to alternate buffer:\n${pty.screenshot()}`,
    );
    assertViewportBounds(pty, 80, 24, 'fullscreen 80x24 startup');
    assert.ok(
      pty.viewportLines()[0].includes('███╗   ██╗'),
      `Expected top row of NCODE wordmark visible at row 1 on 80x24 fullscreen empty-session startup:\n${pty.screenshot()}`,
    );
    assert.ok(
      pty.viewportLines().slice(0, 18).every((line) => !line.trimEnd().endsWith('│')),
      `Expected no scrollbar overflow track on 80x24 fullscreen empty-session startup:\n${pty.screenshot()}`,
    );

    pty.write('fullscreen-initial');
    await sleep(80);
    pty.sendKey('enter');
    await pty.waitForScreen('FULLSCREEN_INITIAL_REPLY_OK', 20000);
    assertViewportBounds(pty, 80, 24, 'fullscreen 80x24 after reply');

    // Exercise SGR 1006 clickText and wheel scroll on the live fullscreen viewport.
    const clickedPos = pty.clickText('FULLSCREEN_INITIAL_REPLY_OK');
    assert.ok(
      clickedPos.row >= 1 && clickedPos.row <= 24 && clickedPos.col >= 1 && clickedPos.col <= 80,
      `Expected valid click coordinates, got ${JSON.stringify(clickedPos)}`,
    );
    for (let i = 0; i < 20; i += 1) {
      pty.scroll('up', 20, 8);
      await sleep(15);
    }
    await pty.waitForScreen('FS_ROW_01', 10000);
    for (let i = 0; i < 25; i += 1) {
      pty.scroll('down', 20, 8);
      await sleep(15);
    }
    await pty.waitForScreen('FULLSCREEN_INITIAL_REPLY_OK', 10000);

    // Resize PTY mid-session via real TIOCSWINSZ + SIGWINCH + lockstep xterm resize.
    const rawLenBeforeResize = pty.output().length;
    pty.resize(60, 20);
    await pty.waitFor((slice) => slice.length > 0, {
      timeoutMs: 5000,
      raw: true,
      since: rawLenBeforeResize,
    });
    await pty.flushScreen();
    await sleep(120);
    assert.equal(pty.bufferType(), 'alternate', 'Fullscreen must stay in alternate buffer after resize');
    assertViewportBounds(pty, 60, 20, 'fullscreen 60x20 after resize');
    assert.match(pty.screenshot(), /PTY 60x20 \| buffer=alternate/u);

    // Submit a second prompt after resize to prove fullscreen stays interactive and redrew cleanly.
    pty.write('fullscreen-after-resize');
    await sleep(80);
    pty.sendKey('enter');
    await pty.waitForScreen('FULLSCREEN_AFTER_RESIZE_OK', 20000);
    assertViewportBounds(pty, 60, 20, 'fullscreen 60x20 after second reply');

    assertNoCrashOutput(pty, 'fullscreen resize');
    await exitTuiCleanly(pty);
    assert.equal(
      pty.bufferType(),
      'normal',
      'Clean fullscreen exit must restore the normal screen buffer (ESC[?1049l)',
    );
    assertNoCrashOutput(pty, 'fullscreen resize after exit');
    assertNoShutdownLogSpam(pty, 'fullscreen --no-daemon exit');
    assertIntactExitPlaceholder(pty, 'fullscreen exit');

    const events = world.readFlightEvents();
    const tuiStates = filterFlightEvents(events, { kind: 'tui.state' });
    assert.ok(
      tuiStates.some((ev) => ev.data?.mode === 'fullscreen' && ev.data?.cols === 80 && ev.data?.rows === 24),
      `Expected Flight Recorder tui.state for fullscreen 80x24, saw: ${JSON.stringify(tuiStates.map((e) => e.data))}`,
    );
    assert.ok(
      tuiStates.some((ev) => ev.data?.mode === 'fullscreen' && ev.data?.cols === 60 && ev.data?.rows === 20),
      `Expected Flight Recorder tui.state for fullscreen 60x20 after resize, saw: ${JSON.stringify(tuiStates.map((e) => e.data))}`,
    );
    assert.equal(
      tuiStates.some((ev) => ev.data?.mode === 'regular'),
      false,
      `Fullscreen session must not emit a spurious mode=regular tui.state on exit: ${JSON.stringify(tuiStates.map((e) => e.data))}`,
    );
  } finally {
    await pty.close();
  }
});

test('TUI-PTY-5: pressing Enter while Starting server... queues and auto-submits once runtime is ready', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'off',
    flightRecorder: true,
  });

  world.server.llm.onPrompt(/early-startup-submit/u, ({ systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Early Submit' };
    return { text: 'EARLY_SUBMIT_DELIVERED_OK' };
  });

  const pty = await spawnTuiPty(world, ['--no-daemon', '--tui-mode', 'regular'], {
    cols: 80,
    rows: 24,
  });
  try {
    // Wait only for the first welcome frame (while Starting server... may still be active),
    // immediately type and hit Enter without waiting for model hydration.
    await pty.waitForScreen(/Ncode/u, 15000);
    pty.write('early-startup-submit');
    await sleep(30);
    pty.sendKey('enter');

    await pty.waitForScreen('EARLY_SUBMIT_DELIVERED_OK', 20000);
    assertNoCrashOutput(pty, 'early startup submit');
    await exitTuiCleanly(pty);
    assertNoShutdownLogSpam(pty, 'early startup submit exit');
  } finally {
    await pty.close();
  }
});

test('TUI-PTY-6: bare /goal Enter opens Goal menu, /autocompact shows unified percentage tail without legacy 20k, and single-row exit omits Total', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'off',
    flightRecorder: true,
    models: [
      {
        id: 'fixture-model',
        limit: { context: 400000, output: 16384 },
      },
    ],
  });

  world.server.llm.onPrompt(/hello-pty-check/u, ({ systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'PTY Check' };
    return {
      text: 'PTY_GREETING_OK',
      usage: {
        prompt_tokens: 21090,
        completion_tokens: 37,
        total_tokens: 21127,
        prompt_tokens_details: { cached_tokens: 384 },
      },
    };
  });

  const pty = await spawnTuiPty(world, ['--no-daemon', '--tui-mode', 'regular'], {
    cols: 112,
    rows: 40,
  });
  try {
    await waitForTuiReady(pty);

    // 1. Run one normal turn so a live session exists and exit prints Token usage.
    pty.write('hello-pty-check');
    await sleep(60);
    pty.sendKey('enter');
    await pty.waitForScreen('PTY_GREETING_OK', 20000);

    // 2. Type bare /goal and press Enter directly (with slash menu open) — must open Goal menu, never run /goal status.
    pty.write('/goal');
    await sleep(120);
    pty.sendKey('enter');
    await pty.waitForScreen(/Preset|Objective/u, 10000);
    const goalScreen = pty.viewportLines().join('\n');
    assert.doesNotMatch(
      goalScreen,
      /No Goal exists for the active Session\./u,
      `Bare /goal + Enter must open the Goal menu rather than running /goal status:\n${pty.screenshot()}`,
    );
    pty.sendKey('esc');
    await pty.waitForScreen((screen) => !/Objective/u.test(screen), 5000);
    await sleep(80);

    // 3. Type /autocompact + Enter — must render unified percentage sliders without legacy Keep recent tail / 20k base.
    pty.write('/autocompact');
    await sleep(120);
    pty.sendKey('enter');
    await pty.waitForScreen(/kept tail/u, 10000);
    const acScreen = pty.viewportLines().join('\n');
    assert.match(acScreen, /75%/u, `Expected 75% default bg threshold on 400k:\n${pty.screenshot()}`);
    assert.match(acScreen, /85%/u, `Expected 85% default swap threshold on 400k:\n${pty.screenshot()}`);
    assert.match(acScreen, /300k\/400k/u, `Expected 300k/400k on 400k:\n${pty.screenshot()}`);
    assert.match(acScreen, /340k\/400k/u, `Expected 340k/400k on 400k:\n${pty.screenshot()}`);
    assert.match(acScreen, /10%\s*\(40k\)/u, `Expected unified 10% (40k) raw tail:\n${pty.screenshot()}`);
    assert.match(acScreen, /kept tail/u, `Expected single kept tail legend item:\n${pty.screenshot()}`);
    assert.doesNotMatch(acScreen, /Keep recent tail/u, `Legacy Keep recent tail row must be gone:\n${pty.screenshot()}`);
    assert.doesNotMatch(acScreen, /\+runway/u, `Legacy +runway split must be gone:\n${pty.screenshot()}`);
    assert.doesNotMatch(acScreen, /20k base/u, `Legacy 20k base copy must be gone:\n${pty.screenshot()}`);
    pty.sendKey('esc');
    await pty.waitForScreen((screen) => !/Auto-Compaction/u.test(screen), 5000);
    await sleep(80);

    // 4. Clean exit after a single-model turn must render Token usage without a redundant Total row.
    assertNoCrashOutput(pty, 'goal + autocompact 112x32');
    await exitTuiCleanly(pty);
    assertNoShutdownLogSpam(pty, 'goal + autocompact exit');
    const cleanOut = pty.cleanOutput();
    assert.match(cleanOut, /Token usage:/u, `Expected exit Token usage table:\n${cleanOut.slice(-1500)}`);
    assert.match(cleanOut, /fixture-model/u, `Expected fixture-model row:\n${cleanOut.slice(-1500)}`);
    const usageBlock = cleanOut.slice(cleanOut.lastIndexOf('Token usage:'));
    assert.doesNotMatch(
      usageBlock,
      /^\s*Total\s+/mu,
      `Single-row Token usage table must omit redundant Total row:\n${usageBlock}`,
    );
  } finally {
    await pty.close();
  }
});
