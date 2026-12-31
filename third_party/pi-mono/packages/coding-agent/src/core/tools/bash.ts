import { randomUUID } from "node:crypto";
import { constants, existsSync, statSync } from "node:fs";
import { access as fsAccess, stat as fsStat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { win32 } from "node:path";
import { spawn } from "child_process";
import { type Static, Type } from "typebox";
import { waitForChildProcess, waitForChildProcessExit } from "../../utils/child-process.ts";
import {
	armParentDeathGuard,
	getShellConfig,
	getShellEnv,
	killProcessTree,
	type ProcessTreeTermination,
	SHELL_COMMAND_ENV_VAR,
	type ShellConfig,
	terminateProcessTreeGracefully,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import { armWindowsJobObject, prewarmWindowsJobHost } from "../../utils/windows-job-object.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { OutputAccumulator, type OutputAccumulatorOptions, type OutputSnapshot } from "./output-accumulator.ts";
import { BASH_UPDATE_THROTTLE_MS, createShellRenderers } from "./renderers/bash.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult } from "./truncate.ts";
import { decodeOutputBuffer, readSystemEncodingAsync, setPythonUtf8Env } from "./windows-encoding.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
/** Output limit of `structuredContent.output`, which programmatic callers such as codemode scripts receive. */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}

	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
});

export const bashToolSystemPromptContribution = {
	snippet: "Execute bash commands (ls, grep, find, etc.)",
	guidelines: ["You can inspect PI_* environment variables for current model and session details."],
} as const;

export type BashToolInput = Static<typeof bashSchema>;

/**
 * Result for programmatic callers such as codemode scripts. A non-zero exit code is an error result for the model, but scripts still resolve to this value.
 * `output` is not limited like the model-facing output: callers decide how much of it reaches the model.
 */
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(
		Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
	),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

export type BashToolOutput = Static<typeof bashOutputSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file, when it could not. */
	fullOutputError?: string;
	/** MiniMax reapply (W01-C PR-09, ledger №14): typed execution outcome facts. */
	execution?: BashExecutionOutcome;
	/** MiniMax reapply (W01-C PR-09): wall-clock command timer facts, when a timeout applies. */
	timing?: { commandTimerStartedAt: number; commandDeadlineAt: number };
	/** MiniMax reapply (W01-C PR-09, ledger №43): bounded-output accounting for the preview. */
	output?: {
		rawBytes: number;
		persistence: "inline" | "complete" | "incomplete" | "host";
		persistenceError?: string;
	};
	/** MiniMax reapply (W01-C PR-09, ledger №3): exact process facts retained for consumers that need split streams. */
	processOutput?: BashProcessOutput;
}

export interface BashExecutionOutcome {
	status: "succeeded" | "failed" | "canceled";
	reason: "exited" | "signaled" | "command_timeout" | "canceled" | "spawn_failed" | "unknown";
	exitCode: number | null;
	signal?: NodeJS.Signals;
	errorCode?: string;
	/** The shell finished, but descendants kept its output pipes active until timeout. */
	shellExit?: { exitCode: number; afterSeconds: number };
	cancellationReason?: string;
	/** Failure explanation without duplicating captured command output. */
	message?: string;
}

/** Carries the same output and execution facts as a successful Bash result. */
export class BashExecutionError extends Error {
	readonly details: BashToolDetails & { execution: BashExecutionOutcome };
	readonly code?: string;

	constructor(message: string, details: BashToolDetails & { execution: BashExecutionOutcome }, options?: ErrorOptions) {
		super(message, options);
		this.name = "BashExecutionError";
		this.details = details;
		this.code = details.execution.errorCode;
	}
}

export interface BashProcessOutput {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	interrupted: boolean;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
	rawOutputPath?: string;
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashOperations {
	/** MiniMax reapply (W01-C PR-09, ledger №3): whether exec invokes the split stdout/stderr callbacks exactly. */
	readonly separatesOutputStreams?: boolean;
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options
	 * @returns Promise resolving to the exit code and, when available, terminating signal.
	 * Report signal terminations as 128 + signal number; a null exit code is treated as a failed command.
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			/** MiniMax reapply (W01-C PR-09): second argument names the stream when `separatesOutputStreams` is set. */
			onData: (data: Buffer, stream?: "stdout" | "stderr") => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
			/** MiniMax reapply (W01-C PR-09, ledger №43): best-effort process facts. A launcher spawn does not prove the user command started. */
			onProcessEvent?: (event: {
				type: "spawned" | "spawn_failed" | "timeout" | "command_dispatched" | "timer_started";
				atMs?: number;
				processRole: "shell" | "guardian_launcher";
			}) => void;
		},
	) => Promise<{ exitCode: number | null; signal?: NodeJS.Signals | null }>;
}

/**
 * Timeout of the local shell backend. Its message keeps the `timeout:<seconds>` form custom operations throw.
 * `shellExit` is set when the shell itself exited before the deadline, so the tool was only still waiting
 * because background processes kept writing to the inherited stdout/stderr pipes (#11613).
 */
class ShellTimeoutError extends Error {
	readonly shellExit: { exitCode: number; afterSeconds: number } | undefined;

	constructor(timeout: number | undefined, shellExit: { exitCode: number; afterSeconds: number } | undefined) {
		super(`timeout:${timeout}`);
		this.shellExit = shellExit;
	}
}

