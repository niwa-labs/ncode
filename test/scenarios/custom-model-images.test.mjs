// A custom model gets image pixels when it can take them, and a working
// images_understand when it cannot, with run_code on and off.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runCli } from './lib/clients.mjs';
import { chatRequests, isBackgroundTitlePrompt, runInBothRoutes } from './lib/oracles.mjs';
import { createWorld } from './lib/world.mjs';

const ATTACHED =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGP4n8LwnxLMMGrAqAGjBgwXAwCOqWIfmQV0zAAAAABJRU5ErkJggg==';
const ON_DISK =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGMQiTpBEmIY1TCqYfhqAAAa1jYQP/5jSAAAAABJRU5ErkJggg==';
const VISION = {
  id: 'vision-model',
  modalities: { input: ['text', 'image'], output: ['text'] },
};
const IMAGE_TOOL_PATH = '/mavis/api/v1/mcp/images_understand';
const ANSWER = 'A RED SQUARE WITH THE WORD NCODE';
/** The hint states facts: what the model cannot see and, if offered, the tool that can. */
const PROHIBITION = /do not|OCR|switch to|ask (?:the user|them)|no tool in this turn/iu;
const imageNotes = (text) => text.match(/^.*current model cannot (?:view|read).*$/gmu) ?? [];

const imageUrls = (request) =>
  request.body.messages
    .flatMap(({ content }) => (Array.isArray(content) ? content : []))
    .filter((part) => part.type === 'image_url')
    .map((part) => part.image_url.url);
const toolNames = (request) => (request.body.tools ?? []).map((tool) => tool.function.name);
const messagesText = (request) =>
  request.body.messages
    .map(({ content }) =>
      typeof content === 'string'
        ? content
        : (content ?? []).map((part) => part.text ?? '').join('\n'),
    )
    .join('\n');
const attachmentPath = (request) => / path="([^"]+)"/u.exec(messagesText(request))?.[1];

