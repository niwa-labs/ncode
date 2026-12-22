<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ncode-emblem.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/ncode-emblem-light.png" />
    <img src="docs/assets/ncode-emblem-light.png" height="84" alt="Ncode emblem" />
  </picture>
</p>

<h1 align="center">Ncode</h1>

<p align="center">
  <strong>A multi-model coding agent that keeps working when you close the terminal.</strong><br>
  <a href="https://github.com/niwa-labs">Niwa Labs</a> · Independent fork of MiniMax Code · Built on the latest generation of Pi
</p>

<p align="center">
  <strong>English</strong> · <a href="README_ZH.md">简体中文</a> &nbsp; / &nbsp;
  <a href="#quick-start">Quick start</a> ·
  <a href="#task-routing-and-context">Modes</a> ·
  <a href="#runtime-and-safety">Runtime</a> ·
  <a href="#niwa-and-ncode">ACP</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="packages/tui/CHANGELOG.md">v0.5.14</a>
</p>

![Ncode-chan, the Scholar Fox and Space Bunny beside a golden astrolabe framing the Pi core](docs/assets/ncode-hero.jpg)

<p align="center">
  <a href="docs/installation.md"><img src="docs/assets/node.svg" alt="Node.js 22.19+, 24.2+, 25 or 26" /></a>
  <a href="LICENSE-STATUS.md"><img src="docs/assets/license.svg" alt="First-party default license — MIT" /></a>
</p>

```bash
npm install -g @niwa-labs/ncode
```

<a id="task-routing-and-context"></a>

## Choose a mode for the task

Type `/mode` or press `Alt+P` to compare models, reasoning effort and context windows. Pick a row to apply its settings together, or start directly with `ncode --mode build`.

![Ncode v0.5.0 mode picker with Default active, Build highlighted, M4 advisor tags in gold and PTC in green](docs/assets/ncode-modes.png)

<p align="center"><sub>MiniMax Token Plan · Gold marks a second model for review · Green marks programmatic tool calling</sub></p>

| Mode | Prompt | When to use it |
| --- | --- | --- |
| `default` | `full` | Work across tools, MCP servers and skills with a fast worker and an M4 advisor. |
| `build` | `core` | Implement a change and test it solo with DeepSeek-Flash xhigh on a 400K window, without MCP or skills. |
| `deep` | `deep` | Tackle hard bugs or architecture decisions with max-effort Flash, deep verification rules, and mandatory pre-finish M4 verification. |
| `explore` | `mini` | Trace a code path or audit a repository with direct tool calls. |
| `fast` | `mini` | Triage logs or batch small checks with low reasoning effort and PTC. |

These five built-in modes require a MiniMax subscription. For any provider, define your own under `modes:` in `config.yaml` or choose a prompt tier independently.

### Tune the prompt, advisor and tools

- **Prompt tiers** — `--prompt full|deep|core|mini` selects the full toolset, deep verification, a focused coding prompt (`core`/`deep` and `full` provide `edit` and atomic multi-file `apply_patch`), or a minimal prompt for lean exploration.
- **Advisor routing** — Pair your everyday model with a second reviewer via `/advisor`. Choose when to consult it with `tool`, `verify` (mandatory pre-finish check), or `proactive`.
- **Parallel reads & atomic patches** — Contiguous read-only tool calls (`read`, `glob`, `grep`, `web_search`, `tool_search`) run concurrently up to 10-wide around sequential write/shell barriers, while `apply_patch` validates multi-file diffs up front (zero partial writes on failure) before committing.
- **Resilient Smart PTC** — Programmatic Tool Calling batches operations inside a QuickJS-WASM sandbox with `run_code`, keeping intermediate results out of the prompt with typed `ToolCallError` recovery and clean sibling cancellation on failure. High-effort runs favor direct calls; override with `--ptc` or `--no-ptc`.

### Keep context across turns

**KV-cache protection.** A single frozen session request template keeps system prompts, tools, reasoning effort, cache retention, and routing headers aligned across main turns and compaction checkpoints, while isolated callers (advisor, dedicated compaction models, helpers) never leak the main turn's session identity. Before a switch breaks the prompt cache, `/model` and `/mode` ask for confirmation, and subagents launched with `fork: true` reuse the exact warm prefix.

