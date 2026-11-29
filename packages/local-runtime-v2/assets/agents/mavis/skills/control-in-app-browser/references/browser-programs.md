## Browser Programs

When Browser programs are active for this session, `browser({ action: "run_script", input: { code } })`
runs an async JavaScript program inside a dedicated QuickJS sandbox against the live Browser
session. Put one cohesive browser task in a single program: navigate, read, decide, act, read back
the saved result, and `return` a small JSON conclusion.

### Calling Programs From `run_code`

Invoke `browser` with `action: "run_script"` and `input.code` (inline source only; `input.path` is
not accepted in program mode). Keep `run_code`'s `timeout_ms` at least as large as `input.timeout`
(default 120000 ms, maximum 600000 ms). Use `String.raw` so regex backslashes stay single:

```js
const r = await tools.browser({
  action: "run_script",
  input: {
    code: String.raw`
const page = await browser.page();
return { url: await page.url(), title: await page.title() };
`,
  },
});
return r.isError ? (r.data?.failure?.message ?? r.output) : r.data.value;
```

Do not call `tools.*` inside a Browser program (`tools` throws a `ReferenceError` inside
`input.code`). Return JSON data from the Browser program back to `run_code`, then invoke other
tools from `run_code`.

### Pages And Control

- `await browser.page()` returns the controlled page, or the fallback read page (creating a blank
  Agent-controlled page when the session has none).
- `await browser.tabs()` returns every open tab as a `Page` with frozen `page.info` (`url`, `title`,
  `kind`, `owner`, `retention`, `current`, `visible`, `asleep`, `takenOverLastTurn`).
- `await browser.panel()` reads `{ visible, visibleTabId }` without opening or changing tabs.
- `await browser.newPage(url, { show? })` opens a new Agent-owned tab and moves control to it.
- Writes on Agent-owned pages work directly; before writing to a user-owned tab (`info.owner === "user"`),
  take control with `await page.bringToFront()` (otherwise writes fail with `TAB_NOT_CONTROLLED`).
- Never close a user-owned tab (`page.close()` refuses it), and do not `goto` away from a tab the
  user is looking at (`info.visible`) unless explicitly requested.
- Agent-opened tabs close automatically when the turn ends unless kept:
  - `await page.keep({ deliverable: true })` only when the live page itself is the user-facing
    deliverable or the user asked to keep it open.
  - `await page.keep()` (one-turn carryover) only when your work must continue on that live page in
    the next turn.
  - Never keep research, search, source, or intermediate pages.
- `await page.show()` (or `browser.newPage(url, { show: true })`) reveals the tab to the user on
  Desktop FilePanel; showing changes neither control nor turn-end retention.

### Locating, Reading, And Waiting

- Prefer semantic locators (`getByRole`, `getByLabel`, `getByPlaceholder`, `getByText`, `getByTestId`)
  and standard CSS selectors (`locator(css)`, including `:visible`, `:has-text(...)`, `:text(...)`,
  `:text-is(...)`, `text=...`). Locators search shadow DOM and same-origin iframes.
- Use `locator.readAll(fields)` or `locator.rows()` to extract tables and lists in one operation
  instead of looping with per-cell reads.
- `locator.all()` copies every match in one operation so subsequent reads on each returned locator
  do not incur extra round-trips until the next write, navigation, or wait.
- Use `page.observe()` when the page structure is unfamiliar or when a `JsDialogActive` error
  reports a blocking JavaScript dialog; `page.ref(ref)` addresses any ref returned by `observe()`.
- Always `await page.url()` and `await page.title()` (unlike Playwright, they return Promises).
- Prefer `locator.waitFor()`, `page.waitFor({ selector | text | url | load })`, and
  `page.waitForResponse(urlPart)` over `sleep(ms)`. `sleep` / `setTimeout` allow 0..30000 ms;
  `setInterval` is unavailable.

### Page JavaScript

- `page.evaluate(fn, arg)`, `page.$eval`, `page.$$eval`, `locator.evaluate`, `locator.evaluateAll`,
  and `page.waitForFunction` run inside the page on HTTP(S) web pages only.
- `fn` is serialized as source text (`String(fn)`) and cannot close over program variables; pass
  inputs via `arg`. Result JSON is capped at 256 KiB and 10 s per call.
- A CDP request gate blocks cross-site requests during page JavaScript execution.
- Use page JavaScript only for reads that locators cannot express. Make all writes through real
  input (`fill`, `click`, `selectOption`, `check`, `press`), never by mutating values or submitting
  forms inside `page.evaluate`.
- If page JavaScript triggers a non-GET request, form submit, or cross-document navigation, the
  runtime records an uncertain write and refuses the next write with `UnverifiedWriteRetry` until
  you read the page.

### State, Errors, And Limits

- `state` is a JSON object persisted across programs in the same session (capped at 256 KiB,
  released after 10 idle minutes). `Page` and `Locator` instances round-trip through `state`.
- Limits: 500 page operations per program (exceeding throws `BROWSER_OP_LIMIT` while preserving
  `state`), 64 MiB VM heap, default timeout 120000 ms (max 600000 ms).
- `WriteOutcomeUnknown` means a write may have taken effect; read the page before retrying.
  Another write on the same target throws `UnverifiedWriteRetry` until a read clears it.
- `JsDialogActive` means a JavaScript `alert`/`confirm`/`prompt` blocks the page: call
  `page.observe()`, decide safely, then call `page.handleDialog({ dialogId, action, promptText? })`.
- `BROWSER_USER_TAKEOVER` means the user took over the Browser; stop Browser work for this turn.
- Single-step actions remain available for capabilities outside the program library (`scroll`,
  `drag`, `upload_files`, `paste`, and rich editors).
