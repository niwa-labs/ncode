import type {
  AssistantMessage,
  AssistantMessageDiagnostic,
  AssistantMessageEvent,
} from '@earendil-works/pi-ai';

export const LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE = 'mavis.llm_stream_failure';

export const LLM_STREAM_FAILURE_CODES = [
  'llm_first_event_timeout',
  'llm_stream_idle_timeout',
  'llm_empty_response',
  'llm_reply_loop',
] as const;

export type LLMStreamFailureCode = (typeof LLM_STREAM_FAILURE_CODES)[number];

const LLM_STREAM_FAILURE_CODE_SET: ReadonlySet<string> = new Set(LLM_STREAM_FAILURE_CODES);

export interface ReplyLoopHit {
  readonly reasoning: boolean;
  readonly units: readonly string[];
  readonly window: number;
  readonly runOn: boolean;
}

const LETTER_RE = /\p{L}/u;
const DIGIT_RE = /\p{Nd}/u;
const WORD_CHAR_RE = /[\p{L}\p{Nd}_]/u;
const SPACE_RE = /\s/u;
const ALNUM_RE = /[\p{L}\p{Nd}]/u;
const NON_SPACE_RE = /\S/u;
const TRAILING_PUNCT_RE = /[.!?。！？,，;；:：…\s]+$/u;
const TOKEN_RE = /[\p{L}\p{Nd}_]+|\p{Extended_Pictographic}/gu;
const EMOJI_RE = /\p{Extended_Pictographic}/u;

const RING_WINDOW = 256;
const MAX_DISTINCT_UNITS = 16;
const MAX_NORMALIZED_LINE_CHARS = 256;
const MAX_PREVIEW_CODE_POINTS = 40;
const RUN_ON_CHUNK_CHARS = 4_096;
const RUN_ON_TRIGGER_CHUNKS = 3;
const RUN_ON_RESET_MIN_CHARS = RUN_ON_CHUNK_CHARS / 8;
const MAX_PERIODIC_STRIDE = 64;
const MAX_RUN_ON_DISTINCT_TOKENS = 8;

export function isLLMStreamFailureCode(value: unknown): value is LLMStreamFailureCode {
  return typeof value === 'string' && LLM_STREAM_FAILURE_CODE_SET.has(value);
}

export function createStreamFailureDiagnostic(
  code: LLMStreamFailureCode,
  message: string,
  details?: AssistantMessageDiagnostic['details'],
): AssistantMessageDiagnostic {
  return {
    type: LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE,
    timestamp: Date.now(),
    error: {
      name: 'LLMStreamFailure',
      message,
      code,
    },
    ...(details ? { details } : {}),
  };
}

export function withStreamFailureDiagnostic(
  message: AssistantMessage,
  code: LLMStreamFailureCode,
  errorMessage: string,
  details?: AssistantMessageDiagnostic['details'],
): AssistantMessage {
  return {
    ...message,
    content: [...message.content],
    stopReason: 'error',
    errorMessage,
    diagnostics: [
      ...(message.diagnostics ?? []),
      createStreamFailureDiagnostic(code, errorMessage, details),
    ],
  };
}

export function readStreamFailureCode(input: {
  readonly final?: AssistantMessage;
  readonly thrown?: unknown;
}): LLMStreamFailureCode | undefined {
  try {
    const diagnostics = input.final?.diagnostics;
    if (Array.isArray(diagnostics)) {
      for (let index = diagnostics.length - 1; index >= 0; index -= 1) {
        const entry = diagnostics[index];
        if (entry?.type !== LLM_STREAM_FAILURE_DIAGNOSTIC_TYPE) continue;
        const code = entry.error?.code;
        if (isLLMStreamFailureCode(code)) return code;
      }
    }
    const thrown = input.thrown as { llmStreamFailure?: unknown; code?: unknown } | undefined;
    if (thrown && typeof thrown === 'object' && thrown.llmStreamFailure === true) {
      return isLLMStreamFailureCode(thrown.code) ? thrown.code : undefined;
    }
  } catch {
    // Ignore malformed diagnostic payloads.
  }
  return undefined;
}

export function formatReplyLoopMessage(hit: ReplyLoopHit): string {
  const channel = hit.reasoning ? 'reasoning' : 'text';
  const preview = hit.units.slice(0, 6).map((unit) => JSON.stringify(unit));
  if (hit.units.length > 6) preview.push('\u2026');
  return hit.runOn
    ? `The reply was stopped: the model's ${channel} was stuck in a loop, its last ${hit.window} characters the same few words over and over without a break (${preview.join(' ')}), and would have run on to its output limit. Ask again.`
    : `The reply was stopped: the model's ${channel} was stuck in a loop, its last ${hit.window} lines and sentences all among the same ${hit.units.length} (${preview.join(' ')}), and would have run on to its output limit. Ask again.`;
}

interface UnitCountEntry {
  n: number;
  readonly text: string;
  readonly at: number;
}

class ChannelLoopDetector {
  private cur = '';
  private stop = false;
  private lettered = false;
  private readonly ring: Array<string | undefined> = new Array(RING_WINDOW);
  private n = 0;
  private readonly counts = new Map<string, UnitCountEntry>();
  private runOn = 0;

