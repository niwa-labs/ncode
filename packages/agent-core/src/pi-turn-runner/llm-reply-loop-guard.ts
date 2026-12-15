import { deflateSync } from 'node:zlib';
import type { AssistantMessageEvent } from '@earendil-works/pi-ai';

// Ported in part from an MIT-licensed project; see THIRD_PARTY_NOTICES.md.
//
// A model can fall into a loop it never leaves: its reasoning goes on as
// "Now." "Writing." "Go." "Let me write." "OK." … with a word or two changing
// between rounds, until the reply's token limit. The guard reads
// the reply's reasoning and text as they stream and says when either has become
// such a loop, so the stream can be ended with an error instead of running on.
//
// The reply is cut into units, its lines and sentences. A loop is a long run of
// units that are nearly all the same few: of the last LOOP_WINDOW units of a
// channel, no more than LOOP_DISTINCT different ones. Code, a table, a list or a
// log differ line to line in their names, numbers and cells, and a unit with no
// word and no emoji in it (a brace, a rule, a row of hex or numbers) is not
// counted at all. An emoji counts as a word: a reply stuck emitting the same
// emoji (#592) is a loop like any other. A loop with no break in it
// ("mcp mcp mcp …", "🤯🤯🤯…") is read on its own once a unit grows to
// UNIT_MOST characters. Such a run may also be marks alone, with no letter,
// digit or emoji (">>>>…", "⇒⇒⇒…", "✗ ✗ ✗ …"); those are read as a loop only
// when one short piece repeats exactly, since a long line of a few marks can be
// a real answer (Morse code, a Brainfuck program).

/** Units of a channel looked at. */
export const LOOP_WINDOW = 256;
/**
 * Most different units the window may hold and still be a loop; kept low so
 * ordinary repetitive output is further from the line.
 */
export const LOOP_DISTINCT = 16;
/** How long a unit grows without a break before it is taken whole. */
const UNIT_MOST = 4096;
/** How much of a unit tells it apart. */
const UNIT_KEPT = 256;
/** Units cut at UNIT_MOST in a row, each the same few words, that are a loop. */
const RUN_ON_UNITS = 3;
/** Most different words a run-on loop has. */
const RUN_ON_DISTINCT = 8;
/** Chunk length scanned for repeating tool-call arguments. */
const TOOL_CALL_CHUNK_SIZE = UNIT_MOST;
/** Max repetition period checked in tool-call arguments. */
const TOOL_CALL_MAX_PERIOD = 64;
/** 16 × 4 KiB = 64 KiB consecutive periodic chunks for multi-character tool-call loops. */
const TOOL_CALL_MULTI_CHAR_CHUNKS = 16;
/** 64 × 4 KiB = 256 KiB consecutive periodic chunks for single-character repetition (padding/spaces/zeros). */
const TOOL_CALL_SINGLE_CHAR_CHUNKS = 64;

/** Minimum block length before the opt-in zlib repetition breaker samples compression ratio. */
export const ZLIB_BREAKER_MIN_CHARS = 4_000;
/** Character stride between consecutive zlib compression ratio checks once past the minimum. */
export const ZLIB_BREAKER_CHECK_STRIDE_CHARS = 512;
/** Rolling tail window length fed to zlib.deflateSync for O(1) bounded checks. */
export const ZLIB_BREAKER_MAX_WINDOW_CHARS = 8_192;
/** Compression ratio ceiling (`compressed.length / window.length`) signaling a degenerate loop. */
export const ZLIB_BREAKER_RATIO_THRESHOLD = 0.08;

export type LLMReplyLoopChannel = 'reasoning' | 'text' | 'toolcall';

/**
 * Retryable typed error thrown/attached when the opt-in logprob-free `zlib.deflateSync`
 * stream breaker detects extreme degenerate repetition (`ratio < 0.08`) on a streaming block.
 */
export class ModelRepetitionLoopError extends Error {
  readonly code = 'llm_reply_loop' as const;
  readonly llmStreamFailure = true as const;
  readonly retryable = true as const;
  readonly channel: LLMReplyLoopChannel;
  readonly compressionRatio: number;
  readonly windowBytes: number;
  readonly compressedBytes: number;

