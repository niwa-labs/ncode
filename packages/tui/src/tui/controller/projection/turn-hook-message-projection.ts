import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import type { TranscriptCell } from '../../transcript/model.js';

/** Shared live/history projection. These product messages never become model turns. */
export function projectHookSystemMessage(input: {
  eventType: string;
  data: Readonly<Record<string, unknown>>;
  messageId?: string;
  turnId: string;
  timestamp: number;
}): TranscriptCell | undefined {
  const { data, messageId } = input;
  if (
    input.eventType !== 'runtime.warning' ||
    data.source !== 'plugin-hook' ||
    data.category !== 'system-message' ||
    typeof data.message !== 'string' ||
    !messageId?.trim()
  ) {
    return undefined;
  }
  const content = sanitizeTerminalText(data.message);
  if (!content.trim()) return undefined;
  const hookEvent =
    typeof data.hookEvent === 'string' ? sanitizeTerminalText(data.hookEvent).trim() : '';
  return {
    id: `hook-message:${messageId}`,
    kind: 'warning',
    status: 'succeeded',
    title: hookEvent ? `Hook · ${hookEvent}` : 'Hook',
    content,
    sourceMessageId: messageId,
    turnId: input.turnId,
    createdAtMs: input.timestamp,
    updatedAtMs: input.timestamp,
  };
}

export function projectModelReplacementMessage(input: {
  eventType: string;
  data: Readonly<Record<string, unknown>>;
  turnId: string;
  timestamp: number;
}): TranscriptCell | undefined {
  if (input.eventType !== 'model_replacement') return undefined;
  const requested = formatModelPair(input.data.requestedModel);
  const actual = formatModelPair(input.data.actualModel);
  if (!requested || !actual) return undefined;
  const tier = readNonEmptyString(input.data.tier);
  const reason = readNonEmptyString(input.data.reason);
  const suffix = [tier, reason].filter((part): part is string => part !== undefined).join(': ');
  const content = sanitizeTerminalText(
    `Requested model ${requested} was replaced with ${actual}${suffix ? ` (${suffix})` : ''}.`,
  );
  if (!content.trim()) return undefined;
  return {
    id: `model-replacement:${input.turnId}`,
    kind: 'warning',
    status: 'succeeded',
    title: 'Model',
    content,
    turnId: input.turnId,
    createdAtMs: input.timestamp,
    updatedAtMs: input.timestamp,
  };
}

function formatModelPair(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const providerId = readNonEmptyString(record.providerId);
  const modelId = readNonEmptyString(record.modelId);
  if (!providerId || !modelId) return undefined;
  return `${providerId}/${modelId}`;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
