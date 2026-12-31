import type { TuiToolCall } from '../../../runtime/port.js';
import {
  TUI_ADVISOR_REVIEW_TOOL_NAME,
  TUI_ADVISOR_TOOL_NAME,
} from '../../../runtime/stream-events.js';
import type { TranscriptCellStatus } from '../../transcript/model.js';
import type { TranscriptStore } from '../../transcript/store.js';
import { isExplicitBackgroundBashToolPayload } from '../../transcript/tool-evidence.js';
import { boundToolText, mergeToolDetail, retainedToolText } from './tool-payload-budget.js';

export interface LiveAdvisorSummaryContext {
  readonly modelId?: string;
  readonly usedTokens?: number;
}

export class TuiToolProjection {
  constructor(
    private readonly transcript: TranscriptStore,
    private readonly readLiveAdvisorContext?: () => LiveAdvisorSummaryContext | undefined,
  ) {}

  applyLive(
    turnId: string,
    toolCalls: readonly TuiToolCall[],
    timestamp: number,
    onNewActivity: () => void,
  ): void {
    const visibleToolCalls = toolCalls.filter((toolCall) => isVisibleTool(toolCall.name));
    if (visibleToolCalls.length === 0) return;
    const hasNewTool = this.upsert(turnId, visibleToolCalls, timestamp);
    if (hasNewTool) onNewActivity();
  }

  hydrate(turnId: string, toolCalls: readonly TuiToolCall[], timestamp: number): void {
    this.upsert(turnId, toolCalls, timestamp);
  }

  private upsert(turnId: string, toolCalls: readonly TuiToolCall[], timestamp: number): boolean {
    let hasNewTool = false;
    toolCalls.forEach((toolCall, index) => {
      if (!isVisibleTool(toolCall.name)) return;
      const id = toolCellId(turnId, toolCall, index);
      const existing = this.transcript.get(id);
      const isAdvisorCall = isAdvisorToolName(toolCall.name);
      const rawStatus = toTranscriptToolStatus(toolCall.status, toolCall.error);
      const suppressRunningReceiptDetail =
        isAdvisorCall && rawStatus === 'running' && isAdvisorStartedReceiptPayload(toolCall.output);
      const outputText =
        toolCall.output !== undefined && !suppressRunningReceiptDetail
          ? formatToolResultValue(toolCall.output)
          : '';
      const errorText = toolCall.error !== undefined ? formatToolResultValue(toolCall.error) : '';
      const { status, detailText } = resolveTranscriptToolOutcome(
        toolCall.status,
        toolCall.error,
        outputText,
        errorText,
      );
      const structuredPreview = resolveStructuredPreview(
        toolCall.structuredPreview,
        existing?.structuredPreview,
        status,
      );
      const content =
        toolCall.input === undefined
          ? retainedToolText(
              existing?.content ?? '',
              existing?.toolPayloadBudget?.contentOriginalBytes,
            )
          : boundToolText(
              toolCall.name === 'show_widget'
                ? formatShowWidgetTextCard(toolCall.input)
                : formatToolValue(toolCall.input),
            );
      const detail = mergeToolDetail(
        retainedToolText(existing?.detail ?? '', existing?.toolPayloadBudget?.detailOriginalBytes),
        detailText,
        status,
      );
      const toolErrorCode =
        status === 'cancelled'
          ? undefined
          : (extractToolErrorCode(toolCall.output ?? toolCall.error) ?? existing?.toolErrorCode);
      const toolSummary = resolveToolSummary(
        toolCall,
        status,
        existing?.toolSummary,
        isAdvisorCall && status === 'running' ? this.readLiveAdvisorContext?.() : undefined,
        isAdvisorCall && status === 'running' ? this.countPriorAdvisorSteps(id) : 0,
      );
      const toolPayloadBudget =
        existing?.toolPayloadBudget || content.truncated || detail.truncated
          ? {
              contentOriginalBytes: content.originalBytes,
              detailOriginalBytes: detail.originalBytes,
            }
          : undefined;
      if (!existing && isExplicitBackgroundBashToolPayload(toolCall.name, content.text)) {
        return;
      }
      if (!existing) hasNewTool = true;
      this.transcript.upsert({
        id,
        ...(existing
          ? {}
          : {
              kind: 'tool' as const,
              turnId,
              createdAtMs: timestamp,
            }),
        status,
        title: toolCall.name,
        content: content.text,
        detail: detail.text,
        ...(toolCall.id ? { toolCallId: toolCall.id } : {}),
        ...(toolErrorCode ? { toolErrorCode } : {}),
        ...(toolCall.parentToolCallId !== undefined
          ? { parentToolCallId: toolCall.parentToolCallId }
          : {}),
        ...(toolSummary ? { toolSummary } : {}),
        ...(toolPayloadBudget ? { toolPayloadBudget } : {}),
        ...(toolCall.durationMs !== undefined ? { durationMs: toolCall.durationMs } : {}),
        ...(structuredPreview ? { structuredPreview } : {}),
        updatedAtMs: timestamp,
      });
      this.placeBeforeQuestion(id, turnId, timestamp);
    });
    return hasNewTool;
  }

