import { describe, expect, it, vi } from 'vitest';

import { evaluateAdaptiveCompressionTrigger } from '@mavis/context-compaction';
import {
  projectTuiContextSnapshot,
  reconcileContextSnapshots,
  stripContextStructurer,
} from '../src/runtime/projections/context-snapshot.js';
import { isTuiThinkerEnabled } from '../src/tui/product-features.js';
import { createTuiCommandCatalog } from '../src/tui/commands/catalog.js';
import { normalizeTuiMessage } from '../src/runtime/stream-events.js';
import { ContextVisualization } from '../src/tui/transcript/context-visualization.js';
import {
  createTuiContextInspection,
  formatTuiStagesInspection,
} from '../src/tui/features/inspection/product-inspection.js';
import {
  parseTuiContextPageTab,
  TuiContextPagePanel,
} from '../src/tui/features/inspection/context-page-panel.js';
import { formatTuiExitUsageSummary } from '../src/tui/exit-summary.js';
import { formatTuiExitMessage } from '../src/tui/launcher.js';
import { TuiActiveRunFlow } from '../src/tui/controller/run/active-run-flow.js';
import {
  applyTuiRenderTheme,
  getTuiThemeSnapshot,
  tuiChalk,
} from '../src/tui/theme/runtime.js';
import {
  MINIMAX_CODE_DARK_THEME,
  MINIMAX_CODE_LIGHT_THEME,
} from '../src/tui/theme/palettes.js';
import { TuiTodoProjection } from '../src/tui/controller/projection/turn-todo-projection.js';
import { TuiTodoPanel } from '../src/tui/shell/todo-panel.js';
import { hydrateTuiHistory } from '../src/tui/controller/projection/turn-history-projection.js';
import { TranscriptStore } from '../src/tui/transcript/store.js';
import { TranscriptView } from '../src/tui/transcript/view.js';
import { TuiToolProjection } from '../src/tui/controller/projection/turn-tool-projection.js';
import { TuiUserProjection } from '../src/tui/controller/projection/turn-user-projection.js';
import type { TuiTodoItem } from '../src/tui/todo/model.js';
import { TuiAcpUpdateProjector, projectTuiAcpHistoryMessage } from '../src/acp/updates.js';
import { TuiStatusLine } from '../src/tui/shell/chrome.js';
import { visibleWidth } from '../src/tui/rendering/text.js';

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

