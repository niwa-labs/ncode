import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import { createWorld } from './lib/world.mjs';
import { runCli } from './lib/clients.mjs';
import { assertNoStaleDivergences, isBackgroundTitlePrompt, llmRequests } from './lib/oracles.mjs';
import { assertCacheHit, assertCacheIsolated, assertPrefixMatch } from './lib/kv-cache-oracle.mjs';

after(() => {
  assertNoStaleDivergences();
});

const LARGE_FILLER_LINE = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima ';
const LARGE_PAYLOAD = Array.from({ length: 420 }, (_, i) => `${i}: ${LARGE_FILLER_LINE}`).join('\n');

function isCompactionPromptText(text) {
  return (
    /Summarize only the first \d+ conversation messages/i.test(text) ||
    /messages above are a conversation to summarize/i.test(text) ||
    /You are a context summarization assistant/i.test(text) ||
    /Turn Prefix Summary/i.test(text) ||
    /create a concise, structured summary/i.test(text) ||
    /summarize the conversation/i.test(text) ||
    /\[compaction\]/i.test(text) ||
    /compact the conversation/i.test(text)
  );
}

function getLastMessageText(req) {
  const messages = Array.isArray(req?.body?.messages) ? req.body.messages : [];
  const last = messages.at(-1);
  if (!last) return '';
  if (typeof last.content === 'string') return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('\n');
  }
  return '';
}

function isAdvisorWireRequest(req, advisorModelId = 'advisor-model') {
  return req?.body?.model === advisorModelId;
}

function getSystemPromptText(req) {
  if (typeof req?.body?.system === 'string') return req.body.system;
  if (Array.isArray(req?.body?.system)) {
    return req.body.system.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n');
  }
  const sys = Array.isArray(req?.body?.messages)
    ? req.body.messages.find((m) => m.role === 'system')
    : undefined;
  if (!sys) return '';
  if (typeof sys.content === 'string') return sys.content;
  if (Array.isArray(sys.content)) {
    return sys.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n');
  }
  return '';
}

function isSharedPrefixCompactionRequest(req) {
  return /Summarize only the first \d+ conversation messages/i.test(getLastMessageText(req));
}

function isCompactionWireRequest(req, compactModelId) {
  if (compactModelId && req?.body?.model === compactModelId) return true;
  if (req?.headers?.['x-mavis-turn-phase'] === 'compaction') return true;
  if (/loss-aware checkpoint of a coding-agent conversation/i.test(getSystemPromptText(req))) return true;
  const text = getLastMessageText(req);
  return isCompactionPromptText(text);
}

