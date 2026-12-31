# MCode TUI Engine local changes

This ledger starts at the exact Pi source baseline recorded in `BASELINE.json`. It records every
MCode-owned difference from that baseline.

W12 single-pin reconciliation (2026-12-18): `BASELINE.json` now records the Pi target revision
`5262a58d0eaabda452c14f86e2036bab48a68e90` (package version `1.10.0`, describe unavailable because
no tags are reachable locally) for every upstream file. Current metadata describes the December
phased adaptation from nominal Pi `48c8f322844087ff6cd80885f093ad44557647d1` (`1.3.0`) through
W0–W11; the W0 commit `58de0621aba14e91c76bea2688ae5161dfd8b779` pre-port tree digests are recorded
as the `previous*` fields, and older pre-W3 drift from the nominal pin is documented in the W3–W5
provenance logs below. The W3–W11 partial-port notes are historical records of the mixed interim
tree; per-file `upstreamRevision` fields and `rebase.partialRebase` have been removed, and the tree
digests cover the single target tree. Historical W09 rebase context (2026-10-26, `0.84.2`
`836aee6d` → nominal `48c8f322`) is preserved in the W09 engine rebase log and
`BASELINE.json.rebase.history`.
Current ledger file entries are the 20 entries in `LOCAL_CHANGES.json`; retired entries are marked
below (L005 remains only on files with strict type fixes; L013, L018, L021, L026, L031, L033,
L049, L050, L051 and L052 are retired; L058 records latex drift, L059 the PI_DEBUG_REDRAW
debug-log compatibility exception and L061 the detached-resize snapshot/remap fallback). W13 dependency provenance: `packages/tui/package.json` now pins
the target Pi `marked` 18.0.11 and `marked-cjk-friendly` 0.1.2 directly, replacing Ncode's original
`marked` 18.0.12 dependency; no dependency aliases are used.

| ID   | Origin                 | Scope                                                                   | Change                                                                                                                                                                                          | Behavior impact                                                                                                                                   | Evidence                                                                                   |
| ---- | ---------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| L001 | Initial import         | all upstream TypeScript files                                           | Rewrite relative `.ts` module specifiers to `.js` for NodeNext.                                                                                                                                 | none                                                                                                                                              | `BASELINE.json`; baseline verifier                                                         |
| L002 | Initial import         | source ownership                                                        | Store the adapted Pi snapshot in MCode `engine/`.                                                                                                                                               | none                                                                                                                                              | source inventory                                                                           |
| L003 | Initial import         | product import boundary                                                 | Add `public.ts` as the only product-facing engine import entry.                                                                                                                                 | none                                                                                                                                              | source boundary check                                                                      |
| L004 | Initial import         | provenance                                                              | Record upstream identity, per-file hashes and the adapted tree digest.                                                                                                                          | none                                                                                                                                              | baseline verifier                                                                          |
| L005 | Initial import         | TypeScript contract                                                     | Apply only the type-level changes required by the shared ES2022 strict MCode build.                                                                                                             | none intended                                                                                                                                     | unified typecheck/build                                                                    |
| L006 | Runtime integration    | `public.ts` utility surface                                             | Export current Pi key, text and layout utilities through the product-facing barrel so product adapters can reuse Engine behavior without importing implementation modules.                      | Product input, text layout and regular feature viewport allocation use the canonical Pi Engine implementation.                                    | key/width/Markdown/editor corpus; regular feature renderer tests                           |
| L007 | Product rendering      | `components/markdown.ts` product hooks                                  | Add compact plain fenced-code chrome and terminal `<br>` semantics so MCode can preserve its visual contract without a second Markdown implementation.                                          | MCode keeps its compact code presentation while inheriting Pi Markdown, LaTeX and terminal-image behavior.                                        | Engine Markdown corpus; code-block and Transcript focused tests                            |
| L008 | Product input          | `components/input.ts` and `components/select-list.ts` product hooks     | Add configurable prompt/paste transform/mask plus product filtering and bounded wrapped descriptions so the superseded MCode copies can be deleted.                                             | Product search, secret input and decision lists use the Pi Engine implementations without losing MCode presentation behavior.                     | Input, SelectList, decision-picker and interaction focused tests                           |
| L009 | Editor integration     | `components/editor.ts` generic adapter hooks and `index.ts` type export | Add serializable state capture/restore, range replacement, paste interception, autocomplete telemetry and undo extension state so the duplicate MCode editing state machine can be deleted.     | All generic editing behavior now executes in Pi Editor; the product wrapper owns only Draft persistence and attachment identity.                  | Complete Pi Editor corpus; Engine delta test; product Draft/attachment/failed-submit tests |
| L011 | Fullscreen interaction | `layout.ts`, `tui-alt-screen.ts` and `public.ts` mouse dispatch         | Route SGR press, drag and release events through the rendered Pi layout before Alt text selection, using layout-local coordinates and deepest-target precedence.                                | Fullscreen product interactions such as Plan Review remain mouse-operable without restoring the deleted product-owned selection or renderer path. | Alt renderer integration; Chat layout; Inline panel; Plan Review mouse tests               |
| L013 | Pi maintenance         | `components/text.ts` and `components/markdown.ts`                       | Retired at W12: the 5262a58d target contains the adaptive narrow-width padding and wrapped table style restoration fixes; no local delta remains.                                               | Target narrow-width and wrapped table behavior.                                                                                                   | Pi Markdown corpus; baseline verifier                                                      |
| L014 | Native packaging       | `native-module-path.ts`                                                 | Resolve native helpers from the installed `@minimax/code` package root before standalone archive fallbacks (`native-modifiers.ts` and `native-platform.ts` are pin-identical delegates that call it; drift audit after W4 found no L014 line in `terminal.ts`). | Packaged Apple Terminal and Windows modifier/VT helpers load from the actual release layout.                                                    | Native candidate unit contract; package layout inspection                                  |
| L015 | Render scheduling      | `tui.ts`                                                                | Expose Pi's existing immediate scheduler separately from the destructive `force` reset path.                                                                                                    | Product interactions schedule immediate rendering without resetting differential state or clearing native scrollback; L044 governs delivery under backpressure.                                         | Engine local-delta immediate-render regression; Surface Host focused tests                 |
| L016 | Process resilience     | `autocomplete.ts` fd child output streams                               | Handle stdout/stderr stream errors at the file-autocomplete owner, terminate the failed child and resolve the scan with no suggestions.                                                         | A broken background fd pipe cannot escalate through `uncaughtException` and stop the active TUI Session.                                          | `tui-engine-input-port.test.ts` fd stream-error regression; `tui-process-guards.test.ts` |
| L017 | Pi maintenance         | `tui-main-screen.ts`                                                    | Stream full and differential renders through Pi's bounded terminal writer instead of constructing one unbounded output string (Pi `6c4f360264397c59801f6da2bdac13e3b1fcbe91`).                  | Large regular-mode renders preserve output order without exceeding V8's maximum string length.                                                    | Pi 0.84.4 render regression; bounded-write focused test                                    |
| L018 | Pi maintenance         | `autocomplete.ts`                                                       | Retired at W12: the 5262a58d target orders direct and recursive autocomplete matches by depth, length and path; no local delta remains.                                                          | Target autocomplete ordering.                                                                                                                      | Pi autocomplete corpus; baseline verifier                                                  |
| L021 | Pi capability          | `index.ts`                                                              | Retired at W12: the 5262a58d target index already exports the capability override API (`setCapabilityOverrides`/`setCapabilities`/`resetCapabilitiesCache`); no local index delta remains for L021. | None beyond target behavior.                                                                                                                       | `tui-status-line-items.test.ts`; capability focused tests                                  |
| L022 | Product input | `components/editor.ts` | Add a display-only empty-editor placeholder using standard cursor, width, and padding rendering. | Guide initial input without writing placeholder text into the editable draft or duplicating engine layout. | Product editor behavior and focused TUI application tests |
| L023 | Terminal theme tracking | `terminal-colors.ts` and `tui.ts` | Extract OSC 11 responses and DEC 2031 reports within each chunk, then dispatch remaining input instead of dropping the whole chunk. | Detect theme changes even when reports share a read chunk with normal input, without swallowing keys. | `tui-terminal-color-sequences.test.ts` (chunk-internal extraction and key dispatch) plus `tui/theme/runtime.test.ts` and `tui-app.test.ts` over the pin color-query system |
| L029 | Product readability | `components/markdown.ts` | Render link labels in an isolated context so inner body / heading ANSI colors cannot override link styling. | Preserve nested bold, italic, inline code, wrapping, and table link semantics; restore outer styling afterward. | `tui-engine-markdown-port.test.ts`; `tui-engine-local-deltas.test.ts` |
| L024 | Product input | `keys.ts` | Add the minimal legacy-terminal mapping where `Ctrl+/` and `Ctrl+_` share `0x1F`, supporting the `/btw` side-session shortcut. | Legacy terminals match `Ctrl+/`; kitty and modifyOtherKeys retain distinct sequences. | `tui-keybindings.test.ts`; baseline verifier |
| L026 | Streaming display | `components/markdown.ts` | Retired at W12: the 5262a58d target block cache supersedes the fork's stable-block cache; only L045's committed-prefix accessor remains. | Target block reuse preserves streaming performance. | `tui-engine-markdown-port.test.ts`; Pi Markdown corpus |
| L027 | Continuous resize | `tui.ts` and `tui-main-screen.ts` | Add a resize hook, immediately draw the visible tail, and replay history after 150ms. | Keep input visible during resize and restore ordered history after stabilization and exit. | `tui-engine-main-port.test.ts`; `tui-engine-local-deltas.test.ts`; Pi render/shrink corpus |
| L028 | Notification focus | `terminal.ts` and `tui.ts` | Record focus reports and forward them to viewport listeners; do not send focus sequences to the editor; reset `?1004` and `focused` in `stop()` and `restoreOnExit()`. | Product focus suppression is configurable; cmux focus remains host-owned. | `tui-engine-local-deltas.test.ts`; `tui-engine-terminal.test.ts`; `tui-terminal-presentation.test.ts` |

