import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createLogger } from "@mavis/logging";
import { deleteKittyImage, getMaxKittyImageRows, isImageLine } from "./terminal-image.js";
import { SEGMENT_RESET, type Component, type TUI, TuiBase, type TuiStopOptions } from "./tui.js";
import { stripTerminalSequences, visibleWidth } from "./utils.js";

// Scrollback reconstructions and resize handling; same namespace as the
// headless runner (registered as `mcode:tui` in the logging spec §4).
const log = createLogger("mcode:tui");

const KITTY_SEQUENCE_PREFIX = "\x1b_G";
const MAX_RENDER_WRITE_CHARS = 1024 * 1024;
// OSC 133 zone marks are internal navigation sentinels produced by transcript components (L033).
// They must never reach the real terminal from regular mode; fullscreen strips them separately.
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
// Differential rendering moves the cursor by logical rows, so a rendered line must never
// occupy two physical rows. Terminals can draw a cluster wider than visibleWidth() measures
// (e.g. xterm.js in VS Code draws ZWJ emoji as separate glyphs); with autowrap on, a
// full-width padded line then soft-wraps and every later frame lands one row lower.
// Disable autowrap only inside each frame, as the fullscreen renderer already does, so
// the terminal is back in its default state between frames and after exit.
const BEGIN_RENDER_FRAME = "\x1b[?2026h\x1b[?7l";
const END_RENDER_FRAME = "\x1b[?7h\x1b[?2026l";

/**
 * Streams terminal output in 1 MiB chunks so a full render never forms one string large enough to exceed V8's limit.
 *
 * `append()` fills the current chunk and flushes it when full. Oversized input is split at chunk boundaries, preserving
 * surrogate pairs so each write remains valid UTF-16. Callers append synchronized-output begin/end sequences themselves;
 * the final `flush()` writes any remainder, including the end sequence.
 */
class BoundedTerminalWriter {
	private buffer = "";
	private writtenChars = 0;
	private readonly write: (data: string) => void;

	constructor(write: (data: string) => void) {
		this.write = write;
	}

	/**
	 * Append terminal data, flushing full chunks as needed. Callers must call `flush()` after the final append.
	 * @param value Terminal data to write in order; oversized values are split without splitting surrogate pairs.
	 */
	append(value: string): void {
		let offset = 0;
		while (offset < value.length) {
			const capacity = MAX_RENDER_WRITE_CHARS - this.buffer.length;
			if (capacity === 0) {
				this.flush();
				continue;
			}

			let end = Math.min(value.length, offset + capacity);
			if (
				end < value.length &&
				value.charCodeAt(end - 1) >= 0xd800 &&
				value.charCodeAt(end - 1) <= 0xdbff &&
				value.charCodeAt(end) >= 0xdc00 &&
				value.charCodeAt(end) <= 0xdfff
			) {
				end--;
			}
			if (end === offset) {
				this.flush();
				continue;
			}

			this.buffer += value.slice(offset, end);
			offset = end;
			if (this.buffer.length === MAX_RENDER_WRITE_CHARS) {
				this.flush();
			}
		}
	}

	/** Write the current chunk, if any, and retain only its character count for debug output. */
	flush(): void {
		if (!this.buffer) return;
		this.write(this.buffer);
		this.writtenChars += this.buffer.length;
		this.buffer = "";
	}

	get length(): number {
		return this.writtenChars + this.buffer.length;
	}
}

interface KittyImageHeader {
	ids: number[];
	rows: number;
}

function parseKittyImageHeader(line: string): KittyImageHeader | undefined {
	const sequenceStart = line.indexOf(KITTY_SEQUENCE_PREFIX);
	if (sequenceStart === -1) return undefined;
	const paramsStart = sequenceStart + KITTY_SEQUENCE_PREFIX.length;
	const paramsEnd = line.indexOf(";", paramsStart);
	if (paramsEnd === -1) return undefined;

	const ids: number[] = [];
	let rows = 1;
	for (const param of line.slice(paramsStart, paramsEnd).split(",")) {
		const [key, value] = param.split("=", 2);
		if (value === undefined) continue;
		const numberValue = Number(value);
		if (!Number.isInteger(numberValue) || numberValue <= 0 || numberValue > 0xffffffff) continue;
		if (key === "i") ids.push(numberValue);
		else if (key === "r") rows = numberValue;
	}
	return { ids, rows };
}

function extractKittyImageIds(line: string): number[] {
	return parseKittyImageHeader(line)?.ids ?? [];
}

function extractKittyImageRows(line: string): number {
	return parseKittyImageHeader(line)?.rows ?? 1;
}

/**
 * Debug-log shape of a row (#426): letters become `a` and digits `9`, so the log
 * shows which kind of row changed (rails, markers, separators) without its text.
 */
function redrawRowShape(line: string): string {
	return JSON.stringify(
		stripTerminalSequences(line).replace(/\p{L}/gu, "a").replace(/\p{N}/gu, "9").trimEnd().slice(0, 48),
	);
}

function isTermuxSession(): boolean {
	return Boolean(process.env.TERMUX_VERSION);
}

// Stands for a row whose terminal content is unknown: no rendered line equals it, so the next frame redraws the row.
const REDRAW_LINE = "\x1b_pi:redraw\x07";

/** The lines of a frame, ready for the terminal except for the SEGMENT_RESET written after each text line. */
interface PreparedFrame {
	/** Component output the lines were made from. */
	rawLines: readonly string[];
	lines: string[];
	/** Rows below this index were made from their component line alone; prepareFrame() may reuse them. */
	pureRows: number;
	/** Rows whose line may hold a Kitty image. */
	kittyRows: Set<number>;
	cursorPos: { row: number; col: number } | null;
}

/**
 * How long after user input the host is assumed to follow the bottom again.
 * Terminals scroll to the bottom on key input, so a reconstruction in this
 * window cannot strand a reader at the top of the replayed history (L047).
 */
