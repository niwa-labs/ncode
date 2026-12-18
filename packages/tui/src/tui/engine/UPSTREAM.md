# MCode TUI Engine fork baseline

- Upstream repository: https://github.com/earendil-works/pi.git
- Upstream source: `packages/tui/src`
- Upstream ref: pinned `5262a58d0eaabda452c14f86e2036bab48a68e90` (describe unavailable: no tags are reachable locally)
- Upstream commit: `5262a58d0eaabda452c14f86e2036bab48a68e90`
- Upstream package version: `1.10.0`
- Imported at: `2026-08-18` (Pi `0.84.2`, commit `836aee6d38f60428ab6bd2679f93dce43a55dab3`)
- Fork established: `2026-08-19`
- Historical W09 rebase: `2026-10-26`, Pi `0.84.2` (`836aee6d`) to nominal pin `48c8f322844087ff6cd80885f093ad44557647d1` (`1.3.0`); the historical rebase log and context are preserved in `LOCAL_CHANGES.md` and `BASELINE.json.rebase.history`.
- Current adaptation: `2026-12-18`, phased W0–W11 adaptation from nominal `48c8f322844087ff6cd80885f093ad44557647d1` (`1.3.0`) to the single target pin `5262a58d0eaabda452c14f86e2036bab48a68e90` (`1.10.0`), reconciled in W12. The W0 commit `58de0621aba14e91c76bea2688ae5161dfd8b779` pre-port tree digests are recorded in `BASELINE.json`; older drift from the nominal pin is documented in the W3–W5 provenance logs in `LOCAL_CHANGES.md`.
- Local baseline adaptation: relative `.ts` import suffixes are rewritten to `.js` for the MCode
  NodeNext build; no product behavior is added.

This directory is MCode-owned source. `BASELINE.json` preserves exact per-file upstream and adapted
hashes, while `LOCAL_CHANGES.md` records the fork delta. Pi is provenance and a future
selective-sync input, not a runtime boundary.

The engine snapshot is the pinned Pi `5262a58d` tree (package `1.10.0`, NodeNext-adapted). The
former selective Pi `0.84.4` maintenance deltas L019/L020, the Engine source delta of L021, and
the fork search-index reuse L025 are upstream-equivalent and retired in `LOCAL_CHANGES.md`; W12
also retires L013, L018, L026, L031, L033, L049, L050, L051 and L052, and records the remaining
residual hooks (including the L058 latex exception and L059 `PI_DEBUG_REDRAW` exception). The
rebase log records every carried or retired local delta and the W12 single-pin reconciliation. The
current baseline metadata describes the December phased adaptation; the older W09 0.84.2→48c8f322
context is retained separately for provenance.

The engine is compiled by the MCode package and is the only terminal/input/render foundation used by
the product startup path. Product code may only import `public.ts`; direct imports into
implementation files are forbidden. MCode product composition lives outside this directory and does
not change the upstream baseline digest. Validate the exact imported baseline independently with:

```bash
node packages/tui/scripts/verify-tui-engine-baseline.mjs --upstream-root /path/to/pi/packages/tui/src
pnpm --filter @minimax/code exec tsc --noEmit --pretty false
```

For future syncs, compare:

```bash
git log <previous-commit>..<next-commit> -- packages/tui
```

Then refresh this snapshot and review the relevant Pi TUI commits before changing MCode adapters.
