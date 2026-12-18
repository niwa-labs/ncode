import assert from "node:assert";
import { describe, it } from "vitest";
import { Box } from "../../src/tui/engine/components/box.js";
import { Image } from "../../src/tui/engine/components/image.js";
import { MouseRegion } from "../../src/tui/engine/components/mouse-region.js";
import {
	ScrollView,
	type ScrollViewContentSnapshot,
	type ScrollViewSnapshotProvider,
} from "../../src/tui/engine/components/scroll-view.js";
import { Spacer } from "../../src/tui/engine/components/spacer.js";
import { Text } from "../../src/tui/engine/components/text.js";
import { renderLayoutFrame } from "../../src/tui/engine/layout.js";
import { type Component, Container, type TuiMouseEvent } from "../../src/tui/engine/tui.js";
import { stripTerminalSequences } from "../../src/tui/engine/utils.js";

function visibleLines(lines: readonly string[]): string[] {
	return lines.map((line) => stripTerminalSequences(line).trimEnd());
}

const WORDS = "one two three four five six seven eight nine ten";

/** First visible line of a 4-row frame of `scrollView` at `width`. */
function topLine(scrollView: ScrollView, width: number): string | undefined {
	return visibleLines(renderLayoutFrame(scrollView, width, 4, () => {}).lines)[0];
}

/** First row of `components[index]` when the components are stacked at `width`. */
function rowOf(components: readonly Component[], width: number, index: number): number {
	return components.slice(0, index).reduce((rows, component) => rows + component.render(width).length, 0);
}

function wrapWords(text: string, width: number): string[] {
	const lines: string[] = [];
	let line = "";
	for (const word of text.split(" ")) {
		if (!line) line = word;
		else if (line.length + 1 + word.length <= width) line = `${line} ${word}`;
		else {
			lines.push(line);
			line = word;
		}
	}
	if (line) lines.push(line);
	return lines;
}

function plainSnapshot(width: number, lines: readonly string[]): ScrollViewContentSnapshot {
	const nonSpaceCount = (text: string): number => text.replaceAll(" ", "").length;
	return {
		width,
		height: lines.length,
		anchorAt(row: number, col = 0) {
			if (!Number.isInteger(row) || row < 0 || row >= lines.length) return undefined;
			let offset = 0;
			for (let index = 0; index < row; index++) offset += nonSpaceCount(lines[index]!);
			const line = lines[row]!;
			offset += nonSpaceCount(line.slice(0, Math.max(0, Math.min(Math.floor(col), line.length))));
			return { offset };
		},
		positionOf(anchor: unknown) {
			if (!anchor || typeof anchor !== "object" || !("offset" in anchor)) return undefined;
			const offset = (anchor as { offset: number }).offset;
			if (!Number.isInteger(offset) || offset < 0) return undefined;
			let remaining = offset;
			for (let row = 0; row < lines.length; row++) {
				const cols = Array.from(lines[row]!)
					.map((character, col) => ({ character, col }))
					.filter(({ character }) => character !== " ")
					.map(({ col }) => col);
				if (remaining < cols.length) return { row, col: cols[remaining]! };
				remaining -= cols.length;
			}
			const lastRow = lines.length - 1;
			if (lastRow < 0) return undefined;
			return { row: lastRow, col: lines[lastRow]!.length };
		},
	};
}

class WrappedPlainDocument implements ScrollViewSnapshotProvider {
	renders = 0;
	private snapshot: ScrollViewContentSnapshot | undefined;

	constructor(private readonly text: string) {}

	render(width: number): readonly string[] {
		this.renders += 1;
		const lines = wrapWords(this.text, Math.max(1, width));
		this.snapshot = plainSnapshot(width, lines);
		return lines;
	}

	getScrollSnapshot(): ScrollViewContentSnapshot | undefined {
		return this.snapshot;
	}

	invalidate(): void {}
}

function mouseEvent(overrides: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
	return {
		type: "press",
		button: "left",
		x: 0,
		y: 0,
		screenX: 0,
		screenY: 0,
		width: 20,
		height: 5,
		shift: false,
		alt: false,
		ctrl: false,
		...overrides,
	};
}

