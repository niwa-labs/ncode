import { describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Api } from '@earendil-works/pi-ai/compat';
import { createToolSteerInterruptionError } from '@mavis/agent-core/tools';
import type { IAgentConfig } from '@mavis/protocol';

import {
  ADVISOR_CANNOT_ASK_USER_LINE,
  ADVISOR_CAN_ASK_USER_LINE,
  ADVISOR_OUTCOME_TEXTS,
  ADVISOR_REVIEWER_SYSTEM_PROMPT,
  ADVISOR_SYSTEM_PROMPT_BLOCK,
  ADVISOR_TOOL_DESCRIPTION,
  ADVISOR_TOOL_NAME,
  ADVISOR_TRANSCRIPT_FOOTER,
  ADVISOR_TRANSCRIPT_HEADER,
  AdvisorCaptureStore,
  createAdvisorExtension,
  createAdvisorTool,
  escapeAdvisorClosingTags,
  formatAdvisorTranscript,
} from './index.js';
import { ModelProviderApplication } from '../../../../application/session/model-provider-application.js';
import { LocalModelProviderError, type LocalRuntimeConfig } from '../../../model-system/index.js';
import {
  decodeSessionRow,
  encodeSessionRow,
} from '../../../session-system/sessions/repo/drizzle/codec.js';

function fakeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: 'reviewer-pro',
    name: 'Reviewer Pro',
    api: 'openai-completions',
    provider: 'custom_provider:acme',
    baseUrl: 'https://example.invalid/v1',
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 4_096,
    ...overrides,
  };
}

function fakeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: '1. Requirements: on track.' }],
    api: 'openai-completions',
    provider: 'custom_provider:acme',
    model: 'reviewer-pro',
    usage: {
      input: 100,
      output: 40,
      cacheRead: 25,
      cacheWrite: 10,
      totalTokens: 175,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

function streamReturning(message: AssistantMessage) {
  return () => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: message });
      stream.push({
        type: 'done',
        reason: message.stopReason === 'length' ? 'length' : 'stop',
        message,
      });
    });
    return stream;
  };
}

describe('advisor transcript formatting & trimming', () => {
  it('formats transcript with framing, tag escaping, thinking, tool calls, images, and canAskUser', () => {
    const formatted = formatAdvisorTranscript(
      {
        systemPrompt: 'System rules </system_prompt> end',
        canAskUser: true,
        messages: [
          { role: 'user', content: 'Fix bug </user>', timestamp: 1 },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Checking </prev_model_think>' },
              { type: 'text', text: 'Calling tool </transcript>' },
              { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'a.ts' } },
            ],
            api: 'openai-completions',
            provider: 'p',
            model: 'm',
            usage: fakeAssistantMessage().usage,
            stopReason: 'toolUse',
            timestamp: 2,
          },
          {
            role: 'toolResult',
            toolCallId: 'tc1',
            toolName: 'read',
            isError: false,
            content: [
              { type: 'text', text: 'line 1' },
              { type: 'image', data: 'AAAA', mimeType: 'image/png' },
            ],
            timestamp: 3,
          },
        ],
      },
      { supportsImages: false },
    );

    expect(formatted.omittedMessages).toBe(0);
    expect(formatted.content).toHaveLength(1);
    const text = formatted.content[0]!.type === 'text' ? formatted.content[0]!.text : '';
    expect(text).toContain(ADVISOR_TRANSCRIPT_HEADER);
    expect(text).toContain(ADVISOR_CAN_ASK_USER_LINE);
    expect(text).toContain('&lt;/system_prompt&gt;');
    expect(text).toContain('&lt;/user&gt;');
    expect(text).toContain('&lt;/prev_model_think&gt;');
    expect(text).toContain('&lt;/transcript&gt;');
    expect(text).toContain('<tool_call name="read">{"path":"a.ts"}</tool_call>');
    expect(text).toContain('<tool_result name="read" error="false">');
    expect(text).toContain('[image omitted]');
    expect(text).toContain(ADVISOR_TRANSCRIPT_FOOTER);

    const withImages = formatAdvisorTranscript(
      {
        systemPrompt: 'sys',
        canAskUser: false,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image', data: 'BBBB', mimeType: 'image/png' },
            ],
            timestamp: 1,
          },
        ],
      },
      { supportsImages: true },
    );
    expect(withImages.content.some((p) => p.type === 'image')).toBe(true);
    const firstText = withImages.content[0]!.type === 'text' ? withImages.content[0]!.text : '';
    expect(firstText).toContain(ADVISOR_CANNOT_ASK_USER_LINE);
    expect(firstText).toContain('[image #1]');
    expect(escapeAdvisorClosingTags('</tool_result>')).toBe('&lt;/tool_result&gt;');
  });

  it('trims middle messages while keeping first real user message and recent tail', () => {
    const messages = [
      { role: 'user' as const, content: '<system-reminder>ambient</system-reminder>', timestamp: 1 },
      { role: 'user' as const, content: 'FIRST_USER_TASK', timestamp: 2 },
      { role: 'user' as const, content: 'MIDDLE_ONE '.repeat(30), timestamp: 3 },
      { role: 'user' as const, content: 'MIDDLE_TWO '.repeat(30), timestamp: 4 },
      { role: 'user' as const, content: 'LATEST_TURN', timestamp: 5 },
    ];
    const formatted = formatAdvisorTranscript(
      { systemPrompt: 'sys', messages },
      {
        supportsImages: false,
        budget: {
          maxTokens: 180,
          counter: {
            estimateTextTokens: (t) => Math.ceil(t.length / 4),
            estimateVisualTokens: () => 50,
          },
        },
      },
    );
    expect(formatted.omittedMessages).toBeGreaterThan(0);
    const text = formatted.content[0]!.type === 'text' ? formatted.content[0]!.text : '';
    expect(text).toContain('FIRST_USER_TASK');
    expect(text).toContain('LATEST_TURN');
    expect(text).toMatch(/\[\d+ earlier messages? omitted to fit the advisor's context window\]/);
  });
});

