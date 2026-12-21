import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { createWorld } from './lib/world.mjs';
import { runCli, spawnAcp } from './lib/clients.mjs';
import {
  assertNoStaleDivergences,
  assertToolPresence,
  chatRequests,
  isBackgroundTitlePrompt,
} from './lib/oracles.mjs';

after(() => {
  assertNoStaleDivergences();
});

async function attachObserverRaw(world, sessionId, observerDir, markerValue) {
  const status = await world.daemonStatus();
  assert.equal(status.running, true, 'Expected daemon running before observer attach');
  const socketPath = status.manifest.socketPath;
  const tokenPath = path.join(status.controlRoot, 'ncoded.token');
  const token = fs.readFileSync(tokenPath, 'utf8').trim();

  await new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buf = '';
    let helloDone = false;
    const timeout = setTimeout(() => {
      sock.destroy();
      reject(new Error('Observer raw socket attach timed out'));
    }, 5000);

    sock.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    sock.on('connect', () => {
      sock.write(
        `${JSON.stringify({
          type: 'hello',
          version: 2,
          token,
          dataDir: status.dataDir,
          env: {
            region: status.manifest.region ?? 'cn',
            buildEnv: status.manifest.buildEnv ?? 'prod',
          },
          features: ['attach', 'call', 'stream', 'subscribe'],
        })}\n`,
      );
    });

    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const frame = JSON.parse(line);
        if (!helloDone && frame.type === 'response' && frame.command === 'hello') {
          if (!frame.success) {
            clearTimeout(timeout);
            sock.destroy();
            reject(new Error(`Observer hello failed: ${JSON.stringify(frame)}`));
            return;
          }
          helloDone = true;
          sock.write(
            `${JSON.stringify({
              type: 'session.attach',
              id: 'obs-attach-1',
              sessionId,
              role: 'observer',
              toolEnv: {
                cwd: observerDir,
                env: { SCENARIO_MARKER: markerValue },
              },
            })}\n`,
          );
          continue;
        }
        if (frame.type === 'response' && frame.id === 'obs-attach-1') {
          if (!frame.success) {
            clearTimeout(timeout);
            sock.destroy();
            reject(new Error(`Observer attach failed: ${JSON.stringify(frame)}`));
            return;
          }
          sock.write(
            `${JSON.stringify({
              type: 'stream.open',
              id: 'obs-turn-1',
              method: 'sendMessage',
              params: [{ id: sessionId, content: 'turn after observer C', turnId: 'turn-obs-c' }],
              credit: 64,
            })}\n`,
          );
          continue;
        }
        if (frame.type === 'response' && frame.id === 'obs-turn-1' && !frame.success) {
          clearTimeout(timeout);
          sock.destroy();
          reject(new Error(`Observer sendMessage stream.open failed: ${JSON.stringify(frame)}`));
          return;
        }
        if (frame.type === 'stream.end') {
          clearTimeout(timeout);
          sock.end();
          resolve();
          return;
        }
      }
    });
  });
}

