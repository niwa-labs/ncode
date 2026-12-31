import { describe, expect, it } from 'vitest';

import { createExecResult, isExecResult } from '../../src/headless/contract.js';

describe('mcode exec result contract', () => {
  it('emits the single schemaVersion=1 contract with parsed structured output', () => {
    const result = createExecResult(
      {
        sessionId: 'session-1',
        turnId: 'turn-1',
        status: 'succeeded',
        answer: '{"findings":[]}',
        usage: { inputTokens: 10, outputTokens: 2 },
        durationMs: 25,
      },
      {
        runId: 'run-1',
        outputSchema: {
          type: 'object',
          properties: { findings: { type: 'array' } },
          required: ['findings'],
        },
        model: {
          providerId: 'custom_provider:review',
          modelId: 'gpt',
          protocol: 'openai-responses',
          structuredOutputMode: 'native_strict',
        },
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      },
    );

    expect(result).toEqual({
      schemaVersion: 1,
      type: 'exec.result',
      runId: 'run-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      status: 'succeeded',
      output: { findings: [] },
      model: {
        providerId: 'custom_provider:review',
        modelId: 'gpt',
        protocol: 'openai-responses',
        structuredOutputMode: 'native_strict',
      },
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      durationMs: 25,
    });
    expect(isExecResult(result)).toBe(true);
  });

  it('carries usageTotalIncludesCacheRead only with usage and validates its type', () => {
    const outcome = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      status: 'succeeded' as const,
      answer: 'done',
      durationMs: 1,
    };
    const withUsage = createExecResult(outcome, {
      runId: 'run-1',
      usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, totalTokens: 6 },
      usageTotalIncludesCacheRead: true,
    });
    const withoutUsage = createExecResult(outcome, {
      runId: 'run-1',
      usageTotalIncludesCacheRead: true,
    });

    expect(withUsage).toMatchObject({ usageTotalIncludesCacheRead: true });
    expect(isExecResult(withUsage)).toBe(true);
    expect(withoutUsage).not.toHaveProperty('usageTotalIncludesCacheRead');
    expect(isExecResult({ ...withUsage, usageTotalIncludesCacheRead: 'yes' })).toBe(false);
  });

  it('fails closed when a Provider claims success with invalid structured output', () => {
    expect(
      createExecResult(
        {
          sessionId: 'session-1',
          turnId: 'turn-1',
          status: 'succeeded',
          answer: 'not json',
          durationMs: 25,
        },
        { runId: 'run-1', outputSchema: { type: 'object' } },
      ),
    ).toMatchObject({
      status: 'failed',
      error: { code: 'STRUCTURED_OUTPUT_INVALID' },
    });
  });

  it('validates parsed output against the requested schema', () => {
    expect(
      createExecResult(
        {
          sessionId: 'session-1',
          turnId: 'turn-1',
          status: 'succeeded',
          answer: '{"findings":"none"}',
          durationMs: 25,
        },
        {
          runId: 'run-1',
          outputSchema: {
            type: 'object',
            properties: { findings: { type: 'array' } },
            required: ['findings'],
          },
        },
      ),
    ).toMatchObject({
      status: 'failed',
      error: {
        code: 'STRUCTURED_OUTPUT_INVALID',
        message: expect.stringContaining('did not match --output-schema'),
      },
    });
  });

  it('never exposes an interactive blocked result', () => {
    expect(
      createExecResult(
        {
          sessionId: 'session-1',
          turnId: 'turn-1',
          status: 'awaiting-user-continuation',
          answer: null,
          durationMs: 25,
        },
        { runId: 'run-1' },
      ),
    ).toMatchObject({
      status: 'failed',
      error: { code: 'INTERACTION_NOT_AVAILABLE' },
    });
  });

  it('publishes requested and actual models when Runtime replaced the request', () => {
    const result = createExecResult(
      { sessionId: 'session-1', turnId: 'turn-1', status: 'succeeded', durationMs: 25 },
      {
        runId: 'run-1',
        model: { providerId: 'custom_provider:mafia', modelId: 'gpt-6-astra' },
        requestedModel: { providerId: 'minimax', modelId: 'MiniMax-M78' },
        modelReplacement: {
          requestedModel: { providerId: 'minimax', modelId: 'MiniMax-M78' },
          actualModel: { providerId: 'custom_provider:mafia', modelId: 'gpt-6-astra' },
          tier: 'runtime_fallback',
          reason: 'requested_model_not_in_runtime_catalog',
        },
      },
    );

    expect(result).toMatchObject({
      model: { providerId: 'custom_provider:mafia', modelId: 'gpt-6-astra' },
      requestedModel: { providerId: 'minimax', modelId: 'MiniMax-M78' },
      modelReplacement: {
        tier: 'runtime_fallback',
        reason: 'requested_model_not_in_runtime_catalog',
      },
    });
    expect(isExecResult(result)).toBe(true);
  });

  it('adds optional usage provenance without changing the numeric usage contract', () => {
    const result = createExecResult(
      { sessionId: 'session-1', turnId: 'turn-1', status: 'cancelled', durationMs: 25 },
      { runId: 'run-1', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 }, usageSource: 'completed_responses', usageIncomplete: true },
    );
    expect(result).toMatchObject({ usage: { totalTokens: 12 }, usageSource: 'completed_responses', usageIncomplete: true });
    expect(isExecResult(result)).toBe(true);
    expect(isExecResult({ ...result, usageSource: 'unknown' })).toBe(false);
    expect(isExecResult({ ...result, usageIncomplete: 'false' })).toBe(false);
  });

  it('validates requestedModel and modelReplacement on ExecResult', () => {
    const replacement = {
      requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
      actualModel: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
      tier: 'runtime_fallback' as const,
      reason: 'requested_model_not_in_runtime_catalog' as const,
    };
    const result = createExecResult(
      { sessionId: 'session-1', turnId: 'turn-1', status: 'succeeded', answer: 'ok', durationMs: 25 },
      {
        runId: 'run-1',
        model: replacement.actualModel,
        requestedModel: replacement.requestedModel,
        modelReplacement: replacement,
      },
    );
    expect(result.requestedModel).toEqual(replacement.requestedModel);
    expect(result.modelReplacement).toEqual(replacement);
    expect(isExecResult(result)).toBe(true);
    expect(
      isExecResult({
        ...result,
        modelReplacement: {
          ...replacement,
          tier: 'runtime_selection',
          reason: 'runtime_selected_different_effective_model',
        },
      }),
    ).toBe(true);
    expect(isExecResult({ ...result, requestedModel: { providerId: 'openai' } })).toBe(false);
    expect(
      isExecResult({
        ...result,
        modelReplacement: { ...replacement, tier: 'other' },
      }),
    ).toBe(false);
    expect(
      isExecResult({
        ...result,
        modelReplacement: { ...replacement, reason: 'other' },
      }),
    ).toBe(false);
    expect(
      isExecResult({
        ...result,
        modelReplacement: { ...replacement, requestedModel: undefined },
      }),
    ).toBe(false);
    expect(
      isExecResult({
        ...result,
        modelReplacement: { ...replacement, actualModel: undefined },
      }),
    ).toBe(false);
  });
});
