import { PTC_LIMITS } from '../../execution/ptc/contracts.js';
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

export interface OuterPrimary {
  /** Header placed ahead of `body` (e.g. `Script completed\nWall time X.X seconds\nOutput:`). */
  readonly header?: string;
  readonly body: string;
  /** Only a completed program's output may be shortened. */
  readonly truncatable: boolean;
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
export function buildOuterText(
  forced: readonly string[],
  consoleText: string | undefined,
  primary: OuterPrimary,
  spill?: PtcReturnSpill,
): OuterText {
  const prefix = forced.join('\n');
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
  const marker =
    '\n<ptc_error code="PTC_DELIVERY_INCOMPLETE">PTC output exceeded the outer result limit. Mandatory feedback or the program return was not delivered in full.</ptc_error>';
  const markerBytes = utf8Bytes(marker);
  const incompleteContent = `${truncateUtf8(prefix, PTC_LIMITS.maxOuterResultBytes - markerBytes)}${marker}`;
  return { text: incompleteContent, forcedContent: incompleteContent, incomplete: true };
}

function joinPresent(parts: readonly (string | undefined)[]): string {
  return parts.filter((part): part is string => part !== undefined && part !== '').join('\n');
}