test('KV-CACHE-1a: multi-call Advisor reuses :advisor KV-cache bucket without colliding with worker (OpenAI wire)', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    env: {
      PI_CACHE_RETENTION: 'long',
    },
    models: [
      {
        id: 'fixture-model',
        limit: { context: 65536, output: 4096 },
        compat: { supportsLongCacheRetention: true },
      },
    ],
    extraProviders: {
      adv: {
        name: 'AdvisorProvider',
        api: 'openai-completions',
        models: {
          'advisor-model': {
            limit: { context: 65536, output: 4096 },
            compat: { supportsLongCacheRetention: true },
          },
        },
      },
    },
  });
  world.server.kvCache.enable(true);

  let mainCalls = 0;
  let advisorCalls = 0;
  world.server.llm.onPrompt(/.*/, ({ model, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Advisor Cache Test' };
    if (model === 'advisor-model') {
      advisorCalls += 1;
      if (advisorCalls === 1) {
        return { text: '1. Verify the parser edge case with empty input.\n2. Run the quick unit test.' };
      }
      return { text: 'NO_CONCERNS' };
    }
    mainCalls += 1;
    if (mainCalls === 1) {
      return { toolCalls: [{ id: 'adv-1', name: 'advisor', args: {} }] };
    }
    if (mainCalls === 2) {
      return {
        toolCalls: [
          {
            id: 'bash-mid-1',
            name: 'bash',
            args: { command: 'echo MIDDLE_EVIDENCE_FOR_ADVISOR_PREFIX' },
          },
        ],
      };
    }
    if (mainCalls === 3) {
      return { toolCalls: [{ id: 'adv-2', name: 'advisor', args: {} }] };
    }
    return { text: 'ADVISOR_KV_CACHE_OPENAI_OK' };
  });

  const userTask = `Audit this synthetic parser specification carefully:\n${Array.from(
    { length: 240 },
    (_, i) =>
      `- Requirement ${i + 1}: preserve exact token ordering, validate UTF-8 boundaries, and handle edge case ${i + 1} without dropping trailing delimiters or cache breakpoints.`,
  ).join('\n')}`;

  const res = await runCli(
    world,
    [
      'exec',
      '--no-ptc',
      '--permission',
      'full',
      '--advisor',
      'custom_provider:adv/advisor-model',
      '--output-format',
      'json',
      '--max-steps',
      '6',
      userTask,
    ],
    { timeoutMs: 30000 },
  );
  assert.equal(res.code, 0, `KV-CACHE-1a CLI failed: ${res.stderr}`);
  assert.ok(advisorCalls >= 2, `Expected >= 2 advisor calls, got ${advisorCalls} (mainCalls=${mainCalls})`);

  const allReqs = llmRequests(world.server);
  const mainReqs = allReqs.filter((r) => !isAdvisorWireRequest(r));
  const advReqs = allReqs.filter((r) => isAdvisorWireRequest(r));
  assert.ok(mainReqs.length >= 3, `Expected >= 3 main requests, got ${mainReqs.length}`);
  assert.ok(advReqs.length >= 2, `Expected >= 2 advisor requests, got ${advReqs.length}`);

  const mainSessionHeader = mainReqs[0].headers['x-mavis-session-id'];
  assert.ok(mainSessionHeader && mainSessionHeader.length > 0, 'Main request missing x-mavis-session-id');
  assert.equal(
    mainSessionHeader.endsWith(':advisor'),
    false,
    `Main worker session header must not end with :advisor (got ${mainSessionHeader})`,
  );

  for (let i = 0; i < advReqs.length; i += 1) {
    const advEnv = world.server.kvCache.getEnvelope(advReqs[i]);
    assert.equal(
      advEnv.sessionHeader,
      `${mainSessionHeader}:advisor`,
      `Advisor call ${i + 1} must use x-mavis-session-id="${mainSessionHeader}:advisor", got "${advEnv.sessionHeader}"`,
    );
    assert.equal(
      advEnv.promptCacheKey,
      `${mainSessionHeader}:advisor`,
      `Advisor call ${i + 1} must emit prompt_cache_key="${mainSessionHeader}:advisor", got "${advEnv.promptCacheKey}"`,
    );
    assert.notEqual(
      advEnv.cacheRetention,
      'none',
      `Advisor call ${i + 1} must keep active cache retention`,
    );
    assert.equal(
      advEnv.hasActiveCaching,
      true,
      `Advisor call ${i + 1} must have active caching enabled`,
    );
  }

  const adv1Entry = world.server.kvCache.getEntry(advReqs[0]);
  const adv2Entry = world.server.kvCache.getEntry(advReqs[1]);
  assert.notEqual(
    adv1Entry.envelope.bucketKey,
    world.server.kvCache.getEntry(mainReqs[0]).envelope.bucketKey,
    'Advisor bucket must never collide with the main worker bucket',
  );
  assert.equal(
    adv2Entry.referenceRequestIndex,
    advReqs[0].index,
    'Advisor call 2 must hit Advisor call 1 in the stateful KV-cache oracle',
  );

  const cmp = assertCacheHit(world.server.kvCache, advReqs[0], advReqs[1], {
    label: 'Advisor Call 1 -> Call 2 (OpenAI)',
    minMatchedPrefixMessages: Math.max(0, adv1Entry.envelope.messages.length - 1),
    minHitRatio: 0.5,
  });
  assert.equal(adv2Entry.result.cacheHit, true, `Advisor call 2 stateful hit expected: ${JSON.stringify(adv2Entry.result)}`);
  assert.ok(adv2Entry.result.cacheReadTokens > 0, `Expected cacheReadTokens > 0, got ${cmp.cacheReadTokens}`);
});

