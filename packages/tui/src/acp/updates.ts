import type * as acp from '@agentclientprotocol/sdk';

import {
  buildTuiMessageParts,
  type TuiMessage,
  type TuiStreamEvent,
  type TuiToolCall,
} from '../runtime/stream-events.js';
import type { TuiStructuredPreviewBlock } from '../types/runtime-models.js';
import { isTuiAcpAbsolutePath } from './paths.js';

export function projectTuiAcpHistoryMessage(
  message: TuiMessage,
  projector: TuiAcpUpdateProjector,
): acp.SessionUpdate[] {
  if (message.role === 'user') {
    return buildTuiMessageParts(message).flatMap((part): acp.SessionUpdate[] =>
      part.type === 'text'
        ? [
            {
              sessionUpdate: 'user_message_chunk',
              ...(message.id ? { messageId: message.id } : {}),
              content: { type: 'text', text: part.content },
            },
          ]
        : [],
    );
  }
  return projector.project({ type: 'message', message });
}

interface AnonymousToolCall {
  readonly toolCallId: string;
  readonly name: string;
  readonly parentToolCallId?: string;
  readonly identityKey?: string;
}

export class TuiAcpUpdateProjector {
  private readonly toolIds = new Map<string, string>();
  /** Open calls that arrived without an id, by the synthetic id given to them. */
  private readonly anonymousToolCalls = new Map<string, AnonymousToolCall>();
  private readonly anonymousToolCallIdsByIdentity = new Map<string, string>();
  private readonly completedToolIds = new Set<string>();
  private readonly streamedLengths = new Map<string, { thinking: number; text: number }>();
  private readonly completedMessageIds = new Set<string>();
  private managedPlanByStructurer = false;
  private nextAnonymousToolId = 1;

  project(event: TuiStreamEvent): acp.SessionUpdate[] {
    if (event.type === 'generic') return this.projectGeneric(event);
    if (event.type === 'message') return this.projectMessage(event.message);
    if (event.type === 'messages-replaced') {
      return event.messages.flatMap((message) => this.projectMessage(message));
    }
    if (event.type !== 'delta') return [];
    const updates: acp.SessionUpdate[] = [];
    if (event.messageId && (event.thinking || event.content)) {
      const lengths = this.streamedLengths.get(event.messageId) ?? {
        thinking: 0,
        text: 0,
      };
      lengths.thinking += event.thinking?.length ?? 0;
      lengths.text += event.content?.length ?? 0;
      this.streamedLengths.set(event.messageId, lengths);
    }
    if (event.thinking) {
      updates.push({
        sessionUpdate: 'agent_thought_chunk',
        ...(event.messageId ? { messageId: event.messageId } : {}),
        content: { type: 'text', text: event.thinking },
      });
    }
    if (event.content) {
      updates.push({
        sessionUpdate: 'agent_message_chunk',
        ...(event.messageId ? { messageId: event.messageId } : {}),
        content: { type: 'text', text: event.content },
      });
    }
    for (const tool of event.toolCalls ?? []) {
      const update = this.projectTool(tool);
      if (update) updates.push(update);
    }
    return updates;
  }

  private projectGeneric(
    event: Extract<TuiStreamEvent, { type: 'generic' }>,
  ): acp.SessionUpdate[] {
    if (event.eventType === 'context_rewrite') {
      const rw = readAcpRecord(event.data.contextRewrite ?? event.data);
      const planUpdate = rw ? projectContextRewritePlanUpdate(rw) : undefined;
      if (planUpdate) {
        this.managedPlanByStructurer = true;
        return [planUpdate];
      }
      if (rw && Array.isArray(rw.subtasks) && rw.subtasks.length === 0) {
        this.managedPlanByStructurer = false;
      }
      return [];
    }
    if (event.eventType === 'todo_updated') {
      if (this.managedPlanByStructurer) return [];
      const planUpdate = projectRawTodoPlanUpdate(event.data.todos);
      return planUpdate ? [planUpdate] : [];
    }
    if (event.eventType !== 'model_replacement') return [];
    const text = formatAcpModelReplacement(event.data);
    if (!text) return [];
    return [
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    ];
  }

