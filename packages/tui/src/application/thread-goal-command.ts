import { resolveGoalPresetByName } from '../tui/features/goal/presets.js';

export type TuiGoalConfigFields = {
  tokenBudget?: number | null;
  turnBudget?: number | null;
  timeBudgetSeconds?: number | null;
  verifyCommand?: string | null;
};

export type TuiThreadGoalCommandIntent =
  | { kind: 'menu' }
  | { kind: 'help' }
  | { kind: 'view' }
  | ({
      kind: 'create';
      objective: string;
    } & TuiGoalConfigFields)
  | ({
      kind: 'configure';
    } & TuiGoalConfigFields)
  | {
      kind: 'verify';
      verifyCommand: string | null;
    }
  | {
      kind: 'budget';
      tokenBudget: number | null;
    }
  | { kind: 'clear' }
  | { kind: 'edit' }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'error'; message: string };

export const TUI_THREAD_GOAL_COMMAND_HELP =
  '/goal: open the interactive Goal menu.\n' +
  '/goal [prefixes] <objective>: start a Goal (or update the current Goal).\n' +
  '  Presets: quick (30m/15r), work (2h/50r), night|overnight (12h/200r), day (24h/400r), marathon (48h/800r), unlimited\n' +
  '  Limits: 30m, 12h, 1d, 200r, t=50M, 50mt, 1bt, budget=50M (use =clear to uncap)\n' +
  '  Verify: !pytest or !"pnpm test && pnpm lint"\n' +
  '/goal [prefixes]: apply limits or verify command without changing the objective.\n' +
  '/goal verify <command | clear>: set or clear the shell verify gate verbatim.\n' +
  '/goal status: print the current Goal summary.\n' +
  '/goal pause | resume | edit | clear: control the current Goal.';

/**
 * Boundary characters that may separate a relaxed `budget=<value>`
 * directive from objective text: whitespace, CJK punctuation & kana
 * (U+3000–U+30FF), CJK ideographs (U+4E00–U+9FFF), full/half-width forms
 * (U+FF00–U+FFEF) and the horizontal ellipsis. Deliberately an ALLOWLIST —
 * ASCII punctuation is not a boundary, so technical text keeps its tail.
 * Mirrors the Desktop parser in `@mavis/ui` `lib/thread-goal-slash.ts`.
 */
const RELAXED_BOUNDARY = '[\\s\\u2026\\u3000-\\u30FF\\u4E00-\\u9FFF\\uFF00-\\uFFEF]';
const LEADING_BUDGET_RE = new RegExp(`^budget=([A-Za-z0-9.]+)(?=$|${RELAXED_BOUNDARY})`, 'iu');
const TRAILING_BUDGET_RE = new RegExp(`(^|${RELAXED_BOUNDARY})budget=([A-Za-z0-9.]+)$`, 'iu');
const SEPARATOR_BEFORE_RE = /[\s…、。！，：；？]+$/u;
const SEPARATOR_AFTER_RE = /^[\s…、。！，：；？]+/u;

const TIME_PREFIX_RE = /^([0-9]+(?:\.[0-9]+)?)([mhd])$/i;
const TURNS_PREFIX_RE = /^([0-9]+)r$/i;
const TOKENS_COMPACT_RE = /^([0-9]+(?:\.[0-9]+)?)([kmb])t$/i;

function isClearToken(raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  return (
    normalized === 'clear' ||
    normalized === 'null' ||
    normalized === 'none' ||
    normalized === 'off' ||
    raw.trim() === '0'
  );
}

function parseTrailingBudget(
  body: string,
): { value: number | null | 'invalid'; head: string } | null {
  const trimmed = body.trimEnd();
  const lastSpace = trimmed.search(/\s\S*$/);
  const tail = lastSpace === -1 ? trimmed : trimmed.slice(lastSpace + 1);
  if (!/^budget=[A-Za-z0-9.]*$/i.test(tail)) return null;
  const rawValue = tail.slice('budget='.length);
  const head = lastSpace === -1 ? '' : trimmed.slice(0, lastSpace).trimEnd();
  return { value: parseBudgetValue(rawValue), head };
}

