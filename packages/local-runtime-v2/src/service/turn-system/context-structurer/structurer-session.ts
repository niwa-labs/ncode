import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  normalizeContext,
  streamSimple,
  type Api,
  type AssistantMessage,
  type Context,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type ToolCall,
} from '@earendil-works/pi-ai/compat';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type {
  ContextRewriteBlock,
  ContextRewriteMode,
  ContextRewriteSubtask,
  ContextRewriteTopology,
} from '@mavis/context-projection';
import { createLogger } from '@mavis/logging';
import { CHECKPOINT_SYSTEM_PROMPT } from '../compaction/algorithm/checkpoint-protocol.js';

import { replaceFileAtomically } from '../../../infra/file/jsonl.js';
import type { ContextStructurerConfig, StructurerEffort } from './config.js';
import {
  INIT_STAGE_PLAN_SPEC,
  STRUCTURER_TOPOLOGY_SPECS,
  UPDATE_STAGE_PROGRESS_SPEC,
  buildStructurerModeInstruction,
  extractMustKeepSteps,
  extractOutOfScope,
  extractStageTransition,
  extractStagesFromPlanOutput,
  extractSubtasksFromStructuredOutput,
  validateAndNormalizeStructurerPayload,
} from './schemas.js';

const log = createLogger('mcode:context-structurer');

export const STRUCTURER_SESSION_PURPOSE = 'context-structurer';
const MAX_SCHEMA_REPAIR_RETRIES = 2;

export interface StructurerPersistedState {
  readonly version: 1;
  readonly mainSessionId: string;
  readonly structurerSessionId: string;
  readonly mode: ContextRewriteMode;
  readonly topology: ContextRewriteTopology;
  /** Durable conversation history of the companion structurer session (preserves KV-cache). */
  readonly messages: readonly Message[];
  /** Number of main-session messages already ingested into the structurer session. */
  readonly lastIngestedMessageCount: number;
  /** Entry/message ID of the last ingested raw entry in the main session. */
  readonly lastIngestedEntryId: string | null;
  /** Entry/message ID of the last entry compacted by a full context rewrite. */
  readonly lastRewrittenEntryId?: string | null;
  /** Entry/message ID of the most recent user message for which a stage plan was created. */
  readonly lastPlannedUserEntryId?: string | null;
  /** Number of genuine non-rewrite user messages present when the stage plan was created. */
  readonly plannedUserMessageCount?: number;
  /** Normalized SHA-256 prefix of the user prompt for which the stage plan was created. */
  readonly lastPlannedUserPromptHash?: string | null;
  /** Whether the initial stage plan has been established via `init_stage_plan`. */
  readonly stagePlanInitialized?: boolean;
  /** Out-of-scope guardrails generated from the literal user request. */
  readonly outOfScope?: readonly string[];
  /** Latest optional next-stage transition nudge for Worker #1. */
  readonly stageGuidance?: string;
  /** Accumulated structured blocks (1 item in `living` mode; 1..K items in `shelf` mode). */
  readonly blocks: readonly ContextRewriteBlock[];
  /** Normalized subtasks extracted from the latest structured output for TUI display. */
  readonly subtasks: readonly ContextRewriteSubtask[];
  /** Latest step IDs recommended to stay verbatim in `r2` retention. */
  readonly mustKeepSteps: readonly string[];
  readonly flushCount: number;
  readonly shelfBlocksSinceMerge: number;
  readonly rolloverCount: number;
  readonly usedTokens: number;
  readonly systemTokens?: number;
  readonly toolsTokens?: number;
  readonly contextWindowTokens: number;
  readonly modelId?: string;
  readonly effort?: StructurerEffort;
  readonly updatedAtMs: number;
}

export interface StructurerSessionLinkHost {
  /** Ensures or retrieves the hidden child SessionRecord (`visibility: 'hidden'`, `purpose: 'context-structurer'`). */
  ensureHiddenChildSession(input: {
    readonly parentSessionId: string;
    readonly workspaceDir?: string;
    readonly modelId?: string;
  }): Promise<string>;
}

export interface StructurerLlmCallEnv {
  readonly model: Model<Api>;
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly streamFn?: StreamFn;
  readonly auxiliaryPayloadTransform?: SimpleStreamOptions['onPayload'];
  readonly signal?: AbortSignal;
}

export interface StructurerBootstrapInput {
  readonly mainSessionId: string;
  readonly workspaceDir?: string;
  readonly config: ContextStructurerConfig;
  readonly originalPrompt: string;
  readonly firstUserEntryId: string | null;
  readonly userMessageCount?: number;
  readonly isFollowUp?: boolean;
  readonly priorDeltaText?: string;
  readonly currentTurnDeltaText?: string;
  readonly snapshotEntryId?: string;
  readonly snapshotMessageCount?: number;
  readonly llm: StructurerLlmCallEnv;
}

export interface StructurerStageUpdateInput {
  readonly mainSessionId: string;
  readonly workspaceDir?: string;
  readonly config: ContextStructurerConfig;
  readonly originalPrompt: string;
  readonly deltaText: string;
  readonly deltaStepRange: readonly [string, string];
  readonly snapshotMessageCount: number;
  readonly snapshotEntryId: string;
  readonly isTurnEnd?: boolean;
  readonly llm: StructurerLlmCallEnv;
}

export interface StructurerFlushInput {
  readonly mainSessionId: string;
  readonly workspaceDir?: string;
  readonly config: ContextStructurerConfig;
  readonly originalPrompt: string;
  readonly deltaText: string;
  readonly deltaStepRange: readonly [string, string];
  readonly snapshotMessageCount: number;
  readonly snapshotEntryId: string;
  readonly isTurnEnd?: boolean;
  readonly llm: StructurerLlmCallEnv;
}

export interface StructurerFlushResult {
  readonly state: StructurerPersistedState;
  readonly parsed: Readonly<Record<string, unknown>>;
  readonly latencyMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly rolledOver: boolean;
}

function sessionHash(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex');
}

const TOKENS_PER_IMAGE = 1500;

