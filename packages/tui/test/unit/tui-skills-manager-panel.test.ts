import { describe, expect, it, vi } from 'vitest';

import type { TuiSkillList } from '../../src/runtime/port.js';
import { TuiFeatureFlow } from '../../src/tui/controller/product/feature-flow.js';
import { TuiSkillsManagerPanel } from '../../src/tui/features/inspection/skills-manager-panel.js';
import { stripAnsi } from '../../src/tui/rendering/text.js';
import { TranscriptStore } from '../../src/tui/transcript/store.js';

const UP = '\u001b[A';
const DOWN = '\u001b[B';
const PAGE_UP = '\u001b[5~';
const PAGE_DOWN = '\u001b[6~';
const SPACE = ' ';
const ENTER = '\r';
const CTRL_R = '\u0012';
const ESC = '\u001b';

function renderPanel(panel: TuiSkillsManagerPanel, width = 96): string {
  return stripAnsi(panel.render(width).join('\n'));
}

describe('TuiSkillsManagerPanel', () => {
  it('supports keyboard navigation, toggles standalone skills, guards in-flight calls, and reloads', async () => {
    let skillsState: TuiSkillList = {
      skills: [
        {
          name: 'docs',
          displayName: 'Docs',
          description: 'Read documentation',
          sourceKind: 'builtin',
          locationUri: 'file:///builtin/docs/SKILL.md',
          enabled: true,
        },
        {
          name: 'deploy',
          displayName: 'Deploy',
          description: 'Deploy project artifacts',
          sourceKind: 'user',
          locationUri: 'file:///ws/.minimax/skills/deploy/SKILL.md',
          enabled: false,
        },
        {
          name: 'office:compose',
          displayName: 'Office Compose',
          description: 'Plugin-provided writer',
          sourceKind: 'plugin',
          pluginManaged: true,
          enabled: true,
        },
      ],
      hasMore: false,
    };

    let finishToggle: (() => void) | undefined;
    const onSetEnabled = vi.fn(async (skill: { name: string }, enabled: boolean) => {
      await new Promise<void>((resolve) => {
        finishToggle = () => {
          skillsState = {
            ...skillsState,
            skills: (skillsState.skills ?? []).map((entry) =>
              entry.name === skill.name ? { ...entry, enabled } : entry,
            ),
          };
          resolve();
        };
      });
    });
    const onReload = vi.fn(async () => skillsState);
    const onCancel = vi.fn();
    const requestRender = vi.fn();

    const panel = new TuiSkillsManagerPanel({
      result: skillsState,
      filter: '',
      onSetEnabled,
      onReload,
      onCancel,
      requestRender,
      maxRows: () => 24,
    });

    const initial = renderPanel(panel);
    expect(initial).toContain('Skills');
    expect(initial).toContain('Built-in · 1');
    expect(initial).toContain('User · 1');
    expect(initial).toContain('Other · 1');
    expect(initial).toContain('● available · builtin');
    expect(initial).toContain('○ disabled · user');

    // Navigate with j/k and arrow keys to the second skill ("Deploy").
    panel.handleInput('j');
    panel.handleInput(SPACE);
    // Second press while toggle is still in flight must be ignored by the in-flight guard.
    panel.handleInput(ENTER);
    expect(onSetEnabled).toHaveBeenCalledTimes(1);
    expect(onSetEnabled).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'deploy' }),
      true,
    );

    finishToggle?.();
    await vi.waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(renderPanel(panel)).toContain('Deploy: enabled'));

    // Navigate down to plugin-managed skill and press Enter: blocked with /plugins warning.
    panel.handleInput(DOWN);
    panel.handleInput(ENTER);
    expect(onSetEnabled).toHaveBeenCalledTimes(1);
    const afterPluginAttempt = renderPanel(panel);
    expect(afterPluginAttempt).toContain('/plugins');

    // Navigate with k, PgUp, PgDn and reload via Ctrl+R.
    panel.handleInput('k');
    panel.handleInput(UP);
    panel.handleInput(PAGE_DOWN);
    panel.handleInput(PAGE_UP);
    panel.handleInput(CTRL_R);
    await vi.waitFor(() => expect(onReload).toHaveBeenCalledTimes(2));

    // Esc closes the panel.
    panel.handleInput(ESC);
    expect(onCancel).toHaveBeenCalledOnce();
  });
});