// Deferred W5 container cases from Pi 5262a58d container.test.ts (W3->W6 move).
describe("container output reuse (deferred W5 cases)", () => {
	it("renders a spacer's row count like before and keeps its array", () => {
		const rows = (lines: number) => new Spacer(lines).render(10).length;
		assert.deepStrictEqual([rows(0), rows(-1), rows(Number.NaN), rows(1.5), rows(2)], [0, 0, 0, 2, 2]);
		const spacer = new Spacer(2);
		assert.strictEqual(spacer.render(10), spacer.render(20));
		spacer.setLines(3);
		assert.strictEqual(spacer.render(10).length, 3);
	});

	it("does not call the background function while box output is reused", () => {
		let calls = 0;
		const box = new Box(1, 0, (text) => {
			calls++;
			return `[${text}]`;
		});
		box.addChild(new Text("boxed", 0, 0));
		const first = box.render(20);
		const callsAfterFirst = calls;
		assert.strictEqual(box.render(20), first);
		assert.strictEqual(calls, callsAfterFirst);
	});

	it("renders a box again for a new background function or after invalidate", () => {
		let color = "red";
		const bg = (text: string) => `<${color}>${text}`;
		const box = new Box(0, 0, bg);
		box.addChild(new Text("x", 0, 0));
		assert.ok(box.render(10)[0]!.startsWith("<red>"));

		// Without a call, a change in what the function reads keeps the output: a theme change invalidates.
		color = "blue";
		assert.ok(box.render(10)[0]!.startsWith("<red>"));
		box.invalidate();
		assert.ok(box.render(10)[0]!.startsWith("<blue>"));

		// Setting the same function again paints again, like Text.setCustomBgFn().
		color = "yellow";
		box.setBgFn(bg);
		assert.ok(box.render(10)[0]!.startsWith("<yellow>"));

		box.setBgFn((text) => `<green>${text}`);
		assert.ok(box.render(10)[0]!.startsWith("<green>"));
	});

	it("repaints a box after setPaddingX and invalidates children on invalidate", () => {
		const child = new Text("x", 0, 0);
		const box = new Box(1, 0);
		box.addChild(child);
		const first = box.render(10);
		assert.strictEqual(first[0], " x        ");

		box.setPaddingX(2);
		const padded = box.render(10);
		assert.notStrictEqual(padded, first);
		assert.strictEqual(padded[0], "  x       ");

		let invalidations = 0;
		const target = {
			render: () => ["c"],
			invalidate: () => {
				invalidations++;
			},
		};
		const invalidated = new Box(0, 0);
		invalidated.addChild(target);
		invalidated.render(5);
		invalidated.invalidate();
		assert.strictEqual(invalidations, 1);
	});
});

describe("Box child-lines mouse dispatch", () => {
	it("dispatches mouse events to child lines with padding offsets", () => {
		const hits: string[] = [];
		const target = (name: string, lines: number) => ({
			render: () => Array.from({ length: lines }, () => name),
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => {
				hits.push(`${name}:${event.x},${event.y},${event.width}x${event.height}`);
				return { handled: true };
			},
		});
		const inner = new Container();
		inner.addChild(target("a", 2));
		inner.addChild(target("b", 1));
		const box = new Box(2, 1);
		box.addChild(inner);
		box.render(20);

		assert.ok(box.handleMouse(mouseEvent({ x: 3, y: 1 })));
		assert.ok(box.handleMouse(mouseEvent({ x: 3, y: 3 })));
		assert.strictEqual(box.handleMouse(mouseEvent({ x: 3, y: 0 })), undefined);
		assert.strictEqual(box.handleMouse(mouseEvent({ x: 1, y: 1 })), undefined);
		assert.strictEqual(box.handleMouse(mouseEvent({ x: 18, y: 1 })), undefined);
		assert.strictEqual(box.handleMouse(mouseEvent({ x: 3, y: 4 })), undefined);
		assert.deepStrictEqual(hits, ["a:1,0,16x2", "b:1,0,16x1"]);
	});

	it("renders child lines on demand and reuses them at the rendered content width", () => {
		let renders = 0;
		const child = {
			render: () => {
				renders++;
				return ["row"];
			},
			invalidate: () => {},
			handleMouse: () => ({ handled: true }),
		};
		const box = new Box(2, 0);
		box.addChild(child);

		assert.ok(box.handleMouse(mouseEvent({ x: 2, y: 0, width: 20 })));
		assert.strictEqual(renders, 1);
		box.render(20);
		assert.strictEqual(renders, 2);
		assert.ok(box.handleMouse(mouseEvent({ x: 2, y: 0, width: 20 })));
		assert.strictEqual(renders, 2);
		assert.ok(box.handleMouse(mouseEvent({ x: 2, y: 0, width: 24 })));
		assert.strictEqual(renders, 3);
	});
});