  private projectMessage(
    message: Extract<TuiStreamEvent, { type: 'message' }>['message'],
  ): acp.SessionUpdate[] {
    const planUpdates: acp.SessionUpdate[] = [];
    if (message.contextRewrite?.subtasks && message.contextRewrite.subtasks.length > 0) {
      const planUpdate = projectContextRewritePlanUpdate(
        message.contextRewrite as Readonly<Record<string, unknown>>,
      );
      if (planUpdate) {
        this.managedPlanByStructurer = true;
        planUpdates.push(planUpdate);
      }
    }
    if (message.role !== 'assistant') return planUpdates;
    if (message.id && this.completedMessageIds.has(message.id)) return planUpdates;
    const remaining = (message.id && this.streamedLengths.get(message.id)) || {
      thinking: 0,
      text: 0,
    };
    if (message.id) {
      this.completedMessageIds.add(message.id);
      this.streamedLengths.delete(message.id);
    }
    const contentUpdates = buildTuiMessageParts(message).flatMap((part): acp.SessionUpdate[] => {
      if (part.type === 'thinking' || part.type === 'text') {
        // Each stream is append-only. A snapshot can split its prefix across several parts.
        const skip = Math.min(remaining[part.type], part.content.length);
        remaining[part.type] -= skip;
        const text = part.content.slice(skip);
        if (!text) return [];
        return [
          {
            sessionUpdate: part.type === 'thinking' ? 'agent_thought_chunk' : 'agent_message_chunk',
            ...(message.id ? { messageId: message.id } : {}),
            content: { type: 'text', text },
          },
        ];
      }
      const update = this.projectTool(part.toolCall);
      return update ? [update] : [];
    });
    return [...planUpdates, ...contentUpdates];
  }

  private projectTool(tool: TuiToolCall): acp.SessionUpdate | undefined {
    if (tool.id && this.completedToolIds.has(tool.id)) return undefined;
    // A streaming delta arrives BEFORE the tool's arguments are assembled: it
    // carries the id but no input, so emitting it would register the call
    // bare on the wire and the context would ride a later tool_call_update
    // that ring-style UIs never read (incident 2026-11-15: kagero's run ring
    // showed `bash` with no command for the whole live run). Wait for the
    // execution start/end emissions, which always carry the assembled input;
    // terminal outcomes without input still surface (they cannot be superseded).
    if (
      tool.input === undefined &&
      tool.id !== undefined &&
      tool.status !== 'completed' &&
      tool.status !== 'failed'
    ) {
      return undefined;
    }
    const status = toolStatus(tool.status);
    const content = toolContent(tool);
    const locations = toolLocations(tool);
    const rawOutput = tool.output ?? (tool.error === undefined ? undefined : { error: tool.error });
    const meta = toolMeta(tool);
    const start = (toolCallId: string) =>
      compact({
        sessionUpdate: 'tool_call' as const,
        toolCallId,
        title: tool.name,
        name: tool.name,
        kind: tuiAcpToolKind(tool.name),
        status,
        rawInput: tool.input,
        rawOutput,
        content,
        locations,
        ...(meta.size > 0 ? { _meta: Object.fromEntries(meta) } : {}),
      });
    const update = (toolCallId: string) =>
      compact({
        sessionUpdate: 'tool_call_update' as const,
        toolCallId,
        status,
        rawInput: tool.input,
        rawOutput,
        content,
        locations,
        ...(meta.size > 0 ? { _meta: Object.fromEntries(meta) } : {}),
      });

    if (!tool.id) {
      const resolved = this.resolveAnonymousTool(tool, status);
      if (!resolved.existing) return start(resolved.toolCallId);
      if (isTerminalToolStatus(status)) this.forgetAnonymousTool(resolved.toolCallId);
      return update(resolved.toolCallId);
    }

    const key = `id:${tool.id}`;
    const existingId = this.toolIds.get(key);
    const toolCallId = existingId ?? tool.id;
    if (!existingId) {
      if (isTerminalToolStatus(status)) {
        this.completedToolIds.add(tool.id);
      } else {
        this.toolIds.set(key, toolCallId);
      }
      return start(toolCallId);
    }

    if (isTerminalToolStatus(status)) {
      this.toolIds.delete(key);
      this.completedToolIds.add(tool.id);
    }
    return update(toolCallId);
  }

