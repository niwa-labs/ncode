import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, it, test, vi } from "vitest";
import { CombinedAutocompleteProvider } from "../../src/tui/engine/autocomplete.js";
import { Input } from "../../src/tui/engine/components/input.js";
import { SelectList } from "../../src/tui/engine/components/select-list.js";
import { SettingsList, type SettingsListTheme } from "../../src/tui/engine/components/settings-list.js";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
} from "../../src/tui/engine/keybindings.js";
import { stripTerminalSequences, visibleWidth } from "../../src/tui/engine/utils.js";

// Ported from Pi 5262a58d packages/tui/test for the W10 engine modules:
// autocomplete.ts, components/input.ts, components/select-list.ts and
// components/settings-list.ts, plus focused guards for the local hooks these
// files carry (L008 input/select-list, L016/L030/L032/L053 autocomplete).

const testRoot = mkdtempSync(join(tmpdir(), "pi-autocomplete-base-"));
writeFileSync(join(testRoot, "base.txt"), "x");
afterAll(() => rmSync(testRoot, { recursive: true, force: true }));

const resolveFdPath = (): string | null => {
	const command = process.platform === "win32" ? "where" : "which";
	const result = spawnSync(command, ["fd"], { encoding: "utf-8" });
	if (result.status !== 0 || !result.stdout) {
		return null;
	}

	const firstLine = result.stdout.split(/\r?\n/).find(Boolean);
	return firstLine ? firstLine.trim() : null;
};

type FolderStructure = {
	dirs?: string[];
	files?: Record<string, string>;
};

const setupFolder = (baseDir: string, structure: FolderStructure = {}): void => {
	const dirs = structure.dirs ?? [];
	const files = structure.files ?? {};

	dirs.forEach((dir) => {
		mkdirSync(join(baseDir, dir), { recursive: true });
	});
	Object.entries(files).forEach(([filePath, contents]) => {
		const fullPath = join(baseDir, filePath);
		mkdirSync(dirname(fullPath), { recursive: true });
		writeFileSync(fullPath, contents);
	});
};

const fdPath = resolveFdPath();
const isFdInstalled = Boolean(fdPath);

const requireFdPath = (): string => {
	if (!fdPath) {
		throw new Error("fd is not available");
	}
	return fdPath;
};

const getSuggestions = (
	provider: CombinedAutocompleteProvider,
	lines: string[],
	cursorLine: number,
	cursorCol: number,
	force: boolean = false,
) => provider.getSuggestions(lines, cursorLine, cursorCol, { signal: new AbortController().signal, force });

