import assert from 'node:assert';
import { afterEach, describe, it, vi } from 'vitest';

import { fuzzyFilter, fuzzyMatch } from '../../src/tui/engine/fuzzy.js';
import {
  getSelectPageIndex,
  KeybindingsManager,
  TUI_KEYBINDINGS,
} from '../../src/tui/engine/keybindings.js';
import {
  decodeKittyPrintable,
  decodePrintableKey,
  isKeyRelease,
  isKeyRepeat,
  Key,
  matchesKey,
  parseKey,
  setKittyProtocolActive,
} from '../../src/tui/engine/keys.js';
import { formatProgramStatus, isProgramStatusReply } from '../../src/tui/engine/program-status.js';
import type { EditorStateSnapshot } from '../../src/tui/engine/index.js';
import type { TuiMouseEvent as LayoutTuiMouseEvent } from '../../src/tui/engine/layout.js';
import * as enginePublic from '../../src/tui/engine/public.js';
import type { TuiMouseEvent as PublicTuiMouseEvent } from '../../src/tui/engine/public.js';
import { UNDO_STACK_LIMIT, UndoStack } from '../../src/tui/engine/undo-stack.js';
import { type Component, CURSOR_MARKER, type TUI } from '../../src/tui/engine/tui.js';
import { TuiMainScreen } from '../../src/tui/engine/tui-main-screen.js';
import {
  autocompleteBoundaryRegex,
  autocompleteSeparatorRegex,
  cjkPunctuationRegex,
  extractSegments,
  flattenLines,
  getActiveBackgroundAnsi,
  getGraphemeCellRange,
  getGraphemeSegmenter,
  normalizeTerminalOutput,
  replaceControlCharacters,
  sliceWithWidth,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '../../src/tui/engine/utils.js';
import { VirtualTerminal } from '../pi-084-upstream/virtual-terminal.js';

// Ported from Pi 5262a58d packages/tui/test for the W3 TUI engine leaves:
// fuzzy.ts, keys.ts, utils.ts, undo-stack.ts, keybindings.ts and program-status.ts.

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fuzzyMatch", () => {
	it("empty query matches everything with score 0", () => {
		const result = fuzzyMatch("", "anything");
		assert.strictEqual(result.matches, true);
		assert.strictEqual(result.score, 0);
	});

	it("query longer than text does not match", () => {
		const result = fuzzyMatch("longquery", "short");
		assert.strictEqual(result.matches, false);
	});

	it("exact match has good score", () => {
		const result = fuzzyMatch("test", "test");
		assert.strictEqual(result.matches, true);
		assert.ok(result.score < 0); // Should be negative due to consecutive bonuses
	});

	it("characters must appear in order", () => {
		const matchInOrder = fuzzyMatch("abc", "aXbXc");
		assert.strictEqual(matchInOrder.matches, true);

		const matchOutOfOrder = fuzzyMatch("abc", "cba");
		assert.strictEqual(matchOutOfOrder.matches, false);
	});

	it("case insensitive matching", () => {
		const result = fuzzyMatch("ABC", "abc");
		assert.strictEqual(result.matches, true);

		const result2 = fuzzyMatch("abc", "ABC");
		assert.strictEqual(result2.matches, true);
	});

	it("consecutive matches score better than scattered matches", () => {
		const consecutive = fuzzyMatch("foo", "foobar");
		const scattered = fuzzyMatch("foo", "f_o_o_bar");

		assert.strictEqual(consecutive.matches, true);
		assert.strictEqual(scattered.matches, true);
		assert.ok(consecutive.score < scattered.score);
	});

	it("word boundary matches score better", () => {
		const atBoundary = fuzzyMatch("fb", "foo-bar");
		const notAtBoundary = fuzzyMatch("fb", "afbx");

		assert.strictEqual(atBoundary.matches, true);
		assert.strictEqual(notAtBoundary.matches, true);
		assert.ok(atBoundary.score < notAtBoundary.score);
	});

	// #11220: greedy alignment took o, p, u from "openrouter", so the real "opus" scored worst
	it("scores a contiguous occurrence instead of an earlier scattered alignment", () => {
		const opus = fuzzyMatch("opus", "openrouter openrouter/anthropic/claude-opus-4.1");
		const sonnet = fuzzyMatch("opus", "openrouter openrouter/anthropic/claude-sonnet-4.5");
		const gptOss = fuzzyMatch("opus", "openrouter openrouter/openai/gpt-oss-120b");

		assert.ok(opus.score < sonnet.score);
		assert.ok(opus.score < gptOss.score);
	});

	it("uses the best contiguous occurrence, not the first", () => {
		const embeddedFirst = fuzzyMatch("opus", "xxopus opus");
		const boundaryOnly = fuzzyMatch("opus", "xxxxxx opus");

		assert.strictEqual(embeddedFirst.score, boundaryOnly.score);
	});

	it("matches swapped alpha numeric tokens", () => {
		const result = fuzzyMatch("codex52", "gpt-5.2-codex");
		assert.strictEqual(result.matches, true);
	});

	// Greedy alignment took o, p from "anthropic" and u from "claude", so Sonnet ranked above Opus
	it("aligns a word followed by a version at that word", () => {
		const opus = "anthropic anthropic/claude-opus-5-5 anthropic claude-opus-5-5 Claude Opus 5.5";
		const sonnet = "anthropic anthropic/claude-sonnet-5-5 anthropic claude-sonnet-5-5 Claude Sonnet 5.5";

		for (const query of ["opus55", "opus5"]) {
			assert.ok(fuzzyMatch(query, opus).score < fuzzyMatch(query, sonnet).score, query);
		}
	});

	it("uses the swapped query when it scores better, not only when the query does not match", () => {
		const opus = "anthropic anthropic/claude-opus-5-5 anthropic claude-opus-5-5 Claude Opus 5.5";
		const sonnet = "anthropic anthropic/claude-sonnet-5-5 anthropic claude-sonnet-5-5 Claude Sonnet 5.5";

		assert.ok(fuzzyMatch("55opus", opus).score < fuzzyMatch("55opus", sonnet).score);
		assert.strictEqual(fuzzyMatch("55opus", opus).score, fuzzyMatch("opus55", opus).score + 5);
	});
});

describe("fuzzyFilter", () => {
	it("empty query returns all items unchanged", () => {
		const items = ["apple", "banana", "cherry"];
		const result = fuzzyFilter(items, "", (x: string) => x);
		assert.deepStrictEqual(result, items);
	});

	it("filters out non-matching items", () => {
		const items = ["apple", "banana", "cherry"];
		const result = fuzzyFilter(items, "an", (x: string) => x);
		assert.ok(result.includes("banana"));
		assert.ok(!result.includes("apple"));
		assert.ok(!result.includes("cherry"));
	});

	it("sorts results by match quality", () => {
		const items = ["a_p_p", "app", "application"];
		const result = fuzzyFilter(items, "app", (x: string) => x);

		// "app" should be first (exact consecutive match at start)
		assert.strictEqual(result[0], "app");
	});

	it("prioritizes exact matches over longer prefix matches", () => {
		const items = ["clone", "cl"];
		const result = fuzzyFilter(items, "cl", (x: string) => x);

		assert.deepStrictEqual(result, ["cl", "clone"]);
	});

	it("works with custom getText function", () => {
		const items = [
			{ name: "foo", id: 1 },
			{ name: "bar", id: 2 },
			{ name: "foobar", id: 3 },
		];
		const result = fuzzyFilter(items, "foo", (item: { name: string; id: number }) => item.name);

		assert.strictEqual(result.length, 2);
		assert.ok(result.map((r) => r.name).includes("foo"));
		assert.ok(result.map((r) => r.name).includes("foobar"));
	});

	// #11220: "radius radius/gpt" contains a, s, t, r, a in order, so every radius model matched there
	it("ranks a model containing the query above models matching a shared provider prefix", () => {
		const items = [
			"radius radius/gpt-5.4 radius gpt-5.4 GPT 5.4",
			"radius radius/agentic radius agentic Agentic",
			"radius radius/gpt-6-sol radius gpt-6-sol GPT 6 Sol",
			"radius radius/gpt-6-astra radius gpt-6-astra GPT 6 Astra",
		];
		const result = fuzzyFilter(items, "astra", (x: string) => x);

		assert.strictEqual(result[0], items[3]);
	});

	it("matches slash-separated provider/model queries against reordered text", () => {
		const item = { id: "gpt-5.5", provider: "openai-codex" };
		const result = fuzzyFilter([item], "openai-codex/gpt-5.5", (model) => `${model.id} ${model.provider}`);

		assert.deepStrictEqual(result, [item]);
	});

	it("adds the penalty to the match score: it reorders close matches but not a clearly better one", () => {
		const items = [
			{ text: "qwen3.8-27b-draft", penalty: 40 },
			{ text: "qwen3.8-27b", penalty: 0 },
			{ text: "llama-3b", penalty: 20 },
		];
		const text = (item: { text: string }) => item.text;
		const penalty = (item: { penalty: number }) => item.penalty;

		// Equal scores keep the input order, so the draft comes first without a penalty.
		assert.deepStrictEqual(fuzzyFilter(items, "qwen", text).map(text), ["qwen3.8-27b-draft", "qwen3.8-27b"]);
		assert.deepStrictEqual(fuzzyFilter(items, "qwen", text, penalty).map(text), ["qwen3.8-27b", "qwen3.8-27b-draft"]);
		// "3b" matches llama-3b as a word, qwen3.8-27b only through scattered letters.
		assert.strictEqual(fuzzyFilter(items, "3b", text, penalty)[0]?.text, "llama-3b");
	});
});

/**
 * Tests for keyboard input handling
 */




