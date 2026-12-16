import type { TuiMessage } from '../../../runtime/port.js';
import { buildTuiMessageParts } from '../../../runtime/stream-events.js';
import type { TranscriptStore } from '../../transcript/store.js';
import { isQuestionnaireTool, type TuiToolProjection } from './turn-tool-projection.js';
import type { TuiTodoProjection } from './turn-todo-projection.js';
import type { TuiUserProjection } from './turn-user-projection.js';
import { projectTuiReviewMessage } from '../../../review/projection.js';
import { projectHookSystemMessage } from './turn-hook-message-projection.js';
import { bunnyContextResetText } from '../../features/bunny/context-reset.js';

interface HydrateTuiHistoryOptions {
  messages: readonly TuiMessage[];
  transcript: TranscriptStore;
  toolProjection: TuiToolProjection;
  todoProjection: TuiTodoProjection;
  userProjection: TuiUserProjection;
  now: () => number;
  /** When false, skip Thinker cards and stage overlays when replaying older sessions. */
  thinkerEnabled?: boolean;
}

const DISPLAY_ONLY_SYSTEM_EVENTS: ReadonlySet<string> = new Set([
  'subagent.execution',
  'subagent.execution.recovery',
]);

export function hydrateTuiHistory(options: HydrateTuiHistoryOptions): void {
  const { messages, transcript, toolProjection, todoProjection, userProjection, now } = options;
  messages.forEach((message, index) => {
    const timestamp = message.timestamp ?? now();
    const turnId = message.turnId ?? message.id ?? `history-${index + 1}`;
    const messageId = message.id ?? `${index + 1}`;
    const systemEvent =
      message.role === 'system' || message.role === 'unknown'
        ? parseDurableSystemEvent(message.content)
        : undefined;
    // Parent timeline facts and child recovery markers for GUI lifecycle rows; the TUI
    // shows the Task calls themselves, so the durable JSON must not become reply text.
    if (systemEvent && DISPLAY_ONLY_SYSTEM_EVENTS.has(systemEvent.eventType)) return;
    if (systemEvent?.eventType === 'todo_updated') {
      todoProjection.apply(turnId, systemEvent.data);
      return;
    }
    if (systemEvent?.eventType === 'runtime.warning') {
      const hookMessage = projectHookSystemMessage({
        ...systemEvent,
        messageId: message.id,
        turnId,
        timestamp,
      });
      if (hookMessage) transcript.upsert(hookMessage);
      return;
    }
    if (message.contextRewrite) {
      if (options.thinkerEnabled === false) {
        return;
      }
      const rw = message.contextRewrite;
      const isRewrite =
        message.kind === 'compaction' &&
        typeof message.tokensBefore === 'number' &&
        typeof message.tokensAfter === 'number' &&
        message.tokensAfter < message.tokensBefore;
      const hasSubtasks = Array.isArray(rw.subtasks) && rw.subtasks.length > 0;
      if (isRewrite || hasSubtasks) {
        const formatted = formatThinkerTranscriptEntry(rw, {
          kind: isRewrite
            ? 'context_rewrite'
            : message.content?.startsWith('Stage plan ready')
              ? 'stage_plan'
              : 'stage_update',
        });
        transcript.upsert({
          id: `history:thinker:${messageId}`,
          kind: 'thinker',
          status: 'succeeded',
          title: formatted.title,
          content: formatted.content,
          ...(isRewrite
            ? { tokensBefore: message.tokensBefore, tokensAfter: message.tokensAfter }
            : {}),
          turnId,
          createdAtMs: timestamp,
          updatedAtMs: timestamp,
        });
      }
      if (Array.isArray(rw.subtasks)) {
        todoProjection.applyContextSubtasks(turnId, rw.subtasks);
      }
      return;
    }
    if (isCompactionMessage(message)) {
      const status =
        message.kind === 'compaction_start'
          ? 'running'
          : message.kind === 'compaction_failed'
            ? 'failed'
            : 'succeeded';
      const title =
        message.kind === 'compaction_start'
          ? 'Compacting context'
          : message.kind === 'compaction_failed'
            ? 'Context compaction failed'
            : 'Context compacted';
      transcript.upsert({
        id: `history:compaction:${messageId}`,
        kind: 'compaction',
        status,
        title,
        content: '',
        ...(status === 'failed' && message.error ? { detail: message.error } : {}),
        tokensBefore: message.tokensBefore,
        tokensAfter: message.tokensAfter,
        summaryTokens: message.summaryTokens,
        durationMs: message.durationMs,
        messagesBefore: message.messagesBefore,
        messagesAfter: message.messagesAfter,
        stepsBefore: message.stepsBefore,
        stepsAfter: message.stepsAfter,
        turnId,
        createdAtMs: timestamp,
        updatedAtMs: timestamp,
      });
      return;
    }
    if (message.kind === 'context_reset') {
      // Bunny's `/new-bunny` divider: a display row of its own, outside any Turn.
      transcript.upsert({
        id: `history:context-reset:${messageId}`,
        kind: 'context-reset',
        status: 'succeeded',
        content: bunnyContextResetText('divider'),
        createdAtMs: timestamp,
        updatedAtMs: timestamp,
      });
      return;
    }
    if (message.role === 'user') {
      userProjection.hydrate(message, messageId, turnId, timestamp);
      return;
    }
    const review = projectTuiReviewMessage(message);
    if (review) {
      transcript.upsert({
        id: `history:review:${turnId}`,
        kind: 'review',
        status: review.status,
        title: review.title,
        content: review.content,
        turnId,
        sourceMessageId: messageId,
        createdAtMs: timestamp,
        updatedAtMs: timestamp,
      });
      return;
    }
    if (message.parts?.length) {
      const parts = buildTuiMessageParts(message);
      parts.forEach((part, partIndex) => {
        const partId = part.id ?? `${partIndex + 1}`;
        if (part.type === 'thinking') {
          if (!part.content.trim()) return;
          transcript.upsert({
            id: `history:thinking:${messageId}:${partId}`,
            kind: 'thinking',
            status: 'succeeded',
            content: part.content,
            durationMs: part.durationMs,
            turnId,
            createdAtMs: timestamp,
            updatedAtMs: timestamp,
          });
          return;
        }
        if (part.type === 'tool') {
          toolProjection.hydrate(turnId, [part.toolCall], timestamp);
          return;
        }
        const content = part.content.trim();
        if (!content) return;
        const hasLaterVisiblePart = parts
          .slice(partIndex + 1)
          .some((later) => later.type !== 'tool' || !isQuestionnaireTool(later.toolCall.name));
        transcript.upsert({
          id: `history:assistant:${messageId}:${partId}`,
          kind: hasLaterVisiblePart ? 'assistant-preamble' : 'assistant',
          status: 'succeeded',
          content: part.content,
          turnId,
          createdAtMs: timestamp,
          updatedAtMs: timestamp,
        });
      });
      return;
    }
    const assistantContent = message.content?.trim() ?? '';
    if (message.thinking?.trim()) {
      transcript.upsert({
        id: `history:thinking:${messageId}`,
        kind: 'thinking',
        status: 'succeeded',
        content: message.thinking,
        ...(message.thinkingDurationMs !== undefined
          ? { durationMs: message.thinkingDurationMs }
          : {}),
        turnId,
        createdAtMs: timestamp,
      });
    }
    if (assistantContent) {
      const hasVisibleToolCall = message.toolCalls?.some(
        (toolCall) => !isQuestionnaireTool(toolCall.name),
      );
      transcript.upsert({
        id: `history:assistant:${messageId}`,
        kind: hasVisibleToolCall ? 'assistant-preamble' : 'assistant',
        status: 'succeeded',
        content: message.content ?? '',
        turnId,
        createdAtMs: timestamp,
        updatedAtMs: timestamp,
      });
    }
    if (message.toolCalls) toolProjection.hydrate(turnId, message.toolCalls, timestamp);
  });
}

