import { randomUUID } from 'node:crypto';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai/compat';
import type {
  PiBeforeLlmCallHookDecision,
  PiBeforeLlmCallHookInput,
  PiBeforeLlmCallReplaceMetadata,
} from '@mavis/agent-core/pi-turn-runner';
import type { AgentExtension } from '@mavis/agent-runtime';
import type {
  ContextRewritePayload,
  ContextRewriteSubtask,
} from '@mavis/context-projection';
import { createLogger } from '@mavis/logging';

import {
  resolveContextStructurerConfig,
  type ContextStructurerConfig,
} from './config.js';
import {
  ContextStructurerSessionManager,
  type StructurerFlushResult,
  type StructurerPersistedState,
} from './structurer-session.js';

const log = createLogger('mcode:context-structurer');

export const CONTEXT_REWRITE_TAG = 'structured-context-rewrite';

export interface ContextRewriteTelemetryEvent {
  readonly sessionId: string;
  readonly turnId: string;
  readonly payload: ContextRewritePayload;
  readonly summary: string;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly contextWindowTokens: number;
  readonly latencyMs: number;
  readonly rolledOver: boolean;
}

export interface ContextStructurerExtensionDeps {
  readonly sessionManager: ContextStructurerSessionManager;
  readonly resolveHelperModel?: (input: {
    readonly sessionId: string;
    readonly modelSpec: string;
  }) => Promise<{ readonly model: Model<Api>; readonly apiKey?: string; readonly headers?: Record<string, string> } | undefined>;
  readonly getWorkspaceDir?: (sessionId: string) => string | undefined;
  readonly onRewriteCommitted?: (event: ContextRewriteTelemetryEvent) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface PendingRewriteJob {
  readonly snapshotMessageCount: number;
  readonly snapshotEntryId: string;
  readonly tokensBefore: number;
  readonly promise: Promise<StructurerFlushResult | undefined>;
  result?: StructurerFlushResult;
}

function estimateTokens(messages: readonly AgentMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += JSON.stringify(m).length;
  }
  return Math.ceil(chars / 3.8);
}

