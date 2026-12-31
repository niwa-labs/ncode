// pi 48c8f322: `streamSimple` lives in the pi-ai `./compat` entry; streamFns
// take the normalized TranscriptContext, where the system prompt and tool
// declarations fold into the leading system message.
import {
  getCurrentSystemMessage,
  getCurrentTools,
  getSystemMessageText,
  normalizeContext,
  streamSimple,
  type Api,
  type Context,
  type Model,
  type Tool,
  type TranscriptContext,
} from '@earendil-works/pi-ai/compat';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import {
  LLM_RETRY_CALL_IDENTITY,
  withStreamSimpleBodyAdmission,
} from '@mavis/agent-core/pi-turn-runner';
import {
  countMessagesWithVisualPricing,
  createDefaultTokenEstimator,
  resolveCompactionTokenBudget,
  resolveDynamicMaxTokens,
} from '@mavis/context-manager';

const REQUEST_PURPOSE_SYMBOL = Symbol.for('mavis.llm.requestPurpose');
const MIN_OUTPUT_TOKENS = 1_024;
const PI_DEFAULT_THINKING_BUDGETS: Readonly<Record<string, number>> = {
  minimal: 1_024,
  low: 2_048,
  medium: 8_192,
  high: 16_384,
};

interface DynamicBudget {
  readonly maxTokens: number;
  readonly disableReasoning: boolean;
}

interface BudgetedCall {
  readonly stream: StreamFn;
  readonly model: Model<Api>;
  readonly context: Context | TranscriptContext;
  readonly options: Parameters<StreamFn>[2];
  readonly budget: DynamicBudget;
}

/** Raw `Context` shape or a normalized transcript — the prompt/tools differ per shape. */
type StreamContext = Context | TranscriptContext;

/**
 * The prompt and tool declarations of a stream context. A normalized
 * transcript folds them into the leading system message (`normalizeContext`),
 * so they are read back from there instead of the absent raw fields — without
 * this the budget estimator would silently undercount by the whole system
 * prompt plus tool schemas.
 */
function contextPromptAndTools(context: StreamContext): {
  readonly systemPrompt?: string;
  readonly tools?: Tool[];
} {
  const messages = (context as TranscriptContext).messages ?? [];
  const currentSystem =
    !('systemPrompt' in context) || context.systemPrompt === undefined
      ? getCurrentSystemMessage(messages)
      : undefined;
  return {
    systemPrompt:
      'systemPrompt' in context && context.systemPrompt !== undefined
        ? context.systemPrompt
        : currentSystem
          ? getSystemMessageText(currentSystem)
          : undefined,
    tools:
      'tools' in context && context.tools !== undefined
        ? context.tools
        : getCurrentTools(messages),
  };
}

/**
 * Estimates the input the Provider will bill for this request.
 *
 * Message tokens go through {@link countMessagesWithVisualPricing}, the same
 * function the compaction trigger, checkpoint candidate selection and the
 * context-usage donut use. The shared estimator alone charges every visual
 * block a flat 4_800-token stand-in; a 640x480 screenshot really costs 414, so
 * the flat value ran ~11.6x high and clamped `maxTokens` to the 16_384 floor on
 * image-heavy sessions whose real context was under 10% of the window.
 *
 * No extra projection happens here: `context.messages` is already the outbound
 * message list pi built for this call, so the trigger's
 * `projectAgentMessagesForModel` step has already run. What had to become the
 * same source is the pricing, not a second projection pass.
 *
 * The Provider usage anchor the compaction trigger prefers is deliberately
 * absent. `withLocalDynamicMaxTokens` is a synchronous `StreamFn` wrapper whose
 * only inputs are (model, context, options) - there is no session, history
 * epoch or anchor channel to read a measured prompt from - so the anchored half
 * of the trigger's identity is architecturally unreachable here and this stays
 * a local estimate.
 */
function estimatePiContextTokens(context: StreamContext, model: Model<Api>): number {
  const estimator = createDefaultTokenEstimator();
  const messages = [...(context.messages ?? [])].filter(
    (message) => message.role !== 'system',
  ) as AgentMessage[];
  const { systemPrompt, tools } = contextPromptAndTools(context);
  const systemTokens = systemPrompt ? estimator.estimateTextTokens(systemPrompt) : 0;
  const toolTokens = (tools ?? []).reduce(
    (tokens, tool) =>
      tokens +
      estimator.estimateTextTokens(
        [tool.name ?? '', tool.description ?? '', safeJson(tool.parameters)].join('\n'),
      ),
    0,
  );
  return countMessagesWithVisualPricing(messages, model) + systemTokens + toolTokens;
}

