import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai/compat';
import { isGenuineUserInput, readGenuineUserQueryText } from '@mavis/harness/compaction';
import { createLogger } from '@mavis/logging';

import {
  emitLabTelemetry,
  runIsolatedAuxTextCall,
  type IsolatedAuxTextCallResult,
  type RunIsolatedAuxTextCallDeps,
} from '../aux-llm.js';
import type { PreviewStrategy, ToolOutputClassification } from './command-classifier.js';
import {
  capUtf8WithSuffix,
  formatImmutableContextStub,
  splitLinesVerbatim,
  takeUtf8Prefix,
  takeUtf8Suffix,
  type ContextStubRecord,
} from './stub-store.js';

const log = createLogger('ncode:tool-output-admission');

export const INPUT_FILTER_REASON = 'input_filter';
export const INPUT_FILTER_CALL_TIMEOUT_MS = 30_000;

export const INPUT_FILTER_USER_TASK_MAX_BYTES = 3_072;
export const INPUT_FILTER_ASSISTANT_INTENT_MAX_BYTES = 2_048;
export const INPUT_FILTER_TOOL_CALL_MAX_BYTES = 1_024;
export const INPUT_FILTER_STAGE_FOCUS_MAX_BYTES = 1_024;
export const INPUT_FILTER_RAW_OUTPUT_MAX_BYTES = 96_000;
export const INPUT_FILTER_DISTILLED_MAX_BYTES = 3_072;

const MAX_RECENT_ASSISTANT_MESSAGES = 3;