/** One model turn per entry; a call goes through run_code when `ptc` is on. */
function scriptTurns(world, ptc, calls) {
  const base = chatRequests(world.server).length;
  world.server.llm.onPrompt(/.*/u, ({ systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Images' };
    const requests = chatRequests(world.server).slice(base);
    const call = calls[requests.length - 1]?.(requests);
    if (!call) return { text: 'IMAGES_DONE' };
    const id = `call-${requests.length}`;
    return {
      toolCalls: [
        ptc
          ? {
              id,
              name: 'run_code',
              args: {
                code: `return await tools.${call.name}(${JSON.stringify(call.args)});`,
              },
            }
          : { id, ...call },
      ],
    };
  });
  return () => chatRequests(world.server).slice(base);
}

async function exec(world, ptc, model, file) {
  const result = await runCli(
    world,
    [
      'exec', ptc ? '--ptc' : '--no-ptc', '--output-format', 'json',
      '--model', `custom_provider:${model}`, ...(file ? ['--file', file] : []), 'Look at the image',
    ],
    { timeoutMs: 40_000 },
  );
  assert.equal(result.code, 0, `exec failed: ${result.stderr}\n${result.stdout}`);
  assert.match(String(JSON.parse(result.stdout).output), /IMAGES_DONE/u);
}

/**
 * The gateway client brings its own fetch, which the preload cannot redirect,
 * so the tool uses its explicit endpoint here. The managed sign-in is covered
 * by local-native-tools.test.ts.
 */
function authorizeImageTool(world) {
  world.env.MATRIX_BASE_URL = world.server.origin;
  world.env.MATRIX_TOKEN = 'SYNTHETIC_IMAGE_TOKEN';
}

function writeImages(world) {
  return {
    attached: world.writeWorkspace('attached.png', Buffer.from(ATTACHED, 'base64')),
    onDisk: world.writeWorkspace('on-disk.png', Buffer.from(ON_DISK, 'base64')),
  };
}

for (const ptc of [false, true]) {
  const mode = ptc ? 'run_code' : 'direct tools';

  test(`a custom vision model gets the pixels of an attachment and of read (${mode})`, async (t) => {
    const world = await createWorld(t, { models: [VISION] });
    authorizeImageTool(world);
    const { attached, onDisk } = writeImages(world);
    const requests = scriptTurns(world, ptc, [
      () => ({ name: 'read', args: { file_path: onDisk } }),
    ]);
    await exec(world, ptc, 'fixture/vision-model', attached);

    const [first, second] = requests();
    const attachedUrl = `data:image/png;base64,${ATTACHED}`;
    assert.deepEqual(imageUrls(first), [attachedUrl]);
    assert.deepEqual(imageUrls(second), [attachedUrl, `data:image/png;base64,${ON_DISK}`]);
    assert.ok(!JSON.stringify(first.body).includes('images_understand'));
    assert.doesNotMatch(messagesText(second), /cannot (?:view|read) this image|cannot view them/u);
  });

  test(`an authorized text-only custom model looks at images through images_understand (${mode})`, async (t) => {
    await runInBothRoutes(
      t,
      `images-understand-${ptc ? 'ptc' : 'direct'}`,
      { models: ['text-model'] },
      async (_route, world) => {
        authorizeImageTool(world);
        world.server.cloud.route('POST', IMAGE_TOOL_PATH, () => ({
          status: 200,
          body: { code: 0, results: [ANSWER] },
        }));
        const { attached, onDisk } = writeImages(world);
        const outside = path.join(world.root, 'outside.png');
        fs.writeFileSync(outside, Buffer.from(ON_DISK, 'base64'));
        const understand = (file_path) => ({
          name: 'images_understand',
          args: { image_info: [{ file_path, prompt: 'Read the text' }] },
        });
        const requests = scriptTurns(world, ptc, [
          ([first]) => understand(attachmentPath(first)),
          () => ({ name: 'read', args: { file_path: onDisk } }),
          () => understand(outside),
        ]);
        await exec(world, ptc, 'fixture/text-model', attached);

        const [first, second, third, fourth] = requests();
        assert.equal(toolNames(first).includes('images_understand'), !ptc);
        const hint = ptc ? /tools\.images_understand\(/u : /images_understand can read it/u;
        assert.match(messagesText(first), /current model cannot read this image inline/u);
        assert.match(messagesText(first), hint);
        assert.doesNotMatch(imageNotes(messagesText(first)).join('\n'), PROHIBITION);
        assert.ok(!attachmentPath(first).startsWith(world.workspace));

        const calls = world.server.requests.filter(({ pathname }) => pathname === IMAGE_TOOL_PATH);
        assert.equal(calls.length, 1, 'A path outside the fence must not be uploaded');
        assert.equal(calls[0].headers.authorization, 'Bearer SYNTHETIC_IMAGE_TOKEN');
        assert.deepEqual(calls[0].body.image_info, [
          { data: ATTACHED, mime_type: 'image/png', prompt: 'Read the text' },
        ]);
        assert.ok(messagesText(second).includes(ANSWER));

        const readNote = messagesText(third).slice(messagesText(second).length);
        assert.match(readNote, /current model cannot view (?:this image|them)/u);
        assert.match(readNote, hint);
        assert.match(messagesText(fourth), /outside the workspace/u);
        for (const request of requests()) assert.deepEqual(imageUrls(request), []);
      },
    );
  });

  test(`a deny rule for reading a file also stops images_understand (${mode})`, async (t) => {
    const world = await createWorld(t, { models: ['text-model'] });
    authorizeImageTool(world);
    const { onDisk } = writeImages(world);
    world.writeData('permission.json', JSON.stringify({ deny: [`read(${onDisk})`] }), {
      mode: 0o600,
    });
    const requests = scriptTurns(world, ptc, [
      () => ({ name: 'images_understand', args: { image_info: [{ file_path: onDisk }] } }),
    ]);
    await exec(world, ptc, 'fixture/text-model');
    assert.match(messagesText(requests()[1]), /Permission denied for images_understand/u);
    assert.ok(!world.server.requests.some(({ pathname }) => pathname === IMAGE_TOOL_PATH));
  });

  test(`a MiniMax sign-in offers images_understand after the opt-in (${mode})`, async (t) => {
    const world = await createWorld(t, {
      models: ['text-model'],
      config: { minimaxServices: { enabled: true } },
    });
    world.seedAuth();
    world.server.cloud.setUserInfo({ realUserID: 'uid-images' });
    world.server.cloud.setFullState({
      runtime_enabled: false, installations: [], effective_plugins: [],
    });
    const { attached } = writeImages(world);
    const requests = scriptTurns(world, ptc, []);
    await exec(world, ptc, 'fixture/text-model', attached);
    const [first] = requests();
    assert.match(JSON.stringify(first.body.tools), /images_understand/u);
    assert.match(messagesText(first), ptc ? /tools\.images_understand\(/u : /images_understand can read it/u);
  });

  test(`a signed-out text-only custom model only gets the bare fact and the path (${mode})`, async (t) => {
    const world = await createWorld(t, { models: ['text-model'] });
    const { attached, onDisk } = writeImages(world);
    const requests = scriptTurns(world, ptc, [
      () => ({ name: 'read', args: { file_path: onDisk } }),
    ]);
    await exec(world, ptc, 'fixture/text-model', attached);

    const [first, second] = requests();
    assert.ok(!JSON.stringify(second.body).includes('images_understand'));
    assert.equal(fs.existsSync(attachmentPath(first)), true);
    const notes = imageNotes(messagesText(second));
    assert.equal(notes.length, 2, notes.join('\n'));
    assert.match(notes[0], /cannot read this image inline\.(?:<|$)/u);
    assert.match(notes[1], /cannot view (?:this image|them)\.\]/u);
    assert.doesNotMatch(notes.join('\n'), PROHIBITION);
  });
}

test('a model added by ID gets images because its server lists them', async (t) => {
  const world = await createWorld(t, { models: ['text-model'] });
  world.server.cloud.route('GET', '/v1/models', () => ({
    status: 200,
    body: {
      data: [{ id: 'listed-model', architecture: { input_modalities: ['text', 'image'] } }],
    },
  }));
  const added = await runCli(world, [
    'provider', 'add', '--name', 'Listed', '--base-url', world.server.llmBaseUrl,
    '--api-format', 'openai-completions', '--model', 'listed-model',
  ]);
  assert.equal(added.code, 0, added.stderr);
  const { attached } = writeImages(world);
  const requests = scriptTurns(world, false, []);
  await exec(world, false, 'listed/listed-model', attached);
  assert.deepEqual(imageUrls(requests()[0]), [`data:image/png;base64,${ATTACHED}`]);
});
