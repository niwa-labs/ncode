import { describe, expect, it } from 'vitest';

import {
  AgentFrameworkType,
  AgentRole,
  Role,
  SessionType,
  SystemReminderService,
  agentContextProvider,
  buildAgentContextBlock,
  buildDynamicAgentContextBlock,
  buildStaticAgentContextBlock,
  createDefaultRegistry,
  mediaOutputReminderProvider,
  type AgentEnv,
  type DataCollector,
  type Logger,
  type MessageRequest,
  type SessionInfo,
  type SystemReminderInput,
} from '../src/index.js';

function makeEnv(overrides: Partial<AgentEnv> = {}): AgentEnv {
  return {
    workspaceDir: '/workspace/demo',
    isDefaultWorkspace: false,
    agentConfigDir: '/data/agents/mavis',
    agentName: 'mavis',
    displayName: 'Mavis',
    agentRole: 'orchestrator',
    sessionId: 'sess-static-1',
    sessionType: 1,
    platform: 'darwin',
    systemLocale: 'en',
    date: '2026-12-09',
    ...overrides,
  };
}

function makeSession(sessionId: string): SessionInfo {
  return {
    sessionId,
    agentName: 'mavis',
    agentRole: AgentRole.Orchestrator,
    sessionType: SessionType.Root,
    frameworkType: AgentFrameworkType.PiAgent,
    workspaceDir: '/workspace/demo',
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeMessage(): MessageRequest {
  return {
    content: 'hello',
    fromRole: Role.User,
  };
}

const noopLogger: Logger = {
  warn: () => {},
  info: () => {},
  error: () => {},
};

describe('system-reminder splitStatic prompt-cache split', () => {
  it('keeps static turn-1 context byte-identical across volatile date and browserBridge changes', async () => {
    const createService = (env: AgentEnv) => {
      const collector: DataCollector = {
        async collect(_session, _msg, turnCount): Promise<SystemReminderInput> {
          return {
            env,
            turnCount,
            memoryTopics: [
              { name: 'build', description: 'Build notes', path: '/data/memory/build.md' },
            ],
            pendingSessionReminders: ['<handoff>dynamic-note</handoff>'],
          };
        },
        onSessionRemoved: () => {},
      };
      return new SystemReminderService(
        collector,
        createDefaultRegistry((ts) => String(ts)),
        '/data',
        noopLogger,
        () => ({ traceId: 'trace-1' }),
        { disableModelPrefixes: [] },
      );
    };

    const first = await createService(
      makeEnv({ date: '2026-12-09', browserBridge: { profile: 'default', claimedTabs: 2 } }),
    ).buildReminder(makeSession('sess-a'), makeMessage(), { splitStatic: true });

    const second = await createService(
      makeEnv({ date: '2026-12-10', browserBridge: undefined }),
    ).buildReminder(makeSession('sess-a'), makeMessage(), { splitStatic: true });

    expect(first.staticText).toBeDefined();
    expect(first.staticText).toBe(second.staticText);
    expect(first.staticText).toContain('<agent-context>');
    expect(first.staticText).toContain('workspaceDir: /workspace/demo');
    expect(first.staticText).toContain('<media-output-reminder>');
    // Topic lists belong to one Session, so they stay out of the cross-session bytes.
    expect(first.staticText).not.toContain('<available_memory_topics>');
    expect(first.staticText).not.toContain('date:');
    expect(first.staticText).not.toContain('browserBridge:');
    expect(first.staticText).not.toContain('<handoff>dynamic-note</handoff>');

    expect(first.text).toContain('date: 2026-12-09');
    expect(first.text).toContain('browserBridge: connected');
    expect(first.text).toContain('<handoff>dynamic-note</handoff>');
    expect(first.text).not.toContain('workspaceDir:');
    expect(first.text).not.toContain('<media-output-reminder>');
    expect(first.text).toContain('<available_memory_topics>');

    expect(second.text).toContain('date: 2026-12-10');
    expect(second.text).not.toContain('browserBridge:');
  });

  it('preserves default combined output when splitStatic is omitted and preserves media cadence on turn 2', async () => {
    const env = makeEnv({ date: '2026-12-09' });
    const collector: DataCollector = {
      async collect(_session, _msg, turnCount): Promise<SystemReminderInput> {
        return { env, turnCount };
      },
      onSessionRemoved: () => {},
    };
    const service = new SystemReminderService(
      collector,
      createDefaultRegistry((ts) => String(ts)),
      '/data',
      noopLogger,
      () => ({ traceId: 'trace-2' }),
      { disableModelPrefixes: [] },
    );

    const legacy = await service.buildReminder(makeSession('sess-legacy'), makeMessage());
    expect(legacy.staticText).toBeUndefined();
    expect(legacy.text).toContain(buildAgentContextBlock(env));
    expect(legacy.text).toContain('<media-output-reminder>');

    const splitTurn1 = await service.buildReminder(makeSession('sess-split'), makeMessage(), {
      splitStatic: true,
    });
    expect(splitTurn1.staticText).toContain(buildStaticAgentContextBlock(env));
    expect(splitTurn1.staticText).toContain('<media-output-reminder>');
    expect(splitTurn1.text).toContain(buildDynamicAgentContextBlock(env));
    expect(splitTurn1.text).not.toContain('<media-output-reminder>');

    // The static part is stable, so every turn returns the same bytes and the
    // request-window hook sends them once; the dynamic part never repeats them.
    const splitTurn2 = await service.buildReminder(makeSession('sess-split'), makeMessage(), {
      splitStatic: true,
    });
    expect(splitTurn2.staticText).toBe(splitTurn1.staticText);
    expect(splitTurn2.text).not.toContain('<media-output-reminder>');
  });

  it('supports splitStatic directly on agentContextProvider and mediaOutputReminderProvider', () => {
    const env = makeEnv({ date: '2026-12-09', sessionId: 'sess-direct' });
    const dynamicBlock = agentContextProvider({ env, turnCount: 1, splitStatic: true });
    expect(dynamicBlock).toBe(buildDynamicAgentContextBlock(env));
    expect(mediaOutputReminderProvider({ env, turnCount: 1, splitStatic: true })).toBeUndefined();
    // Cadence was initialized on turn 1, so turn 2 remains silent.
    expect(mediaOutputReminderProvider({ env, turnCount: 2 })).toBeUndefined();
  });
});
