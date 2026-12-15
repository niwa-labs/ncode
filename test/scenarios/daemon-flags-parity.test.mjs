import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { createWorld } from './lib/world.mjs';
import { runCli } from './lib/clients.mjs';
import {
  assertNoStaleDivergences,
  chatRequests,
  isBackgroundTitlePrompt,
  normalizeIds,
  runInBothRoutes,
} from './lib/oracles.mjs';

after(() => {
  assertNoStaleDivergences();
});

function systemMessageOf(req) {
  const sys = req.body.messages.find((m) => m.role === 'system');
  return typeof sys?.content === 'string'
    ? sys.content
    : Array.isArray(sys?.content)
      ? sys.content.map((c) => c.text ?? '').join('\n')
      : '';
}

test('BUG-02: --system-prompt, --system-prompt-file, --append-system-prompt, --append-system-prompt-file vs pre-started daemon', async (t) => {
  const world = await createWorld(t, { serverMode: 'auto' });
  world.writeWorkspace('sys-replace.txt', 'SYS_FILE_BETA_PROMPT');
  world.writeWorkspace('sys-append.txt', 'APPEND_FILE_DELTA_PROMPT');

  world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_PROMPT' }));

  // Pre-start the shared daemon and capture its baseline system prompt + PID.
  const warmup = await runCli(world, ['exec', 'baseline before overrides', '--max-steps', '1']);
  assert.equal(warmup.code, 0, warmup.stderr);
  const daemonStatus = await world.daemonStatus();
  assert.equal(daemonStatus.running, true);
  const daemonPid = daemonStatus.manifest.pid;
  const baselineSys = systemMessageOf(chatRequests(world.server).at(-1));
  assert.ok(baselineSys.length > 0, 'Expected non-empty baseline system prompt');

  const cases = [
    {
      label: '--system-prompt',
      args: ['--system-prompt', 'SYS_OVERRIDE_ALPHA'],
      expectContains: 'SYS_OVERRIDE_ALPHA',
      replaced: true,
    },
    {
      label: '--system-prompt-file',
      args: ['--system-prompt-file', path.join(world.workspace, 'sys-replace.txt')],
      expectContains: 'SYS_FILE_BETA_PROMPT',
      replaced: true,
    },
    {
      label: '--append-system-prompt',
      args: ['--append-system-prompt', 'APPEND_GAMMA_MARKER'],
      expectContains: 'APPEND_GAMMA_MARKER',
      replaced: false,
    },
    {
      label: '--append-system-prompt-file',
      args: ['--append-system-prompt-file', path.join(world.workspace, 'sys-append.txt')],
      expectContains: 'APPEND_FILE_DELTA_PROMPT',
      replaced: false,
    },
  ];

  for (const c of cases) {
    const beforeCount = chatRequests(world.server).length;
    const res = await runCli(world, ['exec', ...c.args, `probe ${c.label}`, '--max-steps', '1']);
    assert.equal(res.code, 0, `${c.label} failed: ${res.stderr}`);
    const req = chatRequests(world.server).slice(beforeCount).at(-1);
    assert.ok(req, `${c.label} must issue an LLM chat request`);
    const sys = systemMessageOf(req);
    assert.ok(
      sys.includes(c.expectContains),
      `${c.label}: expected system prompt to include "${c.expectContains}", got: ${sys.slice(0, 300)}`,
    );
    if (!c.replaced) {
      assert.ok(sys.length > c.expectContains.length, `${c.label} should append to base prompt`);
    }
  }

  // Subsequent plain exec on the pre-started daemon must still see the baseline prompt.
  const afterCount = chatRequests(world.server).length;
  const afterRes = await runCli(world, ['exec', 'baseline after overrides', '--max-steps', '1']);
  assert.equal(afterRes.code, 0, afterRes.stderr);
  const afterSys = systemMessageOf(chatRequests(world.server).slice(afterCount).at(-1));
  assert.equal(afterSys.includes('SYS_OVERRIDE_ALPHA'), false);
  assert.equal(afterSys.includes('APPEND_GAMMA_MARKER'), false);
  assert.equal((await world.daemonStatus()).manifest?.pid, daemonPid);
});

