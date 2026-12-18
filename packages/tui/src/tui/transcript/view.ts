import { TranscriptReplayCache, type TranscriptRenderedUnit } from './replay-cache.js';
import { formatTokensPerSecond } from '../rendering/output-rate.js';
import { Markdown, Text } from '../engine/public.js';
import { projectAssistantContentForTerminal } from '../../application/assistant-content.js';
import { formatTuiDuration } from '../rendering/duration.js';
import type { Component } from '../rendering/component.js';
import { stripAnsi, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../rendering/text.js';
import { sanitizeTerminalText } from '../rendering/terminal-text.js';
import { wrapLiteralUserText } from './presentation/literal-text.js';
import type { TranscriptAttachment, TranscriptCell } from './model.js';
import { resolveTranscriptCellDisplayMode } from './model.js';
import {
  TranscriptPresentationController,
  type TranscriptDisplayModeResolver,
  type TranscriptMainMode,
} from './presentation/state.js';
import {
  TranscriptProjectionWindow,
  type TranscriptProjectionSource,
} from './projection-window.js';
import {
  formatTranscriptToolIdentity,
  normalizeToolName,
  resolveTranscriptToolDefinition,
  resolveTranscriptToolFailedAction,
} from './tool-definitions.js';
import { isBackgroundBashTranscriptCell, presentTranscriptToolEvidence } from './tool-evidence.js';
import { formatTuiToolSummary } from './presentation/tool-summary.js';
import { highlightSyntaxLines } from './presentation/syntax-highlight.js';
import { renderTuiAgentTeamSummary } from '../agent-team/summary.js';
import { renderTuiStructuredPreview } from './presentation/structured-preview.js';
import { renderTranscriptInspection } from './inspection.js';
import { renderDeliveredAssets } from './delivered-assets.js';
import {
  tuiChalk as chalk,
  tuiColors as colors,
  tuiMarkdownTheme as markdownTheme,
  tuiStreamingMarkdownTheme as streamingMarkdownTheme,
} from '../theme/runtime.js';
import { highlightTuiShellCommand } from '../theme/shell-command.js';
import { renderShellBlock } from './shell-block.js';
import {
  StreamingPresentationPacer,
  type StreamingPresentationClock,
} from './streaming-presentation.js';

export { TranscriptReplayCache as ReplayLineCache } from './replay-cache.js';

const ASSISTANT_ANCHOR_WIDTH = 2;
const ASSISTANT_ANCHOR_MARKER = '●';
const OSC133_ZONE_START = '\x1b]133;A\x07';
const OSC133_ZONE_END = '\x1b]133;B\x07';
const OSC133_ZONE_FINAL = '\x1b]133;C\x07';
/** Width of the `└ ` / `├ ` connector rendered before every tool row. */
const TOOL_ROW_CONNECTOR_WIDTH = 2;
/** Below this the command is too clipped to identify, so keep the row uniform instead. */
const MIN_SHELL_COMMAND_WIDTH = 12;
/**
 * Append-only rendering keeps at most this many final rows before trimming rows
 * that already sit in native scrollback, so frame cost stays bounded in long sessions.
 */
const APPEND_ONLY_RETAINED_ROWS = { high: 3_000, low: 1_500 } as const;
/** Child calls kept visible below a running `run_code` program in compact mode. */
const PTC_RUNNING_CHILD_LIMIT = 3;
/** Failed or interrupted child calls kept below a finished program in compact mode. */
const PTC_PROBLEM_CHILD_LIMIT = 3;
/** Leave room for the program description before giving up on keeping the row metadata. */
const MIN_PTC_DESCRIPTION_WIDTH = 8;
const TRANSCRIPT_VIEW_NOTICE_KEY = 'notice:hidden-turns';
const TRANSCRIPT_VIEW_SEPARATOR_PREFIX = 'separator:';

export interface TranscriptViewAnchor {
  /** Identity of the source snapshot this anchor was created from. */
  readonly owner: symbol;
  readonly key: string;
  /** Visible text characters before the anchor point inside its rendered entry. */
  readonly textBefore: number;
  /** Offset from the reference character (or line end) to the anchor column. */
  readonly columnDelta: number;
  readonly place:
    | { readonly kind: 'text'; readonly atEnd: boolean }
    | { readonly kind: 'blank'; readonly blankRowsAbove: number; readonly column: number };
}

export interface TranscriptViewPosition {
  readonly row: number;
  readonly col: number;
}

export interface TranscriptViewRowMap {
  readonly width: number;
  readonly height: number;
  /** Immutable lines of the rendered frame this map describes. */
  readonly lines: readonly string[];
  anchorAt(row: number, col?: number): TranscriptViewAnchor | undefined;
  positionOf(anchor: TranscriptViewAnchor): TranscriptViewPosition | undefined;
}

interface ViewRowMapEntry {
  readonly key: string;
  readonly row: number;
  readonly lines: readonly string[];
}

interface ViewTextChar {
  readonly col: number;
  readonly width: number;
}

class TranscriptFrameRowMap implements TranscriptViewRowMap {
  readonly height: number;
  private readonly entries: readonly ViewRowMapEntry[];
  private readonly entriesByKey: ReadonlyMap<string, ViewRowMapEntry>;

  constructor(
    private readonly owner: symbol,
    readonly width: number,
    readonly lines: readonly string[],
    entries: readonly ViewRowMapEntry[],
  ) {
    this.height = lines.length;
    this.entries = entries.filter((entry) => entry.lines.length > 0);
    this.entriesByKey = new Map(this.entries.map((entry) => [entry.key, entry]));
  }

  anchorAt(row: number, col = 0): TranscriptViewAnchor | undefined {
    if (!Number.isInteger(row) || row < 0 || row >= this.height) return undefined;
    const entry = this.entryAtRow(row);
    if (!entry) return undefined;
    const rowOffset = row - entry.row;
    const line = entry.lines[rowOffset];
    if (line === undefined) return undefined;
    const normalizedCol = Number.isFinite(col) ? Math.max(0, Math.floor(col)) : 0;
    const beforeChars = sumLineTextChars(entry.lines, 0, rowOffset);
    const currentChars = lineTextChars(line);
    if (currentChars.length === 0) {
      let blankRowsAbove = 0;
      for (let index = rowOffset - 1; index >= 0; index -= 1) {
        if (lineTextChars(entry.lines[index] ?? '').length > 0) break;
        blankRowsAbove += 1;
      }
      return {
        owner: this.owner,
        key: entry.key,
        textBefore: beforeChars,
        columnDelta: 0,
        place: { kind: 'blank', blankRowsAbove, column: normalizedCol },
      };
    }
    let consumed = 0;
    let reference: ViewTextChar | undefined;
    for (const char of currentChars) {
      if (char.col + char.width <= normalizedCol) {
        consumed += 1;
        continue;
      }
      reference = char;
      break;
    }
    if (!reference) {
      return {
        owner: this.owner,
        key: entry.key,
        textBefore: beforeChars + currentChars.length,
        columnDelta: normalizedCol - visibleWidth(stripAnsi(line)),
        place: { kind: 'text', atEnd: true },
      };
    }
    return {
      owner: this.owner,
      key: entry.key,
      textBefore: beforeChars + consumed,
      columnDelta: normalizedCol - reference.col,
      place: { kind: 'text', atEnd: false },
    };
  }

  positionOf(anchor: TranscriptViewAnchor): TranscriptViewPosition | undefined {
    if (!anchor || anchor.owner !== this.owner || typeof anchor.key !== 'string' || !anchor.place) {
      return undefined;
    }
    const entry = this.entriesByKey.get(anchor.key);
    if (!entry) return undefined;
    const rawTextBefore = Number.isFinite(anchor.textBefore)
      ? Math.max(0, Math.floor(anchor.textBefore))
      : 0;
    const rawDelta = Number.isFinite(anchor.columnDelta) ? Math.floor(anchor.columnDelta) : 0;
    if (anchor.place.kind === 'blank') {
      let index = 0;
      let count = 0;
      while (index < entry.lines.length && count < rawTextBefore) {
        count += lineTextChars(entry.lines[index] ?? '').length;
        index += 1;
      }
      const blankRowsAbove = Number.isFinite(anchor.place.blankRowsAbove)
        ? Math.max(0, Math.floor(anchor.place.blankRowsAbove))
        : 0;
      for (
        let blank = 0;
        blank < blankRowsAbove && index + 1 < entry.lines.length;
        blank += 1
      ) {
        if (lineTextChars(entry.lines[index + 1] ?? '').length > 0) break;
        index += 1;
      }
      const rowOffset = Math.min(index, entry.lines.length - 1);
      const line = entry.lines[rowOffset] ?? '';
      const width = visibleWidth(stripAnsi(line));
      const requested = Number.isFinite(anchor.place.column)
        ? Math.max(0, Math.floor(anchor.place.column))
        : 0;
      return {
        row: entry.row + Math.max(0, rowOffset),
        col: Math.max(0, Math.min(requested, width)),
      };
    }
    let remaining = rawTextBefore;
    let lastTextRow = -1;
    let lastTextWidth = 0;
    for (let lineIndex = 0; lineIndex < entry.lines.length; lineIndex += 1) {
      const line = entry.lines[lineIndex] ?? '';
      const chars = lineTextChars(line);
      const width = visibleWidth(stripAnsi(line));
      if (chars.length > 0) {
        lastTextRow = lineIndex;
        lastTextWidth = width;
      }
      if (anchor.place.atEnd) {
        if (remaining === chars.length && chars.length > 0) {
          // Keep an end-of-line boundary on the row holding its last character; trailing
          // blank rows must not move it, and the next wrapped row starts after it.
          return {
            row: entry.row + lineIndex,
            col: Math.max(0, Math.min(width + rawDelta, width)),
          };
        }
        if (remaining < chars.length) {
          const char = chars[remaining];
          if (!char) break;
          return {
            row: entry.row + lineIndex,
            col: Math.max(0, Math.min(char.col + rawDelta, width)),
          };
        }
        remaining -= chars.length;
        continue;
      }
      if (remaining >= chars.length) {
        remaining -= chars.length;
        continue;
      }
      const char = chars[remaining];
      if (!char) break;
      return {
        row: entry.row + lineIndex,
        col: Math.max(0, Math.min(char.col + rawDelta, width)),
      };
    }
    // Text cut off at this width can leave less text than was above the anchor.
    // Clamp to the entry's last row, matching the engine ChildLines fallback.
    if (anchor.place.atEnd && lastTextRow >= 0) {
      return {
        row: entry.row + lastTextRow,
        col: lastTextWidth,
      };
    }
    const lastIndex = Math.max(0, entry.lines.length - 1);
    const lastLine = entry.lines[lastIndex] ?? '';
    const lastWidth = visibleWidth(stripAnsi(lastLine));
    return {
      row: entry.row + lastIndex,
      col: Math.max(0, Math.min(lastWidth + rawDelta, lastWidth)),
    };
  }

  private entryAtRow(row: number): ViewRowMapEntry | undefined {
    let low = 0;
    let high = this.entries.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const entry = this.entries[middle];
      if (!entry) break;
      if (row < entry.row) high = middle - 1;
      else if (row >= entry.row + entry.lines.length) low = middle + 1;
      else return entry;
    }
    return undefined;
  }
}

export class TranscriptView implements Component {
  private readonly unitCache = new Map<string, TranscriptRenderedUnit>();
  private readonly replayCache = new TranscriptReplayCache();
  // Source-local revisions are meaningful only for this source, even after a frame reset.
  private previousSource: TranscriptProjectionSource | undefined;
  private readonly markdownComponents = new Map<string, Markdown>();
  // The theme each cached component was built with; a different theme needs a fresh component.
  private readonly markdownThemes = new Map<string, typeof markdownTheme>();
  private frameCache:
    | {
        signature: string;
        width: number;
        lines: string[];
        source?: TranscriptProjectionSource;
        sourceRevision?: number;
        presentationRevision: number;
        appendOnly: boolean;
        stableRows: number;
        holdMutableRows: boolean;
        rowMap: TranscriptViewRowMap;
      }
    | undefined;
  private performanceSnapshot = {
    sourceUnits: 0,
    projectedCells: 0,
    projectedUnits: 0,
    renderedUnits: 0,
    hiddenTurns: 0,
    foldedCells: 0,
    projectionVisitedCells: 0,
    windowRolls: 0,
    unitCacheEntries: 0,
    unitCacheHits: 0,
    unitCacheMisses: 0,
    frameCacheHit: false,
  };
  private frameUnitCacheHits = 0;
  private frameUnitCacheMisses = 0;
  private currentRowMap: TranscriptViewRowMap | undefined;
  private rowMapOwner = Symbol('transcript-view-source');
  private readonly projectionWindow: TranscriptProjectionWindow;