function parseDurableSystemEvent(
  content: string | undefined,
): { eventType: string; data: Readonly<Record<string, unknown>> } | undefined {
  if (!content?.trim().startsWith('{')) return undefined;
  try {
    const value = JSON.parse(content) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Readonly<Record<string, unknown>>;
    if (typeof record.eventType !== 'string') return undefined;
    const data = { ...record };
    delete data.eventType;
    return { eventType: record.eventType, data };
  } catch {
    return undefined;
  }
}

function isCompactionMessage(message: TuiMessage): boolean {
  return (
    message.kind === 'compaction_start' ||
    message.kind === 'compaction' ||
    message.kind === 'compaction_failed'
  );
}

interface ThinkerSubtaskLike {
  readonly title?: unknown;
  readonly status?: unknown;
  readonly isStage?: unknown;
  readonly parentId?: unknown;
  readonly progressPct?: unknown;
  readonly done?: unknown;
}

export function formatThinkerTranscriptEntry(
  raw: Readonly<Record<string, unknown>>,
  options?: { readonly kind?: string },
): { readonly title: string; readonly content: string } {
  const kind = options?.kind;
  const mode = typeof raw.mode === 'string' ? raw.mode : undefined;
  const topology = typeof raw.topology === 'string' ? raw.topology : undefined;
  const rawSubtasks = Array.isArray(raw.subtasks) ? (raw.subtasks as readonly ThinkerSubtaskLike[]) : [];
  const stages = rawSubtasks.filter(
    (s) => s && typeof s === 'object' && (s.isStage === true || !s.parentId),
  );
  const steps = rawSubtasks.filter(
    (s) => s && typeof s === 'object' && s.isStage !== true && Boolean(s.parentId),
  );
  const stagesDone = stages.filter((s) => s.status === 'done' || s.done === true).length;
  const stepsDone = steps.filter((s) => s.status === 'done' || s.done === true).length;

  const heading =
    kind === 'context_rewrite'
      ? `Context structured (${mode ?? 'living'}/${topology ?? 'nested_graph'})`
      : kind === 'stage_plan'
        ? 'Stage plan ready'
        : stages.length > 0 && stagesDone === stages.length
          ? 'Plan completed'
          : 'Progress updated';

  const countParts: string[] = [];
  if (stages.length > 0) countParts.push(`Stages ${stagesDone}/${stages.length}`);
  if (steps.length > 0) countParts.push(`Steps ${stepsDone}/${steps.length} done`);
  const title = countParts.length > 0 ? `${heading} · ${countParts.join(' · ')}` : heading;

  const lines: string[] = [];
  if (stages.length > 0) {
    const stageSummary = stages
      .map((s) => {
        const icon =
          s.status === 'done' || s.done === true
            ? '✓'
            : s.status === 'in_progress'
              ? '●'
              : s.status === 'blocked'
                ? '!'
                : '○';
        const pct =
          typeof s.progressPct === 'number' && Number.isFinite(s.progressPct)
            ? ` ${Math.round(s.progressPct)}%`
            : '';
        const name = typeof s.title === 'string' ? s.title.trim() : '';
        return name ? `${icon} ${name}${pct}` : '';
      })
      .filter(Boolean)
      .join('  ·  ');
    if (stageSummary) lines.push(stageSummary);
  }

  const guidance =
    typeof raw.stageGuidance === 'string' && raw.stageGuidance.trim()
      ? raw.stageGuidance.trim()
      : undefined;
  if (guidance) {
    lines.push(`→ ${guidance}`);
  }

  if (kind === 'stage_plan' && Array.isArray(raw.outOfScope)) {
    const avoid = raw.outOfScope
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .slice(0, 4);
    if (avoid.length > 0) {
      lines.push(`Avoid: ${avoid.join(' · ')}`);
    }
  }

  return { title, content: lines.join('\n') };
}
