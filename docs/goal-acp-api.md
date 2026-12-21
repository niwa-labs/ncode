# Session Goal ACP API Specification

This specification defines Ncode's extended Session Goal protocol over the Agent Client Protocol (ACP). It is written for external ACP orchestrators and host clients (such as Niwa) implementing full autonomous Goal creation, supervision, verification, budget control, cancellation, and restart recovery against `ncode acp`.

---

## 1. Overview & Capability Discovery

Ncode serves ACP over stdio JSON-RPC 2.0 via `ncode acp`. Session Goals extend standard ACP sessions with autonomous multi-round execution, per-goal resource caps, operator-owned verification gates, and push status updates.

### Client Notification Opt-In

To receive `mcode/session/goal_update` push notifications, the client must advertise support for Ncode extension notifications during `initialize` by setting `clientCapabilities._meta["minimax-code/extensions"]` to `{ "version": 1, "notifications": true }` (or `true`).

### Server Capability Advertisement

In the `initialize` response, the server advertises Goal support under `_meta`:

- `_meta["minimax-code/extensions"]` preserves `"version": 1` and includes:
  - `methods`: `"mcode/session/goal/get"`, `"mcode/session/goal/create"`, `"mcode/session/goal/patch"`, `"mcode/session/goal/clear"`
  - `notifications`: `"mcode/session/goal_update"`
- `_meta["minimax-code/goalCapabilities"]` is included whenever Session Goal support is enabled and describes extended protocol features:

```json
{
  "version": 1,
  "perGoalLimits": ["tokenBudget", "turnBudget", "timeBudgetSeconds"],
  "verifyCommand": true,
  "verificationModes": ["none", "evaluator", "subagent"],
  "promptMetaKeys": ["minimax-code/goal", "ncode/goal"],
  "deferKickoff": true,
  "pauseOnRestart": true,
  "cancelPausesGoal": true
}
```

#### Wire Example: `initialize` Handshake

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": 1,
    "clientCapabilities": {
      "_meta": {
        "minimax-code/extensions": {
          "version": 1,
          "notifications": true
        }
      }
    }
  }
}
```

Response (excerpt):

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": 1,
    "agentInfo": {
      "name": "minimax-code",
      "title": "Ncode by Niwa Labs · MiniMax Code fork",
      "version": "1.x.y"
    },
    "_meta": {
      "minimax-code/extensions": {
        "version": 1,
        "methods": [
          "mcode/session/goal/get",
          "mcode/session/goal/create",
          "mcode/session/goal/patch",
          "mcode/session/goal/clear"
        ],
        "notifications": [
          "mcode/session/goal_update"
        ]
      },
      "minimax-code/goalCapabilities": {
        "version": 1,
        "perGoalLimits": ["tokenBudget", "turnBudget", "timeBudgetSeconds"],
        "verifyCommand": true,
        "verificationModes": ["none", "evaluator", "subagent"],
        "promptMetaKeys": ["minimax-code/goal", "ncode/goal"],
        "deferKickoff": true,
        "pauseOnRestart": true,
        "cancelPausesGoal": true
      }
    }
  }
}
```

### Feature-Detection Rules

1. Check `_meta["minimax-code/extensions"].methods` for `mcode/session/goal/*` to confirm basic Session Goal support is enabled.
2. Check `_meta["minimax-code/goalCapabilities"]` before sending extended per-goal limits (`turnBudget`, `timeBudgetSeconds`), shell verification fields (`verifyCommand`, `verifyTimeoutSeconds`, `verificationMode`), `deferKickoff`, or prompt-attached Goal metadata (`_meta["minimax-code/goal"]` / `_meta["ncode/goal"]`).
3. Inspect each capability field individually (`perGoalLimits`, `verifyCommand`, `verificationModes`, `promptMetaKeys`, `deferKickoff`, `pauseOnRestart`, `cancelPausesGoal`) for forward compatibility with older or customized servers.

---

## 2. Canonical `Goal` Object Schema

The canonical `Goal` object is returned by `mcode/session/goal/get`, `mcode/session/goal/create`, and `mcode/session/goal/patch`, and pushed in `mcode/session/goal_update` notifications.

### Top-Level Fields