type BudgetDirectiveExtraction =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'double' }
  | { kind: 'value'; value: number | null; objective: string };

/**
 * Extract a `budget=<value>` directive from the start or end of a body.
 * Strict trailing token first (may surface `'invalid'`), then the relaxed
 * trailing form (CJK boundary, valid values only), then the relaxed
 * leading form; a valid directive at both ends is `'double'`.
 */
function extractBudgetDirective(body: string): BudgetDirectiveExtraction {
  const trimmed = body.trim();
  const strict = parseTrailingBudget(trimmed);
  if (strict?.value === 'invalid') return { kind: 'invalid' };

  let value: number | null | undefined;
  let head: string | undefined;
  if (strict) {
    value = strict.value;
    head = strict.head;
  } else {
    const relaxed = TRAILING_BUDGET_RE.exec(trimmed);
    if (relaxed) {
      const parsed = parseBudgetValue(relaxed[2] ?? '');
      if (parsed !== 'invalid') {
        value = parsed;
        head = trimmed.slice(0, relaxed.index + (relaxed[1] ?? '').length);
      }
    }
  }
  if (head !== undefined && value !== undefined) {
    const objective = head.replace(SEPARATOR_BEFORE_RE, '').trim();
    const leftover = LEADING_BUDGET_RE.exec(objective);
    if (leftover && parseBudgetValue(leftover[1] ?? '') !== 'invalid') {
      return { kind: 'double' };
    }
    return { kind: 'value', value, objective };
  }

  const leading = LEADING_BUDGET_RE.exec(trimmed);
  if (leading) {
    const parsed = parseBudgetValue(leading[1] ?? '');
    if (parsed !== 'invalid') {
      const objective = trimmed.slice(leading[0].length).replace(SEPARATOR_AFTER_RE, '').trim();
      return { kind: 'value', value: parsed, objective };
    }
  }
  return { kind: 'none' };
}

function parseBudgetValue(raw: string): number | null | 'invalid' {
  const value = raw.trim();
  if (!value) return 'invalid';
  if (isClearToken(value)) return null;
  const match = value.toLowerCase().match(/^([0-9]+(?:\.[0-9]+)?)([kmb])?$/);
  if (!match) return 'invalid';
  const [, numberText, suffix] = match;
  const parsed = Number(numberText);
  if (!Number.isFinite(parsed) || parsed <= 0) return 'invalid';
  const multiplier =
    suffix === 'k' ? 1_000 : suffix === 'm' ? 1_000_000 : suffix === 'b' ? 1_000_000_000 : 1;
  const result = Math.round(parsed * multiplier);
  return Number.isSafeInteger(result) && result > 0 ? result : 'invalid';
}

function parseTimeDurationSeconds(raw: string, allowBareSeconds = false): number | null | 'invalid' {
  const value = raw.trim();
  if (!value) return 'invalid';
  if (isClearToken(value)) return null;
  const match = TIME_PREFIX_RE.exec(value);
  if (match) {
    const parsed = Number(match[1]);
    if (!Number.isFinite(parsed) || parsed <= 0) return 'invalid';
    const unit = match[2]!.toLowerCase();
    const multiplier = unit === 'm' ? 60 : unit === 'h' ? 3_600 : 86_400;
    const seconds = Math.round(parsed * multiplier);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 'invalid';
  }
  if (allowBareSeconds && /^[0-9]+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 'invalid';
  }
  return 'invalid';
}

function parseTurnCount(raw: string, allowSuffix = false): number | null | 'invalid' {
  const value = raw.trim();
  if (!value) return 'invalid';
  if (isClearToken(value)) return null;
  const stripped = allowSuffix ? value.replace(/r$/i, '') : value;
  if (!/^[0-9]+$/.test(stripped)) return 'invalid';
  const count = Number(stripped);
  return Number.isSafeInteger(count) && count > 0 ? count : 'invalid';
}

type VerifyPrefixScan =
  | { kind: 'ok'; command: string; nextIndex: number }
  | { kind: 'error'; message: string };