  private readonly displayModes: TranscriptDisplayModeResolver;
  private readonly workspaceDir: string;
  private readonly appendOnly: () => boolean;
  private readonly retainedRows: { readonly high: number; readonly low: number };
  private stableRows = 0;
  private holdMutableRows = false;
  /** First cell kept after trimming final rows in append-only mode. */
  private trimmedBeforeCellId: string | undefined;
  private discardedRows = 0;
  /**
   * Only a prefix that was fully stable in the previous rendered frame may be
   * trimmed. Current-frame stability is not enough: those rows may not have
   * reached the terminal yet.
   */
  private previousStableUnits: readonly { key: string; signature: string }[] = [];
  private previousStableRows = 0;
  private previousFrameWidth: number | undefined;
  private previousPresentationRevision: number | undefined;
  private previousAppendOnly = false;
  /** Paces re-presenting streaming assistant text; absent without a way to render later. */
  private readonly streamingPresentation: StreamingPresentationPacer | undefined;
  /** Whether the frame being rendered re-presented a unit's earlier lines. */
  private frameHeldStreamingUnit = false;

  constructor(
    private readonly cells:
      | (() => readonly TranscriptCell[] | TranscriptProjectionSource)
      | TranscriptProjectionSource,
    options: {
      maxInitialTurns?: number;
      maxCellsPerTurn?: number;
      maxProjectedTurns?: number;
      maxProjectedCells?: number;
      displayModes?: TranscriptDisplayModeResolver;
      workspaceDir?: string;
      /**
       * Regular terminal mode writes rendered rows into native scrollback, which
       * cannot be edited. Its projection must only grow at the end.
       */
      appendOnly?: () => boolean;
      /** Final-row bounds for trimming append-only output; defaults suit a terminal session. */
      retainedRows?: { readonly high: number; readonly low: number };
      /**
       * Schedules a later frame. When present, a streaming assistant unit may
       * re-present its last lines for a short interval sized by its render cost,
       * and this callback delivers the trailing frame with the newest text.
       */
      requestRender?: () => void;
      /** Test clock for streaming presentation pacing. */
      streamingPresentationClock?: StreamingPresentationClock;
    } = {},
  ) {
    this.streamingPresentation = options.requestRender
      ? new StreamingPresentationPacer(options.requestRender, options.streamingPresentationClock)
      : undefined;
    this.appendOnly = options.appendOnly ?? (() => false);
    this.retainedRows = options.retainedRows ?? APPEND_ONLY_RETAINED_ROWS;
    this.displayModes = options.displayModes ?? new TranscriptPresentationController();
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.projectionWindow = new TranscriptProjectionWindow(
      options.maxInitialTurns ?? 30,
      options.maxCellsPerTurn ?? 120,
      options.maxProjectedTurns ?? (options.maxInitialTurns ?? 30) * 2,
      options.maxProjectedCells ?? 1_000,
    );
  }

  invalidate(): void {
    this.streamingPresentation?.reset();
    this.unitCache.clear();
    this.replayCache.clear();
    for (const markdown of this.markdownComponents.values()) markdown.invalidate();
    this.frameCache = undefined;
    this.currentRowMap = undefined;
  }

  /**
   * Clear only state that assumes the terminal still owns the previously emitted
   * native scrollback. A full replay has erased that history, so the next frame
   * must render the retained projection from its original leading cell again.
   */
  resetNativeHistory(): void {
    this.resetRetainedDocumentState();
    this.frameCache = undefined;
    this.currentRowMap = undefined;
  }

  dispose(): void {
    this.resetRetainedDocumentState();
    this.streamingPresentation?.reset();
    this.unitCache.clear();
    this.replayCache.clear();
    this.markdownComponents.clear();
    this.markdownThemes.clear();
    this.frameCache = undefined;
    this.currentRowMap = undefined;
    this.projectionWindow.reset();
  }

  private resetRetainedDocumentState(): void {
    this.trimmedBeforeCellId = undefined;
    this.discardedRows = 0;
    this.stableRows = 0;
    this.holdMutableRows = false;
    this.previousStableUnits = [];
    this.previousStableRows = 0;
    this.previousFrameWidth = undefined;
    this.previousPresentationRevision = undefined;
    this.previousAppendOnly = false;
  }

  render(width: number): string[] {
    const sourceCells = this.resolveCells();
    const normalizedWidth = Math.max(0, Math.floor(width));
    const source = Array.isArray(sourceCells)
      ? undefined
      : (sourceCells as TranscriptProjectionSource);
    const sourceRevision = source?.revision;
    if (this.previousSource !== source) {
      this.invalidate();
      this.resetRetainedDocumentState();
      this.previousSource = source;
      this.rowMapOwner = Symbol('transcript-view-source');
    }
    const presentationRevision = this.displayModes.revision;
    const appendOnly = this.appendOnly();
    const canTrimPreviouslyRendered =
      appendOnly &&
      this.previousAppendOnly &&
      this.previousFrameWidth === normalizedWidth &&
      this.previousPresentationRevision === presentationRevision &&
      this.previousStableRows > this.retainedRows.high &&
      this.previousStableUnits.length > 1;
    if (
      source &&
      sourceRevision !== undefined &&
      this.frameCache?.source === source &&
      this.frameCache.sourceRevision === sourceRevision &&
      this.frameCache.presentationRevision === presentationRevision &&
      this.frameCache.appendOnly === appendOnly &&
      this.frameCache.width === normalizedWidth &&
      !canTrimPreviouslyRendered
    ) {
      this.stableRows = this.frameCache.stableRows;
      this.holdMutableRows = this.frameCache.holdMutableRows;
      this.currentRowMap = this.frameCache.rowMap;
      this.recordFrameCacheHit();
      return this.frameCache.lines;
    }

    if (!appendOnly) {
      this.trimmedBeforeCellId = undefined;
      this.replayCache.clear();
    }
    const projection = this.projectionWindow.project(sourceCells, {
      appendOnly,
      ...(appendOnly && this.trimmedBeforeCellId ? { afterCellId: this.trimmedBeforeCellId } : {}),
    });
    let projectedCells = projection.cells;
    if (this.trimmedBeforeCellId && !projection.trimmedFromAnchor) {
      const firstKept = projectedCells.findIndex((cell) => cell.id === this.trimmedBeforeCellId);
      // The source was replaced (new or switched Session); start from its projection.
      if (firstKept < 0) this.trimmedBeforeCellId = undefined;
      else projectedCells = projectedCells.slice(firstKept);
    }
    const trimmed = this.trimmedBeforeCellId !== undefined;
    const units = createRenderUnits(projectedCells);
    this.holdMutableRows = projectedCells.some(
      (cell) =>
        isMutableCell(cell) &&
        cell.kind !== 'user' &&
        cell.kind !== 'assistant' &&
        cell.kind !== 'assistant-preamble',
    );
    const unitSignatures = units.map((unit) => renderUnitSignature(unit, source));
    const frameSignature = `${presentationRevision}\u001C${
      projection.hiddenTurns
    }\u001C${appendOnly ? 'append' : 'window'}\u001C${
      this.trimmedBeforeCellId ?? ''
    }\u001C${unitSignatures.join('\u001F')}`;
    if (
      this.frameCache?.width === normalizedWidth &&
      this.frameCache.signature === frameSignature &&
      !canTrimPreviouslyRendered
    ) {
      this.stableRows = this.frameCache.stableRows;
      this.holdMutableRows = this.frameCache.holdMutableRows;
      this.currentRowMap = this.frameCache.rowMap;
      this.recordFrameCacheHit();
      return this.frameCache.lines;
    }

    this.resetFrameCacheMetrics();
    this.frameHeldStreamingUnit = false;
    const activeUnitKeys = new Set<string>();
    const noticeLines =
      projection.hiddenTurns > 0 && !trimmed
        ? [
            chalk.hex(colors.muted)(
              `↑ ${projection.hiddenTurns} earlier turns omitted from live projection`,
            ),
            ' ',
          ]
        : [];
    let lines: string[] = [...noticeLines];
    const rowMapEntries: ViewRowMapEntry[] = [];
    if (noticeLines.length > 0) {
      rowMapEntries.push({
        key: TRANSCRIPT_VIEW_NOTICE_KEY,
        row: 0,
        lines: noticeLines,
      });
    }
    // Rows before the first unit that can still change are final. Everything at
    // or after it stays live: its text may change, so it must not enter history.
    let stableRows = lines.length;
    let frontierOpen = true;
    let blockStart = lines.length;
    const unitRowStarts: number[] = [];
    const stableUnits: { key: string; signature: string }[] = [];
    units.forEach((unit, index) => {
      const next = units[index + 1];
      const key = renderUnitKey(unit);
      activeUnitKeys.add(key);
      const rendered = this.renderUnit(unit, next, normalizedWidth, unitSignatures[index] ?? '');
      const connectedToNext = isConnectedRenderUnit(unit, next);
      const unitFrameSignature = `${unitSignatures[index] ?? ''}\u001E${connectedToNext ? 'connected' : 'closed'}`;
      const rowsStart = lines.length;
      unitRowStarts.push(rowsStart);
      rowMapEntries.push({ key, row: rowsStart, lines: rendered });
      lines.push(...rendered);
      if (frontierOpen) {
        const finalRows = this.finalRowCount(unit, next, rendered.length);
        if (finalRows >= rendered.length) {
          stableRows = lines.length;
          stableUnits.push({ key, signature: unitFrameSignature });
        } else {
          // A separator belongs to the block after it; keep it live with a live block.
          stableRows = finalRows > 0 ? rowsStart + finalRows : blockStart;
          frontierOpen = false;
        }
      }
      blockStart = lines.length;
      if (next && rendered.length > 0 && !connectedToNext && !isPendingSteerUnit(next)) {
        rowMapEntries.push({
          key: `${TRANSCRIPT_VIEW_SEPARATOR_PREFIX}${key}`,
          row: lines.length,
          lines: [' '],
        });
        lines.push(' ');
      }
    });

    // A current frame may make a large batch of rows stable at once. Only the
    // prefix that was already fully stable in the previous frame is eligible;
    // newly stable rows must be emitted once before they can be discarded.
    let eligibleStableUnitCount = 0;
    if (canTrimPreviouslyRendered) {
      const limit = Math.min(stableUnits.length, this.previousStableUnits.length);
      while (
        eligibleStableUnitCount < limit &&
        stableUnits[eligibleStableUnitCount]?.key ===
          this.previousStableUnits[eligibleStableUnitCount]?.key &&
        stableUnits[eligibleStableUnitCount]?.signature ===
          this.previousStableUnits[eligibleStableUnitCount]?.signature
      ) {
        eligibleStableUnitCount += 1;
      }
    }
    // Keep the first previously-stable unit at the retained boundary. This also
    // keeps the separator before a newly-live unit on the safe side of the cut.
    const eligibleStableRows =
      eligibleStableUnitCount > 1
        ? Math.min(stableRows, unitRowStarts[eligibleStableUnitCount - 1] ?? stableRows)
        : 0;
    let renderedStableUnits = stableUnits;
    let cutRow = 0;
    if (appendOnly && eligibleStableRows > this.retainedRows.high) {
      // Drop whole leading units that were already emitted and are far above the
      // screen. Retained units render independently of earlier ones, so the result
      // is an exact suffix.
      const target = Math.max(
        0,
        Math.min(eligibleStableRows, lines.length - this.retainedRows.low),
      );
      let cutUnit = -1;
      const maxCutUnit = eligibleStableUnitCount - 1;
      const safeCuts = ptcSafeCutUnits(units, projectedCells);
      for (let index = 1; index < units.length && index <= maxCutUnit; index += 1) {
        if ((unitRowStarts[index] ?? Infinity) > target) break;
        if (safeCuts && !safeCuts[index]) continue;
        cutUnit = index;
      }
      const cut = cutUnit > 0 ? units[cutUnit] : undefined;
      const cutStart = unitRowStarts[cutUnit] ?? 0;
      if (cut && cutStart > 0) {
        this.trimmedBeforeCellId = renderUnitCells(cut)[0]?.id;
        this.discardedRows += cutStart;
        lines = lines.slice(cutStart);
        stableRows -= cutStart;
        renderedStableUnits = stableUnits.slice(cutUnit);
        cutRow = cutStart;
      }
    }
    this.pruneUnitCaches(activeUnitKeys);
    this.stableRows = stableRows;
    const rowMap = new TranscriptFrameRowMap(
      this.rowMapOwner,
      normalizedWidth,
      lines,
      cutRow > 0 ? shiftRowMapEntries(rowMapEntries, cutRow) : rowMapEntries,
    );
    this.currentRowMap = rowMap;
    // A frame that re-presented earlier streaming lines is behind its source;
    // the trailing render must build it again rather than reuse it.
    this.frameCache = this.frameHeldStreamingUnit
      ? undefined
      : {
          signature: frameSignature,
          width: normalizedWidth,
          lines,
          source,
          sourceRevision,
          presentationRevision,
          appendOnly,
          stableRows,
          holdMutableRows: this.holdMutableRows,
          rowMap,
        };
    this.previousStableUnits = appendOnly ? renderedStableUnits : [];
    this.previousStableRows = appendOnly ? stableRows : 0;
    this.previousFrameWidth = normalizedWidth;
    this.previousPresentationRevision = presentationRevision;
    this.previousAppendOnly = appendOnly;
    this.performanceSnapshot = {
      sourceUnits: sourceCells.length,
      projectedCells: projection.cells.length,
      projectedUnits: units.length,
      renderedUnits: this.frameUnitCacheMisses,
      hiddenTurns: projection.hiddenTurns,
      foldedCells: projection.foldedCells,
      projectionVisitedCells: projection.visitedCells,
      windowRolls: projection.windowRolls,
      unitCacheEntries: this.unitCache.size,
      unitCacheHits: this.frameUnitCacheHits,
      unitCacheMisses: this.frameUnitCacheMisses,
      frameCacheHit: false,
    };
    return lines;
  }

