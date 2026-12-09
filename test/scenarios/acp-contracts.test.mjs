import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import { createWorld } from './lib/world.mjs';
import { runCli, spawnAcp } from './lib/clients.mjs';
import { assertNoStaleDivergences, assertToolPresence } from './lib/oracles.mjs';

after(() => {
  assertNoStaleDivergences();
});

function chatRequests(server) {
  return server.requests.filter(
    (r) => r.pathname.endsWith('/chat/completions') && Array.isArray(r.body?.messages),
  );
}

function getConfigOption(configOptions, id) {
  return (configOptions ?? []).find((opt) => opt.id === id);
}

test('ACP Option A: models payload, forced_on collapse, set_model aliases/ambiguity, effort aliases, post-turn permissionMode lock', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    defaultModel: 'custom_provider:p1/m1',
    extraProviders: {
      p1: {
        name: 'ProviderOne',
        models: {
          m1: {
            reasoning: true,
            thinking: { effortOptions: ['low', 'high'] },
          },
          'forced-model': {
            reasoning: true,
            supportedVariants: ['', 'thinking'],
            thinking: { mode: 'forced_on', effortOptions: ['medium', 'high'] },
          },
          shared: {},
        },
      },
      p2: {
        name: 'ProviderTwo',
        models: {
          shared: {},
        },
      },
    },
  });

  world.server.llm.onPrompt(/.*/, () => ({ text: 'ACP_OPTION_A_OK' }));

  const acp = await spawnAcp(world);
  await acp.initialize();
  const created = await acp.sessionNew({ cwd: world.workspace, mcpServers: [] });
  assert.ok(created.sessionId);
  assert.ok(created.models, 'session/new must expose models payload');
  assert.ok(Array.isArray(created.models.availableModels));

  // forced_on must collapse non-thinking variant so only thinking variant is advertised
  const forcedEntries = created.models.availableModels.filter((m) =>
    m.modelId.includes('forced-model'),
  );
  assert.equal(
    forcedEntries.length,
    1,
    `Expected forced_on model to collapse to 1 variant, got: ${JSON.stringify(forcedEntries)}`,
  );

  // session/set_model canonical
  const notifBefore = acp.notifications.length;
  const setCanonical = await acp.setModel(created.sessionId, 'custom_provider:p1/forced-model');
  assert.ok(getConfigOption(setCanonical.configOptions, 'model'));
  assert.ok(
    acp.notifications
      .slice(notifBefore)
      .some((n) => n.method === 'session/update' && n.params?.update?.sessionUpdate === 'config_option_update'),
    'session/set_model must emit config_option_update notification',
  );

  // session/set_model legacy m:... + snake_case payload
  const legacyId = `m:${encodeURIComponent('custom_provider:p1')}:m1:u`;
  const setLegacy = await acp.setModel(created.sessionId, legacyId, true);
  assert.equal(getConfigOption(setLegacy.configOptions, 'model')?.currentValue, 'custom_provider:p1/m1');

  // Bare model ambiguity error when shared exists in both p1 and p2
  await assert.rejects(
    acp.setModel(created.sessionId, 'shared'),
    (err) => err && (err.code === -32602 || /ambiguous/i.test(String(err.message))),
  );

  // effort / thought_level aliases via session/set_config_option
  const resEffort = await acp.setConfigOption(created.sessionId, 'effort', 'high');
  assert.ok(getConfigOption(resEffort.configOptions, 'thinkingEffort') || resEffort.configOptions);
  const resThoughtLevel = await acp.setConfigOption(created.sessionId, 'thought_level', 'low');
  assert.ok(resThoughtLevel.configOptions);

  // permissionMode: changeable before first prompt, locked after first prompt
  const preTurnPerm = await acp.setConfigOption(created.sessionId, 'permissionMode', 'auto');
  assert.equal(getConfigOption(preTurnPerm.configOptions, 'permissionMode')?.currentValue, 'auto');

  const promptRes = await acp.prompt(created.sessionId, 'lock permissionMode now');
  assert.equal(promptRes.stopReason, 'end_turn');

  await assert.rejects(
    acp.setConfigOption(created.sessionId, 'permissionMode', 'bypassPermissions'),
    (err) => err && err.code === -32602 && /fixed|locked/i.test(String(err.message)),
    'permissionMode must be locked after first accepted turn',
  );

  await acp.close();
});

