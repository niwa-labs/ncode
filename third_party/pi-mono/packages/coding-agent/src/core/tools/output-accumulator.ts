import { open } from "node:fs/promises";
import { createOutputFileStream, type OutputFileResult, type OutputFileStream } from "../../utils/output-files.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type TruncationResult, truncateHead, truncateTail } from "./truncate.ts";
import {
	createOutputDecoder,
	decodeHeadOutputBuffer,
	decodeOutputBuffer,
	type OutputDecoder,
} from "./windows-encoding.ts";

export interface OutputAccumulatorOptions {
	maxLines?: number;
	maxBytes?: number;
	tempFilePrefix?: string;
	/**
	 * MiniMax reapply (W01-C PR-09, ledger №43): `head_tail` keeps the start of
	 * the output next to the tail so early failures stay visible; the default
	 * `tail` retains Pi's behavior.
	 */
	strategy?: "tail" | "head_tail";
	/** MiniMax reapply (W01-C PR-09): disable when the host already owns the complete output log. */
	persistOutput?: boolean;
	/** Optional explicit fallback codepage encoding (defaults to Windows ACP on win32, UTF-8 elsewhere). */
	fallbackEncoding?: string | null;
}

export interface OutputSnapshot {
	content: string;
	truncation: TruncationResult;
	fullOutputPath?: string;
	/** Set once the full output goes to a file. While output streams in, `saved` means the file is being written. */
	fullOutputFile?: OutputFileResult;
	/** MiniMax reapply (W01-C PR-09): raw bytes appended across all streams. */
	rawBytes: number;
}

export interface FullOutput {
	content: string;
	/** Whether `content` omits part of the output. */
	truncated: boolean;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

function utf8Prefix(text: string, maxBytes: number): string {
	const buffer = Buffer.from(text, "utf8");
	let end = Math.min(buffer.length, Math.max(0, maxBytes));
	while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
	return buffer.subarray(0, end).toString("utf-8");
}

/**
 * Incrementally tracks streaming output with bounded memory.
 *
 * Appends decode chunks with a streaming UTF-8 decoder, keeps only a decoded
 * tail for display snapshots, and opens a temp file when the full output needs
 * to be preserved.
 */
export class OutputAccumulator {
	private readonly maxLines: number;
	private readonly maxBytes: number;
	private readonly maxRollingBytes: number;
	private readonly tempFilePrefix: string;
	private readonly strategy: "tail" | "head_tail";
	private readonly persistOutput: boolean;
	private readonly fallbackEncoding: string | null | undefined;
	private readonly decoders = new Map<string, OutputDecoder>();

	private rawChunks: Buffer[] = [];
	private tailText = "";
	private tailBytes = 0;
	private tailStartsAtLineBoundary = true;
	private totalRawBytes = 0;
	private totalDecodedBytes = 0;
	private completedLines = 0;
	private totalLines = 0;
	private currentLineBytes = 0;
	private hasOpenLine = false;
	private finished = false;

	// MiniMax reapply (W01-C PR-09, ledger №43): head window for the head_tail strategy.
	private headText = "";
	private headBytes = 0;
	private headClosed = false;

	private tempFile: OutputFileStream | undefined;

	constructor(options: OutputAccumulatorOptions = {}) {
		this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
		this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		this.maxRollingBytes = Math.max(this.maxBytes * 2, 1);
		this.tempFilePrefix = options.tempFilePrefix ?? "pi-output";
		this.strategy = options.strategy ?? "tail";
		this.persistOutput = options.persistOutput !== false;
		this.fallbackEncoding = options.fallbackEncoding;
	}

	append(data: Buffer, stream: "stdout" | "stderr" | "combined" = "combined"): void {
		if (this.finished) {
			throw new Error("Cannot append to a finished output accumulator");
		}

		this.totalRawBytes += data.length;
		// MiniMax reapply (W01-C PR-09): split streams decode independently, so
		// interleaved chunk boundaries never split a multibyte sequence for display.
		let decoder = this.decoders.get(stream);
		if (!decoder) {
			decoder = createOutputDecoder(
				this.fallbackEncoding !== undefined ? { fallbackEncoding: this.fallbackEncoding } : {},
			);
			this.decoders.set(stream, decoder);
		}
		this.appendDecodedChunk(decoder.write(data), data);

		if (this.persistOutput && (this.tempFile || this.shouldUseTempFile())) {
			this.ensureTempFile()?.write(data);
		} else if (this.persistOutput && data.length > 0) {
			this.rawChunks.push(data);
		}
	}