  shouldHoldMutableRows(): boolean {
    return this.holdMutableRows;
  }

  /**
   * Leading rows of the latest render that later updates cannot change. Rows
   * after this boundary belong to a step that is still running or streaming, or
   * to the last execution step whose connector depends on what follows.
   */
  getStableRowCount(): number {
    return this.stableRows;
  }

  /** Whether append-only output no longer starts at the projection's first cell. */
  isTrimmed(): boolean {
    return this.trimmedBeforeCellId !== undefined;
  }

  /** Leading rows dropped from append-only output since the previous call. */
  takeDiscardedRows(): number {
    const rows = this.discardedRows;
    this.discardedRows = 0;
    return rows;
  }

  /**
   * Map a rendered frame address to a stable anchor that survives rewrapping.
   * Anchors are resolved against the cached frame units without rendering them again.
   */
  anchorAt(row: number, col = 0): TranscriptViewAnchor | undefined {
    return this.currentRowMap?.anchorAt(row, col);
  }

  /** Resolve an anchor in the latest rendered frame. */
  positionOf(anchor: TranscriptViewAnchor): TranscriptViewPosition | undefined {
    return this.currentRowMap?.positionOf(anchor);
  }

  /** Immutable row mapping of the latest rendered frame; identical across frame-cache hits. */
  getRowMap(): TranscriptViewRowMap | undefined {
    return this.currentRowMap;
  }

  private finalRowCount(
    unit: TranscriptRenderUnit,
    next: TranscriptRenderUnit | undefined,
    renderedRows: number,
  ): number {
    if (isPendingSteerUnit(unit)) return 0;
    // A PTC child left running under a settled program renders as interrupted,
    // so only the program decides whether the group can still change.
    const cells = unit.kind === 'ptc-group' ? [unit.cell] : renderUnitCells(unit);
    // A submitted prompt stays pending for the whole turn, but its rows do not
    // depend on that status.
    if (cells.some((cell) => cell.kind !== 'user' && isMutableCell(cell))) {
      if (
        unit.kind === 'cell' &&
        (unit.cell.kind === 'assistant' || unit.cell.kind === 'assistant-preamble')
      ) {
        // Committed Markdown blocks never re-render while text is appended.
        const markdown = this.markdownComponents.get(renderUnitKey(unit));
        return Math.min(renderedRows, markdown?.getStableLineCount() ?? 0);
      }
      return 0;
    }
    // The last execution step's connector and rail change when the next step arrives.
    if (!next && cells.some(isExecutionCell)) return 0;
    return renderedRows;
  }

  private recordFrameCacheHit(): void {
    this.performanceSnapshot = {
      ...this.performanceSnapshot,
      frameCacheHit: true,
      renderedUnits: 0,
      projectionVisitedCells: 0,
      unitCacheHits: 0,
      unitCacheMisses: 0,
    };
  }

  getPerformanceSnapshot(): {
    sourceUnits: number;
    projectedCells: number;
    projectedUnits: number;
    renderedUnits: number;
    hiddenTurns: number;
    foldedCells: number;
    projectionVisitedCells: number;
    windowRolls: number;
    unitCacheEntries: number;
    unitCacheHits: number;
    unitCacheMisses: number;
    frameCacheHit: boolean;
  } {
    return { ...this.performanceSnapshot };
  }

  toggleDetailMode(): TranscriptMainMode {
    const mode = this.displayModes.toggleMainMode?.() ?? 'compact';
    this.frameCache = undefined;
    this.currentRowMap = undefined;
    return mode;
  }

  private renderUnit(
    unit: TranscriptRenderUnit,
    next: TranscriptRenderUnit | undefined,
    width: number,
    dataSignature: string,
  ): readonly string[] {
    const connectedToNext = isConnectedRenderUnit(unit, next);
    const key = renderUnitKey(unit);
    const presentationSignature = this.presentationSignature(unit);
    const signature = `${presentationSignature}:${dataSignature}:${
      connectedToNext ? 'connected' : 'closed'
    }`;
    const cached = this.unitCache.get(key) ?? this.replayCache.take(key);
    if (cached?.width === width && cached.signature === signature) {
      this.unitCache.set(key, cached);
      this.frameUnitCacheHits += 1;
      return cached.lines;
    }
    this.frameUnitCacheMisses += 1;
    if (
      unit.kind === 'cell' &&
      (unit.cell.kind === 'assistant' || unit.cell.kind === 'assistant-preamble')
    ) {
      const assistant = this.renderAssistant(unit.cell, width);
      if (assistant.held) {
        // Earlier lines do not match this signature; never serve them from cache.
        this.unitCache.delete(key);
        this.frameHeldStreamingUnit = true;
      } else {
        this.unitCache.set(key, { signature, width, lines: assistant.lines });
      }
      return assistant.lines;
    }
    const content =
      unit.kind === 'read-group'
        ? renderReadGroup(unit.cells, width, connectedToNext, (cell) =>
            this.resolveDisplayMode(cell),
          )
        : unit.kind === 'ptc-group'
          ? renderPtcGroup(
              unit.cell,
              unit.children,
              width,
              connectedToNext,
              resolvePtcGroupMode(unit.cell, this.resolveDisplayMode(unit.cell)),
            )
          : renderCell(
              unit.cell,
              width,
              connectedToNext,
              (cell) => this.resolveDisplayMode(cell),
              this.workspaceDir,
            );
    const rendered = content;
    this.unitCache.set(key, {
      signature,
      width,
      lines: rendered,
    });
    return rendered;
  }

  private renderAssistant(
    cell: TranscriptCell,
    width: number,
  ): { lines: readonly string[]; held: boolean } {
    const key = `cell:${cell.id}`;
    const streaming = isMutableCell(cell);
    const normalizedWidth = Math.max(0, Math.floor(width));
    const pacer = this.streamingPresentation;
    if (!streaming || normalizedWidth === 0) pacer?.release(key);
    if (normalizedWidth === 0) return { lines: [], held: false };
    const heldLines = streaming ? pacer?.held(key, normalizedWidth) : undefined;
    if (heldLines) return { lines: heldLines, held: true };
    const startedAtMs = pacer?.now() ?? 0;
    const lines = this.renderAssistantLines(cell, key, normalizedWidth);
    if (streaming && pacer) {
      pacer.commit(key, normalizedWidth, lines, pacer.now() - startedAtMs);
    }
    return { lines, held: false };
  }

  private renderAssistantLines(
    cell: TranscriptCell,
    key: string,
    normalizedWidth: number,
  ): readonly string[] {
    const theme = isMutableCell(cell) ? streamingMarkdownTheme : markdownTheme;
    const content = projectAssistantContentForTerminal(cell.content);
    let markdown = this.markdownComponents.get(key);
    // Settling a streamed cell keeps its component when the theme is unchanged, so committed
    // blocks are not lexed and highlighted again when the turn finishes.
    if (!markdown || this.markdownThemes.get(key) !== theme) {
      markdown = new Markdown(content.text, 0, 0, theme, {
        color: (text) => chalk.hex(colors.text)(text),
      });
      this.markdownComponents.set(key, markdown);
      this.markdownThemes.set(key, theme);
    } else {
      markdown.setText(content.text);
    }
    const contentWidth = Math.max(1, normalizedWidth - ASSISTANT_ANCHOR_WIDTH);
    const prose = markdown.render(contentWidth);
    const assets = renderDeliveredAssets(content.assets, contentWidth, this.workspaceDir);
    return wrapSemanticMessageZone(
      anchorAssistantLines(
        prose.length > 0 && assets.length > 0 ? [...prose, '', ...assets] : [...prose, ...assets],
        normalizedWidth,
      ),
    );
  }

  private resolveCells(): readonly TranscriptCell[] | TranscriptProjectionSource {
    return typeof this.cells === 'function' ? this.cells() : this.cells;
  }

  private resolveDisplayMode(cell: TranscriptCell) {
    return this.displayModes.resolveMainDisplayMode(cell);
  }

  private presentationSignature(unit: TranscriptRenderUnit): string {
    const cells = renderUnitCells(unit);
    return cells.map((cell) => this.resolveDisplayMode(cell)).join(':');
  }

  private resetFrameCacheMetrics(): void {
    this.frameUnitCacheHits = 0;
    this.frameUnitCacheMisses = 0;
  }

  private pruneUnitCaches(activeUnitKeys: ReadonlySet<string>): void {
    for (const [key, cached] of this.unitCache) {
      if (activeUnitKeys.has(key)) continue;
      // Only append-only trimming can later need these rows for native-history replay.
      // Entries still pass the ordinary width/content/presentation signature check.
      if (this.trimmedBeforeCellId) this.replayCache.set(key, cached);
      this.unitCache.delete(key);
    }
    // A held streaming unit has no unit cache entry, so prune components separately.
    for (const key of this.markdownComponents.keys()) {
      if (activeUnitKeys.has(key)) continue;
      this.markdownComponents.delete(key);
      this.markdownThemes.delete(key);
    }
    this.streamingPresentation?.retain(activeUnitKeys);
  }
}

function shiftRowMapEntries(
  entries: readonly ViewRowMapEntry[],
  cutRow: number,
): ViewRowMapEntry[] {
  const shifted: ViewRowMapEntry[] = [];
  for (const entry of entries) {
    const end = entry.row + entry.lines.length;
    if (end <= cutRow) continue;
    if (entry.row >= cutRow) {
      shifted.push({ ...entry, row: entry.row - cutRow });
      continue;
    }
    shifted.push({
      ...entry,
      row: 0,
      lines: entry.lines.slice(cutRow - entry.row),
    });
  }
  return shifted;
}

function sumLineTextChars(
  lines: readonly string[],
  start: number,
  end: number,
): number {
  let total = 0;
  for (let index = start; index < end; index += 1) {
    total += lineTextChars(lines[index] ?? '').length;
  }
  return total;
}

/**
 * Visible text characters of a rendered line with their cell columns. Layout
 * whitespace and box-drawing/block glyphs are skipped, so rewrapping at another
 * width keeps the text count stable for anchor mapping.
 */
function lineTextChars(line: string): ViewTextChar[] {
  const chars: ViewTextChar[] = [];
  let col = 0;
  for (const part of Array.from(stripAnsi(line))) {
    const width = visibleWidth(part);
    const code = part.codePointAt(0) ?? 0;
    if (
      width > 0 &&
      code > 0x20 &&
      code !== 0xa0 &&
      (code < 0x2500 || code > 0x259f)
    ) {
      chars.push({ col, width });
    }
    col += width;
  }
  return chars;
}

type TranscriptRenderUnit =
  | { kind: 'cell'; cell: TranscriptCell }
  | { kind: 'read-group'; cells: TranscriptCell[] }
  /** A `run_code` program with the child Tool Calls it made, wherever they sit in the turn. */
  | { kind: 'ptc-group'; cell: TranscriptCell; children: TranscriptCell[] };

function renderUnitCells(unit: TranscriptRenderUnit): readonly TranscriptCell[] {
  if (unit.kind === 'cell') return [unit.cell];
  if (unit.kind === 'ptc-group') return [unit.cell, ...unit.children];
  return unit.cells;
}