describe('context-structurer TUI surface', () => {
  const sampleRewrite = {
    mode: 'living' as const,
    topology: 'nested_graph' as const,
    structurerSessionId: 'sess-structurer-9988',
    flushCount: 2,
    rolloverCount: 1,
    tokensBefore: 58_000,
    tokensAfter: 16_000,
    structuredTokens: 5_000,
    rawKeptTokens: 3_000,
    rawTailTokens: 8_000,
    structurerUsedTokens: 42_000,
    structurerSystemTokens: 2_000,
    structurerToolsTokens: 4_000,
    structurerContextWindowTokens: 200_000,
    outOfScope: ['Inspect GitLab pipelines', 'Run full test suite'],
    stageGuidance: 'Stage 1 done — move to Stage 2 patch.',
    createdAtMs: 1_700_000_000_000,
    subtasks: [
      { id: 'E1', title: 'Patch auth retry', status: 'in_progress' as const, isStage: true, progressPct: 45 },
      { id: 'S1', title: 'Read client.ts', status: 'done' as const, parentId: 'E1', done: true },
      { id: 'S2', title: 'Fix 401 guard', status: 'blocked' as const, parentId: 'E1', done: false },
      { id: 'S3', title: 'Run pytest', status: 'todo' as const, parentId: 'E1', done: false },
    ],
  };

  it('projects structured/raw gradient breakdown, embedded 2nd-session context grid, and stage progress bars into /context', () => {
    const rawJson = JSON.stringify({
      msg_id: 'context-rewrite-2',
      role: 'assistant',
      kind: 'compaction',
      metadata: { contextRewrite: sampleRewrite },
      context_usage: {
        contextWindowTokens: 200_000,
        usedTokens: 16_000,
        totalCountSource: 'LOCAL_ESTIMATE',
        components: [{ kind: 'MESSAGES', tokens: 16_000 }],
      },
    });

    const snapshot = projectTuiContextSnapshot({
      active: false,
      model: { providerId: 'minimax', modelId: 'MiniMax-M3.1-Flash', contextLimit: 200_000 },
      messages: [{ kind: 'compaction', timestamp: 1_700_000_000_000, rawJson }],
    });

    expect(snapshot.structurer).toBeDefined();
    expect(snapshot.structurer?.sessionId).toBe('sess-structurer-9988');
    expect(snapshot.structurer?.mode).toBe('living');
    expect(snapshot.structurer?.topology).toBe('nested_graph');
    expect(snapshot.structurer?.flushCount).toBe(2);
    expect(snapshot.structurer?.structuredTokens).toBe(5_000);
    expect(snapshot.structurer?.rawKeptTokens).toBe(3_000);
    expect(snapshot.structurer?.rawTailTokens).toBe(8_000);
    expect(snapshot.structurer?.subtasks).toHaveLength(4);

    const inspection = createTuiContextInspection(snapshot);
    expect(inspection?.visualization?.kind).toBe('context');
    if (inspection?.visualization?.kind !== 'context') return;

    const rendered = new ContextVisualization(inspection.visualization)
      .render(100)
      .map(stripAnsi)
      .join('\n');

    expect(rendered).toContain('Structured:');
    expect(rendered).toContain('Raw pinned:');
    expect(rendered).toContain('Raw tail:');
    expect(rendered).toContain('Message mix');
    expect(rendered).toContain('Companion session (2nd context)');
    expect(rendered).toContain('living/nested_graph');
    expect(rendered).toContain('2 flushes · 1 rollover');
    expect(rendered).toContain('System prompt: 2k');
    expect(rendered).toContain('Tools: 4k');
    expect(rendered).toContain('Messages: 36k');
    expect(rendered).toContain('Self-rollover reserve (15%)');
    expect(rendered).toContain('Scope guard:');
    expect(rendered).toContain('Stage 1 done — move to Stage 2 patch.');
    expect(rendered).not.toContain('Stages & steps');
  });

  it('hydrates stage progress bars & boolean child steps into TuiTodoPanel and ignores raw TodoWrite overwrites', () => {
    const captured: TuiTodoItem[][] = [];
    const todoProjection = new TuiTodoProjection((items) => captured.push([...items]));
    const transcript = new TranscriptStore();
    const toolProjection = new TuiToolProjection(transcript);
    const userProjection = new TuiUserProjection(transcript);

    const normalized = normalizeTuiMessage({
      msg_id: 'context-rewrite-2',
      role: 'assistant',
      kind: 'compaction',
      content: 'Context rewritten (living/nested_graph): 58k → 16k tok · 4 subtasks',
      timestamp: 1_700_000_000_000,
      rawJson: JSON.stringify({ metadata: { contextRewrite: sampleRewrite } }),
    });

    hydrateTuiHistory({
      messages: [normalized],
      transcript,
      toolProjection,
      todoProjection,
      userProjection,
      now: () => 1_700_000_000_000,
    });

    // Worker raw TodoWrite should NOT overwrite companion stages once active
    expect(
      todoProjection.apply('turn-1', {
        todos: [{ content: 'Worker overwritten item', status: 'in_progress' }],
      }),
    ).toBe(false);

    expect(captured).toHaveLength(1);
    const items = captured[0]!;
    expect(items).toEqual([
      { content: 'Patch auth retry', status: 'in_progress', isStage: true, progressPct: 45 },
      { content: 'Read client.ts', status: 'completed', depth: 1, done: true },
      { content: 'Fix 401 guard', status: 'blocked', depth: 1, done: false },
      { content: 'Run pytest', status: 'pending', depth: 1, done: false },
    ]);

    const panel = new TuiTodoPanel();
    panel.setItems(items);
    panel.toggleExpanded();
    const lines = panel.render(90).map(stripAnsi).join('\n');
    expect(lines).toContain('● Patch auth retry [████░░░░] 45%');
    expect(lines).toContain('    ✓ Read client.ts');
    expect(lines).toContain('    ! Fix 401 guard');
    expect(lines).toContain('    ○ Run pytest');

    // Hydrated contextRewrite must also render as a distinct Thinker card in TranscriptView without throwing.
    const transcriptRendered = new TranscriptView(() => transcript.snapshot())
      .render(100)
      .map(stripAnsi)
      .join('\n');
    expect(transcriptRendered).toContain('◈ Thinker');
    expect(transcriptRendered).toContain('Patch auth retry 45%');
    expect(transcriptRendered).toContain('→ Stage 1 done — move to Stage 2 patch.');
  });

  it('exports companion stages with 5%-step progress bars to native ACP plan updates (live + history replay)', () => {
    const projector = new TuiAcpUpdateProjector();
    const liveUpdates = projector.project({
      type: 'generic',
      eventType: 'context_rewrite',
      data: { contextRewrite: sampleRewrite },
    });

    expect(liveUpdates).toHaveLength(1);
    const livePlan = liveUpdates[0]!;
    expect(livePlan.sessionUpdate).toBe('plan');
    if (livePlan.sessionUpdate === 'plan') {
      expect(livePlan.entries).toHaveLength(4);
      expect(livePlan.entries[0]?.content).toBe('[████░░░░ 45%] Patch auth retry');
      expect(livePlan.entries[0]?.status).toBe('in_progress');
      expect(livePlan.entries[0]?._meta).toMatchObject({ id: 'E1', isStage: true, progressPct: 45 });
      expect(livePlan.entries[1]?.content).toBe('  ✓ Read client.ts');
      expect(livePlan.entries[1]?.status).toBe('completed');
      expect(livePlan._meta).toMatchObject({
        source: 'context_structurer',
        stageGuidance: 'Stage 1 done — move to Stage 2 patch.',
      });
    }

    // Raw todo_updated must not overwrite the structurer ACP plan
    expect(
      projector.project({
        type: 'generic',
        eventType: 'todo_updated',
        data: { todos: [{ content: 'Stale raw todo', status: 'pending' }] },
      }),
    ).toEqual([]);

    // History replay of a hidden system state message also restores the ACP plan!
    const replayProjector = new TuiAcpUpdateProjector();
    const normalizedSystem = normalizeTuiMessage({
      msg_id: 'context-structurer-latest',
      role: 'system',
      content: 'Stages updated',
      timestamp: 1_700_000_000_000,
      rawJson: JSON.stringify({ metadata: { contextRewrite: sampleRewrite } }),
    });
    const replayUpdates = projectTuiAcpHistoryMessage(normalizedSystem, replayProjector);
    expect(replayUpdates).toHaveLength(1);
    expect(replayUpdates[0]?.sessionUpdate).toBe('plan');
  });

  it('renders dual-rail status bar with segmented Worker + Thinker contexts on the left and pace-marked 5h/Weekly usage on the right', () => {
    const now = Date.now();
    const lines = new TuiStatusLine({
      version: '0.1.4',
      workspace: '/Users/dev/ncode',
      homeDir: '/Users/dev',
      runtimeStatus: 'ready',
      model: 'minimax/MiniMax-M3.1-Flash',
      effort: 'medium',
      permissionMode: 'auto',
      contextUsage: {
        usedTokens: 42_500,
        contextWindowTokens: 200_000,
        components: [
          { kind: 'SYSTEM_PROMPT', tokens: 12_500 },
          { kind: 'MESSAGES', tokens: 30_000 },
        ],
      },
      contextStructurer: {
        sessionId: 'sess-structurer-9988',
        mode: 'living',
        topology: 'nested_graph',
        flushCount: 2,
        rolloverCount: 1,
        usedTokens: 28_400,
        contextWindowTokens: 200_000,
        modelId: 'MiniMax-M3.1-Flash',
        effort: 'high',
        structuredTokens: 8_000,
        rawKeptTokens: 4_000,
        rawTailTokens: 18_000,
        subtasks: [],
      },
      tokenPlanQuotaState: 'available',
      tokenPlanQuota: {
        fiveHour: {
          remainingPercent: 97.6,
          resetAtMs: now + 4 * 60 * 60 * 1000,
          unlimited: false,
        },
        weekly: {
          remainingPercent: 65.8,
          resetAtMs: now + (4 * 24 + 21) * 60 * 60 * 1000,
          unlimited: false,
        },
      },
    }).render(140);

    const plainLines = lines.map(stripAnsi);
    const joined = plainLines.join('\n');
    expect(plainLines.every((l) => visibleWidth(l) <= 140)).toBe(true);

    const rowWorker = plainLines.find((l) => l.includes('Worker') && l.includes('5h'));
    const rowThinker = plainLines.find((l) => l.includes('Thinker') && l.includes('Wk'));
    const rowHeader = plainLines.find((l) => l.includes('M3.1-Flash'));
    expect(rowHeader).toBeDefined();
    // Deduplicate: Row 0 omits redundant Context/Quota items when telemetry bars are shown below.
    expect(rowHeader).not.toContain('Context');
    expect(rowHeader).not.toContain('left');
    expect(rowWorker).toBeDefined();
    expect(rowThinker).toBeDefined();
    // Contexts on the left, usage bars on the right, AND exact vertical column alignment!
    expect(rowWorker!.indexOf('Worker')).toBe(0);
    expect(rowThinker!.indexOf('Thinker')).toBe(0);
    expect(rowWorker!.indexOf('5h')).toBe(rowThinker!.indexOf('Wk'));
    expect(rowWorker!.indexOf('Worker')).toBeLessThan(rowWorker!.indexOf('5h'));
    expect(rowThinker!.indexOf('Thinker')).toBeLessThan(rowThinker!.indexOf('Wk'));
    // Clear human-readable units (graph / raw) and model + effort right after (%).
    expect(rowWorker).toContain('42.5k/200k (21%) · M3.1-Flash (medium) · 8k graph · 22k raw');
    expect(rowThinker).toContain('28.4k/200k (14%) · M3.1-Flash (high)');
    expect(rowWorker).not.toContain('8ks');
    expect(rowThinker).not.toContain('2f');
    // Pace markers (`┃`) present on 5h & Weekly only (NOT on Thinker context bar).
    const thinkerLeft = rowThinker!.slice(0, rowThinker!.indexOf('Wk'));
    const weeklyRight = rowThinker!.slice(rowThinker!.indexOf('Wk'));
    expect(thinkerLeft).not.toContain('┃');
    expect(weeklyRight).toContain('┃');
    expect(rowWorker).toContain('┃');
    expect(rowWorker).toContain('97.6% rem');
    expect(rowThinker).toContain('65.8% rem');
    expect(joined).toContain('42.5k/200k');
    expect(joined).toContain('28.4k/200k');
  });

  it('aligns multi-stage progress bars vertically in TuiTodoPanel, splits stage/step counts, and renders full /stages page', () => {
    const items: TuiTodoItem[] = [
      { content: 'Изучение скиллов и инструкций проекта', status: 'in_progress', isStage: true, progressPct: 40 },
      { content: 'Прочитать AGENTS.md', status: 'completed', depth: 1, done: true },
      { content: 'Сбор контекста проекта из master', status: 'in_progress', isStage: true, progressPct: 15 },
      { content: 'Проверить git status', status: 'pending', depth: 1, done: false },
      { content: 'Подготовить план', status: 'pending', depth: 1, done: false },
    ];
    const panel = new TuiTodoPanel();
    const compact = panel.render(100).map(stripAnsi);
    expect(compact).toEqual([]);
    panel.setItems(items);

    const compactLines = panel.render(100).map(stripAnsi);
    const stage1 = compactLines.find((l) => l.includes('Изучение скиллов'));
    const stage2 = compactLines.find((l) => l.includes('Сбор контекста'));
    const footer = compactLines.at(-1) ?? '';
    expect(stage1).toBeDefined();
    expect(stage2).toBeDefined();
    expect(stage1!.indexOf('[')).toBe(stage2!.indexOf('['));
    expect(footer).toContain('Stages 0/2 · Steps 1/3 done');
    expect(footer).toContain('/stages');

    const stagesPage = stripAnsi(
      formatTuiStagesInspection({
        todos: items,
        width: 100,
      }),
    );
    const pageLines = stagesPage.split('\n');
    const pStage1 = pageLines.find((l) => l.includes('Изучение скиллов'));
    const pStage2 = pageLines.find((l) => l.includes('Сбор контекста'));
    expect(stagesPage).toContain('Overall progress');
    expect(stagesPage).toContain('Stages 0/2 · Steps 1/3 done');
    expect(pStage1!.indexOf('[')).toBe(pStage2!.indexOf('['));
    expect(stagesPage).toContain('Подготовить план');
  });

  it('caps Worker status-bar raw tokens to usedTokens - structuredTokens so raw never exceeds Worker total', () => {
    const lines = new TuiStatusLine({
      version: '0.1.4',
      workspace: '/Users/dev/ncode',
      homeDir: '/Users/dev',
      runtimeStatus: 'ready',
      model: 'minimax/MiniMax-M3.1-Flash',
      effort: 'medium',
      permissionMode: 'auto',
      contextUsage: {
        usedTokens: 79_700,
        contextWindowTokens: 1_000_000,
        components: [
          { kind: 'SYSTEM_PROMPT', tokens: 12_000 },
          { kind: 'MESSAGES', tokens: 67_700 },
        ],
      },
      contextStructurer: {
        sessionId: 'sess-cap-raw',
        mode: 'living',
        topology: 'nested_graph',
        flushCount: 3,
        rolloverCount: 0,
        usedTokens: 15_000,
        contextWindowTokens: 200_000,
        structuredTokens: 7_000,
        rawKeptTokens: 0,
        rawTailTokens: 535_000,
        subtasks: [],
      },
    }).render(140);

    const rowWorker = lines.map(stripAnsi).find((l) => l.includes('Worker'));
    expect(rowWorker).toBeDefined();
    expect(rowWorker).toContain('79.7k/1M (8%)');
    expect(rowWorker).toContain('7k graph · 72.7k raw');
    expect(rowWorker).not.toContain('535k raw');
  });

  it('reconciles stale persisted getContextSnapshot() with live status-bar contextSnapshot so /context matches status bar', () => {
    const liveStatusSnapshot = {
      status: 'stale' as const,
      model: { provider: 'minimax', id: 'MiniMax-M3.1-Flash', contextWindow: 1_000_000 },
      contextUsage: {
        contextWindowTokens: 1_000_000,
        usedTokens: 49_700,
        totalCountSource: 'LOCAL_ESTIMATE' as const,
        components: [{ kind: 'MESSAGES' as const, tokens: 49_700 }],
      },
      structurer: {
        sessionId: 'mvs_struct_live',
        mode: 'living' as const,
        topology: 'nested_graph' as const,
        flushCount: 3,
        rolloverCount: 1,
        usedTokens: 38_500,
        contextWindowTokens: 200_000,
        structuredTokens: 2_300,
        rawKeptTokens: 0,
        rawTailTokens: 47_400,
        lastRewrittenAtMs: 2_000,
        subtasks: [],
      },
    };

    const staleFetchedSnapshot = {
      status: 'stale' as const,
      model: { provider: 'minimax', id: 'MiniMax-M3.1-Flash', contextWindow: 1_000_000 },
      contextUsage: {
        contextWindowTokens: 1_000_000,
        usedTokens: 5_900,
        totalCountSource: 'LOCAL_ESTIMATE' as const,
        components: [{ kind: 'MESSAGES' as const, tokens: 5_900 }],
      },
      structurer: {
        sessionId: 'mvs_struct_live',
        mode: 'living' as const,
        topology: 'nested_graph' as const,
        flushCount: 2,
        rolloverCount: 0,
        usedTokens: 70_200,
        contextWindowTokens: 200_000,
        structuredTokens: 2_000,
        rawKeptTokens: 0,
        rawTailTokens: 3_900,
        lastRewrittenAtMs: 1_000,
        subtasks: [],
      },
    };

    const reconciled = reconcileContextSnapshots(liveStatusSnapshot, staleFetchedSnapshot);
    expect(reconciled.contextUsage?.usedTokens).toBe(49_700);
    expect(reconciled.structurer?.usedTokens).toBe(38_500);

    const inspection = createTuiContextInspection(reconciled);
    expect(inspection?.visualization).toBeDefined();
    const renderedContext = new ContextVisualization(inspection!.visualization!)
      .render(100)
      .map(stripAnsi)
      .join('\n');
    const renderedBar = new TuiStatusLine({
      version: '0.1.4',
      workspace: '/Users/dev/ncode',
      homeDir: '/Users/dev',
      runtimeStatus: 'ready',
      model: 'minimax/MiniMax-M3.1-Flash',
      contextUsage: reconciled.contextUsage,
      contextStructurer: reconciled.structurer,
    })
      .render(140)
      .map(stripAnsi)
      .join('\n');

    expect(renderedContext).toContain('49.7k/1m');
    expect(renderedBar).toContain('49.7k/1M');
    expect(renderedContext).toContain('38.5k/200k');
    expect(renderedBar).toContain('38.5k/200k');
  });

  it('hides the stage widget and omits empty thinker cards when subtasks becomes empty []', () => {
    const captured: TuiTodoItem[][] = [];
    const todoProjection = new TuiTodoProjection((items) => captured.push([...items]));
    const transcript = new TranscriptStore();
    const toolProjection = new TuiToolProjection(transcript);
    const userProjection = new TuiUserProjection(transcript);

    const populated = normalizeTuiMessage({
      msg_id: 'thinker-plan-1',
      role: 'system',
      content: 'Stage plan ready: 1 stage',
      timestamp: 1_700_000_000_000,
      rawJson: JSON.stringify({ metadata: { contextRewrite: sampleRewrite } }),
    });
    const cleared = normalizeTuiMessage({
      msg_id: 'thinker-plan-2',
      role: 'system',
      content: 'No stage plan needed',
      timestamp: 1_700_000_001_000,
      rawJson: JSON.stringify({
        metadata: {
          contextRewrite: {
            ...sampleRewrite,
            subtasks: [],
            stageGuidance: undefined,
            outOfScope: [],
            tokensBefore: 16_000,
            tokensAfter: 16_000,
            createdAtMs: 1_700_000_001_000,
          },
        },
      }),
    });

    hydrateTuiHistory({
      messages: [populated, cleared],
      transcript,
      toolProjection,
      todoProjection,
      userProjection,
      now: () => 1_700_000_001_000,
    });

    // Latest todo emission cleared the stage widget completely!
    expect(captured.at(-1)).toEqual([]);
    const panel = new TuiTodoPanel();
    panel.setItems(captured.at(-1)!);
    expect(panel.render(100)).toEqual([]);

    // Only the populated thinker card is rendered; empty stage_plan produces no empty card.
    const thinkerCells = transcript.snapshot().filter((c) => c.kind === 'thinker');
    expect(thinkerCells).toHaveLength(1);
    expect(thinkerCells[0]?.content).toContain('Patch auth retry 45%');
  });

  it('leaves zero Thinker/Worker traces in status bar, /context, slash commands, and history replay when Thinker is off', async () => {
    expect(isTuiThinkerEnabled({ env: {} })).toBe(false);
    expect(isTuiThinkerEnabled({ contextMode: 'raw', stages: 'off', env: {} })).toBe(false);
    expect(isTuiThinkerEnabled({ contextMode: 'graph', env: {} })).toBe(true);
    expect(isTuiThinkerEnabled({ stages: 'track', env: {} })).toBe(true);
    expect(isTuiThinkerEnabled({ env: { NCODE_CONTEXT_STRUCTURER: '1' } })).toBe(true);
    expect(
      isTuiThinkerEnabled({
        contextMode: 'raw',
        stages: 'off',
        env: { NCODE_CONTEXT_STRUCTURER: '1' },
      }),
    ).toBe(false);

    // 1. Default status line renders segmented Context bar + pace-marked 5h/Wk quota bars
    //    without any Worker/Thinker labels when Thinker mode is off.
    const statusLines = new TuiStatusLine({
      version: '0.4.0',
      workspace: '/Users/dev/ncode',
      homeDir: '/Users/dev',
      runtimeStatus: 'ready',
      model: 'minimax/MiniMax-M4',
      effort: 'max',
      permissionMode: 'bypassPermissions',
      contextUsage: { usedTokens: 29_900, contextWindowTokens: 1_000_000 },
      tokenPlanQuotaState: 'available',
      tokenPlanQuota: {
        fetchedAtMs: Date.now(),
        fiveHour: { remainingPercent: 88, resetAtMs: Date.now() + 3 * 3600_000 },
        weekly: { remainingPercent: 64, resetAtMs: Date.now() + 4 * 86_400_000 },
      },
    })
      .render(140)
      .map(stripAnsi)
      .join('\n');
    expect(statusLines).not.toContain('Worker');
    expect(statusLines).not.toContain('Thinker');
    expect(statusLines).toContain('Context ');
    expect(statusLines).toContain('29.9k/1M (3%)');
    expect(statusLines).toContain('5h ');
    expect(statusLines).toContain('Wk ');
    expect(statusLines).toContain('┃');

    // 2. /thinker and /stages stay hidden when thinkerAvailable is off, and appear when enabled.
    const baseCtx = {
      hasSession: true,
      hasParentSession: false,
      managedTokenPresent: false,
      queueEnabled: true,
      hasLiveRun: false,
      queuedCount: 0,
      canRetry: false,
    };
    const offCatalog = createTuiCommandCatalog([], {}, () => baseCtx);
    expect(offCatalog.discoverableCommands.map((c) => c.name)).not.toContain('thinker');
    expect(offCatalog.discoverableCommands.map((c) => c.name)).not.toContain('stages');
    expect(offCatalog.slashCommands.map((c) => c.name)).not.toContain('thinker');
    expect(offCatalog.slashCommands.map((c) => c.name)).not.toContain('stages');
    expect(offCatalog.searchableCommands.map((c) => c.name)).not.toContain('thinker');
    expect(offCatalog.searchableCommands.map((c) => c.name)).not.toContain('stages');
    await expect(offCatalog.dispatch('/thinker')).resolves.toMatchObject({ status: 'unavailable' });
    await expect(offCatalog.dispatch('/stages')).resolves.toMatchObject({ status: 'unavailable' });

    const onCatalog = createTuiCommandCatalog([], {}, () => ({ ...baseCtx, thinkerAvailable: true }));
    expect(onCatalog.discoverableCommands.map((c) => c.name)).toContain('thinker');
    expect(onCatalog.discoverableCommands.map((c) => c.name)).toContain('stages');

    // 3. /context strips historical structurer metadata when Thinker is off so upstream grid renders cleanly.
    const rawJson = JSON.stringify({
      msg_id: 'context-rewrite-old',
      role: 'assistant',
      kind: 'compaction',
      metadata: { contextRewrite: sampleRewrite },
      context_usage: {
        contextWindowTokens: 1_000_000,
        usedTokens: 120_000,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [
          { kind: 'SYSTEM_PROMPT', tokens: 3_000 },
          { kind: 'MEMORY', tokens: 0 },
          { kind: 'TOOLS', tokens: 18_000 },
          { kind: 'SKILLS', tokens: 4_000 },
          { kind: 'MESSAGES', tokens: 93_000 },
          { kind: 'OTHER', tokens: 2_000 },
        ],
      },
    });
    const projected = projectTuiContextSnapshot({
      active: false,
      model: { providerId: 'minimax', modelId: 'MiniMax-M4', contextLimit: 1_000_000 },
      messages: [{ kind: 'compaction', timestamp: 1_700_000_000_000, rawJson }],
    });
    const stripped = stripContextStructurer(projected);
    expect(stripped.structurer).toBeUndefined();
    const inspection = createTuiContextInspection(stripped);
    expect(inspection?.visualization?.kind).toBe('context');
    const renderedContext = new ContextVisualization(inspection!.visualization!)
      .render(100)
      .map(stripAnsi)
      .join('\n');
    expect(renderedContext).toContain('System prompt:');
    expect(renderedContext).toContain('Tools:');
    expect(renderedContext).toContain('Messages:');
    expect(renderedContext).not.toContain('Companion session');
    expect(renderedContext).not.toContain('Message mix');
    expect(renderedContext).not.toContain('Structured:');
    expect(renderedContext).not.toContain('Scope guard');

    // 4. reconcileContextSnapshots does not freeze active-turn usage when no newer live structurer exists.
    const reconciled = reconcileContextSnapshots(
      {
        status: 'live',
        contextUsage: {
          contextWindowTokens: 1_000_000,
          usedTokens: 29_900,
          totalCountSource: 'LOCAL_ESTIMATE',
          components: [],
        },
      },
      {
        status: 'stale',
        contextUsage: {
          contextWindowTokens: 1_000_000,
          usedTokens: 121_000,
          totalCountSource: 'PROVIDER_USAGE_ANCHORED',
          components: [
            { kind: 'SYSTEM_PROMPT', tokens: 3_000 },
            { kind: 'MEMORY', tokens: 0 },
            { kind: 'TOOLS', tokens: 18_000 },
            { kind: 'SKILLS', tokens: 4_000 },
            { kind: 'MESSAGES', tokens: 94_000 },
            { kind: 'OTHER', tokens: 2_000 },
          ],
        },
      },
    );
    expect(reconciled.contextUsage?.usedTokens).toBe(121_000);
    expect(reconciled.contextUsage?.components).toHaveLength(6);

    // 5. History replay with thinkerEnabled: false skips historical Thinker cards and stage todo overrides.
    const capturedTodos: TuiTodoItem[][] = [];
    const todoProjection = new TuiTodoProjection((items) => capturedTodos.push([...items]));
    const cleanTranscript = new TranscriptStore();
    hydrateTuiHistory({
      messages: [
        normalizeTuiMessage({
          msg_id: 'old-rewrite',
          role: 'assistant',
          kind: 'compaction',
          content: 'Context rewritten',
          timestamp: 1_700_000_000_000,
          rawJson: JSON.stringify({ metadata: { contextRewrite: sampleRewrite } }),
        }),
      ],
      transcript: cleanTranscript,
      toolProjection: new TuiToolProjection(cleanTranscript),
      todoProjection,
      userProjection: new TuiUserProjection(cleanTranscript),
      now: () => 1_700_000_000_000,
      thinkerEnabled: false,
    });
    expect(cleanTranscript.snapshot()).toEqual([]);
    expect(capturedTodos).toEqual([]);
    expect(
      todoProjection.apply('turn-1', {
        todos: [{ content: 'Regular todo works', status: 'in_progress' }],
      }),
    ).toBe(true);
  });

  it('computes real adaptive compaction thresholds in createTuiContextInspection and honors workerCompaction=off', () => {
    const expectedTrigger = evaluateAdaptiveCompressionTrigger({
      contextWindowTokens: 200_000,
      usedTokens: 50_000,
    });
    const enabledInspection = createTuiContextInspection({
      status: 'live',
      modelLabel: 'minimax/MiniMax-M3.1-Flash',
      contextUsage: {
        contextWindowTokens: 200_000,
        usedTokens: 50_000,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [
          { kind: 'SYSTEM_PROMPT', tokens: 10_000 },
          { kind: 'MESSAGES', tokens: 40_000 },
        ],
      },
      strategy: {
        contextMode: 'graph',
        workerCompaction: 'structured_graph',
      },
    });
    expect(enabledInspection?.visualization?.kind).toBe('context');
    if (enabledInspection?.visualization?.kind === 'context') {
      expect(enabledInspection.visualization.compactionThresholdTokens).toBe(
        expectedTrigger.blockingThresholdTokens,
      );
      expect(enabledInspection.visualization.backgroundCompactionThresholdTokens).toBe(
        expectedTrigger.backgroundThresholdTokens,
      );
      const rendered = new ContextVisualization(enabledInspection.visualization)
        .render(100)
        .map(stripAnsi)
        .join('\n');
      expect(rendered).toContain('Auto-compact');
    }

    const disabledInspection = createTuiContextInspection({
      status: 'live',
      modelLabel: 'minimax/MiniMax-M3.1-Flash',
      contextUsage: {
        contextWindowTokens: 200_000,
        usedTokens: 50_000,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [{ kind: 'MESSAGES', tokens: 50_000 }],
      },
      strategy: {
        workerCompaction: 'off',
      },
    });
    expect(disabledInspection?.visualization?.kind).toBe('context');
    if (disabledInspection?.visualization?.kind === 'context') {
      expect(disabledInspection.visualization.compactionThresholdTokens).toBeNull();
      expect(disabledInspection.visualization.backgroundCompactionThresholdTokens).toBeUndefined();
    }

    const blockingOnlyInspection = createTuiContextInspection({
      status: 'live',
      modelLabel: 'minimax/MiniMax-M3.1-Flash',
      contextUsage: {
        contextWindowTokens: 200_000,
        usedTokens: 50_000,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [{ kind: 'MESSAGES', tokens: 50_000 }],
      },
      strategy: {
        workerCompaction: 'wire_verbatim',
        proactiveCompaction: false,
      },
    });
    expect(blockingOnlyInspection?.visualization?.kind).toBe('context');
    if (blockingOnlyInspection?.visualization?.kind === 'context') {
      expect(blockingOnlyInspection.visualization.compactionThresholdTokens).toBe(
        expectedTrigger.blockingThresholdTokens,
      );
      expect(
        blockingOnlyInspection.visualization.backgroundCompactionThresholdTokens,
      ).toBeUndefined();
    }
  });

  it('renders ContextVisualization with calm muted color for Auto-compact buffer instead of bright warning yellow', () => {
    const previous = getTuiThemeSnapshot();
    const previousPalette =
      previous.appearance === 'light' ? MINIMAX_CODE_LIGHT_THEME : MINIMAX_CODE_DARK_THEME;
    try {
      applyTuiRenderTheme(MINIMAX_CODE_DARK_THEME, 3);
      const inspection = createTuiContextInspection({
        status: 'live',
        modelLabel: 'minimax/MiniMax-M3.1-Flash',
        contextUsage: {
          contextWindowTokens: 200_000,
          usedTokens: 50_000,
          totalCountSource: 'PROVIDER_USAGE_ANCHORED',
          components: [
            { kind: 'SYSTEM_PROMPT', tokens: 10_000 },
            { kind: 'MESSAGES', tokens: 40_000 },
          ],
        },
        structurer: {
          sessionId: sampleRewrite.structurerSessionId,
          mode: sampleRewrite.mode,
          topology: sampleRewrite.topology,
          flushCount: sampleRewrite.flushCount,
          rolloverCount: sampleRewrite.rolloverCount,
          tokensBefore: 58_000,
          tokensAfter: 16_000,
          structuredTokens: 5_000,
          rawKeptTokens: 3_000,
          rawTailTokens: 8_000,
          usedTokens: 42_000,
          contextWindowTokens: 200_000,
          subtasks: sampleRewrite.subtasks,
        },
      });
      expect(inspection?.visualization?.kind).toBe('context');
      if (inspection?.visualization?.kind !== 'context') return;
      const lines = new ContextVisualization(inspection.visualization).render(100);
      const mutedGlyph = tuiChalk.hex(MINIMAX_CODE_DARK_THEME.colors.muted)('⛝');
      const warningGlyph = tuiChalk.hex(MINIMAX_CODE_DARK_THEME.colors.warning)('⛝');
      const bufferLine = lines.find((line) => stripAnsi(line).includes('Auto-compact buffer'));
      expect(bufferLine).toBeDefined();
      expect(bufferLine).toContain(mutedGlyph);
      expect(bufferLine).not.toContain(warningGlyph);
      const rolloverLine = lines.find((line) =>
        stripAnsi(line).includes('Self-rollover reserve (15%)'),
      );
      expect(rolloverLine).toBeDefined();
      expect(rolloverLine).toContain(mutedGlyph);
      expect(rolloverLine).not.toContain(warningGlyph);
      const fullOutput = lines.join('\n');
      expect(fullOutput).toContain(mutedGlyph);
      expect(fullOutput).not.toContain(warningGlyph);
    } finally {
      applyTuiRenderTheme(previousPalette, previous.colorLevel);
    }
  });

  it('renders 2-tab TuiContextPagePanel when Thinker is active with arrow-key settings controls, explanations, reset-to-defaults, and /thinker jump', async () => {
    expect(parseTuiContextPageTab('thinker')).toBe('thinker');
    expect(parseTuiContextPageTab('overview')).toBe('overview');
    expect(parseTuiContextPageTab('compaction')).toBeUndefined();
    expect(parseTuiContextPageTab('compact')).toBeUndefined();
    expect(parseTuiContextPageTab('advisor')).toBeUndefined();
    expect(parseTuiContextPageTab('3')).toBeUndefined();
    expect(parseTuiContextPageTab('4')).toBeUndefined();
    expect(parseTuiContextPageTab('explain this repo')).toBeUndefined();

    const onUpdateStrategy = vi.fn(async (patch) => patch);
    const onOpenThinkerPicker = vi.fn();
    const onCancel = vi.fn();
    const requestRender = vi.fn();

    const panel = new TuiContextPagePanel({
      maxRows: 80,
      requestRender,
      onCancel,
      onUpdateStrategy,
      onOpenThinkerPicker,
    });
    panel.setSnapshot(
      {
        status: 'live',
        modelLabel: 'minimax/MiniMax-M3.1-Flash',
        contextUsage: {
          contextWindowTokens: 200_000,
          usedTokens: 58_000,
          totalCountSource: 'PROVIDER_USAGE_ANCHORED',
          components: [
            { kind: 'SYSTEM_PROMPT', tokens: 6_000 },
            { kind: 'TOOLS', tokens: 12_000 },
            { kind: 'MESSAGES', tokens: 40_000 },
          ],
        },
        strategy: {
          contextMode: 'raw',
          stages: 'off',
          workerCompaction: 'wire_verbatim',
          thinkerCompaction: 'wire_verbatim',
          thinkerModel: 'anthropic/claude-opus-4-6',
          thinkerEffort: 'high',
          thinkerAdvisorModel: 'minimax/MiniMax-M4',
          thinkerAdvisorEffort: 'medium',
          advisorMode: 'off',
          advisorModel: 'openai/gpt-5',
          advisorEffort: 'high',
          advisorSource: 'auto',
          advisorEverySteps: 10,
        },
        structurer: {
          sessionId: 'sess-structurer-9988',
          mode: 'living',
          topology: 'nested_graph',
          flushCount: 2,
          rolloverCount: 1,
          tokensBefore: 58_000,
          tokensAfter: 16_000,
          structuredTokens: 5_000,
          rawKeptTokens: 3_000,
          rawTailTokens: 8_000,
          usedTokens: 42_000,
          systemPromptTokens: 2_000,
          toolsTokens: 4_000,
          contextWindowTokens: 200_000,
          modelId: 'anthropic/claude-opus-4-6',
          effort: 'high',
          workerCompactionStrategy: 'structured_graph',
          thinkerCompactionStrategy: 'hybrid_rollover',
          toolProtocol: 'unified_f3',
          outOfScope: ['Inspect GitLab pipelines'],
          stageGuidance: 'Stage 1 done — move to Stage 2 patch.',
          subtasks: sampleRewrite.subtasks,
        },
        advisor: {
          enabled: true,
          mode: 'proactive',
          model: 'openai/gpt-5',
          effort: 'high',
          source: 'thinker_raw',
          reviewEverySteps: 10,
          reviewCount: 2,
          lastOutcome: 'advice',
          lastReviewAtMs: 1_700_000_000_000,
        },
      },
      {
        usage: {
          bySource: [
            {
              source: 'worker',
              label: 'Worker',
              model: 'MiniMax-M3.1-Flash',
              requests: 4,
              inputTokens: 20_000,
              outputTokens: 2_500,
              reasoningTokens: 300,
              cacheReadTokens: 12_000,
              cacheWriteTokens: 1_000,
              totalTokens: 35_500,
              costUsd: 0.042,
            },
            {
              source: 'thinker',
              label: 'Thinker',
              model: 'claude-opus-4-6',
              requests: 2,
              inputTokens: 8_000,
              outputTokens: 1_100,
              reasoningTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalTokens: 9_100,
              costUsd: 0.031,
            },
            {
              source: 'advisor',
              label: 'Advisor',
              model: 'gpt-5',
              requests: 1,
              inputTokens: 4_000,
              outputTokens: 400,
              reasoningTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalTokens: 4_400,
              costUsd: 0.015,
            },
          ],
        },
      },
    );

    // Tab 1: Overview shows only [1 Overview] and 2 Thinker (no Compaction / Advisor tabs)
    expect(panel.currentTab()).toBe('overview');
    const overviewText = panel.render(100).map(stripAnsi).join('\n');
    expect(overviewText).toContain('[1 Overview]   2 Thinker');
    expect(overviewText).not.toContain('Compaction');
    expect(overviewText).not.toContain('3 Compaction');
    expect(overviewText).not.toContain('4 Advisor');
    expect(overviewText).toContain('Tab/←→/1-2 tabs');
    expect(overviewText).toContain('3-Layer Context Stack');
    expect(overviewText).toContain('MiniMax-M3.1-Flash (worker)');
    expect(overviewText).toContain('claude-opus-4-6 (thinker)');
    expect(overviewText).toContain('gpt-5 (advisor)');

    // Switch to Tab 2: Thinker via Tab key
    panel.handleInput('\t');
    expect(panel.currentTab()).toBe('thinker');
    const thinkerText = panel.render(100).map(stripAnsi).join('\n');
    expect(thinkerText).not.toContain('unified_f3');
    expect(thinkerText).toContain('Context mode · Off (raw)');
    expect(thinkerText).toContain('Thinker Advisor');
    expect(thinkerText).toContain('minimax/MiniMax-M4 (medium)');
    expect(thinkerText).toContain('sess-structurer-9988');
    expect(thinkerText).not.toContain('Stage Plan & Progress');
    expect(thinkerText).not.toContain('Patch auth retry');
    expect(thinkerText).not.toContain('Stage 1 done — move to Stage 2 patch.');

    // Right arrow on row 0 (Context mode) cycles raw -> graph and updates live explanation
    panel.handleInput('\x1b[C');
    await Promise.resolve();
    expect(onUpdateStrategy).toHaveBeenCalledWith({ contextMode: 'graph' });
    expect(panel.render(100).map(stripAnsi).join('\n')).toContain('Graph (structured work graph)');

    // Down to row 1 (Stage tracking), Right cycles off -> track and explains Track vs Steer
    panel.handleInput('\x1b[B');
    panel.handleInput('\x1b[C');
    await Promise.resolve();
    expect(onUpdateStrategy).toHaveBeenCalledWith({ stages: 'track' });
    const stagesExplain = panel.render(100).map(stripAnsi).join('\n');
    expect(stagesExplain).toContain('Stage tracking · Track');
    expect(stagesExplain).toContain('Differs from Steer');

    // Down to row 2 (Thinker model), Enter opens /thinker picker
    panel.handleInput('\x1b[B');
    panel.handleInput('\r');
    expect(onOpenThinkerPicker).toHaveBeenCalledOnce();

    // Ctrl+R resets Thinker overrides via clearFields
    panel.handleInput('\x12');
    await Promise.resolve();
    expect(onUpdateStrategy).toHaveBeenCalledWith({ clearFields: ['contextMode', 'stages'] });

    // Shift+Tab cycles back to Overview and Esc closes
    panel.handleInput('\x1b[Z');
    expect(panel.currentTab()).toBe('overview');
    const cancelCountBeforeEsc = onCancel.mock.calls.length;
    panel.handleInput('\x1b');
    expect(onCancel.mock.calls.length).toBe(cancelCountBeforeEsc + 1);
  });

  it('matches /context arguments and gracefully routes compaction/advisor to dedicated handlers', async () => {
    const baseCtx = {
      hasSession: true,
      hasParentSession: false,
      managedTokenPresent: false,
      queueEnabled: true,
      hasLiveRun: false,
      queuedCount: 0,
      canRetry: false,
    };
    const contextHandler = vi.fn();
    const catalog = createTuiCommandCatalog([], { context: contextHandler }, () => baseCtx);

    await expect(catalog.dispatch('/context thinker')).resolves.toMatchObject({ status: 'handled' });
    expect(contextHandler).toHaveBeenCalledWith(expect.objectContaining({ args: 'thinker' }));

    await expect(catalog.dispatch('/context compaction')).resolves.toMatchObject({
      status: 'handled',
    });
    expect(contextHandler).toHaveBeenCalledWith(expect.objectContaining({ args: 'compaction' }));

    await expect(catalog.dispatch('/context compact')).resolves.toMatchObject({
      status: 'handled',
    });
    expect(contextHandler).toHaveBeenCalledWith(expect.objectContaining({ args: 'compact' }));

    await expect(catalog.dispatch('/context advisor')).resolves.toMatchObject({
      status: 'handled',
    });
    expect(contextHandler).toHaveBeenCalledWith(expect.objectContaining({ args: 'advisor' }));

    await expect(catalog.dispatch('/context explain this repository')).resolves.toMatchObject({
      status: 'unrecognized',
    });

    const onOpenAutoCompact = vi.fn();
    const onOpenAdvisorPicker = vi.fn();
    const showInteraction = vi.fn();
    const makeFlow = (withHandlers: boolean) =>
      new TuiActiveRunFlow({
        runtime: {
          getContextSnapshot: vi.fn(async () => ({
            status: 'live' as const,
            modelLabel: 'minimax/MiniMax-M3.1-Flash',
          })),
        } as never,
        controller: {
          snapshot: () => ({
            session: { sessionId: 'sess-ctx-route' },
            contextSnapshot: undefined,
            compactionBuffer: undefined,
          }),
          currentTodos: () => [],
        } as never,
        editor: { setAutocompleteProvider: vi.fn(), getText: () => '' } as never,
        terminal: { rows: 40, columns: 100 } as never,
        workspaceDir: '/tmp',
        liveRunId: () => undefined,
        skillCommands: () => [],
        requireSession: () => ({ sessionId: 'sess-ctx-route' }) as never,
        append: vi.fn(),
        stage: vi.fn(),
        showInteraction,
        closeInteraction: vi.fn(() => true),
        onChanged: vi.fn(),
        queueEnabled: true,
        ...(withHandlers ? { onOpenAutoCompact, onOpenAdvisorPicker } : {}),
      });

    const routedFlow = makeFlow(true);
    await routedFlow.showContext('compaction');
    await routedFlow.showContext('compact');
    await routedFlow.showContext('advisor');
    expect(onOpenAutoCompact).toHaveBeenCalledTimes(2);
    expect(onOpenAdvisorPicker).toHaveBeenCalledTimes(1);
    expect(showInteraction).not.toHaveBeenCalled();

    const fallbackFlow = makeFlow(false);
    await fallbackFlow.showContext('compaction');
    await fallbackFlow.showContext('advisor');
    expect(showInteraction).toHaveBeenCalledTimes(2);
  });

  it('formats TUI exit token usage summary with single-model collapse and multi-agent breakdown', () => {
    expect(formatTuiExitUsageSummary(undefined)).toBeUndefined();
    expect(
      formatTuiExitUsageSummary({
        summary: {
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          costUsd: 0,
        },
      }),
    ).toBeUndefined();

    // Worker-only collapses to plain model name (no "(worker)" suffix) and omits Cost when $0.
    const singleModel = formatTuiExitUsageSummary({
      bySource: [
        {
          source: 'worker',
          label: 'Worker',
          model: 'MiniMax-M3.1-Flash',
          requests: 3,
          inputTokens: 4_000,
          outputTokens: 800,
          reasoningTokens: 100,
          cacheReadTokens: 6_000,
          cacheWriteTokens: 0,
          totalTokens: 10_800,
          costUsd: 0,
        },
      ],
    });
    expect(singleModel).toBeDefined();
    expect(singleModel).toContain('MiniMax-M3.1-Flash');
    expect(singleModel).not.toContain('(worker)');
    const singleHeader = singleModel?.split('\n').find((line) => line.includes('Model')) ?? '';
    expect(singleHeader).toContain('Input');
    expect(singleHeader).toContain('Cache');
    expect(singleHeader).toContain('Output');
    expect(singleHeader).not.toContain('Total');
    expect(singleHeader).not.toContain('Cost');
    expect(singleModel).toContain('4,000');
    expect(singleModel).toContain('6,000 (60%)');
    expect(singleModel).toContain('800');
    expect(singleModel).not.toContain('10,800');
    expect(singleModel).toContain('Total');

    // Zero-cache sessions still show the dedicated Cache column with 0 instead of omitting it.
    const zeroCache = formatTuiExitUsageSummary({
      bySource: [
        {
          source: 'worker',
          label: 'Worker',
          model: 'minimax/DeepSeek-Flash',
          requests: 1,
          inputTokens: 19_852,
          outputTokens: 314,
          reasoningTokens: 147,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 20_313,
          costUsd: 0,
        },
      ],
    });
    expect(zeroCache).toBeDefined();
    expect(zeroCache).toContain('Cache');
    expect(zeroCache).toContain('19,852');
    expect(zeroCache).toContain('314');
    expect(zeroCache).not.toContain('20,313');

    // Multi-agent shows role suffix across worker, thinker, advisor, compaction, and subagent.
    const multiAgentUsage = {
      bySource: [
        {
          source: 'worker' as const,
          label: 'Worker',
          model: 'MiniMax-M3.1-Flash',
          requests: 5,
          inputTokens: 10_000,
          outputTokens: 2_000,
          reasoningTokens: 0,
          cacheReadTokens: 10_000,
          cacheWriteTokens: 0,
          totalTokens: 22_000,
          costUsd: 0.025,
        },
        {
          source: 'thinker' as const,
          label: 'Thinker',
          model: 'claude-opus-4-6',
          requests: 2,
          inputTokens: 6_000,
          outputTokens: 1_200,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 7_200,
          costUsd: 0.04,
        },
        {
          source: 'advisor' as const,
          label: 'Advisor',
          model: 'gpt-5',
          requests: 1,
          inputTokens: 3_000,
          outputTokens: 500,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 3_500,
          costUsd: 0.02,
        },
        {
          source: 'compaction' as const,
          label: 'Compaction',
          model: 'MiniMax-M3.1-Flash',
          requests: 1,
          inputTokens: 5_000,
          outputTokens: 400,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 5_400,
          costUsd: 0.005,
        },
        {
          source: 'subagent' as const,
          label: 'Subagent',
          model: 'MiniMax-M3.1-Flash',
          requests: 2,
          inputTokens: 4_000,
          outputTokens: 900,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 4_900,
          costUsd: 0.01,
        },
      ],
      totalWithBuiltins: {
        inputTokens: 28_000,
        outputTokens: 5_000,
        reasoningTokens: 0,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 0,
        totalTokens: 43_000,
        costUsd: 0.1,
      },
    };
    const exitMessage = formatTuiExitMessage('mvs_demo123', undefined, false, multiAgentUsage);
    expect(exitMessage).toContain('MiniMax-M3.1-Flash (worker)');
    expect(exitMessage).toContain('claude-opus-4-6 (thinker)');
    expect(exitMessage).toContain('gpt-5 (advisor)');
    expect(exitMessage).toContain('MiniMax-M3.1-Flash (compaction)');
    expect(exitMessage).toContain('MiniMax-M3.1-Flash (subagent)');
    expect(exitMessage).toContain('28,000');
    expect(exitMessage).toContain('10,000 (26%)');
    expect(exitMessage).toContain('5,000');
    expect(exitMessage).not.toContain('43,000');
    expect(exitMessage).toContain('$0.1000');
    expect(exitMessage).toContain('ncode --session mvs_demo123');
  });

  it('defaults stages to track in tail mode and reflects active toolOutputMode / structuralGuards', () => {
    const panel = new TuiContextPagePanel({
      maxRows: 40,
      requestRender: vi.fn(),
      onCancel: vi.fn(),
    });
    panel.setSnapshot({
      status: 'live',
      modelLabel: 'minimax/MiniMax-M3.1-Flash',
      strategy: {
        contextMode: 'tail',
        toolOutputMode: 'stub',
        structuralGuards: true,
      },
    });
    const overviewText = panel.render(100).map(stripAnsi).join('\n');
    expect(overviewText).toContain('tail / stages:track');
    expect(overviewText).toContain('tool-output:stub · guards:on');
  });

  it('hides the tab bar when Thinker is off and only shows Advisor under Active Contexts after reviews run', () => {
    // 1. Advisor enabled with reviewCount === 0 and Thinker off:
    const idleAdvisorRequestRender = vi.fn();
    const idleAdvisorPanel = new TuiContextPagePanel({
      initialTab: 'thinker',
      maxRows: 40,
      thinkerEnabled: false,
      requestRender: idleAdvisorRequestRender,
      onCancel: vi.fn(),
    });
    idleAdvisorPanel.setSnapshot({
      status: 'live',
      model: { provider: 'minimax', id: 'DeepSeek-Flash', contextWindow: 1_000_000 },
      contextUsage: {
        contextWindowTokens: 1_000_000,
        usedTokens: 28_400,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [{ kind: 'SYSTEM_PROMPT', tokens: 2_400 }],
      },
      advisor: {
        enabled: true,
        mode: 'tool',
        model: 'minimax/MiniMax-M4',
        reviewCount: 0,
      },
    });
    // Clamps initialTab back to overview when Thinker is actually off
    expect(idleAdvisorPanel.currentTab()).toBe('overview');
    const idleOverview = idleAdvisorPanel.render(100).map(stripAnsi).join('\n');
    expect(idleOverview).not.toContain('1 Overview');
    expect(idleOverview).not.toContain('Compaction');
    expect(idleOverview).not.toContain('Thinker');
    expect(idleOverview).not.toContain('◆ Advisor');
    expect(idleOverview).not.toContain('0 reviews');
    expect(idleOverview).not.toContain('Tab/←→/1-1 tabs');
    expect(idleOverview).toContain('Active Contexts');
    expect(idleOverview).toContain('● Session');
    expect(idleOverview).toContain('Esc close');

    // Tab/Shift+Tab/Left/Right/digits are clean no-ops in single-tab mode
    const rendersBeforeKeys = idleAdvisorRequestRender.mock.calls.length;
    idleAdvisorPanel.handleInput('\t');
    idleAdvisorPanel.handleInput('\x1b[Z');
    idleAdvisorPanel.handleInput('\x1b[C');
    idleAdvisorPanel.handleInput('\x1b[D');
    idleAdvisorPanel.handleInput('1');
    idleAdvisorPanel.handleInput('2');
    expect(idleAdvisorPanel.currentTab()).toBe('overview');
    expect(idleAdvisorRequestRender.mock.calls.length).toBe(rendersBeforeKeys);

    // 2. Advisor enabled with reviewCount > 0 and Thinker off:
    const activeAdvisorPanel = new TuiContextPagePanel({
      maxRows: 40,
      thinkerEnabled: false,
      requestRender: vi.fn(),
      onCancel: vi.fn(),
    });
    activeAdvisorPanel.setSnapshot({
      status: 'live',
      model: { provider: 'minimax', id: 'DeepSeek-Flash', contextWindow: 1_000_000 },
      contextUsage: {
        contextWindowTokens: 1_000_000,
        usedTokens: 28_400,
        totalCountSource: 'PROVIDER_USAGE_ANCHORED',
        components: [{ kind: 'SYSTEM_PROMPT', tokens: 2_400 }],
      },
      advisor: {
        enabled: true,
        mode: 'tool',
        model: 'minimax/MiniMax-M4',
        reviewCount: 1,
      },
    });
    const activeAdvisorOverview = activeAdvisorPanel.render(100).map(stripAnsi).join('\n');
    expect(activeAdvisorOverview).not.toContain('1 Overview');
    expect(activeAdvisorOverview).not.toContain('Compaction');
    expect(activeAdvisorOverview).not.toContain('Thinker');
    expect(activeAdvisorOverview).toContain('Active Contexts');
    expect(activeAdvisorOverview).toContain('● Worker');
    expect(activeAdvisorOverview).toContain('◆ Advisor');
    expect(activeAdvisorOverview).toContain('1 review');
    expect(activeAdvisorOverview).toContain('Esc close');

    // 3. Scrollable single-tab panel shows ↑↓ scroll · Esc close without tab hint
    const fastPanel = new TuiContextPagePanel({
      maxRows: 10,
      thinkerEnabled: false,
      requestRender: vi.fn(),
      onCancel: vi.fn(),
    });
    fastPanel.setSnapshot(
      {
        status: 'live',
        model: { provider: 'minimax', id: 'DeepSeek-Flash', contextWindow: 400_000 },
        contextUsage: {
          contextWindowTokens: 400_000,
          usedTokens: 340_000,
          totalCountSource: 'PROVIDER_USAGE_ANCHORED',
          components: [{ kind: 'SYSTEM_PROMPT', tokens: 1_000 }],
        },
      },
      { ptcEnabled: true },
    );
    const fastOverview = fastPanel.render(100).map(stripAnsi).join('\n');
    expect(fastOverview).not.toContain('1 Overview');
    expect(fastOverview).not.toContain('Compaction');
    expect(fastOverview).not.toContain('Thinker');
    expect(fastOverview).not.toContain('Advisor');
    expect(fastOverview).not.toContain('tabs');
    expect(fastOverview).toContain('↑↓ scroll · Esc close');

    // 4. Thinker active + Advisor enabled with reviewCount === 0 keeps heading "Active Contexts"
    const thinkerOnlyPanel = new TuiContextPagePanel({
      maxRows: 40,
      thinkerEnabled: true,
      requestRender: vi.fn(),
      onCancel: vi.fn(),
    });
    thinkerOnlyPanel.setSnapshot({
      status: 'live',
      model: { provider: 'minimax', id: 'DeepSeek-Flash', contextWindow: 400_000 },
      advisor: {
        enabled: true,
        mode: 'tool',
        model: 'minimax/MiniMax-M4',
        reviewCount: 0,
      },
    });
    const thinkerOnlyOverview = thinkerOnlyPanel.render(100).map(stripAnsi).join('\n');
    expect(thinkerOnlyOverview).toContain('[1 Overview]   2 Thinker');
    expect(thinkerOnlyOverview).toContain('Active Contexts');
    expect(thinkerOnlyOverview).not.toContain('3-Layer Context Stack');
    expect(thinkerOnlyOverview).toContain('◈ Thinker');
    expect(thinkerOnlyOverview).not.toContain('◆ Advisor');
  });

  it('omits /context subcommand hint and completions when Thinker is off', () => {
    const baseCtx = {
      hasSession: true,
      hasParentSession: false,
      managedTokenPresent: false,
      queueEnabled: true,
      hasLiveRun: false,
      queuedCount: 0,
      canRetry: false,
    };

    // Solo session: neither Thinker nor Advisor active.
    const soloCatalog = createTuiCommandCatalog([], {}, () => ({
      ...baseCtx,
      thinkerAvailable: false,
      contextThinkerActive: false,
      contextAdvisorActive: false,
    }));
    const soloCmd = soloCatalog.slashCommands.find((c) => c.name === 'context');
    expect(soloCmd?.argumentHint).toBeUndefined();
    expect(soloCmd?.getArgumentCompletions?.('') ?? []).toEqual([]);

    // Advisor active, Thinker off: still no /context subcommand hint or completions.
    const advisorCatalog = createTuiCommandCatalog([], {}, () => ({
      ...baseCtx,
      thinkerAvailable: false,
      contextThinkerActive: false,
      contextAdvisorActive: true,
    }));
    const advisorCmd = advisorCatalog.slashCommands.find((c) => c.name === 'context');
    expect(advisorCmd?.argumentHint).toBeUndefined();
    expect(advisorCmd?.getArgumentCompletions?.('') ?? []).toEqual([]);

    // Thinker active: shows [overview|thinker] only (never compaction or advisor).
    const fullCatalog = createTuiCommandCatalog([], {}, () => ({
      ...baseCtx,
      thinkerAvailable: true,
      contextThinkerActive: true,
      contextAdvisorActive: true,
    }));
    const fullCmd = fullCatalog.slashCommands.find((c) => c.name === 'context');
    expect(fullCmd?.argumentHint).toBe('[overview|thinker]');
    expect((fullCmd?.getArgumentCompletions?.('') ?? []).map((item) => item.value)).toEqual([
      'overview',
      'thinker',
    ]);
  });
});