function withEnv(name: string, value: string | undefined, fn: () => void): void {
	const previous = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	try {
		fn();
	} finally {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	}
}

function withEnvVars(vars: Record<string, string | undefined>, fn: () => void): void {
	const entries = Object.entries(vars);
	const run = (index: number): void => {
		if (index >= entries.length) {
			fn();
			return;
		}
		const [name, value] = entries[index]!;
		withEnv(name, value, () => run(index + 1));
	};
	run(0);
}

describe("matchesKey", () => {
	describe("Kitty protocol with alternate keys (non-Latin layouts)", () => {
		// Kitty protocol flag 4 (Report alternate keys) sends:
		// CSI codepoint:shifted:base ; modifier:event u
		// Where base is the key in standard PC-101 layout

		it("should match Ctrl+c when pressing Ctrl+С (Cyrillic) with base layout key", () => {
			setKittyProtocolActive(true);
			// Cyrillic 'с' = codepoint 1089, Latin 'c' = codepoint 99
			// Format: CSI 1089::99;5u (codepoint::base;modifier with ctrl=4, +1=5)
			const cyrillicCtrlC = "\x1b[1089::99;5u";
			assert.strictEqual(matchesKey(cyrillicCtrlC, "ctrl+c"), true);
			setKittyProtocolActive(false);
		});

		it("should match Ctrl+d when pressing Ctrl+В (Cyrillic) with base layout key", () => {
			setKittyProtocolActive(true);
			// Cyrillic 'в' = codepoint 1074, Latin 'd' = codepoint 100
			const cyrillicCtrlD = "\x1b[1074::100;5u";
			assert.strictEqual(matchesKey(cyrillicCtrlD, "ctrl+d"), true);
			setKittyProtocolActive(false);
		});

		it("should match Ctrl+z when pressing Ctrl+Я (Cyrillic) with base layout key", () => {
			setKittyProtocolActive(true);
			// Cyrillic 'я' = codepoint 1103, Latin 'z' = codepoint 122
			const cyrillicCtrlZ = "\x1b[1103::122;5u";
			assert.strictEqual(matchesKey(cyrillicCtrlZ, "ctrl+z"), true);
			setKittyProtocolActive(false);
		});

		it("should match Ctrl+Shift+p with base layout key", () => {
			setKittyProtocolActive(true);
			// Cyrillic 'з' = codepoint 1079, Latin 'p' = codepoint 112
			// ctrl=4, shift=1, +1 = 6
			const cyrillicCtrlShiftP = "\x1b[1079::112;6u";
			assert.strictEqual(matchesKey(cyrillicCtrlShiftP, "ctrl+shift+p"), true);
			setKittyProtocolActive(false);
		});

		it("should still match direct codepoint when no base layout key", () => {
			setKittyProtocolActive(true);
			// Latin ctrl+c without base layout key (terminal doesn't support flag 4)
			const latinCtrlC = "\x1b[99;5u";
			assert.strictEqual(matchesKey(latinCtrlC, "ctrl+c"), true);
			setKittyProtocolActive(false);
		});

		it("should match super-modified Kitty bindings, including combined modifiers", () => {
			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\x1b[107;9u", "super+k"), true);
			assert.strictEqual(matchesKey("\x1b[13;9u", "super+enter"), true);
			assert.strictEqual(matchesKey("\x1b[107;13u", Key.ctrlSuper("k")), true);
			assert.strictEqual(matchesKey("\x1b[107;13u", "ctrl+super+k"), true);
			assert.strictEqual(matchesKey("\x1b[107;14u", "ctrl+shift+super+k"), true);
			assert.strictEqual(matchesKey("\x1b[107;13u", "super+k"), false);
			assert.strictEqual(parseKey("\x1b[107;9u"), "super+k");
			assert.strictEqual(parseKey("\x1b[13;9u"), "super+enter");
			assert.strictEqual(parseKey("\x1b[107;13u"), "ctrl+super+k");
			assert.strictEqual(parseKey("\x1b[107;14u"), "shift+ctrl+super+k");
			setKittyProtocolActive(false);
		});

		it("should match digit bindings via Kitty CSI-u", () => {
			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\x1b[49u", "1"), true);
			assert.strictEqual(matchesKey("\x1b[49;5u", "ctrl+1"), true);
			assert.strictEqual(matchesKey("\x1b[49;5u", "ctrl+2"), false);
			assert.strictEqual(parseKey("\x1b[49u"), "1");
			assert.strictEqual(parseKey("\x1b[49;5u"), "ctrl+1");
			setKittyProtocolActive(false);
		});

		it("should normalize Kitty keypad functional keys to logical digits, symbols, and navigation", () => {
			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\x1b[57400u", "1"), true);
			assert.strictEqual(matchesKey("\x1b[57410u", "/"), true);
			assert.strictEqual(matchesKey("\x1b[57417u", "left"), true);
			assert.strictEqual(matchesKey("\x1b[57426u", "delete"), true);
			assert.strictEqual(parseKey("\x1b[57399u"), "0");
			assert.strictEqual(parseKey("\x1b[57409u"), ".");
			assert.strictEqual(parseKey("\x1b[57413u"), "+");
			assert.strictEqual(parseKey("\x1b[57416u"), ",");
			assert.strictEqual(parseKey("\x1b[57417u"), "left");
			assert.strictEqual(parseKey("\x1b[57418u"), "right");
			assert.strictEqual(parseKey("\x1b[57419u"), "up");
			assert.strictEqual(parseKey("\x1b[57420u"), "down");
			assert.strictEqual(parseKey("\x1b[57421u"), "pageUp");
			assert.strictEqual(parseKey("\x1b[57422u"), "pageDown");
			assert.strictEqual(parseKey("\x1b[57423u"), "home");
			assert.strictEqual(parseKey("\x1b[57424u"), "end");
			assert.strictEqual(parseKey("\x1b[57425u"), "insert");
			assert.strictEqual(parseKey("\x1b[57426u"), "delete");
			setKittyProtocolActive(false);
		});

		it("should match shifted symbols by their produced character", () => {
			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\x1b[61:43;2u", "+"), true);
			assert.strictEqual(matchesKey("\x1b[61:43;2u", "shift+="), true);
			assert.strictEqual(parseKey("\x1b[61:43;2u"), "+");
			assert.strictEqual(matchesKey("\x1b[61:43;6u", "ctrl++"), true);
			assert.strictEqual(parseKey("\x1b[61:43;6u"), "ctrl++");
			setKittyProtocolActive(false);
		});

		it("should handle shifted key in format", () => {
			setKittyProtocolActive(true);
			// Format with shifted key: CSI codepoint:shifted:base;modifier u
			// Latin 'c' with shifted 'C' (67) and base 'c' (99)
			const shiftedKey = "\x1b[99:67:99;2u"; // shift modifier = 1, +1 = 2
			assert.strictEqual(matchesKey(shiftedKey, "shift+c"), true);
			setKittyProtocolActive(false);
		});

		it("should handle event type in format", () => {
			setKittyProtocolActive(true);
			// Format with event type: CSI codepoint::base;modifier:event u
			// Cyrillic ctrl+c release event (event type 3)
			const releaseEvent = "\x1b[1089::99;5:3u";
			assert.strictEqual(matchesKey(releaseEvent, "ctrl+c"), true);
			setKittyProtocolActive(false);
		});

		it("should handle full format with shifted key, base key, and event type", () => {
			setKittyProtocolActive(true);
			// Full format: CSI codepoint:shifted:base;modifier:event u
			// Cyrillic 'С' (shifted) with base 'c', Ctrl+Shift pressed, repeat event
			// Cyrillic 'с' = 1089, Cyrillic 'С' = 1057, Latin 'c' = 99
			// ctrl=4, shift=1, +1 = 6, repeat event = 2
			const fullFormat = "\x1b[1089:1057:99;6:2u";
			assert.strictEqual(matchesKey(fullFormat, "ctrl+shift+c"), true);
			setKittyProtocolActive(false);
		});

		it("should prefer codepoint for Latin letters even when base layout differs", () => {
			setKittyProtocolActive(true);
			// Dvorak Ctrl+K reports codepoint 'k' (107) and base layout 'v' (118)
			const dvorakCtrlK = "\x1b[107::118;5u";
			assert.strictEqual(matchesKey(dvorakCtrlK, "ctrl+k"), true);
			assert.strictEqual(matchesKey(dvorakCtrlK, "ctrl+v"), false);
			setKittyProtocolActive(false);
		});

		it("should prefer codepoint for symbol keys even when base layout differs", () => {
			setKittyProtocolActive(true);
			// Dvorak Ctrl+/ reports codepoint '/' (47) and base layout '[' (91)
			const dvorakCtrlSlash = "\x1b[47::91;5u";
			assert.strictEqual(matchesKey(dvorakCtrlSlash, "ctrl+/"), true);
			assert.strictEqual(matchesKey(dvorakCtrlSlash, "ctrl+["), false);
			setKittyProtocolActive(false);
		});

		it("should not match wrong key even with base layout", () => {
			setKittyProtocolActive(true);
			// Cyrillic ctrl+с with base 'c' should NOT match ctrl+d
			const cyrillicCtrlC = "\x1b[1089::99;5u";
			assert.strictEqual(matchesKey(cyrillicCtrlC, "ctrl+d"), false);
			setKittyProtocolActive(false);
		});

		it("should not match wrong modifiers even with base layout", () => {
			setKittyProtocolActive(true);
			// Cyrillic ctrl+с should NOT match ctrl+shift+c
			const cyrillicCtrlC = "\x1b[1089::99;5u";
			assert.strictEqual(matchesKey(cyrillicCtrlC, "ctrl+shift+c"), false);
			setKittyProtocolActive(false);
		});
	});

	describe("modifyOtherKeys matching", () => {
		it("should match xterm modifyOtherKeys Ctrl+c", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;5;99~", "ctrl+c"), true);
			assert.strictEqual(parseKey("\x1b[27;5;99~"), "ctrl+c");
		});

		it("should match xterm modifyOtherKeys Ctrl+d", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;5;100~", "ctrl+d"), true);
			assert.strictEqual(parseKey("\x1b[27;5;100~"), "ctrl+d");
		});

		it("should match xterm modifyOtherKeys Ctrl+z", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;5;122~", "ctrl+z"), true);
			assert.strictEqual(parseKey("\x1b[27;5;122~"), "ctrl+z");
		});

		it("should match xterm modifyOtherKeys Enter variants", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;5;13~", "ctrl+enter"), true);
			assert.strictEqual(matchesKey("\x1b[27;2;13~", "shift+enter"), true);
			assert.strictEqual(matchesKey("\x1b[27;3;13~", "alt+enter"), true);
			assert.strictEqual(parseKey("\x1b[27;5;13~"), "ctrl+enter");
			assert.strictEqual(parseKey("\x1b[27;2;13~"), "shift+enter");
			assert.strictEqual(parseKey("\x1b[27;3;13~"), "alt+enter");
		});

		it("should match xterm modifyOtherKeys Tab variants", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;2;9~", "shift+tab"), true);
			assert.strictEqual(matchesKey("\x1b[27;5;9~", "ctrl+tab"), true);
			assert.strictEqual(matchesKey("\x1b[27;3;9~", "alt+tab"), true);
			assert.strictEqual(parseKey("\x1b[27;2;9~"), "shift+tab");
			assert.strictEqual(parseKey("\x1b[27;5;9~"), "ctrl+tab");
			assert.strictEqual(parseKey("\x1b[27;3;9~"), "alt+tab");
		});

		it("should match xterm modifyOtherKeys Backspace variants", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;1;127~", "backspace"), true);
			assert.strictEqual(matchesKey("\x1b[27;5;127~", "ctrl+backspace"), true);
			assert.strictEqual(matchesKey("\x1b[27;3;127~", "alt+backspace"), true);
			assert.strictEqual(parseKey("\x1b[27;1;127~"), "backspace");
			assert.strictEqual(parseKey("\x1b[27;5;127~"), "ctrl+backspace");
			assert.strictEqual(parseKey("\x1b[27;3;127~"), "alt+backspace");
		});

		it("should match xterm modifyOtherKeys Escape", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;1;27~", "escape"), true);
			assert.strictEqual(parseKey("\x1b[27;1;27~"), "escape");
		});

		it("should match xterm modifyOtherKeys Space variants", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;1;32~", "space"), true);
			assert.strictEqual(matchesKey("\x1b[27;5;32~", "ctrl+space"), true);
			assert.strictEqual(parseKey("\x1b[27;1;32~"), "space");
			assert.strictEqual(parseKey("\x1b[27;5;32~"), "ctrl+space");
		});

		it("should match xterm modifyOtherKeys symbol combos", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;5;47~", "ctrl+/"), true);
			assert.strictEqual(parseKey("\x1b[27;5;47~"), "ctrl+/");
			assert.strictEqual(matchesKey("\x1b[27;6;43~", "ctrl++"), true);
			assert.strictEqual(parseKey("\x1b[27;6;43~"), "ctrl++");
		});

		it("should match xterm modifyOtherKeys digit combos", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;5;49~", "ctrl+1"), true);
			assert.strictEqual(matchesKey("\x1b[27;2;49~", "shift+1"), true);
			assert.strictEqual(parseKey("\x1b[27;5;49~"), "ctrl+1");
			assert.strictEqual(parseKey("\x1b[27;2;49~"), "shift+1");
		});

		it("should match xterm modifyOtherKeys shifted uppercase letters", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;2;69~", "shift+e"), true);
			assert.strictEqual(matchesKey("\x1b[27;6;69~", "ctrl+shift+e"), true);
			assert.strictEqual(parseKey("\x1b[27;2;69~"), "shift+e");
			assert.strictEqual(parseKey("\x1b[27;6;69~"), "shift+ctrl+e");
		});

		it("should match Ctrl+Alt+letter via CSI-u when kitty inactive", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[104;7u", "ctrl+alt+h"), true);
			assert.strictEqual(parseKey("\x1b[104;7u"), "ctrl+alt+h");
		});

		it("should match Ctrl+Alt+letter via xterm modifyOtherKeys", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b[27;7;104~", "ctrl+alt+h"), true);
			assert.strictEqual(parseKey("\x1b[27;7;104~"), "ctrl+alt+h");
		});
	});

	describe("Legacy key matching", () => {
		it("should match legacy Ctrl+c", () => {
			setKittyProtocolActive(false);
			// Ctrl+c sends ASCII 3 (ETX)
			assert.strictEqual(matchesKey("\x03", "ctrl+c"), true);
		});

		it("should match legacy Ctrl+d", () => {
			setKittyProtocolActive(false);
			// Ctrl+d sends ASCII 4 (EOT)
			assert.strictEqual(matchesKey("\x04", "ctrl+d"), true);
		});

		it("should match escape key", () => {
			assert.strictEqual(matchesKey("\x1b", "escape"), true);
		});

		it("should match legacy linefeed as enter", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\n", "enter"), true);
			assert.strictEqual(parseKey("\n"), "enter");
		});

		it("should treat linefeed as shift+enter when kitty active", () => {
			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\n", "shift+enter"), true);
			assert.strictEqual(matchesKey("\n", "enter"), false);
			assert.strictEqual(parseKey("\n"), "shift+enter");
			setKittyProtocolActive(false);
		});

		it("should parse ctrl+space", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x00", "ctrl+space"), true);
			assert.strictEqual(parseKey("\x00"), "ctrl+space");
		});

		it("should match legacy Ctrl+symbol", () => {
			setKittyProtocolActive(false);
			// Ctrl+\ sends ASCII 28 (File Separator) in legacy terminals
			assert.strictEqual(matchesKey("\x1c", "ctrl+\\"), true);
			assert.strictEqual(parseKey("\x1c"), "ctrl+\\");
			// Ctrl+] sends ASCII 29 (Group Separator) in legacy terminals
			assert.strictEqual(matchesKey("\x1d", "ctrl+]"), true);
			assert.strictEqual(parseKey("\x1d"), "ctrl+]");
			// Ctrl+_ sends ASCII 31 (Unit Separator) in legacy terminals
			// Ctrl+- is on the same physical key on US keyboards
			assert.strictEqual(matchesKey("\x1f", "ctrl+_"), true);
			assert.strictEqual(matchesKey("\x1f", "ctrl+-"), true);
			assert.strictEqual(parseKey("\x1f"), "ctrl+-");
		});

		it("should match legacy Ctrl+Alt+symbol", () => {
			setKittyProtocolActive(false);
			// Ctrl+Alt+[ sends ESC followed by ESC (Ctrl+[ = ESC)
			assert.strictEqual(matchesKey("\x1b\x1b", "ctrl+alt+["), true);
			assert.strictEqual(parseKey("\x1b\x1b"), "ctrl+alt+[");
			// Ctrl+Alt+\ sends ESC followed by ASCII 28
			assert.strictEqual(matchesKey("\x1b\x1c", "ctrl+alt+\\"), true);
			assert.strictEqual(parseKey("\x1b\x1c"), "ctrl+alt+\\");
			// Ctrl+Alt+] sends ESC followed by ASCII 29
			assert.strictEqual(matchesKey("\x1b\x1d", "ctrl+alt+]"), true);
			assert.strictEqual(parseKey("\x1b\x1d"), "ctrl+alt+]");
			// Ctrl+_ sends ASCII 31 (Unit Separator) in legacy terminals
			// Ctrl+- is on the same physical key on US keyboards
			assert.strictEqual(matchesKey("\x1b\x1f", "ctrl+alt+_"), true);
			assert.strictEqual(matchesKey("\x1b\x1f", "ctrl+alt+-"), true);
			assert.strictEqual(parseKey("\x1b\x1f"), "ctrl+alt+-");
		});

		it("should treat raw 0x08 as plain backspace outside Windows Terminal", () => {
			setKittyProtocolActive(false);
			withEnv("WT_SESSION", undefined, () => {
				assert.strictEqual(matchesKey("\x7f", "backspace"), true);
				assert.strictEqual(matchesKey("\x7f", "ctrl+backspace"), false);
				assert.strictEqual(parseKey("\x7f"), "backspace");
				assert.strictEqual(matchesKey("\x08", "backspace"), true);
				assert.strictEqual(matchesKey("\x08", "ctrl+backspace"), false);
				assert.strictEqual(parseKey("\x08"), "backspace");
				assert.strictEqual(matchesKey("\x08", "ctrl+h"), true);
			});
		});

		it("should treat raw 0x08 as ctrl+backspace in local Windows Terminal", () => {
			setKittyProtocolActive(false);
			withEnvVars(
				{
					WT_SESSION: "test-session",
					SSH_CONNECTION: undefined,
					SSH_CLIENT: undefined,
					SSH_TTY: undefined,
				},
				() => {
					assert.strictEqual(matchesKey("\x08", "ctrl+backspace"), true);
					assert.strictEqual(matchesKey("\x08", "backspace"), false);
					assert.strictEqual(parseKey("\x08"), "ctrl+backspace");
					assert.strictEqual(matchesKey("\x08", "ctrl+h"), true);
				},
			);
		});

		it("should treat raw 0x08 as plain backspace in Windows Terminal over SSH", () => {
			setKittyProtocolActive(false);
			withEnvVars(
				{
					WT_SESSION: "test-session",
					SSH_CONNECTION: "1 2 3 4",
					SSH_CLIENT: "1 2 3",
					SSH_TTY: "/dev/pts/1",
				},
				() => {
					assert.strictEqual(matchesKey("\x08", "ctrl+backspace"), false);
					assert.strictEqual(matchesKey("\x08", "backspace"), true);
					assert.strictEqual(parseKey("\x08"), "backspace");
					assert.strictEqual(matchesKey("\x08", "ctrl+h"), true);
				},
			);
		});

		it("should parse legacy alt-prefixed sequences when kitty inactive", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b ", "alt+space"), true);
			assert.strictEqual(parseKey("\x1b "), "alt+space");
			assert.strictEqual(matchesKey("\x1b\b", "alt+backspace"), true);
			assert.strictEqual(parseKey("\x1b\b"), "alt+backspace");
			assert.strictEqual(matchesKey("\x1b\x03", "ctrl+alt+c"), true);
			assert.strictEqual(parseKey("\x1b\x03"), "ctrl+alt+c");
			assert.strictEqual(matchesKey("\x1bB", "alt+left"), true);
			assert.strictEqual(parseKey("\x1bB"), "alt+left");
			assert.strictEqual(matchesKey("\x1bF", "alt+right"), true);
			assert.strictEqual(parseKey("\x1bF"), "alt+right");
			assert.strictEqual(matchesKey("\x1ba", "alt+a"), true);
			assert.strictEqual(parseKey("\x1ba"), "alt+a");
			assert.strictEqual(matchesKey("\x1b1", "alt+1"), true);
			assert.strictEqual(parseKey("\x1b1"), "alt+1");
			assert.strictEqual(matchesKey("\x1b,", "alt+,"), true);
			assert.strictEqual(parseKey("\x1b,"), "alt+,");
			assert.strictEqual(matchesKey("\x1b.", "alt+."), true);
			assert.strictEqual(parseKey("\x1b."), "alt+.");
			assert.strictEqual(matchesKey("\x1by", "alt+y"), true);
			assert.strictEqual(parseKey("\x1by"), "alt+y");
			assert.strictEqual(matchesKey("\x1bz", "alt+z"), true);
			assert.strictEqual(parseKey("\x1bz"), "alt+z");

			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\x1b ", "alt+space"), false);
			assert.strictEqual(parseKey("\x1b "), undefined);
			assert.strictEqual(matchesKey("\x1b\b", "alt+backspace"), true);
			assert.strictEqual(parseKey("\x1b\b"), "alt+backspace");
			assert.strictEqual(matchesKey("\x1b\x03", "ctrl+alt+c"), false);
			assert.strictEqual(parseKey("\x1b\x03"), undefined);
			assert.strictEqual(matchesKey("\x1bB", "alt+left"), false);
			assert.strictEqual(parseKey("\x1bB"), undefined);
			assert.strictEqual(matchesKey("\x1bF", "alt+right"), false);
			assert.strictEqual(parseKey("\x1bF"), undefined);
			assert.strictEqual(matchesKey("\x1ba", "alt+a"), false);
			assert.strictEqual(parseKey("\x1ba"), undefined);
			assert.strictEqual(matchesKey("\x1b1", "alt+1"), false);
			assert.strictEqual(parseKey("\x1b1"), undefined);
			assert.strictEqual(matchesKey("\x1b,", "alt+,"), false);
			assert.strictEqual(parseKey("\x1b,"), undefined);
			assert.strictEqual(matchesKey("\x1b.", "alt+."), false);
			assert.strictEqual(parseKey("\x1b."), undefined);
			assert.strictEqual(matchesKey("\x1by", "alt+y"), false);
			assert.strictEqual(parseKey("\x1by"), undefined);
			setKittyProtocolActive(false);
		});

		it("should match arrow keys", () => {
			assert.strictEqual(matchesKey("\x1b[A", "up"), true);
			assert.strictEqual(matchesKey("\x1b[B", "down"), true);
			assert.strictEqual(matchesKey("\x1b[C", "right"), true);
			assert.strictEqual(matchesKey("\x1b[D", "left"), true);
		});

		it("should match SS3 arrows and home/end", () => {
			assert.strictEqual(matchesKey("\x1bOA", "up"), true);
			assert.strictEqual(matchesKey("\x1bOB", "down"), true);
			assert.strictEqual(matchesKey("\x1bOC", "right"), true);
			assert.strictEqual(matchesKey("\x1bOD", "left"), true);
			assert.strictEqual(matchesKey("\x1bOH", "home"), true);
			assert.strictEqual(matchesKey("\x1bOF", "end"), true);
		});

		it("should match xterm Ctrl-modified viewport navigation", () => {
			assert.strictEqual(matchesKey("\x1b[1;5H", "ctrl+home"), true);
			assert.strictEqual(matchesKey("\x1b[1;5F", "ctrl+end"), true);
			assert.strictEqual(matchesKey("\x1b[5;5~", "ctrl+pageUp"), true);
			assert.strictEqual(matchesKey("\x1b[6;5~", "ctrl+pageDown"), true);
			assert.strictEqual(parseKey("\x1b[1;5H"), "ctrl+home");
			assert.strictEqual(parseKey("\x1b[1;5F"), "ctrl+end");
			assert.strictEqual(parseKey("\x1b[5;5~"), "ctrl+pageUp");
			assert.strictEqual(parseKey("\x1b[6;5~"), "ctrl+pageDown");
		});

		it("should match legacy function keys and clear", () => {
			assert.strictEqual(matchesKey("\x1bOP", "f1"), true);
			assert.strictEqual(matchesKey("\x1b[24~", "f12"), true);
			assert.strictEqual(matchesKey("\x1b[E", "clear"), true);
		});

		it("should match Kitty function keys F1-F12 with and without modifiers", () => {
			assert.strictEqual(matchesKey("\x1b[P", "f1"), true);
			assert.strictEqual(matchesKey("\x1b[Q", "f2"), true);
			assert.strictEqual(matchesKey("\x1b[13~", "f3"), true);
			assert.strictEqual(matchesKey("\x1b[S", "f4"), true);
			assert.strictEqual(matchesKey("\x1b[1;5P", "ctrl+f1"), true);
			assert.strictEqual(matchesKey("\x1b[1;5P", "f1"), false);
			assert.strictEqual(matchesKey("\x1b[1;2S", "shift+f4"), true);
			assert.strictEqual(matchesKey("\x1b[15;5~", "ctrl+f5"), true);
			assert.strictEqual(matchesKey("\x1b[24;3~", "alt+f12"), true);
			assert.strictEqual(matchesKey("\x1b[15;1:2~", "f5"), true);
			assert.strictEqual(parseKey("\x1b[P"), "f1");
			assert.strictEqual(parseKey("\x1b[1;5P"), "ctrl+f1");
			assert.strictEqual(parseKey("\x1b[13~"), "f3");
			assert.strictEqual(parseKey("\x1b[21;2~"), "shift+f10");
			assert.strictEqual(parseKey("\x1b[1;5R"), undefined);
			assert.strictEqual(isKeyRelease("\x1b[1;1:3P"), true);
			assert.strictEqual(isKeyRepeat("\x1b[1;1:2S"), true);
		});

		it("should match alt+arrows", () => {
			assert.strictEqual(matchesKey("\x1bp", "alt+up"), true);
			assert.strictEqual(matchesKey("\x1bp", "up"), false);
		});

		it("should match rxvt modifier sequences", () => {
			assert.strictEqual(matchesKey("\x1b[a", "shift+up"), true);
			assert.strictEqual(matchesKey("\x1bOa", "ctrl+up"), true);
			assert.strictEqual(matchesKey("\x1b[2$", "shift+insert"), true);
			assert.strictEqual(matchesKey("\x1b[2^", "ctrl+insert"), true);
			assert.strictEqual(matchesKey("\x1b[7$", "shift+home"), true);
		});
	});
});

