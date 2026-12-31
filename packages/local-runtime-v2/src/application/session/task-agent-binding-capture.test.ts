import { describe, expect, it, vi } from 'vitest';

import type { ConversationTaskModelSelection } from '@mavis/conversation-contract';
import type {
  AgentExecutionProfile,
  LocalAgentService,
} from '../../service/agent/index.js';
import type { LocalConversationRuntimeConfig } from '../../service/model-system/index.js';
import {
  decodeSessionAgentDefinition,
  serializeSessionAgentDefinition,
  type FrozenAgentExecutionDefinition,
  type SessionRecord,
} from '../../service/session-system/index.js';
import { createTaskAgentBindingCaptureCoordinator, type TaskAgentBindingCaptureCoordinator } from './task-agent-binding-capture.js';
import { bindTaskAgentBindingCapture } from './task-agent-ready-inventory.js';

const FLASH = 'minimax/MiniMax-M3.1-Flash';

// Managed MiniMax catalog: forced-on Flash (the incident model) plus one
// switchable M3 so a "different model" override is expressible.
const config: LocalConversationRuntimeConfig = {
  dataDir: '/data',
  defaultModel: FLASH,
  provider: {
    minimax: {
      models: {
        'MiniMax-M3.1-Flash': {
          limit: { context: 512_000, output: 128_000 },
          contextWindowOptions: [512_000, 1_000_000],
          thinking_config: { mode: 'forced_on' },
          thinking: {
            effortOptions: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
            defaultEffort: 'default',
          },
          variants: {
            thinking: { thinking: { type: 'adaptive' } },
            'none-thinking': { thinking: { type: 'disabled' } },
          },
        },
        'MiniMax-M3': {
          limit: { context: 512_000, output: 128_000 },
          thinking_config: { mode: 'switchable', default_value: 'false' },
          thinking: { effortOptions: ['on', 'off'], defaultEffort: 'off' },
        },
      },
    },
  },
};

// The incident parent: same model, thinking variant, max effort, 1M context.
const parentModel = {
  providerId: 'minimax',
  modelId: 'MiniMax-M3.1-Flash',
  variant: 'thinking',
  thinking: { effort: 'max' },
  contextWindow: 1_000_000,
  parameterSnapshot: { context: 'selection', effort: 'selection' },
} satisfies FrozenAgentExecutionDefinition['model'];

const parentSession: SessionRecord = {
  sessionId: 'parent-1',
  agentName: 'mavis',
  workspaceDir: '/workspace',
  runtime: 'pi-agent',
  sessionType: 'root',
  sessionKind: 'conversation',
  archived: false,
  status: 'idle',
  createdAtMs: 1,
  updatedAtMs: 1,
};

const taskSession: SessionRecord = {
  ...parentSession,
  sessionId: 'task-1',
  sessionType: 'branch',
  sessionKind: 'task',
  parentSessionId: 'parent-1',
};

function capture(
  taskModelSelection?: ConversationTaskModelSelection,
  profileSelection?: AgentExecutionProfile['configSelection'],
) {
  const profile: AgentExecutionProfile = {
    requestRef: 'worker',
    resourceReadRef: 'worker',
    exactOwnerName: 'worker',
    canonicalViewName: 'worker',
    resolvedAgentName: 'worker',
    agentRole: 'worker',
    creationSource: 'builtin',
    surface: 'task-child',
    memoryReadAgentNames: [],
    agentSystemPrompt: 'prompt',
    corePrompt: 'prompt',
    surfacePrompt: '',
    capabilityCeiling: {
      personaEnabled: false,
      features: { mavis: false, delegation: false, webSearch: false },
    },
    ...(profileSelection ? { configSelection: profileSelection } : {}),
    provenance: { source: 'builtin', assetAgentName: 'worker', locale: 'en-US' },
  };
  const coordinator = createTaskAgentBindingCaptureCoordinator({
    agentService: { renderProfile: async () => profile } as unknown as LocalAgentService,
    config: () => config,
    inventory: {
      capture: async () => ({
        sources: {
          nativeTools: [],
          mcpEntries: [],
          threadGoalTools: [],
          cuRuntimeAvailable: false,
        },
        skills: [],
      }),
    },
  });
  return coordinator.capture({
    agentName: 'worker',
    session: taskSession,
    parent: parentSession,
    parentModel,
    ...(taskModelSelection ? { taskModelSelection } : {}),
  });
}