test('KV-CACHE-1b: multi-call Advisor reuses :advisor bucket and places prefix breakpoint (Anthropic wire)', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    models: [
      {
        id: 'fixture-model',
        limit: { context: 65536, output: 4096 },
      },
    ],
    extraProviders: {
      adv: {
        name: 'AdvisorAnthropicProvider',
        api: 'anthropic-messages',
        models: {
          'advisor-model': {
            limit: { context: 65536, output: 4096 },
          },
        },
      },
    },
  });
  world.server.kvCache.enable(true);

  let mainCalls = 0;
  let advisorCalls = 0;
  world.server.llm.onPrompt(/.*/, ({ model, systemPrompt }) => {
    if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Advisor Anthropic Cache Test' };
    if (model === 'advisor-model') {
      advisorCalls += 1;
      if (advisorCalls === 1) {
        return { text: '1. Check boundary handling for empty input.\n2. Run unit test.' };
      }
      return { text: 'NO_CONCERNS' };
    }
    mainCalls += 1;
    if (mainCalls === 1) {
      return { toolCalls: [{ id: 'adv-a-1', name: 'advisor', args: {} }] };
    }
    if (mainCalls === 2) {
      return {
        toolCalls: [
          {
            id: 'bash-a-mid',
            name: 'bash',
            args: { command: 'echo ANTHROPIC_ADVISOR_MID_STEP' },
          },
        ],
      };
    }
    if (mainCalls === 3) {
      return { toolCalls: [{ id: 'adv-a-2', name: 'advisor', args: {} }] };
    }
    return { text: 'ADVISOR_KV_CACHE_ANTHROPIC_OK' };
  });

  const userTask = `Audit this synthetic Anthropic-wire specification:\n${Array.from(
    { length: 240 },
    (_, i) =>
      `- Invariant ${i + 1}: keep prefix bytes identical across step ${i + 1}, preserving tool schemas, thinking config, and cache_control markers on the transcript boundary.`,
  ).join('\n')}`;

  const res = await runCli(
    world,
    [
      'exec',
      '--no-ptc',
      '--permission',
      'full',
      '--advisor',
      'custom_provider:adv/advisor-model',
      '--output-format',
      'json',
      '--max-steps',
      '6',
      userTask,
    ],
    { timeoutMs: 30000 },
  );
  assert.equal(res.code, 0, `KV-CACHE-1b CLI failed: ${res.stderr}`);
  assert.ok(advisorCalls >= 2, `Expected >= 2 advisor calls, got ${advisorCalls}`);

  const allReqs = llmRequests(world.server);
  const mainReqs = allReqs.filter((r) => !isAdvisorWireRequest(r));
  const advReqs = allReqs.filter((r) => isAdvisorWireRequest(r));
  const mainSessionHeader = mainReqs[0].headers['x-mavis-session-id'];

  for (let i = 0; i < advReqs.length; i += 1) {
    const env = world.server.kvCache.getEnvelope(advReqs[i]);
    assert.equal(env.apiFormat, 'anthropic-messages');
    assert.equal(env.sessionHeader, `${mainSessionHeader}:advisor`);
    assert.ok(
      env.cacheControl.totalBreakpoints > 0,
      `Advisor Anthropic call ${i + 1} missing cache_control breakpoints`,
    );
    assert.equal(
      env.cacheControl.lastMessagePrevBlockHasCacheControl,
      true,
      `Advisor Anthropic call ${i + 1} must place cache_control on content[len - 2] (markTranscriptCachePrefix), got ${JSON.stringify(env.cacheControl)}`,
    );
  }

  const adv1Entry = world.server.kvCache.getEntry(advReqs[0]);
  const adv2Entry = world.server.kvCache.getEntry(advReqs[1]);
  assert.equal(adv2Entry.referenceRequestIndex, advReqs[0].index);
  assertCacheHit(world.server.kvCache, advReqs[0], advReqs[1], {
    label: 'Advisor Call 1 -> Call 2 (Anthropic)',
    minMatchedPrefixMessages: Math.max(0, adv1Entry.envelope.messages.length - 1),
    minHitRatio: 0.5,
  });
});

