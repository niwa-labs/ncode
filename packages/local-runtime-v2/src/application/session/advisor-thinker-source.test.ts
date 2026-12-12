import { describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import type { PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';

import type { LocalConversationRuntimeConfig, ResolvedAdvisorModel } from '../../service/model-system/index.js';
import { createSessionAuxiliaryUsageRegistry } from '../../service/session-system/index.js';
import {
  ContextStructurerSessionManager,
  createSessionContextStrategyRegistry,
} from '../../service/turn-system/context-structurer/index.js';
import { readAdvisorToolBinding } from '../../service/turn-system/index.js';
import { LocalAgentPreparationService } from '../../service/turn-system/agent-host/preparation/local-agent-preparation-service.js';
import { AdvisorCaptureStore, buildAdvisorMaterial, resolveAdvisorSourceMessages } from './advisor-capture.js';
import { createAdvisorReviewHooks } from './advisor-review.js';
import { runAdvisorConsultation } from './advisor-tool.js';

function fakeModel(id = 'MiniMax-M3.1-Flash', provider = 'minimax'): Model<Api> {
  return {
    id,
    name: id,
    api: 'anthropic-messages',
    provider,
    baseUrl: 'https://example.invalid',
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  };
}

function makeRuntimeConfig(): LocalConversationRuntimeConfig {
  return {
    dataDir: '/tmp/ncode-test',
    beta: { advisor: true },
    advisor: { enabled: true, mode: 'tool', source: 'auto' },
    defaultAdvisor: {
      enabled: true,
      model: 'custom_provider:test/advisor-default',
      thinking: { effort: 'medium' },
    },
    custom_provider: {
      test: {
        name: 'Test',
        npm: '@ai-sdk/openai-compatible',
        options: { baseURL: 'https://example.invalid/v1', apiKey: 'sk-test' },
        models: {
          'advisor-default': {
            name: 'Advisor Default',
            enabled: true,
            reasoning: true,
            limit: { context: 200_000, output: 16_384 },
            thinking: { effortOptions: ['low', 'medium', 'high'] },
          },
          'advisor-m4': {
            name: 'Advisor M4',
            enabled: true,
            reasoning: true,
            limit: { context: 256_000, output: 16_384 },
            thinking: { effortOptions: ['low', 'medium', 'high'] },
          },
        },
      },
    },
  } as unknown as LocalConversationRuntimeConfig;
}

describe('Lab 3 A4: Advisor per-session overrides & Thinker raw stream source', () => {
  it('LocalAgentPreparationService.bindAdvisor honors per-session overrides without mutating global config', async () => {
    const runtimeConfig = makeRuntimeConfig();
    const strategyRegistry = createSessionContextStrategyRegistry();
    const configBuilder = {
      buildPrepared: vi.fn(async () => ({
        agentConfig: { name: 'main', prompt: 'sys', model: { provider_id: 'custom_provider:test', model_id: 'advisor-default' } },
        outputRevisionInstruction: '',
      })),
      readRuntimeConfig: () => runtimeConfig,
      ptcStoreRequested: () => false,
    };
    const modelResolver = {
      resolveModel: vi.fn(async () => ({
        model: fakeModel(),
        apiKey: 'sk-test',
      })),
    };

    const service = new LocalAgentPreparationService({
      configBuilder: configBuilder as never,
      modelResolver: modelResolver as never,
      sessionContextStrategies: strategyRegistry,
    });

    const prepareForSession = (sessionId: string, advisorEnabled = true) =>
      service.prepare({
        session: {
          sessionId,
          agentName: 'main',
          workspaceDir: '/tmp',
          sessionKind: 'conversation',
          advisor: {
            enabled: advisorEnabled,
            model: 'custom_provider:test/advisor-default',
            thinking: { effort: 'low' },
          },
        } as never,
        agent: { name: 'main' } as never,
        turnId: 'turn-1',
        history: { messages: [] } as never,
        request: { input: {} } as never,
      });

    // 1. Per-session `advisorMode: 'off'` disables advisor without changing global config!
    strategyRegistry.set('sess-off', { advisorMode: 'off' });
    const offPrep = await prepareForSession('sess-off', true);
    expect(offPrep.advisor).toBeUndefined();
    expect(runtimeConfig.advisor?.enabled).toBe(true);
    expect(runtimeConfig.advisor?.mode).toBe('tool');

    // 2. Per-session `advisorModel: 'off'` also disables advisor.
    strategyRegistry.set('sess-model-off', { advisorModel: 'off' });
    expect((await prepareForSession('sess-model-off', true)).advisor).toBeUndefined();

    // 3. Per-session proactive override with custom model, effort, source='thinker_raw', and everySteps=3
    strategyRegistry.set('sess-a4', {
      advisorMode: 'proactive',
      advisorModel: 'custom_provider:test/advisor-m4',
      advisorEffort: 'high',
      advisorSource: 'thinker_raw',
      advisorEverySteps: 3,
    });
    const a4Prep = await prepareForSession('sess-a4', false);
    expect(a4Prep.advisor).toMatchObject({
      providerId: 'custom_provider:test',
      modelId: 'advisor-m4',
      effort: 'high',
      mode: 'proactive',
      reviewEverySteps: 3,
      source: 'thinker_raw',
    });
    expect(readAdvisorToolBinding(a4Prep.advisor)).toBeUndefined();

    // 4. Per-session `advisorMode: 'tool'` clears `reviewEverySteps` even if global config is proactive!
    runtimeConfig.advisor!.mode = 'proactive';
    runtimeConfig.advisor!.reviewEverySteps = 5;
    strategyRegistry.set('sess-tool-override', {
      advisorMode: 'tool',
      advisorSource: 'worker',
    });
    const toolPrep = await prepareForSession('sess-tool-override', true);
    expect(toolPrep.advisor?.mode).toBe('tool');
    expect(toolPrep.advisor?.reviewEverySteps).toBeUndefined();
    expect(toolPrep.advisor?.source).toBe('worker');
    expect(readAdvisorToolBinding(toolPrep.advisor)).toMatchObject({ mode: 'tool' });

    // 5. Per-session `advisorMode: 'thinker_gated'` sets mode='thinker_gated', no reviewEverySteps, and hides advisor tool!
    strategyRegistry.set('sess-thinker-gated', {
      advisorMode: 'thinker_gated',
      advisorModel: 'custom_provider:test/advisor-m4',
    });
    const tgPrep = await prepareForSession('sess-thinker-gated', false);
    expect(tgPrep.advisor).toMatchObject({
      providerId: 'custom_provider:test',
      modelId: 'advisor-m4',
      mode: 'thinker_gated',
    });
    expect(tgPrep.advisor?.reviewEverySteps).toBeUndefined();
    expect(readAdvisorToolBinding(tgPrep.advisor)).toBeUndefined();

    // Global config remained untouched by session overrides
    expect(runtimeConfig.advisor?.mode).toBe('proactive');
    expect(runtimeConfig.advisor?.reviewEverySteps).toBe(5);
  });

  it('resolveAdvisorSourceMessages feeds Thinker raw chronological stream + structured header under auto/thinker_raw and falls back cleanly', () => {
    const structurer = new ContextStructurerSessionManager({ stateDir: '/tmp/nonexistent-structurer' });
    const u1 = { id: 'u1', role: 'user', content: 'Fix SQL query crash', timestamp: 1 } as unknown as AgentMessage;
    const a1 = {
      id: 'a1',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc1', name: 'Bash', arguments: { command: 'npm test' } }],
      timestamp: 2,
    } as unknown as AgentMessage;
    const t1Raw = {
      id: 't1',
      role: 'toolResult',
      toolCallId: 'tc1',
      toolName: 'Bash',
      content: [{ type: 'text', text: 'RAW_POSTGRES_STACKTRACE: column "foo" does not exist at line 88' }],
      timestamp: 3,
    } as unknown as AgentMessage;
    const rewriteMsg = {
      role: 'custom',
      customType: 'context_rewrite',
      content: '<structured-context-rewrite>short summary omitting stacktrace</structured-context-rewrite>',
      display: false,
      timestamp: 4,
    } as unknown as AgentMessage;
    const latestAssistant = {
      id: 'a2',
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc_adv', name: 'advisor', arguments: {} }],
      timestamp: 5,
    } as unknown as AgentMessage;

    structurer.observeRawWorkerMessages('sess-a4-stream', [u1, a1, t1Raw]);

    const workerRewrittenMessages = [u1, rewriteMsg, latestAssistant];
    const baseBinding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
    };

    // 1. `auto` (default) when Thinker raw stream exists -> feeds raw stacktrace + unobserved latestAssistant, omits context_rewrite!
    const autoMessages = resolveAdvisorSourceMessages({
      sessionId: 'sess-a4-stream',
      workerMessages: workerRewrittenMessages,
      binding: { ...baseBinding, source: 'auto' },
      getThinkerRawStream: (id) => ({
        ...structurer.getRawStreamForAdvisor(id)!,
        structuredStateHeader: 'Thinker Working State (flush #1): fixing SQL query crash',
      }),
    });
    const autoSerialized = JSON.stringify(autoMessages);
    expect(autoSerialized).toContain('RAW_POSTGRES_STACKTRACE');
    expect(autoSerialized).toContain('Thinker Working State (flush #1)');
    expect(autoSerialized).toContain('tc_adv');
    expect(autoSerialized).not.toContain('short summary omitting stacktrace');
    // Mutable structured state summary is placed at the TAIL (not index 0) so u1 + raw prefix stay KV-cache stable!
    expect(autoMessages[0]).toBe(u1);
    expect(String((autoMessages[autoMessages.length - 1] as unknown as Record<string, unknown>).content)).toContain(
      '<system-reminder>',
    );

    // 2. Explicit `worker` source ignores Thinker raw stream and uses Worker's active messages!
    const workerOnly = resolveAdvisorSourceMessages({
      sessionId: 'sess-a4-stream',
      workerMessages: workerRewrittenMessages,
      binding: { ...baseBinding, source: 'worker' },
      getThinkerRawStream: (id) => structurer.getRawStreamForAdvisor(id),
    });
    expect(workerOnly).toBe(workerRewrittenMessages);

    // 3. `thinker_raw` falls back seamlessly to Worker messages when Thinker is inactive / empty!
    const fallback = resolveAdvisorSourceMessages({
      sessionId: 'sess-no-thinker',
      workerMessages: workerRewrittenMessages,
      binding: { ...baseBinding, source: 'thinker_raw' },
      getThinkerRawStream: (id) => structurer.getRawStreamForAdvisor(id),
    });
    expect(fallback).toBe(workerRewrittenMessages);

    // 4. `thinker_gated` defaults to compressed Worker messages unless `source: 'thinker_raw'` is explicit!
    const tgDefault = resolveAdvisorSourceMessages({
      sessionId: 'sess-a4-stream',
      workerMessages: workerRewrittenMessages,
      binding: { ...baseBinding, mode: 'thinker_gated' },
      getThinkerRawStream: (id) => structurer.getRawStreamForAdvisor(id),
    });
    expect(tgDefault).toBe(workerRewrittenMessages);

    const tgExplicitRaw = resolveAdvisorSourceMessages({
      sessionId: 'sess-a4-stream',
      workerMessages: workerRewrittenMessages,
      binding: { ...baseBinding, mode: 'thinker_gated', source: 'thinker_raw' },
      getThinkerRawStream: (id) => structurer.getRawStreamForAdvisor(id),
    });
    expect(JSON.stringify(tgExplicitRaw)).toContain('RAW_POSTGRES_STACKTRACE');

    // 5. buildAdvisorMaterial enables compactPayload automatically for `worker` source or `thinker_gated` mode
    const materialMsgs: AgentMessage[] = [u1, rewriteMsg];
    expect(
      buildAdvisorMaterial({
        systemPrompt: 'sys',
        messages: materialMsgs,
        model: fakeModel(),
        tools: [],
        binding: { ...baseBinding, mode: 'thinker_gated' },
      }).compactPayload,
    ).toBe(true);
    expect(
      buildAdvisorMaterial({
        systemPrompt: 'sys',
        messages: materialMsgs,
        model: fakeModel(),
        tools: [],
        binding: { ...baseBinding, source: 'worker' },
      }).compactPayload,
    ).toBe(true);
    expect(
      buildAdvisorMaterial({
        systemPrompt: 'sys',
        messages: materialMsgs,
        model: fakeModel(),
        tools: [],
        binding: { ...baseBinding, mode: 'proactive', source: 'auto' },
      }).compactPayload,
    ).toBeUndefined();
  });

  it('wires Thinker raw stream through AdvisorCaptureStore (tool mode) and proactive review hooks + records advisor usage to auxiliary ledger', async () => {
    const auxUsage = createSessionAuxiliaryUsageRegistry();
    const u1 = { id: 'u1', role: 'user', content: 'Audit auth', timestamp: 1 } as unknown as AgentMessage;
    const rawAssistantCall = {
      id: 'a_raw',
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      stopReason: 'toolUse',
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'toolCall', id: 'tc_raw', name: 'Read', arguments: { path: 'auth.ts' } }],
      timestamp: 1.5,
    } as unknown as AgentMessage;
    const rawToolRes = {
      id: 'tr_raw',
      role: 'toolResult',
      toolCallId: 'tc_raw',
      toolName: 'Read',
      content: [{ type: 'text', text: 'UNCOMPRESSED_RAW_SECRET_DETAIL_777' }],
      timestamp: 2,
    } as unknown as AgentMessage;
    const rewriteMsg = {
      role: 'custom',
      customType: 'context_rewrite',
      content: '<structured-context-rewrite>compressed summary</structured-context-rewrite>',
      display: false,
      timestamp: 3,
    } as unknown as AgentMessage;
    const callAdvisorAssistant: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call_adv_1', name: 'advisor', arguments: {} }],
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse',
      timestamp: 4,
    };

    const getThinkerRawStream = () => ({
      messages: [u1, rawAssistantCall, rawToolRes],
      structuredStateHeader: 'Latest Thinker state header',
      turnBlockCount: 1,
      flushCount: 1,
    });

    // Tool mode capture uses Thinker raw stream!
    const captures = new AdvisorCaptureStore({ getThinkerRawStream });
    captures.observePrepared({
      sessionId: 'sess-tool-a4',
      turnId: 'turn-1',
      systemPrompt: 'sys',
      messages: [u1, rewriteMsg],
      model: fakeModel(),
      tools: [],
    } as never);
    const binding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      source: 'thinker_raw',
    };
    captures.captureCall({
      sessionId: 'sess-tool-a4',
      turnId: 'turn-1',
      toolCallId: 'call_adv_1',
      assistantMessage: callAdvisorAssistant,
      binding,
    });
    const material = captures.read('sess-tool-a4', 'turn-1', 'call_adv_1');
    expect(material).toBeDefined();
    expect(JSON.stringify(material!.messages)).toContain('UNCOMPRESSED_RAW_SECRET_DETAIL_777');
    expect(JSON.stringify(material!.messages)).toContain('Latest Thinker state header');

    // Consultation records real usage into auxiliary ledger (NOT Worker table)
    const advisorReply: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Check line 42 before shipping.' }],
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M4',
      usage: {
        input: 2_400,
        output: 180,
        cacheRead: 600,
        cacheWrite: 0,
        totalTokens: 2_580,
        cost: { input: 0.002, output: 0.001, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 },
      },
      stopReason: 'stop',
      timestamp: 10,
    };
    const { settlement } = await runAdvisorConsultation(
      {
        resolveModel: async () => ({
          agentConfig: {},
          llm: {
            model: fakeModel('MiniMax-M4'),
            streamFn: (() => ({
              async *[Symbol.asyncIterator]() {},
              result: async () => advisorReply,
            })) as never,
          } as never,
        }),
        buildPayloadTransform: () => undefined,
        onAdvisorUsage: ({ sessionId, label, model, usage }) => {
          auxUsage.record({
            sessionId,
            source: 'advisor',
            label,
            model,
            inputTokens: usage.input,
            outputTokens: usage.output,
            cacheReadTokens: usage.cacheRead,
            cacheWriteTokens: usage.cacheWrite,
            costUsd: usage.cost.total,
          });
        },
      },
      {
        scope: { sessionId: 'sess-tool-a4', turnId: 'turn-1' },
        material: material!,
        signal: undefined,
      },
    );
    expect(settlement.outcome).toBe('advice');
    const recorded = auxUsage.list('sess-tool-a4');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      source: 'advisor',
      label: 'advisor',
      model: 'minimax/MiniMax-M4',
      inputTokens: 2_400,
      outputTokens: 180,
      cacheReadTokens: 600,
      costUsd: 0.0031,
    });

    // Proactive review hook also forwards Thinker raw stream!
    let seenTranscript = '';
    const hooks = createAdvisorReviewHooks({
      getThinkerRawStream,
      resolveModel: async () => ({
        agentConfig: {},
        llm: {
          model: fakeModel('MiniMax-M4'),
          streamFn: ((_m: unknown, ctx: { messages: Array<{ content: unknown }> }) => {
            seenTranscript = JSON.stringify(ctx.messages);
            return {
              async *[Symbol.asyncIterator]() {},
              result: async () => ({
                ...advisorReply,
                content: [{ type: 'text', text: 'NO_CONCERNS' }],
              }),
            };
          }) as never,
        } as never,
      }),
      buildPayloadTransform: () => undefined,
    });
    const turnHooks = hooks({
      sessionId: 'sess-proactive-a4',
      turnId: 'turn-1',
      advisor: { ...binding, reviewEverySteps: 1 },
      canAppend: () => true,
    } as never);
    const stepA = {
      id: 'a_step',
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      stopReason: 'toolUse',
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'toolCall', id: 'tc_step', name: 'Read', arguments: {} }],
      timestamp: 4,
    } as unknown as AgentMessage;
    const stepT = {
      id: 't_step',
      role: 'toolResult',
      toolCallId: 'tc_step',
      toolName: 'Read',
      content: [{ type: 'text', text: 'latest step' }],
      timestamp: 5,
    } as unknown as AgentMessage;
    await turnHooks.beforeLlmCall?.[0]?.({
      sessionId: 'sess-proactive-a4',
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'sys',
      tools: [],
      messages: [u1, rewriteMsg, stepA, stepT],
      canonicalMessages: [u1, rewriteMsg, stepA, stepT],
    } as unknown as PiBeforeLlmCallHookInput);
    expect(seenTranscript).toContain('UNCOMPRESSED_RAW_SECRET_DETAIL_777');
    expect(seenTranscript).toContain('Latest Thinker state header');
  });

  it('thinker_gated mode makes zero M4 calls unless Thinker raises need_advisor, then forwards advisor_question with compactPayload and consumes once', async () => {
    const transcripts: string[] = [];
    let pending: { readonly question?: string } | undefined;
    const consumePendingAdvisorRequest = vi.fn(() => {
      const current = pending;
      pending = undefined;
      return current;
    });

    const advisorReply: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Check the race condition in retry.ts:44.' }],
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M4',
      usage: {
        input: 500,
        output: 40,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 540,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 10,
    };

    const hooks = createAdvisorReviewHooks({
      consumePendingAdvisorRequest,
      resolveModel: async () => ({
        agentConfig: {},
        llm: {
          model: fakeModel('MiniMax-M4'),
          streamFn: ((_m: unknown, ctx: { messages: Array<{ content: unknown }> }) => {
            transcripts.push(JSON.stringify(ctx.messages));
            return {
              async *[Symbol.asyncIterator]() {},
              result: async () => advisorReply,
            };
          }) as never,
        } as never,
      }),
      buildPayloadTransform: () => undefined,
    });

    const binding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      mode: 'thinker_gated',
    };
    const u1 = { id: 'u1', role: 'user', content: 'Fix retry loop', timestamp: 1 } as unknown as AgentMessage;
    const makeStep = (idx: number, toolText = `ok step ${idx}`): [AgentMessage, AgentMessage] => [
      {
        id: `a_${idx}`,
        role: 'assistant',
        api: 'anthropic-messages',
        provider: 'minimax',
        model: 'MiniMax-M3.1-Flash',
        stopReason: 'toolUse',
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: 'toolCall', id: `tc_${idx}`, name: 'Edit', arguments: { path: 'retry.ts' } }],
        timestamp: idx * 2,
      } as unknown as AgentMessage,
      {
        id: `t_${idx}`,
        role: 'toolResult',
        toolCallId: `tc_${idx}`,
        toolName: 'Edit',
        content: [{ type: 'text', text: toolText }],
        isError: true,
        timestamp: idx * 2 + 1,
      } as unknown as AgentMessage,
    ];
    const finalReply: AssistantMessage = {
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      stopReason: 'stop',
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'text', text: 'All done.' }],
      timestamp: 99,
    };

    // Turn 1: Even with multiple Edit calls + error toolResults, Thinker did NOT raise need_advisor -> ZERO M4 calls (zero heuristics)!
    const turn1 = hooks({
      sessionId: 'sess-tg-quiet',
      turnId: 'turn-1',
      advisor: binding,
      canAppend: () => true,
    } as never);
    const msgs1: AgentMessage[] = [u1, ...makeStep(1), ...makeStep(2), ...makeStep(3)];
    await turn1.beforeLlmCall?.[0]?.({
      sessionId: 'sess-tg-quiet',
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'HUGE_WORKER_SYSTEM_PROMPT',
      tools: [],
      messages: msgs1,
      canonicalMessages: msgs1,
    } as unknown as PiBeforeLlmCallHookInput);
    const after1 = await turn1.afterLlmCall?.[0]?.({
      sessionId: 'sess-tg-quiet',
      turnId: 'turn-1',
      message: finalReply,
      messages: [...msgs1, finalReply],
    } as never);
    expect(after1).toBeUndefined();
    expect(transcripts).toHaveLength(0);

    // Turn 2: Thinker raises need_advisor mid-work -> fires ONCE with advisor_question & compactPayload (omits bulky <system_prompt>, truncates huge toolResult)!
    const turn2 = hooks({
      sessionId: 'sess-tg-mid',
      turnId: 'turn-2',
      advisor: binding,
      canAppend: () => true,
    } as never);
    pending = { question: 'Worker retried Edit on retry.ts twice without fixing TimeoutError.' };
    const hugeToolOutput = `HEAD_INFO_${'x'.repeat(6_000)}_TAIL_TIMEOUT_ERROR`;
    const msgs2: AgentMessage[] = [u1, ...makeStep(1, hugeToolOutput)];
    const midDecision = await turn2.beforeLlmCall?.[0]?.({
      sessionId: 'sess-tg-mid',
      turnId: 'turn-2',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'HUGE_WORKER_SYSTEM_PROMPT_SHOULD_BE_OMITTED',
      tools: [],
      messages: msgs2,
      canonicalMessages: msgs2,
    } as unknown as PiBeforeLlmCallHookInput);
    expect(midDecision).toMatchObject({ type: 'appendMessage', reason: 'advisor_review' });
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]).toContain('Worker retried Edit on retry.ts twice without fixing TimeoutError.');
    expect(transcripts[0]).not.toContain('HUGE_WORKER_SYSTEM_PROMPT_SHOULD_BE_OMITTED');
    expect(transcripts[0]).toContain('HEAD_INFO_');
    expect(transcripts[0]).toContain('_TAIL_TIMEOUT_ERROR');
    expect(transcripts[0]).toContain('...[truncated ');

    // Subsequent step without a new need_advisor signal does NOT re-fire!
    const msgs2Next: AgentMessage[] = [...msgs2, ...makeStep(2)];
    const midDecision2 = await turn2.beforeLlmCall?.[0]?.({
      sessionId: 'sess-tg-mid',
      turnId: 'turn-2',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'sys',
      tools: [],
      messages: msgs2Next,
      canonicalMessages: msgs2Next,
    } as unknown as PiBeforeLlmCallHookInput);
    expect(midDecision2).toBeUndefined();
    expect(transcripts).toHaveLength(1);

    // Pre-delivery: fires ONLY if Thinker raised need_advisor right before final reply, and max 1 per turn!
    pending = { question: 'Verify final patch handles retry=0 edge case.' };
    const finalDecision1 = await turn2.afterLlmCall?.[0]?.({
      sessionId: 'sess-tg-mid',
      turnId: 'turn-2',
      message: finalReply,
      messages: [...msgs2Next, finalReply],
    } as never);
    expect(finalDecision1).toMatchObject({ type: 'followUp', reason: 'advisor_review' });
    expect(transcripts).toHaveLength(2);
    expect(transcripts[1]).toContain('Verify final patch handles retry=0 edge case.');

    // Even if Thinker raises another need_advisor after followUp, pre-delivery is capped at 1 per turn!
    pending = { question: 'Second final review should be capped.' };
    const finalDecision2 = await turn2.afterLlmCall?.[0]?.({
      sessionId: 'sess-tg-mid',
      turnId: 'turn-2',
      message: finalReply,
      messages: [...msgs2Next, finalReply],
    } as never);
    expect(finalDecision2).toBeUndefined();
    expect(transcripts).toHaveLength(2);
  });

  it('proactive mode uses rewrite-proof step counting across Thinker replaceMessages and caps final review at 1 per turn', async () => {
    let advisorCalls = 0;
    const advisorReply: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Double check edge case.' }],
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M4',
      usage: {
        input: 100,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 120,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 10,
    };

    const hooks = createAdvisorReviewHooks({
      resolveModel: async () => ({
        agentConfig: {},
        llm: {
          model: fakeModel('MiniMax-M4'),
          streamFn: (() => {
            advisorCalls += 1;
            return {
              async *[Symbol.asyncIterator]() {},
              result: async () => advisorReply,
            };
          }) as never,
        } as never,
      }),
      buildPayloadTransform: () => undefined,
    });

    const binding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      mode: 'proactive',
      reviewEverySteps: 3,
    };
    const turnHooks = hooks({
      sessionId: 'sess-proactive-rw',
      turnId: 'turn-1',
      advisor: binding,
      canAppend: () => true,
    } as never);

    const u1 = { id: 'u1', role: 'user', content: 'Refactor', timestamp: 1 } as unknown as AgentMessage;
    const rewriteMsg = {
      role: 'custom',
      customType: 'context_rewrite',
      content: '<structured-context-rewrite>folded</structured-context-rewrite>',
      display: false,
      timestamp: 50,
    } as unknown as AgentMessage;
    const makeStep = (idx: number): [AgentMessage, AgentMessage] => [
      {
        id: `a_${idx}`,
        role: 'assistant',
        api: 'anthropic-messages',
        provider: 'minimax',
        model: 'MiniMax-M3.1-Flash',
        stopReason: 'toolUse',
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: 'toolCall', id: `tc_${idx}`, name: 'Read', arguments: {} }],
        timestamp: idx * 2,
      } as unknown as AgentMessage,
      {
        id: `t_${idx}`,
        role: 'toolResult',
        toolCallId: `tc_${idx}`,
        toolName: 'Read',
        content: [{ type: 'text', text: `res ${idx}` }],
        timestamp: idx * 2 + 1,
      } as unknown as AgentMessage,
    ];
    const callBefore = (msgs: AgentMessage[]) =>
      turnHooks.beforeLlmCall?.[0]?.({
        sessionId: 'sess-proactive-rw',
        turnId: 'turn-1',
        phase: 'iteration',
        model: fakeModel(),
        systemPrompt: 'sys',
        tools: [],
        messages: msgs,
        canonicalMessages: msgs,
      } as unknown as PiBeforeLlmCallHookInput);

    // Steps 1 & 2: below interval 3
    expect(await callBefore([u1, ...makeStep(1)])).toBeUndefined();
    expect(await callBefore([u1, ...makeStep(1), ...makeStep(2)])).toBeUndefined();
    expect(advisorCalls).toBe(0);

    // Thinker rewrites messages before Step 3, dropping Steps 1 & 2 from canonicalMessages!
    // History only sees 1 step, yet rewrite-proof counter knows 3 steps elapsed -> FIRES on Step 3!
    const step3Decision = await callBefore([u1, rewriteMsg, ...makeStep(3)]);
    expect(step3Decision).toMatchObject({ type: 'appendMessage', reason: 'advisor_review' });
    expect(advisorCalls).toBe(1);

    // Thinker rewrites again before Step 4 and drops the `<advisor-review>` marker while keeping 4 raw assistant steps!
    // Must NOT falsely double-trigger on Step 4 (only 1 step elapsed since Review #1)!
    const step4Decision = await callBefore([
      u1,
      rewriteMsg,
      ...makeStep(1),
      ...makeStep(2),
      ...makeStep(3),
      ...makeStep(4),
    ]);
    expect(step4Decision).toBeUndefined();
    expect(advisorCalls).toBe(1);

    // Final reply #1 after Step 4 -> fires pre-delivery review ONCE!
    const finalReply: AssistantMessage = {
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      stopReason: 'stop',
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'text', text: 'Done v1.' }],
      timestamp: 99,
    };
    const final1 = await turnHooks.afterLlmCall?.[0]?.({
      sessionId: 'sess-proactive-rw',
      turnId: 'turn-1',
      message: finalReply,
      messages: [u1, rewriteMsg, ...makeStep(4), finalReply],
    } as never);
    expect(final1).toMatchObject({ type: 'followUp', reason: 'advisor_review' });
    expect(advisorCalls).toBe(2);

    // Worker does Step 5 and emits Final reply #2 -> capped at max 1 final review per turn!
    expect(await callBefore([u1, rewriteMsg, ...makeStep(5)])).toBeUndefined();
    const final2 = await turnHooks.afterLlmCall?.[0]?.({
      sessionId: 'sess-proactive-rw',
      turnId: 'turn-1',
      message: finalReply,
      messages: [u1, rewriteMsg, ...makeStep(5), finalReply],
    } as never);
    expect(final2).toBeUndefined();
    expect(advisorCalls).toBe(2);
  });
});
