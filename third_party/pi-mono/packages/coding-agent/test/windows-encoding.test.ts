import { describe, expect, it } from "vitest";
import { rmSync } from "node:fs";

import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";
import {
	CODEPAGE_TO_ENCODING,
	createOutputDecoder,
	decodeOutputBuffer,
	MAX_PENDING_LINE_BYTES,
	parseRegistryAcpOutput,
	setPythonUtf8Env,
} from "../src/core/tools/windows-encoding.ts";

describe("Windows Bash codepage decoder", () => {
	it("parses registry ACP values into known encodings", () => {
		expect(
			parseRegistryAcpOutput(
				"\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage\r\n    ACP    REG_SZ    936\r\n",
			),
		).toBe("gbk");
		expect(parseRegistryAcpOutput("    ACP    REG_SZ    1251\r\n")).toBe("windows-1251");
		expect(parseRegistryAcpOutput("    ACP    REG_SZ    932\r\n")).toBe("shift_jis");
		expect(parseRegistryAcpOutput("    ACP    REG_SZ    65001\r\n")).toBeNull();
		expect(CODEPAGE_TO_ENCODING[936]).toBe("gbk");
		expect(CODEPAGE_TO_ENCODING[1251]).toBe("windows-1251");
		expect(CODEPAGE_TO_ENCODING[1252]).toBe("windows-1252");
	});

	it("passes valid UTF-8 through cleanly, strips leading UTF-8 BOM, and preserves split multibyte UTF-8", () => {
		const decoder = createOutputDecoder({ fallbackEncoding: "gbk" });
		const bomAndUtf8 = Buffer.concat([
			Buffer.from([0xef, 0xbb, 0xbf]),
			Buffer.from("hello 世界 ✔\nsecond line", "utf8"),
		]);
		// Split right inside a 3-byte UTF-8 sequence.
		const part1 = bomAndUtf8.subarray(0, 10);
		const part2 = bomAndUtf8.subarray(10);
		const out = decoder.write(part1) + decoder.write(part2) + decoder.end();
		expect(out).toBe("hello 世界 ✔\nsecond line");
	});

	it("decodes GBK / CP936 bytes including split chunks and mixed UTF-8 + GBK lines", () => {
		// "中文测试" in GBK: D6 D0 CE C4 B2 E2 CA D4
		const gbkLine = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4, 0x0a]);
		const decoder = createOutputDecoder({ fallbackEncoding: "gbk" });
		const out =
			decoder.write(gbkLine.subarray(0, 3)) +
			decoder.write(gbkLine.subarray(3)) +
			decoder.end();
		expect(out).toBe("中文测试\n");

		// Mixed stream: UTF-8 line followed by GBK line
		const utf8Line = Buffer.from("UTF8: 你好\n", "utf8");
		expect(decodeOutputBuffer(Buffer.concat([utf8Line, gbkLine]), { fallbackEncoding: "gbk" })).toBe(
			"UTF8: 你好\n中文测试\n",
		);
	});

	it("uses codepage heuristic when GBK bytes accidentally form valid 2-byte UTF-8 after sawNonUtf8", () => {
		// First line: invalid UTF-8 GBK ("测试\n" -> B2 E2 CA D4 0A) sets sawNonUtf8 = true.
		// Second line: GBK bytes C4 E3 -> Wait: C4 80..BF is 2-byte UTF-8!
		// 0xC4 0xA3 in GBK is "模" (valid GBK AND valid 2-byte UTF-8 U+0123 "ģ"!).
		const firstLine = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0x0a]); // "测试\n"
		const ambiguousGbk = Buffer.from([0xc4, 0xa3, 0x0a]); // GBK "模\n", UTF-8 "ģ\n"
		const decoded = decodeOutputBuffer(Buffer.concat([firstLine, ambiguousGbk]), {
			fallbackEncoding: "gbk",
		});
		expect(decoded).toBe("测试\n模\n");
	});

	it("decodes Windows-1251 (Cyrillic) and Windows-1252 output accurately", () => {
		// "Привет" in Windows-1251: CF F0 E8 E2 E5 F2
		const cp1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a]);
		expect(decodeOutputBuffer(cp1251, { fallbackEncoding: "windows-1251" })).toBe("Привет\n");

		// "café" in Windows-1252: 63 61 66 E9
		const cp1252 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
		expect(decodeOutputBuffer(cp1252, { fallbackEncoding: "windows-1252" })).toBe("café\n");
	});

	it("flushes long partial lines exceeding MAX_PENDING_LINE_BYTES without splitting multibyte GBK pairs", () => {
		// 4500 copies of GBK "中" (D6 D0) = 9000 bytes (> 8192) without any newline
		const pair = Buffer.from([0xd6, 0xd0]);
		const huge = Buffer.concat(Array.from({ length: 4_500 }, () => pair));
		expect(huge.length).toBeGreaterThan(MAX_PENDING_LINE_BYTES);

		const decoder = createOutputDecoder({ fallbackEncoding: "gbk" });
		const first = decoder.write(huge.subarray(0, MAX_PENDING_LINE_BYTES + 1)); // odd byte boundary!
		expect(decoder.pendingBytes).toBe(1);
		const rest = decoder.write(huge.subarray(MAX_PENDING_LINE_BYTES + 1)) + decoder.end();
		expect(first + rest).toBe("中".repeat(4_500));
	});

	it("integrates with OutputAccumulator for snapshot() and readFullOutput()", async () => {
		// "中文\n" in GBK repeated across chunks
		const gbkLine = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]);
		const acc = new OutputAccumulator({
			maxBytes: 12,
			fallbackEncoding: "gbk",
			tempFilePrefix: "win-enc-test",
		});
		acc.append(gbkLine, "stdout");
		acc.append(gbkLine, "stdout");
		acc.append(gbkLine, "stdout");
		acc.finish();
		await acc.closeTempFile();
		const snap = acc.snapshot({ persistIfTruncated: true });
		expect(snap.content).toContain("中文");
		const full = await acc.readFullOutput(1024);
		expect(full.content).toBe("中文\n中文\n中文\n");
		if (snap.fullOutputPath) {
			rmSync(snap.fullOutputPath, { force: true });
		}

		// Truncated readFullOutput on a single long GBK line (no newline) must still decode the head.
		const singleLineGbk = Buffer.concat(
			Array.from({ length: 40 }, () => Buffer.from([0xd6, 0xd0])), // 80 bytes of GBK "中"
		);
		const longAcc = new OutputAccumulator({
			maxBytes: 16,
			fallbackEncoding: "gbk",
			tempFilePrefix: "win-enc-head-test",
		});
		longAcc.append(singleLineGbk, "stdout");
		longAcc.finish();
		await longAcc.closeTempFile();
		const longSnap = longAcc.snapshot({ persistIfTruncated: true });
		const truncatedFull = await longAcc.readFullOutput(20); // head=10 bytes -> 5 "中"
		expect(truncatedFull.truncated).toBe(true);
		expect(truncatedFull.content).toContain("中中中中中");
		expect(truncatedFull.content).toContain("bytes omitted");
		if (longSnap.fullOutputPath) {
			rmSync(longSnap.fullOutputPath, { force: true });
		}
	});

	it("sets PYTHONIOENCODING=utf-8:surrogateescape on win32 only when absent (case-insensitive)", () => {
		const winEnv: NodeJS.ProcessEnv = { PATH: "C:\\Windows" };
		setPythonUtf8Env(winEnv, "win32");
		expect(winEnv.PYTHONIOENCODING).toBe("utf-8:surrogateescape");

		const presetLower: NodeJS.ProcessEnv = { pythonioencoding: "gbk" };
		setPythonUtf8Env(presetLower, "win32");
		expect(presetLower.PYTHONIOENCODING).toBeUndefined();
		expect(presetLower.pythonioencoding).toBe("gbk");

		const darwinEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
		setPythonUtf8Env(darwinEnv, "darwin");
		expect(darwinEnv.PYTHONIOENCODING).toBeUndefined();
	});
});