describe("decodeKittyPrintable", () => {
	it("ignores unmapped Kitty functional keys such as F13-F35", () => {
		assert.strictEqual(decodeKittyPrintable("\x1b[57376u"), undefined);
		assert.strictEqual(decodeKittyPrintable("\x1b[57398;2u"), undefined);
		assert.strictEqual(decodePrintableKey("\x1b[57382u"), undefined);
	});

	it("should decode Kitty keypad functional keys to printable characters", () => {
		assert.strictEqual(decodeKittyPrintable("\x1b[57399u"), "0");
		assert.strictEqual(decodeKittyPrintable("\x1b[57400u"), "1");
		assert.strictEqual(decodeKittyPrintable("\x1b[57409u"), ".");
		assert.strictEqual(decodeKittyPrintable("\x1b[57410u"), "/");
		assert.strictEqual(decodeKittyPrintable("\x1b[57411u"), "*");
		assert.strictEqual(decodeKittyPrintable("\x1b[57412u"), "-");
		assert.strictEqual(decodeKittyPrintable("\x1b[57413u"), "+");
		assert.strictEqual(decodeKittyPrintable("\x1b[57415u"), "=");
		assert.strictEqual(decodeKittyPrintable("\x1b[57416u"), ",");
		assert.strictEqual(decodeKittyPrintable("\x1b[57417u"), undefined);
	});
});