| Field | Type | Description |
| --- | --- | --- |
| `goalId` | `string` | Unique identifier for the Goal. |
| `sessionId` | `string` | ACP session ID that owns the Goal. |
| `objective` | `string` | Operator-defined objective text. |
| `status` | `GoalStatus` | Current lifecycle state of the Goal. |
| `statusReason` | `GoalStatusReason \| null` | Machine-readable cause of the current state, or `null` while `active`. |
| `createdAt` | `number` | Creation timestamp in Unix epoch milliseconds. |
| `updatedAt` | `number` | Last transition/accounting timestamp in Unix epoch milliseconds (monotonic decision epoch). |
| `tokensUsed` | `number` | Monotonic non-negative integer count of fresh non-cached billable tokens (`input + output`, excluding provider cache reads). |
| `turnsUsed` | `number` | Monotonic non-negative integer count of completed autonomous main Goal rounds. |
| `timeUsedSeconds` | `number` | Monotonic non-negative integer count of cumulative active execution seconds (excludes paused time and idle user wait time). |
| `tokenBudget` | `number \| null` | Per-goal cap on fresh billable tokens (positive integer). `null` falls back to runtime default or uncapped if unset. |
| `turnBudget` | `number \| null` | Per-goal cap on main autonomous rounds (positive integer). `null` falls back to runtime default or uncapped if unset. |
| `timeBudgetSeconds` | `number \| null` | Per-goal cap on active execution seconds (positive integer). `null` falls back to runtime default or uncapped if unset. |
| `verifyCommand` | `string \| null` | Operator-only shell verification command executed in the session working directory inside the session sandbox. |
| `verifyTimeoutSeconds` | `number \| null` | Operator-only timeout in seconds for `verifyCommand` (positive integer). Defaults to `120` when `verifyCommand` is set and this field is `null`. |
| `verificationMode` | `"none" \| "evaluator" \| "subagent" \| null` | Operator-only LLM verifier mode. `null` inherits the runtime/route default. Setting `verifyCommand` never automatically disables an already-enabled LLM verifier. |
| `lastVerification` | `GoalVerification` *(optional)* | Snapshot of the most recent verification check, omitted until verification has run. |
| `hasKickoffAttachments` | `boolean` | Whether the Goal's kickoff turn carried non-text attachments (such as images or attached resources). |
| `executionWait` | `{ reason: GoalWaitReason; sinceMs: number } \| null` | Non-null while execution is actively waiting on an external gate (approval, questionnaire, verification, background work, etc.); `sinceMs` is Unix epoch milliseconds. |

> **Token Accounting Note:** `tokensUsed` and `tokenBudget` measure **fresh non-cached billable tokens** (`input + output`, excluding provider prompt-cache reads). On long, high-cache sessions (97–99% cache hit rate), `1,000,000` fresh tokens typically corresponds to roughly `50,000,000`–`100,000,000` total tokens including cache reads.

> **Operator-Only Security Boundary:** `verifyCommand`, `verifyTimeoutSeconds`, and `verificationMode` are strictly operator-owned fields. They may only be created, updated, or cleared through host operator surfaces (such as ACP RPCs or the TUI). The agent model can read these values to understand the acceptance gate, but it cannot create, alter, or clear them.

### `GoalVerification` Object

| Field | Type | Description |
| --- | --- | --- |
| `backend` | `"command" \| "evaluator" \| "subagent"` | Verification stage that produced this verdict. |
| `verdict` | `"met" \| "not_met" \| "impossible" \| "inconclusive"` | Verification outcome. |
| `reason` | `string` | Human-readable summary of the verdict. |
| `missing` | `string[]` | Concrete unmet criteria or failing requirements (empty when met). |
| `notMetStreak` | `number` | Consecutive `not_met` verdicts recorded against this Goal. |
| `at` | `number` | Timestamp of the verdict in Unix epoch milliseconds. |
| `commandCheck` | `GoalCommandCheck` *(optional)* | Present whenever `verifyCommand` executed — both on direct command pass/fail and carried alongside the LLM verifier verdict when Stage 1 passed and Stage 2 ran afterward. |

### `GoalCommandCheck` Object

| Field | Type | Description |
| --- | --- | --- |
| `command` | `string` | Shell command that was executed. |
| `exitCode` | `number \| null` | Process exit code, or `null` on timeout, signal termination, or spawn failure. |
| `timedOut` | `boolean` | `true` if the command exceeded `verifyTimeoutSeconds` and was terminated. |
| `durationMs` | `number` | Wall-clock execution duration in milliseconds. |
| `passed` | `boolean` | `true` only when the command exited cleanly with code `0` and did not time out. |
| `outputExcerpt` | `string` *(optional)* | Bounded preview of combined `stdout`/`stderr`. |
| `fullOutputRef` | `string` *(optional)* | Present when output was truncated; a stable host output reference (such as a `cas://...` URI or spilled file path) readable through standard file-reading tools. |

### Canonical JSON Example

```json
{
  "goalId": "goal_01JXYZ9A2B3C4D5E6F7G8H9J0K",
  "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q",
  "objective": "Implement OAuth token refresh and ensure the full test suite passes.",
  "status": "active",
  "statusReason": null,
  "createdAt": 1766270100000,
  "updatedAt": 1766270412500,
  "tokensUsed": 84210,
  "turnsUsed": 4,
  "timeUsedSeconds": 312,
  "tokenBudget": 500000,
  "turnBudget": 50,
  "timeBudgetSeconds": 7200,
  "verifyCommand": "pnpm test:auth",
  "verifyTimeoutSeconds": 180,
  "verificationMode": "subagent",
  "lastVerification": {
    "backend": "command",
    "verdict": "not_met",
    "reason": "Verification command exited with code 1.",
    "missing": [
      "Fix failing token refresh retry test in auth suite."
    ],
    "notMetStreak": 1,
    "at": 1766270409200,
    "commandCheck": {
      "command": "pnpm test:auth",
      "exitCode": 1,
      "timedOut": false,
      "durationMs": 4820,
      "passed": false,
      "outputExcerpt": "FAIL auth-refresh > retries once on 401 ...",
      "fullOutputRef": "cas://sha256/9c8f4b2a1e..."
    }
  },
  "hasKickoffAttachments": false,
  "executionWait": null
}
```

