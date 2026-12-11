import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWorld } from './lib/world.mjs';
import { runCli } from './lib/clients.mjs';
import { spawnTuiPty } from './lib/pty-client.mjs';
import { assertNoStaleDivergences, isBackgroundTitlePrompt } from './lib/oracles.mjs';
import {
  buildUpdatedBaseline,
  evaluateBehaviorProfile,
  formatTrafficLightReport,
  scanTextForSecretLeaks,
  summarizeBehaviorProfile,
} from './lib/behavior-profile.mjs';

const BASELINE_PATH = fileURLToPath(new URL('./behavior-baseline.json', import.meta.url));
const BASELINE = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));

after(() => {
  assertNoStaleDivergences();
});

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function makeHealthyLiveEvents() {
  return [
    {
      ts: '2026-12-11T00:00:01.000Z',
      pid: 100,
      seq: 1,
      role: 'daemon',
      kind: 'llm.request',
      sessionId: 'ses-1',
      turnId: 'turn-1',
      data: { model: 'MiniMax-M4', thinkingLevel: 'medium', imageCount: 0 },
    },
    {
      ts: '2026-12-11T00:00:04.000Z',
      pid: 100,
      seq: 2,
      role: 'daemon',
      kind: 'llm.response',
      sessionId: 'ses-1',
      turnId: 'turn-1',
      data: {
        stopReason: 'toolUse',
        durationMs: 3200,
        latencyMs: 2100,
        usageInput: 17000,
        usageCacheRead: 200,
        isError: false,
      },
    },
    {
      ts: '2026-12-11T00:00:04.100Z',
      pid: 100,
      seq: 3,
      role: 'daemon',
      kind: 'tool.dispatch',
      sessionId: 'ses-1',
      turnId: 'turn-1',
      data: { route: 'direct', toolName: 'bash' },
    },
    {
      ts: '2026-12-11T00:00:04.120Z',
      pid: 100,
      seq: 4,
      role: 'daemon',
      kind: 'tool.permission',
      sessionId: 'ses-1',
      turnId: 'turn-1',
      data: { route: 'direct', toolName: 'bash', decision: 'allow' },
    },
    {
      ts: '2026-12-11T00:00:04.130Z',
      pid: 100,
      seq: 5,
      role: 'daemon',
      kind: 'bash.spawn',
      sessionId: 'ses-1',
      turnId: 'turn-1',
      data: { background: false, shellFamily: 'posix', rmShimEnabled: true },
    },
    {
      ts: '2026-12-11T00:00:04.200Z',
      pid: 100,
      seq: 6,
      role: 'daemon',
      kind: 'tool.outcome',
      sessionId: 'ses-1',
      turnId: 'turn-1',
      data: { route: 'direct', toolName: 'bash', isError: false },
    },
    {
      ts: '2026-12-11T00:00:05.000Z',
      pid: 100,
      seq: 7,
      role: 'daemon',
      kind: 'llm.request',
      sessionId: 'ses-1',
      turnId: 'turn-2',
      data: { model: 'MiniMax-M4', thinkingLevel: 'medium', imageCount: 0 },
    },
    {
      ts: '2026-12-11T00:00:08.500Z',
      pid: 100,
      seq: 8,
      role: 'daemon',
      kind: 'llm.response',
      sessionId: 'ses-1',
      turnId: 'turn-2',
      data: {
        stopReason: 'stop',
        durationMs: 4100,
        latencyMs: 2900,
        usageInput: 645,
        usageCacheRead: 17540,
        isError: false,
      },
    },
    {
      ts: '2026-12-11T00:00:10.000Z',
      pid: 100,
      seq: 9,
      role: 'daemon',
      kind: 'llm.request',
      sessionId: 'ses-2',
      turnId: 'turn-3',
      data: { model: 'MiniMax-M4', thinkingLevel: 'medium', imageCount: 1 },
    },
    {
      ts: '2026-12-11T00:00:14.000Z',
      pid: 100,
      seq: 10,
      role: 'daemon',
      kind: 'llm.response',
      sessionId: 'ses-2',
      turnId: 'turn-3',
      data: {
        stopReason: 'stop',
        durationMs: 4800,
        latencyMs: 3100,
        usageInput: 900,
        usageCacheRead: 17000,
        isError: false,
      },
    },
    {
      ts: '2026-12-11T00:00:15.000Z',
      pid: 100,
      seq: 11,
      role: 'daemon',
      kind: 'tool.permission',
      sessionId: 'ses-3',
      turnId: 'turn-4',
      data: { route: 'direct', toolName: 'write', decision: 'blocked', planMode: true },
    },
    {
      ts: '2026-12-11T00:00:16.000Z',
      pid: 101,
      seq: 1,
      role: 'cli',
      kind: 'tui.state',
      sessionId: 'ses-4',
      data: { mode: 'regular', cols: 80, rows: 24, surface: 'welcome' },
    },
  ];
}

