import { isUtf8 } from "node:buffer";
import { execFile, spawnSync } from "node:child_process";
import { join } from "node:path";
import { TextDecoder } from "node:util";

export const MAX_PENDING_LINE_BYTES = 8 * 1024;

export const CODEPAGE_TO_ENCODING: Readonly<Record<number, string>> = {
	874: "windows-874",
	932: "shift_jis",
	936: "gbk",
	949: "euc-kr",
	950: "big5",
	1250: "windows-1250",
	1251: "windows-1251",
	1252: "windows-1252",
	1253: "windows-1253",
	1254: "windows-1254",
	1255: "windows-1255",
	1256: "windows-1256",
	1257: "windows-1257",
	1258: "windows-1258",
};

const MULTIBYTE_LEAD_BYTE: Readonly<Record<string, ((byte: number) => boolean) | undefined>> = {
	shift_jis: (b) => (b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc),
	gbk: (b) => b >= 0x81 && b <= 0xfe,
	"euc-kr": (b) => b >= 0x81 && b <= 0xfe,
	big5: (b) => b >= 0x81 && b <= 0xfe,
};

const REG_QUERY_ARGS = [
	"query",
	"HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage",
	"/v",
	"ACP",
];

const REG_QUERY_OPTIONS = {
	encoding: "latin1" as const,
	timeout: 3_000,
	windowsHide: true,
};

export interface OutputDecoder {
	write(chunk: Uint8Array): string;
	end(): string;
	/** Flush any buffered tail up to a safe character boundary (dropping an incomplete trailing sequence). */
	flushComplete?(): string;
	readonly pendingBytes: number;
}

export interface CreateOutputDecoderOptions {
	readonly fallbackEncoding?: string | null;
	readonly platform?: NodeJS.Platform;
}

let cachedSystemEncoding: string | null | undefined;
let pendingSystemEncodingRead: Promise<string | undefined> | undefined;

function regExePath(): string {
	return join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", "reg.exe");
}

export function parseRegistryAcpOutput(stdout: string): string | null {
	const match = /\bACP\s+REG_SZ\s+(\d+)/i.exec(stdout)?.[1];
	return (match && CODEPAGE_TO_ENCODING[Number(match)]) || null;
}

export function readSystemEncodingSync(): string | undefined {
	if (process.platform !== "win32") return undefined;
	if (cachedSystemEncoding === undefined) {
		try {
			const res = spawnSync(regExePath(), REG_QUERY_ARGS, REG_QUERY_OPTIONS);
			if (res.error) return undefined;
			cachedSystemEncoding = parseRegistryAcpOutput(String(res.stdout ?? ""));
		} catch {
			return undefined;
		}
	}
	return cachedSystemEncoding ?? undefined;
}

export function readSystemEncodingAsync(): Promise<string | undefined> {
	if (process.platform !== "win32") return Promise.resolve(undefined);
	if (cachedSystemEncoding !== undefined) return Promise.resolve(cachedSystemEncoding ?? undefined);
	pendingSystemEncodingRead ??= new Promise<string | undefined>((resolve) => {
		const settle = (error: (Error & { code?: unknown }) | null, stdout: string) => {
			pendingSystemEncodingRead = undefined;
			if (!error || typeof error.code === "number") {
				cachedSystemEncoding ??= parseRegistryAcpOutput(String(stdout ?? ""));
			}
			resolve(cachedSystemEncoding ?? undefined);
		};
		try {
			execFile(regExePath(), REG_QUERY_ARGS, REG_QUERY_OPTIONS, (error, stdout) =>
				settle(error, String(stdout ?? "")),
			);
		} catch (error) {
			settle(error as Error, "");
		}
	});
	return pendingSystemEncodingRead;
}

/** @internal Test helper to reset cached ACP lookup state. */
export function _resetSystemEncodingCacheForTests(): void {
	cachedSystemEncoding = undefined;
	pendingSystemEncodingRead = undefined;
}

