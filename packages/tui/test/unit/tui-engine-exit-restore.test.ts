import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

// Ported from Pi 5262a58d packages/tui/test/exit-restore.test.ts for the W5
// tui.ts exit-restore wiring (terminal.restoreOnExit). W5 keeps the regular
// screen at the current compatibility surface, so this fixture starts
// TuiMainScreen and checks the TuiBase getExitRestorePrefix()/terminal resets;
// the alternate-screen mouse/kitty exit resets arrive with the W8 alt-screen
// port (target getExitRestoreSuffix override).

const fixture = fileURLToPath(new URL("./fixtures/exit-without-stop.ts", import.meta.url));
const root = fileURLToPath(new URL("../../../../", import.meta.url));

function runFixture(mode: "exit" | "stop"): string {
	const env: Record<string, string | undefined> = {
		...process.env,
		TERM: "xterm-256color",
		LANG: "C",
		LANGUAGE: "C",
		LC_ALL: "C",
		LC_MESSAGES: "C",
		NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=source`.trim(),
	};
	delete env.TMUX;
	delete env.STY;
	delete env.ZELLIJ;
	const result = spawnSync(process.execPath, ["--import", "tsx", fixture, mode], {
		encoding: "utf8",
		cwd: root,
		env: env as NodeJS.ProcessEnv,
		stdio: ["pipe", "pipe", "pipe"],
		timeout: 15_000,
	});
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

function count(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

describe("terminal restore on process exit", () => {
	it("restores terminal modes when the process exits without stop()", () => {
		const output = runFixture("exit");
		for (const sequence of ["\x1b[?25h", "\x1b[?1004l", "\x1b[?2004l", "\x1b[<u"]) {
			assert.equal(count(output, sequence), 1, JSON.stringify(sequence));
		}
		assert.ok(
			output.endsWith("\x1b[?25h\x1b[?1004l\x1b[?2004l\x1b[<u"),
			JSON.stringify(output.slice(-40)),
		);
	});

	it("does not restore twice after a normal stop()", () => {
		const output = runFixture("stop");
		for (const sequence of ["\x1b[?25h", "\x1b[?1004l", "\x1b[?2004l", "\x1b[<u"]) {
			assert.equal(count(output, sequence), 1, JSON.stringify(sequence));
		}
	});
});
