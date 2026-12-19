"""Builds ``mcode exec`` argv. Mirrors ``packages/code-sdk/src/args.ts``."""

from __future__ import annotations

import os

from .errors import MCodeInvocationError
from .types import RunOptions, ThreadOptions

_PERMISSIONS = {"smart", "full", "off"}
_PROMPT_TIERS = {"full", "core", "mini", "lightweight"}
_PROMPT_MODES = {"tui", "coding", "work"}
_WORKER_COMPACTION_STRATEGIES = {"wire_verbatim", "off"}
_STRATEGY_EFFORTS = {"minimal", "low", "medium", "high", "xhigh", "max"}
_ADVISOR_MODES = {"off", "tool", "verify", "proactive"}
_ADVISOR_SOURCES = {"auto", "worker"}
MAX_ADVISOR_EVERY_STEPS = 1000
MAX_ADVISOR_COOLDOWN_STEPS = 1000
MAX_TIMEOUT_MS = 2**31 - 1


def validate_thread_options(options: ThreadOptions, resuming: bool) -> None:
    if options.permission is not None and options.permission not in _PERMISSIONS:
        raise MCodeInvocationError(
            f"permission must be smart, full or off; received {options.permission!r}."
        )
    if options.mode is not None and (not isinstance(options.mode, str) or not options.mode.strip()):
        raise MCodeInvocationError("mode must be a non-empty string.")
    if resuming and options.mode is not None:
        raise MCodeInvocationError(
            f'mode "{options.mode}" requires a new Thread; it cannot be resumed.'
        )
    if options.prompt is not None and options.prompt not in _PROMPT_TIERS:
        raise MCodeInvocationError(
            f"prompt must be full, core, mini or lightweight; received {options.prompt!r}."
        )
    if resuming and options.prompt is not None and options.prompt != "full":
        raise MCodeInvocationError(
            f'prompt "{options.prompt}" requires a new Thread; it cannot be resumed.'
        )
    if options.prompt_mode is not None and options.prompt_mode not in _PROMPT_MODES:
        raise MCodeInvocationError(
            f"prompt_mode must be tui, coding or work; received {options.prompt_mode!r}."
        )
    if options.compaction is not None and options.compaction not in _WORKER_COMPACTION_STRATEGIES:
        raise MCodeInvocationError(
            f"compaction must be wire_verbatim or off; received {options.compaction!r}."
        )
    if options.advisor_mode is not None and options.advisor_mode not in _ADVISOR_MODES:
        raise MCodeInvocationError(
            "advisor_mode must be off, tool, verify or proactive; "
            f"received {options.advisor_mode!r}."
        )
    if options.advisor_effort is not None and options.advisor_effort not in _STRATEGY_EFFORTS:
        raise MCodeInvocationError(
            "advisor_effort must be minimal, low, medium, high, xhigh or max; "
            f"received {options.advisor_effort!r}."
        )
    if options.advisor_source is not None and options.advisor_source not in _ADVISOR_SOURCES:
        raise MCodeInvocationError(
            f"advisor_source must be auto or worker; received {options.advisor_source!r}."
        )
    if options.advisor_every_steps is not None and (
        not _positive_int(options.advisor_every_steps)
        or options.advisor_every_steps > MAX_ADVISOR_EVERY_STEPS
    ):
        raise MCodeInvocationError(
            f"advisor_every_steps must be an integer between 1 and {MAX_ADVISOR_EVERY_STEPS}."
        )
    if options.proactive_compaction is not None and not isinstance(
        options.proactive_compaction, bool
    ):
        raise MCodeInvocationError("proactive_compaction must be a boolean.")
    if options.advisor_cooldown_steps is not None and (
        not _non_negative_int(options.advisor_cooldown_steps)
        or options.advisor_cooldown_steps > MAX_ADVISOR_COOLDOWN_STEPS
    ):
        raise MCodeInvocationError(
            f"advisor_cooldown_steps must be an integer between 0 and {MAX_ADVISOR_COOLDOWN_STEPS}."
        )


def _positive_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _non_negative_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def validate_run_options(options: RunOptions) -> None:
    if options.timeout_ms is not None and (
        not _positive_int(options.timeout_ms) or options.timeout_ms > MAX_TIMEOUT_MS
    ):
        raise MCodeInvocationError(
            f"timeout_ms must be a positive integer no greater than {MAX_TIMEOUT_MS}."
        )
    if options.max_steps is not None and not _positive_int(options.max_steps):
        raise MCodeInvocationError("max_steps must be a positive integer.")


def build_exec_args(
    *,
    thread: ThreadOptions,
    session_id: str | None,
    run: RunOptions,
    config_path: str | None = None,
    system_prompt_file: str | None = None,
    append_system_prompt_file: str | None = None,
) -> list[str]:
    """The prompt travels over stdin and system prompts through temp files; values use the
    ``--flag=value`` form so a value starting with ``-`` is never parsed as a flag."""
    args = [
        "exec",
        "--output-format=stream-json",
        "--input=-",
        "--input-format=json",
        f"--cwd={os.path.abspath(thread.cwd or os.getcwd())}",
    ]

    def push(flag: str, value: str | None) -> None:
        if value is not None:
            args.append(f"{flag}={value}")

    push("--model", thread.model)
    push("--effort", thread.effort)
    push("--permission", thread.permission)
    push("--prompt-mode", thread.prompt_mode)
    push("--compaction", thread.compaction)
    if thread.proactive_compaction is True:
        args.append("--proactive-compaction")
    elif thread.proactive_compaction is False:
        args.append("--no-proactive-compaction")
    push("--advisor", thread.advisor)
    push("--advisor-mode", thread.advisor_mode)
    push("--advisor-effort", thread.advisor_effort)
    push("--advisor-source", thread.advisor_source)
    if thread.advisor_every_steps is not None:
        push("--advisor-every-steps", str(thread.advisor_every_steps))
    if thread.advisor_cooldown_steps is not None:
        push("--advisor-cooldown-steps", str(thread.advisor_cooldown_steps))
    push("--config", config_path)
    if session_id is None:
        push("--mode", thread.mode)
        push("--prompt", thread.prompt)
    else:
        push("--session", session_id)
    push("--system-prompt-file", system_prompt_file)
    push("--append-system-prompt-file", append_system_prompt_file)
    for file in run.files:
        push("--file", file)
    if run.timeout_ms is not None:
        push("--timeout", f"{run.timeout_ms}ms")
    if run.max_steps is not None:
        push("--max-steps", str(run.max_steps))
    return args