  constructor(input: {
    readonly channel: LLMReplyLoopChannel;
    readonly compressionRatio: number;
    readonly windowBytes: number;
    readonly compressedBytes: number;
  }) {
    const what =
      input.channel === 'toolcall'
        ? 'tool call arguments'
        : input.channel === 'reasoning'
          ? 'reasoning'
          : 'text';
    super(
      `ModelRepetitionLoopError: degenerate repetition loop detected in ${what} stream ` +
        `(zlib ratio=${input.compressionRatio.toFixed(4)} < ${ZLIB_BREAKER_RATIO_THRESHOLD}, ` +
        `compressed=${input.compressedBytes}B / window=${input.windowBytes}B).`,
    );
    this.name = 'ModelRepetitionLoopError';
    this.channel = input.channel;
    this.compressionRatio = input.compressionRatio;
    this.windowBytes = input.windowBytes;
    this.compressedBytes = input.compressedBytes;
  }
}

export interface ZlibStreamRepetitionTrip {
  readonly channel: LLMReplyLoopChannel;
  readonly ratio: number;
  readonly windowBytes: number;
  readonly compressedBytes: number;
  readonly error: ModelRepetitionLoopError;
}

class ZlibBlockMonitor {
  private totalChars = 0;
  private charsSinceLastCheck = 0;
  private window = '';

  constructor(
    private readonly channel: LLMReplyLoopChannel,
    private readonly minChars: number,
    private readonly strideChars: number,
    private readonly maxWindowChars: number,
    private readonly ratioThreshold: number,
  ) {}

  feed(delta: string): ZlibStreamRepetitionTrip | undefined {
    if (delta.length === 0) return undefined;
    this.totalChars += delta.length;
    this.charsSinceLastCheck += delta.length;
    this.window += delta;
    if (this.window.length > this.maxWindowChars) {
      this.window = this.window.slice(this.window.length - this.maxWindowChars);
    }
    if (this.totalChars < this.minChars) return undefined;
    if (this.charsSinceLastCheck < this.strideChars && this.totalChars - delta.length >= this.minChars) {
      return undefined;
    }
    this.charsSinceLastCheck = 0;
    const rawBuf = Buffer.from(this.window, 'utf8');
    if (rawBuf.length === 0) return undefined;
    const compressed = deflateSync(rawBuf, { level: 6 });
    const ratio = compressed.length / rawBuf.length;
    if (ratio < this.ratioThreshold) {
      const error = new ModelRepetitionLoopError({
        channel: this.channel,
        compressionRatio: ratio,
        windowBytes: rawBuf.length,
        compressedBytes: compressed.length,
      });
      return {
        channel: this.channel,
        ratio,
        windowBytes: rawBuf.length,
        compressedBytes: compressed.length,
        error,
      };
    }
    return undefined;
  }
}

export interface ZlibStreamRepetitionBreakerOptions {
  readonly minChars?: number;
  readonly strideChars?: number;
  readonly maxWindowChars?: number;
  readonly ratioThreshold?: number;
}

/**
 * Logprob-free streaming repetition breaker using `zlib.deflateSync(..., { level: 6 })`.
 * Monitors `thinking_delta`, `text_delta`, and `toolcall_delta` independently and trips
 * with `ModelRepetitionLoopError` when `compressed.length / window.length < 0.08`.
 */
export class ZlibStreamRepetitionBreaker {
  private readonly minChars: number;
  private readonly strideChars: number;
  private readonly maxWindowChars: number;
  private readonly ratioThreshold: number;
  private readonly reasoning: ZlibBlockMonitor;
  private readonly text: ZlibBlockMonitor;
  private readonly toolCalls = new Map<number, ZlibBlockMonitor>();

  constructor(options: ZlibStreamRepetitionBreakerOptions = {}) {
    this.minChars = options.minChars ?? ZLIB_BREAKER_MIN_CHARS;
    this.strideChars = options.strideChars ?? ZLIB_BREAKER_CHECK_STRIDE_CHARS;
    this.maxWindowChars = options.maxWindowChars ?? ZLIB_BREAKER_MAX_WINDOW_CHARS;
    this.ratioThreshold = options.ratioThreshold ?? ZLIB_BREAKER_RATIO_THRESHOLD;
    this.reasoning = new ZlibBlockMonitor(
      'reasoning',
      this.minChars,
      this.strideChars,
      this.maxWindowChars,
      this.ratioThreshold,
    );
    this.text = new ZlibBlockMonitor(
      'text',
      this.minChars,
      this.strideChars,
      this.maxWindowChars,
      this.ratioThreshold,
    );
  }