  private countPriorAdvisorSteps(excludeCellId: string): number {
    let steps = 0;
    for (const cell of this.transcript.snapshot()) {
      if (cell.id === excludeCellId) continue;
      if (cell.kind === 'tool' && !cell.parentToolCallId) {
        steps += 1;
      } else if (cell.kind === 'user') {
        steps += 1;
      }
    }
    return steps;
  }

  private placeBeforeQuestion(id: string, turnId: string, timestamp: number): void {
    const question = this.transcript.findTurnQuestion(turnId);
    if (question && timestamp < question.createdAtMs) {
      this.transcript.moveBefore(id, question.id);
    }
  }
}

function isAdvisorToolName(name: string): boolean {
  const normalized = name.trim().toLocaleLowerCase();
  return normalized === TUI_ADVISOR_TOOL_NAME || normalized === TUI_ADVISOR_REVIEW_TOOL_NAME;
}

function isAdvisorStartedReceiptPayload(output: unknown): boolean {
  const parsed = parseJson(output);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  const details = record.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return false;
  if ((details as Record<string, unknown>).status !== 'started') return false;
  return extractToolResultText(parsed, 0)?.trim() === undefined;
}

/** Format compact token counts for advisor summaries (e.g. `850`, `28.4k`, `1.05M`). */
export function formatCompactAdvisorTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '0';
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${millions >= 10 ? millions.toFixed(1) : millions.toFixed(2)}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    return `${thousands >= 100 ? String(Math.round(thousands)) : thousands.toFixed(1)}k`;
  }
  return String(Math.round(tokens));
}

function formatAdvisorPayloadSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1_024) return `${String(Math.round(bytes))} B`;
  if (bytes < 1_024 * 1_024) {
    const kb = bytes / 1_024;
    return `${kb >= 10 ? String(Math.round(kb)) : kb.toFixed(1)} KB`;
  }
  const mb = bytes / (1_024 * 1_024);
  return `${mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)} MB`;
}

/**
 * Advisor call summary shown inside `Consulting advisor (...)` / `Consulted advisor (...)`.
 * Before settlement: displays model + estimated tokens / KB size + forwarded msgs/steps.
 * After settlement: displays model + real input tokens (+ cache %) + output tokens + KB size.
 */
