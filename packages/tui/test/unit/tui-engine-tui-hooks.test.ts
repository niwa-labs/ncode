import assert from "node:assert";
import { describe, it } from "vitest";
import type { Terminal } from "../../src/tui/engine/terminal.js";
import { type Component, TuiBase } from "../../src/tui/engine/tui.js";
import { TuiAltScreen } from "../../src/tui/engine/tui-alt-screen.js";
import { VirtualTerminal } from "../pi-084-upstream/virtual-terminal.js";

// W5 guards for the local tui.ts contract retained on the 5262a58d port:
// L044 backpressure frames do not sample frame pacing cost, and the L031
// compatibility reader in the pre-W8 alt-screen consumes the upstream
// Component.capturesViewportInput property.

class BackpressureTerminal implements Terminal {
	readonly writes: string[] = [];
	columns = 80;
	rows = 24;
	readonly kittyProtocolActive = false;
	pending = false;
	releaseDrain: (() => void) | undefined;

	get outputPending(): boolean {
		return this.pending;
	}

	drainOutput(): Promise<void> {
		return new Promise((resolve) => {
			this.releaseDrain = resolve;
		});
	}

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
}

class ProbeTui extends TuiBase {
	readonly mode = "regular" as const;
	renders = 0;

	protected doRender(): void {
		this.renders += 1;
		this.terminal.write("frame");
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
	const startedAt = performance.now();
	while (!predicate()) {
		if (performance.now() - startedAt > timeoutMs) throw new Error("timed out waiting for render");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe("TuiBase backpressure and viewport input hooks", () => {
	it("does not render or sample frame cost while output is pending, then renders after drain", async () => {
		const terminal = new BackpressureTerminal();
		const tui = new ProbeTui(terminal);
		const costs = (tui as unknown as { frameCosts: number[] }).frameCosts;

		tui.renderNow();
		assert.equal(tui.renders, 1);
		const samplesAfterFirstFrame = costs.length;
		assert.equal(samplesAfterFirstFrame, 1);

		terminal.pending = true;
		tui.requestRender();
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(tui.renders, 1, "frame skipped while output is pending");
		assert.equal(costs.length, samplesAfterFirstFrame, "skipped frame must not sample pacing cost");
		assert.equal(terminal.writes.length, 1);

		terminal.pending = false;
		terminal.releaseDrain?.();
		await waitFor(() => tui.renders === 2);
		assert.equal(terminal.writes.length, 2);
	});

	it("keeps viewport paging for a focused component that declares capturesViewportInput", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiAltScreen(terminal);
		const received: string[] = [];
		const panel: Component = {
			capturesViewportInput: true,
			focused: false,
			handleInput: (data: string) => {
				received.push(data);
			},
			render: () => ["panel"],
			invalidate: () => {},
		} as Component & { focused: boolean };
		const content: Component = {
			render: () => Array.from({ length: 40 }, (_, index) => `row ${index}`),
			invalidate: () => {},
		};
		tui.addChild(content);
		tui.addChild(panel);
		tui.setFocus(panel);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[6~");
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.deepEqual(received, ["\x1b[6~"]);
		tui.stop();
	});
});
