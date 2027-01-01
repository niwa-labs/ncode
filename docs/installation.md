# Installation packages and source builds

## Install Ncode from npm

Run `npm install --global @niwa-labs/ncode`, then open `ncode`. Run `ncode update` (or `/update` inside the TUI) to check for and install newer npm releases.

## Install Ncode from source

Open your checkout of the Niwa Labs fork and build it below. For MiniMax’s
installers, npm packages and GitHub release archives, see the
[upstream installation guide](https://github.com/MiniMax-AI/minimax-code/blob/main/docs/installation.md).
Update this build by checking out a newer fork revision and rebuilding it.
`ncode update` shows the same instruction.

For a source build, you need Git, Node.js 22.19+ (22.x), 24.2+ (24.x), 25, or 26, and pnpm 9.12.0. Regular CI uses Node.js 24 for full verification on Linux, platform checks on macOS and a focused Windows check. The weekly and manual compatibility matrix covers Node.js 22.19.0, 24.2.0, 25, and 26 on both platforms. Source-candidate archives are verified on Linux and macOS. Initial installation and build require access to public npm.

On Windows, check out this repository on a local NTFS volume before running `pnpm install`. The repository uses pnpm workspace links for vendored packages, and those links require NTFS junctions. FAT32/exFAT volumes, network shares, and other non-local Windows volumes cannot create the required junctions. The preflight command below verifies the volume and stops with a clear message before pnpm creates workspace links; run it immediately before `pnpm install`. It queries structured volume properties through Windows PowerShell and CIM, without requiring an elevated shell or parsing localized `fsutil` output. If PowerShell or CIM is unavailable or blocked, verification fails with the query error. A local NTFS volume can still contain a cloud-synced folder, which the preflight cannot identify reliably; keep the checkout outside OneDrive, Google Drive, Dropbox, and similar synced folders.

Node 24.0 and 24.1 are unsupported: their bundled libuv can return inconsistent Windows file identity metadata, causing safe configuration reads to fail. [Node 24.2.0](https://nodejs.org/en/blog/release/v24.2.0) includes libuv 1.51.0 with the [upstream fix](https://github.com/libuv/libuv/commit/82cdfb75f). Use a current patch release of a supported Node line.

```bash
corepack enable
corepack prepare pnpm@9.12.0 --activate
node scripts/check-windows-source-location.mjs
pnpm install --frozen-lockfile
pnpm build
pnpm ncode --help
pnpm ncode
```

If your Node.js installation does not include Corepack, install the exact pnpm version using your existing package manager. Native dependencies without matching prebuilt binaries require C/C++ build tools and Python: the C++ workload in Visual Studio Build Tools on Windows, Command Line Tools on macOS, or the system build toolchain on Linux.

The build extracts mcode-tools from a pinned public `@minimax-ai/code` archive and verifies both archive and CLI hashes. The cache is in `.cache/artifacts`. On integrity failure, check the network or remove that cache and retry; never bypass hash verification.

To use the CLI in another project, open that project's directory and run the built entry point by absolute path:

```bash
node /absolute/path/to/your-checkout/dist/cli.js
```

On Windows, use `node` with the appropriate local absolute path. Builds from
this checkout use the `ncode` command.

## Local daemon

Terminal, headless, and ACP sessions start or reuse a local daemon for the
selected data directory. The daemon keeps running after the client exits.
Inspect it with `ncode daemon status`, or stop it with `ncode daemon stop`.
Use the same `--profile` as the client. A normal stop refuses to interrupt
active work.

Use `NCODE_SERVER_MODE=off` (or legacy `MCODE_SERVER_MODE=off`) for an in-process session. For JSONL compatibility,
set `NCODE_HISTORY_PROVIDER=jsonl` (or legacy `MCODE_HISTORY_PROVIDER=jsonl`) in the runtime environment. Stop a running
daemon before changing its history backend.
[Architecture](architecture.md) describes the storage and routing choices.

## Accounts and data

Run `/login` in the TUI or `pnpm ncode login`, choosing the region for your account. Token Plan requires an account and available credits. See the root README for BYOK configuration and testing.

Ncode keeps all of its user data under its own root directory (`NCODE_HOME`, defaulting to `~/.ncode`), separate from upstream MiniMax Code (`~/.minimax`):

| CLI artifact | Default user data directory |
| --- | --- |
| Ncode (`@niwa-labs/ncode` / build from this repository) | `~/.ncode/profiles/default` |
| Named Ncode profile (`--profile <name>`) | `~/.ncode/profiles/<name>` |
| Upstream MiniMax Code (`@minimax-ai/code`) | `~/.minimax` |

Each profile owns its own disjoint directory under `$NCODE_HOME/profiles/` (including its `durable/` state and daemon control plane), so profiles share nothing and can be sandboxed independently. The default resolution is defined in [`ncode-paths.ts`](../packages/shared/src/ncode-paths.ts) and [`data-dir.ts`](../packages/tui/src/runtime/data-dir.ts). Login state, provider configuration such as `config.yaml`, caches, durable state, and sessions all live inside the selected profile directory.

Ncode accepts `NCODE_HOME` to relocate the `~/.ncode` root, and accepts an explicit non-empty `NCODE_DATA_DIR` (falling back to legacy `MINIMAX_DATA_DIR` and `MAVIS_DATA_DIR`) to point directly at a single data directory. All `NCODE_*` environment variables retain backward-compatible fallback support for their legacy `MINIMAX_*`, `MCODE_*`, `MCODED_*`, and `MAVIS_*` counterparts.

Ncode never migrates, symlinks, or writes into legacy `~/.minimax*` or `~/.mavis*` directories. To keep using an older data directory explicitly, pass `NCODE_DATA_DIR` (or `MINIMAX_DATA_DIR`).

To locate data safely:

1. Identify the launcher you actually use with `command -v ncode` (POSIX) or `Get-Command ncode -All` (PowerShell), and run that launcher's `--version`. For a local npm dependency, use `node_modules/.bin/ncode --version`; a global npm listing does not identify it.
2. Run `ncode profile current` (or `ncode telemetry status`) to print the resolved profile name and data directory without printing credentials.
3. Keep profile directories protected, and redact personal path components before sharing diagnostics; do not attach configuration or authentication files. Changing an override does not migrate existing data.

For tests, explicitly set `NCODE_HOME` (for a full isolated profile tree) or `NCODE_DATA_DIR` (for a single profile directory) to a temporary directory to keep normal sessions separate. Use `$env:NCODE_DATA_DIR = 'C:\path\to\test-profile'` in PowerShell or `export NCODE_DATA_DIR=/path/to/test-profile` in a POSIX shell.

### Profiles

A named profile selects an entire disjoint data directory under `~/.ncode/profiles/`, and with it a separate account. With no selector, the `default` profile uses `~/.ncode/profiles/default`; `--profile work` uses `~/.ncode/profiles/work`. This lets a personal token plan and a work token plan both stay signed in and sandboxed without sharing anything.

Two selectors choose a profile, in priority order:

1. `--profile <name>`, accepted on the root command and on every subcommand. Both `--profile work` and `--profile=work` are accepted, so `ncode --profile work exec` and `ncode login --profile work` select the same profile.
2. `NCODE_PROFILE=<name>` (falling back to legacy `MINIMAX_PROFILE=<name>`), which selects a profile for a whole process tree. The flag wins when both are set.

Like `NCODE_DATA_DIR`, `NCODE_PROFILE` (and legacy `MINIMAX_DATA_DIR` / `MINIMAX_PROFILE`) is stripped from child-process environments at the daemon and agent boundary: each runtime is told its own identity instead of inheriting one. `NCODE_HOME` is preserved so isolated test roots continue to work across subprocesses. An `ncode` started from a shell inside a profile session therefore starts on the `default` profile rather than silently joining the parent's credentials. Pass `--profile` for such a nested invocation instead of exporting the variable.

A profile owns its whole directory, so two profiles share nothing: OAuth tokens, sessions, durable state, `config.yaml` (models and providers), MCP configuration, plugins, skills, and cron or background tasks. Selecting a different profile does not migrate, copy, or merge data; the earlier directory stays exactly where it was. Signing in restarts Ncode and keeps the same profile.

One exception applies to a source build run directly with `pnpm` or from the npm package rather than an installed CLI: the first run against a new profile seeds its `config.yaml` from the default profile's file, including any BYOK API key stored there. Edit or delete the new profile's `config.yaml` if it should not carry those settings, and check it before using that profile for a different organisation's work.

Names are validated, never sanitised, because the name becomes a directory segment under `$NCODE_HOME/profiles` and an unchecked value could resolve outside it. A name is 1-64 characters, must start and end with a letter or number, and may otherwise contain only letters, numbers, dots, underscores, and hyphens. `.`, `..`, names containing `/` or whitespace, and names longer than 64 characters are refused with an error and exit code 1. See [`auth-profile.ts`](../packages/config/src/auth-profile.ts) for the allowlist.

`default` is reserved. `--profile default` is the same as omitting the flag, so it selects `~/.ncode/profiles/default`.

Selection is resolved once per process, in this order: `--profile`, then `NCODE_PROFILE` (or legacy `MINIMAX_PROFILE`), then git-branch auto-detection in the `mavis` and `agent-archon` source trees. The flag wins over the environment, and when `--profile` is given more than once the last one wins. Anything after `--` is prompt text and is not read as a profile.

Data directories on macOS and Windows are case-insensitive, so `--profile Work` and `--profile work` select the same account. `ncode profile list` shows such a case variant only once.

Manage profiles with `ncode profile`:

| Command | Effect |
| --- | --- |
| `ncode profile list` | Tab-separated rows of name, sign-in status, and data directory. `*` marks the active profile, `(default)` labels the default one, and status is one of `signed in`, `signed out`, `authorization pending`, or `not created`. |
| `ncode profile list --json` | The same profiles as an array of `name`, `dataDir`, `exists`, `authenticated`, and `pendingAuthorization`. |
| `ncode profile current` | Prints `Current profile: <name>` and `Data directory: <path>`. |
| `ncode profile remove <name> --yes` | Deletes that profile's directory under `~/.ncode/profiles/<name>`. |

`ncode profile remove` refuses the `default` profile and tells you to delete its directory manually if that is what you want, refuses an invalid name, and refuses to run without `--yes`. It also fails when the named profile has no data directory. A profile directory that is a symlink is unlinked rather than followed, so a link is never walked into. These checks live in [`profile-command.ts`](../packages/tui/src/cli/profile-command.ts).

None of these commands print credentials: listing reports names, statuses, and paths only. To remove profile data without the command, run `ncode profile current` first to confirm the exact path, then delete only that directory. Do not delete a profile directory to move it elsewhere; profile data is not migrated between directories.

### MiniMax services with a custom model

While a MiniMax sign-in is active, a turn on a MiniMax model (Token Plan or MiniMax API key) also uses MiniMax services besides the model itself. A turn on any other model, including one behind OAuth such as Codex, leaves them out unless you opt in, so nothing from the session goes to MiniMax servers:

- The tools `web_search`, `images_understand`, `website_deploy`, other Matrix tools, plugin connectors, and mcode-tools with its Skills are absent from the turn. Local `web_fetch`, your own MCP servers, and local tools stay.
- Auto permission mode does not send the command and conversation to the MiniMax permission check. It asks you instead; an unattended run gets the usual outcome for a command nobody can confirm.
- Reviews of coordinator records and memory are skipped.

To opt in, use any of these:

- `/tools` in the TUI, first row: saves the choice to `config.yaml`; it applies from the next message. `/tools minimax on` and `/tools minimax off` do the same without the menu.
- `--minimax-services` for one launch of `ncode`, `ncode exec` or `ncode acp`. `--no-minimax-services` keeps one launch away from MiniMax services when they are on. The flag is not saved, and sub-agents of that launch follow it.
- The environment or the config file:

```bash
NCODE_MINIMAX_SERVICES=1 ncode
```

```yaml
# config.yaml
minimaxServices:
  enabled: true
```

The variable accepts `1`, `true`, `yes`, `on` and `0`, `false`, `no`, `off`, and overrides `config.yaml`; another value is ignored. A launch flag overrides both, and a later change in `/tools` replaces the flag and the variable for that Session. A running local daemon keeps the environment it started with, so prefer the flag, `/tools` or the config key when you use the daemon.

The model of each turn decides, so switching models in a session or giving a sub-agent another model takes effect on that turn. Switching a session to a MiniMax model sends its earlier messages to that model. A Matrix endpoint of your own, set with `MATRIX_BASE_URL` and `MATRIX_TOKEN`, counts as a choice for the Matrix tools only.

Signing in, `/usage`, feedback, plugin and account status, update checks, and opt-in [telemetry](telemetry.md) work the same with every model. So does a MiniMax model that you name yourself for another job, such as compaction or the advisor.

### Built-in tool groups

`/tools` also switches groups of built-in tools on and off. A group that is off is absent from the next turn on every model, MiniMax models included:

| Group | Name in `/tools` | Key in `toolGroups` |
| --- | --- | --- |
| Web search | `web-search` | `webSearch` |
| Images, audio and video | `media` | `media` |
| Site publishing, plugin connectors and mcode-tools | `cloud-tools` | `cloudTools` |
| Reading web pages (`web_fetch`) | `web-fetch` | `webFetch` |
| Sub-agents | `subagents` | `subagents` |

`/tools` opens the menu, `/tools status` lists the groups, and `/tools web-search off` switches one. All groups are on by default, and the choice is saved per profile:

```yaml
# config.yaml
toolGroups:
  webSearch: false
```

A group never grants access to MiniMax services: with a custom model, web search, media and cloud tools also need the first row on.

## macOS terminal shortcuts: Ghostty Option+M

In the composer, `Alt+M` (`Option+M` on macOS) cycles permission modes through Ask, Auto, and Full access. Its binding ID is `composer.cycle-permission`. `Shift+Tab` toggles **Plan mode**, a separate setting. You can also use `/permission` to choose a permission mode and `/permission status` to inspect it without an Option shortcut.

If `Option+M` inserts `µ` instead, the terminal is sending text rather than the expected Alt shortcut. MCode preserves literal `µ` as text; it cannot safely infer a permission change from that character. The terminal must forward the modifier, or you can choose another binding.

## Delete guard: recoverable versus permanent deletes

Permission mode answers **when you get asked**. The delete guard is a separate setting that answers **whether a delete is recoverable at all**, so it is deliberately not part of `/permission` and is not implied by Full access.

While the guard is **on** (the default), a destructive command such as `rm` is routed to a recoverable delete: it lands in the platform trash instead of being unlinked, and no permission card is raised for the routine case. The guard also covers deletes that never appear as a literal `rm`, such as `xargs rm`, `find -exec rm`, or a `rm` inside a script the agent just wrote.

Turn it off only when you accept that deletes are immediate and cannot be undone:

- `/delete-guard` opens a picker with **Recoverable** and **Permanent**.
- `/delete-guard status` reports the current setting without changing it.
- `/delete-guard on` keeps deletes recoverable; `/delete-guard off` lets them run permanently.

The setting is stored as `permission.dangerousCommandGateEnabled` in `config.yaml`. It governs **the main window only**: a sub-agent Session keeps the guard on regardless of this value, because it runs unattended and must not inherit a preference the user made while watching their own session. A tool call whose Session cannot be identified — for example the public `POST /permission/check` route, which receives only a Session id — is also treated as a sub-agent, so an unknown origin never relaxes the guard.

Background bash keeps the guard unconditionally for the same reason: that executor is created once per process and cannot tell a main-window run from a sub-agent one at spawn time. A `run_in_background` delete therefore stays recoverable even with the guard off.

The setting is fail-closed: an absent or malformed value keeps the guard **on**, and a host that does not manage the setting reports it as such rather than claiming a protection it is not enforcing.

The switch takes effect on the next command. You do not need to restart MCode.

### Sandbox: what the agent may write and delete

Permission mode and the sandbox are **independent layers**. Permission mode decides when you are asked; the sandbox decides what is reachable even when nothing is asked. Full access (`bypassPermissions`) therefore does **not** lift a sandbox restriction, which is the usual reason a delete is blocked in an unattended session.

The level is stored as `sandbox.filesystem.policy.mode` in `config.yaml`:

| Level | Writes | Deletes (`unlink`) |
| --- | --- | --- |
| `read_only` | Session temp only | Nothing beyond session temp |
| `workspace_write` | Workspace surface, plus the trash destination | Workspace surface only |
| `delete_guard` | Anywhere on the host | Workspace surface only |
| `full_access` | Anywhere on the host | Anywhere on the host |

`delete_guard` is the default when the sandbox is on: writes are unrestricted, but unlinking anything outside the workspace surface is refused. Choose `full_access` when that restriction is what you want removed, and `read_only` when the agent must not change anything at all.

- `/sandbox` opens a picker with all four levels.
- `/sandbox status` reports the current level without changing it.
- `/sandbox <mode>` switches to `read_only`, `workspace_write`, `delete_guard` or `full_access`. An unrecognised value prints usage and writes nothing.

Switching re-initializes the sandbox backend and persists the new level; no restart is needed, and running sessions pick it up on their next command. A host that runs no sandbox reports it as such rather than naming a level it is not enforcing.

### Configure Ghostty's Option key

Ghostty's [`macos-option-as-alt`](https://ghostty.org/docs/config/reference#macos-option-as-alt) default is **keyboard-layout dependent** when unset, not always `false`. The current reference lists U.S. Standard and U.S. International as defaulting to `true`; other layouts default to `false`. Check the active macOS input source and the configuration loaded by your installed Ghostty version.

Set this in your Ghostty configuration to send both Option keys as Alt:

```ini
macos-option-as-alt = true
```

Use `left` or `right` instead of `true` to reserve only that Option key for shortcuts and retain Unicode composition on the other side. Use the configured side when testing `Option+M`.

Follow Ghostty's [configuration locations and precedence](https://ghostty.org/docs/config#file-location): macOS-specific files load after XDG files, and later settings can override earlier ones. Inspect the loaded setting from the same Ghostty installation, without `--default`:

```bash
ghostty +show-config | awk '/^macos-option-as-alt[[:space:]]*=/'
```

If `ghostty` is not on `PATH`, use the executable inside your installed app bundle, typically `/Applications/Ghostty.app/Contents/MacOS/ghostty`. An empty or omitted value is not proof of `false`; unset behavior depends on the layout. After editing, reload Ghostty's configuration from its menu (default `Cmd+Shift+,`) and open a new terminal. This is separate from MCode's `/reload` command.

### Keep Option for text and customize MCode instead

While idle, open `/hotkeys`, select `composer.cycle-permission`, press `Enter`, press `Ctrl+X`, then press `Enter` to save. `Ctrl+X` is unused by the current default MCode bindings; check any custom terminal or multiplexer bindings too. Do not choose `Ctrl+M`: terminals commonly encode it identically to `Enter`.

Alternatively, merge this entry into `<data-dir>/tui/keybindings.json`, preserving any existing entries:

```json
{
  "composer.cycle-permission": "ctrl+x"
}
```

For the default profile this is `~/.ncode/profiles/default/tui/keybindings.json`; [profiles and data-directory overrides](#accounts-and-data) change the path. Create the `tui` directory if needed. After editing the file, run `/reload` while idle with no pending interaction or queued message, or restart Ncode. This replaces `Alt+M`; use `["alt+m", "ctrl+x"]` as the value to retain both bindings. `/hotkeys` shows the effective binding.

### Verify the result

With an idle composer and no open picker or permission prompt, note `/permission status`, press the configured shortcut, and check the status again. The mode should advance without inserting text. Restore your intended permission mode through `/permission` afterward. Confirm that `Shift+Tab` still toggles Plan mode and that pasting `µ` still inserts text.

If it still fails, record `ncode --version`, Ghostty's version, active keyboard layout, which Option key you pressed, the setting above, the effective `/hotkeys` entry, and whether tmux or SSH is involved. Compare with a direct Ghostty session. MCode supports both legacy ESC-prefixed Alt input and extended keyboard reports; a shell's raw-key display alone does not establish what Ghostty sends after the TUI negotiates its keyboard protocol.

## Update or remove

Save your changes, fetch a reviewed revision with Git, then repeat the frozen install and build. A source installation does not automatically become an official npm installation.

To uninstall a source build, save any work and remove the source directory you created. Separately stored user data remains in place. To remove the Ncode npm package, run `npm uninstall --global @niwa-labs/ncode`. Your conversation history stays on disk.

### Remove an official MiniMax Code installation

Close running MCode sessions, including editor integrations, before uninstalling. First locate the command with `command -v mcode` (macOS / Linux / WSL) or `Get-Command mcode -All` (PowerShell), then follow the matching installation method below. The current official install scripts do **not** provide an uninstall flag.

#### Installed with the script

The commands below remove the default installation directory, including both launchers, downloaded releases, and any installer-managed Node.js runtime. If you used `MCODE_INSTALL_DIR`, substitute the actual installation directory. Inspect it first: earlier source builds used `~/.minimax-code` for user data, and a custom data directory can overlap the installation. Back up any configuration or sessions you want to keep before deleting it.

##### macOS / Linux / WSL

```bash
rm -rf -- "$HOME/.minimax-code"
```

Remove the `# MiniMax Code CLI` comment and its following PATH line from the shell file the installer updated: `~/.zshrc` for zsh; the first existing file among `~/.bashrc`, `~/.bash_profile`, and `~/.profile` for bash (or a newly created `~/.bashrc`); `~/.config/fish/config.fish` for fish; or `~/.profile` for other shells. The line is `export PATH="/absolute/install/path/bin:$PATH"`, or `fish_add_path -g "/absolute/install/path/bin"` for fish. Remove only the MCode entry, preserving other PATH settings. The installer skips this edit when `MCODE_NO_MODIFY_PATH` is set or the path is already present.

##### Windows (PowerShell)

```powershell
Remove-Item -LiteralPath "$env:USERPROFILE\.minimax-code" -Recurse -Force
```

Open **Edit environment variables for your account**, edit the user **Path**, and remove only the installation directory entry (by default `%USERPROFILE%\.minimax-code`, which may appear as an expanded absolute path). The Windows installer updates the user Path, not the PowerShell profile; `MCODE_NO_MODIFY_PATH` skips that persistent update.

#### Installed with npm or from source

For a global npm installation, use the same npm installation/prefix you used to install MCode:

```bash
npm uninstall -g @minimax-ai/code
```

For a source build, save any work and remove only the checkout you created.

After uninstalling, reopen your terminal (fully restart the editor for integrated terminals) and run `command -v mcode` or `Get-Command mcode -All` again. No result means the command is no longer on PATH. If another copy appears, identify its installation method before removing it.

### Delete user data (optional)

Removing the program leaves separately stored user data in place. To also delete local login state, provider configuration, caches, and sessions, first confirm the selected directory using [Accounts and data](#accounts-and-data) and back up anything you need. For the default Ncode data directory (`~/.ncode/profiles/default`) only:

```bash
# macOS / Linux / WSL — permanently deletes the default Ncode profile data
rm -rf -- "$HOME/.ncode/profiles/default"
```

```powershell
# Windows — permanently deletes the default Ncode profile data
Remove-Item -LiteralPath "$env:USERPROFILE\.ncode\profiles\default" -Recurse -Force
```

A named profile uses `~/.ncode/profiles/<profile>`, and all Ncode data lives under `~/.ncode` (or `$NCODE_HOME`); `NCODE_DATA_DIR` (or legacy `MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR`) can select a different location. Remove only the specific directories you intend to discard, without wildcard deletion. Remove any Ncode-specific environment variable assignments you added to shell profiles or user environment settings if you no longer need them.