  feed(event: AssistantMessageEvent): ZlibStreamRepetitionTrip | undefined {
    if (event.type === 'thinking_delta') {
      return this.reasoning.feed(event.delta);
    }
    if (event.type === 'text_delta') {
      return this.text.feed(event.delta);
    }
    if (event.type === 'toolcall_start') {
      this.toolCalls.set(
        event.contentIndex,
        new ZlibBlockMonitor(
          'toolcall',
          this.minChars,
          this.strideChars,
          this.maxWindowChars,
          this.ratioThreshold,
        ),
      );
      return undefined;
    }
    if (event.type === 'toolcall_delta') {
      let mon = this.toolCalls.get(event.contentIndex);
      if (!mon) {
        mon = new ZlibBlockMonitor(
          'toolcall',
          this.minChars,
          this.strideChars,
          this.maxWindowChars,
          this.ratioThreshold,
        );
        this.toolCalls.set(event.contentIndex, mon);
      }
      return mon.feed(event.delta);
    }
    if (event.type === 'toolcall_end') {
      this.toolCalls.delete(event.contentIndex);
      return undefined;
    }
    return undefined;
  }
}

export interface LLMReplyLoopTrip {
  readonly reasoning: boolean;
  readonly channel?: LLMReplyLoopChannel;
  /** The different units, the most frequent first (at most 40 characters each). */
  readonly units: readonly string[];
  readonly window: number;
  /** The loop had no break: `units` are its words and `window` its length in characters. */
  readonly runOn: boolean;
  /** Present when tripped by the opt-in `zlib.deflateSync` repetition stream breaker. */
  readonly zlibBreaker?: boolean;
  readonly zlibRatio?: number;
  readonly zlibCompressedBytes?: number;
  readonly error?: ModelRepetitionLoopError;
}

export function llmReplyLoopChannel(trip: LLMReplyLoopTrip): LLMReplyLoopChannel {
  return trip.channel ?? (trip.reasoning ? 'reasoning' : 'text');
}

/** What the agent and the logs are told of a loop. Never carries more than a few short quotes. */
export function llmReplyLoopMessage(trip: LLMReplyLoopTrip): string {
  if (trip.zlibBreaker && trip.error) {
    return trip.error.message;
  }
  const channel = llmReplyLoopChannel(trip);
  const what =
    channel === 'toolcall' ? 'tool call arguments' : channel === 'reasoning' ? 'reasoning' : 'text';
  const quoted = trip.units.slice(0, 6).map((unit) => JSON.stringify(unit));
  if (trip.units.length > 6) quoted.push('…');
  return trip.runOn
    ? `The reply was stopped: the model's ${what} was stuck in a loop, its last ${trip.window} characters ` +
        `the same few words over and over without a break (${quoted.join(' ')}), and would have run on to its output limit. Ask again.`
    : `The reply was stopped: the model's ${what} was stuck in a loop, its last ${trip.window} lines and ` +
        `sentences all among the same ${trip.units.length} (${quoted.join(' ')}), and would have run on to its output limit. Ask again.`;
}

export interface LLMReplyLoopGuardOptions {
  /** Strictly opt-in logprob-free zlib stream repetition breaker (`--structural-guards`). */
  readonly zlibRepetitionBreaker?: boolean;
}

/** Reads one reply's stream events; one guard per physical attempt. */
export class LLMReplyLoopGuard {
  private readonly think = new UnitRun();
  private readonly text = new UnitRun();
  private readonly toolCalls = new Map<number, ToolCallLoopRun>();
  private readonly zlibBreaker?: ZlibStreamRepetitionBreaker;
  /** The reply has said something the agent acts on: text or a tool call. */
  spoke = false;

  constructor(options: LLMReplyLoopGuardOptions = {}) {
    if (options.zlibRepetitionBreaker === true) {
      this.zlibBreaker = new ZlibStreamRepetitionBreaker();
    }
  }

  feed(event: AssistantMessageEvent): LLMReplyLoopTrip | undefined {
    if (this.zlibBreaker) {
      const zlibTrip = this.zlibBreaker.feed(event);
      if (zlibTrip) {
        return {
          reasoning: zlibTrip.channel === 'reasoning',
          channel: zlibTrip.channel,
          units: [`zlib:${zlibTrip.ratio.toFixed(4)}`],
          window: zlibTrip.windowBytes,
          runOn: true,
          zlibBreaker: true,
          zlibRatio: zlibTrip.ratio,
          zlibCompressedBytes: zlibTrip.compressedBytes,
          error: zlibTrip.error,
        };
      }
    }
    if (event.type === 'thinking_delta') {
      const trip = this.think.add(event.delta);
      return trip ? { ...trip, reasoning: true } : undefined;
    }
    if (event.type === 'text_delta') {
      if (event.delta.trim().length > 0) this.spoke = true;
      return this.text.add(event.delta);
    }
    if (event.type === 'toolcall_start') {
      this.spoke = true;
      this.toolCalls.set(event.contentIndex, new ToolCallLoopRun());
      return undefined;
    }
    if (event.type === 'toolcall_delta') {
      this.spoke = true;
      let run = this.toolCalls.get(event.contentIndex);
      if (!run) {
        run = new ToolCallLoopRun();
        this.toolCalls.set(event.contentIndex, run);
      }
      return run.add(event.delta);
    }
    if (event.type === 'toolcall_end') {
      this.toolCalls.delete(event.contentIndex);
      return undefined;
    }
    return undefined;
  }
}

