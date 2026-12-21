import type { StreamFn } from '@earendil-works/pi-agent-core';
import { normalizeContext } from '@earendil-works/pi-ai';
import {
  enforceThinkingBudgetMaxTokens,
  stampRequestPurpose,
  type DerivedRequestPurpose,
} from './session-request-template.js';

export class RequestForkIneligibleError extends Error {
  override readonly name = 'RequestForkIneligibleError';
}

/**
 * One builder/transport for the main call and its summary fork. Freeze the
 * normalized request, then also capture its final provider payload after the
 * caller's onPayload hook. A fork must preserve that encoded prefix, including
 * explicit cache breakpoints; an adapter repair cannot silently change it.
 */
export function createRequestFork(
  inner: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
) {
  const frozenModel = structuredClone(model);
  const imageIndex = context.messages.findIndex((message) =>
    'content' in message && Array.isArray(message.content) && message.content.some((block) => block.type === 'image')
  );
  // Never retain image bytes in a summary snapshot, even in an unused suffix.
  const messages = structuredClone(context.messages.slice(0, imageIndex < 0 ? undefined : imageIndex));
  const inherited = {
    ...options,
    ...(options?.headers ? { headers: { ...options.headers } } : {}),
    ...(options?.thinkingBudgets ? { thinkingBudgets: { ...options.thinkingBudgets } } : {}),
    ...(options?.samplingParams ? { samplingParams: structuredClone(options.samplingParams) } : {}),
  };
  let mainContext: typeof context | undefined = context;
  let payload: unknown;
  let captureClosed = false;
  let captureCount = 0;
  const transform = async (value: unknown, requestModel: typeof model) =>
    (await inherited.onPayload?.(value, requestModel)) ?? value;
  return {
    prefixLength: messages.length,
    canFork: () => payloadSequenceField(payload) !== undefined,
    /** Send the main call through the same builder, observing its final payload. */
    main(mainStream: StreamFn = inner) {
      if (!mainContext) throw new Error('Prepared main request was already sent');
      const requestContext = mainContext;
      mainContext = undefined;
      const stream = mainStream(model, requestContext, {
        ...options,
        onPayload: async (value, requestModel) => {
          const prepared = await transform(value, requestModel);
          if (captureClosed) return prepared;
          captureCount += 1;
          try {
            const sequenceField = captureCount === 1 ? payloadSequenceField(prepared) : undefined;
            if (sequenceField) {
              const encodedItems = Reflect.get(prepared, sequenceField) as unknown[];
              const firstImage = encodedItems.findIndex(containsImage);
              payload = structuredClone({
                ...prepared,
                [sequenceField]: encodedItems.slice(0, firstImage < 0 ? undefined : firstImage),
              });
            } else payload = undefined;
          } catch { payload = undefined; }
          return prepared;
        },
      });
      void Promise.resolve(stream).then((response) => response.result()).finally(() => {
        // Keep-alive replays may retain this callback, but never its mutable capture.
        captureClosed = true;
      }).catch(() => undefined);
      return stream;
    },
    stream(
      prefixLength: number,
      instruction: string,
      signal?: AbortSignal,
      maxOutputTokens?: number,
      purpose: DerivedRequestPurpose = 'compaction',
    ) {
      const prefix = messages.slice(0, prefixLength);
      if (prefix.length !== prefixLength || prefixLength <= 0) {
        throw new RequestForkIneligibleError('Request fork requires a complete image-free prefix');
      }
      const pending = new Set<string>();
      for (const message of prefix) {
        if (message.role === 'assistant') for (const block of message.content) {
          if (block.type === 'toolCall') pending.add(block.id);
        }
        if (message.role === 'toolResult' && !pending.delete(message.toolCallId)) {
          throw new RequestForkIneligibleError('Request fork contains an orphan tool result');
        }
      }
      if (pending.size) throw new RequestForkIneligibleError('Request fork ends inside a tool round');
      const requestedMaxTokens = maxOutputTokens !== undefined
        ? Math.min(maxOutputTokens, inherited.maxTokens ?? (frozenModel.maxTokens > 0 ? frozenModel.maxTokens : maxOutputTokens))
        : inherited.maxTokens;
      const guardedMaxTokens = enforceThinkingBudgetMaxTokens(
        requestedMaxTokens,
        inherited.reasoning ?? 'off',
        inherited.thinkingBudgets,
      );
      const forkOptions = {
        ...inherited,
        ...(guardedMaxTokens !== undefined ? { maxTokens: guardedMaxTokens } : {}),
        // Cancellation belongs to this call, not the already-settled main call.
        signal,
        onPayload: async (value: unknown, requestModel: typeof model) => {
          const prepared = await transform(value, requestModel);
          preserveEncodedPrefix(payload, prepared);
          if (containsImage(prepared)) throw new RequestForkIneligibleError('Request fork payload contains an image');
          return prepared;
        },
      };
      stampRequestPurpose(forkOptions, purpose);
      return inner(frozenModel, normalizeContext({ messages: [
        ...structuredClone(prefix), { role: 'user', content: instruction, timestamp: 0 },
      ] }), forkOptions);
    },
  };
}

