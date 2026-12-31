import { PTC_LIMITS } from '../../execution/ptc/contracts.js';
import type { PtcSyntaxHintKind } from '../../execution/ptc/preflight/syntax-frame.js';
import {
  PTC_RETURN_NOTICE_RESERVE_BYTES,
  ptcReturnTruncationNotice,
  spillPtcReturnValue,
  truncateUtf8,
  utf8Bytes,
  type PtcReturnArtifactWriter,
  type PtcReturnSpill,
} from '../../execution/ptc/return-spill.js';
import {
  shortenPtcReturnValue,
  type PtcReturnShortenReport,
  type PtcReturnShortenResult,
} from '../../execution/ptc/structured-return.js';
import { mediaDeliverySummary } from './media-projection.js';
import type { ChildFailureNote } from './ptc-observability.js';

/**
 * What a compile-time SyntaxError's outer text was built from, read once with
 * the text itself so the `ptc run_code finished` line and
 * `ptc_syntax_error_total` never parse the engine message again. Absent for
 * every other result, a SyntaxError the program threw while it ran included.
 */
export interface OuterSyntaxDiagnostics {
  /** Whether the source frame was rendered; false when the message named no line in the program. */
  readonly frameShown: boolean;
  /** Which directed hint the outer text carries; `none` when nothing was recognisable. */
  readonly hint: PtcSyntaxHintKind;
}

export interface OuterPrimary {
  /** Header placed ahead of `body` (e.g. `Script completed\nWall time X.X seconds\nOutput:`). */
  readonly header?: string;
  readonly body: string;
  /** Only a completed program's output may be shortened. */
  readonly truncatable: boolean;
  /** Trusted host reminder groups appended whole only when outer byte budget permits. */
  readonly trustedReminderGroups?: Iterable<readonly string[]>;
}

export interface ReturnValueTruncation {
  readonly shownBytes: number;
  readonly totalBytes: number;
  readonly spilled: boolean;
  /** How the value was shortened, for the `ptc run_code finished` line. */
  readonly report: PtcReturnShortenReport;
}

interface ReturnValueShortening {
  readonly prefix: string;
  readonly before: string;
  readonly body: string;
  readonly totalBytes: number;
  readonly shortened: PtcReturnShortenResult;
}

/**
 * `details.ptc` marks of a return value cut to fit the outer limit. The background-task delivery
 * check reads `return_truncated`: a cut return value never proves a task output body was shown.
 */
export function returnCutFields(cut: ReturnValueTruncation | undefined): {
  readonly return_truncated?: true;
  readonly return_spilled?: true;
} {
  if (!cut) return {};
  return cut.spilled
    ? { return_truncated: true, return_spilled: true }
    : { return_truncated: true };
}

export interface OuterText {
  readonly text: string;
  readonly forcedContent?: string;
  readonly incomplete?: true;
  readonly returnTruncated?: ReturnValueTruncation;
  /** Present when the return value was shortened; see withReturnSpill. */
  readonly returnShortening?: ReturnValueShortening;
}

/**
 * Host notes are kept whole at the start (`host_forced_content`); a return
 * value that does not fit in `PTC_LIMITS.maxOuterResultBytes` (64 KiB) is
 * shortened structurally (keeping JSON keys/structure where they fit) and
 * ends with a truncation notice. Only when host notes alone exceed the limit
 * does delivery become incomplete.
 */
const MAX_TRUSTED_REMINDERS_BYTES = 4 * 1024;
const INCOMPLETE_OUTER_MARKER =
  '\n<ptc_error code="PTC_DELIVERY_INCOMPLETE">PTC output exceeded the outer result limit. Mandatory feedback or the program return was not delivered in full.</ptc_error>';

function reminderBudgetBytes(
  basePrefix: string,
  consoleText: string | undefined,
  primary: OuterPrimary,
): number {
  const nonPrefixBytes =
    (consoleText ? utf8Bytes(consoleText) + 1 : 0) +
    (primary.header ? utf8Bytes(primary.header) + 1 : 0);
  const reserveBytes = primary.truncatable
    ? Math.max(utf8Bytes(INCOMPLETE_OUTER_MARKER), PTC_RETURN_NOTICE_RESERVE_BYTES) + 64
    : utf8Bytes(primary.body) + 1;
  return (
    PTC_LIMITS.maxOuterResultBytes -
    utf8Bytes(basePrefix) -
    (basePrefix ? 1 : 0) -
    nonPrefixBytes -
    reserveBytes
  );
}

function selectOuterPrefix(
  forced: readonly string[],
  consoleText: string | undefined,
  primary: OuterPrimary,
): string {
  const basePrefix = forced.join('\n');
  if (!primary.trustedReminderGroups) return basePrefix;
  const budget = reminderBudgetBytes(basePrefix, consoleText, primary);
  const keptReminders = collectBoundedTrustedReminders(primary.trustedReminderGroups, budget);
  return keptReminders.length > 0 ? [...forced, ...keptReminders].join('\n') : basePrefix;
}