/**
 * Hard input admission limit of a model window, the same value automatic
 * compaction and reminder admission use for a request to that model.
 */
export function resolveProviderInputLimit(input: {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}): number {
  return resolveCompactionTokenBudget({
    contextWindow: input.contextWindow,
    configuredMaxOutputTokens: input.maxOutputTokens,
  }).providerInputLimit;
}

/**
 * Keeps the v2 provider request consistent with the 16k reserve used by its
 * compaction trigger. The wrapper is synchronous, so it uses the current
 * complete Pi context and the bounded shared estimator.
 */
export function withLocalDynamicMaxTokens(
  inner?: StreamFn,
  admission?: { readonly maxRequestBodyBytes?: number },
): StreamFn {
  const base: StreamFn =
    inner ??
    (admission?.maxRequestBodyBytes === undefined
      ? streamSimple
      : withStreamSimpleBodyAdmission(admission.maxRequestBodyBytes));
  const retryBudgets = new WeakMap<object, DynamicBudget>();
  return (model, context, options) => {
    const contextWindow = positive(model.contextWindow);
    const configured = positive(options?.maxTokens) || positive(model.maxTokens);
    if (!contextWindow || !configured) return base(model, context, options);
    const isCacheWarm =
      options !== undefined &&
      typeof options === 'object' &&
      Reflect.get(options, REQUEST_PURPOSE_SYMBOL) === 'cache_warm';
    const retryIdentity = isCacheWarm
      ? undefined
      : (options as (typeof options & { [LLM_RETRY_CALL_IDENTITY]?: object }) | undefined)?.[
          LLM_RETRY_CALL_IDENTITY
        ];
    const retryBudget = retryIdentity ? retryBudgets.get(retryIdentity) : undefined;
    if (retryBudget) {
      const effectiveMaxTokens = Math.min(retryBudget.maxTokens, configured);
      return callWithBudget({
        stream: base,
        model,
        context,
        options,
        budget:
          effectiveMaxTokens === retryBudget.maxTokens
            ? retryBudget
            : { ...retryBudget, maxTokens: effectiveMaxTokens },
      });
    }

    const budget = resolveCallBudget({ model, context, options, contextWindow, configured });
    if (retryIdentity) retryBudgets.set(retryIdentity, budget);
    return budget.maxTokens >= configured
      ? base(model, context, options)
      : callWithBudget({ stream: base, model, context, options, budget });
  };
}

function resolveCallBudget(input: {
  readonly model: Model<Api>;
  readonly context: StreamContext;
  readonly options: Parameters<StreamFn>[2];
  readonly contextWindow: number;
  readonly configured: number;
}): DynamicBudget {
  try {
    const desired = resolveDynamicMaxTokens({
      contextWindow: input.contextWindow,
      configuredMaxTokens: input.configured,
      estimatedContextTokens: estimatePiContextTokens(input.context, input.model),
    });
    if (desired >= input.configured) {
      return { maxTokens: input.configured, disableReasoning: false };
    }
    return {
      maxTokens: Math.max(
        MIN_OUTPUT_TOKENS,
        desired - thinkingBudgetTokens(input.model, input.options),
      ),
      disableReasoning: false,
    };
  } catch {
    return {
      maxTokens: Math.min(input.configured, MIN_OUTPUT_TOKENS),
      disableReasoning: false,
    };
  }
}

function callWithBudget(input: BudgetedCall) {
  // pi 48c8f322: StreamFn takes the normalized TranscriptContext; re-folding a
  // normalized transcript is the identity.
  return input.stream(input.model, normalizeContext(input.context), {
    ...(input.options ?? {}),
    maxTokens: input.budget.maxTokens,
    ...(input.budget.disableReasoning ? { reasoning: undefined } : {}),
  });
}

function thinkingBudgetTokens(model: Model<Api>, options: Parameters<StreamFn>[2]): number {
  if (model.api !== 'anthropic-messages') return 0;
  const reasoning = options?.reasoning;
  if (!reasoning) return 0;
  if (model.compat && Reflect.get(model.compat, 'forceAdaptiveThinking') === true) return 0;
  const level = reasoning === 'xhigh' || reasoning === 'max' ? 'high' : reasoning;
  return options?.thinkingBudgets?.[level] ?? PI_DEFAULT_THINKING_BUDGETS[level] ?? 0;
}

function positive(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '[unserializable]';
  }
}