function scanVerifyPrefix(input: string, startIndex: number): VerifyPrefixScan {
  const afterBang = startIndex + 1;
  if (afterBang >= input.length || /\s/.test(input[afterBang]!)) {
    return {
      kind: 'error',
      message: 'Verify prefix ! needs a command, e.g. `!pytest` or `!"pnpm test && pnpm lint"`.',
    };
  }
  const quote = input[afterBang];
  if (quote === '"' || quote === "'") {
    let command = '';
    let i = afterBang + 1;
    let closed = false;
    while (i < input.length) {
      const ch = input[i]!;
      if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === quote || next === '\\') {
          command += next;
          i += 2;
          continue;
        }
      }
      if (ch === quote) {
        closed = true;
        i += 1;
        break;
      }
      command += ch;
      i += 1;
    }
    if (!closed) {
      return {
        kind: 'error',
        message: `Unclosed quote in verify command prefix: close the matching ${quote}.`,
      };
    }
    if (!command.trim()) {
      return {
        kind: 'error',
        message: 'Verify command cannot be empty. Use `/goal verify clear` to disable it.',
      };
    }
    if (i < input.length && !/\s/.test(input[i]!)) {
      return {
        kind: 'error',
        message: 'Add whitespace after the closing quote of the verify command prefix.',
      };
    }
    return { kind: 'ok', command: command.trim(), nextIndex: i };
  }

  let end = afterBang;
  while (end < input.length && !/\s/.test(input[end]!)) end += 1;
  const command = input.slice(afterBang, end);
  if (!command.trim()) {
    return {
      kind: 'error',
      message: 'Verify prefix ! needs a command, e.g. `!pytest` or `!"pnpm test"`.',
    };
  }
  return { kind: 'ok', command, nextIndex: end };
}

type PrefixScanResult =
  | { kind: 'error'; message: string }
  | {
      kind: 'ok';
      matchedCount: number;
      hasTokenBudget: boolean;
      config: TuiGoalConfigFields;
      rest: string;
    };