describe('task agent binding capture model group', () => {
  it('captures plugin delegates without looking up a nonexistent persisted agent', async () => {
    let coordinator!: TaskAgentBindingCaptureCoordinator;
    const lookupOwner = vi.fn(() => {
      throw new Error('Agent not found: fixture:probe');
    });
    const resolveSources = vi.fn(async () => ({
      nativeTools: [],
      mcpEntries: [],
      threadGoalTools: [],
      cuRuntimeAvailable: false,
    }));
    const listRuntimeSkills = vi.fn(async () => ({ skills: [] }));
    const release = vi.fn();
    bindTaskAgentBindingCapture(
      {
        agentService: {
          renderProfile: lookupOwner,
          renderFrozenProfile: vi.fn(
            async (
              request: { exactOwnerName: string; requestRef: string; surface: 'task-child' },
              frozen: { systemPrompt: string; capabilities: Record<string, unknown> },
            ) => ({
              requestRef: request.requestRef,
              resourceReadRef: request.requestRef,
              exactOwnerName: request.exactOwnerName,
              canonicalViewName: 'worker',
              resolvedAgentName: 'worker',
              agentRole: 'worker',
              creationSource: 'custom',
              surface: request.surface,
              memoryReadAgentNames: [],
              excludeAgentResources: true,
              skipAgentResolution: true,
              agentSystemPrompt: frozen.systemPrompt,
              corePrompt: frozen.systemPrompt,
              surfacePrompt: '',
              capabilityCeiling: {
                personaEnabled: false,
                features: { mavis: false, delegation: false, webSearch: false },
              },
              configSelection: {
                ...frozen.capabilities,
                ...(Array.isArray(frozen.capabilities.preloadSkills)
                  ? { skills: frozen.capabilities.preloadSkills as string[] }
                  : {}),
              },
              provenance: { source: 'custom', assetAgentName: 'worker', locale: 'en-US' },
            }),
          ),
        },
        product: {
          capabilities: { resolve: lookupOwner },
          toolSources: { resolve: resolveSources },
          turnRuntimeFacts: { snapshot: () => ({ cuModeActive: false }) },
          preparation: {
            configBuilder: {
              config: () => config,
              skills: { listRuntimeSkills },
            },
          },
        },
        turnCapabilities: { acquire: async () => ({
          release,
          capabilities: {
            revision: 'fixture', plugins: [], runtimeTools: [], runtimeToolBindings: [],
            skills: ['probe-skill', 'blocked-skill'].map((name) => ({
              pluginName: 'fixture', name, description: name,
              content: 'skill body', sourceKind: 'desktop-plugin',
            })),
          },
        }) },
        sessionSystem: {
          sessions: {
            records: {
              bindTaskAgentBindingCapture: (value: TaskAgentBindingCaptureCoordinator) => {
                coordinator = value;
              },
            },
          },
        },
        options: { runtimeOwnerKind: 'tui' },
      } as never,
      {
        plugin: { ready: async () => undefined },
        mcp: { ready: async () => undefined },
      } as never,
      {},
    );
    const captured = await coordinator.capture({
      agentName: 'worker',
      session: taskSession,
      parent: parentSession,
      parentModel,
      pluginAgent: {
        pluginName: 'fixture',
        scopedName: 'fixture:probe',
        sourceFormat: 'minimax',
        agentName: 'probe',
        description: 'Probe',
        systemPrompt: 'PLUGIN_PROMPT',
        pluginRoot: '/plugin',
        packageDigest: 'digest',
        origin: 'local',
        skills: ['fixture:probe-skill'],
      },
    });
    expect(lookupOwner).not.toHaveBeenCalled();
    expect(resolveSources).toHaveBeenCalledWith(
      expect.objectContaining({
        excludeAgentResources: true,
        skipAgentResolution: true,
        builtinCapabilities: expect.objectContaining({
          features: { mavis: false, delegation: false, webSearch: false },
        }),
      }),
    );
    expect(listRuntimeSkills).toHaveBeenCalledWith(
      expect.objectContaining({
        excludeAgentResources: true,
        skipAgentResolution: true,
      }),
    );
    expect(captured.agentDefinition.definition).toMatchObject({
      exactOwnerName: 'fixture:probe',
      pluginSource: {
        kind: 'plugin',
        pluginName: 'fixture',
        format: 'minimax',
        agentName: 'probe',
        scopedName: 'fixture:probe',
        packageDigest: 'digest',
        origin: 'local',
      },
      systemPrompt: 'PLUGIN_PROMPT',
      capabilities: {
        skills: ['fixture:probe-skill', 'fixture:blocked-skill'],
        extensionSkills: ['fixture:probe-skill', 'fixture:blocked-skill'],
        preloadSkills: ['fixture:probe-skill'],
      },
    });
    const serialized = serializeSessionAgentDefinition(captured.agentDefinition);
    const decoded = decodeSessionAgentDefinition({
      sessionId: taskSession.sessionId,
      definitionJson: serialized.definitionJson,
    });
    expect(decoded.definition.definitionVersion).toBe(2);
    if (decoded.definition.definitionVersion === 2) {
      expect(decoded.definition.pluginSource).toEqual({
        kind: 'plugin',
        pluginName: 'fixture',
        format: 'minimax',
        agentName: 'probe',
        scopedName: 'fixture:probe',
        packageDigest: 'digest',
        origin: 'local',
      });
    }
    expect(release).toHaveBeenCalledOnce();
  });

  it('keeps the parent group for an explicit same-model override without effort', async () => {
    const captured = await capture({ model: FLASH });
    expect(captured.effectiveModel).toBe(FLASH);
    expect(captured.effectiveModelVariant).toBe('thinking');
    expect(captured.effectiveModelThinking).toEqual({ effort: 'max' });
    expect(captured.effectiveModelContextWindow).toBe(1_000_000);
    expect(captured.agentDefinition.definition.model).toMatchObject({
      variant: 'thinking',
      thinking: { effort: 'max' },
      contextWindow: 1_000_000,
      parameterSnapshot: { context: 'selection', effort: 'selection' },
    });
  });

  // End-to-end counterpart of the task tool `model: "minimax/MiniMax-M3.1-Flash#thinking"`
  // call: local-task-input.test.ts proves the tool boundary splits the key into
  // this exact selection, which must capture without a catalog error and freeze
  // the variant with the parent's effort.
  it('captures the task tool #thinking override without a catalog error', async () => {
    const captured = await capture({ model: FLASH, variant: 'thinking' });
    expect(captured.effectiveModel).toBe(FLASH);
    expect(captured.effectiveModelVariant).toBe('thinking');
    expect(captured.effectiveModelThinking).toEqual({ effort: 'max' });
    expect(captured.effectiveModelContextWindow).toBe(1_000_000);
    expect(captured.agentDefinition.definition.model).toMatchObject({
      variant: 'thinking',
      thinking: { effort: 'max' },
    });
  });

  it('lets an explicit effort on the same model win over the inherited one', async () => {
    const captured = await capture({ model: FLASH, effort: 'high' });
    expect(captured.effectiveModelThinking).toEqual({ effort: 'high' });
    expect(captured.effectiveModelContextWindow).toBe(1_000_000);
  });

  it('resets effort and context when the override names a different model', async () => {
    const captured = await capture({ model: 'minimax/MiniMax-M3', effort: 'off' });
    expect(captured.effectiveModel).toBe('minimax/MiniMax-M3');
    expect(captured.effectiveModelVariant).toBe('');
    // Explicit off effort on switchable M3 resets the parent's max/1M group cleanly.
    expect(captured.effectiveModelThinking).toBeUndefined();
    expect(captured.effectiveModelContextWindow).toBe(512_000);
  });

  it('inherits the parent group without any override', async () => {
    const captured = await capture();
    expect(captured.effectiveModel).toBe(FLASH);
    expect(captured.effectiveModelVariant).toBe('thinking');
    expect(captured.effectiveModelThinking).toEqual({ effort: 'max' });
    expect(captured.effectiveModelContextWindow).toBe(1_000_000);
  });

  it('keeps a target Agent model selection reset of the parent group', async () => {
    const captured = await capture(undefined, { model: 'minimax/MiniMax-M3' });
    expect(captured.effectiveModel).toBe('minimax/MiniMax-M3');
    expect(captured.effectiveModelThinking).toBeUndefined();
    expect(captured.effectiveModelContextWindow).toBe(512_000);
  });

  // A Task child never widens beyond its parent Session's ACP tool policy:
  // the frozen `tools` upper bound drops the policy-gated built-ins and every
  // tool of a server the Session's client did not supply.
  it('bounds the frozen tools upper limit by the parent session tool policy', async () => {
    const runtimeTool = (name: string) => ({
      def: { name, description: 'Synthetic test tool', schema: { type: 'object' } },
      impl: {
        execute: async () => ({
          tool_name: name,
          text: 'ok',
          content: [{ type: 'text' as const, text: 'ok' }],
        }),
      },
    });
    const profile: AgentExecutionProfile = {
      requestRef: 'worker',
      resourceReadRef: 'worker',
      exactOwnerName: 'worker',
      canonicalViewName: 'worker',
      resolvedAgentName: 'worker',
      agentRole: 'worker',
      creationSource: 'builtin',
      surface: 'task-child',
      memoryReadAgentNames: [],
      agentSystemPrompt: 'prompt',
      corePrompt: 'prompt',
      surfacePrompt: '',
      capabilityCeiling: {
        personaEnabled: false,
        features: { mavis: false, delegation: false, webSearch: false },
      },
      provenance: { source: 'builtin', assetAgentName: 'worker', locale: 'en-US' },
    };
    const coordinator = createTaskAgentBindingCaptureCoordinator({
      agentService: { renderProfile: async () => profile } as unknown as LocalAgentService,
      config: () => config,
      inventory: {
        capture: async () => ({
          sources: {
            nativeTools: [runtimeTool('read'), runtimeTool('bash'), runtimeTool('todowrite')],
            mcpEntries: [
              {
                tool: runtimeTool('mcp__harness__submit_answer'),
                source: 'configured' as const,
                serverName: 'harness',
              },
              {
                tool: runtimeTool('mcp__project__read_file'),
                source: 'configured' as const,
                serverName: 'project',
              },
              { tool: runtimeTool('images_understand'), source: 'builtin-matrix' as const },
            ],
            threadGoalTools: [runtimeTool('update_goal')],
            cuRuntimeAvailable: false,
          },
          skills: [],
        }),
      },
      sessionToolPolicy: {
        get: (sessionId: string) =>
          sessionId === 'parent-1'
            ? { allow: new Set(['read']), servers: new Set(['harness']) }
            : undefined,
      },
    });

    const captured = await coordinator.capture({
      agentName: 'worker',
      session: taskSession,
      parent: parentSession,
      parentModel,
    });
    expect(captured.agentDefinition.definition.capabilities.tools).toEqual([
      'read',
      'mcp__harness__submit_answer',
    ]);
  });
});