export const INPUT_FILTER_SYSTEM_PROMPT = `You are a lossless-intent technical extractor distilling an oversized tool output for a coding agent before admission into its context. You have NO tools: do not call tools, do not speculate beyond the output, and write NO preamble or filler.

Rules:
1. Extract ONLY facts, errors, stack traces, anomalies, exact symbols, file paths, config values, and state directly relevant to the user task and immediate tool call intent.
2. ALWAYS cite exact 1-based line ranges (e.g. L42-L58 or L120) from the numbered tool output for every claim, error, or extracted block.
3. Preserve critical verbatim lines, exact error messages, exit codes, file paths, keys, and structured values when they matter for the agent's next step.
4. Keep the distilled output concise: under ~350 words and strictly under 2.5 KiB.
5. Clearly note any large omitted, repetitive, or truncated line ranges so the agent knows exactly where to call expand_evidence if verbatim drill-down is needed.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripLeadingRuntimeNotices(text: string | undefined): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let rest = text;
  for (;;) {
    const trimmedStart = rest.trimStart();
    const afterReminder = trimmedStart.replace(
      /^<system-reminder>[\s\S]*?<\/system-reminder>\s*/u,
      '',
    );
    if (afterReminder !== trimmedStart) {
      rest = afterReminder;
      continue;
    }
    const afterPtc = trimmedStart.replace(
      /^PTC is enabled for this turn\.[^\n]*(?:\n+|$)/u,
      '',
    );
    if (afterPtc !== trimmedStart) {
      rest = afterPtc;
      continue;
    }
    return trimmedStart;
  }
}

function extractMessageText(message: AgentMessage): string {
  const content = Reflect.get(message, 'content');
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      parts.push(`[THOUGHT] ${block.thinking}`);
    } else if (block.type === 'toolCall' && typeof block.name === 'string') {
      parts.push(`[TOOL_CALL ${block.name}] ${JSON.stringify(block.arguments ?? {})}`);
    }
  }
  return parts.join('\n');
}

function isCandidateUserMessage(message: AgentMessage): boolean {
  return (
    Reflect.get(message, 'role') === 'user' &&
    !Reflect.get(message, 'archonCompaction')
  );
}

function hasExplicitEmptyGenuineQuery(message: AgentMessage): boolean {
  const recorded = readGenuineUserQueryText(message);
  return recorded !== undefined && recorded.trim().length === 0;
}

function extractUserPromptText(message: AgentMessage): string {
  const recorded = readGenuineUserQueryText(message);
  if (recorded !== undefined) {
    return recorded.trim();
  }
  return stripLeadingRuntimeNotices(extractMessageText(message)).trim();
}

function selectPrimaryUserIndices(messages: readonly AgentMessage[]): readonly number[] {
  const genuine: number[] = [];
  const substantiveFallback: number[] = [];
  const allCandidates: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (!isCandidateUserMessage(msg)) continue;
    allCandidates.push(i);
    if (isGenuineUserInput(msg)) {
      genuine.push(i);
    } else if (!hasExplicitEmptyGenuineQuery(msg) && extractUserPromptText(msg).length > 0) {
      substantiveFallback.push(i);
    }
  }
  if (genuine.length > 0) return genuine;
  if (substantiveFallback.length > 0) return substantiveFallback;
  return allCandidates;
}

/**
 * Extracts the original genuine user prompt from conversation history while skipping
 * `<advisor-review` runtime injections.
 */
export function extractOriginalUserPrompt(messages: readonly AgentMessage[]): string {
  for (const idx of selectPrimaryUserIndices(messages)) {
    const text = extractUserPromptText(messages[idx]!);
    if (text.length > 0 && !text.trimStart().startsWith('<advisor-review')) {
      return text;
    }
  }
  for (const msg of messages) {
    if (!isCandidateUserMessage(msg) || hasExplicitEmptyGenuineQuery(msg)) continue;
    const text = extractUserPromptText(msg);
    if (text.length > 0 && !text.trimStart().startsWith('<advisor-review')) {
      return text;
    }
  }
  return '';
}

/**
 * Builds Section 1 (Original User Task), extracting the genuine user prompt via
 * canonical `extractOriginalUserPrompt` (falling back to current turn userInput),
 * capped at `3_072` bytes.
 */
function buildInputFilterUserTaskSection(
  messages: readonly AgentMessage[],
  fallbackUserInput?: string,
  maxBytes = INPUT_FILTER_USER_TASK_MAX_BYTES,
): string {
  const fromHistory = extractOriginalUserPrompt(messages).trim();
  const base = fromHistory || fallbackUserInput?.trim() || '(No user prompt available.)';
  return capUtf8WithSuffix(base, maxBytes, '\n[... user task truncated]');
}

function readAssistantMessageIntent(message: AgentMessage, budgetBytes: number): string {
  const content = Reflect.get(message, 'content');
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed.length > 0 ? capUtf8WithSuffix(trimmed, budgetBytes, '...') : '';
  }
  if (!Array.isArray(content)) return '';

  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim();
      if (trimmed.length > 0) textParts.push(trimmed);
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      const trimmed = block.thinking.trim();
      if (trimmed.length > 0) thinkingParts.push(trimmed);
    }
  }

  const textCombined = textParts.join('\n').trim();
  const thinkingCombined = thinkingParts.join('\n').trim();
  if (!textCombined && !thinkingCombined) return '';

  if (textCombined && !thinkingCombined) {
    return capUtf8WithSuffix(textCombined, budgetBytes, '...');
  }
  if (!textCombined && thinkingCombined) {
    const label = '[reasoning] ';
    const innerBudget = Math.max(32, budgetBytes - Buffer.byteLength(label, 'utf8'));
    if (Buffer.byteLength(thinkingCombined, 'utf8') <= innerBudget) {
      return `${label}${thinkingCombined}`;
    }
    const sep = ' ... ';
    const half = Math.max(16, Math.floor((innerBudget - Buffer.byteLength(sep, 'utf8')) / 2));
    return `${label}${takeUtf8Prefix(thinkingCombined, half)}${sep}${takeUtf8Suffix(thinkingCombined, half)}`;
  }

  const textCapped = capUtf8WithSuffix(textCombined, Math.floor(budgetBytes * 0.7), '...');
  const remaining = budgetBytes - Buffer.byteLength(textCapped, 'utf8') - 14;
  if (remaining < 48) {
    return capUtf8WithSuffix(textCombined, budgetBytes, '...');
  }
  const reasonTail =
    Buffer.byteLength(thinkingCombined, 'utf8') <= remaining
      ? thinkingCombined
      : `...${takeUtf8Suffix(thinkingCombined, Math.max(16, remaining - 3))}`;
  return `${textCapped}\n[reasoning] ${reasonTail}`;
}

/**
 * Extracts concise text/reasoning intent from the last 2-3 assistant messages,
 * prioritizing the most recent assistant message and capping strictly to `2_048` bytes.
 */
export function extractRecentAssistantIntent(
  messages: readonly AgentMessage[],
  maxBytes = INPUT_FILTER_ASSISTANT_INTENT_MAX_BYTES,
): string {
  const candidates: AgentMessage[] = [];
  for (
    let i = messages.length - 1;
    i >= 0 && candidates.length < MAX_RECENT_ASSISTANT_MESSAGES;
    i -= 1
  ) {
    const msg = messages[i];
    if (!msg || msg.role !== 'assistant') continue;
    if (readAssistantMessageIntent(msg, 64).length > 0) {
      candidates.push(msg);
    }
  }
  if (candidates.length === 0) {
    return '(No prior assistant reasoning/messages available.)';
  }

  const budgets =
    candidates.length === 1
      ? [maxBytes]
      : candidates.length === 2
        ? [Math.floor(maxBytes * 0.65), Math.max(128, maxBytes - Math.floor(maxBytes * 0.65))]
        : [
            Math.floor(maxBytes * 0.52),
            Math.floor(maxBytes * 0.25),
            Math.max(128, maxBytes - Math.floor(maxBytes * 0.52) - Math.floor(maxBytes * 0.25)),
          ];

  const renderedNewestFirst: string[] = [];
  let usedBytes = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const label = i === 0 ? '[latest assistant]' : `[assistant -${i}]`;
    const prefix = `${label}\n`;
    const sepBytes = renderedNewestFirst.length > 0 ? 2 : 0;
    const remaining = maxBytes - usedBytes - sepBytes;
    if (remaining < Buffer.byteLength(prefix, 'utf8') + 24) break;
    const targetBudget = Math.min(budgets[i]!, remaining) - Buffer.byteLength(prefix, 'utf8');
    const body = readAssistantMessageIntent(candidates[i]!, Math.max(24, targetBudget));
    if (!body) continue;
    const entry = `${prefix}${body}`;
    renderedNewestFirst.push(entry);
    usedBytes += Buffer.byteLength(entry, 'utf8') + sepBytes;
  }

  if (renderedNewestFirst.length === 0) {
    return '(No prior assistant reasoning/messages available.)';
  }
  renderedNewestFirst.reverse();
  const combined = renderedNewestFirst.join('\n\n');
  return Buffer.byteLength(combined, 'utf8') <= maxBytes
    ? combined
    : takeUtf8Prefix(combined, maxBytes);
}

function safeSerializeArgs(args: unknown): string {
  if (args === undefined) return '{}';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

function formatCurrentToolCallSection(
  toolName: string,
  args: unknown,
  options: { readonly isError?: boolean; readonly maxBytes?: number } = {},
): string {
  const maxBytes = options.maxBytes ?? INPUT_FILTER_TOOL_CALL_MAX_BYTES;
  const errorTag = options.isError ? ' (isError=true)' : '';
  const raw = `Tool: ${toolName}${errorTag}\nArguments: ${safeSerializeArgs(args)}`;
  return capUtf8WithSuffix(raw, maxBytes, ' ...[truncated]');
}

/**
 * Formats raw tool output with 1-based line numbers (`1: ...`, `2: ...`), capped at `96_000` bytes.
 * When larger than `maxBytes`, emits head (~36 KiB) + centered middle sample (~24 KiB) + tail
 * (~36 KiB) with explicit `[... omitted L<x>-L<y> ...]` markers. Zero regexes.
 */
export function formatNumberedRawToolOutput(
  rawText: string,
  maxBytes = INPUT_FILTER_RAW_OUTPUT_MAX_BYTES,
): string {
  const lines = splitLinesVerbatim(rawText);
  const totalLines = lines.length;
  if (totalLines === 0) return '(empty output)';

  let exactBytes = 0;
  let fitsAll = true;
  for (let i = 0; i < totalLines; i += 1) {
    const lineBytes =
      Buffer.byteLength(`${i + 1}: `, 'utf8') +
      Buffer.byteLength(lines[i]!, 'utf8') +
      (i > 0 ? 1 : 0);
    exactBytes += lineBytes;
    if (exactBytes > maxBytes) {
      fitsAll = false;
      break;
    }
  }
  if (fitsAll) {
    const all: string[] = [];
    for (let i = 0; i < totalLines; i += 1) {
      all.push(`${i + 1}: ${lines[i]!}`);
    }
    return all.join('\n');
  }

  const markerReserve = 256;
  const usable = Math.max(384, maxBytes - markerReserve);
  const headBudget = Math.floor((usable * 36) / 96);
  const midBudget = Math.floor((usable * 24) / 96);
  const tailBudget = Math.max(128, usable - headBudget - midBudget);

  if (totalLines === 1) {
    const onlyLine = lines[0]!;
    const headPrefix = '1: ';
    const headSlice = takeUtf8Prefix(
      onlyLine,
      Math.max(32, headBudget - Buffer.byteLength(headPrefix, 'utf8') - 3),
    );
    const tailSlice = takeUtf8Suffix(onlyLine, Math.max(32, tailBudget - 3));
    const midCenterChar = Math.floor(onlyLine.length / 2);
    const midWindowStart = Math.max(headSlice.length, midCenterChar - Math.floor(midBudget / 2));
    const midCandidate = onlyLine.slice(
      midWindowStart,
      Math.max(midWindowStart, onlyLine.length - tailSlice.length),
    );
    const midSlice = takeUtf8Prefix(midCandidate, Math.max(32, midBudget - 6));
    const parts = [`${headPrefix}${headSlice}...`];
    if (midSlice.length > 0) {
      parts.push('[... omitted bytes within L1 ...]');
      parts.push(`...${midSlice}...`);
    }
    parts.push('[... omitted bytes within L1 ...]');
    parts.push(`...${tailSlice}`);
    const assembled = parts.join('\n');
    return Buffer.byteLength(assembled, 'utf8') <= maxBytes
      ? assembled
      : takeUtf8Prefix(assembled, maxBytes);
  }

  const headLines: string[] = [];
  let headUsed = 0;
  let headEndLine = 0;
  for (let lineNo = 1; lineNo <= totalLines; lineNo += 1) {
    const prefix = `${lineNo}: `;
    const rawLine = lines[lineNo - 1]!;
    const formatted = `${prefix}${rawLine}`;
    const entryBytes = Buffer.byteLength(formatted, 'utf8') + (headLines.length > 0 ? 1 : 0);
    if (headUsed + entryBytes <= headBudget) {
      headLines.push(formatted);
      headUsed += entryBytes;
      headEndLine = lineNo;
    } else if (headLines.length === 0) {
      const clipSuffix = `... [L${lineNo} clipped]`;
      const avail = Math.max(
        32,
        headBudget - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(clipSuffix, 'utf8'),
      );
      headLines.push(`${prefix}${takeUtf8Prefix(rawLine, avail)}${clipSuffix}`);
      headEndLine = lineNo;
      break;
    } else {
      break;
    }
  }

  const tailLinesRev: string[] = [];
  let tailUsed = 0;
  let tailStartLine = totalLines + 1;
  for (let lineNo = totalLines; lineNo > headEndLine; lineNo -= 1) {
    const prefix = `${lineNo}: `;
    const rawLine = lines[lineNo - 1]!;
    const formatted = `${prefix}${rawLine}`;
    const entryBytes = Buffer.byteLength(formatted, 'utf8') + (tailLinesRev.length > 0 ? 1 : 0);
    if (tailUsed + entryBytes <= tailBudget) {
      tailLinesRev.push(formatted);
      tailUsed += entryBytes;
      tailStartLine = lineNo;
    } else if (tailLinesRev.length === 0) {
      const clipPrefix = `${prefix}...`;
      const avail = Math.max(32, tailBudget - Buffer.byteLength(clipPrefix, 'utf8'));
      tailLinesRev.push(`${clipPrefix}${takeUtf8Suffix(rawLine, avail)}`);
      tailStartLine = lineNo;
      break;
    } else {
      break;
    }
  }
  const tailLines = tailLinesRev.reverse();

  const gapStart = headEndLine + 1;
  const gapEnd = tailStartLine - 1;
  const midLines: string[] = [];
  let midStartLine = 0;
  let midEndLine = 0;

  if (gapStart <= gapEnd) {
    const centerLine = Math.floor((gapStart + gapEnd) / 2);
    const leftBudget = Math.floor(midBudget / 2);
    const leftRev: string[] = [];
    let leftUsed = 0;
    for (let lineNo = centerLine; lineNo >= gapStart; lineNo -= 1) {
      const prefix = `${lineNo}: `;
      const rawLine = lines[lineNo - 1]!;
      const formatted = `${prefix}${rawLine}`;
      const entryBytes = Buffer.byteLength(formatted, 'utf8') + (leftRev.length > 0 ? 1 : 0);
      if (leftUsed + entryBytes <= leftBudget) {
        leftRev.push(formatted);
        leftUsed += entryBytes;
        midStartLine = lineNo;
        if (midEndLine === 0) midEndLine = lineNo;
      } else if (leftRev.length === 0) {
        const clipSuffix = `... [L${lineNo} clipped]`;
        const avail = Math.max(
          32,
          midBudget - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(clipSuffix, 'utf8'),
        );
        leftRev.push(`${prefix}${takeUtf8Prefix(rawLine, avail)}${clipSuffix}`);
        leftUsed += Buffer.byteLength(leftRev[0]!, 'utf8');
        midStartLine = lineNo;
        midEndLine = lineNo;
        break;
      } else {
        break;
      }
    }
    const leftLines = leftRev.reverse();
    const rightBudget = Math.max(0, midBudget - leftUsed - (leftLines.length > 0 ? 1 : 0));
    const rightLines: string[] = [];
    let rightUsed = 0;
    for (let lineNo = centerLine + 1; lineNo <= gapEnd; lineNo += 1) {
      const prefix = `${lineNo}: `;
      const rawLine = lines[lineNo - 1]!;
      const formatted = `${prefix}${rawLine}`;
      const entryBytes = Buffer.byteLength(formatted, 'utf8') + (rightLines.length > 0 ? 1 : 0);
      if (rightUsed + entryBytes <= rightBudget) {
        rightLines.push(formatted);
        rightUsed += entryBytes;
        midEndLine = lineNo;
      } else {
        break;
      }
    }
    midLines.push(...leftLines, ...rightLines);
  }

  const sections: string[] = [];
  if (headLines.length > 0) {
    sections.push(headLines.join('\n'));
  }
  if (midLines.length > 0) {
    if (midStartLine > headEndLine + 1) {
      sections.push(
        `[... omitted L${headEndLine + 1}-L${midStartLine - 1} (${midStartLine - headEndLine - 1} lines) ...]`,
      );
    }
    sections.push(midLines.join('\n'));
    if (tailStartLine > midEndLine + 1) {
      sections.push(
        `[... omitted L${midEndLine + 1}-L${tailStartLine - 1} (${tailStartLine - midEndLine - 1} lines) ...]`,
      );
    }
  } else if (gapStart <= gapEnd) {
    sections.push(`[... omitted L${gapStart}-L${gapEnd} (${gapEnd - gapStart + 1} lines) ...]`);
  }
  if (tailLines.length > 0) {
    sections.push(tailLines.join('\n'));
  }

  const assembled = sections.join('\n');
  return Buffer.byteLength(assembled, 'utf8') <= maxBytes
    ? assembled
    : takeUtf8Prefix(assembled, maxBytes);
}

export interface InputFilterPacket {
  readonly userTaskSection: string;
  readonly recentAssistantSection: string;
  readonly currentToolCallSection: string;
  readonly stageFocusSection?: string;
  readonly numberedRawOutputSection: string;
  readonly packetText: string;
}

export interface BuildInputFilterPacketInput {
  readonly messages: readonly AgentMessage[];
  readonly fallbackUserInput?: string;
  readonly toolName: string;
  readonly toolArgs: unknown;
  readonly rawText: string;
  readonly originalBytes: number;
  readonly totalLines: number;
  readonly isError?: boolean;
  readonly stageFocus?: string;
}

/**
 * Pure 4-part relevance lens packet builder for admission-time semantic distillation:
 * 1. Original User Task (<= 3 KiB)
 * 2. Immediate Agent Intent (recent assistant messages <= 2 KiB + current tool call <= 1 KiB)
 * 3. Optional Current Stage / Focus snapshot (<= 1 KiB)
 * 4. Numbered Raw Tool Output (<= 96 KiB head+middle+tail)
 */
export function buildInputFilterPacket(input: BuildInputFilterPacketInput): InputFilterPacket {
  const userTaskSection = buildInputFilterUserTaskSection(
    input.messages,
    input.fallbackUserInput,
    INPUT_FILTER_USER_TASK_MAX_BYTES,
  );
  const recentAssistantSection = extractRecentAssistantIntent(
    input.messages,
    INPUT_FILTER_ASSISTANT_INTENT_MAX_BYTES,
  );
  const currentToolCallSection = formatCurrentToolCallSection(input.toolName, input.toolArgs, {
    isError: input.isError,
    maxBytes: INPUT_FILTER_TOOL_CALL_MAX_BYTES,
  });
  const stageTrimmed = input.stageFocus?.trim();
  const stageFocusSection =
    stageTrimmed && stageTrimmed.length > 0
      ? capUtf8WithSuffix(stageTrimmed, INPUT_FILTER_STAGE_FOCUS_MAX_BYTES, '\n[... truncated]')
      : undefined;
  const numberedRawOutputSection = formatNumberedRawToolOutput(
    input.rawText,
    INPUT_FILTER_RAW_OUTPUT_MAX_BYTES,
  );

  const hasStage = Boolean(stageFocusSection);
  const errorTag = input.isError ? ', isError=true' : '';
  const parts: string[] = [
    '# Oversized Tool Output Distillation Request',
    `## 1. Original User Task\n${userTaskSection}`,
    `## 2. Immediate Agent Intent\n### Recent Assistant Messages\n${recentAssistantSection}\n\n### Current Tool Call\n${currentToolCallSection}`,
  ];
  if (hasStage) {
    parts.push(`## 3. Current Stage / Focus\n${stageFocusSection!}`);
  }
  const outputIndex = hasStage ? 4 : 3;
  parts.push(
    `## ${outputIndex}. Numbered Raw Tool Output (tool=${input.toolName}, original_bytes=${input.originalBytes}, lines=${input.totalLines}${errorTag})\n${numberedRawOutputSection}`,
  );
  return {
    userTaskSection,
    recentAssistantSection,
    currentToolCallSection,
    ...(stageFocusSection ? { stageFocusSection } : {}),
    numberedRawOutputSection,
    packetText: parts.join('\n\n'),
  };
}