test('KV-CACHE-2a: main turn -> compaction shares exact KV-cache prefix at xhigh effort (OpenAI wire)', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    env: {
      PI_CACHE_RETENTION: 'long',
    },
    models: [
      {
        id: 'fixture-model',
        reasoning: true,
        limit: { context: 32768, output: 2048 },
        compat: { supportsLongCacheRetention: true },
        thinking: {
          effortOptions: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'medium',
        },
        thinking_config: { mode: 'forced_on' },
      },
    ],
    config: {
      compaction: {
        autoCompact: true,
        proactive: false,
        requestShape: 'shared_prefix',
        backgroundPercent: 40,
        blockingPercent: 50,
        keepRecentTokens: 4000,
      },
    },
  });
  world.server.kvCache.enable(true);

  let step = 0;
  let compactionHandled = false;
  world.server.llm.onPrompt(/.*/, (ctx) => {
    if (isBackgroundTitlePrompt(ctx.systemPrompt)) return { text: 'Compaction OpenAI Cache Test' };
    if (isCompactionWireRequest(ctx.req)) {
      compactionHandled = true;
      return { text: '## Summary\nRead a large synthetic payload and continued cleanly.' };
    }
    step += 1;
    if (step === 1) {
      return {
        toolCalls: [
          {
            id: 'bash-big-1',
            name: 'bash',
            args: { command: 'node -e "console.log(\'ALPHA_LINE \'.repeat(6000))"' },
          },
        ],
      };
    }
    if (step === 2) {
      return {
        usage: {
          prompt_tokens: 21000,
          completion_tokens: 60,
          total_tokens: 21060,
          prompt_tokens_details: { cached_tokens: 16000 },
        },
        text: `FIRST_BIG_ACK\n${LARGE_PAYLOAD.slice(0, 2000)}`,
      };
    }
    return { text: 'COMPACTION_KV_CACHE_OPENAI_OK' };
  });

  const res1 = await runCli(
    world,
    [
      'exec',
      '--no-ptc',
      '--permission',
      'full',
      '--effort',
      'xhigh',
      '--output-format',
      'json',
      '--max-steps',
      '4',
      'Load synthetic payload for compaction check',
    ],
    { timeoutMs: 30000 },
  );
  assert.equal(res1.code, 0, `KV-CACHE-2a turn 1 failed: ${res1.stderr}`);

  const res2 = await runCli(
    world,
    [
      'exec',
      '--continue',
      '--no-ptc',
      '--permission',
      'full',
      '--effort',
      'xhigh',
      '--output-format',
      'json',
      '--max-steps',
      '4',
      'Continue after compaction check',
    ],
    { timeoutMs: 30000 },
  );
  assert.equal(res2.code, 0, `KV-CACHE-2a turn 2 failed: ${res2.stderr}`);

  const allReqs = llmRequests(world.server);
  const compIndices = allReqs
    .map((r, idx) => (isCompactionWireRequest(r) ? idx : -1))
    .filter((idx) => idx > 0);
  assert.ok(
    compIndices.length >= 1,
    `Expected a real compaction HTTP request after a main turn (compactionHandled=${compactionHandled}, saw ${allReqs.length} LLM requests: ${allReqs.map((r) => `${r.index}:${getLastMessageText(r).slice(0, 40)}`).join(' | ')})`,
  );

  let sharedPrefixCount = 0;
  for (const compIdx of compIndices) {
    const compReq = allReqs[compIdx];
    const prevMainReq = allReqs[compIdx - 1];
    const prevEnv = world.server.kvCache.getEnvelope(prevMainReq);
    const compEnv = world.server.kvCache.getEnvelope(compReq);
    const isCold = !isSharedPrefixCompactionRequest(compReq);
    if (isCold) {
      assertCacheIsolated(world.server.kvCache, prevMainReq, compReq, {
        label: `Cold fallback compaction req #${compReq.index} (OpenAI)`,
        forbidTools: true,
      });
      continue;
    }
    sharedPrefixCount += 1;
    assert.equal(compEnv.sessionHeader, prevEnv.sessionHeader, 'Compaction must share main session header');
    assert.equal(compEnv.promptCacheKey, prevEnv.promptCacheKey, 'Compaction must share main prompt_cache_key');
    assert.equal(compEnv.model, prevEnv.model, 'Compaction must share main model');
    assert.equal(
      prevEnv.thinkingConfig?.reasoning_effort,
      'xhigh',
      `Expected main turn to carry reasoning_effort="xhigh", got ${JSON.stringify(prevEnv.thinkingConfig)}`,
    );
    assert.equal(
      compEnv.thinkingConfig?.reasoning_effort,
      'xhigh',
      `Expected compaction to preserve reasoning_effort="xhigh", got ${JSON.stringify(compEnv.thinkingConfig)}`,
    );
    assert.deepEqual(
      compEnv.thinkingConfig,
      prevEnv.thinkingConfig,
      `Compaction must preserve exact main thinkingConfig (no silent downgrade to low): main=${JSON.stringify(prevEnv.thinkingConfig)} comp=${JSON.stringify(compEnv.thinkingConfig)}`,
    );

    // Zero tolerance: EVERY preceding message [0..prevEnv.messages.length - 1] must match byte-for-byte.
    assertPrefixMatch(world.server.kvCache, prevMainReq, compReq, {
      label: `Main Turn -> Compaction #${compReq.index} (OpenAI xhigh)`,
      expectedPrefixMessages: prevEnv.messages.length,
      minHitRatio: 0.7,
    });
  }
  assert.ok(sharedPrefixCount >= 1, 'Expected at least one shared_prefix compaction request');
});