describe("Text reuse and invalidation", () => {
	it("keeps its wrapped lines when the same text is set again", () => {
		const text = new Text("hello world", 0, 0);
		const lines = text.render(5);
		text.setText("hello world");
		assert.strictEqual(text.render(5), lines);
	});

	it("keeps its lines by identity while text and width are unchanged", () => {
		const text = new Text("hello", 0, 0);
		const lines = text.render(10);
		assert.strictEqual(text.render(10), lines);
		text.setText("changed");
		const changed = text.render(10);
		assert.notStrictEqual(changed, lines);
		assert.strictEqual(changed[0]!.trimEnd(), "changed");
	});

	it("repaints after setPaddingX and setCustomBgFn", () => {
		const text = new Text("hi", 2, 0);
		assert.strictEqual(text.render(8)[0], "  hi    ");
		text.setPaddingX(1);
		assert.strictEqual(text.render(8)[0], " hi     ");

		text.setCustomBgFn((value) => `<${value}>`);
		assert.ok(text.render(8)[0]!.startsWith("< hi"));

		let color = "red";
		const bg = (value: string) => `<${color}>${value}`;
		const themed = new Text("x", 0, 0, bg);
		const first = themed.render(5);
		assert.ok(first[0]!.startsWith("<red>"));
		color = "blue";
		assert.strictEqual(themed.render(5), first);
		themed.invalidate();
		assert.ok(themed.render(5)[0]!.startsWith("<blue>"));
	});
});

describe("component readonly output reuse", () => {
	it("returns cached arrays by identity across Text, Spacer, Box, Image and MouseRegion", () => {
		const text = new Text("hello", 0, 0);
		const textLines = text.render(10);
		assert.strictEqual(text.render(10), textLines);

		const spacer = new Spacer(2);
		assert.strictEqual(spacer.render(10), spacer.render(20));

		const box = new Box(1, 0);
		box.addChild(text);
		const boxLines = box.render(20);
		assert.strictEqual(box.render(20), boxLines);
		assert.strictEqual(boxLines[0], " hello              ");

		const region = new MouseRegion(text, () => undefined);
		assert.strictEqual(region.render(20), region.render(20));

		const image = new Image(
			"AAAA",
			"image/png",
			{ fallbackColor: (value) => value },
			{},
			{ widthPx: 1, heightPx: 1 },
		);
		const imageLines = image.render(20);
		assert.strictEqual(image.render(20), imageLines);
	});

	it("does not mutate a child's shared array when joining lines", () => {
		const spacer = new Spacer(2);
		const spacerLines = spacer.render(10);
		const container = new Container();
		container.addChild(spacer);
		assert.deepStrictEqual(
			container.render(10).map((line) => line.trimEnd()),
			["", ""],
		);
		assert.strictEqual(spacerLines.length, 2);
	});
});