const GUARDED_SHELL_LAUNCHER_SOURCE = String.raw`
import { spawn } from "node:child_process";

const safeDisconnectIpc = () => {
  if (process.connected && typeof process.disconnect === "function") {
    try {
      process.disconnect();
    } catch {}
  }
};

const sendParentEvent = (event, disconnectAfter = false) => {
  if (!process.connected || typeof process.send !== "function") {
    if (disconnectAfter) safeDisconnectIpc();
    return false;
  }
  try {
    process.send(event, () => {
      if (disconnectAfter) safeDisconnectIpc();
    });
    return true;
  } catch {
    if (disconnectAfter) safeDisconnectIpc();
    return false;
  }
};

let serialized = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { serialized += chunk; });
process.stdin.once("end", () => {
  if (!serialized) {
    safeDisconnectIpc();
    process.exitCode = 125;
    return;
  }
  let payload;
  try {
    payload = JSON.parse(serialized);
  } catch (error) {
    safeDisconnectIpc();
    process.stderr.write("Failed to decode guarded shell command: " + String(error) + "\n");
    process.exitCode = 125;
    return;
  }
  let settled = false;
  const handleSpawnError = (error) => {
    if (settled) return;
    settled = true;
    process.exitCode = 126;
    const errObj = error && typeof error === "object" ? error : {};
    const proxied = sendParentEvent({
      type: "spawn_error",
      message: error instanceof Error ? error.message : String(error),
      code: typeof errObj.code === "string" ? errObj.code : undefined,
      errno: typeof errObj.errno === "number" ? errObj.errno : undefined,
      syscall: typeof errObj.syscall === "string" ? errObj.syscall : undefined,
      path: typeof errObj.path === "string" ? errObj.path : undefined,
    }, true);
    if (!proxied) {
      process.stderr.write("Failed to launch guarded shell: " + String(error) + "\n");
    }
  };
  let child;
  try {
    child = spawn(payload.shell, payload.args, {
      stdio: [typeof payload.stdin === "string" ? "pipe" : "ignore", "inherit", "inherit"],
      windowsHide: true,
      env: payload.env,
    });
  } catch (syncError) {
    handleSpawnError(syncError);
    return;
  }
  child.stdin?.on("error", () => undefined);
  if (child.stdin && typeof payload.stdin === "string") child.stdin.end(payload.stdin);
  child.once("spawn", () => {
    sendParentEvent({ type: "spawned" }, false);
  });
  child.once("error", handleSpawnError);
  child.once("exit", (code) => {
    if (settled) return;
    settled = true;
    process.exitCode = code ?? 1;
    safeDisconnectIpc();
  });
});
process.stdin.resume();
`;

const GUARDED_UNIX_SHELL_LAUNCHER_SOURCE = String.raw`
IFS= read -r __mavis_guardian_ready || exit 125
exec "$@" </dev/null
`;

// Resolve the gate independently from the command environment. Using a bare
// `sh` here would let a missing or attacker-controlled PATH break or replace
// the pre-command guardian gate before registration completes.
const GUARDED_UNIX_SHELL_LAUNCHER = process.platform === "android" ? "/system/bin/sh" : "/bin/sh";

type WindowsPowerShellLanguageMode = "FullLanguage" | "ConstrainedLanguage";

const windowsPowerShellLanguageModeByShell = new Map<
	string,
	Promise<WindowsPowerShellLanguageMode | undefined>
>();

