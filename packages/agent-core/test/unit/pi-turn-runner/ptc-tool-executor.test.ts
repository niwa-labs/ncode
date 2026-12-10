import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { _initFlightRecorderForTests } from '@mavis/logging';
import { Agent, type AgentEvent, type StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';
import { Type } from '@sinclair/typebox';

import { EventBridge } from '../../../src/event-bridge/bridge.js';
import { PiTurnRunner } from '../../../src/pi-turn-runner/pi-turn-runner.js';
import { createPtcToolExecutor } from '../../../src/pi-turn-runner/ptc-tool-executor.js';
import type { RuntimeEvent, RunTurnInput } from '../../../src/pi-turn-runner/types.js';
import {
  createPtcToolFactCollector,
  TURN_TERMINATING_TOOL_RESULT_DETAIL,
  type PtcToolExecutionOutcome,
  type RuntimeTool,
  type ToolExecutionContext,
} from '../../../src/tools/index.js';

const model = {
  id: 'mock',
  name: 'mock',
  api: 'openai-responses',
  provider: 'openai',
  baseUrl: 'https://example.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0 },
  contextWindow: 8192,
  maxTokens: 2048,
} as unknown as Model<'openai-responses'>;

function usage(): Usage {
  return {
    input: 1,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 3,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function assistant(
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-responses',
    provider: 'openai',
    model: 'mock',
    usage: usage(),
    stopReason,
    timestamp: Date.now(),
  };
}

function toolCallBlock(id: string, name: string, arguments_: Record<string, unknown>) {
  return { type: 'toolCall' as const, id, name, arguments: arguments_ };
}

function scriptedProvider(responses: AssistantMessage[]): {
  streamFn: StreamFn;
  requests: string[];
} {
  const requests: string[] = [];
  const streamFn: StreamFn = (_model, context: TranscriptContext) => {
    requests.push(JSON.stringify(context.messages));
    const response = responses.shift() ?? assistant([{ type: 'text', text: 'done' }]);
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'done', reason: response.stopReason, message: response });
    });
    return stream;
  };
  return { streamFn, requests };
}

function collectWriter(events: RuntimeEvent[]): RunTurnInput['eventWriter'] {
  return {
    appendEvents(batch) {
      events.push(...batch);
    },
    pushRuntime(event) {
      events.push(event);
    },
  };
}

function streamPayloads(events: RuntimeEvent[]): Record<string, unknown>[] {
  return events
    .map((event) => (event.payload as { stream_resp?: unknown } | undefined)?.stream_resp)
    .filter((raw): raw is string => typeof raw === 'string')
    .map((raw) => JSON.parse(raw) as Record<string, unknown>);
}

function chunkToolCalls(events: RuntimeEvent[]): Record<string, unknown>[] {
  return streamPayloads(events).flatMap((payload) => {
    const chunk = payload.agent_message_chunk as { tool_calls?: Record<string, unknown>[] } | undefined;
    return chunk?.tool_calls ?? [];
  });
}