function resolveToolSummary(
  toolCall: TuiToolCall,
  status: TranscriptCellStatus,
  existingSummary: string | undefined,
  liveAdvisor: LiveAdvisorSummaryContext | undefined,
  priorSteps: number,
): string | undefined {
  if (!isAdvisorToolName(toolCall.name)) {
    return toolCall.advisor?.modelId?.trim() || undefined;
  }
  const facts = toolCall.advisor;
  const modelId =
    facts?.modelId?.trim() || (status === 'running' ? liveAdvisor?.modelId?.trim() : undefined);

  if (status === 'running') {
    const parts: string[] = [];
    if (modelId) parts.push(modelId);
    const estTokens =
      facts?.estimatedInputTokens !== undefined && facts.estimatedInputTokens > 0
        ? facts.estimatedInputTokens
        : liveAdvisor?.usedTokens !== undefined && liveAdvisor.usedTokens > 0
          ? liveAdvisor.usedTokens
          : undefined;
    if (estTokens !== undefined) {
      parts.push(`~${formatCompactAdvisorTokens(estTokens)} tok`);
    }
    if (facts?.payloadBytes !== undefined && facts.payloadBytes > 0) {
      parts.push(formatAdvisorPayloadSize(facts.payloadBytes));
    }
    if (facts?.steps !== undefined && facts.steps > 0) {
      parts.push(`${String(facts.steps)} ${facts.steps === 1 ? 'step' : 'steps'}`);
    } else if (facts?.messageCount !== undefined && facts.messageCount > 0) {
      parts.push(`${String(facts.messageCount)} ${facts.messageCount === 1 ? 'msg' : 'msgs'}`);
    } else if (priorSteps > 0) {
      parts.push(`${String(priorSteps)} ${priorSteps === 1 ? 'step' : 'steps'}`);
    }
    if (facts?.omittedMessages !== undefined && facts.omittedMessages > 0) {
      parts.push(`${String(facts.omittedMessages)} omitted`);
    }
    if (parts.length === 0) return existingSummary;
    // Keep an already-prepared runtime summary (which includes KB) if a bare running frame arrives later.
    if (
      existingSummary &&
      (!facts || (facts.payloadBytes === undefined && facts.estimatedInputTokens === undefined))
    ) {
      return existingSummary;
    }
    return parts.join(' · ');
  }

  if (!facts) return existingSummary;
  const parts: string[] = [];
  if (modelId) parts.push(modelId);
  if (facts.inputTokens !== undefined && facts.inputTokens > 0) {
    let inputPart = `${formatCompactAdvisorTokens(facts.inputTokens)} in`;
    if (facts.cacheReadTokens !== undefined && facts.cacheReadTokens > 0) {
      const pct = Math.min(100, Math.round((facts.cacheReadTokens / facts.inputTokens) * 100));
      inputPart += ` (${pct > 0 ? `${String(pct)}%` : '<1%'} cache)`;
    }
    parts.push(inputPart);
    if (facts.outputTokens !== undefined && facts.outputTokens > 0) {
      parts.push(`${formatCompactAdvisorTokens(facts.outputTokens)} out`);
    }
  } else if (facts.estimatedInputTokens !== undefined && facts.estimatedInputTokens > 0) {
    parts.push(`~${formatCompactAdvisorTokens(facts.estimatedInputTokens)} tok`);
  }
  if (facts.payloadBytes !== undefined && facts.payloadBytes > 0) {
    parts.push(formatAdvisorPayloadSize(facts.payloadBytes));
  }
  if (facts.omittedMessages !== undefined && facts.omittedMessages > 0) {
    parts.push(`${String(facts.omittedMessages)} omitted`);
  }
  return parts.length > 0 ? parts.join(' · ') : existingSummary;
}

function resolveStructuredPreview(
  incoming: TuiToolCall['structuredPreview'],
  current: TuiToolCall['structuredPreview'],
  status: TranscriptCellStatus,
): TuiToolCall['structuredPreview'] {
  const preview = incoming ?? current;
  if (!preview) return undefined;
  if (status === 'succeeded') return { ...preview, state: 'applied' };
  if (status === 'failed' || status === 'cancelled') return { ...preview, state: 'not-applied' };
  return preview;
}

export function isQuestionnaireTool(name: string): boolean {
  const segments = name
    .trim()
    .toLocaleLowerCase()
    .split(/[^a-z0-9]+/gu)
    .filter(Boolean);
  const terminalNames = [1, 2, 3].map((count) => segments.slice(-count).join(''));
  return terminalNames.some(
    (candidate) => candidate === 'askuser' || candidate === 'askuserquestion',
  );
}

/** 终端里不渲染 GenUI 卡片：只显示标题和结论（summary），不显示 HTML 源码。 */
function formatShowWidgetTextCard(input: unknown): string {
  const record =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const title = typeof record.title === 'string' ? record.title : '';
  const summary = typeof record.summary === 'string' ? record.summary : '';
  return [title, summary].filter(Boolean).join('\n');
}

function isVisibleTool(name: string): boolean {
  if (isQuestionnaireTool(name)) return false;
  if (name === 'read_widget_guide') return false;
  return !isTodoWriteTool(name);
}

function isTodoWriteTool(name: string): boolean {
  const normalized = name.trim().toLocaleLowerCase();
  const segments = normalized.split(/[^a-z0-9]+/gu).filter(Boolean);
  const terminalName = segments.slice(-2).join('');
  return (
    normalized.replace(/[^a-z0-9]/gu, '') === 'todowrite' ||
    segments.at(-1) === 'todowrite' ||
    terminalName === 'todowrite'
  );
}

