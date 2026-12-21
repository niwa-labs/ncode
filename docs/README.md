# Documentation

[English README](../README.md) · [简体中文 README](../README_ZH.md)

## Get started

- [Installation, profiles, and daemon](installation.md): npm install, source builds, multi-profile isolation, background daemon, updates, and removal.
- [Runtime and ACP architecture](architecture.md): durable turn engine, `--no-daemon` execution, context compaction, and extended ACP control plane for orchestrators like Niwa.
- [Session Goal ACP API specification](goal-acp-api.md): external JSON-RPC contract for autonomous Session Goals, per-goal budgets, two-stage verification, cancellation, and restart recovery.
- [Examples](examples.md): provider configuration, BYOK key rotation, code fixes, search, and image input.
- [ACP launcher and source checkout notes](../packages/code-acp/README.md): starting `ncode acp` over stdio for ACP orchestrators and host clients.
- [Real TUI demo](demo.md): a 20-second replay, still image, and reproduction steps.
- [Status line configuration](../packages/tui/docs/status-line-config.md): the default status line and optional machine-readable mode.
- [Capabilities and service boundaries](tui-capabilities.md): accounts, tools, plugins, sandboxing, and network behavior.
- [TUI usage telemetry](telemetry.md): opt-in settings, sent fields, destinations, and retention boundary.

## Contribute

- [Contributing](../CONTRIBUTING.md) · [Maintainers and review](maintainers.md) · [Security reporting](../SECURITY.md)
- [Architecture](architecture.md) · [Verification](verification.md)
- [Brand, symbols, and mascots](brand/README.md): Ncode emblems, color palette, original character sheets, and text-only reference for upstream cameos.
- [Upstream MiniMax Code technical report (arXiv:2612.13801)](https://arxiv.org/abs/2612.13801) ([English PDF](MiniMax_Code_Technical_Report.pdf) · [简体中文 PDF](MiniMax_Code_Technical_Report_ZH.pdf)): background paper from the upstream MiniMax Code project.

## Maintain and release

- [Source synchronization](source-sync.md): shared implementation and standalone distribution adaptations.
- [Release process](releasing.md) · [Historical release audit](release-audit.md) · [Source status](open-source-status.md)
- [License status](../LICENSE-STATUS.md) · [Publication scope](publication-authorization.md) · [Third-party notices](../THIRD_PARTY_NOTICES.md)

Project documentation is primarily in English. Translations are labeled separately. Engineering review and live-service acceptance records describe evidence and limits; passing CI does not mean every external service has been tested.