### `GoalStatus` Values

| Status | Active | Resumable via `patch` | Terminal | Budget-Recoverable | Meaning |
| --- | --- | --- | --- | --- | --- |
| `active` | Yes | — | No | — | Goal is running or waiting on an execution gate. |
| `paused` | No | Yes (`status: "active"`) | No | No | Execution is suspended by operator, restart, verification failure, or transient error. |
| `blocked` | No | Yes (`status: "active"`) | No | No | Execution stopped because the worker, safety policy, or verifier reported an obstacle. |
| `budget_limited` | No | Only when exhausted cap(s) are raised or cleared | No | Yes | One or more per-goal/runtime resource caps (`tokenBudget`, `turnBudget`, `timeBudgetSeconds`) were reached. |
| `usage_limited` | No | Yes (`status: "active"`) | No | No | Provider quota or rate limit prevented further progress. |
| `complete` | No | No (create a new Goal instead) | Yes | No | Goal finished and cannot be reactivated. |

### Goal Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> active : "create / prompt _meta"

    active --> complete : "verifier met / worker proposal / operator complete"
    active --> paused : "cancel / patch paused / restart / verifier error / no progress"
    active --> blocked : "worker reported / safety policy / verifier impossible"
    active --> budget_limited : "token, turn, or active time budget reached"
    active --> usage_limited : "provider quota or rate limit"

    paused --> active : "patch status=active"
    blocked --> active : "patch status=active"
    usage_limited --> active : "patch status=active"
    budget_limited --> active : "patch raises or clears exhausted budget(s)"

    paused --> complete : "patch status=complete"
    blocked --> complete : "patch status=complete"
    budget_limited --> complete : "patch status=complete"
    usage_limited --> complete : "patch status=complete"

    complete --> [*] : "clear or replaced by new create"