function renderUnitKey(unit: TranscriptRenderUnit): string {
  if (unit.kind === 'cell') return `cell:${unit.cell.id}`;
  if (unit.kind === 'ptc-group') return `ptc-group:${unit.cell.id}`;
  return `read-group:${unit.cells[0]?.id ?? 'empty'}`;
}

function renderUnitSignature(
  unit: TranscriptRenderUnit,
  source?: TranscriptProjectionSource,
): string {
  return renderUnitCells(unit)
    .map((cell) => {
      const revision = source?.cellRevision?.(cell);
      if (revision !== undefined) return JSON.stringify([cell.id, revision]);
      return JSON.stringify([
        cell.id,
        cell.kind,
        cell.status,
        cell.title,
        cell.content,
        cell.contentFormat,
        cell.detail,
        cell.durationMs,
        cell.tokensBefore,
        cell.tokensAfter,
        cell.summaryTokens,
        cell.messagesBefore,
        cell.messagesAfter,
        cell.stepsBefore,
        cell.stepsAfter,
        cell.updatedAtMs,
        cell.turnId,
        cell.toolCallId,
        cell.parentToolCallId,
        cell.toolSummary,
        cell.ptcFoldedChildren,
        cell.toolErrorCode,
        cell.expanded,
        cell.displayMode,
        cell.structuredPreview,
        cell.inspection,
        cell.todoItems,
        cell.agentTeam,
        cell.attachments,
        cell.userPresentation,
      ]);
    })
    .join('\u001D');
}

function isMutableCell(cell: TranscriptCell): boolean {
  return cell.status === 'pending' || cell.status === 'running' || cell.status === 'blocked';
}

function createRenderUnits(projectedCells: readonly TranscriptCell[]): TranscriptRenderUnit[] {
  const ptc = collectPtcGroups(projectedCells);
  // PTC children render only under their program and never join a read group.
  const cells = ptc ? projectedCells.filter((cell) => !ptc.absorbed.has(cell.id)) : projectedCells;
  const units: TranscriptRenderUnit[] = [];
  let index = 0;
  while (index < cells.length) {
    const cell = cells[index];
    const ptcChildren = cell ? ptc?.children.get(cell.id) : undefined;
    if (cell && ptcChildren) {
      units.push({ kind: 'ptc-group', cell, children: ptcChildren });
      index += 1;
      continue;
    }
    if (!cell || !isReadToolCell(cell)) {
      if (cell) units.push({ kind: 'cell', cell });
      index += 1;
      continue;
    }

    const group = [cell];
    let cursor = index + 1;
    while (cursor < cells.length) {
      const next = cells[cursor];
      if (!next || !isReadToolCell(next) || !isSameExecutionTurn(cell, next)) break;
      group.push(next);
      cursor += 1;
    }
    if (group.length >= 2) units.push({ kind: 'read-group', cells: group });
    else units.push({ kind: 'cell', cell });
    index = cursor;
  }
  return units;
}

function renderReadGroup(
  cells: readonly TranscriptCell[],
  width: number,
  connectedToNext: boolean,
  resolveDisplayMode: (cell: TranscriptCell) => ReturnType<typeof resolveTranscriptCellDisplayMode>,
): string[] {
  const entries = groupedToolEntries(cells);
  const running = entries.filter(
    ({ cell }) => cell.status === 'pending' || cell.status === 'running',
  ).length;
  const failed = entries.filter(({ cell }) => cell.status === 'failed').length;
  const marker =
    running > 0
      ? chalk.hex(colors.accent)('•')
      : failed === entries.length
        ? chalk.hex(colors.error)('×')
        : failed > 0
          ? chalk.hex(colors.warning)('!')
          : chalk.hex(colors.success)('•');
  const action = renderGroupAction(cells, running > 0);
  const failure =
    failed === entries.length
      ? chalk.hex(colors.error)(' · failed')
      : failed > 0
        ? chalk.hex(colors.error)(` · ${failed} failed`)
        : '';
  const operationCount = new Set(
    cells.map((cell) => JSON.stringify([normalizeToolName(cell.title), cell.content])),
  ).size;
  const groupLabel = groupNoun(cells);
  const noun =
    operationCount === 1
      ? groupLabel === 'searches'
        ? 'search'
        : groupLabel.slice(0, -1)
      : groupLabel;
  const attempts =
    cells.length > operationCount ? chalk.hex(colors.muted)(` · ${cells.length} calls`) : '';
  const header = `${marker} ${chalk.bold.hex(colors.text)(`${action} ${operationCount} ${noun}`)}${failure}${attempts}`;
  const lines = renderToolRow(connectedToNext ? '├' : '└', header, width);
  const groupRail = connectedToNext ? '│ ' : '  ';

  entries.forEach(({ cell, target }, index) => {
    const displayMode = resolveDisplayMode(cell);
    if (displayMode === 'collapsed') return;

    const isLast = index === entries.length - 1;
    const tail =
      cell.status === 'pending' || cell.status === 'running'
        ? chalk.hex(colors.muted)(` · ${renderGroupedToolProgress(cell)}`)
        : cell.status === 'failed'
          ? chalk.hex(colors.error)(' · failed')
          : '';
    const prefix = chalk.hex(colors.dim)(`${groupRail}${isLast ? '└' : '├'} `);
    lines.push(
      truncateToWidth(
        `${prefix}${chalk.hex(colors.text)(target)}${tail}`,
        Math.max(0, width),
        chalk.hex(colors.muted)('…'),
      ),
    );
    if (cell.detail) {
      const detailRail = `${groupRail}${isLast ? '  ' : '│ '}  `;
      const evidence = presentTranscriptToolEvidence(
        cell,
        resolveTranscriptToolDefinition(cell.title),
        {
          width,
          prefix: detailRail,
          displayMode,
        },
      );
      lines.push(
        ...(evidence.handlesDetail
          ? evidence.lines
          : displayMode === 'expanded'
            ? renderExecutionDetail(cell.detail, width, detailRail)
            : renderExecutionDetailPreview(
                cell.detail,
                width,
                detailRail,
                previewLineLimit(cell),
                undefined,
                cell.status === 'succeeded' ? 'head' : 'tail',
              )),
      );
    }
  });
  return lines;
}

function groupedToolEntries(
  cells: readonly TranscriptCell[],
): Array<{ readonly cell: TranscriptCell; readonly target: string }> {
  return cells.map((cell) => {
    const target = formatTuiToolSummary(cell.content) || 'file';
    return { cell, target };
  });
}

type PtcGroupMode = 'collapsed' | 'compact' | 'expanded';
type PtcChildState = 'running' | 'succeeded' | 'failed' | 'interrupted';

/**
 * Group each `run_code` program with the child calls it made in the same turn.
 * Children are matched by id, not position: permission receipts or other rows
 * may sit between them in the store. A child whose program is not projected
 * stays a regular row.
 */
function collectPtcGroups(cells: readonly TranscriptCell[]):
  | {
      readonly children: ReadonlyMap<string, TranscriptCell[]>;
      readonly absorbed: ReadonlySet<string>;
    }
  | undefined {
  const programs = new Map<string, TranscriptCell>();
  for (const cell of cells) {
    if (cell.kind === 'tool' && cell.toolCallId && isRunCodeCell(cell)) {
      programs.set(ptcProgramKey(cell.turnId, cell.toolCallId), cell);
    }
  }
  if (programs.size === 0) return undefined;
  const children = new Map<string, TranscriptCell[]>();
  for (const program of programs.values()) children.set(program.id, []);
  const absorbed = new Set<string>();
  for (const cell of cells) {
    if (cell.kind !== 'tool' || !cell.parentToolCallId) continue;
    const program = programs.get(ptcProgramKey(cell.turnId, cell.parentToolCallId));
    if (!program || program === cell) continue;
    children.get(program.id)?.push(cell);
    absorbed.add(cell.id);
  }
  return { children, absorbed };
}

function ptcProgramKey(turnId: string | undefined, toolCallId: string): string {
  return `${turnId ?? ''}\u0000${toolCallId}`;
}

function isRunCodeCell(cell: TranscriptCell): boolean {
  return normalizeToolName(cell.title) === 'run_code';
}

/**
 * Append-only trimming restarts the projection at the cut cell. A cut between a
 * program and one of its later children would turn that child into a new
 * top-level row, so such cuts are skipped.
 */
function ptcSafeCutUnits(
  units: readonly TranscriptRenderUnit[],
  cells: readonly TranscriptCell[],
): boolean[] | undefined {
  if (!units.some((unit) => unit.kind === 'ptc-group' && unit.children.length > 0)) {
    return undefined;
  }
  const positions = new Map(cells.map((cell, index) => [cell.id, index] as const));
  let lastChild = -1;
  return units.map((unit) => {
    const start = positions.get(renderUnitCells(unit)[0]?.id ?? '') ?? -1;
    const safe = lastChild < start;
    if (unit.kind === 'ptc-group') {
      for (const child of unit.children) {
        lastChild = Math.max(lastChild, positions.get(child.id) ?? -1);
      }
    }
    return safe;
  });
}

/**
 * Compact is the default view of a program. The main presentation reports
 * every compact Tool row as collapsed, so only an explicit cell choice
 * reduces a program to its heading.
 */
function resolvePtcGroupMode(
  cell: TranscriptCell,
  resolved: ReturnType<typeof resolveTranscriptCellDisplayMode>,
): PtcGroupMode {
  if (resolved === 'expanded') return 'expanded';
  if (cell.displayMode === 'collapsed' || cell.expanded === false) return 'collapsed';
  return 'compact';
}

function resolvePtcChildState(child: TranscriptCell, program: TranscriptCell): PtcChildState {
  if (child.status === 'failed') return 'failed';
  if (child.status === 'cancelled') return 'interrupted';
  if (child.status === 'succeeded' || child.status === 'resolved') return 'succeeded';
  // History keeps the last snapshot of a child cut off by a crash or abort.
  return isMutableCell(program) ? 'running' : 'interrupted';
}

function renderPtcGroup(
  program: TranscriptCell,
  children: readonly TranscriptCell[],
  width: number,
  connectedToNext: boolean,
  mode: PtcGroupMode,
): string[] {
  const entries = children.map((cell) => ({ cell, state: resolvePtcChildState(cell, program) }));
  const input = readRunCodeInput(program.content);
  const lines = renderToolRow(
    connectedToNext ? '├' : '└',
    renderPtcHeader(program, entries, input.description, width),
    width,
  );
  if (mode === 'collapsed') return lines;

  const groupRail = connectedToNext ? '│ ' : '  ';
  const blockRail = `${groupRail}  `;
  const running = isMutableCell(program);

  if (mode === 'expanded') {
    const prefix = chalk.hex(colors.dim)(blockRail);
    if (input.code?.trim()) {
      lines.push(
        ...highlightSyntaxLines(input.code.replace(/\n+$/u, ''), 'javascript').map((line) =>
          truncateToWidth(`${prefix}${line}`, Math.max(0, width), chalk.hex(colors.muted)('…')),
        ),
      );
    } else if (input.path) {
      // A saved-script invocation has no program text; show what it runs instead.
      lines.push(
        truncateToWidth(
          `${prefix}${input.path}${chalk.hex(colors.muted)(runCodeArgsText(input.args))}`,
          Math.max(0, width),
          chalk.hex(colors.muted)('…'),
        ),
      );
    }
    const foldedCalls = program.ptcFoldedChildren?.calls ?? 0;
    if (foldedCalls > 0) {
      lines.push(
        truncateToWidth(
          `${chalk.hex(colors.dim)(`${groupRail}${entries.length > 0 ? '├' : '└'} `)}${chalk.hex(
            colors.muted,
          )(`… ${foldedCalls} earlier ${foldedCalls === 1 ? 'call' : 'calls'} folded`)}`,
          Math.max(0, width),
          chalk.hex(colors.muted)('…'),
        ),
      );
    }
    entries.forEach(({ cell, state }, index) => {
      const isLast = index === entries.length - 1;
      lines.push(
        renderPtcChildRow(cell, state, `${groupRail}${isLast ? '└' : '├'} `, width, false),
      );
      if (state === 'failed' && cell.detail?.trim()) {
        lines.push(
          ...renderExecutionDetail(cell.detail, width, `${groupRail}${isLast ? '  ' : '│ '}  `),
        );
      }
    });
    if (program.detail?.trim())
      lines.push(...renderExecutionDetail(program.detail, width, blockRail));
    return lines;
  }

  const rows: string[] = [];
  if (running) {
    const visible = entries.slice(-PTC_RUNNING_CHILD_LIMIT);
    const earlier = entries.length - visible.length + (program.ptcFoldedChildren?.calls ?? 0);
    if (earlier > 0) {
      rows.push(
        chalk.hex(colors.muted)(`… ${earlier} earlier ${earlier === 1 ? 'call' : 'calls'}`),
      );
    }
    rows.push(...visible.map(({ cell, state }) => renderPtcChildLabel(cell, state, true)));
  } else {
    const problems = entries.filter(({ state }) => state === 'failed' || state === 'interrupted');
    const visible = problems.slice(0, PTC_PROBLEM_CHILD_LIMIT);
    rows.push(...visible.map(({ cell, state }) => renderPtcChildLabel(cell, state, true)));
    const folded = program.ptcFoldedChildren;
    const more =
      problems.length - visible.length + (folded ? folded.failed + folded.interrupted : 0);
    if (more > 0) rows.push(chalk.hex(colors.muted)(`… ${more} more`));
  }
  rows.forEach((row, index) => {
    const connector = chalk.hex(colors.dim)(
      `${groupRail}${index === rows.length - 1 ? '└' : '├'} `,
    );
    lines.push(
      truncateToWidth(`${connector}${row}`, Math.max(0, width), chalk.hex(colors.muted)('…')),
    );
  });
  if (!running && program.detail?.trim()) {
    lines.push(
      ...renderExecutionDetailPreview(
        program.detail,
        width,
        blockRail,
        previewLineLimit(program),
        undefined,
        program.status === 'succeeded' ? 'head' : 'tail',
      ),
    );
  }
  return lines;
}

