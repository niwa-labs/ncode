import {
  normalizeContext,
  type AssistantMessage,
  type Context,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import {
  deriveIsolatedRequest,
  type LLMModelConfig,
  type PiLlmCallPreparedHookInput,
} from '@mavis/agent-core/pi-turn-runner';

export interface CapturedModel {
  readonly resolved: LLMModelConfig;
  readonly payloadFactory: (signal: AbortSignal) => NonNullable<SimpleStreamOptions['onPayload']>;
  readonly model: PiLlmCallPreparedHookInput['model'];
  readonly thinkingLevel: PiLlmCallPreparedHookInput['thinkingLevel'];
  /** Optional Turn sessionId guarded against leaking onto isolated suggestion calls. */
  readonly sessionId?: string;
}

export async function capturedCompletion(
  capture: CapturedModel,
  context: Context,
  signal: AbortSignal,
): Promise<AssistantMessage> {
  const transform = capture.payloadFactory(signal);
  const level = capture.thinkingLevel;
  const derived = deriveIsolatedRequest(
    {
      ...capture.resolved,
      model: capture.model,
      thinkingLevel: level,
      payloadTransform: async (payload, model) => (await transform(payload, model)) ?? payload,
    },
    {
      purpose: 'suggestion',
      cacheRetention: capture.resolved.cacheRetention ?? 'short',
      ...(level && level !== 'off' ? { thinkingLevel: level, extraOptions: { reasoning: level } } : {}),
      ...(capture.sessionId ? { forbiddenSessionId: capture.sessionId } : {}),
      context: normalizeContext(context),
      maxRetries: 0,
      signal,
    },
  );
  const stream = await derived.streamFn(derived.model, derived.context!, derived.options);
  return stream.result();
}

export function completionText(message: AssistantMessage): string {
  return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

export function isTextCompletion(message: AssistantMessage): boolean {
  return (
    message.stopReason === 'stop' &&
    !message.errorMessage &&
    message.content.every((part) => part.type === 'text' || part.type === 'thinking')
  );
}