export function hashNormalizedPrompt(prompt: string): string {
  const normalized = prompt.trim().replace(/\s+/g, ' ');
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export function estimateMessageTokens(messages: readonly unknown[]): number {
  let chars = 0;
  let imageCount = 0;
  for (const m of messages) {
    const serialized = JSON.stringify(m, function (key, value) {
      if (this && typeof this === 'object') {
        const rec = this as Record<string, unknown>;
        if (rec.type === 'image' && key === 'data' && typeof value === 'string') {
          imageCount += 1;
          return '';
        }
        if (rec.type === 'image_url' && key === 'image_url') {
          imageCount += 1;
          return '';
        }
        if (rec.type === 'image' && key === 'source' && value && typeof value === 'object') {
          const src = value as Record<string, unknown>;
          if (typeof src.data === 'string') {
            imageCount += 1;
            return { ...src, data: '' };
          }
        }
      }
      return value;
    });
    if (serialized) chars += serialized.length;
  }
  return Math.ceil(chars / 3.8) + imageCount * TOKENS_PER_IMAGE;
}

function mapEffortToReasoning(effort: StructurerEffort): SimpleStreamOptions['reasoning'] {
  if (effort === 'minimal') return 'minimal';
  if (effort === 'low') return 'low';
  if (effort === 'high') return 'high';
  if (effort === 'xhigh') return 'xhigh';
  if (effort === 'max') return 'max';
  return 'medium';
}

function extractToolCallResult(
  assistant: AssistantMessage,
  expectedToolName: string,
): { readonly toolCall: ToolCall; readonly args: Record<string, unknown> } | undefined {
  for (const part of assistant.content) {
    if (part.type === 'toolCall' && part.name === expectedToolName && part.arguments && typeof part.arguments === 'object') {
      return { toolCall: part, args: part.arguments as Record<string, unknown> };
    }
  }
  // Fallback: any toolCall with object arguments
  for (const part of assistant.content) {
    if (part.type === 'toolCall' && part.arguments && typeof part.arguments === 'object') {
      return { toolCall: part, args: part.arguments as Record<string, unknown> };
    }
  }
  return undefined;
}

function parseJsonFallback(assistant: AssistantMessage): Record<string, unknown> | undefined {
  const text = assistant.content
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
    .trim();
  if (!text) return undefined;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(text);
  const candidate = fenced ? fenced[1]!.trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Manages durable hidden companion `context-structurer` child sessions.
 * Persists atomic state per main session so stop/restart restores both the
 * hidden session link and `lastIngestedEntryId` watermark without losing KV-cache.
 */
function toDurableTextAssistantMessage(
  assistant: AssistantMessage,
  parsed: Readonly<Record<string, unknown>>,
): AssistantMessage {
  return {
    ...assistant,
    content: [{ type: 'text', text: JSON.stringify(parsed) }],
    stopReason: 'stop',
  };
}

function sanitizePersistedStructurerHistory(messages: readonly Message[]): readonly Message[] {
  const out: Message[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'toolResult') continue;
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const hasToolCall = msg.content.some((p) => p && typeof p === 'object' && p.type === 'toolCall');
      if (hasToolCall) {
        const toolPart = msg.content.find(
          (p): p is ToolCall => p !== null && typeof p === 'object' && p.type === 'toolCall',
        );
        const text = toolPart?.arguments ? JSON.stringify(toolPart.arguments) : '{}';
        out.push({
          ...msg,
          content: [{ type: 'text', text }],
          stopReason: 'stop',
        });
        continue;
      }
    }
    out.push(msg);
  }
  return out;
}

export class ContextStructurerSessionManager {
  private readonly cache = new Map<string, StructurerPersistedState>();
  private readonly stateDir: string;
  private readonly sessionHost?: StructurerSessionLinkHost;

  constructor(
    stateDirOrOptions:
      | string
      | { readonly stateDir: string; readonly sessionLinkHost?: StructurerSessionLinkHost },
    sessionHost?: StructurerSessionLinkHost,
  ) {
    if (typeof stateDirOrOptions === 'string') {
      this.stateDir = stateDirOrOptions;
      this.sessionHost = sessionHost;
    } else {
      this.stateDir = stateDirOrOptions.stateDir;
      this.sessionHost = stateDirOrOptions.sessionLinkHost;
    }
  }

  private statePath(mainSessionId: string): string {
    return join(this.stateDir, sessionHash(mainSessionId), 'structurer-session.json');
  }