test('BUG-05: sibling Client A --no-ptc vs Client B default-on PTC vs Client C --ptc on 1 shared ncoded PID (incl. --continue)', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_PTC' }));

  const beforeA = chatRequests(world.server).length;
  const resA = await runCli(world, [
    'exec',
    '--no-ptc',
    '--output-format',
    'json',
    'client A without ptc',
    '--max-steps',
    '1',
  ]);
  assert.equal(resA.code, 0, resA.stderr);
  const reqA = chatRequests(world.server).slice(beforeA).at(-1);
  assertToolPresence(reqA, { exclude: ['run_code'] });
  const sessionIdA = JSON.parse(resA.stdout).sessionId;
  assert.ok(sessionIdA);

  const status1 = await world.daemonStatus();
  const pid = status1.manifest.pid;

  const beforeB = chatRequests(world.server).length;
  const resB = await runCli(world, [
    'exec',
    '--output-format',
    'json',
    'client B default',
    '--max-steps',
    '1',
  ]);
  assert.equal(resB.code, 0, resB.stderr);
  const reqB = chatRequests(world.server).slice(beforeB).at(-1);
  assertToolPresence(reqB, { include: ['run_code'] });
  const sessionIdB = JSON.parse(resB.stdout).sessionId;
  assert.ok(sessionIdB);
  assert.notEqual(sessionIdA, sessionIdB);

  // Follow-up on B via --session and --continue must still include run_code; A must still exclude it.
  const beforeB2 = chatRequests(world.server).length;
  const resB2 = await runCli(world, [
    'exec',
    '--session',
    sessionIdB,
    '--output-format',
    'json',
    'client B resumed',
    '--max-steps',
    '1',
  ]);
  assert.equal(resB2.code, 0, resB2.stderr);
  assertToolPresence(chatRequests(world.server).slice(beforeB2).at(-1), { include: ['run_code'] });

  const beforeBCont = chatRequests(world.server).length;
  const resBCont = await runCli(world, [
    'exec',
    '--continue',
    '--output-format',
    'json',
    'client B continue',
    '--max-steps',
    '1',
  ]);
  assert.equal(resBCont.code, 0, resBCont.stderr);
  assertToolPresence(chatRequests(world.server).slice(beforeBCont).at(-1), { include: ['run_code'] });

  const beforeA2 = chatRequests(world.server).length;
  const resA2 = await runCli(world, [
    'exec',
    '--session',
    sessionIdA,
    '--output-format',
    'json',
    'client A resumed',
    '--max-steps',
    '1',
  ]);
  assert.equal(resA2.code, 0, resA2.stderr);
  assertToolPresence(chatRequests(world.server).slice(beforeA2).at(-1), { exclude: ['run_code'] });

  // Explicit --ptc on a sibling client keeps run_code enabled without mutating A.
  const beforeC = chatRequests(world.server).length;
  const resC = await runCli(world, [
    'exec',
    '--ptc',
    '--output-format',
    'json',
    'client C with explicit ptc',
    '--max-steps',
    '1',
  ]);
  assert.equal(resC.code, 0, resC.stderr);
  assertToolPresence(chatRequests(world.server).slice(beforeC).at(-1), { include: ['run_code'] });

  assert.equal((await world.daemonStatus()).manifest?.pid, pid, 'Must share 1 ncoded PID');
});

test('BUG-13: --ptc + --advisor probe completes within bounded timeout without deadlock', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    extraProviders: {
      adv: {
        name: 'AdvisorProvider',
        models: ['advisor-model'],
      },
    },
  });

  let mainCalls = 0;
  let advisorCalls = 0;
  world.server.llm.onPrompt(/.*/, ({ model, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'BUG13 Title' };
    if (model === 'advisor-model') {
      advisorCalls += 1;
      return { text: 'ADVICE_OK' };
    }
    mainCalls += 1;
    if (mainCalls === 1) {
      return {
        toolCalls: [
          {
            id: 'adv-call-1',
            name: 'advisor',
            args: {},
          },
        ],
      };
    }
    return { text: 'DONE_WITH_PTC_AND_ADVISOR' };
  });

  const res = await runCli(
    world,
    [
      'exec',
      '--ptc',
      '--advisor',
      'custom_provider:adv/advisor-model',
      '--output-format',
      'json',
      'probe ptc and advisor',
      '--max-steps',
      '4',
    ],
    { timeoutMs: 15000 },
  );
  assert.equal(res.code, 0, `BUG-13 failed: ${res.stderr}`);
  assert.ok(
    mainCalls >= 2 && advisorCalls >= 1,
    `Expected both main (>=2, got ${mainCalls}) and advisor (>=1, got ${advisorCalls}) calls`,
  );
  const firstMainReq = chatRequests(world.server).find((r) => r.body.model !== 'advisor-model');
  assertToolPresence(firstMainReq, { include: ['run_code'] });
});

