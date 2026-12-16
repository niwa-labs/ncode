"""Builds ``mcode exec`` argv. Mirrors ``packages/code-sdk/src/args.ts``."""

from __future__ import annotations

import os

from .errors import MCodeInvocationError
from .types import RunOptions, ThreadOptions

_PERMISSIONS = {"smart", "full", "off"}
_PROMPT_TIERS = {"full", "core", "mini", "lightweight"}
_PROMPT_MODES = {"tui", "coding", "work"}
_CONTEXT_STRATEGY_MODES = {"raw", "graph", "fold"}
_STAGE_MODES = {"off", "track", "steer"}
_WORKER_COMPACTION_STRATEGIES = {"wire_verbatim", "structured_graph", "structured_fold", "off"}
_THINKER_COMPACTION_STRATEGIES = {"wire_verbatim", "hybrid_rollover", "off"}
_STRATEGY_EFFORTS = {"minimal", "low", "medium", "high", "xhigh", "max"}
_ADVISOR_MODES = {"off", "tool", "proactive", "guarded", "adaptive"}
_ADVISOR_SOURCES = {"auto", "worker", "thinker_raw", "evidence"}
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
    if options.context_mode is not None and options.context_mode not in _CONTEXT_STRATEGY_MODES:
        raise MCodeInvocationError(
            f"context_mode must be raw, graph or fold; received {options.context_mode!r}."
        )
    if options.stages is not None and options.stages not in _STAGE_MODES:
        raise MCodeInvocationError(
            f"stages must be off, track or steer; received {options.stages!r}."
        )
    if options.compaction is not None and options.compaction not in _WORKER_COMPACTION_STRATEGIES:
        raise MCodeInvocationError(
            "compaction must be wire_verbatim, structured_graph, structured_fold or off; "
            f"received {options.compaction!r}."
        )
    if (
        options.thinker_compaction is not None
        and options.thinker_compaction not in _THINKER_COMPACTION_STRATEGIES
    ):
        raise MCodeInvocationError(
            "thinker_compaction must be wire_verbatim, hybrid_rollover or off; "
            f"received {options.thinker_compaction!r}."
        )
    if options.thinker_effort is not None and options.thinker_effort not in _STRATEGY_EFFORTS:
        raise MCodeInvocationError(
            "thinker_effort must be minimal, low, medium, high, xhigh or max; "
            f"received {options.thinker_effort!r}."
        )
    if (
        options.thinker_advisor_effort is not None
        and options.thinker_advisor_effort not in _STRATEGY_EFFORTS
    ):
        raise MCodeInvocationError(
            "thinker_advisor_effort must be minimal, low, medium, high, xhigh or max; "
            f"received {options.thinker_advisor_effort!r}."
        )
    if options.advisor_mode is not None and options.advisor_mode not in _ADVISOR_MODES:
        raise MCodeInvocationError(
            "advisor_mode must be off, tool, proactive, guarded or adaptive; "
            f"received {options.advisor_mode!r}."
        )
    if options.advisor_effort is not None and options.advisor_effort not in _STRATEGY_EFFORTS:
        raise MCodeInvocationError(
            "advisor_effort must be minimal, low, medium, high, xhigh or max; "
            f"received {options.advisor_effort!r}."
        )
    if options.advisor_source is not None and options.advisor_source not in _ADVISOR_SOURCES:
        raise MCodeInvocationError(
            "advisor_source must be auto, worker, thinker_raw or evidence; "
            f"received {options.advisor_source!r}."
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
    push("--context-mode", thread.context_mode)
    push("--stages", thread.stages)
    push("--compaction", thread.compaction)
    push("--thinker-compaction", thread.thinker_compaction)
    if thread.proactive_compaction is True:
        args.append("--proactive-compaction")
    elif thread.proactive_compaction is False:
        args.append("--no-proactive-compaction")
    push("--thinker-model", thread.thinker_model)
    push("--thinker-effort", thread.thinker_effort)
    push("--thinker-advisor", thread.thinker_advisor)
    push("--thinker-advisor-effort", thread.thinker_advisor_effort)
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