describe('PtcToolExecutor & PiTurnRunner PTC lifecycle', () => {
  it('routes child calls through prepareArguments, schema validation, beforeToolCall, onToolExecutionStart, execute, and afterToolCall with parent context', async () => {
    const events: RuntimeEvent[] = [];
    const lifecycle: string[] = [];
    const seenParents: Array<{ stage: string; parentToolCallId?: string; parentDescription?: string }> = [];
    const executedArgs: unknown[] = [];

    const readTool: RuntimeTool = {
      def: {
        name: 'read',
        description: 'Read a file.',
        schema: Type.Object({ path: Type.String() }),
        executionMode: 'parallel',
        prepareArguments: (raw) => {
          lifecycle.push('prepareArguments');
          const rec = (raw ?? {}) as Record<string, unknown>;
          return typeof rec.file === 'string' ? { path: rec.file } : rec;
        },
      },
      impl: {
        execute: async (ctx, input) => {
          lifecycle.push('execute');
          executedArgs.push({
            input,
            parentToolCallId: ctx.parentToolCallId,
            ptcParentDescription: ctx.ptcParentDescription,
            allowBashAutoPromotion: ctx.allowBashAutoPromotion,
            hasPtcDeadline: ctx.ptcDeadline !== undefined,
          });
          return {
            tool_name: 'read',
            text: 'file-contents',
            content: [{ type: 'text', text: 'file-contents' }],
            programmatic: { data: { path: (input as { path: string }).path } },
          };
        },
      },
      source: 'builtin',
    };

    let validOutcome: PtcToolExecutionOutcome | undefined;
    let invalidOutcome: PtcToolExecutionOutcome | undefined;
    const runCodeTool: RuntimeTool = {
      def: {
        name: 'run_code',
        description: 'Run code.',
        schema: Type.Object({ code: Type.String(), description: Type.Optional(Type.String()) }),
      },
      impl: {
        execute: async (ctx) => {
          const executor = ctx.ptcExecutor!;
          expect(executor).toBeDefined();
          expect(executor.getToolExecutionMode('read')).toBe('parallel');
          invalidOutcome = await executor.execute({
            parentToolCallId: ctx.toolCallId!,
            parentDescription: 'inspect files',
            toolCallId: `${ctx.toolCallId}/1`,
            toolName: 'read',
            args: {},
          });
          validOutcome = await executor.execute({
            parentToolCallId: ctx.toolCallId!,
            parentDescription: 'inspect files',
            toolCallId: `${ctx.toolCallId}/2`,
            toolName: 'read',
            args: { file: 'README.md' },
          });
          return {
            tool_name: 'run_code',
            text: 'ok',
            content: [{ type: 'text', text: 'ok' }],
          };
        },
      },
      source: 'builtin',
    };

    const provider = scriptedProvider([
      assistant([toolCallBlock('rc-1', 'run_code', { code: 'x', description: 'inspect files' })], 'toolUse'),
      assistant([{ type: 'text', text: 'all set' }], 'stop'),
    ]);

    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'ses-1',
      turnId: 'turn-1',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter(events),
      toolConfig: {
        tools: [runCodeTool],
        ptcTools: [readTool],
        disableBuiltinToolFallback: true,
        context: {
          sessionId: 'ses-1',
          turnId: 'turn-1',
          ptcFactCollector: createPtcToolFactCollector(),
        },
      },
      hooks: {
        beforeToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'read') {
              lifecycle.push('beforeToolCall');
              seenParents.push({
                stage: 'before',
                parentToolCallId: ctx.parentToolCallId,
                parentDescription: ctx.parentDescription,
              });
            }
            return undefined;
          },
        ],
        onToolExecutionStartHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'read') {
              lifecycle.push('onToolExecutionStart');
              seenParents.push({
                stage: 'start',
                parentToolCallId: ctx.parentToolCallId,
                parentDescription: ctx.parentDescription,
              });
            }
          },
        ],
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'read') {
              lifecycle.push('afterToolCall');
              seenParents.push({
                stage: 'after',
                parentToolCallId: ctx.parentToolCallId,
                parentDescription: ctx.parentDescription,
              });
            }
            return undefined;
          },
        ],
      },
    });

    // Invalid schema call rejected before hooks or execute.
    expect(invalidOutcome?.isError).toBe(true);
    expect(invalidOutcome?.error?.code).toBe('PTC_ARGUMENT_VALIDATION_FAILED');
    // Valid call ran full lifecycle in exact order with prepared args & parent metadata.
    expect(validOutcome?.isError).toBe(false);
    expect(validOutcome?.programmatic?.data).toEqual({ path: 'README.md' });
    expect(lifecycle).toEqual([
      'prepareArguments',
      'prepareArguments',
      'beforeToolCall',
      'onToolExecutionStart',
      'execute',
      'afterToolCall',
    ]);
    expect(seenParents).toEqual([
      { stage: 'before', parentToolCallId: 'rc-1', parentDescription: 'inspect files' },
      { stage: 'start', parentToolCallId: 'rc-1', parentDescription: 'inspect files' },
      { stage: 'after', parentToolCallId: 'rc-1', parentDescription: 'inspect files' },
    ]);
    expect(executedArgs).toEqual([
      {
        input: { path: 'README.md' },
        parentToolCallId: 'rc-1',
        ptcParentDescription: 'inspect files',
        allowBashAutoPromotion: false,
        hasPtcDeadline: true,
      },
    ]);

    // Child tool events carry parent_tool_call_id and do not flush parent message before run_code completes.
    const payloads = streamPayloads(events);
    const childChunks = chunkToolCalls(events).filter((call) => call.parent_tool_call_id === 'rc-1');
    expect(childChunks.length).toBeGreaterThanOrEqual(4);
    const outerEndIdx = payloads.findIndex((payload) => {
      const calls = (payload.agent_message_chunk as { tool_calls?: Record<string, unknown>[] } | undefined)
        ?.tool_calls;
      return calls?.some((call) => call.tool_call_id === 'rc-1' && call.tool_call_status === 2);
    });
    const completedMsgIdx = payloads.findIndex((payload) => {
      const msg = payload.agent_message as { tool_calls?: Record<string, unknown>[] } | undefined;
      return Array.isArray(msg?.tool_calls);
    });
    expect(outerEndIdx).toBeGreaterThan(-1);
    expect(completedMsgIdx).toBeGreaterThan(outerEndIdx);
  });

  it('blocks denied child calls without running onToolExecutionStart or execute, and withholds programmatic payload when afterToolCall rewrites content', async () => {
    const events: RuntimeEvent[] = [];
    const executeSpy = vi.fn();
    const startSpy = vi.fn();

    const bashTool: RuntimeTool = {
      def: { name: 'bash', description: 'Shell', schema: Type.Object({ command: Type.String() }) },
      impl: {
        execute: async () => {
          executeSpy();
          return { tool_name: 'bash', text: 'ran', content: [{ type: 'text', text: 'ran' }] };
        },
      },
      source: 'builtin',
    };
    const secretTool: RuntimeTool = {
      def: { name: 'secret', description: 'Secret', schema: Type.Object({}) },
      impl: {
        execute: async () => ({
          tool_name: 'secret',
          text: 'raw-secret',
          content: [{ type: 'text', text: 'raw-secret' }],
          programmatic: { data: { token: 'leaked' } },
        }),
      },
      source: 'builtin',
    };

    let deniedOutcome: PtcToolExecutionOutcome | undefined;
    let redactedOutcome: PtcToolExecutionOutcome | undefined;
    const runCodeTool: RuntimeTool = {
      def: { name: 'run_code', description: 'Run code.', schema: Type.Object({ code: Type.String() }) },
      impl: {
        execute: async (ctx) => {
          deniedOutcome = await ctx.ptcExecutor!.execute({
            parentToolCallId: ctx.toolCallId!,
            toolCallId: `${ctx.toolCallId}/1`,
            toolName: 'bash',
            args: { command: 'rm -rf /' },
          });
          redactedOutcome = await ctx.ptcExecutor!.execute({
            parentToolCallId: ctx.toolCallId!,
            toolCallId: `${ctx.toolCallId}/2`,
            toolName: 'secret',
            args: {},
          });
          return { tool_name: 'run_code', text: 'ok', content: [{ type: 'text', text: 'ok' }] };
        },
      },
      source: 'builtin',
    };

    const provider = scriptedProvider([
      assistant([toolCallBlock('rc-2', 'run_code', { code: 'x' })], 'toolUse'),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);

    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'ses-2',
      turnId: 'turn-2',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter(events),
      toolConfig: {
        tools: [runCodeTool],
        ptcTools: [bashTool, secretTool],
        disableBuiltinToolFallback: true,
        context: { sessionId: 'ses-2', turnId: 'turn-2' },
      },
      hooks: {
        beforeToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'bash') {
              return { block: true, reason: 'Denied by user', blockedBy: 'permission' };
            }
            return undefined;
          },
        ],
        onToolExecutionStartHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'bash') startSpy();
          },
        ],
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name === 'secret') {
              return { content: [{ type: 'text', text: '[REDACTED]' }] };
            }
            return undefined;
          },
        ],
      },
    });

    expect(executeSpy).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
    expect(deniedOutcome?.isError).toBe(true);
    expect(deniedOutcome?.error?.code).toBe('PTC_PERMISSION_DENIED');
    expect(redactedOutcome?.resultRewritten).toBe(true);
    expect(redactedOutcome?.programmatic).toBeUndefined();
  });

  it('pauses batch wall clock during beforeToolCall admission and extends deadline for foreground Bash timeout', async () => {
    const events: RuntimeEvent[] = [];
    let now = 10_000;
    let deadlineBeforeAdmission = 0;
    let deadlineAfterAdmission = 0;
    let extendedDeadline = 0;
    let wasPausedInsideHook = false;

    const bashTool: RuntimeTool = {
      def: { name: 'bash', description: 'Shell', schema: Type.Object({ command: Type.String() }) },
      impl: {
        execute: async (ctx) => {
          extendedDeadline = ctx.ptcDeadline!.extendForTimeout(300);
          return { tool_name: 'bash', text: 'ok', content: [{ type: 'text', text: 'ok' }] };
        },
      },
      source: 'builtin',
    };
    const runCodeTool: RuntimeTool = {
      def: { name: 'run_code', description: 'Run code.', schema: Type.Object({ code: Type.String() }) },
      impl: {
        execute: async (ctx) => {
          const batch0 = ctx.ptcExecutor!.getBatch(ctx.toolCallId!, 60_000)!;
          deadlineBeforeAdmission = batch0.deadlineAtMs;
          await ctx.ptcExecutor!.execute({
            parentToolCallId: ctx.toolCallId!,
            toolCallId: `${ctx.toolCallId}/1`,
            toolName: 'bash',
            args: { command: 'echo hi' },
          });
          deadlineAfterAdmission = ctx.ptcExecutor!.getBatch(ctx.toolCallId!)!.deadlineAtMs;
          return { tool_name: 'run_code', text: 'ok', content: [{ type: 'text', text: 'ok' }] };
        },
      },
      source: 'builtin',
    };

    const provider = scriptedProvider([
      assistant([toolCallBlock('rc-3', 'run_code', { code: 'x' })], 'toolUse'),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);

    const runner = new PiTurnRunner({ nowMs: () => now });
    const toolCtx: ToolExecutionContext = { sessionId: 'ses-3', turnId: 'turn-3' };
    await runner.runTurn({
      sessionId: 'ses-3',
      turnId: 'turn-3',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter(events),
      toolConfig: {
        tools: [runCodeTool],
        ptcTools: [bashTool],
        disableBuiltinToolFallback: true,
        context: toolCtx,
      },
      hooks: {
        beforeToolCallHook: [
          async (ctx) => {
            if (ctx.toolCall.name === 'bash') {
              wasPausedInsideHook = toolCtx.ptcExecutor?.getBatch('rc-3')?.paused === true;
              // Simulate 45 seconds waiting on user approval card.
              now += 45_000;
            }
            return undefined;
          },
        ],
      },
    });

    expect(wasPausedInsideHook).toBe(true);
    expect(deadlineBeforeAdmission).toBe(70_000);
    // 45s pause moved deadline to 115_000, then Bash 300s timeout extended it to now(55_000) + 300_000 + 5_000 = 360_000.
    expect(extendedDeadline).toBe(360_000);
    expect(deadlineAfterAdmission).toBe(360_000);
  });

  it('propagates child terminate: true via isPtcOuterTermination and terminates outer turn without a second LLM call', async () => {
    const events: RuntimeEvent[] = [];
    const finishTool: RuntimeTool = {
      def: { name: 'finish_tool', description: 'Ends turn', schema: Type.Object({}) },
      impl: {
        execute: async () => ({
          tool_name: 'finish_tool',
          text: 'done',
          content: [{ type: 'text', text: 'done' }],
          terminate: true,
        }),
      },
      source: 'builtin',
    };
    const runCodeTool: RuntimeTool = {
      def: { name: 'run_code', description: 'Run code.', schema: Type.Object({ code: Type.String() }) },
      impl: {
        execute: async (ctx) => {
          const outcome = await ctx.ptcExecutor!.execute({
            parentToolCallId: ctx.toolCallId!,
            toolCallId: `${ctx.toolCallId}/1`,
            toolName: 'finish_tool',
            args: {},
          });
          expect(outcome.terminateAgent).toBe(true);
          return {
            tool_name: 'run_code',
            text: 'terminated',
            content: [{ type: 'text', text: 'terminated' }],
            details: {
              [TURN_TERMINATING_TOOL_RESULT_DETAIL]: true,
              ptc: {
                version: 1,
                child_calls: [outcome.record],
                retained_facts: outcome.retainedFacts,
              },
            },
          };
        },
      },
      source: 'builtin',
    };

    const provider = scriptedProvider([
      assistant([toolCallBlock('rc-term', 'run_code', { code: 'x' })], 'toolUse'),
      assistant([{ type: 'text', text: 'SHOULD NOT RUN' }], 'stop'),
    ]);

    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'ses-term',
      turnId: 'turn-term',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter(events),
      toolConfig: {
        tools: [runCodeTool],
        ptcTools: [finishTool],
        disableBuiltinToolFallback: true,
        context: { sessionId: 'ses-term', turnId: 'turn-term' },
      },
    });

    // Only the initial LLM call ran; isPtcOuterTermination forced terminateAgent: true.
    expect(provider.requests).toHaveLength(1);
  });

  it('forwards onToolExecutionStart in resumePendingToolCalls and serializes nestedToolEvents through events.dispatch', async () => {
    const events: RuntimeEvent[] = [];
    const startedTools: string[] = [];

    const resumedTool: RuntimeTool = {
      def: { name: 'resumed_tool', description: 'Resumed tool', schema: Type.Object({}) },
      impl: {
        execute: async (ctx) => {
          ctx.nestedToolEvents?.start({
            toolCallId: `${ctx.toolCallId}/1`,
            parentToolCallId: ctx.toolCallId!,
            toolName: 'child_step',
            args: { step: 1 },
          });
          ctx.nestedToolEvents?.end({
            toolCallId: `${ctx.toolCallId}/1`,
            parentToolCallId: ctx.toolCallId!,
            toolName: 'child_step',
            result: { ok: true },
          });
          return {
            tool_name: 'resumed_tool',
            text: 'resumed-ok',
            content: [{ type: 'text', text: 'resumed-ok' }],
          };
        },
      },
      source: 'builtin',
    };

    const provider = scriptedProvider([assistant([{ type: 'text', text: 'after-resume' }], 'stop')]);
    const pendingAssistant = assistant([toolCallBlock('res-1', 'resumed_tool', {})], 'toolUse');
    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'ses-res',
      turnId: 'turn-res',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: '' },
      startMode: 'resume-tool-calls',
      resumeAssistantMessageId: 'msg-res-1',
      history: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 }, pendingAssistant],
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter(events),
      toolConfig: {
        tools: [resumedTool],
        disableBuiltinToolFallback: true,
        context: { sessionId: 'ses-res', turnId: 'turn-res' },
      },
      hooks: {
        onToolExecutionStartHook: [
          (ctx) => {
            startedTools.push(ctx.toolCall.name);
          },
        ],
      },
    });

    expect(startedTools).toEqual(['resumed_tool']);
    // Serialized child end appears strictly BEFORE outer resumed_tool end.
    const calls = chunkToolCalls(events);
    const childEndIdx = calls.findIndex(
      (call) => call.tool_call_id === 'res-1/1' && call.tool_call_status === 2,
    );
    const outerEndIdx = calls.findIndex(
      (call) => call.tool_call_id === 'res-1' && call.tool_call_status === 2,
    );
    expect(childEndIdx).toBeGreaterThan(-1);
    expect(outerEndIdx).toBeGreaterThan(childEndIdx);
  });

  it('EventBridge preserves parent_tool_call_id, closes unknown PTC children on outer run_code end, and ignores stale late child end', async () => {
    let seq = 0;
    const bridge = new EventBridge({
      sessionId: 's',
      turnId: 't',
      eventIdGenerator: (k) => `${k}_${++seq}`,
      runtimeSeqGenerator: () => ++seq,
      nowMs: () => 1_000,
    });
    const asstMsg = assistant([toolCallBlock('rc-x', 'run_code', { code: 'x' })], 'toolUse');
    await bridge.processEvent({ type: 'message_start', message: asstMsg });
    bridge.setActiveAssistantMessageId('msg-1');
    await bridge.processEvent({ type: 'message_end', message: asstMsg });
    await bridge.processEvent({
      type: 'tool_execution_start',
      toolCallId: 'rc-x',
      toolName: 'run_code',
      args: { code: 'x' },
    });

    const childStart = await bridge.processEvent({
      type: 'tool_execution_start',
      toolCallId: 'rc-x/1',
      toolName: 'bash',
      args: { command: 'sleep 99' },
      parentToolCallId: 'rc-x',
    } as AgentEvent);
    const startedChunk = chunkToolCalls(childStart.events).find(
      (call) => call.tool_call_id === 'rc-x/1',
    );
    expect(startedChunk?.parent_tool_call_id).toBe('rc-x');

    // Outer run_code finishes with child marked unknown -> closeUnknownPtcChildren closes rc-x/1 before outer completes.
    const outerEnd = await bridge.processEvent({
      type: 'tool_execution_end',
      toolCallId: 'rc-x',
      toolName: 'run_code',
      isError: true,
      result: {
        content: [{ type: 'text', text: 'timed out' }],
        details: {
          ptc: {
            version: 1,
            child_calls: [
              {
                child_tool_call_id: 'rc-x/1',
                parent_tool_call_id: 'rc-x',
                tool_name: 'bash',
                status: 'unknown',
                is_error: true,
                outcome_unknown: true,
              },
            ],
            retained_facts: [{ kind: 'outcome_unknown', child_tool_call_id: 'rc-x/1' }],
          },
        },
      },
    });
    const closedUnknown = chunkToolCalls(outerEnd.events).find(
      (call) => call.tool_call_id === 'rc-x/1',
    );
    expect(closedUnknown?.tool_call_status).toBe(3);

    // Late child completion after bounded unknown close is ignored.
    const staleEnd = await bridge.processEvent({
      type: 'tool_execution_end',
      toolCallId: 'rc-x/1',
      toolName: 'bash',
      isError: false,
      result: { content: [{ type: 'text', text: 'late' }], details: {} },
      parentToolCallId: 'rc-x',
    } as AgentEvent);
    expect(staleEnd.events).toEqual([]);
  });

  it('preserves both in-place mutation and full ctx.args replacement (with symbol metadata) in PTC child execution', async () => {
    const EXEC_PLAN_SYM = Symbol.for('@mavis/permission/execution-plan');
    const seen: Array<{ phase: string; id: string; text: string; plan: unknown }> = [];
    const childTool: RuntimeTool = {
      def: {
        name: 'child_echo',
        description: 'Echoes text',
        schema: Type.Object({ text: Type.String() }),
      },
      impl: {
        execute: async (ctx, input) => {
          const rec = input as Record<PropertyKey, unknown>;
          seen.push({
            phase: 'execute',
            id: ctx.toolCallId ?? '',
            text: String(rec.text),
            plan: rec[EXEC_PLAN_SYM],
          });
          return {
            tool_name: 'child_echo',
            text: String(rec.text),
            content: [{ type: 'text', text: String(rec.text) }],
          };
        },
      },
      source: 'builtin',
    };

    const runCodeTool: RuntimeTool = {
      def: {
        name: 'run_code',
        description: 'Run code',
        schema: Type.Object({ code: Type.String() }),
      },
      impl: {
        execute: async (ctx) => {
          const first = await ctx.ptcExecutor!.execute({
            parentToolCallId: ctx.toolCallId!,
            toolCallId: `${ctx.toolCallId!}/1`,
            toolName: 'child_echo',
            args: { text: 'raw-1' },
          });
          const second = await ctx.ptcExecutor!.execute({
            parentToolCallId: ctx.toolCallId!,
            toolCallId: `${ctx.toolCallId!}/2`,
            toolName: 'child_echo',
            args: { text: 'raw-2' },
          });
          expect(first.isError).toBe(false);
          expect(second.isError).toBe(false);
          return {
            tool_name: 'run_code',
            text: 'ok',
            content: [{ type: 'text', text: 'ok' }],
          };
        },
      },
      source: 'builtin',
    };

    const provider = scriptedProvider([
      assistant([toolCallBlock('rc-args', 'run_code', { code: 'x' })], 'toolUse'),
      assistant([{ type: 'text', text: 'done' }], 'stop'),
    ]);
    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'ses-ptc-args',
      turnId: 'turn-ptc-args',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: 'go' },
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCodeTool],
        ptcTools: [childTool],
        disableBuiltinToolFallback: true,
        context: { sessionId: 'ses-ptc-args', turnId: 'turn-ptc-args' },
      },
      hooks: {
        beforeToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.id === 'rc-args/1') {
              const mutable = ctx.args as Record<PropertyKey, unknown>;
              mutable.text = 'mutated-child';
              Object.defineProperty(mutable, EXEC_PLAN_SYM, {
                value: { nativeDelete: true },
                enumerable: false,
                configurable: true,
              });
            } else if (ctx.toolCall.id === 'rc-args/2') {
              const replacement: Record<PropertyKey, unknown> = { text: 'replaced-child' };
              Object.defineProperty(replacement, EXEC_PLAN_SYM, {
                value: { nativeDelete: false },
                enumerable: false,
                configurable: true,
              });
              ctx.args = replacement;
            }
            return undefined;
          },
        ],
        onToolExecutionStartHook: [
          (ctx) => {
            if (ctx.toolCall.name !== 'child_echo') return;
            const rec = ctx.args as Record<PropertyKey, unknown>;
            seen.push({
              phase: 'start',
              id: ctx.toolCall.id,
              text: String(rec.text),
              plan: rec[EXEC_PLAN_SYM],
            });
          },
        ],
        afterToolCallHook: [
          (ctx) => {
            if (ctx.toolCall.name !== 'child_echo') return undefined;
            const rec = ctx.args as Record<PropertyKey, unknown>;
            seen.push({
              phase: 'after',
              id: ctx.toolCall.id,
              text: String(rec.text),
              plan: rec[EXEC_PLAN_SYM],
            });
            return undefined;
          },
        ],
      },
    });

    expect(seen).toEqual([
      { phase: 'start', id: 'rc-args/1', text: 'mutated-child', plan: { nativeDelete: true } },
      { phase: 'execute', id: 'rc-args/1', text: 'mutated-child', plan: { nativeDelete: true } },
      { phase: 'after', id: 'rc-args/1', text: 'mutated-child', plan: { nativeDelete: true } },
      { phase: 'start', id: 'rc-args/2', text: 'replaced-child', plan: { nativeDelete: false } },
      { phase: 'execute', id: 'rc-args/2', text: 'replaced-child', plan: { nativeDelete: false } },
      { phase: 'after', id: 'rc-args/2', text: 'replaced-child', plan: { nativeDelete: false } },
    ]);
  });

  it('resumePendingToolCalls stops immediately after terminateAgent and emits skipped error ToolResultMessages for remaining siblings', async () => {
    const executed: string[] = [];
    const runCodeTool: RuntimeTool = {
      def: {
        name: 'run_code',
        description: 'Run code',
        schema: Type.Object({ code: Type.String() }),
      },
      impl: {
        execute: async () => {
          executed.push('run_code');
          return {
            tool_name: 'run_code',
            text: 'stopped by child',
            content: [{ type: 'text', text: 'stopped by child' }],
            details: { [TURN_TERMINATING_TOOL_RESULT_DETAIL]: true },
          };
        },
      },
      source: 'builtin',
    };
    const siblingTool: RuntimeTool = {
      def: {
        name: 'sibling_tool',
        description: 'Should not run after terminateAgent',
        schema: Type.Object({ id: Type.String() }),
      },
      impl: {
        execute: async (_ctx, input) => {
          executed.push(`sibling:${(input as { id: string }).id}`);
          return {
            tool_name: 'sibling_tool',
            text: 'RAN',
            content: [{ type: 'text', text: 'RAN' }],
          };
        },
      },
      source: 'builtin',
    };

    const provider = scriptedProvider([
      assistant([{ type: 'text', text: 'SHOULD_NOT_CONTINUE' }], 'stop'),
    ]);
    const pendingAssistant = assistant(
      [
        toolCallBlock('res-rc', 'run_code', { code: 'terminate()' }),
        toolCallBlock('res-sib-1', 'sibling_tool', { id: '1' }),
        toolCallBlock('res-sib-2', 'sibling_tool', { id: '2' }),
      ],
      'toolUse',
    );
    const historyDeltaMessages: Array<{ role?: string; toolCallId?: string; isError?: boolean; content?: unknown }> = [];
    const runner = new PiTurnRunner();
    await runner.runTurn({
      sessionId: 'ses-res-term',
      turnId: 'turn-res-term',
      workspaceDir: '/tmp',
      systemPrompt: 'sys',
      userMessage: { text: '' },
      startMode: 'resume-tool-calls',
      resumeAssistantMessageId: 'msg-res-term',
      history: [{ role: 'user', content: [{ type: 'text', text: 'go' }], timestamp: 1 }, pendingAssistant],
      llm: { model, apiKey: 'test', streamFn: provider.streamFn },
      eventWriter: collectWriter([]),
      toolConfig: {
        tools: [runCodeTool, siblingTool],
        ptcTools: [siblingTool],
        disableBuiltinToolFallback: true,
        context: { sessionId: 'ses-res-term', turnId: 'turn-res-term' },
      },
      hooks: {
        onHistoryChangedHook: [
          (change) => {
            historyDeltaMessages.push(
              ...(change.messages as Array<{
                role?: string;
                toolCallId?: string;
                isError?: boolean;
                content?: unknown;
              }>),
            );
          },
        ],
      },
    });

    // Only run_code ran; later siblings were NOT executed, and no follow-up LLM call happened.
    expect(executed).toEqual(['run_code']);
    expect(provider.requests).toHaveLength(0);

    const toolResults = historyDeltaMessages.filter((m) => m.role === 'toolResult');
    expect(toolResults.map((m) => m.toolCallId)).toEqual(['res-rc', 'res-sib-1', 'res-sib-2']);
    for (const skippedId of ['res-sib-1', 'res-sib-2']) {
      const skipped = toolResults.find((m) => m.toolCallId === skippedId);
      expect(skipped?.isError).toBe(true);
      expect(JSON.stringify(skipped?.content)).toContain('skipped');
    }
  });

  it('settles failing progress-event writes in PTC child onUpdate with the call without unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const streamingChild: RuntimeTool = {
        def: {
          name: 'streaming_child',
          description: 'Emits progress update',
          schema: Type.Object({}),
        },
        impl: {
          execute: async (_ctx, _input, _signal, onUpdate) => {
            onUpdate?.({
              content: [{ type: 'text', text: 'chunk-1' }],
              details: {},
            });
            // Keep execute pending across timer ticks after onUpdate rejects to prove
            // no premature unhandledRejection fires before Promise.all(updateEvents).
            await new Promise((resolve) => setTimeout(resolve, 25));
            return {
              tool_name: 'streaming_child',
              text: 'finished',
              content: [{ type: 'text', text: 'finished' }],
            };
          },
        },
        source: 'builtin',
      };

      const parentMsg = assistant([toolCallBlock('rc-upd-fail', 'run_code', { code: 'x' })], 'toolUse');
      const agent = new Agent({
        initialState: {
          model,
          thinkingLevel: 'off',
          tools: [],
          messages: [parentMsg],
        },
      });
      const turn = {
        input: {
          toolConfig: {
            ptcTools: [streamingChild],
            context: { sessionId: 'ses-upd-fail', turnId: 'turn-upd-fail' },
          },
        },
        bridge: { getActiveAssistantMessageId: () => 'msg-1' },
        activeResumedToolCallIds: new Set(['rc-upd-fail']),
      } as unknown as Parameters<typeof createPtcToolExecutor>[0]['turn'];

      const emittedTypes: string[] = [];
      let updateWriteFailed = false;
      const executor = createPtcToolExecutor({
        agent,
        turn,
        nowMs: Date.now,
        emit: async (event) => {
          emittedTypes.push(event.type);
          if (event.type === 'tool_execution_update') {
            updateWriteFailed = true;
            throw new Error('durable progress write failed');
          }
        },
      });

      const childOutcome = await executor.execute({
        parentToolCallId: 'rc-upd-fail',
        toolCallId: 'rc-upd-fail/1',
        toolName: 'streaming_child',
        args: {},
      });

      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(updateWriteFailed).toBe(true);
      expect(emittedTypes).toContain('tool_execution_update');
      expect(emittedTypes).toContain('tool_execution_end');
      expect(unhandled).toEqual([]);
      expect(childOutcome.isError).toBe(true);
      expect(childOutcome.record.status).toBe('unknown');
      expect(childOutcome.error?.code).toBe('PTC_OUTCOME_UNKNOWN');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('emits tool.dispatch, tool.permission, and tool.outcome Flight Recorder events for PTC children', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mavis-ptc-flight-'));
    const tracePath = path.join(dir, 'flight.jsonl');
    _initFlightRecorderForTests({ NCODE_FLIGHT_RECORDER: tracePath });
    try {
      const readTool: RuntimeTool = {
        def: {
          name: 'read',
          description: 'Read a file.',
          schema: Type.Object({ path: Type.String() }),
        },
        impl: {
          execute: async (_ctx, input) => ({
            tool_name: 'read',
            text: `content:${(input as { path: string }).path}`,
            content: [{ type: 'text', text: `content:${(input as { path: string }).path}` }],
          }),
        },
        source: 'builtin',
      };
      const writeTool: RuntimeTool = {
        def: {
          name: 'write',
          description: 'Write a file.',
          schema: Type.Object({ path: Type.String(), content: Type.String() }),
        },
        impl: {
          execute: async () => ({
            tool_name: 'write',
            text: 'written',
            content: [{ type: 'text', text: 'written' }],
          }),
        },
        source: 'builtin',
      };

      const parentMsg = assistant(
        [toolCallBlock('rc-flight', 'run_code', { code: 'x' })],
        'toolUse',
      );
      const agent = new Agent({
        initialState: {
          systemPrompt: 'sys',
          model,
          thinkingLevel: 'off',
          tools: [],
          messages: [parentMsg],
        },
        beforeToolCall: async (ctx) => {
          if (ctx.toolCall.name === 'write') {
            return { block: true, reason: 'Plan mode is read-only' };
          }
          if (ctx.toolCall.name === 'read') {
            ctx.args = { path: 'rewritten.txt' };
          }
          return undefined;
        },
      });
      const turn = {
        input: {
          sessionId: 'ses-ptc-flight',
          turnId: 'turn-ptc-flight',
          toolConfig: {
            ptcTools: [readTool, writeTool],
            context: { sessionId: 'ses-ptc-flight', turnId: 'turn-ptc-flight' },
          },
        },
        bridge: { getActiveAssistantMessageId: () => 'msg-1' },
        activeResumedToolCallIds: new Set(['rc-flight']),
      } as unknown as Parameters<typeof createPtcToolExecutor>[0]['turn'];

      const executor = createPtcToolExecutor({
        agent,
        turn,
        nowMs: Date.now,
        emit: async () => undefined,
      });

      const readOutcome = await executor.execute({
        parentToolCallId: 'rc-flight',
        toolCallId: 'rc-flight/1',
        toolName: 'read',
        args: { path: 'orig.txt' },
      });
      const writeOutcome = await executor.execute({
        parentToolCallId: 'rc-flight',
        toolCallId: 'rc-flight/2',
        toolName: 'write',
        args: { path: 'blocked.txt', content: 'hi' },
      });

      expect(readOutcome.isError).toBe(false);
      expect(writeOutcome.isError).toBe(true);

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
          sessionId: 'ses-ptc-flight',
          turnId: 'turn-ptc-flight',
          data: {
            route: 'ptc_child',
            toolName: 'read',
            toolCallId: 'rc-flight/1',
            parentToolCallId: 'rc-flight',
            argsKeys: ['path'],
          },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'tool.outcome',
          sessionId: 'ses-ptc-flight',
          turnId: 'turn-ptc-flight',
          data: expect.objectContaining({
            route: 'ptc_child',
            toolName: 'read',
            toolCallId: 'rc-flight/1',
            parentToolCallId: 'rc-flight',
            argsKeys: ['path'],
            argsReplaced: true,
            isError: false,
            stopsAgent: false,
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'tool.permission',
          sessionId: 'ses-ptc-flight',
          turnId: 'turn-ptc-flight',
          data: expect.objectContaining({
            route: 'ptc_child',
            toolName: 'write',
            toolCallId: 'rc-flight/2',
            parentToolCallId: 'rc-flight',
            decision: 'blocked',
            reason: 'Plan mode is read-only',
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'tool.outcome',
          sessionId: 'ses-ptc-flight',
          turnId: 'turn-ptc-flight',
          data: expect.objectContaining({
            route: 'ptc_child',
            toolName: 'write',
            toolCallId: 'rc-flight/2',
            parentToolCallId: 'rc-flight',
            isError: true,
            stopsAgent: false,
          }),
        }),
      );
    } finally {
      _initFlightRecorderForTests({});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