const USER_INPUT_FOLLOW_WINDOW_MS = 1000;

export interface TuiMainScreenRenderState {
	previousLines: string[];
	previousWidth: number;
	previousHeight: number;
	cursorRow: number;
	hardwareCursorRow: number;
	maxLinesRendered: number;
	previousViewportTop: number;
	viewportLayouts: { component: Component; key: string | undefined }[];
	hadOverlays: boolean;
}

/** TUI implementation that renders into the terminal's main screen and scrollback. */
export class TuiMainScreen extends TuiBase implements TUI {
	readonly mode = "regular" as const;
	private previousLines: string[] = [];
	// The frame `previousLines` was made from; prepareFrame() reuses its rows.
	private previousRawLines: readonly string[] = [];
	private previousPureRows = 0;
	private previousKittyRows: ReadonlySet<number> = new Set();
	private previousKittyImageIds = new Set<number>();
	private previousWidth = 0;
	private previousHeight = 0;
	private cursorRow = 0;
	private hardwareCursorRow = 0;
	private maxLinesRendered = 0;
	private previousViewportTop = 0;
	private resizeTimer: ReturnType<typeof setTimeout> | undefined;
	private historyReplayPending = false;
	// L047: a full reconstruction (ED 3 + replay) moves a host that is scrolled
	// up to the top of the replayed history, because the host keeps its scrolled
	// state while scrollback is rebuilt beneath it. Reconstruction after an
	// output-driven layout shrink is therefore deferred until the next user
	// input, which makes hosts return to the bottom first.
	private historyReplayDeferred = false;
	private historyReplayDeferredAt = 0;
	private lastUserInputAt = Number.NEGATIVE_INFINITY;
	private forceHistoryReplay = false;
	private viewportLayouts: TuiMainScreenRenderState["viewportLayouts"] = [];
	private hadOverlays = false;

	resetNativeHistory(): void {
		for (const root of this.getMountedRoots()) {
			root.resetNativeHistory?.();
		}
	}

	protected override onTerminalResize(): void {
		// Some hosts repeat resize notifications while scrolling or reconnecting.
		// An unchanged geometry must not clear and replay native scrollback.
		if (this.previousWidth === this.terminal.columns && this.previousHeight === this.terminal.rows) return;
		log.debug("terminal.resize", {
			width: this.terminal.columns,
			height: this.terminal.rows,
			previousWidth: this.previousWidth,
			previousHeight: this.previousHeight,
			deferredReplay: this.previousLines.length > 0 && !isTermuxSession(),
		});
		// Render the visible tail now; replay native scrollback only after the drag settles.
		if (this.previousLines.length > 0 && !isTermuxSession()) {
			if (this.resizeTimer) clearTimeout(this.resizeTimer);
			this.historyReplayPending = true;
			this.resizeTimer = setTimeout(() => {
				this.resizeTimer = undefined;
				this.requestRender();
			}, 150);
		}
		this.requestImmediateRender();
	}

	protected override onUserInput(): void {
		this.lastUserInputAt = performance.now();
		if (this.historyReplayDeferred) this.requestRender();
	}

	/** Whether the host has just scrolled back to the bottom for user input (L047). */
	private hostFollowsBottom(): boolean {
		return this.forceHistoryReplay || performance.now() - this.lastUserInputAt <= USER_INPUT_FOLLOW_WINDOW_MS;
	}

	/**
	 * Whether user input arrived after the given time (L047). Input before an
	 * output-driven event does not count: the reader may have scrolled up since.
	 */
	private userInputSince(time: number): boolean {
		return this.forceHistoryReplay || this.lastUserInputAt >= time;
	}

	private deferHistoryReplay(): void {
		if (!this.historyReplayDeferred) this.historyReplayDeferredAt = performance.now();
		this.historyReplayDeferred = true;
	}

	private cancelResize(): void {
		if (this.resizeTimer) clearTimeout(this.resizeTimer);
		this.resizeTimer = undefined;
	}

	override stop(options: TuiStopOptions = {}): void {
		// Restore the ordered document before handing the main screen back to its host.
		this.cancelResize();
		// Ordinary stop must retain the latest transcript even when output is held.
		// Mode switches already captured the current render state before stop.
		if (
			!this.stopped &&
			(this.historyReplayPending || this.historyReplayDeferred || (!options.preserveScreen && this.hasPendingRender()))
		) {
			this.forceHistoryReplay = true;
			try {
				this.doRender();
			} finally {
				this.forceHistoryReplay = false;
			}
		}
		super.stop(options);
	}

	captureRenderState(): TuiMainScreenRenderState {
		return {
			previousLines: [...this.previousLines],
			previousWidth: this.previousWidth,
			previousHeight: this.previousHeight,
			cursorRow: this.cursorRow,
			hardwareCursorRow: this.hardwareCursorRow,
			maxLinesRendered: this.maxLinesRendered,
			previousViewportTop: this.previousViewportTop,
			viewportLayouts: this.viewportLayouts.map((layout) => ({ ...layout })),
			hadOverlays: this.hadOverlays,
		};
	}

	restoreRenderState(state: TuiMainScreenRenderState): void {
		this.cancelResize();
		this.historyReplayPending = false;
		this.historyReplayDeferred = false;
		this.previousLines = state.previousLines.map((line) => (isImageLine(line) ? REDRAW_LINE : line));
		this.previousRawLines = [];
		this.previousPureRows = 0;
		this.previousKittyRows = new Set();
		this.previousKittyImageIds = new Set();
		this.previousWidth = state.previousWidth;
		this.previousHeight = state.previousHeight;
		this.cursorRow = state.cursorRow;
		this.hardwareCursorRow = state.hardwareCursorRow;
		this.maxLinesRendered = state.maxLinesRendered;
		this.previousViewportTop = state.previousViewportTop;
		this.viewportLayouts = state.viewportLayouts.map((layout) => ({ ...layout }));
		this.hadOverlays = state.hadOverlays;
	}

