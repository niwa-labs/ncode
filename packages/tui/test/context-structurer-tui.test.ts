import { describe, expect, it } from 'vitest';

import { projectTuiContextSnapshot } from '../src/runtime/projections/context-snapshot.js';
import { normalizeTuiMessage } from '../src/runtime/stream-events.js';
import { ContextVisualization } from '../src/tui/transcript/context-visualization.js';
import { createTuiContextInspection } from '../src/tui/features/inspection/product-inspection.js';
import { TuiTodoProjection } from '../src/tui/controller/projection/turn-todo-projection.js';
import { TuiTodoPanel } from '../src/tui/shell/todo-panel.js';
import { hydrateTuiHistory } from '../src/tui/controller/projection/turn-history-projection.js';
import { TranscriptStore } from '../src/tui/transcript/store.js';
import { TuiToolProjection } from '../src/tui/controller/projection/turn-tool-projection.js';
import { TuiUserProjection } from '../src/tui/controller/projection/turn-user-projection.js';
import type { TuiTodoItem } from '../src/tui/todo/model.js';

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

describe('context-structurer TUI surface', () => {
  const sampleRewrite = {
    mode: 'living' as const,
    topology: 'file_map' as const,
    structurerSessionId: 'sess-structurer-9988',
    flushCount: 2,
    tokensBefore: 58_000,
    tokensAfter: 16_000,
    structurerUsedTokens: 42_000,
    structurerContextWindowTokens: 200_000,
    createdAtMs: 1_700_000_000_000,
    subtasks: [
      { id: 'E1', title: 'Patch auth retry', status: 'in_progress' as const },
      { id: 'S1', title: 'Read client.ts', status: 'done' as const, parentId: 'E1' },
      { id: 'S2', title: 'Fix 401 guard', status: 'blocked' as const, parentId: 'E1' },
      { id: 'S3', title: 'Run pytest', status: 'todo' as const, parentId: 'E1' },
    ],
  };

  it('projects second-session context & subtasks into /context snapshot and visualization', () => {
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
    expect(snapshot.structurer?.topology).toBe('file_map');
    expect(snapshot.structurer?.flushCount).toBe(2);
    expect(snapshot.structurer?.subtasks).toHaveLength(4);

    const inspection = createTuiContextInspection(snapshot);
    expect(inspection?.visualization?.kind).toBe('context');
    if (inspection?.visualization?.kind !== 'context') return;

    const rendered = new ContextVisualization(inspection.visualization)
      .render(100)
      .map(stripAnsi)
      .join('\n');

    expect(rendered).toContain('Context structurer (2nd session)');
    expect(rendered).toContain('living/file_map');
    expect(rendered).toContain('2 flushes');
    expect(rendered).toContain('Collected subtasks');
    expect(rendered).toContain('Patch auth retry');
    expect(rendered).toContain('Fix 401 guard');
  });

  it('hydrates nested & blocked subtasks from persisted rewrite history into TuiTodoPanel', () => {
    const captured: TuiTodoItem[][] = [];
    const todoProjection = new TuiTodoProjection((items) => captured.push([...items]));
    const transcript = new TranscriptStore();
    const toolProjection = new TuiToolProjection(transcript);
    const userProjection = new TuiUserProjection(transcript);

    const normalized = normalizeTuiMessage({
      msg_id: 'context-rewrite-2',
      role: 'assistant',
      kind: 'compaction',
      content: 'Context rewritten (living/file_map): 58k → 16k tok · 4 subtasks',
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

    expect(captured).toHaveLength(1);
    const items = captured[0]!;
    expect(items).toEqual([
      { content: 'Patch auth retry', status: 'in_progress' },
      { content: 'Read client.ts', status: 'completed', depth: 1 },
      { content: 'Fix 401 guard', status: 'blocked', depth: 1 },
      { content: 'Run pytest', status: 'pending', depth: 1 },
    ]);

    const panel = new TuiTodoPanel();
    panel.setItems(items);
    panel.toggleExpanded();
    const lines = panel.render(80).map(stripAnsi).join('\n');
    expect(lines).toContain('● Patch auth retry');
    expect(lines).toContain('    ✓ Read client.ts');
    expect(lines).toContain('    ! Fix 401 guard');
    expect(lines).toContain('    ○ Run pytest');
  });
});
