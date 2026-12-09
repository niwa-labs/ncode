import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getExifOrientation } from "../src/utils/exif-orientation.ts";
import {
	ImageResizeWorkerTimeoutError,
	resizeImage,
	resizeImageInWorker,
} from "../src/utils/image-resize.ts";
import * as imageResizeCore from "../src/utils/image-resize-core.ts";

function buildTiffOrientation(orientation: number, littleEndian = true): Uint8Array {
	const buf = new ArrayBuffer(26);
	const view = new DataView(buf);
	// Byte order: "II" (little-endian) or "MM" (big-endian)
	view.setUint16(0, littleEndian ? 0x4949 : 0x4d4d, false);
	// TIFF magic: 42
	view.setUint16(2, 42, littleEndian);
	// IFD0 offset: 8
	view.setUint32(4, 8, littleEndian);
	// Entry count: 1
	view.setUint16(8, 1, littleEndian);
	// Tag 0x0112 (Orientation), type SHORT (3), count 1, value = orientation
	view.setUint16(10, 0x0112, littleEndian);
	view.setUint16(12, 3, littleEndian);
	view.setUint32(14, 1, littleEndian);
	view.setUint16(18, orientation, littleEndian);
	// Next IFD offset: 0
	view.setUint32(22, 0, littleEndian);
	return new Uint8Array(buf);
}

function asciiBytes(text: string): Uint8Array {
	return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

function buildWebpChunk(fourCC: string, payload: Uint8Array, declaredSize = payload.byteLength): Uint8Array {
	const header = new Uint8Array(8);
	header.set(asciiBytes(fourCC), 0);
	new DataView(header.buffer).setUint32(4, declaredSize >>> 0, true);
	const pad = payload.byteLength % 2 === 1 ? new Uint8Array([0]) : new Uint8Array(0);
	return concatBytes(header, payload, pad);
}

function buildWebp(chunks: Uint8Array[], declaredRiffSize?: number): Uint8Array {
	const body = concatBytes(asciiBytes("WEBP"), ...chunks);
	const riffHeader = new Uint8Array(8);
	riffHeader.set(asciiBytes("RIFF"), 0);
	new DataView(riffHeader.buffer).setUint32(4, (declaredRiffSize ?? body.byteLength) >>> 0, true);
	return concatBytes(riffHeader, body);
}

function buildJpegSegment(marker: number, payload: Uint8Array, declaredLength?: number): Uint8Array {
	const length = declaredLength ?? payload.byteLength + 2;
	const header = new Uint8Array([0xff, marker, (length >> 8) & 0xff, length & 0xff]);
	return concatBytes(header, payload);
}

const TINY_PNG_BYTES = new Uint8Array(
	Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
		"base64",
	),
);

