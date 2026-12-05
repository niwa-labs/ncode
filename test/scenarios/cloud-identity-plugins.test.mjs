import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import { createWorld } from './lib/world.mjs';
import { runCli } from './lib/clients.mjs';
import {
  assertCloudHeaders,
  assertNoStaleDivergences,
  runInBothRoutes,
} from './lib/oracles.mjs';

after(() => {
  assertNoStaleDivergences();
});

function makeMarketplacePlugin(name, version = '1.0.0') {
  return {
    name,
    version,
    display_name: `Plugin ${name}`,
    description: `Synthetic marketplace plugin ${name}`,
    author: 'niwa-test',
    capabilities: {
      app_count: 0,
      mcp_server_count: 0,
      skill_count: 1,
      hook_count: 0,
      agent_count: 0,
    },
    install_exists: false,
    enabled: false,
    category: 1,
    installation_policy: 0,
  };
}

function makeEffectivePackage(name, version = '1.0.0') {
  return {
    name,
    version,
    archive_sha256: 'a'.repeat(64),
    content_digest: `sha256-tree-v1:${'b'.repeat(64)}`,
  };
}

function fullStateHandler(fn) {
  return (req) => {
    const payload = fn(req);
    return { status: 200, body: payload };
  };
}

test('BUG-01: desktop_version gates official plugin catalog in daemon and --no-daemon', async (t) => {
  await runInBothRoutes(
    t,
    'bug-01-desktop-version-plugin-catalog',
    {
      auth: {
        accessToken: 'tok-bug01',
        refreshToken: 'ref-bug01',
        loginEpoch: 'ep-bug01',
      },
    },
    async (_route, world) => {
      world.server.cloud.setUserInfo('tok-bug01', {
        realUserID: 'uid-bug01',
        userName: 'Bug01User',
      });
      world.server.cloud.setFullState({
        runtime_enabled: true,
        installations: [],
        effective_plugins: [],
      });
      world.server.cloud.route('GET', '/minimax-cloud/api/v1/plugins/installed', () => ({
        status: 200,
        body: { plugins: [], has_more: false },
      }));
      world.server.cloud.route('GET', '/minimax-cloud/api/v1/plugins/enabled', () => ({
        status: 200,
        body: { plugins: [] },
      }));
      world.server.cloud.setMarketplacePlugins((req) => {
        const desktopVersion = req.searchParams.get('desktop_version');
        return {
          plugins:
            desktopVersion === world.cliVersion
              ? [makeMarketplacePlugin('official-gate-plugin')]
              : [],
          has_more: false,
        };
      });

      const res = await runCli(world, ['plugin', 'list', '--available', '--json']);
      assert.equal(res.code, 0, `plugin list failed: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      const availableIds = parsed.available.map((p) => p.name);
      assert.ok(
        availableIds.includes('official-gate-plugin'),
        `Expected official-gate-plugin when desktop_version=${world.cliVersion}, got: ${JSON.stringify(parsed)}`,
      );

      const marketplaceReq = world.server.requests.find((r) =>
        r.pathname.endsWith('/minimax-cloud/api/v1/marketplace/plugins'),
      );
      assert.ok(marketplaceReq, 'Expected marketplace plugins request');
      assertCloudHeaders(marketplaceReq, {
        desktopVersion: world.cliVersion,
        signed: true,
      });

      return {
        code: res.code,
        available: availableIds,
        desktopVersion: marketplaceReq.searchParams.get('desktop_version'),
      };
    },
  );
});

test('BUG-06: /v1/api/user/info -> user_id + 401 -> /oauth2/token refresh preserves realUserID and signatures', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    auth: {
      accessToken: 'tok-bug06-old',
      refreshToken: 'ref-bug06-1',
      loginEpoch: 'ep-bug06',
      expiresAtMs: Date.now() + 3600_000,
    },
  });

  world.server.cloud.setUserInfo('tok-bug06-old', {
    realUserID: 'uid-bug06',
    userName: 'Bug06User',
  });
  world.server.cloud.setUserInfo('tok-bug06-new', {
    realUserID: 'uid-bug06',
    userName: 'Bug06User',
  });
  world.server.oauth.onToken(() => ({
    status: 200,
    body: {
      access_token: 'tok-bug06-new',
      refresh_token: 'ref-bug06-2',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'agent.default',
    },
  }));
  world.server.cloud.route('GET', '/minimax-cloud/api/v1/plugins/full-state', (req) => {
    if (req.headers.authorization === 'Bearer tok-bug06-old') {
      return { status: 401, body: { error: 'expired' } };
    }
    if (req.headers.authorization === 'Bearer tok-bug06-new') {
      return {
        status: 200,
        body: { runtime_enabled: true, installations: [], effective_plugins: [] },
      };
    }
    return { status: 403, body: { error: 'unexpected token' } };
  });
  world.server.cloud.setMarketplacePlugins({
    plugins: [makeMarketplacePlugin('bug06-plugin')],
    has_more: false,
  });

  const upgrade = await runCli(world, ['plugin', 'marketplace', 'upgrade', '--json']);
  assert.equal(upgrade.code, 0, `plugin marketplace upgrade failed: ${upgrade.stderr}`);

  const res = await runCli(world, ['plugin', 'list', '--available', '--json']);
  assert.equal(res.code, 0, `plugin list failed: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.ok(parsed.available.some((p) => p.name === 'bug06-plugin'));

  const userInfoReq = world.server.requests.find((r) => r.pathname === '/v1/api/user/info');
  assert.ok(userInfoReq, 'Expected /v1/api/user/info identity lookup');
  assert.equal(userInfoReq.headers.authorization, 'Bearer tok-bug06-old');

  const fullStateReqs = world.server.requests.filter((r) =>
    r.pathname.endsWith('/minimax-cloud/api/v1/plugins/full-state'),
  );
  assert.ok(fullStateReqs.length >= 2, `Expected 401 + retry on /plugins/full-state, got ${fullStateReqs.length}`);

  const firstFullState = fullStateReqs[0];
  assertCloudHeaders(firstFullState, {
    desktopVersion: world.cliVersion,
    userId: 'uid-bug06',
    bearer: 'tok-bug06-old',
    signed: true,
  });

  const tokenReq = world.server.requests.find((r) => r.pathname === '/oauth2/token');
  assert.ok(tokenReq, 'Expected /oauth2/token refresh request after 401');

  const retriedFullState = fullStateReqs[fullStateReqs.length - 1];
  assertCloudHeaders(retriedFullState, {
    desktopVersion: world.cliVersion,
    userId: 'uid-bug06',
    bearer: 'tok-bug06-new',
    signed: true,
  });
});

test('CODEX-H1: same ncoded PID across login A -> logout -> login A and login A -> logout -> login B', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    auth: {
      accessToken: 'tok-h1-a1',
      refreshToken: 'ref-h1-a1',
      loginEpoch: 'ep-h1-a1',
      expiresAtMs: Date.now() + 3600_000,
    },
  });

  const revokedTokens = new Set();
  const fullStateLog = [];
  let activePhase = 'A1';

  world.server.cloud.setUserInfo((req) => {
    const auth = req.headers.authorization;
    if (auth === 'Bearer tok-h1-a1' || auth === 'Bearer tok-h1-a2') {
      return { realUserID: 'uid-h1-alice', userName: 'Alice' };
    }
    if (auth === 'Bearer tok-h1-b1') {
      return { realUserID: 'uid-h1-bob', userName: 'Bob' };
    }
    return undefined;
  });

  world.server.oauth.onDeviceCode(() => ({
    status: 200,
    body: {
      device_code: `dev-${activePhase}`,
      user_code: `CODE-${activePhase}`,
      verification_uri: 'https://account.minimax.cn/verify',
      expires_in: 120,
      interval: 0.01,
    },
  }));

  world.server.oauth.onToken(() => {
    if (activePhase === 'A2') {
      return {
        status: 200,
        body: {
          access_token: 'tok-h1-a2',
          refresh_token: 'ref-h1-a2',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'agent.default',
        },
      };
    }
    if (activePhase === 'B1') {
      return {
        status: 200,
        body: {
          access_token: 'tok-h1-b1',
          refresh_token: 'ref-h1-b1',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'agent.default',
        },
      };
    }
    return { status: 400, body: { error: 'unexpected_token_phase' } };
  });

  world.server.oauth.onRevoke((req) => {
    const token = typeof req.body === 'object' ? req.body?.token : undefined;
    if (token) revokedTokens.add(token);
    else revokedTokens.add('tok-h1-a1');
    return { status: 200, body: {} };
  });

  world.server.cloud.route('GET', '/minimax-cloud/api/v1/plugins/full-state', (req) => {
    const auth = req.headers.authorization ?? '';
    const rawTok = auth.replace(/^Bearer\s+/u, '');
    if (revokedTokens.has(rawTok)) {
      return { status: 401, body: { error: 'revoked' } };
    }
    const uid = req.searchParams.get('user_id');
    fullStateLog.push({ phase: activePhase, token: rawTok, userId: uid });
    return {
      status: 200,
      body: {
        runtime_enabled: true,
        installations: [],
        effective_plugins:
          activePhase === 'A2'
            ? [makeEffectivePackage('alice-relogin-plugin')]
            : activePhase === 'B1'
              ? [makeEffectivePackage('bob-only-plugin')]
              : [],
      },
    };
  });

  world.server.cloud.route('GET', '/minimax-cloud/api/v1/plugins/installed', (req) => {
    const rawTok = (req.headers.authorization ?? '').replace(/^Bearer\s+/u, '');
    if (revokedTokens.has(rawTok)) {
      return { status: 401, body: { error: 'revoked' } };
    }
    return { status: 200, body: { plugins: [], has_more: false } };
  });

  world.server.cloud.setMarketplacePlugins((req) => {
    const rawTok = (req.headers.authorization ?? '').replace(/^Bearer\s+/u, '');
    if (rawTok === 'tok-h1-b1') {
      return { plugins: [makeMarketplacePlugin('bob-market-plugin')], has_more: false };
    }
    return { plugins: [makeMarketplacePlugin('alice-market-plugin')], has_more: false };
  });

  world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_H1' }));

  // 1. Login A1 -> exec boots ncoded, syncs uid-h1-alice
  const warmA1 = await runCli(world, ['exec', 'warmup h1 daemon', '--max-steps', '1']);
  assert.equal(warmA1.code, 0, warmA1.stderr);
  const listA1 = await runCli(world, ['plugin', 'list', '--available', '--json']);
  assert.equal(listA1.code, 0, listA1.stderr);
  const status1 = await world.daemonStatus();
  assert.equal(status1.running, true);
  const daemonPid = status1.manifest.pid;
  assert.ok(daemonPid > 0);

  // Trigger a cloud full-state sync if not already synced by startup
  const upgA1 = await runCli(world, ['plugin', 'marketplace', 'upgrade', '--json']);
  assert.equal(upgA1.code, 0, upgA1.stderr);
  assert.ok(
    fullStateLog.some((e) => e.token === 'tok-h1-a1' && e.userId === 'uid-h1-alice'),
    `Expected initial full-state sync for Alice, got: ${JSON.stringify(fullStateLog)}`,
  );

  // 2. Logout A1 while same ncoded PID stays running
  const logout1 = await runCli(world, ['logout']);
  assert.equal(logout1.code, 0, logout1.stderr);
  revokedTokens.add('tok-h1-a1');
  const statusAfterLogout = await world.daemonStatus();
  assert.equal(statusAfterLogout.manifest?.pid, daemonPid, 'ncoded PID must stay unchanged across logout');

  // 3. Re-login as SAME principal A (A2 -> uid-h1-alice) via real CLI login --no-browser
  activePhase = 'A2';
  const beforeReLoginIdx = fullStateLog.length;
  const loginA2 = await runCli(world, ['login', '--no-browser']);
  assert.equal(loginA2.code, 0, loginA2.stderr);

  // Force the daemon's cloud client to hit 401 on revoked tok-h1-a1 -> lease tok-h1-a2 -> notifyAuthContextChanged
  await runCli(world, ['plugin', 'list', '--available', '--json']);
  // Give a second cloud action on the same daemon PID so any updated auth context would be visible
  await runCli(world, ['plugin', 'marketplace', 'upgrade', '--json']);

  const statusAfterA2 = await world.daemonStatus();
  assert.equal(statusAfterA2.manifest?.pid, daemonPid, 'ncoded PID must remain the same');

  const reLoginFullStates = fullStateLog.slice(beforeReLoginIdx);
  assert.ok(
    reLoginFullStates.some((e) => e.token === 'tok-h1-a2' && e.userId === 'uid-h1-alice'),
    `CODEX-H1: Same-principal re-login (A -> logout -> A) must re-sync plugins/full-state with new token tok-h1-a2, but fullStateLog after re-login was: ${JSON.stringify(reLoginFullStates)}`,
  );

  // 4. Logout A2 -> login B (different principal uid-h1-bob) on same ncoded PID
  const logout2 = await runCli(world, ['logout']);
  assert.equal(logout2.code, 0, logout2.stderr);
  revokedTokens.add('tok-h1-a2');

  activePhase = 'B1';
  const beforeLoginBIdx = fullStateLog.length;
  const loginB1 = await runCli(world, ['login', '--no-browser']);
  assert.equal(loginB1.code, 0, loginB1.stderr);

  await runCli(world, ['plugin', 'marketplace', 'upgrade', '--json']);
  const listB = await runCli(world, ['plugin', 'list', '--available', '--json']);
  assert.equal(listB.code, 0, listB.stderr);

  const statusAfterB1 = await world.daemonStatus();
  assert.equal(statusAfterB1.manifest?.pid, daemonPid, 'ncoded PID must stay unchanged for B');

  const bFullStates = fullStateLog.slice(beforeLoginBIdx);
  assert.ok(
    bFullStates.some((e) => e.token === 'tok-h1-b1' && e.userId === 'uid-h1-bob'),
    `Expected principal B full-state sync with tok-h1-b1 & uid-h1-bob, got: ${JSON.stringify(bFullStates)}`,
  );
  const parsedB = JSON.parse(listB.stdout);
  assert.ok(
    parsedB.available.some((p) => p.name === 'bob-market-plugin'),
    'Expected Bob marketplace plugin',
  );
  assert.ok(
    !parsedB.available.some((p) => p.name === 'alice-market-plugin'),
    'Must never leak Alice marketplace plugin to Bob',
  );
});