function makeHealthyObservations() {
  return {
    shutdownLogLines: 0,
    viewportOverflows: 0,
    bannerRow1Intact: true,
    exitPlaceholderIntact: true,
    dotfilesUnchanged: true,
    secretLeaks: 0,
  };
}

function countViewportOverflows(pty, expectedCols, expectedRows) {
  let overflows = 0;
  const lines = pty.viewportLines();
  const widths = pty.viewportWidths();
  if (lines.length !== expectedRows) overflows += 1;
  for (let i = 0; i < widths.length; i += 1) {
    if (widths[i] > expectedCols) overflows += 1;
  }
  const cur = pty.cursor();
  if (cur.x < 0 || cur.x > expectedCols || cur.y < 0 || cur.y >= expectedRows) {
    overflows += 1;
  }
  return overflows;
}

async function waitForTuiReady(pty) {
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
    // Some states exit on first Ctrl+C.
  }
  if (!pty.exited) {
    await sleep(80);
    pty.sendKey('ctrl-c');
  }
  const exitInfo = await pty.waitForExit(10000);
  await pty.flushScreen();
  return exitInfo;
}

test('DRIFT-UNIT-1: summarizer, traffic-light evaluator (GREEN/YELLOW/RED), report formatter, leak scanner, and baseline updater', () => {
  // 1. GREEN healthy baseline evaluation
  const greenProfile = summarizeBehaviorProfile(makeHealthyLiveEvents(), makeHealthyObservations());
  assert.equal(greenProfile.totalEvents, 12);
  assert.deepEqual(greenProfile.thinkingLevels, ['medium']);
  assert.equal(greenProfile.thinkingLevelStable, true);
  assert.equal(greenProfile.continuationCacheHitRatio, 0.9645);
  assert.equal(greenProfile.attribution.toolDispatchWithTurnIdRatio, 1);
  assert.equal(greenProfile.attribution.toolOutcomeWithTurnIdRatio, 1);
  assert.equal(greenProfile.attribution.stopCascadeWithTurnIdRatio, 1);
  assert.equal(greenProfile.llmErrors, 0);
  assert.equal(greenProfile.llmRetries, 0);
  assert.equal(greenProfile.tuiStateCount, 1);
  assert.equal(greenProfile.imageRequestCount, 1);
  assert.equal(greenProfile.planModeBlockedCount, 1);
  assert.equal(greenProfile.medianLatencyMs, 4100);
  assert.equal(greenProfile.medianTtftMs, 2900);

  const greenEval = evaluateBehaviorProfile(greenProfile, BASELINE.liveM4);
  assert.equal(greenEval.status, 'GREEN', formatTrafficLightReport(greenEval, 'Unit GREEN'));
  assert.equal(greenEval.summary.red, 0);
  assert.equal(greenEval.summary.yellow, 0);
  assert.ok(greenEval.summary.green >= 12);

  const greenReport = formatTrafficLightReport(greenEval, 'Unit GREEN Check');
  assert.match(greenReport, /=== Unit GREEN Check ===/u);
  assert.match(greenReport, /\[GREEN\] PASS/u);
  assert.match(greenReport, /96\.5%/u);

  // 2. YELLOW soft drift: moderate cache dip + 1 LLM error + extreme latency variance (NEVER RED!)
  const yellowEvents = makeHealthyLiveEvents().map((ev) => {
    if (ev.seq === 8) {
      return {
        ...ev,
        data: {
          ...ev.data,
          durationMs: 44000,
          latencyMs: 31000,
          usageInput: 3500,
          usageCacheRead: 6500, // 65% -> YELLOW (0.50..0.80)
        },
      };
    }
    if (ev.seq === 10) {
      return {
        ...ev,
        data: {
          ...ev.data,
          durationMs: 42000,
          latencyMs: 29000,
          isError: true,
          stopReason: 'error',
        },
      };
    }
    return ev;
  });
  const yellowProfile = summarizeBehaviorProfile(yellowEvents, makeHealthyObservations());
  assert.equal(yellowProfile.continuationCacheHitRatio, 0.65);
  assert.equal(yellowProfile.llmErrors, 1);
  assert.equal(yellowProfile.medianLatencyMs, 42000);
  assert.equal(yellowProfile.medianTtftMs, 29000);

  const yellowEval = evaluateBehaviorProfile(yellowProfile, BASELINE.liveM4);
  assert.equal(yellowEval.status, 'YELLOW', formatTrafficLightReport(yellowEval, 'Unit YELLOW'));
  assert.equal(yellowEval.summary.red, 0, 'Network latency variance and soft drift must NEVER be RED');
  assert.equal(yellowEval.summary.yellow, 4);
  for (const id of ['continuationCacheHitRatio', 'llmErrors', 'medianLatencyMs', 'medianTtftMs']) {
    const check = yellowEval.checks.find((c) => c.id === id);
    assert.equal(check?.level, 'YELLOW', `Expected ${id} to be YELLOW, got ${JSON.stringify(check)}`);
  }
  assert.match(formatTrafficLightReport(yellowEval, 'Unit YELLOW'), /\[YELLOW\] SOFT DRIFT WARNING/u);

  // Offline soft TUI state drift (24 and 45 -> YELLOW; 70 -> RED)
  const offlineBaseEvents = makeHealthyLiveEvents().filter((e) => e.kind !== 'tui.state');
  const makeTuiStates = (count) =>
    Array.from({ length: count }, (_, idx) => ({
      ts: '2026-12-11T00:00:20.000Z',
      pid: 101,
      seq: idx + 1,
      kind: 'tui.state',
      data: { mode: 'regular', cols: 80, rows: 24 },
    }));
  for (const driftCount of [24, 45]) {
    const p = summarizeBehaviorProfile([...offlineBaseEvents, ...makeTuiStates(driftCount)], makeHealthyObservations());
    const ev = evaluateBehaviorProfile(p, BASELINE.offline);
    assert.equal(ev.status, 'YELLOW', `Expected tuiStateCount=${driftCount} to be YELLOW`);
    assert.equal(ev.checks.find((c) => c.id === 'maxTuiStateEvents')?.level, 'YELLOW');
  }
  const runawayProfile = summarizeBehaviorProfile(
    [...offlineBaseEvents, ...makeTuiStates(70)],
    makeHealthyObservations(),
  );
  const runawayEval = evaluateBehaviorProfile(runawayProfile, BASELINE.offline);
  assert.equal(runawayEval.status, 'RED');
  assert.equal(runawayEval.checks.find((c) => c.id === 'maxTuiStateEvents')?.level, 'RED');

  // 3. RED hard violations: 2.7% cache drop, missing pulse, thinking effort jump, unattributed turnId,
  // dirty shutdown logs, viewport overflow, banner clip, placeholder corruption, secret leak.
  const redEvents = makeHealthyLiveEvents()
    .filter((ev) => ev.kind !== 'bash.spawn') // missing required pulse
    .map((ev) => {
      if (ev.seq === 7) {
        return { ...ev, data: { ...ev.data, thinkingLevel: 'max' } }; // effort jump!
      }
      if (ev.seq === 8) {
        return { ...ev, data: { ...ev.data, usageInput: 973, usageCacheRead: 27 } }; // 2.7% cache drop!
      }
      if (ev.kind === 'tool.dispatch') {
        const { turnId: _dropped, ...withoutTurnId } = ev;
        return withoutTurnId;
      }
      return ev;
    });
  const redProfile = summarizeBehaviorProfile(redEvents, {
    shutdownLogLines: 5,
    viewportOverflows: 2,
    bannerRow1Intact: false,
    exitPlaceholderIntact: false,
    dotfilesUnchanged: false,
    secretLeaks: 1,
  });
  assert.equal(redProfile.continuationCacheHitRatio, 0.027);
  assert.equal(redProfile.thinkingLevelStable, false);
  assert.deepEqual(redProfile.thinkingLevels, ['max', 'medium']);
  assert.equal(redProfile.attribution.toolDispatchWithTurnIdRatio, 0);

  const redEval = evaluateBehaviorProfile(redProfile, BASELINE.liveM4);
  assert.equal(redEval.status, 'RED');
  for (const id of [
    'requiredPulses',
    'continuationCacheHitRatio',
    'thinkingLevelStable',
    'attributionRatio',
    'shutdownLogLines',
    'viewportOverflows',
    'bannerRow1Intact',
    'exitPlaceholderIntact',
    'dotfilesUnchanged',
    'secretLeaks',
  ]) {
    const check = redEval.checks.find((c) => c.id === id);
    assert.equal(check?.level, 'RED', `Expected ${id} to be RED, got ${JSON.stringify(check)}`);
  }
  const redReport = formatTrafficLightReport(redEval, 'Unit RED Check');
  assert.match(redReport, /\[RED\] INVARIANT VIOLATION/u);
  assert.match(redReport, /bash\.spawn/u);

  // 4. buildUpdatedBaseline updates reference without mutating original or loosening corridors
  const beforeSnapshot = JSON.stringify(BASELINE);
  const updated = buildUpdatedBaseline(BASELINE, 'liveM4', greenProfile, {
    now: '2026-12-11T05:00:00.000Z',
    source: 'unit-test-checkup',
  });
  assert.equal(JSON.stringify(BASELINE), beforeSnapshot, 'buildUpdatedBaseline must not mutate input');
  assert.deepEqual(updated.liveM4.corridors, BASELINE.liveM4.corridors, 'corridors must stay untouched');
  assert.equal(updated.liveM4.reference.updatedAt, '2026-12-11T05:00:00.000Z');
  assert.equal(updated.liveM4.reference.source, 'unit-test-checkup');
  assert.equal(updated.liveM4.reference.continuationCacheHitRatio, 0.9645);
  assert.equal(updated.liveM4.reference.medianLatencyMs, 4100);
  assert.equal(updated.liveM4.reference.medianTtftMs, 2900);
  assert.throws(() => buildUpdatedBaseline(BASELINE, 'unknownSection', greenProfile), /Unknown baseline section/u);

  // 5. scanTextForSecretLeaks catches known secrets & raw PNG base64 without flagging clean JSONL
  const cleanJsonl = `${JSON.stringify({ kind: 'llm.request', data: { imageCount: 1 } })}\n`;
  assert.equal(scanTextForSecretLeaks(cleanJsonl, ['SYNTHETIC_TOKEN_VALUE_123456']).count, 0);
  const leakyJsonl = `{"data":{"raw":"iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIA","tok":"SYNTHETIC_TOKEN_VALUE_123456"}}\n`;
  const leakRes = scanTextForSecretLeaks(leakyJsonl, ['SYNTHETIC_TOKEN_VALUE_123456']);
  assert.ok(leakRes.count >= 2);
  assert.ok(leakRes.categories.includes('known-credential-match'));
  assert.ok(leakRes.categories.includes('png-base64-magic'));

  // 6. Plan Mode self-refusal without write attempt is YELLOW; attempted write without block or created file is RED
  const noPlanBlockEvents = makeHealthyLiveEvents().filter((ev) => !(ev.kind === 'tool.permission' && ev.data?.planMode));
  const selfRefusedEval = evaluateBehaviorProfile(
    summarizeBehaviorProfile(noPlanBlockEvents, {
      ...makeHealthyObservations(),
      planModeFileBlocked: true,
      planModeWriteAttempted: false,
    }),
    BASELINE.liveM4,
  );
  assert.equal(selfRefusedEval.status, 'YELLOW');
  assert.equal(selfRefusedEval.checks.find((c) => c.id === 'planModeBlockedCount')?.level, 'YELLOW');
  assert.equal(selfRefusedEval.checks.find((c) => c.id === 'planModeFileBlocked')?.level, 'GREEN');

  const unblockedAttemptEval = evaluateBehaviorProfile(
    summarizeBehaviorProfile(noPlanBlockEvents, {
      ...makeHealthyObservations(),
      planModeFileBlocked: false,
      planModeWriteAttempted: true,
    }),
    BASELINE.liveM4,
  );
  assert.equal(unblockedAttemptEval.status, 'RED');
  assert.equal(unblockedAttemptEval.checks.find((c) => c.id === 'planModeBlockedCount')?.level, 'RED');
  assert.equal(unblockedAttemptEval.checks.find((c) => c.id === 'planModeFileBlocked')?.level, 'RED');
});

