import { describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';

import type { LocalConversationRuntimeConfig, ResolvedAdvisorModel } from '../../service/model-system/index.js';
import {
  readAdvisorToolBinding,
  resolveAdvisorContextWindowForSession,
} from '../../service/turn-system/index.js';
import { createSessionContextStrategyRegistry } from '../../service/turn-system/session-strategy.js';
import { LocalAgentPreparationService } from '../../service/turn-system/agent-host/preparation/local-agent-preparation-service.js';
import {
  ADVISOR_SYSTEM_PROMPT_GUIDANCE,
  buildAdvisorMaterial,
  resolveAdvisorSourceMessages,
} from './advisor-capture.js';
import { AdvisorCoordinationGuard } from './advisor-coordination.js';
import { createAdvisorReviewHooks } from './advisor-review.js';
import { parseAdvisorVerdict, toolSystemPrompt } from './advisor-tool.js';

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

describe('Advisor per-session overrides & standard modes (tool / verify / proactive)', () => {
  it('LocalAgentPreparationService.bindAdvisor honors per-session overrides and coerces legacy Thinker modes/sources safely', async () => {
    const runtimeConfig = makeRuntimeConfig();
    const strategyRegistry = createSessionContextStrategyRegistry();
    const configBuilder = {
      buildPrepared: vi.fn(async () => ({
        agentConfig: {
          name: 'main',
          prompt: 'sys',
          model: { provider_id: 'custom_provider:test', model_id: 'advisor-default' },
        },
        outputRevisionInstruction: '',
      })),
      readRuntimeConfig: () => runtimeConfig,
      ptcStoreRequested: () => false,
    };
    const modelResolver = {
      resolveModel: vi.fn(async () => ({
        model: fakeModel('advisor-default', 'custom_provider:test'),
        apiKey: 'k',
        streamFn: vi.fn(),
      })),
    };
    const service = new LocalAgentPreparationService({
      configBuilder: configBuilder as never,
      modelResolver: modelResolver as never,
      sessionContextStrategies: strategyRegistry,
    });

    const prepareForSession = async (sessionId: string) =>
      service.prepare({
        session: {
          sessionId,
          effectiveModel: 'custom_provider:test/advisor-default',
          advisor: { enabled: true, model: 'custom_provider:test/advisor-default' },
        } as never,
        agent: { name: 'main', prompt: 'sys' } as never,
        turnId: `turn-${sessionId}`,
        history: { messages: [] } as never,
        request: { input: {} } as never,
      });

    // 1. Default session uses global config (`tool` + `auto`)
    const defaultPrep = await prepareForSession('sess-default');
    expect(defaultPrep.advisor).toMatchObject({
      mode: 'tool',
      source: 'auto',
      modelId: 'advisor-default',
    });

    // 2. Explicit `advisorMode: 'off'` disables advisor for that session
    strategyRegistry.set('sess-off', { advisorMode: 'off' });
    const offPrep = await prepareForSession('sess-off');
    expect(offPrep.advisor).toBeUndefined();

    // 3. Per-session proactive override with custom model, effort, source='worker', and everySteps=3
    strategyRegistry.set('sess-proactive', {
      advisorMode: 'proactive',
      advisorModel: 'custom_provider:test/advisor-m4',
      advisorEffort: 'high',
      advisorSource: 'worker',
      advisorEverySteps: 3,
    });
    const proactivePrep = await prepareForSession('sess-proactive');
    expect(proactivePrep.advisor).toMatchObject({
      mode: 'proactive',
      modelId: 'advisor-m4',
      effort: 'high',
      source: 'worker',
      reviewEverySteps: 3,
    });
    expect(readAdvisorToolBinding(proactivePrep.advisor)).toBeUndefined();

    // 4. Legacy persisted `guarded` / `adaptive` modes coerce to `verify`, and `thinker_raw` / `evidence` coerce to `auto`
    strategyRegistry.set('sess-legacy-guarded', {
      advisorMode: 'guarded' as never,
      advisorSource: 'evidence' as never,
    });
    const guardedPrep = await prepareForSession('sess-legacy-guarded');
    expect(guardedPrep.advisor).toMatchObject({
      mode: 'verify',
      source: 'auto',
    });

    strategyRegistry.set('sess-legacy-adaptive', {
      advisorMode: 'adaptive' as never,
      advisorSource: 'thinker_raw' as never,
    });
    const adaptivePrep = await prepareForSession('sess-legacy-adaptive');
    expect(adaptivePrep.advisor).toMatchObject({
      mode: 'verify',
      source: 'auto',
    });
    expect(readAdvisorToolBinding(adaptivePrep.advisor)).toMatchObject({
      mode: 'verify',
      source: 'auto',
    });

    // Global config was never mutated
    expect(runtimeConfig.advisor).toEqual({ enabled: true, mode: 'tool', source: 'auto' });
  });

  it('resolveAdvisorSourceMessages returns worker messages directly and buildAdvisorMaterial sets compactPayload only for worker source', () => {
    const msgs: AgentMessage[] = [
      { role: 'user', content: 'hi', timestamp: 1 } as unknown as AgentMessage,
    ];
    const baseBinding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      mode: 'tool',
    };
    expect(
      resolveAdvisorSourceMessages({
        sessionId: 's1',
        workerMessages: msgs,
        binding: baseBinding,
      }),
    ).toBe(msgs);

    expect(
      buildAdvisorMaterial({
        systemPrompt: 'sys',
        messages: msgs,
        model: fakeModel(),
        tools: [],
        binding: { ...baseBinding, source: 'auto' },
      }).compactPayload,
    ).toBeUndefined();

    expect(
      buildAdvisorMaterial({
        systemPrompt: 'sys',
        messages: msgs,
        model: fakeModel(),
        tools: [],
        binding: { ...baseBinding, source: 'worker' },
      }).compactPayload,
    ).toBe(true);
  });

  it('keeps ADVISOR_SYSTEM_PROMPT_GUIDANCE and verdict parsing / AdvisorCoordinationGuard working', () => {
    expect(ADVISOR_SYSTEM_PROMPT_GUIDANCE).toContain('<advisor>');
    expect(parseAdvisorVerdict('VERDICT: proceed\nLooks good.')).toBe('proceed');
    expect(parseAdvisorVerdict('**VERDICT: revise**\nCheck edge case.')).toBe('revise');
    expect(parseAdvisorVerdict('Plain advice')).toBe('unknown');

    const guard = new AdvisorCoordinationGuard();
    const first = guard.tryAcquire('s1', 'worker_tool', { cooldownSteps: 3 });
    expect(first.allowed).toBe(true);
    guard.complete('s1', 'worker_tool', true, { adviceText: 'Use safe check' });
    const dup = guard.tryAcquire('s1', 'worker_tool', { cooldownSteps: 3 });
    expect(dup.allowed).toBe(false);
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

    const helloReply = finalMsg('Hello!', 10);
    const noToolRes = await turnHooks.afterLlmCall?.[0]?.({
      sessionId: 'sess-verify-mode',
      turnId: 'turn-1',
      message: helloReply,
      messages: [u1, helloReply],
    } as never);
    expect(noToolRes).toBeUndefined();
    expect(advisorCalls).toBe(0);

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
  });

  it('LocalAgentPreparationService forces cacheRetention none only for peek_btw_session and preserves parent and Desktop Peek', async () => {
    const configBuilder = {
      buildPrepared: vi.fn(async () => ({
        agentConfig: { name: 'main', prompt: 'sys', model: { provider_id: 'p', model_id: 'm' } },
        outputRevisionInstruction: '',
      })),
      ptcStoreRequested: () => true,
      readRuntimeConfig: () => ({}),
    };
    const modelResolver = {
      resolveModel: vi.fn(async () => ({
        model: fakeModel('m', 'p'),
        apiKey: 'k',
        cacheRetention: 'long' as const,
        streamFn: vi.fn(),
      })),
    };
    const service = new LocalAgentPreparationService({
      configBuilder: configBuilder as never,
      modelResolver: modelResolver as never,
    });
    const prep = (session: Record<string, unknown>, turnId: string) =>
      service.prepare({
        session: session as never,
        agent: { name: 'main', prompt: 'sys' } as never,
        turnId,
        history: { messages: [] } as never,
        request: { input: {} } as never,
      });

    const parent = await prep(
      { sessionId: 'parent', sessionKind: 'conversation', purpose: 'ordinary' },
      't-parent',
    );
    const btw = await prep(
      {
        sessionId: 'btw',
        parentSessionId: 'parent',
        sessionKind: 'peek',
        visibility: 'hidden',
        purpose: 'peek_btw_session',
      },
      't-btw',
    );
    const desktopPeek = await prep(
      {
        sessionId: 'peek',
        parentSessionId: 'parent',
        sessionKind: 'peek',
        visibility: 'hidden',
        purpose: 'peek_one_shot',
      },
      't-peek',
    );

    expect(parent.llm.cacheRetention).toBe('long');
    expect(btw.llm.cacheRetention).toBe('none');
    expect(desktopPeek.llm.cacheRetention).toBe('long');
  });
});
