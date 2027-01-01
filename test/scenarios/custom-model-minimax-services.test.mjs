// A custom model keeps the session away from MiniMax servers until the user
// opts in; a MiniMax model works as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { runCli } from './lib/clients.mjs';
import { isBackgroundTitlePrompt, llmRequests, runInBothRoutes } from './lib/oracles.mjs';
import { createWorld } from './lib/world.mjs';

const CUSTOM = 'custom_provider:fixture/text-model';
const MINIMAX = 'minimax/MiniMax-M3';
const PROMPT = 'CANARY_PROMPT run the command';
const COMMAND = 'node -e 0 CANARY_COMMAND';
const PERMISSION_CHECK = '/mavis/api/v1/permission/check';
const MODEL_PATH = '/mavis/api/v1/llm/';
const HOSTS = [
  'account.minimax.cn', 'code.minimax.cn', 'agent.minimaxi.com', 'agent.minimax.cn',
];
/** Tools and skills that only work through a MiniMax server. */
const SERVICE_NAMES =
  /web_search|images_understand|videos_understand|website_deploy|deploy-website|edit-deployed-website|mcode-tools/gu;

const signedIn = (extra = {}) => ({
  models: ['text-model'],
  // Every path of every MiniMax host reaches the recording server.
  routes: HOSTS.map((host) => ({ host, pathPrefix: '/' })),
  ...extra,
  config: { beta: { mcodeTools: true }, ...extra.config },
});

function signIn(world) {
  world.seedAuth();
  world.server.cloud.setUserInfo({ realUserID: 'uid-services' });
  world.server.cloud.setFullState({
    runtime_enabled: false, installations: [], effective_plugins: [],
  });
  world.server.cloud.route('POST', PERMISSION_CHECK, () => ({
    status: 200, body: { base_resp: { status_code: 0 }, verdict: 'allow' },
  }));
}

const isCustom = (request) => request.pathname.endsWith('/chat/completions');
const systemText = ({ body }) =>
  JSON.stringify([
    body.system ?? '',
    body.messages.filter(({ role }) => role === 'system' || role === 'developer'),
  ]);
/** Service names in the parts a turn builds anew: its tools and its system prompt. */
const offered = (request) =>
  [...new Set(`${JSON.stringify(request.body.tools)}${systemText(request)}`.match(SERVICE_NAMES))]
    .sort();
/** A request without the messages of earlier turns, which keep the reminder of their own model. */
function currentTurn({ body }) {
  const start = body.messages.findLastIndex(
    (message) => message.role === 'user' && /_PROMPT/u.test(JSON.stringify(message)),
  );
  const messages = body.messages.filter(({ role }, index) => role === 'system' || index >= start);
  return JSON.stringify({ ...body, messages });
}
/** Requests that brought text of the session to a MiniMax host, apart from its own model's. */
const leaks = (requests) =>
  requests
    .filter(({ fakeOrigin, pathname }) => fakeOrigin && !pathname.startsWith(MODEL_PATH))
    .filter(({ rawBody, url }) => /CANARY/u.test(`${url}${rawBody}`))
    .map(({ pathname }) => pathname);

const scripts = new WeakMap();

/** Runs one turn that calls `call` once and returns the requests it caused. */
async function turn(world, { model, ptc, args = [], permission = 'smart', call, childCall, before }) {
  const start = world.server.requests.length;
  const since = () => world.server.requests.slice(start);
  const { name, args: toolArgs } = call ?? { name: 'bash', args: { command: COMMAND } };
  let calls = 0;
  // The first rule of a world wins, so it reads the script of the current turn.
  if (!scripts.has(world)) {
    world.server.llm.onPrompt(/.*/u, (request) => scripts.get(world)(request));
  }
  scripts.set(world, async ({ systemPrompt, lastUserText, toolResults }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Services' };
    if (childCall && lastUserText.includes('CHILD_PROMPT')) {
      return toolResults.length > 0
        ? { text: 'CHILD_DONE' }
        : { toolCalls: [{ id: `child-${start}`, ...childCall }] };
    }
    calls += 1;
    if (calls > 1) {
      await before?.(since);
      return { text: 'SERVICES_DONE' };
    }
    return {
      toolCalls: [
        ptc
          ? {
              id: `call-${start}`,
              name: 'run_code',
              args: { code: `return await tools.${name}(${JSON.stringify(toolArgs)});` },
            }
          : { id: `call-${start}`, name, args: toolArgs },
      ],
    };
  });
  const result = await runCli(
    world,
    [
      'exec', ...args, ptc ? '--ptc' : '--no-ptc', '--permission', permission,
      '--output-format', 'json', '--model', model, PROMPT,
    ],
    { timeoutMs: 60_000 },
  );
  assert.equal(result.code, 0, `exec failed: ${result.stderr}\n${result.stdout}`);
  assert.match(String(JSON.parse(result.stdout).output), /SERVICES_DONE/u);
  assert.doesNotMatch(result.stdout, /permission\/check|classifier/iu);
  return { requests: since(), models: llmRequests({ requests: since() }) };
}