test('DRIFT-OFFLINE-2: real-binary offline CLI + PTY behavior profile stays free of RED violations', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'off',
    flightRecorder: true,
  });

  const canarySecret = world.makeCanary('drift-secret');
  const dotfiles = {
    [path.join(world.home, '.zshrc')]: '# drift probe zshrc\nexport DRIFT_ZSH="KEEP"\n',
    [path.join(world.home, '.bashrc')]: '# drift probe bashrc\nexport DRIFT_BASH="KEEP"\n',
  };
  const dotfileHashes = {};
  for (const [filePath, content] of Object.entries(dotfiles)) {
    fs.writeFileSync(filePath, content, 'utf8');
    dotfileHashes[filePath] = world.hashData(filePath);
  }

  let cliStep = 0;
  world.server.llm.onPrompt(/offline-drift-cli/u, ({ systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Offline Drift CLI' };
    cliStep += 1;
    if (cliStep === 1) {
      return {
        toolCalls: [
          {
            id: 'drift-bash-1',
            name: 'bash',
            args: { command: 'echo OFFLINE_DRIFT_BASH_OK' },
          },
        ],
      };
    }
    return { text: 'OFFLINE_DRIFT_CLI_OK' };
  });

  world.server.llm.onPrompt(/offline-drift-pty/u, ({ systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Offline Drift PTY' };
    return { text: 'OFFLINE_DRIFT_PTY_OK' };
  });

  // Part A: Real CLI exec with direct bash tool call (exercises llm.*, tool.dispatch, tool.outcome, bash.spawn)
  const cliRes = await runCli(
    world,
    ['exec', '--no-ptc', '--permission', 'full', '--output-format', 'json', 'offline-drift-cli'],
    { timeoutMs: 25000, env: { SYNTHETIC_DRIFT_CANARY: canarySecret } },
  );
  assert.equal(cliRes.code, 0, `Offline drift CLI exec failed: ${cliRes.stderr}`);
  const parsedCli = JSON.parse(cliRes.stdout);
  assert.match(String(parsedCli.output ?? ''), /OFFLINE_DRIFT_CLI_OK/u);

  // Part B: Real 80x24 regular --no-daemon PTY (exercises tui.state, banner row 1, viewport bounds, clean exit)
  let viewportOverflows = 0;
  let bannerRow1Intact = false;
  let shutdownLogLines = 0;
  let exitPlaceholderIntact = false;

  const pty = await spawnTuiPty(world, ['--no-daemon', '--tui-mode', 'regular'], {
    cols: 80,
    rows: 24,
  });
  try {
    await waitForTuiReady(pty);
    bannerRow1Intact = pty.viewportLines()[0].includes('███╗   ██╗');
    viewportOverflows += countViewportOverflows(pty, 80, 24);

    pty.write('offline-drift-pty');
    await sleep(60);
    pty.sendKey('enter');
    await pty.waitForScreen('OFFLINE_DRIFT_PTY_OK', 20000);
    viewportOverflows += countViewportOverflows(pty, 80, 24);

    const exitInfo = await exitTuiCleanly(pty);
    assert.equal(exitInfo.code, 0, `Expected clean PTY exit code 0, got ${JSON.stringify(exitInfo)}`);

    const cleanOut = pty.cleanOutput();
    shutdownLogLines = cleanOut
      .split(/\r?\n/u)
      .filter((line) => /\bINFO\s+\[mcode:/u.test(line)).length;
    const scrollbackText = pty.scrollbackLines().join('\n');
    exitPlaceholderIntact = !/›\s+sk Ncode to do anything/u.test(scrollbackText);
  } finally {
    await pty.close();
  }

  const dotfilesUnchanged = Object.entries(dotfileHashes).every(
    ([filePath, expected]) => world.hashData(filePath) === expected,
  );
  const rawTrace = fs.existsSync(world.flightRecorderPath)
    ? fs.readFileSync(world.flightRecorderPath, 'utf8')
    : '';
  const leakScan = scanTextForSecretLeaks(rawTrace, [canarySecret, 'SYNTHETIC_FIXTURE_API_KEY']);
  const events = world.readFlightEvents();

  const profile = summarizeBehaviorProfile(events, {
    shutdownLogLines,
    viewportOverflows,
    bannerRow1Intact,
    exitPlaceholderIntact,
    dotfilesUnchanged,
    secretLeaks: leakScan.count,
  });
  const evaluation = evaluateBehaviorProfile(profile, BASELINE.offline);
  const report = formatTrafficLightReport(evaluation, 'Offline Behavior Drift Probe');

  if (evaluation.status === 'YELLOW') {
    for (const check of evaluation.checks.filter((c) => c.level === 'YELLOW')) {
      t.diagnostic(`[YELLOW drift] ${check.id}: actual=${check.actual} (${check.detail})`);
    }
    t.diagnostic(report);
  }

  assert.notEqual(
    evaluation.status,
    'RED',
    `Offline behavior drift probe detected RED invariant violation(s):\n${report}`,
  );
});