function renderPtcHeader(
  program: TranscriptCell,
  entries: ReadonlyArray<{ readonly state: PtcChildState }>,
  description: string | undefined,
  width: number,
): string {
  const running = isMutableCell(program);
  // A long turn may fold some children away; the summary still counts them.
  const folded = program.ptcFoldedChildren;
  const calls = entries.length + (folded?.calls ?? 0);
  const failed = entries.filter(({ state }) => state === 'failed').length + (folded?.failed ?? 0);
  const interrupted =
    entries.filter(({ state }) => state === 'interrupted').length + (folded?.interrupted ?? 0);
  const definition = resolveTranscriptToolDefinition(program.title);
  const { marker, action } = running
    ? {
        marker: chalk.hex(colors.accent)('•'),
        action: chalk.bold.hex(colors.text)(definition?.runningAction ?? 'Running code'),
      }
    : program.status === 'failed'
      ? {
          marker: chalk.hex(colors.error)('×'),
          action: chalk.bold.hex(colors.error)(
            definition
              ? resolveTranscriptToolFailedAction(definition, program.toolErrorCode)
              : 'Code failed',
          ),
        }
      : program.status === 'cancelled'
        ? {
            marker: chalk.hex(colors.muted)('⊘'),
            action: chalk.bold.hex(colors.muted)('Code interrupted'),
          }
        : {
            marker:
              failed + interrupted > 0
                ? chalk.hex(colors.warning)('!')
                : chalk.hex(colors.success)('•'),
            action: chalk.bold.hex(colors.text)(definition?.completedAction ?? 'Ran code'),
          };
  const meta = running
    ? ''
    : [
        calls > 0 ? chalk.hex(colors.muted)(` · ${calls} ${calls === 1 ? 'call' : 'calls'}`) : '',
        failed > 0 ? chalk.hex(colors.error)(` · ${failed} failed`) : '',
        interrupted > 0 ? chalk.hex(colors.muted)(` · ${interrupted} interrupted`) : '',
        isPositiveFinite(program.durationMs)
          ? chalk.hex(colors.muted)(` · ${formatDuration(program.durationMs)}`)
          : '',
      ].join('');
  const subject = description || formatTuiToolSummary(program.content);
  if (!subject) return `${marker} ${action}${meta}`;
  const head = `${marker} ${action}`;
  const available =
    width -
    TOOL_ROW_CONNECTOR_WIDTH -
    visibleWidth(head) -
    visibleWidth(meta) -
    visibleWidth(' · ');
  const fitted =
    available >= MIN_PTC_DESCRIPTION_WIDTH ? truncateToWidth(subject, available, '…') : subject;
  return `${head}${chalk.hex(colors.muted)(' · ')}${chalk.hex(colors.text)(fitted)}${meta}`;
}

function renderPtcChildRow(
  cell: TranscriptCell,
  state: PtcChildState,
  rawPrefix: string,
  width: number,
  inlineError: boolean,
): string {
  return truncateToWidth(
    `${chalk.hex(colors.dim)(rawPrefix)}${renderPtcChildLabel(cell, state, inlineError)}`,
    Math.max(0, width),
    chalk.hex(colors.muted)('…'),
  );
}

function renderPtcChildLabel(
  cell: TranscriptCell,
  state: PtcChildState,
  inlineError: boolean,
): string {
  // An interrupted call never finished, so it keeps its in-progress verb.
  const action = formatToolAction(
    cell.title,
    state === 'running' || state === 'interrupted' ? 'running' : 'succeeded',
    cell.content,
  );
  const summary = formatTuiToolSummary(cell.content);
  if (state === 'interrupted') {
    return chalk.hex(colors.muted)(`⊘ ${action}${summary ? ` ${summary}` : ''} · interrupted`);
  }
  const icon =
    state === 'running'
      ? chalk.hex(colors.accent)('…')
      : state === 'failed'
        ? chalk.hex(colors.error)('×')
        : chalk.hex(colors.success)('✓');
  const error = state === 'failed' && inlineError ? firstVisibleLine(cell.detail) : '';
  return `${icon} ${chalk.hex(colors.text)(action)}${
    summary ? chalk.hex(colors.muted)(` ${summary}`) : ''
  }${error ? chalk.hex(colors.error)(` · ${error}`) : ''}`;
}

interface RunCodeInput {
  description?: string;
  code?: string;
  /** Saved script path; `path` and `args` never reach the tool schema. */
  path?: string;
  args?: unknown;
}

function readRunCodeInput(content: string): RunCodeInput {
  const trimmed = content.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Readonly<Record<string, unknown>>;
      return {
        ...(typeof record.description === 'string'
          ? { description: firstVisibleLine(record.description) }
          : {}),
        ...(typeof record.code === 'string' ? { code: record.code } : {}),
        ...(typeof record.path === 'string' ? { path: record.path } : {}),
        ...(record.args === undefined ? {} : { args: record.args }),
      };
    }
    return {};
  } catch {
    // Arguments still streaming, or retained head-and-tail after the payload budget.
    const description = readJsonStringField(trimmed, 'description');
    const code = readJsonStringField(trimmed, 'code');
    const path = readJsonStringField(trimmed, 'path');
    return {
      ...(description !== undefined ? { description: firstVisibleLine(description) } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(path !== undefined ? { path } : {}),
    };
  }
}

/** Compact `args` for the saved-script line; never allowed to break the render. */
function runCodeArgsText(args: unknown): string {
  if (args === undefined) return '';
  try {
    const text = JSON.stringify(args);
    return typeof text === 'string' ? ` ${text}` : '';
  } catch {
    return '';
  }
}

function readJsonStringField(json: string, field: string): string | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'u').exec(json);
  if (!match) return undefined;
  try {
    return JSON.parse(`"${match[1] ?? ''}"`) as string;
  } catch {
    return undefined;
  }
}

function firstVisibleLine(value: string | undefined): string {
  if (!value) return '';
  return (
    sanitizeTerminalText(value)
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  );
}

function renderCell(
  cell: TranscriptCell,
  width: number,
  connectedToNext: boolean,
  resolveDisplayMode: (cell: TranscriptCell) => ReturnType<typeof resolveTranscriptCellDisplayMode>,
  workspaceDir: string,
): string[] {
  if (cell.kind === 'shell') return renderShellBlock(cell, width);
  if (cell.kind === 'user') {
    return wrapSemanticMessageZone(
      cell.userPresentation === 'pending-steer'
        ? renderPendingSteerMessage(cell, width)
        : renderUserMessage(cell, width),
    );
  }

  if (cell.kind === 'assistant' || cell.kind === 'assistant-preamble') {
    const normalizedWidth = Math.max(0, Math.floor(width));
    if (normalizedWidth === 0) return [];
    const content = projectAssistantContentForTerminal(cell.content);
    const contentWidth = Math.max(1, normalizedWidth - ASSISTANT_ANCHOR_WIDTH);
    const prose = new Markdown(content.text, 0, 0, markdownTheme, {
      color: (text) => chalk.hex(colors.text)(text),
    }).render(contentWidth);
    const assets = renderDeliveredAssets(content.assets, contentWidth, workspaceDir);
    return wrapSemanticMessageZone(
      anchorAssistantLines(
        prose.length > 0 && assets.length > 0 ? [...prose, '', ...assets] : [...prose, ...assets],
        normalizedWidth,
      ),
    );
  }

  if (cell.kind === 'review') {
    const running = cell.status === 'pending' || cell.status === 'running';
    const failed = cell.status === 'failed';
    const cancelled = cell.status === 'cancelled';
    const marker = failed
      ? chalk.hex(colors.error)('×')
      : cancelled
        ? chalk.hex(colors.warning)('○')
        : chalk.hex(running ? colors.accent : colors.success)(running ? '•' : '✓');
    const heading = chalk.bold.hex(
      failed ? colors.error : cancelled ? colors.warning : colors.text,
    )(sanitizeTerminalText(cell.title ?? 'Code review'));
    const lines = [...new Text(`${marker} ${heading}`, 2, 0).render(width)];
    if (cell.content.trim()) {
      lines.push(
        ...new Text(chalk.hex(colors.text)(sanitizeTerminalText(cell.content)), 4, 0).render(width),
      );
    }
    return wrapSemanticMessageZone(lines);
  }

  if (cell.kind === 'thinker') {
    const rail = chalk.hex('#2dd4bf')('┃');
    const badge = chalk.bold.hex('#2dd4bf')('◈ Thinker');
    const rawTitle = sanitizeTerminalText(cell.title ?? '').trim();
    const titleSuffix = rawTitle
      ? `${chalk.hex(colors.dim)(' · ')}${chalk.hex(colors.text)(rawTitle)}`
      : '';
    const tokenDelta =
      isNonNegativeFinite(cell.tokensBefore) &&
      isNonNegativeFinite(cell.tokensAfter) &&
      cell.tokensAfter < cell.tokensBefore
        ? chalk.hex('#2dd4bf')(
            ` · ${formatCompactTokenCount(cell.tokensBefore)} → ${formatCompactTokenCount(cell.tokensAfter)} tok`,
          )
        : '';
    const innerWidth = Math.max(8, width - 6);
    const headerLine = `  ${rail} ${badge}${titleSuffix}${tokenDelta}`;
    const lines: string[] = [
      ...wrapTextWithAnsi(headerLine, Math.max(8, width)).map((line, idx) =>
        idx === 0 ? line : `  ${rail}   ${line.trimStart()}`,
      ),
    ];
    const bodyLines = sanitizeTerminalText(cell.content)
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const rawLine of bodyLines) {
      const isGuidance = rawLine.startsWith('→');
      const isAvoid = rawLine.startsWith('Avoid:');
      const styled = isGuidance
        ? chalk.hex('#2dd4bf')(rawLine)
        : isAvoid
          ? chalk.hex(colors.dim)(rawLine)
          : chalk.hex(colors.muted)(rawLine);
      for (const wrapped of wrapTextWithAnsi(styled, innerWidth)) {
        lines.push(`  ${rail}   ${wrapped}`);
      }
    }
    return wrapSemanticMessageZone(lines);
  }

  if (cell.kind === 'context-reset') return renderContextResetDivider(cell, width);

  if (cell.kind === 'compaction') return renderCompactionBanner(cell, width);

  if (cell.kind === 'turn-duration') {
    const label = cell.status === 'cancelled' ? 'Interrupted after' : 'Completed in';
    const outputRate = isPositiveFinite(cell.outputTokensPerSecond)
      ? ` · ⚡ ${cell.outputTokensPerSecondEstimated === true ? '~' : ''}${formatTokensPerSecond(cell.outputTokensPerSecond)} tok/s`
      : '';
    const summary = chalk.hex(colors.muted)(
      `  └ ${label} ${formatTuiDuration((cell.durationMs ?? 0) / 1_000)}${outputRate}`,
    );
    return [truncateToWidth(summary, Math.max(0, width), chalk.hex(colors.muted)('…'))];
  }

  if (cell.kind === 'thinking') {
    const running = cell.status === 'pending' || cell.status === 'running';
    const failed = cell.status === 'failed';
    const marker = failed ? chalk.hex(colors.error)('×') : chalk.hex(colors.accent)('•');
    const label = running
      ? chalk.bold.hex(colors.muted)('Thinking…')
      : chalk.bold.hex(failed ? colors.error : colors.muted)(formatThinkingSummary(cell));
    const lines = renderToolRow(connectedToNext ? '├' : '└', `${marker} ${label}`, width);
    const displayMode = resolveDisplayMode(cell);
    if (displayMode === 'collapsed') return lines;
    const edge = running || failed ? 'tail' : 'head';
    const detail =
      displayMode === 'preview' ? boundThinkingPreview(cell.content, edge) : cell.content;
    const sourceTruncated = detail.length < cell.content.length;
    if (detail.trim() || sourceTruncated) {
      const prefix = connectedToNext ? '│   ' : '    ';
      lines.push(
        ...(displayMode === 'expanded'
          ? renderExecutionDetail(detail, width, prefix)
          : renderExecutionDetailPreview(
              detail,
              width,
              prefix,
              3,
              undefined,
              edge,
              sourceTruncated,
            )),
      );
    }
    return lines;
  }

  if (cell.kind === 'todo') {
    return renderTodoCell(cell, width, connectedToNext);
  }

  if (cell.kind === 'tool') {
    const definition = resolveTranscriptToolDefinition(cell.title);
    const marker =
      cell.status === 'failed'
        ? chalk.hex(colors.error)('×')
        : cell.status === 'cancelled'
          ? chalk.hex(colors.muted)('⊘')
          : chalk.hex(cell.status === 'succeeded' ? colors.success : colors.accent)(
              cell.status === 'succeeded' && definition?.succeededMarker === 'check' ? '✓' : '•',
            );
    const displayMode = resolveDisplayMode(cell);
    const detailPrefix = connectedToNext ? '│   ' : '    ';
    const evidence = presentTranscriptToolEvidence(cell, definition, {
      width,
      prefix: detailPrefix,
      displayMode,
    });
    const backgroundBash = isBackgroundBashTranscriptCell(cell);
    const title = styleToolAction(
      backgroundBash
        ? formatBackgroundBashAction(cell.status)
        : formatToolAction(cell.title, cell.status, cell.content, cell.toolErrorCode),
      definition?.accentLabel,
      cell.status,
    );
    const rawSummary = cell.toolSummary
      ? sanitizeTerminalText(cell.toolSummary)
      : formatTuiToolSummary(cell.content);
    const isShellTool = definition?.family === 'shell';
    const toolSummary = isShellTool ? evidence.summary : rawSummary || evidence.summary;
    const target = toolSummary
      ? isShellTool
        ? `  ${styleShellSummary(
            toolSummary,
            width,
            visibleWidth(`${marker} ${title}`),
            backgroundBash ? 'background' : (evidence.summaryKind ?? 'command'),
          )}`
        : chalk.hex(colors.muted)(
            definition?.summaryStyle === 'dot' ? ` · ${toolSummary}` : ` (${toolSummary})`,
          )
      : '';
    const interruptedSuffix =
      cell.status === 'cancelled' ? chalk.hex(colors.muted)(' · interrupted') : '';
    const summary = `${marker} ${title}${target}${interruptedSuffix}`;
    const lines = renderToolRow(connectedToNext ? '├' : '└', summary, width);
    if (displayMode !== 'collapsed' && cell.structuredPreview) {
      lines.push(
        ...renderTuiStructuredPreview(cell.structuredPreview, width, {
          prefix: connectedToNext ? '│ ' : '  ',
          maxBodyLines: displayMode === 'expanded' ? 30 : 3,
        }),
      );
    }
    if (
      displayMode !== 'collapsed' &&
      evidence.lines.length > 0 &&
      (!cell.structuredPreview || cell.status === 'failed')
    ) {
      lines.push(...evidence.lines);
    } else if (
      displayMode !== 'collapsed' &&
      cell.detail &&
      !evidence.handlesDetail &&
      (!cell.structuredPreview || cell.status === 'failed')
    ) {
      lines.push(
        ...(displayMode === 'expanded'
          ? renderExecutionDetail(cell.detail, width, detailPrefix)
          : renderExecutionDetailPreview(
              cell.detail,
              width,
              detailPrefix,
              previewLineLimit(cell),
              undefined,
              cell.status === 'succeeded' ? 'head' : 'tail',
            )),
      );
    }
    return lines;
  }

  if (cell.kind === 'delegation') {
    return renderDelegatedAgent(cell, width, connectedToNext);
  }

  if (cell.kind === 'agent-team' && cell.agentTeam) {
    return renderTuiAgentTeamSummary(cell.agentTeam, cell.status, width);
  }

  if (cell.kind === 'question') {
    if (cell.status !== 'resolved' && !cell.content.trim()) return [];
    return renderQuestionReceipt(cell, width);
  }

  if (cell.kind === 'permission') {
    return renderPermissionReceipt(cell, width);
  }

  if (cell.kind === 'inspection' && cell.inspection) {
    return renderTranscriptInspection(cell.inspection, width);
  }

  if (cell.kind === 'error') {
    return [...new Text(chalk.hex(colors.error)(`× Error  ${cell.content}`), 2, 0).render(width)];
  }

  if (cell.kind === 'warning') {
    const title = sanitizeTerminalText(cell.title ?? 'Warning');
    const content = sanitizeTerminalText(cell.content);
    return [...new Text(chalk.hex(colors.warning)(`! ${title}  ${content}`), 2, 0).render(width)];
  }

  return [...new Text(cell.content, 2, 0).render(width)];
}