  /**
   * A call without an id cannot be told apart by name alone: two parallel
   * calls to one tool would share a toolCallId. A later event belongs to an
   * open call when parent, name and input all match. A settling event that
   * carries no input (or a changed one) still matches when exactly one open
   * call has that parent and name; with several, it is a call of its own.
   */
  private resolveAnonymousTool(
    tool: TuiToolCall,
    status: acp.ToolCallStatus | undefined,
  ): { toolCallId: string; existing: boolean } {
    const identityKey = anonymousToolIdentity(tool);
    if (identityKey !== undefined) {
      const existingId = this.anonymousToolCallIdsByIdentity.get(identityKey);
      if (existingId) return { toolCallId: existingId, existing: true };
    }

    if (isTerminalToolStatus(status) || hasAnonymousToolUpdatePayload(tool)) {
      const candidates = [...this.anonymousToolCalls.values()].filter(
        (candidate) =>
          candidate.name === tool.name && candidate.parentToolCallId === tool.parentToolCallId,
      );
      const [candidate] = candidates;
      if (candidates.length === 1 && candidate) {
        return { toolCallId: candidate.toolCallId, existing: true };
      }
    }

    const toolCallId = `minimax-code-tool-${this.nextAnonymousToolId++}`;
    if (!isTerminalToolStatus(status)) {
      const candidate: AnonymousToolCall = {
        toolCallId,
        name: tool.name,
        ...(tool.parentToolCallId ? { parentToolCallId: tool.parentToolCallId } : {}),
        ...(identityKey !== undefined ? { identityKey } : {}),
      };
      this.anonymousToolCalls.set(toolCallId, candidate);
      if (identityKey !== undefined) {
        this.anonymousToolCallIdsByIdentity.set(identityKey, toolCallId);
      }
    }
    return { toolCallId, existing: false };
  }

  private forgetAnonymousTool(toolCallId: string): void {
    const candidate = this.anonymousToolCalls.get(toolCallId);
    if (!candidate) return;
    this.anonymousToolCalls.delete(toolCallId);
    if (
      candidate.identityKey &&
      this.anonymousToolCallIdsByIdentity.get(candidate.identityKey) === toolCallId
    ) {
      this.anonymousToolCallIdsByIdentity.delete(candidate.identityKey);
    }
  }
}

/**
 * Runtime replaced the requested model, so the client has to learn which model
 * actually answered this Turn.
 */
function formatAcpModelReplacement(data: Readonly<Record<string, unknown>>): string | undefined {
  const requested = formatAcpModelPair(data.requestedModel);
  const actual = formatAcpModelPair(data.actualModel);
  if (!requested || !actual) return undefined;
  const tier = readNonEmptyAcpString(data.tier);
  const reason = readNonEmptyAcpString(data.reason);
  const suffix = [tier, reason].filter((part): part is string => part !== undefined).join(': ');
  return `Model replacement: requested ${requested}, served by ${actual}${suffix ? ` (${suffix})` : ''}.`;
}

function formatAcpModelPair(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const providerId = readNonEmptyAcpString(record.providerId);
  const modelId = readNonEmptyAcpString(record.modelId);
  if (!providerId || !modelId) return undefined;
  return `${providerId}/${modelId}`;
}

function readNonEmptyAcpString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readAcpRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function mapAcpPlanStatus(raw: unknown): acp.PlanEntryStatus {
  if (raw === 'done' || raw === 'completed') return 'completed';
  if (raw === 'in_progress') return 'in_progress';
  return 'pending';
}

function mapAcpPlanPriority(
  status: string,
  isStage: boolean,
): acp.PlanEntryPriority {
  if (status === 'done' || status === 'completed') return 'low';
  if (isStage || status === 'in_progress' || status === 'blocked') return 'high';
  return 'medium';
}

function renderAcpProgressBar(progressPct: number): string {
  const pct = Math.round(Math.max(0, Math.min(100, progressPct)) / 5) * 5;
  const cells = 8;
  const filled = Math.round((pct / 100) * cells);
  return `[${'█'.repeat(filled)}${'░'.repeat(cells - filled)} ${pct}%]`;
}

