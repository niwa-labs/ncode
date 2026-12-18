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
import {
  readAdvisorToolBinding,
  resolveAdvisorContextWindowForSession,
} from '../../service/turn-system/index.js';
import { LocalAgentPreparationService } from '../../service/turn-system/agent-host/preparation/local-agent-preparation-service.js';
import {
  ADVISOR_SYSTEM_PROMPT_GUIDANCE,
  AdvisorCaptureStore,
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
  toolSystemPrompt,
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

    const prepareForSession = (
      sessionId: string,
      advisorEnabled = true,
      storedEffort: string | undefined = 'low',
    ) =>
      service.prepare({
        session: {
          sessionId,
          agentName: 'main',
          workspaceDir: '/tmp',
          sessionKind: 'conversation',
          advisor: {
            enabled: advisorEnabled,
            model: 'custom_provider:test/advisor-default',
            ...(storedEffort ? { thinking: { effort: storedEffort } } : {}),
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

    // 5. Per-session `advisorMode: 'guarded'` auto-defaults source -> 'evidence' and effort -> 'low' (when no explicit effort), hides advisor tool!
    const prevDefaultAdvisorEffort = runtimeConfig.defaultAdvisor?.thinking;
    (runtimeConfig.defaultAdvisor as { thinking?: { effort: string } }).thinking = undefined;
    try {
      strategyRegistry.set('sess-guarded-defaults', {
        advisorMode: 'guarded',
        advisorModel: 'custom_provider:test/advisor-m4',
      });
      const guardedPrep = await prepareForSession('sess-guarded-defaults', false, undefined);
      expect(guardedPrep.advisor).toMatchObject({
        providerId: 'custom_provider:test',
        modelId: 'advisor-m4',
        mode: 'guarded',
        source: 'evidence',
        effort: 'low',
      });
      expect(guardedPrep.advisor?.reviewEverySteps).toBeUndefined();
      expect(readAdvisorToolBinding(guardedPrep.advisor)).toBeUndefined();

      // Explicit effort/source overrides still win in `guarded` mode!
      strategyRegistry.set('sess-guarded-explicit', {
        advisorMode: 'guarded',
        advisorModel: 'custom_provider:test/advisor-m4',
        advisorEffort: 'high',
        advisorSource: 'worker',
      });
      const guardedExplicitPrep = await prepareForSession('sess-guarded-explicit', false, undefined);
      expect(guardedExplicitPrep.advisor).toMatchObject({
        mode: 'guarded',
        effort: 'high',
        source: 'worker',
      });

      // 6. Per-session `advisorMode: 'adaptive'` auto-defaults source -> 'evidence' and effort -> 'low', and EXPOSES advisor tool!
      strategyRegistry.set('sess-adaptive', {
        advisorMode: 'adaptive',
        advisorModel: 'custom_provider:test/advisor-m4',
        advisorCooldownSteps: 7,
      });
      const adaptivePrep = await prepareForSession('sess-adaptive', false, undefined);
      expect(adaptivePrep.advisor).toMatchObject({
        providerId: 'custom_provider:test',
        modelId: 'advisor-m4',
        mode: 'adaptive',
        source: 'evidence',
        effort: 'low',
        cooldownSteps: 7,
      });
      expect(adaptivePrep.advisor?.reviewEverySteps).toBeUndefined();
      expect(readAdvisorToolBinding(adaptivePrep.advisor)).toMatchObject({
        mode: 'adaptive',
        source: 'evidence',
        effort: 'low',
        cooldownSteps: 7,
      });
    } finally {
      (runtimeConfig.defaultAdvisor as { thinking?: { effort: string } }).thinking =
        prevDefaultAdvisorEffort;
    }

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

    // 4. buildAdvisorMaterial enables compactPayload automatically for `worker`, `evidence`, `guarded`, or `adaptive`
    const materialMsgs: AgentMessage[] = [u1, rewriteMsg];
    expect(
      buildAdvisorMaterial({
        systemPrompt: 'sys',
        messages: materialMsgs,
        model: fakeModel(),
        tools: [],
        binding: { ...baseBinding, mode: 'guarded' },
      }).compactPayload,
    ).toBe(true);
    expect(
      buildAdvisorMaterial({
        systemPrompt: 'sys',
        messages: materialMsgs,
        model: fakeModel(),
        tools: [],
        binding: { ...baseBinding, mode: 'adaptive' },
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

  it('resolveAdvisorSourceMessages keeps pre-Thinker prefix stable for KV-cache hits when Thinker activates mid-session', () => {
    const structurer = new ContextStructurerSessionManager({ stateDir: '/tmp/nonexistent-structurer' });
    const w1 = { id: 'w1', role: 'user', content: 'Turn 1 prompt', timestamp: 100 } as unknown as AgentMessage;
    const w2 = { id: 'w2', role: 'assistant', content: 'Turn 1 answer', timestamp: 200 } as unknown as AgentMessage;
    const w3 = { id: 'w3', role: 'user', content: 'Turn 2 prompt', timestamp: 300 } as unknown as AgentMessage;
    const w4 = { id: 'w4', role: 'assistant', content: 'Turn 2 answer', timestamp: 400 } as unknown as AgentMessage;
    const w5 = { id: 'w5', role: 'user', content: 'Turn 3 prompt', timestamp: 500 } as unknown as AgentMessage;
    const w6 = { id: 'w6', role: 'assistant', content: 'Turn 3 answer', timestamp: 600 } as unknown as AgentMessage;

    const binding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 400_000,
      maxOutputTokens: 16_384,
      source: 'auto',
    };

    // Call #1: Thinker is off -> Worker messages [w1, w2]
    const call1 = resolveAdvisorSourceMessages({
      sessionId: 'sess-mid-thinker',
      workerMessages: [w1, w2],
      binding,
      getThinkerRawStream: (id) => structurer.getRawStreamForAdvisor(id),
    });
    expect(call1).toEqual([w1, w2]);

    // Thinker activates mid-session and starts observing from turn 2 onward ([w3, w4])
    structurer.observeRawWorkerMessages('sess-mid-thinker', [w3, w4]);

    // Call #2: pre-Thinker messages [w1, w2] stay at index 0..1 (byte-identical prefix to call #1!)
    const call2 = resolveAdvisorSourceMessages({
      sessionId: 'sess-mid-thinker',
      workerMessages: [w1, w2, w3, w4],
      binding,
      getThinkerRawStream: (id) => structurer.getRawStreamForAdvisor(id),
    });
    expect(call2).toEqual([w1, w2, w3, w4]);
    expect(call2.slice(0, call1.length)).toEqual(call1);

    // Call #3: Thinker observes [w5] and Worker also has newest tail [w6] -> prefix [w1..w4] stays unchanged!
    structurer.observeRawWorkerMessages('sess-mid-thinker', [w5]);
    const call3 = resolveAdvisorSourceMessages({
      sessionId: 'sess-mid-thinker',
      workerMessages: [w1, w2, w3, w4, w5, w6],
      binding,
      getThinkerRawStream: (id) => structurer.getRawStreamForAdvisor(id),
    });
    expect(call3).toEqual([w1, w2, w3, w4, w5, w6]);
    expect(call3.slice(0, call2.length)).toEqual(call2);

    // Zero-overlap case where Worker messages are strictly older than Thinker raw stream
    const disjointPre = resolveAdvisorSourceMessages({
      sessionId: 'sess-disjoint-pre',
      workerMessages: [w1, w2],
      binding,
      getThinkerRawStream: () => ({ messages: [w3, w4], structuredStateHeader: '' }),
    });
    expect(disjointPre).toEqual([w1, w2, w3, w4]);

    // Zero-overlap case where Thinker raw stream is strictly older than rewritten Worker tail
    const rewriteMsg = {
      role: 'custom',
      customType: 'context_rewrite',
      content: '<structured-context-rewrite>summary</structured-context-rewrite>',
      display: false,
      timestamp: 450,
    } as unknown as AgentMessage;
    const disjointPost = resolveAdvisorSourceMessages({
      sessionId: 'sess-disjoint-post',
      workerMessages: [rewriteMsg, w5, w6],
      binding,
      getThinkerRawStream: () => ({ messages: [w1, w2], structuredStateHeader: '' }),
    });
    expect(disjointPost).toEqual([w1, w2, w5, w6]);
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

  it('parses Answer-Mode verdicts and enforces cross-source coverage dedupe, cooldown, and in_flight locking on AdvisorCoordinationGuard', () => {
    expect(parseAdvisorVerdict('VERDICT: proceed\nAll invariants covered.')).toBe('proceed');
    expect(parseAdvisorVerdict('**VERDICT: revise**\nFix lock order in queue.ts:42.')).toBe('revise');
    expect(parseAdvisorVerdict('  VERDICT: wrong_track\nWrong module.')).toBe('wrong_track');
    expect(parseAdvisorVerdict('Looks good to me')).toBe('unknown');

    // 1. Cross-source coverage dedupe: commit_gate (no decisionKey) -> belief_ledger (with decisionKey) on SAME E4!
    const guard = new AdvisorCoordinationGuard();
    expect(
      guard.tryAcquire('sess-cov', 'commit_gate', {
        cooldownSteps: 0,
        currentEvidenceOrdinal: 4,
      }),
    ).toEqual({ allowed: true });
    guard.complete('sess-cov', 'commit_gate', true, {
      evidenceOrdinal: 4,
      adviceText: 'VERDICT: proceed\nLock order verified.',
      verdict: 'proceed',
    });

    expect(
      guard.tryAcquire('sess-cov', 'belief_ledger', {
        cooldownSteps: 0,
        currentEvidenceOrdinal: 4,
        decisionKey: 'belief_commit:H1',
      }),
    ).toEqual({
      allowed: false,
      reason: 'coverage_duplicate',
      lastSource: 'commit_gate',
      lastEvidenceOrdinal: 4,
      lastVerdict: 'proceed',
      cachedAdvice: 'VERDICT: proceed\nLock order verified.',
    });

    // Reverse cross-source: worker_tool on SAME E4 is also deduped with cachedAdvice!
    expect(
      guard.tryAcquire('sess-cov', 'worker_tool', {
        cooldownSteps: 0,
        currentEvidenceOrdinal: 4,
      }),
    ).toEqual({
      allowed: false,
      reason: 'coverage_duplicate',
      lastSource: 'commit_gate',
      lastEvidenceOrdinal: 4,
      lastVerdict: 'proceed',
      cachedAdvice: 'VERDICT: proceed\nLock order verified.',
    });

    // New evidence ordinal (5 > 4) -> ALWAYS allowed!
    expect(
      guard.tryAcquire('sess-cov', 'belief_ledger', {
        cooldownSteps: 0,
        currentEvidenceOrdinal: 5,
        decisionKey: 'belief_prune:H1',
      }),
    ).toEqual({ allowed: true });
    guard.complete('sess-cov', 'belief_ledger', true, {
      evidenceOrdinal: 5,
      decisionKey: 'belief_prune:H1',
      adviceText: 'VERDICT: revise\nCheck H2.',
      verdict: 'revise',
    });

    // belief_ledger (with decisionKey) -> commit_gate (no decisionKey) on SAME E5 -> deduped!
    expect(
      guard.tryAcquire('sess-cov', 'commit_gate', {
        cooldownSteps: 0,
        currentEvidenceOrdinal: 5,
      }),
    ).toMatchObject({
      allowed: false,
      reason: 'coverage_duplicate',
      lastSource: 'belief_ledger',
      lastEvidenceOrdinal: 5,
      lastDecisionKey: 'belief_prune:H1',
    });

    // 2. Concurrent in_flight lock & explicit cooldown enforcement
    const g2 = new AdvisorCoordinationGuard();
    expect(g2.tryAcquire('s-inflight', 'worker_tool', 5)).toEqual({ allowed: true });
    expect(g2.tryAcquire('s-inflight', 'belief_ledger', 5)).toEqual({
      allowed: false,
      reason: 'in_flight',
      lastSource: 'worker_tool',
    });
    g2.complete('s-inflight', 'worker_tool', false); // cancelled/stopped does not trigger cooldown
    expect(g2.tryAcquire('s-inflight', 'belief_ledger', 5)).toEqual({ allowed: true });
    g2.complete('s-inflight', 'belief_ledger', true);
    expect(g2.tryAcquire('s-inflight', 'worker_tool', 5)).toEqual({
      allowed: false,
      reason: 'cooldown',
      stepsSinceLast: 0,
      lastSource: 'belief_ledger',
    });
  });

  it('adaptive mode exposes advisor tool with standard guidance, sends direct deterministic evidence brief (zero Flash hop), dedupes via shared guard, and only clears pending Thinker requests after tryAcquire succeeds', async () => {
    // 1. System prompt injection: tool and adaptive expose ADVISOR_SYSTEM_PROMPT_GUIDANCE; guarded does not
    const runtime = await createAgentRuntime({
      base: [createAdvisorExtension(new AdvisorCaptureStore())],
    });
    const adaptiveBinding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      mode: 'adaptive',
      cooldownSteps: 0,
    };
    const adaptiveAssembly = await runtime.assembleTurn({
      sessionId: 'sess-prompt-adaptive',
      turnId: 't1',
      agentName: 'mavis',
      workspaceDir: '/tmp',
      agentConfig: { advisor: adaptiveBinding },
      model: {},
      history: [],
      userInput: { text: 'Inspect' },
      sendsUserMessage: true,
    });
    const guardedAssembly = await runtime.assembleTurn({
      sessionId: 'sess-prompt-guarded',
      turnId: 't1',
      agentName: 'mavis',
      workspaceDir: '/tmp',
      agentConfig: { advisor: { ...adaptiveBinding, mode: 'guarded' } },
      model: {},
      history: [],
      userInput: { text: 'Inspect' },
      sendsUserMessage: true,
    });
    expect(adaptiveAssembly.systemPromptPrefix).toBe(ADVISOR_SYSTEM_PROMPT_GUIDANCE);
    expect(guardedAssembly.systemPromptPrefix).toBe('');

    // 2. Direct deterministic evidence brief through advisor() tool with shared coverage dedupe
    const structurer = new ContextStructurerSessionManager({ stateDir: '/tmp/nonexistent-adaptive' });
    const sessionId = 'sess-mode-adaptive';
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
    const advisorTool = createAdvisorTool({
      captures,
      coordinationGuard: guard,
      clearPendingAdvisorRequest: clearSpy,
      observeRawWorkerMessages: (id, msgs) => structurer.recordRawWorkerMessages(id, msgs),
      getMaxEvidenceOrdinal: (id) => structurer.getMaxEvidenceOrdinal(id),
      buildEvidenceBriefPacket: (id, input) => structurer.buildEvidenceBriefPacket(id, input),
      resolveModel,
      buildPayloadTransform: () => undefined,
    });

    const invokeAdaptive = async (
      callId: string,
      messages: AgentMessage[] = [u1, a1, t1],
      bindingOverride: ResolvedAdvisorModel = adaptiveBinding,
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

    // Default source in adaptive -> direct deterministic evidence brief + EVIDENCE_ADVISOR_SYSTEM_PROMPT!
    const first = await invokeAdaptive('adv-1');
    expect(first.isError).toBeUndefined();
    expect(first.text).toContain('VERDICT: revise');
    expect(m4Calls).toHaveLength(1);
    expect(m4Calls[0]?.systemPrompt).toBe(EVIDENCE_ADVISOR_SYSTEM_PROMPT);
    expect(m4Calls[0]?.userContent).toContain('export const MAX_WORKERS = 16;');
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // Same E1 frontier -> coverage_duplicate reuses cached advice and NEVER clears pending Thinker requests!
    clearSpy.mockClear();
    const blocked = await invokeAdaptive('adv-2');
    expect(blocked.details).toMatchObject({
      outcome: 'suppressed',
      reason: 'coverage_duplicate',
    });
    expect(blocked.text).toContain('Reused prior advisor verdict at E1');
    expect(clearSpy).not.toHaveBeenCalled();
    expect(m4Calls).toHaveLength(1);

    // Explicit `source: 'worker'` override in adaptive bypasses evidence brief and uses standard tool prompt!
    const a2 = { ...a1, id: 'a2', content: [{ type: 'toolCall', id: 'tc-pool-2', name: 'read', arguments: { file_path: 'src/burst.ts' } }] } as unknown as AgentMessage;
    const t2 = { ...t1, id: 't2', toolCallId: 'tc-pool-2', content: [{ type: 'text', text: 'export const BURST = 32;' }] } as unknown as AgentMessage;
    const workerOverride = await invokeAdaptive('adv-3', [u1, a1, t1, a2, t2], {
      ...adaptiveBinding,
      source: 'worker',
    });
    expect(workerOverride.isError).toBeUndefined();
    expect(m4Calls).toHaveLength(2);
    expect(m4Calls[1]?.systemPrompt).not.toBe(EVIDENCE_ADVISOR_SYSTEM_PROMPT);
    expect(m4Calls[1]?.userContent).toContain('<transcript>');
  });

  it('guarded/adaptive commit gate: ignores read-only tools and external /tmp scratch writes, gates first workspace edit with crystallize_plan + M4, blocks once on revise and allows retry, and dedupes via coverage ordinal', async () => {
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
      mode: 'guarded',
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

  it('guarded hypothesis-ledger review & early-consume fix: peeks before admitted/tryAcquire, preserves request across unadmitted steps, delivers belief_prune with evidence brief, and does not loop on VERDICT: proceed', async () => {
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
      mode: 'guarded',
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

      // 1a. advisor-tool in adaptive mode (advisor_tool_settled)
      const structurer = new ContextStructurerSessionManager({ stateDir: '/tmp/nonexistent-lab-stderr' });
      structurer.recordRawWorkerMessages('sess-lab-all', [u1, a1, t1]);
      const tool = createAdvisorTool({
        captures,
        coordinationGuard: new AdvisorCoordinationGuard(),
        observeRawWorkerMessages: (id, msgs) => structurer.recordRawWorkerMessages(id, msgs),
        getMaxEvidenceOrdinal: (id) => structurer.getMaxEvidenceOrdinal(id),
        buildEvidenceBriefPacket: (id, input) => structurer.buildEvidenceBriefPacket(id, input),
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
        toolCallId: 'c-adaptive',
        assistantMessage: a1 as unknown as AssistantMessage,
        binding: {
          providerId: 'minimax',
          modelId: 'MiniMax-M4',
          contextWindow: 200_000,
          maxOutputTokens: 16_384,
          mode: 'adaptive',
          source: 'evidence',
        },
      });
      await tool.impl.execute({ sessionId: 'sess-lab-all', turnId: 'turn-1', toolCallId: 'c-adaptive' } as never, {});

      // 1b. advisor-commit-gate in guarded mode (commit_gate_settled + advisor_tool_settled)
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
            mode: 'guarded',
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

      // 1c. advisor-review in guarded mode (runtime_review_settled + proactive_review_settled)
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
          mode: 'guarded',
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

  it('matches advisor context window 1:1 (or next supported option >=) to the session window', () => {
    const m4Config = {
      limit: { context: 400_000, output: 128_000 },
      contextWindowOptions: [400_000, 1_000_000],
    };
    expect(resolveAdvisorContextWindowForSession(m4Config, 400_000, 1_000_000)).toBe(400_000);
    expect(resolveAdvisorContextWindowForSession(m4Config, 512_000, 400_000)).toBe(1_000_000);
    expect(resolveAdvisorContextWindowForSession(m4Config, 1_000_000, 400_000)).toBe(1_000_000);
    expect(resolveAdvisorContextWindowForSession(m4Config, 200_000, 1_000_000)).toBe(400_000);
    expect(resolveAdvisorContextWindowForSession(undefined, 400_000, 1_000_000)).toBe(1_000_000);
  });

  it('verify advisor mode exposes advisor tool, skips mid-turn interruptions, and runs one mandatory pre-finish check when unreviewed tool steps occurred', async () => {
    const verifyBinding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      effort: 'max',
      contextWindow: 1_000_000,
      maxOutputTokens: 16_384,
      mode: 'verify',
    };
    expect(readAdvisorToolBinding(verifyBinding)).toEqual(verifyBinding);

    const replies = ['Check edge case in foo.ts before finishing.', 'NO_CONCERNS'];
    let advisorCalls = 0;
    const seenSystemPrompts: string[] = [];
    const hooks = createAdvisorReviewHooks({
      resolveModel: async () => ({
        agentConfig: { name: 'main', prompt: 'sys' },
        llm: {
          model: fakeModel('MiniMax-M4', 'minimax'),
          streamFn: ((
            _model: unknown,
            context: {
              systemPrompt?: string;
              messages?: Array<{ role?: string; content?: unknown }>;
            },
          ) => {
            const sysMsg = context.messages?.find((m) => m.role === 'system');
            const sp =
              typeof sysMsg?.content === 'string' ? sysMsg.content : context.systemPrompt;
            if (typeof sp === 'string') {
              seenSystemPrompts.push(sp);
            }
            const reply = replies[advisorCalls++] ?? 'NO_CONCERNS';
            return {
              async *[Symbol.asyncIterator]() {},
              result: async () => ({
                role: 'assistant',
                content: [{ type: 'text', text: reply }],
                api: 'anthropic-messages',
                provider: 'minimax',
                model: 'MiniMax-M4',
                stopReason: 'stop',
                usage: {
                  input: 100,
                  output: 20,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 120,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                timestamp: Date.now(),
              }),
            };
          }) as never,
        } as never,
      }),
      buildPayloadTransform: () => undefined,
    });

    const turnHooks = hooks({
      sessionId: 'sess-verify-mode',
      turnId: 'turn-1',
      advisor: verifyBinding,
      canAppend: () => true,
    } as never);

    const u1 = { id: 'u1', role: 'user', content: 'Fix bug', timestamp: 1 } as unknown as AgentMessage;
    const toolCall = (id: string, name: string, ts: number): [AgentMessage, AgentMessage] => [
      {
        id: `a_${id}`,
        role: 'assistant',
        api: 'anthropic-messages',
        provider: 'minimax',
        model: 'DeepSeek-Flash',
        stopReason: 'toolUse',
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: 'toolCall', id, name, arguments: {} }],
        timestamp: ts,
      } as unknown as AgentMessage,
      {
        id: `t_${id}`,
        role: 'toolResult',
        toolCallId: id,
        toolName: name,
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: ts + 1,
      } as unknown as AgentMessage,
    ];
    const finalMsg = (text: string, ts: number): AgentMessage =>
      ({
        id: `final_${ts}`,
        role: 'assistant',
        api: 'anthropic-messages',
        provider: 'minimax',
        model: 'DeepSeek-Flash',
        stopReason: 'stop',
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: 'text', text }],
        timestamp: ts,
      }) as unknown as AgentMessage;

    // 1. Casual 0-tool chat -> afterLlmCall does NOT call advisor.
    const helloReply = finalMsg('Hello!', 10);
    const noToolRes = await turnHooks.afterLlmCall?.[0]?.({
      sessionId: 'sess-verify-mode',
      turnId: 'turn-1',
      message: helloReply,
      messages: [u1, helloReply],
    } as never);
    expect(noToolRes).toBeUndefined();
    expect(advisorCalls).toBe(0);

    // 2. Multiple tool steps -> beforeLlmCall tracks steps WITHOUT mid-turn advisor calls!
    const workMsgs = [u1, ...toolCall('tc1', 'Read', 20), ...toolCall('tc2', 'Edit', 30)];
    const midRes = await turnHooks.beforeLlmCall?.[0]?.({
      sessionId: 'sess-verify-mode',
      turnId: 'turn-1',
      phase: 'iteration',
      model: fakeModel('DeepSeek-Flash'),
      systemPrompt: 'sys',
      tools: [],
      messages: workMsgs,
      canonicalMessages: workMsgs,
    } as unknown as PiBeforeLlmCallHookInput);
    expect(midRes).toBeUndefined();
    expect(advisorCalls).toBe(0);

    // 3. Model attempts to finish -> mandatory pre-finish final verify fires and injects follow-up!
    const reply1 = finalMsg('All done!', 40);
    const done1 = [...workMsgs, reply1];
    const verifyRes = await turnHooks.afterLlmCall?.[0]?.({
      sessionId: 'sess-verify-mode',
      turnId: 'turn-1',
      message: reply1,
      messages: done1,
    } as never);
    expect(advisorCalls).toBe(1);
    expect(seenSystemPrompts[0]).toBe(toolSystemPrompt(false));
    expect(verifyRes?.type).toBe('followUp');
    expect(verifyRes?.prompt).toContain('Check edge case in foo.ts');

    // 4. Only runs once per turn (does not loop infinitely after the pre-finish check).
    const reply2 = finalMsg('Edge case fixed!', 60);
    const done2 = [...done1, ...toolCall('tc3', 'Edit', 50), reply2];
    const secondFinal = await turnHooks.afterLlmCall?.[0]?.({
      sessionId: 'sess-verify-mode',
      turnId: 'turn-1',
      message: reply2,
      messages: done2,
    } as never);
    expect(secondFinal).toBeUndefined();
    expect(advisorCalls).toBe(1);

    // 5. Fresh turn where worker already called `advisor` right before finishing -> skips duplicate final review.
    const turnHooks2 = hooks({
      sessionId: 'sess-verify-mode',
      turnId: 'turn-2',
      advisor: verifyBinding,
      canAppend: () => true,
    } as never);
    const withAdvisorCall = [u1, ...toolCall('tc1', 'Edit', 100), ...toolCall('tc2', 'advisor', 110)];
    await turnHooks2.beforeLlmCall?.[0]?.({
      sessionId: 'sess-verify-mode',
      turnId: 'turn-2',
      phase: 'iteration',
      model: fakeModel('DeepSeek-Flash'),
      systemPrompt: 'sys',
      tools: [],
      messages: withAdvisorCall,
      canonicalMessages: withAdvisorCall,
    } as unknown as PiBeforeLlmCallHookInput);
    const reply3 = finalMsg('Done after advisor review', 120);
    const skippedFinal = await turnHooks2.afterLlmCall?.[0]?.({
      sessionId: 'sess-verify-mode',
      turnId: 'turn-2',
      message: reply3,
      messages: [...withAdvisorCall, reply3],
    } as never);
    expect(skippedFinal).toBeUndefined();
    expect(advisorCalls).toBe(1);
  });
});