function anchorAssistantLines(lines: readonly string[], width: number): string[] {
  if (lines.length === 0 || width <= 0) return [];
  const marker = chalk.hex(colors.text)(ASSISTANT_ANCHOR_MARKER);
  return lines.map((line, index) => {
    const prefix =
      index === 0
        ? width === 1
          ? marker
          : `${marker} `
        : ' '.repeat(Math.min(ASSISTANT_ANCHOR_WIDTH, width));
    return truncateToWidth(`${prefix}${line}`, width, '');
  });
}

/** A centered horizontal rule with a short label. */
function renderContextResetDivider(cell: TranscriptCell, width: number): string[] {
  const normalizedWidth = Math.max(0, Math.floor(width));
  if (normalizedWidth === 0) return [];
  const label = sanitizeTerminalText(cell.content).trim();
  const labelWidth = visibleWidth(label);
  if (labelWidth + 2 >= normalizedWidth) {
    return [truncateToWidth(chalk.hex(colors.muted)(label), normalizedWidth, '…')];
  }
  const rule = normalizedWidth - labelWidth - 2;
  const left = '─'.repeat(Math.floor(rule / 2));
  const right = '─'.repeat(rule - left.length);
  return [chalk.hex(colors.muted)(`${left} ${label} ${right}`)];
}

/**
 * Full-width centered compaction divider with Ncode's orbit diamond icon and a
 * centered metrics subtitle underneath (`steps summarized · context before → ~after · took Xs`).
 */
function renderCompactionBanner(cell: TranscriptCell, width: number): string[] {
  const normalizedWidth = Math.max(0, Math.floor(width));
  if (normalizedWidth === 0) return [];
  const running = cell.status === 'pending' || cell.status === 'running';
  const failed = cell.status === 'failed';
  const rawTitle = sanitizeTerminalText(
    cell.title ??
      (running
        ? 'Compacting context'
        : failed
          ? 'Context compaction failed'
          : 'Context compacted'),
  ).trim();
  const icon = failed
    ? chalk.hex(colors.error)('×')
    : running
      ? chalk.hex(colors.orbit)('◇')
      : chalk.hex(colors.orbit)('◆');
  const styledTitle = failed
    ? chalk.bold.hex(colors.error)(rawTitle)
    : running
      ? chalk.bold.hex(colors.muted)(rawTitle)
      : chalk.bold.hex(colors.text)(rawTitle);
  const badge = `${icon} ${styledTitle}`;
  const badgeWidth = visibleWidth(badge);
  const headerLine =
    badgeWidth + 4 <= normalizedWidth
      ? (() => {
          const rule = normalizedWidth - badgeWidth - 2;
          const left = '─'.repeat(Math.floor(rule / 2));
          const right = '─'.repeat(rule - left.length);
          return `${chalk.hex(colors.dim)(left)} ${badge} ${chalk.hex(colors.dim)(right)}`;
        })()
      : truncateToWidth(badge, normalizedWidth, chalk.hex(colors.muted)('…'));

  const lines: string[] = [headerLine];
  if (cell.status === 'succeeded') {
    const segments = buildCompactionBannerSegments(cell);
    if (segments.length > 0) {
      lines.push(...renderCenteredSegments(segments, normalizedWidth));
    }
  } else if (failed && cell.detail?.trim()) {
    const reason = firstVisibleLine(cell.detail);
    if (reason) {
      lines.push(...renderCenteredSegments([chalk.hex(colors.muted)(reason)], normalizedWidth));
    }
  }
  return lines;
}

function buildCompactionBannerSegments(cell: TranscriptCell): string[] {
  const segments: string[] = [];
  if (
    isNonNegativeFinite(cell.stepsBefore) &&
    isNonNegativeFinite(cell.stepsAfter) &&
    cell.stepsBefore > 0
  ) {
    const before = Math.round(cell.stepsBefore);
    const after = Math.round(cell.stepsAfter);
    const summarized = Math.max(0, before - after);
    segments.push(
      summarized > 0
        ? `${chalk.hex(colors.muted)(`${summarized} ${summarized === 1 ? 'step' : 'steps'} summarized`)}${chalk.hex(colors.dim)(` (${before} → ${after})`)}`
        : chalk.hex(colors.muted)(`${before} → ${after} ${after === 1 ? 'step' : 'steps'}`),
    );
  } else if (
    isNonNegativeFinite(cell.messagesBefore) &&
    isNonNegativeFinite(cell.messagesAfter) &&
    cell.messagesBefore > 0
  ) {
    const before = Math.round(cell.messagesBefore);
    const after = Math.round(cell.messagesAfter);
    const summarized = Math.max(0, before - after);
    segments.push(
      summarized > 0
        ? `${chalk.hex(colors.muted)(`${summarized} ${summarized === 1 ? 'msg' : 'msgs'} summarized`)}${chalk.hex(colors.dim)(` (${before} → ${after})`)}`
        : chalk.hex(colors.muted)(`${before} → ${after} ${after === 1 ? 'msg' : 'msgs'}`),
    );
  }
  if (isNonNegativeFinite(cell.tokensBefore) && isNonNegativeFinite(cell.tokensAfter)) {
    const beforeText = formatCompactTokenCount(cell.tokensBefore);
    const afterText = formatCompactTokenCount(cell.tokensAfter);
    const parenParts: string[] = [];
    if (isPositiveFinite(cell.summaryTokens)) {
      parenParts.push(`${formatCompactTokenCount(cell.summaryTokens)} summary`);
    }
    if (cell.tokensBefore > cell.tokensAfter && cell.tokensBefore > 0) {
      const savedPct = Math.round(
        ((cell.tokensBefore - cell.tokensAfter) / cell.tokensBefore) * 100,
      );
      parenParts.push(`−${savedPct}%`);
    }
    const paren = parenParts.length > 0 ? chalk.hex(colors.dim)(` (${parenParts.join(', ')})`) : '';
    segments.push(
      `${chalk.hex(colors.muted)('context ')}${chalk.hex(colors.text)(`${beforeText} → ~${afterText}`)}${paren}`,
    );
  }
  if (isPositiveFinite(cell.durationMs)) {
    segments.push(chalk.hex(colors.muted)(`took ${formatCompactionDuration(cell.durationMs)}`));
  }
  return segments;
}

function formatCompactionDuration(durationMs: number): string {
  if (durationMs < 1_000) return '<1s';
  return formatTuiDuration(Math.round(durationMs / 1_000));
}

function renderCenteredSegments(segments: readonly string[], width: number): string[] {
  const separator = chalk.hex(colors.dim)(' · ');
  const sepWidth = visibleWidth(separator);
  const packed: string[] = [];
  let current = '';
  let currentWidth = 0;
  for (const segment of segments) {
    const segWidth = visibleWidth(segment);
    if (current.length === 0) {
      current = segment;
      currentWidth = segWidth;
    } else if (currentWidth + sepWidth + segWidth <= width) {
      current = `${current}${separator}${segment}`;
      currentWidth += sepWidth + segWidth;
    } else {
      packed.push(current);
      current = segment;
      currentWidth = segWidth;
    }
  }
  if (current.length > 0) packed.push(current);

  const centered: string[] = [];
  for (const rawLine of packed) {
    const wrapped = visibleWidth(rawLine) <= width ? [rawLine] : wrapTextWithAnsi(rawLine, width);
    for (const line of wrapped) {
      const pad = Math.max(0, Math.floor((width - visibleWidth(line)) / 2));
      centered.push(`${' '.repeat(pad)}${line}`);
    }
  }
  return centered;
}

