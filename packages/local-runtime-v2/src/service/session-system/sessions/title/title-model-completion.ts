import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { Api, CacheRetention, Model, ModelThinkingLevel, SimpleStreamOptions, Tool } from '@earendil-works/pi-ai';
import {
  deriveIsolatedRequest,
  rewriteSessionIdHeader,
  stampRequestPurpose,
} from '@mavis/agent-core/pi-turn-runner';

import type { SessionRecord } from '../repo/contract.js';
import { TitleGenerationBudget } from './title-generation-budget.js';

export interface TitleResolvedModel<TModel> {
  readonly model: TModel;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: SimpleStreamOptions['fetch'];
  readonly cacheRetention?: CacheRetention;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly stream?: TitleModelStream<TModel>;
  /** 只有明确为 false 才跳过标题安审（BYOK 模型生成的标题不送 MiniMax 审核）；不传照常审核。 */
  readonly contentReviewRequired?: boolean;
}

export interface TitleModelResponse {
  readonly stopReason: string;
  readonly errorMessage?: string;
  readonly content: ReadonlyArray<{
    readonly type: string;
    readonly text?: string;
    readonly thinking?: string;
    readonly id?: string;
    readonly name?: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
  }>;
}

export type TitleModelStream<TModel> = (
  model: TModel,
  context: {
    readonly systemPrompt: string;
    readonly messages: ReadonlyArray<{
      readonly role: 'user';
      readonly content: string;
      readonly timestamp: number;
    }>;
    readonly tools?: readonly Tool[];
  },
  options: {
    readonly apiKey?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly fetch?: SimpleStreamOptions['fetch'];
    readonly reasoning?: SimpleStreamOptions['reasoning'];
    readonly maxTokens: number;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
  },
) => { result(): Promise<TitleModelResponse> } | Promise<{ result(): Promise<TitleModelResponse> }>;

export interface CompleteTitleModelOptions<TAgentConfig, TModel> {
  readonly buildAgentConfig: (session: SessionRecord) => Promise<TAgentConfig>;
  readonly resolveModel: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly agentConfig: TAgentConfig;
  }) => Promise<TitleResolvedModel<TModel>>;
  readonly stream: TitleModelStream<TModel>;
  readonly nowMs: () => number;
}

export class TitleModelCompletionError extends Error {
  override readonly name = 'TitleModelCompletionError';
}

export async function completeTitleModel<TAgentConfig, TModel>(
  options: CompleteTitleModelOptions<TAgentConfig, TModel>,
  input: {
    readonly session: SessionRecord;
    readonly turnId: string;
    readonly systemPrompt: string;
    readonly userPrompt: string;
    readonly maxTokens: number;
    readonly timeoutMs: number;
    readonly deadlineAt?: number;
    readonly signal?: AbortSignal;
  },
): Promise<string> {
  const result = await completeTitleModelResponse(options, input);
  return result.content
    .flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('')
    .trim();
}

export async function completeTitleModelResponse<TAgentConfig, TModel>(
  options: CompleteTitleModelOptions<TAgentConfig, TModel>,
  input: {
    readonly session: SessionRecord;
    readonly turnId: string;
    readonly systemPrompt: string;
    readonly userPrompt: string;
    readonly maxTokens: number;
    readonly timeoutMs: number;
    readonly deadlineAt?: number;
    readonly signal?: AbortSignal;
    readonly tools?: readonly Tool[];
  },
): Promise<TitleModelResponse> {
  const budget = new TitleGenerationBudget(
    input.timeoutMs,
    input.signal ? [input.signal] : [],
    input.deadlineAt,
  );
  try {
    budget.assertActive();
    const agentConfig = await options.buildAgentConfig(input.session);
    budget.assertActive();
    const resolved = await options.resolveModel({
      sessionId: input.session.sessionId,
      turnId: input.turnId,
      agentConfig,
    });
    budget.assertActive();
    const rawStream = resolved.stream ?? options.stream;
    const context = {
      systemPrompt: input.systemPrompt,
      messages: [{ role: 'user' as const, content: input.userPrompt, timestamp: options.nowMs() }],
      ...(input.tools ? { tools: input.tools } : {}),
    };
    const response = isModelObject(resolved.model)
      ? await callIsolatedTitleStream(resolved, rawStream, context, input, budget)
      : await callGenericTitleStream(resolved, rawStream, context, input, budget);
    const result = await response.result();
    budget.assertActive();
    if (['error', 'aborted'].includes(result.stopReason)) {
      throw new TitleModelCompletionError(result.errorMessage ?? `title LLM ${result.stopReason}`);
    }
    return result;
  } finally {
    budget.dispose();
  }
}

function isModelObject(value: unknown): value is Model<Api> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'provider') === 'string' &&
    typeof Reflect.get(value, 'id') === 'string' &&
    typeof Reflect.get(value, 'api') === 'string'
  );
}

async function callIsolatedTitleStream<TModel>(
  resolved: TitleResolvedModel<TModel>,
  stream: TitleModelStream<TModel>,
  context: Parameters<TitleModelStream<TModel>>[1],
  input: {
    readonly session: SessionRecord;
    readonly maxTokens: number;
  },
  budget: TitleGenerationBudget,
): Promise<{ result(): Promise<TitleModelResponse> }> {
  const derived = deriveIsolatedRequest(
    {
      model: resolved.model as Model<Api>,
      ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
      ...(resolved.headers ? { headers: { ...resolved.headers } } : {}),
      ...(resolved.fetch ? { fetch: resolved.fetch } : {}),
      cacheRetention: 'none',
      thinkingLevel: resolved.thinkingLevel ?? 'off',
      streamFn: stream as unknown as StreamFn,
    },
    {
      purpose: 'title',
      cacheRetention: 'none',
      forbiddenSessionId: input.session.sessionId,
      maxTokens: input.maxTokens,
      timeoutMs: budget.remainingMs,
      signal: budget.signal,
    },
  );
  return (await derived.streamFn(
    derived.model,
    context as never,
    derived.options,
  )) as unknown as { result(): Promise<TitleModelResponse> };
}

async function callGenericTitleStream<TModel>(
  resolved: TitleResolvedModel<TModel>,
  stream: TitleModelStream<TModel>,
  context: Parameters<TitleModelStream<TModel>>[1],
  input: {
    readonly maxTokens: number;
  },
  budget: TitleGenerationBudget,
): Promise<{ result(): Promise<TitleModelResponse> }> {
  const headers = rewriteSessionIdHeader(resolved.headers, undefined);
  const requestOptions = {
    ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    fetch: resolved.fetch,
    cacheRetention: 'none' as const,
    ...(resolved.thinkingLevel && resolved.thinkingLevel !== 'off'
      ? { reasoning: resolved.thinkingLevel }
      : {}),
    maxTokens: input.maxTokens,
    timeoutMs: budget.remainingMs,
    signal: budget.signal,
  };
  stampRequestPurpose(requestOptions, 'title');
  return stream(resolved.model, context, requestOptions);
}
