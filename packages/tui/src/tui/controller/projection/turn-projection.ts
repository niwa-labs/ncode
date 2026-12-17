import { createLogger } from '@mavis/logging';
import type { TuiMessage, TuiStreamEvent } from '../../../runtime/port.js';
import type {
  TranscriptAttachment,
  TranscriptCell,
  TranscriptCellStatus,
  TranscriptUserPresentation,
} from '../../transcript/model.js';
import type { TranscriptStore } from '../../transcript/store.js';
import type { TuiTodoItem } from '../../todo/model.js';
import {
  formatThinkerTranscriptEntry,
  hydrateTuiHistory,
} from './turn-history-projection.js';
import { projectHookSystemMessage } from './turn-hook-message-projection.js';
import { projectModelReplacementMessage } from './turn-model-replacement-projection.js';
import { TuiLiveTurnProjection } from './turn-live-projection.js';
import { TuiToolProjection, type LiveAdvisorSummaryContext } from './turn-tool-projection.js';
import { TuiTodoProjection } from './turn-todo-projection.js';
import { TuiUserProjection } from './turn-user-projection.js';
import { formatTuiRuntimeFailure } from '../runtime/runtime-error-presentation.js';

const turnLog = createLogger('tui:turn');

export type OptimisticUserCommitMode = 'immediate' | 'runtime-message';

interface TuiTurnProjectionOptions {
  transcript: TranscriptStore;
  now: () => number;
  onChange: () => void;
  onTodoChange?: (items: readonly TuiTodoItem[]) => void;
  thinkerEnabled?: boolean;
  onContextRewrite?: (payload: Readonly<Record<string, unknown>>) => void;
  onContextStructurerActivity?: (phase: 'planning' | 'updating' | 'structuring' | 'idle') => void;
  readLiveAdvisorContext?: () => LiveAdvisorSummaryContext | undefined;
}

export class TuiTurnProjection {
  private lastProgressLogAt = 0;
  private projectedEvents = 0;
  private readonly transcript: TranscriptStore;
  private readonly now: () => number;
  private readonly onChange: () => void;
  private readonly thinkerEnabled: boolean;
  private readonly onContextRewrite?: (payload: Readonly<Record<string, unknown>>) => void;
  private readonly onContextStructurerActivity?: (
    phase: 'planning' | 'updating' | 'structuring' | 'idle',
  ) => void;
  private readonly toolProjection: TuiToolProjection;
  private readonly todoProjection: TuiTodoProjection;
  private readonly userProjection: TuiUserProjection;
  private readonly liveProjection: TuiLiveTurnProjection;

  constructor(options: TuiTurnProjectionOptions) {
    this.transcript = options.transcript;
    this.now = options.now;
    this.onChange = options.onChange;
    this.thinkerEnabled = options.thinkerEnabled === true;
    this.onContextRewrite = options.onContextRewrite;
    this.onContextStructurerActivity = options.onContextStructurerActivity;
    this.toolProjection = new TuiToolProjection(
      options.transcript,
      options.readLiveAdvisorContext,
    );
    this.todoProjection = new TuiTodoProjection(options.onTodoChange ?? (() => undefined));
    this.userProjection = new TuiUserProjection(options.transcript);
    this.liveProjection = new TuiLiveTurnProjection({
      transcript: options.transcript,
      toolProjection: this.toolProjection,
      userProjection: this.userProjection,
      now: options.now,
      thinkerEnabled: this.thinkerEnabled,
    });
  }

  hydrateHistory(messages: readonly TuiMessage[]): void {
    hydrateTuiHistory({
      messages,
      transcript: this.transcript,
      toolProjection: this.toolProjection,
      todoProjection: this.todoProjection,
      userProjection: this.userProjection,
      now: this.now,
      thinkerEnabled: this.thinkerEnabled,
    });
  }

  applyContextSubtasksSnapshot(rawSubtasks: unknown): void {
    if (!this.thinkerEnabled) return;
    if (this.todoProjection.applyContextSubtasks('context-snapshot', rawSubtasks)) {
      this.onChange();
    }
  }