describe("decodePrintableKey", () => {
	it("should decode printable xterm modifyOtherKeys sequences", () => {
		assert.strictEqual(decodePrintableKey("\x1b[27;2;69~"), "E");
		assert.strictEqual(decodePrintableKey("\x1b[27;2;196~"), "Ä");
		assert.strictEqual(decodePrintableKey("\x1b[27;2;32~"), " ");
		assert.strictEqual(decodePrintableKey("\x1b[27;2;13~"), undefined);
		assert.strictEqual(decodePrintableKey("\x1b[27;6;69~"), undefined);
	});

	// #12727
	it("should reject DEL (Shift+Backspace) and C1 control codepoints", () => {
		assert.strictEqual(decodePrintableKey("\x1b[27;2;127~"), undefined);
		assert.strictEqual(decodePrintableKey("\x1b[127;2u"), undefined);
		assert.strictEqual(decodeKittyPrintable("\x1b[127;2u"), undefined);
		assert.strictEqual(decodeKittyPrintable("\x1b[127u"), undefined);
		assert.strictEqual(decodePrintableKey("\x1b[27;2;128~"), undefined);
		assert.strictEqual(decodePrintableKey("\x1b[159u"), undefined);
		assert.strictEqual(decodePrintableKey("\x1b[126u"), "~");
		assert.strictEqual(decodePrintableKey("\x1b[160u"), "\u00a0");
	});
});

