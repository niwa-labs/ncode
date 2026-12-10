import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { createWorld } from './lib/world.mjs';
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
    `${label}: detected unexpected error/crash in PTY output: "${match?.[0]}"\ntail:\n${clean.slice(-2000)}`,
  );
}

async function waitForTuiReady(pty) {
  // Welcome header ("Ncode") renders on first frame; model name ("fixture-model") appears
  // in the status rail once runtime initialization settles and the composer is interactive.
  await pty.waitFor(/Ncode/u, 15000);
  await pty.waitFor(/fixture-model|Ask anything|Message/u, 15000);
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
  assert.equal(
    exitInfo.code,
    0,
    `Expected clean TUI exit code 0, got code=${exitInfo.code}, signal=${exitInfo.signal}\ntail:\n${pty.cleanOutput().slice(-2000)}`,
  );
  return exitInfo;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

test('TUI-PTY-1: narrow terminal (34x20) resilience with multi-line streaming and tool update', async (t) => {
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

    const mark = pty.cleanOutput().length;
    pty.write('narrow-check');
    await sleep(60);
    pty.sendKey('enter');

    await pty.waitFor('NARROW_DONE_OK', { timeoutMs: 20000, since: mark });
    assertNoCrashOutput(pty, 'narrow 34x20');
    assert.ok(step >= 2, `Expected tool call + final streamed reply, got ${step} step(s)`);

    await exitTuiCleanly(pty);
    assertNoCrashOutput(pty, 'narrow 34x20 after exit');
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

    const mark = pty.cleanOutput().length;
    pty.write(unicodePrompt);
    await sleep(80);
    pty.sendKey('enter');

    await pty.waitFor('UNICODE_ROUNDTRIP_OK', { timeoutMs: 20000, since: mark });
    const cleanAfter = pty.cleanOutput().slice(mark);
    assert.ok(
      observedUserPrompt.includes('👨‍👩‍👧‍👦') && observedUserPrompt.includes('проверка'),
      `Expected LLM to receive exact ZWJ emoji + Cyrillic prompt, got: ${JSON.stringify(observedUserPrompt)}`,
    );
    assert.ok(
      cleanAfter.includes('👨‍👩‍👧‍👦'),
      `Expected ZWJ emoji in rendered PTY output, tail:\n${cleanAfter.slice(-1500)}`,
    );
    assert.ok(
      cleanAfter.includes('успешно'),
      `Expected Cyrillic markdown reply in rendered PTY output, tail:\n${cleanAfter.slice(-1500)}`,
    );
    assertNoCrashOutput(pty, 'unicode 80x24');

    await exitTuiCleanly(pty);
    assertNoCrashOutput(pty, 'unicode 80x24 after exit');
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

    // Toggle /suggestions off (press Esc to close any slash-argument menu while keeping draft, then Enter).
    const markOff = pty.cleanOutput().length;
    pty.write('/suggestions off');
    await sleep(100);
    pty.sendKey('esc');
    await sleep(60);
    pty.sendKey('enter');

    await pty.waitFor(/Next-message suggestions off/u, { timeoutMs: 15000, since: markOff });
    const configAfterOff = world.readData('config.yaml');
    assert.match(
      configAfterOff,
      /promptSuggestion:\s*\n\s+enabled:\s*false/u,
      `Expected config.yaml to persist promptSuggestion.enabled=false, got:\n${configAfterOff}`,
    );

    // Toggle /suggestions on and verify restored persistence.
    const markOn = pty.cleanOutput().length;
    pty.write('/suggestions on');
    await sleep(100);
    pty.sendKey('esc');
    await sleep(60);
    pty.sendKey('enter');

    await pty.waitFor(/Next-message suggestions on/u, { timeoutMs: 15000, since: markOn });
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

test('TUI-PTY-4: fullscreen mode (--tui-mode fullscreen) launch, prompt, mid-session resize (80x24 -> 60x20), and clean exit', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'off',
    flightRecorder: true,
  });

  world.server.llm.onPrompt(/fullscreen-initial/u, ({ systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Fullscreen' };
    return { text: 'FULLSCREEN_INITIAL_REPLY_OK' };
  });
  world.server.llm.onPrompt(/fullscreen-after-resize/u, ({ systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Fullscreen Resize' };
    return { text: 'FULLSCREEN_AFTER_RESIZE_OK' };
  });

  const pty = await spawnTuiPty(world, ['--no-daemon', '--tui-mode', 'fullscreen'], {
    cols: 80,
    rows: 24,
  });
  try {
    await waitForTuiReady(pty);
    // Verify alternate screen buffer was actually entered in fullscreen mode.
    assert.ok(
      pty.output().includes('\x1b[?1049h'),
      'Expected fullscreen mode to enter alternate screen buffer (ESC[?1049h)',
    );

    const mark1 = pty.cleanOutput().length;
    pty.write('fullscreen-initial');
    await sleep(80);
    pty.sendKey('enter');
    await pty.waitFor('FULLSCREEN_INITIAL_REPLY_OK', { timeoutMs: 20000, since: mark1 });

    // Resize PTY mid-session via real TIOCSWINSZ + SIGWINCH.
    const rawLenBeforeResize = pty.output().length;
    pty.resize(60, 20);
    await pty.waitFor((slice) => slice.length > 0, {
      timeoutMs: 5000,
      raw: true,
      since: rawLenBeforeResize,
    });
    await sleep(120);

    // Submit a second prompt after resize to prove the fullscreen viewport redrew cleanly and stays interactive.
    const mark2 = pty.cleanOutput().length;
    pty.write('fullscreen-after-resize');
    await sleep(80);
    pty.sendKey('enter');
    await pty.waitFor('FULLSCREEN_AFTER_RESIZE_OK', { timeoutMs: 20000, since: mark2 });

    assertNoCrashOutput(pty, 'fullscreen resize');
    await exitTuiCleanly(pty);
    assertNoCrashOutput(pty, 'fullscreen resize after exit');
  } finally {
    await pty.close();
  }
});
