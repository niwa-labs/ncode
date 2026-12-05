# Source status

Niwa Labs distributes Ncode as source and as the npm package `@niwa-labs/ncode`. MiniMax publishes the official
installers and registry packages.

## Version and evidence baseline

| Concern | Version or revision |
| --- | --- |
| Ncode CLI and workspace | 0.4.3 |
| Upstream MCode | 0.8.0 |
| Git fork base | `009354d72657d021b5b7492e1783f8fba702e9b6` |
| Earlier upstream source extraction | `9b9885e42a3cf1a3df1cfa52a46e4fdb034cfcee` in `release/extraction.json` |
| Pi, Pi Durable and Chord | Pi v1.8.0 (`867444aa`), with fork changes noted under `third_party/` |
| Embedded mcode-tools | 0.0.6, extracted from the pinned public npm archive (`@minimax-ai/code@0.8.3`) |

The product version identifies the CLI interface. The build receipt records the
source revision. See [Verification](verification.md) for the tested scope and
the [historical release audit](release-audit.md) for upstream evidence.

## Source boundary

The source tree includes terminal, headless and ACP clients, the local daemon,
durable session history and context, and compatible BYOK and MiniMax account
clients. Some capabilities require accounts, quota, or external services.
[Architecture](architecture.md) describes how they connect.

## Repository baseline

The checked-in [source inventory](../release/public-source.json) lists the files
included in the source export. See [license status](../LICENSE-STATUS.md) and
[third-party notices](../THIRD_PARTY_NOTICES.md) for their terms.