	protected override resetRenderState(): void {
		this.viewportLayouts = [];
		this.hadOverlays = false;
		this.cancelResize();
		this.historyReplayPending = false;
		this.historyReplayDeferred = false;
		this.previousLines = [];
		this.previousRawLines = [];
		this.previousPureRows = 0;
		this.previousKittyRows = new Set();
		this.previousWidth = -1;
		this.previousHeight = -1;
		this.cursorRow = 0;
		this.hardwareCursorRow = 0;
		this.maxLinesRendered = 0;
		this.previousViewportTop = 0;
	}

	protected override beforeTerminalStop(options: TuiStopOptions): void {
		if (options.preserveScreen || this.previousLines.length === 0) return;
		const cursorLine = this.previousLines[this.hardwareCursorRow];
		if (cursorLine !== undefined) {
			// Clear any reverse-video fake cursor on the active row without clobbering
			// the underlying character (such as a placeholder's leading glyph or draft text).
			const cleaned = cursorLine.replaceAll("\x1b[7m", "").replaceAll("\x1b[27m", "");
			if (cleaned !== cursorLine) {
				this.terminal.write(`\r\x1b[2K${cleaned}\r`);
			}
		}
		const targetRow = this.previousLines.length;
		const lineDiff = targetRow - this.hardwareCursorRow;
		if (lineDiff > 0) this.terminal.write(`\x1b[${lineDiff}B`);
		else if (lineDiff < 0) this.terminal.write(`\x1b[${-lineDiff}A`);
		this.terminal.write("\r\n");
	}

	/**
	 * Render the components and make their lines ready for the terminal.
	 *
	 * Rows above the bottom screen depend only on their component line: overlays and the hardware
	 * cursor work on the bottom screen. The exceptions, images an overlay hides and a change of the
	 * hardware cursor setting, are handled below and in setShowHardwareCursor(). Components return the
	 * same string objects while their output is unchanged, so a row above the screen whose line is the
	 * same object as last frame takes last frame's result. A frame of a long transcript then does real
	 * work only for changed lines and the bottom screen, and the diff compares the reused rows by identity.
	 *
	 * The SEGMENT_RESET ending each text line is written with it, not stored: most lines then need
	 * no change and are kept as the components' own strings instead of a second copy.
	 */
	private prepareFrame(width: number, height: number, rawLines: readonly string[] = this.render(width)): PreparedFrame {
		let pureRows = Math.max(0, rawLines.length - height);
		const reuseEnd = Math.min(this.previousPureRows, pureRows);
		let lines = new Array<string>(rawLines.length);
		const kittyRows = new Set<number>();
		for (let i = 0; i < rawLines.length; i++) {
			const raw = rawLines[i]!;
			if (i < reuseEnd && raw === this.previousRawLines[i]) {
				lines[i] = this.previousLines[i]!;
				if (this.previousKittyRows.has(i)) kittyRows.add(i);
				continue;
			}
			// Resolve fake cursors before compositing so overlays and line slicing see plain SGR codes.
			// Drop OSC 133 markers: the terminal reads 133;A as a new shell prompt, which ends program status (OSC 7501).
			lines[i] = this.resolveFakeCursor(raw.replace(OSC133_ZONE_PREFIX, ""));
			if (i < pureRows) lines[i] = this.prepareLine(lines[i]!, i, kittyRows);
		}

		// Composite overlays into the rendered lines (before differential compare)
		if (this.hasOverlayEntries) {
			const composited = this.compositeOverlays(lines, width, height);
			// An overlay hides the images that reach into it, also those whose line is above the screen. Such a
			// row is not pure this frame: prepare it again below (preparing is idempotent), so it is not reused.
			for (let i = Math.max(0, pureRows - getMaxKittyImageRows()); i < pureRows; i++) {
				if (composited[i] !== lines[i]) {
					pureRows = i;
					break;
				}
			}
			lines = composited;
		}

		// Extract cursor position before preparing the lines, which drops the markers
		const cursorPos = this.extractCursorPosition(lines, height);

		for (let i = pureRows; i < lines.length; i++) lines[i] = this.prepareLine(lines[i]!, i, kittyRows);
		return { rawLines, lines, pureRows, kittyRows, cursorPos };
	}

	/** Prepare one line and note its row in `kittyRows` if it may hold a Kitty image. */
	private prepareLine(line: string, row: number, kittyRows: Set<number>): string {
		if (!isImageLine(line)) return this.prepareTextLine(line);
		if (line.includes(KITTY_SEQUENCE_PREFIX)) kittyRows.add(row);
		return line;
	}

	/** The hardware cursor setting changes how fake cursors resolve, so no row's last result stays valid. */
	override setShowHardwareCursor(enabled: boolean): void {
		if (enabled !== this.getShowHardwareCursor()) {
			this.previousPureRows = 0;
			// L034/L047: a style-only viewport repaint would leave rows above the screen
			// with their old fake cursor style for the rest of the session. The setting
			// change is an explicit user action, so reset retained state and replay once.
			this.resetRenderState();
		}
		super.setShowHardwareCursor(enabled);
	}

	/** Keep a frame's lines as the terminal's content, for the next frame's diff and reuse. */
	private commitFrame(frame: PreparedFrame): void {
		this.previousLines = frame.lines;
		this.previousRawLines = frame.rawLines;
		this.previousPureRows = frame.pureRows;
		this.previousKittyRows = frame.kittyRows;
		this.previousKittyImageIds = this.collectKittyImageIds(frame.lines, frame.kittyRows);
	}

	private collectKittyImageIds(lines: string[], kittyRows: ReadonlySet<number>): Set<number> {
		const ids = new Set<number>();
		for (const row of kittyRows) {
			for (const id of extractKittyImageIds(lines[row]!)) {
				ids.add(id);
			}
		}
		return ids;
	}

	private deleteKittyImages(ids: Iterable<number>): string {
		let buffer = "";
		for (const id of ids) {
			buffer += deleteKittyImage(id);
		}
		return buffer;
	}