  async load(mainSessionId: string): Promise<StructurerPersistedState | undefined> {
    const cached = this.cache.get(mainSessionId);
    if (cached) return cached;
    try {
      const raw = await readFile(this.statePath(mainSessionId), 'utf8');
      const parsed = JSON.parse(raw) as StructurerPersistedState;
      if (parsed && parsed.version === 1 && typeof parsed.structurerSessionId === 'string') {
        const sanitized: StructurerPersistedState = {
          ...parsed,
          messages: sanitizePersistedStructurerHistory(parsed.messages ?? []),
        };
        this.cache.set(mainSessionId, sanitized);
        return sanitized;
      }
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      log.warn('failed to read persisted structurer state; starting fresh', {
        mainSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  getCached(mainSessionId: string): StructurerPersistedState | undefined {
    return this.cache.get(mainSessionId);
  }

  async save(state: StructurerPersistedState): Promise<void> {
    await replaceFileAtomically(this.statePath(state.mainSessionId), JSON.stringify(state));
    this.cache.set(state.mainSessionId, state);
  }

  private async resolveStructurerSessionId(
    existing: StructurerPersistedState | undefined,
    mainSessionId: string,
    workspaceDir: string | undefined,
    model: Model<Api>,
  ): Promise<string> {
    return (
      existing?.structurerSessionId ??
      (await this.sessionHost?.ensureHiddenChildSession({
        parentSessionId: mainSessionId,
        workspaceDir,
        modelId: `${model.provider}/${model.id}`,
      })) ??
      `mvs_struct_${randomUUID().replaceAll('-', '').slice(0, 24)}`
    );
  }

  private buildCompanionTools(topology: ContextRewriteTopology): readonly Tool[] {
    const spec = STRUCTURER_TOPOLOGY_SPECS[topology];
    return [
      {
        name: UPDATE_STAGE_PROGRESS_SPEC.toolName,
        description: UPDATE_STAGE_PROGRESS_SPEC.description,
        parameters: UPDATE_STAGE_PROGRESS_SPEC.parameters,
      },
      {
        name: spec.toolName,
        description: `Emit the structured working context (${spec.topology}).`,
        parameters: spec.parameters,
      },
    ];
  }

  private buildCompanionSystemPrompt(topology: ContextRewriteTopology): string {
    const spec = STRUCTURER_TOPOLOGY_SPECS[topology];
    return `${spec.systemPrompt}\n\n${UPDATE_STAGE_PROGRESS_SPEC.systemPrompt}`;
  }

  /**
   * Executes a single structurer LLM turn with strict-yet-adaptive schema validation
   * and up to `MAX_SCHEMA_REPAIR_RETRIES` (2) follow-up self-repair turns when the
   * model emits malformed or JSON-leaked arguments.
   */
  private async callStructurerWithSchemaRepair(params: {
    readonly llm: StructurerLlmCallEnv;
    readonly systemPrompt: string;
    readonly initialMessages: readonly Message[];
    readonly tools: Tool[];
    readonly expectedToolName: string;
    readonly maxTokens: number;
    readonly effort: StructurerEffort;
  }): Promise<{
    readonly assistant: AssistantMessage;
    readonly parsed: Record<string, unknown>;
    readonly nextMessages: Message[];
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly lastTurnUsedTokens: number;
    readonly systemTokens: number;
    readonly toolsTokens: number;
  }> {
    const callStream = params.llm.streamFn ?? streamSimple;
    const workingMessages: Message[] = [...params.initialMessages];
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    for (let attempt = 0; attempt <= MAX_SCHEMA_REPAIR_RETRIES; attempt += 1) {
      const context: Context = {
        systemPrompt: params.systemPrompt,
        messages: workingMessages,
        tools: params.tools,
      };
      const streamOpts: SimpleStreamOptions = {
        apiKey: params.llm.apiKey,
        headers: params.llm.headers,
        maxTokens: params.maxTokens,
        reasoning: mapEffortToReasoning(params.effort),
        signal: params.llm.signal,
        onPayload: (payload, model) => {
          const patched =
            payload && typeof payload === 'object'
              ? {
                  ...(payload as Record<string, unknown>),
                  tool_choice: { type: 'tool', name: params.expectedToolName },
                }
              : payload;
          return params.llm.auxiliaryPayloadTransform
            ? params.llm.auxiliaryPayloadTransform(patched, model)
            : patched;
        },
      };

      const normalized = normalizeContext(context);
      const stream = await callStream(params.llm.model, normalized, streamOpts);
      const assistant = await stream.result();
      const turnInputTokens =
        (assistant.usage?.input ?? 0) +
        (assistant.usage?.cacheRead ?? 0) +
        (assistant.usage?.cacheWrite ?? 0);
      const turnOutputTokens = assistant.usage?.output ?? 0;
      totalInputTokens += turnInputTokens;
      totalOutputTokens += turnOutputTokens;

      const extracted = extractToolCallResult(assistant, params.expectedToolName);
      const rawParsed = extracted?.args ?? parseJsonFallback(assistant);
      if (!rawParsed) {
        if (params.llm.signal?.aborted || assistant.stopReason === 'aborted') {
          throw new Error('This operation was aborted');
        }
        if (attempt < MAX_SCHEMA_REPAIR_RETRIES) {
          log.warn('context-structurer missing tool payload; requesting self-repair', {
            toolName: params.expectedToolName,
            attempt: attempt + 1,
            stopReason: assistant.stopReason,
          });
          workingMessages.push(
            toDurableTextAssistantMessage(assistant, {}),
            {
              role: 'user',
              content:
                `Your previous response did not produce a valid \`${params.expectedToolName}\` tool call payload ` +
                `(stopReason=${assistant.stopReason}). Call \`${params.expectedToolName}\` now with valid JSON arguments.`,
              timestamp: Date.now(),
            },
          );
          continue;
        }
        throw new Error(
          `context-structurer failed to produce ${params.expectedToolName} payload (stopReason=${assistant.stopReason})`,
        );
      }

      const validation = validateAndNormalizeStructurerPayload(params.expectedToolName, rawParsed);
      if (validation.ok) {
        // Store as plain JSON text (no toolCall/toolResult pair) so subsequent companion turns
        // switching tool_choice between `init_stage_plan`, `update_stage_progress`, and
        // `emit_context_*` never hit provider HTTP 400 orphan tool-id errors.
        const nextMessages: Message[] = [
          ...workingMessages,
          toDurableTextAssistantMessage(assistant, validation.value),
        ];
        return {
          assistant,
          parsed: validation.value,
          nextMessages,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          lastTurnUsedTokens: turnInputTokens + turnOutputTokens,
          systemTokens: Math.max(0, Math.ceil(params.systemPrompt.length / 4)),
          toolsTokens: Math.max(0, Math.ceil(JSON.stringify(params.tools).length / 4)),
        };
      }

      log.warn('context-structurer schema validation failed; requesting self-repair', {
        toolName: params.expectedToolName,
        attempt: attempt + 1,
        issuesCount: validation.issues.length,
        firstIssue: validation.issues[0]?.message,
      });

      if (attempt < MAX_SCHEMA_REPAIR_RETRIES) {
        workingMessages.push(
          toDurableTextAssistantMessage(assistant, rawParsed),
          {
            role: 'user',
            content: validation.errorText,
            timestamp: Date.now(),
          },
        );
        continue;
      }

      throw new Error(
        `context-structurer ${params.expectedToolName} schema validation failed after ${MAX_SCHEMA_REPAIR_RETRIES + 1} attempts:\n${validation.errorText}`,
      );
    }

    throw new Error(`context-structurer exhausted schema repair retries for ${params.expectedToolName}`);
  }

  /**
   * Call #1 of the companion session: exposes ONLY `init_stage_plan` at `bootstrapEffort`
   * (default `high`) to decompose the user request into 5%-step stages, boolean leaf steps,
   * and explicit `out_of_scope` guardrails before additional tools unlock on subsequent calls.
   */
  async bootstrapStagePlan(input: StructurerBootstrapInput): Promise<StructurerFlushResult> {
    const startedAt = Date.now();
    const contextWindowTokens = input.llm.model.contextWindow || 200_000;
    const existing = await this.load(input.mainSessionId);
    const structurerSessionId = await this.resolveStructurerSessionId(
      existing,
      input.mainSessionId,
      input.workspaceDir,
      input.llm.model,
    );

    const initTool: Tool = {
      name: INIT_STAGE_PLAN_SPEC.toolName,
      description: INIT_STAGE_PLAN_SPEC.description,
      parameters: INIT_STAGE_PLAN_SPEC.parameters,
    };

    const isFollowUp = input.isFollowUp === true && Boolean(existing && existing.messages.length > 0);
    let historyMessages: Message[] = isFollowUp && existing ? [...existing.messages] : [];
    let rolloverCount = existing?.rolloverCount ?? 0;
    let rolledOver = false;

    const userSections: string[] = [];
    if (input.priorDeltaText && input.priorDeltaText.trim().length > 0) {
      userSections.push(`## Prior Un-ingested Activity\n\n${input.priorDeltaText}`);
    }
    if (isFollowUp) {
      userSections.push(`## New User Follow-up Request\n\n${input.originalPrompt}`);
      if (input.currentTurnDeltaText && input.currentTurnDeltaText.trim().length > 0) {
        userSections.push(`## Initial Worker Activity\n\n${input.currentTurnDeltaText}`);
      }
      userSections.push(
        'The user submitted a new follow-up request in this session. Call `init_stage_plan` now: if the request genuinely warrants a plan, emit sequential stages (`progress_pct` in 5% increments, starting at 0), concise boolean child `steps` (`done: false`), and `out_of_scope` guardrails tailored to this request; if there is nothing meaningful to decompose, return `stages: []` and `out_of_scope: []`.',
      );
    } else {
      userSections.push('## Initial User Request', input.originalPrompt);
      if (input.currentTurnDeltaText && input.currentTurnDeltaText.trim().length > 0) {
        userSections.push(`## Initial Worker Activity\n\n${input.currentTurnDeltaText}`);
      }
      userSections.push(
        'Call `init_stage_plan` now: if the request genuinely warrants a plan, emit top-level stages (`progress_pct` in 5% increments, starting at 0), concise boolean child `steps` (`done: false`), and `out_of_scope` guardrails; if there is nothing meaningful to decompose, return `stages: []` and `out_of_scope: []`.',
      );
    }
    const userContent = userSections.join('\n\n');

    if (isFollowUp && existing) {
      const projectedTokens =
        (existing.usedTokens ?? estimateMessageTokens(historyMessages)) +
        Math.ceil(userContent.length / 3.8);
      if (
        (existing.blocks.length > 0 || existing.subtasks.length > 0) &&
        projectedTokens >= Math.floor(contextWindowTokens * input.config.selfRolloverRatio)
      ) {
        const rollover = await this.buildHybridRolloverSeed({
          llm: input.llm,
          effort: input.config.bootstrapEffort,
          history: historyMessages,
          originalPrompt: input.originalPrompt,
          mode: existing.mode,
          topology: existing.topology,
          flushCount: existing.flushCount,
          blocks: existing.blocks,
          subtasks: existing.subtasks,
          outOfScope: existing.outOfScope,
          stageGuidance: existing.stageGuidance,
        });
        historyMessages = [
          { role: 'user', content: rollover.seedContent, timestamp: Date.now() },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'Understood. Continuing session planning from this checkpoint.' }],
            api: input.llm.model.api,
            provider: input.llm.model.provider,
            model: input.llm.model.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp: Date.now(),
          },
        ];
        rolloverCount += 1;
        rolledOver = true;
        log.info('context-structurer self-rollover completed', {
          mainSessionId: input.mainSessionId,
          structurerSessionId,
          phase: 'init_stage_plan',
          rolloverCount,
          projectedTokens,
          contextWindowTokens,
          usedNativeSummary: rollover.usedNativeSummary,
          nativeSummaryChars: rollover.nativeSummaryChars,
        });
      }
    }

    const userMsg: Message = {
      role: 'user',
      content: userContent,
      timestamp: Date.now(),
    };
    const messagesForCall = [...historyMessages, userMsg];

    const callResult = await this.callStructurerWithSchemaRepair({
      llm: input.llm,
      systemPrompt: INIT_STAGE_PLAN_SPEC.systemPrompt,
      initialMessages: messagesForCall,
      tools: [initTool],
      expectedToolName: INIT_STAGE_PLAN_SPEC.toolName,
      maxTokens: 6_000,
      effort: input.config.bootstrapEffort,
    });
    const {
      parsed,
      nextMessages: nextHistory,
      inputTokens,
      outputTokens,
      lastTurnUsedTokens,
      systemTokens,
      toolsTokens,
    } = callResult;

    const { subtasks, outOfScope } = extractStagesFromPlanOutput(parsed);
    const usedTokens =
      lastTurnUsedTokens > 0 ? lastTurnUsedTokens : estimateMessageTokens(nextHistory);

    const nextState: StructurerPersistedState = {
      version: 1,
      mainSessionId: input.mainSessionId,
      structurerSessionId,
      mode: input.config.mode,
      topology: input.config.topology,
      messages: nextHistory,
      lastIngestedMessageCount:
        input.snapshotMessageCount ?? existing?.lastIngestedMessageCount ?? 0,
      lastIngestedEntryId:
        input.snapshotEntryId ?? input.firstUserEntryId ?? existing?.lastIngestedEntryId ?? null,
      lastRewrittenEntryId: existing?.lastRewrittenEntryId ?? null,
      lastPlannedUserEntryId: input.firstUserEntryId ?? existing?.lastPlannedUserEntryId ?? null,
      plannedUserMessageCount: input.userMessageCount ?? existing?.plannedUserMessageCount ?? 1,
      lastPlannedUserPromptHash: hashNormalizedPrompt(input.originalPrompt),
      stagePlanInitialized: true,
      outOfScope: subtasks.length > 0 ? outOfScope : [],
      blocks: existing?.blocks ?? [],
      subtasks,
      mustKeepSteps: existing?.mustKeepSteps ?? [],
      flushCount: existing?.flushCount ?? 0,
      shelfBlocksSinceMerge: existing?.shelfBlocksSinceMerge ?? 0,
      rolloverCount,
      usedTokens,
      systemTokens,
      toolsTokens,
      contextWindowTokens,
      modelId: input.llm.model.id,
      effort: input.config.bootstrapEffort,
      updatedAtMs: Date.now(),
    };

    await this.save(nextState);
    return {
      state: nextState,
      parsed,
      latencyMs: Date.now() - startedAt,
      inputTokens,
      outputTokens,
      rolledOver,
    };
  }

  /**
   * Lightweight progress-tracking pass on Calls #2+: unlocks `[update_stage_progress, <topologyTool>]`
   * and updates 5%-step stage progress, boolean leaf checkboxes, and optional next-stage guidance
   * without rewriting main-session history while raw tokens remain below `triggerTokens`.
   */
  async updateStageProgress(input: StructurerStageUpdateInput): Promise<StructurerFlushResult> {
    const startedAt = Date.now();
    const contextWindowTokens = input.llm.model.contextWindow || 200_000;
    const existing = await this.load(input.mainSessionId);
    const structurerSessionId = await this.resolveStructurerSessionId(
      existing,
      input.mainSessionId,
      input.workspaceDir,
      input.llm.model,
    );
    let historyMessages: Message[] = existing ? [...existing.messages] : [];
    let rolloverCount = existing?.rolloverCount ?? 0;
    let rolledOver = false;
    const projectedTokens =
      (existing?.usedTokens ?? estimateMessageTokens(historyMessages)) +
      Math.ceil(input.deltaText.length / 3.8);
    if (
      existing &&
      historyMessages.length > 0 &&
      (existing.blocks.length > 0 || existing.subtasks.length > 0) &&
      projectedTokens >= Math.floor(contextWindowTokens * input.config.selfRolloverRatio)
    ) {
      const rollover = await this.buildHybridRolloverSeed({
        llm: input.llm,
        effort: input.config.helperEffort,
        history: historyMessages,
        originalPrompt: input.originalPrompt,
        mode: existing.mode,
        topology: existing.topology,
        flushCount: existing.flushCount,
        blocks: existing.blocks,
        subtasks: existing.subtasks,
        outOfScope: existing.outOfScope,
        stageGuidance: existing.stageGuidance,
      });
      historyMessages = [
        { role: 'user', content: rollover.seedContent, timestamp: Date.now() },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Understood. Continuing stage tracking from this checkpoint.' }],
          api: input.llm.model.api,
          provider: input.llm.model.provider,
          model: input.llm.model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        },
      ];
      rolloverCount += 1;
      rolledOver = true;
      log.info('context-structurer self-rollover completed', {
        mainSessionId: input.mainSessionId,
        structurerSessionId,
        phase: 'update_stage_progress',
        rolloverCount,
        projectedTokens,
        contextWindowTokens,
        usedNativeSummary: rollover.usedNativeSummary,
        nativeSummaryChars: rollover.nativeSummaryChars,
      });
    }
    const tools = [...this.buildCompanionTools(input.config.topology)];

    const deltaMsg: Message = {
      role: 'user',
      content: [
        `## Worker Activity Stream (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})`,
        input.isTurnEnd
          ? 'The Worker just finished its turn. Evaluate the complete activity and final response below and call `update_stage_progress` to mark all completed stages (`100%`, `status: "done"`) and child `done` flags accurately.'
          : 'Update stage progress (`progress_pct` in 5% steps), boolean child `done` flags, and optional `stage_transition` nudge via `update_stage_progress`.',
        input.deltaText,
      ].join('\n\n'),
      timestamp: Date.now(),
    };
    const messagesForCall = [...historyMessages, deltaMsg];

    const callResult = await this.callStructurerWithSchemaRepair({
      llm: input.llm,
      systemPrompt: this.buildCompanionSystemPrompt(input.config.topology),
      initialMessages: messagesForCall,
      tools,
      expectedToolName: UPDATE_STAGE_PROGRESS_SPEC.toolName,
      maxTokens: 6_000,
      effort: input.config.helperEffort,
    });
    const {
      parsed,
      nextMessages: nextHistory,
      inputTokens,
      outputTokens,
      lastTurnUsedTokens,
      systemTokens,
      toolsTokens,
    } = callResult;

    const { subtasks, outOfScope, stageGuidance } = extractStagesFromPlanOutput(parsed);
    const usedTokens =
      lastTurnUsedTokens > 0 ? lastTurnUsedTokens : estimateMessageTokens(nextHistory);

    const nextState: StructurerPersistedState = {
      version: 1,
      mainSessionId: input.mainSessionId,
      structurerSessionId,
      mode: input.config.mode,
      topology: input.config.topology,
      messages: nextHistory,
      lastIngestedMessageCount: input.snapshotMessageCount,
      lastIngestedEntryId: input.snapshotEntryId,
      lastRewrittenEntryId: existing?.lastRewrittenEntryId ?? null,
      lastPlannedUserEntryId: existing?.lastPlannedUserEntryId ?? null,
      ...(existing?.plannedUserMessageCount !== undefined
        ? { plannedUserMessageCount: existing.plannedUserMessageCount }
        : {}),
      ...(existing?.lastPlannedUserPromptHash !== undefined
        ? { lastPlannedUserPromptHash: existing.lastPlannedUserPromptHash }
        : {}),
      stagePlanInitialized: true,
      outOfScope: outOfScope.length > 0 ? outOfScope : existing?.outOfScope,
      ...(stageGuidance ? { stageGuidance } : {}),
      blocks: existing?.blocks ?? [],
      subtasks: Array.isArray(parsed.stages) ? subtasks : (existing?.subtasks ?? []),
      mustKeepSteps: existing?.mustKeepSteps ?? [],
      flushCount: existing?.flushCount ?? 0,
      shelfBlocksSinceMerge: existing?.shelfBlocksSinceMerge ?? 0,
      rolloverCount,
      usedTokens,
      systemTokens,
      toolsTokens,
      contextWindowTokens,
      modelId: input.llm.model.id,
      effort: input.config.helperEffort,
      updatedAtMs: Date.now(),
    };

    await this.save(nextState);
    return {
      state: nextState,
      parsed,
      latencyMs: Date.now() - startedAt,
      inputTokens,
      outputTokens,
      rolledOver,
    };
  }