describe("parseKey", () => {
	describe("Kitty protocol with alternate keys", () => {
		it("should return Latin key name when base layout key is present", () => {
			setKittyProtocolActive(true);
			// Cyrillic ctrl+с with base layout 'c'
			const cyrillicCtrlC = "\x1b[1089::99;5u";
			assert.strictEqual(parseKey(cyrillicCtrlC), "ctrl+c");
			setKittyProtocolActive(false);
		});

		it("should prefer codepoint for Latin letters when base layout differs", () => {
			setKittyProtocolActive(true);
			// Dvorak Ctrl+K reports codepoint 'k' (107) and base layout 'v' (118)
			const dvorakCtrlK = "\x1b[107::118;5u";
			assert.strictEqual(parseKey(dvorakCtrlK), "ctrl+k");
			setKittyProtocolActive(false);
		});

		it("should prefer codepoint for symbol keys when base layout differs", () => {
			setKittyProtocolActive(true);
			// Dvorak Ctrl+/ reports codepoint '/' (47) and base layout '[' (91)
			const dvorakCtrlSlash = "\x1b[47::91;5u";
			assert.strictEqual(parseKey(dvorakCtrlSlash), "ctrl+/");
			setKittyProtocolActive(false);
		});

		it("should return key name from codepoint when no base layout", () => {
			setKittyProtocolActive(true);
			const latinCtrlC = "\x1b[99;5u";
			assert.strictEqual(parseKey(latinCtrlC), "ctrl+c");
			setKittyProtocolActive(false);
		});

		it("should parse shifted uppercase CSI-u letters as shift+letter", () => {
			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\x1b[69;2u", "shift+e"), true);
			assert.strictEqual(parseKey("\x1b[69;2u"), "shift+e");
			setKittyProtocolActive(false);
		});

		it("should ignore Kitty CSI-u with unsupported modifiers", () => {
			setKittyProtocolActive(true);
			assert.strictEqual(parseKey("\x1b[99;17u"), undefined);
			setKittyProtocolActive(false);
		});
	});

	describe("Legacy key parsing", () => {
		it("should parse legacy Ctrl+letter", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(parseKey("\x03"), "ctrl+c");
			assert.strictEqual(parseKey("\x04"), "ctrl+d");
		});

		it("should parse special keys", () => {
			assert.strictEqual(parseKey("\x1b"), "escape");
			assert.strictEqual(parseKey("\t"), "tab");
			assert.strictEqual(parseKey("\r"), "enter");
			assert.strictEqual(parseKey("\n"), "enter");
			assert.strictEqual(parseKey("\x00"), "ctrl+space");
			assert.strictEqual(parseKey(" "), "space");
			assert.strictEqual(parseKey("1"), "1");
			assert.strictEqual(matchesKey("1", "1"), true);
			assert.strictEqual(parseKey("+"), "+");
			assert.strictEqual(matchesKey("+", "+"), true);
		});

		it("should parse arrow keys", () => {
			assert.strictEqual(parseKey("\x1b[A"), "up");
			assert.strictEqual(parseKey("\x1b[B"), "down");
			assert.strictEqual(parseKey("\x1b[C"), "right");
			assert.strictEqual(parseKey("\x1b[D"), "left");
		});

		it("should parse SS3 arrows and home/end", () => {
			assert.strictEqual(parseKey("\x1bOA"), "up");
			assert.strictEqual(parseKey("\x1bOB"), "down");
			assert.strictEqual(parseKey("\x1bOC"), "right");
			assert.strictEqual(parseKey("\x1bOD"), "left");
			assert.strictEqual(parseKey("\x1bOH"), "home");
			assert.strictEqual(parseKey("\x1bOF"), "end");
		});

		it("should parse legacy function and modifier sequences", () => {
			assert.strictEqual(parseKey("\x1bOP"), "f1");
			assert.strictEqual(parseKey("\x1b[24~"), "f12");
			assert.strictEqual(parseKey("\x1b[E"), "clear");
			assert.strictEqual(parseKey("\x1b[2^"), "ctrl+insert");
			assert.strictEqual(parseKey("\x1bp"), "alt+up");
		});

		it("should parse double bracket pageUp", () => {
			assert.strictEqual(parseKey("\x1b[[5~"), "pageUp");
		});
	});
});

// #9549: slicing splits standalone characters without Intl.Segmenter; clusters must stay intact.
describe("grapheme slicing", () => {
	it("slices box drawing, arrows and CJK by cell", () => {
		const line = "│ a → 中文 ✓ │";
		assert.deepStrictEqual(sliceWithWidth(line, 0, 6, true), { text: "│ a → ", width: 6 });
		assert.deepStrictEqual(sliceWithWidth(line, 6, 4, true), { text: "中文", width: 4 });
		assert.deepStrictEqual(sliceWithWidth(line, 7, 3, true), { text: "文", width: 2 });
		assert.deepStrictEqual(getGraphemeCellRange(line, 7), { start: 6, end: 8 });
	});

	it("keeps clusters that join standalone characters", () => {
		// A ZWJ joins the heart to the preceding emoji; the combining accent joins its base letter.
		const family = "x👨\u200d❤y";
		assert.strictEqual(sliceWithWidth(family, 1, 2, true).text, "👨\u200d❤");
		const accented = "→e\u0301→";
		assert.deepStrictEqual(sliceWithWidth(accented, 1, 1, true), { text: "e\u0301", width: 1 });
		assert.deepStrictEqual(getGraphemeCellRange(accented, 2), { start: 2, end: 3 });
	});

	// #6665: Greek and Cyrillic are standalone, except the Cyrillic combining marks U+0483..U+0489.
	it("slices Greek and Cyrillic by cell and keeps Cyrillic combining marks on their base", () => {
		assert.deepStrictEqual(sliceWithWidth("привет αβγ", 2, 6, true), { text: "ивет α", width: 6 });
		const titlo = "→ж\u0483→";
		assert.deepStrictEqual(sliceWithWidth(titlo, 1, 1, true), { text: "ж\u0483", width: 1 });
		assert.deepStrictEqual(getGraphemeCellRange(titlo, 2), { start: 2, end: 3 });
	});

	// #6665: wrapping, truncation and overlay compositing use the same split as slicing.
	it("wraps, truncates and composites without splitting clusters", () => {
		assert.deepStrictEqual(wrapTextWithAnsi("привет мир", 6), ["привет", "мир"]);
		assert.deepStrictEqual(wrapTextWithAnsi("ае\u0301бвгд", 3), ["ае\u0301б", "вгд"]);
		assert.strictEqual(truncateToWidth("Ελληνικά κείμενο", 8, "…"), "Ελληνικ\x1b[0m…\x1b[0m");
		assert.strictEqual(truncateToWidth("ж\u0483ж\u0483ж\u0483", 2, ""), "ж\u0483ж\u0483\x1b[0m");
		const segments = extractSegments("абв\u0301гдежз", 2, 5, 3, true);
		assert.deepStrictEqual(segments, { before: "аб", beforeWidth: 2, after: "ежз", afterWidth: 3 });
		assert.strictEqual(extractSegments("абв\u0301гд", 3, 4, 2, true).before, "абв\u0301");
	});
});

class FullViewportContent implements Component {
	render(width: number): string[] {
		return ["base 0", "base 1", "base 2"].map((line) => line.padEnd(width));
	}

	invalidate(): void {}
}

class CapturingVirtualTerminal extends VirtualTerminal {
	private output = "";

	override write(data: string): void {
		this.output += data;
		super.write(data);
	}

	getOutput(): string {
		return this.output;
	}
}

class TabStatusOverlay implements Component {
	render(): string[] {
		return ["\tX"];
	}

	invalidate(): void {}
}

