import { describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';

import type { ResolvedAdvisorModel } from '../../service/model-system/index.js';
import { AdvisorCoordinationGuard } from './advisor-coordination.js';
import { createAdvisorReviewHooks } from './advisor-review.js';
import {
  CONDITIONAL_PLAN_ADVISOR_SYSTEM_PROMPT,
  EVIDENCE_ADVISOR_SYSTEM_PROMPT,
  resolveEvidenceAdvisorSystemPrompt,
} from './advisor-tool.js';

const MOCK_MODEL = {
  id: 'MiniMax-M4',
  name: 'MiniMax-M4',
  api: 'anthropic-messages',
  provider: 'minimax',
  baseUrl: 'https://example.invalid',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 16_000,
} as unknown as Model<Api>;

function makeToolResultTranscript(steps: number): AgentMessage[] {
  const msgs: AgentMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'Fix failing test' }], timestamp: 1 } as AgentMessage,
  ];
  for (let i = 1; i <= steps; i += 1) {
    msgs.push({
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M4',
      content: [{ type: 'toolCall', id: `tc_${i}`, name: 'read', arguments: { path: `f${i}.ts` } }],
      stopReason: 'toolUse',
      usage: {
        input: 100,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 120,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: i * 2,
    } as unknown as AgentMessage);
    msgs.push({
      role: 'toolResult',
      toolCallId: `tc_${i}`,
      toolName: 'read',
      content: [{ type: 'text', text: `content ${i}` }],
      isError: false,
      timestamp: i * 2 + 1,
    } as unknown as AgentMessage);
  }
  return msgs;
}