describe("CombinedAutocompleteProvider", () => {
	describe("extractPathPrefix", () => {
		it("extracts / from 'hey /' when forced", async () => {
			const provider = new CombinedAutocompleteProvider([], testRoot);
			const lines = [`hey ${testRoot}/`];
			const cursorLine = 0;
			const cursorCol = lines[0]!.length;

			const result = await getSuggestions(provider, lines, cursorLine, cursorCol, true);

			assert.notEqual(result, null, "Should return suggestions for root directory");
			if (result) {
				assert.strictEqual(result.prefix, `${testRoot}/`, "Prefix should be the absolute directory");
			}
		});

		it("extracts /A from '/A' when forced", async () => {
			const provider = new CombinedAutocompleteProvider([], testRoot);
			const lines = [`${testRoot}/base`];
			const cursorLine = 0;
			const cursorCol = lines[0]!.length;

			const result = await getSuggestions(provider, lines, cursorLine, cursorCol, true);

			assert.notEqual(result, null, "Should return suggestions for an absolute path");
			assert.strictEqual(result!.prefix, `${testRoot}/base`, "Prefix should be the absolute path");
		});

		it("does not trigger for slash commands", async () => {
			const provider = new CombinedAutocompleteProvider([], testRoot);
			const lines = [`${testRoot}/model`];
			const cursorLine = 0;
			const cursorCol = lines[0]!.length;

			const result = await getSuggestions(provider, lines, cursorLine, cursorCol, true);

			assert.strictEqual(result, null, "Should not trigger for slash commands");
		});

		it("triggers for absolute paths after slash command argument", async () => {
			const provider = new CombinedAutocompleteProvider([], testRoot);
			const lines = [`/command ${testRoot}/`];
			const cursorLine = 0;
			const cursorCol = lines[0]!.length;

			const result = await getSuggestions(provider, lines, cursorLine, cursorCol, true);

			assert.notEqual(result, null, "Should trigger for absolute paths in command arguments");
			if (result) {
				assert.strictEqual(result.prefix, `${testRoot}/`, "Prefix should be the absolute directory");
			}
		});
	});

	describe.skipIf(!isFdInstalled)("fd @ file suggestions", () => {
		let rootDir = "";
		let baseDir = "";
		let outsideDir = "";

		beforeEach(() => {
			rootDir = mkdtempSync(join(tmpdir(), "pi-autocomplete-root-"));
			baseDir = join(rootDir, "cwd");
			outsideDir = join(rootDir, "outside");
			mkdirSync(baseDir, { recursive: true });
			mkdirSync(outsideDir, { recursive: true });
		});

		afterEach(() => {
			rmSync(rootDir, { recursive: true, force: true });
		});

		test("returns all files and folders for empty @ query", async () => {
			setupFolder(baseDir, {
				dirs: ["src"],
				files: {
					"README.md": "readme",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value).sort();
			assert.deepStrictEqual(values, ["@README.md", "@src/"].sort());
		});

		// #12758: the Editor keeps an item's trigger out of the text, so models never see the `@`
		test("marks the @ of file search items as their trigger", async () => {
			setupFolder(baseDir, { files: { "src/main.ts": "x", "@types/global.d.ts": "x" } });
			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			for (const [line, value] of [
				["@mai", "@src/main.ts"],
				["@sr", "@src/"],
				["@ty", "@@types/"],
			] as const) {
				const result = await getSuggestions(provider, [line], 0, line.length);
				const item = result?.items.find((entry) => entry.value === value);
				assert.strictEqual(item?.trigger, "@", line);
			}
			const tab = await getSuggestions(provider, ["src/ma"], 0, 6, true);
			assert.deepStrictEqual(tab?.items, [{ value: "src/main.ts", label: "main.ts" }]);
		});

		// #12758: without its `@`, a completed path must not read as a shell command at the start of a prompt
		test("inserts @ paths starting with ! as ./ paths", async () => {
			setupFolder(baseDir, { dirs: ["!bin"], files: { "!date": "x" } });
			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const result = await getSuggestions(provider, ["@!"], 0, 2);
			const values = result?.items.map((item) => item.value).sort();
			assert.deepStrictEqual(values, ["@./!bin/", "@./!date"]);
			const tab = await getSuggestions(provider, ["!da"], 0, 3, true);
			assert.deepStrictEqual(
				tab?.items.map((item) => item.value),
				["!date"],
				"plain path completion is unchanged",
			);
		});

		test("recognizes @ after CJK punctuation without consuming the preceding text", async () => {
			setupFolder(baseDir, { files: { "README.md": "readme" } });
			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			for (const before of ["查看，", "\u3000", ..."，．：；！？（）［］｛｝“”‘’…—。、「」『』《》【】"]) {
				for (const force of [false, true]) {
					const line = `${before}@REA`;
					const result = await getSuggestions(provider, [line], 0, line.length, force);
					assert.ok(result, line);
					assert.strictEqual(result.prefix, "@REA");
					assert.deepStrictEqual(
						result.items.map((item) => item.value),
						["@README.md"],
					);
					const applied = provider.applyCompletion([line], 0, line.length, result.items[0]!, result.prefix);
					assert.strictEqual(applied.lines[0], `${before}@README.md `);
					assert.strictEqual(applied.cursorCol, applied.lines[0]!.length);
				}
			}
		});

		test("recognizes @ after opening wrappers like ( and backticks", async () => {
			setupFolder(baseDir, { files: { "README.md": "readme" } });
			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			for (const before of ["(", "see (", "[", "`", "<", "{"]) {
				const line = `${before}@REA`;
				const result = await getSuggestions(provider, [line], 0, line.length);
				assert.ok(result, line);
				assert.strictEqual(result.prefix, "@REA");
				const applied = provider.applyCompletion([line], 0, line.length, result.items[0]!, result.prefix);
				assert.strictEqual(applied.lines[0], `${before}@README.md `);
			}
			const embedded = "foo(@REA";
			assert.strictEqual(await getSuggestions(provider, [embedded], 0, embedded.length), null);
		});

		test("preserves CJK characters and embedded @ in attachment paths", async () => {
			setupFolder(baseDir, {
				files: { "文档/说明.md": "text", "文档@备份/说明.md": "backup" },
			});
			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			for (const before of ["", "查看，"]) {
				for (const directory of ["文档", "文档@备份"]) {
					const prefix = `@${directory}/说`;
					const line = before + prefix;
					const result = await getSuggestions(provider, [line], 0, line.length);
					assert.ok(result, line);
					assert.strictEqual(result.prefix, prefix);
					assert.deepStrictEqual(
						result.items.map((item) => item.value),
						[`@${directory}/说明.md`],
					);
				}
			}
		});

		test("completes quoted CJK attachments after prose without losing path segments or quotes", async () => {
			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			for (const separator of [" ", "\u3000", "，", "。"]) {
				const directory = `我的${separator}文档`;
				setupFolder(baseDir, {
					files: { [`${directory}/说明.md`]: "text", "文档/说明.md": "not the quoted path" },
				});
				const line = `查看：@"${directory}/说"后文`;
				const cursorCol = line.indexOf('"后文');
				const result = await getSuggestions(provider, [line], 0, cursorCol);
				assert.ok(result);
				assert.strictEqual(result.prefix, `@"${directory}/说`);
				assert.deepStrictEqual(
					result.items.map((item) => item.value),
					[`@"${directory}/说明.md"`],
				);
				const applied = provider.applyCompletion([line], 0, cursorCol, result.items[0]!, result.prefix);
				assert.strictEqual(applied.lines[0], `查看：@"${directory}/说明.md" 后文`);
				assert.strictEqual(applied.cursorCol, `查看：@"${directory}/说明.md" `.length);
			}
		});

		test("does not interpret email addresses or @ after ASCII or CJK letters as attachment prefixes", async () => {
			setupFolder(baseDir, { files: { "README.md": "readme", "example.com": "text" } });
			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			for (const before of ["user", "查看", "あ", "カ", "한", "ㄅ", "𠮷", "か\u3099", "禰\u{e0100}", "々", "Ａ"]) {
				for (const name of ["REA", "example.com"]) {
					const line = `${before}@${name}`;
					assert.strictEqual(await getSuggestions(provider, [line], 0, line.length), null, line);
				}
			}
		});

		test("matches file with extension in query", async () => {
			setupFolder(baseDir, {
				files: {
					"file.txt": "content",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@file.txt";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value);
			assert.ok(values?.includes("@file.txt"));
		});

		// #10972
		test("matches regex metacharacters in queries literally", async () => {
			setupFolder(baseDir, {
				files: {
					"pages/[id].tsx": "x",
					"pages/index.tsx": "x",
					"pages/(group).ts": "x",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			for (const [line, expected] of [
				["@pages/[", "@pages/[id].tsx"],
				["@pages/(", "@pages/(group).ts"],
				["@[id", "@pages/[id].tsx"],
			] as const) {
				const result = await getSuggestions(provider, [line], 0, line.length);
				assert.deepStrictEqual(
					result?.items.map((item) => item.value),
					[expected],
					line,
				);
			}
		});

		// #12719
		test("matches leading-hyphen queries literally without treating them as fd flags", async () => {
			setupFolder(baseDir, {
				dirs: [".git"],
				files: {
					".gitignore": "ignored-u.txt\nignored--no-ignore.txt\n",
					"ignored-u.txt": "ignored",
					"ignored--no-ignore.txt": "ignored",
					"user-test.ts": "x",
					"src/-config.ts": "x",
					"-top.ts": "x",
					"flag-u.ts": "x",
					"flag--no-ignore.ts": "x",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			for (const [line, expected] of [
				["@-test", "@user-test.ts"],
				["@src/-config", "@src/-config.ts"],
				["@-top", "@-top.ts"],
				["@-u", "@flag-u.ts"],
				["@--no-ignore", "@flag--no-ignore.ts"],
			] as const) {
				const result = await getSuggestions(provider, [line], 0, line.length);
				assert.deepStrictEqual(
					result?.items.map((item) => item.value),
					[expected],
					line,
				);
			}
		});

		test("filters are case insensitive", async () => {
			setupFolder(baseDir, {
				dirs: ["src"],
				files: {
					"README.md": "readme",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@re";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value).sort();
			assert.deepStrictEqual(values, ["@README.md"]);
		});

		test("ranks directories before files", async () => {
			setupFolder(baseDir, {
				dirs: ["src"],
				files: {
					"src.txt": "text",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@src";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const firstValue = result?.items[0]?.value;
			const hasSrcFile = result?.items?.some((item) => item.value === "@src.txt");
			assert.strictEqual(firstValue, "@src/");
			assert.ok(hasSrcFile);
		});

		test("returns nested file paths", async () => {
			setupFolder(baseDir, {
				files: {
					"src/index.ts": "export {};\n",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@index";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value);
			assert.ok(values?.includes("@src/index.ts"));
		});

		test("matches deeply nested paths", async () => {
			setupFolder(baseDir, {
				files: {
					"packages/tui/src/autocomplete.ts": "export {};",
					"packages/ai/src/autocomplete.ts": "export {};",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@tui/src/auto";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value);
			assert.ok(values?.includes("@packages/tui/src/autocomplete.ts"));
			assert.ok(!values?.includes("@packages/ai/src/autocomplete.ts"));
		});

		test("matches directory in middle of path with --full-path", async () => {
			setupFolder(baseDir, {
				files: {
					"src/components/Button.tsx": "export {};",
					"src/utils/helpers.ts": "export {};",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@components/";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value);
			assert.ok(values?.includes("@src/components/Button.tsx"));
			assert.ok(!values?.includes("@src/utils/helpers.ts"));
		});

		test("scopes fuzzy search to relative directories and searches recursively", async () => {
			setupFolder(outsideDir, {
				files: {
					"nested/alpha.ts": "export {};",
					"nested/deeper/also-alpha.ts": "export {};",
					"nested/deeper/zzz.ts": "export {};",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@../outside/a";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value);
			assert.ok(values?.includes("@../outside/nested/alpha.ts"));
			assert.ok(values?.includes("@../outside/nested/deeper/also-alpha.ts"));
			assert.ok(!values?.includes("@../outside/nested/deeper/zzz.ts"));
		});

		test("ranks shallower same-score @ matches before deeper matches", async () => {
			setupFolder(baseDir, {
				dirs: ["scope/aaa/venv/lib/python3.12/site-packages/pkg/core/profile", "scope/projects"],
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@scope/pro";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value) ?? [];
			assert.strictEqual(values[0], "@scope/projects/");
			assert.ok(values.includes("@scope/aaa/venv/lib/python3.12/site-packages/pkg/core/profile/"));
		});

		test("includes scoped direct children when recursive @ matches are flooded", async () => {
			const floodedDirs = Array.from(
				{ length: 250 },
				(_, index) =>
					`scope/a${String(index + 1).padStart(3, "0")}/venv/lib/python3.12/site-packages/pkg/core/profile`,
			);
			setupFolder(baseDir, {
				dirs: ["scope/projects", ...floodedDirs],
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@scope/pro";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value) ?? [];
			assert.strictEqual(values[0], "@scope/projects/");
			assert.ok(
				values.some((value) => value.includes("/profile/")),
				"Should keep deep fuzzy matches after direct children",
			);
		});

		test("quotes paths containing whitespace or CJK punctuation for @ suggestions", async () => {
			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			for (const separator of [" ", "\u3000", "，", "。"]) {
				const directory = `my${separator}folder`;
				setupFolder(baseDir, { files: { [`${directory}/test.txt`]: "content" } });
				const line = "@my";
				const result = await getSuggestions(provider, [line], 0, line.length);
				assert.ok(result);
				const item = result.items.find((entry) => entry.value === `@"${directory}/"`);
				assert.ok(item, directory);
				const applied = provider.applyCompletion([line], 0, line.length, item, result.prefix);
				const continued = await getSuggestions(provider, applied.lines, 0, applied.cursorCol);
				assert.strictEqual(continued?.prefix, `@"${directory}/`);
				assert.ok(continued?.items.some((entry) => entry.value === `@"${directory}/test.txt"`));
			}
		});

		test("includes hidden paths but excludes .git", async () => {
			setupFolder(baseDir, {
				dirs: [".pi", ".github", ".git"],
				files: {
					".pi/config.json": "{}",
					".github/workflows/ci.yml": "name: ci",
					".git/config": "[core]",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value) ?? [];
			assert.ok(values.includes("@.pi/"));
			assert.ok(values.includes("@.github/"));
			assert.ok(!values.some((value) => value === "@.git" || value.startsWith("@.git/")));
		});

		test("follows symlinked directories for fuzzy @ search", async () => {
			setupFolder(baseDir, {
				files: {
					"dir/some_file.txt": "real",
				},
			});
			setupFolder(outsideDir, {
				files: {
					"some_file.txt": "symlinked",
				},
			});
			symlinkSync("../outside", join(baseDir, "symlinked_dir"));

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@some";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value) ?? [];
			assert.ok(values.includes("@dir/some_file.txt"));
			assert.ok(values.includes("@symlinked_dir/some_file.txt"));
		});

		test("returns symlinked directories when matching their name", async () => {
			setupFolder(outsideDir, {
				files: {
					"nested/file.txt": "symlinked",
				},
			});
			symlinkSync("../outside", join(baseDir, "symlinked_dir"));

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@symlinked";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value) ?? [];
			assert.ok(values.includes("@symlinked_dir/"));
		});

		test("returns symlinked files without requiring type l", async () => {
			setupFolder(baseDir, {
				files: {
					"original.txt": "content",
				},
			});
			const linkPath = join(baseDir, "link.txt");
			symlinkSync("original.txt", linkPath);

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = "@link";
			const result = await getSuggestions(provider, [line], 0, line.length);

			const values = result?.items.map((item) => item.value) ?? [];
			assert.ok(values.includes("@link.txt"));
		});

		test("returns the same @ suggestions when the cwd path contains the query", async () => {
			const normalBaseDir = join(rootDir, "cwd-normal");
			const queryInPathBaseDir = join(rootDir, "cwd-plan-repro");
			mkdirSync(normalBaseDir, { recursive: true });
			mkdirSync(queryInPathBaseDir, { recursive: true });

			const structure = {
				dirs: ["packages/coding-agent/examples/extensions/plan-mode"],
				files: {
					"packages/coding-agent/examples/extensions/plan-mode/README.md": "readme",
					"packages/tui/docs/plan.md": "plan",
				},
			};
			setupFolder(normalBaseDir, structure);
			setupFolder(queryInPathBaseDir, structure);

			const query = "@plan";
			const normalProvider = new CombinedAutocompleteProvider([], normalBaseDir, requireFdPath());
			const queryInPathProvider = new CombinedAutocompleteProvider([], queryInPathBaseDir, requireFdPath());

			const normalResult = await getSuggestions(normalProvider, [query], 0, query.length);
			const queryInPathResult = await getSuggestions(queryInPathProvider, [query], 0, query.length);

			const normalize = (result: Awaited<ReturnType<typeof getSuggestions>>) =>
				(result?.items ?? []).map((item) => `${item.label} :: ${item.description ?? ""}`).sort();

			assert.deepStrictEqual(normalize(queryInPathResult), normalize(normalResult));
			assert.ok(
				normalize(normalResult).includes("plan-mode/ :: packages/coding-agent/examples/extensions/plan-mode"),
			);
			assert.ok(normalize(normalResult).includes("plan.md :: packages/tui/docs/plan.md"));
		});

		test("continues autocomplete inside quoted @ paths", async () => {
			setupFolder(baseDir, {
				files: {
					"my folder/test.txt": "content",
					"my folder/other.txt": "content",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = '@"my folder/"';
			const result = await getSuggestions(provider, [line], 0, line.length - 1);

			assert.notEqual(result, null, "Should return suggestions for quoted folder path");
			const values = result?.items.map((item) => item.value);
			assert.ok(values?.includes('@"my folder/test.txt"'));
			assert.ok(values?.includes('@"my folder/other.txt"'));
		});

		test("applies quoted @ completion without duplicating closing quote", async () => {
			setupFolder(baseDir, {
				files: {
					"my folder/test.txt": "content",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, requireFdPath());
			const line = '@"my folder/te"';
			const cursorCol = line.length - 1;
			const result = await getSuggestions(provider, [line], 0, cursorCol);

			assert.notEqual(result, null, "Should return suggestions for quoted @ path");
			const item = result?.items.find((entry) => entry.value === '@"my folder/test.txt"');
			assert.ok(item, "Should find test.txt suggestion");

			const applied = provider.applyCompletion([line], 0, cursorCol, item!, result!.prefix);
			assert.strictEqual(applied.lines[0], '@"my folder/test.txt" ');
		});
	});

	describe.skipIf(process.platform === "win32")("fd @ file invocation arguments", () => {
		let rootDir = "";
		let baseDir = "";
		let stubFdPath = "";
		let argvLogPath = "";

		beforeEach(() => {
			rootDir = mkdtempSync(join(tmpdir(), "pi-autocomplete-fd-args-"));
			baseDir = join(rootDir, "repo");
			mkdirSync(baseDir, { recursive: true });
			argvLogPath = join(rootDir, "argv.jsonl");
			const scriptPath = join(rootDir, "fake-fd.mjs");
			writeFileSync(
				scriptPath,
				`import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`,
			);
			stubFdPath = join(rootDir, "fake-fd");
			writeFileSync(
				stubFdPath,
				`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
			);
			chmodSync(stubFdPath, 0o755);
		});

		afterEach(() => {
			rmSync(rootDir, { recursive: true, force: true });
		});

		const readInvocations = (): string[][] =>
			readFileSync(argvLogPath, "utf-8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as string[]);

		// #12758: without its `@`, a file directly under `/` must not read as a slash command
		test("quotes @ paths of files directly under /", async () => {
			const listingPath = join(rootDir, "fake-fd-listing");
			writeFileSync(listingPath, "#!/bin/sh\necho export\n");
			chmodSync(listingPath, 0o755);
			const provider = new CombinedAutocompleteProvider([], baseDir, listingPath);
			const result = await getSuggestions(provider, ["@/ex"], 0, 4);
			assert.deepStrictEqual(
				result?.items.map((item) => item.value),
				['@"/export"'],
			);
		});

		// #12719
		test("passes -- before the fd query pattern so leading hyphens are not parsed as flags", async () => {
			setupFolder(baseDir, {
				files: {
					"src/-config.ts": "x",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir, stubFdPath);
			for (const [line, expectedPattern] of [
				["@-test", "-test"],
				["@src/-config", "-config"],
				["@-u", "-u"],
				["@--no-ignore", "--no-ignore"],
			] as const) {
				writeFileSync(argvLogPath, "");
				await getSuggestions(provider, [line], 0, line.length);
				const invocations = readInvocations();
				assert.ok(invocations.length > 0, `expected fd to be invoked for ${line}`);
				for (const args of invocations) {
					assert.deepStrictEqual(args.slice(-2), ["--", expectedPattern], `${line}: ${JSON.stringify(args)}`);
				}
			}
		});

		test("omits -- when the @ query is empty", async () => {
			const provider = new CombinedAutocompleteProvider([], baseDir, stubFdPath);
			writeFileSync(argvLogPath, "");
			await getSuggestions(provider, ["@"], 0, 1);
			const invocations = readInvocations();
			assert.ok(invocations.length > 0, "expected fd to be invoked for empty @ query");
			for (const args of invocations) {
				assert.ok(!args.includes("--"), `did not expect -- for empty query: ${JSON.stringify(args)}`);
			}
		});
	});

	describe("dot-slash path completion", () => {
		let baseDir = "";

		beforeEach(() => {
			baseDir = mkdtempSync(join(tmpdir(), "pi-autocomplete-"));
		});

		afterEach(() => {
			rmSync(baseDir, { recursive: true, force: true });
		});

		test("completes Chinese path prefixes after whitespace or CJK punctuation on Tab", async () => {
			setupFolder(baseDir, { files: { "说明.md": "file", "文档/说明.md": "nested file" } });
			const provider = new CombinedAutocompleteProvider([], baseDir);
			const completions = [
				{ prefix: "说", value: "说明.md" },
				{ prefix: "文", value: "文档/" },
				{ prefix: "文档/说", value: "文档/说明.md" },
				{ prefix: "./文档/说", value: "./文档/说明.md" },
			];
			if (process.platform !== "win32") {
				completions.push({ prefix: `${baseDir}/文档/说`, value: `${baseDir}/文档/说明.md` });
			}
			for (const separator of " \t\u3000\u00a0，：；。！？（「《") {
				for (const { prefix, value } of completions) {
					const before = `查看𠮷${separator}`;
					const line = `${before}${prefix} 后文`;
					const cursorCol = before.length + prefix.length;
					const result = await getSuggestions(provider, [line], 0, cursorCol, true);
					assert.ok(result, line);
					assert.strictEqual(result.prefix, prefix);
					assert.deepStrictEqual(
						result.items.map((item) => item.value),
						[value],
					);
					const applied = provider.applyCompletion([line], 0, cursorCol, result.items[0]!, result.prefix);
					assert.strictEqual(applied.lines[0], `${before}${value} 后文`);
					assert.strictEqual(applied.cursorCol, before.length + value.length);
				}
			}
		});

		test("treats unquoted separators as boundaries even when a matching literal path exists", async () => {
			setupFolder(baseDir, { files: { "归档/说明.md": "other" } });
			const provider = new CombinedAutocompleteProvider([], baseDir);
			for (const separator of [" ", "\u3000", "，", "。"]) {
				const directory = `资料${separator}归档`;
				setupFolder(baseDir, { files: { [`${directory}/说明.md`]: "archive" } });
				for (const marker of ["", "@"]) {
					const line = `${marker}${directory}/说`;
					const result = await getSuggestions(provider, [line], 0, line.length, true);
					assert.ok(result, line);
					assert.strictEqual(result.prefix, "归档/说");
					assert.deepStrictEqual(
						result.items.map((item) => item.value),
						["归档/说明.md"],
					);
				}
				const quoted = `查看，"${directory}/说"后文`;
				const cursorCol = quoted.indexOf('"后文');
				const result = await getSuggestions(provider, [quoted], 0, cursorCol, true);
				assert.ok(result);
				assert.strictEqual(result.prefix, `"${directory}/说`);
				assert.deepStrictEqual(
					result.items.map((item) => item.value),
					[`"${directory}/说明.md"`],
				);
				const applied = provider.applyCompletion([quoted], 0, cursorCol, result.items[0]!, result.prefix);
				assert.strictEqual(applied.lines[0], `查看，"${directory}/说明.md"后文`);
				const missing = `查看，"不存在${separator}归档/说`;
				assert.strictEqual(await getSuggestions(provider, [missing], 0, missing.length, true), null);
			}
		});

		test("handles an empty prefix after whitespace or CJK punctuation consistently", async () => {
			setupFolder(baseDir, { files: { "说明.md": "text" } });
			const provider = new CombinedAutocompleteProvider([], baseDir);
			for (const separator of [" ", "\t", "\u3000", "，", "。"]) {
				for (const force of [false, true]) {
					const line = `查看${separator}`;
					const result = await getSuggestions(provider, [line], 0, line.length, force);
					assert.ok(result, line);
					assert.strictEqual(result.prefix, "");
					assert.deepStrictEqual(
						result.items.map((item) => item.value),
						["说明.md"],
					);
				}
			}
			assert.strictEqual(await getSuggestions(provider, [""], 0, 0), null);
		});

		test("completes paths after opening wrappers like ( [ { < and backticks", async () => {
			setupFolder(baseDir, { files: { "src/main.ts": "x" } });
			const provider = new CombinedAutocompleteProvider([], baseDir);
			for (const wrapper of ["(", "[", "{", "<", "`", "((", "(`"]) {
				for (const prefix of ["src/ma", "./src/ma"]) {
					const before = `see ${wrapper}`;
					const line = `${before}${prefix}`;
					const result = await getSuggestions(provider, [line], 0, line.length, true);
					assert.ok(result, line);
					assert.strictEqual(result.prefix, prefix);
					const value = prefix.replace("src/ma", "src/main.ts");
					assert.deepStrictEqual(
						result.items.map((item) => item.value),
						[value],
					);
					const applied = provider.applyCompletion([line], 0, line.length, result.items[0]!, result.prefix);
					assert.strictEqual(applied.lines[0], `${before}${value}`);
				}
			}
		});

		test("completes quoted paths after opening wrappers", async () => {
			setupFolder(baseDir, { files: { "my dir/main.ts": "x" } });
			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = 'see ("my dir/ma';
			const result = await getSuggestions(provider, [line], 0, line.length, true);
			assert.ok(result);
			assert.strictEqual(result.prefix, '"my dir/ma');
			assert.deepStrictEqual(
				result.items.map((item) => item.value),
				['"my dir/main.ts"'],
			);
		});

		test("keeps wrappers that are closed inside the path", async () => {
			setupFolder(baseDir, { files: { "[slug]/page.tsx": "x", "(group)/layout.tsx": "x" } });
			const provider = new CombinedAutocompleteProvider([], baseDir);
			for (const [prefix, value] of [
				["[slug]/pa", "[slug]/page.tsx"],
				["(group)/la", "(group)/layout.tsx"],
				["./[slug]/pa", "./[slug]/page.tsx"],
			]) {
				const line = `see ${prefix}`;
				const result = await getSuggestions(provider, [line], 0, line.length, true);
				assert.ok(result, line);
				assert.strictEqual(result.prefix, prefix);
				assert.deepStrictEqual(
					result.items.map((item) => item.value),
					[value],
				);
			}
		});

		test("preserves CJK characters in unprefixed Tab completions", async () => {
			setupFolder(baseDir, { files: { "文档/说明.md": "text" } });
			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = "文档/说";
			const result = await getSuggestions(provider, [line], 0, line.length, true);
			assert.ok(result);
			assert.strictEqual(result.prefix, line);
			assert.deepStrictEqual(
				result.items.map((item) => item.value),
				["文档/说明.md"],
			);
		});

		test("preserves ./ prefix when completing paths", async () => {
			setupFolder(baseDir, {
				files: {
					"update.sh": "#!/bin/bash",
					"utils.ts": "export {};",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = "./up";
			const result = await getSuggestions(provider, [line], 0, line.length, true);

			assert.notEqual(result, null, "Should return suggestions for ./ path");
			const values = result?.items.map((item) => item.value);
			assert.ok(values?.includes("./update.sh"), `Expected ./update.sh in ${JSON.stringify(values)}`);
		});

		test("preserves ./ prefix for directory completions", async () => {
			setupFolder(baseDir, {
				dirs: ["src"],
				files: {
					"src/index.ts": "export {};",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = "./sr";
			const result = await getSuggestions(provider, [line], 0, line.length, true);

			assert.notEqual(result, null, "Should return suggestions for ./ directory path");
			const values = result?.items.map((item) => item.value);
			assert.ok(values?.includes("./src/"), `Expected ./src/ in ${JSON.stringify(values)}`);
		});
	});

	describe("quoted path completion", () => {
		let baseDir = "";

		beforeEach(() => {
			baseDir = mkdtempSync(join(tmpdir(), "pi-autocomplete-"));
		});

		afterEach(() => {
			rmSync(baseDir, { recursive: true, force: true });
		});

		test("quotes paths containing whitespace or CJK punctuation for direct completion", async () => {
			const provider = new CombinedAutocompleteProvider([], baseDir);
			for (const separator of [" ", "\u3000", "，", "。"]) {
				const directory = `my${separator}folder`;
				setupFolder(baseDir, { files: { [`${directory}/test.txt`]: "content" } });
				const line = "my";
				const result = await getSuggestions(provider, [line], 0, line.length, true);
				assert.ok(result);
				const item = result.items.find((entry) => entry.value === `"${directory}/"`);
				assert.ok(item, directory);
				const applied = provider.applyCompletion([line], 0, line.length, item, result.prefix);
				const continued = await getSuggestions(provider, applied.lines, 0, applied.cursorCol, true);
				assert.strictEqual(continued?.prefix, `"${directory}/`);
				assert.deepStrictEqual(
					continued?.items.map((entry) => entry.value),
					[`"${directory}/test.txt"`],
				);
			}
		});

		test("keeps quoted directories before files", async () => {
			setupFolder(baseDir, { dirs: ["z folder", "z，folder"], files: { "a.txt": "text" } });
			const provider = new CombinedAutocompleteProvider([], baseDir);
			const result = await getSuggestions(provider, [""], 0, 0, true);
			assert.ok(result);
			assert.deepStrictEqual(
				result.items.map((item) => item.label.endsWith("/")),
				[true, true, false],
			);
		});

		test("continues completion inside quoted paths", async () => {
			setupFolder(baseDir, {
				files: {
					"my folder/test.txt": "content",
					"my folder/other.txt": "content",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = '"my folder/"';
			const result = await getSuggestions(provider, [line], 0, line.length - 1, true);

			assert.notEqual(result, null, "Should return suggestions for quoted folder path");
			const values = result?.items.map((item) => item.value);
			assert.ok(values?.includes('"my folder/test.txt"'));
			assert.ok(values?.includes('"my folder/other.txt"'));
		});

		test("applies quoted completion without duplicating closing quote", async () => {
			setupFolder(baseDir, {
				files: {
					"my folder/test.txt": "content",
				},
			});

			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = '"my folder/te"';
			const cursorCol = line.length - 1;
			const result = await getSuggestions(provider, [line], 0, cursorCol, true);

			assert.notEqual(result, null, "Should return suggestions for quoted path");
			const item = result?.items.find((entry) => entry.value === '"my folder/test.txt"');
			assert.ok(item, "Should find test.txt suggestion");

			const applied = provider.applyCompletion([line], 0, cursorCol, item!, result!.prefix);
			assert.strictEqual(applied.lines[0], '"my folder/test.txt"');
		});
	});
});

describe("Input component", () => {
	it("submits value including backslash on Enter", () => {
		const input = new Input();
		let submitted: string | undefined;

		input.onSubmit = (value) => {
			submitted = value;
		};

		// Type hello, then backslash, then Enter
		input.handleInput("h");
		input.handleInput("e");
		input.handleInput("l");
		input.handleInput("l");
		input.handleInput("o");
		input.handleInput("\\");
		input.handleInput("\r");

		// Input is single-line, no backslash+Enter workaround
		assert.strictEqual(submitted, "hello\\");
	});

	it("inserts backslash as regular character", () => {
		const input = new Input();

		input.handleInput("\\");
		input.handleInput("x");

		assert.strictEqual(input.getValue(), "\\x");
	});

	// #12676
	describe("setValue", () => {
		it("puts the cursor after the value, so typing and Backspace continue it", () => {
			const input = new Input();
			input.setValue("son");

			input.handleInput("n");
			input.handleInput("e");
			input.handleInput("t");
			assert.strictEqual(input.getValue(), "sonnet");

			input.handleInput("\x7f"); // Backspace
			assert.strictEqual(input.getValue(), "sonne");
		});

		it("is one undo step, and typing after it starts a new one", () => {
			const input = new Input();
			for (const char of "foo bar") input.handleInput(char);

			input.setValue("");
			input.handleInput("x");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo) removes "x"
			assert.strictEqual(input.getValue(), "");
			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo) restores the value before setValue
			assert.strictEqual(input.getValue(), "foo bar");
		});

		it("ends a kill, so the next kill is a new kill ring entry", () => {
			const input = new Input();
			input.setValue("one two");
			input.handleInput("\x17"); // Ctrl+W kills "two"

			input.setValue("first");
			input.handleInput("\x17"); // Ctrl+W kills "first"
			input.handleInput("\x19"); // Ctrl+Y
			assert.strictEqual(input.getValue(), "first");
		});

		it("ends a yank, so yank-pop after it does nothing", () => {
			const input = new Input();
			input.setValue("one two");
			input.handleInput("\x17"); // Ctrl+W kills "two"
			input.handleInput("\x01"); // Ctrl+A
			input.handleInput("\x0b"); // Ctrl+K kills "one " as a second entry
			input.handleInput("\x19"); // Ctrl+Y yanks "one "

			input.setValue("abcdef");
			input.handleInput("\x1by"); // Alt+Y
			assert.strictEqual(input.getValue(), "abcdef");
		});

		it("puts the cursor after a shorter value that replaces a longer one", () => {
			const input = new Input();
			input.setValue("hello world");
			input.handleInput("\x01"); // Ctrl+A
			input.handleInput("\x1b[C"); // Right arrow

			input.setValue("abc");
			input.handleInput("d");
			assert.strictEqual(input.getValue(), "abcd");
		});
	});

	describe("render", () => {
		it("supports a custom prompt and styled placeholder", () => {
			const input = new Input({
				prompt: "",
				placeholder: "Find transcript",
				placeholderStyle: (text) => `\x1b[2m${text}\x1b[22m`,
			});
			input.focused = true;

			const [empty] = input.render(20);
			assert.ok(empty?.includes("\x1b[2m"));
			assert.strictEqual(stripTerminalSequences(empty ?? "").trimEnd(), "Find transcript");

			input.handleInput("n");
			const [populated] = input.render(20);
			assert.strictEqual(stripTerminalSequences(populated ?? "").trimEnd(), "n");
		});

		it("does not overflow with wide CJK and fullwidth text", () => {
			const width = 93;
			const cases = [
				"가나다라마바사아자차카타파하 한글 텍스트가 터미널 너비를 초과하면 크래시가 발생합니다 이것은 재현용 테스트입니다",
				"これはテスト文章です。日本語のテキストが正しく表示されるかどうかを確認するためのサンプルテキストです。あいうえお",
				"这是一段测试文本，用于验证中文字符在终端中的显示宽度是否被正确计算，如果不正确就会导致用户界面崩溃的问题",
				"ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺ０１２３４５６７８９ａｂｃｄｅｆｇｈｉｊｋｌｍ",
			];
			const cursorPositions = [
				{ label: "start", move: (input: Input) => input.handleInput("\x01") },
				{
					label: "middle",
					move: (input: Input) => {
						for (let i = 0; i < 10; i++) input.handleInput("\x1b[C");
					},
				},
				{ label: "end", move: (input: Input) => input.handleInput("\x05") },
			];

			for (const text of cases) {
				for (const { label, move } of cursorPositions) {
					const input = new Input();
					input.setValue(text);
					input.focused = true;
					move(input);

					const [line] = input.render(width);
					assert.ok(line);
					assert.ok(visibleWidth(line) <= width, `rendered line overflowed for ${text} at ${label}`);
				}
			}
		});

		it("keeps the cursor visible when horizontally scrolling wide text", () => {
			const input = new Input();
			const width = 20;
			const text = "가나다라마바사아자차카타파하";
			input.setValue(text);
			input.focused = true;
			input.handleInput("\x01");
			for (let i = 0; i < 5; i++) input.handleInput("\x1b[C");

			const [line] = input.render(width);
			assert.ok(line);
			assert.ok(visibleWidth(line) <= width);
		});
	});

	describe("Kill ring", () => {
		it("Ctrl+W saves deleted text to kill ring and Ctrl+Y yanks it", () => {
			const input = new Input();

			input.setValue("foo bar baz");
			// Move cursor to end
			input.handleInput("\x05"); // Ctrl+E

			input.handleInput("\x17"); // Ctrl+W - deletes "baz"
			assert.strictEqual(input.getValue(), "foo bar ");

			// Move to beginning and yank
			input.handleInput("\x01"); // Ctrl+A
			input.handleInput("\x19"); // Ctrl+Y
			assert.strictEqual(input.getValue(), "bazfoo bar ");
		});

		it("Ctrl+W preserves ASCII punctuation boundaries", () => {
			const input = new Input();

			input.setValue("foo.bar");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "bar"
			assert.strictEqual(input.getValue(), "foo.");

			input.setValue("foo:bar");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "bar"
			assert.strictEqual(input.getValue(), "foo:");
		});

		it("Ctrl+W handles Unicode word boundaries", () => {
			const input = new Input();

			// "你好世界。你好，世界" segments as: 你好|世界|。|你好|，|世界
			input.setValue("你好世界。你好，世界");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "世界"
			assert.strictEqual(input.getValue(), "你好世界。你好，");
			input.handleInput("\x17"); // Ctrl+W - deletes "，"
			assert.strictEqual(input.getValue(), "你好世界。你好");
			input.handleInput("\x17"); // Ctrl+W - deletes "你好"
			assert.strictEqual(input.getValue(), "你好世界。");
			input.handleInput("\x17"); // Ctrl+W - deletes "。"
			assert.strictEqual(input.getValue(), "你好世界");
			input.handleInput("\x17"); // Ctrl+W - deletes "世界"
			assert.strictEqual(input.getValue(), "你好");
			input.handleInput("\x17"); // Ctrl+W - deletes "你好"
			assert.strictEqual(input.getValue(), "");
		});

		it("Ctrl+U saves deleted text to kill ring", () => {
			const input = new Input();

			input.setValue("hello world");
			// Move cursor to after "hello "
			input.handleInput("\x01"); // Ctrl+A
			for (let i = 0; i < 6; i++) input.handleInput("\x1b[C");

			input.handleInput("\x15"); // Ctrl+U - deletes "hello "
			assert.strictEqual(input.getValue(), "world");

			input.handleInput("\x19"); // Ctrl+Y
			assert.strictEqual(input.getValue(), "hello world");
		});

		it("Ctrl+K saves deleted text to kill ring", () => {
			const input = new Input();

			input.setValue("hello world");
			input.handleInput("\x01"); // Ctrl+A
			input.handleInput("\x0b"); // Ctrl+K - deletes "hello world"

			assert.strictEqual(input.getValue(), "");

			input.handleInput("\x19"); // Ctrl+Y
			assert.strictEqual(input.getValue(), "hello world");
		});

		it("Ctrl+Y does nothing when kill ring is empty", () => {
			const input = new Input();

			input.setValue("test");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x19"); // Ctrl+Y
			assert.strictEqual(input.getValue(), "test");
		});

		it("Alt+Y cycles through kill ring after Ctrl+Y", () => {
			const input = new Input();

			// Create kill ring with multiple entries
			input.setValue("first");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "first"
			input.setValue("second");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "second"
			input.setValue("third");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "third"

			assert.strictEqual(input.getValue(), "");

			input.handleInput("\x19"); // Ctrl+Y - yanks "third"
			assert.strictEqual(input.getValue(), "third");

			input.handleInput("\x1by"); // Alt+Y - cycles to "second"
			assert.strictEqual(input.getValue(), "second");

			input.handleInput("\x1by"); // Alt+Y - cycles to "first"
			assert.strictEqual(input.getValue(), "first");

			input.handleInput("\x1by"); // Alt+Y - cycles back to "third"
			assert.strictEqual(input.getValue(), "third");
		});

		it("Alt+Y does nothing if not preceded by yank", () => {
			const input = new Input();

			input.setValue("test");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "test"
			input.setValue("other");
			input.handleInput("\x05"); // Ctrl+E

			// Type something to break the yank chain
			input.handleInput("x");
			assert.strictEqual(input.getValue(), "otherx");

			input.handleInput("\x1by"); // Alt+Y - should do nothing
			assert.strictEqual(input.getValue(), "otherx");
		});

		it("Alt+Y does nothing if kill ring has one entry", () => {
			const input = new Input();

			input.setValue("only");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "only"

			input.handleInput("\x19"); // Ctrl+Y - yanks "only"
			assert.strictEqual(input.getValue(), "only");

			input.handleInput("\x1by"); // Alt+Y - should do nothing
			assert.strictEqual(input.getValue(), "only");
		});

		it("consecutive Ctrl+W accumulates into one kill ring entry", () => {
			const input = new Input();

			input.setValue("one two three");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "three"
			input.handleInput("\x17"); // Ctrl+W - deletes "two "
			input.handleInput("\x17"); // Ctrl+W - deletes "one "

			assert.strictEqual(input.getValue(), "");

			input.handleInput("\x19"); // Ctrl+Y
			assert.strictEqual(input.getValue(), "one two three");
		});

		it("non-delete actions break kill accumulation", () => {
			const input = new Input();

			input.setValue("foo bar baz");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "baz"
			assert.strictEqual(input.getValue(), "foo bar ");

			input.handleInput("x"); // Typing breaks accumulation
			assert.strictEqual(input.getValue(), "foo bar x");

			input.handleInput("\x17"); // Ctrl+W - deletes "x" (separate entry)
			assert.strictEqual(input.getValue(), "foo bar ");

			input.handleInput("\x19"); // Ctrl+Y - most recent is "x"
			assert.strictEqual(input.getValue(), "foo bar x");

			input.handleInput("\x1by"); // Alt+Y - cycle to "baz"
			assert.strictEqual(input.getValue(), "foo bar baz");
		});

		it("non-yank actions break Alt+Y chain", () => {
			const input = new Input();

			input.setValue("first");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W
			input.setValue("second");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W
			input.setValue("");

			input.handleInput("\x19"); // Ctrl+Y - yanks "second"
			assert.strictEqual(input.getValue(), "second");

			input.handleInput("x"); // Breaks yank chain
			assert.strictEqual(input.getValue(), "secondx");

			input.handleInput("\x1by"); // Alt+Y - should do nothing
			assert.strictEqual(input.getValue(), "secondx");
		});

		it("kill ring rotation persists after cycling", () => {
			const input = new Input();

			input.setValue("first");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // deletes "first"
			input.setValue("second");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // deletes "second"
			input.setValue("third");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // deletes "third"
			input.setValue("");

			input.handleInput("\x19"); // Ctrl+Y - yanks "third"
			input.handleInput("\x1by"); // Alt+Y - cycles to "second"
			assert.strictEqual(input.getValue(), "second");

			// Break chain and start fresh
			input.handleInput("x");
			input.setValue("");

			// New yank should get "second" (now at end after rotation)
			input.handleInput("\x19"); // Ctrl+Y
			assert.strictEqual(input.getValue(), "second");
		});

		it("backward deletions prepend, forward deletions append during accumulation", () => {
			const input = new Input();

			input.setValue("prefix|suffix");
			// Position cursor at "|"
			input.handleInput("\x01"); // Ctrl+A
			for (let i = 0; i < 6; i++) input.handleInput("\x1b[C"); // Move right 6

			input.handleInput("\x0b"); // Ctrl+K - deletes "|suffix" (forward)
			assert.strictEqual(input.getValue(), "prefix");

			input.handleInput("\x19"); // Ctrl+Y
			assert.strictEqual(input.getValue(), "prefix|suffix");
		});

		it("Alt+D deletes word forward and saves to kill ring", () => {
			const input = new Input();

			input.setValue("hello world test");
			input.handleInput("\x01"); // Ctrl+A

			input.handleInput("\x1bd"); // Alt+D - deletes "hello"
			assert.strictEqual(input.getValue(), " world test");

			input.handleInput("\x1bd"); // Alt+D - deletes " world"
			assert.strictEqual(input.getValue(), " test");

			// Yank should get accumulated text
			input.handleInput("\x19"); // Ctrl+Y
			assert.strictEqual(input.getValue(), "hello world test");
		});

		it("Alt+D preserves ASCII punctuation boundaries", () => {
			const input = new Input();

			input.setValue("foo.bar baz");
			input.handleInput("\x01"); // Ctrl+A
			input.handleInput("\x1bd"); // Alt+D - deletes "foo"
			assert.strictEqual(input.getValue(), ".bar baz");
			input.handleInput("\x1bd"); // Alt+D - deletes "."
			assert.strictEqual(input.getValue(), "bar baz");
			input.handleInput("\x1bd"); // Alt+D - deletes "bar"
			assert.strictEqual(input.getValue(), " baz");
		});

		it("Alt+D handles Unicode word boundaries", () => {
			const input = new Input();

			// "你好世界。你好，世界" segments as: 你好|世界|。|你好|，|世界
			input.setValue("你好世界。你好，世界");
			input.handleInput("\x01"); // Ctrl+A
			input.handleInput("\x1bd"); // Alt+D - deletes "你好"
			assert.strictEqual(input.getValue(), "世界。你好，世界");
			input.handleInput("\x1bd"); // Alt+D - deletes "世界"
			assert.strictEqual(input.getValue(), "。你好，世界");
			input.handleInput("\x1bd"); // Alt+D - deletes "。"
			assert.strictEqual(input.getValue(), "你好，世界");
			input.handleInput("\x1bd"); // Alt+D - deletes "你好"
			assert.strictEqual(input.getValue(), "，世界");
			input.handleInput("\x1bd"); // Alt+D - deletes "，"
			assert.strictEqual(input.getValue(), "世界");
			input.handleInput("\x1bd"); // Alt+D - deletes "世界"
			assert.strictEqual(input.getValue(), "");
		});

		it("handles yank in middle of text", () => {
			const input = new Input();

			input.setValue("word");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "word"
			input.setValue("hello world");
			// Move to middle (after "hello ")
			input.handleInput("\x01"); // Ctrl+A
			for (let i = 0; i < 6; i++) input.handleInput("\x1b[C");

			input.handleInput("\x19"); // Ctrl+Y
			assert.strictEqual(input.getValue(), "hello wordworld");
		});

		it("handles yank-pop in middle of text", () => {
			const input = new Input();

			// Create two kill ring entries
			input.setValue("FIRST");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "FIRST"
			input.setValue("SECOND");
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("\x17"); // Ctrl+W - deletes "SECOND"

			// Set up "hello world" and position cursor after "hello "
			input.setValue("hello world");
			input.handleInput("\x01"); // Ctrl+A
			for (let i = 0; i < 6; i++) input.handleInput("\x1b[C");

			input.handleInput("\x19"); // Ctrl+Y - yanks "SECOND"
			assert.strictEqual(input.getValue(), "hello SECONDworld");

			input.handleInput("\x1by"); // Alt+Y - replaces with "FIRST"
			assert.strictEqual(input.getValue(), "hello FIRSTworld");
		});
	});

	describe("Undo", () => {
		it("does nothing when undo stack is empty", () => {
			const input = new Input();

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "");
		});

		it("coalesces consecutive word characters into one undo unit", () => {
			const input = new Input();

			input.handleInput("h");
			input.handleInput("e");
			input.handleInput("l");
			input.handleInput("l");
			input.handleInput("o");
			input.handleInput(" ");
			input.handleInput("w");
			input.handleInput("o");
			input.handleInput("r");
			input.handleInput("l");
			input.handleInput("d");
			assert.strictEqual(input.getValue(), "hello world");

			// Undo removes " world"
			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "hello");

			// Undo removes "hello"
			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "");
		});

		it("undoes spaces one at a time", () => {
			const input = new Input();

			input.handleInput("h");
			input.handleInput("e");
			input.handleInput("l");
			input.handleInput("l");
			input.handleInput("o");
			input.handleInput(" ");
			input.handleInput(" ");
			assert.strictEqual(input.getValue(), "hello  ");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo) - removes second " "
			assert.strictEqual(input.getValue(), "hello ");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo) - removes first " "
			assert.strictEqual(input.getValue(), "hello");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo) - removes "hello"
			assert.strictEqual(input.getValue(), "");
		});

		it("undoes backspace", () => {
			const input = new Input();

			input.handleInput("h");
			input.handleInput("e");
			input.handleInput("l");
			input.handleInput("l");
			input.handleInput("o");
			input.handleInput("\x7f"); // Backspace
			assert.strictEqual(input.getValue(), "hell");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "hello");
		});

		it("undoes forward delete", () => {
			const input = new Input();

			input.handleInput("h");
			input.handleInput("e");
			input.handleInput("l");
			input.handleInput("l");
			input.handleInput("o");
			input.handleInput("\x01"); // Ctrl+A - go to start
			input.handleInput("\x1b[C"); // Right arrow
			input.handleInput("\x1b[3~"); // Delete key
			assert.strictEqual(input.getValue(), "hllo");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "hello");
		});

		it("undoes Ctrl+W (delete word backward)", () => {
			const input = new Input();

			input.handleInput("h");
			input.handleInput("e");
			input.handleInput("l");
			input.handleInput("l");
			input.handleInput("o");
			input.handleInput(" ");
			input.handleInput("w");
			input.handleInput("o");
			input.handleInput("r");
			input.handleInput("l");
			input.handleInput("d");
			assert.strictEqual(input.getValue(), "hello world");

			input.handleInput("\x17"); // Ctrl+W
			assert.strictEqual(input.getValue(), "hello ");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "hello world");
		});

		it("undoes Ctrl+K (delete to line end)", () => {
			const input = new Input();

			input.handleInput("h");
			input.handleInput("e");
			input.handleInput("l");
			input.handleInput("l");
			input.handleInput("o");
			input.handleInput(" ");
			input.handleInput("w");
			input.handleInput("o");
			input.handleInput("r");
			input.handleInput("l");
			input.handleInput("d");
			input.handleInput("\x01"); // Ctrl+A
			for (let i = 0; i < 6; i++) input.handleInput("\x1b[C");

			input.handleInput("\x0b"); // Ctrl+K
			assert.strictEqual(input.getValue(), "hello ");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "hello world");
		});

		it("undoes Ctrl+U (delete to line start)", () => {
			const input = new Input();

			input.handleInput("h");
			input.handleInput("e");
			input.handleInput("l");
			input.handleInput("l");
			input.handleInput("o");
			input.handleInput(" ");
			input.handleInput("w");
			input.handleInput("o");
			input.handleInput("r");
			input.handleInput("l");
			input.handleInput("d");
			input.handleInput("\x01"); // Ctrl+A
			for (let i = 0; i < 6; i++) input.handleInput("\x1b[C");

			input.handleInput("\x15"); // Ctrl+U
			assert.strictEqual(input.getValue(), "world");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "hello world");
		});

		it("undoes yank", () => {
			const input = new Input();

			input.handleInput("h");
			input.handleInput("e");
			input.handleInput("l");
			input.handleInput("l");
			input.handleInput("o");
			input.handleInput(" ");
			input.handleInput("\x17"); // Ctrl+W - delete "hello "
			input.handleInput("\x19"); // Ctrl+Y - yank
			assert.strictEqual(input.getValue(), "hello ");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "");
		});

		it("undoes paste atomically", () => {
			const input = new Input();

			input.setValue("hello world");
			input.handleInput("\x01"); // Ctrl+A
			for (let i = 0; i < 5; i++) input.handleInput("\x1b[C");

			// Simulate bracketed paste
			input.handleInput("\x1b[200~beep boop\x1b[201~");
			assert.strictEqual(input.getValue(), "hellobeep boop world");

			// Single undo should restore entire pre-paste state
			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "hello world");
		});

		it("undoes Alt+D (delete word forward)", () => {
			const input = new Input();

			input.setValue("hello world");
			input.handleInput("\x01"); // Ctrl+A

			input.handleInput("\x1bd"); // Alt+D - deletes "hello"
			assert.strictEqual(input.getValue(), " world");

			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "hello world");
		});

		it("cursor movement starts new undo unit", () => {
			const input = new Input();

			input.handleInput("a");
			input.handleInput("b");
			input.handleInput("c");
			input.handleInput("\x01"); // Ctrl+A - movement breaks coalescing
			input.handleInput("\x05"); // Ctrl+E
			input.handleInput("d");
			input.handleInput("e");
			assert.strictEqual(input.getValue(), "abcde");

			// Undo removes "de" (typed after movement)
			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "abc");

			// Undo removes "abc"
			input.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
			assert.strictEqual(input.getValue(), "");
		});
	});

	// #12727
	it("accepts shifted xterm modifyOtherKeys and Kitty CSI-u printable input", () => {
		const input = new Input();

		input.handleInput("\x1b[27;2;69~"); // modifyOtherKeys Shift+E
		input.handleInput("\x1b[27;2;34~"); // modifyOtherKeys "
		input.handleInput("\x1b[27;2;58~"); // modifyOtherKeys :
		input.handleInput("\x1b[97:65;2u"); // Kitty CSI-u Shift+A
		input.handleInput("\x1b[98u"); // Kitty CSI-u b
		input.handleInput("\x1b[27;5;69~"); // Ctrl+E (cursorLineEnd, must not insert)

		assert.strictEqual(input.getValue(), 'E":Ab');
	});

	it("deletes with Shift+Backspace and Shift+Delete like the editor", () => {
		const input = new Input();
		input.setValue("abcdef");

		input.handleInput("\x1b[27;2;127~"); // modifyOtherKeys Shift+Backspace
		input.handleInput("\x1b[127;2u"); // Kitty CSI-u Shift+Backspace
		assert.strictEqual(input.getValue(), "abcd");

		input.handleInput("\x1b[H"); // Home
		input.handleInput("\x1b[3;2~"); // Shift+Delete
		assert.strictEqual(input.getValue(), "bcd");
	});
});

const selectListTestTheme = {
	selectedPrefix: (text: string) => text,
	selectedText: (text: string) => text,
	description: (text: string) => text,
	scrollInfo: (text: string) => text,
	noMatch: (text: string) => text,
};

const visibleIndexOf = (line: string, text: string): number => {
	const index = line.indexOf(text);
	assert.notEqual(index, -1);
	return visibleWidth(line.slice(0, index));
};

describe("SelectList", () => {
	it("normalizes multiline descriptions to single line", () => {
		const items = [
			{
				value: "test",
				label: "test",
				description: "Line one\nLine two\nLine three",
			},
		];

		const list = new SelectList(items, 5, selectListTestTheme);
		const rendered = list.render(100);

		assert.ok(rendered.length > 0);
		assert.ok(!rendered[0].includes("\n"));
		assert.ok(rendered[0].includes("Line one Line two Line three"));
	});

	it("keeps descriptions aligned when the primary text is truncated", () => {
		const items = [
			{ value: "short", label: "short", description: "short description" },
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "long description",
			},
		];

		const list = new SelectList(items, 5, selectListTestTheme);
		const rendered = list.render(80);

		assert.equal(visibleIndexOf(rendered[0], "short description"), visibleIndexOf(rendered[1], "long description"));
	});

	it("uses the configured minimum primary column width", () => {
		const items = [
			{ value: "a", label: "a", description: "first" },
			{ value: "bb", label: "bb", description: "second" },
		];

		const list = new SelectList(items, 5, selectListTestTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 20,
		});
		const rendered = list.render(80);

		assert.equal(rendered[0].indexOf("first"), 14);
		assert.equal(rendered[1].indexOf("second"), 14);
	});

	it("uses the configured maximum primary column width", () => {
		const items = [
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "first",
			},
			{ value: "short", label: "short", description: "second" },
		];

		const list = new SelectList(items, 5, selectListTestTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 20,
		});
		const rendered = list.render(80);

		assert.equal(visibleIndexOf(rendered[0], "first"), 22);
		assert.equal(visibleIndexOf(rendered[1], "second"), 22);
	});

	it("allows overriding primary truncation while preserving description alignment", () => {
		const items = [
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "first",
			},
			{ value: "short", label: "short", description: "second" },
		];

		const list = new SelectList(items, 5, selectListTestTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 12,
			truncatePrimary: ({ text, maxWidth }) => {
				if (text.length <= maxWidth) {
					return text;
				}

				return `${text.slice(0, Math.max(0, maxWidth - 1))}…`;
			},
		});
		const rendered = list.render(80);

		assert.ok(rendered[0].includes("…"));
		assert.equal(visibleIndexOf(rendered[0], "first"), visibleIndexOf(rendered[1], "second"));
	});

	it("moves by one visible page with selection page keys (#7629)", () => {
		const items = Array.from({ length: 12 }, (_, index) => ({ value: `item-${index}`, label: `Item ${index}` }));
		const list = new SelectList(items, 5, selectListTestTheme);
		const selections: string[] = [];
		list.onSelectionChange = (item) => selections.push(item.value);

		for (const key of ["\x1b[6~", "\x1b[6~", "\x1b[6~", "\x1b[6~", "\x1b[5~"]) list.handleInput(key);

		assert.deepStrictEqual(selections, ["item-5", "item-10", "item-11", "item-6"]);

		list.setFilter("no match");
		list.handleInput("\x1b[6~");
		assert.deepStrictEqual(selections, ["item-5", "item-10", "item-11", "item-6"]);
	});
});

const settingsListTestTheme: SettingsListTheme = {
	label: (text) => text,
	value: (text) => text,
	description: (text) => text,
	cursor: "> ",
	hint: (text) => text,
};

const settingsItems = [
	{
		id: "tui-mode",
		label: "TUI mode",
		currentValue: "regular",
		values: ["regular", "fullscreen"],
	},
];

describe("SettingsList", () => {
	it("includes spaces in an active search instead of changing the selected setting", () => {
		const changes: Array<{ id: string; value: string }> = [];
		const list = new SettingsList(
			settingsItems.map((item) => ({ ...item })),
			10,
			settingsListTestTheme,
			(id, value) => changes.push({ id, value }),
			() => {},
			{ enableSearch: true },
		);

		for (const character of "TUI mode") list.handleInput(character);

		assert.deepStrictEqual(changes, []);
		assert.match(list.render(80)[0] ?? "", /TUI mode/);

		list.handleInput("\r");
		assert.deepStrictEqual(changes, [{ id: "tui-mode", value: "fullscreen" }]);
	});

	it("keeps the selection when a cursor key leaves the query unchanged", () => {
		const changes: Array<{ id: string; value: string }> = [];
		const list = new SettingsList(
			["Alpha mode", "Beta mode", "Other"].map((label) => ({
				id: label,
				label,
				currentValue: "off",
				values: ["off", "on"],
			})),
			10,
			settingsListTestTheme,
			(id, value) => changes.push({ id, value }),
			() => {},
			{ enableSearch: true },
		);

		// Line 0 is the search input; the selected setting is the row with the cursor below it.
		const selectedRow = () =>
			list
				.render(80)
				.slice(1)
				.find((line) => line.startsWith("> "));

		for (const character of "mode") list.handleInput(character);
		list.handleInput("\x1b[B");
		const browsed = selectedRow();
		list.handleInput("\x1b[D"); // Left
		list.handleInput("\x1b[H"); // Home

		assert.notStrictEqual(browsed, undefined);
		assert.strictEqual(selectedRow(), browsed);
		list.handleInput("\r");
		assert.strictEqual(changes.length, 1);
		assert.ok(browsed?.includes(changes[0]!.id));
	});

	it("keeps Space as a change shortcut before a search query is entered", () => {
		const changes: Array<{ id: string; value: string }> = [];
		const list = new SettingsList(
			settingsItems.map((item) => ({ ...item })),
			10,
			settingsListTestTheme,
			(id, value) => changes.push({ id, value }),
			() => {},
			{ enableSearch: true },
		);

		list.handleInput(" ");

		assert.deepStrictEqual(changes, [{ id: "tui-mode", value: "fullscreen" }]);
	});

	it("moves by one visible page with selection page keys (#7629)", () => {
		const list = new SettingsList(
			Array.from({ length: 12 }, (_, index) => ({
				id: `setting-${index}`,
				label: `Setting ${index}`,
				currentValue: String(index),
			})),
			5,
			settingsListTestTheme,
			() => {},
			() => {},
		);

		list.handleInput("\x1b[6~");
		assert.match(list.render(80).join("\n"), /> Setting 5/);
		list.handleInput("\x1b[6~");
		list.handleInput("\x1b[6~");
		assert.match(list.render(80).join("\n"), /> Setting 11/);
		list.handleInput("\x1b[5~");
		assert.match(list.render(80).join("\n"), /> Setting 6/);
	});

	it("names the configured select keys in the hint", () => {
		const previousKeybindings = getKeybindings();
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": "ctrl+y", "tui.select.cancel": "ctrl+q" }),
		);
		try {
			const list = new SettingsList(
				settingsItems,
				10,
				settingsListTestTheme,
				() => {},
				() => {},
			);

			assert.match(list.render(80).join("\n"), /ctrl\+y\/space to change · ctrl\+q to cancel/);
		} finally {
			setKeybindings(previousKeybindings);
		}
	});
});

describe("local completion and input hooks", () => {
	it("keeps the L030/L032/L053 completion extensions on target @ and command results", async () => {
		const commands = [
			{
				name: "plan",
				description: "Plan work",
				getArgumentCompletions: async (prefix: string) => [{ value: `${prefix}-arg`, label: "arg" }],
			},
			{
				name: "goal",
				description: "Set goal",
				submitOnEnter: true,
				getArgumentCompletions: async () => [{ value: "goal-arg", label: "goal-arg" }],
			},
			{
				name: "broken",
				getArgumentCompletions: async () => {
					throw new Error("provider failed");
				},
			},
		];
		const provider = new CombinedAutocompleteProvider(commands, testRoot);
		const request = { signal: new AbortController().signal };
		const names = await provider.getSuggestions(["/pl"], 0, 3, request);
		assert.strictEqual(names?.kind, "command");
		assert.strictEqual(names?.items[0]?.continueCompletion, true);
		assert.strictEqual(names?.items[0]?.submitOnEnter, undefined);
		const goal = await provider.getSuggestions(["/go"], 0, 3, request);
		assert.strictEqual(goal?.items[0]?.submitOnEnter, true);
		assert.strictEqual(provider.shouldAutoTriggerCompletion(["/plan "], 0, 6), true);
		const args = await provider.getSuggestions(["/plan x"], 0, 7, request);
		assert.strictEqual(args?.kind, "argument");
		assert.strictEqual(args?.items[0]?.value, "x-arg");
		assert.strictEqual(await provider.getSuggestions(["/broken x"], 0, 9, request), null);
		assert.strictEqual(await provider.getSuggestions(["  /pl"], 0, 5, request).then((r) => r?.prefix), "/pl");
	});

	it("keeps the L008 Input paste, mask and moveCursorToEnd hooks", () => {
		const input = new Input({
			prompt: "Search: ",
			mask: "•",
			transformPaste: (value) => value.replace(/\s+/gu, " "),
		});
		input.handleInput("\u001B[200~secret\nvalue\u001B[201~");
		assert.strictEqual(input.getValue(), "secret value");
		input.setValue("prefilled");
		input.moveCursorToEnd();
		input.handleInput("!");
		assert.strictEqual(input.getValue(), "prefilled!");
		input.focused = true;
		const rendered = input.render(30)[0] ?? "";
		assert.ok(rendered.includes("Search: "));
		assert.ok(rendered.includes("•"));
		assert.ok(!rendered.includes("prefilled"));

		const unfocused = new Input({ mask: "•" });
		unfocused.setValue("secret");
		const plain = unfocused.render(20)[0] ?? "";
		assert.ok(plain.includes("\x1b[7m"));
		assert.ok(!plain.includes("\x1b_pi:fc"));
	});

	it("keeps the L008 SelectList group headings and paging on the target component", () => {
		const list = new SelectList(
			[
				{ value: "docs", label: "Documents", description: "Docs", groupLabel: "Files" },
				{ value: "code", label: "Code", description: "Code", groupLabel: "Files" },
			],
			2,
			selectListTestTheme,
		);
		assert.strictEqual(list.capturesViewportInput, true);
		const rendered = list.render(48);
		assert.ok(rendered.join("\n").includes("Files"));
		assert.ok(rendered.every((line) => visibleWidth(line) <= 48));
		assert.strictEqual(new SettingsList(settingsItems, 10, settingsListTestTheme, () => {}, () => {}).capturesViewportInput, true);
	});

	it("L016 contains fd child stdout/stderr stream errors without hanging or throwing", async () => {
		for (const streamName of ["stdout", "stderr"] as const) {
			const spawned: Array<{ killed: boolean }> = [];
			vi.resetModules();
			vi.doMock("child_process", () => ({
				spawn: () => {
					const child = new EventEmitter() as EventEmitter & {
						stdout: EventEmitter & { setEncoding: (encoding: string) => void };
						stderr: EventEmitter;
						exitCode: number | null;
						kill: () => void;
					};
					const stdout = new EventEmitter() as EventEmitter & { setEncoding: (encoding: string) => void };
					stdout.setEncoding = () => {};
					const stderr = new EventEmitter();
					child.stdout = stdout;
					child.stderr = stderr;
					child.exitCode = null;
					const record = { killed: false };
					child.kill = () => {
						record.killed = true;
						child.exitCode = 143;
					};
					spawned.push(record);
					setImmediate(() => {
						child[streamName].emit("error", new Error(`EPIPE on ${streamName}`));
					});
					return child;
				},
			}));
			try {
				const { CombinedAutocompleteProvider: FreshProvider } = await import(
					"../../src/tui/engine/autocomplete.js"
				);
				const provider = new FreshProvider([], testRoot, "fake-fd");
				const suggestions = await provider.getSuggestions(["@ma"], 0, 3, {
					signal: new AbortController().signal,
				});
				assert.strictEqual(suggestions, null);
				assert.ok(spawned.length > 0, `expected fake fd to spawn for ${streamName}`);
				assert.ok(
					spawned.every((entry) => entry.killed),
					`failed children are terminated after ${streamName} stream error`,
				);
			} finally {
				vi.doUnmock("child_process");
				vi.resetModules();
			}
		}
	});
});