test('KV-CACHE-2b: main turn -> compaction shares prefix and strips trailing cache_control (Anthropic wire)', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    extraProviders: {
      anth: {
        name: 'AnthropicFixture',
        api: 'anthropic-messages',
        models: {
          'anthropic-fixture-model': {
            reasoning: true,
            limit: { context: 32768, output: 2048 },
            thinking: {
              effortOptions: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
              defaultEffort: 'medium',
            },
            thinking_config: { mode: 'forced_on' },
          },
        },
      },
    },
    defaultModel: 'custom_provider:anth/anthropic-fixture-model',
    config: {
      compaction: {
        autoCompact: true,
        proactive: false,
        requestShape: 'shared_prefix',
        backgroundPercent: 40,
        blockingPercent: 50,
        keepRecentTokens: 4000,
      },
    },
  });
  world.server.kvCache.enable(true);

  let step = 0;
  world.server.llm.onPrompt(/.*/, (ctx) => {
    if (isBackgroundTitlePrompt(ctx.systemPrompt)) return { text: 'Compaction Anthropic Cache Test' };
    if (isCompactionWireRequest(ctx.req)) {
      return { text: '## Summary\nAnthropic synthetic payload summarized cleanly.' };
    }
    step += 1;
    if (step === 1) {
      return {
        toolCalls: [
          {
            id: 'bash-anth-big',
            name: 'bash',
            args: { command: 'node -e "console.log(\'BETA_LINE \'.repeat(6000))"' },
          },
        ],
      };
    }
    if (step === 2) {
      return {
        usage: {
          input_tokens: 5000,
          cache_read_input_tokens: 16000,
          cache_creation_input_tokens: 0,
          output_tokens: 60,
        },
        text: `ANTH_BIG_ACK\n${LARGE_PAYLOAD.slice(0, 2000)}`,
      };
    }
    return { text: 'COMPACTION_KV_CACHE_ANTHROPIC_OK' };
  });

  const res1 = await runCli(
    world,
    [
      'exec',
      '--no-ptc',
      '--permission',
      'full',
      '--effort',
      'xhigh',
      '--output-format',
      'json',
      '--max-steps',
      '4',
      'Load synthetic Anthropic payload',
    ],
    { timeoutMs: 30000 },
  );
  assert.equal(res1.code, 0, `KV-CACHE-2b turn 1 failed: ${res1.stderr}`);

  const res2 = await runCli(
    world,
    [
      'exec',
      '--continue',
      '--no-ptc',
      '--permission',
      'full',
      '--effort',
      'xhigh',
      '--output-format',
      'json',
      '--max-steps',
      '4',
      'Continue Anthropic after compaction',
    ],
    { timeoutMs: 30000 },
  );
  assert.equal(res2.code, 0, `KV-CACHE-2b turn 2 failed: ${res2.stderr}`);

  const allReqs = llmRequests(world.server);
  const compIndices = allReqs
    .map((r, idx) => (isCompactionWireRequest(r) ? idx : -1))
    .filter((idx) => idx > 0);
  assert.ok(
    compIndices.length >= 1,
    `Expected a real Anthropic compaction HTTP request (saw ${allReqs.length} LLM requests)`,
  );

  let sharedPrefixCount = 0;
  for (const compIdx of compIndices) {
    const compReq = allReqs[compIdx];
    const prevMainReq = allReqs[compIdx - 1];
    const prevEnv = world.server.kvCache.getEnvelope(prevMainReq);
    const compEnv = world.server.kvCache.getEnvelope(compReq);
    const isCold = !isSharedPrefixCompactionRequest(compReq);
    if (isCold) {
      assertCacheIsolated(world.server.kvCache, prevMainReq, compReq, {
        label: `Cold fallback compaction req #${compReq.index} (Anthropic)`,
        forbidTools: true,
      });
      continue;
    }
    sharedPrefixCount += 1;
    assert.equal(compEnv.apiFormat, 'anthropic-messages');
    assert.equal(
      prevEnv.cacheControl.lastMessageHasCacheControl,
      true,
      `Preceding main Anthropic request should have cache_control on last message: ${JSON.stringify(prevEnv.cacheControl)}`,
    );
    assert.equal(
      compEnv.cacheControl.lastMessageHasCacheControl,
      false,
      `Compaction user instruction must strip cache_control (skipCacheWrite): ${JSON.stringify(compEnv.cacheControl)}`,
    );
    assert.equal(
      compEnv.cacheControl.prefixEndMessageHasCacheControl,
      true,
      `Compaction must keep cache_control breakpoint on prefix-end message: ${JSON.stringify(compEnv.cacheControl)}`,
    );
    assert.equal(compEnv.sessionHeader, prevEnv.sessionHeader, 'Anthropic compaction must share main session header');
    assert.equal(
      prevEnv.thinkingConfig?.output_config?.effort,
      'xhigh',
      `Expected main Anthropic turn to carry output_config.effort="xhigh", got ${JSON.stringify(prevEnv.thinkingConfig)}`,
    );
    assert.equal(
      compEnv.thinkingConfig?.output_config?.effort,
      'xhigh',
      `Expected Anthropic compaction to preserve output_config.effort="xhigh", got ${JSON.stringify(compEnv.thinkingConfig)}`,
    );
    assert.deepEqual(
      compEnv.thinkingConfig,
      prevEnv.thinkingConfig,
      `Anthropic compaction must preserve exact main thinkingConfig: main=${JSON.stringify(prevEnv.thinkingConfig)} comp=${JSON.stringify(compEnv.thinkingConfig)}`,
    );
    // Zero tolerance: EVERY preceding message [0..prevEnv.messages.length - 1] must match byte-for-byte.
    assertPrefixMatch(world.server.kvCache, prevMainReq, compReq, {
      label: `Main Turn -> Compaction #${compReq.index} (Anthropic xhigh)`,
      expectedPrefixMessages: prevEnv.messages.length,
      minHitRatio: 0.7,
    });
  }
  assert.ok(sharedPrefixCount >= 1, 'Expected at least one shared_prefix Anthropic compaction request');
});