  upsertThinkerSnapshotCell(
    structurer: {
      readonly mode: string;
      readonly topology: string;
      readonly tokensBefore?: number;
      readonly tokensAfter?: number;
      readonly stageGuidance?: string;
      readonly outOfScope?: readonly string[];
      readonly lastRewrittenAtMs?: number;
      readonly flushCount: number;
      readonly subtasks: readonly unknown[];
    },
    turnId: string,
  ): void {
    if (!this.thinkerEnabled) return;
    const ts = structurer.lastRewrittenAtMs ?? this.now();
    const isRewrite =
      structurer.flushCount > 0 &&
      structurer.tokensBefore !== undefined &&
      structurer.tokensAfter !== undefined &&
      structurer.tokensAfter < structurer.tokensBefore;
    if (!isRewrite && structurer.subtasks.length === 0) {
      return;
    }
    const formatted = formatThinkerTranscriptEntry(
      {
        mode: structurer.mode,
        topology: structurer.topology,
        stageGuidance: structurer.stageGuidance,
        outOfScope: structurer.outOfScope,
        subtasks: structurer.subtasks,
      },
      { kind: isRewrite ? 'context_rewrite' : 'stage_update' },
    );
    const id = `thinker:snapshot:${ts}`;
    const existing = this.transcript.get(id);
    if (existing && existing.title === formatted.title && existing.content === formatted.content) {
      return;
    }
    // Avoid duplicating a thinker card that already came from history or a live event
    // with the same timestamp or rendered summary (for example on session resume or refreshContext).
    const cells = this.transcript.snapshot();
    for (let i = cells.length - 1; i >= 0; i -= 1) {
      const cell = cells[i];
      if (!cell || cell.kind !== 'thinker') continue;
      const sameContent = cell.content === formatted.content;
      const sameMoment =
        typeof cell.createdAtMs === 'number' && Math.abs(cell.createdAtMs - ts) <= 2_000;
      if (sameContent || sameMoment) {
        return;
      }
      break;
    }
    this.transcript.upsert({
      id,
      kind: 'thinker',
      status: 'succeeded',
      title: formatted.title,
      content: formatted.content,
      ...(isRewrite
        ? { tokensBefore: structurer.tokensBefore, tokensAfter: structurer.tokensAfter }
        : {}),
      turnId,
      createdAtMs: ts,
      updatedAtMs: ts,
    });
    this.onChange();
  }

  beginTurn(turnId: string, timestamp: number): void {
    let changed = this.todoProjection.clearSettled();
    changed = this.removePreviousTerminalDuration(turnId) || changed;
    // One-time feedback survives history refreshes, so dismiss it when a new run starts.
    const cells = this.transcript.snapshot();
    const tailStart = dismissibleTailStart(cells);
    cells.forEach((cell, index) => {
      if (index < tailStart) return;
      // Runtime terminal errors survive history reconciliation, but belong only
      // to the failed run. Otherwise a successful retry can reproject them again.
      if (cell.kind === 'error' && cell.ephemeral && cell.turnId && cell.turnId !== turnId) {
        changed = this.transcript.remove(cell.id) || changed;
      }
      if (
        cell.kind === 'shell' &&
        cell.ephemeral &&
        (cell.status === 'succeeded' || cell.status === 'failed' || cell.status === 'cancelled')
      ) {
        changed = this.transcript.remove(cell.id) || changed;
      }
    });
    if (changed) this.onChange();
    this.liveProjection.beginTurn(turnId, timestamp);
  }

  removePreviousTerminalDuration(turnId?: string): boolean {
    let changed = false;
    const cells = this.transcript.snapshot();
    const tailStart = dismissibleTailStart(cells);
    cells.forEach((cell, index) => {
      if (
        index >= tailStart &&
        cell.kind === 'turn-duration' &&
        (turnId === undefined || cell.turnId !== turnId)
      ) {
        changed = this.transcript.remove(cell.id) || changed;
      }
    });
    return changed;
  }