function extractMessageText(message: AgentMessage): string {
  const rec = message as unknown as Record<string, unknown>;
  const content = rec.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string') {
        parts.push(b.text);
      } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
        parts.push(`[THOUGHT] ${b.thinking.slice(0, 380)}`);
      } else if (b.type === 'toolCall' && typeof b.name === 'string') {
        parts.push(`[TOOL_CALL ${b.name}] ${JSON.stringify(b.arguments ?? {}).slice(0, 600)}`);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function messageIdOf(message: AgentMessage, fallbackIndex: number): string {
  const rec = message as unknown as Record<string, unknown>;
  for (const key of ['id', 'entryId', 'messageId', 'toolCallId']) {
    const val = rec[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  const ts = rec.timestamp;
  const role = typeof rec.role === 'string' ? rec.role : 'msg';
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return `ts_${ts}_${role}`;
  }
  return `msg_${fallbackIndex + 1}`;
}

function resolveDeltaStartIndex(
  canonicalMessages: readonly AgentMessage[],
  lastIngestedEntryId: string | null,
): number {
  if (lastIngestedEntryId) {
    for (let i = canonicalMessages.length - 1; i >= 0; i -= 1) {
      if (messageIdOf(canonicalMessages[i]!, i) === lastIngestedEntryId) {
        return i + 1;
      }
    }
  }
  for (let i = canonicalMessages.length - 1; i >= 0; i -= 1) {
    if (isRewriteMessage(canonicalMessages[i]!)) {
      return i + 1;
    }
  }
  return 0;
}

function isUserMessage(message: AgentMessage): boolean {
  return (message as unknown as Record<string, unknown>).role === 'user';
}

function isRewriteMessage(message: AgentMessage): boolean {
  const rec = message as unknown as Record<string, unknown>;
  return rec.role === 'custom' && rec.customType === 'context_rewrite';
}

function formatMessagesDeltaForStructurer(
  messages: readonly AgentMessage[],
  startIndex: number,
  endIndexExclusive: number,
): { readonly text: string; readonly stepRange: readonly [string, string]; readonly stepIndexByStepId: Map<string, number> } {
  const lines: string[] = [];
  const stepIndexByStepId = new Map<string, number>();
  let stepNum = 0;
  let firstStep = '';
  let lastStep = '';

  for (let i = 0; i < endIndexExclusive; i += 1) {
    const msg = messages[i]!;
    if (isRewriteMessage(msg)) continue;
    const role = String((msg as unknown as Record<string, unknown>).role ?? 'unknown');
    if (role === 'toolResult') {
      stepNum += 1;
      const sid = `S${String(stepNum).padStart(2, '0')}`;
      stepIndexByStepId.set(sid, i);
      if (i >= startIndex) {
        if (!firstStep) firstStep = sid;
        lastStep = sid;
        const rec = msg as unknown as Record<string, unknown>;
        const toolName = String(rec.toolName ?? 'tool');
        const isErr = rec.isError === true;
        const body = extractMessageText(msg).slice(0, 2_800);
        lines.push(`### ${sid} | tool=${toolName} | err=${isErr}\n${body}`);
      }
    } else if (i >= startIndex) {
      const text = extractMessageText(msg).trim();
      if (text) {
        lines.push(`[${role.toUpperCase()}] ${text.slice(0, 1_400)}`);
      }
    }
  }
  const range: readonly [string, string] = [firstStep || `M${startIndex + 1}`, lastStep || `M${endIndexExclusive}`];
  return { text: lines.join('\n\n'), stepRange: range, stepIndexByStepId };
}

function isAssistantWithToolCalls(message: AgentMessage): boolean {
  const rec = message as unknown as Record<string, unknown>;
  if (rec.role !== 'assistant' || !Array.isArray(rec.content)) return false;
  return rec.content.some(
    (block) => block && typeof block === 'object' && (block as Record<string, unknown>).type === 'toolCall',
  );
}

function isToolResultMessage(message: AgentMessage): boolean {
  return (message as unknown as Record<string, unknown>).role === 'toolResult';
}

/**
 * Expands `keepIndexes` so every kept `toolResult` brings its preceding `assistant`
 * tool-call turn and every kept `assistant` with `toolCall` blocks brings all its
 * contiguous `toolResult` replies. Prevents provider HTTP 400 orphan-tool errors.
 */
function ensureToolRoundIntegrity(
  canonicalMessages: readonly AgentMessage[],
  keepIndexes: Set<number>,
): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const idx of [...keepIndexes]) {
      const msg = canonicalMessages[idx];
      if (!msg) continue;
      if (isToolResultMessage(msg)) {
        // Walk backwards past preceding toolResults to the originating assistant turn.
        let cursor = idx - 1;
        while (cursor >= 0 && isToolResultMessage(canonicalMessages[cursor]!)) {
          if (!keepIndexes.has(cursor)) {
            keepIndexes.add(cursor);
            changed = true;
          }
          cursor -= 1;
        }
        if (cursor >= 0 && isAssistantWithToolCalls(canonicalMessages[cursor]!)) {
          if (!keepIndexes.has(cursor)) {
            keepIndexes.add(cursor);
            changed = true;
          }
        }
      } else if (isAssistantWithToolCalls(msg)) {
        // Walk forward to include every contiguous toolResult belonging to this assistant turn.
        let cursor = idx + 1;
        while (cursor < canonicalMessages.length && isToolResultMessage(canonicalMessages[cursor]!)) {
          if (!keepIndexes.has(cursor)) {
            keepIndexes.add(cursor);
            changed = true;
          }
          cursor += 1;
        }
      }
    }
  }
}

