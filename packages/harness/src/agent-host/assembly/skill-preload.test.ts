import { afterEach, describe, expect, it, vi } from 'vitest';
import { filterCanonicalNativeToolCeiling } from '@mavis/agent-tools';
import { parseAgentsConfig, resolveAgentCapabilities } from '@mavis/config';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { IAgentConfig } from '@mavis/protocol';

import { createSecretFreeTurnAssemblyContext } from '../assembly-context.js';
import { createLocalTurnToolCatalogInput } from './local-turn-tool-catalog-source.js';
import {
  planSkillPreload,
  renderPreloadedSkills,
  renderTurnSkillPreload,
} from './skill-preload.js';
import {
  extractLoadedSkillsFromHistory,
  reconcileSkillPreloadReceiptsAfterHistoryMutation,
  restoreSkillPreloadReceiptsFromHistory,
  SkillPreloadReceipts,
} from './skill-preload-receipts.js';
import { createLocalAgentCapabilitySelector } from './local-turn-tool-catalog.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fakeTool(name: string): RuntimeTool {
  return {
    def: { name, description: name, schema: {} as never },
    impl: { execute: vi.fn() },
  };
}

describe('agent.md preloadSkills, <preloaded-skill> rendering, and receipt lifecycle', () => {
  it('tolerates retired docx/pdf/pptx/xlsx skill IDs in legacy user config', () => {
    const parsed = parseAgentsConfig({
      default: {
        skills: ['code-review', 'docx', 'pdf', 'pptx', 'xlsx', 'plan-mode'],
      },
    });
    expect(parsed.default.skills).toEqual(['code-review']);
  });

  it('does not exclude skills via configSelection.skills', () => {
    const selector = createLocalAgentCapabilitySelector({ skills: ['code-review'] });
    expect(selector.allowsSkill('code-review')).toBe(true);
    expect(selector.allowsSkill('other-skill')).toBe(true);
  });

  it('never blocks the skill tool for built-in subagent roles', () => {
    const tools = [fakeTool('read'), fakeTool('skill'), fakeTool('write'), fakeTool('task')];
    for (const role of ['worker', 'explore', 'verifier'] as const) {
      const allowed = filterCanonicalNativeToolCeiling(tools, role, true).map((t) => t.def.name);
      expect(allowed).toContain('skill');
    }
  });

  it('renders verbatim <system-reminder> and <preloaded-skill> blocks, logs summary, and tracks receipts', async () => {
    const receipts = new SkillPreloadReceipts();
    const logInfo = vi.fn();
    const block = await renderPreloadedSkills({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      agentName: 'mavis',
      names: ['code-review', 'Code-Review', 'missing-skill', 'broken-skill'],
      trigger: 'first_turn',
      receipts,
      readSkill: async (name) => {
        if (name === 'code-review') {
          return { content: 'Always inspect diffs carefully.', location: '/skills/code-review/SKILL.md' };
        }
        if (name === 'broken-skill') throw new Error('disk failure');
        return undefined;
      },
      logger: { info: logInfo },
    });

    expect(block).toBe(
      [
        '<system-reminder>',
        'This conversation preloads these skills: code-review. Their full instructions follow. Apply them when relevant; do not load them again with the skill tool.',
        '</system-reminder>',
        '',
        '<preloaded-skill name="code-review">',
        '# Skill: code-review',
        'Location: /skills/code-review/SKILL.md',
        '',
        'Always inspect diffs carefully.',
        '</preloaded-skill>',
      ].join('\n'),
    );
    expect(receipts.hasLoaded('sess-1', 'code-review')).toBe(true);
    expect(receipts.hasPreloadFailed('sess-1', 'missing-skill')).toBe(true);
    expect(receipts.hasPreloadFailed('sess-1', 'broken-skill')).toBe(true);
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'agent_skill_preload',
        trigger: 'first_turn',
        session_id: 'sess-1',
        turn_id: 'turn-1',
        agent_name: 'mavis',
        requested: 3,
        loaded: ['code-review'],
        skipped: [
          { name: 'missing-skill', reason: 'not_found' },
          { name: 'broken-skill', reason: 'read_failed' },
        ],
      }),
      '[local-runtime-v2] agent skill preload',
    );

    // Uncommitted rollback clears pending receipt so the next turn retries!
    expect(receipts.settlePreloadReceipts('sess-1', 'turn-1', false)).toBe(1);
    expect(receipts.hasLoaded('sess-1', 'code-review')).toBe(false);
  });

  it('plans first_turn and receipt_missing preloads and preserves committed receipts', async () => {
    const receipts = new SkillPreloadReceipts();
    const tools = [fakeTool('read'), fakeTool('browser_navigate')];
    const profile = {
      capabilityCeiling: {
        personaEnabled: true,
        features: { mavis: true, delegation: true, webSearch: true },
      },
      trustedBuiltin: true,
      canonicalRole: 'mavis',
      surface: 'interactive' as const,
      configSelection: { skills: ['code-review'] },
    };

    expect(
      planSkillPreload({
        sessionId: 'sess-2',
        sessionFirstTurn: true,
        sendsUserMessage: false,
        agentProfile: profile,
        tools,
        receipts,
      }),
    ).toBeUndefined();

    const firstTurn = await renderTurnSkillPreload({
      sessionId: 'sess-2',
      turnId: 'turn-1',
      agentName: 'mavis',
      sessionFirstTurn: true,
      sendsUserMessage: true,
      agentProfile: profile,
      tools,
      receipts,
      readSkill: async (name) => ({ content: `Instructions for ${name}` }),
    });
    expect(firstTurn).toContain('code-review, control-in-app-browser');
    expect(receipts.settlePreloadReceipts('sess-2', 'turn-1', true)).toBe(0);
    expect(receipts.hasLoaded('sess-2', 'control-in-app-browser')).toBe(true);

    // Already loaded -> second turn does not re-preload
    expect(
      planSkillPreload({
        sessionId: 'sess-2',
        sessionFirstTurn: false,
        sendsUserMessage: true,
        agentProfile: profile,
        tools,
        receipts,
      }),
    ).toBeUndefined();

    // After compaction clears control-in-app-browser -> receipt_missing triggers!
    reconcileSkillPreloadReceiptsAfterHistoryMutation(receipts, {
      sessionId: 'sess-2',
      messages: [
        { role: 'user', content: '<preloaded-skill name="code-review">\n# Skill: code-review\n</preloaded-skill>' },
      ],
      reason: 'compaction',
    });
    expect(receipts.hasLoaded('sess-2', 'code-review')).toBe(true);
    expect(receipts.hasLoaded('sess-2', 'control-in-app-browser')).toBe(false);

    expect(
      planSkillPreload({
        sessionId: 'sess-2',
        sessionFirstTurn: false,
        sendsUserMessage: true,
        agentProfile: profile,
        tools,
        receipts,
      }),
    ).toEqual({
      names: ['control-in-app-browser'],
      trigger: 'receipt_missing',
    });
  });

  it('restores loaded skill receipts from canonical history toolResult and user messages', () => {
    const history = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '<preloaded-skill name="code-review">\n# Skill: code-review\n</preloaded-skill>',
          },
        ],
      },
      {
        role: 'toolResult',
        toolName: 'skill',
        content: [{ type: 'text', text: '# Skill: skill-creator\nLocation: /s\n\nBody' }],
      },
      {
        role: 'toolResult',
        toolName: 'read',
        content: [{ type: 'text', text: '# Skill: ignored-from-read-tool' }],
      },
    ];
    expect([...extractLoadedSkillsFromHistory(history)].sort()).toEqual([
      'code-review',
      'skill-creator',
    ]);

    const receipts = new SkillPreloadReceipts();
    expect(
      restoreSkillPreloadReceiptsFromHistory(receipts, { sessionId: 'sess-h', messages: history }),
    ).toBe(2);
    expect(
      restoreSkillPreloadReceiptsFromHistory(receipts, { sessionId: 'sess-h', messages: history }),
    ).toBe(0);
    expect(receipts.hasLoaded('sess-h', 'code-review')).toBe(true);
    expect(receipts.hasLoaded('sess-h', 'skill-creator')).toBe(true);
  });

  it('preserves isSessionFirstTurn through secret-free turn assembly context into tool catalog input', () => {
    const turnCtx = createSecretFreeTurnAssemblyContext({
      input: {
        lease: { sessionId: 'sess-1', turnId: 'turn-1' },
        request: { provenance: { source: 'user' } },
      } as never,
      session: {
        sessionId: 'sess-1',
        workspaceDir: '/tmp/ws',
      } as never,
      agent: { agentName: 'mavis' } as never,
      preparation: {
        agentConfig: {
          isSessionFirstTurn: true,
          resourceAgentName: 'mavis',
          cuModeActive: false,
          desktopPluginSkills: [],
        } as unknown as IAgentConfig,
        llm: {
          model: {
            provider: 'minimax',
            id: 'MiniMax-M2.5',
            contextWindow: 128_000,
            maxTokens: 8_192,
          },
        },
      } as never,
      history: [] as never,
      canonicalUserInput: { text: 'hello' } as never,
    });
    const catalogInput = createLocalTurnToolCatalogInput(turnCtx);
    expect(catalogInput.sessionFirstTurn).toBe(true);
    expect(catalogInput.sendsUserMessage).toBe(true);
  });

  it('lists plugin Apps only for a Turn that may use the MiniMax account', () => {
    const app = fakeTool('app_tool');
    const mcp = fakeTool('mcp_tool');
    const view = {
      plugins: [{ name: 'mail', appProviders: ['provider'] }],
      runtimeTools: [app, mcp],
      runtimeToolBindings: [
        { kind: 'app', tool: app },
        { kind: 'mcp', tool: mcp },
      ],
    };
    const listed = (minimaxServices?: { account: boolean; matrix: boolean }) =>
      createLocalTurnToolCatalogInput(
        {
          sessionId: 's', turnId: 't', agentName: 'mavis', workspaceDir: '/tmp', history: [],
          agentConfig: {
            builtinCapabilities: {
              ...resolveAgentCapabilities(),
              ...(minimaxServices ? { minimaxServices } : {}),
            },
          },
          model: { provider: 'minimax', id: 'MiniMax-M3', contextWindow: 128_000 },
        } as never,
        view as never,
      ).desktopCapabilities;
    expect(listed()).toBe(view);
    expect(listed({ account: false, matrix: true })).toEqual({
      plugins: [{ name: 'mail', appProviders: [] }],
      runtimeTools: [mcp],
      runtimeToolBindings: [{ kind: 'mcp', tool: mcp }],
    });
  });
});