function assertWithheld({ requests, models }) {
  assert.ok(models.length >= 2 && models.every(isCustom));
  assert.match(models[0].rawBody, /CANARY_PROMPT/u);
  for (const request of models) {
    assert.deepEqual(currentTurn(request).match(SERVICE_NAMES), null);
  }
  assert.deepEqual(leaks(requests), []);
  assert.ok(!requests.some(({ pathname }) => pathname.startsWith(MODEL_PATH)));
}

function assertOffered({ requests, models }) {
    // A MiniMax model takes images itself, so it never gets images_understand.
  const tools = isCustom(models[0]) ? ['images_understand'] : [];
  for (const name of [...tools, 'web_search']) {
    assert.ok(offered(models[0]).includes(name), `${name} is missing`);
  }
  // tool_search and this Skill reveal website_deploy, so the first request names only the Skill.
  assert.match(models[0].rawBody, /- deploy-website:/u);
  assert.match(models[0].rawBody, /- mcode-tools-master:/u);
  assert.ok(leaks(requests).includes(PERMISSION_CHECK), 'The permission check was not used');
}

for (const ptc of [false, true]) {
  const mode = ptc ? 'run_code' : 'direct tools';

  test(`a custom model keeps the session away from MiniMax by default (${mode})`, async (t) => {
    await runInBothRoutes(t, `services-default-${ptc}`, signedIn(), async (_route, world) => {
      signIn(world);
      const result = await turn(world, { model: CUSTOM, ptc });
      assertWithheld(result);
      assert.match(
        result.models[1].rawBody,
        /PERMISSION_CONFIRMATION_UNAVAILABLE|Permission denied by user/u,
      );
    });
  });

  test(`the config key opts a custom model in (${mode})`, async (t) => {
    const config = { minimaxServices: { enabled: true } };
    await runInBothRoutes(t, `services-config-${ptc}`, signedIn({ config }), async (_route, world) => {
      signIn(world);
      assertOffered(await turn(world, { model: CUSTOM, ptc }));
    });
  });

  test(`the environment variable opts a custom model in and out (${mode})`, async (t) => {
    const optedIn = await createWorld(t, signedIn({ env: { NCODE_MINIMAX_SERVICES: '1' } }));
    signIn(optedIn);
    assertOffered(await turn(optedIn, { model: CUSTOM, ptc }));

    const optedOut = await createWorld(t, signedIn({
      env: { NCODE_MINIMAX_SERVICES: '0' },
      config: { minimaxServices: { enabled: true } },
    }));
    signIn(optedOut);
    assertWithheld(await turn(optedOut, { model: CUSTOM, ptc }));
  });

  test(`the launch flag opts one launch in and out (${mode})`, async (t) => {
    await runInBothRoutes(t, `services-flag-${ptc}`, signedIn(), async (_route, world) => {
      signIn(world);
      assertOffered(await turn(world, { model: CUSTOM, ptc, args: ['--minimax-services'] }));
      // The next launch names website_deploy once, as a tool that is gone.
      const next = await turn(world, { model: CUSTOM, ptc, args: ['--continue'] });
      for (const request of next.models) assert.deepEqual(offered(request), []);
      assert.deepEqual(leaks(next.requests), []);
    });
    const config = { minimaxServices: { enabled: true } };
    await runInBothRoutes(t, `services-no-flag-${ptc}`, signedIn({ config }), async (_route, world) => {
      signIn(world);
      assertWithheld(await turn(world, { model: CUSTOM, ptc, args: ['--no-minimax-services'] }));
    });
  });

  test(`a tool group that is off is absent from the turn (${mode})`, async (t) => {
    const groups = [
      ['webSearch', 'web_search', 'images_understand'],
      ['media', 'images_understand', 'web_search'],
      ['cloudTools', 'mcode-tools', 'web_search'],
    ];
    await Promise.all(groups.map(async ([group, gone, kept]) => {
      const world = await createWorld(t, signedIn({
        config: { minimaxServices: { enabled: true }, toolGroups: { [group]: false } },
      }));
      signIn(world);
      const { models } = await turn(world, { model: CUSTOM, ptc });
      assert.ok(!offered(models[0]).includes(gone), `${gone} is still offered`);
      assert.ok(offered(models[0]).includes(kept), `${kept} is missing`);
    }));
  });

  test(`a session follows its current model both ways (${mode})`, async (t) => {
    await runInBothRoutes(t, `services-switch-${ptc}`, signedIn(), async (_route, world) => {
      signIn(world);
      assertOffered(await turn(world, { model: MINIMAX, ptc }));
      assertWithheld(await turn(world, { model: CUSTOM, ptc, args: ['--continue'] }));
      const back = await turn(world, { model: MINIMAX, ptc, args: ['--continue'] });
      assertOffered(back);
      assert.equal(
        back.models[0].rawBody.match(/CANARY_PROMPT/gu).length, 3,
        'The turns must share one session',
      );
    });
  });
}