  /**
   * Feeds a new raw delta from the main session into the durable hidden child session
   * and returns the updated structured representation (supporting `living` and `shelf`
   * modes, all 5 topologies, and automatic self-rollover at `selfRolloverRatio`).
   */
  async flushDelta(input: StructurerFlushInput): Promise<StructurerFlushResult> {
    const startedAt = Date.now();
    const spec = STRUCTURER_TOPOLOGY_SPECS[input.config.topology];
    const contextWindowTokens = input.llm.model.contextWindow || 200_000;

    let existing = await this.load(input.mainSessionId);
    const structurerSessionId = await this.resolveStructurerSessionId(
      existing,
      input.mainSessionId,
      input.workspaceDir,
      input.llm.model,
    );

    let historyMessages: Message[] = existing ? [...existing.messages] : [];
    let rolloverCount = existing?.rolloverCount ?? 0;
    let rolledOver = false;

    // Self-rollover inside the companion session when its own context reaches `selfRolloverRatio`
    // (default 85% of its full window): combine native model compaction of the Thinker history
    // with its latest verified structured blocks so the same structurerSessionId can run indefinitely.
    const projectedTokens =
      (existing?.usedTokens ?? estimateMessageTokens(historyMessages)) +
      Math.ceil(input.deltaText.length / 3.8);
    if (
      existing &&
      existing.blocks.length > 0 &&
      projectedTokens >= Math.floor(contextWindowTokens * input.config.selfRolloverRatio)
    ) {
      const rollover = await this.buildHybridRolloverSeed({
        llm: input.llm,
        effort: input.config.helperEffort,
        history: historyMessages,
        originalPrompt: input.originalPrompt,
        mode: existing.mode,
        topology: existing.topology,
        flushCount: existing.flushCount,
        blocks: existing.blocks,
        subtasks: existing.subtasks,
        outOfScope: existing.outOfScope,
        stageGuidance: existing.stageGuidance,
      });
      historyMessages = [
        { role: 'user', content: rollover.seedContent, timestamp: Date.now() },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Understood. Continuing incremental context structuring from this checkpoint.' }],
          api: input.llm.model.api,
          provider: input.llm.model.provider,
          model: input.llm.model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        },
      ];
      rolloverCount += 1;
      rolledOver = true;
      log.info('context-structurer self-rollover completed', {
        mainSessionId: input.mainSessionId,
        structurerSessionId,
        phase: 'pre_flush',
        rolloverCount,
        projectedTokens,
        contextWindowTokens,
        usedNativeSummary: rollover.usedNativeSummary,
        nativeSummaryChars: rollover.nativeSummaryChars,
      });
    }

