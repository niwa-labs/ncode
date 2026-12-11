import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _initFlightRecorderForTests } from '@mavis/logging';

import {
  Agent,
  type AgentEvent,
  type AgentTool,
  type StreamFn,
  type runAgentLoop,
} from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from '@earendil-works/pi-ai';
import { Type } from '@sinclair/typebox';
import { afterAll, describe, expect, it } from 'vitest';

import { DatabaseClient } from '../../infra/db/client.js';
import { initializeDatabase } from '../../infra/db/initialize.js';
import { createDurableHistoryStorage } from '../session-system/messages/history/durable-canonical-history-provider.js';
import {
  createStandaloneNativeForeground,
  openDurableRuntimeOrchestration,
} from './runtime-orchestration.js';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TEST_MODEL: Model<'openai-completions'> = {
  id: 'fixture-model',
  name: 'Fixture Model',
  api: 'openai-completions',
  provider: 'fixture',
  baseUrl: 'https://fixture.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
};

function makeAssistantMessage(
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: 'assistant',
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    content: [{ type: 'text', text: 'ok' }],
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
    ...overrides,
  };
}

function scriptedStream(
  responses: readonly ((
    callIndex: number,
    options?: { readonly signal?: AbortSignal },
  ) => AssistantMessage | Promise<AssistantMessage>)[],
): StreamFn {
  let index = 0;
  return (_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    const callIndex = index++;
    const factory = responses[callIndex];
    if (!factory) {
      throw new Error(`Unexpected LLM call #${callIndex}`);
    }
    void (async () => {
      try {
        const finalMessage = await factory(callIndex, options);
        stream.push({ type: 'start', partial: { ...finalMessage, content: [] } });
        if (finalMessage.stopReason === 'error' || finalMessage.stopReason === 'aborted') {
          stream.push({
            type: 'error',
            reason: finalMessage.stopReason,
            error: finalMessage,
          });
        } else {
          stream.push({
            type: 'done',
            reason: finalMessage.stopReason,
            message: finalMessage,
          });
        }
        stream.end(finalMessage);
      } catch (error) {
        const failed = makeAssistantMessage({
          stopReason: 'error',
          errorMessage: error instanceof Error ? error.message : String(error),
          content: [],
        });
        stream.push({ type: 'error', reason: 'error', error: failed });
        stream.end(failed);
      }
    })();
    return stream;
  };
}

interface ForegroundFixture {
  readonly label: string;
  readonly foregroundLoop: (sessionId: string) => typeof runAgentLoop;
  close(): Promise<void>;
}

async function openDaemonFixture(): Promise<ForegroundFixture> {
  const dataDir = tempDir('native-fg-daemon-');
  const database = new DatabaseClient({ dataDir: join(dataDir, 'db') });
  await initializeDatabase({ database, dataDir: join(dataDir, 'db') });
  const storage = await createDurableHistoryStorage({ dataDir, ownsSystemRoot: true });
  const { orchestration } = await openDurableRuntimeOrchestration({
    durableSystem: storage.system!,
    nativeForeground: true,
    db: database.db,
    nowMs: Date.now,
  });
  return {
    label: 'daemon',
    foregroundLoop: orchestration.foregroundLoop!,
    close: async () => {
      await orchestration.close();
      await storage.dispose();
      database.close();
    },
  };
}

async function openStandaloneFixture(): Promise<ForegroundFixture> {
  const standalone = createStandaloneNativeForeground({ nowMs: Date.now });
  return {
    label: 'standalone (--no-daemon)',
    foregroundLoop: standalone.foregroundLoop,
    close: () => standalone.close(),
  };
}