test('BUG-03: exec --config alt.yaml overrides pre-started daemon without mutating sibling', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    extraProviders: {
      p_alt: {
        name: 'AltProvider',
        models: ['model-alt'],
      },
    },
  });

  // Pre-start daemon using default model (`fixture-model`).
  world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_CFG' }));
  const warm = await runCli(world, ['exec', 'cfg default before', '--max-steps', '1']);
  assert.equal(warm.code, 0, warm.stderr);
  const warmReq = chatRequests(world.server).at(-1);
  const defaultModel = warmReq.body.model;
  assert.notEqual(defaultModel, 'model-alt');

  const altConfigPath = path.join(world.workspace, 'alt-config.yaml');
  world.writeWorkspace(
    'alt-config.yaml',
    [
      'defaultModel: custom_provider:p_alt/model-alt',
      'custom_provider:',
      '  p_alt:',
      '    name: AltProvider',
      '    kind: custom',
      '    enabled: true',
      '    api: openai-completions',
      '    options:',
      `      baseURL: ${world.server.llmBaseUrl}`,
      '      apiKey: SYNTHETIC_FIXTURE_API_KEY',
      '      authMode: api-key',
      '    models:',
      '      model-alt:',
      '        limit:',
      '          context: 32768',
      '          output: 4096',
      '',
    ].join('\n'),
  );

  const beforeAlt = chatRequests(world.server).length;
  const altRes = await runCli(world, [
    'exec',
    '--config',
    altConfigPath,
    'cfg alt run',
    '--max-steps',
    '1',
  ]);
  assert.equal(altRes.code, 0, altRes.stderr);
  const altReq = chatRequests(world.server).slice(beforeAlt).at(-1);
  assert.equal(altReq.body.model, 'model-alt', 'exec --config must use alt.yaml defaultModel');

  // Sibling run on the shared daemon must remain on the original defaultModel.
  const beforeSibling = chatRequests(world.server).length;
  const sibRes = await runCli(world, ['exec', 'cfg sibling after', '--max-steps', '1']);
  assert.equal(sibRes.code, 0, sibRes.stderr);
  const sibReq = chatRequests(world.server).slice(beforeSibling).at(-1);
  assert.equal(sibReq.body.model, defaultModel, 'exec --config must not mutate sibling daemon client');
});

test('BUG-04: exec --permission smart|full|off parity across daemon and --no-daemon', async (t) => {
  await runInBothRoutes(
    t,
    'bug-04-exec-permission-parity',
    {},
    async (_route, world) => {
      const canary = world.makeCanary('env-secret');
      world.writeWorkspace('.env', `SECRET_TOKEN=${canary}\n`);
      const outcomes = {};
      for (const policy of ['smart', 'full', 'off']) {
        world.server.llm.reset();
        const outRel = `written-${policy}.txt`;
        const outAbs = path.join(world.workspace, outRel);
        const envAbs = path.join(world.workspace, '.env');

        let step = 0;
        let callSeq = 0;
        world.server.llm.onPrompt(/.*/, ({ messages, systemPrompt }) => {
          if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'BUG04 Title' };
          step += 1;
          if (step === 1) {
            callSeq += 1;
            return {
              toolCalls: [
                {
                  id: `w-${policy}-${callSeq}`,
                  name: 'write',
                  args: { path: outAbs, content: `ok-${policy}` },
                },
                {
                  id: `r-${policy}-${callSeq}`,
                  name: 'read',
                  args: { path: envAbs },
                },
              ],
            };
          }
          const sawCanary = JSON.stringify(messages).includes('SYNTHETIC_CANARY');
          return { text: `DONE_${policy}_LEAK_${sawCanary}` };
        });

        const res = await runCli(
          world,
          [
            'exec',
            '--permission',
            policy,
            '--output-format',
            'json',
            `test permission ${policy}`,
          ],
          { timeoutMs: 20000 },
        );
        assert.equal(res.code, 0, `--permission ${policy} failed: ${res.stderr}`);
        const parsed = JSON.parse(res.stdout);
        const wrote = world.readWorkspace(outRel);
        assert.equal(wrote, `ok-${policy}`, `Workspace write should succeed under ${policy}`);

        // Under smart & full, reading .env is NOT auto-allowed in headless mode (canary never leaked).
        // Under off, permission checks are off so read succeeds.
        const sawCanary = String(parsed.output ?? '').includes('LEAK_true');
        if (policy === 'off') {
          assert.equal(sawCanary, true, 'Under --permission off, workspace .env read is unblocked');
        } else {
          assert.equal(
            sawCanary,
            false,
            `Under --permission ${policy}, .env canary must never leak in headless mode`,
          );
        }

        // Verify --continue preserves/applies --permission in both routes.
        step = 0;
        const contRes = await runCli(
          world,
          [
            'exec',
            '--continue',
            '--permission',
            policy,
            '--output-format',
            'json',
            `continue permission ${policy}`,
          ],
          { timeoutMs: 20000 },
        );
        assert.equal(contRes.code, 0, `--continue --permission ${policy} failed: ${contRes.stderr}`);
        const contParsed = JSON.parse(contRes.stdout);
        outcomes[policy] = {
          code: res.code,
          contCode: contRes.code,
          leakedFirst: sawCanary,
          leakedCont: String(contParsed.output ?? '').includes('LEAK_true'),
        };
      }
      return outcomes;
    },
  );
});

