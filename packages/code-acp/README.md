# Ncode ACP

Build the Niwa Labs fork using the [source instructions](../../README.md#quick-start).
Then run `pnpm ncode acp` in the checkout. An editor can start the same server by
running `node` with the absolute path to the checkout's `dist/cli.js` and the
`acp` argument.

## Upstream npm launcher

`@minimax-ai/code-acp` is the zero-dependency Agent Client Protocol (ACP) launcher published by [MiniMax](https://agent.minimax.io), designed for the [ACP registry](https://github.com/agentclientprotocol/registry) and external clients via `npx`. It runs the `mcode` binary from `@minimax-ai/code`, forwarding all arguments, stdio, signals and the exit code:

```sh
npx -y @minimax-ai/code-acp@<version> acp
```

`@minimax-ai/code` ships two binaries (`mcode` and `mcode-tools`), so `npx @minimax-ai/code acp` cannot automatically choose an entrypoint, and the full CLI package includes native runtime dependencies. `@minimax-ai/code-acp` stays **zero-dependency** with a single `code-acp` binary and resolves `mcode` in order:

1. **Isolated release cache**: reuses `~/.ncode/acp-releases/@niwa-labs__ncode@<version>-abi<abi>` (under `NCODE_HOME`) immediately when ready.
2. **Adjacent or local installation**: reuses a version-compatible `@niwa-labs/ncode` from adjacent `node_modules`, `~/.ncode/install/current`, or `PATH` while preserving the Node runtime ABI bound to that installation.
3. **Cold-start instant handshake + isolated bootstrap**: when no compatible `ncode` is installed yet, `code-acp acp` answers ACP `initialize` immediately on stdio so clients do not hit startup timeouts while bootstrapping `@niwa-labs/ncode@<version>` from `https://registry.npmjs.org/` (overridable via `NCODE_ACP_NPM_REGISTRY` / `MCODE_ACP_NPM_REGISTRY`) into `~/.ncode/acp-releases/` (overridable via `NCODE_ACP_CACHE_DIR` / `MCODE_ACP_CACHE_DIR`) using an isolated npm configuration that forwards only proxy settings. Once installed, it replays the handshake to `ncode acp` and bridges subsequent session traffic transparently.

**Release rule:** MiniMax publishes `@minimax-ai/code-acp` at the matching `@minimax-ai/code` version with zero runtime dependencies. The ACP registry follows the upstream launcher.
