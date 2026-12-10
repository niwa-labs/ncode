# Ncode

**Ncode** is a local-first, durable coding agent and extended **Agent Client Protocol (ACP)** runtime by [Niwa Labs](https://github.com/niwa-labs)—built for both interactive terminal engineering and orchestrated multi-agent workloads in host clients like [Niwa](https://github.com/niwa-labs/niwa).

**English** · [简体中文](README_ZH.md)

[ACP & orchestration](#niwa-and-ncode) · [Quick start](#quick-start) · [Architecture](docs/architecture.md) · [Examples](docs/examples.md) · [Documentation](docs/README.md) · [Changelog](packages/tui/CHANGELOG.md)

![Compatibility: Node.js 22.19+, 24.2+, 25, and 26](docs/assets/node.svg) [![First-party default license: MIT](docs/assets/license.svg)](LICENSE-STATUS.md)

## What Ncode is

Ncode is an independent fork of MiniMax Code that evolved into a self-contained runtime for long-running local sessions and multi-agent orchestration. It combines three layers of engineering:

- **Strongest foundations from MiniMax Code:** sandboxed programmatic tool execution that batches multi-step operations outside the prompt window, **Bunny** coordinator mode for parallel worklines, `/advisor` second-opinion review, and layered local safety.
- **Latest-generation Pi core:** a modern multi-provider model engine paired with unified durable turn execution, persistent event logs, and crash-resilient task scheduling.
- **Ncode's own runtime and control-plane work:** a deeply extended ACP surface built for orchestrators like [Niwa](https://github.com/niwa-labs/niwa), stall-free background auto-compaction with selectable context compression strategies (while keeping full history browsable), a shared per-profile daemon with unified `--no-daemon` execution, strict multi-profile isolation, and multi-provider BYOK with multi-key rotation.

<a id="niwa-and-ncode"></a>

## ACP control plane for orchestrators & host clients

Most coding agents expose only a thin prompt-and-stream wrapper over ACP. Ncode treats ACP (`ncode acp`) as a primary orchestration control plane so host systems like [Niwa](https://github.com/niwa-labs/niwa) and custom agent supervisors can run, observe, steer, and recover real multi-turn workloads without fragile glue:

- **Paged session history without taking over live sessions.** Hosts can page backward through earlier messages, matched tool calls and outputs, and marked compaction summaries on demand—without claiming ownership of a running session or interrupting an active turn.
- **Disconnect-proof turn tracking and complete final answers.** Orchestrators can bind their own turn IDs, inspect active turn state, latest activity, and queue depth after reconnecting, and fetch the committed final answer or redacted failure reason even if a stream dropped mid-flight or streamed only reasoning before settling.
- **Live mid-turn steering, full queue control, and side questions.** Clients can steer an in-flight turn immediately, manage the durable follow-up queue end to end (list, enqueue, update, delete, or promote a queued item into a live steer), and ask concurrent read-only side questions against live session context without polluting the main thread.
- **Subagent delegation control and session goal lifecycle.** Hosts can inspect active and finished subagents, read delegated transcripts, send follow-up instructions to or stop running children, and create, update, or clear long-running session goals with live status notifications.
- **Strict per-session tool ceilings and session-only MCP isolation.** A host can lock any session to an explicit allowlist of built-in tools—or disable built-in tools and ambient workspace/profile MCP servers altogether so the session can reach only client-supplied MCP servers. Tool ceilings persist across restarts, inherit on session fork, and can only ever shrink.
- **Per-session model, reasoning, approvals, and questionnaires.** Configure model, reasoning effort, context compression strategy, plan/default mode, and permission policy independently per session; handle human-in-the-loop tool approvals (including *Always deny*); and drive two-way interactive questionnaires with structured responses.

See the [architecture guide](docs/architecture.md) for ACP extension details and session-isolation modes.

## Durable runtime, context & safety

- **Shared per-profile daemon with unified `--no-daemon` mode.** By default, one background daemon per profile owns active turns and subagents—close your terminal or detach a client and work keeps running until you reconnect. When scripts, wrappers, or CI jobs need an isolated single-process tree, `--no-daemon` executes on the exact same durable turn engine.
- **Background auto-compaction without turn stalls.** Long sessions begin summarizing older turns in the background while you continue working, avoiding sudden mid-task compaction pauses while keeping the full original transcript stored and browsable. Selectable context compression strategies let tool-heavy sessions stay lean without discarding history.
- **Multi-provider BYOK, key rotation, and strict profiles.** Bring your own API keys for Anthropic, OpenAI, Google Gemini, MiniMax, or compatible self-hosted servers—with multi-key rotation and an optional `/advisor` model—or sign in with a managed account. Passing `--profile <name>` isolates credentials, sessions, daemon state, MCP servers, plugins, and skills completely on one machine.
- **Interactive flow control and layered safety.** In the terminal, press `Enter` to steer an active turn, `Alt+Enter` to queue the next task, `Esc` to interrupt cleanly without losing completed tool outputs, or `/btw` for a concurrent side question; launch `ncode --bunny` to coordinate parallel worklines. Independent permission modes (`Ask`, `Auto`, `Full access`), filesystem sandboxing (`/sandbox`), and trash-routed recoverable deletes (`/delete-guard`) keep autonomous runs bounded by default.

## Four surfaces, one runtime

| Surface | Best for |
| --- | --- |
| **ACP server (`ncode acp`)** | Orchestrators and host clients such as [Niwa](https://github.com/niwa-labs/niwa) needing history paging, strict tool ceilings, live steering, queue control, delegation visibility, and disconnect recovery. |
| **Interactive terminal (`ncode`)** | Everyday coding with live diffs, plan mode (`Shift+Tab`), mid-turn steering (`Enter`), queuing (`Alt+Enter`), `/btw` side questions, `/advisor` reviews, `/skills`, and `--bunny` coordination. |
| **Headless CLI (`ncode exec`)** | Shell automation and CI pipelines, local diff reviews (`ncode exec review`), and structured JSON event or schema-validated outputs. |
| **[TypeScript SDK](packages/code-sdk/README.md)** | Embedding multi-turn headless sessions directly inside Node.js applications and services. |

## Quick start

### 1. Install

```bash
npm install -g @niwa-labs/ncode
ncode --version
```

Re-run the install command to update. Requires Node.js `22.19+` (`22.x`), `24.2+` (`24.x`), `25`, or `26`. For source builds and platform prerequisites, see the [installation guide](docs/installation.md).

### 2. Connect a model

Configure providers interactively with `/provider` and `/model` inside `ncode`, or register any compatible endpoint from the shell (`anthropic-messages`, `openai-completions`, `openai-responses`, or `google-generative-ai`):

```bash
export ANTHROPIC_API_KEY="your-api-key"
ncode provider add \
  --name anthropic \
  --base-url https://api.anthropic.com \
  --api-format anthropic-messages \
  --model claude-sonnet-4-5 \
  --api-key-env ANTHROPIC_API_KEY \
  --use
```

You can also sign in to a managed account with `ncode login` (`--region global` or `cn`). See [provider examples](docs/examples.md#2-choose-your-own-model) for custom endpoints and key rotation.

### 3. Run

```bash
ncode                                         # interactive terminal
ncode --continue                              # resume the latest session here
ncode --bunny                                 # Bunny parallel coordinator mode
ncode exec "Run tests and fix failures"       # headless run for scripts & CI
ncode acp                                     # ACP server over stdio for Niwa & orchestrators
```

Add `--profile <name>` on any command to run in an isolated profile, or `--no-daemon` for single-process execution without the background daemon. Run `ncode init` in a repository to generate project guidance in `AGENTS.md`. See [profiles and daemon management](docs/installation.md#local-daemon) for lifecycle details.

## Documentation

- [Documentation overview](docs/README.md)
- [Runtime and ACP architecture](docs/architecture.md)
- [Installation, profiles, daemon, and sandboxing](docs/installation.md)
- [Provider configuration and examples](docs/examples.md)
- [Capabilities and service boundaries](docs/tui-capabilities.md)
- [TypeScript SDK](packages/code-sdk/README.md) · [Changelog](packages/tui/CHANGELOG.md)
- [Contributing](CONTRIBUTING.md) · [Source status](docs/open-source-status.md) · [Security](SECURITY.md)

To uninstall: `npm uninstall -g @niwa-labs/ncode` (saved profiles and session history remain on disk unless deleted explicitly; see [update or remove](docs/installation.md#update-or-remove)).

## License

First-party code defaults to [MIT](LICENSE). Existing file-level and package-level licenses remain in place. See [third-party notices](THIRD_PARTY_NOTICES.md) and [license status](LICENSE-STATUS.md).