function containsImage(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (['image', 'image_url', 'input_image'].includes(String(Reflect.get(value, 'type')))) return true;
  return Object.values(value).some(containsImage);
}

type PayloadSequenceField = 'messages' | 'input';

function payloadSequenceField(payload: unknown): PayloadSequenceField | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  if (Array.isArray(Reflect.get(payload, 'messages'))) return 'messages';
  if (Array.isArray(Reflect.get(payload, 'input'))) return 'input';
  return undefined;
}

function hasRole(value: unknown, role: string): boolean {
  return !!value && typeof value === 'object' && Reflect.get(value, 'role') === role;
}

function isEffortOnlySystemMessage(value: unknown): boolean {
  if (!hasRole(value, 'system')) return false;
  const content = Reflect.get(value as object, 'content');
  if (Array.isArray(content) && content.length > 0) return false;
  if (typeof content === 'string' && content.length > 0) return false;
  const outputConfig = Reflect.get(value as object, 'output_config');
  return !!outputConfig && typeof outputConfig === 'object' && 'effort' in outputConfig;
}

function countTrailingSystemMessages(messages: readonly unknown[]): number {
  let count = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (!hasRole(messages[index], 'system')) break;
    count += 1;
  }
  return count;
}

/** Cache-control metadata may move when an adapter appends the directive.
 * Preserve the main prefix's original markers, after checking all other bytes.
 * For OpenAI Responses, enforce exact prefix equality over `input`.
 * For Anthropic, trailing mid-conversation `system` updates and
 * `output_config.effort` markers cannot precede a `user` turn (#11091), so
 * identical trailing `system` messages stay after the appended `user` turn.
 * Unsupported payload shapes fail closed rather than claiming cache identity.
 */