/**
 * Formats the single admitted replacement tool-result text for a distilled output.
 * Never rewritten later (100% append-only KV-cache friendly).
 */
export function formatFilteredInputAdmission(
  record: ContextStubRecord,
  distilledText: string,
  filterModel: string,
  options: { readonly isError?: boolean } = {},
): string {
  const boundedDistilled = capUtf8WithSuffix(
    distilledText.trim(),
    INPUT_FILTER_DISTILLED_MAX_BYTES,
    '\n[... distilled output truncated at 3 KiB]',
  );
  const errorTag = options.isError ? ' isError=true' : '';
  return (
    `[filtered-input handle=${record.handle} tool=${record.toolName} original_bytes=${record.bytes} lines=${record.totalLines} filter_model=${filterModel}${errorTag}]\n` +
    `${boundedDistilled}\n\n` +
    `Full raw output saved under handle="${record.handle}" (sha256=${record.sha256Prefix}, ${record.totalLines} lines). Call expand_evidence(handle="${record.handle}", offset=..., limit=..., query=...) if you need exact verbatim lines.`
  );
}

export interface ToolOutputFilterUsageEvent {
  readonly sessionId: string;
  readonly turnId: string;
  readonly label: typeof INPUT_FILTER_REASON;
  readonly model: string;
  readonly usage: AssistantMessage['usage'];
}

export interface DistillToolOutputEvaluatorInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly handle: string;
  readonly filterModel: string;
  readonly filterEffort: string;
  readonly packet: InputFilterPacket;
  readonly signal?: AbortSignal;
}

export interface DistillToolOutputDeps extends RunIsolatedAuxTextCallDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly onFilterUsage?: (event: ToolOutputFilterUsageEvent) => void;
  /** Optional custom evaluator override (primarily for deterministic unit testing). */
  readonly evaluateFilter?: (
    input: DistillToolOutputEvaluatorInput,
  ) => Promise<IsolatedAuxTextCallResult>;
}

export interface DistillToolOutputInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly record: ContextStubRecord;
  readonly messages: readonly AgentMessage[];
  readonly fallbackUserInput?: string;
  readonly toolArgs: unknown;
  readonly isError: boolean;
  readonly stageFocus?: string;
  readonly filterModel: string;
  readonly filterEffort: string;
  readonly previewStrategy?: PreviewStrategy;
  readonly classification?: ToolOutputClassification;
  readonly signal?: AbortSignal;
}

export interface DistillToolOutputResult {
  readonly outcome: 'filtered' | 'fallback_stub';
  readonly admittedText: string;
  readonly admittedBytes: number;
  readonly model: string;
  readonly effort: string;
  readonly durationMs: number;
  readonly error?: string;
}