test('KV-CACHE-3: dedicated compaction model request is isolated (no bare session header, no tools)', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    models: [
      {
        id: 'fixture-model',
        reasoning: true,
        limit: { context: 65536, output: 4096 },
      },
    ],
    extraProviders: {
      comp: {
        name: 'DedicatedCompactor',
        api: 'openai-completions',
        models: {
          'compact-model': {
            limit: { context: 65536, output: 4096 },
          },
        },
      },
    },
    config: {
      contextManagement: {
        compactionTriggerAt: 0.05,
      },
      compaction: {
        model: 'custom_provider:comp/compact-model',
        modelMode: 'always',
        autoCompact: true,
        proactive: false,
        backgroundPercent: 40,
        blockingPercent: 50,
        keepRecentTokens: 4000,
      },
    },
    env: {
      MCODE_CONTEXT_WIRE: '0',
    },
  });
  world.server.kvCache.enable(true);

  let step = 0;
  world.server.llm.onPrompt(/.*/, (ctx) => {
    if (isBackgroundTitlePrompt(ctx.systemPrompt)) return { text: 'Dedicated Compaction Test' };
    if (isCompactionWireRequest(ctx.req, 'compact-model')) {
      return { text: '## Goal\nTest\n## Summary\nIsolated compaction completed.' };
    }
    step += 1;
    if (step === 1) {
      return {
        toolCalls: [
          {
            id: 'bash-iso-big',
            name: 'bash',
            args: { command: 'node -e "console.log(\'GAMMA_LINE \'.repeat(6000))"' },
          },
        ],
      };
    }
    if (step === 2) {
      return {
        usage: {
          prompt_tokens: 30000,
          completion_tokens: 60,
          total_tokens: 30060,
        },
        toolCalls: [
          {
            id: 'bash-iso-2',
            name: 'bash',
            args: { command: 'echo TRIGGER_DEDICATED_COMPACTOR' },
          },
        ],
      };
    }
    return { text: 'DEDICATED_COMPACTION_ISOLATED_OK' };
  });

  const res1 = await runCli(
    world,
    [
      'exec',
      '--no-ptc',
      '--permission',
      'full',
      '--output-format',
      'json',
      '--max-steps',
      '4',
      'Load payload for dedicated compactor',
    ],
    { timeoutMs: 30000 },
  );
  assert.equal(res1.code, 0, `KV-CACHE-3 turn 1 failed: ${res1.stderr}`);

  const res2 = await runCli(
    world,
    [
      'exec',
      '--continue',
      '--no-ptc',
      '--permission',
      'full',
      '--output-format',
      'json',
      '--max-steps',
      '4',
      'Continue after dedicated compaction',
    ],
    { timeoutMs: 30000 },
  );
  assert.equal(res2.code, 0, `KV-CACHE-3 turn 2 failed: ${res2.stderr}`);

  const allReqs = llmRequests(world.server);
  const compReqs = allReqs.filter((r) => isCompactionWireRequest(r, 'compact-model'));
  assert.ok(
    compReqs.length >= 1,
    `Expected at least one compaction HTTP request to compact-model (saw models: ${allReqs.map((r) => r.body?.model).join(', ')})`,
  );
  const mainReq = allReqs.find((r) => r.body?.model === 'fixture-model');
  assert.ok(mainReq, 'Expected at least one main fixture-model request');

  for (let idx = 0; idx < compReqs.length; idx += 1) {
    const compReq = compReqs[idx];
    assertCacheIsolated(world.server.kvCache, mainReq, compReq, {
      label: `Dedicated compaction model isolation (#${idx + 1}/${compReqs.length})`,
      forbidTools: true,
    });
    const compEnv = world.server.kvCache.getEnvelope(compReq);
    assert.equal(
      compEnv.model,
      'compact-model',
      `Expected dedicated compaction model "compact-model" on call #${idx + 1}, got "${compEnv.model}"`,
    );
  }
});