export function buildOuterText(
  forced: readonly string[],
  consoleText: string | undefined,
  primary: OuterPrimary,
  spill?: PtcReturnSpill,
): OuterText {
  const prefix = selectOuterPrefix(forced, consoleText, primary);
  const forcedContent = prefix ? { forcedContent: prefix } : {};
  const leading = joinPresent([prefix, consoleText, primary.header]);
  const text = joinPresent([leading, primary.body]);
  if (utf8Bytes(text) <= PTC_LIMITS.maxOuterResultBytes) return { text, ...forcedContent };
  if (!primary.truncatable) return incompleteOuterText(prefix);
  const before = leading ? `${leading}\n` : '';
  const budget =
    PTC_LIMITS.maxOuterResultBytes - utf8Bytes(before) - 1 - PTC_RETURN_NOTICE_RESERVE_BYTES;
  const shortening: ReturnValueShortening = {
    prefix,
    before,
    body: primary.body,
    totalBytes: utf8Bytes(primary.body),
    shortened: shortenPtcReturnValue(primary.body, budget),
  };
  return placeReturnValue(shortening, spill);
}

/**
 * Saves the whole return value via `writeReturnArtifact`, then rewrites the
 * truncation note to name the saved artifact path (or failure code).
 */
export async function withReturnSpill(
  outer: OuterText,
  call: Parameters<typeof spillPtcReturnValue>[0],
  body: string,
  write: PtcReturnArtifactWriter,
): Promise<OuterText> {
  const spill = await spillPtcReturnValue(call, body, write);
  return outer.returnShortening ? placeReturnValue(outer.returnShortening, spill) : outer;
}

function placeReturnValue(shortening: ReturnValueShortening, spill?: PtcReturnSpill): OuterText {
  const { prefix, before, body, totalBytes, shortened } = shortening;
  const forcedContent = prefix ? { forcedContent: prefix } : {};
  const spilled = Boolean(spill && 'path' in spill);
  const limit = PTC_LIMITS.maxOuterResultBytes;
  if (shortened.report.mode !== 'head') {
    const shownBytes = utf8Bytes(shortened.text);
    const notice = ptcReturnTruncationNotice(shownBytes, totalBytes, spill, shortened.report);
    if (utf8Bytes(before) + shownBytes + 1 + utf8Bytes(notice) <= limit) {
      return {
        text: `${before}${shortened.text}\n${notice}`,
        ...forcedContent,
        returnTruncated: { shownBytes, totalBytes, spilled, report: shortened.report },
        returnShortening: shortening,
      };
    }
  }
  const report: PtcReturnShortenReport =
    shortened.report.mode === 'head'
      ? shortened.report
      : { ...shortened.report, mode: 'head', headReason: 'skeleton_over_budget' };
  const notice = (shown: number) => ptcReturnTruncationNotice(shown, totalBytes, spill);
  const available = limit - utf8Bytes(before) - utf8Bytes(`\n${notice(totalBytes)}`);
  if (available < 0) return incompleteOuterText(prefix);
  const shown = truncateUtf8(body, available);
  const shownBytes = utf8Bytes(shown);
  return {
    text: `${before}${shown}\n${notice(shownBytes)}`,
    ...forcedContent,
    returnTruncated: { shownBytes, totalBytes, spilled, report },
    returnShortening: shortening,
  };
}

function incompleteOuterText(prefix: string): OuterText {
  const markerBytes = utf8Bytes(INCOMPLETE_OUTER_MARKER);
  const incompleteContent = `${truncateUtf8(prefix, PTC_LIMITS.maxOuterResultBytes - markerBytes)}${INCOMPLETE_OUTER_MARKER}`;
  return { text: incompleteContent, forcedContent: incompleteContent, incomplete: true };
}

function joinPresent(parts: readonly (string | undefined)[]): string {
  return parts.filter((part): part is string => part !== undefined && part !== '').join('\n');
}

/**
 * Deduplicates trusted `<system-reminder>` blocks across all failed children of a `run_code`
 * call and enforces both a 4 KiB cap and the remaining outer 64 KiB budget so a reminder block
 * is always kept whole or skipped whole—never sliced mid-tag by `incompleteOuterText`.
 */
function collectBoundedTrustedReminders(
  groups: Iterable<readonly string[]>,
  availableOuterBytes: number = MAX_TRUSTED_REMINDERS_BYTES,
): readonly string[] {
  const capBytes = Math.min(MAX_TRUSTED_REMINDERS_BYTES, availableOuterBytes);
  if (capBytes <= 0) return [];
  const seen = new Set<string>();
  const kept: string[] = [];
  let usedBytes = 0;
  for (const group of groups) {
    for (const reminder of group) {
      if (!reminder || seen.has(reminder)) continue;
      seen.add(reminder);
      const bytes = utf8Bytes(reminder);
      const nextBytes = usedBytes + (kept.length > 0 ? 1 : 0) + bytes;
      if (nextBytes > capBytes) continue;
      kept.push(reminder);
      usedBytes = nextBytes;
    }
  }
  return kept;
}
