import { RespDataType } from '@mavis/agent-core/protocol/agent-message';
import { RuntimeEventType, type IRuntimeEvent } from '@mavis/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LocalAgentTurnRunner } from '../../../local-runtime-v2/src/service/turn-system/agent-host/runner/local-agent-turn-runner.js';

// An output recall tells the session projection whether the recalled attempt
// is followed by a retry. Only then may the wire frame be marked messages-only
// (and only then does exec/ACP stop treating the rewind as a withdrawn turn).

const finalMessage = (content: string): IRuntimeEvent =>
  ({
    schema: 'runtime.event/v1',
    event_id: `evt_${content}`,
    session_id: 'ses',
    turn_id: 'turn',
    type: RuntimeEventType.STREAM_RESP,
    payload: {
      stream_resp: JSON.stringify({
        type: RespDataType.AgentMessage,
        agent_message: { msg_id: `msg_${content}`, msg_content: content },
      }),
    },
  }) as IRuntimeEvent;

type Verdict = {
  pass: boolean;
  action?: 'allow' | 'reject' | 'replace' | 'guide';
  suggestion?: string;
  guide_prompt?: string;
};

function harness(options: {
  inputVerdict?: Promise<Verdict>;
  outputVerdicts?: Verdict[];
  attempt: (input: { signal?: AbortSignal; push: (text: string) => Promise<void>; n: number }) => Promise<void>;
}) {
  const events: IRuntimeEvent[] = [];
  const eventWriter = {
    events,
    async pushRuntime(event: IRuntimeEvent) {
      events.push(event);
    },
    async appendEvents(next: IRuntimeEvent[]) {
      events.push(...next);
    },
  };
  const outputVerdicts = [...(options.outputVerdicts ?? [])];
  const reviewContent = vi.fn(async (_text: string, scene: number) => {
    if (scene === 300) return options.inputVerdict ?? { pass: true, action: 'allow' };
    return outputVerdicts.shift() ?? { pass: true, action: 'allow' };
  });
  const onOutputRecall = vi.fn(async () => undefined);
  const recallOutputAttemptHistory = vi.fn(async () => undefined);
  let attempts = 0;
  const runner = new LocalAgentTurnRunner({
    reviewContent: reviewContent as never,
    outputSafetyRetryDelay: async () => {},
    piRunner: {
      async runTurn(input) {
        attempts += 1;
        await options.attempt({
          ...(input.signal ? { signal: input.signal } : {}),
          push: (text) => input.eventWriter.pushRuntime(finalMessage(text)),
          n: attempts,
        });
      },
    },
  });
  const run = () =>
    runner.runTurn({
      workspaceDir: '/tmp/ws',
      systemPrompt: 'base',
      userMessage: { text: 'question' },
      reviewUserInput: 'question',
      llm: { model: {} as never },
      sessionId: 'ses',
      turnId: 'turn',
      eventWriter,
      onOutputRecall,
      recallOutputAttemptHistory,
      toolContext: { agentName: 'test', parentAgentConfig: {}, trustedExactWritePaths: [], eventWriter } as never,
    });
  return { run, events, onOutputRecall, recallOutputAttemptHistory };
}

afterEach(() => vi.restoreAllMocks());

describe('output recall and the retry flag', () => {
  it('marks the recall of an attempt that output review regenerates', async () => {
    const { run, onOutputRecall } = harness({
      outputVerdicts: [{ pass: false, action: 'guide', guide_prompt: 'say it differently' }],
      attempt: async ({ push, n }) => push(n === 1 ? 'first draft' : 'second draft'),
    });

    const result = await run();

    expect(result.retracted).toBe(false);
    expect(onOutputRecall).toHaveBeenCalledOnce();
    expect(onOutputRecall).toHaveBeenCalledWith(expect.objectContaining({ replacedByRetry: true }));
  });

  it('marks the recall when an input guide sends the draft back to the model', async () => {
    let resolveInput!: (verdict: Verdict) => void;
    const inputVerdict = new Promise<Verdict>((resolve) => {
      resolveInput = resolve;
    });
    const { run, onOutputRecall } = harness({
      inputVerdict,
      attempt: async ({ push, signal, n }) => {
        if (n === 1) {
          await push('draft one');
          resolveInput({ pass: false, action: 'guide', guide_prompt: 'GUIDE' });
          if (!signal?.aborted) {
            await new Promise<void>((resolve) =>
              signal?.addEventListener('abort', () => resolve(), { once: true }),
            );
          }
          return;
        }
        await push('draft two');
      },
    });

    await run();

    expect(onOutputRecall).toHaveBeenCalled();
    for (const [recall] of onOutputRecall.mock.calls as unknown as [Record<string, unknown>][]) {
      expect(recall).toMatchObject({ replacedByRetry: true });
    }
  });

  it('does not mark the recall when a safety replacement ends the turn', async () => {
    let resolveInput!: (verdict: Verdict) => void;
    const inputVerdict = new Promise<Verdict>((resolve) => {
      resolveInput = resolve;
    });
    const { run, onOutputRecall, events } = harness({
      inputVerdict,
      attempt: async ({ push }) => {
        await push('DRAFT');
        resolveInput({ pass: false, action: 'replace', suggestion: 'fixed answer' });
      },
    });

    await run();

    expect(JSON.stringify(events)).toContain('fixed answer');
    // The draft was forwarded before the verdict arrived; the recall is what withdraws it.
    expect(onOutputRecall).toHaveBeenCalledOnce();
    expect(onOutputRecall.mock.calls[0]?.[0]).not.toHaveProperty('replacedByRetry');
  });
});