**Long sessions.** Open `/context` for a clean single-view breakdown of usage, active contexts, and compaction thresholds, or tune modes, thresholds, and retention live in `/autocompact`. Auto-compaction runs background pre-compaction in interactive TUI for instant swaps and on-swap compaction in ACP/exec with zero wasted runs, keeping the first and most recent user instructions verbatim ahead of the summary. The full transcript stays on disk, with progressive recovery if context overflows.

<details>
<summary>Tool output and loop protection</summary>

- `--tool-output-mode raw|stub|filter` controls how much output enters context. Keep raw results, substitute content-addressed references, or filter by meaning.
- `--context-preset guarded|distilled` applies a preset for context and tool output. Structural guards detect repeated and oscillating calls.

</details>

## Quick start

### 1. Install

```bash
npm install -g @niwa-labs/ncode
ncode --version
```

Use Node.js 22.19+ on 22.x, 24.2+ on 24.x, 25 or 26. Run `ncode update` (or `/update` in the TUI) for disk-checked self-updates with recovery hints. See the [installation guide](docs/installation.md) for platform requirements and source builds.

### 2. Connect a model

Run `ncode` and use `/provider` to add your API key, then `/model` to choose a model. For a managed account, run `ncode login` with `--region global` or `--region cn`.

<details>
<summary>Register a provider from the shell</summary>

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

