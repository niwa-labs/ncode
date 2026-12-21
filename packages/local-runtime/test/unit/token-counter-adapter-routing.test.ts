import { describe, expect, it, vi } from 'vitest';

import { RespDataType } from '@mavis/agent-core/protocol/agent-message';
import { RuntimeEventType } from '@mavis/protocol';
import { ContextUsageTurnTracker } from '../../src/context/context-usage-turn-tracker.js';
import { HttpRemoteTokenCounter } from '../../src/context/remote-token-counter.js';
import { resolveRemoteTokenCounterAdapter } from '../../src/context/token-counter-adapters/registry.js';
import { buildResponsesInputTokensUrl } from '../../src/context/token-counter-adapters/responses.js';
import type { RemoteTokenCountContext } from '../../src/context/token-counter-adapters/types.js';

function makeContext(baseUrl: string, api = 'openai-completions'): RemoteTokenCountContext {
  return {
    model: { id: 'glm-5.3', api, provider: 'custom_provider', baseUrl, input: ['text'] },
    apiKey: 'sk-test',
    systemPrompt: 'hi',
    messages: [],
    tools: [],
  } as unknown as RemoteTokenCountContext;
}

describe('remote token counter adapter routing (issue #258)', () => {
  it('routes Zhipu general API-plan base URLs to the zhipu tokenizer', () => {
    for (const baseUrl of [
      'https://api.z.ai/api/paas/v4',
      'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    ]) {
      const ctx = makeContext(baseUrl);
      const adapter = resolveRemoteTokenCounterAdapter(ctx);
      expect(adapter?.id).toBe('zhipu-tokenizer');
      expect(adapter?.buildRequest(ctx)?.url).toMatch(/\/api\/paas\/v4\/tokenizer$/u);
    }
  });

  it('routes Zhipu coding-plan base URLs to the zhipu tokenizer on the coding-plan root', () => {
    for (const host of ['api.z.ai', 'open.bigmodel.cn']) {
      for (const path of ['/api/coding/paas/v4', '/api/coding/paas/v4/chat/completions']) {
        const ctx = makeContext(`https://${host}${path}`);
        const adapter = resolveRemoteTokenCounterAdapter(ctx);
        expect(adapter?.id).toBe('zhipu-tokenizer');
        expect(adapter?.buildRequest(ctx)?.url).toBe(
          `https://${host}/api/coding/paas/v4/tokenizer`,
        );
      }
    }
  });

  it('routes Kimi base URLs to the kimi estimator', () => {
    const adapter = resolveRemoteTokenCounterAdapter(makeContext('https://api.moonshot.cn/v1'));
    expect(adapter?.id).toBe('kimi-estimate-token-count');
  });

  it('keeps unrelated OpenAI-compatible providers on generic-responses', () => {
    const adapter = resolveRemoteTokenCounterAdapter(
      makeContext('https://gateway.example.com/v1'),
    );
    expect(adapter?.id).toBe('generic-responses');
  });
});

describe('buildResponsesInputTokensUrl version handling (issue #258)', () => {
  it('keeps /v1 base URLs unchanged', () => {
    expect(buildResponsesInputTokensUrl('https://api.example.com/v1')).toBe(
      'https://api.example.com/v1/responses/input_tokens',
    );
  });

  it('appends /v1 when the base URL has no version segment', () => {
    expect(buildResponsesInputTokensUrl('https://api.example.com')).toBe(
      'https://api.example.com/v1/responses/input_tokens',
    );
    expect(buildResponsesInputTokensUrl('https://api.example.com/openai')).toBe(
      'https://api.example.com/openai/v1/responses/input_tokens',
    );
  });

  it('does not double the version for base URLs already ending in a version segment', () => {
    expect(buildResponsesInputTokensUrl('https://api.z.ai/api/coding/paas/v4')).toBe(
      'https://api.z.ai/api/coding/paas/v4/responses/input_tokens',
    );
    expect(buildResponsesInputTokensUrl('https://gateway.example.com/v2')).toBe(
      'https://gateway.example.com/v2/responses/input_tokens',
    );
  });

  it('strips chat/completions and responses suffixes before resolving the root', () => {
    expect(buildResponsesInputTokensUrl('https://api.example.com/v1/chat/completions')).toBe(
      'https://api.example.com/v1/responses/input_tokens',
    );
    expect(
      buildResponsesInputTokensUrl('https://open.bigmodel.cn/api/paas/v4/chat/completions'),
    ).toBe('https://open.bigmodel.cn/api/paas/v4/responses/input_tokens');
    expect(buildResponsesInputTokensUrl('https://api.example.com/v1/responses')).toBe(
      'https://api.example.com/v1/responses/input_tokens',
    );
  });

  it('keeps the MiniMax anthropic-compat stripping behavior stable', () => {
    expect(
      buildResponsesInputTokensUrl('https://api.minimaxi.com/anthropic', {
        stripMessagesCompatibilityPrefix: true,
      }),
    ).toBe('https://api.minimaxi.com/v1/responses/input_tokens');
  });

  it('falls back to string handling for non-URL base values', () => {
    expect(buildResponsesInputTokensUrl('not a url/api/paas/v4')).toBe(
      'not a url/api/paas/v4/responses/input_tokens',
    );
  });
});

describe('ContextUsageTurnTracker with Pi 1.6 sectioned system messages', () => {
  it('replays system sections across multiple system messages and emits all 6 anchored components without double-counting system text in MESSAGES', async () => {
    const baseText = 'You are Ncode, a helpful coding assistant.';
    const memoryText = '<memory>Project uses pnpm and vitest.</memory>';
    const skillsText = '<skills>testing-workflow: run pnpm verify</skills>';
    const fullPrompt = [baseText, memoryText, skillsText].join('\n\n');
    const memoryStart = fullPrompt.indexOf(memoryText);
    const skillsStart = fullPrompt.indexOf(skillsText);

    const tracker = new ContextUsageTurnTracker(1_000_000, [
      { kind: 'MEMORY', startOffset: memoryStart, endOffset: memoryStart + memoryText.length },
      { kind: 'SKILLS', startOffset: skillsStart, endOffset: skillsStart + skillsText.length },
    ]);

    const wrapped = tracker.wrapStreamFn((() => ({
      async *[Symbol.asyncIterator]() {},
      result: async () => ({}),
    })) as never);

    // Pi 1.6 context-wire shape: runtime tool-only header (content: '') followed by sections patch
    await wrapped(
      { id: 'MiniMax-M3.1-Flash', api: 'anthropic-messages', provider: 'minimax', contextWindow: 1_000_000 } as never,
      {
        messages: [
          {
            role: 'system',
            content: '',
            toolsAdded: [
              {
                name: 'Read',
                description: 'Read a file from disk',
                parameters: { type: 'object', properties: { path: { type: 'string' } } },
              },
            ],
            timestamp: 0,
          },
          {
            role: 'system',
            content: '',
            sections: {
              base: baseText,
              memory: memoryText,
              skills: skillsText,
            },
            timestamp: 1,
          },
          {
            role: 'user',
            content: 'Reply OK',
            timestamp: 2,
          },
        ],
      } as never,
      undefined,
    );

    const decorated = await tracker.decorateRuntimeEvent({
      type: RuntimeEventType.STREAM_RESP,
      payload: {
        stream_resp: JSON.stringify({
          type: RespDataType.AgentMessage,
          agent_message: {
            role: 'assistant',
            content: 'OK',
            usage: {
              input_tokens: 1000,
              output_tokens: 10,
              cache_read_tokens: 500,
              cache_write_tokens: 0,
              context_window: 1_000_000,
            },
          },
        }),
      },
    } as never);

    const parsed = JSON.parse(decorated.payload!.stream_resp as string);
    const cu = parsed.agent_message.context_usage;
    expect(cu).toBeDefined();
    expect(cu.totalCountSource).toBe('PROVIDER_USAGE_ANCHORED');
    expect(cu.components).toHaveLength(6);
    const byKind = Object.fromEntries(
      cu.components.map((c: { kind: string; tokens: number }) => [c.kind, c.tokens]),
    );
    expect(byKind.SYSTEM_PROMPT).toBeGreaterThan(0);
    expect(byKind.MEMORY).toBeGreaterThan(0);
    expect(byKind.TOOLS).toBeGreaterThan(0);
    expect(byKind.SKILLS).toBeGreaterThan(0);
    expect(byKind.MESSAGES).toBeGreaterThan(0);
    // MESSAGES must be much smaller than SYSTEM_PROMPT + MEMORY + SKILLS + TOOLS since user message is just "Reply OK"
    expect(byKind.MESSAGES).toBeLessThan(byKind.SYSTEM_PROMPT + byKind.TOOLS);
  });
});

describe('RemoteTokenCounter fetchFn precedence', () => {
  it('prefers per-request ctx.fetchFn over constructor customFetchFn', async () => {
    const constructorFetch = vi.fn(
      async () => new Response(JSON.stringify({ input_tokens: 1 }), { status: 200 }),
    );
    const requestFetch = vi.fn(
      async () => new Response(JSON.stringify({ input_tokens: 42 }), { status: 200 }),
    );
    const counter = new HttpRemoteTokenCounter({
      fetchFn: constructorFetch as unknown as typeof fetch,
    });
    const ctx = {
      model: {
        id: 'MiniMax-M4',
        api: 'anthropic-messages',
        provider: 'minimax',
        baseUrl: 'https://code.minimax.io/mavis/api/v1/llm/v1',
        input: ['text'],
      },
      apiKey: 'sk-test',
      systemPrompt: 'hello',
      messages: [],
      tools: [],
      fetchFn: requestFetch as unknown as typeof fetch,
    } as unknown as RemoteTokenCountContext;

    const result = await counter.countContextTokens(ctx);
    expect(result).toMatchObject({ source: 'remote', tokens: 42 });
    expect(requestFetch).toHaveBeenCalledOnce();
    expect(constructorFetch).not.toHaveBeenCalled();
  });
});
