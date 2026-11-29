import { randomUUID } from 'node:crypto';

import { Type } from 'typebox';
import { validateToolArguments, type Tool, type ToolCall } from '@earendil-works/pi-ai';

import {
  completeTitleModelResponse,
  type TitleModelStream,
  type TitleResolvedModel,
} from './title-model-completion.js';
import {
  normalizeSessionTitleCandidate,
  type SessionTitleModel,
  type SessionTitleModelInput,
  type SessionTitleReviewDecision,
} from './session-title-service.js';
import type { SessionRecord } from '../repo/contract.js';

const SUBMIT_SESSION_TITLE = 'submit_session_title';
const SESSION_TITLE_TOOL: Tool = {
  name: SUBMIT_SESSION_TITLE,
  description: 'Submit the concise title for this Session.',
  parameters: Type.Object({ title: Type.String() }, { additionalProperties: false }),
};

const REVIEW_SESSION_TITLE = 'review_session_title';
export const REVIEW_SESSION_TITLE_TOOL: Tool = {
  name: REVIEW_SESSION_TITLE,
  description:
    'Keep the title, or replace it for a clear improvement or when the conversation has no name yet.',
  parameters: Type.Object(
    {
      action: Type.Union([Type.Literal('keep'), Type.Literal('replace')]),
      title: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
};

export interface SessionTitleModelAdapterOptions<TAgentConfig, TModel> {
  readonly buildAgentConfig: (session: SessionRecord) => Promise<TAgentConfig>;
  readonly resolveModel: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly agentConfig: TAgentConfig;
  }) => Promise<TitleResolvedModel<TModel>>;
  readonly stream: TitleModelStream<TModel>;
  readonly nowMs?: () => number;
  readonly makeTurnId?: () => string;
}

/** Transport-neutral model adapter for normal first-turn title generation and post-reply review. */
export class SessionTitleModelAdapter<TAgentConfig, TModel> implements SessionTitleModel {
  private readonly makeTurnId: () => string;

  constructor(private readonly options: SessionTitleModelAdapterOptions<TAgentConfig, TModel>) {
    this.makeTurnId = options.makeTurnId ?? (() => `turn_title_${randomUUID()}`);
  }

  async summarize(input: SessionTitleModelInput): Promise<string | null> {
    const response = await completeTitleModelResponse(
      {
        buildAgentConfig: this.options.buildAgentConfig,
        resolveModel: this.options.resolveModel,
        stream: this.options.stream,
        nowMs: this.options.nowMs ?? Date.now,
      },
      {
        ...input,
        turnId: this.makeTurnId(),
        tools: [SESSION_TITLE_TOOL],
      },
    );
    const call = extractSingleToolCall(response.content, SUBMIT_SESSION_TITLE);
    if (!call) return null;
    try {
      const validated = validateToolArguments(SESSION_TITLE_TOOL, call) as { title: string };
      return normalizeSessionTitleCandidate(validated.title);
    } catch {
      return null;
    }
  }

  async review(input: SessionTitleModelInput): Promise<SessionTitleReviewDecision | null> {
    const response = await completeTitleModelResponse(
      {
        buildAgentConfig: this.options.buildAgentConfig,
        resolveModel: this.options.resolveModel,
        stream: this.options.stream,
        nowMs: this.options.nowMs ?? Date.now,
      },
      {
        ...input,
        turnId: this.makeTurnId(),
        tools: [REVIEW_SESSION_TITLE_TOOL],
      },
    );
    const call = extractSingleToolCall(response.content, REVIEW_SESSION_TITLE);
    if (!call) return null;
    try {
      const validated = validateToolArguments(REVIEW_SESSION_TITLE_TOOL, call) as {
        action: 'keep' | 'replace';
        title?: string;
      };
      if (validated.action !== 'replace') {
        return { action: 'keep' };
      }
      if (typeof validated.title !== 'string') return null;
      const normalized = normalizeSessionTitleCandidate(validated.title);
      return normalized ? { action: 'replace', title: normalized } : null;
    } catch {
      return null;
    }
  }
}

function extractSingleToolCall(
  content: ReadonlyArray<{
    readonly type: string;
    readonly text?: string;
    readonly id?: string;
    readonly name?: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
  }>,
  toolName: string,
): ToolCall | null {
  if (content.some((part) => part.type === 'text' && part.text?.trim())) return null;
  const toolParts = content.filter((part) => part.type === 'toolCall');
  const call = toolParts[0];
  if (toolParts.length !== 1 || !call || !isToolCall(call) || call.name !== toolName) {
    return null;
  }
  return call;
}

function isToolCall(input: {
  readonly type: string;
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
}): input is ToolCall {
  return (
    input.type === 'toolCall' &&
    typeof input.id === 'string' &&
    typeof input.name === 'string' &&
    input.arguments !== undefined
  );
}
