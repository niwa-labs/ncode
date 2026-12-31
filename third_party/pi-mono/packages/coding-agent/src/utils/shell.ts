import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { delimiter, join, win32 } from "node:path";
import { spawn, spawnSync } from "child_process";
import { getBinDir } from "../config.ts";

export interface ShellConfig {
	shell: string;
	args: string[];
	/** How the command reaches the shell: appended to `args` (default), written to stdin, or set in `SHELL_COMMAND_ENV_VAR`. */
	commandTransport?: "argv" | "stdin" | "env";
	/**
	 * MiniMax reapply (W01-C PR-09 zone): shell discriminator for platform-specific
	 * host behavior (encoding prefixes, quoting, capability reporting). The 0.79
	 * fork carried it; product code classifies shells by it.
	 */
	type: "bash" | "sh" | "pwsh" | "powershell";
}

/** Environment variable that carries the command when `commandTransport` is `"env"`. */
export const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND";

// Keep in sync with packages/durable/src/env/node.ts.
function isLegacyWslBashPath(path: string): boolean {
	const normalized = win32.normalize(path).toLowerCase();
	const systemRoot = process.env.SystemRoot;
	if (systemRoot) {
		if (!/^[a-z]:[\\/]/i.test(systemRoot)) return false;
		return ["System32", "Sysnative"].some(
			(directory) => normalized === win32.join(systemRoot, directory, "bash.exe").toLowerCase(),
		);
	}
	// Fall back to conventional launcher paths only when the Windows directory is unknown.
	return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

// Keep in sync with packages/durable/src/env/node.ts.
// Bash builds for Windows (Git Bash, MSYS2, Cygwin) parse their command line with the Cygwin
// runtime, which silently cuts quoted arguments after about 8 KB and splits unquoted ones at
// newlines (#12340), so `bash -c <command>` can run only part of a command. The command goes in
// an environment variable instead, which arrives whole or not at all. The runner drops the
// variable before the command runs so child processes do not inherit it, and fails if it is
// missing, for callers that still append the command to `args`. The `unset` shares the
// command's first line, so `$LINENO` and error line numbers match `bash -c`; `--` keeps a
// command that starts with `-` from being read as an option of `eval`.
const WINDOWS_ENV_COMMAND_RUNNER = `: "\${${SHELL_COMMAND_ENV_VAR}?pi: the command was not passed in ${SHELL_COMMAND_ENV_VAR}}"; eval -- "unset ${SHELL_COMMAND_ENV_VAR}; $${SHELL_COMMAND_ENV_VAR}"`;

function getBashShellConfig(shell: string): ShellConfig {
	if (isLegacyWslBashPath(shell)) return { shell, args: ["-s"], commandTransport: "stdin", type: "bash" };
	if (process.platform === "win32" && isWindowsBashPath(shell)) {
		return { shell, args: ["-c", WINDOWS_ENV_COMMAND_RUNNER], commandTransport: "env", type: "bash" };
	}
	return { shell, args: ["-c"], type: "bash" };
}

// Other custom shells keep argv. Launchers under WindowsApps (the `bash.exe` alias and its
// package directories) start WSL, which does not receive Windows environment variables.
function isWindowsBashPath(path: string): boolean {
	const segments = win32.normalize(path).toLowerCase().split("\\");
	const name = segments.pop();
	return (name === "bash.exe" || name === "bash") && !segments.includes("windowsapps");
}

// Matches harness-v2's pathExists (packages/durable/src/env/node.ts).
// On Unix this is identical to existsSync() (both are access(F_OK)), just
// spelled with try/catch. On Windows we explicitly avoid existsSync(): its
// extra stat check rejects runnable Store aliases (nodejs/node#36790).
function shellPathExists(path: string): boolean {
	try {
		accessSync(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

function findExecutableOnPath(executable: string): string | null {
	if (process.platform === "win32") {
		// Windows: use 'where' and check the returned path.
		try {
			const result = spawnSync("where", [executable], {
				encoding: "utf-8",
				timeout: 5000,
				windowsHide: true,
			});
			if (result.status === 0 && result.stdout) {
				const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
				if (firstMatch && shellPathExists(firstMatch)) {
					return firstMatch;
				}
			}
		} catch {
			// Ignore errors
		}
		return null;
	}

	// Unix: Use 'which' and trust its output (handles Termux and special filesystems)
	try {
		const result = spawnSync("which", [executable], { encoding: "utf-8", timeout: 5000 });
		if (result.status === 0 && result.stdout) {
			const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
			if (firstMatch) {
				return firstMatch;
			}
		}
	} catch {
		// Ignore errors
	}
	return null;
}

// Keep in sync with packages/durable/src/env/node.ts.
// Git for Windows reports its POSIX shell as `<root>/usr/bin/sh.exe`.
const GIT_FOR_WINDOWS_SHELL_SUFFIX = win32.join("usr", "bin", "sh.exe");

/**
 * Find Git Bash of the Git for Windows installation whose git.exe is on PATH. Git itself reports
 * where it is installed (`git var GIT_SHELL_PATH`, Git 2.47+), so this works for any install
 * directory and any PATH layout (`cmd`, `bin`, `mingw64\bin`, `ucrt64\bin`, package-manager shims).
 * It returns `<root>\bin\bash.exe`, not the shell Git reports: that launcher sets up MSYSTEM and
 * PATH, without which `usr\bin\bash.exe` cannot find tools like `ls`.
 */
function findGitBashOfGitOnPath(): string | null {
	const git = findExecutableOnPath("git.exe");
	if (!git) return null;
	const result = spawnSync(git, ["var", "GIT_SHELL_PATH"], { encoding: "utf-8", timeout: 5000, windowsHide: true });
	if (result.status !== 0) return null;
	const gitShell = win32.normalize(result.stdout.trim());
	if (!gitShell.toLowerCase().endsWith(`\\${GIT_FOR_WINDOWS_SHELL_SUFFIX}`)) return null;
	const bash = win32.join(gitShell.slice(0, -GIT_FOR_WINDOWS_SHELL_SUFFIX.length), "bin", "bash.exe");
	return shellPathExists(bash) ? bash : null;
}

/**
 * Resolve shell configuration based on platform and an optional explicit shell path.
 * Resolution order:
 * 1. User-specified shellPath
 * 2. On Windows: Git Bash in known locations, then Git Bash of git on PATH, then bash on PATH
 * 3. On Unix: /bin/bash, then bash on PATH, then fallback to sh
 */
export function getShellConfig(customShellPath?: string): ShellConfig {
	// 1. Check user-specified shell path
	if (customShellPath) {
		if (shellPathExists(customShellPath)) {
			return getBashShellConfig(customShellPath);
		}
		throw new Error(`Custom shell path not found: ${customShellPath}`);
	}

	if (process.platform === "win32") {
		// 2. Try Git Bash in known locations
		const paths: string[] = [];
		const programFiles = process.env.ProgramFiles;
		if (programFiles) {
			paths.push(`${programFiles}\\Git\\bin\\bash.exe`);
		}
		const programFilesX86 = process.env["ProgramFiles(x86)"];
		if (programFilesX86) {
			paths.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
		}

		for (const path of paths) {
			if (shellPathExists(path)) {
				return getBashShellConfig(path);
			}
		}

		// 3. Git Bash installed elsewhere, found through git on PATH. This must precede the generic
		// bash.exe lookup, which usually finds the WSL launcher in System32 first.
		const gitBash = findGitBashOfGitOnPath();
		if (gitBash) {
			return getBashShellConfig(gitBash);
		}

		// 4. Fallback: search bash.exe on PATH (Cygwin, MSYS2, WSL, etc.)
		const bashOnPath = findExecutableOnPath("bash.exe");
		if (bashOnPath) {
			return getBashShellConfig(bashOnPath);
		}

		throw new Error(
			`No bash shell found. Options:\n` +
				`  1. Install Git for Windows: https://git-scm.com/download/win\n` +
				`  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n` +
				"  3. Set shellPath in settings.json\n\n" +
				`Searched Git Bash in:\n${paths.map((p) => `  ${p}`).join("\n")}\n` +
				"  the Git for Windows installation of git.exe on PATH",
		);
	}

	// Unix: try /bin/bash, then bash on PATH, then fallback to sh
	if (shellPathExists("/bin/bash")) {
		return getBashShellConfig("/bin/bash");
	}

	const bashOnPath = findExecutableOnPath("bash");
	if (bashOnPath) {
		return getBashShellConfig(bashOnPath);
	}

	return { shell: "sh", args: ["-c"], type: "sh" };
}

export const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"] as const;

/** Resolve PowerShell on Windows, preferring PowerShell 7 when available. */
export function getPowerShellConfig(): ShellConfig {
	if (process.platform !== "win32") {
		throw new Error("The powershell tool is only available on Windows.");
	}

	let shell = findExecutableOnPath("pwsh.exe");
	// Installation directories may be on any drive and need not be on PATH.
	const programFiles = process.env.ProgramFiles;
	if (!shell && programFiles) {
		const pwsh7 = win32.join(programFiles, "PowerShell", "7", "pwsh.exe");
		if (shellPathExists(pwsh7)) shell = pwsh7;
	}
	if (shell) {
		return { shell, args: [...POWERSHELL_ARGS], type: "pwsh" };
	}

	shell = findExecutableOnPath("powershell.exe");
	const systemRoot = process.env.SystemRoot;
	if (!shell && systemRoot) {
		const windowsPowerShell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		if (shellPathExists(windowsPowerShell)) shell = windowsPowerShell;
	}

	if (!shell) {
		throw new Error("No PowerShell executable found. Install PowerShell or add powershell.exe/pwsh.exe to PATH.");
	}

	return { shell, args: [...POWERSHELL_ARGS], type: "powershell" };
}

export function getShellEnv(): NodeJS.ProcessEnv {
	const binDir = getBinDir();
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const currentPath = process.env[pathKey] ?? "";
	const pathEntries = currentPath.split(delimiter).filter(Boolean);
	const hasBinDir = pathEntries.includes(binDir);
	const updatedPath = hasBinDir ? currentPath : [binDir, currentPath].filter(Boolean).join(delimiter);

	return {
		...process.env,
		[pathKey]: updatedPath,
	};
}

/**
 * Sanitize binary output for display/storage.
 * Removes characters that crash string-width or cause display issues:
 * - Control characters (except tab, newline, carriage return)
 * - Unicode interlinear annotation characters U+FFF9..U+FFFB (crash string-width due to a bug)
 */
export function sanitizeBinaryOutput(str: string): string {
	// All removed characters are single UTF-16 code units, so surrogate pairs are never split.
	return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}

/**
 * Detached child processes must be tracked so they can be killed on parent
 * shutdown signals (SIGHUP/SIGTERM).
 */
const trackedDetachedChildPids = new Set<number>();

export function trackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.add(pid);
}

export function untrackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.delete(pid);
}

/** Kill every tracked shell process tree. On Windows this blocks until taskkill finishes. */
export function killTrackedDetachedChildren(): void {
	if (trackedDetachedChildPids.size === 0) return;
	if (process.platform === "win32") {
		// Callers exit right after this. Exiting kills the shell (libuv's job object), and taskkill /T
		// then no longer finds the shell's descendants, so wait for taskkill. windowsHide gives it its own
		// console, so a console close (SIGHUP) does not end it too.
		const pidArgs = [...trackedDetachedChildPids].flatMap((pid) => ["/PID", String(pid)]);
		spawnSync(getTaskkillPath(), ["/F", "/T", ...pidArgs], {
			stdio: "ignore",
			timeout: 2000,
			windowsHide: true,
		});
	} else {
		for (const pid of trackedDetachedChildPids) {
			killProcessTree(pid);
		}
	}
	trackedDetachedChildPids.clear();
}

// Use the trusted System32 executable so cleanup does not depend on PATH.
function getTaskkillPath(): string {
	return win32.join(resolveWindowsSystemRoot() ?? "C:\\Windows", "System32", "taskkill.exe");
}

/** Grace window between the initial process-tree SIGTERM and SIGKILL. */
export const PROCESS_TREE_TERM_GRACE_MS = 3000;

export interface ParentDeathGuard {
	/** Resolves only after the guardian has durably registered this target. */
	ready: Promise<void>;
	disarm(): Promise<void>;
}

export interface ProcessTreeTermination {
	(): void;
	/** Resolves after cancellation or after the force-kill escalation is sent. */
	settled: Promise<void>;
}

const PARENT_DEATH_GUARD_SOURCE = String.raw`
import { spawn } from "node:child_process";
import { win32 } from "node:path";

const initialPid = Number.parseInt(process.argv[1] ?? "", 10);
const initialGraceMs = Number.parseInt(process.argv[2] ?? "3000", 10);
const initialLeaseId = process.argv[3] ?? "";
const targets = new Map();
if (initialLeaseId && Number.isFinite(initialPid) && initialPid > 0) {
  targets.set(initialLeaseId, { pid: initialPid, graceMs: initialGraceMs });
}
let armed = true;
const keepAlive = setInterval(() => undefined, 60000);

const killUnix = (targetPid, signal) => {
  try { process.kill(-targetPid, signal); }
  catch {
    try { process.kill(targetPid, signal); } catch {}
  }
};

const resolveGuardianWindowsSystemRoot = (env = process.env) => {
  const sysKey = Object.keys(env).find((key) => key.toLowerCase() === "systemroot");
  const winKey = Object.keys(env).find((key) => key.toLowerCase() === "windir");
  const sysRoot = sysKey ? env[sysKey]?.trim() : undefined;
  const winDir = winKey ? env[winKey]?.trim() : undefined;
  return (sysRoot || winDir) || undefined;
};

const taskkill = (targetPid, force) => {
  const root = resolveGuardianWindowsSystemRoot();
  const executable = root ? win32.join(root, "System32", "taskkill.exe") : "taskkill.exe";
  try {
    const child = spawn(executable, [...(force ? ["/F"] : []), "/T", "/PID", String(targetPid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    const fallbackKill = () => {
      try { process.kill(targetPid, "SIGKILL"); } catch {}
    };
    child.once("error", fallbackKill);
    child.unref();
  } catch {
    try { process.kill(targetPid, "SIGKILL"); } catch {}
  }
};

const terminate = () => {
  if (!armed) return;
  armed = false;
  if (targets.size === 0) {
    clearInterval(keepAlive);
    process.exit(0);
  }
  for (const { pid: targetPid } of targets.values()) {
    if (process.platform === "win32") taskkill(targetPid, false);
    else killUnix(targetPid, "SIGTERM");
  }
  const graceMs = Math.max(0, ...[...targets.values()].map((target) => target.graceMs));
  setTimeout(() => {
    for (const { pid: targetPid } of targets.values()) {
      if (process.platform === "win32") taskkill(targetPid, true);
      else killUnix(targetPid, "SIGKILL");
    }
    clearInterval(keepAlive);
    process.exit(0);
  }, graceMs);
};

process.once("disconnect", terminate);
process.once("SIGTERM", terminate);
process.on("message", (message) => {
  if (!message || typeof message !== "object") return;
  const pid = Number(message.pid);
  const leaseId = typeof message.leaseId === "string" ? message.leaseId : "";
  if (!leaseId || !Number.isFinite(pid) || pid <= 0) return;
  if (message.type === "arm") {
    targets.set(leaseId, { pid, graceMs: Math.max(0, Number(message.graceMs) || 0) });
    process.send?.({ type: "armed", leaseId, pid });
    return;
  }
  if (message.type !== "disarm") return;
  targets.delete(leaseId);
  process.send?.({ type: "disarmed", leaseId, pid });
});
if (initialLeaseId && Number.isFinite(initialPid) && initialPid > 0) {
  process.send?.({ type: "armed", leaseId: initialLeaseId, pid: initialPid });
}
if (!process.connected) terminate();
`;

let sharedParentDeathGuardian: ReturnType<typeof spawn> | undefined;

function spawnParentDeathGuardian(
	targetPid: number,
	graceMs: number,
	leaseId: string,
): ReturnType<typeof spawn> | undefined {
	let guardian: ReturnType<typeof spawn>;
	try {
		guardian = spawn(
			process.execPath,
			["--input-type=module", "--eval", PARENT_DEATH_GUARD_SOURCE, String(targetPid), String(graceMs), leaseId],
			{
				detached: true,
				stdio: ["ignore", "ignore", "ignore", "ipc"],
				windowsHide: true,
				env: {
					...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
					...(process.env.windir ? { windir: process.env.windir } : {}),
					...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
				},
			},
		);
	} catch {
		return undefined;
	}
	sharedParentDeathGuardian = guardian;
	const forget = () => {
		if (sharedParentDeathGuardian === guardian) sharedParentDeathGuardian = undefined;
	};
	guardian.once("error", forget);
	guardian.once("exit", forget);
	guardian.unref();
	guardian.channel?.unref?.();
	return guardian;
}

/**
 * Start a tiny detached supervisor for a process group. Its IPC channel is a
 * parent-liveness lease: an uncatchable parent death closes the channel, so
 * the supervisor can still terminate the detached command tree.
 */
export function armParentDeathGuard(
	targetPid: number,
	graceMs: number = PROCESS_TREE_TERM_GRACE_MS,
): ParentDeathGuard | undefined {
	if (!Number.isFinite(targetPid) || targetPid <= 0) return undefined;
	const leaseId = randomUUID();
	const existing = sharedParentDeathGuardian?.connected ? sharedParentDeathGuardian : undefined;
	const guardian = existing ?? spawnParentDeathGuardian(targetPid, graceMs, leaseId);
	if (!guardian) return undefined;
	const ready = waitForGuardianMessage(guardian, "armed", targetPid, leaseId, {
		type: "arm",
		leaseId,
		pid: targetPid,
		graceMs,
	});
	let disarmed = false;
	return {
		ready,
		disarm: async () => {
			await ready.catch(() => undefined);
			await new Promise<void>((resolve) => {
				if (disarmed || !guardian.connected) {
					disarmed = true;
					resolve();
					return;
				}
				disarmed = true;
				const finish = () => {
					clearTimeout(timeout);
					guardian.off("message", onMessage);
					guardian.off("exit", finish);
					resolve();
				};
				const onMessage = (message: unknown) => {
					if (
						message &&
						typeof message === "object" &&
						(message as { type?: unknown }).type === "disarmed" &&
						(message as { leaseId?: unknown }).leaseId === leaseId &&
						(message as { pid?: unknown }).pid === targetPid
					) {
						finish();
					}
				};
				const timeout = setTimeout(finish, 1000);
				guardian.on("message", onMessage);
				guardian.once("exit", finish);
				guardian.send({ type: "disarm", leaseId, pid: targetPid }, (error) => {
					if (error) finish();
				});
			});
		},
	};
}

function waitForGuardianMessage(
	guardian: ReturnType<typeof spawn>,
	type: "armed",
	targetPid: number,
	leaseId: string,
	message?: { type: "arm"; leaseId: string; pid: number; graceMs: number },
): Promise<void> {
	return new Promise((resolve, reject) => {
		const finish = (error?: Error) => {
			clearTimeout(timeout);
			guardian.off("message", onMessage);
			guardian.off("exit", onExit);
			guardian.off("error", onError);
			if (error) reject(error);
			else resolve();
		};
		const onMessage = (received: unknown) => {
			if (
				received &&
				typeof received === "object" &&
				(received as { type?: unknown }).type === type &&
				(received as { leaseId?: unknown }).leaseId === leaseId &&
				(received as { pid?: unknown }).pid === targetPid
			) {
				finish();
			}
		};
		const onExit = () => finish(new Error("Parent-death guardian exited before target registration"));
		const onError = (error: Error) => finish(error);
		const timeout = setTimeout(() => finish(new Error("Parent-death guardian target registration timed out")), 1000);
		guardian.on("message", onMessage);
		guardian.once("exit", onExit);
		guardian.once("error", onError);
		if (message) {
			guardian.send(message, (error) => {
				if (error) finish(error);
			});
		}
	});
}

/** `%SystemRoot%`, falling back to `%windir%`; environment names are case-insensitive on Windows. */
export function resolveWindowsSystemRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const systemRootKey = Object.keys(env).find((key) => key.toLowerCase() === "systemroot");
	const windirKey = Object.keys(env).find((key) => key.toLowerCase() === "windir");
	const sysRoot = systemRootKey ? env[systemRootKey]?.trim() : undefined;
	const winDir = windirKey ? env[windirKey]?.trim() : undefined;
	return (sysRoot || winDir) || undefined;
}

export function resolveWindowsTaskkillPath(env: NodeJS.ProcessEnv = process.env): string {
	const windowsRoot = resolveWindowsSystemRoot(env);
	return windowsRoot ? win32.join(windowsRoot, "System32", "taskkill.exe") : "taskkill.exe";
}

/**
 * Spawn the native Windows process-tree killer without trusting PATH.
 * Spawn failures arrive through an asynchronous `error` event, so fall back
 * to terminating the root shell and let the caller's timeout/abort settle.
 */
export function spawnWindowsTaskkill(pid: number, force: boolean, env: NodeJS.ProcessEnv = process.env): void {
	const fallbackKill = () => {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Process already exited or cannot be addressed.
		}
	};

	try {
		const child = spawn(resolveWindowsTaskkillPath(env), [...(force ? ["/F"] : []), "/T", "/PID", String(pid)], {
			stdio: "ignore",
			detached: true,
			windowsHide: true,
		});
		child.once("error", fallbackKill);
		child.unref();
	} catch {
		fallbackKill();
	}
}