describe("tab width accounting", () => {
	it("keeps slice helper widths consistent with visible width", () => {
		const text = "out 192M\t.pi/skill-tests/results-ha";
		const slice = sliceWithWidth(text, 0, 10, true);

		assert.strictEqual(slice.text, "out 192M");
		assert.strictEqual(slice.width, 8);
		assert.strictEqual(visibleWidth(slice.text), slice.width);
	});

	it("does not carry cursor markers into later slices", () => {
		// Regression for #9332: APC markers are positional metadata, not persistent style.
		const line = `ab${CURSOR_MARKER}cdefghij`;

		assert.deepStrictEqual(sliceWithWidth(line, 4, 2, true), { text: "ef", width: 2 });
		assert.deepStrictEqual(sliceWithWidth(line, 6, 4, true), { text: "ghij", width: 4 });
	});

	it("continues to carry persistent styling into later slices", () => {
		// Regression for #9332: excluding APC must not disable persistent SGR styling.
		const line = "\x1b[31mabcdefghij\x1b[0m";

		assert.deepStrictEqual(sliceWithWidth(line, 4, 2, true), { text: "\x1b[31mef", width: 2 });
	});

	it("keeps overlay segment widths consistent with visible width", () => {
		const text = "out 192M\t.pi/skill-tests/results-ha";
		const segments = extractSegments(text, 10, 13, 10, true);

		assert.strictEqual(segments.before, "out 192M");
		assert.strictEqual(segments.beforeWidth, 8);
		assert.strictEqual(visibleWidth(segments.before), segments.beforeWidth);

		const tabFits = extractSegments(text, 11, 13, 10, true);
		assert.strictEqual(tabFits.before, "out 192M\t");
		assert.strictEqual(tabFits.beforeWidth, 11);
		assert.strictEqual(visibleWidth(tabFits.before), tabFits.beforeWidth);
	});

	it("keeps tabs inside terminal control sequences byte-identical", () => {
		const controlSequences = [
			"\x1b]8;;https://example.test/a\tb\x07",
			"\x1b]0;window\ttitle\x1b\\",
			"\x1b_payload\tdata\x1b\\",
		];

		for (const controlSequence of controlSequences) {
			assert.strictEqual(normalizeTerminalOutput(`${controlSequence}label\ttext`), `${controlSequence}label   text`);
		}
	});

	it("keeps tab-containing overlays on one physical terminal row", async () => {
		const terminal = new CapturingVirtualTerminal(16, 3);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.addChild(new FullViewportContent());
		tui.showOverlay(new TabStatusOverlay(), { width: 4, row: 1, col: 4 });
		tui.start();

		try {
			await terminal.waitForRender();
			assert.deepStrictEqual(terminal.getViewport(), ["base 0          ", "base   X        ", "base 2          "]);
			assert.ok(!terminal.getOutput().includes("\t"));
		} finally {
			tui.stop();
		}
	});
});

describe("UndoStack", () => {
	it("returns detached snapshots, most recent first", () => {
		const stack = new UndoStack<{ lines: string[] }>();
		const state = { lines: ["a"] };
		stack.push(state);
		state.lines.push("b");
		stack.push(state);

		assert.deepStrictEqual(stack.pop(), { lines: ["a", "b"] });
		assert.deepStrictEqual(stack.pop(), { lines: ["a"] });
		assert.strictEqual(stack.pop(), undefined);
	});

	it("keeps at most the limit, dropping the oldest snapshots", () => {
		const stack = new UndoStack<number>();
		for (let step = 0; step < UNDO_STACK_LIMIT + 5; step++) stack.push(step);

		assert.strictEqual(stack.length, UNDO_STACK_LIMIT);
		assert.strictEqual(stack.pop(), UNDO_STACK_LIMIT + 4);
		let oldest: number | undefined;
		for (let snapshot = stack.pop(); snapshot !== undefined; snapshot = stack.pop()) oldest = snapshot;
		assert.strictEqual(oldest, 5);
	});
});

describe("visibleWidth", () => {
	it("measures styled ASCII without counting escape sequences", () => {
		assert.strictEqual(visibleWidth("\x1b[38;5;4mhello\x1b[39m world"), 11);
		assert.strictEqual(visibleWidth("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), 4);
		assert.strictEqual(visibleWidth("\x1b]133;A\x1b\\prompt"), 6);
		assert.strictEqual(visibleWidth("\x1b_pi:c\x07cursor"), 6);
	});

	it("counts tabs as three columns in styled text", () => {
		assert.strictEqual(visibleWidth("\x1b[1ma\tb\x1b[22m"), 5);
	});

	it("measures styled non-ASCII text", () => {
		assert.strictEqual(visibleWidth("\x1b[31m日本\x1b[39m ok"), 7);
		assert.strictEqual(visibleWidth("\x1b[31m─→\x1b[39m"), 2);
	});

	it("treats unterminated escape sequences as zero-width control characters", () => {
		assert.strictEqual(visibleWidth("\x1b[31"), 3);
		assert.strictEqual(visibleWidth("a\x1b"), 1);
	});
});

describe("visibleWidth of framed lines", () => {
	it("measures distinct framed rows without grapheme segmentation", () => {
		// Regression for #12869: framed transcripts exceed the whole-line width cache.
		const segment = vi.spyOn(getGraphemeSegmenter(), "segment");
		for (let i = 0; i < 1024; i++) {
			assert.strictEqual(visibleWidth(`\x1b[31m│ row ${String(i).padStart(4, "0")} │\x1b[0m`), 12);
		}
		assert.strictEqual(segment.mock.calls.length, 0);
	});

	it("measures distinct rows with standalone non-ASCII text without grapheme segmentation", () => {
		// #12869: one non-box character (é, →, CJK) must not send the whole line to Intl.Segmenter.
		const segment = vi.spyOn(getGraphemeSegmenter(), "segment");
		for (let i = 0; i < 1024; i++) {
			assert.strictEqual(visibleWidth(`\x1b[31m│ café → 日本 ${String(i).padStart(4, "0")} │\x1b[0m`), 20);
		}
		assert.strictEqual(segment.mock.calls.length, 0);
	});

	it("counts every box drawing and block element as one column", () => {
		let blocks = "";
		for (let code = 0x2500; code <= 0x259f; code++) blocks += String.fromCharCode(code);
		assert.strictEqual(visibleWidth(blocks), 160);
		assert.strictEqual(visibleWidth("╭─╮\t█░"), 8);
		assert.strictEqual(visibleWidth("\x1b]8;;https://example.com\x07│link│\x1b]8;;\x07"), 6);
	});

	it("keeps complex graphemes on the Unicode width path", () => {
		assert.strictEqual(visibleWidth("│\u0301│"), 2);
		assert.strictEqual(visibleWidth("─\u093e"), 2);
		assert.strictEqual(visibleWidth("│日本│"), 6);
		assert.strictEqual(visibleWidth("│👩‍💻│"), 4);
		assert.strictEqual(visibleWidth("│❤️│"), 4);
		assert.strictEqual(visibleWidth("café e\u0301 →"), 8);
	});
});

describe("wrapTextWithAnsi", () => {
	describe("underline styling", () => {
		it("should not apply underline style before the styled text", () => {
			const underlineOn = "\x1b[4m";
			const underlineOff = "\x1b[24m";
			const url = "https://example.com/very/long/path/that/will/wrap";
			const text = `read this thread ${underlineOn}${url}${underlineOff}`;

			const wrapped = wrapTextWithAnsi(text, 40);

			// First line should NOT contain underline code - it's just "read this thread"
			assert.strictEqual(wrapped[0], "read this thread");

			// Second line should start with underline, have URL content
			assert.strictEqual(wrapped[1].startsWith(underlineOn), true);
			assert.ok(wrapped[1].includes("https://"));
		});

		it("should not have whitespace before underline reset code", () => {
			const underlineOn = "\x1b[4m";
			const underlineOff = "\x1b[24m";
			const textWithUnderlinedTrailingSpace = `${underlineOn}underlined text here ${underlineOff}more`;

			const wrapped = wrapTextWithAnsi(textWithUnderlinedTrailingSpace, 18);

			assert.ok(!wrapped[0].includes(` ${underlineOff}`));
		});

		it("should not bleed underline to padding - each line should end with reset for underline only", () => {
			const underlineOn = "\x1b[4m";
			const underlineOff = "\x1b[24m";
			const url = "https://example.com/very/long/path/that/will/definitely/wrap";
			const text = `prefix ${underlineOn}${url}${underlineOff} suffix`;

			const wrapped = wrapTextWithAnsi(text, 30);

			// Middle lines (with underlined content) should end with underline-off, not full reset
			// Line 1 and 2 contain underlined URL parts
			for (let i = 1; i < wrapped.length - 1; i++) {
				const line = wrapped[i];
				if (line.includes(underlineOn)) {
					// Should end with underline off, NOT full reset
					assert.strictEqual(line.endsWith(underlineOff), true);
					assert.strictEqual(line.endsWith("\x1b[0m"), false);
				}
			}
		});
	});

	// #10925
	describe("styled words at the wrap boundary", () => {
		it("keeps the closing code on the wrapped line and drops the following space", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("aaaa \x1b[1mbold\x1b[22m next word", 9), [
				"aaaa \x1b[1mbold\x1b[22m",
				"next word",
			]);
		});

		it("does not re-open a style closed by the dropped space", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("aaaa \x1b[31mred\x1b[39m  next", 8), [
				"aaaa \x1b[31mred\x1b[39m",
				"next",
			]);
		});

		it("does not exceed width for styled whitespace wider than the line", () => {
			for (const text of [
				`\x1b[41m${" ".repeat(20)}\x1b[0m`,
				`ab\x1b[41m${" ".repeat(20)}\x1b[49mcd`,
				`\x1b[33m${" ".repeat(20)}x\x1b[39m`,
			]) {
				for (const line of wrapTextWithAnsi(text, 10)) {
					assert.ok(visibleWidth(line) <= 10, JSON.stringify(line));
				}
			}
		});

		it("trims trailing spaces before the line-end reset when a long word follows", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("aaa\x1b[9m    abcdefghij\x1b[29m", 9), [
				"aaa\x1b[9m\x1b[29m",
				"\x1b[9mabcdefghi\x1b[29m",
				"\x1b[9mj\x1b[29m",
			]);
		});

		it("resets strikethrough at line end and restores it on the next line", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("aaaa \x1b[9mstrike me\x1b[29m next", 12), [
				"aaaa \x1b[9mstrike\x1b[29m",
				"\x1b[9mme\x1b[29m next",
			]);
		});

		it("preserves background when resetting strikethrough at line end", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("\x1b[41;9mstrike me\x1b[0m", 6), [
				"\x1b[41;9mstrike\x1b[29m",
				"\x1b[9;41mme\x1b[0m",
			]);
		});
	});

	describe("background color preservation", () => {
		it("should preserve background color across wrapped lines without full reset", () => {
			const bgBlue = "\x1b[44m";
			const reset = "\x1b[0m";
			const text = `${bgBlue}hello world this is blue background text${reset}`;

			const wrapped = wrapTextWithAnsi(text, 15);

			// Each line should have background color
			for (const line of wrapped) {
				assert.ok(line.includes(bgBlue));
			}

			// Middle lines should NOT end with full reset (kills background for padding)
			for (let i = 0; i < wrapped.length - 1; i++) {
				assert.strictEqual(wrapped[i].endsWith("\x1b[0m"), false);
			}
		});

		it("should reset underline but preserve background when wrapping underlined text inside background", () => {
			const underlineOn = "\x1b[4m";
			const underlineOff = "\x1b[24m";
			const reset = "\x1b[0m";

			const text = `\x1b[41mprefix ${underlineOn}UNDERLINED_CONTENT_THAT_WRAPS${underlineOff} suffix${reset}`;

			const wrapped = wrapTextWithAnsi(text, 20);

			// All lines should have background color 41 (either as \x1b[41m or combined like \x1b[4;41m)
			for (const line of wrapped) {
				const hasBgColor = line.includes("[41m") || line.includes(";41m") || line.includes("[41;");
				assert.ok(hasBgColor);
			}

			// Lines with underlined content should use underline-off at end, not full reset
			for (let i = 0; i < wrapped.length - 1; i++) {
				const line = wrapped[i];
				// If this line has underline on, it should end with underline off (not full reset)
				if (
					(line.includes("[4m") || line.includes("[4;") || line.includes(";4m")) &&
					!line.includes(underlineOff)
				) {
					assert.strictEqual(line.endsWith(underlineOff), true);
					assert.strictEqual(line.endsWith("\x1b[0m"), false);
				}
			}
		});
	});

	describe("basic wrapping", () => {
		it("should handle LF, CRLF, and CR line endings", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("first\nsecond\r\nthird\rfourth", 80), [
				"first",
				"second",
				"third",
				"fourth",
			]);
		});

		it("should preserve ANSI state across CRLF and CR line endings", () => {
			const red = "\x1b[31m";
			const reset = "\x1b[0m";

			assert.deepStrictEqual(wrapTextWithAnsi(`${red}first\r\nsecond\rthird${reset}`, 80), [
				`${red}first`,
				`${red}second`,
				`${red}third${reset}`,
			]);
		});

		it("should wrap plain text correctly", () => {
			const text = "hello world this is a test";
			const wrapped = wrapTextWithAnsi(text, 10);

			assert.ok(wrapped.length > 1);
			for (const line of wrapped) {
				assert.ok(visibleWidth(line) <= 10);
			}
		});

		it("should break CJK runs at grapheme boundaries after Latin text", () => {
			const text = "This is an example 中文汉字测试段落内容中文汉字测试段落内容.";
			const wrapped = wrapTextWithAnsi(text, 40);

			assert.deepStrictEqual(wrapped, ["This is an example 中文汉字测试段落内容", "中文汉字测试段落内容."]);
			for (const line of wrapped) {
				assert.ok(visibleWidth(line) <= 40);
			}
		});

		it("should preserve color codes when wrapping CJK runs", () => {
			const red = "\x1b[31m";
			const reset = "\x1b[0m";
			const text = `${red}This is an example 中文汉字测试段落内容中文汉字测试段落内容.${reset}`;
			const wrapped = wrapTextWithAnsi(text, 40);

			assert.strictEqual(wrapped.length, 2);
			assert.strictEqual(wrapped[0], `${red}This is an example 中文汉字测试段落内容`);
			assert.strictEqual(wrapped[1], `${red}中文汉字测试段落内容.${reset}`);
			for (const line of wrapped) {
				assert.ok(visibleWidth(line) <= 40);
			}
		});

		it("should ignore OSC 133 semantic markers in visible width", () => {
			const text = "\x1b]133;A\x07hello\x1b]133;B\x07";
			assert.strictEqual(visibleWidth(text), 5);
		});

		it("should ignore OSC sequences terminated with ST in visible width", () => {
			const text = "\x1b]133;A\x1b\\hello\x1b]133;B\x1b\\";
			assert.strictEqual(visibleWidth(text), 5);
		});

		it("should treat isolated regional indicators as width 2", () => {
			assert.strictEqual(visibleWidth("🇨"), 2);
			assert.strictEqual(visibleWidth("🇨🇳"), 2);
		});

		it("should truncate trailing whitespace that exceeds width", () => {
			const twoSpacesWrappedToWidth1 = wrapTextWithAnsi("  ", 1);
			assert.ok(visibleWidth(twoSpacesWrappedToWidth1[0]) <= 1);
		});

		it("should preserve color codes across wraps", () => {
			const red = "\x1b[31m";
			const reset = "\x1b[0m";
			const text = `${red}hello world this is red${reset}`;

			const wrapped = wrapTextWithAnsi(text, 10);

			// Each continuation line should start with red code
			for (let i = 1; i < wrapped.length; i++) {
				assert.strictEqual(wrapped[i].startsWith(red), true);
			}

			// Middle lines should not end with full reset
			for (let i = 0; i < wrapped.length - 1; i++) {
				assert.strictEqual(wrapped[i].endsWith("\x1b[0m"), false);
			}
		});
	});
});