| L030 | Shell completion | `autocomplete.ts` and `components/editor.ts` | Add optional `shouldAutoTriggerCompletion` and candidate `applyOnEnter` policies so providers control automatic triggering and Enter behavior. | Shell typing does not open completion automatically. Tab opens or accepts it; Enter always submits current text. Open menus keep filtering. Invalid forced-completion context immediately cancels requests and clears menus, including removal of the shell marker or an empty command prefix. `/` and `@` keep their defaults. | `tui-engine-editor-port.test.ts`, `tui-engine-input-port.test.ts`, and editor behavior tests |
| L058 | LaTeX compatibility | `latex.ts` | Preserve the earlier local LaTeX symbol/layout feature set; target mappings (`bowtie`, `Join`, `ltimes`, `rtimes`, `leftouterjoin`, `rightouterjoin`, `fullouterjoin`), display-script layout, font-switch commands and cases layout are intentionally not adopted per #76. | Local LaTeX rendering remains at the pre-5262a58d feature set; no W12 behavior change. | `tui-engine-local-deltas.test.ts` "keeps the local LaTeX compatibility surface (L058)"; baseline verifier |
| L059 | Debug compatibility | `tui-main-screen.ts` | Keep local `PI_DEBUG_REDRAW` / `pi-debug.log` (pid, deferral, masked row shape) and `mcode:tui` structured reconstruction logging; the target `PI_TUI_DEBUG_REDRAW` / `pi-tui-debug.log` rename is not adopted. | Existing debug-log workflows keep working; default rendering is unchanged. | `tui-engine-main-port.test.ts`; `tui-engine-local-deltas.test.ts` |
| L061 | Fullscreen resize compatibility | `components/scroll-view.ts` and `tui-alt-screen.ts` | Add the optional plain-child `getScrollSnapshot()` protocol, retain the detached pre-rewrap snapshot for one layout pass, expose a row/column remap and apply it to selection endpoints, search anchor and selected match key before `refreshSearch`. | Detached readers keep their top logical text row across fullscreen width changes; selection text and the selected search occurrence survive reflow, and end-following resizes drop stale selection with ordinal search fallback. | `tui-engine-components-port.test.ts` L061 fallback test; `tui-engine-alt-port.test.ts` remap/search/end-follow cases |

`L010` was retired after the ownership review. cmux owns focused-surface notification suppression
and does not provide a reliable product-level focus contract through `CSI 1004`; gating notification
emission on that signal could suppress every completion. The Engine focus changes were removed,
returning `terminal.ts` to the exact Pi baseline and leaving Pi Alt's existing focus/mouse behavior
unchanged. That historical decision still applies to cmux. L028 only adds a configurable focus policy for other terminals; cmux does not use this signal to suppress notifications.

The superseded custom Kernel, logical Main document, renderer lifecycle split, custom terminal,
custom scheduler and Engine preview Host were removed during the Pi reset. They are not part of the
fork contract and must not be reintroduced as compatibility infrastructure.

`LOCAL_CHANGES.json` lists only engine files whose content differs from the pinned baseline beyond
the global adaptations (L001 NodeNext import rewrite), plus the unnumbered local entries in the
"Unnumbered local additions" section below.
Files that are byte-identical to the pin or differ only by import specifiers have no entry; at the
W09 pin that is the complete list `alt-screen-search.ts`, `colors.ts`, `oklab.ts`,
`native-modifiers.ts`, `native-platform.ts`, `word-navigation.ts`,
`editor-component.ts`, `layout-node.ts`, `components/alt-screen-flash.ts`,
`components/cancellable-loader.ts`, `components/h-stack.ts`, `components/image.ts`,
`components/loader.ts`, `components/mouse-region.ts`, `components/spacer.ts`,
`components/stack.ts`, `components/truncated-text.ts`, `components/v-stack.ts` (import-specifier
only) and `fuzzy.ts`, `kill-ring.ts`, `program-status.ts`, `undo-stack.ts`, `wheel-scroll.ts`
(byte-identical). `BASELINE.json.files[]` remains the complete per-file inventory.
With the W3/W4 partial port recorded at the end of this file, `utils.ts`, `fuzzy.ts`,
`undo-stack.ts` and `terminal-image.ts` are byte-identical to the target revision and leave the
ledger; `program-resume.ts` is a new upstream-identical file; `program-status.ts` remains
import-specifier-only, and `terminal.ts`/`stdin-buffer.ts` keep their ledgered hooks.
`packages/tui/scripts/verify-tui-engine-baseline.mjs` checks baseline hashes, tree digests and this
coverage mechanically against an upstream checkout: every engine file that diverges beyond L001
must carry a ledger entry (numbered or unnumbered), and every ledger entry must match the disk.

Future entries must include:

- the concrete MCode product contract that Pi cannot satisfy;
- the smallest source difference needed;
- user-visible behavior impact;
- focused evidence;
- the condition under which the difference can be removed.

Pi-specific environment variables, symbol names and package-layout assumptions remain unchanged from
the imported Pi baseline. Product integration should pass supported constructor options first. A Pi
source change is allowed only after a real MCode integration problem is demonstrated.

`L011` can be removed once the pinned baseline exposes equivalent layout-targeted component
mouse dispatch and MCode has migrated to that upstream contract.

`L016` can be removed once the pinned baseline contains equivalent child stdout/stderr error
containment for fd-backed autocomplete.

`L017` can be removed once the pinned baseline contains the bounded terminal writer and MCode
no longer needs the NodeNext-adapted copy of that implementation.

`L013` is retired at W12: the 5262a58d target carries adaptive narrow-width padding and wrapped
table-style restoration. `L018` is retired at W12: the 5262a58d target orders direct and recursive
autocomplete matches with the same depth, length and path tie-breakers.

`L019`, `L020` and `L025` were retired at the W09 rebase: the pinned baseline ships `/` and `-`
word-selection joiners, the `copyOnSelect` fullscreen selection-copy API with active-selection
helpers, and the cached search corpus with invalidation (`refreshSearch`), so their removal
conditions are met. Their rows were removed from the table above; the W09 engine rebase log records
the per-file take.

`L021` is retired at W12: the 5262a58d target `index.ts` exports
`setCapabilityOverrides`/`setCapabilities`/`resetCapabilitiesCache` directly, and
`terminal-image.ts` is the target file. No local delta remains; the local `index.ts` residual is
only the L009/L023 re-exports.

`L022` supports a per-frame `render(width, placeholder)` override, falling back to the constructor option when omitted. `/btw` supplies display copy only; it no longer slices and replaces rendered editor lines, avoiding truncation of the zero-width cursor marker after padding. Drafts, history, and submitted text are unchanged. Evidence: `tui-ime-cursor.test.ts`, `tui-engine-editor-port.test.ts` and `packages/tui/test/unit/tui/widgets/editor/editor-behavior.test.ts` (placeholder override/draft/history cases).

Remove `L022` when the pinned baseline provides equivalent display-only placeholders and per-frame overrides. Remove `L023` when it extracts OSC 11 / DEC 2031 within chunks and dispatches remaining input. Remove `L029` when equivalent link-style isolation is available.

Remove `L024` when the pinned baseline natively matches legacy-terminal `Ctrl+/` codes. `L026`
is retired at W12 (target block cache); remove `L027`–`L028` when the target provides equivalent
resize replay and optional focus-report contracts (`L025` was retired at the W09 rebase). Remove
`L030` when equivalent context-trigger callbacks and Enter completion policies are available.

## L031: Focused panel keyboard paging ownership

- Product contract: standalone readers such as changelog draw fixed headers and footers at actual window height and scroll their own body. Outer fullscreen handling of PgUp / PgDn would consume those keys first.
- W5 retirement at the Component surface: Pi `5262a58d` provides `Component.capturesViewportInput` and the target `TuiAltScreen` consumes it, so `tui.ts` no longer carries `handlesViewportKeys`; the 19 product panels declare `readonly capturesViewportInput = true` and `tui-alt-screen.ts` keeps the same focused-component deferral through that property until W7/8 ports the renderer. Components without it retain existing behavior; mouse and global search are unchanged.
- User impact: paging scrolls fixed-frame panel content instead of being swallowed by an empty outer viewport.
- Evidence: `tui-engine-tui-hooks.test.ts` sends PgDn through VirtualTerminal to a focused panel declaring `capturesViewportInput` and asserts the panel receives it; the product panel suites and built CLI regular / fullscreen PTY checks at 40×12 (changelog lines 1–5 to 5–9) cover the panel behavior. The `tui-chat-layout.test.ts` / `tui-alt-screen.test.ts` citations from earlier waves do not exist in this repository.
- Retirement: W8 replaces the compatibility reader in `tui-alt-screen.ts` with the target renderer;
  the Component property itself is upstream. L031 is retired at W12.

## L032: Continuous command-argument completion

