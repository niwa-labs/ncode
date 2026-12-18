import assert from "node:assert";
import { afterEach, describe, it, vi } from "vitest";
import type { Terminal } from "../../src/tui/engine/terminal.js";
import { type Component, CURSOR_MARKER, type TUI } from "../../src/tui/engine/tui.js";
import { TuiMainScreen } from "../../src/tui/engine/tui-main-screen.js";
import { VirtualTerminal } from "../pi-084-upstream/virtual-terminal.js";

// Ported from Pi 5262a58d packages/tui/test/tui-render.test.ts for the W5 tui.ts
// port: frame pacing (5 cases) and the two cursor-marker leak regressions.
// Main-screen-only cases (row reuse, debug log, crash dump, kitty cleanup, shrink)
// remain with W7/W10.

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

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
		let clock: VirtualClock | undefined;
		let tui: ViewChangeTui | undefined;
		try {
			clock = installVirtualClock();
			const started = startSlowTui(clock);
			tui = started.tui;
			const before = started.component.renderStarts.length;

			started.component.lines = ["next"];
			started.tui.requestRender();
			await nextTick();
			advanceTo(clock, started.lastFrameStart + 79);

			assert.strictEqual(started.component.renderStarts.length, before, "content frame must not render before +80 ms");
			clock.tick();
			assert.strictEqual(started.component.renderStarts.length, before + 1);
			assert.strictEqual(
				started.component.renderStarts.at(-1)! - started.lastFrameStart,
				80,
				"five 40 ms frames space the next content frame to +80 ms",
			);
		} finally {
			tui?.stop();
			clock?.restore();
		}
	});

	it("does not space out frames after a single slow frame", async () => {
		let clock: VirtualClock | undefined;
		let tui: ViewChangeTui | undefined;
		try {
			clock = installVirtualClock();
			// The median of the last five costs is 2 ms; the [16, 100] floor makes the interval 16 ms,
			// not the 70 ms average or the unclamped 4 ms.
			const started = startSlowTui(clock, [160, 2, 2, 2, 2]);
			tui = started.tui;
			const before = started.component.renderStarts.length;

			started.component.lines = ["next"];
			started.tui.requestRender();
			await nextTick();
			advanceTo(clock, started.lastFrameStart + 15);

			assert.strictEqual(started.component.renderStarts.length, before, "content frame must not render before +16 ms");
			clock.tick();
			assert.strictEqual(started.component.renderStarts.length, before + 1);
			assert.strictEqual(
				started.component.renderStarts.at(-1)! - started.lastFrameStart,
				16,
				"the minimum render interval floor clamps [160, 2, 2, 2, 2] to +16 ms",
			);
		} finally {
			tui?.stop();
			clock?.restore();
		}
	});

	it("renders a view change at the minimum interval after expensive frames", async () => {
		let clock: VirtualClock | undefined;
		let tui: ViewChangeTui | undefined;
		try {
			clock = installVirtualClock();
			const started = startSlowTui(clock);
			tui = started.tui;
			const before = started.component.renderStarts.length;

			started.tui.requestViewChange();
			await nextTick();
			assert.strictEqual(started.component.renderStarts.length, before, "view frame waits for its due instant");
			assert.strictEqual(clock.now() - started.lastFrameStart, 40);

			// The minimum interval is already elapsed, so the view frame is due with zero virtual wait.
			clock.flushZeroDelayTimer();
			assert.strictEqual(started.component.renderStarts.length, before + 1);
			assert.strictEqual(
				started.component.renderStarts.at(-1)! - started.lastFrameStart,
				40,
				"view change renders at the last frame start plus the minimum interval",
			);
		} finally {
			tui?.stop();
			clock?.restore();
		}
	});

	it("lets a view change preempt a content frame waiting for its longer interval", async () => {
		let clock: VirtualClock | undefined;
		let tui: ViewChangeTui | undefined;
		try {
			clock = installVirtualClock();
			const started = startSlowTui(clock);
			tui = started.tui;
			const before = started.component.renderStarts.length;
			const baseTimers = clock.timerCount();

			started.component.lines = ["next"];
			started.tui.requestRender();
			await nextTick();
			assert.strictEqual(started.component.renderStarts.length, before, "content frame is still pending");
			assert.strictEqual(clock.timerCount(), baseTimers + 1, "content frame has one pending timer");

			started.tui.requestViewChange();
			assert.strictEqual(clock.timerCount(), baseTimers + 1, "view change replaces the content timer");
			clock.flushZeroDelayTimer();
			assert.strictEqual(started.component.renderStarts.length, before + 1);
			assert.strictEqual(
				started.component.renderStarts.at(-1)! - started.lastFrameStart,
				40,
				"preempting view frame renders at the minimum interval with zero virtual wait",
			);
			assert.strictEqual(clock.timerCount(), baseTimers, "no stale content timer remains");

			advanceTo(clock, clock.now() + 100);
			assert.strictEqual(started.component.renderStarts.length, before + 1, "the cancelled content timer never fires");
		} finally {
			tui?.stop();
			clock?.restore();
		}
	});
});

interface VirtualClock {
	now(): number;
	addElapsed(ms: number): void;
	tick(ms?: number): void;
	flushZeroDelayTimer(): void;
	timerCount(): number;
	restore(): void;
}

/** Virtual performance clock paired with fake setTimeout/clearTimeout so cancelled timers are observable. */
function installVirtualClock(): VirtualClock {
	let now = 0;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const performanceNow = vi.spyOn(performance, "now").mockImplementation(() => now);
	return {
		now: () => now,
		addElapsed: (ms) => {
			now += ms;
		},
		tick: (ms = 1) => {
			now += ms;
			vi.advanceTimersByTime(ms);
		},
		flushZeroDelayTimer: () => {
			vi.advanceTimersByTime(0);
		},
		timerCount: () => vi.getTimerCount(),
		restore: () => {
			performanceNow.mockRestore();
			vi.useRealTimers();
		},
	};
}

async function nextTick(): Promise<void> {
	await new Promise<void>((resolve) => process.nextTick(resolve));
}

function advanceTo(clock: VirtualClock, target: number): void {
	while (clock.now() < target) clock.tick();
}

/** A component whose render adds `costMs` of virtual time and records when each render started. */
class SlowComponent extends TestComponent {
	costMs = 40;
	renderStarts: number[] = [];
	clock: VirtualClock | undefined;

	override render(width: number): string[] {
		this.renderStarts.push(performance.now());
		this.clock?.addElapsed(this.costMs);
		return super.render(width);
	}
}

class ViewChangeTui extends TuiMainScreen {
	requestViewChange(): void {
		this.requestViewRender();
	}
}

/** Start a TUI whose last frames took `costs` ms each, by default five frames of 40 ms. */
function startSlowTui(clock: VirtualClock, costs = [40, 40, 40, 40, 40]): {
	tui: ViewChangeTui;
	component: SlowComponent;
	lastFrameStart: number;
} {
	const tui = new ViewChangeTui(new VirtualTerminal(40, 10));
	const component = new SlowComponent();
	component.clock = clock;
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