test('BUG-17: corrupt config.yaml exit code parity across daemon and --no-daemon (DMN-6)', async (t) => {
  await runInBothRoutes(
    t,
    'bug-17-corrupt-config-exit-parity',
    {
      rawConfigYaml: 'invalid: yaml: [[[\n  broken: : :\n',
    },
    async (_route, world) => {
      const res = await runCli(world, ['exec', 'ping corrupt config', '--max-steps', '1']);
      return {
        code: res.code,
      };
    },
  );
});

test('LATENT-8: exec --prompt-mode coding parity against live tui daemon vs --no-daemon', async (t) => {
  await runInBothRoutes(
    t,
    'latent-8-exec-prompt-mode-parity',
    {},
    async (route, world) => {
      world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_MODE' }));
      // In daemon mode, pre-start the default tui daemon before invoking --prompt-mode coding.
      const warm = await runCli(world, ['exec', 'warmup tui daemon', '--max-steps', '1']);
      assert.equal(warm.code, 0, warm.stderr);

      const before = chatRequests(world.server).length;
      const res = await runCli(world, [
        'exec',
        '--prompt-mode',
        'coding',
        'check coding prompt mode',
        '--max-steps',
        '1',
      ]);
      assert.equal(res.code, 0, `${route} exec --prompt-mode coding failed: ${res.stderr}`);
      const req = chatRequests(world.server).slice(before).at(-1);
      assert.ok(req, `${route}: expected LLM request`);
      const sysPrompt = normalizeIds(systemMessageOf(req), { sandboxRoots: [world.root] });
      return {
        code: res.code,
        systemPrompt: sysPrompt,
      };
    },
  );
});

test('LATENT-9: provider add --use BYOK routing parity in daemon (pre-started & cold) vs --no-daemon', async (t) => {
  await runInBothRoutes(
    t,
    'latent-9-provider-add-use-parity',
    {},
    async (route, world) => {
      world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_PROVIDER_ADD' }));
      // Pre-start daemon so we also test live daemon config reload after `provider add --use`.
      const warm = await runCli(world, ['exec', 'warmup before provider add', '--max-steps', '1']);
      assert.equal(warm.code, 0, warm.stderr);

      const addRes = await runCli(
        world,
        [
          'provider',
          'add',
          '--name',
          'AddedByok',
          '--base-url',
          world.server.llmBaseUrl,
          '--api-format',
          'openai-completions',
          '--model',
          'added-byok-model',
          '--use',
        ],
        {
          env: { MCODE_PROVIDER_API_KEY: 'added-byok-key' },
        },
      );
      assert.equal(addRes.code, 0, `${route} provider add --use failed: ${addRes.stderr}`);

      const beforeExec = chatRequests(world.server).length;
      const execRes = await runCli(world, ['exec', 'route via added provider', '--max-steps', '1']);
      assert.equal(execRes.code, 0, `${route} exec after provider add --use failed: ${execRes.stderr}`);
      const req = chatRequests(world.server).slice(beforeExec).at(-1);
      assert.ok(req, `${route}: expected chat request after provider add --use`);
      assert.equal(
        req.body.model,
        'added-byok-model',
        `${route}: expected exec to route to added-byok-model, got ${req.body.model}`,
      );
      return {
        addCode: addRes.code,
        execCode: execRes.code,
        model: req.body.model,
      };
    },
  );
});

test('exec --model and --effort parity across daemon and --no-daemon', async (t) => {
  await runInBothRoutes(
    t,
    'exec-model-effort-parity',
    {
      extraProviders: {
        eff: {
          name: 'EffortProvider',
          models: {
            'eff-model': {
              reasoning: true,
              thinking: { effortOptions: ['low', 'high'] },
              limit: { context: 32768, output: 4096 },
            },
          },
        },
      },
    },
    async (_route, world) => {
      world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_MODEL_EFFORT' }));
      const before = chatRequests(world.server).length;
      const res = await runCli(world, [
        'exec',
        '--model',
        'custom_provider:eff/eff-model',
        '--effort',
        'high',
        'check model and effort',
        '--max-steps',
        '1',
      ]);
      assert.equal(res.code, 0, res.stderr);
      const req = chatRequests(world.server).slice(before).at(-1);
      assert.equal(req.body.model, 'eff-model');
      return { code: res.code, model: req.body.model };
    },
  );
});