describe("ScrollView L035 reserved gutter and L043 clamp without re-arm", () => {
	const content = { render: (width: number) => ["x".repeat(width)], invalidate: () => {} };

	it("reserves the configured gutter for an always-visible scrollbar", () => {
		const always = new ScrollView(content, { scrollbar: "always", scrollbarGutter: 3 });
		assert.strictEqual(always.getContentWidth(10), 7);
		assert.strictEqual(always.getContentWidth(2), 1);
		assert.deepStrictEqual(always.render(10), ["xxxxxxx   "]);
		assert.deepStrictEqual(always.render(2), ["x "]);

		const hidden = new ScrollView(content, { scrollbar: "hidden", scrollbarGutter: 3 });
		assert.strictEqual(hidden.getContentWidth(10), 10);
		assert.deepStrictEqual(hidden.render(10), ["xxxxxxxxxx"]);

		const fallback = new ScrollView(content, { scrollbar: "always" });
		assert.strictEqual(fallback.getContentWidth(10), 9);
	});

	it("clamps a detached scroll position without re-arming follow-end", () => {
		const scrollView = new ScrollView(new Text("1\n2\n3\n4\n5\n6\n7\n8", 0, 0), { follow: "end" });
		scrollView.updateLayout(8, 3, () => {});
		assert.strictEqual(scrollView.isFollowingEnd, true);
		assert.strictEqual(scrollView.scrollTop, 5);

		scrollView.scrollTo(0);
		assert.strictEqual(scrollView.isFollowingEnd, false);

		// L043: content shrinking to fit the viewport clamps the detached reader without following it.
		scrollView.updateLayout(2, 3, () => {});
		assert.strictEqual(scrollView.isFollowingEnd, false);
		assert.strictEqual(scrollView.scrollTop, 0);

		// Growing again keeps the detached reader at the top until follow is explicitly re-armed.
		scrollView.updateLayout(8, 3, () => {});
		assert.strictEqual(scrollView.isFollowingEnd, false);
		assert.strictEqual(scrollView.scrollTop, 0);

		scrollView.scrollToEnd();
		assert.strictEqual(scrollView.isFollowingEnd, true);
		assert.strictEqual(scrollView.scrollTop, 5);
	});
});