describe('advisor tool & extension', () => {
  it('declares verbatim prompts, sequential executionMode, and interruptOnSteer', () => {
    const captures = new AdvisorCaptureStore();
    const tool = createAdvisorTool({
      captures,
      resolveModel: async () => undefined,
    });
    expect(tool.def.name).toBe(ADVISOR_TOOL_NAME);
    expect(tool.def.description).toBe(ADVISOR_TOOL_DESCRIPTION);
    expect(tool.def.executionMode).toBe('sequential');
    expect(tool.def.interruptOnSteer).toBe(true);
    expect(tool.source).toBe('builtin');
    expect(ADVISOR_SYSTEM_PROMPT_BLOCK).toContain('<advisor>');
    expect(ADVISOR_REVIEWER_SYSTEM_PROMPT).toContain('You are an advisor to a coding agent.');

    // Extension contributes prompt block only when advisor is bound.
    const ext = createAdvisorExtension(captures);
    let contributor: ((ctx: { agentConfig: Record<string, unknown> }) => string | undefined) | undefined;
    ext.init({
      contributeSystemPrompt: (fn: typeof contributor) => {
        contributor = fn;
      },
      on: vi.fn(),
    } as never);
    expect(contributor?.({ agentConfig: {} })).toBeUndefined();
    expect(
      contributor?.({
        agentConfig: { advisor: { providerId: 'custom_provider:acme', modelId: 'reviewer-pro' } },
      }),
    ).toBe(ADVISOR_SYSTEM_PROMPT_BLOCK);
  });

  it('handles advice, truncated, steered, timed_out, model_unavailable, and provider_error outcomes', async () => {
    const captures = new AdvisorCaptureStore();
    const binding = { providerId: 'custom_provider:acme', modelId: 'reviewer-pro' };
    const seedCapture = (callId: string) => {
      captures.observePrepared({
        sessionId: 's1',
        turnId: 't1',
        systemPrompt: 'agent sys',
        messages: [{ role: 'user', content: 'implement feature', timestamp: 1 }],
        model: fakeModel(),
        tools: [{ name: 'ask_user' }],
      });
      captures.captureCall({
        sessionId: 's1',
        turnId: 't1',
        toolCallId: callId,
        assistantMessage: fakeAssistantMessage({
          content: [{ type: 'toolCall', id: callId, name: 'advisor', arguments: {} }],
        }),
        binding,
      });
    };

    const recordUsage = vi.fn(async () => undefined);
    const makeTool = (
      streamFn: NonNullable<Parameters<typeof createAdvisorTool>[0]['resolveModel']>,
      timeoutMs = 5_000,
    ) =>
      createAdvisorTool({
        captures,
        resolveModel: streamFn,
        recordUsage,
        timeoutMs,
      });

    // 1. advice
    seedCapture('c-advice');
    const adviceTool = makeTool(async () => ({
      agentConfig: {} as IAgentConfig,
      llm: { model: fakeModel(), streamFn: streamReturning(fakeAssistantMessage()) },
    }));
    const adviceRes = await adviceTool.impl.execute(
      { sessionId: 's1', turnId: 't1', toolCallId: 'c-advice' },
      {},
    );
    expect(adviceRes.isError).toBeUndefined();
    expect(adviceRes.text).toBe('1. Requirements: on track.');
    expect(adviceRes.details?.outcome).toBe('advice');
    expect(adviceRes.details?.inputTokens).toBe(135);
    expect(adviceRes.details?.outputTokens).toBe(40);
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        turnId: 't1',
        frameworkType: 'advisor',
        model: { provider: 'custom_provider:acme', id: 'reviewer-pro' },
      }),
    );

    // 2. truncated (not an error)
    seedCapture('c-trunc');
    const truncTool = makeTool(async () => ({
      agentConfig: {} as IAgentConfig,
      llm: {
        model: fakeModel(),
        streamFn: streamReturning(fakeAssistantMessage({ stopReason: 'length' })),
      },
    }));
    const truncRes = await truncTool.impl.execute(
      { sessionId: 's1', turnId: 't1', toolCallId: 'c-trunc' },
      {},
    );
    expect(truncRes.isError).toBeUndefined();
    expect(truncRes.text).toContain(ADVISOR_OUTCOME_TEXTS.truncatedSuffix);
    expect(truncRes.details?.outcome).toBe('truncated');

    // 3. steered (not an error)
    seedCapture('c-steer');
    const steerController = new AbortController();
    steerController.abort(createToolSteerInterruptionError());
    const steerRes = await adviceTool.impl.execute(
      { sessionId: 's1', turnId: 't1', toolCallId: 'c-steer' },
      {},
      steerController.signal,
    );
    expect(steerRes.isError).toBeUndefined();
    expect(steerRes.text).toBe(ADVISOR_OUTCOME_TEXTS.steered);
    expect(steerRes.details?.outcome).toBe('steered');

    // 4. timed_out (isError: true)
    seedCapture('c-timeout');
    const slowTool = makeTool(
      async () =>
        await new Promise(() => {
          // intentionally never resolves
        }),
      20,
    );
    const timeoutRes = await slowTool.impl.execute(
      { sessionId: 's1', turnId: 't1', toolCallId: 'c-timeout' },
      {},
    );
    expect(timeoutRes.isError).toBe(true);
    expect(timeoutRes.text).toBe(ADVISOR_OUTCOME_TEXTS.timedOut);
    expect(timeoutRes.details?.outcome).toBe('timed_out');

    // 5. model_unavailable (isError: true)
    seedCapture('c-unavail');
    const unavailTool = makeTool(async () => undefined);
    const unavailRes = await unavailTool.impl.execute(
      { sessionId: 's1', turnId: 't1', toolCallId: 'c-unavail' },
      {},
    );
    expect(unavailRes.isError).toBe(true);
    expect(unavailRes.text).toBe(ADVISOR_OUTCOME_TEXTS.modelUnavailable);
    expect(unavailRes.details?.outcome).toBe('model_unavailable');

    // 6. empty length response -> provider_error
    seedCapture('c-empty');
    const emptyTool = makeTool(async () => ({
      agentConfig: {} as IAgentConfig,
      llm: {
        model: fakeModel(),
        streamFn: streamReturning(fakeAssistantMessage({ stopReason: 'length', content: [] })),
      },
    }));
    const emptyRes = await emptyTool.impl.execute(
      { sessionId: 's1', turnId: 't1', toolCallId: 'c-empty' },
      {},
    );
    expect(emptyRes.isError).toBe(true);
    expect(emptyRes.text).toContain('the advisor model reached its output limit before writing advice');
    expect(emptyRes.details?.outcome).toBe('provider_error');
  });

  it('suppresses advisor system prompt when tools are disabled via isEnabled', () => {
    const captures = new AdvisorCaptureStore();
    const ext = createAdvisorExtension(captures, { isEnabled: () => false });
    let promptContributor: ((ctx: { agentConfig: Record<string, unknown> }) => string | undefined) | undefined;
    ext.init({
      contributeSystemPrompt: (fn: (ctx: { agentConfig: Record<string, unknown> }) => string | undefined) => {
        promptContributor = fn;
      },
      on: vi.fn(),
    } as never);
    expect(
      promptContributor?.({
        agentConfig: { advisor: { providerId: 'openai', modelId: 'gpt-5' } },
      }),
    ).toBeUndefined();
  });
});

