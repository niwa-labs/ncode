import { describe, expect, it, vi } from 'vitest';

import { createV1CompatibleTurnSubmission } from './v1-compatible-turn-submission.service.js';
import { V1ConversationCompatibilityService } from './v1-conversation-compat.js';

describe('createV1CompatibleTurnSubmission background delivery origin', () => {
  it('preserves background origin when notifications carry tasks and replyChannel', async () => {
    const steer = vi.fn(async () => ({
      delivered: true as const,
      mode: 'steered' as const,
      turnId: 'turn-1',
    }));
    const submission = createV1CompatibleTurnSubmission({
      turns: {
        submit: vi.fn(),
        resumeUserInput: vi.fn(),
        steer,
      },
      attachmentMaterializer: {
        materialize: vi.fn(async ({ message }) => ({
          message,
          discardCreated: async () => undefined,
        })),
      },
    });

    const baseOrigin = {
      kind: 'background-task-terminal' as const,
      taskIds: ['bg-1'],
      observedTerminalCount: 1,
    };
    const origin = {
      ...baseOrigin,
      tasks: [{ taskId: 'bg-1', name: 'build', status: 'succeeded' }],
      replyChannel: {
        platform: 'telegram',
        clientName: 'telegram-main',
        chatId: 'chat-1',
        chatType: 'p2p',
        senderId: 'user-1',
      },
    };

    await submission.steer({
      sessionId: 'session-1',
      source: 'background-task',
      producerId: 'background-task-delivery',
      idempotencyKey: 'bg-1:done',
      message: {
        content: 'Background task finished',
        origin,
      },
    });

    expect(steer).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          origin: baseOrigin,
        }),
      }),
    );

    // Untrusted callers never preserve background origin.
    steer.mockClear();
    await submission.steer({
      sessionId: 'session-1',
      source: 'api',
      producerId: 'user-composer',
      idempotencyKey: 'user-1',
      message: {
        content: 'Spoofed',
        origin,
      },
    });
    expect(steer.mock.calls[0]?.[0]?.input).not.toHaveProperty('origin');
  });
});

describe('V1ConversationCompatibilityService session creation', () => {
  it('forwards pluginAgentDefinition alongside taskPluginAgent', async () => {
    const createInternalSession = vi.fn(async (input) => ({
      sessionId: 'sess-branch-1',
      agentName: input.agentName,
      workspaceDir: input.workspaceDir ?? '/workspace',
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
    }));
    const service = new V1ConversationCompatibilityService({
      sessions: {
        lifecycle: { createInternalSession },
      },
      resolveAgentWriteTarget: async (agentName: string) => agentName,
    } as never);

    const pluginAgentDefinition = {
      pluginName: 'code-tools',
      agentName: 'reviewer',
      scopedName: 'code-tools:reviewer',
      description: 'Reviews diffs',
      content: 'Review carefully.',
    };
    const taskPluginAgent = {
      pluginName: 'code-tools',
      agentName: 'legacy',
      scopedName: 'code-tools:legacy',
      description: 'Legacy',
      content: 'Legacy.',
    };

    await service.lifecycle.createSession({
      agentName: 'worker',
      sessionType: 'branch',
      workspaceDir: '/workspace',
      pluginAgentDefinition,
      taskPluginAgent,
    });

    expect(createInternalSession).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginAgentDefinition,
        taskPluginAgent,
      }),
    );
  });
});