interface UnitCount {
  n: number;
  /** As it was first written, for the error to quote. */
  readonly text: string;
  /** When it first came, to quote them in order. */
  readonly at: number;
}

const LETTER = /\p{L}/u;
const DIGIT = /\p{Nd}/u;
const WORD_CHAR = /[\p{L}\p{Nd}_]/u;
const SPACE = /\s/u;
const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u;
const VISIBLE = /\S/u;
const UNIT_TAIL = /[.!?。！？,，;；:：…\s]+$/u;
/** A word, or one emoji: the tokens a run-on loop is counted in. */
const TOKEN = /[\p{L}\p{Nd}_]+|\p{Extended_Pictographic}/gu;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;

class UnitRun {
  private cur = '';
  /** `cur` ends in a sentence's stop: a space after it ends the unit. */
  private stop = false;
  /** `cur` has a letter, for a stop after it to end a sentence. */
  private lettered = false;
  private readonly ring: string[] = new Array<string>(LOOP_WINDOW);
  private n = 0;
  private readonly counts = new Map<string, UnitCount>();
  /** Units in a row cut at UNIT_MOST, each the same few words over and over. */
  private runOn = 0;

  add(s: string): (Omit<LLMReplyLoopTrip, 'reasoning'> & { reasoning: false }) | undefined {
    for (const c of s) {
      if (c === '\n' || (this.stop && SPACE.test(c))) {
        const trip = this.end();
        if (trip) return trip;
        continue;
      }
      this.cur += c;
      if (c === '.' || c === '!' || c === '?') {
        // A sentence's stop, not a list's number (1.) or a decimal.
        this.stop = this.lettered;
      } else if (c === '。' || c === '！' || c === '？') {
        const trip = this.end();
        if (trip) return trip;
        continue;
      } else {
        this.stop = false;
        this.lettered = this.lettered || LETTER.test(c);
      }
      if (this.cur.length >= UNIT_MOST) {
        const words = runOnWords(this.cur);
        if (words) {
          this.runOn += 1;
          if (this.runOn >= RUN_ON_UNITS) {
            return { reasoning: false, units: words, window: this.runOn * UNIT_MOST, runOn: true };
          }
        } else {
          this.runOn = 0;
        }
        const trip = this.end();
        if (trip) return trip;
      }
    }
    return undefined;
  }

  /** Takes the unit written so far; says whether the window has become a loop with it. */
  private end(): (Omit<LLMReplyLoopTrip, 'reasoning'> & { reasoning: false }) | undefined {
    const raw = this.cur;
    if (raw.length < UNIT_MOST) {
      // A break; a long unit before it that still runs on keeps the count.
      if (raw.length < UNIT_MOST / 8 || !runOnWords(raw)) this.runOn = 0;
    }
    this.cur = '';
    this.stop = false;
    this.lettered = false;
    const key = unitKey(raw);
    if (key === undefined) return undefined;
    const slot = this.n % LOOP_WINDOW;
    if (this.n >= LOOP_WINDOW) {
      const old = this.ring[slot];
      const count = old === undefined ? undefined : this.counts.get(old);
      if (count && old !== undefined) {
        count.n -= 1;
        if (count.n === 0) this.counts.delete(old);
      }
    }
    this.ring[slot] = key;
    let count = this.counts.get(key);
    if (!count) {
      const trimmed = raw.trim();
      const chars = Array.from(trimmed);
      count = {
        n: 0,
        text: chars.length > 40 ? `${chars.slice(0, 40).join('')}…` : trimmed,
        at: this.n,
      };
      this.counts.set(key, count);
    }
    count.n += 1;
    this.n += 1;
    if (this.n < LOOP_WINDOW || this.counts.size > LOOP_DISTINCT) return undefined;
    const all = [...this.counts.values()].sort((a, b) => b.n - a.n || a.at - b.at);
    return {
      reasoning: false,
      units: all.map((entry) => entry.text),
      window: LOOP_WINDOW,
      runOn: false,
    };
  }
}

class ToolCallLoopRun {
  private cur = '';
  private runOn = 0;
  private maxPeriod = 0;

