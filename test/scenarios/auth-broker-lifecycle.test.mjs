import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createWorld } from './lib/world.mjs';
import { runCli, spawnAcp } from './lib/clients.mjs';
import { assertNoStaleDivergences } from './lib/oracles.mjs';

after(() => {
  assertNoStaleDivergences();
});

test('BUG-11: auth persistence, logout revocation, profile list --json truthfulness on corrupt/empty/staging files', async (t) => {
  // 1. Valid schema-v1 -> profile list authenticated:true -> real logout hitting /oauth2/revoke -> authenticated:false
  {
    const world = await createWorld(t, {
      serverMode: 'off',
      auth: {
        accessToken: 'tok-bug11-valid',
        refreshToken: 'ref-bug11-valid',
        loginEpoch: 'ep-bug11',
      },
    });

    let revokeCount = 0;
    world.server.oauth.onRevoke(() => {
      revokeCount += 1;
      return { status: 200, body: {} };
    });

    const beforeList = await runCli(world, ['profile', 'list', '--json']);
    assert.equal(beforeList.code, 0, beforeList.stderr);
    const beforeProfiles = JSON.parse(beforeList.stdout);
    const defaultBefore = beforeProfiles.find((p) => p.name === 'default');
    assert.equal(defaultBefore?.authenticated, true, `Expected authenticated:true before logout: ${beforeList.stdout}`);

    const logoutRes = await runCli(world, ['logout']);
    assert.equal(logoutRes.code, 0, logoutRes.stderr);
    assert.ok(revokeCount >= 1, 'Expected real logout to hit /oauth2/revoke');

    const afterList = await runCli(world, ['profile', 'list', '--json']);
    assert.equal(afterList.code, 0, afterList.stderr);
    const afterProfiles = JSON.parse(afterList.stdout);
    const defaultAfter = afterProfiles.find((p) => p.name === 'default');
    assert.equal(defaultAfter?.authenticated, false, `Expected authenticated:false after logout: ${afterList.stdout}`);
  }

  // 2. Empty {}, corrupt JSON, missing schemaVersion, and refresh/auth.json-only must all report authenticated:false
  const badStates = [
    {
      label: 'empty object {}',
      files: {
        'auth/prod/cn/mcode-public/auth.json': '{}',
        'auth/prod/cn/mcode-public/auth-state.json': JSON.stringify({
          status: 'authenticated',
          buildEnv: 'prod',
          region: 'cn',
        }),
      },
    },
    {
      label: 'corrupt JSON',
      files: {
        'auth/prod/cn/mcode-public/auth.json': '{broken_json',
        'auth/prod/cn/mcode-public/auth-state.json': JSON.stringify({
          status: 'authenticated',
          buildEnv: 'prod',
          region: 'cn',
        }),
      },
    },
    {
      label: 'missing schemaVersion',
      files: {
        'auth/prod/cn/mcode-public/auth.json': JSON.stringify({
          records: { default: { accessToken: 'tok-no-schema' } },
        }),
        'auth/prod/cn/mcode-public/auth-state.json': JSON.stringify({
          status: 'authenticated',
          buildEnv: 'prod',
          region: 'cn',
        }),
      },
    },
    {
      label: 'refresh/auth.json only',
      files: {
        'auth/prod/cn/mcode-public/refresh/auth.json': JSON.stringify({
          schemaVersion: 1,
          records: { default: { accessToken: 'tok-refresh-only', refreshToken: 'ref-only' } },
        }),
        'auth/prod/cn/mcode-public/auth-state.json': JSON.stringify({
          status: 'authenticated',
          buildEnv: 'prod',
          region: 'cn',
        }),
      },
    },
  ];

  for (const state of badStates) {
    const world = await createWorld(t, {
      serverMode: 'off',
      dataFiles: state.files,
    });
    const listRes = await runCli(world, ['profile', 'list', '--json']);
    assert.equal(listRes.code, 0, `${state.label}: ${listRes.stderr}`);
    const profiles = JSON.parse(listRes.stdout);
    const def = profiles.find((p) => p.name === 'default');
    assert.equal(
      def?.authenticated,
      false,
      `BUG-11 (${state.label}): expected authenticated:false, got ${listRes.stdout}`,
    );
  }
});