test('BUG-15 partial: session/cancel aborts active prompt and mcode/session/steer delivers into active turn', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  const acp = await spawnAcp(world);
  await acp.initialize();
  const s0 = await acp.sessionNew({ cwd: world.workspace, mcpServers: [] });

  // 1. mcode/session/steer into an active turn
  let releaseSteerTurn;
  const steerTurnGate = new Promise((resolve) => {
    releaseSteerTurn = resolve;
  });
  let steerCallCount = 0;
  world.server.llm.onPrompt(/steer target|STEER_PAYLOAD_XYZ/, async ({ messages }) => {
    steerCallCount += 1;
    if (steerCallCount === 1) {
      await steerTurnGate;
      return {
        toolCalls: [{ id: 'steer-probe', name: 'bash', args: { command: 'echo STEER_TURN_STEP' } }],
      };
    }
    const sawSteer = JSON.stringify(messages).includes('STEER_PAYLOAD_XYZ');
    return { text: `STEER_OBSERVED_${sawSteer}` };
  });

  const steerPromptPromise = acp.prompt(s0.sessionId, 'steer target');
  await world.server.waitForRequest(
    (r) => r.pathname.endsWith('/chat/completions') && JSON.stringify(r.body?.messages ?? []).includes('steer target'),
    10_000,
  );

  const steerAck = await acp.request('mcode/session/steer', {
    sessionId: s0.sessionId,
    text: 'STEER_PAYLOAD_XYZ',
  });
  assert.ok(steerAck && steerAck.turnId, `Expected steer ack with turnId, got: ${JSON.stringify(steerAck)}`);
  assert.equal(steerAck.mode, 'steered');

  releaseSteerTurn();
  const steerDone = await steerPromptPromise;
  assert.equal(steerDone.stopReason, 'end_turn');

  // 2. session/cancel aborts an active turn promptly
  let releaseCancelTurn;
  const cancelTurnGate = new Promise((resolve) => {
    releaseCancelTurn = resolve;
  });
  world.server.llm.onPrompt(/cancel target/, async () => {
    await cancelTurnGate;
    return { text: 'SHOULD_HAVE_BEEN_CANCELLED' };
  });

  const cancelPromptPromise = acp.prompt(s0.sessionId, 'cancel target');
  await world.server.waitForRequest(
    (r) => r.pathname.endsWith('/chat/completions') && JSON.stringify(r.body?.messages ?? []).includes('cancel target'),
    10_000,
  );
  await acp.cancel(s0.sessionId);
  const cancelRes = await cancelPromptPromise;
  releaseCancelTurn();
  assert.equal(cancelRes.stopReason, 'cancelled');

  await acp.close();
});

test('LATENT-1: session/fork must inherit parent permissionMode and post-turn lock', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  world.server.llm.onPrompt(/.*/, () => ({ text: 'FORK_PARENT_DONE' }));

  const acp = await spawnAcp(world);
  await acp.initialize();
  const sParent = await acp.sessionNew({
    cwd: world.workspace,
    mcpServers: [],
    _meta: { 'minimax-code/permissionMode': 'bypassPermissions' },
  });

  const parentTurn = await acp.prompt(sParent.sessionId, 'lock parent permission');
  assert.equal(parentTurn.stopReason, 'end_turn');

  const sFork = await acp.sessionFork({ sessionId: sParent.sessionId, cwd: world.workspace });
  const forkPerm = getConfigOption(sFork.configOptions, 'permissionMode')?.currentValue;
  assert.equal(
    forkPerm,
    'bypassPermissions',
    `LATENT-1: forked session dropped parent permissionMode (got ${forkPerm})`,
  );

  await assert.rejects(
    acp.setConfigOption(sFork.sessionId, 'permissionMode', 'default'),
    (err) => err && err.code === -32602 && /fixed|locked/i.test(String(err.message)),
    'LATENT-1: forked session must inherit parent post-turn permissionMode lock',
  );

  await acp.close();
});

test('LATENT-3: ACP /model slash command must NOT bleed into sibling session s1', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    extraProviders: {
      alt: {
        name: 'AltProvider',
        models: ['model-two'],
      },
    },
  });

  world.server.llm.onPrompt(/.*/, () => ({ text: 'ACP_SLASH_MODEL_OK' }));

  const acp = await spawnAcp(world);
  await acp.initialize();
  const s0 = await acp.sessionNew({ cwd: world.workspace, mcpServers: [] });
  const s1 = await acp.sessionNew({ cwd: world.workspace, mcpServers: [] });

  // Baseline s1 uses default model (`fixture-model`)
  const beforeS1Init = chatRequests(world.server).length;
  await acp.prompt(s1.sessionId, 's1 baseline');
  const s1InitModel = chatRequests(world.server).slice(beforeS1Init).at(-1).body.model;

  // Run `/model` slash command in s0
  const slashRes = await acp.prompt(s0.sessionId, '/model custom_provider:alt/model-two');
  assert.equal(slashRes.stopReason, 'end_turn');

  // Verify s0 switched to model-two
  const beforeS0 = chatRequests(world.server).length;
  await acp.prompt(s0.sessionId, 's0 after /model');
  assert.equal(chatRequests(world.server).slice(beforeS0).at(-1).body.model, 'model-two');

  // Verify sibling s1 was NOT mutated by s0's /model command
  const beforeS1After = chatRequests(world.server).length;
  await acp.prompt(s1.sessionId, 's1 after s0 /model');
  const s1AfterModel = chatRequests(world.server).slice(beforeS1After).at(-1).body.model;
  assert.equal(
    s1AfterModel,
    s1InitModel,
    `LATENT-3: ACP /model on s0 bled globally into sibling s1 (${s1InitModel} -> ${s1AfterModel})`,
  );

  // Verify a NEW sibling session s2 created AFTER s0's `/model` still inherits default model, not s0's model
  const s2 = await acp.sessionNew({ cwd: world.workspace, mcpServers: [] });
  const beforeS2 = chatRequests(world.server).length;
  await acp.prompt(s2.sessionId, 's2 created after s0 /model');
  const s2Model = chatRequests(world.server).slice(beforeS2).at(-1).body.model;
  assert.equal(
    s2Model,
    s1InitModel,
    `LATENT-3: ACP /model on s0 persisted globally into newly created sibling s2 (${s1InitModel} -> ${s2Model})`,
  );

  await acp.close();
});