async function detectWindowsPowerShellLanguageMode(
	shell: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<WindowsPowerShellLanguageMode | undefined> {
	const child = spawn(shell, [...args, "$ExecutionContext.SessionState.LanguageMode"], {
		cwd,
		detached: false,
		env,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	let stdout = "";
	child.stdout?.on("data", (data: Buffer) => {
		if (stdout.length < 128) stdout += data.toString("utf8");
	});
	const timeout = setTimeout(() => child.kill(), 5000);
	timeout.unref?.();
	try {
		const exitCode = await waitForChildProcess(child);
		if (exitCode !== 0) return undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timeout);
	}
	const mode = stdout.trim();
	return mode === "FullLanguage" || mode === "ConstrainedLanguage" ? mode : undefined;
}

async function getWindowsPowerShellLanguageMode(
	shell: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<WindowsPowerShellLanguageMode | undefined> {
	let pending = windowsPowerShellLanguageModeByShell.get(shell);
	if (!pending) {
		pending = detectWindowsPowerShellLanguageMode(shell, args, cwd, env);
		windowsPowerShellLanguageModeByShell.set(shell, pending);
	}
	const mode = await pending;
	if (mode === undefined && windowsPowerShellLanguageModeByShell.get(shell) === pending) {
		windowsPowerShellLanguageModeByShell.delete(shell);
	}
	return mode;
}

function isExistingRegularExecutableFile(candidatePath: string): boolean {
	try {
		return existsSync(candidatePath) && statSync(candidatePath).isFile();
	} catch {
		return false;
	}
}

export function canResolveWindowsShellExecutable(
	shell: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	isRegularFile: (candidatePath: string) => boolean = isExistingRegularExecutableFile,
): boolean {
	const trimmed = shell.trim();
	if (!trimmed) return false;

	const pathExtKey = Object.keys(env).find((key) => key.toLowerCase() === "pathext");
	const rawExts = (pathExtKey ? env[pathExtKey] : undefined) || ".COM;.EXE;.BAT;.CMD";
	const exts = rawExts
		.split(";")
		.map((ext) => ext.trim())
		.filter((ext) => ext.length > 0)
		.map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
	const hasExplicitExtension = win32.extname(trimmed).length > 0;
	const candidateSuffixes = hasExplicitExtension ? [""] : ["", ...exts];

	const matchesAnySuffix = (basePath: string): boolean =>
		candidateSuffixes.some((suffix) => isRegularFile(`${basePath}${suffix}`));

	// Absolute or explicit relative path containing directory separators resolves against `cwd` using Win32 semantics.
	if (win32.isAbsolute(trimmed) || trimmed.includes("\\") || trimmed.includes("/")) {
		const resolvedBase = win32.isAbsolute(trimmed) ? trimmed : win32.resolve(cwd, trimmed);
		return matchesAnySuffix(resolvedBase);
	}

	// Bare command name: search `cwd` and each entry of `env.PATH` (case-insensitive key).
	if (matchesAnySuffix(win32.resolve(cwd, trimmed))) return true;
	const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path");
	const rawPath = pathKey ? env[pathKey] : undefined;
	if (!rawPath) return false;
	for (const rawDir of rawPath.split(";")) {
		const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
		if (!dir) continue;
		if (matchesAnySuffix(win32.join(dir, trimmed))) return true;
	}
	return false;
}

/** Shared process execution used by the built-in shell tools. */
export function createLocalShellOperations(
	shellName: string,
	resolveShellConfig: () => ShellConfig,
	options: { readonly parentDeathGuard?: boolean; readonly hostResolvedShell?: boolean } = {},
): BashOperations {
	return {
		// MiniMax reapply (W01-C PR-09, ledger №3): the local shell backend streams
		// stdout and stderr separately.
		separatesOutputStreams: true,
		exec: async (command, cwd, { onData, signal, timeout, env, onProcessEvent }) => {
			// MiniMax reapply (W01-C PR-09, ledger №43): observers never control execution.
			const observe = (
				type: "spawned" | "spawn_failed" | "timeout" | "command_dispatched" | "timer_started",
				atMs?: number,
			): void => {
				try {
					onProcessEvent?.({
						type,
						processRole: options.parentDeathGuard ? "guardian_launcher" : "shell",
						...(atMs === undefined ? {} : { atMs }),
					});
				} catch {
					// Observers never control execution.
				}
			};
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) {
				throw new Error("aborted");
			}
			const shellConfig = resolveShellConfig();
			const { shell, args } = shellConfig;
			try {
				if (!(await fsStat(cwd)).isDirectory()) {
					throw Object.assign(new Error("Not a directory"), { code: "ENOTDIR" });
				}
				await fsAccess(cwd, constants.X_OK);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				const reason =
					code === "ENOTDIR" ? "is not a directory" : code === "ENOENT" ? "does not exist" : "is not accessible";
				throw Object.assign(
					new Error(`Working directory ${reason}: ${cwd}\nCannot execute ${shellName} commands.`, { cause: error }),
					{ code },
				);
			}

			const shellEnv = { ...(env ?? getShellEnv()) };
			setPythonUtf8Env(shellEnv);
			await readSystemEncodingAsync();
			if (signal?.aborted) throw new Error("aborted");
			let shellArgs: string[];
			let stdinCommand: string | undefined;
			let isConstrainedWindowsPowerShell = false;
			if (
				options.hostResolvedShell &&
				(shellConfig.type === "powershell" || (process.platform === "win32" && shellConfig.type === "pwsh"))
			) {
				// Windows console encoding can also be inherited by PowerShell 7. Use the
				// UTF-8 transport for both Windows PowerShell families in FullLanguage.
				// ConstrainedLanguage blocks the .NET APIs used by that wrapper, so carry
				// the UTF-16 command through the process environment and evaluate it in the
				// already-constrained session instead.
				const languageMode = await getWindowsPowerShellLanguageMode(shell, args, cwd, shellEnv);
				if (signal?.aborted) throw new Error("aborted");
				if (languageMode === "ConstrainedLanguage") {
					const transport = wrapConstrainedWindowsPowerShellCommand();
					shellArgs = [...args, transport.launcher];
					shellEnv[transport.environmentVariable] = command;
					isConstrainedWindowsPowerShell = process.platform === "win32";
				} else {
					shellArgs = [...args, wrapWindowsPowerShellStdinCommand()];
					stdinCommand = command;
				}
			} else if (options.hostResolvedShell && process.platform === "win32" && shellConfig.type === "bash") {
				if (command.includes("\0")) throw new Error("Bash commands must not contain NUL bytes.");
				// MSYS argument decoding can alter backslashes in a large `bash -c`
				// script, including quoted heredoc bodies. Read the exact source before
				// evaluating it so child commands still receive EOF on stdin, as with -c.
				shellArgs = [...args, 'IFS= read -r -d "" __pi_stdin_command || :; eval "$__pi_stdin_command"'];
				stdinCommand = command;
			} else {
				const transport = shellConfig.commandTransport ?? "argv";
				shellArgs = transport === "argv" ? [...args, command] : [...args];
				if (transport === "env") shellEnv[SHELL_COMMAND_ENV_VAR] = command;
				if (transport === "stdin") stdinCommand = command;
			}
			const guardRequired = options.parentDeathGuard === true;
			// Gate ConstrainedLanguage PowerShell and any resolvable direct-argv Windows shell
			// executable through the lightweight stdin launcher so user commands never start before
			// `await windowsJobFence.ready` assigns the launcher process to the Job Object.
			// Missing explicit paths and bare/relative names that cannot be resolved on `shellEnv`
			// `PATH` + `PATHEXT` fall through to direct `spawn` so native `ENOENT` + `spawn_failed`
			// diagnostics remain unchanged.
			const canGateDirectArgvShellOnWindows =
				process.platform === "win32" &&
				stdinCommand === undefined &&
				(isConstrainedWindowsPowerShell || canResolveWindowsShellExecutable(shell, cwd, shellEnv));
			const useWindowsStdinLauncher =
				process.platform === "win32" && (guardRequired || canGateDirectArgvShellOnWindows);
			if (process.platform === "win32") {
				await prewarmWindowsJobHost();
			}
			if (signal?.aborted) throw new Error("aborted");
			const proxyInnerShellEvents = useWindowsStdinLauncher && !guardRequired;
			let proxiedShellSpawnError: NodeJS.ErrnoException | undefined;
			const child = useWindowsStdinLauncher
				? spawn(process.execPath, ["--input-type=module", "--eval", GUARDED_SHELL_LAUNCHER_SOURCE], {
						cwd,
						detached: false,
						env: {
							...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
							...(process.env.windir ? { windir: process.env.windir } : {}),
							...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
						},
						stdio: proxyInnerShellEvents ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"],
						windowsHide: true,
					})
				: guardRequired
					? spawn(
							GUARDED_UNIX_SHELL_LAUNCHER,
							[
								"-c",
								GUARDED_UNIX_SHELL_LAUNCHER_SOURCE,
								"mavis-guarded-shell",
								shell,
								...shellArgs,
							],
							{
								cwd,
								detached: true,
								env: shellEnv,
								stdio: ["pipe", "pipe", "pipe"],
								windowsHide: true,
							},
						)
					: spawn(shell, shellArgs, {
							cwd,
							detached: process.platform !== "win32",
							env: shellEnv,
							stdio: [stdinCommand !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
							windowsHide: true,
						});
			if (proxyInnerShellEvents) {
				child.on("message", (msg: unknown) => {
					if (!msg || typeof msg !== "object") return;
					const eventType = Reflect.get(msg, "type");
					if (eventType === "spawned") {
						observe("spawned");
					} else if (eventType === "spawn_error") {
						const errMsg =
							typeof Reflect.get(msg, "message") === "string"
								? String(Reflect.get(msg, "message"))
								: `Failed to spawn ${shell}`;
						const code = Reflect.get(msg, "code");
						const errno = Reflect.get(msg, "errno");
						const syscall = Reflect.get(msg, "syscall");
						const errPath = Reflect.get(msg, "path");
						proxiedShellSpawnError = Object.assign(new Error(errMsg), {
							...(typeof code === "string" ? { code } : {}),
							...(typeof errno === "number" ? { errno } : {}),
							...(typeof syscall === "string" ? { syscall } : {}),
							...(typeof errPath === "string" ? { path: errPath } : {}),
						});
						observe("spawn_failed");
					}
				});
			} else {
				child.once("spawn", () => observe("spawned"));
			}
			child.once("error", () => observe("spawn_failed"));
			if (child.pid) trackDetachedChildPid(child.pid);
			const windowsJobFence =
				process.platform === "win32" && child.pid
					? armWindowsJobObject(child.pid, { killOnParentDeath: guardRequired })
					: undefined;
			const parentDeathGuard =
				guardRequired && child.pid ? armParentDeathGuard(child.pid) : undefined;
			// Attach streams and spawn/exit listeners before awaiting the guardian
			// ACK. The guarded child is only a launcher at this point: it cannot run
			// the user command until the registered parent writes the payload.
			child.stdout?.on("data", (data: Buffer) => onData(data, "stdout"));
			child.stderr?.on("data", (data: Buffer) => onData(data, "stderr"));
			child.stdin?.on("error", () => undefined);
			if (!guardRequired && !windowsJobFence && stdinCommand !== undefined) {
				child.stdin?.end(stdinCommand);
			}
			const startedAt = performance.now();
			let shellExitedAfterMs: number | undefined;
			let exitedBeforeDeadlineAfterMs: number | undefined;
			child.once("exit", () => {
				shellExitedAfterMs = performance.now() - startedAt;
			});
			const childCompletion = waitForChildProcessExit(child);
			let stoppedBy: "abort" | "timeout" | undefined;
			let timeoutHandle: NodeJS.Timeout | undefined;
			// Stop/timeout send SIGTERM to the process group first so shell
			// `trap ... TERM` cleanup can run, then escalate to SIGKILL after a
			// grace window. The first stop cause owns the escalation and result;
			// output emitted during cleanup cannot replace an earlier timeout.
			let killEscalation: ProcessTreeTermination | undefined;
			const scheduleGracefulKill = () => {
				if (!child.pid) return;
				killEscalation?.();
				killEscalation = terminateProcessTreeGracefully(child.pid);
			};
			const onAbort = () => {
				if (stoppedBy) return;
				stoppedBy = "abort";
				scheduleGracefulKill();
			};
			if (signal) {
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}

			try {
				if (guardRequired && !parentDeathGuard) {
					child.stdin?.destroy();
					if (child.pid) killProcessTree(child.pid);
					await childCompletion.catch(() => undefined);
					throw new Error("Failed to start parent-death guardian");
				}
				try {
					await parentDeathGuard?.ready;
				} catch (error) {
					child.stdin?.destroy();
					if (child.pid) killProcessTree(child.pid);
					await childCompletion.catch(() => undefined);
					throw error;
				}
				// Ensure Windows Job Object assignment finishes in the NT kernel before writing
				// the user command payload to `child.stdin`, closing the pre-ASSIGN grandchild race.
				if (windowsJobFence) {
					await windowsJobFence.ready;
				}
				if (useWindowsStdinLauncher) {
					if (signal?.aborted) {
						// Closing stdin without a payload retires the launcher without
						// ever spawning the user shell. This makes cancel-vs-ACK atomic
						// from the command's point of view.
						child.stdin?.end();
					} else {
						child.stdin?.end(
							JSON.stringify({ shell, args: shellArgs, stdin: stdinCommand, env: shellEnv }),
						);
						if (guardRequired) observe("command_dispatched");
					}
				} else if (guardRequired) {
					if (signal?.aborted) {
						child.stdin?.end();
					} else {
						child.stdin?.end("ready\n");
						observe("command_dispatched");
					}
				} else if (windowsJobFence && stdinCommand !== undefined) {
					if (signal?.aborted) {
						child.stdin?.end();
					} else {
						child.stdin?.end(stdinCommand);
					}
				}
				// Set timeout if provided.
				if (timeoutMs !== undefined) {
					const timerStartedAt = Date.now();
					timeoutHandle = setTimeout(() => {
						if (stoppedBy) return;
						stoppedBy = "timeout";
						observe("timeout");
						exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
						scheduleGracefulKill();
					}, timeoutMs);
					observe("timer_started", timerStartedAt);
				}
				// Handle shell spawn errors and wait for the process to terminate without hanging
				// on inherited stdio handles held by detached descendants.
				const termination = await childCompletion;
				if (proxiedShellSpawnError) {
					throw proxiedShellSpawnError;
				}
				if (stoppedBy === "abort") {
					throw new BashExecutionError("aborted", {
						execution: {
							status: "canceled",
							reason: "canceled",
							exitCode: null,
							...(termination.signal ? { signal: termination.signal } : {}),
							cancellationReason: formatCancellationReason(signal),
							message: "Command aborted",
						},
					});
				}
				if (stoppedBy === "timeout") {
					// `shellExit` tells a shell that never finished from background processes that
					// kept its output pipes active until the deadline (#11613).
					const shellExit =
						exitedBeforeDeadlineAfterMs === undefined
							? undefined
							: {
									exitCode: toShellExitCode(termination),
									afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10,
								};
					const cause = new ShellTimeoutError(timeout, shellExit);
					const message =
						`Command timed out after ${timeout} seconds` +
						(shellExit
							? `. The shell exited with code ${shellExit.exitCode} after ${shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`
							: "");
					throw new BashExecutionError(
						cause.message,
						{
							execution: {
								status: "failed",
								reason: "command_timeout",
								exitCode: null,
								...(termination.signal ? { signal: termination.signal } : {}),
								...(shellExit ? { shellExit } : {}),
								message,
							},
						},
						{ cause },
					);
				}
				return { exitCode: toShellExitCode(termination), signal: termination.signal };
			} finally {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (signal) signal.removeEventListener("abort", onAbort);
				// waitForChildProcess resolves when the SHELL exits, which is not
				// the same as the process GROUP being empty: a command may background
				// a SIGTERM-ignoring descendant that outlives the shell. Only cancel
				// the pending SIGKILL escalation once the group is actually gone
				// (kill(-pid, 0) throws ESRCH); otherwise leave the timer armed so the
				// grace-window SIGKILL still reaps surviving descendants. This keeps
				// the PID-reuse guard for the common case while never leaking a
				// runaway process on stop/timeout.
				if (killEscalation) {
					if (process.platform === "win32") {
						// `taskkill /T` may leave a stubborn descendant behind even
						// after the root shell exits. Keep the guardian armed until the
						// scheduled `/F /T` pass has actually been launched.
						await killEscalation.settled;
					} else if (!child.pid) {
						killEscalation();
					} else {
						try {
							process.kill(-child.pid, 0);
							// Group still has members. Do not disarm the guardian during
							// the grace window: if this host is SIGKILLed, it must finish
							// the same cleanup independently.
							await killEscalation.settled;
						} catch {
							// ESRCH: group empty, safe to cancel the pending SIGKILL.
							killEscalation();
						}
					}
				}
				await parentDeathGuard?.disarm();
				if (windowsJobFence) {
					if (stoppedBy === "abort" || stoppedBy === "timeout") {
						await windowsJobFence.terminate();
					} else {
						await windowsJobFence.release();
					}
				}
				if (child.pid) untrackDetachedChildPid(child.pid);
			}
		},
	};
}

/**
 * A signal-killed shell has no exit code. Use the standard shell convention so
 * callers do not mistake the termination for a successful command.
 */
function toShellExitCode(termination: { exitCode: number | null; signal: NodeJS.Signals | null }): number {
	return (
		termination.exitCode ?? (termination.signal ? 128 + (osConstants.signals[termination.signal] ?? 0) : 1)
	);
}

/** MiniMax reapply (W01-C PR-09): carry the abort reason into typed execution facts. */
function formatCancellationReason(signal?: AbortSignal): string | undefined {
	if (!signal?.aborted) return undefined;
	return signal.reason instanceof Error
		? signal.reason.message
		: typeof signal.reason === "string"
			? signal.reason
			: undefined;
}

function wrapConstrainedWindowsPowerShellCommand(): {
	launcher: string;
	environmentVariable: string;
} {
	const nonce = randomUUID().replaceAll("-", "");
	const environmentVariable = `MAVIS_POWERSHELL_SOURCE_${nonce.toUpperCase()}`;
	const source = `$__mavis${nonce}Source`;
	return {
		environmentVariable,
		// Windows PowerShell 5.1 exits 0 after Invoke-Expression regardless of the
		// native command's exit code; propagate it explicitly or failures report success.
		launcher: `${source} = $env:${environmentVariable}; Remove-Item -LiteralPath 'Env:${environmentVariable}'; Invoke-Expression ${source}; exit $LASTEXITCODE`,
	};
}

function wrapWindowsPowerShellStdinCommand(): string {
	// PowerShell child scopes can read their parent scope. Use a per-execution
	// nonce so the validation transport cannot shadow stable user variable names.
	const prefix = `__mavis${randomUUID().replaceAll("-", "")}`;
	const source = `$${prefix}Source`;
	const tokens = `$${prefix}Tokens`;
	const errors = `$${prefix}Errors`;
	const ast = `$${prefix}Ast`;
	const requirements = `$${prefix}Requirements`;
	const module = `$${prefix}Module`;
	const snapIn = `$${prefix}SnapIn`;
	const loadedSnapIn = `$${prefix}LoadedSnapIn`;
	const identity = `$${prefix}Identity`;
	const principal = `$${prefix}Principal`;
	return [
		"[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
		"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
		"$OutputEncoding = [System.Text.Encoding]::UTF8",
		`${source} = [Console]::In.ReadToEnd()`,
		`${tokens} = $null`,
		`${errors} = $null`,
		`${ast} = [System.Management.Automation.Language.Parser]::ParseInput(${source}, [ref]${tokens}, [ref]${errors})`,
		`if (${errors}.Count) { throw ${errors}[0] }`,
		`${requirements} = ${ast}.ScriptRequirements`,
		`if (${requirements}) {`,
		`  if (${requirements}.RequiredPSVersion -and $PSVersionTable.PSVersion -lt ${requirements}.RequiredPSVersion) { throw ('PowerShell {0} is required' -f ${requirements}.RequiredPSVersion) }`,
		`  if (${requirements}.RequiredPSEditions.Count -and ${requirements}.RequiredPSEditions -notcontains $PSVersionTable.PSEdition) { throw ('PowerShell edition {0} is required' -f (${requirements}.RequiredPSEditions -join ', ')) }`,
		`  if (${requirements}.RequiredApplicationId -and ${requirements}.RequiredApplicationId -ne $ShellId) { throw ('PowerShell ShellId {0} is required' -f ${requirements}.RequiredApplicationId) }`,
		`  foreach (${module} in ${requirements}.RequiredModules) { Import-Module -FullyQualifiedName ${module} -ErrorAction Stop }`,
		`  foreach (${snapIn} in ${requirements}.RequiresPSSnapIns) {`,
		`    ${loadedSnapIn} = Get-PSSnapin -Name ${snapIn}.Name -ErrorAction SilentlyContinue`,
		`    if (-not ${loadedSnapIn}) { Add-PSSnapin -Name ${snapIn}.Name -ErrorAction Stop; ${loadedSnapIn} = Get-PSSnapin -Name ${snapIn}.Name -ErrorAction Stop }`,
		`    if (${snapIn}.Version -and ${loadedSnapIn}.Version -lt ${snapIn}.Version) { throw ('PowerShell snap-in {0} version {1} is required' -f ${snapIn}.Name, ${snapIn}.Version) }`,
		"  }",
		`  if (${requirements}.IsElevationRequired) {`,
		`    ${identity} = [System.Security.Principal.WindowsIdentity]::GetCurrent()`,
		`    ${principal} = New-Object System.Security.Principal.WindowsPrincipal -ArgumentList ${identity}`,
		`    if (-not ${principal}.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator privileges are required' }`,
		"  }",
		"}",
		`& ([ScriptBlock]::Create(${source}))`,
		// Windows PowerShell 5.1 exits 0 after a scriptblock invocation regardless of
		// the native command's exit code; propagate it explicitly or failures report success.
		"exit $LASTEXITCODE",
	].join("; ");
}

/**
 * Create bash operations using pi's built-in local shell execution backend.
 *
 * This is useful for extensions that intercept user_bash and still want pi's
 * standard local shell behavior while wrapping or rewriting commands.
 */
export function createLocalBashOperations(
	options?: {
		/** Terminate the command tree when this process dies without running its cleanup. */
		parentDeathGuard?: boolean;
	} & (
		| { shellPath?: string; shellConfig?: never }
		/** Host-resolved shell; the host owns discovery and availability validation. */
		| { shellConfig: ShellConfig; shellPath?: never }
	),
): BashOperations {
	const shellConfig = options?.shellConfig;
	if (shellConfig && options.shellPath !== undefined) {
		throw new Error("shellConfig and shellPath are mutually exclusive");
	}
	return createLocalShellOperations(
		shellConfig?.type ?? "bash",
		() => shellConfig ?? getShellConfig(options?.shellPath),
		{
			...(options?.parentDeathGuard ? { parentDeathGuard: true } : {}),
			...(shellConfig ? { hostResolvedShell: true } : {}),
		},
	);
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	exposeSessionEnvironment: boolean,
	ctx: ExtensionContext | undefined,
): BashSpawnContext {
	const env = { ...getShellEnv() };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	if (exposeSessionEnvironment && ctx) {
		const model = ctx.model;
		env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (model) {
			env.PI_PROVIDER = model.provider;
			env.PI_MODEL = model.id;
		}
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** MiniMax reapply (W01-C PR-09): host-specific preview and persistence policy; defaults retain Pi's tail preview. */
	output?: OutputAccumulatorOptions;
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current Pi session metadata as PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
}

/**
 * MiniMax reapply (W01-C PR-09, ledger №3): keep a split stream only while it
 * remains small enough to return exactly.
 */
const BASH_SPLIT_STREAM_MAX_BYTES = DEFAULT_MAX_BYTES;
const BASH_SPLIT_STREAM_MAX_LINES = DEFAULT_MAX_LINES;

class BashProcessStreamCapture {
	private chunks: Buffer[] = [];
	private bytes = 0;
	private completedLines = 0;
	private hasOpenLine = false;
	private truncated = false;

	append(data: Buffer): void {
		if (this.truncated) return;
		this.bytes += data.length;
		for (const byte of data) {
			if (byte === 0x0a) {
				this.completedLines++;
				this.hasOpenLine = false;
			} else {
				this.hasOpenLine = true;
			}
		}
		if (
			this.bytes > BASH_SPLIT_STREAM_MAX_BYTES ||
			this.completedLines + (this.hasOpenLine ? 1 : 0) > BASH_SPLIT_STREAM_MAX_LINES
		) {
			this.truncated = true;
			this.chunks = [];
			return;
		}
		this.chunks.push(Buffer.from(data));
	}

	snapshot(): { content: string; truncated: boolean } {
		return {
			content: this.truncated ? "" : decodeOutputBuffer(Buffer.concat(this.chunks)),
			truncated: this.truncated,
		};
	}
}

export type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

export interface ShellToolConfig {
	name: string;
	label: string;
	shellName: string;
	prompt: string;
	promptSnippet: string;
	promptGuidelines?: readonly string[];
	tempFilePrefix: string;
}

export function createShellToolDefinition(
	cwd: string,
	config: ShellToolConfig,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const ops = options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath });
	const commandPrefix = options?.commandPrefix;
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	const outputOptions = options?.output;
	return {
		name: config.name,
		label: config.label,
		description: `Execute a ${config.shellName} command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.`,
		promptSnippet: config.promptSnippet,
		promptGuidelines: exposeSessionEnvironment && config.promptGuidelines ? [...config.promptGuidelines] : undefined,
		parameters: bashSchema,
		outputSchema: bashOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ command, timeout }: { command: string; timeout?: number },
			signal?: AbortSignal,
			onUpdate?,
			ctx?: ExtensionContext,
		) {
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			const spawnContext = resolveSpawnContext(
				resolvedCommand,
				ctx?.cwd || cwd,
				spawnHook,
				exposeSessionEnvironment,
				ctx,
			);
			const output = new OutputAccumulator({ tempFilePrefix: config.tempFilePrefix, ...outputOptions });
			// MiniMax reapply (W01-C PR-09, ledger №3): exact split-stream captures for
			// Compatible PostToolUse consumers.
			const stdout = new BashProcessStreamCapture();
			const stderr = new BashProcessStreamCapture();
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;
			// MiniMax reapply (W01-C PR-09, ledger №14): command timer facts from the
			// operations layer, when it observes the timer arming.
			let timing: BashToolDetails["timing"];

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						...outputFileDetails(snapshot),
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer, stream?: "stdout" | "stderr") => {
				if (!acceptingOutput) return;
				// MiniMax reapply (W01-C PR-09, ledger №43): split streams feed both the
				// combined preview and the exact per-stream captures.
				output.append(data, stream);
				if (stream === "stdout") stdout.append(data);
				if (stream === "stderr") stderr.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				const stdoutSnapshot = stdout.snapshot();
				const stderrSnapshot = stderr.snapshot();
				// The file path is only final after closing: a write can still fail while the file flushes.
				// MiniMax reapply (W01-C PR-09, ledger №43): a persistence failure degrades
				// the full-output reference instead of failing a command that already ran.
				await output.closeTempFile();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				const persistenceError =
					snapshot.fullOutputFile?.kind === "failed" ? snapshot.fullOutputFile.error : undefined;
				return { snapshot, stdoutSnapshot, stderrSnapshot, persistenceError };
			};

			const formatOutput = (finished: Awaited<ReturnType<typeof finishOutput>>, emptyText = "(no output)") => {
				const { snapshot } = finished;
				const truncation = snapshot.truncation;
				let text = snapshot.content || emptyText;
				let details: BashToolDetails | undefined;
				// MiniMax reapply (W01-C PR-09, ledger №43): the host owning the preview
				// policy also owns the model-facing notices — no Pi footer here.
				if (outputOptions?.strategy === "head_tail") {
					return {
						text,
						details: {
							...(truncation.truncated ? { truncation } : {}),
							...outputFileDetails(snapshot),
						},
					};
				}
				if (truncation.truncated) {
					details = { truncation, ...outputFileDetails(snapshot) };
					const file = snapshot.fullOutputFile;
					const fullOutput =
						file?.kind === "failed"
							? `Could not save the full output: ${file.error}`
							: `Full output: ${file?.path}`;
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is ${lastLineSize}). ${fullOutput}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutput}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullOutput}]`;
					}
				}
				return { text, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
			// MiniMax reapply (W01-C PR-09): every result carries the same output and
			// execution facts — success and failure alike.
			const resultDetails = (
				finished: Awaited<ReturnType<typeof finishOutput>>,
				execution: BashExecutionOutcome,
			): BashToolDetails & { execution: BashExecutionOutcome } => ({
				...formatOutput(finished).details,
				execution,
				...(timing ? { timing } : {}),
				...(outputOptions
					? {
							output: {
								rawBytes: finished.snapshot.rawBytes,
								persistence: finished.persistenceError
									? ("incomplete" as const)
									: outputOptions.persistOutput === false
										? ("host" as const)
										: finished.snapshot.fullOutputPath
											? ("complete" as const)
											: ("inline" as const),
								...(finished.persistenceError ? { persistenceError: finished.persistenceError } : {}),
							},
						}
					: {}),
				...(ops.separatesOutputStreams
					? {
							processOutput: {
								stdout: finished.stdoutSnapshot.content,
								stderr: finished.stderrSnapshot.content,
								exitCode: execution.exitCode,
								interrupted: execution.reason === "canceled" || execution.reason === "command_timeout",
								stdoutTruncated: finished.stdoutSnapshot.truncated,
								stderrTruncated: finished.stderrSnapshot.truncated,
								rawOutputPath: finished.snapshot.fullOutputPath,
							},
						}
					: {}),
			});
			const startedAt = performance.now();

			try {
				let exitCode: number | null;
				let exitSignal: NodeJS.Signals | null | undefined;
				let spawnFailed = false;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout,
						env: spawnContext.env,
						// MiniMax reapply (W01-C PR-09, ledger №43): timer and spawn facts flow
						// to the result details; observers never control execution.
						onProcessEvent: (event) => {
							if (event.type === "spawn_failed") spawnFailed = true;
							if (event.type === "timer_started" && event.atMs !== undefined && timeout !== undefined) {
								timing = { commandTimerStartedAt: event.atMs, commandDeadlineAt: event.atMs + timeout * 1000 };
							}
						},
					});
					exitCode = result.exitCode;
					exitSignal = result.signal;
				} catch (err) {
					const finished = await finishOutput();
					const { text } = formatOutput(finished, "");
					// MiniMax reapply (W01-C PR-09, ledger №14): typed execution facts from
					// the operations layer; plain errors keep the legacy protocol.
					let execution: BashExecutionOutcome;
					if (err instanceof BashExecutionError) {
						execution = err.details.execution;
					} else {
						const message = err instanceof Error ? err.message : String(err);
						const errorCode =
							err instanceof Error && "code" in err && typeof (err as { code?: unknown }).code === "string"
								? ((err as { code: string }).code)
								: undefined;
						const canceled = signal?.aborted || message === "aborted";
						const legacyTimeout = message.startsWith("timeout:") ? message.slice("timeout:".length) : undefined;
						execution = {
							status: canceled ? "canceled" : "failed",
							reason: canceled
								? "canceled"
								: legacyTimeout !== undefined
									? "command_timeout"
									: spawnFailed
										? "spawn_failed"
										: "unknown",
							exitCode: null,
							...(canceled ? { cancellationReason: formatCancellationReason(signal) } : {}),
							...(errorCode ? { errorCode } : {}),
							message: canceled
								? "Command aborted"
								: legacyTimeout !== undefined
									? `Command timed out after ${legacyTimeout} seconds`
									: message,
						};
					}
					throw new BashExecutionError(appendStatus(text, execution.message ?? "Command failed"), resultDetails(finished, execution), {
						cause: err,
					});
				}

				const finished = await finishOutput();
				const { text: outputText } = formatOutput(finished);
				// MiniMax reapply (W01-C PR-09, ledger №14): typed outcome facts on the
				// success path too; a nonzero exit stays a returned error result so
				// programmatic callers keep their structured output.
				const execution: BashExecutionOutcome = {
					status: !exitSignal && exitCode === 0 ? "succeeded" : "failed",
					reason: exitSignal ? "signaled" : exitCode === null ? "unknown" : "exited",
					exitCode,
					...(exitSignal ? { signal: exitSignal } : {}),
				};
				if (exitCode === null) {
					execution.message = "Command terminated without an exit code";
					throw new BashExecutionError(appendStatus(outputText, execution.message), resultDetails(finished, execution));
				}
				const wallTimeSeconds = Math.round((performance.now() - startedAt) / 100) / 10;
				const fullOutput = await output.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES);
				const structuredContent: BashToolOutput = {
					output: fullOutput.content,
					truncated: fullOutput.truncated,
					...(fullOutput.truncated && finished.snapshot.fullOutputFile?.kind === "saved"
						? { full_output_path: finished.snapshot.fullOutputFile.path }
						: {}),
					...(fullOutput.truncated && finished.snapshot.fullOutputFile?.kind === "failed"
						? { full_output_error: finished.snapshot.fullOutputFile.error }
						: {}),
					exit_code: exitCode,
					wall_time_seconds: wallTimeSeconds,
				};
				if (execution.status !== "succeeded") {
					execution.message = exitSignal
						? `Command terminated by signal ${exitSignal}`
						: `Command exited with code ${exitCode}`;
					return {
						content: [{ type: "text", text: appendStatus(outputText, execution.message) }],
						details: resultDetails(finished, execution),
						structuredContent,
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: outputText }],
					details: resultDetails(finished, execution),
					structuredContent,
				};
			} finally {
				clearUpdateTimer();
			}
		},
		...createShellRenderers(config.prompt),
	};
}

/** Where a snapshot's full output went: its file, or why it could not be saved. */
function outputFileDetails(snapshot: OutputSnapshot): Pick<BashToolDetails, "fullOutputPath" | "fullOutputError"> {
	const file = snapshot.fullOutputFile;
	if (file === undefined) return {};
	return file.kind === "saved" ? { fullOutputPath: file.path } : { fullOutputError: file.error };
}

const bashToolConfig: ShellToolConfig = {
	name: "bash",
	label: "bash",
	shellName: "bash",
	prompt: "$",
	promptSnippet: bashToolSystemPromptContribution.snippet,
	promptGuidelines: bashToolSystemPromptContribution.guidelines,
	tempFilePrefix: "pi-bash",
};

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	return createShellToolDefinition(cwd, bashToolConfig, options);
}

export function createBashTool(cwd: string, options?: BashToolOptions): TypeBoxAgentTool<typeof bashSchema> {
	const definition = createBashToolDefinition(cwd, options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