  add(delta: string): LLMReplyLoopTrip | undefined {
    if (delta.length === 0) return undefined;
    this.cur += delta;
    while (this.cur.length >= TOOL_CALL_CHUNK_SIZE) {
      const chunk = this.cur.slice(0, TOOL_CALL_CHUNK_SIZE);
      this.cur = this.cur.slice(TOOL_CALL_CHUNK_SIZE);
      const match = detectPeriodicChunk(chunk);
      if (match) {
        this.runOn += 1;
        this.maxPeriod = Math.max(this.maxPeriod, match.period);
        const requiredChunks =
          this.maxPeriod === 1 ? TOOL_CALL_SINGLE_CHAR_CHUNKS : TOOL_CALL_MULTI_CHAR_CHUNKS;
        if (this.runOn >= requiredChunks) {
          return {
            reasoning: false,
            channel: 'toolcall',
            units: match.units,
            window: this.runOn * TOOL_CALL_CHUNK_SIZE,
            runOn: true,
          };
        }
      } else {
        this.runOn = 0;
        this.maxPeriod = 0;
      }
    }
    return undefined;
  }
}

function detectPeriodicChunk(
  chunk: string,
): { readonly units: readonly string[]; readonly period: number } | undefined {
  for (let p = 1; p <= TOOL_CALL_MAX_PERIOD && 4 * p <= chunk.length; p += 1) {
    let i = p;
    while (i < chunk.length && chunk[i] === chunk[i - p]) i += 1;
    if (i === chunk.length) {
      // For multi-character periods, preserve the non-trivial content filter for pure numeric/blank noise
      // while allowing single-character repetition (bounded by the 256 KiB threshold) and worded/symbolic loops.
      if (p > 1 && !hasWordOrEmoji(chunk) && (LETTER_OR_DIGIT.test(chunk) || !VISIBLE.test(chunk))) {
        return undefined;
      }
      const sample = chunk.slice(0, Math.min(3 * p, chunk.length));
      const trimmed = sample.trim();
      return { units: [trimmed.length > 0 ? trimmed : sample], period: p };
    }
  }
  return undefined;
}

/**
 * Whether `s`, written with no break, is the same few words, emoji or marks
 * over and over, and which. A long line of prose, code, JSON, base64 or a table
 * row has many different words (its names, numbers and cells) or none; marks
 * alone count only as one short piece repeated exactly.
 */
export function runOnWords(s: string): string[] | undefined {
  const worded = hasWordOrEmoji(s);
  // Otherwise marks alone (`>>>`, `⇒ ⇒`, `✗ ✗`): no letter or digit, and not blank.
  if (!worded && (LETTER_OR_DIGIT.test(s) || !VISIBLE.test(s))) return undefined;
  // One piece repeated: a word or a few with no space between.
  for (let p = 1; p <= 64 && 4 * p <= s.length; p += 1) {
    let i = p;
    while (i < s.length && s[i] === s[i - p]) i += 1;
    if (i === s.length) return [s.slice(0, Math.min(3 * p, s.length)).trim()];
  }
  if (!worded) return undefined;
  const counts = new Map<string, number>();
  let words = 0;
  for (const [word] of s.toLowerCase().matchAll(TOKEN)) {
    words += 1;
    counts.set(word, (counts.get(word) ?? 0) + 1);
    if (counts.size > RUN_ON_DISTINCT) return undefined;
  }
  // A few long words: not read as a loop.
  if (words * 32 < s.length) return undefined;
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([word]) => word);
}

/**
 * What tells a unit apart, and whether it counts: its words, without case or
 * its closing stop. A unit with no word and no emoji in it is no sentence and
 * is left out.
 */
function unitKey(raw: string): string | undefined {
  const s = raw.trim().replace(UNIT_TAIL, '');
  if (!hasWordOrEmoji(s)) return undefined;
  const lower = s.toLowerCase();
  return lower.length > UNIT_KEPT ? lower.slice(0, UNIT_KEPT) : lower;
}

function hasWordOrEmoji(s: string): boolean {
  return hasWord(s) || PICTOGRAPH.test(s);
}

/** A run of letters with no digit in it (Now, Writing, 好), not 0x00, v2 or a hash. */
function hasWord(s: string): boolean {
  let letters = false;
  let digits = false;
  for (const c of `${s} `) {
    if (WORD_CHAR.test(c)) {
      letters = letters || LETTER.test(c);
      digits = digits || DIGIT.test(c);
      continue;
    }
    if (letters && !digits) return true;
    letters = false;
    digits = false;
  }
  return false;
}