/**
 * Distills an oversized tool output off-thread via `runIsolatedAuxTextCall` (`tools: []`),
 * recording aux usage and `[advisor-lab]` telemetry, and failing open deterministically to
 * `formatImmutableContextStub` on any error, timeout, or empty response.
 */
export async function distillToolOutput(
  deps: DistillToolOutputDeps,
  input: DistillToolOutputInput,
): Promise<DistillToolOutputResult> {
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? Date.now;
  const packet = buildInputFilterPacket({
    messages: input.messages,
    ...(input.fallbackUserInput !== undefined ? { fallbackUserInput: input.fallbackUserInput } : {}),
    toolName: input.record.toolName,
    toolArgs: input.toolArgs,
    rawText: input.record.text,
    originalBytes: input.record.bytes,
    totalLines: input.record.totalLines,
    isError: input.isError,
    ...(input.stageFocus !== undefined ? { stageFocus: input.stageFocus } : {}),
  });

  const startedAt = nowMs();
  let evaluation: IsolatedAuxTextCallResult;
  try {
    evaluation = deps.evaluateFilter
      ? await deps.evaluateFilter({
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolName: input.record.toolName,
          handle: input.record.handle,
          filterModel: input.filterModel,
          filterEffort: input.filterEffort,
          packet,
          ...(input.signal ? { signal: input.signal } : {}),
        })
      : await runIsolatedAuxTextCall(deps, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          reason: INPUT_FILTER_REASON,
          modelSpec: input.filterModel,
          effort: input.filterEffort,
          systemPrompt: INPUT_FILTER_SYSTEM_PROMPT,
          userText: packet.packetText,
          timeoutMs: deps.timeoutMs ?? INPUT_FILTER_CALL_TIMEOUT_MS,
          unconfiguredError: 'input_filter_model_resolver_unconfigured',
          ...(input.signal ? { signal: input.signal } : {}),
        });
  } catch (error) {
    evaluation = {
      text: '',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const durationMs = Math.max(0, nowMs() - startedAt);
  const effectiveModel = evaluation.model ?? input.filterModel;

  if (evaluation.usage) {
    deps.onFilterUsage?.({
      sessionId: input.sessionId,
      turnId: input.turnId,
      label: INPUT_FILTER_REASON,
      model: effectiveModel,
      usage: evaluation.usage,
    });
  }

  const distilledTrimmed = evaluation.text.trim();
  const succeeded = !evaluation.error && distilledTrimmed.length > 0;
  const outcome: 'filtered' | 'fallback_stub' = succeeded ? 'filtered' : 'fallback_stub';
  const admittedText = succeeded
    ? formatFilteredInputAdmission(input.record, distilledTrimmed, effectiveModel, {
        isError: input.isError,
      })
    : formatImmutableContextStub(input.record, {
        isError: input.isError,
        ...(input.previewStrategy ? { previewStrategy: input.previewStrategy } : {}),
        ...(input.classification ? { classification: input.classification } : {}),
      });
  const admittedBytes = Buffer.byteLength(admittedText, 'utf8');

  log.info('input filter settled', {
    sessionId: input.sessionId,
    turnId: input.turnId,
    toolName: input.record.toolName,
    handle: input.record.handle,
    originalBytes: input.record.bytes,
    admittedBytes,
    totalLines: input.record.totalLines,
    model: effectiveModel,
    effort: input.filterEffort,
    outcome,
    durationMs,
    ...(evaluation.error ? { error: evaluation.error } : {}),
  });

  emitLabTelemetry(
    'input_filter_settled',
    {
      session_id: input.sessionId,
      tool_name: input.record.toolName,
      handle: input.record.handle,
      original_bytes: input.record.bytes,
      admitted_bytes: admittedBytes,
      model: effectiveModel,
      effort: input.filterEffort,
      outcome,
      duration_ms: durationMs,
      input_tokens: evaluation.usage?.input ?? 0,
      output_tokens: evaluation.usage?.output ?? 0,
      ...(evaluation.error ? { error: evaluation.error } : {}),
    },
    env,
  );

  return {
    outcome,
    admittedText,
    admittedBytes,
    model: effectiveModel,
    effort: input.filterEffort,
    durationMs,
    ...(evaluation.error ? { error: evaluation.error } : {}),
  };
}
