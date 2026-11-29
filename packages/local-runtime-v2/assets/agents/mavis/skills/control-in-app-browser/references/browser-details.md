# In-App Browser Reference Details

Supplemental reference for `control-in-app-browser`. Read this when you need exact parameter limits,
diagnostic behaviors, tab lifecycle details, or edge-case recovery rules.

## Controlled Tabs And Retention Lifecycle

- Every chat session may keep at most 9 open tabs (`open_tab` and popups fail with
  `TAB_LIMIT_REACHED` past that limit).
- Page-changing actions require an active Agent lease on the target tab. Reads (`inspect`, `query`,
  `wait`, `screenshot`, `list_tabs`, `get_js_dialog`) may target the fallback tab without holding a
  write lease.
- Each turn starts with no controlled tab. Call `select_tab { tabId }` to take control of an
  existing tab, or `open_tab { url }` to open and immediately control a new Agent-owned tab.
- When a click opens a related popup (`target="_blank"` or `window.open`), the runtime adopts it as
  an Agent-owned tab and transfers control to it. If that popup later closes itself, control returns
  to its opener tab (reported via `leaseReturnedTo`).
- At `turn_end`, all Agent-owned tabs marked `"temporary"` are closed automatically. Tabs marked
  `"carryover"` via `mark_tab` survive into the next turn and reset to `"temporary"` for that next
  turn. Tabs marked `"deliverable"` are promoted to `"user"` ownership and never auto-close.
- Subagent (`task-child`) sessions are ephemeral: they cannot retain tabs (`mark_tab` fails with
  `SUBAGENT_TAB_NOT_RETAINABLE`) and all their tabs and browser processes are disposed at turn end.

## Query Kinds And Limits

- `text`: `{ kind: "text", selector?, maxChars? }` (max 50,000 chars).
- `semantic`: `{ kind: "semantic", text, limit? }` (max 50 items; `selector` rejected).
- `dom`: `{ kind: "dom", selector?, maxChars? }` (max 50,000 chars).
- `editable`: `{ kind: "editable", snapshotId?, offset?, limit? }` (continue truncated pages with
  the same `snapshotId` and `nextOffset`).
- `console`: `{ kind: "console", levels?, filter?, limit? }` (up to 200 entries, 48 KiB page cap,
  main-frame default context only, resets on top-level navigation, redacts query/fragment and
  credential-shaped values).
- `network`: `{ kind: "network", status?, resourceTypes?, filter?, afterSequence?, limit? }` (up to
  200 entries, 48 KiB page cap, omits headers/bodies/cookies/query/fragment/credentials, resets on
  top-level navigation).

## Wait Kinds

- `timeout`: `{ kind: "timeout", timeout }` (0..60000 ms; does not clear an unverified write).
- `selector`: `{ kind: "selector", selector, state?: "attached" | "detached" | "visible" | "hidden", timeout? }`.
- `text`: `{ kind: "text", text, timeout? }`.
- `url`: `{ kind: "url", url, timeout? }`.
- `load`: `{ kind: "load", timeout? }`.
- `network`: `{ kind: "network", filter?, afterSequence?, timeout? }`.

## Hover Semantics, Scroll Postconditions, And Uploads

- For unlabeled icon buttons, call `hover` with the opaque `ref` first and check
  `effect.semantic.name` + `confidence` (`high` or `medium` authorizes selecting that ref; `low` is
  diagnostic only).
- For `scroll`, treat `effect.moved`, `atStart`, `atEnd`, `NO_SCROLL_EFFECT`, and
  `SCROLL_EFFECT_UNVERIFIED` as authoritative postconditions.
- For `upload_files`, pass `{ ref, paths }` directly with exact current-turn attachment paths or
  active-workspace regular file paths (max 20 files, 512 MiB total) without preflighting via shell
  or filesystem tools.

## Page JavaScript Guards And Write Ledger

- Page JavaScript (`page.evaluate` family) runs only on `http://` and `https://` pages. Non-web
  pages fail with `PAGE_SCRIPT_UNSUPPORTED_PAGE`.
- While page JavaScript executes, a CDP `Fetch.enable` request gate intercepts every request and
  aborts cross-site requests with `BlockedByClient`, while allowing same-site requests.
- The runtime tracks DOM mutations, form submissions, non-GET requests, blocked requests, and
  navigations in `pageScript`. Any non-GET request, form submit, or cross-document navigation marks
  `writeLike: true` and records an uncertain write in the tab's `WriteLedger`.
- Subsequent writes are blocked with `UNVERIFIED_WRITE_RETRY` until a page read (`inspect`, `query`,
  `screenshot`, non-timeout `wait`, or a Browser program locator read / `page.observe()`) or a new
  committed navigation verifies the page state.

## Headless Chrome Profile And Idle Close

- Native headless Chrome prefers Chrome for Testing (`156.0.8078.80`, downloaded on demand under
  `<dataDir>/browser/chrome-for-testing/`) with fallback to system Chrome/Chromium.
- One persistent profile under `<dataDir>/browser/profile/` is reused by the first active session;
  concurrent sessions or sessions whose persistent profile is locked fall back to isolated
  per-session profiles.
- Idle headless browser processes close automatically after 30 minutes of inactivity (deferred while
  a JavaScript dialog is open).
