# Project-level MCP Configuration (`.mcp.json`)

The local runtime reads `.mcp.json` from the session's canonical workspace root. Desktop, interactive TUI, headless `exec`, `acp`, and the CLI share the same read-only config parser and digest-pinned trust gate.

```json
{
  "mcpServers": {
    "repo-tools": {
      "command": "node",
      "args": ["./tools/mcp-server.js"],
      "env": { "API_TOKEN": "${REPO_API_TOKEN}" }
    },
    "docs": {
      "type": "http",
      "url": "${DOCS_MCP_URL:-https://example.com/mcp}",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
    }
  }
}
```

## Digest-pinned approval gate

- Project `.mcp.json` entries start as **`pending_approval`** (`enabled: false`). They are **never** spawned, connected, or expanded against `process.env` until approved.
- Approvals are persisted at `<dataDir>/mcp/project-approvals.json` (`0o700` dir, `0o600` file, `proper-lockfile` + atomic write, `version: 1`, 4 MiB / 500 projects / 256 servers LRU). Corrupt, invalid-version, or oversized files fail closed so every entry requires fresh approval.
- Each approval pins a deterministic SHA-256 **`entryDigest`** computed over the **pre-expansion template**:
  - `stdio`: `{ type, command, args, env }` (env entries sorted by key).
  - remote (`http` / `streamable-http` / `sse`): `{ type, url, headers, oauth: { callbackPort? } | null }` (headers sorted by key).
  - `enabled` and `timeout` are intentionally excluded so toggling or tuning timeout does not invalidate trust. Any change to `command`, `args`, `env`, `type`, `url`, `headers`, or `oauth.callbackPort` resets the entry to `pending_approval`.
- `approve` checks `expectedEntryDigest` and fails with `409` / `MCP_PROJECT_CONFIG_CHANGED` if `.mcp.json` changed before confirmation (TOCTOU protection).
- Revoking approval, removing a server from `.mcp.json`, or changing its digest immediately aborts active calls, disconnects the pool connection, purges stored OAuth credentials for that project server, and emits `mcp.project_updated`.

## Interactive trust prompt & non-interactive safety

- **Interactive TUI startup / session switch**: when a workspace has NO `.mcp.json` or all entries are disabled or already approved with matching digests, nothing is shown. When one or more entries are `pending_approval`, a single modal (`Trust project MCP servers?`) shows the project path, each pending server's transport, target, and referenced env vars (noting entries that changed since last approval), with two choices: **Trust & remember** (approves all pending entries by exact digest and loads them immediately) or **Skip for now**.
- **Non-interactive (`exec` / `acp`)**: never prompts or hangs. Unapproved `.mcp.json` entries remain `pending_approval` until approved via interactive TUI or `ncode mcp approve <name> --project --yes`.

## Security model

- **File safety**: `.mcp.json` is opened read-only with `O_RDONLY | O_NONBLOCK`, max 1 MiB, and must resolve inside the workspace `realpath` (symlinks escaping the workspace are rejected).
- **Reserved names**: `matrix`, `nd`, `cu`, `__proto__`, `constructor`, and `prototype` are rejected.
- **Env interpolation**: `${VAR}` and `${VAR:-default}` are allowed in `args`, `env`, `url`, and `headers`, and **forbidden** in stdio `command`. Malformed or nested `${` syntax is rejected. Internal runtime env vars (`E2E_AUTH_TOKEN`, `__MAVIS_*`, `__MINIMAX_*`, `__MCODE_*`, `__NCODE_*`, `MAVIS_*`, `NCODE_*`, `AGENTARCHON_*`, `AGENT_ARCHON_*`, `MINIMAX_CODE_*`, sensitive `MCODE_*`/`NCODE_*`, and runtime-boundary keys) are blocked. Env expansion happens **only after** approval.
- **OAuth restrictions**: project `.mcp.json` `oauth` allows only `callbackPort` (`1024..65535`) and cannot be combined with a static `Authorization` header. OAuth `canAuthorize()` re-verifies the approval digest before starting or authorizing requests. OAuth endpoints require `https:` (or loopback `http:`).
- **Stdio isolation**: spawned with `cwd: realRoot` and `envPolicy: 'minimal'`.
- **Remote isolation**: `protectHeadersOnRedirect: true` (manual redirect loop, max 10 hops, strips `Authorization` and origin headers cross-origin, re-validates every hop), plus `privateNetworkPolicy` blocking private/reserved/link-local/CGNAT/multicast IPv4 & IPv6 CIDRs, IPv4-mapped/NAT64 addresses, and DNS rebinding (`MCP_PRIVATE_NETWORK_BLOCKED`). An initial loopback URL permits only that exact loopback origin if DNS resolves exclusively to loopback addresses.

## Precedence, CLI, and `/mcp`

- Precedence for same-named servers remains **ACP session > project > profile**. Disabled, invalid, or `pending_approval` project entries still shadow identically named profile entries.
- **CLI**:
  - `ncode mcp list [--project [dir]]`
  - `ncode mcp approve <name> [--project [dir]] [--yes]`
  - `ncode mcp revoke <name> [--project [dir]]` (alias: `deny`)
  - `ncode mcp login <name> --project [dir]` (refuses `pending_approval` servers)
- **TUI `/mcp` panel**: sorts `pending_approval` servers to the top with `? pending_approval` and `<N> PENDING APPROVAL`. Press `Enter` or `A` to review and approve (`Y`/`N`), or `X` to revoke an approved project server.