  add(delta: string): ReplyLoopHit | undefined {
    for (const ch of delta) {
      if (ch === '\n' || (this.stop && SPACE_RE.test(ch))) {
        const hit = this.end();
        if (hit) return hit;
        continue;
      }
      this.cur += ch;
      if (ch === '.' || ch === '!' || ch === '?') {
        this.stop = this.lettered;
      } else if (ch === '\u3002' || ch === '\uFF01' || ch === '\uFF1F') {
        const hit = this.end();
        if (hit) return hit;
        continue;
      } else {
        this.stop = false;
        this.lettered = this.lettered || LETTER_RE.test(ch);
      }
      if (this.cur.length >= RUN_ON_CHUNK_CHARS) {
        const runOnUnits = detectRunOn(this.cur);
        if (runOnUnits) {
          this.runOn += 1;
          if (this.runOn >= RUN_ON_TRIGGER_CHUNKS) {
            return {
              reasoning: false,
              units: runOnUnits,
              window: this.runOn * RUN_ON_CHUNK_CHARS,
              runOn: true,
            };
          }
        } else {
          this.runOn = 0;
        }
        const hit = this.end();
        if (hit) return hit;
      }
    }
    return undefined;
  }

  private end(): ReplyLoopHit | undefined {
    const raw = this.cur;
    if (
      raw.length < RUN_ON_CHUNK_CHARS &&
      (raw.length < RUN_ON_RESET_MIN_CHARS || !detectRunOn(raw))
    ) {
      this.runOn = 0;
    }
    this.cur = '';
    this.stop = false;
    this.lettered = false;
    const key = normalizeLine(raw);
    if (key === undefined) return undefined;
    const slot = this.n % RING_WINDOW;
    if (this.n >= RING_WINDOW) {
      const evicted = this.ring[slot];
      const existing = evicted === undefined ? undefined : this.counts.get(evicted);
      if (existing && evicted !== undefined) {
        existing.n -= 1;
        if (existing.n === 0) this.counts.delete(evicted);
      }
    }
    this.ring[slot] = key;
    let entry = this.counts.get(key);
    if (!entry) {
      const trimmed = raw.trim();
      const chars = Array.from(trimmed);
      entry = {
        n: 0,
        text:
          chars.length > MAX_PREVIEW_CODE_POINTS
            ? `${chars.slice(0, MAX_PREVIEW_CODE_POINTS).join('')}\u2026`
            : trimmed,
        at: this.n,
      };
      this.counts.set(key, entry);
    }
    entry.n += 1;
    this.n += 1;
    if (this.n < RING_WINDOW || this.counts.size > MAX_DISTINCT_UNITS) return undefined;
    return {
      reasoning: false,
      units: [...this.counts.values()]
        .sort((a, b) => b.n - a.n || a.at - b.at)
        .map((item) => item.text),
      window: RING_WINDOW,
      runOn: false,
    };
  }
}

export class ReplyLoopGuard {
  private readonly think = new ChannelLoopDetector();
  private readonly text = new ChannelLoopDetector();
  spoke = false;

  feed(event: AssistantMessageEvent): ReplyLoopHit | undefined {
    if (event.type === 'thinking_delta') {
      const hit = this.think.add(event.delta);
      return hit ? { ...hit, reasoning: true } : undefined;
    }
    if (event.type === 'text_delta') {
      if (event.delta.trim().length > 0) this.spoke = true;
      return this.text.add(event.delta);
    }
    if (event.type === 'toolcall_start' || event.type === 'toolcall_delta') {
      this.spoke = true;
    }
    return undefined;
  }
}

function detectRunOn(text: string): string[] | undefined {
  const meaningful = hasMeaningfulText(text);
  if (!meaningful && (ALNUM_RE.test(text) || !NON_SPACE_RE.test(text))) return undefined;
  for (let stride = 1; stride <= MAX_PERIODIC_STRIDE && 4 * stride <= text.length; stride += 1) {
    let index = stride;
    while (index < text.length && text[index] === text[index - stride]) index += 1;
    if (index === text.length) {
      return [text.slice(0, Math.min(3 * stride, text.length)).trim()];
    }
  }
  if (!meaningful) return undefined;
  const counts = new Map<string, number>();
  let total = 0;
  for (const [token] of text.toLowerCase().matchAll(TOKEN_RE)) {
    total += 1;
    counts.set(token, (counts.get(token) ?? 0) + 1);
    if (counts.size > MAX_RUN_ON_DISTINCT_TOKENS) return undefined;
  }
  if (total * 32 < text.length) return undefined;
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([token]) => token);
}

function normalizeLine(raw: string): string | undefined {
  const trimmed = raw.trim().replace(TRAILING_PUNCT_RE, '');
  if (!hasMeaningfulText(trimmed)) return undefined;
  const lower = trimmed.toLowerCase();
  return lower.length > MAX_NORMALIZED_LINE_CHARS
    ? lower.slice(0, MAX_NORMALIZED_LINE_CHARS)
    : lower;
}

function hasMeaningfulText(text: string): boolean {
  return hasPureLetterWord(text) || EMOJI_RE.test(text);
}

function hasPureLetterWord(text: string): boolean {
  let hasLetter = false;
  let hasDigit = false;
  for (const ch of `${text} `) {
    if (WORD_CHAR_RE.test(ch)) {
      hasLetter = hasLetter || LETTER_RE.test(ch);
      hasDigit = hasDigit || DIGIT_RE.test(ch);
      continue;
    }
    if (hasLetter && !hasDigit) return true;
    hasLetter = false;
    hasDigit = false;
  }
  return false;
}
