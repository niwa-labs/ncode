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
import {
  ADVISOR_SYSTEM_PROMPT_GUIDANCE,
  AdvisorCaptureStore,
  DUAL_ADVISOR_SYSTEM_PROMPT_GUIDANCE,
  buildAdvisorMaterial,
  createAdvisorExtension,
  resolveAdvisorSourceMessages,
} from './advisor-capture.js';
import { createAdvisorCommitGateExtension } from './advisor-commit-gate.js';
import { AdvisorCoordinationGuard } from './advisor-coordination.js';
import { createAdvisorReviewHooks } from './advisor-review.js';
import {
  EVIDENCE_ADVISOR_SYSTEM_PROMPT,
  createAdvisorTool,
  parseAdvisorVerdict,
  runAdvisorConsultation,
} from './advisor-tool.js';
import { createAgentRuntime } from '@mavis/agent-runtime';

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

    // 6. Per-session `advisorMode: 'dual'` with `advisorSource: 'brief'` & `advisorCooldownSteps: 7` exposes advisor tool!
    strategyRegistry.set('sess-dual', {
      advisorMode: 'dual',
      advisorModel: 'custom_provider:test/advisor-m4',
      advisorSource: 'brief',
      advisorCooldownSteps: 7,
    });
    const dualPrep = await prepareForSession('sess-dual', false);
    expect(dualPrep.advisor).toMatchObject({
      providerId: 'custom_provider:test',
      modelId: 'advisor-m4',
      mode: 'dual',
      source: 'brief',
      cooldownSteps: 7,
    });
    expect(dualPrep.advisor?.reviewEverySteps).toBeUndefined();
    expect(readAdvisorToolBinding(dualPrep.advisor)).toMatchObject({
      mode: 'dual',
      source: 'brief',
      cooldownSteps: 7,
    });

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

  it('dual mode coordinates Worker advisor() tool and Thinker promote_level via shared AdvisorCoordinationGuard, clears stale escalations, and injects economy dual prompt', async () => {
    // 1. System prompt injection: tool keeps original guidance, dual injects economy DUAL_ADVISOR_SYSTEM_PROMPT_GUIDANCE
    const runtime = await createAgentRuntime({
      base: [createAdvisorExtension(new AdvisorCaptureStore())],
    });
    const dualBinding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      mode: 'dual',
      source: 'brief',
      cooldownSteps: 3,
    };
    const toolAssembly = await runtime.assembleTurn({
      sessionId: 'sess-prompt-tool',
      turnId: 't1',
      agentName: 'mavis',
      workspaceDir: '/tmp',
      agentConfig: { advisor: { ...dualBinding, mode: 'tool' } },
      model: {},
      history: [],
      userInput: { text: 'Inspect' },
      sendsUserMessage: true,
    });
    const dualAssembly = await runtime.assembleTurn({
      sessionId: 'sess-prompt-dual',
      turnId: 't1',
      agentName: 'mavis',
      workspaceDir: '/tmp',
      agentConfig: { advisor: dualBinding },
      model: {},
      history: [],
      userInput: { text: 'Inspect' },
      sendsUserMessage: true,
    });
    expect(toolAssembly.systemPromptPrefix).toContain('Call advisor BEFORE substantive work');
    // Under domain-native triage, `dual` defaults to upstream ADVISOR_SYSTEM_PROMPT_GUIDANCE and supports calm via env.
    expect(dualAssembly.systemPromptPrefix).toBe(ADVISOR_SYSTEM_PROMPT_GUIDANCE);
    const prevDualPrompt = process.env.NCODE_ADVISOR_DUAL_PROMPT;
    const prevTriagePrompt = process.env.NCODE_ADVISOR_TRIAGE_PROMPT;
    process.env.NCODE_ADVISOR_DUAL_PROMPT = 'calm';
    process.env.NCODE_ADVISOR_TRIAGE_PROMPT = 'calm';
    try {
      const calmDualAssembly = await runtime.assembleTurn({
        sessionId: 'sess-prompt-dual-calm',
        turnId: 't1',
        agentName: 'mavis',
        workspaceDir: '/tmp',
        agentConfig: { advisor: dualBinding },
        model: {},
        history: [],
        userInput: { text: 'Inspect' },
        sendsUserMessage: true,
      });
      const calmTriageAssembly = await runtime.assembleTurn({
        sessionId: 'sess-prompt-triage-calm',
        turnId: 't1',
        agentName: 'mavis',
        workspaceDir: '/tmp',
        agentConfig: { advisor: { ...dualBinding, mode: 'triage' } },
        model: {},
        history: [],
        userInput: { text: 'Inspect' },
        sendsUserMessage: true,
      });
      expect(calmDualAssembly.systemPromptPrefix).toBe(DUAL_ADVISOR_SYSTEM_PROMPT_GUIDANCE);
      expect(calmDualAssembly.systemPromptPrefix).toContain('Do NOT call advisor during routine');
      expect(calmTriageAssembly.systemPromptPrefix).toBe(DUAL_ADVISOR_SYSTEM_PROMPT_GUIDANCE);
    } finally {
      if (prevDualPrompt === undefined) delete process.env.NCODE_ADVISOR_DUAL_PROMPT;
      else process.env.NCODE_ADVISOR_DUAL_PROMPT = prevDualPrompt;
      if (prevTriagePrompt === undefined) delete process.env.NCODE_ADVISOR_TRIAGE_PROMPT;
      else process.env.NCODE_ADVISOR_TRIAGE_PROMPT = prevTriagePrompt;
    }

    // 2. Shared AdvisorCoordinationGuard anti-duplicate checks across Worker advisor() and Thinker promote_level
    const guard = new AdvisorCoordinationGuard();
    const structurer = new ContextStructurerSessionManager({ stateDir: '/tmp/nonexistent-dual' });
    const captures = new AdvisorCaptureStore();
    const transcripts: string[] = [];
    const clearSpy = vi.fn((sessionId: string) => structurer.clearPendingAdvisorRequest(sessionId));

    const advisorReply: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Verify deadlock ordering in lock.ts:44.' }],
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M4',
      usage: {
        input: 300,
        output: 40,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 340,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 10,
    };

    const resolveModel = async () => ({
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
    });

    const advisorTool = createAdvisorTool({
      captures,
      coordinationGuard: guard,
      clearPendingAdvisorRequest: clearSpy,
      resolveModel,
      buildPayloadTransform: () => undefined,
    });
    const reviewHooks = createAdvisorReviewHooks({
      coordinationGuard: guard,
      consumePendingAdvisorRequest: (id) => structurer.consumePendingAdvisorRequest(id),
      resolveModel,
      buildPayloadTransform: () => undefined,
    });

    const sessionId = 'sess-dual-coord';
    const turnHooks = reviewHooks({
      sessionId,
      turnId: 'turn-1',
      advisor: dualBinding,
      canAppend: () => true,
    } as never);

    const u1 = { id: 'u1', role: 'user', content: 'Fix lock deadlock', timestamp: 1 } as unknown as AgentMessage;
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
        content: [{ type: 'text', text: `step ${idx}` }],
        timestamp: idx * 2 + 1,
      } as unknown as AgentMessage,
    ];

    const queuePromote = (question: string) => {
      (structurer as unknown as {
        recordPendingAdvisorRequestFromPromoteLevel: (
          id: string,
          parsed: Record<string, unknown>,
          flushCount: number,
        ) => void;
      }).recordPendingAdvisorRequestFromPromoteLevel(
        sessionId,
        {
          promotion_kind: 'stage_gate',
          from_stage: 'S1 Diagnosis',
          to_stage: 'S2 Code Edit',
          hypothesis_or_plan: 'Acquire lock before reading cursor',
          verified_facts: ['lock.ts:44 unlocked read'],
          failed_or_blocked: ['Naive retry failed'],
          advisor_question: question,
        },
        1,
      );
    };

    const callWorkerAdvisorTool = async (callId: string) => {
      captures.observePrepared({
        sessionId,
        turnId: 'turn-1',
        systemPrompt: 'BULKY_SYSTEM_PROMPT',
        messages: [u1, ...makeStep(1)],
        model: fakeModel(),
        tools: [],
      } as never);
      captures.captureCall({
        sessionId,
        turnId: 'turn-1',
        toolCallId: callId,
        assistantMessage: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: callId, name: 'advisor', arguments: {} }],
          api: 'anthropic-messages',
          provider: 'minimax',
          model: 'MiniMax-M3.1-Flash',
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'toolUse',
          timestamp: 99,
        },
        binding: dualBinding,
      });
      return await advisorTool.impl.execute(
        { sessionId, turnId: 'turn-1', toolCallId: callId } as never,
        {},
      );
    };

    // Case A: Thinker promotes at step 1 -> M4 fires with rich formatted promotion brief!
    queuePromote('Check mutex ordering before editing lock.ts.');
    const promoteDecision = await turnHooks.beforeLlmCall?.[0]?.({
      sessionId,
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'sys',
      tools: [],
      messages: [u1, ...makeStep(1)],
      canonicalMessages: [u1, ...makeStep(1)],
    } as unknown as PiBeforeLlmCallHookInput);
    expect(promoteDecision).toMatchObject({ type: 'appendMessage', reason: 'advisor_review' });
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]).toContain('stage_gate: S1 Diagnosis -> S2 Code Edit');
    expect(transcripts[0]).toContain('Acquire lock before reading cursor');
    expect(transcripts[0]).toContain('lock.ts:44 unlocked read');
    expect(transcripts[0]).toContain('Naive retry failed');
    expect(transcripts[0]).toContain('Check mutex ordering before editing lock.ts.');

    // Case B: Worker immediately calls advisor() -> suppressed by cooldown (zero M4 tokens, non-error ToolResult)!
    const suppressedWorker = await callWorkerAdvisorTool('adv-dup-1');
    expect(suppressedWorker.isError).toBeUndefined();
    expect(suppressedWorker.text).toContain('cooldown is 3 steps');
    expect(suppressedWorker.details).toMatchObject({
      outcome: 'suppressed',
      reason: 'cooldown',
      inputTokens: 0,
      outputTokens: 0,
      lastSource: 'thinker_promotion',
    });
    expect(transcripts).toHaveLength(1); // Zero extra M4 calls!

    // Case C: Advance 3 Worker steps -> cooldown expires -> Worker advisor() succeeds and clears any stale queued Thinker escalation!
    for (const stepNum of [2, 3, 4]) {
      await turnHooks.beforeLlmCall?.[0]?.({
        sessionId,
        turnId: 'turn-1',
        phase: 'iteration',
        model: fakeModel(),
        systemPrompt: 'sys',
        tools: [],
        messages: [u1, ...makeStep(stepNum)],
        canonicalMessages: [u1, ...makeStep(stepNum)],
      } as unknown as PiBeforeLlmCallHookInput);
    }
    queuePromote('Stale Thinker escalation that Worker supersedes');
    const allowedWorker = await callWorkerAdvisorTool('adv-allowed-2');
    expect(allowedWorker.isError).toBeUndefined();
    expect(allowedWorker.text).toContain('Verify deadlock ordering');
    expect(clearSpy).toHaveBeenCalledWith(sessionId);
    expect(structurer.consumePendingAdvisorRequest(sessionId)).toBeUndefined();
    expect(transcripts).toHaveLength(2);

    // Case D: Thinker queues a new promote_level 1 step after Worker advisor() -> suppressed by cooldown (zero M4 tokens)!
    queuePromote('Too-soon Thinker promotion right after Worker tool call');
    const suppressedThinker = await turnHooks.beforeLlmCall?.[0]?.({
      sessionId,
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'sys',
      tools: [],
      messages: [u1, ...makeStep(5)],
      canonicalMessages: [u1, ...makeStep(5)],
    } as unknown as PiBeforeLlmCallHookInput);
    expect(suppressedThinker).toBeUndefined();
    expect(transcripts).toHaveLength(2);

    // Case E: Concurrent in_flight guard blocks overlapping acquires until complete()
    const g2 = new AdvisorCoordinationGuard();
    expect(g2.tryAcquire('s-inflight', 'worker_tool', 5)).toEqual({ allowed: true });
    expect(g2.tryAcquire('s-inflight', 'thinker_promotion', 5)).toEqual({
      allowed: false,
      reason: 'in_flight',
      lastSource: 'worker_tool',
    });
    g2.complete('s-inflight', 'worker_tool', false); // cancelled/stopped does not trigger cooldown
    expect(g2.tryAcquire('s-inflight', 'thinker_promotion', 5)).toEqual({ allowed: true });
    g2.complete('s-inflight', 'thinker_promotion', true);
    expect(g2.tryAcquire('s-inflight', 'worker_tool', 5)).toEqual({
      allowed: false,
      reason: 'cooldown',
      stepsSinceLast: 0,
      lastSource: 'thinker_promotion',
    });
  });

  it('brief advisor source keeps original task + Thinker structured state + last 6 visible messages without duplicating task and sets compactPayload + briefPayload', () => {
    const reminderNoise = {
      id: 'rem0',
      role: 'user',
      content: '<system-reminder>Deferred tool catalog noise</system-reminder>',
      timestamp: 0,
    } as unknown as AgentMessage;
    const u1 = {
      id: 'u1',
      role: 'user',
      content: 'ORIGINAL_TASK: fix SQLite timeout under load',
      timestamp: 1,
    } as unknown as AgentMessage;
    const rewriteMsg = {
      role: 'custom',
      customType: 'context_rewrite',
      content: '<structured-context-rewrite>Fallback context rewrite summary</structured-context-rewrite>',
      display: false,
      timestamp: 2,
    } as unknown as AgentMessage;
    const hiddenStage = {
      role: 'custom',
      customType: 'context_stage_plan',
      content: '<stage-plan>hidden</stage-plan>',
      display: false,
      timestamp: 3,
    } as unknown as AgentMessage;

    const makeRound = (idx: number): [AgentMessage, AgentMessage] => [
      {
        id: `a_${idx}`,
        role: 'assistant',
        api: 'anthropic-messages',
        provider: 'minimax',
        model: 'MiniMax-M3.1-Flash',
        stopReason: 'toolUse',
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: 'toolCall', id: `tc_${idx}`, name: 'Read', arguments: { idx } }],
        timestamp: 10 + idx * 2,
      } as unknown as AgentMessage,
      {
        id: `t_${idx}`,
        role: 'toolResult',
        toolCallId: `tc_${idx}`,
        toolName: 'Read',
        content: [{ type: 'text', text: `ROUND_RESULT_${idx}` }],
        timestamp: 11 + idx * 2,
      } as unknown as AgentMessage,
    ];

    const workerMessages: AgentMessage[] = [
      reminderNoise,
      u1,
      rewriteMsg,
      hiddenStage,
      ...makeRound(1),
      ...makeRound(2),
      ...makeRound(3),
      ...makeRound(4),
      ...makeRound(5),
    ];

    const briefBinding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      mode: 'dual',
      source: 'brief',
    };

    // 1. With Thinker structuredStateHeader -> [u1, <system-reminder>(header), ...last 6 visible (rounds 3,4,5)]
    const briefWithThinker = resolveAdvisorSourceMessages({
      sessionId: 'sess-brief',
      workerMessages,
      binding: briefBinding,
      getThinkerRawStream: () => ({
        messages: workerMessages,
        structuredStateHeader: '<thinker-structured-state>\nStages: S1 Diagnosis (done 100%)\n</thinker-structured-state>',
        turnBlockCount: 1,
        flushCount: 1,
      }),
    });
    expect(briefWithThinker).toHaveLength(1 + 1 + 6);
    expect(briefWithThinker[0]).toBe(u1);
    expect(String((briefWithThinker[1] as unknown as Record<string, unknown>).content)).toContain(
      '<thinker-structured-state>',
    );
    const serialized = JSON.stringify(briefWithThinker);
    expect(serialized).toContain('ORIGINAL_TASK');
    expect(serialized).not.toContain('Deferred tool catalog noise');
    expect(serialized).not.toContain('ROUND_RESULT_1');
    expect(serialized).not.toContain('ROUND_RESULT_2');
    expect(serialized).toContain('ROUND_RESULT_3');
    expect(serialized).toContain('ROUND_RESULT_4');
    expect(serialized).toContain('ROUND_RESULT_5');

    // 2. Without Thinker raw stream -> falls back cleanly to latest context_rewrite block in workerMessages
    const briefWithRewriteFallback = resolveAdvisorSourceMessages({
      sessionId: 'sess-brief-fallback',
      workerMessages,
      binding: briefBinding,
    });
    expect(briefWithRewriteFallback).toHaveLength(1 + 1 + 6);
    expect(
      String((briefWithRewriteFallback[1] as unknown as Record<string, unknown>).content),
    ).toContain('Fallback context rewrite summary');

    // 3. Short conversation (< 6 messages): never duplicates first user message!
    const shortBrief = resolveAdvisorSourceMessages({
      sessionId: 'sess-brief-short',
      workerMessages: [u1, ...makeRound(1)],
      binding: briefBinding,
    });
    expect(shortBrief).toHaveLength(3);
    expect(shortBrief.filter((m) => m === u1)).toHaveLength(1);

    // 4. buildAdvisorMaterial sets compactPayload + briefPayload for brief, and compactPayload for dual/thinker_gated/worker
    const briefMaterial = buildAdvisorMaterial({
      systemPrompt: 'sys',
      messages: briefWithThinker,
      model: fakeModel(),
      tools: [],
      binding: briefBinding,
    });
    expect(briefMaterial.compactPayload).toBe(true);
    expect(briefMaterial.briefPayload).toBe(true);

    const dualAutoMaterial = buildAdvisorMaterial({
      systemPrompt: 'sys',
      messages: [u1],
      model: fakeModel(),
      tools: [],
      binding: { ...briefBinding, source: 'auto' },
    });
    expect(dualAutoMaterial.compactPayload).toBe(true);
    expect(dualAutoMaterial.briefPayload).toBeUndefined();
  });

  it('parses Answer-Mode verdicts and enforces coverage-based semantic dedupe on AdvisorCoordinationGuard', () => {
    expect(parseAdvisorVerdict('VERDICT: proceed\nAll invariants covered.')).toBe('proceed');
    expect(parseAdvisorVerdict('**VERDICT: revise**\nFix lock order in queue.ts:42.')).toBe('revise');
    expect(parseAdvisorVerdict('  VERDICT: wrong_track\nWrong module.')).toBe('wrong_track');
    expect(parseAdvisorVerdict('Looks good to me')).toBe('unknown');

    const guard = new AdvisorCoordinationGuard();
    expect(
      guard.tryAcquire('sess-cov', 'worker_tool', {
        cooldownSteps: 0,
        currentEvidenceOrdinal: 4,
        decisionKey: 'triage',
      }),
    ).toEqual({ allowed: true });
    guard.complete('sess-cov', 'worker_tool', true, {
      evidenceOrdinal: 4,
      decisionKey: 'triage',
      adviceText: 'VERDICT: proceed\nLock order verified.',
      verdict: 'proceed',
    });

    // Same evidence ordinal & same (or omitted) decisionKey -> coverage_duplicate with cachedAdvice!
    expect(
      guard.tryAcquire('sess-cov', 'commit_gate', {
        cooldownSteps: 0,
        currentEvidenceOrdinal: 4,
      }),
    ).toEqual({
      allowed: false,
      reason: 'coverage_duplicate',
      lastSource: 'worker_tool',
      lastEvidenceOrdinal: 4,
      lastDecisionKey: 'triage',
      lastVerdict: 'proceed',
      cachedAdvice: 'VERDICT: proceed\nLock order verified.',
    });

    // New evidence ordinal (5 > 4) -> allowed even with cooldownSteps: 0!
    expect(
      guard.tryAcquire('sess-cov', 'commit_gate', {
        cooldownSteps: 0,
        currentEvidenceOrdinal: 5,
      }),
    ).toEqual({ allowed: true });
  });

  it('Mode A (triage): returns 0-token grounding receipt for verified observed answer_check, escalates inferred/stuck/failed-quote/gaps to M4 with evidence brief, and never clears pending Thinker requests before tryAcquire succeeds', async () => {
    const structurer = new ContextStructurerSessionManager({ stateDir: '/tmp/nonexistent-triage' });
    const sessionId = 'sess-mode-triage';
    const u1 = { id: 'u1', role: 'user', content: 'What is MAX_WORKERS in pool.ts?', timestamp: 1 } as unknown as AgentMessage;
    const a1 = {
      id: 'a1',
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      stopReason: 'toolUse',
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'toolCall', id: 'tc-pool', name: 'read', arguments: { file_path: 'src/pool.ts' } }],
      timestamp: 2,
    } as unknown as AgentMessage;
    const t1 = {
      id: 't1',
      role: 'toolResult',
      toolCallId: 'tc-pool',
      toolName: 'read',
      content: [{ type: 'text', text: 'export const MAX_WORKERS = 16;' }],
      timestamp: 3,
    } as unknown as AgentMessage;
    structurer.recordRawWorkerMessages(sessionId, [u1, a1, t1]);

    const m4Calls: Array<{ systemPrompt: string; userContent: string }> = [];
    const resolveModel = async () => ({
      agentConfig: {},
      llm: {
        model: fakeModel('MiniMax-M4'),
        streamFn: ((_m: unknown, ctx: { systemPrompt?: string; messages: Array<{ role?: string; content?: unknown }> }) => {
          const sys = ctx.systemPrompt ?? String(ctx.messages.find((m) => m.role === 'system')?.content ?? '');
          const usr = JSON.stringify(ctx.messages.find((m) => m.role === 'user')?.content ?? '');
          m4Calls.push({ systemPrompt: sys, userContent: usr });
          const reply: AssistantMessage = {
            role: 'assistant',
            content: [{ type: 'text', text: 'VERDICT: revise\nVerify pool.ts:16 worker cap under burst.\nCHECK: rg MAX_WORKERS src/' }],
            api: 'anthropic-messages',
            provider: 'minimax',
            model: 'MiniMax-M4',
            usage: {
              input: 200,
              output: 30,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 230,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp: Date.now(),
          };
          return {
            async *[Symbol.asyncIterator]() {},
            result: async () => reply,
          };
        }) as never,
      } as never,
    });

    const guard = new AdvisorCoordinationGuard();
    const captures = new AdvisorCaptureStore();
    const clearSpy = vi.fn();
    let nextProjection: {
      kind: 'answer_check' | 'plan_check' | 'stuck';
      question: string;
      claims: Array<{ statement: string; basis: 'observed' | 'inferred'; evidence: Array<{ step: string; quote: string }> }>;
      gaps: string[];
    } = {
      kind: 'answer_check',
      question: 'Confirm MAX_WORKERS is 16.',
      claims: [
        {
          statement: 'MAX_WORKERS is 16 in src/pool.ts',
          basis: 'observed',
          evidence: [{ step: 'E1', quote: 'export const MAX_WORKERS = 16;' }],
        },
      ],
      gaps: [],
    };

    const triageBinding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      mode: 'triage',
      source: 'evidence',
      cooldownSteps: 0,
    };

    const advisorTool = createAdvisorTool({
      captures,
      coordinationGuard: guard,
      clearPendingAdvisorRequest: clearSpy,
      observeRawWorkerMessages: (id, msgs) => structurer.recordRawWorkerMessages(id, msgs),
      getMaxEvidenceOrdinal: (id) => structurer.getMaxEvidenceOrdinal(id),
      verifyEvidenceQuote: (id, step, quote, mode) => structurer.verifyEvidenceQuote(id, step, quote, mode),
      buildEvidenceBriefPacket: (id, input) => structurer.buildEvidenceBriefPacket(id, input),
      runThinkerPrepareReview: async () => ({
        projection: nextProjection,
        latencyMs: 12,
        inputTokens: 80,
        outputTokens: 30,
      }),
      resolveModel,
      buildPayloadTransform: () => undefined,
    });

    const invokeTriage = async (
      callId: string,
      messages: AgentMessage[] = [u1, a1, t1],
      bindingOverride: ResolvedAdvisorModel = triageBinding,
    ) => {
      captures.observePrepared({
        sessionId,
        turnId: 'turn-1',
        systemPrompt: 'sys',
        messages,
        model: fakeModel(),
        tools: [],
      } as never);
      captures.captureCall({
        sessionId,
        turnId: 'turn-1',
        toolCallId: callId,
        assistantMessage: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'MAX_WORKERS is 16.' },
            { type: 'toolCall', id: callId, name: 'advisor', arguments: {} },
          ],
          api: 'anthropic-messages',
          provider: 'minimax',
          model: 'MiniMax-M3.1-Flash',
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        },
        binding: bindingOverride,
      });
      return await advisorTool.impl.execute({ sessionId, turnId: 'turn-1', toolCallId: callId } as never, {});
    };

    // 1. Verified observed answer_check with zero gaps -> 0-token grounding receipt, ZERO M4 calls!
    const receipt = await invokeTriage('triage-1');
    expect(receipt.isError).toBeUndefined();
    expect(receipt.text).toContain('VERDICT: proceed');
    expect(receipt.text).toContain('E1');
    expect(receipt.details).toMatchObject({
      outcome: 'triage_grounded',
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(m4Calls).toHaveLength(0);

    // 2. Fabricated quote / inferred claim / gaps -> escalates to M4 with evidence packet & Answer-Mode prompt!
    nextProjection = {
      kind: 'answer_check',
      question: 'Is burst cap handled?',
      claims: [
        {
          statement: 'Burst cap defaults to 32',
          basis: 'observed',
          evidence: [{ step: 'E1', quote: 'export const BURST_CAP = 32;' }], // fabricated quote!
        },
      ],
      gaps: ['Did not check burst handler'],
    };
    const dualEvidenceBinding: ResolvedAdvisorModel = { ...triageBinding, mode: 'dual' };
    const escalated = await invokeTriage('triage-2', [u1, a1, t1], dualEvidenceBinding);
    expect(escalated.isError).toBeUndefined();
    expect(escalated.text).toContain('VERDICT: revise');
    expect(m4Calls).toHaveLength(1);
    expect(m4Calls[0]?.systemPrompt).toBe(EVIDENCE_ADVISOR_SYSTEM_PROMPT);
    expect(m4Calls[0]?.userContent).toContain('export const MAX_WORKERS = 16;');
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // 3. CRITICAL FIX: when guard rejects acquire (e.g. coverage_duplicate), clearPendingAdvisorRequest MUST NOT be called!
    clearSpy.mockClear();
    const blocked = await invokeTriage('triage-3', [u1, a1, t1], dualEvidenceBinding);
    expect(blocked.details).toMatchObject({
      outcome: 'suppressed',
      reason: 'coverage_duplicate',
    });
    expect(clearSpy).not.toHaveBeenCalled();
    expect(m4Calls).toHaveLength(1);
  });

  it('Mode B (commit_gate): ignores read-only tools and external /tmp scratch writes, gates first workspace edit with crystallize_plan + M4, blocks once on revise and allows retry, and dedupes via coverage ordinal', async () => {
    const structurer = new ContextStructurerSessionManager({ stateDir: '/tmp/nonexistent-commit-gate' });
    const guard = new AdvisorCoordinationGuard();
    const sessionId = 'sess-commit-gate';
    const workspaceDir = '/tmp/ncode-ws-project';

    const u1 = { id: 'u1', role: 'user', content: 'Fix race in src/lock.ts', timestamp: 1 } as unknown as AgentMessage;
    const a1 = {
      id: 'a1',
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      stopReason: 'toolUse',
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'toolCall', id: 'tc-r1', name: 'read', arguments: { file_path: 'src/lock.ts' } }],
      timestamp: 2,
    } as unknown as AgentMessage;
    const t1 = {
      id: 't1',
      role: 'toolResult',
      toolCallId: 'tc-r1',
      toolName: 'read',
      content: [{ type: 'text', text: 'let locked = false;\nexport function acquire() { locked = true; }' }],
      timestamp: 3,
    } as unknown as AgentMessage;
    structurer.recordRawWorkerMessages(sessionId, [u1, a1, t1]);

    const commitBinding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      mode: 'commit_gate',
      source: 'evidence',
      cooldownSteps: 0,
    };

    let m4VerdictText = 'VERDICT: revise\nCheck re-entrant acquire in src/lock.ts.\nCHECK: rg acquire src/';
    const m4Calls: Array<{ systemPrompt: string; userContent: string }> = [];
    const crystallizeSpy = vi.fn(async () => ({
      plan: {
        root_cause: 'Non-atomic acquire flag',
        affected_symbols: ['acquire'],
        proposed_changes: ['Guard acquire with queue'],
        invariants: ['Single owner at a time'],
        evidence: [{ step: 'E1', quote: 'export function acquire() { locked = true; }' }],
        unverified: ['Re-entrancy callers'],
        question: 'Can acquire be called re-entrantly?',
      },
      latencyMs: 15,
      inputTokens: 100,
      outputTokens: 45,
    }));

    const ext = createAdvisorCommitGateExtension({
      coordinationGuard: guard,
      observeRawWorkerMessages: (id, msgs) => structurer.recordRawWorkerMessages(id, msgs),
      getMaxEvidenceOrdinal: (id) => structurer.getMaxEvidenceOrdinal(id),
      verifyEvidenceQuote: (id, step, quote, mode) => structurer.verifyEvidenceQuote(id, step, quote, mode),
      buildEvidenceBriefPacket: (id, input) => structurer.buildEvidenceBriefPacket(id, input),
      runThinkerCrystallizePlan: crystallizeSpy,
      resolveModel: async () => ({
        agentConfig: {},
        llm: {
          model: fakeModel('MiniMax-M4'),
          streamFn: ((_m: unknown, ctx: { systemPrompt?: string; messages: Array<{ role?: string; content?: unknown }> }) => {
            const sys = ctx.systemPrompt ?? String(ctx.messages.find((m) => m.role === 'system')?.content ?? '');
            const usr = JSON.stringify(ctx.messages.find((m) => m.role === 'user')?.content ?? '');
            m4Calls.push({ systemPrompt: sys, userContent: usr });
            const reply: AssistantMessage = {
              role: 'assistant',
              content: [{ type: 'text', text: m4VerdictText }],
              api: 'anthropic-messages',
              provider: 'minimax',
              model: 'MiniMax-M4',
              usage: { input: 220, output: 35, cacheRead: 0, cacheWrite: 0, totalTokens: 255, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: 'stop',
              timestamp: Date.now(),
            };
            return {
              async *[Symbol.asyncIterator]() {},
              result: async () => reply,
            };
          }) as never,
        } as never,
      }),
      buildPayloadTransform: () => undefined,
      logger: { warn: vi.fn(), info: vi.fn() },
    });

    const hooks = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>();
    await ext.init({
      on: (event: string, fn: (...args: unknown[]) => Promise<unknown> | unknown) => {
        hooks.set(event, fn);
      },
    } as never);

    const turnCtx = {
      sessionId,
      turnId: 'turn-1',
      workspaceDir,
      agentConfig: { advisor: commitBinding },
      history: [u1, a1, t1],
    };
    await hooks.get('on_llm_call_prepared')?.(
      {
        sessionId,
        turnId: 'turn-1',
        systemPrompt: 'sys',
        messages: [u1, a1, t1],
        model: fakeModel(),
        tools: [],
      },
      turnCtx,
    );

    // 1. Read-only tool does NOT trigger
    expect(
      await hooks.get('before_tool_call')?.(
        { toolCall: { id: 'c-read', name: 'read', arguments: { file_path: 'src/lock.ts' } } },
        undefined,
        turnCtx,
      ),
    ).toBeUndefined();
    expect(crystallizeSpy).not.toHaveBeenCalled();

    // 2. External scratch write (/tmp/repro.py outside workspaceDir) does NOT trigger
    expect(
      await hooks.get('before_tool_call')?.(
        { toolCall: { id: 'c-tmp', name: 'write', arguments: { file_path: '/tmp/repro.py', content: 'print(1)' } } },
        undefined,
        turnCtx,
      ),
    ).toBeUndefined();
    expect(crystallizeSpy).not.toHaveBeenCalled();

    // 3. First workspace edit (even though workspaceDir is under /tmp/!) DOES trigger crystallize_plan + M4 and blocks on revise!
    const blocked = await hooks.get('before_tool_call')?.(
      {
        toolCall: {
          id: 'c-edit-1',
          name: 'edit',
          arguments: { file_path: `${workspaceDir}/src/lock.ts`, old_string: 'locked = true', new_string: 'locked = !locked' },
        },
      },
      undefined,
      turnCtx,
    );
    expect(crystallizeSpy).toHaveBeenCalledTimes(1);
    expect(m4Calls).toHaveLength(1);
    expect(m4Calls[0]?.systemPrompt).toBe(EVIDENCE_ADVISOR_SYSTEM_PROMPT);
    expect(m4Calls[0]?.userContent).toContain('Pending Repository Mutation');
    expect(blocked).toMatchObject({
      block: true,
      reason: expect.stringContaining('VERDICT: revise'),
    });

    // 4. Worker's revised retry in the same turn proceeds immediately without infinite blocking (maxPerTurn=1)!
    const retry = await hooks.get('before_tool_call')?.(
      {
        toolCall: {
          id: 'c-edit-2',
          name: 'edit',
          arguments: { file_path: 'src/lock.ts', old_string: 'locked = true', new_string: 'if (!locked) locked = true' },
        },
      },
      undefined,
      turnCtx,
    );
    expect(retry).toBeUndefined();
    expect(m4Calls).toHaveLength(1);

    // 5. Next turn with SAME evidence ordinal E1 -> coverage dedupe skips commit_gate at 0 tokens!
    const turn2Ctx = { ...turnCtx, turnId: 'turn-2' };
    m4VerdictText = 'VERDICT: proceed\nLooks good.';
    const deduped = await hooks.get('before_tool_call')?.(
      {
        toolCall: {
          id: 'c-edit-3',
          name: 'edit',
          arguments: { file_path: 'src/lock.ts', old_string: 'a', new_string: 'b' },
        },
      },
      undefined,
      turn2Ctx,
    );
    expect(deduped).toBeUndefined();
    expect(m4Calls).toHaveLength(1); // Coverage dedupe avoided duplicate M4 call!
  });

  it('Mode C (belief_ledger) & advisor-review early-consume fix: peeks before admitted/tryAcquire, preserves request across cooldown/unadmitted steps, delivers belief_prune with evidence brief, and does not loop on VERDICT: proceed', async () => {
    const structurer = new ContextStructurerSessionManager({ stateDir: '/tmp/nonexistent-belief-review' });
    const guard = new AdvisorCoordinationGuard();
    const sessionId = 'sess-belief-review';
    const u1 = { id: 'u1', role: 'user', content: 'Fix timeout in client.ts', timestamp: 1 } as unknown as AgentMessage;
    const a1 = {
      id: 'a1',
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      stopReason: 'toolUse',
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'toolCall', id: 'tc-cl1', name: 'read', arguments: { file_path: 'src/client.ts' } }],
      timestamp: 2,
    } as unknown as AgentMessage;
    const t1 = {
      id: 't1',
      role: 'toolResult',
      toolCallId: 'tc-cl1',
      toolName: 'read',
      content: [{ type: 'text', text: 'const timeoutMs = 5000; // socket idle timeout' }],
      timestamp: 3,
    } as unknown as AgentMessage;
    structurer.recordRawWorkerMessages(sessionId, [u1, a1, t1]);

    // Queue a belief_prune request directly via manager queue slot
    let pending:
      | {
          readonly triggerKind: 'belief_prune';
          readonly reason: string;
          readonly question: string;
          readonly priorLeadingId: string;
          readonly nextLeadingId: string | null;
          readonly evidenceRefs: readonly { readonly step: string; readonly quote: string }[];
          readonly createdAtMs: number;
          readonly flushCount: number;
        }
      | undefined = {
      triggerKind: 'belief_prune',
      reason: 'Prior leading hypothesis H1 was refuted with no supported replacement.',
      question: 'Which alternative hypothesis explains the timeout?',
      priorLeadingId: 'H1',
      nextLeadingId: null,
      evidenceRefs: [{ step: 'E1', quote: 'const timeoutMs = 5000; // socket idle timeout' }],
      createdAtMs: Date.now(),
      flushCount: 1,
    };

    const m4Calls: Array<{ systemPrompt: string; userContent: string }> = [];
    let nextAdvice = 'VERDICT: revise\nCheck DNS timeout separate from socket idle timeout.\nCHECK: rg timeoutMs src/';
    const reviewHooks = createAdvisorReviewHooks({
      coordinationGuard: guard,
      peekPendingAdvisorRequest: () => pending,
      consumePendingAdvisorRequest: () => {
        const cur = pending;
        pending = undefined;
        return cur;
      },
      observeRawWorkerMessages: (id, msgs) => structurer.recordRawWorkerMessages(id, msgs),
      getMaxEvidenceOrdinal: (id) => structurer.getMaxEvidenceOrdinal(id),
      buildEvidenceBriefPacket: (id, input) => structurer.buildEvidenceBriefPacket(id, input),
      resolveModel: async () => ({
        agentConfig: {},
        llm: {
          model: fakeModel('MiniMax-M4'),
          streamFn: ((_m: unknown, ctx: { systemPrompt?: string; messages: Array<{ role?: string; content?: unknown }> }) => {
            const sys = ctx.systemPrompt ?? String(ctx.messages.find((m) => m.role === 'system')?.content ?? '');
            const usr = JSON.stringify(ctx.messages.find((m) => m.role === 'user')?.content ?? '');
            m4Calls.push({ systemPrompt: sys, userContent: usr });
            const reply: AssistantMessage = {
              role: 'assistant',
              content: [{ type: 'text', text: nextAdvice }],
              api: 'anthropic-messages',
              provider: 'minimax',
              model: 'MiniMax-M4',
              usage: { input: 180, output: 25, cacheRead: 0, cacheWrite: 0, totalTokens: 205, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: 'stop',
              timestamp: Date.now(),
            };
            return {
              async *[Symbol.asyncIterator]() {},
              result: async () => reply,
            };
          }) as never,
        } as never,
      }),
      buildPayloadTransform: () => undefined,
      logger: { warn: vi.fn(), info: vi.fn() },
    });

    const beliefBinding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      mode: 'belief_ledger',
      source: 'evidence',
      cooldownSteps: 0,
    };

    let canAppendAllowed = false;
    const turnHooks = reviewHooks({
      sessionId,
      turnId: 'turn-1',
      advisor: beliefBinding,
      canAppend: () => canAppendAllowed,
    } as never);

    // 1. When canAppend returns false, peek MUST NOT consume the pending request!
    const deniedDecision = await turnHooks.beforeLlmCall?.[0]?.({
      sessionId,
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'sys',
      tools: [],
      messages: [u1, a1, t1],
      canonicalMessages: [u1, a1, t1],
    } as unknown as PiBeforeLlmCallHookInput);
    expect(deniedDecision).toBeUndefined();
    expect(pending).toBeDefined();
    expect(m4Calls).toHaveLength(0);

    // 2. When admitted becomes true, pending request is consumed and delivered with evidence brief + Answer-Mode prompt!
    canAppendAllowed = true;
    const delivered = await turnHooks.beforeLlmCall?.[0]?.({
      sessionId,
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'sys',
      tools: [],
      messages: [u1, a1, t1],
      canonicalMessages: [u1, a1, t1],
    } as unknown as PiBeforeLlmCallHookInput);
    expect(delivered).toMatchObject({ type: 'appendMessage', reason: 'advisor_review' });
    expect(pending).toBeUndefined();
    expect(m4Calls).toHaveLength(1);
    expect(m4Calls[0]?.systemPrompt).toBe(EVIDENCE_ADVISOR_SYSTEM_PROMPT);
    expect(m4Calls[0]?.userContent).toContain('Belief Ledger Prune-on-Refutation Alert');
    expect(m4Calls[0]?.userContent).toContain('const timeoutMs = 5000;');

    // 3. Stale duplicate request at same E1 ordinal is suppressed by coverage_duplicate AND consumed!
    pending = {
      triggerKind: 'belief_prune',
      reason: 'Duplicate alert at same evidence frontier.',
      question: 'Check again?',
      priorLeadingId: 'H1',
      nextLeadingId: null,
      evidenceRefs: [{ step: 'E1', quote: 'const timeoutMs = 5000;' }],
      createdAtMs: Date.now(),
      flushCount: 2,
    };
    const dupDecision = await turnHooks.beforeLlmCall?.[0]?.({
      sessionId,
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'sys',
      tools: [],
      messages: [u1, a1, t1],
      canonicalMessages: [u1, a1, t1],
    } as unknown as PiBeforeLlmCallHookInput);
    expect(dupDecision).toBeUndefined();
    expect(pending).toBeUndefined();
    expect(m4Calls).toHaveLength(1);

    // 4. afterLlmCall with VERDICT: proceed returns undefined (does NOT force rewrite loop)
    nextAdvice = 'VERDICT: proceed\nFinal answer covers the socket timeout fix.';
    const proactiveEvidenceBinding: ResolvedAdvisorModel = {
      ...beliefBinding,
      mode: 'proactive',
      reviewEverySteps: 10,
      source: 'evidence',
    };
    const finalTurnHooks = reviewHooks({
      sessionId: 'sess-final-proceed',
      turnId: 'turn-1',
      advisor: proactiveEvidenceBinding,
      canAppend: () => true,
    } as never);
    await finalTurnHooks.beforeLlmCall?.[0]?.({
      sessionId: 'sess-final-proceed',
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel(),
      systemPrompt: 'sys',
      tools: [],
      messages: [u1, a1, t1],
      canonicalMessages: [u1, a1, t1],
    } as unknown as PiBeforeLlmCallHookInput);
    const finalReplyMsg = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Timeout fixed cleanly.' }],
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: Date.now(),
    } as unknown as AgentMessage;
    const finalDecision = await finalTurnHooks.afterLlmCall?.[0]?.({
      sessionId: 'sess-final-proceed',
      turnId: 'turn-1',
      message: finalReplyMsg,
      messages: [u1, a1, t1, finalReplyMsg],
    } as never);
    expect(finalDecision).toBeUndefined();
    expect(m4Calls).toHaveLength(2);
  });

  it('emits [advisor-lab] JSON lines directly via process.stderr.write across advisor-tool, advisor-commit-gate, and advisor-review when NCODE_ADVISOR_LAB_LOG=1 (even without info logger)', async () => {
    const prevLab = process.env.NCODE_ADVISOR_LAB_LOG;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const parseLabEvents = () =>
      stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((line) => line.startsWith('[advisor-lab] '))
        .map((line) => {
          expect(line.endsWith('\n')).toBe(true);
          return JSON.parse(line.slice('[advisor-lab] '.length).trim()) as Record<string, unknown>;
        });

    const resolveModel = async () => ({
      agentConfig: {},
      llm: {
        model: fakeModel('MiniMax-M4'),
        streamFn: (() => ({
          async *[Symbol.asyncIterator]() {},
          result: async (): Promise<AssistantMessage> => ({
            role: 'assistant',
            content: [{ type: 'text', text: 'VERDICT: proceed\nLooks good.' }],
            api: 'anthropic-messages',
            provider: 'minimax',
            model: 'MiniMax-M4',
            usage: {
              input: 120,
              output: 20,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 140,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp: Date.now(),
          }),
        })) as never,
      } as never,
    });

    const u1 = { id: 'u1', role: 'user', content: 'Check config', timestamp: 1 } as unknown as AgentMessage;
    const a1 = {
      id: 'a1',
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      stopReason: 'toolUse',
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { file_path: 'src/cfg.ts' } }],
      timestamp: 2,
    } as unknown as AgentMessage;
    const t1 = {
      id: 't1',
      role: 'toolResult',
      toolCallId: 'tc1',
      toolName: 'read',
      content: [{ type: 'text', text: 'export const X = 1;' }],
      timestamp: 3,
    } as unknown as AgentMessage;

    try {
      // 0. Silent when NCODE_ADVISOR_LAB_LOG is unset
      delete process.env.NCODE_ADVISOR_LAB_LOG;
      const captures = new AdvisorCaptureStore();
      const toolNoLog = createAdvisorTool({
        captures,
        resolveModel,
        buildPayloadTransform: () => undefined,
        // Intentionally omit info logger (simulating LOG_LEVEL=warn)
        logger: { warn: vi.fn() },
      });
      captures.observePrepared({
        sessionId: 'sess-lab-silent',
        turnId: 'turn-1',
        systemPrompt: 'sys',
        messages: [u1, a1, t1],
        model: fakeModel(),
        tools: [],
      } as never);
      captures.captureCall({
        sessionId: 'sess-lab-silent',
        turnId: 'turn-1',
        toolCallId: 'c0',
        assistantMessage: a1 as unknown as AssistantMessage,
        binding: {
          providerId: 'minimax',
          modelId: 'MiniMax-M4',
          contextWindow: 200_000,
          maxOutputTokens: 16_384,
          mode: 'tool',
        },
      });
      await toolNoLog.impl.execute({ sessionId: 'sess-lab-silent', turnId: 'turn-1', toolCallId: 'c0' } as never, {});
      expect(parseLabEvents()).toHaveLength(0);

      // 1. Enabled: NCODE_ADVISOR_LAB_LOG=1 emits directly to process.stderr.write across all 3 paths!
      process.env.NCODE_ADVISOR_LAB_LOG = '1';
      stderrSpy.mockClear();

      // 1a. advisor-tool (triage_evaluated)
      const structurer = new ContextStructurerSessionManager({ stateDir: '/tmp/nonexistent-lab-stderr' });
      structurer.recordRawWorkerMessages('sess-lab-all', [u1, a1, t1]);
      const tool = createAdvisorTool({
        captures,
        coordinationGuard: new AdvisorCoordinationGuard(),
        observeRawWorkerMessages: (id, msgs) => structurer.recordRawWorkerMessages(id, msgs),
        getMaxEvidenceOrdinal: (id) => structurer.getMaxEvidenceOrdinal(id),
        verifyEvidenceQuote: (id, step, quote, mode) => structurer.verifyEvidenceQuote(id, step, quote, mode),
        buildEvidenceBriefPacket: (id, input) => structurer.buildEvidenceBriefPacket(id, input),
        runThinkerPrepareReview: async () => ({
          projection: {
            kind: 'answer_check',
            question: 'Confirm X',
            claims: [{ statement: 'X is 1', basis: 'observed', evidence: [{ step: 'E1', quote: 'export const X = 1;' }] }],
            gaps: [],
          },
          latencyMs: 5,
          inputTokens: 40,
          outputTokens: 15,
        }),
        resolveModel,
        buildPayloadTransform: () => undefined,
        logger: { warn: vi.fn() },
      });
      captures.observePrepared({
        sessionId: 'sess-lab-all',
        turnId: 'turn-1',
        systemPrompt: 'sys',
        messages: [u1, a1, t1],
        model: fakeModel(),
        tools: [],
      } as never);
      captures.captureCall({
        sessionId: 'sess-lab-all',
        turnId: 'turn-1',
        toolCallId: 'c-triage',
        assistantMessage: a1 as unknown as AssistantMessage,
        binding: {
          providerId: 'minimax',
          modelId: 'MiniMax-M4',
          contextWindow: 200_000,
          maxOutputTokens: 16_384,
          mode: 'triage',
          source: 'evidence',
        },
      });
      await tool.impl.execute({ sessionId: 'sess-lab-all', turnId: 'turn-1', toolCallId: 'c-triage' } as never, {});

      // 1b. advisor-commit-gate (commit_gate_settled + advisor_tool_settled)
      const gateExt = createAdvisorCommitGateExtension({
        coordinationGuard: new AdvisorCoordinationGuard(),
        observeRawWorkerMessages: (id, msgs) => structurer.recordRawWorkerMessages(id, msgs),
        getMaxEvidenceOrdinal: (id) => structurer.getMaxEvidenceOrdinal(id),
        buildEvidenceBriefPacket: (id, input) => structurer.buildEvidenceBriefPacket(id, input),
        resolveModel,
        buildPayloadTransform: () => undefined,
        logger: { warn: vi.fn() },
      });
      const gateHooks = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>();
      await gateExt.init({
        on: (ev: string, fn: (...args: unknown[]) => Promise<unknown> | unknown) => {
          gateHooks.set(ev, fn);
        },
      } as never);
      const gateCtx = {
        sessionId: 'sess-lab-all',
        turnId: 'turn-1',
        workspaceDir: '/tmp/ws-lab',
        agentConfig: {
          advisor: {
            providerId: 'minimax',
            modelId: 'MiniMax-M4',
            contextWindow: 200_000,
            maxOutputTokens: 16_384,
            mode: 'commit_gate',
            source: 'evidence',
          },
        },
      };
      await gateHooks.get('on_llm_call_prepared')?.(
        {
          sessionId: 'sess-lab-all',
          turnId: 'turn-1',
          systemPrompt: 'sys',
          messages: [u1, a1, t1],
          model: fakeModel(),
          tools: [],
        },
        gateCtx,
      );
      await gateHooks.get('before_tool_call')?.(
        { toolCall: { id: 'c-edit', name: 'edit', arguments: { file_path: '/tmp/ws-lab/src/cfg.ts', old_string: '1', new_string: '2' } } },
        undefined,
        gateCtx,
      );

      // 1c. advisor-review (runtime_review_settled + proactive_review_settled)
      let pendingReq:
        | {
            readonly triggerKind: 'belief_prune';
            readonly question: string;
            readonly priorLeadingId: string;
            readonly evidenceRefs: readonly { readonly step: string; readonly quote: string }[];
          }
        | undefined = {
        triggerKind: 'belief_prune',
        question: 'Next hypothesis?',
        priorLeadingId: 'H1',
        evidenceRefs: [{ step: 'E1', quote: 'export const X = 1;' }],
      };
      const revHooks = createAdvisorReviewHooks({
        coordinationGuard: new AdvisorCoordinationGuard(),
        peekPendingAdvisorRequest: () => pendingReq,
        consumePendingAdvisorRequest: () => {
          const cur = pendingReq;
          pendingReq = undefined;
          return cur;
        },
        observeRawWorkerMessages: (id, msgs) => structurer.recordRawWorkerMessages(id, msgs),
        getMaxEvidenceOrdinal: (id) => structurer.getMaxEvidenceOrdinal(id),
        buildEvidenceBriefPacket: (id, input) => structurer.buildEvidenceBriefPacket(id, input),
        resolveModel,
        buildPayloadTransform: () => undefined,
        logger: { warn: vi.fn() },
      });
      const turnRev = revHooks({
        sessionId: 'sess-lab-all',
        turnId: 'turn-1',
        advisor: {
          providerId: 'minimax',
          modelId: 'MiniMax-M4',
          contextWindow: 200_000,
          maxOutputTokens: 16_384,
          mode: 'belief_ledger',
          source: 'evidence',
          cooldownSteps: 0,
        },
        canAppend: () => true,
      } as never);
      await turnRev.beforeLlmCall?.[0]?.({
        sessionId: 'sess-lab-all',
        turnId: 'turn-1',
        phase: 'iteration',
        model: fakeModel(),
        systemPrompt: 'sys',
        tools: [],
        messages: [u1, a1, t1],
        canonicalMessages: [u1, a1, t1],
      } as unknown as PiBeforeLlmCallHookInput);

      const events = parseLabEvents().map((e) => e.event);
      expect(events).toContain('triage_evaluated');
      expect(events).toContain('commit_gate_settled');
      expect(events).toContain('advisor_tool_settled');
      expect(events).toContain('runtime_review_settled');
      expect(events).toContain('proactive_review_settled');
    } finally {
      stderrSpy.mockRestore();
      if (prevLab === undefined) delete process.env.NCODE_ADVISOR_LAB_LOG;
      else process.env.NCODE_ADVISOR_LAB_LOG = prevLab;
    }
  });
});