	private getKittyImageReservedRows(lines: string[], index: number, maxIndex = lines.length - 1): number {
		const rows = extractKittyImageRows(lines[index] ?? "");
		if (rows <= 1) return 1;

		const maxRows = Math.min(rows, maxIndex - index + 1, lines.length - index);
		let reservedRows = 1;
		while (reservedRows < maxRows) {
			const line = lines[index + reservedRows] ?? "";
			if (isImageLine(line) || visibleWidth(line) > 0) break;
			reservedRows++;
		}
		return reservedRows;
	}

	private expandChangedRangeForKittyImages(
		firstChanged: number,
		lastChanged: number,
		newLines: string[],
		newKittyRows: ReadonlySet<number>,
	): { firstChanged: number; lastChanged: number } {
		let expandedFirstChanged = firstChanged;
		let expandedLastChanged = lastChanged;
		const expandForLines = (lines: string[], kittyRows: ReadonlySet<number>): void => {
			for (const i of kittyRows) {
				if (extractKittyImageIds(lines[i]!).length === 0) continue;
				const blockEnd = i + this.getKittyImageReservedRows(lines, i) - 1;
				if (i >= firstChanged || (i <= lastChanged && blockEnd >= firstChanged)) {
					expandedFirstChanged = Math.min(expandedFirstChanged, i);
					expandedLastChanged = Math.max(expandedLastChanged, blockEnd);
				}
			}
		};

		expandForLines(this.previousLines, this.previousKittyRows);
		expandForLines(newLines, newKittyRows);
		return { firstChanged: expandedFirstChanged, lastChanged: expandedLastChanged };
	}

	private deleteChangedKittyImages(firstChanged: number, lastChanged: number): string {
		if (firstChanged < 0 || lastChanged < firstChanged) return "";

		const ids = new Set<number>();
		const maxLine = Math.min(lastChanged, this.previousLines.length - 1);
		for (let i = firstChanged; i <= maxLine; i++) {
			for (const id of extractKittyImageIds(this.previousLines[i] ?? "")) {
				ids.add(id);
			}
		}

		return this.deleteKittyImages(ids);
	}

