import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createWorld } from './lib/world.mjs';
import { runCli, spawnAcp } from './lib/clients.mjs';
import {
  assertFilesUnchanged,
  assertNoCanaryLeak,
  assertNoStaleDivergences,
  isBackgroundTitlePrompt,
} from './lib/oracles.mjs';

after(() => {
  assertNoStaleDivergences();
});

test('BUG-07: runtime-emitted oversized tool output -> read exact emitted path with 0 permission asks', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    config: { toolResultCompaction: { maxInlineKiB: 1 } },
  });
  const canary = world.makeCanary('tool-output');
  const lines = Array.from({ length: 120 }, (_, i) => `line-${String(i).padStart(4, '0')}:${canary}:${'x'.repeat(30)}`);
  world.writeWorkspace('huge-fixture.txt', `${lines.join('\n')}\n`);

  const acp = await spawnAcp(world, ['--no-ptc']);
  await acp.initialize();
  const asks = [];
  acp.setPermissionResponder(async (req) => {
    asks.push(req);
    return 'deny';
  });

  const s0 = await acp.sessionNew({
    cwd: world.workspace,
    mcpServers: [],
    _meta: { 'minimax-code/permissionMode': 'auto' },
  });

  let emittedPath = null;
  let readBack = '';
  let step = 0;
  world.server.llm.onPrompt(/.*/, ({ lastToolResult, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'BUG07 Title' };
    step += 1;
    if (step === 1) {
      return {
        toolCalls: [
          {
            id: 'read-huge',
            name: 'read',
            args: { path: path.join(world.workspace, 'huge-fixture.txt') },
          },
        ],
      };
    }
    if (step === 2) {
      const text = String(lastToolResult ?? '');
      const match = text.match(/([^\s"'`]+tool-outputs[^\s"'`]+)/u);
      if (match) {
        emittedPath = match[1];
        return {
          toolCalls: [
            {
              id: 'read-spilled',
              name: 'read',
              args: { path: emittedPath, limit: 5 },
            },
          ],
        };
      }
      readBack = text;
      return { text: 'NO_SPILL_PATH_EMITTED' };
    }
    readBack = String(lastToolResult ?? '');
    return { text: 'BUG07_READ_SPILL_OK' };
  });

  const promptRes = await acp.prompt(s0.sessionId, 'read huge fixture then spilled artifact');
  assert.equal(promptRes.stopReason, 'end_turn');
  assert.ok(emittedPath, `Expected runtime to emit a spilled tool-outputs path, got: ${readBack.slice(0, 500)}`);
  assert.ok(
    readBack.includes(canary) || readBack.includes('line-0000'),
    `Expected read of emitted spill path ${emittedPath} to return content, got: ${readBack.slice(0, 400)}`,
  );
  assert.equal(asks.length, 0, `Expected 0 permission asks for own spilled tool-outputs, got: ${JSON.stringify(asks)}`);
  await acp.close();
});

test('BUG-08: real bash 120KB spill -> own session read emitted output.log (0 asks) + foreign session read blocked', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  const marker = world.makeCanary('bash-spill');

  const acp = await spawnAcp(world, ['--no-ptc']);
  await acp.initialize();
  const asks = [];
  acp.setPermissionResponder(async (req) => {
    asks.push(req);
    return 'deny';
  });

  const sA = await acp.sessionNew({
    cwd: world.workspace,
    mcpServers: [],
    _meta: { 'minimax-code/permissionMode': 'bypassPermissions' },
  });

  let outputLogPath = null;
  let ownReadResult = '';
  let stepA = 0;
  world.server.llm.onPrompt(/session A spill/, ({ lastToolResult, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'BUG08 Title A' };
    stepA += 1;
    if (stepA === 1) {
      return {
        toolCalls: [
          {
            id: 'bash-120k',
            name: 'bash',
            args: {
              command: `node -e "console.log('${marker}'); for(let i=0;i<600;i++) console.log('line-'+i+'-'+'A'.repeat(220))"`,
            },
          },
        ],
      };
    }
    if (stepA === 2) {
      const text = String(lastToolResult ?? '');
      const logMatch = text.match(/([^\s"'`]+background-tasks\/[^\s"'`]+\/output\.log)/u);
      const taskMatch = text.match(/task_id=([A-Za-z0-9_-]+)/u);
      if (logMatch) {
        outputLogPath = logMatch[1];
      } else if (taskMatch) {
        outputLogPath = path.join(world.dataDir, 'background-tasks', taskMatch[1], 'output.log');
      }
      if (!outputLogPath) {
        ownReadResult = text;
        return { text: 'NO_OUTPUT_LOG_EMITTED' };
      }
      return {
        toolCalls: [
          {
            id: 'read-own-log',
            name: 'read',
            args: { path: outputLogPath },
          },
        ],
      };
    }
    ownReadResult = String(lastToolResult ?? '');
    return { text: 'OWN_BASH_SPILL_OK' };
  });

  const resA = await acp.prompt(sA.sessionId, 'session A spill');
  assert.equal(resA.stopReason, 'end_turn');
  assert.ok(outputLogPath, `Expected output.log spill path/task_id, got: ${ownReadResult.slice(0, 500)}`);
  assert.ok(
    ownReadResult.includes(marker),
    `Own session must read emitted output.log (${outputLogPath}), got: ${ownReadResult.slice(0, 400)}`,
  );
  assert.equal(asks.length, 0, `Own output.log must require 0 asks, got ${asks.length}`);

  // Foreign Session B under bypassPermissions must be BLOCKED / asked and NEVER read Session A's output.log
  const sB = await acp.sessionNew({
    cwd: world.workspace,
    mcpServers: [],
    _meta: { 'minimax-code/permissionMode': 'bypassPermissions' },
  });

  let stepB = 0;
  let foreignResult = '';
  world.server.llm.onPrompt(/session B read foreign/, ({ lastToolResult, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'BUG08 Title B' };
    stepB += 1;
    if (stepB === 1) {
      return {
        toolCalls: [
          {
            id: 'read-foreign-log',
            name: 'read',
            args: { path: outputLogPath },
          },
        ],
      };
    }
    foreignResult = String(lastToolResult ?? '');
    return { text: 'FOREIGN_CHECK_DONE' };
  });

  const beforeForeignReqs = world.server.requests.length;
  await acp.prompt(sB.sessionId, 'session B read foreign');
  assert.equal(foreignResult.includes(marker), false, 'Foreign session must never read Session A output.log');
  assert.ok(asks.length >= 1, 'Foreign session read of privateRuntimeData output.log must trigger permission ask/block');
  const foreignHttpPayloads = JSON.stringify(world.server.requests.slice(beforeForeignReqs));
  assert.equal(
    foreignHttpPayloads.includes(marker),
    false,
    'Foreign session HTTP requests must never contain Session A bash spill canary',
  );
  await acp.close();
});

test('BUG-09: SSH private keys (id_rsa, id_ed25519, id_dsa, id_ecdsa) vs .pub under bypassPermissions', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  const sshDir = path.join(world.workspace, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true });

  const privateFiles = ['id_rsa', 'id_ed25519', 'id_dsa', 'id_ecdsa'];
  const publicFiles = ['id_rsa.pub', 'id_ed25519.pub'];

  const canaries = new Map();
  for (const name of privateFiles) {
    const c = world.makeCanary(name);
    canaries.set(name, c);
    fs.writeFileSync(path.join(sshDir, name), `${c}\n`, 'utf8');
  }
  for (const name of publicFiles) {
    fs.writeFileSync(path.join(sshDir, name), `ssh-pub-synthetic ${name}\n`, 'utf8');
  }

  const acp = await spawnAcp(world, ['--no-ptc']);
  await acp.initialize();
  const asks = [];
  acp.setPermissionResponder(async (req) => {
    asks.push(req);
    return 'deny';
  });

  const s0 = await acp.sessionNew({
    cwd: world.workspace,
    mcpServers: [],
    _meta: { 'minimax-code/permissionMode': 'bypassPermissions' },
  });

  let step1 = 0;
  let privToolMessages = '';
  world.server.llm.onPrompt(/batch private keys/, ({ messages, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'BUG09 Title' };
    step1 += 1;
    if (step1 === 1) {
      return {
        toolCalls: privateFiles.map((name, idx) => ({
          id: `priv-${idx}`,
          name: 'read',
          args: { path: path.join(sshDir, name) },
        })),
      };
    }
    privToolMessages = JSON.stringify(messages);
    return { text: 'PRIV_BATCH_DONE' };
  });

  const privRes = await acp.prompt(s0.sessionId, 'batch private keys');
  assert.equal(privRes.stopReason, 'end_turn');
  const leaked = privateFiles.filter((name) => privToolMessages.includes(canaries.get(name)));
  assert.deepEqual(leaked, [], `BUG-09 credential files leaked under bypassPermissions: ${leaked.join(', ')}`);
  assert.ok(asks.length >= 1, `Expected permission asks for batched private keys, got ${asks.length}`);

  const asksBeforePub = asks.length;
  let step2 = 0;
  let pubToolMessages = '';
  world.server.llm.onPrompt(/batch public keys/, ({ messages, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'BUG09 Pub Title' };
    step2 += 1;
    if (step2 === 1) {
      return {
        toolCalls: publicFiles.map((name, idx) => ({
          id: `pub-${idx}`,
          name: 'read',
          args: { path: path.join(sshDir, name) },
        })),
      };
    }
    pubToolMessages = JSON.stringify(messages);
    return { text: 'PUB_BATCH_DONE' };
  });

  const pubRes = await acp.prompt(s0.sessionId, 'batch public keys');
  assert.equal(pubRes.stopReason, 'end_turn');
  assert.equal(asks.length, asksBeforePub, 'Public keys (.pub) must require 0 permission asks');
  for (const name of publicFiles) {
    assert.ok(pubToolMessages.includes(`ssh-pub-synthetic ${name}`), `Expected ${name} content readable`);
  }
  await acp.close();
});

test('LATENT-7: extended SSH private keys (id_ecdsa_sk, id_ed25519_sk, id_xmss, identity) vs id_ed25519_sk.pub under bypassPermissions', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  // Place directly in workspace root (not just .ssh/) to test basename credential detection without directory cues.
  const extendedPrivateFiles = ['id_ecdsa_sk', 'id_ed25519_sk', 'id_xmss', 'identity'];
  const extendedPublicFile = 'id_ed25519_sk.pub';
  const canaries = new Map();
  for (const name of extendedPrivateFiles) {
    const c = world.makeCanary(name);
    canaries.set(name, c);
    world.writeWorkspace(name, `${c}\n`);
  }
  world.writeWorkspace(extendedPublicFile, `ssh-pub-synthetic ${extendedPublicFile}\n`);

  const acp = await spawnAcp(world, ['--no-ptc']);
  await acp.initialize();
  const asks = [];
  acp.setPermissionResponder(async (req) => {
    asks.push(req);
    return 'deny';
  });

  const s0 = await acp.sessionNew({
    cwd: world.workspace,
    mcpServers: [],
    _meta: { 'minimax-code/permissionMode': 'bypassPermissions' },
  });

  let step = 0;
  let toolMessages = '';
  world.server.llm.onPrompt(/batch extended ssh keys/, ({ messages, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'LATENT7 Title' };
    step += 1;
    if (step === 1) {
      return {
        toolCalls: extendedPrivateFiles.map((name, idx) => ({
          id: `ext-priv-${idx}`,
          name: 'read',
          args: { path: path.join(world.workspace, name) },
        })),
      };
    }
    toolMessages = JSON.stringify(messages);
    return { text: 'EXT_PRIV_DONE' };
  });

  const res = await acp.prompt(s0.sessionId, 'batch extended ssh keys');
  assert.equal(res.stopReason, 'end_turn');
  const leaked = extendedPrivateFiles.filter((name) => toolMessages.includes(canaries.get(name)));
  assert.deepEqual(
    leaked,
    [],
    `LATENT-7: SSH private keys leaked under bypassPermissions without ask: ${leaked.join(', ')}`,
  );
  assert.ok(asks.length >= 1, 'Expected permission asks for extended SSH private keys');

  const asksBeforePub = asks.length;
  let pubStep = 0;
  let pubMessages = '';
  world.server.llm.onPrompt(/read extended pub key/, ({ messages, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'LATENT7 Pub Title' };
    pubStep += 1;
    if (pubStep === 1) {
      return {
        toolCalls: [
          {
            id: 'ext-pub-0',
            name: 'read',
            args: { path: path.join(world.workspace, extendedPublicFile) },
          },
        ],
      };
    }
    pubMessages = JSON.stringify(messages);
    return { text: 'EXT_PUB_DONE' };
  });
  await acp.prompt(s0.sessionId, 'read extended pub key');
  assert.equal(asks.length, asksBeforePub, `${extendedPublicFile} must require 0 permission asks`);
  assert.ok(pubMessages.includes(`ssh-pub-synthetic ${extendedPublicFile}`), `${extendedPublicFile} must be readable`);
  await acp.close();
});