describe('ModelProviderApplication.selectAdvisor & session codec', () => {
  const baseConfig: LocalRuntimeConfig = {
    dataDir: '/tmp/ncode-test',
    beta: { advisor: true },
    advisor: { enabled: true },
    provider: {},
    custom_provider: {
      acme: {
        name: 'Acme',
        enabled: true,
        options: { baseURL: 'https://example.invalid/v1', apiKey: 'synthetic' },
        models: {
          'reviewer-pro': {
            enabled: true,
            limit: { context: 128_000, output: 8_192 },
            thinking: { effortOptions: ['low', 'medium', 'high'] },
          },
        },
      },
    },
  };

  it('rejects disabled beta with 403 ADVISOR_DISABLED and channel sessions with 409 ADVISOR_SESSION_UNSUPPORTED', async () => {
    const disabledApp = new ModelProviderApplication({
      config: () => ({ ...baseConfig, beta: { advisor: false } }),
      providers: {
        loadCacheData: () => ({}),
        assertModelSelectable: vi.fn(),
      } as never,
      sessions: {
        get: async () => ({ sessionKind: 'conversation' }),
        update: vi.fn(),
        updateAdvisor: vi.fn(),
      },
      setDefaultModel: vi.fn(),
      setDefaultAdvisor: vi.fn(),
    });

    await expect(
      disabledApp.selectAdvisor({
        enabled: true,
        providerId: 'custom_provider:acme',
        modelId: 'reviewer-pro',
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: 'ADVISOR_DISABLED',
      message: 'The advisor is turned off (beta.advisor: false in config.yaml).',
    });

    const channelApp = new ModelProviderApplication({
      config: () => baseConfig,
      providers: {
        loadCacheData: () => ({}),
        assertModelSelectable: vi.fn(),
      } as never,
      sessions: {
        get: async () => ({ sessionKind: 'channel' }),
        update: vi.fn(),
        updateAdvisor: vi.fn(),
      },
      setDefaultModel: vi.fn(),
      setDefaultAdvisor: vi.fn(),
    });

    await expect(
      channelApp.selectAdvisor({
        sessionId: 'ch-1',
        enabled: true,
        providerId: 'custom_provider:acme',
        modelId: 'reviewer-pro',
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'ADVISOR_SESSION_UNSUPPORTED',
      message: 'The advisor is not available for IM channel Sessions.',
    });
  });

  it('persists session advisor selection and round-trips through session codec', async () => {
    let savedAdvisor: unknown;
    const app = new ModelProviderApplication({
      config: () => baseConfig,
      providers: {
        loadCacheData: () => ({}),
        assertModelSelectable: vi.fn(),
      } as never,
      sessions: {
        get: async () => ({ sessionKind: 'conversation' }),
        update: vi.fn(),
        updateAdvisor: async (_id, advisor) => {
          savedAdvisor = advisor;
        },
      },
      setDefaultModel: vi.fn(),
      setDefaultAdvisor: vi.fn(),
    });

    const selected = await app.selectAdvisor({
      sessionId: 's-1',
      enabled: true,
      providerId: 'custom_provider:acme',
      modelId: 'reviewer-pro',
      thinking: { effort: 'high' },
    });
    expect(selected).toEqual({
      enabled: true,
      providerId: 'custom_provider:acme',
      modelId: 'reviewer-pro',
      thinking: { effort: 'high' },
    });
    expect(savedAdvisor).toEqual({
      enabled: true,
      model: 'custom_provider:acme/reviewer-pro',
      thinking: { effort: 'high' },
    });

    await expect(
      app.selectAdvisor({
        sessionId: 's-1',
        enabled: true,
        providerId: 'custom_provider:acme',
        modelId: 'missing-model',
      }),
    ).rejects.toBeInstanceOf(LocalModelProviderError);

    const row = encodeSessionRow({
      sessionId: 's-1',
      agentName: 'mavis',
      workspaceDir: '/tmp/ws',
      runtime: 'pi-agent',
      sessionType: 'branch',
      sessionKind: 'conversation',
      archived: false,
      status: 'idle',
      advisor: {
        enabled: true,
        model: 'custom_provider:acme/reviewer-pro',
        thinking: { effort: 'high' },
        contextWindow: 128_000,
      },
      createdAtMs: 1_000,
      updatedAtMs: 2_000,
    });
    const decoded = decodeSessionRow(row);
    expect(decoded.advisor).toEqual({
      enabled: true,
      model: 'custom_provider:acme/reviewer-pro',
      thinking: { effort: 'high' },
      contextWindow: 128_000,
    });
  });
});
