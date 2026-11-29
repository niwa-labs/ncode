## Read Page Content With Query

`query` reads content outside the actionable-element snapshot and always requires an explicit
`input.kind`:

- `kind: "text"` (with optional `selector`, `maxChars`) for visible text.
- `kind: "semantic"` (with `text`, optional `limit`; never `selector`) to resolve an exact visible
  label to its actionable opaque `ref` in long or ambiguous lists.
- `kind: "dom"` only when markup is needed; `kind: "editable"` to list editable targets (preserve
  `snapshotId` and `nextOffset` when paging).
- `kind: "console"` and `kind: "network"` for bounded per-tab current-page diagnostics (both are
  enabled by default; use `lastSequence` / `afterSequence` as temporal checkpoints for network).

See `references/browser-details.md` for full query parameters, limits, and redaction rules.

## Operation Loop

Call one Browser action at a time and wait for its result; never emit parallel Browser calls.

When this turn exposes Browser only inside `run_code`, "one at a time" means awaiting each Browser
call in order inside the program, not one model response per action. Put one whole bounded step in a
single program: fill the related fields, type a search term with `observe.waitForText`, click the
matching option from that observation, and read the form back. Check the returned state before
continuing.

1. `inspect` the current tab (continue truncated snapshots with the returned `continuation` input).
2. Act using opaque `ref` targets (require `pointerActionable: true` for pointer actions).
3. Inspect any attached `visualObservation` before issuing another read; do not call `screenshot`
   solely to repeat visual evidence already attached.
4. Use `click_and_wait_for_navigation` for links/controls expected to navigate the main document;
   keep plain `click` for in-page interactions and verify its effect with `inspect`, `query`, or
   `screenshot`.
5. Once sufficient evidence is present, stop reading and answer. On failure or stale ref, inspect
   once to refresh before retrying once; never guess coordinates.
6. For forms, never pick a semantically wrong option; if no listed option matches, stop and ask the
   user. See `references/browser-details.md` for hover semantics, scroll effects, and upload rules.
