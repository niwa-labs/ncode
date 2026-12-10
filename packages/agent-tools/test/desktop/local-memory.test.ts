import { describe, expect, it, vi } from 'vitest';

import {
  readPermissionExecutionPlan,
  resolvePermissionBashEnvPolicy,
  withPermissionExecutionPlan,
} from '../../src/desktop/index.js';
import { LocalMemoryTool } from '../../src/desktop/local-memory.js';
import { MEMORY_TOOL_OUTPUT_MAX_BYTES } from '@mavis/shared/memory-limits';
import type { LocalRuntimeToolContext } from '../../src/desktop/types.js';

const context: LocalRuntimeToolContext = {
  sessionId: 'memory-session',
  turnId: 'turn',
  toolCallId: 'call',
  agentName: 'mavis',
};

describe('LocalMemoryTool output limit', () => {
  it.each(['user', 'main', 'topic'] as const)(
    'bounds oversized %s reads in both model-facing fields',
    async (target) => {
      const text = 'FIRST_FACT\n' + '记忆🙂'.repeat(20_000) + '\nLATEST_FACT';
      const execute = vi.fn(async () => ({ text, details: { ok: true, target } }));
      const tool = new LocalMemoryTool({ execute });
      const input = { target, operation: 'read' as const, topicName: 'work' };
      const result = await tool.execute(context, input);

      expect(execute).toHaveBeenCalledWith(context, input, undefined);
      expect(Buffer.byteLength(result.text!)).toBeLessThanOrEqual(MEMORY_TOOL_OUTPUT_MAX_BYTES);
      expect(result.text).toContain('FIRST_FACT');
      expect(result.text).toContain('LATEST_FACT');
      expect(result.text).toContain('Memory output truncated');
      expect(Buffer.from(result.text!).toString('utf8')).toBe(result.text);
      expect(result.content).toEqual([{ type: 'text', text: result.text }]);
      expect(result.details).toMatchObject({
        kind: 'memory',
        ok: true,
        target,
        desktop_output_truncation: { truncated: true, original_bytes: Buffer.byteLength(text) },
      });
    },
  );

  it('bounds search results as well as direct reads', async () => {
    const tool = new LocalMemoryTool({
      execute: async () => ({ text: JSON.stringify([{ line: '记'.repeat(80_000) }]) }),
    });
    const result = await tool.execute(context, {
      target: 'main',
      operation: 'search',
      query: '记',
    });
    expect(Buffer.byteLength(result.text!)).toBeLessThanOrEqual(MEMORY_TOOL_OUTPUT_MAX_BYTES);
    expect(result.details?.desktop_output_truncation).toMatchObject({ truncated: true });
  });

  it.each(['short memory', 'a'.repeat(MEMORY_TOOL_OUTPUT_MAX_BYTES)])(
    'preserves an output within the budget',
    async (text) => {
      const tool = new LocalMemoryTool({ execute: async () => ({ text, details: { ok: true } }) });
      const result = await tool.execute(context, { target: 'main', operation: 'read' });
      expect(result.text).toBe(text);
      expect(result.content).toEqual([{ type: 'text', text }]);
      expect(result.details).toEqual({ kind: 'memory', ok: true });
      expect(result.isError).toBeUndefined();
    },
  );

  it('marks a failed operation as an error result with unchanged text and details', async () => {
    const text = 'memory tool failed [MISSING_FIELD]: query is required';
    const tool = new LocalMemoryTool({
      execute: async () => ({ text, details: { ok: false, code: 'MISSING_FIELD' } }),
    });
    const result = await tool.execute(context, { target: 'main', operation: 'search' });
    expect(result.isError).toBe(true);
    expect(result.text).toBe(text);
    expect(result.content).toEqual([{ type: 'text', text }]);
    expect(result.details).toEqual({ kind: 'memory', ok: false, code: 'MISSING_FIELD' });
  });

  it('keeps oversized memory output and structured data uncapped for PTC child calls', async () => {
    const text = 'HEAD\n' + 'x'.repeat(MEMORY_TOOL_OUTPUT_MAX_BYTES + 2048) + '\nTAIL';
    const data = {
      ok: true,
      target: 'main',
      operation: 'search',
      sizeBytes: Buffer.byteLength(text, 'utf8'),
      matches: [{ line: 'alpha' }, { line: 'beta' }],
    };
    const tool = new LocalMemoryTool({
      execute: async () => ({ text, details: { ok: true }, data }),
    });
    const ptcContext: LocalRuntimeToolContext = {
      ...context,
      parentToolCallId: 'ptc-call-1',
    };
    const result = await tool.execute(ptcContext, {
      target: 'main',
      operation: 'search',
      query: 'x',
    });

    expect(result.text).toBe(text);
    expect(result.details?.desktop_output_truncation).toBeUndefined();
    expect(result.programmatic).toEqual({
      data,
      uncappedOutput: true,
      completeness: { truncated: false },
    });
  });

  it('omits uncappedOutput for PTC child calls that fit within the memory budget', async () => {
    const data = { ok: true, target: 'main', operation: 'read', content: 'short' };
    const tool = new LocalMemoryTool({
      execute: async () => ({ text: 'short', details: { ok: true }, data }),
    });
    const result = await tool.execute(
      { ...context, parentToolCallId: 'ptc-call-2' },
      { target: 'main', operation: 'read' },
    );

    expect(result.programmatic).toEqual({
      data,
      completeness: { truncated: false },
    });
  });

  it('reduces structured data to metadata counts when a direct call is truncated', async () => {
    const text = 'START\n' + 'z'.repeat(MEMORY_TOOL_OUTPUT_MAX_BYTES + 4096) + '\nEND';
    const data = {
      ok: true,
      target: 'topic',
      operation: 'search',
      sizeBytes: Buffer.byteLength(text, 'utf8'),
      content: text,
      matches: [{ line: 'one' }, { line: 'two' }, { line: 'three' }],
      topics: ['work', 'ops'],
    };
    const tool = new LocalMemoryTool({
      execute: async () => ({ text, details: { ok: true }, data }),
    });
    const result = await tool.execute(context, {
      target: 'topic',
      operation: 'search',
      query: 'z',
    });

    expect(result.details?.desktop_output_truncation).toMatchObject({ truncated: true });
    expect(result.programmatic).toEqual({
      data: {
        ok: true,
        target: 'topic',
        operation: 'search',
        sizeBytes: data.sizeBytes,
        matchCount: 3,
        topicCount: 2,
      },
      completeness: { truncated: true },
    });
  });

  it('preserves full structured data when a direct call is not truncated', async () => {
    const data = {
      ok: true,
      target: 'main',
      operation: 'read',
      sizeBytes: 12,
      content: 'short memory',
    };
    const tool = new LocalMemoryTool({
      execute: async () => ({ text: 'short memory', details: { ok: true }, data }),
    });
    const result = await tool.execute(context, { target: 'main', operation: 'read' });

    expect(result.programmatic).toEqual({
      data,
      completeness: { truncated: false },
    });
  });

  it('re-exports permission-execution helpers from desktop index', () => {
    const plan = { nativeDelete: true };
    const input = withPermissionExecutionPlan({ command: 'rm a.txt' }, plan);
    expect(readPermissionExecutionPlan(input)).toEqual(plan);
    expect(
      resolvePermissionBashEnvPolicy(
        (resolved) => ({ mode: resolved?.nativeDelete ? 'strict' : 'off' }),
        plan,
      ),
    ).toEqual({ mode: 'strict' });
  });
});