test('a sub-agent follows its own model, not its parent', async (t) => {
  for (const [parent, child] of [[MINIMAX, CUSTOM], [CUSTOM, MINIMAX]]) {
    const world = await createWorld(t, signedIn());
    signIn(world);
    const { models } = await turn(world, {
      model: parent,
      ptc: false,
      permission: 'full',
      // The parent ends only after its background child reached the other model.
      before: async (since) => {
        for (let wait = 0; wait < 200; wait += 1) {
          if (new Set(llmRequests({ requests: since() }).map(isCustom)).size === 2) return;
          await delay(100);
        }
      },
      call: {
        name: 'task',
        args: {
          description: 'Child', prompt: 'CHILD_PROMPT', agent_name: 'worker', model: child,
          ...(child === MINIMAX ? { effort: 'on' } : {}),
        },
      },
    });
    const custom = models.filter(isCustom);
    const managed = models.filter((request) => !isCustom(request));
    assert.ok(custom.length > 0 && managed.length > 0, 'Both models must run');
    for (const request of custom) assert.deepEqual(offered(request), []);
    for (const request of managed) assert.ok(offered(request).includes('web_search'));
  }
});

test('a check for a sub-agent on a custom model does not use the access of its parent', async (t) => {
  const world = await createWorld(t, signedIn());
  signIn(world);
  const childAnswered = (requests) =>
    llmRequests({ requests }).filter(isCustom).length >= 2;
  const { requests } = await turn(world, {
    model: MINIMAX,
    ptc: false,
    before: async (since) => {
      for (let wait = 0; wait < 200 && !childAnswered(since()); wait += 1) await delay(100);
    },
    call: {
      name: 'task',
      args: {
        description: 'Child', prompt: 'CHILD_PROMPT', agent_name: 'worker', model: CUSTOM,
      },
    },
    childCall: { name: 'bash', args: { command: 'node -e 0 CHILD_COMMAND' } },
  });
  assert.ok(childAnswered(requests), 'The child must run its command');
  const checks = requests.filter(({ pathname }) => pathname === PERMISSION_CHECK);
  assert.ok(!checks.some(({ rawBody }) => /CHILD_COMMAND/u.test(rawBody)));
});

test('bash processes get the mcode-tools launcher only with access to the account', async (t) => {
  const command = 'echo "vars=$(env | grep -c MCODE_TOOLS) path=$(echo "$PATH" | grep -c internal-bin)"';
  await runInBothRoutes(t, 'services-bash', signedIn(), async (route, world) => {
    signIn(world);
    const run = async (model) =>
      (await turn(world, {
        model, ptc: false, permission: 'full', call: { name: 'bash', args: { command } },
      })).models[1].rawBody;
    assert.match(await run(CUSTOM), /vars=0 path=0/u);
    // A daemon session runs with the PATH of its client, which has no launcher.
    assert.match(await run(MINIMAX), route === 'daemon' ? /vars=[1-9]/u : /vars=[1-9]\d* path=1/u);
  });
});