- Product contract: `/plan`, `/permission`, and `/goal` arguments appear immediately after command completion. Selecting an argument only fills the draft; a space after the command must not cause file-trigger gating to block Tab.
- Minimal difference: `autocomplete.ts` marks command-name candidates with `continueCompletion` and slash results with `kind`, using `shouldAutoTriggerCompletion` for argument context. Failed or cancelled argument callbacks return empty results. `components/editor.ts` follows marked candidates, determines Enter behavior by candidate phase, and reuses provider-declared argument context for explicit Tab.
- User impact: Tab continues from command to argument; accepting arguments remains separate from submission. Commands without argument candidates, file references, and shell input keep their existing behavior.
- Focused evidence: `tui-engine-input-port.test.ts` covers command/argument provider states,
  continuation, failures and `submitOnEnter`; `tui-engine-editor-port.test.ts` covers the editor
  completion policies; catalog, active-run-flow and existing editor/autocomplete tests verify
  compatibility. The former `tui-command-argument-autocomplete.test.ts` citation was stale.
- Removal condition: migrate back when the pinned baseline supports equivalent candidate phases and continuous command-argument completion. Product commands and runtime data remain product-owned.

## L033: Strip OSC 133 navigation markers in normal mode

- Product contract: OSC 133 A/B/C zones are internal navigation metadata and must not reach a normal-mode terminal.
- Change: strip leading zone prefixes before comparing screen lines, so initial frames, differential redraws, and history caches stay clean. Fullscreen behavior is unchanged.
- Evidence: `test/unit/tui-engine-local-deltas.test.ts` checks initial and differential writes.
- Retirement: W12 takes the target `tui-main-screen.ts` OSC 133 strip; the stale `(L033)` code
  comment is removed and L033 is retired.

## L035: Fullscreen scrollbar track interaction