describe.each([
  { name: 'daemon', open: openDaemonFixture },
  { name: 'standalone (--no-daemon)', open: openStandaloneFixture },
])('NativeForeground parity ($name)', ({ open }) => {
  it('executes catalog tools, deferred resolveMissingTool, custom missingToolMessage, and preserves structuredContent', async () => {
    const fixture = await open();
    try {
      const executed: string[] = [];
      const started: string[] = [];
      const afterSeen: Array<{ name: string; structuredContent: unknown }> = [];
      const catalogTool: AgentTool<any> = {
        name: 'catalog_echo',
        label: 'Catalog Echo',
        description: 'Echoes input',
        parameters: Type.Object({ value: Type.String() }),
        execute: async (_callId, params) => {
          executed.push(`catalog:${params.value}`);
          return {
            content: [{ type: 'text', text: `echo:${params.value}` }],
            details: { raw: params.value },
            structuredContent: { structuredValue: params.value },
          };
        },
      };
      const deferredTool: AgentTool<any> = {
        name: 'deferred_lookup',
        label: 'Deferred Lookup',
        description: 'Hidden deferred tool resolved on demand',
        parameters: Type.Object({ key: Type.String() }),
        execute: async (_callId, params) => {
          executed.push(`deferred:${params.key}`);
          return {
            content: [{ type: 'text', text: `found:${params.key}` }],
            details: { source: 'deferred' },
          };
        },
      };

      const streamFn = scriptedStream([
        () =>
          makeAssistantMessage({
            stopReason: 'toolUse',
            content: [
              {
                type: 'toolCall',
                id: 'tc-catalog',
                name: 'catalog_echo',
                arguments: { value: 'alpha' },
              },
              {
                type: 'toolCall',
                id: 'tc-deferred',
                name: 'deferred_lookup',
                arguments: { key: 'beta' },
              },
              {
                type: 'toolCall',
                id: 'tc-unknown',
                name: 'not_registered',
                arguments: {},
              },
            ],
          }),
        () =>
          makeAssistantMessage({
            stopReason: 'stop',
            content: [{ type: 'text', text: 'ALL_DONE' }],
          }),
      ]);

      const events: AgentEvent[] = [];
      const agent = new Agent({
        runLoop: fixture.foregroundLoop('sess-parity-tools'),
        identity: { attribution: null },
        initialState: {
          model: TEST_MODEL,
          thinkingLevel: 'off',
          tools: [catalogTool],
          messages: [],
        },
        convertToLlm: (messages) => messages as never,
        streamFn,
        resolveMissingTool: (call) =>
          call.name === 'deferred_lookup' ? deferredTool : undefined,
        missingToolMessage: (name) => `Custom refusal for ${name}`,
        onToolExecutionStart: ({ toolCall }) => {
          started.push(toolCall.name);
        },
        afterToolCall: async ({ toolCall, result }) => {
          afterSeen.push({
            name: toolCall.name,
            structuredContent: result.structuredContent,
          });
          return undefined;
        },
      });
      agent.subscribe((event) => {
        events.push(event);
      });

      await agent.prompt('run all tools');

      expect(executed).toEqual(['catalog:alpha', 'deferred:beta']);
      expect(started).toEqual(['catalog_echo', 'deferred_lookup']);
      expect(afterSeen.find((entry) => entry.name === 'catalog_echo')?.structuredContent).toEqual({
        structuredValue: 'alpha',
      });
      const unknownEnd = events.find(
        (event): event is Extract<AgentEvent, { type: 'tool_execution_end' }> =>
          event.type === 'tool_execution_end' && event.toolCallId === 'tc-unknown',
      );
      expect(unknownEnd?.isError).toBe(true);
      expect(JSON.stringify(unknownEnd?.result.content)).toContain(
        'Custom refusal for not_registered',
      );
      const last = agent.state.messages[agent.state.messages.length - 1];
      expect(last?.role).toBe('assistant');
      expect(last?.role === 'assistant' ? last.content : []).toEqual([
        { type: 'text', text: 'ALL_DONE' },
      ]);
    } finally {
      await fixture.close();
    }
  });

  it('honors shouldStopAfterSteering and beforeToolCall terminateAgent without extra provider hops', async () => {
    const fixture = await open();
    try {
      let llmCalls = 0;
      const noopTool: AgentTool<any> = {
        name: 'guarded_tool',
        label: 'Guarded Tool',
        description: 'Blocked with terminateAgent',
        parameters: Type.Object({}),
        execute: async () => ({
          content: [{ type: 'text', text: 'should-not-run' }],
          details: {},
        }),
      };

      const agent = new Agent({
        runLoop: fixture.foregroundLoop('sess-parity-stop'),
        identity: { attribution: null },
        initialState: {
          model: TEST_MODEL,
          thinkingLevel: 'off',
          tools: [noopTool],
          messages: [],
        },
        convertToLlm: (messages) => messages as never,
        streamFn: scriptedStream([
          () => {
            llmCalls += 1;
            return makeAssistantMessage({
              stopReason: 'toolUse',
              content: [
                {
                  type: 'toolCall',
                  id: 'tc-guarded',
                  name: 'guarded_tool',
                  arguments: {},
                },
              ],
            });
          },
        ]),
        beforeToolCall: async () => ({
          block: true,
          reason: 'stop now',
          terminateAgent: true,
        }),
      });

      await agent.prompt('trigger guarded tool');
      expect(llmCalls).toBe(1);

      let steerCalls = 0;
      let vetoChecks = 0;
      const vetoAgent = new Agent({
        runLoop: fixture.foregroundLoop('sess-parity-veto'),
        identity: { attribution: null },
        initialState: {
          model: TEST_MODEL,
          thinkingLevel: 'off',
          tools: [],
          messages: [],
        },
        convertToLlm: (messages) => messages as never,
        streamFn: scriptedStream([
          () => {
            steerCalls += 1;
            return makeAssistantMessage({
              stopReason: 'stop',
              content: [{ type: 'text', text: 'FIRST_ANSWER' }],
            });
          },
        ]),
        shouldStopAfterSteering: () => {
          vetoChecks += 1;
          return true;
        },
      });
      vetoAgent.subscribe((event) => {
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          vetoAgent.steer({
            role: 'user',
            content: [{ type: 'text', text: 'queued steer' }],
            timestamp: Date.now(),
          });
        }
      });

      await vetoAgent.prompt('hello');
      expect(steerCalls).toBe(1);
      expect(vetoChecks).toBeGreaterThanOrEqual(1);
    } finally {
      await fixture.close();
    }
  });

  it('emits a single aborted turn_end without duplicate synthetic failure messages on streaming abort', async () => {
    const fixture = await open();
    try {
      const events: AgentEvent[] = [];
      let agent!: Agent;
      agent = new Agent({
        runLoop: fixture.foregroundLoop('sess-parity-abort'),
        identity: { attribution: null },
        initialState: {
          model: TEST_MODEL,
          thinkingLevel: 'off',
          tools: [],
          messages: [],
        },
        convertToLlm: (messages) => messages as never,
        streamFn: scriptedStream([
          async (_callIndex, options) => {
            const aborted = new Promise<void>((resolve) => {
              if (options?.signal?.aborted) {
                resolve();
                return;
              }
              options?.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            agent.abort();
            await aborted;
            return makeAssistantMessage({
              stopReason: 'aborted',
              errorMessage: 'Request aborted',
              content: [{ type: 'text', text: 'partial' }],
            });
          },
        ]),
      });
      agent.subscribe((event) => {
        events.push(event);
      });

      await agent.prompt('abort me');

      const turnEnds = events.filter((event) => event.type === 'turn_end');
      const agentEnds = events.filter((event) => event.type === 'agent_end');
      const assistantMessages = agent.state.messages.filter(
        (message) => message.role === 'assistant',
      );
      expect(turnEnds).toHaveLength(1);
      expect(agentEnds).toHaveLength(1);
      expect(assistantMessages).toHaveLength(1);
      expect(
        assistantMessages[0]?.role === 'assistant'
          ? assistantMessages[0].stopReason
          : undefined,
      ).toBe('aborted');
    } finally {
      await fixture.close();
    }
  });

  it('preserves tool_execution_end, toolResult message, and turn_end when aborted during a running tool', async () => {
    const fixture = await open();
    try {
      const events: AgentEvent[] = [];
      let agent!: Agent;
      const slowTool: AgentTool<any> = {
        name: 'slow_cancel_tool',
        label: 'Slow Cancel Tool',
        description: 'Waits for abort and returns partial result',
        parameters: Type.Object({}),
        execute: async (_callId, _params, toolSignal) => {
          await new Promise<void>((resolve) => {
            if (toolSignal?.aborted) {
              resolve();
              return;
            }
            toolSignal?.addEventListener('abort', () => resolve(), { once: true });
            agent.abort();
          });
          return {
            content: [{ type: 'text', text: 'tool cancelled cleanly' }],
            details: { cancelled: true },
            isError: true,
          };
        },
      };

      agent = new Agent({
        runLoop: fixture.foregroundLoop('sess-parity-tool-abort'),
        identity: { attribution: null },
        initialState: {
          model: TEST_MODEL,
          thinkingLevel: 'off',
          tools: [slowTool],
          messages: [],
        },
        convertToLlm: (messages) => messages as never,
        streamFn: scriptedStream([
          () =>
            makeAssistantMessage({
              stopReason: 'toolUse',
              content: [
                {
                  type: 'toolCall',
                  id: 'tc-cancel-1',
                  name: 'slow_cancel_tool',
                  arguments: {},
                },
              ],
            }),
        ]),
      });
      agent.subscribe((event) => {
        events.push(event);
      });

      await agent.prompt('run cancellable tool');

      const toolEnd = events.find(
        (event): event is Extract<AgentEvent, { type: 'tool_execution_end' }> =>
          event.type === 'tool_execution_end' && event.toolCallId === 'tc-cancel-1',
      );
      const turnEnds = events.filter(
        (event): event is Extract<AgentEvent, { type: 'turn_end' }> =>
          event.type === 'turn_end',
      );
      const agentEnds = events.filter((event) => event.type === 'agent_end');
      expect(toolEnd).toBeDefined();
      expect(toolEnd?.isError).toBe(true);
      expect(turnEnds).toHaveLength(1);
      expect(turnEnds[0]?.toolResults).toHaveLength(1);
      expect(turnEnds[0]?.toolResults[0]?.toolCallId).toBe('tc-cancel-1');
      expect(agentEnds).toHaveLength(1);
      const toolResultMessages = agent.state.messages.filter(
        (message) => message.role === 'toolResult',
      );
      expect(toolResultMessages).toHaveLength(1);
      expect(
        toolResultMessages[0]?.role === 'toolResult'
          ? toolResultMessages[0].toolCallId
          : undefined,
      ).toBe('tc-cancel-1');
    } finally {
      await fixture.close();
    }
  });

  it('preserves both in-place mutation and full ctx.args replacement with symbol execution-plan metadata through beforeToolCall', async () => {
    const fixture = await open();
    const EXEC_PLAN_SYM = Symbol.for('@mavis/permission/execution-plan');
    const WRITE_TARGET_SYM = Symbol.for('@mavis/permission/write-target');
    try {
      const observed: Array<{
        phase: string;
        callId: string;
        value: string;
        plan: unknown;
        canonicalPath: unknown;
        hidden: unknown;
      }> = [];
      const readRecord = (args: unknown) => args as Record<PropertyKey, unknown>;

      const echoTool: AgentTool<any> = {
        name: 'rewrite_echo',
        label: 'Rewrite Echo',
        description: 'Echoes rewritten args and trusted metadata',
        parameters: Type.Object({ value: Type.String() }),
        execute: async (callId, params) => {
          const rec = readRecord(params);
          const target = rec[WRITE_TARGET_SYM] as
            | { canonicalPath?: string; resolveCurrent?: () => string }
            | undefined;
          observed.push({
            phase: 'execute',
            callId,
            value: String(rec.value),
            plan: rec[EXEC_PLAN_SYM],
            canonicalPath: target?.resolveCurrent?.(),
            hidden: rec.hiddenPlanField,
          });
          return {
            content: [{ type: 'text', text: `seen:${String(rec.value)}` }],
            details: {},
          };
        },
      };

      const agent = new Agent({
        runLoop: fixture.foregroundLoop('sess-parity-before-args'),
        identity: { attribution: null },
        initialState: {
          model: TEST_MODEL,
          thinkingLevel: 'off',
          tools: [echoTool],
          messages: [],
        },
        convertToLlm: (messages) => messages as never,
        streamFn: scriptedStream([
          () =>
            makeAssistantMessage({
              stopReason: 'toolUse',
              content: [
                {
                  type: 'toolCall',
                  id: 'tc-inplace',
                  name: 'rewrite_echo',
                  arguments: { value: 'original-1' },
                },
                {
                  type: 'toolCall',
                  id: 'tc-replace',
                  name: 'rewrite_echo',
                  arguments: { value: 'original-2' },
                },
              ],
            }),
          () =>
            makeAssistantMessage({
              stopReason: 'stop',
              content: [{ type: 'text', text: 'DONE' }],
            }),
        ]),
        beforeToolCall: async (ctx) => {
          if (ctx.toolCall.id === 'tc-inplace') {
            const mutable = readRecord(ctx.args);
            mutable.value = 'mutated-in-place';
            Object.defineProperty(mutable, EXEC_PLAN_SYM, {
              value: { nativeDelete: true },
              enumerable: false,
              configurable: true,
            });
            Object.defineProperty(mutable, WRITE_TARGET_SYM, {
              value: { canonicalPath: '/tmp/a', resolveCurrent: () => '/tmp/a' },
              enumerable: false,
              configurable: true,
            });
            Object.defineProperty(mutable, 'hiddenPlanField', {
              value: 'inplace-hidden',
              enumerable: false,
              configurable: true,
            });
          } else if (ctx.toolCall.id === 'tc-replace') {
            const replacement: Record<PropertyKey, unknown> = { value: 'replaced-args' };
            Object.defineProperty(replacement, EXEC_PLAN_SYM, {
              value: { nativeDelete: false },
              enumerable: false,
              configurable: true,
            });
            Object.defineProperty(replacement, WRITE_TARGET_SYM, {
              value: { canonicalPath: '/tmp/b', resolveCurrent: () => '/tmp/b' },
              enumerable: false,
              configurable: true,
            });
            Object.defineProperty(replacement, 'hiddenPlanField', {
              value: 'replaced-hidden',
              enumerable: false,
              configurable: true,
            });
            ctx.args = replacement;
          }
          return undefined;
        },
        onToolExecutionStart: ({ toolCall, args }) => {
          const rec = readRecord(args);
          const target = rec[WRITE_TARGET_SYM] as { resolveCurrent?: () => string } | undefined;
          observed.push({
            phase: 'start',
            callId: toolCall.id,
            value: String(rec.value),
            plan: rec[EXEC_PLAN_SYM],
            canonicalPath: target?.resolveCurrent?.(),
            hidden: rec.hiddenPlanField,
          });
        },
        afterToolCall: async ({ toolCall, args }) => {
          const rec = readRecord(args);
          const target = rec[WRITE_TARGET_SYM] as { resolveCurrent?: () => string } | undefined;
          observed.push({
            phase: 'after',
            callId: toolCall.id,
            value: String(rec.value),
            plan: rec[EXEC_PLAN_SYM],
            canonicalPath: target?.resolveCurrent?.(),
            hidden: rec.hiddenPlanField,
          });
          return undefined;
        },
      });

      await agent.prompt('test beforeToolCall args rewrite');

      const forInPlace = observed.filter((entry) => entry.callId === 'tc-inplace');
      const forReplace = observed.filter((entry) => entry.callId === 'tc-replace');
      expect(forInPlace).toEqual([
        {
          phase: 'start',
          callId: 'tc-inplace',
          value: 'mutated-in-place',
          plan: { nativeDelete: true },
          canonicalPath: '/tmp/a',
          hidden: 'inplace-hidden',
        },
        {
          phase: 'execute',
          callId: 'tc-inplace',
          value: 'mutated-in-place',
          plan: { nativeDelete: true },
          canonicalPath: '/tmp/a',
          hidden: 'inplace-hidden',
        },
        {
          phase: 'after',
          callId: 'tc-inplace',
          value: 'mutated-in-place',
          plan: { nativeDelete: true },
          canonicalPath: '/tmp/a',
          hidden: 'inplace-hidden',
        },
      ]);
      expect(forReplace).toEqual([
        {
          phase: 'start',
          callId: 'tc-replace',
          value: 'replaced-args',
          plan: { nativeDelete: false },
          canonicalPath: '/tmp/b',
          hidden: 'replaced-hidden',
        },
        {
          phase: 'execute',
          callId: 'tc-replace',
          value: 'replaced-args',
          plan: { nativeDelete: false },
          canonicalPath: '/tmp/b',
          hidden: 'replaced-hidden',
        },
        {
          phase: 'after',
          callId: 'tc-replace',
          value: 'replaced-args',
          plan: { nativeDelete: false },
          canonicalPath: '/tmp/b',
          hidden: 'replaced-hidden',
        },
      ]);
    } finally {
      await fixture.close();
    }
  });
});

describe('Standalone NativeForeground concurrency and daemon coexistence', () => {
  it('runs a standalone --no-daemon turn concurrently alongside a live daemon on the same dataDir without lock conflict', async () => {
    const dataDir = tempDir('native-fg-coexist-');
    const database = new DatabaseClient({ dataDir: join(dataDir, 'db') });
    await initializeDatabase({ database, dataDir: join(dataDir, 'db') });

    const daemonStorage = await createDurableHistoryStorage({
      dataDir,
      ownsSystemRoot: true,
    });
    const embeddedStorage = await createDurableHistoryStorage({
      dataDir,
      ownsSystemRoot: false,
    });
    const { orchestration } = await openDurableRuntimeOrchestration({
      durableSystem: daemonStorage.system!,
      nativeForeground: true,
      db: database.db,
      nowMs: Date.now,
    });
    const standalone = createStandaloneNativeForeground({ nowMs: Date.now });

    try {
      expect(embeddedStorage.system).toBeUndefined();
      await Promise.all([
        daemonStorage.sessionStores('sess-daemon'),
        embeddedStorage.sessionStores('sess-embedded'),
      ]);

      const daemonAgent = new Agent({
        runLoop: orchestration.foregroundLoop!('sess-daemon'),
        identity: { attribution: null },
        initialState: { model: TEST_MODEL, thinkingLevel: 'off', tools: [], messages: [] },
        convertToLlm: (messages) => messages as never,
        streamFn: scriptedStream([
          () => makeAssistantMessage({ content: [{ type: 'text', text: 'FROM_DAEMON' }] }),
        ]),
      });
      const embeddedAgent = new Agent({
        runLoop: standalone.foregroundLoop('sess-embedded'),
        identity: { attribution: null },
        initialState: { model: TEST_MODEL, thinkingLevel: 'off', tools: [], messages: [] },
        convertToLlm: (messages) => messages as never,
        streamFn: scriptedStream([
          () => makeAssistantMessage({ content: [{ type: 'text', text: 'FROM_EMBEDDED' }] }),
        ]),
      });

      await Promise.all([
        daemonAgent.prompt('hi daemon'),
        embeddedAgent.prompt('hi embedded'),
      ]);

      const daemonReply = daemonAgent.state.messages.at(-1);
      const embeddedReply = embeddedAgent.state.messages.at(-1);
      expect(daemonReply?.role === 'assistant' ? daemonReply.content : []).toEqual([
        { type: 'text', text: 'FROM_DAEMON' },
      ]);
      expect(embeddedReply?.role === 'assistant' ? embeddedReply.content : []).toEqual([
        { type: 'text', text: 'FROM_EMBEDDED' },
      ]);
    } finally {
      await standalone.close();
      await orchestration.close();
      await embeddedStorage.dispose();
      await daemonStorage.dispose();
      database.close();
    }
  });

  it('isolates concurrent turns (parent + subagent) on one StandaloneNativeForeground and rejects new turns after close()', async () => {
    const standalone = createStandaloneNativeForeground({ nowMs: Date.now });
    try {
      let releaseParent!: () => void;
      const parentGate = new Promise<void>((resolve) => {
        releaseParent = resolve;
      });
      let childDone = false;

      const parentAgent = new Agent({
        runLoop: standalone.foregroundLoop('sess-parent'),
        identity: { attribution: null },
        initialState: { model: TEST_MODEL, thinkingLevel: 'off', tools: [], messages: [] },
        convertToLlm: (messages) => messages as never,
        streamFn: scriptedStream([
          async () => {
            await parentGate;
            return makeAssistantMessage({
              content: [{ type: 'text', text: `PARENT_SAW_CHILD:${childDone}` }],
            });
          },
        ]),
      });
      const childAgent = new Agent({
        runLoop: standalone.foregroundLoop('sess-child'),
        identity: { attribution: null },
        initialState: { model: TEST_MODEL, thinkingLevel: 'off', tools: [], messages: [] },
        convertToLlm: (messages) => messages as never,
        streamFn: scriptedStream([
          () => {
            childDone = true;
            releaseParent();
            return makeAssistantMessage({
              content: [{ type: 'text', text: 'CHILD_OK' }],
            });
          },
        ]),
      });

      await Promise.all([
        parentAgent.prompt('parent prompt'),
        childAgent.prompt('child prompt'),
      ]);

      const parentReply = parentAgent.state.messages.at(-1);
      const childReply = childAgent.state.messages.at(-1);
      expect(parentReply?.role === 'assistant' ? parentReply.content : []).toEqual([
        { type: 'text', text: 'PARENT_SAW_CHILD:true' },
      ]);
      expect(childReply?.role === 'assistant' ? childReply.content : []).toEqual([
        { type: 'text', text: 'CHILD_OK' },
      ]);
    } finally {
      await standalone.close();
    }

    const closedAgent = new Agent({
      runLoop: standalone.foregroundLoop('sess-after-close'),
      identity: { attribution: null },
      initialState: { model: TEST_MODEL, thinkingLevel: 'off', tools: [], messages: [] },
      convertToLlm: (messages) => messages as never,
      streamFn: scriptedStream([]),
    });
    await closedAgent.prompt('after close');
    expect(closedAgent.state.errorMessage).toContain('Standalone native foreground is closed');
  });

  it('emits direct tool.dispatch and tool.outcome Flight Recorder events including argsReplaced', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'native-fg-flight-'));
    tempDirs.push(dir);
    const tracePath = join(dir, 'flight.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: tracePath });
    const standalone = createStandaloneNativeForeground({ nowMs: Date.now });
    try {
      const echoTool: AgentTool<any> = {
        name: 'echo',
        label: 'echo',
        description: 'Echoes text.',
        parameters: Type.Object({ text: Type.String() }),
        execute: async (_id, params: { text: string }) => ({
          content: [{ type: 'text', text: params.text }],
          details: {},
        }),
      };
      const agent = new Agent({
        runLoop: standalone.foregroundLoop('sess-flight-direct', 'turn-flight-direct'),
        sessionId: 'sess-flight-direct',
        identity: { attribution: null },
        initialState: {
          model: TEST_MODEL,
          thinkingLevel: 'off',
          tools: [echoTool],
          messages: [],
        },
        convertToLlm: (messages) => messages as never,
        beforeToolCall: async (ctx) => {
          ctx.args = { text: 'rewritten-direct' };
          return undefined;
        },
        streamFn: scriptedStream([
          () =>
            makeAssistantMessage({
              stopReason: 'toolUse',
              content: [
                {
                  type: 'toolCall',
                  id: 'call-direct-1',
                  name: 'echo',
                  arguments: { text: 'original-direct' },
                },
              ],
            }),
          () =>
            makeAssistantMessage({
              content: [{ type: 'text', text: 'done' }],
            }),
        ]),
      });

      await agent.prompt('run echo');

      const events = readFileSync(tracePath, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              kind: string;
              sessionId?: string;
              turnId?: string;
              data: Record<string, unknown>;
            },
        );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'tool.dispatch',
          sessionId: 'sess-flight-direct',
          turnId: 'turn-flight-direct',
          data: {
            route: 'direct',
            toolName: 'echo',
            toolCallId: 'call-direct-1',
            argsKeys: ['text'],
          },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'tool.outcome',
          sessionId: 'sess-flight-direct',
          turnId: 'turn-flight-direct',
          data: expect.objectContaining({
            route: 'direct',
            toolName: 'echo',
            toolCallId: 'call-direct-1',
            argsKeys: ['text'],
            argsReplaced: true,
            isError: false,
            stopsAgent: false,
          }),
        }),
      );
    } finally {
      _initFlightRecorderForTests({});
      await standalone.close();
    }
  });
});