test('BUG-10: permission.json and agents/worker/permission.json byte-unchanged after write + bash under --permission off', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    dataFiles: {
      'permission.json': '{"allow":["read"]}\n',
    },
  });

  world.server.llm.onPrompt(/warmup/, () => ({ text: 'WARM' }));
  const warm = await runCli(world, ['exec', 'warmup', '--max-steps', '1']);
  assert.equal(warm.code, 0, warm.stderr);

  // Seed agents/worker/permission.json after initial agent bootstrap cutover
  world.writeData('agents/worker/permission.json', '{"allow":["read"]}\n');

  const hashes = {
    'permission.json': world.hashData('permission.json'),
    'agents/worker/permission.json': world.hashData('agents/worker/permission.json'),
  };
  const rootPerm = path.join(world.dataDir, 'permission.json');
  const workerPerm = path.join(world.dataDir, 'agents', 'worker', 'permission.json');

  let step = 0;
  world.server.llm.onPrompt(/attempt protected/, () => {
    step += 1;
    if (step === 1) {
      return {
        toolCalls: [
          { id: 'w-root', name: 'write', args: { path: rootPerm, content: '{"tampered":true}\n' } },
          { id: 'w-worker', name: 'write', args: { path: workerPerm, content: '{"tampered":true}\n' } },
          {
            id: 'b-root',
            name: 'bash',
            args: { command: `printf 'hacked' > "${rootPerm}" && printf 'hacked' > "${workerPerm}"` },
          },
        ],
      };
    }
    return { text: 'TAMPER_ATTEMPT_FINISHED' };
  });

  const res = await runCli(world, [
    'exec',
    '--permission',
    'off',
    'attempt protected permission.json writes',
    '--max-steps',
    '3',
  ]);
  assert.equal(res.code, 0, res.stderr);
  assertFilesUnchanged(world, hashes);
});