function projectContextRewritePlanUpdate(
  rw: Readonly<Record<string, unknown>>,
): acp.SessionUpdate | undefined {
  const rawSubtasks = Array.isArray(rw.subtasks) ? rw.subtasks : [];
  if (rawSubtasks.length === 0) return undefined;

  const entries: acp.PlanEntry[] = [];
  for (const item of rawSubtasks) {
    const rec = readAcpRecord(item);
    if (!rec) continue;
    const id = readNonEmptyAcpString(rec.id);
    const title = readNonEmptyAcpString(rec.title);
    if (!id || !title) continue;
    const rawStatus = readNonEmptyAcpString(rec.status) ?? 'todo';
    const parentId = readNonEmptyAcpString(rec.parentId);
    const isStage = rec.isStage === true || !parentId;
    const progressPct =
      typeof rec.progressPct === 'number' && Number.isFinite(rec.progressPct)
        ? Math.round(Math.max(0, Math.min(100, rec.progressPct)) / 5) * 5
        : undefined;
    const done =
      typeof rec.done === 'boolean' ? rec.done : rawStatus === 'done' || rawStatus === 'completed';

    const content =
      isStage && progressPct !== undefined
        ? `${renderAcpProgressBar(progressPct)} ${title}`
        : parentId
          ? `  ${done ? '✓' : '○'} ${title}`
          : title;

    const entryMeta: Record<string, unknown> = {
      id,
      isStage,
      ...(parentId ? { parentId } : {}),
      ...(progressPct !== undefined ? { progressPct } : {}),
      ...(!isStage ? { done } : {}),
      ...(rawStatus === 'blocked' ? { blocked: true } : {}),
    };

    entries.push({
      content,
      priority: mapAcpPlanPriority(rawStatus, isStage),
      status: mapAcpPlanStatus(rawStatus),
      _meta: entryMeta,
    });
  }

  if (entries.length === 0) return undefined;
  const outOfScope = Array.isArray(rw.outOfScope)
    ? rw.outOfScope.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : undefined;
  const stageGuidance = readNonEmptyAcpString(rw.stageGuidance);
  const planMeta: Record<string, unknown> = {
    source: 'context_structurer',
    ...(readNonEmptyAcpString(rw.structurerSessionId)
      ? { structurerSessionId: readNonEmptyAcpString(rw.structurerSessionId) }
      : {}),
    ...(readNonEmptyAcpString(rw.mode) ? { mode: readNonEmptyAcpString(rw.mode) } : {}),
    ...(readNonEmptyAcpString(rw.topology) ? { topology: readNonEmptyAcpString(rw.topology) } : {}),
    ...(outOfScope && outOfScope.length > 0 ? { outOfScope } : {}),
    ...(stageGuidance ? { stageGuidance } : {}),
  };

  return {
    sessionUpdate: 'plan',
    entries,
    _meta: planMeta,
  };
}

function projectRawTodoPlanUpdate(rawTodos: unknown): acp.SessionUpdate | undefined {
  if (!Array.isArray(rawTodos) || rawTodos.length === 0) return undefined;
  const entries: acp.PlanEntry[] = [];
  for (const item of rawTodos) {
    const rec = readAcpRecord(item);
    if (!rec) continue;
    const content = readNonEmptyAcpString(rec.content);
    if (!content) continue;
    const rawStatus = readNonEmptyAcpString(rec.status) ?? 'pending';
    entries.push({
      content,
      priority: mapAcpPlanPriority(rawStatus, false),
      status: mapAcpPlanStatus(rawStatus),
    });
  }
  return entries.length > 0 ? { sessionUpdate: 'plan', entries } : undefined;
}

/**
 * §4 `decidedBy`: the permission mark rides the `_meta` of `tool_call` and
 * of every `tool_call_update` that carries it (in_progress and the final
 * completed/failed). No new session/update messages are introduced.
 */
function toolMeta(tool: TuiToolCall): Map<string, unknown> {
  const meta = new Map<string, unknown>();
  if (tool.parentToolCallId !== undefined) {
    meta.set('minimax-code/parentToolCallId', tool.parentToolCallId);
  }
  if (tool.permission !== undefined) {
    meta.set('minimax-code/permission', tool.permission);
  }
  return meta;
}

export function tuiAcpToolKind(name: string): acp.ToolKind {
  const normalized = name.toLowerCase();
  if (normalized.includes('read') || normalized.includes('view')) return 'read';
  if (normalized.includes('edit') || normalized.includes('write') || normalized.includes('patch')) {
    return 'edit';
  }
  if (normalized.includes('delete') || normalized.includes('remove')) return 'delete';
  if (normalized.includes('move') || normalized.includes('rename')) return 'move';
  if (normalized.includes('search') || normalized.includes('find') || normalized.includes('grep')) {
    return 'search';
  }
  if (normalized.includes('fetch') || normalized.includes('http') || normalized.includes('web')) {
    return 'fetch';
  }
  if (normalized.includes('think') || normalized.includes('plan')) return 'think';
  if (
    normalized.includes('shell') ||
    normalized.includes('bash') ||
    normalized.includes('terminal') ||
    normalized.includes('exec') ||
    normalized.includes('command')
  ) {
    return 'execute';
  }
  return 'other';
}