function scanLeadingPrefixes(input: string): PrefixScanResult {
  let index = 0;
  let matchedCount = 0;
  let sawNonPresetPrefix = false;
  let presetDefaults: {
    timeBudgetSeconds: number | null;
    turnBudget: number | null;
    tokenBudget: number | null;
  } | undefined;
  let hasExplicitTime = false;
  let hasExplicitTurn = false;
  let hasExplicitToken = false;
  const explicit: TuiGoalConfigFields = {};

  while (index < input.length) {
    while (index < input.length && /\s/.test(input[index]!)) index += 1;
    if (index >= input.length) break;

    if (input[index] === '!') {
      const scanned = scanVerifyPrefix(input, index);
      if (scanned.kind === 'error') return scanned;
      explicit.verifyCommand = scanned.command;
      index = scanned.nextIndex;
      matchedCount += 1;
      sawNonPresetPrefix = true;
      continue;
    }

    let tokenEnd = index;
    while (tokenEnd < input.length && !/\s/.test(input[tokenEnd]!)) tokenEnd += 1;
    const token = input.slice(index, tokenEnd);
    const lower = token.toLowerCase();

    // Presets are recognized strictly at the start among prefixes so ordinary objective words stay untouched.
    if (!sawNonPresetPrefix) {
      const preset = resolveGoalPresetByName(token);
      if (preset) {
        presetDefaults = {
          timeBudgetSeconds: preset.timeBudgetSeconds,
          turnBudget: preset.turnBudget,
          tokenBudget: preset.tokenBudget,
        };
        index = tokenEnd;
        matchedCount += 1;
        continue;
      }
    }

    if (lower.startsWith('time=')) {
      const rawValue = token.slice('time='.length);
      const parsed = parseTimeDurationSeconds(rawValue, true);
      if (parsed === 'invalid') {
        return {
          kind: 'error',
          message: `Bad time value: use <n>m, <n>h, <n>d, positive seconds, or 'clear' (got "${rawValue}").`,
        };
      }
      explicit.timeBudgetSeconds = parsed;
      hasExplicitTime = true;
      index = tokenEnd;
      matchedCount += 1;
      sawNonPresetPrefix = true;
      continue;
    }

    if (lower.startsWith('rounds=')) {
      const rawValue = token.slice('rounds='.length);
      const parsed = parseTurnCount(rawValue, true);
      if (parsed === 'invalid') {
        return {
          kind: 'error',
          message: `Bad rounds value: use a positive integer or 'clear' (got "${rawValue}").`,
        };
      }
      explicit.turnBudget = parsed;
      hasExplicitTurn = true;
      index = tokenEnd;
      matchedCount += 1;
      sawNonPresetPrefix = true;
      continue;
    }

    if (lower.startsWith('t=')) {
      const rawValue = token.slice('t='.length);
      const parsed = parseBudgetValue(rawValue);
      if (parsed === 'invalid') {
        return {
          kind: 'error',
          message: `Bad token budget value: use a positive integer, K/M/B suffix, or 'clear' (got "${rawValue}").`,
        };
      }
      explicit.tokenBudget = parsed;
      hasExplicitToken = true;
      index = tokenEnd;
      matchedCount += 1;
      sawNonPresetPrefix = true;
      continue;
    }

    if (lower.startsWith('budget=')) {
      const rawValue = token.slice('budget='.length);
      const parsed = parseBudgetValue(rawValue);
      if (parsed === 'invalid') {
        return {
          kind: 'error',
          message: `Bad budget value: use a positive integer, K/M/B suffix, or 'clear' (got "${rawValue}").`,
        };
      }
      explicit.tokenBudget = parsed;
      hasExplicitToken = true;
      index = tokenEnd;
      matchedCount += 1;
      sawNonPresetPrefix = true;
      continue;
    }

    const timeMatch = TIME_PREFIX_RE.exec(token);
    if (timeMatch) {
      const parsed = parseTimeDurationSeconds(token, false);
      if (parsed === 'invalid' || parsed === null) {
        return {
          kind: 'error',
          message: `Time limit must be positive (use \`time=clear\` to remove; got "${token}").`,
        };
      }
      explicit.timeBudgetSeconds = parsed;
      hasExplicitTime = true;
      index = tokenEnd;
      matchedCount += 1;
      sawNonPresetPrefix = true;
      continue;
    }

    const turnsMatch = TURNS_PREFIX_RE.exec(token);
    if (turnsMatch) {
      const parsed = parseTurnCount(turnsMatch[1]!, false);
      if (parsed === 'invalid' || parsed === null) {
        return {
          kind: 'error',
          message: `Round limit must be positive (use \`rounds=clear\` to remove; got "${token}").`,
        };
      }
      explicit.turnBudget = parsed;
      hasExplicitTurn = true;
      index = tokenEnd;
      matchedCount += 1;
      sawNonPresetPrefix = true;
      continue;
    }

    const compactTokensMatch = TOKENS_COMPACT_RE.exec(token);
    if (compactTokensMatch) {
      const numeric = Number(compactTokensMatch[1]);
      const unit = compactTokensMatch[2]!.toLowerCase();
      const multiplier = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1_000_000_000;
      const value = Math.round(numeric * multiplier);
      if (!Number.isFinite(numeric) || numeric <= 0 || !Number.isSafeInteger(value) || value <= 0) {
        return {
          kind: 'error',
          message: `Token budget must be positive (use \`t=clear\` to remove; got "${token}").`,
        };
      }
      explicit.tokenBudget = value;
      hasExplicitToken = true;
      index = tokenEnd;
      matchedCount += 1;
      sawNonPresetPrefix = true;
      continue;
    }

    // First non-prefix token stops prefix parsing so objective text is never mangled.
    break;
  }

  const config: TuiGoalConfigFields = {};
  if (presetDefaults) {
    config.timeBudgetSeconds = hasExplicitTime
      ? explicit.timeBudgetSeconds
      : presetDefaults.timeBudgetSeconds;
    config.turnBudget = hasExplicitTurn ? explicit.turnBudget : presetDefaults.turnBudget;
    config.tokenBudget = hasExplicitToken ? explicit.tokenBudget : presetDefaults.tokenBudget;
  } else {
    if (hasExplicitTime) config.timeBudgetSeconds = explicit.timeBudgetSeconds;
    if (hasExplicitTurn) config.turnBudget = explicit.turnBudget;
    if (hasExplicitToken) config.tokenBudget = explicit.tokenBudget;
  }
  if (explicit.verifyCommand !== undefined) config.verifyCommand = explicit.verifyCommand;

  return {
    kind: 'ok',
    matchedCount,
    hasTokenBudget: hasExplicitToken,
    config,
    rest: input.slice(index).trim(),
  };
}