function preserveEncodedPrefix(main: unknown, fork: unknown): void {
  if (!main || typeof main !== 'object' || !fork || typeof fork !== 'object') {
    throw new RequestForkIneligibleError('Request fork has no captured provider payload');
  }
  const mainField = payloadSequenceField(main);
  const forkField = payloadSequenceField(fork);
  if (!mainField || mainField !== forkField) {
    throw new RequestForkIneligibleError('Request fork adapter has no message-prefix contract');
  }
  const mainItems = Reflect.get(main, mainField) as unknown[];
  const forkItems = Reflect.get(fork, forkField) as unknown[];
  const keys = new Set([...Object.keys(main), ...Object.keys(fork)]);
  keys.delete(mainField);
  // Output capacity is recomputed by the SAME adapter for the appended task.
  // Thinking/budget/effort must still match; those remain in the comparison.
  for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) keys.delete(key);
  for (const key of keys) {
    if (JSON.stringify(Reflect.get(main, key)) !== JSON.stringify(Reflect.get(fork, key))) {
      throw new RequestForkIneligibleError(`Request fork changed provider ${key}`);
    }
  }
  if (mainField === 'input') {
    const length = forkItems.length - 1;
    if (
      length < 0 ||
      length > mainItems.length ||
      !hasRole(forkItems[length], 'user') ||
      JSON.stringify(forkItems.slice(0, length)) !== JSON.stringify(mainItems.slice(0, length))
    ) {
      throw new RequestForkIneligibleError('Request fork changed the encoded input prefix');
    }
    for (let index = 0; index < length; index += 1) forkItems[index] = structuredClone(mainItems[index]);
    return;
  }
  const trailingSystemCount = countTrailingSystemMessages(forkItems);
  const insertIndex = forkItems.length - trailingSystemCount - 1;
  if (insertIndex < 0 || !hasRole(forkItems[insertIndex], 'user')) {
    throw new RequestForkIneligibleError('Request fork changed the encoded message prefix');
  }
  const mainPrefix = mainItems.slice(0, insertIndex);
  const forkPrefix = forkItems.slice(0, insertIndex);
  const forkTrailing = trailingSystemCount > 0 ? forkItems.slice(insertIndex + 1) : [];
  let mainTrailing: unknown[] = [];
  if (trailingSystemCount > 0) {
    const exactEndMatch =
      insertIndex + trailingSystemCount === mainItems.length &&
      mainItems.slice(insertIndex).every((item) => hasRole(item, 'system')) &&
      JSON.stringify(withoutCacheControl(forkTrailing)) ===
        JSON.stringify(withoutCacheControl(mainItems.slice(insertIndex)));
    if (exactEndMatch) {
      mainTrailing = mainItems.slice(insertIndex);
    } else if (
      trailingSystemCount === 1 &&
      insertIndex < mainItems.length &&
      isEffortOnlySystemMessage(forkTrailing[0]) &&
      isEffortOnlySystemMessage(mainItems.at(-1)) &&
      JSON.stringify(withoutCacheControl(forkTrailing[0])) ===
        JSON.stringify(withoutCacheControl(mainItems.at(-1)))
    ) {
      // Partial-prefix fork on a mid-conversation effort model: the trailing
      // effort marker belongs to the request itself, not the cut boundary.
      mainTrailing = [mainItems.at(-1)];
    } else {
      throw new RequestForkIneligibleError('Request fork changed the encoded message prefix');
    }
  } else if (insertIndex > mainItems.length) {
    throw new RequestForkIneligibleError('Request fork changed the encoded message prefix');
  }
  if (
    insertIndex > mainItems.length ||
    JSON.stringify(withoutCacheControl(forkPrefix)) !== JSON.stringify(withoutCacheControl(mainPrefix))
  ) {
    throw new RequestForkIneligibleError('Request fork changed the encoded message prefix');
  }
  for (let index = 0; index < insertIndex; index += 1) {
    forkItems[index] = structuredClone(mainItems[index]);
  }
  // Read the existing anchor; the summary directive needs no new checkpoint.
  // This also stays within Anthropic's four-breakpoint limit.
  forkItems[insertIndex] = withoutCacheControl(forkItems[insertIndex]);
  for (let offset = 0; offset < mainTrailing.length; offset += 1) {
    forkItems[insertIndex + 1 + offset] = structuredClone(mainTrailing[offset]);
  }
  // Guard Anthropic budget-thinking max_tokens so a capped summary output
  // limit never falls below thinking.budget_tokens + 1.
  const thinking = Reflect.get(fork, 'thinking');
  if (thinking && typeof thinking === 'object' && Reflect.get(thinking, 'type') === 'enabled') {
    const budget = Reflect.get(thinking, 'budget_tokens');
    const current = Reflect.get(fork, 'max_tokens');
    if (typeof budget === 'number' && Number.isFinite(budget) && budget > 0 &&
        typeof current === 'number' && current < Math.floor(budget) + 1) {
      Reflect.set(fork, 'max_tokens', Math.floor(budget) + 1);
    }
  }
}

function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, item]) => [key,
      // Anthropic wraps string content in a text block when adding a marker.
      key === 'content' && typeof item === 'string' ? [{ type: 'text', text: item }] : withoutCacheControl(item),
    ]),
  );
  return value;
}