  projectOptimisticUserMessage(
    requestId: string,
    content: string,
    timestamp: number,
    attachments: readonly TranscriptAttachment[] = [],
    userPresentation?: TranscriptUserPresentation,
  ): void {
    this.transcript.upsert({
      id: `optimistic:user:${requestId}`,
      kind: 'user',
      status: 'pending',
      content,
      ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
      ...(userPresentation ? { userPresentation, ephemeral: true } : {}),
      createdAtMs: timestamp,
      updatedAtMs: timestamp,
    });
    this.onChange();
  }

  removeOptimisticUserMessage(requestId: string): void {
    this.transcript.remove(`optimistic:user:${requestId}`);
    this.onChange();
  }

  acceptOptimisticUserMessage(
    requestId: string,
    turnId: string,
    timestamp: number,
    commitMode: OptimisticUserCommitMode = 'immediate',
  ): void {
    const id = `optimistic:user:${requestId}`;
    const cell = this.transcript.get(id);
    if (!cell || cell.turnId === turnId) return;
    const waitsForRuntimeMessage = commitMode === 'runtime-message';
    if (!waitsForRuntimeMessage) this.liveProjection.beginUserWave(turnId, timestamp);
    this.transcript.upsert({
      id,
      turnId,
      userPresentation: waitsForRuntimeMessage ? 'pending-steer' : undefined,
      ephemeral: waitsForRuntimeMessage,
      updatedAtMs: timestamp,
    });
    this.onChange();
  }