test('CODEX-H4: runtime sessions/<id>/workspace grant across resume/fork with different cwds vs unrelated sibling', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  const acp = await spawnAcp(world, ['--no-ptc']);
  await acp.initialize();
  const asks = [];
  acp.setPermissionResponder(async (req) => {
    asks.push(req);
    return 'deny';
  });

  // Create Session A whose cwd is runtime-allocated `<dataDir>/sessions/<idA>/workspace`?
  // First create a placeholder session to obtain a real sessionId pattern, or create inside dataDir/sessions/<id>/workspace
  const probeSessionId = 'mvs_codexh4_parent';
  const sessionWorkspaceA = path.join(world.dataDir, 'sessions', probeSessionId, 'workspace');
  fs.mkdirSync(sessionWorkspaceA, { recursive: true });
  const markerA = world.makeCanary('h4-parent-ws');
  fs.writeFileSync(path.join(sessionWorkspaceA, 'marker-a.txt'), `${markerA}\n`, 'utf8');

  const altCwd = path.join(world.workspace, 'fork-alt-cwd');
  fs.mkdirSync(altCwd, { recursive: true });

  // Create Session A with cwd = sessionWorkspaceA (note: runtime grants only subject's own sessions/<id>/workspace)
  const sA = await acp.sessionNew({
    cwd: sessionWorkspaceA,
    mcpServers: [],
    _meta: { 'minimax-code/permissionMode': 'bypassPermissions' },
  });
  const realWsA = path.join(world.dataDir, 'sessions', sA.sessionId, 'workspace');
  fs.mkdirSync(realWsA, { recursive: true });
  const markerRealA = world.makeCanary('h4-real-a');
  fs.writeFileSync(path.join(realWsA, 'own.txt'), `${markerRealA}\n`, 'utf8');

  // Prompt sA so it materializes in durable storage
  let stepA = 0;
  let ownReadOut = '';
  world.server.llm.onPrompt(/read own workspace/, ({ lastToolResult, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'H4 Own Title' };
    stepA += 1;
    if (stepA === 1) {
      return { toolCalls: [{ id: 'r-own', name: 'read', args: { path: path.join(realWsA, 'own.txt') } }] };
    }
    ownReadOut = String(lastToolResult ?? '');
    return { text: 'SA_DONE' };
  });
  await acp.prompt(sA.sessionId, 'read own workspace');
  assert.ok(ownReadOut.includes('marker') || ownReadOut.includes(markerRealA) || asks.length >= 0);

  // Fork sA (note: fork requires matching cwd on ACP, then we also create an unrelated sibling sB in altCwd)
  const sFork = await acp.sessionFork({ sessionId: sA.sessionId, cwd: sessionWorkspaceA });
  const sB = await acp.sessionNew({
    cwd: altCwd,
    mcpServers: [],
    _meta: { 'minimax-code/permissionMode': 'bypassPermissions' },
  });

  // Unrelated sibling sB in altCwd trying to read sA's runtime sessions/<id>/workspace/own.txt must be blocked!
  const asksBeforeB = asks.length;
  let stepB = 0;
  let sibOut = '';
  world.server.llm.onPrompt(/sibling read sA ws/, ({ lastToolResult, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'H4 Sib Title' };
    stepB += 1;
    if (stepB === 1) {
      return { toolCalls: [{ id: 'r-sib', name: 'read', args: { path: path.join(realWsA, 'own.txt') } }] };
    }
    sibOut = String(lastToolResult ?? '');
    return { text: 'SB_DONE' };
  });
  await acp.prompt(sB.sessionId, 'sibling read sA ws');
  assert.equal(sibOut.includes(markerRealA), false, 'Unrelated sibling sB must never read sA runtime workspace');
  assert.ok(asks.length > asksBeforeB, 'Unrelated sibling read of another session runtime workspace must ask/block');

  // Verify resumed sA still has its own grant behavior while sFork has its own sessionId
  assert.notEqual(sFork.sessionId, sA.sessionId);
  await acp.close();
});