function buildRewrittenMessages(input: {
  readonly canonicalMessages: readonly AgentMessage[];
  readonly state: StructurerPersistedState;
  readonly config: ContextStructurerConfig;
  readonly snapshotMessageCount: number;
  readonly stepIndexByStepId: ReadonlyMap<string, number>;
}): {
  readonly messages: AgentMessage[];
  readonly keptEntryIds: readonly string[];
  readonly keptIndexes: readonly number[];
  readonly firstKeptIndex: number;
} {
  const { canonicalMessages, state, config, snapshotMessageCount, stepIndexByStepId } = input;
  const keepIndexes = new Set<number>();

  // 1. Anchor ALL genuine user messages verbatim (never drop owner intent/follow-ups).
  for (let i = 0; i < canonicalMessages.length; i += 1) {
    const msg = canonicalMessages[i]!;
    if (isUserMessage(msg) && !isRewriteMessage(msg)) {
      keepIndexes.add(i);
    }
  }

  // 2. Keep non-contiguous `must_keep_steps` in `r2` retention (with their full tool round!).
  if (config.retention === 'r2' && state.mustKeepSteps.length > 0) {
    let keptCount = 0;
    for (const sid of state.mustKeepSteps) {
      if (keptCount >= config.maxMustKeepSteps) break;
      const idx = stepIndexByStepId.get(sid);
      if (idx !== undefined && idx < snapshotMessageCount) {
        keepIndexes.add(idx);
        keptCount += 1;
      }
    }
  }

  // 3. Always preserve the live tail: everything appended after `snapshotMessageCount`,
  //    plus at least `minTailSteps` most recent messages.
  const tailFloor = Math.max(
    0,
    Math.min(snapshotMessageCount, canonicalMessages.length - config.minTailSteps * 2),
  );
  for (let i = tailFloor; i < canonicalMessages.length; i += 1) {
    if (!isRewriteMessage(canonicalMessages[i]!)) {
      keepIndexes.add(i);
    }
  }

  // 4. Guarantee atomic assistant(toolCall) <-> toolResult round integrity.
  ensureToolRoundIntegrity(canonicalMessages, keepIndexes);

  const sortedKept = [...keepIndexes].sort((a, b) => a - b);
  const keptEntryIds = sortedKept.map((idx) => messageIdOf(canonicalMessages[idx]!, idx));

  const renderedBlocks = state.blocks
    .map((b) => `### ${b.id}${b.title ? ` — ${b.title}` : ''}\n\`\`\`json\n${b.content}\n\`\`\``)
    .join('\n\n');

  const rewriteText = [
    `<${CONTEXT_REWRITE_TAG} mode="${state.mode}" topology="${state.topology}" flush="${state.flushCount}" structurer_session="${state.structurerSessionId}">`,
    'This structured working state replaces earlier raw tool history. Trust verified facts/edits here, respect do_not_repeat, and continue from active/remaining subtasks.',
    renderedBlocks,
    `</${CONTEXT_REWRITE_TAG}>`,
  ].join('\n\n');

  // Construct canonical-valid message sequence using a portable custom message (`display: false`)
  // placed right after the first user anchor so user intent stays first and no synthetic user
  // bubble appears in the visible transcript.
  const firstUserIdx = sortedKept.find((idx) => isUserMessage(canonicalMessages[idx]!));
  const output: AgentMessage[] = [];
  let insertedRewrite = false;

  const rewriteMessage = {
    role: 'custom' as const,
    customType: 'context_rewrite',
    content: rewriteText,
    display: false,
    timestamp: Date.now(),
  } as unknown as AgentMessage;

  for (const idx of sortedKept) {
    output.push(canonicalMessages[idx]!);
    if (!insertedRewrite && idx === firstUserIdx) {
      output.push(rewriteMessage);
      insertedRewrite = true;
    }
  }
  if (!insertedRewrite) {
    output.unshift(rewriteMessage);
  }

  return {
    messages: output,
    keptEntryIds,
    keptIndexes: sortedKept,
    firstKeptIndex: tailFloor,
  };
}

function summarizeSubtasksCounts(subtasks: readonly ContextRewriteSubtask[]): string {
  const done = subtasks.filter((s) => s.status === 'done').length;
  const active = subtasks.filter((s) => s.status === 'in_progress').length;
  const blocked = subtasks.filter((s) => s.status === 'blocked').length;
  const parts = [`${done} done`];
  if (active > 0) parts.push(`${active} active`);
  if (blocked > 0) parts.push(`${blocked} blocked`);
  return `${subtasks.length} subtasks (${parts.join(', ')})`;
}

/**
 * Creates the native `AgentExtension` coordinating durable background context structuring
 * (`mcode.context_rewrite`) via a persistent hidden companion session.
 */