- Origin: adapted from [drowzeys/minimax-code commit 0b24a7778741fda335a9a2074464c69911feb1aa](https://github.com/drowzeys/minimax-code/commit/0b24a7778741fda335a9a2074464c69911feb1aa), contributed by drowzeys under the existing MIT license in [issue #216](https://github.com/MiniMax-AI/minimax-code/issues/216).
- Product contract: the fullscreen transcript enables an always-visible scrollbar with a three-column hit gutter. Track presses center the thumb and jump before dragging; thumb presses retain their grab offset without an initial jump.
- Minimal difference: `components/scroll-view.ts` accepts an optional `scrollbarGutter` for always-visible bars, defaulting to one column, retaining at least one content column on narrow terminals, and padding each rendered row by the full reserved gutter width. `tui-alt-screen.ts` restricts wide hit targets to that reserved gutter, uses the pin jump-then-drag scrollbar mapping (`dragScrollbarTo` is not carried), and cancels a drag when an overlay receives the next mouse event. Auto bars retain a one-column target. `layout.ts` stays at the Pi baseline apart from L011.
- Adaptation: the original contribution widened hits over two live content columns. The reserved gutter prevents those presses from swallowing content clicks or text selection. `chat-layout.ts` opts into the three-column gutter.
- Evidence: `test/unit/tui-scrollbar-interaction.test.ts` drives SGR press, motion, release and wheel events through VirtualTerminal, covering track jumps, thumb grabs, narrow terminals, content routing, selection, overlays and the actual fullscreen ChatLayout. `test/unit/tui-engine-local-deltas.test.ts` verifies rows are padded by the full reserved `scrollbarGutter` width.
- Removal condition: the pinned baseline provides equivalent reserved-gutter track and drag interaction and MCode migrates to it.

## L034: Regular viewport reconstruction after document changes

- Product contract: after running content or a feature panel closes, show the complete current chat viewport with its Composer and status line. Every current-session row must occur once in native history.
- Minimal difference: when a shorter document would move the viewport origin backwards, or changed visible text is already in scrollback, clear and replay the complete current projection, except for addressable text-only shrink covered by L038. Compare changed historical rows without terminal sequences so style-only updates preserve scrollback. Other updates retain differential rendering and genuine resize retains the existing delayed history replay.
- Tradeoff: structural reconstruction clears native scrollback, including shell history from before TUI startup. Initial short chat documents retain natural document placement. L038 keeps freed visible rows temporarily blank instead of reconstructing unchanged history.
- Evidence: local-delta tests assert every visible row and the complete history, while real Tasks and feature lifecycle tests cover short/long content, background growth, paging, resize, nested panels and return to chat. Queue lifecycle tests replay bracketed CJK paste, Alt+Enter, auto-drain, and history refresh through Ghostty; equal-height and growing historical edits are also covered by xterm. Virtual terminals do not establish native Windows Terminal or iTerm2 touchpad acceptance.
- Product boundary: the regular chat layout keeps rows that may still change out of native history (see L045), so this reconstruction remains for resize and for content that changes after being reported final.
- Scrolled-up readers: without recent user input, reconstruction (output-driven layout shrink, changed or removed historical text, a shrink past the previous viewport) repaints the screen in place and is deferred until the next user input (see L047); resize and input-driven reconstructions remain immediate.
- Removal condition: the pinned baseline provides equivalent complete viewport and unique-history behavior.

## L036: Unframed multiline paste chunks

- Product contract: a plain-text stdin chunk containing an internal CR/LF is inserted as a single paste, so its CR bytes cannot submit each line separately.
- Minimal difference: `stdin-buffer.ts` emits the existing paste event before key splitting when there is no pending escape or bracketed paste and the chunk contains only text, tabs and line endings. The existing editor paste path normalizes CR/LF and tabs and folds large payloads.
- Boundary: this is a conservative fallback, not a replacement for bracketed paste. A standalone Enter and text followed only by a final Enter retain key semantics. Unframed pastes split into line-sized or character-sized chunks cannot be distinguished from typing and are not inferred using timing. Conversely, multiple typed lines delivered in a single chunk are indistinguishable from an unframed paste and use this fallback. Control sequences retain their existing parser.
- Evidence: `test/unit/tui-terminal-text-paste.test.ts` replays ProcessTerminal input into the product Editor, including CR, LF, CRLF, Unicode, large pastes, every bracketed chunk split, Enter/shortcuts, and stop/start mode lifecycle. The CR and CRLF cases submitted three separate messages before the fix. These are synthetic input replays, not real WSL terminal acceptance.
- Removal condition: the pinned baseline provides equivalent unframed multiline input handling.

## L037: Commit the IME cursor with the regular-screen frame

- Product contract: a presented frame exposes the focused input's cursor position and visibility, including full redraws, differential updates, and deletion-only frames.
- Minimal difference: append cursor restoration to the bounded frame writer before ending synchronized output. Cursor-only updates retain the existing path. The product renderer separately defaults to a visible hardware cursor on Windows, where older ConPTY renderers can omit hidden cursor positions; explicit options and `PI_HARDWARE_CURSOR` remain authoritative.
- Evidence: `test/unit/tui-ime-cursor.test.ts` replays terminal sequences at each synchronized-output boundary and exercises the product renderer, Composer, Editor, focus, mode switches, CJK wrapping, resize and shrink. Native Windows IME and ConPTY transport require separate acceptance.
- Removal condition: the pinned baseline commits cursor restoration within the same synchronized frame.

## L038: Preserve native scrolling during visible content shrink

- Product contract: settling visible activity rows must not clear native scrollback or pin a scrolled host viewport to the top. The Composer and status remain at the bottom, and historical content remains unique. Rows above the shrunken region — final rows such as the welcome banner that are still visible at the top of the screen — must keep their positions (video-review regression, r1-stream).
- Minimal difference: when terminal geometry, the text already in scrollback and the declared transient layout keys are unchanged, absorb visible text-only shrink with blank rows before cursor extraction and differential rendering. The padding replaces the removed rows at the first row where the previous and new documents diverge (never above the previous viewport), so only the freed rows blank and everything above the change area keeps its screen position. L041 makes this an explicit background-content policy; unclassified layouts restore exposed rows. Subsequent output consumes the space before advancing native history. Ignore redundant same-size resize notifications without cancelling a genuine pending resize replay.
- Boundary: padding is confined to the active screen and to the rows the shrink freed. Historical text replacement/removal, real resize, overlays and image reflow retain the structural reconstruction path (deferred to the next key without recent input, see L047). Blank rows can temporarily separate the removal point from the content below; this is preferable to clearing and replaying the terminal's scrollback during ordinary completion. No mouse capture is enabled in regular mode.
- Evidence: local-delta tests use xterm's host scroll API independently of the hardware cursor, reproduce the pre-fix jump to line zero, and verify stable scrolling, Composer position, unique history, reclaimed space, corrected-history reconstruction and resize behavior; a dedicated regression keeps a partially visible banner fixed while live rows above the viewport floor shrink and stream on. The product queue/feature tests continue to cover canonical history replacement. Native Windows Terminal and UU Remote acceptance remain separate.
- Removal condition: the pinned baseline preserves host scrolling and unique history through visible shrink.

## L039: Erase regular viewport redraws in place

- Product contract: repainting the visible regular-mode screen must not append the previous transcript, Composer or status line to native history.
- Minimal difference: viewport-only full redraws home the cursor, erase each screen row with EL 2 using cursor-down movement, and return home before painting. This avoids ED 2, which saves the old screen to scrollback in Apple Terminal. Full structural reconstruction still clears and rebuilds history.
- Evidence: local-delta tests exercise xterm and a clear-to-scrollback host model, covering historical style changes, simultaneous growth, short-document shrink, subsequent differential output, host scrolling and resize preview/replay. Native Apple Terminal replay of synthetic renderer output reproduces duplicate rows before the fix and preserves the exact document afterward.
- Boundary: native replay covers synthetic output, not every live-model interaction or other terminal emulator.
- Removal condition: the pinned baseline supplies equivalent in-place viewport erasure without retaining stale rows in native history.

## L040: Coalesce synchronous submission renders

- Product contract: sending the next message removes the previous interrupted duration from the next presented frame, without rendering the same frame twice. When output is ready, submission generates that frame before the input callback returns; L044 permits asynchronous delivery and coalesces frames under backpressure.
- Minimal difference: queue the normal immediate input render before dispatching a focused component's key. A synchronous `renderNow()` during submission clears that queued request; ordinary keys still render on the next tick.
- User impact: the previous interrupted footer disappears with the submitted message, and the extra no-op render after Enter is avoided.
- Evidence: `tui-app.test.ts` checks every presented frame across interrupt and resend; `tui-engine-local-deltas.test.ts` checks that a synchronous input render has no second pass.
- Removal condition: the pinned baseline coalesces synchronous input renders while preserving immediate key rendering.

## L041: Restore chat rows after transient layout shrink

- Product contract: shrinking a transient UI region restores the conversation instead of leaving released rows blank above it. Background activity shrink with unchanged transient layout retains L038's native scrolling behavior.
- Minimal difference: components may expose the layout key of their last rendered frame. MainScreen permits L038 padding only when every root explicitly supplies the same key and no overlay was present. ChatLayout includes every transient section's height and interaction state, while SurfaceHost includes the active feature. Unknown or changed layouts use L034 reconstruction only when scrolled rows must return. Keys are captured with native render state and cleared on reset. This replaces the earlier completion-specific resize callback and full-viewport close exception.
- Evidence: application tests replay `/theme`, `/settings`, prompt-history search, image-preview dismissal, multi-line draft clearing and completion filtering. Engine tests repeatedly expand/shrink each transient section under xterm and an ED 2 clear-to-scrollback model, compare the complete viewport, verify unique history, and retain positive background-activity scroll preservation. Short documents avoid unnecessary clearing.
- Boundary: full history reconstruction retains L034's shell-scrollback tradeoff. Emulator tests do not establish native terminal or live-service acceptance.
- Timing: when an unknown or changed layout shrinks without recent user input, L047 pads first and restores the scrolled rows after the next key.
- Removal condition: the pinned baseline distinguishes transient UI layout shrink from ordinary background content shrink.

## L042: Preserve product mention bindings in prompt history

- Product contract: plugin labels retain their exact identities while browsing history, including restoration of the working draft.
- Minimal difference: expose a generic history-text decoder and capture/restore the existing undo extension state alongside the history draft. Plugin parsing and identity ownership stay in the product Editor.
- Evidence: `tui-plugin-mentions.test.ts` covers repeated history navigation, identical display labels with different IDs, working-draft restoration, atomic deletion and undo.
- Removal condition: the pinned baseline supports durable history decoding and draft extension state.

## L043: Preserve detached scrolling across layout changes

- Product contract: a detached fullscreen transcript remains detached when the viewport grows or content shrinks.
- Minimal difference: `ScrollView.updateLayout` clamps the scroll position without changing follow state. Explicit scrolling and follow requests retain their existing behavior.
- Evidence: `tui-scrollbar-interaction.test.ts` covers wheel detachment, viewport growth, footer/content shrink, temporarily fitting all content, subsequent output and re-arming with Ctrl+End (`ESC[1;5F`, matching the adopted `tui.altScreen.bottom` binding).
- Removal condition: the pinned baseline preserves follow state through layout clamping.

## L044: Keep terminal backpressure off the input loop

- Product contract: slow or paused POSIX terminal output must not block input or cancellation during long Regular-mode history reconstruction.
- Minimal difference: `terminal.ts` serializes POSIX TTY output through asynchronous, bounded `fs.write` operations, preserves partial UTF-8 writes, and reports output failures through the existing stdout error path. Controls share the same queue. `tui.ts` defers subsequent frames until output drains and then renders the latest model once. Ordinary stop queues any deferred final frame before terminal cleanup; mode switches preserve their previously captured render state. Mandatory final resize replay remains ordered before cleanup.
- Host integration: the observed terminal forwards the output state; shutdown, suspension and external-editor handoff drain queued output before another process owns the terminal. Input draining starts its idle window after keyboard-disable output is sent, and editor handoff rechecks shutdown after the drain.
- Evidence: terminal-output regressions cover held/partial writes, input dispatch, control ordering, transient and permanent failures, frame coalescing, final transcript preservation, keyboard input draining and editor handoff/shutdown races; application tests cover shutdown/suspend drains. A local macOS PTY with 10,000 synthetic history rows and a paused consumer no longer blocks the input loop while reconstructing history.
- Boundary: history reconstruction still transmits the complete ordered document. A stalled connection can delay visible output; it no longer synchronously stalls the JavaScript event loop. Windows and non-TTY output retain their existing writer. Native remote SSH and native Windows acceptance remain separate.
- Removal condition: the upstream terminal writer provides ordered asynchronous POSIX TTY writes and its render scheduler observes output backpressure.

## L045: Report committed Markdown lines

- Product contract: in Regular mode a streaming reply enters native scrollback only through rows that appended text cannot change, so a table, list or other block that is still growing never rewrites history.
- Minimal difference: `components/markdown.ts` exposes `getStableLineCount()`, the number of leading lines from the latest render that come from the blocks already committed by the L026 streaming cache. Rendering output is unchanged.
- Evidence: `tui-app.test.ts` regular-mode native history cases cover widening tables, lists that become loose, long prose that streams into history during a turn, and exact history after the run.
- Removal condition: the pinned baseline exposes an equivalent committed-prefix contract for streaming Markdown.

## L046: Discard final rows already in native history

- Product contract: a long Regular-mode session keeps frame cost bounded without rewriting native scrollback.
- Minimal difference: `Component.takeDiscardedRows()` lets the root report leading rows it dropped since the last frame. When those rows are all above the previous viewport, `tui-main-screen.ts` drops them from its retained lines and rebases its viewport and cursor rows before diffing. Other cases keep the existing differential and reconstruction paths.
- Product boundary: the MCode Transcript only drops whole units of final rows far above the screen, so the remaining output is an exact suffix of the previous output. A viewport-only reconstruction replays only the retained rows; before a full clear-and-replay, L057 restores the trimmed prefix through `Component.resetNativeHistory()`.
- Evidence: `tui-engine-local-deltas.test.ts` retained-document cases assert no scrollback erase and exact native history after trimming (failing without the rebase), and exact history without stale rows when a root reports too few or too many discarded rows.
- Removal condition: the pinned baseline supports discarding a committed document prefix.

## L047: Keep scrolled-up readers in place during output-driven reconstruction

- Product contract: a reader who scrolled up in native history is not moved to the top of the scrollback when the document changes without user input in a way that needs reconstruction: a transient layout region shrinks (the task list collapsing when a reply finishes), text already in native history changes or is removed, the document shrinks past the previous viewport, or a footer taller than a small screen refreshes. Tailing readers stay at the bottom, and input-driven reconstructions keep the L034 complete-viewport and unique-history behavior (#426).
- Cause: L034 clears with ED 3 and replays the document. Hosts such as xterm.js keep their scrolled state while scrollback is rebuilt, so ED 3 moves the viewport to line 0 and the replay does not move it down again. No output sequence can restore the host's scroll offset.
- Minimal difference: `tui.ts` calls a protected `onUserInput()` hook when an input chunk contains a key or paste. The chunk is split into control sequences; focus, window, cursor-position, device-attribute, device-status, kitty-flag and mode reports, OSC/DCS/APC strings, SGR mouse reports and key releases do not count, so a key sharing a chunk with reports still does. In `tui-main-screen.ts`, a shrink in an unknown or changed layout reconstructs immediately only within one second of user input, which covers input-driven closes; otherwise it uses L038 padding and marks a deferred replay. Without input in that window, the other L034 reconstructions also repaint the screen in place and mark a deferred replay: changed historical text repaints from the previous viewport origin, so growth in the same frame still enters native history, and a shrink that the padding cannot absorb (changed history, overlays, images, or no rows left in the previous viewport) paints the document's last rows. Only user input after the deferral, a settled resize replay or `stop()` runs the deferred L034 reconstruction. Resize keeps its existing delayed replay. `PI_DEBUG_REDRAW=1` log lines carry the process id, whether a reconstruction was deferred, and the first changed historical row with letters and digits masked.
- Tradeoff: after an output-driven layout shrink, blank rows can separate history from the screen until the next key. After other output-driven reconstructions, native history keeps stale, removed or duplicated rows above the screen until the next key; the screen itself is current. The one-second input window is a heuristic: a reader who scrolls up within it while a layout shrink lands can still be moved. A host that does not scroll to the bottom on input can still be moved to the top by the deferred replay. Legacy Shift+F3-style keys encoded as `CSI 1;n R` are indistinguishable from cursor position reports and do not trigger the replay. A resize that settles while the reader is scrolled up still moves the viewport to the top.
- Evidence: `tui-engine-local-deltas.test.ts` scrolls xterm up and, without input, changes a scrollback row, removes the previous run-duration note from a real append-only transcript, shrinks the document by more than a screen, and refreshes a footer taller than a five-row screen, asserting no ED 3, an unchanged scroll position and a current screen, then exact history after the next key; existing reconstruction cases deliver the next key before asserting exact history. It also scrolls xterm up, collapses the Tasks section without input, and asserts no ED 3, an unchanged scroll position and unique history, then exact history after the next key; a tailing reader stays at the bottom when output ends and the task list collapses; recent input reconstructs immediately; resize keeps its replay; each report kind and a report-only mixed chunk do not trigger the replay, while keys, Escape and a paste mixed with reports do; and the deferred replay runs before stop. The shrink and input cases emit ED 3 or fail without the change, and cursor position and mixed report chunks counted as input under whole-chunk matching. Native Windows Terminal and ConPTY acceptance remain separate.
- Product side: the transcript no longer removes one-time feedback (the run-duration note, a finished ephemeral `!` shell block, a stale run error) once settled output follows it, which was the common trigger of changed historical text; this fallback covers the remaining causes, such as the welcome header's live status on screens too small to hold the welcome surface.
- Removal condition: the pinned baseline preserves the host scroll position through history reconstruction, or MCode stops reconstructing native history outside user input.

## L049: Editor completion and history

- Pi #12312 and #12370. Untyped completion providers use the context before completion to distinguish path menus from command names. Explicit menu kinds and continuation retain the product behavior. Repeated prompt transports move to the front, preserving distinct mention identities.
- Evidence is in `packages/tui/test/unit/tui/widgets/editor/editor-behavior.test.ts` (repeated prompt transport and history keybinding cases). Remove this adaptation when the engine baseline includes both fixes.
- Retirement: W11 rebuilds `components/editor.ts` from 5262a58d and both fixes are target-native; L049 is retired.

## L050: Preserve hard breaks after inline images

- Pi #12045. The cached Markdown token renderer splits image lines at hard breaks before bypassing wrapping. Text after an inline image keeps its own rows.
- Evidence is in `tui-engine-local-deltas.test.ts` and the upstream Markdown suite. Remove the adaptation when the engine baseline includes the fix.
- Retirement: W12 target 5262a58d contains #12045; L050 is retired.

## L051: Preserve Kitty uploads during fullscreen redraws

- Pi #12047. With cached uploads, delete placements and erase individual rows without issuing the display erase that would free the uploads. The alternate screen can re-place images after resizing.
- Evidence is in `tui-engine-local-deltas.test.ts`. Remove the adaptation when the engine baseline includes the fix.
- Retirement: W8 target alt-screen renderer contains #12047; L051 is retired.

## L052: Hide images covered by overlays

- Pi #12109 with placement geometry needed by the overlay compositor. When a text panel intersects Kitty or iTerm2 image cells, omit that image from the composited frame. The underlying renderer can draw it when the overlay closes.
- W4 `terminal-image.ts` matches NodeNext-adapted `5262a58d` byte for byte, and W5 `tui.ts` takes the target `hideImagesUnderOverlay` (getImageLineExtent/getMaxKittyImageRows/stripImageSequences) verbatim, so the `L052` ledger entry is retired completely: no engine file carries it.
- Evidence is in `tui-engine-local-deltas.test.ts` and the W5 `tui-engine-overlay-terminal-image.test.ts` cases (the fullscreen image-beside-overlay case stays with W8's alt-screen renderer).

## L053: Explicit submitOnEnter command completion

- Origin: upstream MCode `L044` (renumbered to `L053` in Ncode because `L044` is already assigned to terminal backpressure deferral).
- Product contract: commands declaring `submitOnEnter` submit the bare command on Enter in the command menu while offering argument completion on Tab or space.
- Minimal delta: `autocomplete.ts` carries `submitOnEnter` alongside `continueCompletion`; `components/editor.ts` submits bare commands when `submitOnEnter` is set.
- Validation: the local completion hook tests in `tui-engine-input-port.test.ts` and
  `tui-engine-editor-port.test.ts`, plus product autocompact/advisor catalog checks. The former
  `tui-command-argument-autocomplete.test.ts` citation was stale.
- Removal condition: migrate back when the pinned baseline supports equivalent candidate phases.

## L054: Read queued stdin before the sequence timeout fires

- Origin: upstream MCode `L050` (renumbered to `L054` in Ncode because `L050` is already assigned to the Markdown hard-break backport).
- Product contract: a terminal report (notably a fullscreen SGR mouse report) never becomes composer text and is never split into a lone Escape, whether or not the TUI is busy. Escape while a task runs stops that task, so a misread fragment is destructive.
- Cause: Node runs due timers before stdin reads within one event-loop turn. When a render blocks past the sequence timeout (50ms, 10ms for a lone ESC) and a report arrives split by the pty with its tail already queued, the timeout callback emitted the head as a complete sequence and the tail then reached the editor character by character. Fullscreen enables all-motion mouse reporting (`?1003h`), so moving the mouse keeps producing reports and a tab switch that triggers a redraw lands in that window.
- Minimal difference: `stdin-buffer.ts` splits the sequence timeout into `timeout - 1` and 1ms; the second timer is created inside the first callback, so Node runs it in a later turn after queued stdin has been read. `process()` still cancels that timer when the follow-up data arrives. Total timeout length, sequence parsing, paste handling and the public API are unchanged; tests that only fake `setTimeout` still apply.
- Tradeoff: only covers misreads caused by a blocked event loop. A terminal that genuinely sends the tail later than the timeout keeps the existing behavior; no content-guessing swallow rule is added.
- Evidence: `tui-stdin-buffer-blocked-loop.test.ts` queues the tail of a report over a real socket while the event loop is blocked and asserts a complete mouse sequence with no lone Escape, both cases failing before the change; it also confirms genuinely late input still yields Escape plus text. Real Warp was not verified.
- Removal condition: the pinned baseline drains queued input before running the sequence timeout, or Ncode stops blocking the event loop synchronously while reading input.

## L055: Disable autowrap inside regular-mode frames

- Origin: upstream MCode `L049` (renumbered to `L055` in Ncode because `L049` is already assigned to the Editor completion/history backport); the pinned implementation wraps each frame with DECAWM off/on.
- Product contract: a rendered regular-mode line must occupy one physical row even when the terminal draws a grapheme cluster wider than `visibleWidth()` measures (for example ZWJ emoji in xterm.js/VS Code); differential redraws must not drift down one row per frame.
- Minimal difference: `tui-main-screen.ts` writes `?2026h?7l` at frame start and `?7h?2026l` at frame end in the full-redraw, deletion-only and differential paths, restoring autowrap between frames and before exit.
- Evidence: `test/unit/tui-engine-local-deltas.test.ts` wraps regular-mode frames with DECAWM off/on inside synchronized output.
- Removal condition: the pinned baseline disables autowrap inside regular-mode synchronized frames or otherwise prevents over-wide-row drift.

## L056: Clear the reverse-video fake cursor on regular-mode stop

- Product contract: leaving the regular-mode screen removes the focused input's reverse-video fake cursor without overwriting the real character beneath it, such as a placeholder's leading glyph or draft text.
- Minimal difference: `tui-main-screen.ts` `beforeTerminalStop` rewrites the active hardware-cursor row without SGR 7/27 (`\r\x1b[2K<cleaned>\r`) instead of writing a blank space before moving to the document end.
- Evidence: `test/scenarios/tui-pty-xray.test.mjs` asserts the exit placeholder stays intact (`assertIntactExitPlaceholder`); `tui-ime-cursor.test.ts` covers cursor restoration frames.
- Removal condition: the pinned baseline restores a clean regular-mode screen on stop without clobbering the rendered row.

## L057: Restore trimmed leading rows before full history replay

- Product contract: after the Transcript discards rows already in native scrollback (L046), a later full reconstruction still replays the complete document, including the discarded prefix, without losing rows or re-parsing cached units.
- Minimal difference: `tui.ts` adds optional `Component.resetNativeHistory()`; `tui-main-screen.ts` exposes `resetNativeHistory()` that walks mounted roots and, before a full clear-and-replay (`fullRender` with clear and not viewport-only), calls it and re-renders, composites overlays and re-extracts the cursor before painting. Viewport-only redraws and resize previews keep trimmed state.
- Evidence: `tui-transcript-view.test.ts` covers ReplayLineCache and two-frame trimming with `resetNativeHistory()` and chains the reset through TuiSurfaceHost and TuiChatLayout before clearing scrollback; `tui-engine-local-deltas.test.ts` retains the L046 discarded-row cases.
- Removal condition: the pinned baseline supports discarding committed rows and restoring them before reconstruction.

## L058: Preserve the earlier local LaTeX feature set

- Product contract: W12 preserves the existing MCode LaTeX rendering surface without widening scope
  to unrelated target math features (#76).
- Actual drift: `latex.ts` keeps the earlier symbol/command set and layout behavior; target
  mappings `bowtie`, `Join`, `ltimes`, `rtimes`, `leftouterjoin`, `rightouterjoin`,
  `fullouterjoin`, display-script layout, font-switch commands and the cases layout are not
  adopted. L005 separately keeps the strict parser-loop non-null assertion.
- Evidence: `tui-engine-local-deltas.test.ts` and baseline verification against the fresh
  5262a58d archive. No behavior change in W12.

## L059: Keep the PI_DEBUG_REDRAW debug dump and mcode:tui reconstruction log

- Product contract: existing debug-log workflows continue to read `PI_DEBUG_REDRAW=1` output from
  `<logDirectory>/pi-debug.log`, including pid, deferral state and masked changed-row shape; the
  `mcode:tui` structured reconstruction log remains the observability channel.
- Actual drift: the target's `PI_TUI_DEBUG_REDRAW` / `pi-tui-debug.log` rename is not adopted;
  this is a long-standing local difference (#170).
- Evidence: `tui-engine-main-port.test.ts` and `tui-engine-local-deltas.test.ts` assert the
  `PI_DEBUG_REDRAW` dump.

## L061: Preserve detached fullscreen position and selection across width changes

- Product contract: a detached fullscreen reader keeps the logical text at the top when the
  terminal width changes, including while streaming (`tui-transcript-performance.test.ts`); active
  selection text and the selected search occurrence survive reflow, and an end-following resize
  drops stale selection without error.
- Minimal difference: `components/scroll-view.ts` accepts an optional plain-child per-frame
  snapshot (`getScrollSnapshot()` with `anchorAt(row, col?)` / `positionOf(anchor)`), keeps the
  pre-rewrap snapshot only for the one layout pass after a width change and exposes a bounded
  `getResizeRemap()`; `tui-alt-screen.ts` remaps selection endpoints and search positions through
  it before `refreshSearch`, without scheduling an extra render. Containers keep using
  `ChildLines`, whose snapshot adapter is cached per rendered `ChildLines` object so an unchanged
  layout pass keeps snapshot identity and the resize anchor; L035 and L043 are unchanged.
- Evidence: `tui-engine-components-port.test.ts` (ScrollView plain-child fallback, row/column
  remap, no requestRender, L043, container anchor across an unchanged pass, CJK/emoji reflow),
  `tui-engine-alt-port.test.ts` (selection text across resize, CJK/emoji selection text, selected
  search occurrence, end-following selection drop), and `tui-chat-layout.test.ts` (row-map bridge
  offsets and exact padding 1/2 column mapping) plus `tui-transcript-performance.test.ts` for the
  layout bridge and detached streaming resize.
- Removal condition: the pinned baseline provides a plain-child snapshot protocol and alt-screen
  reflow remapping for selection/search.

## L062: Bound bracketed paste, single-grapheme wrapping and nested LaTeX

- Product contract: an unterminated or oversized (over 1 MiB) bracketed paste, wide graphemes in a
  one-column terminal and very deep LaTeX nesting cannot crash the client, submit by accident or
  block input.
- Minimal difference: `stdin-buffer.ts` provides the shared `BracketedPasteAccumulator` for
  `StdinBuffer`, `components/input.ts` and `components/editor.ts`. It limits the body to 1,048,576
  UTF-16 units and drains an unclosed paste after `pasteTimeout` (5000 ms by default) until the end
  marker, a new start marker or an explicit cancel key. `components/editor.ts` re-wraps a wide
  segment only when it splits into several graphemes, clamps rendered lines to the terminal width
  and exposes `pasteText` for paste content already accepted by the product. `latex.ts` limits
  nesting to 64 levels and falls back to the source text.
- Evidence: `tui-engine-local-deltas.test.ts`, `tui-engine-terminal.test.ts` and the editor and
  stdin buffer tests.
- Removal condition: the pinned baseline provides equivalent width clamping, LaTeX depth limits and
  a bounded paste state machine.

## Unnumbered local additions

Entries without an `L0xx` id. The numbered registry tracks deltas against upstream files; these
two rows record local files and carried content that have no upstream counterpart to diff against.
No new id was minted for them and the `L048` slot stays unallocated, per the verified-registry rule.

### `tui-trace.ts` — NCODE_TUI_TRACE/MCODE_TUI_TRACE frame-boundary sidecar (local file)

- Origin: W01 tui-trace sidecar, review recommendation R2 (`MCODE_TUI_TRACE`); the Ncode path isolation added `NCODE_TUI_TRACE` precedence.
- Product contract: video-review and render-performance analysis need frame-boundary timing joined against the raw terminal output stream, without touching the render hot path.
- Minimal difference: `tui-trace.ts` implements an opt-in (`NCODE_TUI_TRACE=<path>`, falling back to the legacy `MCODE_TUI_TRACE=<path>`) JSONL sidecar with a bounded asynchronous sink; `terminal.ts` gains optional `traceFrameBegin`/`traceFrameEnd`, and `tui.ts` brackets `renderFrame()` with them. No upstream equivalent exists at the pin.
- User impact: none by default; `NCODE_TUI_TRACE` wins when both variables are set; with tracing off the hot path pays one `undefined` check per write.
- Evidence: `test/unit/tui-trace.test.ts`; `test/unit/tui-render-observability.test.ts`.
- Disposition: none — MCode-owned observability infrastructure, deliberately local. Tracked in `BASELINE.json.localSourceFiles`.

### `components/box.ts` — carried 0.84.2 Box, pin port deferred

- Origin: fork-carried content that predates W09; the W09 rebase did not touch this file (its W08
  divergence from 0.84.2 was import-specifier-only, hence no earlier entry).
- Fact: the local Box composites `bgFn` backgrounds through `utils.applyBackgroundToLine` and has no
  mouse dispatch or `setPaddingX`; the pin Box reworks it (mouse-layout dispatch over children,
  flattened child lines, cache identity keyed on padding, `setPaddingX`). The port was deferred in
  `state/w09-part-b.md` section 2 because it needs `flattenLines` from pin `utils.ts`.
- User impact: none on current product surfaces — `Box` is re-exported by the engine barrel and has
  no product or test importer.
- Evidence: `packages/tui/scripts/verify-tui-engine-baseline.mjs` classifies the file as diverging
  beyond the L001 import rewrite and requires this unnumbered entry; the ledger row pins its sha256.
- Land condition (retires this entry): port `flattenLines` from pin `utils.ts` and take the pin Box
  content, per the part-B recipe; the file then differs only by import specifiers and drops out of
  the ledger under the exclusion rule below.

## W09 engine rebase log (0.84.2 `836aee6d` → pin `48c8f3228`)

Per-step record of the Part A core-engine rebase (tui.ts, tui-main-screen.ts, tui-alt-screen.ts,
terminal.ts). Each entry below landed as its own change; per-file hashes land in
`LOCAL_CHANGES.json` / `BASELINE.json` when the wave completes. Method: three-way merge against the
imported 0.84.2 tree, upstream-equivalents taken from the pin, local deltas re-anchored minimally.

- **L044 (terminal.ts + tui.ts) — re-anchored.** The pin keeps synchronous `process.stdout.write`
  and provides no ordered async POSIX writer, so the local bounded `fs.write` queue, the
  `outputPending`/`drainOutput` Terminal surface and the `renderFrame()` backpressure deferral are
  carried unchanged in semantics. Pin control paths added during the rebase (OSC 7501 program
  status, DA1 queries) route through the same queue. Focused evidence after landing:
  `tui-terminal-output.test.ts`, `tui-trace.test.ts`, `tui-render-observability.test.ts` green.
- **L028 (terminal.ts) — re-anchored.** The pin removed focus reporting (`CSI 1004`, `focused`)
  entirely. Product notification policy (`observed-terminal.ts`, `app-composition.ts`) still reads
  `Terminal.focused`, so mode 1004 enable/disable, the focus-report parse in
  `forwardInputSequence` and the `readonly focused` interface member are restored on the pin base.
- **L023 (terminal-colors.ts + tui.ts) — re-anchored on the pin color-query system.** The pin
  replaces the single OSC 11 query with `queryTerminalColors` (OSC 10 + OSC 11 + OSC 4 + DA1
  terminator, fragmented replies). The chunk-internal extraction is kept: `extractOscColorResponse`
  (generalized from the OSC 11 locator to the pin's target set) and `extractTerminalColorSchemeReport`
  strip replies/reports anywhere in a chunk and `consumeTerminalColorSequences` settles the pin's
  pending query before dispatching the remaining input. An anchored DA1 reply still terminates the
  oldest query; a DA1 sharing a chunk with a key stays with the keyboard-negotiation owner. The
  product `queryTerminalBackgroundColor` contract remains as a wrapper over `queryTerminalColors`.
  Focused evidence: `tui/theme/runtime.test.ts`, `tui-app.test.ts`, and the dedicated chunk-internal extraction regression `tui-terminal-color-sequences.test.ts` green.
- **L027 (tui.ts hook; main-screen replay) — hook re-anchored.** The pin wires terminal resize
  straight to `requestRender()` and removed the `onTerminalResize` hook and the main-screen replay
  machinery. The hook is kept (`start()` wires `onTerminalResize` again); the main-screen visible
  tail + 150 ms replay lands with the main-screen step.
- **L015/L040/L046-component-surface/L047 (tui.ts) — carried.** `requestImmediateRender` stays
  public (the pin privatized it; the pin input path also renders after `handleInput`, so the L040
  order — immediate request queued before dispatch — is kept). `getViewportLayoutKey`,
  `takeDiscardedRows` and `onUserInput` + `containsUserInput` are carried unchanged.
- **L031 flag (tui.ts Component) — carried pending alt-screen step.** `handlesViewportKeys` stays
  on `Component`; the alt-screen step decides whether the pin's layout-targeted navigation already
  covers it.
- **Pin takes absorbed in this group:** OSC 7501 program status (`program-status.ts`,
  `setProgramStatus`, `PI_PROGRAM_STATUS`), `refreshTerminalDimensions` (best-effort SIGWINCH),
  native platform helpers (`native-platform.ts` clipboard/VT input; `native-modifiers.ts` becomes a
  thin delegate while `native-module-path.ts` keeps L014 package-aware resolution), keyboard DA1
  negotiation rework, `drainInput` idle-window semantics; `PI_HARDWARE_CURSOR`/`PI_CLEAR_ON_SHRINK`
  env initializers kept (pin defaults them to `false`; the ime-cursor contract still relies on
  them). Terminal interface adds `traceFrameBegin/End` (MCODE_TUI_TRACE sidecar, unchanged).
- **L027/L033/L034/L037/L038+banner/L039/L041/L046/L047 (tui-main-screen.ts) — re-anchored.**
  The pin rewrote main-screen rendering (single-arg `fullRender`, no resize machinery, no OSC 133
  strip, `resolveFakeCursors`, optional `logDirectory`, renamed redraw log env/file). The fork's
  regular-mode contract is carried on top: L027 resize hook + visible-tail preview + 150 ms replay;
  L033 OSC 133 strip restored around the pin's `resolveFakeCursors`; L034 complete-viewport
  reconstruction with the L047 deferral (`reconstruct`, `runDeferredReplay`); L038 shrink-absorb
  padding at the first diverging stripped-text row, never above the previous viewport (welcome
  banner regression); L039 per-row EL 2 viewport erase; L037 in-frame cursor commit
  (`positionHardwareCursor` writes into the bounded writer before `?2026l`); L041 layout keys +
  overlay tracking in the render state; L046 `takeDiscardedRows` rebase; L047 one-second follow
  window. Viewport-only semantics (`fullRender(true, true)`) are preserved on clearOnShrink,
  deleted-lines-viewport-up and extraLines>height paths where the pin's single-arg merge would
  have cleared scrollback. The pin's redraw-log rename (`PI_TUI_DEBUG_REDRAW`/`pi-tui-debug.log`)
  is not adopted: the structured `mcode:tui` log plus `PI_DEBUG_REDRAW` pid'd dump remain the
  product contract. Focused evidence: `tui-engine-local-deltas.test.ts` 118/118,
  `tui-ime-cursor.test.ts`, `tui-feature-viewport-contract.test.ts`,
  `tui-background-work-panel.test.ts`, `tui-surface-host.test.ts`,
  `tui-session-history-flow.test.ts` green; `tui-image-preview.test.ts` green as well.
- **L011 support (layout.ts, forced by the rebase):** `MouseAwareComponent` no longer extends the
  engine `Component` (the pin's `Component.handleMouse` uses the new tui.ts event model). The
  product layout dispatch keeps its own event contract behind a `Component & MouseAwareComponent`
  predicate. Engine-internal fullscreen routing moves to the pin's layout-targeted dispatch in the
  alt-screen step; product adapters migrate separately.
- **L031 (tui-alt-screen.ts) — re-anchored.** The pin restructured fullscreen keyboard navigation
  (`shouldDeferViewportInputToOverlay`, keybindings-owned paging). The focused-panel clause is kept:
  `getFocusedComponent()?.handlesViewportKeys` still defers viewport paging to standalone readers.
- **L035 (tui-alt-screen.ts + components/scroll-view.ts) — partially upstream-equivalent.** The pin
  already provides track-press jump-then-drag with centered grab offset and proportional drag
  (`scrollScrollbarToPointer`, `includeHiddenAuto` geometry); those pin paths replace the fork's
  `dragScrollbarTo` duplicate. The fork's reserved-gutter hit test (presses beside a always-visible
  bar capture only the reserved `scrollbarGutter` columns, never live content) and the
  `scrollbarGutter`/track/thumb style API stay local; the pin has no gutter. Overlay-cancel of an
  active drag exists in both; the pin's event-result contract (`TuiMouseEventResult`) replaces the
  boolean return. Evidence: `tui-scrollbar-interaction.test.ts` 22/22 (two fixture mocks migrated
  to the pin result contract and the pin event model: `type:"press"` instead of `action:"press"`).
- **L019/L020/L025 (tui-alt-screen.ts) — upstream-equivalent, local entries retired.** The pin
  ships `/`+`-` word-selection joiners, `copyOnSelect` with active-selection copy helpers, and the
  cached search corpus with invalidation (`refreshSearch`). Their removal conditions are met.
- **L021 (terminal-image.ts) — Engine source upstream-equivalent; entry narrowed to the product-facing re-export.** The pin exposes
  `setCapabilityOverrides`/`setCapabilities`/`resetCapabilitiesCache`; the NodeNext-adapted pin file
  replaces the fork copy, so `terminal-image.ts` carries no local delta beyond L001. `index.ts`
  re-exports unchanged and keeps L021: MCode still consumes the barrel export, so the removal
  condition's second clause stays open until the product migrates off it.
- **L023 dedicated regression (landed in the review-fix round):** the within-chunk extraction
  (`extractOscColorResponse`, `extractTerminalColorSchemeReport`) is covered by
  `test/unit/tui-terminal-color-sequences.test.ts`: extractor cases for replies and reports
  coalesced with unrelated input, plus a `TuiMainScreen` case asserting that a color reply sharing
  one read chunk with a key settles the pending pin query while the key still dispatches. The
  earlier deferral pointer (the never-existing `tui-terminal-color-sequences.test.ts` reference) is
  now a real file; `tui/theme/runtime.test.ts` and `tui-app.test.ts` keep covering the product
  color-query path.
- **L011 (layout.ts + product) — engine-internal part upstream-equivalent; product contract kept.**
  The pin dispatches fullscreen mouse through the rendered layout into `Component.handleMouse`
  (new tui.ts event model, `TuiMouseEventResult` returns) — that is the removal condition's
  "equivalent layout-targeted component mouse dispatch" for engine internals. The product-facing
  layout dispatch keeps its own event model under a dedicated name: `layout.ts` exports
  `dispatchLayoutMouseEvent` dispatching `handleLayoutMouse(event): boolean` (decoupled interface,
  intersection predicate); `chat-layout.ts`/`inline-panel.ts`/`plan-review-panel.ts` rename to
  `handleLayoutMouse`. Product migration to the pin event model remains a product-wave task.
- **Shared-module takes absorbed with the alt-screen step:** `layout.ts` (pin renderer with
  `getLayoutBoxesAt`/`primaryScrollView`, plus the L011 block), `terminal-image.ts` (pin: WezTerm
  kitty placement ordering, capability overrides), `alt-screen-search.ts` (pin search overlay with
  navigation directions), `components/scroll-view.ts` (pin result-contract mouse + hide-delay
  scrollbar, plus L035 gutter), `components/stack.ts`, `components/input.ts` (pin `placeholder` /
  `placeholderStyle` display-only option ported onto the L008 product hooks), `utils.ts`
  (`getActiveBackgroundAnsi` ported for the pin layout), `tui.ts` exports `renderFakeCursor`
  (APC `ESC _ pi:fc` markers resolved by `resolveFakeCursors`; `Terminal.setProgramStatus` stays
  optional so product/test Terminal doubles remain valid).
- **Review-fix round (pin-parity completions proven by the ported pin tests):** `stdin-buffer.ts`
  takes the pin terminal-reply batching — recognized OSC 10/11/4, OSC 7501, XTVersion and Kitty
  graphics reply headers hold for their terminator instead of flushing as keypresses after the
  sequence timeout, CAN/SUB cancel the string, an aborting ESC stays buffered, and a flushed
  legacy Alt-key pair reparses its tail; L036 is preserved. `tui.ts` gates L023 reply consumption
  on a pending query, matching the pin: with no query pending an OSC color reply is ordinary
  input again, while DEC 2031 reports stay extracted for the scheme listeners. Evidence:
  `terminal-colors.test.ts` (ported pin suite, incl. the Ghostty fragmented-reply case),
  `tui-terminal-color-sequences.test.ts` (L023), `tui-terminal-text-paste.test.ts`,
  `tui-app.test.ts` green.

## W3 engine leaves partial port (48c8f322 → 5262a58d, six paths)

Ported paths: `utils.ts`, `fuzzy.ts`, `keys.ts`, `keybindings.ts`, `undo-stack.ts`,
`program-status.ts`. `BASELINE.json.upstream.head` stayed `48c8f322` until the W12 reconciliation; the six entries pin
`upstreamSha256`/`upstreamRevision` to `5262a58d`, and `partialRebase.paths` lists them (W4 adds the
four terminal-layer paths, ten total). Every other engine file remained at `48c8f322` until the W12 reconciliation, so
`upstreamTreeDigest` is the mixed baseline.
Provenance: before W3 the engine was not uniformly at nominal `48c8f322` — the W09 log covers Part A
core only, and Part B never landed — so `utils.ts` was `836aee6d` (the 0.84.2 import) +32/-10,
`keys.ts` was `836aee6d` plus the L024 hook (5 diff lines), and `keybindings.ts` was `836aee6d` plus
the L005 hook (2 diff lines), none of them the nominal pin. W3 therefore rebuilds all six from
`5262a58d` instead of
hand-applying a non-applying `48c8f322..5262a58d` patch. The residual diff against NodeNext-adapted
`5262a58d` is empty for `utils.ts`, `fuzzy.ts` and `undo-stack.ts`, only `./utils.js` for
`program-status.ts`, only `./keys.js` plus L005's `!` for `keybindings.ts`, and only L024 for
`keys.ts`.

- **`utils.ts`** takes the target file verbatim (no relative imports to rewrite). It absorbs the
  target `flattenLines`, `replaceControlCharacters`, `cjkPunctuationRegex`,
  `autocompleteSeparatorRegex`/`autocompleteBoundaryRegex`, the widened width cache and
  standalone-grapheme fast paths, and the styled-wrap boundary fixes. Its W09 `L005`/`L006` entry is
  retired because the file no longer diverges from the target; those IDs remain on the files that
  still carry them. The prior Ncode file was carried content that lacked those pin exports and
  retained older regex/ANSI/grapheme code. The **L006 public utility surface** is maintained:
  `applyBackgroundToLine`, `cjkBreakRegex`, `extractAnsiCode`, `extractSegments`,
  `getGraphemeSegmenter`, `getWordSegmenter`, `isPunctuationChar`, `isWhitespaceChar`,
  `normalizeTerminalOutput`, `PUNCTUATION_REGEX`, `sliceWithWidth`, `getOsc8LinkAtColumn`,
  `sliceByColumn`, `stripTerminalSequences`, `truncateToWidth`, `visibleWidth` and
  `wrapTextWithAnsi` remain exported through `public.ts` and are asserted in
  `tui-engine-leaves.test.ts`.
- **`fuzzy.ts`** and **`undo-stack.ts`** take the target files verbatim. `program-status.ts` takes
  the target file with only the L001 import rewrite (`./utils.js`) and no ledger entry.
- **`keys.ts`** takes the target file (Kitty F1–F12, F13+ PUA rejection, DEL/C1 printable
  rejection, shift/event sequence handling) and re-applies **L024**: legacy `Ctrl+/` maps to `0x1F`
  in `rawCtrlChar`, matching the `/btw` side-session shortcut. The prior Ncode file was carried
  content missing the pin/target functional-key, shifted-symbol and printable-decode fixes; L024 is
  the only residual difference from target, and the full impact is recorded in `LOCAL_CHANGES.json`.
- **`keybindings.ts`** takes the target file with only L001 (`./keys.js`) and **L005**
  (`this.definitions[keybinding]!`), a type-only hook with no runtime effect. The target defaults
  change Ncode behavior: `altScreen.top`/`bottom` become `ctrl+home`/`ctrl+end` (were `home`/`end`);
  `previousPrompt`/`nextPrompt` become `ctrl+shift+up`+`ctrl+up`/`ctrl+shift+down`+`ctrl+down`
  (were `ctrl+shift+up`/`ctrl+shift+down` only); `cursorLineStart`/`End` lose the carried
  `ctrl+home`/`ctrl+end` aliases; `deleteCharBackward`/`Forward` add `shift+backspace`/`shift+delete`;
  `getSelectPageIndex` is newly exported; `select.up`/`down` stay `up`/`down`. The prior Ncode file
  was carried pre-pin content, not the nominal `48c8f322` baseline; the complete predecessor and
  behavior-impact record lives in `LOCAL_CHANGES.json`. Product host overrides in
  `shell/keybindings.ts` (582-588) already bind `previousPrompt`/`nextPrompt` to those same keys, so
  the engine defaults change while product behavior for those two does not.
- **Evidence:** `packages/tui/test/unit/tui-engine-leaves.test.ts` ports the target fuzzy, keys,
  slice-graphemes, tab-width, undo-stack, visible-width, wrap-ansi, keybindings and program-status
  regressions and adds focused checks for the adopted default bindings, `getSelectPageIndex`, L024
  and the L006 public utility surface; `tui-engine-local-deltas.test.ts`, `tui-keybindings.test.ts`
  and `tui-provider-keys-editor.test.ts` stay green; `tui-scrollbar-interaction.test.ts` sends the
  adopted `tui.altScreen.bottom` binding `ctrl+end` (`ESC[1;5F`) instead of the old `end`; the baseline verifier runs against a fresh
  mixed root assembled with `git archive 48c8f322` plus `git show 5262a58d` for these six paths
  only, and the residual diff against NodeNext-adapted target is checked explicitly.

## W4 terminal-layer partial port (48c8f322 → 5262a58d, four paths)

Ported paths: `terminal.ts`, `stdin-buffer.ts`, `terminal-image.ts`, `program-resume.ts`. Together
with the six W3 paths, `partialRebase.paths` now lists the ten approved paths and both `BASELINE.json`
tree digests covered this mixed tree; `BASELINE.json.upstream.head` stayed `48c8f322` until the W12 reconciliation.
`program-resume.ts` is a new upstream file identical to `5262a58d` (blob `e6c6195d29`) and is
recorded in `BASELINE.json.files[]` with `upstreamRevision` `5262a58d`: `sourceFileCount` is 47,
`localSourceFiles` stays at 2, and the engine has 49 `.ts` files total. `terminal-image.ts` matches
NodeNext-adapted `5262a58d` byte for byte, retiring its `L052` ledger entry because the target
supplies the #12109 extent and image escape handling. The residual diff against NodeNext-adapted
`5262a58d` is only L005/L036/L054 in `stdin-buffer.ts` and L028/L044 plus the MCODE_TUI_TRACE frame
hooks in `terminal.ts`. W4 adds no new L-id. `terminal.ts` carries no L005 or L014 lines after the
target port: L014 is exclusively `native-module-path.ts` (audited), L028 now includes the
`restoreOnExit()` `?1004l` reset (inert until W5 wires the target `terminal.restoreOnExit` call at
`tui.ts`), and the L028 ledger row now cites real tests (the previously cited focus/notification
filenames do not exist in the repository).

- **Evidence:** `packages/tui/test/unit/tui-engine-terminal.test.ts` (26 tests: all 16 upstream cases
  added in range plus 10 guards for the restoreOnExit L028 reset, title sanitization, image
  capabilities/IDs/OSC 8 cap, paste framing, L054 timeout and program-resume), plus
  `tui-engine-local-deltas.test.ts`, `tui-stdin-buffer-blocked-loop.test.ts` (real loopback; sandbox
  listen EPERM reported separately), `tui-terminal-output.test.ts`, `tui-terminal-image-paste.test.ts`,
  `tui-terminal-text-paste.test.ts`, `tui-terminal-presentation.test.ts`, `tui-trace.test.ts` and
  `tui-render-observability.test.ts`. The baseline verifier runs against a fresh mixed root
  assembled with `git archive 48c8f322` plus `git show 5262a58d` for exactly the ten approved paths.

## W5 core TUI partial port (48c8f322 → 5262a58d, two paths plus reader rename)

Ported paths: `tui.ts` and `layout.ts`. Together with the ten W3/W4 paths,
`partialRebase.paths` now lists the twelve approved paths (`tui-alt-screen.ts` remains at the
`48c8f322` pin until W7/8) and both `BASELINE.json` tree digests cover this mixed tree;
`BASELINE.json.upstream.head` stayed `48c8f322` until the W12 reconciliation and `sourceFileCount` stays 47.
`layout.ts` takes the target renderer with only the `L011` product mouse-dispatch block; its former
`L005` entry retires because the target file compiles under strict NodeNext unchanged. `tui.ts`
takes the target file and re-applies `L015`, `L023`, `L027`, `L040`, `L041`, `L044`, `L046`, `L047`
and `L057`; `L031` retires at the Component surface (`capturesViewportInput`) and `L052` retires
because the target supplies the #12109 overlay image hiding. The merged `renderFrame()` keeps
target frame pacing (twice the median cost of the last five content frames, capped at 100ms) with
the L044 backpressure deferral, local observability and `MCODE_TUI_TRACE`; a frame skipped for
pending output never samples pacing cost, and a drain wait is recorded separately through
`observeRenderWait`. `requestImmediateRender()` remains public and `PI_HARDWARE_CURSOR` /
`PI_CLEAR_ON_SHRINK` keep their env initializers. The target `process.on("exit", ...)` handler is
wired to `terminal.restoreOnExit(getExitRestorePrefix(), getExitRestoreSuffix())`, activating the W4
L028 `?1004l` exit reset; the target `setSuspendSignalHandler`/SIGTSTP listener lives only while the
TUI owns the terminal. The same commit retires `handlesViewportKeys`: the 19 product panels and the
pre-W8 `tui-alt-screen.ts` reader use `capturesViewportInput`, and the six readonly call sites
(`mouse-region.ts`, `scroll-view.ts`, `settings-list.ts`, `tui-alt-screen.ts`, `surface-host.ts`)
return or declare `readonly string[]` to satisfy the 5262a58d Component contract. The type-only
signature edits add `L005` to `components/scroll-view.ts` and the new
`components/mouse-region.ts` entry; `components/settings-list.ts` already carried `L005`. W5 adds no
new L-id.

- **Residual diff vs NodeNext-adapted 5262a58d:** `layout.ts` only the `L011` block; `tui.ts` only the
  local hooks listed above; `components/scroll-view.ts`/`mouse-region.ts`/`settings-list.ts` type
  annotations as recorded; `tui-alt-screen.ts` the `capturesViewportInput` compatibility reader and
  readonly `render()`.
- **Evidence:** W5 suites `tui-engine-container.test.ts`, `tui-engine-layout.test.ts`,
  `tui-engine-suspend.test.ts`, `tui-engine-exit-restore.test.ts` (tsx fixture; exit without `stop()`
  restores once, normal `stop()` does not restore twice), `tui-engine-overlay-options.test.ts`,
  `tui-engine-overlay-non-capturing.test.ts`, `tui-engine-overlay-short-content.test.ts`,
  `tui-engine-overlay-terminal-image.test.ts`, `tui-engine-overlay-style-leak.test.ts`,
  `tui-engine-overlay-cjk-boundary.test.ts`, `tui-engine-render-pacing.test.ts` (5 upstream pacing
  cases plus the two cursor-marker leak regressions) and `tui-engine-tui-hooks.test.ts` (backpressure
  skips pacing cost; `capturesViewportInput` paging). Target cases that depend on files owned by
  other waves stay with those waves: Box/Spacer/Text reuse (W6), ScrollView #13299 resize anchoring
  (W7), main-screen row reuse/debug log/crash dump/kitty cleanup/shrink (W7/W10) and the fullscreen
  alt-screen exit/image cases (W8). The mixed-root baseline verifier runs against a fresh root
  assembled with the `48c8f322` archive plus the `5262a58d` blobs for exactly the twelve approved
  paths; `tui-alt-screen.ts` keeps its `48c8f322` upstream hash.