	finish(): void {
		if (this.finished) {
			return;
		}
		this.finished = true;
		for (const decoder of this.decoders.values()) {
			this.appendDecodedChunk(decoder.end(), Buffer.alloc(0));
		}
		if (this.persistOutput && this.shouldUseTempFile()) {
			this.ensureTempFile();
		}
	}

	snapshot(options: { persistIfTruncated?: boolean } = {}): OutputSnapshot {
		const tailTruncation = truncateTail(this.getRetainedText(), {
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		});
		const truncated = this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes;
		const truncatedBy = truncated
			? (tailTruncation.truncatedBy ?? (this.totalDecodedBytes > this.maxBytes ? "bytes" : "lines"))
			: null;
		const truncation: TruncationResult = {
			...tailTruncation,
			truncated,
			truncatedBy,
			totalLines: this.totalLines,
			totalBytes: this.totalDecodedBytes,
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		};

		if (this.strategy === "head_tail" && truncated) {
			const marker = "\n\n[... output omitted ...]\n\n";
			const budget = Math.max(0, this.maxBytes - byteLength(marker));
			const headBudget = Math.floor(budget * 0.45);
			const head =
				truncateHead(this.headText, { maxBytes: headBudget, maxLines: this.maxLines }).content ||
				utf8Prefix(this.headText, headBudget);
			const tail = truncateTail(this.tailText, { maxBytes: budget - headBudget, maxLines: this.maxLines }).content;
			const content = utf8Prefix(head + marker + tail, this.maxBytes);
			Object.assign(truncation, {
				content,
				outputBytes: byteLength(content),
				outputLines: content.split("\n").length,
			});
		}

		if (options.persistIfTruncated && truncation.truncated && this.persistOutput) {
			this.ensureTempFile();
		}

		const fullOutputFile = this.tempFile?.result;
		return {
			content: truncation.content,
			truncation,
			fullOutputPath: fullOutputFile?.kind === "saved" ? fullOutputFile.path : undefined,
			fullOutputFile,
			rawBytes: this.totalRawBytes,
		};
	}

	/** Flush and close the temp file. Never rejects: a failed file shows up as `failed` in later snapshots. */
	async closeTempFile(): Promise<void> {
		await this.tempFile?.close();
	}

	/**
	 * The complete output, for callers that can take more than the display snapshot. Call after
	 * `finish()` and `closeTempFile()`. Output longer than `maxBytes` raw bytes keeps its first and
	 * last `maxBytes / 2` bytes around an omission marker. When the temp file could not be saved, only
	 * the retained tail is left: up to its last `maxBytes` bytes, behind the same marker when output is
	 * missing.
	 */
	async readFullOutput(maxBytes: number): Promise<FullOutput> {
		const decoderOpts =
			this.fallbackEncoding !== undefined ? { fallbackEncoding: this.fallbackEncoding } : {};
		const fullOutputFile = this.tempFile?.result;
		if (!fullOutputFile) {
			return { content: decodeOutputBuffer(Buffer.concat(this.rawChunks), decoderOpts), truncated: false };
		}
		if (fullOutputFile.kind === "failed") {
			return this.readRetainedOutput(maxBytes);
		}
		const file = await open(fullOutputFile.path, "r");
		try {
			const size = (await file.stat()).size;
			if (size <= maxBytes) {
				return { content: decodeOutputBuffer(await file.readFile(), decoderOpts), truncated: false };
			}
			const headBytes = Math.floor(maxBytes / 2);
			const tailBytes = maxBytes - headBytes;
			const head = Buffer.alloc(headBytes);
			const tail = Buffer.alloc(tailBytes);
			await file.read(head, 0, headBytes, 0);
			await file.read(tail, 0, tailBytes, size - tailBytes);
			// Cut at character boundaries: head drops an incomplete trailing sequence while
			// preserving any non-ASCII partial line, and the tail skips leading UTF-8 continuation bytes.
			const headText = decodeHeadOutputBuffer(head, decoderOpts);
			let tailStart = 0;
			while (tailStart < tail.length && (tail[tailStart]! & 0xc0) === 0x80) tailStart++;
			const tailText = decodeOutputBuffer(tail.subarray(tailStart), decoderOpts);
			const omitted = size - headBytes - tailBytes;
			return { content: `${headText}\n\n[... ${omitted} bytes omitted ...]\n\n${tailText}`, truncated: true };
		} finally {
			await file.close();
		}
	}

