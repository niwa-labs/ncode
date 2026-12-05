# Third-party notices

- **Pi**: `third_party/pi-mono` and derived terminal code, MIT. Full notices are in `third_party/pi-mono/LICENSE` and `packages/tui/THIRD_PARTY_NOTICES.md`. Local modifications are recorded in `third_party/pi-mono/MINIMAX_CHANGES.md`.
- **Pi Durable and Chord** are vendored from Earendil Works’
  [Pi revision 780bf31f (after v1.6.0)](https://github.com/earendil-works/pi/tree/780bf31fcaeb252fa9b68df3964c735eae75bde3).
  They come from `packages/durable` and `packages/chord` and retain their MIT
  notices in [Pi Durable LICENSE](third_party/pi-durable/LICENSE) and
  [Chord LICENSE](third_party/chord/LICENSE). See the
  [local modifications](third_party/pi-durable/MINIMAX_CHANGES.md).
- **Sandbox Runtime**: `third_party/sandbox-runtime`, Apache-2.0. See its README, LICENSE, and upstream.json for the upstream version, source revision, fork changes, and native build instructions.
- **models.dev**: the bundled provider / model catalog snapshot, MIT; notices are in `packages/tui/THIRD_PARTY_NOTICES.md`.
- **QuickJS / quickjs-emscripten and Mediabunny**: WebAssembly QuickJS sandbox runtime (MIT) and media container audio-stripping library (MPL-2.0); notices and source links are in `packages/tui/THIRD_PARTY_NOTICES.md`.
- **Stream loop & BYOK key-rotation safeguards**: derived MIT-licensed portions in `packages/agent-core` and `packages/local-runtime-v2`; full notices are in `packages/agent-core/THIRD_PARTY_NOTICES.md` and `packages/local-runtime-v2/THIRD_PARTY_NOTICES.md`.
- **Bundled assets**: LICENSE, NOTICE, and file-level declarations in each asset directory retain their original attribution.
- **npm dependencies**: versions and declared licenses are recorded in `release/dependency-licenses.json`; `pnpm-lock.yaml` is authoritative for dependency resolution and integrity.
- **mcode-tools 0.0.6**: extracted unchanged from the public `@minimax-ai/code@0.8.3` package during the build (including its `registry-js@1.16.1` Windows native prebuilds and `native/registry-js.LICENSE`). Its distribution manifest declares MIT; archive and resource hashes are pinned in `scripts/lib/mcode-tools-artifact.mjs`. The tool's own manifest is retained, and the original distribution's third-party notices are copied to `dist/MCODE_TOOLS_NOTICES.md`. The root license does not replace this artifact's existing declarations.

The root MIT license does not replace these materials' separate licenses or copyright notices.