test('LATENT-5: daemon restart preserves SessionPermissionModeRegistry & SessionPtcModeRegistry while session/resume without _meta keeps fail-safe default', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  world.server.llm.onPrompt(/.*/, () => ({ text: 'RESTART_PERSIST_OK' }));

  const acp1 = await spawnAcp(world, ['--no-ptc']);
  await acp1.initialize();
  const s0 = await acp1.sessionNew({
    cwd: world.workspace,
    mcpServers: [],
    _meta: { 'minimax-code/permissionMode': 'bypassPermissions' },
  });
  await acp1.prompt(s0.sessionId, 'turn before restart');
  const beforeRestartReq = chatRequests(world.server).at(-1);
  assertToolPresence(beforeRestartReq, { exclude: ['run_code'] });
  await acp1.close();

  const restart = await runCli(world, ['daemon', 'restart', '--force']);
  assert.equal(restart.code, 0, restart.stderr);

  const acp2 = await spawnAcp(world);
  await acp2.initialize();

  // (1) Before session/resume rebinds s0 to fail-safe default, fork s0 to observe persisted permissionMode + lock.
  const sForkAfterRestart = await acp2.sessionFork({ sessionId: s0.sessionId, cwd: world.workspace });
  const permAfterRestart = getConfigOption(sForkAfterRestart.configOptions, 'permissionMode')?.currentValue;
  assert.equal(
    permAfterRestart,
    'bypassPermissions',
    `LATENT-5: daemon restart dropped permissionMode for ${s0.sessionId} (got ${permAfterRestart})`,
  );

  await assert.rejects(
    acp2.setConfigOption(sForkAfterRestart.sessionId, 'permissionMode', 'default'),
    (err) => err && err.code === -32602 && /fixed|locked/i.test(String(err.message)),
    'LATENT-5: daemon restart lifted ACP post-turn permissionMode lock',
  );

  // (2) §2.2 fail-safe: session/resume with omitted _meta still resets permissionMode to 'default'.
  const resumed = await acp2.sessionResume({ sessionId: s0.sessionId, cwd: world.workspace });
  const permOnResumeNoMeta = getConfigOption(resumed.configOptions, 'permissionMode')?.currentValue;
  assert.equal(
    permOnResumeNoMeta,
    'default',
    `LATENT-5 (§2.2 fail-safe): session/resume with omitted _meta must reset permissionMode to default (got ${permOnResumeNoMeta})`,
  );

  // (3) Persisted SessionPtcModeRegistry survives restart even when acp2 starts without --no-ptc.
  const beforeTurn2 = chatRequests(world.server).length;
  await acp2.prompt(s0.sessionId, 'turn after restart');
  const afterRestartReq = chatRequests(world.server).slice(beforeTurn2).at(-1);
  assertToolPresence(afterRestartReq, { exclude: ['run_code'] });

  await acp2.close();
});