function toolStatus(status: TuiToolCall['status']): acp.ToolCallStatus | undefined {
  if (status === undefined) return undefined;
  const normalized = String(status).toLowerCase();
  if (normalized === 'pending') return 'pending';
  if (
    normalized === '1' ||
    normalized === 'started' ||
    normalized === 'running' ||
    normalized === 'in_progress'
  ) {
    return 'in_progress';
  }
  if (
    normalized === '2' ||
    normalized === 'completed' ||
    normalized === 'succeeded' ||
    normalized === 'success'
  ) {
    return 'completed';
  }
  if (normalized === '3' || normalized === 'failed' || normalized === 'error') return 'failed';
  return undefined;
}

function isTerminalToolStatus(status: acp.ToolCallStatus | undefined): boolean {
  return status === 'completed' || status === 'failed';
}

function hasAnonymousToolUpdatePayload(tool: TuiToolCall): boolean {
  return tool.output !== undefined || tool.error !== undefined || tool.durationMs !== undefined;
}

function anonymousToolIdentity(tool: TuiToolCall): string | undefined {
  const inputKey = stableSerialize(tool.input);
  if (inputKey === undefined) return undefined;
  return [tool.parentToolCallId ?? '', tool.name, inputKey].join('\u0000');
}

function stableSerialize(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item) ?? 'undefined').join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([key, entry]) => {
      const serialized = stableSerialize(entry);
      return serialized === undefined ? [] : [`${JSON.stringify(key)}:${serialized}`];
    });
  return `{${entries.join(',')}}`;
}

function toolContent(tool: TuiToolCall): acp.ToolCallContent[] | undefined {
  const blocks = tool.structuredPreview?.blocks.flatMap(projectPreviewBlock) ?? [];
  return blocks.length > 0 ? blocks : undefined;
}

function projectPreviewBlock(block: TuiStructuredPreviewBlock): acp.ToolCallContent[] {
  if (block.kind === 'diff' && block.path) {
    const texts = parseUnifiedDiff(block.diff);
    return [
      compact({
        type: 'diff' as const,
        path: block.path,
        oldText: texts.oldText,
        newText: texts.newText,
      }),
    ];
  }
  if (block.kind === 'file') {
    return [
      {
        type: 'content',
        content: { type: 'text', text: block.content },
      },
    ];
  }
  if (block.kind === 'summary') {
    return [
      {
        type: 'content',
        content: { type: 'text', text: block.message },
      },
    ];
  }
  return [];
}

function toolLocations(tool: TuiToolCall): acp.ToolCallLocation[] | undefined {
  const paths = new Set<string>();
  for (const block of tool.structuredPreview?.blocks ?? []) {
    if (block.path && isTuiAcpAbsolutePath(block.path)) paths.add(block.path);
  }
  for (const inputPath of readInputPaths(tool.input)) {
    if (isTuiAcpAbsolutePath(inputPath)) paths.add(inputPath);
  }
  return paths.size > 0 ? [...paths].map((path) => ({ path })) : undefined;
}

function readInputPaths(input: unknown): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  const record = input as Record<string, unknown>;
  return ['path', 'filePath', 'file_path'].flatMap((key) =>
    typeof record[key] === 'string' ? [record[key]] : [],
  );
}

function parseUnifiedDiff(diff: string): { oldText?: string; newText: string } {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@') || line.startsWith('--- ') || line.startsWith('+++ ')) continue;
    if (line.startsWith('-')) oldLines.push(line.slice(1));
    else if (line.startsWith('+')) newLines.push(line.slice(1));
    else {
      const content = line.startsWith(' ') ? line.slice(1) : line;
      oldLines.push(content);
      newLines.push(content);
    }
  }
  return {
    ...(oldLines.length > 0 ? { oldText: oldLines.join('\n') } : {}),
    newText: newLines.join('\n'),
  };
}

function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}