function wrapSemanticMessageZone(lines: string[]): string[] {
  if (lines.length === 0) return lines;
  const lastIndex = lines.length - 1;
  if (lastIndex === 0) {
    lines[0] = `${OSC133_ZONE_START}${OSC133_ZONE_END}${OSC133_ZONE_FINAL}${lines[0] ?? ''}`;
    return lines;
  }
  lines[0] = `${OSC133_ZONE_START}${lines[0] ?? ''}`;
  lines[lastIndex] = `${OSC133_ZONE_END}${OSC133_ZONE_FINAL}${lines[lastIndex] ?? ''}`;
  return lines;
}

function renderDelegatedAgent(
  cell: TranscriptCell,
  width: number,
  connectedToNext: boolean,
): string[] {
  const presentation =
    cell.status === 'running' || cell.status === 'pending'
      ? { marker: chalk.hex(colors.accent)('●'), label: 'Running' }
      : cell.status === 'succeeded'
        ? { marker: chalk.hex(colors.success)('✓'), label: 'Done' }
        : cell.status === 'cancelled'
          ? { marker: chalk.hex(colors.muted)('■'), label: 'Stopped' }
          : { marker: chalk.hex(colors.error)('×'), label: 'Failed' };
  const agent = sanitizeDelegationLabel(cell.title, 'sub-agent');
  const task = sanitizeDelegationLabel(cell.content, 'Delegated task');
  const summary = `${presentation.marker} ${chalk.bold.hex(colors.text)(agent)} ${chalk.hex(
    colors.muted,
  )(presentation.label)}${task ? chalk.hex(colors.muted)(` · ${task}`) : ''}`;
  const lines = renderToolRow(connectedToNext ? '├' : '└', summary, width);
  if ((cell.status === 'failed' || cell.status === 'cancelled') && cell.detail?.trim()) {
    lines.push(
      ...renderExecutionDetailPreview(cell.detail, width, connectedToNext ? '│   ' : '    ', 2),
    );
  }
  return lines;
}

function sanitizeDelegationLabel(value: string | undefined, fallback: string): string {
  const sanitized = value?.replace(/[\r\n\t]+/gu, ' ').trim();
  return sanitized || fallback;
}

/**
 * Render the user's own prompt as literal text inside the user band.
 * See `wrapLiteralUserText` for why prompts never go through Markdown.
 */
function renderUserIntent(content: string, width: number): string[] {
  const normalizedWidth = Math.max(0, Math.floor(width));
  if (normalizedWidth === 0) return [];
  const verticalPadding = renderUserBandLine('', normalizedWidth);
  const bodyWidth = Math.max(1, normalizedWidth - 4);
  const body = wrapLiteralUserText(content, bodyWidth);
  if (body.length === 0) {
    return [
      verticalPadding,
      renderUserBandLine(` ${chalk.bold.hex(colors.signal)('›')}`, normalizedWidth),
      verticalPadding,
    ];
  }
  return [
    verticalPadding,
    ...body.map((line, index) =>
      renderUserBandLine(
        `${index === 0 ? ` ${chalk.bold.hex(colors.signal)('› ')}` : '   '}${line}`,
        normalizedWidth,
      ),
    ),
    verticalPadding,
  ];
}

function renderUserMessage(cell: TranscriptCell, width: number): string[] {
  const attachments = renderUserAttachments(cell, width);
  const body = cell.content.trim() ? renderUserIntent(cell.content, width) : [];
  const rows =
    attachments.length > 0 && body.length > 0
      ? [...attachments, ' ', ...body]
      : [...attachments, ...body];
  // A cancelled user row (prompt restored to the composer on abort) stays in
  // the history with a muted marker, matching the cancelled-todo precedent.
  if (cell.status === 'cancelled') {
    return [chalk.hex(colors.muted)('× Cancelled'), ...rows];
  }
  return rows;
}

function renderPendingSteerMessage(cell: TranscriptCell, width: number): string[] {
  const normalizedWidth = Math.max(0, Math.floor(width));
  if (normalizedWidth === 0) return [];
  const presentation = pendingSteerPresentation(cell.status);
  const railIndent = ' '.repeat(Math.min(2, Math.max(0, normalizedWidth - 1)));
  const marker = chalk.hex(presentation.color)(presentation.marker);
  const label = chalk.bold.hex(presentation.color)(presentation.label);
  const heading = `${railIndent}${marker} ${label}`;
  const headingWidth = visibleWidth(heading);
  const contentWidth = Math.max(1, normalizedWidth - headingWidth - 3);
  // Steer text is user input, so it stays literal like the main prompt row.
  const body = cell.content.trim()
    ? wrapLiteralUserText(cell.content, contentWidth).map(trimTerminalLineEnd)
    : [];
  const attachments = (cell.attachments ?? []).map((attachment) => {
    const kind = transcriptAttachmentKind(attachment);
    return chalk.hex(colors.muted)(`${kind} · ${sanitizeTerminalText(attachment.fileName)}`);
  });
  const contentLines = [...attachments, ...body];
  if (contentLines.length === 0) {
    return [truncateToWidth(heading, normalizedWidth, '')];
  }

  const prefix = `${heading}${chalk.hex(colors.dim)(' · ')}`;
  const continuation = ' '.repeat(Math.min(normalizedWidth, visibleWidth(prefix)));
  return contentLines.map((line, index) =>
    truncateToWidth(
      `${index === 0 ? prefix : continuation}${line}`,
      normalizedWidth,
      chalk.hex(colors.muted)('…'),
    ),
  );
}

function pendingSteerPresentation(status: TranscriptCell['status']): {
  marker: '↳' | '×';
  label: string;
  color: string;
} {
  if (status === 'pending' || status === 'running') {
    return { marker: '↳', label: 'Next', color: colors.signal };
  }
  if (status === 'failed') {
    return { marker: '×', label: 'May not have applied', color: colors.error };
  }
  return { marker: '×', label: 'Not applied', color: colors.muted };
}

function trimTerminalLineEnd(line: string): string {
  const trimmedWidth = visibleWidth(stripAnsi(line).trimEnd());
  return truncateToWidth(line, trimmedWidth, '');
}

function renderUserAttachments(cell: TranscriptCell, width: number): string[] {
  const normalizedWidth = Math.max(0, Math.floor(width));
  if (normalizedWidth === 0 || !cell.attachments?.length) return [];
  return cell.attachments.flatMap((attachment) => {
    const kind = transcriptAttachmentKind(attachment);
    const name = sanitizeTerminalText(attachment.fileName) || 'attachment';
    const mime = sanitizeTerminalText(attachment.mimeType) || 'application/octet-stream';
    const size =
      attachment.sizeBytes === undefined ? '' : ` · ${formatAttachmentBytes(attachment.sizeBytes)}`;
    return [
      truncateToWidth(
        `${chalk.hex(colors.border)('┌')} ${chalk.bold.hex(colors.text)(kind)}  ${chalk.hex(colors.text)(name)}`,
        normalizedWidth,
        chalk.hex(colors.muted)('…'),
      ),
      truncateToWidth(
        `${chalk.hex(colors.border)('└')} ${chalk.hex(colors.muted)(`${mime}${size}`)}`,
        normalizedWidth,
        chalk.hex(colors.muted)('…'),
      ),
    ];
  });
}

function transcriptAttachmentKind(attachment: TranscriptAttachment): 'Image' | 'Video' | 'File' {
  if (attachment.type === 'image') return 'Image';
  if (attachment.mimeType.startsWith('video/')) return 'Video';
  return 'File';
}

function formatAttachmentBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${String(sizeBytes)} B`;
  if (sizeBytes < 1024 * 1024) return `${formatAttachmentUnit(sizeBytes / 1024)} KB`;
  if (sizeBytes < 1024 * 1024 * 1024) {
    return `${formatAttachmentUnit(sizeBytes / (1024 * 1024))} MB`;
  }
  return `${formatAttachmentUnit(sizeBytes / (1024 * 1024 * 1024))} GB`;
}

function formatAttachmentUnit(value: number): string {
  return value >= 10 || Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1);
}

function renderUserBandLine(content: string, width: number): string {
  const clipped = truncateToWidth(content, width, '');
  const padded = `${clipped}${' '.repeat(Math.max(0, width - visibleWidth(clipped)))}`;
  return chalk.bgHex(colors.userMessageBg)(padded);
}

function renderToolRow(connector: '├' | '└', content: string, width: number): string[] {
  const prefix = chalk.hex(colors.dim)(`${connector} `);
  return [truncateToWidth(`${prefix}${content}`, Math.max(0, width), chalk.hex(colors.muted)('…'))];
}

/**
 * Fit a shell execution summary into the remaining row width.
 *
 * The trailing output count is the cheapest signal to keep intact, so the
 * command is trimmed first instead of letting the row truncation drop the
 * count off the end.
 */
function fitShellSummary(summary: string, width: number, usedWidth: number): string {
  const available = Math.max(0, width - usedWidth - TOOL_ROW_CONNECTOR_WIDTH - 2);
  if (available <= 0 || visibleWidth(summary) <= available) return summary;
  const index = shellOutputSummaryIndex(summary);
  if (index <= 0) return truncateToWidth(summary, available, '…');
  const command = summary.slice(0, index);
  const tail = summary.slice(index);
  const commandWidth = available - visibleWidth(tail);
  if (commandWidth < MIN_SHELL_COMMAND_WIDTH) return truncateToWidth(summary, available, '…');
  return `${truncateToWidth(command, commandWidth, '…')}${tail}`;
}

function styleShellSummary(
  summary: string,
  width: number,
  usedWidth: number,
  kind: 'description' | 'command' | 'background',
): string {
  const fitted = fitShellSummary(summary, width, usedWidth);
  if (kind === 'background') return chalk.hex(colors.muted)(fitted);
  const styleSubject = kind === 'command' ? highlightTuiShellCommand : chalk.hex(colors.text);

  const index = shellOutputSummaryIndex(fitted);
  if (index <= 0) return styleSubject(fitted);
  return `${styleSubject(fitted.slice(0, index))}${chalk.hex(colors.muted)(fitted.slice(index))}`;
}

function shellOutputSummaryIndex(summary: string): number {
  return / · (?:\d+ output lines?|no output)$/u.exec(summary)?.index ?? -1;
}

// Bound work before ANSI styling, wrapping and width measurement. The cell retains
// the full text for expanded details and the Transcript inspector.
const THINKING_PREVIEW_MAX_CHARS = 2_000;

function boundThinkingPreview(detail: string, edge: 'head' | 'tail'): string {
  if (detail.length <= THINKING_PREVIEW_MAX_CHARS) return detail;
  // Do not leave half of a UTF-16 surrogate pair at the cut boundary.
  return edge === 'head'
    ? detail.slice(0, THINKING_PREVIEW_MAX_CHARS).replace(/[\uD800-\uDBFF]$/u, '')
    : detail.slice(-THINKING_PREVIEW_MAX_CHARS).replace(/^[\uDC00-\uDFFF]/u, '');
}

function renderExecutionDetail(detail: string, width: number, rawPrefix = '  │ '): string[] {
  const prefix = chalk.hex(colors.dim)(rawPrefix);
  const contentWidth = Math.max(1, width - visibleLength(rawPrefix));
  return new Text(chalk.hex(colors.muted)(sanitizeTerminalText(detail)), 0, 0)
    .render(contentWidth)
    .map((line) => truncateToWidth(`${prefix}${line}`, Math.max(0, width), ''));
}

function renderExecutionDetailPreview(
  detail: string,
  width: number,
  rawPrefix: string,
  maxLines: number,
  expandHint?: string,
  edge: 'head' | 'tail' = 'tail',
  sourceTruncated = false,
): string[] {
  const rendered = renderExecutionDetail(detail, width, rawPrefix);
  if (rendered.length <= maxLines && !sourceTruncated) return rendered;

  const omitted = rendered.length - maxLines;
  const prefix = chalk.hex(colors.dim)(rawPrefix);
  const direction = edge === 'head' ? 'more' : 'earlier';
  const omission = sourceTruncated
    ? `${direction} content`
    : `${omitted} ${direction} ${omitted === 1 ? 'line' : 'lines'}`;
  const hint = chalk.hex(colors.muted)(`… ${omission}${expandHint ? ` · ${expandHint}` : ''}`);
  const hintLine = truncateToWidth(
    `${prefix}${hint}`,
    Math.max(0, width),
    chalk.hex(colors.muted)('…'),
  );
  return edge === 'head'
    ? [...rendered.slice(0, maxLines), hintLine]
    : [hintLine, ...rendered.slice(-maxLines)];
}

function renderTodoCell(cell: TranscriptCell, width: number, connectedToNext: boolean): string[] {
  const items = cell.todoItems ?? [];
  const completed = items.filter((item) => item.status === 'completed').length;
  const cancelled = items.filter((item) => item.status === 'cancelled').length;
  const active = items.some((item) => item.status === 'in_progress');
  const pending = items.some((item) => item.status === 'pending');
  const marker = chalk.hex(active || pending ? colors.accent : colors.success)('•');
  const cancelledLabel = cancelled > 0 ? chalk.hex(colors.muted)(` · ${cancelled} cancelled`) : '';
  const header = `${marker} ${chalk.bold.hex(colors.text)(`Todo list ${completed}/${items.length}`)}${cancelledLabel}`;
  const lines = renderToolRow(connectedToNext ? '├' : '└', header, width);
  const rail = connectedToNext ? '│   ' : '    ';

  for (const item of items) {
    const presentation = todoItemPresentation(item.status);
    const firstPrefix = `${rail}${presentation.marker} `;
    const nextPrefix = `${rail}  `;
    const contentWidth = Math.max(1, width - visibleLength(firstPrefix));
    const wrapped = new Text(presentation.text(item.content), 0, 0).render(contentWidth);
    wrapped.forEach((line, index) => {
      const prefix = chalk.hex(colors.dim)(index === 0 ? firstPrefix : nextPrefix);
      lines.push(truncateToWidth(`${prefix}${line}`, Math.max(0, width), ''));
    });
  }
  return lines;
}

function todoItemPresentation(status: NonNullable<TranscriptCell['todoItems']>[number]['status']): {
  marker: string;
  text: (content: string) => string;
} {
  if (status === 'completed') {
    return {
      marker: chalk.hex(colors.success)('✓'),
      text: (content) => chalk.hex(colors.muted).strikethrough(content),
    };
  }
  if (status === 'in_progress') {
    return {
      marker: chalk.hex(colors.accent)('●'),
      text: (content) => chalk.hex(colors.text)(content),
    };
  }
  if (status === 'cancelled') {
    return {
      marker: chalk.hex(colors.muted)('×'),
      text: (content) => chalk.hex(colors.muted).strikethrough(content),
    };
  }
  return {
    marker: chalk.hex(colors.muted)('○'),
    text: (content) => chalk.hex(colors.muted)(content),
  };
}

function previewLineLimit(cell: TranscriptCell): number {
  const definition = resolveTranscriptToolDefinition(cell.title);
  if (definition?.previewLines) {
    if (cell.status === 'failed') return definition.previewLines.failed;
    if (cell.status === 'succeeded') return definition.previewLines.completed;
    return definition.previewLines.running;
  }
  return cell.status === 'failed' ? 8 : 3;
}

function visibleLength(value: string): number {
  return Array.from(value).length;
}

function renderPermissionReceipt(cell: TranscriptCell, width: number): string[] {
  if (cell.status !== 'resolved') return [];
  const denied = cell.detail?.startsWith('Denied') ?? false;
  const color = denied ? colors.error : resolveTuiDecisionColor('permission', true);
  const marker = denied ? '×' : '✓';
  const title = cell.detail ?? `Resolved: ${cell.title ?? 'tool action'}`;
  const heading = truncateToWidth(
    `${chalk.bold.hex(color)(marker)} ${chalk.bold.hex(colors.text)(title)}`,
    Math.max(0, width),
    '',
  );
  return [heading];
}

function renderQuestionReceipt(cell: TranscriptCell, width: number): string[] {
  const contentWidth = Math.max(1, width - 2);
  const detail = cell.detail
    ? new Text(chalk.hex(colors.muted)(cell.detail), 0, 0)
        .render(contentWidth)
        .map((line) => truncateToWidth(`  ${line}`, Math.max(0, width), ''))
    : [];

  // Plan Review surfaces the frozen plan as readable Markdown so the terminal's
  // native scrollback owns reading it; the decision panel below stays compact.
  if (cell.contentFormat === 'markdown') {
    const resolved = cell.status === 'resolved';
    const marker = resolved ? '✓' : '◆';
    const color = resolved ? colors.success : colors.signal;
    const heading = truncateToWidth(
      `${chalk.bold.hex(color)(marker)} ${chalk.bold.hex(colors.text)(cell.title ?? 'Plan Review')}`,
      Math.max(0, width),
      '',
    );
    const body = new Markdown(cell.content, 0, 0, markdownTheme, {
      color: (text) => chalk.hex(colors.text)(text),
    })
      .render(contentWidth)
      .map((line) => truncateToWidth(`  ${line}`, Math.max(0, width), ''));
    return [heading, ...body, ...detail];
  }

  const presentation =
    cell.status === 'resolved'
      ? { marker: '✓', title: cell.title ?? 'Answers sent', color: colors.success }
      : cell.status === 'pending'
        ? { marker: '●', title: 'Sending answers…', color: colors.accent }
        : { marker: '◆', title: 'Answers so far', color: colors.signal };
  const heading = truncateToWidth(
    `${chalk.bold.hex(presentation.color)(presentation.marker)} ${chalk.bold.hex(colors.text)(presentation.title)}`,
    Math.max(0, width),
    '',
  );
  const content = new Text(chalk.hex(colors.text)(cell.content), 0, 0)
    .render(contentWidth)
    .map((line) => truncateToWidth(`  ${line}`, Math.max(0, width), ''));
  return [heading, ...content, ...detail];
}

export function resolveTuiDecisionColor(
  kind: 'permission' | 'question',
  resolved: boolean,
): string {
  if (resolved) return colors.success;
  return kind === 'permission' ? colors.warning : colors.signal;
}

function isConnectedExecution(cell: TranscriptCell, next: TranscriptCell | undefined): boolean {
  if (!next || !isExecutionCell(cell) || !isExecutionCell(next)) return false;
  if (cell.turnId && next.turnId) return cell.turnId === next.turnId;
  return !cell.turnId && !next.turnId;
}

function isExecutionCell(cell: TranscriptCell): boolean {
  return cell.kind === 'thinking' || cell.kind === 'todo' || cell.kind === 'tool';
}

function isReadToolCell(cell: TranscriptCell): boolean {
  if (cell.kind !== 'tool') return false;
  const title = cell.title?.trim().toLocaleLowerCase().replaceAll('-', '_');
  return (
    title === 'read' ||
    title === 'read_file' ||
    title === 'readfile' ||
    title === 'grep' ||
    title === 'search' ||
    title === 'glob' ||
    title === 'list' ||
    title === 'list_files'
  );
}

function groupNoun(cells: readonly TranscriptCell[]): string {
  const titles = new Set(
    cells
      .map((cell) => cell.title?.trim().toLocaleLowerCase().replaceAll('-', '_'))
      .filter((title): title is string => Boolean(title)),
  );
  if (readGroupCategories(titles).size > 1) return 'operations';
  if (titles.has('grep') || titles.has('search')) return 'searches';
  if (titles.has('glob') || titles.has('list') || titles.has('list_files')) return 'paths';
  return 'files';
}

function renderGroupAction(cells: readonly TranscriptCell[], running: boolean): string {
  const titles = new Set(
    cells
      .map((cell) => cell.title?.trim().toLocaleLowerCase().replaceAll('-', '_'))
      .filter((title): title is string => Boolean(title)),
  );
  if (readGroupCategories(titles).size > 1) return running ? 'Exploring' : 'Explored';
  if (titles.has('grep') || titles.has('search')) return running ? 'Searching' : 'Searched';
  if (titles.has('glob') || titles.has('list') || titles.has('list_files')) {
    return running ? 'Listing' : 'Listed';
  }
  return running ? 'Reading' : 'Read';
}

function readGroupCategories(titles: ReadonlySet<string>): Set<'read' | 'search' | 'list'> {
  const categories = new Set<'read' | 'search' | 'list'>();
  titles.forEach((title) => {
    if (title === 'grep' || title === 'search') categories.add('search');
    else if (title === 'glob' || title === 'list' || title === 'list_files') {
      categories.add('list');
    } else {
      categories.add('read');
    }
  });
  return categories;
}

function renderGroupedToolProgress(cell: TranscriptCell): string {
  const title = cell.title?.trim().toLocaleLowerCase().replaceAll('-', '_');
  if (title === 'grep' || title === 'search') return 'searching';
  if (title === 'glob' || title === 'list' || title === 'list_files') return 'listing';
  return 'reading';
}

function isSameExecutionTurn(left: TranscriptCell, right: TranscriptCell): boolean {
  if (left.turnId && right.turnId) return left.turnId === right.turnId;
  return !left.turnId && !right.turnId;
}

function isConnectedRenderUnit(
  unit: TranscriptRenderUnit,
  next: TranscriptRenderUnit | undefined,
): boolean {
  if (!next) return false;
  const last = unit.kind === 'read-group' ? unit.cells[unit.cells.length - 1] : unit.cell;
  const first = next.kind === 'read-group' ? next.cells[0] : next.cell;
  return Boolean(last && first && isConnectedExecution(last, first));
}

function isPendingSteerUnit(unit: TranscriptRenderUnit): boolean {
  return unit.kind === 'cell' && unit.cell.userPresentation === 'pending-steer';
}

function capitalize(value: string): string {
  return value ? `${value[0]?.toUpperCase() ?? ''}${value.slice(1)}` : value;
}

function formatToolAction(
  title: string | undefined,
  status: TranscriptCell['status'],
  content?: string,
  toolErrorCode?: string,
): string {
  const normalized = normalizeToolName(title);
  const running = status === 'pending' || status === 'running' || status === 'cancelled';
  const definition = resolveTranscriptToolDefinition(normalized);
  if (definition) {
    if (definition.family === 'read' && isImageReadContent(content)) {
      if (status === 'failed') return 'Image read failed';
      return running ? 'Reading Image' : 'Read Image';
    }
    const action =
      status === 'failed'
        ? resolveTranscriptToolFailedAction(definition, toolErrorCode)
        : running
          ? definition.runningAction
          : definition.completedAction;
    const identity = formatTranscriptToolIdentity(normalized, definition);
    return identity ? `${action} ${identity}` : action;
  }
  return normalized.split('_').filter(Boolean).map(capitalize).join(' ');
}

const IMAGE_READ_EXTENSION = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/iu;

function isImageReadContent(content: string | undefined): boolean {
  if (!content) return false;
  let path = content.trim();
  if (path.startsWith('{')) {
    try {
      const input = JSON.parse(path) as { path?: unknown; file_path?: unknown };
      const candidate = input.path ?? input.file_path;
      if (typeof candidate !== 'string') return false;
      path = candidate;
    } catch {
      return false;
    }
  }
  return IMAGE_READ_EXTENSION.test(path.split(/[?#]/u, 1)[0] ?? '');
}

function formatBackgroundBashAction(status: TranscriptCell['status']): string {
  if (status === 'failed') return 'Background task failed';
  if (status === 'pending' || status === 'running' || status === 'cancelled') {
    return 'Starting background task';
  }
  return 'Started background task';
}

function styleToolAction(
  action: string,
  accentLabel: string | undefined,
  status: TranscriptCell['status'],
): string {
  if (status === 'failed') return chalk.bold.hex(colors.error)(action);
  if (status === 'cancelled') return chalk.bold.hex(colors.muted)(action);
  if (!accentLabel) return chalk.bold.hex(colors.text)(action);
  const accentStart = action.indexOf(accentLabel);
  if (accentStart < 0) return chalk.bold.hex(colors.text)(action);
  const before = action.slice(0, accentStart);
  const after = action.slice(accentStart + accentLabel.length);
  return `${chalk.bold.hex(colors.text)(before)}${chalk.bold.hex(colors.signal)(accentLabel)}${chalk.bold.hex(colors.text)(after)}`;
}

function formatThinkingSummary(cell: TranscriptCell): string {
  const durationMs =
    cell.durationMs ?? Math.max(0, Math.floor(cell.updatedAtMs - cell.createdAtMs));
  const duration = durationMs > 0 ? ` for ${formatDuration(durationMs)}` : '';
  if (cell.status === 'cancelled') return `Thought${duration} before interruption`;
  if (cell.status === 'failed') return `Thought${duration} before failure`;
  return `Thought${duration}`;
}

function formatDuration(durationMs: number): string {
  const seconds = durationMs / 1_000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${Math.round(seconds - minutes * 60)}s`;
}

function isPositiveFinite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function formatCompactTokenCount(value: number): string {
  return new Intl.NumberFormat('en-US', {
    notation: 'compact',
    maximumFractionDigits: 1,
  })
    .format(Math.round(value))
    .replace(/[KMBT]/g, (unit) => unit.toLowerCase());
}