describe('Upgrade 3: Commit-Horizon Trigger & Conditional Plan Off-Thread Advisor', () => {
  it('selects conditional multi-branch decision tree prompt when planStyle=conditional', () => {
    const baseBinding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      effort: 'max',
      contextWindow: 200_000,
      maxOutputTokens: 16_000,
      mode: 'guarded',
      source: 'evidence',
    };
    expect(resolveEvidenceAdvisorSystemPrompt(baseBinding)).toBe(EVIDENCE_ADVISOR_SYSTEM_PROMPT);

    const conditionalBinding: ResolvedAdvisorModel = {
      ...baseBinding,
      planStyle: 'conditional',
    };
    const prompt = resolveEvidenceAdvisorSystemPrompt(conditionalBinding);
    expect(prompt).toBe(CONDITIONAL_PLAN_ADVISOR_SYSTEM_PROMPT);
    expect(prompt).toContain('DIAGNOSIS:');
    expect(prompt).toContain('CHECK:');
    expect(prompt).toContain('IF <observable outcome A>');
    expect(prompt).toContain('IF <observable outcome B>');
    expect(prompt).toContain('ELSE -> uncovered');
  });

  it('tracks commit-horizon ladder (horizon, horizon * 1.6) only when repoMutationCount === 0 and respects maxCalls cap', () => {
    const guard = new AdvisorCoordinationGuard();
    // Before step 10 -> no rung due
    for (let s = 1; s < 10; s += 1) {
      guard.recordWorkerStep('s-h');
      expect(guard.nextDueHorizonRung('s-h', 10)).toBeUndefined();
    }
    // Step 10 -> rung 10 due
    guard.recordWorkerStep('s-h');
    expect(guard.nextDueHorizonRung('s-h', 10)).toBe(10);
    guard.markHorizonRungFired('s-h', 10);
    expect(guard.nextDueHorizonRung('s-h', 10)).toBeUndefined();

    // Steps 11..15 -> no rung due
    for (let s = 11; s < 16; s += 1) {
      guard.recordWorkerStep('s-h');
      expect(guard.nextDueHorizonRung('s-h', 10)).toBeUndefined();
    }
    // Step 16 (round(10 * 1.6)) -> rung 16 due!
    guard.recordWorkerStep('s-h');
    expect(guard.nextDueHorizonRung('s-h', 10)).toBe(16);

    // Once a real repo mutation happens -> horizon trigger stops firing!
    guard.recordRepoMutation('s-h');
    expect(guard.nextDueHorizonRung('s-h', 10)).toBeUndefined();

    // Verify maxCalls budget enforcement
    const g2 = new AdvisorCoordinationGuard();
    for (let i = 1; i <= 4; i += 1) {
      const acq = g2.tryAcquire('s-cap', 'commit_horizon', { maxCalls: 4, skipCoverageDedupe: true });
      expect(acq.allowed).toBe(true);
      g2.complete('s-cap', 'commit_horizon', true, { evidenceOrdinal: i });
    }
    const fifth = g2.tryAcquire('s-cap', 'commit_horizon', { maxCalls: 4, skipCoverageDedupe: true });
    expect(fifth.allowed).toBe(false);
    if (!fifth.allowed) {
      expect(fifth.reason).toBe('budget_exhausted');
    }
  });

  it('fires off-thread conditional advisor at commit horizon with compact evidence packet and physically empty tool list', async () => {
    const guard = new AdvisorCoordinationGuard();
    const capturedRequests: { systemPrompt: string; tools: unknown; userText: string }[] = [];

    const streamFn = vi.fn(async (_model, context) => {
      const systemMsg = Array.isArray(context.messages)
        ? context.messages.find((m: { role?: string }) => m.role === 'system')
        : undefined;
      const resolvedSystemPrompt =
        typeof context.systemPrompt === 'string' && context.systemPrompt.length > 0
          ? context.systemPrompt
          : typeof systemMsg?.content === 'string'
            ? systemMsg.content
            : '';
      const resolvedTools = context.tools ?? systemMsg?.toolsAdded;
      capturedRequests.push({
        systemPrompt: resolvedSystemPrompt,
        tools: resolvedTools,
        userText: JSON.stringify(context.messages),
      });
      const finalMsg: AssistantMessage = {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text:
              'VERDICT: revise\n' +
              'DIAGNOSIS: Parser skips empty EOF token [E1]\n' +
              'CHECK: pnpm test parser\n' +
              'IF test fails with EOF -> edit src/parser.ts:42\n' +
              'IF test passes -> inspect src/lexer.ts:18\n' +
              'ELSE -> uncovered',
          },
        ],
        api: 'anthropic-messages',
        provider: 'minimax',
        model: 'MiniMax-M4',
        usage: {
          input: 1_200,
          output: 120,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 1_320,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'done', reason: 'stop', message: finalMsg };
        },
        result: async () => finalMsg,
      };
    });

    const binding: ResolvedAdvisorModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-M4',
      effort: 'max',
      contextWindow: 200_000,
      maxOutputTokens: 16_000,
      mode: 'guarded',
      source: 'evidence',
      horizonSteps: 3,
      planStyle: 'conditional',
      maxCalls: 4,
    };

    const hooksFactory = createAdvisorReviewHooks({
      coordinationGuard: guard,
      resolveModel: async () => ({
        agentConfig: {},
        llm: {
          model: MOCK_MODEL,
          thinkingLevel: 'max',
          streamFn: streamFn as never,
        } as never,
      }),
      buildPayloadTransform: () => undefined,
      getMaxEvidenceOrdinal: () => 3,
      buildEvidenceBriefPacket: (_sid, req) => ({
        packetText: `## ${req.artifactTitle}\n[E1] parser.ts:42\n${req.artifactBody}\nQuestion: ${req.question ?? ''}`,
        citedEvidenceIds: ['E1'],
        blindSpotEvidenceIds: [],
        maxEvidenceOrdinal: 3,
        estimatedTokens: 900,
      }),
    });

    const hooks = hooksFactory({
      sessionId: 'sess-horizon-1',
      turnId: 'turn-1',
      advisor: binding,
      canAppend: () => true,
    });
    const beforeLlm = hooks.beforeLlmCall![0]!;

    // Steps 1 & 2: below horizon=3 -> no call
    for (let step = 1; step <= 2; step += 1) {
      const msgs = makeToolResultTranscript(step);
      const res = await beforeLlm({
        sessionId: 'sess-horizon-1',
        turnId: 'turn-1',
        phase: 'iteration',
        messages: msgs,
        canonicalMessages: msgs,
        model: MOCK_MODEL,
        systemPrompt: 'worker system',
        tools: [{ name: 'read', description: 'read', parameters: {} }],
      } as never);
      expect(res).toBeUndefined();
      expect(capturedRequests).toHaveLength(0);
    }

    // Step 3: hits horizon=3 with repoMutationCount === 0 -> fires off-thread conditional advisor!
    const msgs3 = makeToolResultTranscript(3);
    const res3 = await beforeLlm({
      sessionId: 'sess-horizon-1',
      turnId: 'turn-1',
      phase: 'iteration',
      messages: msgs3,
      canonicalMessages: msgs3,
      model: MOCK_MODEL,
      systemPrompt: 'worker system',
      tools: [{ name: 'read', description: 'read', parameters: {} }],
    } as never);

    expect(res3?.type).toBe('appendMessage');
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.systemPrompt).toBe(CONDITIONAL_PLAN_ADVISOR_SYSTEM_PROMPT);
    expect(capturedRequests[0]!.tools).toBeUndefined(); // Physically empty tool list!
    expect(capturedRequests[0]!.userText).toContain('Commit-Horizon Decision Brief');
    expect(capturedRequests[0]!.userText).toContain('[E1]');

    // Step 4: structural stall queued by Upgrade 2a -> fires budgeted advisor consultation!
    guard.recordStructuralStall('sess-horizon-1', {
      kind: 'repeat_notice',
      toolName: 'read',
      stepCount: 4,
      repeatHits: 1,
      steps: [2, 3, 4],
      decisionKey: 'structural_repeat:abc:3',
      notice: '[runtime-observation] Identical call+output repeated 3x (steps s2, s3, s4)',
    });
    const msgs4 = makeToolResultTranscript(4);
    const res4 = await beforeLlm({
      sessionId: 'sess-horizon-1',
      turnId: 'turn-1',
      phase: 'iteration',
      messages: msgs4,
      canonicalMessages: msgs4,
      model: MOCK_MODEL,
      systemPrompt: 'worker system',
      tools: [{ name: 'read', description: 'read', parameters: {} }],
    } as never);

    expect(res4?.type).toBe('appendMessage');
    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[1]!.userText).toContain('Structural Stall / Oscillation Escalation Brief');
  });
});
