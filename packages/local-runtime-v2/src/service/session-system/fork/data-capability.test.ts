import { describe, expect, it, vi } from 'vitest';

import { createSessionForkDataCapability } from './data-capability.js';

describe('createSessionForkDataCapability', () => {
  it('forwards toolCallMode when creating a forked Session', async () => {
    const createInternalSession = vi.fn(async (input) => ({
      sessionId: 'fork-1',
      ...input,
    }));
    const capability = createSessionForkDataCapability({
      sessions: { get: vi.fn(), list: vi.fn() } as never,
      records: {
        createInternalSession,
        mutateSession: vi.fn(),
        discardCreatedSession: vi.fn(),
        ensureSessionAgentDefinition: vi.fn(),
      } as never,
      messages: {} as never,
      assets: {} as never,
      historyMutation: {} as never,
    });

    await capability.sessions.create({
      sourceSessionId: 'src-1',
      agentName: 'mavis',
      workspaceDir: '/workspace',
      title: 'Forked session',
      toolCallMode: 'ptc',
    });

    expect(createInternalSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'mavis',
        workspaceDir: '/workspace',
        title: 'Forked session',
        toolCallMode: 'ptc',
      }),
    );
  });
});