test('LATENT-2: exec --advisor intentionally sets advisor.enabled=true but sibling B without advisor model keeps advisor excluded', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    config: {
      advisor: { enabled: false },
    },
    extraProviders: {
      adv: {
        name: 'AdvisorProvider',
        models: ['advisor-model'],
      },
    },
  });

  world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_ADV' }));

  // Pre-start daemon and confirm sibling baseline has NO advisor tool when beta.advisor=false.
  const beforeWarm = chatRequests(world.server).length;
  const warm = await runCli(world, ['exec', 'baseline no advisor', '--max-steps', '1']);
  assert.equal(warm.code, 0, warm.stderr);
  assertToolPresence(chatRequests(world.server).slice(beforeWarm).at(-1), { exclude: ['advisor'] });
  const daemonPid = (await world.daemonStatus()).manifest.pid;

  // Client A runs with explicit --advisor model.
  const resA = await runCli(world, [
    'exec',
    '--advisor',
    'custom_provider:adv/advisor-model',
    '--output-format',
    'json',
    'client A enables advisor',
    '--max-steps',
    '1',
  ]);
  assert.equal(resA.code, 0, resA.stderr);
  assert.match(world.readData('config.yaml'), /enabled:\s*true/u);

  // Sibling Client B (no --advisor) on the SAME daemon PID must NOT see advisor when no default advisor model is configured.
  const beforeB = chatRequests(world.server).length;
  const resB = await runCli(world, [
    'exec',
    '--output-format',
    'json',
    'client B without advisor',
    '--max-steps',
    '1',
  ]);
  assert.equal(resB.code, 0, resB.stderr);
  assert.equal((await world.daemonStatus()).manifest?.pid, daemonPid);
  const reqB = chatRequests(world.server).slice(beforeB).at(-1);
  assertToolPresence(reqB, { exclude: ['advisor'] });
});

test('LATENT-4: ACP session-level PTC isolation across sessions in same client and sibling ACP client', async (t) => {
  // Note: TuiRuntimeAdapter.ptcSessionOverride is set by TUI /ptc (setLocalPtcOverride/setPtcMode),
  // while ACP exposes --ptc at process launch (ptcLaunchOverride) without an ACP /ptc slash command.
  // Verify here that an ACP client launched with --no-ptc does not disable run_code on a sibling
  // default-on ACP client on the same daemon, and session/new stays isolated.
  const world = await createWorld(t, { serverMode: 'auto' });
  world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_ACP_PTC' }));

  const acpA = await spawnAcp(world, ['--no-ptc']);
  await acpA.initialize();
  const sA = await acpA.sessionNew({ cwd: world.workspace, mcpServers: [] });
  const beforeA = chatRequests(world.server).length;
  await acpA.prompt(sA.sessionId, 'prompt acp A');
  assertToolPresence(chatRequests(world.server).slice(beforeA).at(-1), { exclude: ['run_code'] });

  const acpB = await spawnAcp(world);
  await acpB.initialize();
  const sB = await acpB.sessionNew({ cwd: world.workspace, mcpServers: [] });
  const beforeB = chatRequests(world.server).length;
  await acpB.prompt(sB.sessionId, 'prompt acp B');
  assertToolPresence(chatRequests(world.server).slice(beforeB).at(-1), { include: ['run_code'] });

  await acpA.close();
  await acpB.close();
});