test('CODEX-H2: session/set_model response & notification vs actual HTTP body.model for sibling A/B & after session/load', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    extraProviders: {
      byok2: {
        name: 'SecondByok',
        models: ['model-b'],
      },
    },
  });

  world.server.llm.onPrompt(/.*/, () => ({ text: 'H2_OK' }));

  const acp = await spawnAcp(world);
  await acp.initialize();
  const sA = await acp.sessionNew({ cwd: world.workspace, mcpServers: [] });
  const sB = await acp.sessionNew({ cwd: world.workspace, mcpServers: [] });

  const notifsBefore = acp.notifications.length;
  const setRes = await acp.setModel(sA.sessionId, 'custom_provider:byok2/model-b');
  assert.equal(
    getConfigOption(setRes.configOptions, 'model')?.currentValue,
    'custom_provider:byok2/model-b',
  );
  const updateNotif = acp.notifications
    .slice(notifsBefore)
    .find((n) => n.method === 'session/update' && n.params?.sessionId === sA.sessionId);
  assert.ok(updateNotif, 'Expected config_option_update notification for sA');

  const beforeA = chatRequests(world.server).length;
  await acp.prompt(sA.sessionId, 'prompt A uses model-b');
  assert.equal(chatRequests(world.server).slice(beforeA).at(-1).body.model, 'model-b');

  const beforeB = chatRequests(world.server).length;
  await acp.prompt(sB.sessionId, 'prompt B keeps default model');
  assert.notEqual(chatRequests(world.server).slice(beforeB).at(-1).body.model, 'model-b');

  // Close & reload sA via session/load -> verify HTTP body.model is still model-b
  await acp.request('session/close', { sessionId: sA.sessionId });
  await acp.sessionLoad({ sessionId: sA.sessionId, cwd: world.workspace, mcpServers: [] });

  const beforeReloadA = chatRequests(world.server).length;
  await acp.prompt(sA.sessionId, 'prompt A after load');
  assert.equal(
    chatRequests(world.server).slice(beforeReloadA).at(-1).body.model,
    'model-b',
    'Model selected via session/set_model must persist across session/load to provider HTTP body.model',
  );

  await acp.close();
});

test('CODEX-H5: mcode/session/tools vs actual HTTP body.tools after session/load with omitted vs explicit empty [] policy', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  world.server.llm.onPrompt(/.*/, () => ({ text: 'H5_OK' }));

  const acp = await spawnAcp(world);
  await acp.initialize();

  const sA = await acp.sessionNew({
    cwd: world.workspace,
    mcpServers: [],
    _meta: { 'minimax-code/toolPolicy': { allow: ['read'] } },
  });
  const sB = await acp.sessionNew({
    cwd: world.workspace,
    mcpServers: [],
    _meta: { 'minimax-code/toolPolicy': { allow: ['read', 'bash'] } },
  });

  const toolsA1 = await acp.request('mcode/session/tools', { sessionId: sA.sessionId });
  assert.deepEqual(toolsA1.effective, ['read']);

  const beforeA1 = chatRequests(world.server).length;
  await acp.prompt(sA.sessionId, 'sA initial');
  assertToolPresence(chatRequests(world.server).slice(beforeA1).at(-1), {
    include: ['read'],
    exclude: ['bash', 'write'],
  });

  // session/load with OMITTED toolPolicy keeps ['read']
  await acp.sessionLoad({ sessionId: sA.sessionId, cwd: world.workspace, mcpServers: [] });
  const toolsA2 = await acp.request('mcode/session/tools', { sessionId: sA.sessionId });
  assert.deepEqual(toolsA2.effective, ['read']);

  // session/load with EXPLICIT EMPTY [] toolPolicy removes all built-in tools
  await acp.sessionLoad({
    sessionId: sA.sessionId,
    cwd: world.workspace,
    mcpServers: [],
    _meta: { 'minimax-code/toolPolicy': { allow: [] } },
  });
  const toolsA3 = await acp.request('mcode/session/tools', { sessionId: sA.sessionId });
  assert.deepEqual(toolsA3.effective, []);

  const beforeA3 = chatRequests(world.server).length;
  await acp.prompt(sA.sessionId, 'sA after explicit empty toolPolicy');
  const reqA3 = chatRequests(world.server).slice(beforeA3).at(-1);
  assert.equal(
    (reqA3.body.tools ?? []).length,
    0,
    `Expected 0 tools in HTTP body after explicit empty toolPolicy, got: ${JSON.stringify(reqA3.body.tools?.map((x) => x.function?.name))}`,
  );

  // Sibling sB remains untouched with ['read', 'bash']
  const toolsB = await acp.request('mcode/session/tools', { sessionId: sB.sessionId });
  assert.deepEqual(toolsB.effective, ['read', 'bash']);
  const beforeB = chatRequests(world.server).length;
  await acp.prompt(sB.sessionId, 'sB check');
  assertToolPresence(chatRequests(world.server).slice(beforeB).at(-1), {
    include: ['read', 'bash'],
    exclude: ['write'],
  });

  await acp.close();

  // Verify --no-builtin-tools and --session-mcp-only ACP flags
  const acpNoTools = await spawnAcp(world, ['--no-builtin-tools', '--session-mcp-only']);
  await acpNoTools.initialize();
  const sNoTools = await acpNoTools.sessionNew({ cwd: world.workspace, mcpServers: [] });
  const noToolsRes = await acpNoTools.request('mcode/session/tools', { sessionId: sNoTools.sessionId });
  assert.equal(noToolsRes.basis, 'external-tools-only');
  assert.deepEqual(noToolsRes.effective, []);
  await acpNoTools.close();
});