describe("wrapTextWithAnsi with OSC 8 hyperlinks", () => {
	it("re-emits OSC 8 open at the start of continuation lines", () => {
		// A hyperlink whose text is long enough to wrap
		const url = "https://example.com";
		// OSC 8 open + text that is 10 visible chars + OSC 8 close
		const input = `\x1b]8;;${url}\x1b\\0123456789\x1b]8;;\x1b\\`;
		const lines = wrapTextWithAnsi(input, 6);

		// Every line that contains visible text from inside the hyperlink
		// should start with the OSC 8 open sequence (or be preceded by it).
		for (const line of lines) {
			// If the line has visible content it must begin with the OSC 8 re-open
			// OR it is the line where the close appeared with no following content.
			const stripped = line.replace(/\x1b\]8;;[^\x1b\x07]*\x1b\\/g, "").replace(/\x1b\[[0-9;]*m/g, "");
			if (stripped.trim().length > 0) {
				assert.ok(
					line.startsWith(`\x1b]8;;${url}\x1b\\`) || line.includes(`\x1b]8;;${url}\x1b\\`),
					`Line "${line}" has visible text but no OSC 8 re-open`,
				);
			}
		}
	});

	it("closes OSC 8 before each line break", () => {
		const url = "https://example.com";
		const input = `\x1b]8;;${url}\x1b\\0123456789\x1b]8;;\x1b\\`;
		const lines = wrapTextWithAnsi(input, 6);

		for (let i = 0; i < lines.length - 1; i++) {
			const line = lines[i];
			// Every non-final line that is inside a hyperlink should end with the close
			if (line.includes(`\x1b]8;;${url}\x1b\\`)) {
				assert.ok(
					line.endsWith("\x1b]8;;\x1b\\"),
					`Non-final line "${line}" is inside a hyperlink but does not close it`,
				);
			}
		}
	});

	it("preserves BEL terminators when wrapping OAuth-style hyperlinks", () => {
		const url = `https://example.com/oauth/${"a".repeat(32)}`;
		const input = `\x1b]8;;${url}\x07${url}\x1b]8;;\x07`;
		const lines = wrapTextWithAnsi(input, 20);

		assert.ok(lines.length > 1);
		for (const line of lines) {
			assert.ok(line.includes(`\x1b]8;;${url}\x07`), `Line "${line}" does not reopen the hyperlink with BEL`);
			assert.ok(!line.includes(`\x1b]8;;${url}\x1b\\`), `Line "${line}" reopens the hyperlink with ST`);
		}
		for (const line of lines.slice(0, -1)) {
			assert.ok(line.endsWith("\x1b]8;;\x07"), `Line "${line}" does not close the hyperlink with BEL`);
		}
	});

	it("does not emit OSC 8 sequences on lines that are outside the hyperlink", () => {
		const url = "https://example.com";
		const input = `before \x1b]8;;${url}\x1b\\link\x1b]8;;\x1b\\ after`;
		const lines = wrapTextWithAnsi(input, 80);

		// With width 80 everything fits on one line; there should be exactly one
		// OSC 8 open and one OSC 8 close.
		assert.strictEqual(lines.length, 1);
		const openCount = (lines[0].match(/\x1b\]8;;https:[^\x1b]+\x1b\\/g) ?? []).length;
		const closeCount = (lines[0].match(/\x1b\]8;;\x1b\\/g) ?? []).length;
		assert.strictEqual(openCount, 1);
		assert.strictEqual(closeCount, 1);
	});
});