function toolCellId(turnId: string, toolCall: TuiToolCall, index: number): string {
  return `tool:${turnId}:${toolCall.id ?? `${toolCall.name}:${index}`}`;
}

const HARNESS_ABORT_BLOCK_PATTERN =
  /(?:^|\r?\n)<harness>\r?\n\[error\]\s+Tool\s+\S+\s+was\s+aborted\r?\n<\/harness>\s*$/iu;
const PLAIN_TOOL_ABORT_PATTERN =
  /^(?:(?:cancelled:\s*)?(?:(?:This|The)\s+)?operation\s+(?:was\s+)?aborted\.?|Tool\s+\S+\s+was\s+aborted\.?)$/iu;

function resolveTranscriptToolOutcome(
  rawStatus: string | number | undefined,
  error: unknown,
  outputText: string,
  errorText: string,
): { readonly status: TranscriptCellStatus; readonly detailText: string } {
  const baseStatus = toTranscriptToolStatus(rawStatus, error);
  const combinedResultText = outputText || errorText;
  if (baseStatus === 'cancelled') {
    return { status: 'cancelled', detailText: stripAbortedToolNoise(combinedResultText) };
  }
  if (baseStatus === 'failed') {
    const outputAborted = isAbortedToolPayload(outputText);
    const errorAborted = isAbortedToolPayload(errorText);
    if (outputAborted || errorAborted) {
      return {
        status: 'cancelled',
        detailText: outputText
          ? stripAbortedToolNoise(outputText)
          : stripAbortedToolNoise(errorText),
      };
    }
  }
  return { status: baseStatus, detailText: combinedResultText };
}

function isAbortedToolPayload(text: string): boolean {
  if (!text) return false;
  return HARNESS_ABORT_BLOCK_PATTERN.test(text) || PLAIN_TOOL_ABORT_PATTERN.test(text.trim());
}

function stripAbortedToolNoise(text: string): string {
  const stripped = text.replace(HARNESS_ABORT_BLOCK_PATTERN, '').trim();
  return PLAIN_TOOL_ABORT_PATTERN.test(stripped) ? '' : stripped;
}

function toTranscriptToolStatus(
  status: string | number | undefined,
  error: unknown,
): TranscriptCellStatus {
  if (status === 'cancelled' || status === 'aborted' || status === 'interrupted') {
    return 'cancelled';
  }
  if (error !== undefined && error !== null && error !== '') return 'failed';
  if (
    status === 2 ||
    status === '2' ||
    status === 'completed' ||
    status === 'complete' ||
    status === 'done' ||
    status === 'finished' ||
    status === 'succeeded' ||
    status === 'success'
  ) {
    return 'succeeded';
  }
  if (status === 3 || status === '3' || status === 'failed' || status === 'error') return 'failed';
  return 'running';
}

function formatToolValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatToolResultValue(value: unknown): string {
  const parsed = parseJson(value);
  const text = extractToolResultText(parsed, 0);
  return text?.trim() || formatToolValue(parsed);
}

function extractToolErrorCode(value: unknown): string | undefined {
  const parsed = parseJson(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Readonly<Record<string, unknown>>;
  const details = record.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const detailRecord = details as Readonly<Record<string, unknown>>;
  const code = detailRecord.error_code ?? detailRecord.errorCode;
  return typeof code === 'string' && code.trim() ? code.trim() : undefined;
}

function extractToolResultText(value: unknown, depth: number): string | undefined {
  if (depth > 3 || value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const blocks = value.flatMap((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const record = item as Readonly<Record<string, unknown>>;
      const type = typeof record.type === 'string' ? record.type : undefined;
      return (type === undefined || type === 'text') && typeof record.text === 'string'
        ? [record.text]
        : [];
    });
    return blocks.length > 0 ? blocks.join('\n') : undefined;
  }
  if (typeof value !== 'object') return undefined;

  const record = value as Readonly<Record<string, unknown>>;
  for (const key of ['text', 'message'] as const) {
    if (typeof record[key] === 'string' && record[key].trim()) return record[key];
  }
  for (const key of ['content', 'output', 'result'] as const) {
    const nested = extractToolResultText(record[key], depth + 1);
    if (nested?.trim()) return nested;
  }
  return undefined;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}
