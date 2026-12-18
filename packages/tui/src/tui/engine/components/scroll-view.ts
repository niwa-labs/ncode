import { LAYOUT_NODE, type ScrollLayoutNode } from "../layout-node.js";
import { type ChildLines, type ChildLinesAnchor, type Component, Container, getRenderedChildLines } from "../tui.js";

export type ScrollViewScrollbar = "hidden" | "auto" | "always";

/** A row and column in a rendered scroll content frame. */
export interface ScrollViewPosition {
	readonly row: number;
	readonly col: number;
}

/**
 * Per-frame content snapshot used to preserve a detached reader's place across rewrapping.
 * Plain children may expose one through {@link ScrollViewSnapshotProvider.getScrollSnapshot}.
 * `anchorAt` captures a stable anchor for a rendered position and `positionOf` resolves it in
 * this snapshot's own frame; the anchor value is opaque to ScrollView.
 */
export interface ScrollViewContentSnapshot {
	readonly width: number;
	readonly height: number;
	anchorAt(row: number, col?: number): unknown;
	positionOf(anchor: unknown): ScrollViewPosition | undefined;
}

/** Optional plain-child protocol for per-frame scroll content snapshots. */
export interface ScrollViewSnapshotProvider extends Component {
	getScrollSnapshot?(): ScrollViewContentSnapshot | undefined;
}

/** Remap from the frame before the latest width change to the frame laid out after it. */
export interface ScrollViewResizeRemap {
	remap(row: number, col?: number): ScrollViewPosition | undefined;
}

export interface ScrollViewOptions {
	axis?: "vertical";
	follow?: "none" | "end";
	primary?: boolean;
	overscroll?: "chain" | "contain";
	scrollbar?: ScrollViewScrollbar;
	/** L035: columns reserved for an always-visible scrollbar, including its hit gutter. */
	scrollbarGutter?: number;
	scrollbarTrackStyle?: (text: string) => string;
	scrollbarThumbStyle?: (text: string) => string;
	scrollbarHideDelayMs?: number;
}

export interface ScrollViewScrollToOptions {
	/** Keep follow-end disabled even when the target is the current content end. */
	disableFollow?: boolean;
}

export class ScrollView extends Container {
	private readonly child: Component;
	readonly followEnd: boolean;
	readonly primary: boolean;
	readonly overscroll: "chain" | "contain";
	readonly scrollbarTrackStyle: (text: string) => string;
	readonly scrollbarThumbStyle: (text: string) => string;
	/** L035: reserved always-visible scrollbar columns; at least one content column stays on narrow terminals. */
	private readonly scrollbarGutter: number;
	private currentScrollbar: ScrollViewScrollbar;
	private readonly scrollbarHideDelayMs: number;
	private currentScrollTop = 0;
	private contentHeight = 0;
	private currentViewportHeight = 0;
	/**
	 * The child's snapshot at the last layout, to map the top row onto rewrapped content: the child replaces its own
	 * when it renders at a new width, before this view's layout. Containers use their rendered child lines; plain
	 * children may provide the optional snapshot protocol (L061). Kept only while it can be used: the snapshot matches
	 * the laid-out rows, and the view is not following the end (which needs no anchor), so a following view holds no
	 * reference to old output.
	 */
	private contentSnapshot: ScrollViewContentSnapshot | undefined;
	/** Width of the last laid-out snapshot only; kept after following the end drops old output. */
	private lastContentWidth: number | undefined;
	/** Content width the layout asked for just before updateLayout; detects reflows without a snapshot. */
	private pendingLayoutWidth: number | undefined;
	/** Whether the latest layout pass changed content width; used to drop stale selection when no remap is held. */
	private layoutWidthChanged = false;
	/** One-pass remap from the pre-rewrap frame; cleared on the next layout pass. */
	private resizeRemap: ScrollViewResizeRemap | undefined;
	/**
	 * The anchor the last width change scrolled to. Used again on the next width change until a scroll or a content
	 * change, so resizing back and forth returns to the same row: anchoring afresh at each width would move to the
	 * start of the row holding the anchor, one row further up each time.
	 */
	private resizeAnchor: unknown;
	private followingEnd: boolean;
	private followSuppressedAtEnd = false;
	private requestRenderCallback: (() => void) | undefined;
	private transientScrollbarVisible = false;
	private scrollbarActive = false;
	private scrollbarHideTimer: NodeJS.Timeout | undefined;