```

### `GoalStatusReason` Values

| Status Group | `GoalStatusReason` | Meaning |
| --- | --- | --- |
| `complete` | `complete(worker_proposal)` | Worker proposed completion and no blocking verification gate remained (e.g., verification mode is `none` and no `verifyCommand` is configured). |
| `complete` | `complete(verifier_met)` | Configured verification pipeline (`verifyCommand` and/or LLM verifier) confirmed the objective is met. |
| `complete` | `complete(user_requested)` | Operator explicitly patched the Goal to `complete`. |
| `paused` | `paused(user_requested)` | Operator paused the Goal via `patch` or cancelled an active `session/prompt` via `session/cancel`. |
| `paused` | `paused(restarted)` | Runtime or daemon restarted while the Goal was active; startup recovery transitioned it to `paused` instead of auto-resuming. |
| `paused` | `paused(retracted)` | Active turn or continuation was retracted before completion. |
| `paused` | `paused(message_undelivered)` | A required continuation or steering message could not be delivered to the session. |
| `paused` | `paused(infra_retryable)` | Transient infrastructure error paused execution; safe to resume later. |
| `paused` | `paused(accounting_unavailable)` | Usage accounting needed to enforce active budgets was unavailable. |
| `paused` | `paused(questionnaire_failed)` | An interactive questionnaire required during execution failed or could not be completed. |
| `paused` | `paused(verifier_unavailable)` | Configured verifier backend was unavailable when verification ran. |
| `paused` | `paused(route_unavailable)` | Configured model or verifier execution route was unavailable. |
| `paused` | `paused(verifier_timeout)` | `verifyCommand` or the LLM verifier exceeded its timeout and was terminated. |
| `paused` | `paused(verifier_protocol)` | LLM verifier returned malformed or unparseable verdict output. |
| `paused` | `paused(verifier_runtime)` | Verification command failed to spawn or exited with `126`/`127`, or the verifier encountered a runtime error. |
| `paused` | `paused(verifier_budget)` | LLM verifier exhausted its own execution budget before producing a verdict. |
| `paused` | `paused(verifier_capability)` | Required verifier capability (for example, tool or subagent access) was unavailable. |
| `paused` | `paused(verifier_aborted)` | Verification was aborted before settling. |
| `paused` | `paused(no_progress)` | Repeated turns made no measurable progress and tripped the no-progress circuit breaker. |
| `paused` | `paused(no_progress_after_completion_claim)` | Repeated completion claims failed verification without meaningful progress (`notMetStreak` tripped the breaker). |
| `blocked` | `blocked(worker_reported)` | Worker explicitly reported that it is blocked and requires operator intervention. |
| `blocked` | `blocked(safety_policy)` | A safety or permission policy prevented the Goal from continuing autonomously. |
| `blocked` | `blocked(verifier_impossible)` | Verifier concluded the objective is impossible under current constraints. |
| `budget_limited` | `budget_limited(token)` | Fresh billable `tokensUsed` reached or exceeded the effective token cap. |
| `budget_limited` | `budget_limited(main_turn)` | Completed `turnsUsed` reached or exceeded the effective turn cap. |
| `budget_limited` | `budget_limited(active_time)` | Cumulative `timeUsedSeconds` reached or exceeded the effective active-time cap. |
| `usage_limited` | `usage_limited(provider_quota)` | Upstream model provider rejected requests due to quota exhaustion. |
| `usage_limited` | `usage_limited(rate_limit)` | Upstream model provider rejected requests due to sustained rate limiting. |

### `GoalWaitReason` Values

| Value | Meaning |
| --- | --- |
| `questionnaire` | Waiting for the client/user to answer an interactive questionnaire. |
| `permission` | Waiting for tool-approval permission from the client/user. |
| `plan` | Waiting for plan review or approval. |
| `required_background` | Waiting for required background tasks or delegated subagents to complete. |
| `automation_owner_conflict` | Waiting because another automation owner temporarily holds session control. |
| `dependency_unavailable` | Waiting on an external or runtime dependency that is currently unavailable. |
| `verification` | Host is running Stage 1 (`verifyCommand`) and/or Stage 2 (LLM verifier) verification. |
| `unknown` | Waiting on an unspecified or unclassified host gate. |

---

## 3. RPC Methods

All Goal RPC methods require Goal support to be enabled on the server and operate on an existing ACP `sessionId`.

### 3.1 `mcode/session/goal/get`

Reads the current Goal attached to a session, or `null` if none exists.

**Params**

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | `string` | Yes | Target ACP session ID. |

**Result**

```json
{
  "goal": "<Goal | null>"
}
```

**Wire Example**

```json
{
  "jsonrpc": "2.0",
  "id": 10,
  "method": "mcode/session/goal/get",
  "params": {
    "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q"
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 10,
  "result": {
    "goal": null
  }
}
```

---

### 3.2 `mcode/session/goal/create`

Creates a new active Goal on a session.

**Params**

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `sessionId` | `string` | Yes | — | Target ACP session ID. |
| `objective` | `string` | Yes | — | Non-empty objective description (trimmed). |
| `tokenBudget` | `number \| null` | No | `null` | Positive integer fresh-token cap, or `null` to inherit default/uncapped. |
| `turnBudget` | `number \| null` | No | `null` | Positive integer main-round cap, or `null` to inherit default/uncapped. |
| `timeBudgetSeconds` | `number \| null` | No | `null` | Positive integer active-time cap in seconds, or `null` to inherit default/uncapped. |
| `verifyCommand` | `string \| null` | No | `null` | Non-empty shell verification command, or `null` for no shell gate. |
| `verifyTimeoutSeconds` | `number \| null` | No | `null` | Positive integer timeout in seconds for `verifyCommand` (`120` when omitted/`null`). |
| `verificationMode` | `"none" \| "evaluator" \| "subagent" \| null` | No | `null` | LLM verifier backend, or `null` to inherit runtime/route default. |
| `deferKickoff` | `boolean` | No | `false` | Controls whether autonomous execution begins immediately or waits for the client's next `session/prompt`. |

**Kickoff Modes (`deferKickoff`)**

- `deferKickoff: false` *(default)*: Creates the Goal in `active` state and immediately enqueues an autonomous kickoff turn inside the runtime. Useful when the client wants detached/background execution without keeping a `session/prompt` request open.
- `deferKickoff: true`: Arms the Goal in `active` state **without** launching a detached kickoff turn. The client's immediately following `session/prompt` binds to Turn 1 of the Goal and owns/streams the entire multi-round run (including continuations and verification) until the Goal leaves `active` or is cancelled.

**Conflict & Replacement Rules**

- If the session already holds a `complete` Goal, `create` atomically replaces it with the new Goal.
- If the session already holds an **unfinished** Goal (`active`, `paused`, `blocked`, `budget_limited`, or `usage_limited`), `create` rejects the request. The client must explicitly `patch` or `clear` the existing Goal first.
- If another incompatible automation owner is currently active on the session, `create` rejects the request.

**Result**

```json
{
  "goal": "<Goal>"
}
```

**Wire Example**

```json
{
  "jsonrpc": "2.0",
  "id": 11,
  "method": "mcode/session/goal/create",
  "params": {
    "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q",
    "objective": "Migrate the billing webhook handler to idempotent processing and pass all tests.",
    "turnBudget": 50,
    "timeBudgetSeconds": 7200,
    "verifyCommand": "pnpm test:billing",
    "verifyTimeoutSeconds": 120,
    "verificationMode": "subagent",
    "deferKickoff": true
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 11,
  "result": {
    "goal": {
      "goalId": "goal_01JXYZ9A2B3C4D5E6F7G8H9J0K",
      "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q",
      "objective": "Migrate the billing webhook handler to idempotent processing and pass all tests.",
      "status": "active",
      "statusReason": null,
      "createdAt": 1766270100000,
      "updatedAt": 1766270100000,
      "tokensUsed": 0,
      "turnsUsed": 0,
      "timeUsedSeconds": 0,
      "tokenBudget": null,
      "turnBudget": 50,
      "timeBudgetSeconds": 7200,
      "verifyCommand": "pnpm test:billing",
      "verifyTimeoutSeconds": 120,
      "verificationMode": "subagent",
      "hasKickoffAttachments": false,
      "executionWait": null
    }
  }
}
```

---

### 3.3 `mcode/session/goal/patch`

Mutates an existing Goal's status, objective, budgets, or operator verification settings.

**Params**

Requires `sessionId` plus **at least one** mutable field:

| Field | Type | Description |
| --- | --- | --- |
| `sessionId` | `string` | Target ACP session ID (required). |
| `status` | `GoalStatus` | Requested status transition (see transition rules below). |
| `objective` | `string` | Non-empty replacement objective text. Takes effect at the next turn boundary, cleanly invalidating stale continuation bindings. |
| `tokenBudget` | `number \| null` | New positive integer token cap, or `null` to clear per-goal cap. |
| `turnBudget` | `number \| null` | New positive integer turn cap, or `null` to clear per-goal cap. |
| `timeBudgetSeconds` | `number \| null` | New positive integer active-time cap in seconds, or `null` to clear per-goal cap. |
| `verifyCommand` | `string \| null` | New non-empty shell verification command, or `null` to remove the shell check. Empty/whitespace-only strings are rejected (`-32602`). |
| `verifyTimeoutSeconds` | `number \| null` | New positive integer timeout in seconds, or `null` to revert to default (`120`s). |
| `verificationMode` | `"none" \| "evaluator" \| "subagent" \| null` | New LLM verifier mode, or `null` to inherit runtime/route default. |

**State-Transition & Budget-Recovery Rules**

1. **Resuming non-budget stops:** Patching `status: "active"` on a `paused`, `blocked`, or `usage_limited` Goal resumes autonomous execution and clears `statusReason` to `null`.
2. **Terminal completion:** `complete` is terminal. A `complete` Goal cannot transition back to `active`; clients must call `mcode/session/goal/create` to start a new Goal.
3. **Recovering from `budget_limited`:**
   - Patching `status: "active"` alone while any budget dimension remains exhausted (`tokensUsed >= tokenBudget`, `turnsUsed >= turnBudget`, or `timeUsedSeconds >= timeBudgetSeconds`) is rejected.
   - Raising the exhausted budget cap(s) strictly above current usage — or clearing them to `null` — **rearms the Goal back to `active`** (whether or not `status: "active"` is explicitly included in the patch), provided every budget dimension is now within its cap.
4. **Pausing mid-run:** Patching `status: "paused"` pauses an active Goal with `statusReason: "paused(user_requested)"` and aborts any in-flight verification command or LLM verifier.
5. **Objective edits:** Changing `objective` takes effect at the next turn boundary and invalidates any stale continuation bound to the prior objective.

**Result**

```json
{
  "goal": "<Goal>"
}
```

**Wire Example: Raising an Exhausted Turn Budget to Resume**

```json
{
  "jsonrpc": "2.0",
  "id": 12,
  "method": "mcode/session/goal/patch",
  "params": {
    "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q",
    "turnBudget": 100
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 12,
  "result": {
    "goal": {
      "goalId": "goal_01JXYZ9A2B3C4D5E6F7G8H9J0K",
      "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q",
      "objective": "Migrate the billing webhook handler to idempotent processing and pass all tests.",
      "status": "active",
      "statusReason": null,
      "createdAt": 1766270100000,
      "updatedAt": 1766273910000,
      "tokensUsed": 241900,
      "turnsUsed": 50,
      "timeUsedSeconds": 3420,
      "tokenBudget": null,
      "turnBudget": 100,
      "timeBudgetSeconds": 7200,
      "verifyCommand": "pnpm test:billing",
      "verifyTimeoutSeconds": 120,
      "verificationMode": "subagent",
      "hasKickoffAttachments": false,
      "executionWait": null
    }
  }
}
```

---

### 3.4 `mcode/session/goal/clear`

Removes the session's Goal (if any). If a verification command or LLM verifier is currently running, the host immediately terminates it before clearing the Goal.

**Params**

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | `string` | Yes | Target ACP session ID. |

**Result**

```json
{
  "cleared": true
}
```

`cleared` is `true` if a Goal existed and was removed, or `false` if the session had no Goal.

**Wire Example**

```json
{
  "jsonrpc": "2.0",
  "id": 13,
  "method": "mcode/session/goal/clear",
  "params": {
    "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q"
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 13,
  "result": {
    "cleared": true
  }
}
```

---

## 4. One-Shot Launch via `session/prompt` `_meta`

Clients can start and stream an entire autonomous Goal in a single `session/prompt` request without a separate `mcode/session/goal/create` round-trip.

### Metadata Keys

Attach a Goal specification object under either key in `params._meta`:

- `_meta["minimax-code/goal"]` *(preferred)*
- `_meta["ncode/goal"]` *(alias)*

If both keys are present in the same `session/prompt` request with conflicting values, the server rejects the request with `-32602` (Invalid params).

### Prompt Goal Object Fields

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `objective` | `string` | No | Goal objective. When omitted, defaults to the text content of the `session/prompt` request. |
| `tokenBudget` | `number \| null` | No | Positive integer fresh-token cap, or `null`. |
| `turnBudget` | `number \| null` | No | Positive integer main-round cap, or `null`. |
| `timeBudgetSeconds` | `number \| null` | No | Positive integer active-time cap in seconds, or `null`. |
| `verifyCommand` | `string \| null` | No | Operator shell verification command, or `null`. |
| `verifyTimeoutSeconds` | `number \| null` | No | Positive integer timeout in seconds for `verifyCommand`, or `null` (`120`s default). |
| `verificationMode` | `"none" \| "evaluator" \| "subagent" \| null` | No | LLM verifier mode, or `null` to inherit default. |

### Execution Semantics

1. The server atomically creates the Goal with `deferKickoff: true` semantics and binds Turn 1 to that Goal.
2. All subsequent autonomous continuation rounds, tool calls, interactive waits, and verification cycles stream inside the same `session/prompt` invocation until the Goal leaves `active` or the client sends `session/cancel`.
3. If the session already has an **unfinished** Goal, the request is rejected cleanly — the server never silently overwrites an unfinished Goal. (An existing `complete` Goal is replaced cleanly.)

### Wire Example: One-Shot Goal Prompt

```json
{
  "jsonrpc": "2.0",
  "id": 20,
  "method": "session/prompt",
  "params": {
    "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q",
    "prompt": [
      {
        "type": "text",
        "text": "Audit all HTTP clients in this repo for missing timeouts, add explicit defaults, and verify with the integration suite."
      }
    ],
    "_meta": {
      "minimax-code/goal": {
        "turnBudget": 50,
        "timeBudgetSeconds": 7200,
        "verifyCommand": "pnpm test:integration",
        "verifyTimeoutSeconds": 300,
        "verificationMode": "subagent"
      }
    }
  }
}
```

---

## 5. Push Notifications (`mcode/session/goal_update`)

When the client opts into extension notifications during `initialize`, the server emits JSON-RPC notifications with method `mcode/session/goal_update` for attached sessions.

### Updated Payload

Emitted whenever a Goal is created or its state changes:

```json
{
  "jsonrpc": "2.0",
  "method": "mcode/session/goal_update",
  "params": {
    "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q",
    "goal": {
      "goalId": "goal_01JXYZ9A2B3C4D5E6F7G8H9J0K",
      "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q",
      "objective": "Audit all HTTP clients in this repo for missing timeouts, add explicit defaults, and verify with the integration suite.",
      "status": "active",
      "statusReason": null,
      "createdAt": 1766270100000,
      "updatedAt": 1766270650000,
      "tokensUsed": 112450,
      "turnsUsed": 6,
      "timeUsedSeconds": 510,
      "tokenBudget": null,
      "turnBudget": 50,
      "timeBudgetSeconds": 7200,
      "verifyCommand": "pnpm test:integration",
      "verifyTimeoutSeconds": 300,
      "verificationMode": "subagent",
      "hasKickoffAttachments": false,
      "executionWait": {
        "reason": "verification",
        "sinceMs": 1766270650000
      }
    }
  }
}
```

### Cleared Payload

Emitted when a Goal is removed via `mcode/session/goal/clear`:

```json
{
  "jsonrpc": "2.0",
  "method": "mcode/session/goal_update",
  "params": {
    "sessionId": "sess_01JXYZ8Z1Y2X3W4V5U6T7S8R9Q",
    "goal": null,
    "goalId": "goal_01JXYZ9A2B3C4D5E6F7G8H9J0K"
  }
}
```

### Notification Triggers

`mcode/session/goal_update` is emitted on every authoritative Goal transition, including:

- Goal creation (`create` or one-shot `session/prompt` `_meta`)
- Operator mutations (`patch`)
- Turn accounting updates (`tokensUsed`, `turnsUsed`, `timeUsedSeconds`)
- `executionWait` entry and exit (for example, entering `verification`, `permission`, `questionnaire`, or `required_background`, and clearing back to `null`)
- Verification verdicts (`lastVerification` updates)
- Budget or provider usage transitions (`budget_limited`, `usage_limited`)
- Pause, block, cancellation, restart recovery, completion, and clear transitions

> **Snapshot Reconciliation:** `updatedAt` advances monotonically on each state decision. If a client reconciles push notifications with explicit `mcode/session/goal/get` polls, keep the snapshot with the higher `updatedAt`.

---

## 6. Two-Stage Verification Semantics

When the worker proposes that the objective is complete, the host runs an operator-controlled verification pipeline before settling the Goal.

```mermaid
flowchart TD
    claim["Worker proposes completion"] --> wait["Set executionWait = verification"]
    wait --> hasCmd{"verifyCommand configured?"}

    hasCmd -->|No| hasLlm{"Effective LLM verifier enabled?"}
    hasCmd -->|Yes| runCmd["Stage 1: Run verifyCommand in session sandbox"]

    runCmd --> cmdResult{"Stage 1 outcome"}
    cmdResult -->|"Timeout"| pauseTimeout["Settle paused (verifier_timeout)"]
    cmdResult -->|"Exit 126/127 or spawn error"| pauseRuntime["Settle paused (verifier_runtime)"]
    cmdResult -->|"Non-zero exit"| fastFail["Record not_met + commandCheck; fast-fail Stage 2"]
    fastFail --> breaker{"notMetStreak breaker tripped?"}
    breaker -->|Yes| pauseNoProg["Settle paused (no_progress_after_completion_claim)"]
    breaker -->|No| nextTurn["Schedule continuation turn with excerpt & fullOutputRef"]

    cmdResult -->|"Exit 0"| hasLlmAfter{"Effective LLM verifier enabled?"}
    hasLlmAfter -->|No| completeCmd["Settle complete (verifier_met, backend=command)"]
    hasLlmAfter -->|Yes| runLlm["Stage 2: Run LLM verifier with verified commandCheck"]

    hasLlm -->|No| completeWorker["Settle complete (worker_proposal)"]
    hasLlm -->|Yes| runLlmOnly["Stage 2: Run LLM verifier"]

    runLlm --> llmVerdict{"Stage 2 verdict"}
    runLlmOnly --> llmVerdict
    llmVerdict -->|"met"| completeLlm["Settle complete (verifier_met)"]
    llmVerdict -->|"not_met"| breaker
    llmVerdict -->|"impossible"| blockedImp["Settle blocked (verifier_impossible)"]
    llmVerdict -->|"error / inconclusive / timeout"| pauseErr["Settle paused (verifier_*)"]
```

### Normative Verification Rules

1. **Entering verification:** When the worker proposes completion, the host sets `executionWait = { reason: "verification", sinceMs }` and emits `mcode/session/goal_update`.
2. **Stage 1 — Shell command gate (when `verifyCommand` is non-null):**
   - Executes in the session working directory inside the session sandbox with a timeout of `verifyTimeoutSeconds ?? 120` seconds.
   - **Exit `0`:** Passes Stage 1 (`commandCheck.passed = true`).
     - If the effective LLM verifier mode is `"none"`, the Goal immediately settles as `complete` with `statusReason: "complete(verifier_met)"` and `lastVerification.backend = "command"` (with `commandCheck` populated).
     - Otherwise, execution proceeds to Stage 2, supplying the passed `commandCheck` as host-verified evidence.
   - **Non-zero exit (other than `126` or `127`):** Fast-fails immediately **without** invoking Stage 2. Combined `stdout`/`stderr` is captured in `commandCheck.outputExcerpt`; if truncated, full output is spilled to persistent host storage and linked via `commandCheck.fullOutputRef`. The host records `verdict: "not_met"`, increments `notMetStreak`, and schedules the next autonomous continuation turn with the exit code, output excerpt, and `fullOutputRef`. If repeated failures trip the no-progress breaker, the Goal settles `paused` (`paused(no_progress_after_completion_claim)` or `paused(no_progress)`).
   - **Timeout:** The host terminates the command's process tree and settles the Goal as `paused` with `statusReason: "paused(verifier_timeout)"` (`commandCheck.timedOut = true`, `exitCode = null`).
   - **Exit `126`, exit `127`, or spawn error:** Treated as a verification environment/runtime failure (command not executable or not found); settles the Goal as `paused` with `statusReason: "paused(verifier_runtime)"`.
   - **Cancelled, paused, or cleared mid-run:** The host immediately terminates the command's process tree.
3. **Stage 2 — LLM verifier (when effective mode is `"subagent"` or `"evaluator"`):**
   - Setting `verifyCommand` **never** automatically disables an already-enabled LLM verifier; to run shell-only verification, the operator must explicitly set `verificationMode: "none"`.
   - Runs independent verification against the objective and workspace evidence.
   - When Stage 1 also ran and passed, the Stage 2 `lastVerification` snapshot preserves `commandCheck` alongside the LLM verifier's `backend`, `verdict`, `reason`, and `missing` fields.

---

## 7. Prompt Settlement, Cancellation & Restart Recovery

### Long-Running Prompt Settlement

Unlike ordinary non-goal `session/prompt` requests (which are bounded by a 10-minute settle window), an active Goal keeps `session/prompt` open across all autonomous continuation rounds, background task waits, interactive approvals/questionnaires, and verification cycles. The `session/prompt` RPC settles only when:

- The Goal transitions out of `active` (`complete`, `paused`, `blocked`, `budget_limited`, or `usage_limited`), or
- The Goal is cleared, or
- The client sends `session/cancel`.

### Cancellation (`session/cancel`)

Sending ACP `session/cancel` for a session with an active Goal:

1. Aborts the currently running turn.
2. Immediately terminates any in-flight Stage 1 `verifyCommand` process tree or Stage 2 LLM verifier.
3. Atomically transitions the active Goal to `status: "paused"` with `statusReason: "paused(user_requested)"` and emits `mcode/session/goal_update`.
4. Guarantees that no detached autonomous continuation round launches after cancellation.

Clients can later resume the cancelled Goal via `mcode/session/goal/patch({ sessionId, status: "active" })` or remove it via `mcode/session/goal/clear`.

### Process / Daemon Restart Recovery (`paused(restarted)`)

Active Goals are **never** silently auto-resumed after a runtime or daemon restart. During startup recovery:

1. Any Goal that was `active` prior to shutdown/crash is atomically transitioned to `status: "paused"` with `statusReason: "paused(restarted)"`.
2. Any stale `executionWait` is cleared to `null`.
3. After reconnecting (`initialize` -> `session/load` or `session/resume`), the client inspects the Goal via `mcode/session/goal/get`, displays the `paused(restarted)` state to the user or policy engine, and resumes explicitly with `mcode/session/goal/patch({ sessionId, status: "active" })` when ready.

---

## 8. Error Conditions

| JSON-RPC Code | Condition | Applies To | Client Handling |
| --- | --- | --- | --- |
| `-32602` | Goal extensions are disabled by runtime feature configuration | All `mcode/session/goal/*`, prompt `_meta` Goal | Gate UI/calls on `_meta["minimax-code/extensions"]` and `_meta["minimax-code/goalCapabilities"]`. |
| `-32602` | Params is not an object, or `sessionId` / `objective` is missing or empty/whitespace | `get`, `create`, `patch`, `clear`, prompt `_meta` | Validate non-empty strings before sending. |
| `-32602` | `tokenBudget`, `turnBudget`, `timeBudgetSeconds`, or `verifyTimeoutSeconds` is not `null` or a positive integer | `create`, `patch`, prompt `_meta` | Enforce positive integer validation (or `null`). |
| `-32602` | `verifyCommand` is an empty or whitespace-only string | `create`, `patch`, prompt `_meta` | Pass `null` to clear `verifyCommand`, never `""`. |
| `-32602` | Unsupported `status` or `verificationMode` enum value | `create`, `patch`, prompt `_meta` | Restrict to documented enum values (or `null` for `verificationMode`). |
| `-32602` | `patch` request contains no mutable fields (only `sessionId`) | `patch` | Ensure at least one mutable field is present. |
| `-32602` | Both `_meta["minimax-code/goal"]` and `_meta["ncode/goal"]` are present with conflicting values | `session/prompt` | Send only `_meta["minimax-code/goal"]` (preferred). |
| `-32002` | Unknown or unattached `sessionId` | `get`, `create`, `patch`, `clear` | Create, load, or resume the session first. |
| Server/State Error | Unfinished Goal already exists on the session | `create`, prompt `_meta` | Inspect via `get`; `patch` or `clear` the existing Goal before creating a new one. |
| Server/State Error | No Goal exists on the session | `patch` | Create a Goal first (or ignore if previously cleared). |
| Server/State Error | Attempted to reactivate a terminal `complete` Goal | `patch` | Call `mcode/session/goal/create` to start a new Goal instead. |
| Server/State Error | Attempted to resume a `budget_limited` Goal without raising or clearing the exhausted cap(s) | `patch` | Raise the exhausted limit(s) above current usage (or set to `null`) in the same `patch`. |
| Server/State Error | Another incompatible automation owner is active on the session | `create`, `patch`, prompt `_meta` | Wait for or stop the conflicting automation owner before retrying. |

---

## 9. Client Integration Checklist (for Orchestrators)

1. **Negotiate capabilities and opt into notifications.**
   During `initialize`, send `clientCapabilities._meta["minimax-code/extensions"] = { "version": 1, "notifications": true }`. Inspect the response's `_meta["minimax-code/extensions"]` and `_meta["minimax-code/goalCapabilities"]` to enable limits, shell verification, `deferKickoff`, and prompt-attached Goal launch only when advertised.
2. **Choose one-shot or two-step launch.**
   - *One-shot (recommended for interactive/attached runs):* Send `session/prompt` with `_meta["minimax-code/goal"]`. The single prompt stream covers Turn 1, all continuations, and verification until the Goal settles or is cancelled.
   - *Two-step attached:* Call `mcode/session/goal/create` with `deferKickoff: true`, then send `session/prompt` to own the stream.
   - *Detached/background:* Call `mcode/session/goal/create` with `deferKickoff: false` and observe progress via `mcode/session/goal_update` and `mcode/session/goal/get`.
3. **Render live progress, waits, and verification from `mcode/session/goal_update`.**
   Track `status`, `statusReason`, `tokensUsed`/`tokenBudget`, `turnsUsed`/`turnBudget`, `timeUsedSeconds`/`timeBudgetSeconds`, `executionWait`, and `lastVerification` (including `commandCheck.exitCode`, `timedOut`, `outputExcerpt`, and `fullOutputRef`). Use `updatedAt` to discard stale snapshots.
4. **Support mid-run operator controls and budget recovery.**
   Expose `mcode/session/goal/patch` for pausing (`status: "paused"`), resuming (`status: "active"`), editing `objective` or `verifyCommand`, and recovering from `budget_limited` by raising or clearing the exhausted budget dimension(s). Expose `mcode/session/goal/clear` to abort verification and remove the Goal.
5. **Handle cancellation and reconnect recovery explicitly.**
   Treat `session/cancel` as pausing the Goal (`paused(user_requested)`) rather than deleting it. After any transport drop or daemon restart, call `mcode/session/goal/get` on reattached sessions; if `status === "paused"` and `statusReason === "paused(restarted)"`, surface a resume action (`mcode/session/goal/patch({ sessionId, status: "active" })`) rather than assuming execution is still running.

---

## 10. Reference Preset Scales (Informative)

External client UIs that want budget presets consistent with Ncode's terminal UI may offer the following standard duration and turn scales:

| Preset | Active Time Label | `timeBudgetSeconds` | Round Label | `turnBudget` |
| --- | --- | --- | --- | --- |
| **Quick** | 30m | `1800` | 15r | `15` |
| **Work** | 2h | `7200` | 50r | `50` |
| **Night** | 12h | `43200` | 200r | `200` |
| **Day** | 24h | `86400` | 400r | `400` |
| **Marathon** | 48h | `172800` | 800r | `800` |
| **Unlimited** | Uncapped | `null` | Uncapped | `null` |
