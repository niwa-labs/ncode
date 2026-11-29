import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import path from "node:path";
import type { CodemodeModuleLoader, CodemodeScriptRoots } from "../types.ts";

export type PtcScriptLoadStatus = "not_found" | "rejected";
export type PtcScriptScope = "project" | "user" | "skill";

export interface LoadedPtcScript {
	readonly path: string;
	readonly scope: PtcScriptScope;
	readonly sha256: string;
	readonly source: string;
}

export class PtcScriptLoadError extends Error {
	readonly status: PtcScriptLoadStatus;

	constructor(status: PtcScriptLoadStatus, message: string) {
		super(message);
		this.name = "PtcScriptLoadError";
		this.status = status;
	}
}

const WIN_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const JS_MODULE_EXT = /\.(?:mjs|js)$/i;

/**
 * Resolve an `import()` specifier inside `run_code` using the exact precedence
 * rules for local script files:
 * 1. empty -> rejected
 * 2. UNC path (`\\` or `//`) -> rejected
 * 3. Windows drive path (`C:\...`) -> `path.win32.resolve`
 * 4. URL scheme (`node:`, `file:`, `https:`, ...) -> rejected
 * 5. `~`, `~/...`, `~\...` -> resolved from `roots.homeDir`
 * 6. absolute path -> `path.resolve`
 * 7. bare specifier (no separator and no `.mjs`/`.js` extension) -> rejected
 * 8. relative path -> resolved from `dirname(base)` when `base` is absolute,
 *    otherwise from `roots.workspaceDir`
 */
export function resolvePtcScriptSpecifier(
	baseModuleName: string,
	specifier: string,
	roots: CodemodeScriptRoots,
): string {
	const trimmed = specifier.trim();
	if (!trimmed) {
		throw new PtcScriptLoadError("rejected", "run_code script specifier is empty.");
	}
	if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
		throw new PtcScriptLoadError(
			"rejected",
			`run_code scripts cannot import the UNC path ${trimmed}; only local file paths are supported.`,
		);
	}
	if (WIN_DRIVE_PATH.test(trimmed)) {
		return path.win32.resolve(trimmed);
	}
	if (URL_SCHEME.test(trimmed)) {
		throw new PtcScriptLoadError(
			"rejected",
			`run_code scripts cannot import ${trimmed}; only file paths are supported.`,
		);
	}
	if (trimmed === "~") {
		return path.resolve(roots.homeDir);
	}
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return path.resolve(roots.homeDir, trimmed.slice(2));
	}
	if (path.isAbsolute(trimmed)) {
		return path.resolve(trimmed);
	}
	if (!/[\\/]/.test(trimmed) && !JS_MODULE_EXT.test(trimmed)) {
		throw new PtcScriptLoadError(
			"rejected",
			`run_code scripts cannot import the bare module name ${trimmed}; use a file path.`,
		);
	}
	const baseDir = path.isAbsolute(baseModuleName) ? path.dirname(baseModuleName) : roots.workspaceDir;
	return path.resolve(baseDir, trimmed);
}

interface AllowedRoot {
	readonly dir: string;
	readonly scope: PtcScriptScope;
}

function tryRealpath(target: string): string | undefined {
	try {
		return realpathSync(target);
	} catch {
		return undefined;
	}
}