describe("KeybindingsManager", () => {
	it("binds Ctrl+J as a default newline alias", () => {
		const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);

		assert.deepStrictEqual(keybindings.getKeys("tui.input.newLine"), ["shift+enter", "ctrl+j"]);
		assert.strictEqual(keybindings.matches("\n", "tui.input.newLine"), true);
		assert.strictEqual(keybindings.matches("\x1b[106;5u", "tui.input.newLine"), true);
	});

	it("binds modified and unmodified editor viewport navigation", () => {
		const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);

		assert.deepStrictEqual(keybindings.getKeys("tui.editor.cursorLineStart"), ["home", "ctrl+a"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.cursorLineEnd"), ["end", "ctrl+e"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.pageUp"), ["pageUp", "ctrl+pageUp"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.pageDown"), ["pageDown", "ctrl+pageDown"]);
	});

	it("leaves dedicated prompt history navigation unbound by default", () => {
		const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);

		assert.deepStrictEqual(keybindings.getKeys("tui.editor.historyPrevious"), []);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.historyNext"), []);
	});

	it("binds unmodified terminal viewport shortcuts to alternate-screen navigation", () => {
		const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);

		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.pageUp"), ["pageUp"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.pageDown"), ["pageDown"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.halfPageUp"), []);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.halfPageDown"), []);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.lineUp"), []);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.lineDown"), []);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.previousPrompt"), ["ctrl+shift+up", "ctrl+up"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.nextPrompt"), ["ctrl+shift+down", "ctrl+down"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.search"), ["ctrl+shift+f"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.searchNext"), ["enter", "ctrl+g"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.searchPrevious"), ["shift+enter", "ctrl+shift+g"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.searchClose"), ["escape"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.top"), ["ctrl+home"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.bottom"), ["ctrl+end"]);
	});

	it("does not evict selector confirm when input submit is rebound", () => {
		const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.input.submit": ["enter", "ctrl+enter"],
		});

		assert.deepStrictEqual(keybindings.getKeys("tui.input.submit"), ["enter", "ctrl+enter"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.select.confirm"), ["enter"]);
	});

	it("does not evict cursor bindings when another action reuses the same key", () => {
		const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.select.up": ["up", "ctrl+p"],
		});

		assert.deepStrictEqual(keybindings.getKeys("tui.select.up"), ["up", "ctrl+p"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.cursorUp"), ["up"]);
	});

	it("still reports direct user binding conflicts without evicting defaults", () => {
		const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.input.submit": "ctrl+x",
			"tui.select.confirm": "ctrl+x",
		});

		assert.deepStrictEqual(keybindings.getConflicts(), [
			{
				key: "ctrl+x",
				keybindings: ["tui.input.submit", "tui.select.confirm"],
			},
		]);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.cursorLeft"), ["left", "ctrl+b"]);
	});
});

function decodeMessage(sequence: string): string | undefined {
	const message = /:msg=([A-Za-z0-9+/=]*)/.exec(sequence)?.[1];
	return message === undefined ? undefined : Buffer.from(message, "base64").toString("utf8");
}

// #10607
describe("formatProgramStatus", () => {
	it("encodes state, app, kind, and a base64 message", () => {
		assert.equal(
			formatProgramStatus({ state: "blocked", app: "pi", kind: "permission", message: "Allow bash?" }),
			`\x1b]7501;state=blocked:app=pi:kind=permission:msg=${Buffer.from("Allow bash?").toString("base64")}\x1b\\`,
		);
		assert.equal(formatProgramStatus({ state: "clear" }), "\x1b]7501;state=clear\x1b\\");
	});

	it("omits kind outside blocked, invalid app names, and empty messages", () => {
		assert.equal(
			formatProgramStatus({ state: "working", app: "my app", kind: "auth", message: " \n " }),
			"\x1b]7501;state=working\x1b\\",
		);
		assert.match(formatProgramStatus({ state: "idle", app: "a".repeat(32) }), /:app=a{32}\x1b/);
		assert.doesNotMatch(formatProgramStatus({ state: "idle", app: "a".repeat(33) }), /app=/);
	});

	it("replaces control characters, which make terminals discard the report", () => {
		const sequence = formatProgramStatus({ state: "error", message: "first\nsecond\x1b[31m\u009bthird\t" });
		assert.equal(decodeMessage(sequence), "first second [31m third");
	});

	it("cuts long messages at a UTF-8 boundary within the spec limits", () => {
		const sequence = formatProgramStatus({ state: "working", app: "pi", message: "é".repeat(2000) });
		const message = decodeMessage(sequence)!;
		assert.equal(message, "é".repeat(1024));
		assert.ok(Buffer.byteLength(message) <= 2048);
		assert.ok(sequence.length <= 4096);
	});
});

describe("isProgramStatusReply", () => {
	it("accepts the query echo with either terminator and future pairs", () => {
		assert.equal(isProgramStatusReply("\x1b]7501;?\x1b\\"), true);
		assert.equal(isProgramStatusReply("\x1b]7501;?\x07"), true);
		assert.equal(isProgramStatusReply("\x1b]7501;?version=2\x1b\\"), true);
		assert.equal(isProgramStatusReply("\x1b]7501;state=idle\x1b\\"), false);
		assert.equal(isProgramStatusReply("\x1b]11;rgb:0000/0000/0000\x07"), false);
	});
});

describe("W3 adopted keybinding defaults and residual hooks", () => {
	it("exposes the 5262a58d defaults for changed bindings", () => {
		const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);

		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.top"), ["ctrl+home"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.bottom"), ["ctrl+end"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.previousPrompt"), ["ctrl+shift+up", "ctrl+up"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.altScreen.nextPrompt"), ["ctrl+shift+down", "ctrl+down"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.cursorLineStart"), ["home", "ctrl+a"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.cursorLineEnd"), ["end", "ctrl+e"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.deleteCharBackward"), [
			"backspace",
			"shift+backspace",
		]);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.deleteCharForward"), [
			"delete",
			"shift+delete",
			"ctrl+d",
		]);
		assert.deepStrictEqual(keybindings.getKeys("tui.select.up"), ["up"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.select.down"), ["down"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.select.pageUp"), ["pageUp"]);
		assert.deepStrictEqual(keybindings.getKeys("tui.select.pageDown"), ["pageDown"]);
	});

	it("maps selection page keys and clamps the resulting index", () => {
		const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);

		assert.strictEqual(getSelectPageIndex(keybindings, "\x1b[5~", 5, 10, 3), 2);
		assert.strictEqual(getSelectPageIndex(keybindings, "\x1b[6~", 8, 10, 3), 9);
		assert.strictEqual(getSelectPageIndex(keybindings, "\x1b[6~", 0, 0, 3), 0);
		assert.strictEqual(getSelectPageIndex(keybindings, "x", 5, 10, 3), undefined);
	});

	it("keeps L024 legacy Ctrl+/ matching alongside distinct kitty and modifyOtherKeys forms", () => {
		assert.strictEqual(matchesKey("\x1f", "ctrl+/"), true);
		assert.strictEqual(matchesKey("\x1f", "ctrl+-"), true);
		assert.strictEqual(matchesKey("\x1b[47;5u", "ctrl+/"), true);
		assert.strictEqual(matchesKey("\x1b[27;5;47~", "ctrl+/"), true);
	});
});

describe("L006 public utility surface and target leaf exports", () => {
	it("keeps every product-facing utility export", () => {
		const functions = [
			"applyBackgroundToLine",
			"extractAnsiCode",
			"extractSegments",
			"getGraphemeSegmenter",
			"getOsc8LinkAtColumn",
			"getWordSegmenter",
			"isPunctuationChar",
			"isWhitespaceChar",
			"normalizeTerminalOutput",
			"sliceByColumn",
			"sliceWithWidth",
			"stripTerminalSequences",
			"truncateToWidth",
			"visibleWidth",
			"wrapTextWithAnsi",
		] as const;
		for (const name of functions) {
			assert.strictEqual(typeof enginePublic[name], "function", name);
		}
		assert.ok(enginePublic.cjkBreakRegex instanceof RegExp);
		assert.ok(enginePublic.PUNCTUATION_REGEX instanceof RegExp);
		assert.strictEqual(typeof enginePublic.decodePrintableKey, "function");
	});

	it("retains target leaf exports including the pin additions", () => {
		assert.strictEqual(typeof flattenLines, "function");
		assert.strictEqual(typeof replaceControlCharacters, "function");
		assert.strictEqual(typeof getActiveBackgroundAnsi, "function");
		assert.ok(cjkPunctuationRegex instanceof RegExp);
		assert.ok(autocompleteSeparatorRegex instanceof RegExp);
		assert.ok(autocompleteBoundaryRegex instanceof RegExp);
	});

	it("L024 changes only rawCtrlChar matching for legacy Ctrl+/", () => {
		assert.strictEqual(parseKey("\x1f"), "ctrl+-");
		assert.strictEqual(matchesKey("\x1f", "ctrl+/"), true);
	});

	it("W12 barrel preserves local exports and public layout mouse precedence", () => {
		// Public explicitly re-exports the local L011 layout event shape, which must win over
		// the target tui.ts TuiMouseEvent re-exported by index.ts via export-star.
		const publicMouse: PublicTuiMouseEvent = { action: "press", button: "primary", x: 3, y: 4 };
		const layoutMouse: LayoutTuiMouseEvent = publicMouse;
		assert.deepStrictEqual(layoutMouse, { action: "press", button: "primary", x: 3, y: 4 });

		const snapshot: EditorStateSnapshot = {
			schemaVersion: 1,
			text: "",
			cursor: 0,
			pastes: [],
			pasteCounter: 0,
		};
		assert.strictEqual(snapshot.schemaVersion, 1);
		assert.strictEqual(typeof enginePublic.parseOscColorResponse, "function");
		assert.strictEqual(typeof enginePublic.parseOsc11BackgroundColor, "function");

		// Target barrel additions reach product code through both index.ts and public.ts.
		for (const name of [
			"setCapabilityOverrides",
			"setCapabilities",
			"resetCapabilitiesCache",
			"getSelectPageIndex",
			"TuiAltScreen",
			"renderFakeCursor",
			"formatProgramStatus",
			"encodeITerm2",
			"renderImage",
		] as const) {
			assert.strictEqual(typeof enginePublic[name], "function", name);
		}
	});
});