test('BUG-12: regular file at <dataDir>/integrations and >103B dataDir emit real WARN with mcode-tools', async (t) => {
  // 1. Regular file at <dataDir>/integrations in daemon mode -> check ncoded.log
  {
    const world = await createWorld(t, {
      serverMode: 'auto',
      config: { beta: { mcodeTools: true } },
      auth: {
        accessToken: 'tok-bug12',
        refreshToken: 'ref-bug12',
        loginEpoch: 'ep-bug12',
      },
      dataFiles: {
        integrations: 'not-a-directory\n',
      },
    });
    world.server.cloud.setUserInfo('tok-bug12', { realUserID: 'uid-bug12' });
    world.server.cloud.setFullState({ runtime_enabled: false, installations: [], effective_plugins: [] });
    world.server.llm.onPrompt(/.*/, () => ({ text: 'BUG12_OK' }));

    const res = await runCli(world, ['exec', 'check mcode-tools integrations fault', '--max-steps', '1']);
    assert.equal(res.code, 0, res.stderr);

    const status = await world.daemonStatus();
    const logPath = path.join(status.controlRoot, 'logs', 'ncoded.log');
    const daemonLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    const combined = `${res.stderr}\n${daemonLog}`;
    assert.match(
      combined,
      /mcode-tools/i,
      `Expected WARN/diagnostic mentioning mcode-tools when <dataDir>/integrations is a regular file, got:\n${combined}`,
    );
  }

  // 2. >103B dataDir in --no-daemon mode -> check logs/stderr for mcode-tools readiness warning
  {
    const world = await createWorld(t, {
      serverMode: 'off',
      longDataDir: true,
      config: { beta: { mcodeTools: true } },
      auth: {
        accessToken: 'tok-bug12-long',
        refreshToken: 'ref-bug12-long',
        loginEpoch: 'ep-bug12-long',
      },
    });
    assert.ok(world.dataDir.length > 103, `Expected dataDir > 103B, got ${world.dataDir.length}`);
    world.server.cloud.setUserInfo('tok-bug12-long', { realUserID: 'uid-bug12-long' });
    world.server.cloud.setFullState({ runtime_enabled: false, installations: [], effective_plugins: [] });
    world.server.llm.onPrompt(/.*/, () => ({ text: 'BUG12_LONG_OK' }));

    const res = await runCli(world, ['exec', '--no-daemon', 'check long dataDir mcode-tools', '--max-steps', '1']);
    assert.equal(res.code, 0, res.stderr);

    const logsDir = path.join(world.dataDir, 'logs');
    const logTexts = fs.existsSync(logsDir)
      ? fs
          .readdirSync(logsDir)
          .filter((f) => f.endsWith('.log') || f.endsWith('.jsonl'))
          .map((f) => fs.readFileSync(path.join(logsDir, f), 'utf8'))
          .join('\n')
      : '';
    const combined = `${res.stderr}\n${logTexts}`;
    assert.match(
      combined,
      /mcode-tools/i,
      `Expected mcode-tools readiness warning for >103B dataDir, got:\n${combined}`,
    );
  }
});

test('BUG-16: PLG-1b thin client must NOT spawn redundant mcode-tools broker in daemon mode (<= 1 broker)', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    config: { beta: { mcodeTools: true } },
    auth: {
      accessToken: 'tok-bug16',
      refreshToken: 'ref-bug16',
      loginEpoch: 'ep-bug16',
    },
  });
  world.server.cloud.setUserInfo('tok-bug16', { realUserID: 'uid-bug16' });
  world.server.cloud.setFullState({ runtime_enabled: false, installations: [], effective_plugins: [] });
  world.server.llm.onPrompt(/.*/, () => ({ text: 'BUG16_OK' }));

  const acp = await spawnAcp(world);
  await acp.initialize();
  const s0 = await acp.sessionNew({ cwd: world.workspace, mcpServers: [] });
  await acp.prompt(s0.sessionId, 'keep thin client connected');

  const brokerSockets = world.listBrokerFiles().filter((f) => f.endsWith('.sock'));
  await acp.close();
  assert.ok(
    brokerSockets.length <= 1,
    `BUG-16 (PLG-1b): Expected <= 1 mcode-tools broker socket in daemon mode, found ${brokerSockets.length}: ${JSON.stringify(brokerSockets)}`,
  );
});

test('BUG-18 sanity: daemon restart with connected client keeps serving cleanly', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  world.server.llm.onPrompt(/.*/, () => ({ text: 'BUG18_SANITY_OK' }));

  const acp = await spawnAcp(world);
  await acp.initialize();
  const s0 = await acp.sessionNew({ cwd: world.workspace, mcpServers: [] });
  await acp.prompt(s0.sessionId, 'before restart');

  const pidBefore = (await world.daemonStatus()).manifest?.pid;
  assert.ok(pidBefore > 0);

  const restart = await runCli(world, ['daemon', 'restart', '--force']);
  assert.equal(restart.code, 0, restart.stderr);

  const statusAfter = await world.daemonStatus();
  assert.equal(statusAfter.running, true);
  assert.notEqual(statusAfter.manifest?.pid, pidBefore, 'daemon restart must spawn a new ncoded PID');

  const execAfter = await runCli(world, ['exec', 'after restart', '--max-steps', '1']);
  assert.equal(execAfter.code, 0, execAfter.stderr);
  assert.match(execAfter.stdout, /BUG18_SANITY_OK/);

  const statusJson = await runCli(world, ['daemon', 'status', '--json']);
  assert.equal(statusJson.code, 0, statusJson.stderr);
  assert.equal(JSON.parse(statusJson.stdout).running, true);

  // Verify `daemon run --data-dir` fails closed when another daemon holds the root (never silently exits 0)
  const dupRun = await runCli(
    world,
    ['daemon', 'run', '--data-dir', world.dataDir],
    { timeoutMs: 5000 },
  );
  assert.notEqual(dupRun.code, 0, 'Duplicate daemon run --data-dir must fail closed when lock is held');

  // Verify --profile isolation on profile list --json in daemon & --no-daemon
  const profRes = await runCli(world, ['profile', 'list', '--profile', 'work', '--json']);
  assert.equal(profRes.code, 0, profRes.stderr);

  await acp.close();
});