export function createOutputDecoder(options: CreateOutputDecoderOptions = {}): OutputDecoder {
	if (options.fallbackEncoding !== undefined) {
		return createDecoderForEncoding(options.fallbackEncoding);
	}
	const platform = options.platform ?? process.platform;
	if (platform !== "win32") return new Utf8OutputDecoder();
	if (cachedSystemEncoding !== undefined) return createDecoderForEncoding(cachedSystemEncoding);
	return new DeferredOutputDecoder();
}

export function decodeOutputBuffer(
	buffer: Uint8Array,
	options: CreateOutputDecoderOptions = {},
): string {
	const decoder = createOutputDecoder(options);
	return decoder.write(buffer) + decoder.end();
}

/**
 * Decode a head slice cut at an arbitrary byte offset, preserving all complete
 * characters (including a trailing non-ASCII partial line) while dropping any
 * incomplete trailing multibyte sequence.
 */
export function decodeHeadOutputBuffer(
	buffer: Uint8Array,
	options: CreateOutputDecoderOptions = {},
): string {
	const decoder = createOutputDecoder(options);
	const written = decoder.write(buffer);
	return decoder.flushComplete ? written + decoder.flushComplete() : written;
}

function createDecoderForEncoding(encoding: string | null | undefined): OutputDecoder {
	if (!encoding) return new Utf8OutputDecoder();
	let fallback: TextDecoder;
	try {
		fallback = new TextDecoder(encoding);
	} catch {
		return new Utf8OutputDecoder();
	}
	if (fallback.encoding === "utf-8") return new Utf8OutputDecoder();
	const isLeadByte = MULTIBYTE_LEAD_BYTE[fallback.encoding];
	const strictFallback = isLeadByte ? new TextDecoder(fallback.encoding, { fatal: true }) : undefined;
	return new CodePageDecoder(fallback, isLeadByte, strictFallback);
}

class DeferredOutputDecoder implements OutputDecoder {
	private decoder: OutputDecoder | undefined;

	write(chunk: Uint8Array): string {
		return this.resolve().write(chunk);
	}

	end(): string {
		return this.resolve().end();
	}

	flushComplete(): string {
		const resolved = this.resolve();
		return resolved.flushComplete ? resolved.flushComplete() : "";
	}

	get pendingBytes(): number {
		return this.decoder?.pendingBytes ?? 0;
	}

	private resolve(): OutputDecoder {
		this.decoder ??= createDecoderForEncoding(readSystemEncodingSync());
		return this.decoder;
	}
}

class Utf8OutputDecoder implements OutputDecoder {
	private readonly decoder = new TextDecoder();

	write(chunk: Uint8Array): string {
		return this.decoder.decode(chunk, { stream: true });
	}

	end(): string {
		return this.decoder.decode();
	}

	get pendingBytes(): number {
		return 0;
	}
}

function endsWithLineBreak(buf: Uint8Array): boolean {
	if (buf.length === 0) return false;
	const last = buf[buf.length - 1];
	return last === 0x0a || last === 0x0d;
}

/** Length of the prefix of `buf` that does not end with a truncated trailing UTF-8 sequence. */
function utf8CompleteLength(buf: Uint8Array): number {
	for (let offset = 1; offset <= Math.min(4, buf.length); offset++) {
		const byte = buf[buf.length - offset]!;
		if ((byte & 0xc0) === 0x80) continue;
		const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
		return needed > offset ? buf.length - offset : buf.length;
	}
	return buf.length;
}

class CodePageDecoder implements OutputDecoder {
	private held: Buffer = Buffer.alloc(0);
	private atStart = true;
	private sawNonUtf8 = false;
	private sawUtf8Line = false;

	constructor(
		private readonly fallback: TextDecoder,
		private readonly isLeadByte: ((byte: number) => boolean) | undefined,
		private readonly strictFallback: TextDecoder | undefined,
	) {}

	get pendingBytes(): number {
		return this.held.length;
	}