	getLastLineBytes(): number {
		return this.currentLineBytes;
	}

	private appendDecodedChunk(text: string, raw: Buffer): void {
		this.appendDecodedText(text);
		// MiniMax reapply (W01-C PR-09, ledger №43): a head window tracks the same
		// bounds as the display budget so head+tail snapshots stay bounded.
		if (this.strategy === "head_tail" && !this.headClosed && text.length > 0) {
			this.headClosed = this.headBytes + byteLength(text) >= this.maxBytes;
			this.headText += utf8Prefix(text, this.maxBytes - this.headBytes);
			this.headBytes = byteLength(this.headText);
		}
	}

	private appendDecodedText(text: string): void {
		if (text.length === 0) {
			return;
		}

		const bytes = byteLength(text);
		this.totalDecodedBytes += bytes;
		this.tailText += text;
		this.tailBytes += bytes;
		if (this.tailBytes > this.maxRollingBytes * 2) {
			this.trimTail();
		}

		let newlines = 0;
		let lastNewline = -1;
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
			newlines++;
			lastNewline = i;
		}
		if (newlines === 0) {
			this.currentLineBytes += bytes;
			this.hasOpenLine = true;
		} else {
			this.completedLines += newlines;
			const tail = text.slice(lastNewline + 1);
			this.currentLineBytes = byteLength(tail);
			this.hasOpenLine = tail.length > 0;
		}
		this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0);
	}

	private trimTail(): void {
		const buffer = Buffer.from(this.tailText, "utf-8");
		if (buffer.length <= this.maxRollingBytes) {
			this.tailBytes = buffer.length;
			return;
		}

		let start = buffer.length - this.maxRollingBytes;
		while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) {
			start++;
		}

		this.tailStartsAtLineBoundary = start === 0 ? this.tailStartsAtLineBoundary : buffer[start - 1] === 0x0a;
		this.tailText = buffer.subarray(start).toString("utf-8");
		this.tailBytes = byteLength(this.tailText);
	}

	/**
	 * The retained tail, for display and as the fallback of `readFullOutput()`. Clipping drops the partial
	 * first line of the tail. When the tail is only the end of one over-long line (plus blank lines),
	 * nothing is left, so it keeps the end of that line instead.
	 */
	private getRetainedText(): string {
		const clippedText = this.getSnapshotText();
		return clippedText.trim().length === 0 ? this.tailText : clippedText;
	}

	/** The retained tail within `maxBytes`, marked as truncated only when output is missing. */
	private readRetainedOutput(maxBytes: number): FullOutput {
		let bytes = Buffer.from(this.getRetainedText(), "utf-8");
		if (bytes.length > maxBytes) {
			let start = bytes.length - maxBytes;
			while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
			bytes = bytes.subarray(start);
		}
		const tail = bytes.toString("utf-8");
		const omitted = this.totalDecodedBytes - bytes.length;
		if (omitted === 0) {
			return { content: tail, truncated: false };
		}
		return { content: `[... ${omitted} bytes omitted ...]\n\n${tail}`, truncated: true };
	}

	private getSnapshotText(): string {
		if (this.tailStartsAtLineBoundary) {
			return this.tailText;
		}

		const firstNewline = this.tailText.indexOf("\n");
		return firstNewline === -1 ? this.tailText : this.tailText.slice(firstNewline + 1);
	}

	private pendingDecoderBytes(): number {
		let pending = 0;
		for (const decoder of this.decoders.values()) {
			pending += decoder.pendingBytes;
		}
		return pending;
	}

	private shouldUseTempFile(): boolean {
		return (
			this.totalRawBytes > this.maxBytes ||
			this.totalDecodedBytes + this.pendingDecoderBytes() > this.maxBytes ||
			this.totalLines > this.maxLines
		);
	}

	private ensureTempFile(): OutputFileStream | undefined {
		if (!this.persistOutput) {
			return undefined;
		}
		if (this.tempFile) {
			return this.tempFile;
		}
		const tempFile = createOutputFileStream(this.tempFilePrefix, ".log");
		this.tempFile = tempFile;
		for (const chunk of this.rawChunks) {
			tempFile.write(chunk);
		}
		this.rawChunks = [];
		return tempFile;
	}
}