test('CODEX-H3: SessionToolEnvStore owner A -> observer C -> owner B -> daemon restart prints SCENARIO_MARKER + cwd from real bash', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  const dirA = path.join(world.workspace, 'dirA');
  const dirB = path.join(world.workspace, 'dirB');
  const dirC = path.join(world.workspace, 'dirC');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(dirC, { recursive: true });

  // Pre-warm ncoded WITHOUT SCENARIO_MARKER so tools must rely on SessionToolEnvStore, not daemon startup env.
  world.server.llm.onPrompt(/warmup h3 daemon/, () => ({ text: 'WARM_H3' }));
  const warm = await runCli(world, ['exec', 'warmup h3 daemon', '--max-steps', '1']);
  assert.equal(warm.code, 0, warm.stderr);

  const capturedBashOutputs = [];
  let stepCount = 0;
  world.server.llm.onPrompt(/.*/, ({ lastToolResult, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'H3 Title' };
    if (lastToolResult) {
      capturedBashOutputs.push(String(lastToolResult));
      return { text: `OBS:${String(lastToolResult).trim()}` };
    }
    stepCount += 1;
    return {
      toolCalls: [
        {
          id: `bash-h3-${stepCount}`,
          name: 'bash',
          args: { command: 'printf "MARKER=%s|PWD=%s\\n" "${SCENARIO_MARKER:-UNSET}" "$(pwd -P)"' },
        },
      ],
    };
  });

  // 1. Owner A creates session in dirA with SCENARIO_MARKER=MARKER_A
  const resA = await runCli(
    world,
    ['exec', '--no-ptc', '--permission', 'full', '--output-format', 'json', 'run in dirA', '--max-steps', '3'],
    { cwd: dirA, env: { SCENARIO_MARKER: 'MARKER_A' } },
  );
  assert.equal(resA.code, 0, resA.stderr);
  const sessionId = JSON.parse(resA.stdout).sessionId;
  const outA = capturedBashOutputs.at(-1) ?? '';
  assert.ok(outA.includes('MARKER=MARKER_A'), `Owner A expected MARKER_A, got: ${outA}`);
  assert.ok(outA.includes(fs.realpathSync(dirA)), `Owner A expected dirA, got: ${outA}`);

  // 2. Observer C attaches with role='observer' and MARKER_C / dirC (must NOT overwrite owner A's snapshot),
  //    then trigger an intermediate turn WITHOUT any new owner attach to prove C did not clobber A.
  await attachObserverRaw(world, sessionId, dirC, 'MARKER_C');
  const outAfterObs = capturedBashOutputs.at(-1) ?? '';
  assert.ok(outAfterObs.includes('MARKER=MARKER_A'), `Turn after Observer C must preserve Owner A MARKER_A, got: ${outAfterObs}`);
  assert.equal(outAfterObs.includes('MARKER_C'), false, 'Observer C must never overwrite Owner A env');

  // 3. Owner B attaches to the same session with MARKER_B (in same workspace dirA)
  const resB = await runCli(
    world,
    [
      'exec',
      '--no-ptc',
      '--session',
      sessionId,
      '--permission',
      'full',
      '--output-format',
      'json',
      'run as owner B',
      '--max-steps',
      '3',
    ],
    { cwd: dirA, env: { SCENARIO_MARKER: 'MARKER_B' } },
  );
  assert.equal(resB.code, 0, resB.stderr);
  const outB = capturedBashOutputs.at(-1) ?? '';
  assert.ok(outB.includes('MARKER=MARKER_B'), `Owner B expected MARKER_B, got: ${outB}`);
  assert.ok(outB.includes(fs.realpathSync(dirA)), `Owner B expected dirA, got: ${outB}`);
  assert.equal(outB.includes('MARKER_C'), false, 'Observer C must never overwrite owner env');

  // 4. Daemon restart wipes in-memory SessionToolEnvStore; next owner attach must apply cleanly
  const restart = await runCli(world, ['daemon', 'restart', '--force']);
  assert.equal(restart.code, 0, restart.stderr);

  const resAfter = await runCli(
    world,
    [
      'exec',
      '--no-ptc',
      '--session',
      sessionId,
      '--permission',
      'full',
      '--output-format',
      'json',
      'run after restart',
      '--max-steps',
      '3',
    ],
    { cwd: dirA, env: { SCENARIO_MARKER: 'MARKER_AFTER_RESTART' } },
  );
  assert.equal(resAfter.code, 0, resAfter.stderr);
  const outAfter = capturedBashOutputs.at(-1) ?? '';
  assert.ok(
    outAfter.includes('MARKER=MARKER_AFTER_RESTART'),
    `Post-restart owner expected MARKER_AFTER_RESTART, got: ${outAfter}`,
  );
  assert.ok(
    outAfter.includes(fs.realpathSync(dirA)),
    `Post-restart owner expected dirA, got: ${outAfter}`,
  );
});