/**
 * Gracefully terminate a detached process tree: signal the process GROUP with
 * SIGTERM first so shell `trap ... TERM/INT` cleanup handlers can run, then
 * escalate to SIGKILL after a grace window if the tree is still alive.
 *
 * Returns a canceller that clears the pending escalation. Call it once the
 * process has actually exited so a late SIGKILL never lands on a reused
 * PID/PGID. Unlike {@link killProcessTree} (immediate SIGKILL, used for the
 * emergency node-exit cleanup), this is for user-initiated stop and timeout
 * paths where losing the cleanup trap is a real defect.
 */
export function terminateProcessTreeGracefully(
	pid: number,
	graceMs: number = PROCESS_TREE_TERM_GRACE_MS,
): ProcessTreeTermination {
	let resolveSettled!: () => void;
	const settled = new Promise<void>((resolve) => {
		resolveSettled = resolve;
	});
	let finished = false;
	let timer: NodeJS.Timeout;
	const finish = () => {
		if (finished) return;
		finished = true;
		clearTimeout(timer);
		resolveSettled();
	};
	if (process.platform === "win32") {
		// Graceful pass first (no /F), then force-kill the tree after the grace window.
		spawnWindowsTaskkill(pid, false);
		timer = setTimeout(() => {
			spawnWindowsTaskkill(pid, true);
			finish();
		}, graceMs);
		timer.unref?.();
		return Object.assign(finish, { settled });
	}

	// Unix: SIGTERM the process group, escalate to SIGKILL after the grace window.
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// Process already dead.
		}
	}
	timer = setTimeout(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Process already dead.
			}
		}
		finish();
	}, graceMs);
	timer.unref?.();
	return Object.assign(finish, { settled });
}

