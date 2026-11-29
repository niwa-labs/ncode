import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Message, Model, Api } from '@earendil-works/pi-ai';
import type { IAgentConfig } from '@mavis/protocol';
import type { LocalResolvedModelConfig } from '../../../model-system/index.js';
import type { AdvisorBinding } from '../../../../application/session/advisor-selection.js';

export type { AdvisorBinding };

export const ADVISOR_TOOL_NAME = 'advisor';
export const ADVISOR_CALL_TIMEOUT_NAME = 'AdvisorCallTimeout';
export const ADVISOR_DEFAULT_TIMEOUT_MS = 300_000;

export type AdvisorOutcome =
  | 'advice'
  | 'truncated'
  | 'steered'
  | 'timed_out'
  | 'cancelled'
  | 'withheld'
  | 'context_overflow'
  | 'model_unavailable'
  | 'provider_error';

export interface AdvisorCallDetails extends Record<string, unknown> {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly durationMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly outcome: AdvisorOutcome;
  readonly omittedMessages?: number;
}

export interface AdvisorCapturedCall {
  readonly systemPrompt: string;
  readonly messages: readonly Message[];
  readonly canAskUser?: boolean;
  readonly binding: AdvisorBinding;
  readonly userInput?: string;
}

export interface AdvisorResolvedModel {
  readonly agentConfig: IAgentConfig;
  readonly llm: LocalResolvedModelConfig;
}

export interface AdvisorPreparedCallSnapshot {
  readonly sessionId: string;
  readonly turnId: string;
  readonly systemPrompt: string;
  readonly messages: readonly AgentMessage[];
  readonly model: Model<Api>;
  readonly tools: readonly { readonly name: string }[];
}

export function readAdvisorBindingFromAgentConfig(
  agentConfig: Readonly<Record<string, unknown>> | undefined,
): AdvisorBinding | undefined {
  const raw = agentConfig?.advisor;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const providerId = typeof record.providerId === 'string' ? record.providerId.trim() : '';
  const modelId = typeof record.modelId === 'string' ? record.modelId.trim() : '';
  if (!providerId || !modelId) return undefined;
  const effort = typeof record.effort === 'string' && record.effort.trim() ? record.effort.trim() : undefined;
  const contextWindow =
    typeof record.contextWindow === 'number' && Number.isSafeInteger(record.contextWindow) && record.contextWindow > 0
      ? record.contextWindow
      : undefined;
  return {
    providerId,
    modelId,
    ...(effort ? { effort } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}