    const tools = [...this.buildCompanionTools(input.config.topology)];
    const companionSystemPrompt = this.buildCompanionSystemPrompt(input.config.topology);

    const invokeStructurerTurn = (messagesForCall: Message[]) =>
      this.callStructurerWithSchemaRepair({
        llm: input.llm,
        systemPrompt: companionSystemPrompt,
        initialMessages: messagesForCall,
        tools,
        expectedToolName: spec.toolName,
        maxTokens: 12_000,
        effort: input.config.helperEffort,
      });

    // Hierarchical binary/pyramid tree fold (`tree_fold` mode):
    //   Flush 1: [leaf-1(L0)]
    //   Flush 2: [leaf-1(L0), leaf-2(L0)]
    //   Flush 3: fold(leaf-1, leaf-2) -> summ(1..2)(L1), then append leaf-3(L0) => [summ(1..2)(L1), leaf-3(L0)]
    //   Flush 4: [summ(1..2)(L1), leaf-3(L0), leaf-4(L0)]
    //   Flush 5: fold(summ(1..2), leaf-3, leaf-4) -> summ(1..4)(L2), then append leaf-5(L0) => [summ(1..4)(L2), leaf-5(L0)]
    let carriedBlocks: readonly ContextRewriteBlock[] = existing?.blocks ?? [];
    let foldInputTokens = 0;
    let foldOutputTokens = 0;
    if (
      input.config.mode === 'tree_fold' &&
      carriedBlocks.length >= 2 &&
      (carriedBlocks[carriedBlocks.length - 1]!.level ?? 0) === 0 &&
      (carriedBlocks[carriedBlocks.length - 2]!.level ?? 0) === 0
    ) {
      const maxExistingLevel = carriedBlocks.reduce((m, b) => Math.max(m, b.level ?? 0), 0);
      const nextLevel = maxExistingLevel + 1;
      const firstRangeStart = carriedBlocks[0]?.stepRange?.[0] ?? 'S01';
      const lastRangeEnd = carriedBlocks[carriedBlocks.length - 1]?.stepRange?.[1] ?? 'S??';
      const foldSummaryLabel = `L${nextLevel} rollup of ${carriedBlocks.map((b) => b.id).join(' + ')}`;
      const foldPromptText = [
        `## Tree Fold Request (${foldSummaryLabel})`,
        `## Mode\n${buildStructurerModeInstruction('tree_fold', true, foldSummaryLabel)}`,
        '## Blocks to Fold into ONE Parent Summary Node',
        ...carriedBlocks.map(
          (b) => `### ${b.id} (L${b.level ?? 0}${b.title ? ` — ${b.title}` : ''})\n${b.content}`,
        ),
      ].join('\n\n');
      const foldRes = await invokeStructurerTurn([
        ...historyMessages,
        { role: 'user', content: foldPromptText, timestamp: Date.now() },
      ]);
      historyMessages = foldRes.nextMessages;
      foldInputTokens += foldRes.inputTokens;
      foldOutputTokens += foldRes.outputTokens;
      const foldedBlock: ContextRewriteBlock = {
        id: `fold-L${nextLevel}-${existing?.flushCount ?? carriedBlocks.length}`,
        title: `Tree Summary L${nextLevel} (${firstRangeStart}..${lastRangeEnd})`,
        content: JSON.stringify(foldRes.parsed, null, 2),
        stepRange: [firstRangeStart, lastRangeEnd],
        level: nextLevel,
      };
      carriedBlocks = [foldedBlock];
    }