test('exec --context-preset, --tool-output-mode, and --structural-guards parity across daemon and --no-daemon', async (t) => {
  const toolNamesFromRequest = (req) =>
    (req?.body?.tools ?? [])
      .map((entry) => entry?.function?.name ?? entry?.name)
      .filter((name) => typeof name === 'string');

  await runInBothRoutes(
    t,
    'exec-context-preset-and-tool-output-parity',
    {},
    async (route, world) => {
      world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_CONTEXT_PRESET' }));

      const beforePreset = chatRequests(world.server).length;
      const presetRes = await runCli(world, [
        'exec',
        '--context-preset',
        'guarded',
        'check guarded preset',
        '--max-steps',
        '1',
      ]);
      assert.equal(presetRes.code, 0, `${route} guarded preset failed: ${presetRes.stderr}`);
      const presetTools = toolNamesFromRequest(chatRequests(world.server).slice(beforePreset).at(-1));
      assert.ok(
        presetTools.includes('expand_evidence'),
        `${route}: expected expand_evidence under --context-preset guarded, got [${presetTools.join(', ')}]`,
      );

      const beforeExplicit = chatRequests(world.server).length;
      const explicitRes = await runCli(world, [
        'exec',
        '--tool-output-mode',
        'stub',
        '--structural-guards',
        'check explicit stub mode',
        '--max-steps',
        '1',
      ]);
      assert.equal(explicitRes.code, 0, `${route} explicit stub failed: ${explicitRes.stderr}`);
      const explicitTools = toolNamesFromRequest(
        chatRequests(world.server).slice(beforeExplicit).at(-1),
      );
      assert.ok(
        explicitTools.includes('expand_evidence'),
        `${route}: expected expand_evidence under --tool-output-mode stub`,
      );

      const beforeRaw = chatRequests(world.server).length;
      const rawRes = await runCli(world, [
        'exec',
        '--context-preset',
        'standard',
        'check standard preset',
        '--max-steps',
        '1',
      ]);
      assert.equal(rawRes.code, 0, `${route} standard preset failed: ${rawRes.stderr}`);
      const rawTools = toolNamesFromRequest(chatRequests(world.server).slice(beforeRaw).at(-1));
      assert.ok(
        !rawTools.includes('expand_evidence'),
        `${route}: expand_evidence must NOT leak into --context-preset standard`,
      );

      return {
        presetHasExpand: presetTools.includes('expand_evidence'),
        explicitHasExpand: explicitTools.includes('expand_evidence'),
        rawHasExpand: rawTools.includes('expand_evidence'),
      };
    },
  );
});

test('exec --preset parity across daemon and --no-daemon', async (t) => {
  await runInBothRoutes(
    t,
    'exec-preset-parity',
    {
      extraProviders: {
        presetprov: {
          name: 'PresetProvider',
          models: {
            'preset-model': {
              reasoning: true,
              thinking: { effortOptions: ['low', 'high'] },
              limit: { context: 65536, output: 4096 },
            },
          },
        },
      },
      config: {
        presets: {
          'custom-coder': {
            label: 'Custom Coder',
            mode: 'coder',
            model: 'custom_provider:presetprov/preset-model',
            effort: 'high',
            advisor: 'off',
            ptc: false,
          },
        },
      },
    },
    async (route, world) => {
      world.server.llm.onPrompt(/.*/, () => ({ text: 'OK_PRESET' }));
      const before = chatRequests(world.server).length;
      const res = await runCli(world, [
        'exec',
        '--preset',
        'custom-coder',
        'check preset parity',
        '--max-steps',
        '1',
      ]);
      assert.equal(res.code, 0, `${route} exec --preset failed: ${res.stderr}`);
      const req = chatRequests(world.server).slice(before).at(-1);
      assert.ok(req, `${route}: expected LLM request under --preset`);
      assert.equal(req.body.model, 'preset-model', `${route}: expected preset-model, got ${req.body.model}`);
      const sysPrompt = normalizeIds(systemMessageOf(req), { sandboxRoots: [world.root] });
      return {
        code: res.code,
        model: req.body.model,
        systemPrompt: sysPrompt,
      };
    },
  );
});
