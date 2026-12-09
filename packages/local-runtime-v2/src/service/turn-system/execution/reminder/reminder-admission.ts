import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';
import { resolveCompactionTokenBudget } from '@mavis/context-manager';

import {
  createAutomaticFootprintMeasurer,
  projectAutomaticRequestMessages,
  type ContextUsageAnchorState,
  type MainRequestProjection,
} from '@mavis/harness/compaction';

export function fitsReminderInFinalRequest(
  input: PiBeforeLlmCallHookInput,
  marker: AgentMessage,
  usageAnchor: ContextUsageAnchorState,
  mainRequestMessages?: MainRequestProjection['project'],
): boolean {
  const projectedMessages = projectAutomaticRequestMessages(
    {
      sessionId: input.sessionId,
      messages: [...input.messages, marker],
      model: input.model,
      ...(input.maxSerializedInputBytes === undefined
        ? {}
        : { maxSerializedInputBytes: input.maxSerializedInputBytes }),
    },
    mainRequestMessages,
  );
  const footprint = createAutomaticFootprintMeasurer(input, usageAnchor).measure(projectedMessages);
  const { providerInputLimit } = resolveCompactionTokenBudget({
    contextWindow: input.model.contextWindow,
    configuredMaxOutputTokens: input.maxTokens ?? input.model.maxTokens,
  });
  return (
    footprint.inputTokens <= providerInputLimit &&
    (input.maxSerializedInputBytes === undefined ||
      footprint.serializedBytes <= input.maxSerializedInputBytes)
  );
}