// #13255/#13299 resize anchoring, deferred from W5 tui-engine-layout.test.ts.
describe("ScrollView resize anchoring (deferred #13255 cases)", () => {
	it("keeps the top message in view when the width changes", () => {
		const messages = Array.from({ length: 10 }, (_, index) => new Text(`message ${index + 1} ${WORDS}`, 0, 0));
		const nested = new Container();
		for (const message of messages.slice(2)) nested.addChild(message);
		const document = new Container();
		document.addChild(messages[0]!);
		document.addChild(messages[1]!);
		document.addChild(nested);
		const scrollView = new ScrollView(document, { follow: "end", primary: true });

		topLine(scrollView, 30);
		scrollView.scrollTo(rowOf(messages, 30, 3));
		assert.strictEqual(topLine(scrollView, 30), "message 4 one two three four");
		assert.strictEqual(topLine(scrollView, 15), "message 4 one");
		assert.strictEqual(topLine(scrollView, 60), "message 4 one two three four five six seven eight nine ten");
		assert.strictEqual(scrollView.isFollowingEnd, false);

		topLine(scrollView, 15);
		scrollView.scrollTo(rowOf(messages, 15, 2) + 2);
		assert.strictEqual(topLine(scrollView, 15), "five six seven");
		assert.strictEqual(topLine(scrollView, 30), "five six seven eight nine ten");
		assert.strictEqual(topLine(scrollView, 15), "five six seven");
	});

	it("finds the top row inside a message by the text above it", () => {
		const long = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike";
		const messages = [
			new Text(`a\nb\nc\n${long}`, 0, 0),
			...Array.from({ length: 6 }, (_, index) => new Text(`message ${index + 2} ${WORDS}`, 0, 0)),
		];
		const document = new Container();
		for (const message of messages) document.addChild(message);
		const scrollView = new ScrollView(document, { follow: "end", primary: true });

		topLine(scrollView, 30);
		scrollView.scrollTo(4);
		assert.strictEqual(topLine(scrollView, 30), "foxtrot golf hotel india");
		// A fraction of the message's rows (row 4 of 6 at width 30, of 9 at width 15) would show row 6: "golf hotel".
		assert.strictEqual(topLine(scrollView, 15), "echo foxtrot");
		// Resizing back returns to the same row, not to the row holding "echo".
		assert.strictEqual(topLine(scrollView, 30), "foxtrot golf hotel india");

		// Scrolling between resizes takes a new anchor, also when it comes back to the same row.
		assert.strictEqual(topLine(scrollView, 15), "echo foxtrot");
		scrollView.scrollBy(1);
		scrollView.scrollBy(-1);
		assert.strictEqual(topLine(scrollView, 30), "alpha bravo charlie delta echo");
		assert.strictEqual(topLine(scrollView, 15), "echo foxtrot");
		scrollView.scrollBy(3);
		assert.strictEqual(topLine(scrollView, 15), "kilo lima mike");
		assert.strictEqual(topLine(scrollView, 30), "juliet kilo lima mike");
	});

	it("does not count box-drawing decorations as text", () => {
		const body = new Text(WORDS, 0, 0);
		const ruled: Component = { render: (width) => ["─".repeat(width), ...body.render(width)], invalidate: () => {} };
		const document = new Container();
		document.addChild(ruled);
		for (let index = 0; index < 6; index++) document.addChild(new Text(`message ${index + 2} ${WORDS}`, 0, 0));
		const scrollView = new ScrollView(document, { follow: "end", primary: true });

		topLine(scrollView, 15);
		scrollView.scrollTo(2);
		assert.strictEqual(topLine(scrollView, 15), "four five six");
		assert.strictEqual(topLine(scrollView, 30), "one two three four five six");
	});

	it("keeps the place among blank rows", () => {
		const messages: Component[] = Array.from(
			{ length: 8 },
			(_, index) => new Text(`message ${index + 1} ${WORDS}`, 0, 0),
		);
		messages.splice(3, 0, new Spacer(3));
		const document = new Container();
		for (const message of messages) document.addChild(message);
		const scrollView = new ScrollView(document, { follow: "end", primary: true });

		topLine(scrollView, 30);
		scrollView.scrollTo(rowOf(messages, 30, 3) + 1);
		topLine(scrollView, 30);
		topLine(scrollView, 15);
		assert.strictEqual(scrollView.scrollTop, rowOf(messages, 15, 3) + 1);
	});

	it("does not follow the end after a resize reaches it", () => {
		const messages = Array.from({ length: 4 }, (_, index) => new Text(`message ${index + 1} ${WORDS}`, 0, 0));
		const document = new Container();
		for (const message of messages) document.addChild(message);
		const scrollView = new ScrollView(document, { follow: "end", primary: true });

		topLine(scrollView, 15);
		scrollView.scrollTo(rowOf(messages, 15, 2));
		assert.strictEqual(topLine(scrollView, 15), "message 3 one");
		topLine(scrollView, 60);
		assert.strictEqual(scrollView.isFollowingEnd, false);
		assert.strictEqual(topLine(scrollView, 15), "message 3 one");

		// New content at the end does not scroll a view that reached the end by resizing.
		topLine(scrollView, 60);
		document.addChild(new Text("message 5", 0, 0));
		assert.strictEqual(topLine(scrollView, 60), "message 1 one two three four five six seven eight nine ten");
		assert.strictEqual(scrollView.isFollowingEnd, false);
	});

	it("anchors a repeated component instance at its own place", () => {
		const separator = new Text("---", 0, 0);
		const document = new Container();
		for (let index = 0; index < 8; index++) {
			document.addChild(separator);
			document.addChild(new Text(`message ${index + 1} ${WORDS}`, 0, 0));
		}
		const scrollView = new ScrollView(document, { follow: "end", primary: true });

		topLine(scrollView, 30);
		scrollView.scrollTo(rowOf(document.children, 30, 6));
		const at = (width: number): string[] =>
			visibleLines(renderLayoutFrame(scrollView, width, 4, () => {}).lines).slice(0, 2);
		assert.deepStrictEqual(at(30), ["---", "message 4 one two three four"]);
		assert.deepStrictEqual(at(15), ["---", "message 4 one"]);
	});

	it("anchors through wrappers of render() and updateLayout()", () => {
		const messages = Array.from({ length: 10 }, (_, index) => new Text(`message ${index + 1} ${WORDS}`, 0, 0));
		const document = new Container();
		for (const message of messages) document.addChild(message);
		const render = document.render;
		document.render = (width) => render.call(document, width).map((line) => `\x1b[1m${line}\x1b[22m`);
		const scrollView = new ScrollView(document, { follow: "end", primary: true });
		const updateLayout = scrollView.updateLayout;
		scrollView.updateLayout = (contentHeight: number, viewportHeight: number, requestRender: () => void) =>
			updateLayout.call(scrollView, contentHeight, viewportHeight, requestRender);

		topLine(scrollView, 30);
		scrollView.scrollTo(rowOf(messages, 30, 3));
		assert.strictEqual(topLine(scrollView, 30), "message 4 one two three four");
		assert.strictEqual(topLine(scrollView, 15), "message 4 one");
	});

	// #248 F1: childLinesSnapshot() used to return a fresh adapter per layout pass, so an
	// unchanged pass between two width changes looked like changed content and dropped the anchor.
	it("keeps the resize anchor across an unchanged pass between width changes (Container)", () => {
		const long = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike";
		const messages = [
			new Text(`a\nb\nc\n${long}`, 0, 0),
			...Array.from({ length: 6 }, (_, index) => new Text(`message ${index + 2} ${WORDS}`, 0, 0)),
		];
		const document = new Container();
		for (const message of messages) document.addChild(message);
		const scrollView = new ScrollView(document, { follow: "end", primary: true });

		topLine(scrollView, 30);
		scrollView.scrollTo(4);
		assert.strictEqual(topLine(scrollView, 30), "foxtrot golf hotel india");
		assert.strictEqual(topLine(scrollView, 15), "echo foxtrot");
		// Same-width pass between the two width changes.
		assert.strictEqual(topLine(scrollView, 15), "echo foxtrot");
		// Back at the wide width the reader returns to the same row, not one holding a re-anchored row.
		assert.strictEqual(topLine(scrollView, 30), "foxtrot golf hotel india");
		assert.strictEqual(topLine(scrollView, 15), "echo foxtrot");
	});

	it("keeps the top row across Unicode reflow (CJK and emoji)", () => {
		const paragraph = "alpha 中文测试 emoji 🚀🌟 delta epsilon 日本語テキスト";
		const text = ["alpha", "second", "third", "fourth"]
			.map((lead) => paragraph.replace("alpha", lead))
			.join("\n");
		const document = new Container();
		document.addChild(new Text(text, 0, 0));
		const scrollView = new ScrollView(document, { primary: true });

		topLine(scrollView, 30);
		scrollView.scrollTo(3);
		assert.strictEqual(topLine(scrollView, 30), "delta epsilon 日本語テキスト");
		// The anchor's text sits on the second row of its paragraph at width 30 and its third at width 15.
		assert.strictEqual(topLine(scrollView, 15), "delta epsilon");
		assert.strictEqual(topLine(scrollView, 15), "delta epsilon");
		assert.strictEqual(topLine(scrollView, 30), "delta epsilon 日本語テキスト");
		assert.strictEqual(topLine(scrollView, 15), "delta epsilon");
	});
});