  applyStreamEvent(turnId: string, event: TuiStreamEvent): string | undefined {
    this.projectedEvents += 1;
    const progressAt = Date.now();
    if (progressAt - this.lastProgressLogAt >= 5_000 || event.type === 'message' || event.type === 'session-status') {
      this.lastProgressLogAt = progressAt;
      turnLog.info('turn-projection-progress', {
        turnId, eventType: event.type, cursor: event.cursor, events: this.projectedEvents,
      });
    }
    if (event.type === 'heartbeat' || event.type === 'done' || event.type === 'resync-required') {
      return undefined;
    }
    if (event.type === 'messages-rewound') {
      this.removeTurn(event.turnId ?? turnId);
      return undefined;
    }
    if (event.type === 'assistant-discarded') {
      // Identity-scoped retraction of ONE rejected attempt: only its own
      // transient cells go, never the turn, a legitimate preamble, or an
      // identical-text answer with a different id.
      this.liveProjection.discardAssistantMessage(event.turnId ?? turnId, event.messageId);
      this.onChange();
      return undefined;
    }
    if (event.type === 'messages-replaced') {
      this.removeTurn(event.turnId ?? turnId);
      this.todoProjection.clear();
      this.hydrateHistory(event.messages);
      this.onChange();
      return undefined;
    }
    if (event.type === 'error') {
      const message = formatTuiRuntimeFailure(event.message);
      this.failTurn(turnId, message);
      return message;
    }
    if (event.type === 'message') {
      this.liveProjection.applyMessage(turnId, event.message);
      this.keepPendingSteersTrailing();
      this.onChange();
      return undefined;
    }
    if (event.type === 'generic') {
      if (event.eventType === 'assistant.response_discarded') {
        const ids = event.data.messageIds;
        if (
          Array.isArray(ids) &&
          this.liveProjection.discardResponse(event.turnId ?? turnId, ids)
        ) {
          this.onChange();
        }
        return undefined;
      }
      const eventTurnId = event.turnId ?? turnId;
      const timestamp = event.timestamp ?? this.now();
      const hookMessage = projectHookSystemMessage({
        ...event,
        turnId: eventTurnId,
        timestamp,
      });
      if (hookMessage) {
        this.transcript.upsert(hookMessage);
        this.keepPendingSteersTrailing();
        this.onChange();
      }
      const replacementMessage = projectModelReplacementMessage({
        eventType: event.eventType,
        data: event.data,
        turnId: eventTurnId,
        timestamp,
      });
      if (replacementMessage) {
        this.transcript.upsert(replacementMessage);
        this.keepPendingSteersTrailing();
        this.onChange();
      }
      if (
        event.eventType === 'todo_updated' &&
        this.todoProjection.apply(eventTurnId, event.data)
      ) {
        this.onChange();
      }
      if (this.thinkerEnabled && event.eventType === 'context_structurer_status') {
        const rawPhase = event.data.phase;
        if (
          rawPhase === 'planning' ||
          rawPhase === 'updating' ||
          rawPhase === 'structuring' ||
          rawPhase === 'idle'
        ) {
          this.onContextStructurerActivity?.(rawPhase);
        }
      }
      if (this.thinkerEnabled && event.eventType === 'context_rewrite') {
        const rw = event.data.contextRewrite;
        if (rw && typeof rw === 'object' && !Array.isArray(rw)) {
          const record = rw as Readonly<Record<string, unknown>>;
          const eventKind = typeof event.data.kind === 'string' ? event.data.kind : undefined;
          const createdAtMs =
            typeof record.createdAtMs === 'number' && Number.isFinite(record.createdAtMs)
              ? record.createdAtMs
              : this.now();
          const tokensBefore =
            typeof record.tokensBefore === 'number' && Number.isFinite(record.tokensBefore)
              ? record.tokensBefore
              : undefined;
          const tokensAfter =
            typeof record.tokensAfter === 'number' && Number.isFinite(record.tokensAfter)
              ? record.tokensAfter
              : undefined;
          const hasSubtasks = Array.isArray(record.subtasks) && record.subtasks.length > 0;
          if (eventKind === 'context_rewrite' || hasSubtasks) {
            const formatted = formatThinkerTranscriptEntry(record, { kind: eventKind });
            const existingCells = this.transcript.snapshot();
            let isDuplicate = false;
            for (let i = existingCells.length - 1; i >= 0; i -= 1) {
              const cell = existingCells[i];
              if (!cell || cell.kind !== 'thinker') continue;
              if (
                (cell.title === formatted.title && cell.content === formatted.content) ||
                (typeof cell.createdAtMs === 'number' && Math.abs(cell.createdAtMs - createdAtMs) <= 2_000 && cell.content === formatted.content)
              ) {
                isDuplicate = true;
              }
              break;
            }
            if (!isDuplicate) {
              this.transcript.upsert({
                id: `thinker:${eventTurnId}:${createdAtMs}`,
                kind: 'thinker',
                status: 'succeeded',
                title: formatted.title,
                content: formatted.content,
                ...(eventKind === 'context_rewrite' &&
                tokensBefore !== undefined &&
                tokensAfter !== undefined
                  ? { tokensBefore, tokensAfter }
                  : {}),
                turnId: eventTurnId,
                createdAtMs,
                updatedAtMs: createdAtMs,
              });
            }
          }
          this.onContextRewrite?.(record);
          this.todoProjection.applyContextSubtasks(eventTurnId, record.subtasks);
          this.onChange();
        }
      }
      return undefined;
    }
    if (event.type === 'session-status') {
      if (event.status === 'error') {
        const message = formatTuiRuntimeFailure(event.message);
        this.failTurn(turnId, message);
        return message;
      }
      return undefined;
    }

    this.liveProjection.applyDelta(turnId, event);
    this.keepPendingSteersTrailing();
    this.onChange();
    return undefined;
  }

  markTurn(
    turnId: string,
    status: TranscriptCellStatus,
    durationMs?: number,
    outputTokensPerSecond?: number,
    outputTokensPerSecondEstimated?: boolean,
  ): void {
    this.liveProjection.markTurn(turnId, status);
    if (status === 'succeeded' || status === 'cancelled')
      this.upsertTerminalDuration(
        turnId,
        status,
        durationMs,
        outputTokensPerSecond,
        outputTokensPerSecondEstimated,
      );
    this.onChange();
  }

  recordTerminalDuration(
    turnId: string,
    status: 'succeeded' | 'cancelled',
    durationMs: number | undefined,
    outputTokensPerSecond?: number,
    outputTokensPerSecondEstimated?: boolean,
  ): void {
    if (
      !this.upsertTerminalDuration(
        turnId,
        status,
        durationMs,
        outputTokensPerSecond,
        outputTokensPerSecondEstimated,
      )
    )
      return;
    this.onChange();
  }