export function parseTuiThreadGoalCommand(rawArgs: string): TuiThreadGoalCommandIntent {
  const tail = rawArgs.trim();
  if (!tail) return { kind: 'menu' };

  const firstSpace = tail.search(/\s/);
  const headRaw = firstSpace === -1 ? tail : tail.slice(0, firstSpace);
  const head = headRaw.toLowerCase();

  if (head === 'budget') {
    return {
      kind: 'error',
      message: '/goal budget needs a value: `/goal budget=50M` or `/goal budget=clear`.',
    };
  }
  if (/^budget=[A-Za-z0-9.]*$/i.test(headRaw) && tail.length === headRaw.length) {
    const rawBudget = headRaw.slice('budget='.length);
    const parsed = parseBudgetValue(rawBudget);
    if (parsed === 'invalid') {
      return {
        kind: 'error',
        message: `Bad budget value: use a positive integer, K/M/B suffix, or 'clear' (got "${rawBudget}").`,
      };
    }
    return { kind: 'budget', tokenBudget: parsed };
  }

  if (head === 'verify') {
    if (firstSpace === -1) {
      return {
        kind: 'error',
        message: '/goal verify needs a command: `/goal verify pnpm test` or `/goal verify clear`.',
      };
    }
    const rawCommand = tail.slice(firstSpace).trim();
    if (!rawCommand) {
      return {
        kind: 'error',
        message: '/goal verify needs a command: `/goal verify pnpm test` or `/goal verify clear`.',
      };
    }
    const lowered = rawCommand.toLowerCase();
    if (lowered === 'clear' || lowered === 'none' || lowered === 'off') {
      return { kind: 'verify', verifyCommand: null };
    }
    return { kind: 'verify', verifyCommand: rawCommand };
  }

  switch (head) {
    case 'status':
      return tail.length > headRaw.length
        ? { kind: 'error', message: '/goal status takes no arguments.' }
        : { kind: 'view' };
    case 'clear':
    case 'cancel':
    case 'delete':
      return tail.length > headRaw.length
        ? { kind: 'error', message: '/goal clear takes no arguments.' }
        : { kind: 'clear' };
    case 'edit':
      return tail.length > headRaw.length
        ? { kind: 'error', message: '/goal edit takes no arguments.' }
        : { kind: 'edit' };
    case 'pause':
      return tail.length > headRaw.length
        ? { kind: 'error', message: '/goal pause takes no arguments.' }
        : { kind: 'pause' };
    case 'resume':
      return tail.length > headRaw.length
        ? { kind: 'error', message: '/goal resume takes no arguments.' }
        : { kind: 'resume' };
    case 'help':
      return { kind: 'help' };
    default: {
      const scanned = scanLeadingPrefixes(tail);
      if (scanned.kind === 'error') {
        return { kind: 'error', message: scanned.message };
      }

      const extraction = extractBudgetDirective(scanned.rest);
      if (extraction.kind === 'invalid') {
        return {
          kind: 'error',
          message:
            'Bad budget value: use a positive integer, K/M/B suffix, or `clear`/`null` to remove the cap.',
        };
      }
      if (extraction.kind === 'double' || (extraction.kind === 'value' && scanned.hasTokenBudget)) {
        return {
          kind: 'error',
          message: 'Token budget is specified more than once: keep a single token budget directive.',
        };
      }

      const config: TuiGoalConfigFields = { ...scanned.config };
      let objective = scanned.rest;
      let totalMatched = scanned.matchedCount;
      if (extraction.kind === 'value') {
        config.tokenBudget = extraction.value;
        objective = extraction.objective;
        totalMatched += 1;
      }

      if (totalMatched === 0) {
        return { kind: 'create', objective: tail };
      }
      if (!objective) {
        return { kind: 'configure', ...config };
      }
      return { kind: 'create', objective, ...config };
    }
  }
}