	constructor(component: Component, options: ScrollViewOptions = {}) {
		super();
		if (options.axis !== undefined && options.axis !== "vertical") {
			throw new Error(`Unsupported ScrollView axis: ${options.axis}`);
		}
		this.child = component;
		this.children.push(component);
		this.followEnd = (options.follow ?? "none") === "end";
		this.followingEnd = this.followEnd;
		this.primary = options.primary ?? false;
		this.overscroll = options.overscroll ?? "chain";
		this.currentScrollbar = options.scrollbar ?? "hidden";
		this.scrollbarGutter = Number.isFinite(options.scrollbarGutter)
			? Math.max(1, Math.floor(options.scrollbarGutter ?? 1))
			: 1;
		this.scrollbarTrackStyle = options.scrollbarTrackStyle ?? ((text) => `\x1b[90m${text}\x1b[39m`);
		this.scrollbarThumbStyle = options.scrollbarThumbStyle ?? ((text) => `\x1b[37m${text}\x1b[39m`);
		this.scrollbarHideDelayMs = Math.max(0, Math.floor(options.scrollbarHideDelayMs ?? 1000));
	}

	get scrollTop(): number {
		return this.currentScrollTop;
	}

	get isFollowingEnd(): boolean {
		return this.followingEnd;
	}

	get viewportHeight(): number {
		return this.currentViewportHeight;
	}

	get scrollbar(): ScrollViewScrollbar {
		return this.currentScrollbar;
	}

	get isScrollbarVisible(): boolean {
		if (this.scrollbar === "always") return this.currentViewportHeight > 0;
		return (
			this.scrollbar === "auto" && this.contentHeight > this.currentViewportHeight && this.transientScrollbarVisible
		);
	}

	get isScrollbarActive(): boolean {
		return this.scrollbarActive;
	}

	/** Whether the latest updateLayout observed a content-width change. */
	get didLayoutWidthChange(): boolean {
		return this.layoutWidthChanged;
	}

	/**
	 * Remap positions from the frame before the latest width change into the current frame (L061).
	 * Undefined without a width change, or when old output was dropped while following the end.
	 */
	getResizeRemap(): ScrollViewResizeRemap | undefined {
		return this.resizeRemap;
	}

	setScrollbar(scrollbar: ScrollViewScrollbar): void {
		if (scrollbar === this.currentScrollbar) return;
		this.currentScrollbar = scrollbar;
		if (scrollbar !== "auto") this.hideTransientScrollbar();
		else if (this.scrollbarActive) this.markScrollbarActivity();
		this.requestRenderCallback?.();
	}

	getContentWidth(width: number): number {
		// L035: an always-visible bar reserves its full gutter, keeping at least one content column.
		const contentWidth = this.scrollbar === "always" && width > 1 ? Math.max(1, width - this.scrollbarGutter) : width;
		this.pendingLayoutWidth = contentWidth;
		return contentWidth;
	}

	private markScrollbarActivity(): void {
		if (this.scrollbar !== "auto" || this.contentHeight <= this.currentViewportHeight) return;
		this.transientScrollbarVisible = true;
		if (this.scrollbarHideTimer) {
			clearTimeout(this.scrollbarHideTimer);
			this.scrollbarHideTimer = undefined;
		}
		if (this.scrollbarActive) return;
		this.scrollbarHideTimer = setTimeout(() => {
			this.scrollbarHideTimer = undefined;
			this.transientScrollbarVisible = false;
			this.requestRenderCallback?.();
		}, this.scrollbarHideDelayMs);
		this.scrollbarHideTimer.unref();
	}

	private hideTransientScrollbar(): void {
		this.transientScrollbarVisible = false;
		if (!this.scrollbarHideTimer) return;
		clearTimeout(this.scrollbarHideTimer);
		this.scrollbarHideTimer = undefined;
	}

	setScrollbarActive(active: boolean): void {
		if (active === this.scrollbarActive) return;
		this.scrollbarActive = active;
		this.markScrollbarActivity();
		this.requestRenderCallback?.();
	}

