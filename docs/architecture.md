# Ncode architecture

By default, `ncode`, `ncode exec`, and `ncode acp` connect to a shared local daemon for the active profile. Because the daemon owns active sessions and background tasks, you can close the terminal or detach an ACP client while work continues in the background. Interactive startup tasks such as daily account check-in run only in the terminal UI; headless and ACP runs skip them.

```mermaid
flowchart TD
    tui["Terminal UI · ncode"] --> daemon["Local profile daemon"]
    exec["Headless CLI · ncode exec"] --> daemon
    acp["ACP orchestrators & clients · ncode acp"] --> daemon
    daemon --> runtime["Durable local runtime · sessions, turns and tools"]
    runtime --> history["Per-session history · SQLite / Zstd"]
    runtime --> orchestration["Shared scheduling and delegation log"]
    runtime --> context["Context preparation & compaction"]
    context --> pi["Pi agent loop"]
    pi <--> provider["Configured model provider"]
```

Pass `--no-daemon` on `ncode`, `ncode exec`, or `ncode acp` (or set `NCODE_SERVER_MODE=off` / legacy `MCODE_SERVER_MODE=off`) to host the runtime directly inside the current process instead of connecting to the profile daemon. In-process `--no-daemon` runs execute on the exact same durable turn engine, session store, and tool-policy layer while keeping spawned tool processes inside the caller's process tree. On the terminal welcome screen, **Server online** means the terminal is connected to its local daemon. [Daemon commands](installation.md#local-daemon)

## What happens to my prompt?

The runtime starts a durable turn. Pi's provider adapter streams the model reply while its agent loop calls tools and feeds their results into the next model request. The runtime enforces tool ceilings and permission modes, forwarding approval prompts and interactive questionnaires to the attached client. While the agent is busy, you can steer the active turn immediately, manage queued follow-ups for subsequent turns, or ask a concurrent read-only side question. Ncode records both when input is accepted and when it reaches model context. [Turn system](../packages/local-runtime-v2/src/service/turn-system) · [Input delivery](../packages/input-delivery)

When a parent agent is waiting for a subagent, new steering input can release that wait immediately. The child keeps running in the background while the parent answers right away, and when the child finishes, its result is delivered back to the parent session. [Subagent recovery scenarios](../packages/local-runtime-v2/test/integration/reactive-task-batch-recovery.e2e.test.ts)

## What can an ACP orchestrator or client control?

Start the ACP server over stdio with `ncode acp`. Its `initialize` response advertises supported extensions under `_meta["minimax-code/extensions"]` alongside standard ACP session creation, loading, resuming, and forking.

An orchestrator or host client (such as [Niwa](https://github.com/niwa-labs/niwa)) can call `session/history` to open and page through a transcript without taking over a running session or sending a prompt. The first page returns the most recent entries; follow `nextCursor` for older pages. Tool calls and their results carry matching IDs so the client can pair each invocation with its output, and compaction summaries are marked explicitly. [History contract and paging tests](../packages/tui/test/unit/acp-session-history.test.ts)

After reconnecting, a client can call `mcode/session/turn_status` to inspect the active turn, latest recorded activity, and queue depth. Clients that track individual turns can attach a UUID to `session/prompt` under `_meta["minimax-code/turnId"]`; if the stream detaches, calling `mcode/session/turn_result` with the session ID and turn ID reports whether the turn is pending, missing, completed, failed, or aborted. A completed result returns the committed final answer—even if the stream dropped early or only reasoning had streamed before detach—while a failed result includes a redacted diagnostic `reason` (or `null` when none was recorded). A stream close alone never implies turn completion.

Beyond history and turn recovery, Ncode's ACP control plane exposes live mid-turn steering (`mcode/session/steer`), durable queue inspection and mutation (list, enqueue, update, delete, or promote a queued item into a live steer via `mcode/session/queue/*`), concurrent read-only side questions against live session context, subagent delegation inspection, transcript paging, messaging, and stopping (`mcode/session/delegation/*`), and long-running session goal management (`mcode/session/goal/*`) with live update notifications. Per-session config options keep model, reasoning effort, context compression mode, plan/default mode, and permission mode isolated per session, while human-in-the-loop tool approvals (including *Always deny*) and two-way interactive questionnaires with structured responses flow through ACP client interactions. [ACP extensions](../packages/tui/src/acp/extensions.ts)

To control tool visibility per process or per session:

- Run `ncode acp --no-builtin-tools` to disable every built-in tool while exposing configured profile and workspace MCP servers (the same flag is supported on `ncode exec`).
- Run `ncode acp --no-builtin-tools --session-mcp-only` to expose only the MCP servers the client passes in `session/new` (and re-supplies in `session/load` after a restart; an empty list exposes no tools). Both flags host the runtime in-process (`--no-daemon`); their environment equivalents are `NCODE_NO_BUILTIN_TOOLS=1` and `NCODE_SESSION_MCP_ONLY=1` (with legacy `MCODE_*` fallbacks).
- To keep an explicit subset of built-in tools for a session, pass `_meta["minimax-code/toolPolicy"]` (for example `{ "allow": ["read", "bash"] }`, or `{ "allow": [] }` for none) with `session/new`. Names outside Ncode's stable tool catalog are rejected before the session is created. The ceiling persists for the life of the session across restarts (`session/load` and `session/resume` accept it again), inherits automatically on session fork, can only narrow over time, restricts MCP access to client-supplied session servers, and blocks disallowed tools before execution across every route (including programmatic tool execution and MCP invocation). `mcode/session/tools` reports the active policy, stable catalog, and effective tools. [Tool policy tests](../packages/tui/test/unit/acp-tool-policy.test.ts)

## How does a long conversation fit?

Each session stores its history in its own SQLite database with Zstd compression. For each model call, the runtime prepares the active window from that store—reusing converted messages, using placeholders for images outside the media budget, and applying the session's selected context compression strategy without mutating stored history. In durable mode, Ncode starts preparing a summary in the background at 50% of the model window. At the blocking threshold (75% by default, capped to preserve model output reserve), the next call joins that background job instead of stalling from scratch. Messages that arrived while the summary was being written stay in the recent tail, and earlier turns remain browsable in the transcript. [Session storage](../packages/local-runtime-v2/src/service/session-system/messages/history/durable-session-stores.ts) · [Model context](../packages/local-runtime-v2/src/service/turn-system/compaction/context-wire.ts)

## What happens when I come back?

Run `ncode --continue` in the same workspace and profile to reopen the latest conversation, or `ncode --session` to choose one. A reconnecting client can request events after the last sequence it observed; if that event is older than the replay window, the daemon reports the gap explicitly while the full saved conversation remains available. [Event replay](../packages/mcoded/src/hub.ts)

Ncode uses Pi Durable's commit and watch APIs over its SQLite/Zstd backend, using Chord to reconstruct current document state from saved changes. Alongside per-session conversation stores, the runtime keeps a shared durable log for scheduling and delegation. If a background task or subagent finishes just before a stop or restart, startup recovery detects any saved result whose notification is still pending and schedules delivery back to the parent session. [Orchestration](../packages/local-runtime-v2/src/service/orchestration/runtime-orchestration.ts) · [Startup recovery](../packages/local-runtime-v2/src/runtime.ts)

## Where to look in the source

The CLI and ACP entry points live in `packages/tui`, the daemon in `packages/mcoded`, and the durable session runtime in `packages/local-runtime-v2` (sharing permission and sandboxing primitives with `packages/local-runtime`). Pi, Pi Durable, and Chord are bundled under `third_party/`. [Dependency notices](../THIRD_PARTY_NOTICES.md) · [Verification](verification.md)