  private upsertTerminalDuration(
    turnId: string,
    status: 'succeeded' | 'cancelled',
    durationMs: number | undefined,
    outputTokensPerSecond?: number,
    outputTokensPerSecondEstimated?: boolean,
  ): boolean {
    if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return false;
    const timestamp = this.now();
    const id = `turn-duration:${turnId}`;
    // The duration note is a footer for the run that just ended, not per-turn
    // history. Its cell is `ephemeral`, and `replaceDurableProjection` retains
    // ephemeral cells across reprojection, so without pruning here every
    // finished turn would leave its own note behind and they would stack up
    // ("Completed in 37s / 4m 02s / 8m 44s"). Drop older notes that are still
    // at the live tail; a note with settled output after it stays (see
    // `dismissibleTailStart`).
    const cells = this.transcript.snapshot();
    const tailStart = dismissibleTailStart(cells);
    cells.forEach((cell, index) => {
      if (index >= tailStart && cell.kind === 'turn-duration' && cell.id !== id) {
        this.transcript.remove(cell.id);
      }
    });
    this.transcript.upsert({
      id,
      kind: 'turn-duration',
      status,
      content: '',
      durationMs,
      ...(isPositiveFinite(outputTokensPerSecond) ? { outputTokensPerSecond } : {}),
      ...(outputTokensPerSecondEstimated === true ? { outputTokensPerSecondEstimated: true } : {}),
      turnId,
      ephemeral: true,
      createdAtMs: timestamp,
      updatedAtMs: timestamp,
    });
    return true;
  }

  private keepPendingSteersTrailing(): void {
    for (const cell of this.transcript.snapshot()) {
      if (
        cell.kind !== 'user' ||
        cell.userPresentation !== 'pending-steer' ||
        (cell.status !== 'pending' && cell.status !== 'running')
      )
        continue;
      this.transcript.moveToEnd(cell.id);
    }
  }

  failTurn(turnId: string, message: string): void {
    this.liveProjection.failTurn(turnId, message);
  }

  clearTurn(turnId: string): void {
    this.liveProjection.clearTurn(turnId);
  }

  clearTodos(): void {
    if (this.todoProjection.clear()) this.onChange();
  }

  removeTurn(turnId: string): void {
    for (const cell of this.transcript.snapshot()) {
      if (cell.turnId === turnId) this.transcript.remove(cell.id);
    }
    this.liveProjection.clearTurn(turnId);
    this.todoProjection.clearForTurn(turnId);
    this.onChange();
  }
}

/**
 * Index from which one-time feedback (a run-duration note, a finished
 * ephemeral `!` shell block, a stale run error) may still be dismissed.
 *
 * Rows of settled cells are final, so in regular mode they can already sit in
 * the terminal's native scrollback. Removing a feedback cell that has settled
 * output after it would shift every later row and force the renderer to
 * rebuild native history, which moves a scrolled-up reader to the top (#426).
 * Feedback stays dismissible only while nothing settled follows it: just the
 * next prompt, live cells, or other feedback. Once settled output follows, the
 * cell is history and stays where it is.
 */
function dismissibleTailStart(cells: readonly TranscriptCell[]): number {
  for (let index = cells.length - 1; index >= 0; index -= 1) {
    const cell = cells[index];
    if (cell && isSettledOutput(cell)) return index + 1;
  }
  return 0;
}

function isSettledOutput(cell: TranscriptCell): boolean {
  if (cell.kind === 'user') return false;
  if (cell.status === 'pending' || cell.status === 'running' || cell.status === 'blocked') {
    return false;
  }
  return !isOneTimeFeedback(cell);
}

function isOneTimeFeedback(cell: TranscriptCell): boolean {
  return (
    cell.kind === 'turn-duration' ||
    (cell.ephemeral === true && cell.kind === 'error' && Boolean(cell.turnId)) ||
    (cell.ephemeral === true && cell.kind === 'shell')
  );
}

function isPositiveFinite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