	scrollTo(scrollTop: number, options: ScrollViewScrollToOptions = {}): void {
		const requested = Number.isFinite(scrollTop) ? Math.trunc(scrollTop) : this.currentScrollTop;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const next = Math.max(0, Math.min(maxScrollTop, requested));
		const nextFollowSuppressedAtEnd = options.disableFollow === true && next === maxScrollTop;
		const nextFollowingEnd = !nextFollowSuppressedAtEnd && this.followEnd && next === maxScrollTop;
		if (
			next === this.currentScrollTop &&
			nextFollowingEnd === this.followingEnd &&
			nextFollowSuppressedAtEnd === this.followSuppressedAtEnd
		) {
			return;
		}
		const moved = next !== this.currentScrollTop;
		if (moved) this.resizeAnchor = undefined;
		this.currentScrollTop = next;
		this.followingEnd = nextFollowingEnd;
		this.followSuppressedAtEnd = nextFollowSuppressedAtEnd;
		if (moved) this.markScrollbarActivity();
		this.requestRenderCallback?.();
	}

	scrollBy(lines: number): number {
		const requested = Number.isFinite(lines) ? Math.trunc(lines) : 0;
		if (requested === 0) return 0;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const start = this.followingEnd ? maxScrollTop : this.currentScrollTop;
		const next = Math.max(0, Math.min(maxScrollTop, start + requested));
		const moved = next - start;
		const wasFollowingEnd = this.followingEnd;
		if (moved !== 0) this.resizeAnchor = undefined;
		this.currentScrollTop = next;
		this.followingEnd = this.followEnd && next === maxScrollTop;
		this.followSuppressedAtEnd = false;
		if (moved !== 0) this.markScrollbarActivity();
		if (moved !== 0 || this.followingEnd !== wasFollowingEnd) this.requestRenderCallback?.();
		return requested - moved;
	}

	scrollToStart(): void {
		const changed =
			this.currentScrollTop !== 0 ||
			this.followingEnd !== (this.followEnd && this.contentHeight <= this.currentViewportHeight);
		this.currentScrollTop = 0;
		this.followingEnd = this.followEnd && this.contentHeight <= this.currentViewportHeight;
		this.followSuppressedAtEnd = false;
		if (changed) {
			this.resizeAnchor = undefined;
			this.markScrollbarActivity();
			this.requestRenderCallback?.();
		}
	}

	scrollToEnd(): void {
		const next = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const changed = this.currentScrollTop !== next || this.followingEnd !== this.followEnd;
		this.currentScrollTop = next;
		this.followingEnd = this.followEnd;
		this.followSuppressedAtEnd = false;
		if (changed) {
			this.resizeAnchor = undefined;
			this.markScrollbarActivity();
			this.requestRenderCallback?.();
		}
	}

	// L043: clamping a detached scroll position must not re-arm follow-end. Upstream
	// additionally re-arms follow when clamped content fits the end again; that would
	// move a detached reader, so the local difference stays.
	updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void {
		this.contentHeight = Math.max(0, Math.floor(contentHeight));
		this.currentViewportHeight = Math.max(0, Math.floor(viewportHeight));
		this.requestRenderCallback = requestRender;
		const previousContent = this.contentSnapshot;
		const previousWidth = this.lastContentWidth;
		// Read from the child rather than passed in, so wrappers of updateLayout() cannot drop it. The child lines describe
		// the rows just laid out only when they have the same height: a wrapper around the child's render() that adds or
		// removes rows makes them unusable, one that only restyles rows keeps them. Plain children can provide the same
		// information through getScrollSnapshot() (L061).
		const content = resolveContentSnapshot(this.child, this.contentHeight);
		const measuredWidth = this.pendingLayoutWidth;
		this.pendingLayoutWidth = undefined;
		const currentWidth = content?.width ?? measuredWidth;
		const widthChanged =
			currentWidth !== undefined && previousWidth !== undefined && currentWidth !== previousWidth;
		this.layoutWidthChanged = widthChanged;
		this.lastContentWidth = currentWidth;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		let anchor: unknown;
		if (this.followingEnd) {
			this.currentScrollTop = maxScrollTop;
		} else {
			let scrollTop = this.currentScrollTop;
			// A new width rewraps the content, so the old row index points at other content (#13255): keep the text
			// that was at the top in view instead.
			if (content && previousContent && widthChanged) {
				const candidate = this.resizeAnchor ?? previousContent.anchorAt(scrollTop, 0);
				const position = candidate === undefined ? undefined : content.positionOf(candidate);
				if (position === undefined) anchor = undefined;
				else {
					anchor = candidate;
					scrollTop = position.row;
				}
			}
			this.currentScrollTop = Math.max(0, Math.min(scrollTop, maxScrollTop));
			// A resize that brings the end into view does not start following it: the reader is still at the anchor,
			// and narrowing back returns there.
			if (anchor !== undefined && this.currentScrollTop === maxScrollTop) this.followSuppressedAtEnd = true;
		}
		if (this.currentScrollTop < maxScrollTop) this.followSuppressedAtEnd = false;
		// L043: upstream re-arms followingEnd here when followEnd and the clamped position reaches the end; a detached
		// reader stays detached instead.
		// Old output is dropped once it cannot be used: when following the end, and when the content changed without a
		// width change (the kept anchor's place may have moved).
		if (this.followingEnd) {
			this.contentSnapshot = undefined;
			this.resizeAnchor = undefined;
			this.resizeRemap = undefined;
		} else {
			this.resizeRemap =
				widthChanged && content && previousContent
					? {
							remap: (row: number, col = 0) => {
								const previousAnchor = previousContent.anchorAt(row, col);
								return previousAnchor === undefined ? undefined : content.positionOf(previousAnchor);
							},
						}
					: undefined;
			this.contentSnapshot = content;
			if (anchor !== undefined) this.resizeAnchor = anchor;
			else if (content !== previousContent) this.resizeAnchor = undefined;
		}
		if (this.contentHeight <= this.currentViewportHeight) this.hideTransientScrollbar();
	}