function isPathInside(root: string, candidate: string): boolean {
	const rel = path.relative(root, candidate);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function collectAllowedRoots(roots: CodemodeScriptRoots): {
	readonly entries: readonly AllowedRoot[];
	readonly displayDirs: readonly string[];
} {
	const entries: AllowedRoot[] = [];
	const displayDirs: string[] = [];
	const seen = new Set<string>();

	const addRoot = (rawDir: string, scope: PtcScriptScope, display: boolean) => {
		if (display) displayDirs.push(rawDir);
		const real = tryRealpath(rawDir);
		if (!real || seen.has(real)) return;
		seen.add(real);
		entries.push({ dir: real, scope });
	};

	if (roots.project) addRoot(roots.project, "project", true);
	addRoot(roots.user, "user", true);
	for (const skillRoot of roots.skills) {
		addRoot(skillRoot, "skill", true);
		const realSkillRoot = tryRealpath(skillRoot);
		if (!realSkillRoot) continue;
		let dirents;
		try {
			dirents = readdirSync(realSkillRoot, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const dirent of dirents) {
			if (!dirent.isSymbolicLink()) continue;
			const target = tryRealpath(path.join(realSkillRoot, dirent.name));
			if (!target || seen.has(target)) continue;
			try {
				if (statSync(target).isDirectory() && existsSync(path.join(target, "SKILL.md"))) {
					seen.add(target);
					entries.push({ dir: target, scope: "skill" });
				}
			} catch {
				// Skip broken or unreadable symlink targets.
			}
		}
	}

	return { entries, displayDirs };
}

function formatAllowedDirsSuffix(displayDirs: readonly string[]): string {
	return displayDirs.length > 0 ? ` Allowed directories: ${displayDirs.join(", ")}.` : "";
}

/**
 * Validate and read a normalized script path under `roots`. Enforces realpath
 * containment, `.mjs`/`.js` extension, and regular-file non-blocking open.
 */
export function readPtcScript(resolvedPath: string, roots: CodemodeScriptRoots): LoadedPtcScript {
	const { entries, displayDirs } = collectAllowedRoots(roots);
	const allowedSuffix = formatAllowedDirsSuffix(displayDirs);

	let real: string;
	try {
		real = realpathSync(resolvedPath);
	} catch {
		throw new PtcScriptLoadError("not_found", `run_code script was not found: ${resolvedPath}.${allowedSuffix}`);
	}

	const matched = entries.find((entry) => isPathInside(entry.dir, real));
	if (!matched) {
		throw new PtcScriptLoadError(
			"rejected",
			`run_code script is outside the allowed directories: ${resolvedPath}.${allowedSuffix}`,
		);
	}

	if (!JS_MODULE_EXT.test(real)) {
		throw new PtcScriptLoadError("rejected", `run_code script must be a .mjs or .js file: ${resolvedPath}`);
	}

	let source: string;
	let fd: number | undefined;
	try {
		if (!lstatSync(real).isFile()) {
			throw new PtcScriptLoadError("rejected", `run_code script is not a regular file: ${resolvedPath}`);
		}
		const flags = constants.O_RDONLY | (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
		fd = openSync(real, flags);
		if (!fstatSync(fd).isFile()) {
			throw new PtcScriptLoadError("rejected", `run_code script is not a regular file: ${resolvedPath}`);
		}
		source = readFileSync(fd, "utf8");
	} catch (error) {
		if (error instanceof PtcScriptLoadError) throw error;
		throw new PtcScriptLoadError(
			"rejected",
			`run_code script could not be read: ${resolvedPath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort descriptor close.
			}
		}
	}

	const sha256 = createHash("sha256").update(source, "utf8").digest("hex");
	return { path: real, scope: matched.scope, sha256, source };
}

export interface CreatePtcScriptModuleLoaderOptions {
	readonly onScriptLoaded?: (script: { path: string; scope: PtcScriptScope; sha256: string }) => void;
	readonly onScriptRejected?: (status: PtcScriptLoadStatus) => void;
}

/**
 * Create a synchronous `quickjs-wasi` `moduleLoader` backed by `roots`.
 */
export function createPtcScriptModuleLoader(
	roots: CodemodeScriptRoots,
	options: CreatePtcScriptModuleLoaderOptions = {},
): CodemodeModuleLoader {
	let lastSpecifier = "";
	return {
		normalize(baseName: string, specifier: string): string {
			if (specifier.trim()) lastSpecifier = specifier.trim();
			try {
				return resolvePtcScriptSpecifier(baseName, specifier, roots);
			} catch (error) {
				if (specifier.trim()) {
					options.onScriptRejected?.(error instanceof PtcScriptLoadError ? error.status : "rejected");
				}
				throw error;
			}
		},
		load(moduleName: string): string {
			if (!moduleName.trim()) {
				options.onScriptRejected?.("rejected");
				throw new PtcScriptLoadError(
					"rejected",
					`run_code script import was refused: ${lastSpecifier || "an unnamed module"}.`,
				);
			}
			try {
				const script = readPtcScript(moduleName, roots);
				options.onScriptLoaded?.({ path: script.path, scope: script.scope, sha256: script.sha256 });
				return script.source;
			} catch (error) {
				options.onScriptRejected?.(error instanceof PtcScriptLoadError ? error.status : "rejected");
				throw error;
			}
		},
	};
}
