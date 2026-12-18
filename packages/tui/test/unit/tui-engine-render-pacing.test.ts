import assert from "node:assert";
import { describe, it } from "vitest";
import type { Terminal } from "../../src/tui/engine/terminal.js";
import { type Component, CURSOR_MARKER, type TUI } from "../../src/tui/engine/tui.js";
import { TuiMainScreen } from "../../src/tui/engine/tui-main-screen.js";
import { VirtualTerminal } from "../pi-084-upstream/virtual-terminal.js";

// Ported from Pi 5262a58d packages/tui/test/tui-render.test.ts for the W5 tui.ts
// port: frame pacing (5 cases) and the two cursor-marker leak regressions.
// Main-screen-only cases (row reuse, debug log, crash dump, kitty cleanup, shrink)
// remain with W7/W10.

class TestComponent implements Component {
	lines: string[] = [];
	render(_width: number): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

class InputComponent extends TestComponent {
	renderCount = 0;

	override render(width: number): string[] {
		this.renderCount += 1;
		return super.render(width);
	}

	handleInput(data: string): void {
		this.lines = [data];
	}
}

class BoundedWriteTerminal implements Terminal {
	readonly writes: string[] = [];
	columns = 80;
	rows = 24;
	readonly kittyProtocolActive = false;

	start(_onInput: (data: string) => void, _onResize: () => void): void {}
	stop(): void {}
	async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(_lines: number): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(_title: string): void {}
	setProgress(_active: boolean): void {}
	setProgramStatus(): void {}
}

describe("TUI render scheduling", () => {
	it("renders keyboard input without waiting for a throttled frame", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputComponent();
		component.lines = ["initial"];
		tui.addChild(component);
		tui.setFocus(component);
		tui.start();
		tui.renderNow();
		const renderCountBeforeInput = component.renderCount;

		// Queue a normal throttled render first. Keyboard input should preempt it.
		component.lines = ["pending"];
		tui.requestRender();
		terminal.sendInput("first");
		terminal.sendInput("second");
		terminal.sendInput("typed");
		await new Promise<void>((resolve) => process.nextTick(resolve));

		assert.strictEqual(component.renderCount, renderCountBeforeInput + 1);
		assert.deepStrictEqual(component.lines, ["typed"]);
		tui.stop();
	});

	it("spaces out content frames by twice their median cost", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		component.lines = ["next"];
		tui.requestRender();
		const frameAt = await waitForRenderOf(component);

		// Five 40 ms frames make the interval 80 ms, measured from the start of the last frame.
		assert.ok(frameAt - lastFrameStart >= 75, `content frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("does not space out frames after a single slow frame", async () => {
		// The median of the last five costs is 2 ms; their average would make the interval about 70 ms.
		const { tui, component, lastFrameStart } = startSlowTui([160, 2, 2, 2, 2]);

		component.lines = ["next"];
		tui.requestRender();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 50, `content frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("renders a view change at the minimum interval after expensive frames", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		tui.requestViewChange();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 75, `view frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("lets a view change preempt a content frame waiting for its longer interval", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		component.lines = ["next"];
		tui.requestRender();
		await new Promise<void>((resolve) => process.nextTick(resolve));
		tui.requestViewChange();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 75, `frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});
});

/** A component whose render takes `costMs` of wall time and records when each render started. */
class SlowComponent extends TestComponent {
	costMs = 40;
	renderStarts: number[] = [];

	override render(width: number): string[] {
		this.renderStarts.push(performance.now());
		const end = performance.now() + this.costMs;
		while (performance.now() < end) {}
		return super.render(width);
	}
}

class ViewChangeTui extends TuiMainScreen {
	requestViewChange(): void {
		this.requestViewRender();
	}
}

/** Start a TUI whose last frames took `costs` ms each, by default five frames of 40 ms. */
function startSlowTui(costs = [40, 40, 40, 40, 40]): {
	tui: ViewChangeTui;
	component: SlowComponent;
	lastFrameStart: number;
} {
	const tui = new ViewChangeTui(new VirtualTerminal(40, 10));
	const component = new SlowComponent();
	component.lines = ["initial"];
	tui.addChild(component);
	tui.start();
	for (const cost of costs) {
		component.costMs = cost;
		tui.renderNow();
	}
	component.costMs = 0;
	return { tui, component, lastFrameStart: component.renderStarts.at(-1)! };
}

async function waitForRenderOf(component: SlowComponent): Promise<number> {
	const count = component.renderStarts.length;
	while (component.renderStarts.length === count) await new Promise((resolve) => setTimeout(resolve, 1));
	return component.renderStarts.at(-1)!;
}


describe("TUI bounded render output", () => {
	it("does not write duplicate cursor markers to the terminal", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		// Regression for #9257: terminals may render the payload of a leaked APC marker.
		component.lines = [`\x1b[31m界🙂\x1b[0m${CURSOR_MARKER} world${CURSOR_MARKER}`];
		tui.addChild(component);

		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(output.includes("\x1b[31m界🙂\x1b[0m world"), "visible styled text should be preserved");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		assert.ok(output.includes("\x1b[5G"), "the first marker should keep the cursor at visible column 4");
	});

	it("does not write cursor markers from other visible or scrollback lines", () => {
		const terminal = new BoundedWriteTerminal();
		terminal.rows = 2;
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		// Regression for #9257: cursor extraction must not leave markers on other rendered lines.
		component.lines = [`offscreen${CURSOR_MARKER}`, `a${CURSOR_MARKER}`, `visible-b${CURSOR_MARKER}`];
		tui.addChild(component);

		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(output.includes("offscreen"), "full renders should preserve scrollback content");
		assert.ok(output.includes("a"), "full renders should preserve other visible lines");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		assert.ok(output.includes("\x1b[10G"), "the bottom visible marker should determine the cursor column");
	});

});