// L061: plain children can supply a per-frame snapshot protocol for the same resize anchoring.
describe("ScrollView plain-child snapshot fallback (L061)", () => {
	it("keeps the top row across a width change, returns to it, and exposes a one-pass row/column remap", () => {
		const document = new WrappedPlainDocument(
			"one two three four five six seven eight nine ten",
		);
		const scrollView = new ScrollView(document, { primary: true });
		const requests: number[] = [];

		const render = (width: number, cache?: ReturnType<typeof renderLayoutFrame>["renderCache"]) =>
			renderLayoutFrame(scrollView, width, 1, () => requests.push(width), cache);

		const wideFrame = render(17);
		assert.strictEqual(scrollView.getResizeRemap(), undefined);
		scrollView.scrollTo(3);
		const viewOnly = render(17, wideFrame.renderCache);
		assert.strictEqual(document.renders, 1);
		assert.strictEqual(visibleLines(viewOnly.lines)[0], "ten");
		assert.strictEqual(scrollView.didLayoutWidthChange, false);
		assert.strictEqual(scrollView.getResizeRemap(), undefined);

		const narrowFrame = render(12);
		assert.strictEqual(scrollView.didLayoutWidthChange, true);
		const remap = scrollView.getResizeRemap();
		assert.ok(remap);
		requests.length = 0;
		assert.deepStrictEqual(remap.remap(3, 0), { row: 4, col: 5 });
		assert.deepStrictEqual(requests, []);
		assert.strictEqual(visibleLines(narrowFrame.lines)[0], "nine ten");
		assert.strictEqual(scrollView.isFollowingEnd, false);

		const sameWidth = render(12, narrowFrame.renderCache);
		assert.strictEqual(scrollView.didLayoutWidthChange, false);
		assert.strictEqual(scrollView.getResizeRemap(), undefined);
		assert.strictEqual(visibleLines(sameWidth.lines)[0], "nine ten");

		const wideAgain = render(17);
		assert.strictEqual(visibleLines(wideAgain.lines)[0], "ten");
		assert.strictEqual(scrollView.isFollowingEnd, false);
	});
});