	write(chunk: Uint8Array): string {
		const view = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		const combined = this.held.length > 0 ? Buffer.concat([this.held, view]) : view;
		const lastBreak = Math.max(combined.lastIndexOf(0x0a), combined.lastIndexOf(0x0d));
		let out = lastBreak === -1 ? "" : this.decodeLines(combined.subarray(0, lastBreak + 1));
		let tail = combined.subarray(lastBreak + 1);

		const early = this.earlyLength(tail);
		if (early > 0) {
			out += this.decodeSegment(tail.subarray(0, early));
			tail = tail.subarray(early);
		}
		if (tail.length > MAX_PENDING_LINE_BYTES) {
			const cut = this.safeCut(tail);
			out += this.decodeSegment(tail.subarray(0, cut));
			tail = tail.subarray(cut);
		}
		this.held = Buffer.from(tail);
		return out;
	}

	end(): string {
		const out = this.decodeSegment(this.held);
		this.held = Buffer.alloc(0);
		return out;
	}

	flushComplete(): string {
		if (this.held.length === 0) return "";
		const cut = this.safeCut(this.held);
		const out = cut > 0 ? this.decodeSegment(this.held.subarray(0, cut)) : "";
		this.held = Buffer.alloc(0);
		return out;
	}

	private earlyLength(tail: Buffer): number {
		let ascii = 0;
		while (ascii < tail.length && tail[ascii]! < 0x80) ascii++;
		if (ascii === tail.length || !this.sawUtf8Line || this.sawNonUtf8) return ascii;
		const complete = utf8CompleteLength(tail);
		if (complete <= ascii || !isUtf8(tail.subarray(0, complete))) return ascii;
		for (let i = ascii; i < complete; i++) {
			if (tail[i]! >= 0xe0) return complete;
		}
		return ascii;
	}

	private decodeLines(buf: Buffer): string {
		if (!this.sawNonUtf8 && isUtf8(buf)) return this.decodeSegment(buf);
		const lines: Buffer[] = [];
		let start = 0;
		for (let i = 0; i < buf.length; i++) {
			const byte = buf[i];
			if (byte === 0x0a || byte === 0x0d) {
				lines.push(buf.subarray(start, i + 1));
				start = i + 1;
			}
		}
		if (!this.sawNonUtf8 && lines.some((line) => !isUtf8(line))) {
			this.sawNonUtf8 = true;
		}
		return lines.map((line) => this.decodeSegment(line)).join("");
	}

	private decodeSegment(seg: Buffer): string {
		if (seg.length === 0) return "";
		let text: string;
		if (isUtf8(seg) && !this.prefersCodePage(seg)) {
			text = seg.toString("utf8");
			if (!this.sawUtf8Line && endsWithLineBreak(seg) && seg.some((b) => b >= 0xe0)) {
				this.sawUtf8Line = true;
			}
		} else {
			this.sawNonUtf8 = true;
			text = this.fallback.decode(seg);
		}
		if (this.atStart) {
			this.atStart = false;
			if (text.charCodeAt(0) === 0xfeff) {
				text = text.slice(1);
			}
		}
		return text;
	}

	private prefersCodePage(seg: Buffer): boolean {
		if (!this.sawNonUtf8 || !this.strictFallback) return false;
		let hasHigh = false;
		for (const byte of seg) {
			if (byte >= 0xe0) return false;
			if (byte >= 0x80) hasHigh = true;
		}
		if (!hasHigh) return false;
		try {
			this.strictFallback.decode(seg);
			return true;
		} catch {
			return false;
		}
	}

	private safeCut(buf: Buffer): number {
		const completeUtf8 = utf8CompleteLength(buf);
		if (completeUtf8 > 0 && isUtf8(buf.subarray(0, completeUtf8))) return completeUtf8;
		const lead = this.isLeadByte;
		if (!lead) return buf.length;
		let i = 0;
		while (i < buf.length) {
			i += lead(buf[i]!) ? 2 : 1;
		}
		return i > buf.length ? buf.length - 1 : buf.length;
	}
}

export function setPythonUtf8Env(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): void {
	if (platform !== "win32") return;
	const hasSetting = Object.keys(env).some(
		(key) => key.toUpperCase() === "PYTHONIOENCODING" && env[key] !== undefined,
	);
	if (!hasSetting) {
		env.PYTHONIOENCODING = "utf-8:surrogateescape";
	}
}