	override addChild(_component: Component): void {
		throw new Error("ScrollView has exactly one child");
	}

	override removeChild(_component: Component): void {
		throw new Error("ScrollView child cannot be removed");
	}

	override clear(): void {
		throw new Error("ScrollView child cannot be cleared");
	}

	override render(width: number): readonly string[] {
		const contentWidth = this.getContentWidth(width);
		const lines = this.child.render(contentWidth);
		// L035: pad every reserved gutter column, not just one.
		return contentWidth === width ? lines : lines.map((line) => `${line}${" ".repeat(width - contentWidth)}`);
	}

	[LAYOUT_NODE](): ScrollLayoutNode {
		return { type: "scroll", component: this.child, state: this };
	}
}

/** Resolve the child's current rendered snapshot, preferring container child lines and the plain-child fallback. */
function resolveContentSnapshot(child: Component, contentHeight: number): ScrollViewContentSnapshot | undefined {
	const rendered = getRenderedChildLines(child);
	if (rendered?.height === contentHeight) return childLinesSnapshot(rendered);
	const provider = child as Partial<ScrollViewSnapshotProvider>;
	if (typeof provider.getScrollSnapshot !== "function") return undefined;
	const snapshot = provider.getScrollSnapshot();
	if (
		!snapshot ||
		!Number.isFinite(snapshot.width) ||
		snapshot.width <= 0 ||
		snapshot.height !== contentHeight ||
		typeof snapshot.anchorAt !== "function" ||
		typeof snapshot.positionOf !== "function"
	) {
		return undefined;
	}
	return snapshot;
}

/**
 * Adapters indexed by the rendered {@link ChildLines} they wrap. A container keeps returning the same
 * ChildLines until its output changes, so caching the adapter keeps snapshot identity stable across
 * unchanged layout passes: updateLayout() compares `content !== previousContent` to decide whether
 * the resize anchor still applies, and a fresh adapter per pass would drop it without a width change.
 * Weak keys keep dropped output collectable without an explicit release.
 */
const childLinesSnapshots = new WeakMap<ChildLines, ScrollViewContentSnapshot>();

/** Adapt the existing ChildLines anchor contract to the snapshot protocol; ChildLines has no column mapping. */
function childLinesSnapshot(childLines: ChildLines): ScrollViewContentSnapshot {
	const cached = childLinesSnapshots.get(childLines);
	if (cached) return cached;
	const snapshot: ScrollViewContentSnapshot = {
		width: childLines.width,
		height: childLines.height,
		anchorAt(row: number, col = 0) {
			const anchor = childLines.anchorAt(row);
			return anchor === undefined ? undefined : { anchor, col };
		},
		positionOf(anchor: unknown) {
			if (!anchor || typeof anchor !== "object" || !("anchor" in anchor)) return undefined;
			const wrapped = anchor as { anchor: ChildLinesAnchor; col: number };
			const row = childLines.rowOf(wrapped.anchor);
			if (row === undefined) return undefined;
			return { row, col: Number.isFinite(wrapped.col) ? Math.max(0, Math.floor(wrapped.col)) : 0 };
		},
	};
	childLinesSnapshots.set(childLines, snapshot);
	return snapshot;
}