	protected doRender(): void {
		if (this.stopped) return;
		const width = this.terminal.columns;
		const height = this.terminal.rows;
		const widthChanged = this.previousWidth !== 0 && this.previousWidth !== width;
		const heightChanged = this.previousHeight !== 0 && this.previousHeight !== height;
		const previousBufferLength = this.previousHeight > 0 ? this.previousViewportTop + this.previousHeight : height;
		let prevViewportTop = heightChanged ? Math.max(0, previousBufferLength - height) : this.previousViewportTop;
		let viewportTop = prevViewportTop;
		const followsBottom = this.hostFollowsBottom();
		const runDeferredReplay = this.historyReplayDeferred && this.userInputSince(this.historyReplayDeferredAt);
		let hardwareCursorRow = this.hardwareCursorRow;
		const computeLineDiff = (targetRow: number): number => {
			const currentScreenRow = hardwareCursorRow - prevViewportTop;
			const targetScreenRow = targetRow - viewportTop;
			return targetScreenRow - currentScreenRow;
		};

		const rawLines = this.render(width);
		// A root may drop leading rows that already sit in native scrollback (L046). Rebase the
		// retained state so later diffs address the shorter document without a replay, and align
		// the raw-row reuse state with the exact suffix the root returned.
		const discardedRows = this.children.length === 1
			? Math.max(0, Math.floor(this.children[0]?.takeDiscardedRows?.() ?? 0))
			: 0;
		// A miscount needs no separate check: the history comparison below sees the
		// misaligned rows and reconstructs the session instead of splicing them.
		if (
			discardedRows > 0 && discardedRows <= prevViewportTop &&
			!widthChanged && !heightChanged && !this.historyReplayPending
		) {
			this.previousLines = this.previousLines.slice(discardedRows);
			this.previousRawLines = this.previousRawLines.slice(discardedRows);
			this.previousPureRows = Math.max(0, this.previousPureRows - discardedRows);
			const shiftedKittyRows = new Set<number>();
			for (const row of this.previousKittyRows) {
				if (row >= discardedRows) shiftedKittyRows.add(row - discardedRows);
			}
			this.previousKittyRows = shiftedKittyRows;
			this.previousViewportTop -= discardedRows;
			prevViewportTop -= discardedRows;
			viewportTop -= discardedRows;
			this.cursorRow = Math.max(0, this.cursorRow - discardedRows);
			this.hardwareCursorRow -= discardedRows;
			hardwareCursorRow -= discardedRows;
			this.maxLinesRendered = Math.max(0, this.maxLinesRendered - discardedRows);
		}

		let frame = this.prepareFrame(width, height, rawLines);
		let newLines = frame.lines;
		let cursorPos = frame.cursorPos;

		const viewportLayouts = this.children.map((component) => ({
			component,
			key: component.getViewportLayoutKey?.(),
		}));
		const stableLayout = viewportLayouts.length > 0 &&
			viewportLayouts.length === this.viewportLayouts.length &&
			viewportLayouts.every(({ component, key }, index) =>
				key !== undefined && component === this.viewportLayouts[index]?.component &&
				key === this.viewportLayouts[index]?.key);
		this.viewportLayouts = viewportLayouts;
		const hadOverlays = this.hadOverlays;
		this.hadOverlays = this.hasOverlayEntries;

		// A native scrollback viewport cannot move backwards without clearing history.
		// When only addressable rows shrink, absorb the freed rows instead. The
		// composer stays at the bottom, historical rows stay unique, and later output
		// consumes this temporary space before scrolling again. The padding replaces
		// the removed rows at the first row where the documents diverge, so rows above
		// the change area — including final rows still visible at the top of the
		// screen, such as the welcome banner — keep their positions instead of being
		// blanked and shifted down (visual corruption during append-only streaming).
		// L047: an output-driven layout shrink uses the same padding instead of an
		// immediate reconstruction, and reconstructs after the next user input.
		if (
			(stableLayout || !followsBottom) && !runDeferredReplay &&
			!hadOverlays && !widthChanged && !heightChanged && !this.historyReplayPending && !this.hasOverlayEntries &&
			prevViewportTop > 0 && newLines.length > prevViewportTop &&
			newLines.length < prevViewportTop + height &&
			this.previousKittyImageIds.size === 0 && !newLines.some(isImageLine)
		) {
			let unchangedHistory = true;
			for (let i = 0; i < prevViewportTop; i++) {
				if (stripTerminalSequences(this.previousLines[i] ?? "") !== stripTerminalSequences(newLines[i] ?? "")) {
					unchangedHistory = false;
					break;
				}
			}
			if (unchangedHistory) {
				// Insert the padding where rows were removed, never above the previous
				// viewport (style-only history changes must not move the padding into
				// rows native scrollback already owns). A strict-prefix shrink pads
				// after the remaining content, replacing its dropped tail. Compare
				// stripped text: both sides are prepared lines without SEGMENT_RESET.
				let padAt = newLines.length;
				for (let i = 0; i < newLines.length; i++) {
					if (stripTerminalSequences(this.previousLines[i] ?? "") !== stripTerminalSequences(newLines[i] ?? "")) {
						padAt = Math.max(prevViewportTop, i);
						break;
					}
				}
				const padding = Array<string>(prevViewportTop + height - newLines.length).fill("");
				newLines = [...newLines.slice(0, padAt), ...padding, ...newLines.slice(padAt)];
				frame.lines = newLines;
				if (cursorPos && cursorPos.row >= padAt) {
					cursorPos = { row: cursorPos.row + padding.length, col: cursorPos.col };
					frame.cursorPos = cursorPos;
				}
				if (!stableLayout) this.deferHistoryReplay();
			}
		}

		let nativeHistoryReset = false;
		const ensureUnclippedHistory = (): void => {
			if (nativeHistoryReset) return;
			nativeHistoryReset = true;
			this.resetNativeHistory();
			frame = this.prepareFrame(width, height, this.render(width));
			newLines = frame.lines;
			cursorPos = frame.cursorPos;
		};

		// Helper to redraw either the complete logical document or only the visible viewport.
		// Viewport-only redraws preserve the terminal's native scrollback.
		// `tail` repaints the screen with the last rows of the document (as a resize
		// preview does) while native scrollback keeps its rows until a deferred replay.
		const fullRender = (clear: boolean, viewportOnly = false, tail = false): void => {
			// Native scrollback cannot move backwards with a shrinking document. Keep the
			// previous viewport origin so rows already scrolled out are not painted twice,
			// and growth still writes every row before it scrolls out. Resize previews are
			// temporary: they show the new tail until the pending full history replay.
			if (viewportOnly && !tail && !this.historyReplayPending && newLines.length <= prevViewportTop) {
				// Nothing remains addressable on screen; rebuild with one consistent origin.
				viewportOnly = false;
			}
			if (clear && !viewportOnly) ensureUnclippedHistory();
			const start = viewportOnly
				? this.historyReplayPending || tail
					? Math.max(0, newLines.length - height)
					: prevViewportTop
				: 0;
			this.fullRedrawCount += 1;
			const output = new BoundedTerminalWriter((data) => this.terminal.write(data));
			output.append(BEGIN_RENDER_FRAME); // Begin synchronized output
			if (clear) {
				output.append(this.deleteKittyImages(this.previousKittyImageIds));
				if (viewportOnly) {
					// ED 2 saves the old screen to scrollback in Apple Terminal. Erase
					// each row in place so old transcript/footer rows cannot survive there.
					output.append("\x1b[H");
					for (let row = 0; row < height; row++) {
						if (row > 0) output.append("\x1b[1B");
						output.append("\x1b[2K");
					}
					output.append("\x1b[H");
				} else {
					output.append("\x1b[2J\x1b[H\x1b[3J");
				}
			}
			for (let i = start; i < newLines.length; i++) {
				if (i > start) output.append("\r\n");
				const line = newLines[i]!;
				const isImage = isImageLine(line);
				const imageReservedRows = isImage ? this.getKittyImageReservedRows(newLines, i) : 1;
				if (imageReservedRows > 1 && imageReservedRows <= height) {
					for (let row = 1; row < imageReservedRows; row++) {
						output.append("\r\n");
					}
					output.append(`\x1b[${imageReservedRows - 1}A`);
					output.append(line);
					output.append(`\x1b[${imageReservedRows - 1}B`);
					i += imageReservedRows - 1;
					continue;
				}
				output.append(line);
				if (!isImage) output.append(SEGMENT_RESET);
			}
			this.cursorRow = Math.max(0, newLines.length - 1);
			this.hardwareCursorRow = this.cursorRow;
			// Reset max lines when clearing, otherwise track growth
			if (clear) {
				this.maxLinesRendered = newLines.length;
			} else {
				this.maxLinesRendered = Math.max(this.maxLinesRendered, newLines.length);
			}
			this.previousViewportTop = Math.max(start, newLines.length - height);
			// L037: restore the IME anchor before presenting the frame, including cursor visibility.
			this.positionHardwareCursor(cursorPos, newLines.length, output);
			output.append(END_RENDER_FRAME); // Present only after restoring the input cursor.
			output.flush();
			// Render observability: a full render repaints every row it writes.
			this.frameChangedLines = newLines.length - start;
			this.commitFrame(frame);
			this.previousWidth = width;
			this.previousHeight = height;
		};

		const debugRedraw = process.env.PI_DEBUG_REDRAW === "1";
		const logRedraw = (reason: string, detail = ""): void => {
			// Scrollback reconstruction event for the structured mcode:tui log;
			// scalar fields only, the PI_DEBUG_REDRAW file dump below is unchanged.
			log.debug("render.reconstruct", {
				reason,
				detail: detail || undefined,
				previousLines: this.previousLines.length,
				newLines: newLines.length,
				height,
			});
			if (!debugRedraw || this.logDirectory === undefined) return;
			const logPath = path.join(this.logDirectory, "pi-debug.log");
			// Several sessions may share one log file; the pid tells them apart.
			const msg = `[${new Date().toISOString()}] [pid ${process.pid}] fullRender: ${reason} (prev=${this.previousLines.length}, new=${newLines.length}, height=${height})${detail}\n`;
			fs.mkdirSync(path.dirname(logPath), { recursive: true });
			fs.appendFileSync(logPath, msg);
		};
		/** First row above the previous viewport whose text changed, or -1. */
		const firstChangedHistoryRow = (from = 0): number => {
			for (let i = from; i < prevViewportTop; i++) {
				const oldLine = this.previousLines[i] ?? "";
				const newLine = newLines[i] ?? "";
				if (oldLine === newLine) continue;
				if (stripTerminalSequences(oldLine) !== stripTerminalSequences(newLine)) return i;
				// Image placements carry no visible text, so a changed or hidden image is content.
				if (isImageLine(oldLine) || isImageLine(newLine)) return i;
			}
			return -1;
		};

		// #426: a reconstruction (ED 3 + replay) moves a host that is scrolled up, such
		// as xterm.js, to the top of the replayed history. Without recent user input the
		// reader may be scrolled up, so repaint only the screen in place and defer the
		// replay to the next key, a resize replay or stop (extends L047). Native scrollback
		// keeps stale or duplicate rows until then. `tail` repaints the document's last
		// rows when the document no longer reaches the previous viewport.
		const reconstruct = (reason: string, tail: boolean, changedRow: number): void => {
			const deferred = !followsBottom;
			if (debugRedraw) {
				const row = changedRow < 0
					? ""
					: ` row=${changedRow} old=${redrawRowShape(this.previousLines[changedRow] ?? "")} new=${redrawRowShape(newLines[changedRow] ?? "")}`;
				logRedraw(reason, ` deferred=${deferred ? "yes" : "no"}${row}`);
			}
			if (!deferred) {
				fullRender(true);
				return;
			}
			this.deferHistoryReplay();
			// A repaint from the previous viewport origin needs the document to still
			// reach it (callers check the shrink-reveal case first). Otherwise
			// `fullRender` would turn it into an immediate ED 3, so paint the tail.
			fullRender(true, true, tail || newLines.length <= prevViewportTop);
		};

		if (this.historyReplayPending) {
			const viewportOnly = this.resizeTimer !== undefined;
			fullRender(true, viewportOnly);
			if (!viewportOnly) {
				this.historyReplayPending = false;
				// The resize replay rebuilt history, including any deferred shrink.
				this.historyReplayDeferred = false;
			}
			return;
		}

		if (runDeferredReplay) {
			logRedraw("deferred history replay after user input");
			this.historyReplayDeferred = false;
			fullRender(true);
			return;
		}

		// First render - just output everything without clearing (assumes clean screen)
		if (this.previousLines.length === 0 && !widthChanged && !heightChanged) {
			logRedraw("first render");
			fullRender(false);
			return;
		}

		// Width changes always need a full re-render because wrapping changes.
		if (widthChanged) {
			logRedraw(`terminal width changed (${this.previousWidth} -> ${width})`);
			fullRender(true);
			return;
		}

		// Height changes normally need a full re-render to keep the visible viewport aligned,
		// but Termux changes height when the software keyboard shows or hides.
		// In that environment, a full redraw causes the entire history to replay on every toggle.
		if (heightChanged && !isTermuxSession()) {
			logRedraw(`terminal height changed (${this.previousHeight} -> ${height})`);
			fullRender(true);
			return;
		}

		// A shorter document can bring previously scrolled rows back into view.
		// Rebuild the complete projection so the viewport is full and native history
		// contains each row once; neither tail replay nor blank padding can do both.
		// Without recent input the rebuild waits for the next key (#426, L047).
		if (Math.max(0, newLines.length - height) < prevViewportTop) {
			reconstruct("document shrink reveals scrolled rows", true, debugRedraw ? firstChangedHistoryRow() : -1);
			return;
		}

		// Content shrunk below the working area and no overlays - re-render to clear empty rows
		// (overlays need the padding, so only do this when no overlays are active)
		// Configurable via setClearOnShrink()
		if (this.getClearOnShrink() && newLines.length < this.maxLinesRendered && !this.hasOverlayEntries) {
			logRedraw(`clearOnShrink (maxLinesRendered=${this.maxLinesRendered})`);
			fullRender(true, true);
			return;
		}

		// Find first and last changed lines
		let firstChanged = -1;
		let lastChanged = -1;
		const maxLines = Math.max(newLines.length, this.previousLines.length);
		for (let i = 0; i < maxLines; i++) {
			// A missing row differs from every line, also from an empty one, so added and removed rows count as changed.
			const oldLine = i < this.previousLines.length ? this.previousLines[i] : undefined;
			const newLine = i < newLines.length ? newLines[i] : undefined;

			if (oldLine !== newLine) {
				if (firstChanged === -1) {
					firstChanged = i;
				}
				lastChanged = i;
			}
		}
		const appendedLines = newLines.length > this.previousLines.length;
		if (firstChanged !== -1) {
			const expandedRange = this.expandChangedRangeForKittyImages(
				firstChanged,
				lastChanged,
				newLines,
				frame.kittyRows,
			);
			firstChanged = expandedRange.firstChanged;
			lastChanged = expandedRange.lastChanged;
		}
		const appendStart = appendedLines && firstChanged === this.previousLines.length && firstChanged > 0;

		// No changes - but still need to update hardware cursor position if it moved
		if (firstChanged === -1) {
			this.positionHardwareCursor(cursorPos, newLines.length);
			// Same content, but rows made again this frame are new string objects: keep them for the next frame's reuse.
			this.commitFrame(frame);
			this.previousViewportTop = prevViewportTop;
			this.previousHeight = height;
			return;
		}

		// All changes are in deleted lines (nothing to render, just clear)
		if (firstChanged >= newLines.length) {
			if (this.previousLines.length > newLines.length) {
				const output = new BoundedTerminalWriter((data) => this.terminal.write(data));
				output.append(BEGIN_RENDER_FRAME);
				output.append(this.deleteChangedKittyImages(firstChanged, lastChanged));
				// Move to end of new content (clamp to 0 for empty content)
				const targetRow = Math.max(0, newLines.length - 1);
				if (targetRow < prevViewportTop) {
					logRedraw(`deleted lines moved viewport up (${targetRow} < ${prevViewportTop})`);
					fullRender(true, true);
					return;
				}
				const lineDiff = computeLineDiff(targetRow);
				if (lineDiff > 0) output.append(`\x1b[${lineDiff}B`);
				else if (lineDiff < 0) output.append(`\x1b[${-lineDiff}A`);
				output.append("\r");
				// Clear extra lines without scrolling
				const extraLines = this.previousLines.length - newLines.length;
				if (extraLines > height) {
					logRedraw(`extraLines > height (${extraLines} > ${height})`);
					fullRender(true, true);
					return;
				}
				const clearStartOffset = newLines.length === 0 ? 0 : 1;
				if (extraLines > 0 && clearStartOffset > 0) {
					output.append(`\x1b[${clearStartOffset}B`);
				}
				for (let i = 0; i < extraLines; i++) {
					output.append("\r\x1b[2K");
					if (i < extraLines - 1) output.append("\x1b[1B");
				}
				const moveBack = Math.max(0, extraLines - 1 + clearStartOffset);
				if (moveBack > 0) {
					output.append(`\x1b[${moveBack}A`);
				}
				this.cursorRow = targetRow;
				this.hardwareCursorRow = targetRow;
				this.positionHardwareCursor(cursorPos, newLines.length, output);
				output.append(END_RENDER_FRAME);
				output.flush();
				// Render observability: only the cleared rows changed.
				this.frameChangedLines = extraLines;
			}
			this.commitFrame(frame);
			this.previousWidth = width;
			this.previousHeight = height;
			this.previousViewportTop = prevViewportTop;
			return;
		}

		// Native scrollback is not addressable. If its text changed, retaining the old prefix
		// would splice stale rows onto the new document, even when its total height grew.
		// Style-only changes can still repaint the viewport without replaying history.
		if (firstChanged < prevViewportTop) {
			const reason = `firstChanged < viewportTop (${firstChanged} < ${prevViewportTop})`;
			const changedRow = firstChangedHistoryRow(firstChanged);
			if (changedRow >= 0) {
				// The document still reaches the previous viewport here, so an in-place
				// repaint from that origin also writes any growth into native scrollback.
				reconstruct(reason, false, changedRow);
				return;
			}
			logRedraw(reason, " style-only");
			fullRender(true, true);
			return;
		}

		// Render from first changed line to end
		// Keep updates wrapped in synchronized output while writing bounded chunks.
		const output = new BoundedTerminalWriter((data) => this.terminal.write(data));
		output.append(BEGIN_RENDER_FRAME); // Begin synchronized output
		output.append(this.deleteChangedKittyImages(firstChanged, lastChanged));
		const prevViewportBottom = prevViewportTop + height - 1;
		const moveTargetRow = appendStart ? firstChanged - 1 : firstChanged;
		if (moveTargetRow > prevViewportBottom) {
			const currentScreenRow = Math.max(0, Math.min(height - 1, hardwareCursorRow - prevViewportTop));
			const moveToBottom = height - 1 - currentScreenRow;
			if (moveToBottom > 0) {
				output.append(`\x1b[${moveToBottom}B`);
			}
			const scroll = moveTargetRow - prevViewportBottom;
			output.append("\r\n".repeat(scroll));
			prevViewportTop += scroll;
			viewportTop += scroll;
			hardwareCursorRow = moveTargetRow;
		}

		// Move cursor to first changed line (use hardwareCursorRow for actual position)
		const lineDiff = computeLineDiff(moveTargetRow);
		if (lineDiff > 0) {
			output.append(`\x1b[${lineDiff}B`); // Move down
		} else if (lineDiff < 0) {
			output.append(`\x1b[${-lineDiff}A`); // Move up
		}

		output.append(appendStart ? "\r\n" : "\r"); // Move to column 0

		// Only render changed lines (firstChanged to lastChanged), not all lines to end
		// This reduces flicker when only a single line changes (e.g., spinner animation)
		const renderEnd = Math.min(lastChanged, newLines.length - 1);
		for (let i = firstChanged; i <= renderEnd; i++) {
			if (i > firstChanged) output.append("\r\n");
			const line = newLines[i]!;
			const isImage = isImageLine(line);
			const imageReservedRows = isImage ? this.getKittyImageReservedRows(newLines, i, renderEnd) : 1;
			if (imageReservedRows > 1) {
				// Pre-clearing may scroll the screen when the image is appended at the bottom, like any appended line.
				// Moving back up to the image's first row only fails when the image is taller than the screen.
				if (imageReservedRows > height) {
					logRedraw(`kitty image taller than screen (${imageReservedRows} > ${height})`);
					fullRender(true);
					return;
				}

				output.append("\x1b[2K");
				for (let row = 1; row < imageReservedRows; row++) {
					output.append("\r\n\x1b[2K");
				}
				output.append(`\x1b[${imageReservedRows - 1}A`);
				output.append(line);
				output.append(`\x1b[${imageReservedRows - 1}B`);
				i += imageReservedRows - 1;
				continue;
			}

			output.append("\x1b[2K"); // Clear current line
			if (!isImage && visibleWidth(line) > width) {
				// Log all lines to crash file for debugging
				const crashLogPath = path.join(this.logDirectory ?? os.tmpdir(), "pi-tui-crash.log");
				const crashData = [
					`Crash at ${new Date().toISOString()}`,
					`Terminal width: ${width}`,
					`Line ${i} visible width: ${visibleWidth(line)}`,
					"",
					"=== All rendered lines ===",
					...newLines.map((l, idx) => `[${idx}] (w=${visibleWidth(l)}) ${l}`),
					"",
				].join("\n");
				// A failed write (full or unwritable temp dir) must not hide the width error or skip `stop()`.
				let crashLogStatus = `Debug log written to: ${crashLogPath}`;
				try {
					fs.mkdirSync(path.dirname(crashLogPath), { recursive: true });
					fs.writeFileSync(crashLogPath, crashData);
				} catch (error) {
					crashLogStatus = `Could not write debug log to ${crashLogPath}: ${error instanceof Error ? error.message : String(error)}`;
				}

				// Clean up terminal state before throwing
				this.stop();

				const errorMsg = [
					`Rendered line ${i} exceeds terminal width (${visibleWidth(line)} > ${width}).`,
					"",
					"This is likely caused by a custom TUI component not truncating its output.",
					"Use visibleWidth() to measure and truncateToWidth() to truncate lines.",
					"",
					crashLogStatus,
				].join("\n");
				throw new Error(errorMsg);
			}
			output.append(line);
			if (!isImage) output.append(SEGMENT_RESET);
		}

		// Track where cursor ended up after rendering
		let finalCursorRow = renderEnd;

		// If we had more lines before, clear them and move cursor back
		if (this.previousLines.length > newLines.length) {
			// Move to end of new content first if we stopped before it
			if (renderEnd < newLines.length - 1) {
				const moveDown = newLines.length - 1 - renderEnd;
				output.append(`\x1b[${moveDown}B`);
				finalCursorRow = newLines.length - 1;
			}
			const extraLines = this.previousLines.length - newLines.length;
			for (let i = newLines.length; i < this.previousLines.length; i++) {
				output.append("\r\n\x1b[2K");
			}
			// Move cursor back to end of new content
			output.append(`\x1b[${extraLines}A`);
		}

		if (process.env.PI_TUI_DEBUG === "1") {
			const debugDir = "/tmp/tui";
			fs.mkdirSync(debugDir, { recursive: true });
			const debugPath = path.join(debugDir, `render-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
			const debugData = [
				`firstChanged: ${firstChanged}`,
				`viewportTop: ${viewportTop}`,
				`cursorRow: ${this.cursorRow}`,
				`height: ${height}`,
				`lineDiff: ${lineDiff}`,
				`hardwareCursorRow: ${hardwareCursorRow}`,
				`renderEnd: ${renderEnd}`,
				`finalCursorRow: ${finalCursorRow}`,
				`cursorPos: ${JSON.stringify(cursorPos)}`,
				`newLines.length: ${newLines.length}`,
				`previousLines.length: ${this.previousLines.length}`,
				"",
				"=== newLines ===",
				JSON.stringify(newLines, null, 2),
				"",
				"=== previousLines ===",
				JSON.stringify(this.previousLines, null, 2),
				"",
				"=== buffer ===",
				`[${output.length} chars written in bounded chunks]`,
			].join("\n");
			fs.writeFileSync(debugPath, debugData);
		}

		// Track cursor position for next render
		// cursorRow tracks end of content (for viewport calculation)
		// hardwareCursorRow tracks actual terminal cursor position (for movement)
		this.cursorRow = Math.max(0, newLines.length - 1);
		this.hardwareCursorRow = finalCursorRow;
		// Track terminal's working area (grows but doesn't shrink unless cleared)
		this.maxLinesRendered = Math.max(this.maxLinesRendered, newLines.length);
		this.previousViewportTop = Math.max(prevViewportTop, finalCursorRow - height + 1);

		// L037: restore the IME anchor before presenting the frame, including cursor visibility.
		this.positionHardwareCursor(cursorPos, newLines.length, output);
		output.append(END_RENDER_FRAME);
		output.flush();

		// Render observability: rewritten range plus rows cleared below the tail.
		this.frameChangedLines =
			finalCursorRow - firstChanged + 1 + Math.max(0, this.previousLines.length - newLines.length);
		this.commitFrame(frame);
		this.previousWidth = width;
		this.previousHeight = height;
	}

	/**
	 * Position the hardware cursor for IME candidate window.
	 * @param cursorPos The cursor position extracted from rendered output, or null
	 * @param totalLines Total number of rendered lines
	 */
	private positionHardwareCursor(
		cursorPos: { row: number; col: number } | null,
		totalLines: number,
		output?: BoundedTerminalWriter,
	): void {
		if (!cursorPos || totalLines <= 0) {
			if (output) output.append("\x1b[?25l");
			else this.terminal.hideCursor();
			return;
		}

		// Clamp cursor position to valid range
		const targetRow = Math.max(0, Math.min(cursorPos.row, totalLines - 1));
		const targetCol = Math.max(0, cursorPos.col);

		// Move cursor from current position to target
		const rowDelta = targetRow - this.hardwareCursorRow;
		let buffer = "";
		if (rowDelta > 0) {
			buffer += `\x1b[${rowDelta}B`; // Move down
		} else if (rowDelta < 0) {
			buffer += `\x1b[${-rowDelta}A`; // Move up
		}
		// Move to absolute column (1-indexed)
		buffer += `\x1b[${targetCol + 1}G`;

		if (buffer) {
			if (output) output.append(buffer);
			else this.terminal.write(buffer);
		}

		this.hardwareCursorRow = targetRow;
		if (output) {
			output.append(this.getShowHardwareCursor() ? "\x1b[?25h" : "\x1b[?25l");
		} else if (this.getShowHardwareCursor()) {
			this.terminal.showCursor();
		} else {
			this.terminal.hideCursor();
		}
	}
}