    const isShelfMerge =
      input.config.mode === 'shelf' &&
      (existing?.shelfBlocksSinceMerge ?? 0) + 1 >= input.config.shelfMergeEvery;
    const modeInstruction = buildStructurerModeInstruction(input.config.mode, isShelfMerge);

    const turnEndNote = input.isTurnEnd
      ? 'The Worker just finished its turn. Incorporate the complete final response and all completed work into the structured working state, marking all finished stages/epics as `done` (`100%`).'
      : undefined;
    const userTurnText =
      historyMessages.length === 0
        ? [
            `## Original User Task\n${input.originalPrompt}`,
            `## Mode\n${modeInstruction}`,
            ...(turnEndNote ? [turnEndNote] : []),
            `## Full Raw Session Stream (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})\n\n${input.deltaText}`,
          ].join('\n\n')
        : [
            `## Incremental Delta (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})`,
            `## Mode\n${modeInstruction}`,
            ...(turnEndNote ? [turnEndNote] : []),
            input.deltaText,
          ].join('\n\n');

    const deltaMessage: Message = {
      role: 'user',
      content: userTurnText,
      timestamp: Date.now(),
    };
    const leafRes = await invokeStructurerTurn([...historyMessages, deltaMessage]);
    const { parsed, nextMessages: nextHistory } = leafRes;