describe("EXIF orientation parser safety and correctness", () => {
	it("terminates immediately on crafted WebP with chunkSize = 0xFFFFFFF8 (-8 signed)", () => {
		const poisoned = buildWebp([buildWebpChunk("VP8X", new Uint8Array(10), 0xfffffff8)]);
		const start = performance.now();
		expect(getExifOrientation(poisoned)).toBe(1);
		expect(performance.now() - start).toBeLessThan(100);
	});

	it("handles WebP with chunkSize = 0xFFFFFFFF and truncated RIFF container safely", () => {
		const maxChunk = buildWebp([buildWebpChunk("JUNK", new Uint8Array(4), 0xffffffff)]);
		expect(getExifOrientation(maxChunk)).toBe(1);

		const exifChunk = buildWebpChunk("EXIF", buildTiffOrientation(6));
		// Truncate RIFF size before EXIF chunk completes
		const truncatedRiff = buildWebp([exifChunk], 12);
		expect(getExifOrientation(truncatedRiff)).toBe(1);
	});

	it("parses valid WebP EXIF orientation 6 across odd-sized preceding chunks and sliced views", () => {
		const oddChunk = buildWebpChunk("JUNK", new Uint8Array([1, 2, 3]));
		const tiff = buildTiffOrientation(6, true);
		const webpRawTiff = buildWebp([oddChunk, buildWebpChunk("EXIF", tiff)]);
		expect(getExifOrientation(webpRawTiff)).toBe(6);

		const exifPrefix = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
		const webpPrefixed = buildWebp([oddChunk, buildWebpChunk("EXIF", concatBytes(exifPrefix, tiff))]);
		expect(getExifOrientation(webpPrefixed)).toBe(6);

		// Verify DataView respects non-zero byteOffset on sliced Uint8Array
		const padded = concatBytes(new Uint8Array([0xaa, 0xbb, 0xcc]), webpPrefixed, new Uint8Array([0xdd]));
		const slice = padded.subarray(3, 3 + webpPrefixed.byteLength);
		expect(getExifOrientation(slice)).toBe(6);
	});

	it("handles malformed JPEG segment lengths (0 and 1) without hanging", () => {
		const soi = new Uint8Array([0xff, 0xd8]);
		const lenZero = concatBytes(soi, new Uint8Array([0xff, 0xe0, 0x00, 0x00, 0xff, 0xd9]));
		const lenOne = concatBytes(soi, new Uint8Array([0xff, 0xe0, 0x00, 0x01, 0xff, 0xd9]));
		expect(getExifOrientation(lenZero)).toBe(1);
		expect(getExifOrientation(lenOne)).toBe(1);
	});

	it("handles JPEG standalone markers (RST0/TEM), fill 0xFF bytes, SOS stop, and valid orientation 8", () => {
		const soi = new Uint8Array([0xff, 0xd8]);
		const exifPrefix = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
		const app1Be = buildJpegSegment(0xe1, concatBytes(exifPrefix, buildTiffOrientation(8, false)));

		// Standalone markers (0xFF01 TEM, 0xFFD0 RST0) + fill 0xFF byte before APP1
		const validJpeg = concatBytes(
			soi,
			new Uint8Array([0xff, 0x01, 0xff, 0xd0, 0xff]),
			app1Be,
			new Uint8Array([0xff, 0xd9]),
		);
		expect(getExifOrientation(validJpeg)).toBe(8);

		// APP1 placed after SOS (0xFFDA) must not be scanned
		const afterSos = concatBytes(soi, new Uint8Array([0xff, 0xda, 0x00, 0x02]), app1Be);
		expect(getExifOrientation(afterSos)).toBe(1);
	});

	it("rejects invalid TIFF byte order, magic number, or ifdOffset < 8", () => {
		const badMagic = buildTiffOrientation(6, true);
		new DataView(badMagic.buffer).setUint16(2, 99, true);
		expect(getExifOrientation(buildWebp([buildWebpChunk("EXIF", badMagic)]))).toBe(1);

		const badIfdOffset = buildTiffOrientation(6, true);
		new DataView(badIfdOffset.buffer).setUint32(4, 4, true);
		expect(getExifOrientation(buildWebp([buildWebpChunk("EXIF", badIfdOffset)]))).toBe(1);

		const badOrder = buildTiffOrientation(6, true);
		badOrder[0] = 0x12;
		badOrder[1] = 0x34;
		expect(getExifOrientation(buildWebp([buildWebpChunk("EXIF", badOrder)]))).toBe(1);
	});
});

describe("image resize worker timeout", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects with ImageResizeWorkerTimeoutError and terminates a hung worker", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-resize-timeout-"));
		tempDirs.push(dir);
		const hangingWorkerPath = join(dir, "hang-worker.mjs");
		writeFileSync(
			hangingWorkerPath,
			'import { parentPort } from "node:worker_threads"; parentPort.on("message", () => { setInterval(() => {}, 10_000); });\n',
		);

		let terminateCalls = 0;
		const originalTerminate = Worker.prototype.terminate;
		vi.spyOn(Worker.prototype, "terminate").mockImplementation(function (this: Worker) {
			terminateCalls += 1;
			return originalTerminate.apply(this);
		});

		const started = performance.now();
		await expect(
			resizeImageInWorker(pathToFileURL(hangingWorkerPath), TINY_PNG_BYTES, "image/png", {
				workerTimeoutMs: 60,
			}),
		).rejects.toBeInstanceOf(ImageResizeWorkerTimeoutError);
		expect(performance.now() - started).toBeLessThan(2_000);
		expect(terminateCalls).toBe(1);
	});

	it("returns null on worker timeout without falling back to resizeImageInProcess", async () => {
		// Prevent the worker from receiving the message so it stays alive until workerTimeoutMs fires.
		vi.spyOn(Worker.prototype, "postMessage").mockImplementation(() => undefined);
		const inProcessSpy = vi.spyOn(imageResizeCore, "resizeImageInProcess");

		const result = await resizeImage(TINY_PNG_BYTES, "image/png", { workerTimeoutMs: 60 });
		expect(result).toBeNull();
		expect(inProcessSpy).not.toHaveBeenCalled();
	});
});