export function createContextStructurerExtension(
  deps: ContextStructurerExtensionDeps,
): AgentExtension {
  const inflight = new Map<string, PendingRewriteJob>();

  function buildCommitDecision(input: {
    readonly hookInput: PiBeforeLlmCallHookInput;
    readonly config: ContextStructurerConfig;
    readonly flush: StructurerFlushResult;
    readonly snapshotMessageCount: number;
    readonly snapshotEntryId: string;
    readonly tokensBefore: number;
  }): PiBeforeLlmCallHookDecision {
    const { hookInput, config, flush, snapshotMessageCount, snapshotEntryId, tokensBefore } = input;
    const { stepIndexByStepId } = formatMessagesDeltaForStructurer(
      hookInput.canonicalMessages,
      0,
      Math.min(snapshotMessageCount, hookInput.canonicalMessages.length),
    );
    const built = buildRewrittenMessages({
      canonicalMessages: hookInput.canonicalMessages,
      state: flush.state,
      config,
      snapshotMessageCount: Math.min(snapshotMessageCount, hookInput.canonicalMessages.length),
      stepIndexByStepId,
    });
    const tokensAfter = estimateTokens(built.messages);
    const payload: ContextRewritePayload = {
      mode: flush.state.mode,
      topology: flush.state.topology,
      blocks: flush.state.blocks,
      subtasks: flush.state.subtasks,
      keptEntryIds: built.keptEntryIds,
      cursorEntryId: snapshotEntryId,
      structurerSessionId: flush.state.structurerSessionId,
      tokensBefore,
      tokensAfter,
      structurerUsedTokens: flush.state.usedTokens,
      structurerContextWindowTokens: flush.state.contextWindowTokens,
      flushCount: flush.state.flushCount,
      createdAtMs: Date.now(),
    };

    const droppedCount = hookInput.canonicalMessages.length - built.messages.length;
    const shouldReplace = droppedCount >= 1 && tokensAfter < tokensBefore;

    const summary = shouldReplace
      ? `Context rewritten (${flush.state.mode}/${flush.state.topology}): ${Math.round(tokensBefore / 1000)}k → ${Math.round(tokensAfter / 1000)}k tok · ${summarizeSubtasksCounts(flush.state.subtasks)}`
      : `Context structured (${flush.state.mode}/${flush.state.topology}): ${summarizeSubtasksCounts(flush.state.subtasks)}`;
    const contextWindowTokens = hookInput.model.contextWindow || 200_000;

    deps.onRewriteCommitted?.({
      sessionId: hookInput.sessionId,
      turnId: hookInput.turnId,
      payload,
      summary,
      messagesBefore: hookInput.canonicalMessages.length,
      messagesAfter: shouldReplace ? built.messages.length : hookInput.canonicalMessages.length,
      contextWindowTokens,
      latencyMs: flush.latencyMs,
      rolledOver: flush.rolledOver,
    });

    if (!shouldReplace) {
      log.info('context-structurer updated structured state without shrinking yet; deferring replacement', {
        sessionId: hookInput.sessionId,
        structurerSessionId: flush.state.structurerSessionId,
        tokensBefore,
        tokensAfter,
        droppedCount,
        subtasks: flush.state.subtasks.length,
      });
      return { type: 'continue' };
    }

    const metadata: PiBeforeLlmCallReplaceMetadata = {
      replacementId: `crw_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
      strategyVersion: `context-structurer:${flush.state.mode}:${flush.state.topology}`,
      summary,
      compactedMessages: built.messages.slice(0, 2),
      keptMessages: built.messages.slice(2),
      firstKeptIndex: built.firstKeptIndex,
      tokensBefore,
      tokensAfter,
      messagesBefore: hookInput.canonicalMessages.length,
      messagesAfter: built.messages.length,
      contextUsage: {
        contextWindowTokens,
        usedTokens: tokensAfter,
        totalCountSource: 'LOCAL_ESTIMATE',
        components: [{ kind: 'MESSAGES', tokens: tokensAfter }],
      },
      contextRewrite: payload as unknown as Readonly<Record<string, unknown>>,
    };

    log.info('committed mcode.context_rewrite at turn barrier', {
      sessionId: hookInput.sessionId,
      structurerSessionId: flush.state.structurerSessionId,
      mode: flush.state.mode,
      topology: flush.state.topology,
      tokensBefore,
      tokensAfter,
      subtasks: flush.state.subtasks.length,
      flushCount: flush.state.flushCount,
      rolledOver: flush.rolledOver,
    });

    return {
      type: 'replaceMessages',
      messages: built.messages,
      metadata,
    };
  }

  return {
    id: 'context-structurer',
    description:
      'Maintains a hidden companion structurer session and periodically rewrites bloated context into a structured representation with tracked subtasks.',
    init(pi) {
      pi.on('before_llm_call', async (hookInput) => {
        const config = resolveContextStructurerConfig(hookInput.model.id, deps.env);
        if (!config.enabled) return { type: 'continue' };

        // 1. Barrier commit: if an async background flush finished, apply it cleanly now!
        const existingJob = inflight.get(hookInput.sessionId);
        if (existingJob?.result) {
          inflight.delete(hookInput.sessionId);
          return buildCommitDecision({
            hookInput,
            config,
            flush: existingJob.result,
            snapshotMessageCount: existingJob.snapshotMessageCount,
            snapshotEntryId: existingJob.snapshotEntryId,
            tokensBefore: existingJob.tokensBefore,
          });
        }
        if (existingJob) {
          // Background flush still running — do not block Worker #1 unless sync mode requested.
          if (!config.sync) return { type: 'continue' };
          const settled = await existingJob.promise;
          inflight.delete(hookInput.sessionId);
          if (!settled) return { type: 'continue' };
          return buildCommitDecision({
            hookInput,
            config,
            flush: settled,
            snapshotMessageCount: existingJob.snapshotMessageCount,
            snapshotEntryId: existingJob.snapshotEntryId,
            tokensBefore: existingJob.tokensBefore,
          });
        }

        // 2. Evaluate whether un-ingested raw token delta crossed `triggerTokens` / `flushTokens`.
        //    Locate the watermark by `lastIngestedEntryId` (immune to post-rewrite shrinking!),
        //    falling back to the latest `context_rewrite` marker if the exact ID was pruned.
        const persisted = await deps.sessionManager.load(hookInput.sessionId);
        const startIdx = resolveDeltaStartIndex(
          hookInput.canonicalMessages,
          persisted?.lastIngestedEntryId ?? null,
        );
        const endIdx = hookInput.canonicalMessages.length;
        if (endIdx <= startIdx + config.minTailSteps) return { type: 'continue' };

        const deltaMessages = hookInput.canonicalMessages.slice(startIdx, endIdx);
        const deltaTokens = estimateTokens(deltaMessages);
        const threshold = persisted && persisted.flushCount > 0 ? config.flushTokens : config.triggerTokens;
        if (deltaTokens < threshold) return { type: 'continue' };

        const firstUser = hookInput.canonicalMessages.find(isUserMessage);
        const originalPrompt = firstUser ? extractMessageText(firstUser).slice(0, 4_000) : '';
        const { text: deltaText, stepRange } = formatMessagesDeltaForStructurer(
          hookInput.canonicalMessages,
          startIdx,
          endIdx,
        );
        if (!deltaText.trim()) return { type: 'continue' };

        const tokensBefore = estimateTokens(hookInput.canonicalMessages);
        const snapshotEntryId = messageIdOf(hookInput.canonicalMessages[endIdx - 1]!, endIdx - 1);

        // Optional helper model override (e.g. compare M3.1-Flash vs gpt-6-luna with 1 flag!)
        const resolvedOverride =
          config.helperModel && deps.resolveHelperModel
            ? await deps.resolveHelperModel({
                sessionId: hookInput.sessionId,
                modelSpec: config.helperModel,
              })
            : undefined;

        const runFlush = async (): Promise<StructurerFlushResult | undefined> => {
          try {
            return await deps.sessionManager.flushDelta({
              mainSessionId: hookInput.sessionId,
              workspaceDir: deps.getWorkspaceDir?.(hookInput.sessionId),
              config,
              originalPrompt,
              deltaText,
              deltaStepRange: stepRange,
              snapshotMessageCount: endIdx,
              snapshotEntryId,
              llm: {
                model: resolvedOverride?.model ?? hookInput.model,
                apiKey: resolvedOverride?.apiKey ?? hookInput.apiKey,
                headers: resolvedOverride?.headers ?? hookInput.headers,
                streamFn: hookInput.streamFn,
                auxiliaryPayloadTransform: hookInput.auxiliaryPayloadTransform,
                signal: hookInput.signal,
              },
            });
          } catch (error) {
            log.warn('context-structurer flush failed; main turn continues uninterrupted', {
              sessionId: hookInput.sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            return undefined;
          }
        };

        if (config.sync) {
          const flush = await runFlush();
          if (!flush) return { type: 'continue' };
          return buildCommitDecision({
            hookInput,
            config,
            flush,
            snapshotMessageCount: endIdx,
            snapshotEntryId,
            tokensBefore,
          });
        }

        // Default: kick off asynchronously in background so Worker #1 never freezes!
        const job: PendingRewriteJob = {
          snapshotMessageCount: endIdx,
          snapshotEntryId,
          tokensBefore,
          promise: runFlush().then((res) => {
            if (res) {
              job.result = res;
            } else if (inflight.get(hookInput.sessionId) === job) {
              inflight.delete(hookInput.sessionId);
            }
            return res;
          }),
        };
        inflight.set(hookInput.sessionId, job);
        return { type: 'continue' };
      });
    },
  };
}