    const flushCount = (existing?.flushCount ?? 0) + 1;
    const serializedContent = JSON.stringify(parsed, null, 2);
    const newBlock: ContextRewriteBlock = {
      id:
        input.config.mode === 'living'
          ? `live-${flushCount}`
          : input.config.mode === 'tree_fold'
            ? `leaf-${flushCount}`
            : `shelf-${flushCount}`,
      title:
        input.config.mode === 'living'
          ? `Living Context (${spec.topology}, flush #${flushCount})`
          : input.config.mode === 'tree_fold'
            ? `Leaf L0 #${flushCount} (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})`
            : isShelfMerge
              ? `Consolidated Shelf (${spec.topology}, up to ${input.deltaStepRange[1]})`
              : `Block #${flushCount} (${input.deltaStepRange[0]}..${input.deltaStepRange[1]})`,
      content: serializedContent,
      stepRange: input.deltaStepRange,
      ...(input.config.mode === 'tree_fold' ? { level: 0 } : {}),
    };

    let nextBlocks: readonly ContextRewriteBlock[];
    let nextShelfCount: number;
    if (input.config.mode === 'living' || isShelfMerge) {
      nextBlocks = [newBlock];
      nextShelfCount = 0;
    } else if (input.config.mode === 'tree_fold') {
      nextBlocks = [...carriedBlocks, newBlock];
      nextShelfCount = 0;
    } else {
      nextBlocks = [...(existing?.blocks ?? []), newBlock];
      nextShelfCount = (existing?.shelfBlocksSinceMerge ?? 0) + 1;
    }

    const extractedSubtasks = extractSubtasksFromStructuredOutput(input.config.topology, parsed);
    const subtasks =
      extractedSubtasks.length > 0 ? extractedSubtasks : (existing?.subtasks ?? []);
    const mustKeepSteps = extractMustKeepSteps(parsed).slice(0, input.config.maxMustKeepSteps);
    const parsedOutOfScope = extractOutOfScope(parsed);
    const outOfScope = parsedOutOfScope.length > 0 ? parsedOutOfScope : existing?.outOfScope;
    const stageGuidance = extractStageTransition(parsed);
    const inputTokens = foldInputTokens + leafRes.inputTokens;
    const outputTokens = foldOutputTokens + leafRes.outputTokens;
    let usedTokens =
      leafRes.lastTurnUsedTokens > 0
        ? leafRes.lastTurnUsedTokens
        : estimateMessageTokens(nextHistory);