test('KV-CACHE-4: same-model isolated compaction leaks zero bare session header or tools (OpenAI wire)', async (t) => {
  const world = await createWorld(t, {
    serverMode: 'auto',
    models: [
      {
        id: 'fixture-model',
        reasoning: true,
        limit: { context: 65536, output: 4096 },
      },
    ],
    config: {
      contextManagement: {
        compactionTriggerAt: 0.3,
      },
      compaction: {
        autoCompact: true,
        proactive: false,
        requestShape: 'isolated',
        backgroundPercent: 40,
        blockingPercent: 50,
        keepRecentTokens: 4000,
      },
    },
    env: {
      MCODE_CONTEXT_WIRE: '0',
    },
  });
  world.server.kvCache.enable(true);

  let step = 0;
  world.server.llm.onPrompt(/.*/, (ctx) => {
    if (isBackgroundTitlePrompt(ctx.systemPrompt)) return { text: 'Same-Model Isolated Compaction' };
    if (isCompactionWireRequest(ctx.req)) {
      return { text: '## Goal\nTest\n## Summary\nSame-model isolated compaction completed.' };
    }
    step += 1;
    if (step === 1) {
      return {
        toolCalls: [
          {
            id: 'bash-sm-iso-1',
            name: 'bash',
            args: { command: 'node -e "console.log(\'DELTA_LINE \'.repeat(6000))"' },
          },
        ],
      };
    }
    if (step === 2) {
      return {
        usage: {
          prompt_tokens: 30000,
          completion_tokens: 60,
          total_tokens: 30060,
        },
        toolCalls: [
          {
            id: 'bash-sm-iso-2',
            name: 'bash',
            args: { command: 'echo TRIGGER_SAME_MODEL_ISOLATED' },
          },
        ],
      };
    }
    return { text: 'SAME_MODEL_ISOLATED_OK' };
  });

  const res = await runCli(
    world,
    [
      'exec',
      '--no-ptc',
      '--permission',
      'full',
      '--output-format',
      'json',
      '--max-steps',
      '6',
      'Load payload for same-model isolated compaction',
    ],
    { timeoutMs: 30000 },
  );
  assert.equal(res.code, 0, `KV-CACHE-4 failed: ${res.stderr}`);

  const allReqs = llmRequests(world.server);
  const compReqs = allReqs.filter((r) => isCompactionWireRequest(r));
  const mainReq = allReqs.find((r) => !isCompactionWireRequest(r));
  assert.ok(mainReq, 'Expected at least one main fixture-model request');
  assert.ok(compReqs.length >= 1, `Expected at least one isolated compaction request (saw ${allReqs.length} reqs)`);

  for (const compReq of compReqs) {
    assertCacheIsolated(world.server.kvCache, mainReq, compReq, {
      label: `Same-model isolated compaction #${compReq.index}`,
      forbidTools: true,
    });
  }
});