Supported formats include `anthropic-messages`, `openai-completions`, `openai-responses` and `google-generative-ai`. See [provider examples](docs/examples.md#2-choose-your-own-model) for custom endpoints and key rotation.

</details>

### 3. Run

From your repository, start an interactive session.

```bash
ncode
```

Try asking *“Trace a request from the CLI to the model provider. Which tests cover that path?”*

| Next step | Command |
| --- | --- |
| Resume the latest session here | `ncode --continue` |
| Explore with a minimal prompt | `ncode --prompt mini` |
| Coordinate parallel work with Bunny | `ncode --bunny` |
| Run a task in CI | `ncode exec "Run tests and fix failures"` |
| Generate project guidance in `AGENTS.md` | `ncode init` |

<a id="runtime-and-safety"></a>

## Durable runtime and safety

By default, one **daemon per profile** owns active turns and subagents. Close the terminal while tests run, then reconnect to check the results. For scripts and CI, `--no-daemon` runs the same durable engine in the foreground. The terminal, `ncode exec`, `ncode acp` and `ncoded` share recovery logic for interrupted streams.

### Separate accounts and projects

- **Bring your own keys (BYOK)** — Connect Anthropic, OpenAI, DeepSeek, Google Gemini, MiniMax or compatible self-hosted endpoints, with model-aware reasoning effort controls, multi-key rotation and an optional separate advisor.
- **Clean `~/.ncode` profile isolation** — All state lives under `~/.ncode` (`NCODE_HOME`), with `--profile <name>` separating credentials, sessions, daemon state, MCP servers, plugins and skills into disjoint sibling directories without touching `~/.minimax`. See [profiles and daemon management](docs/installation.md#local-daemon).

### Steer a running task

Press `Enter` to steer now, `Alt+Enter` to queue a follow-up or `Esc` to interrupt and keep completed tool results. Ask a read-only side question with `/btw` while the main turn continues.

**Bunny** coordinates parallel work with `ncode --bunny`. Choose a permission mode (`Ask`, `Auto` or `Full access`), set filesystem boundaries with `/sandbox` and route recoverable deletes to the trash with `/delete-guard`.

## Four surfaces, one runtime

| Surface | Entry point | What you can do |
| --- | --- | --- |
| Terminal | `ncode` | Review live diffs, toggle plan mode with `Shift+Tab` and browse `/skills`. |
| Headless CLI | `ncode exec` | Automate reviews with `ncode exec review`, stream JSON events or validate output against a schema. |
| ACP server | `ncode acp` | Let [Niwa](https://github.com/niwa-labs/niwa) or another host control sessions over stdio. |
| [TypeScript SDK](packages/code-sdk/README.md) | Node.js | Embed multi-turn headless sessions in an app or service. |

<a id="niwa-and-ncode"></a>

## ACP for Niwa and other orchestrators

Ncode extends the **Agent Client Protocol (ACP)** with a control plane for multi-turn sessions. Launch `ncode acp` with `--mode` or `--prompt`, just as you would with `ncode exec`.

1. **Track a turn** — Supply your own turn ID. Page backward through messages, paired tool calls and results, and marked compaction summaries without taking over the live session.
2. **Steer work** — Send instructions immediately or manage the durable queue. List, add, edit or delete items, or promote one to a live instruction. Ask concurrent read-only questions without adding them to the main conversation.
3. **Reconnect** — Check the active turn, latest activity and queue depth. Retrieve the committed final answer or redacted failure reason even if the stream only delivered reasoning.

<details>
<summary>Delegation, tool limits and human approvals</summary>

- **Subagents and goals** — Inspect active and finished children, read their transcripts, send follow-ups or stop them. Create, update or clear session goals and receive live status notifications.
- **Tool limits** — Allowlist built-ins, or disable them and workspace/profile MCP servers to expose only client-supplied MCP servers. Limits survive restarts, pass to forks and can only narrow.
- **Per-session controls** — Set model, effort, compression, plan/default mode and permission policy independently. Handle approvals including *Always deny* and exchange structured questionnaire responses.

</details>

## Architecture

| Layer | Responsibility |
| --- | --- |
| **Ncode** | Routes tasks between workers and advisors, manages context and exposes orchestration controls over ACP. |
| **Latest-generation Pi core** | Runs models across providers, persists turns and event logs, and recovers scheduled work after crashes. |
| **MiniMax Code foundations** | Provide sandboxed `run_code`, Bunny coordination, `/advisor` reviews and layered safety controls. |

[Explore the runtime and ACP architecture](docs/architecture.md)

## Meet the crew

<table>
  <tr>
    <td width="32%" align="center"><img src="docs/assets/ncode-mascot.jpg" width="240" alt="Ncode-chan holds the three-color Pi crystal with the fox on her shoulder and Space Bunny overhead" /></td>
    <td>
      <p><strong>Ncode-chan</strong> holds the three-color Pi core. She represents the worker that edits files, runs tests and follows a task through to completion.</p>
      <p><strong>Scholar Fox Advisor</strong> sits on her shoulder, tablet in hand — a second pair of eyes for <code>/advisor</code> reviews.</p>
      <p><strong>Space Bunny</strong> flies alongside her, a nod to the parallel coordinator and Ncode’s MiniMax Code roots.</p>
      <p>
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ncode-emblem.png" />
          <source media="(prefers-color-scheme: light)" srcset="docs/assets/ncode-emblem-light.png" />
          <img src="docs/assets/ncode-emblem-light.png" height="48" alt="Ncode emblem" />
        </picture><br />
        <sub>Ncode emblem — bunny visor · white gear · golden π</sub>
      </p>
    </td>
  </tr>
</table>

## Documentation

- **Get started** — [Docs index](docs/README.md) · [Installation and sandboxing](docs/installation.md) · [Examples](docs/examples.md)
- **Integrate** — [Architecture](docs/architecture.md) · [Capabilities and service boundaries](docs/tui-capabilities.md) · [TypeScript SDK](packages/code-sdk/README.md)
- **Contribute** — [Contributing](CONTRIBUTING.md) · [Source status](docs/open-source-status.md) · [Security](SECURITY.md) · [Changelog](packages/tui/CHANGELOG.md)

[Update or remove Ncode](docs/installation.md#update-or-remove) — `npm uninstall -g @niwa-labs/ncode` leaves saved profiles and session history on disk.

## License

First-party code defaults to [MIT](LICENSE). Existing file and package licenses still apply. See [third-party notices](THIRD_PARTY_NOTICES.md) and [license status](LICENSE-STATUS.md).