    // Post-flush self-rollover: if this flush pushed the companion structurer past `selfRolloverRatio`
    // (default 85% of its full window), compact its saved conversation using native model compaction
    // layered with its own latest verified structured blocks while keeping the same `structurerSessionId`.
    let persistedHistory: Message[] = nextHistory;
    if (
      !rolledOver &&
      usedTokens >= Math.floor(contextWindowTokens * input.config.selfRolloverRatio)
    ) {
      const rollover = await this.buildHybridRolloverSeed({
        llm: input.llm,
        effort: input.config.helperEffort,
        history: nextHistory,
        originalPrompt: input.originalPrompt,
        mode: input.config.mode,
        topology: input.config.topology,
        flushCount,
        blocks: nextBlocks,
        subtasks,
        outOfScope,
        stageGuidance,
      });
      persistedHistory = [
        { role: 'user', content: rollover.seedContent, timestamp: Date.now() },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Understood. Continuing incremental context structuring from this checkpoint.' }],
          api: input.llm.model.api,
          provider: input.llm.model.provider,
          model: input.llm.model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        },
      ];
      usedTokens = estimateMessageTokens(persistedHistory);
      rolloverCount += 1;
      rolledOver = true;
      log.info('context-structurer post-flush self-rollover completed', {
        mainSessionId: input.mainSessionId,
        structurerSessionId,
        phase: 'post_flush',
        rolloverCount,
        contextWindowTokens,
        usedNativeSummary: rollover.usedNativeSummary,
        nativeSummaryChars: rollover.nativeSummaryChars,
      });
    }

    const nextState: StructurerPersistedState = {
      version: 1,
      mainSessionId: input.mainSessionId,
      structurerSessionId,
      mode: input.config.mode,
      topology: input.config.topology,
      messages: persistedHistory,
      lastIngestedMessageCount: input.snapshotMessageCount,
      lastIngestedEntryId: input.snapshotEntryId,
      lastRewrittenEntryId: input.snapshotEntryId,
      lastPlannedUserEntryId: existing?.lastPlannedUserEntryId ?? null,
      ...(existing?.plannedUserMessageCount !== undefined
        ? { plannedUserMessageCount: existing.plannedUserMessageCount }
        : {}),
      ...(existing?.lastPlannedUserPromptHash !== undefined
        ? { lastPlannedUserPromptHash: existing.lastPlannedUserPromptHash }
        : {}),
      stagePlanInitialized: true,
      ...(outOfScope && outOfScope.length > 0 ? { outOfScope } : {}),
      ...(stageGuidance ? { stageGuidance } : {}),
      blocks: nextBlocks,
      subtasks,
      mustKeepSteps,
      flushCount,
      shelfBlocksSinceMerge: nextShelfCount,
      rolloverCount,
      usedTokens,
      systemTokens: leafRes.systemTokens,
      toolsTokens: leafRes.toolsTokens,
      contextWindowTokens,
      modelId: input.llm.model.id,
      effort: input.config.helperEffort,
      updatedAtMs: Date.now(),
    };

    await this.save(nextState);
    return {
      state: nextState,
      parsed,
      latencyMs: Date.now() - startedAt,
      inputTokens,
      outputTokens,
      rolledOver,
    };
  }

  /**
   * Fast-forwards every persisted stage to 100% / done and every leaf step to done when
   * Worker #1 explicitly closed all its tasks via `TodoWrite`, avoiding an unnecessary LLM call.
   */
  async markAllStagesCompleted(
    mainSessionId: string,
    snapshotEntryId?: string | null,
    snapshotMessageCount?: number,
  ): Promise<StructurerPersistedState | undefined> {
    const existing = await this.load(mainSessionId);
    if (!existing || existing.subtasks.length === 0) return undefined;
    const completedSubtasks = existing.subtasks.map((s) => ({
      ...s,
      status: 'done' as const,
      done: true,
      ...(s.isStage || !s.parentId ? { progressPct: 100 } : {}),
    }));
    const nextState: StructurerPersistedState = {
      ...existing,
      subtasks: completedSubtasks,
      stageGuidance: undefined,
      ...(snapshotEntryId ? { lastIngestedEntryId: snapshotEntryId } : {}),
      ...(snapshotMessageCount !== undefined && snapshotMessageCount > existing.lastIngestedMessageCount
        ? { lastIngestedMessageCount: snapshotMessageCount }
        : {}),
      updatedAtMs: Date.now(),
    };
    await this.save(nextState);
    return nextState;
  }

  /**
   * Builds a hybrid rollover seed combining native model checkpoint summarization of the
   * Thinker's own conversation with its latest verified structured blocks. Falls back cleanly
   * to the structured blocks alone if native summarization fails or returns empty text.
   */
  private async buildHybridRolloverSeed(params: {
    readonly llm: StructurerLlmCallEnv;
    readonly effort: StructurerEffort;
    readonly history: readonly Message[];
    readonly originalPrompt: string;
    readonly mode: ContextRewriteMode;
    readonly topology: ContextRewriteTopology;
    readonly flushCount: number;
    readonly blocks: readonly ContextRewriteBlock[];
    readonly subtasks?: readonly ContextRewriteSubtask[];
    readonly outOfScope?: readonly string[];
    readonly stageGuidance?: string;
  }): Promise<{
    readonly seedContent: string;
    readonly usedNativeSummary: boolean;
    readonly nativeSummaryChars: number;
  }> {
    let nativeSummary = '';
    if (params.history.length > 0 && !params.llm.signal?.aborted) {
      try {
        const callStream = params.llm.streamFn ?? streamSimple;
        const context: Context = {
          systemPrompt: CHECKPOINT_SYSTEM_PROMPT,
          messages: [
            ...params.history,
            {
              role: 'user',
              content:
                'Summarize the companion context-structurer conversation above into a concise checkpoint preserving key findings, dead ends, and rationale.',
              timestamp: Date.now(),
            },
          ],
          tools: [],
        };
        const streamOpts: SimpleStreamOptions = {
          apiKey: params.llm.apiKey,
          headers: params.llm.headers,
          maxTokens: 8_000,
          reasoning: mapEffortToReasoning(params.effort),
          signal: params.llm.signal,
          ...(params.llm.auxiliaryPayloadTransform
            ? {
                onPayload: (payload, model) =>
                  params.llm.auxiliaryPayloadTransform!(payload, model),
              }
            : {}),
        };
        const normalized = normalizeContext(context);
        const stream = await callStream(params.llm.model, normalized, streamOpts);
        const assistant = await stream.result();
        const text = assistant.content
          .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
          .map((block) => block.text)
          .join('\n')
          .trim();
        if (text.length > 0) {
          nativeSummary = text;
        }
      } catch (error) {
        log.warn('context-structurer native compaction fallback during rollover', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const sections: string[] = [
      '## Self-Rollover Checkpoint (Native Compaction + Structured State)',
      `Original User Goal:\n${params.originalPrompt}`,
    ];
    if (nativeSummary) {
      sections.push(`### Native Conversation Checkpoint\n${nativeSummary}`);
    }
    if (params.subtasks && params.subtasks.length > 0) {
      sections.push(
        `### Latest Stage Plan & Progress\n${JSON.stringify({
          subtasks: params.subtasks,
          ...(params.outOfScope && params.outOfScope.length > 0
            ? { out_of_scope: params.outOfScope }
            : {}),
          ...(params.stageGuidance ? { stage_transition: params.stageGuidance } : {}),
        })}`,
      );
    }
    if (params.blocks.length > 0) {
      sections.push(
        `### Latest Verified Structured State (${params.mode}/${params.topology}, after ${params.flushCount} flushes):`,
        ...params.blocks.map((b) => `### ${b.id}${b.title ? `: ${b.title}` : ''}\n${b.content}`),
      );
    }
    return {
      seedContent: sections.join('\n\n'),
      usedNativeSummary: nativeSummary.length > 0,
      nativeSummaryChars: nativeSummary.length,
    };
  }
}
