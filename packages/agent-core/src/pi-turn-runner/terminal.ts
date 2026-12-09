import { ProtocolErrorCode } from '@mavis/protocol';
import {
  classifyLLMErrorToCode,
  isLLMProviderRefusalStopReason,
  isLLMProviderSafetyStopReason,
  toLLMProtocolClassification,
  type LLMMetricErrorKind,
  type NormalizedLLMError,
} from '@mavis/shared/llm-error-classifier';
import type { TurnTerminationReason } from '../event-bridge/types.js';
import type { RuntimeProtocolError } from '../protocol/runtime-event.js';

export const NON_PLATFORM_TURN_FAILURE_KINDS = [
  'reply_loop',
  'content_filter',
  'content_review',
  'empty_response',
  'length',
] as const;

export type NonPlatformTurnFailureKind = (typeof NON_PLATFORM_TURN_FAILURE_KINDS)[number];

const NON_PLATFORM_LLM_METRIC_KINDS: ReadonlySet<string> = new Set([
  'reply_loop',
  'content_filter',
  'empty_response',
  'length',
]);

export function toNonPlatformTurnFailureKind(
  metricKind: LLMMetricErrorKind | undefined,
): NonPlatformTurnFailureKind | undefined {
  return metricKind !== undefined && NON_PLATFORM_LLM_METRIC_KINDS.has(metricKind)
    ? (metricKind as NonPlatformTurnFailureKind)
    : undefined;
}

function failureKindDetails(failureKind: NonPlatformTurnFailureKind): string {
  return JSON.stringify({ failure_kind: failureKind });
}

export function contentReviewFailureReason(message: string): TurnTerminationReason {
  return {
    kind: 'failed',
    message,
    error: {
      code: ProtocolErrorCode.INTERNAL_ERROR,
      message,
      details: failureKindDetails('content_review'),
    },
  };
}

/**
 * Exported alias for unit testing — the LLM-error classify branch is
 * significant enough to merit a focused regression test.
 */
export function _computeFailureTerminationReasonForTest(
  runError: string | undefined,
): TurnTerminationReason {
  return failureReason(runError);
}

export function failureReason(
  runError: string | undefined,
  normalized?: NormalizedLLMError,
  failureKind?: NonPlatformTurnFailureKind,
): TurnTerminationReason {
  const message = runError ?? 'pi-turn-runner: unknown failure';
  // A provider refusal/safety stop (structural `rawStopReason` on the
  // normalized observation) is a policy outcome: the provider explanation
  // text must never be mined for transport/quota status codes.
  const providerSafetyStop =
    normalized !== undefined &&
    (normalized.facts.signals.has('refusal') ||
      isLLMProviderRefusalStopReason(normalized.facts.rawStopReason) ||
      isLLMProviderSafetyStopReason(normalized.facts.rawStopReason));
  const projected = providerSafetyStop
    ? null
    : normalized
      ? toLLMProtocolClassification(normalized)
      : null;
  const classified = projected
    ? { status_code: projected.code, message: projected.message ?? message }
    : providerSafetyStop
      ? null
      : classifyLLMErrorToCode(message);
  if (classified !== null) {
    const protocolError: RuntimeProtocolError = {
      code: classified.status_code,
      message: classified.message,
      ...(failureKind ? { details: failureKindDetails(failureKind) } : {}),
    };
    return { kind: 'failed', message: classified.message, error: protocolError };
  }
  if (failureKind) {
    return {
      kind: 'failed',
      message,
      error: {
        code: ProtocolErrorCode.INTERNAL_ERROR,
        message,
        details: failureKindDetails(failureKind),
      },
    };
  }
  return { kind: 'failed', message };
}
