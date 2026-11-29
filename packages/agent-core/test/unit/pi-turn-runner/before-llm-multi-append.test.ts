import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import type { PiBeforeLlmCallHook, PiHistoryChangedHookInput } from '../../../src/pi-turn-runner/hooks.js';
import { PiTurnRunner } from '../../../src/pi-turn-runner/pi-turn-runner.js';
import {
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from '../../../src/protocol/runtime-event.js';

const MODEL = {
  id: 'fixture-model',
  name: 'fixture-model',
  api: 'openai-completions',
  provider: 'custom_provider:fixture',
  baseUrl: 'https://example.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 1024,
} as Model<any>;

function doneStream() {
  const final: AssistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: 'done' }],
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 10,
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'done', reason: 'stop', message: final });
  stream.end(final);
  return stream;
}

function makeMarker(customType: string, content: string, timestamp: number) {
  return {
    role: 'custom' as const,
    customType,
    content,
    display: false as const,
    timestamp,
  };
}

async function runWithBeforeLlmHooks(hooks: readonly PiBeforeLlmCallHook[]) {
  const seenProviderMessages: AgentMessage[][] = [];
  const historyChanges: PiHistoryChangedHookInput[] = [];
  const events: RuntimeEvent[] = [];
  await new PiTurnRunner().runTurn({
    sessionId: 'sess-multi',
    turnId: 'turn-multi',
    systemPrompt: 'sys',
    userMessage: { text: 'hello user', timestamp: 1 },
    llm: {
      model: MODEL,
      apiKey: 'sk-test',
      streamFn: (_model, context) => {
        seenProviderMessages.push([...context.messages]);
        return doneStream();
      },
    },
    toolConfig: { tools: [], context: {} as never, disableBuiltinToolFallback: true },
    eventWriter: {
      pushRuntime: async (event) => {
        events.push(event);
      },
    },
    hooks: {
      beforeLlmCallHook: hooks,
      onHistoryChangedHook: [
        (change) => {
          historyChanges.push(change);
        },
      ],
    },
  });
  return { seenProviderMessages, historyChanges, events };
}

describe('runBeforeLLM multi-append pipeline', () => {
  it('runs multiple tail appendMessage hooks in sequence and exposes prior appends to later hooks', async () => {
    const first = makeMarker('budget_a', 'first marker', 2);
    const second = makeMarker('cadence_b', 'second marker', 3);
    const secondHookSeen: { messages: number; canonical: number; sawFirst: boolean }[] = [];

    const { seenProviderMessages, historyChanges } = await runWithBeforeLlmHooks([
      () => ({ type: 'appendMessage', reason: 'budget_a', message: first }),
      (input) => {
        secondHookSeen.push({
          messages: input.messages.length,
          canonical: input.canonicalMessages.length,
          sawFirst: input.canonicalMessages.includes(first) && input.messages.includes(first),
        });
        return { type: 'appendMessage', reason: 'cadence_b', message: second };
      },
    ]);

    expect(secondHookSeen).toEqual([{ messages: 2, canonical: 2, sawFirst: true }]);
    expect(seenProviderMessages).toHaveLength(1);
    const sentText = JSON.stringify(seenProviderMessages[0]);
    expect(sentText).toContain('first marker');
    expect(sentText).toContain('second marker');
    expect(sentText.indexOf('first marker')).toBeLessThan(sentText.indexOf('second marker'));

    const durable = JSON.stringify(historyChanges.flatMap((c) => c.messages));
    expect(durable).toContain('first marker');
    expect(durable).toContain('second marker');
  });

  it('supports before-current-user placement together with tail appends and inserts afterCommit before tailMessages', async () => {
    const tailBefore = makeMarker('budget_tail', 'budget tail marker', 2);
    const beforeUser = makeMarker('placed_before_user', 'placed before user', 3);
    const afterCommitMarker = makeMarker('after_commit_note', 'after commit note', 4);
    const tailAfter = makeMarker('second_tail', 'second tail marker', 5);

    const { seenProviderMessages, historyChanges } = await runWithBeforeLlmHooks([
      (input) => ({
        type: 'replaceMessages',
        messages: input.canonicalMessages,
        metadata: {
          replacementId: 'rep-1',
          strategyVersion: 'v1',
          summary: '',
          firstKeptIndex: 0,
          compactedMessages: [],
          keptMessages: input.canonicalMessages,
        },
        afterCommit: async () => afterCommitMarker,
      }),
      () => ({ type: 'appendMessage', reason: 'budget_tail', message: tailBefore }),
      () => ({
        type: 'appendMessage',
        reason: 'placed_before_user',
        placement: 'before-current-user',
        message: beforeUser,
      }),
      () => ({ type: 'appendMessage', reason: 'second_tail', message: tailAfter }),
    ]);

    expect(seenProviderMessages).toHaveLength(1);
    const sent = JSON.stringify(seenProviderMessages[0]);
    const idxPlaced = sent.indexOf('placed before user');
    const idxUser = sent.indexOf('hello user');
    const idxAfterCommit = sent.indexOf('after commit note');
    const idxTail1 = sent.indexOf('budget tail marker');
    const idxTail2 = sent.indexOf('second tail marker');

    expect(idxPlaced).toBeGreaterThan(-1);
    expect(idxPlaced).toBeLessThan(idxUser);
    expect(idxUser).toBeLessThan(idxAfterCommit);
    expect(idxAfterCommit).toBeLessThan(idxTail1);
    expect(idxTail1).toBeLessThan(idxTail2);

    const durable = JSON.stringify(historyChanges.flatMap((c) => c.messages));
    expect(durable).toContain('placed before user');
    expect(durable).toContain('after commit note');
    expect(durable).toContain('budget tail marker');
    expect(durable).toContain('second tail marker');
  });

  it('aborts when a durable replaceMessages arrives after a pending appendMessage', async () => {
    const marker = makeMarker('budget_a', 'first marker', 2);
    const { seenProviderMessages, events } = await runWithBeforeLlmHooks([
      () => ({ type: 'appendMessage', reason: 'budget_a', message: marker }),
      (input) => ({
        type: 'replaceMessages',
        messages: input.canonicalMessages,
        metadata: {
          replacementId: 'rep-late',
          strategyVersion: 'v1',
          summary: '',
          firstKeptIndex: 0,
          compactedMessages: [],
          keptMessages: input.canonicalMessages,
        },
      }),
    ]);

    expect(seenProviderMessages).toHaveLength(0);
    const failed = events.find(
      (event) =>
        event.type === RuntimeEventType.SESSION_STATUS &&
        event.payload?.status === RuntimeEventStatus.FAILED,
    );
    expect(failed).toBeDefined();
    expect(JSON.stringify(failed)).toContain(
      'beforeLlmCall durable replacement after a pending appendMessage is unsupported',
    );
  });
});