/**
 * Kill a process and all its children (cross-platform)
 */
export function killProcessTree(pid: number): void {
	if (process.platform === "win32") {
		try {
			const child = spawn(getTaskkillPath(), ["/F", "/T", "/PID", String(pid)], {
				stdio: "ignore",
				detached: true,
				windowsHide: true,
			});
			// A failed spawn emits "error" asynchronously; consume it to avoid crashing Node.
			child.once("error", () => {});
		} catch {
			// Ignore errors if taskkill fails.
		}
	} else {
		if (process.platform === "darwin") {
			// macOS signals group members individually after releasing the group lock. A killed
			// child can wake its waiting shell before that shell is signalled, letting `a; b`
			// start b during cancellation (#11252). Stop the group first to reduce this race;
			// this is best-effort, not an atomic freeze. SIGKILL also kills stopped processes.
			// Linux holds tasklist_lock across group signalling; child exit notification needs
			// its write lock, so the shell is signalled before observing the killed child's exit.
			try {
				process.kill(-pid, "SIGSTOP");
			} catch {
				// A failed stop must not prevent the kill attempt or its single-process fallback.
			}
		}
		// Use SIGKILL on Unix/Linux/Mac
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// Fallback to killing just the child if process group kill fails
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Process already dead
			}
		}
	}
}
