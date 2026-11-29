import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Model, Api } from '@earendil-works/pi-ai';
import { projectAgentMessagesForModel } from '@mavis/agent-core/pi-turn-runner';
import type {
  AdvisorBinding,
  AdvisorCapturedCall,
  AdvisorPreparedCallSnapshot,
} from './types.js';

const ASK_USER_TOOL_NAME = 'ask_user';

interface TurnCaptureState {
  userInput?: string;
  latest?: {
    readonly systemPrompt: string;
    readonly messages: readonly AgentMessage[];
    readonly model: Model<Api>;
    readonly canAskUser: boolean;
  };
  readonly calls: Map<string, AdvisorCapturedCall>;
}

function turnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\0${turnId}`;
}

export class AdvisorCaptureStore {
  private readonly turns = new Map<string, TurnCaptureState>();

  observeUserInput(sessionId: string, turnId: string, text: string): void {
    this.ensureTurn(sessionId, turnId).userInput = text;
  }

  observePrepared(snapshot: AdvisorPreparedCallSnapshot): void {
    this.ensureTurn(snapshot.sessionId, snapshot.turnId).latest = {
      systemPrompt: snapshot.systemPrompt,
      messages: snapshot.messages,
      model: snapshot.model,
      canAskUser: snapshot.tools.some((tool) => tool.name === ASK_USER_TOOL_NAME),
    };
  }

  captureCall(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly toolCallId: string;
    readonly assistantMessage: AssistantMessage;
    readonly binding: AdvisorBinding;
  }): void {
    const turn = this.turns.get(turnKey(input.sessionId, input.turnId));
    const latest = turn?.latest;
    if (!turn || !latest) return;
    const projected = projectAgentMessagesForModel(
      [...latest.messages, input.assistantMessage],
      latest.model,
    ).messages;
    turn.calls.set(input.toolCallId, {
      systemPrompt: latest.systemPrompt,
      messages: projected,
      canAskUser: latest.canAskUser,
      binding: input.binding,
      ...(turn.userInput === undefined ? {} : { userInput: turn.userInput }),
    });
  }

  read(sessionId: string, turnId: string, toolCallId: string): AdvisorCapturedCall | undefined {
    return this.turns.get(turnKey(sessionId, turnId))?.calls.get(toolCallId);
  }

  releaseCall(sessionId: string, turnId: string, toolCallId: string): void {
    this.turns.get(turnKey(sessionId, turnId))?.calls.delete(toolCallId);
  }

  releaseTurn(sessionId: string, turnId: string): void {
    this.turns.delete(turnKey(sessionId, turnId));
  }

  get size(): number {
    return this.turns.size;
  }

  private ensureTurn(sessionId: string, turnId: string): TurnCaptureState {
    const key = turnKey(sessionId, turnId);
    const existing = this.turns.get(key);
    if (existing) return existing;
    const created: TurnCaptureState = { calls: new Map() };
    this.turns.set(key, created);
    return created;
  }
}