describe('TuiFeatureFlow /skills command scope sync', () => {
  it('clears stale skill commands across workspace switches and refreshes immediately after toggle', async () => {
    let activeSession: { sessionId: string; agentName: string; workspaceDir: string } | undefined = {
      sessionId: 'session-1',
      agentName: 'mavis',
      workspaceDir: '/repo-a',
    };
    let repoADisabled = false;
    const shown: unknown[] = [];
    const refreshAutocomplete = vi.fn();
    const listSkills = vi.fn(
      async (_agentName?: string, _keyword?: string, workspaceDir?: string): Promise<TuiSkillList> => {
        if (workspaceDir === '/repo-b') {
          return {
            skills: [{ name: 'repo-b-skill', sourceKind: 'user', enabled: true }],
            hasMore: false,
          };
        }
        return {
          skills: repoADisabled
            ? []
            : [{ name: 'repo-a-skill', sourceKind: 'user', enabled: true }],
          hasMore: false,
        };
      },
    );
    const listManageableSkills = vi.fn(
      async (): Promise<TuiSkillList> => ({
        skills: [
          {
            name: 'repo-a-skill',
            displayName: 'Repo A Skill',
            sourceKind: 'user',
            locationUri: 'file:///repo-a/.minimax/skills/repo-a-skill/SKILL.md',
            enabled: !repoADisabled,
          },
        ],
        hasMore: false,
      }),
    );
    const setSkillEnabled = vi.fn(async (_input: unknown, enabled: boolean) => {
      repoADisabled = !enabled;
      return { ok: true as const, name: 'repo-a-skill', enabled };
    });

    const flow = new TuiFeatureFlow({
      runtime: {
        listSkills,
        listManageableSkills,
        setSkillEnabled,
      } as never,
      controller: {
        snapshot: () => ({ session: activeSession }),
      } as never,
      transcript: new TranscriptStore(),
      surface: {
        show: (panel) => {
          shown.push(panel);
        },
        close: () => true,
      },
      surfaceHost: {
        getActiveSurface: () => ({ kind: 'chat' }),
        openFeature: vi.fn(),
      } as never,
      editor: { setText: vi.fn() } as never,
      defaultAgentName: 'mavis',
      workspaceDir: '/repo-a',
      version: '0.4.5',
      append: vi.fn(),
      setCompacting: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
      maxInspectionRows: () => 24,
      refreshCurrentSessionHistory: vi.fn(),
      onNewSession: vi.fn(),
      onOpenSession: vi.fn(async () => undefined),
      onArchivedCurrentSession: vi.fn(async () => undefined),
      refreshAutocomplete,
    });

    // Open /skills in /repo-a: populates repo-a-skill command.
    await flow.showSkills('');
    expect(flow.skillCommands().map((cmd) => cmd.name)).toEqual(['repo-a-skill']);

    // Toggle repo-a-skill off inside the panel -> immediately disappears from / commands.
    const panel = shown[0] as TuiSkillsManagerPanel;
    panel.handleInput(SPACE);
    await vi.waitFor(() => expect(setSkillEnabled).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(flow.skillCommands()).toEqual([]));

    // Re-enable it, then switch to /repo-b: stale commands clear and /repo-b skills load.
    repoADisabled = false;
    await flow.refreshSkillCommands();
    expect(flow.skillCommands().map((cmd) => cmd.name)).toEqual(['repo-a-skill']);

    activeSession = {
      sessionId: 'session-2',
      agentName: 'mavis',
      workspaceDir: '/repo-b',
    };
    flow.clearStaleSkillCommands();
    expect(flow.skillCommands()).toEqual([]);

    await flow.syncSkillCommandsScope();
    expect(flow.skillCommands().map((cmd) => cmd.name)).toEqual(['repo-b-skill']);
    expect(listSkills).toHaveBeenCalledWith('mavis', undefined, '/repo-b');
  });
});
