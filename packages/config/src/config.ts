import { MINIMAX_FIRST_RUN_DEFAULT_MODEL_ID, MINIMAX_MODELS } from "./minimax-model-catalog.js";
import {
  resolveRunawayGuardConfig,
  type RunawayGuardSettings,
} from "./runaway-guard-config.js";
import fs from "node:fs";
import { restrictConfigFileSync, writePrivateConfigFileSync } from "./private-config-file.js";
import {
  acknowledgeConfigStateIssues,
  captureConfigExistenceBeforeEnsure,
  collectStateResetIssueFlags,
  readConfigFileHashInfo,
  reconcileConfigState,
  sha256Text,
  type ConfigEnsureMetadata,
} from "./config-state.js";
import { configFileSignature } from "./config-file-signature.js";
import {
  readConfigFileForResolve,
  reportConfigIssues,
  snapshotConfigFile,
  trackConfigFileLifecycle,
  withWholeFileFallback,
} from "./config-file-state.js";
import { acknowledgeConfigReset } from "./config-issue-notice.js";
import {
  parseAdvisorConfigFields,
  type AdvisorConfigFields,
} from "./advisor-config.js";
import { parseExplicitPtc, type PtcConfigFields } from "./ptc-default-config.js";
import { parseStorageRetentionConfig } from "./storage-retention-config.js";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { parseTuiConfig, type TuiConfig } from "./tui-config.js";
import {
  parseExplicitEnabled,
  type NextStepBoxConfig,
  type PromptSuggestionRemotePolicy,
} from "./prompt-suggestion-config.js";
import {
  CUSTOM_PROVIDER_ID_PREFIX,
  MANAGED_MINIMAX_PROVIDER_ID,
  MINIMAX_API_PROVIDER_ID,
  listRouteModelIds,
  type ModelAvailabilityConfigView,
} from "./model-availability.js";
import { isLegacyManagedMinimaxProvider } from "./provider-auth-mode.js";

// ── Next Prompt Suggestion ───────────────────────────────────────

/**
 * The user's own opt-in for the post-turn next-message suggestion. Absent
 * means "never chose": `resolvePromptSuggestionEnabled` turns that into the
 * effective default, which a rollout policy may override. The policy itself is
 * remote-only; see `PromptSuggestionRemotePolicy`.
 */
export interface PromptSuggestionConfig {
  enabled?: boolean;
}
import {
  applyManagedMinimaxContextLimits,
  applyRequiredProviderOverrides,
  migrateLegacyByokProvidersOnDisk,
  restrictLegacyByokBackups,
  normalizeLegacyThinkingEfforts,
  parseCustomProvidersConfig,
  parseMinimaxApiConfig,
  parseModelContextLimits,
  type RequiredProviderOverrideDeps,
} from "./byok-config.js";
import {
  type CuBackend,
  DEFAULT_CU_BACKEND,
  parseCuBackend,
} from "./cu-backend.js";
import { parseReviewConfig } from "./review-config.js";
import { parseOpenCodeAdapterConfig } from "./opencode-config.js";
import type { AsrConfig } from "./asr.js";
import { ASR_DEFAULTS, parseAsrConfig } from "./asr.js";
import {
  parsePermissionConfig,
  type PermissionConfig,
} from "./permission-config.js";

import type { SkillEvolveConfig } from "./skill-evolve-config.js";
import {
  createFailClosedResolver,
  createSectionResolver,
  maskConfigErrorMessage,
  readConfigDocumentLenient,
  type ConfigIssue,
  type SectionResolver,
} from "./config-issues.js";
import {
  failClosedPluginsConfig,
  parsePluginsConfig,
  type PluginsConfig,
} from "./plugins-config.js";
import {
  REQUEST_MEDIA_DEFAULTS,
  parseRequestMediaConfig,
  type RequestMediaSettings,
} from "./request-media-config.js";
import {
  DEFAULT_SKILLS_CONFIG,
  parseSkillsConfig,
  type SkillsConfig,
} from "./skills-config.js";
import {
  DEFAULT_AGENT_RUNTIME_FRAMEWORK,
  parseAgentRuntimeConfig,
  type AgentRuntimeConfig,
} from "./agent-runtime-config.js";
import { resolveDataDir } from "./data-dir.js";
import { normalizeProfileSelector, readProfileEnv } from "./auth-profile.js";
import type { ProviderAuthMode } from "./provider-auth-mode.js";
import { parseAgentsConfig, type AgentsConfig } from "./agent-capabilities.js";
import {
  ASK_USER_CONFIG_DEFAULTS,
  parseAskUserConfig,
  type AskUserConfig,
} from "./ask-user-config.js";
import {
  GOAL_CONFIG_DEFAULTS,
  parseGoalConfig,
  type GoalConfig,
} from "./goal-config.js";
import {
  TOOL_RESULT_COMPACTION_DEFAULTS,
  parseToolResultCompactionConfig,
  type ToolResultCompactionSettings,
} from "./tool-result-compaction-config.js";
import {
  BROWSER_CONFIG_DEFAULTS,
  parseBrowserConfig,
  type BrowserConfig,
} from "./browser-config.js";
import {
  parseSandboxConfig,
  SANDBOX_CONFIG_DEFAULTS,
  type SandboxConfig,
} from "./sandbox-config.js";

export type { TuiConfig, TuiCustomStatusLineConfig } from "./tui-config.js";
export type { ConfigIssue, ConfigIssueKind } from "./config-issues.js";
export type { PluginsConfig } from "./plugins-config.js";
export type StartupRecoveryFaultConfig = Record<string, unknown>;

/** Set to `true` by esbuild during `pnpm build:npm`; undefined in dev (tsx). */
declare const __IS_NPM_BUILD__: boolean | undefined;

function isLegacyRuntimeEnvAllowed(): boolean {
  return process.env.__MAVIS_ALLOW_LEGACY_RUNTIME_ENV === "1";
}

// ---------------------------------------------------------------------------
// Runtime environment types & helpers (MAVIS_* plus Electron cold-start fallbacks)
// ---------------------------------------------------------------------------

export type MavisRegion = "cn" | "en";
export type MavisBuildEnv = "test" | "prod" | "dev" | "staging";

// Electron loads the config package before local-runtime's managed-env
// bootstrap has copied the build-time NEXT_PUBLIC_* values into MAVIS_*.
// Keep this mapping local to config so the first (sticky) beta-flag read sees
// the packaged build environment. Electron's dev build uses the test runtime.
const ELECTRON_BUILD_ENV_TO_RUNTIME: Readonly<Record<string, MavisBuildEnv>> = {
  dev: "test",
  test: "test",
  staging: "staging",
  prod: "prod",
};

function isValidRuntimeRegion(value: string | undefined): value is MavisRegion {
  return value === "cn" || value === "en";
}

function isValidRuntimeBuildEnv(
  value: string | undefined,
): value is MavisBuildEnv {
  return (
    value === "test" ||
    value === "prod" ||
    value === "dev" ||
    value === "staging"
  );
}

export function getRuntimeRegion(): MavisRegion {
  const val = process.env.MAVIS_REGION;
  if (isValidRuntimeRegion(val)) return val;

  if (isElectronProcess()) {
    const locale = process.env.NEXT_PUBLIC_LOCALE;
    if (locale === "zh") return "cn";
    if (locale === "en") return "en";
  }

  // Bare-shell fallback `en` is unreachable for the CLI/daemon: their startup
  // chain (configureTuiRuntimeEnvironment / mcoded startup-env.ts) always writes
  // a valid MAVIS_REGION first, with the managed-account default `cn`. Only
  // Electron processes (locale mapping above) land here in practice.
  return "en";
}

export function getRuntimeBuildEnv(): MavisBuildEnv {
  const val = process.env.MAVIS_BUILD_ENV;
  if (isValidRuntimeBuildEnv(val)) return val;

  if (isElectronProcess()) {
    const nextBuildEnv = process.env.NEXT_PUBLIC_BUILD_ENV;
    const mapped =
      nextBuildEnv &&
      Object.prototype.hasOwnProperty.call(
        ELECTRON_BUILD_ENV_TO_RUNTIME,
        nextBuildEnv,
      )
        ? ELECTRON_BUILD_ENV_TO_RUNTIME[nextBuildEnv]
        : undefined;
    if (mapped) return mapped;
  }

  return "dev";
}

/**
 * Whether this process is running inside the managed runtime (Electron app or
 * packaged desktop runtime).
 *
 * Detection priority:
 *   1. Explicit __MAVIS_RUNTIME_MANAGED env var ('1'/'0') — for overrides
 *      - '1': force-enable (e.g. `__MAVIS_RUNTIME_MANAGED=1 pnpm dev` to test C-end locally)
 *      - '0': force-disable (used by internal/no-safety Electron builds to opt out)
 *   2. Auto-detect Electron (main process or ELECTRON_RUN_AS_NODE=1 helpers)
 *   3. Auto-detect production build (MAVIS_BUILD_ENV=prod)
 *   4. Default: false (pnpm dev / npm package)
 *
 * C-end features (safety hooks, remote models, managed token injection,
 * remote skill hub) should ONLY activate when this returns true.
 */
export function isManagedRuntime(): boolean {
  if (hasCliFlag("managed")) return true;
  const explicit = process.env.__MAVIS_RUNTIME_MANAGED;
  if (explicit === "1") return true;
  if (explicit === "0") return false;

  if (isElectronProcess()) return true;

  // Production builds always enable managed runtime
  if (getRuntimeBuildEnv() === "prod" || getRuntimeBuildEnv() === "staging")
    return true;

  return false;
}

function isElectronProcess(): boolean {
  const versions = process.versions as NodeJS.ProcessVersions & {
    electron?: string;
  };
  // ELECTRON_RUN_AS_NODE is kept for older helper subprocesses. The unified
  // local runtime runs inside Electron main and intentionally clears it.
  return (
    process.env.ELECTRON_RUN_AS_NODE === "1" ||
    typeof versions.electron === "string"
  );
}

export type PresetKey = `${MavisRegion}-${MavisBuildEnv}`;

export function getRuntimePresetKey(): PresetKey {
  return `${getRuntimeRegion()}-${getRuntimeBuildEnv()}` as PresetKey;
}

export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "bypassPermissions"
  | "auto"
  | "off";

/** Upstream-defined reasoning effort stored verbatim for model configuration. */
export type EffortLevel = string;

export interface ThinkingConfig {
  /** User-defined choices exposed by the message input model selector. */
  effortOptions?: EffortLevel[];
  /** Explicit provider default. Managed models receive this from Apollo. */
  defaultEffort?: EffortLevel;
}

export type ModelThinkingMode =
  | "switchable"
  | "forced_on"
  | "forced_off"
  | "hidden";

export interface ModelThinkingConfig {
  /** Frontend thinking toggle display mode from remote model capability config. */
  mode?: ModelThinkingMode;
  /** Initial switch state for switchable models. Expected values: "true" or "false". */
  default_value?: string;
}

export interface SSEErrorPushConfig {
  /** Whether to publish history API errors to global SSE (`system.error`). */
  history: boolean;
  /** Whether to publish stream pipeline errors to global SSE (`system.error`). */
  stream: boolean;
}
export {
  isProposalEligibleAgent,
  type SkillEvolveConfig,
  type SkillEvolveInSessionConfig,
  type SkillEvolveLifecycleConfig,
  type SkillEvolveProposalConfig,
} from "./skill-evolve-config.js";

export interface NotificationsConfig {
  /** Alert root session when a branch session finishes without reporting. Default: false. */
  branchFinish?: boolean;
}

export interface PromptConfig {
  /** Automatic prompt delivery switch; enabled by default in official prod and inside builds, disabled in internal and non-prod builds. */
  autoUpdate: boolean;
}

// ── Session Rotation ─────────────────────────────────────────────

export interface SessionRotateConfig {
  /**
   * Master switch for session rotation (Main and Branch).
   * When false, `POST /api/agent/:name/session/rotate` returns 403 FEATURE_DISABLED.
   * Default: true. Set to false to disable rotation entirely.
   */
  enabled: boolean;

  /**
   * Lookback window used by rotate bootstrap to list recently active sessions.
   * Sessions with updatedAt within this many hours are shown to the new session
   * so it can explain why follow-up messages may arrive after rotation.
   *
   * Default: 12. Valid range: positive finite number.
   */
  activeSessionLookbackHours: number;
}

/**
 * `AgentStopDetector` runtime tunables — wired into the daemon at boot
 * via the runtime container so operators can tune the debounce window
 * and active-span backstop without rebuilding the binary.
 *
 * ```yaml
 * agentStop:
 *   debounceMs: 500           # 0 disables debouncing entirely
 *   maxActiveSpanMs: 1800000  # 30 min; 0 disables the backstop
 * ```
 */
export interface AgentStopDetectorConfig {
  /**
   * Window in ms for coalescing terminal `session.*` events before the
   * detector evaluates AgentStop gates. Default 500ms. Setting `0`
   * effectively disables debouncing — every terminal event triggers a
   * synchronous re-evaluation, which is generally only useful in tests.
   */
  debounceMs: number;
  /**
   * Maximum continuous producer-active span (in ms) before the detector
   * forces an `AgentStop` even when the inbox is non-empty. Default 30
   * minutes. Set to `0` to disable the backstop entirely (the detector
   * still fires on natural idle).
   */
  maxActiveSpanMs: number;
}

export type * from "./asr.js";
// ── Beta Features ────────────────────────────────────────────────

/**
 * Centralized switches for beta/experimental features.
 * Each feature is declared in `BETA_FEATURE_DEFS` with one default visibility
 * and one explicit-configuration ceiling.
 *
 * ```yaml
 * beta:
 *   autoMemory: false
 *   skillEvolve: false
 *   browserBridge: false
 *   filePanelBrowser: false
 *   filePanelBrowserMultiTab: false
 *   browserUseTooling: false
 *   browserUseAutoOpenPanel: false
 *   browserAgentCursor: false
 *   desktopPlanMode: true
 *   desktopPlanModeAgentEntry: false
 *   taskHistoryProjectGrouping: false
 *   threadGoal: false
 *   mcodeTools: false
 *   codexOAuth: false
 * ```
 */
export interface BetaConfig {
  /** Auto-memory extraction + daily digest + session promoter. */
  autoMemory: boolean;
  /**
   * Skill self-evolution — signal collection, scanning, editor spawning,
   * and the nightly evolve cron.
   *
   * `defaultVisibility: 'test', configurableVisibility: 'online'` — dev/test
   * ships ON by default so contributors get the feedback loop without extra
   * setup; production ships OFF by default and requires `beta.skillEvolve:
   * true` opt-in (model gating + nightly cron + filesystem writes are
   * non-trivial side effects that prod users should explicitly accept).
   *
   * Note: `skillEvolveBuiltinMr` is the finer-grained gate for the built-in
   * MR path specifically; it is configurable only through the test channel
   * and is relevant only when this parent gate is on.
   */
  skillEvolve: boolean;
  /**
   * Built-in skill evolution via MR — when set, the nightly evolver may
   * dispatch a worker that opens a GitLab MR against the daemon source repo
   * for each built-in skill needing changes. Gated separately from
   * `skillEvolve` so users with a source repo (dev installs) can still opt
   * out of MR-driven built-in evolution while keeping user/agent/project
   * skill evolution enabled. Its visibility ceiling is `test` because prod
   * npm installs have no source repo to push to.
   */
  skillEvolveBuiltinMr: boolean;
  /**
   * v3 skill creation proposal pipeline — session-end fallback re-prompt
   * asks eligible agents to reflect on whether the just-finished session
   * revealed a reusable pattern worth crystallizing into a new skill.
   * Wires up the ProposalStore CRUD and the fallback prompt's "proposal"
   * section. `defaultVisibility: 'test', configurableVisibility: 'online'`:
   * dev/test ships ON by default so contributors collect proposals
   * automatically; prod ships OFF and requires `beta.skillProposal: true`
   * opt-in (extra session-end LLM tokens + ProposalStore writes are
   * explicit-consent surface).
   */
  skillProposal: boolean;
  /**
   * Browser bridge HTTP API and UI panel — drives a real Chrome session via
   * the Mavis Browser Bridge extension (logged-in sites, persistent cookies,
   * extensions). `defaultVisibility: 'test', configurableVisibility:
   * 'online'` — ships ON in dev/test for daily use and OFF in prod by
   * default; prod users opt in via `beta.browserBridge: true` once they've
   * installed the Chrome extension and confirmed the broker socket.
   */
  browserBridge: boolean;
  /**
   * FilePanel embedded browser — an Electron-only WebContentsView target
   * shown inside the right-side panel. Both visibility fields are `online`,
   * so it ships ON by default in every environment while retaining
   * `beta.filePanelBrowser: false` as an emergency kill switch.
   */
  filePanelBrowser: boolean;
  /**
   * Multiple logical tabs inside the FilePanel embedded browser.
   *
   * Both visibility fields are `online`, so it ships ON by default in every
   * environment while retaining `beta.filePanelBrowserMultiTab: false` as an
   * emergency rollback to the established single-tab behavior.
   */
  filePanelBrowserMultiTab: boolean;
  /** Explicit Browser tool/Skill opt-in for CLI/TUI; Desktop activation is Plugin-managed. */
  browserUseTooling: boolean;
  /**
   * Whether model-driven Browser actions reveal the right-side Browser panel.
   * This is a presentation preference only: disabling it does not revoke
   * Browser Use permission or prevent the Agent from operating an existing
   * Browser tab in the background.
   *
   * The preference defaults ON in every environment to preserve the existing
   * visible-action behavior, while an explicit `false` keeps Browser actions
   * in the background until the user opens the panel manually.
   */
  browserUseAutoOpenPanel: boolean;
  /**
   * Visible pointer animation for model-driven Browser click, double-click,
   * and hover actions. Kept separate from both the CLI/TUI
   * `browserUseTooling` opt-in and Desktop Plugin activation so Browser Use
   * can remain available while the presentation layer is rolled out safely.
   *
   * Both visibility fields are `online`, so dev/test, Preview, Inside, and
   * external production builds show the pointer by default. An explicit
   * `beta.browserAgentCursor: false` remains available as a kill switch.
   */
  browserAgentCursor: boolean;
  /**
   * Desktop Plan Mode. Available online by default, with explicit `false` as
   * an emergency kill switch for new entry. Runtime owners must keep exit and
   * persisted-state recovery available while this switch is off.
   */
  desktopPlanMode: boolean;
  /**
   * Model-facing Desktop Plan Mode entry guidance and `EnterPlanMode` tool.
   * Kept separate from `desktopPlanMode` so users retain manual `/plan` and
   * composer entry while Agent-initiated entry stays opt-in.
   *
   * `defaultVisibility: 'none', configurableVisibility: 'online'` — every
   * channel starts with Agent entry disabled; explicit `true` is available as
   * a controlled rollback while the parent Plan Mode switch remains enabled.
   */
  desktopPlanModeAgentEntry: boolean;
  /**
   * /btw side-question peek command (the UI's "Aside" slash palette row). Both visibility fields
   * are `test`, so dev/test ships ON by default while prod is force-off regardless of config.yaml
   * (even `beta.peek: true` cannot open it).
   * Fail-closed contract: local-runtime `/mavis/api/config` returns the resolved `beta.peek`, UI
   * hydrates `runtimeFlagStore.peekEnabled` strictly from `beta?.peek === true`, and the composer
   * only exposes `/btw` when that flag is true.
   */
  peek: boolean;
  /**
   * Legacy OpenCode keep-alive pool. New local sessions do not use this path,
   * but the daemon package remains in the workspace compile surface while old
   * opencode sessions are still resumable through the legacy boundary.
   */
  keepAlive: boolean;
  /**
   * Memory prompt override via filesystem — when enabled, memory-related
   * LLM prompts check `{dataDir}/internal/prompts/{name}.md` first.
   * If the file exists, its content replaces the hardcoded prompt entirely.
   * Its visibility ceiling is `test` because prompt file paths are not yet
   * stable for end-users.
   */
  promptOverride: boolean;
  /**
   * Computer Use mode — agent-driven mouse/keyboard/screen control via the archon Electron
   * renderer. Adds a CU toggle to the chat input toolbar, a CUBanner above MessageInput, a Computer
   * Use permissions section in SettingsModal/Desktop, and the dock-restore abort behaviour.
   *
   * Both visibility fields are `online`, so CU is available in every environment. CU controls the
   * user's host machine via macOS TCC-gated screen recording / accessibility / input synthesis, but
   * the toggle still defaults to OFF — user must explicitly click it and grant macOS TCC
   * permissions.
   *
   * Even when this gate is true, the toggle still defaults to OFF and the user must explicitly
   * click it (and grant the macOS TCC permission on first run) before any CU tool call can fire.
   * The gate controls whether the toggle/banner/permission section are *available* in the UI — not
   * whether CU is *active*.
   */
  cuMode: boolean;
  asr: boolean;
  /**
   * Sidebar Task History project-grouping overflow entry (`recents` ↔
   * `projects`). Replaces the prior `isWebVariant` platform gate. Hydrated
   * from `beta?.taskHistoryProjectGrouping === true` (strict); fail-closed
   * keeps trigger hidden + `viewMode` locked to `recents`. Both visibility
   * fields are `online`, keeping the desktop selector available by default in
   * every channel. See runtime-flags.ts.
   */
  taskHistoryProjectGrouping: boolean;
  /**
   * Thread Goal UI, tools, accounting, and auto-continuation. Dev/test and
   * internal prod builds default ON for dogfooding; external and inside prod
   * builds default OFF but can be explicitly enabled with
   * `beta.threadGoal: true` in config.yaml.
   */
  threadGoal: boolean;
  /**
   * Bundled mcode-tools CLI and Electron Device Flow integration. Packaged
   * dev/test/staging/prod builds default ON on macOS/Linux/Windows. An explicit
   * config.yaml false value may opt any supported build out. This switch does
   * not control native web_search; Electron, TUI and CLI use the native tool
   * without starting the built-in Matrix MCP.
   */
  mcodeTools: boolean;
  /**
   * OpenAI Codex OAuth model settings entry. Enabled by default in every build environment and
   * release package; set `beta.codexOAuth: false` to hide it. Provider configuration stays in
   * `config.yaml` and OAuth credentials stay in `<dataDir>/codex-auth.json`.
   */
  codexOAuth: boolean;
  /**
   * `run_code` — JavaScript that calls the turn's other tools (our codemode host,
   * QuickJS worker per launch). The tool AND its prompt section switch together:
   * when enabled, the turn catalog gains `run_code` and the V2 prompts render the
   * "Tool calls in this turn" section.
   *
   * `defaultVisibility: 'none', configurableVisibility: 'online'` — OFF in every
   * channel until the K1 acceptance matrix passes; explicit `beta.runCode: true`
   * opts in. `MCODE_CODEMODE=1` keeps working as a dev/probe escape hatch.
   */
  runCode: boolean;
  /**
   * Programmatic Tool Calling (`run_code`).
   */
  ptc: boolean;
  /**
   * Reusable saved `run_code` scripts (`save_run_code_script`, `run_code({ path, args })`,
   * relative `import()` inside `run_code`, and `<run-code-scripts>` catalog reminder).
   */
  ptcScripts: boolean;
  /**
   * Session-local persistent `store(key, value, desc?)` / `load(key)` inside `run_code`,
   * backed by `<sessionTempDir>/ptc-var/store.jsonl` until runtime restart.
   */
  ptcStore: boolean;
  /**
   * Live form-state capture and enhanced network-query diagnostics for Browser reads.
   */
  browserReadV2: boolean;
  /**
   * Advisor tool (`advisor`), `--advisor`, and `/advisor` model consultation.
   * Enabled by default in every channel; set `beta.advisor: false` to hide it.
   */
  advisor: boolean;
}

export type FeatureVisibility = "none" | "test" | "internal" | "online";
export type FeatureChannel = Exclude<FeatureVisibility, "none">;
export type BetaBuildVariant = "internal" | "inside";

export interface BetaFeatureDef {
  /** Furthest channel where the feature is enabled without explicit config. */
  defaultVisibility: FeatureVisibility;
  /** Exact build environments where the feature is enabled without explicit config. */
  defaultBuildEnvironments?: readonly MavisBuildEnv[];
  /** Platforms where any default rollout may enable the feature. */
  defaultPlatforms?: readonly NodeJS.Platform[];
  /**
   * Features enabled by default for build variants (internal / inside), independent of buildEnv.
   * Variant flags are injected by the packaging lane; internal builds use a staging backend but
   * must retain internal-build feature defaults.
   */
  defaultBuildVariants?: readonly BetaBuildVariant[];
  /** Furthest channel where explicit `true` may enable the feature. */
  configurableVisibility: FeatureVisibility;
}

export const VISIBILITY_RANK: Readonly<Record<FeatureVisibility, number>> = {
  none: 0,
  test: 1,
  internal: 2,
  online: 3,
};

const BUILD_VARIANT_VISIBILITY: Readonly<
  Record<BetaBuildVariant, FeatureChannel>
> = {
  internal: "internal",
  inside: "online",
};

/**
 * Fail fast when a feature's default rollout is wider than its opt-in ceiling.
 * Silently correcting this would hide a release-policy error and could expose a
 * feature to a broader channel than intended.
 */
export function assertBetaFeatureDefinitions(
  defs: Readonly<Record<string, BetaFeatureDef>>,
): void {
  for (const [feature, def] of Object.entries(defs)) {
    if (
      VISIBILITY_RANK[def.defaultVisibility] >
      VISIBILITY_RANK[def.configurableVisibility]
    ) {
      throw new Error(
        `Invalid beta feature definition "${feature}": defaultVisibility ` +
          `(${def.defaultVisibility}) must not exceed configurableVisibility ` +
          `(${def.configurableVisibility})`,
      );
    }
    for (const variant of def.defaultBuildVariants ?? []) {
      const variantVisibility = BUILD_VARIANT_VISIBILITY[variant];
      if (
        VISIBILITY_RANK[variantVisibility] >
        VISIBILITY_RANK[def.configurableVisibility]
      ) {
        throw new Error(
          `Invalid beta feature definition "${feature}": defaultBuildVariant ` +
            `(${variant}) must not exceed configurableVisibility ` +
            `(${def.configurableVisibility})`,
        );
      }
    }
    for (const buildEnv of def.defaultBuildEnvironments ?? []) {
      const buildEnvVisibility: FeatureChannel =
        buildEnv === "prod" ? "online" : "test";
      if (
        VISIBILITY_RANK[buildEnvVisibility] >
        VISIBILITY_RANK[def.configurableVisibility]
      ) {
        throw new Error(
          `Invalid beta feature definition "${feature}": defaultBuildEnvironment ` +
            `(${buildEnv}) must not exceed configurableVisibility ` +
            `(${def.configurableVisibility})`,
        );
      }
    }
  }
}

export const BETA_FEATURE_DEFS = {
  autoMemory: { defaultVisibility: "online", configurableVisibility: "online" },
  skillEvolve: { defaultVisibility: "test", configurableVisibility: "online" },
  skillEvolveBuiltinMr: {
    defaultVisibility: "none",
    configurableVisibility: "test",
  },
  skillProposal: {
    defaultVisibility: "test",
    configurableVisibility: "online",
  },
  browserBridge: {
    defaultVisibility: "test",
    configurableVisibility: "online",
  },
  filePanelBrowser: {
    defaultVisibility: "online",
    configurableVisibility: "online",
  },
  filePanelBrowserMultiTab: {
    defaultVisibility: "online",
    configurableVisibility: "online",
  },
  browserUseTooling: {
    defaultVisibility: "online",
    configurableVisibility: "online",
  },
  browserUseAutoOpenPanel: {
    defaultVisibility: "online",
    configurableVisibility: "online",
  },
  browserAgentCursor: {
    defaultVisibility: "online",
    configurableVisibility: "online",
  },
  desktopPlanMode: {
    defaultVisibility: "online",
    configurableVisibility: "online",
  },
  desktopPlanModeAgentEntry: {
    defaultVisibility: "none",
    configurableVisibility: "online",
  },
  peek: { defaultVisibility: "test", configurableVisibility: "test" },
  keepAlive: { defaultVisibility: "test", configurableVisibility: "test" },
  promptOverride: { defaultVisibility: "test", configurableVisibility: "test" },
  cuMode: { defaultVisibility: "online", configurableVisibility: "online" },
  asr: { defaultVisibility: "online", configurableVisibility: "online" },
  taskHistoryProjectGrouping: {
    defaultVisibility: "online",
    configurableVisibility: "online",
  },
  threadGoal: { defaultVisibility: "online", configurableVisibility: "online" },
  mcodeTools: {
    defaultVisibility: "none",
    defaultBuildEnvironments: ["dev", "test", "staging", "prod"],
    defaultPlatforms: ["darwin", "linux", "win32"],
    configurableVisibility: "online",
  },
  codexOAuth: {
    defaultVisibility: "online",
    configurableVisibility: "online",
  },
  runCode: { defaultVisibility: "none", configurableVisibility: "online" },
  ptc: {
    defaultVisibility: "test",
    defaultBuildVariants: ["internal", "inside"],
    configurableVisibility: "online",
  },
  ptcScripts: {
    defaultVisibility: "test",
    defaultBuildVariants: ["internal", "inside"],
    configurableVisibility: "online",
  },
  ptcStore: {
    defaultVisibility: "test",
    defaultBuildVariants: ["internal", "inside"],
    configurableVisibility: "online",
  },
  browserReadV2: {
    defaultVisibility: "none",
    configurableVisibility: "online",
  },
  advisor: { defaultVisibility: "online", configurableVisibility: "online" },
} satisfies Record<keyof BetaConfig, BetaFeatureDef>;

assertBetaFeatureDefinitions(BETA_FEATURE_DEFS);

export interface BetaFeatureResolutionContext {
  buildEnv?: MavisBuildEnv;
  defaultBuildEnvironment?: MavisBuildEnv;
  internalBuild?: boolean;
  insideBuild?: boolean;
  platform?: NodeJS.Platform;
  mcodeToolsDevMode?: "published";
}

function getBetaFeatureChannel(
  context: BetaFeatureResolutionContext,
): FeatureChannel {
  const buildEnv = context.buildEnv ?? getRuntimeBuildEnv();
  if (buildEnv !== "prod") return "test";
  return context.internalBuild === true ? "internal" : "online";
}

// Variant defaults depend only on variant flags: internal builds use buildEnv=staging but remain on the internal release lane
// and must retain internal defaults. Inside builds still use buildEnv=prod.
function isDefaultEnabledForBuildVariant(
  def: BetaFeatureDef,
  context: BetaFeatureResolutionContext,
): boolean {
  const variants = def.defaultBuildVariants;
  if (!variants) return false;
  return (
    (context.internalBuild === true && variants.includes("internal")) ||
    (context.insideBuild === true && variants.includes("inside"))
  );
}

function isDefaultEnabledForBuildEnvironment(
  def: BetaFeatureDef,
  context: BetaFeatureResolutionContext,
): boolean {
  const buildEnv =
    context.defaultBuildEnvironment ??
    context.buildEnv ??
    getBetaDefaultBuildEnvironment();
  return def.defaultBuildEnvironments?.includes(buildEnv) === true;
}

export function getBetaDefaultBuildEnvironment(): MavisBuildEnv {
  const electronBuildEnv = isElectronProcess()
    ? process.env.NEXT_PUBLIC_BUILD_ENV
    : undefined;
  return isValidRuntimeBuildEnv(electronBuildEnv)
    ? electronBuildEnv
    : getRuntimeBuildEnv();
}

function isDefaultEnabledForPlatform(
  def: BetaFeatureDef,
  context: BetaFeatureResolutionContext,
): boolean {
  return (
    def.defaultPlatforms?.includes(context.platform ?? process.platform) !==
    false
  );
}

/**
 * Resolve every beta flag with one channel model. `defaultVisibility` controls
 * the channel rollout, exact build-environment/platform defaults narrow special
 * releases, `defaultBuildVariants` adds build-variant defaults independent of the
 * build environment, and `configurableVisibility` controls explicit opt-in.
 * Published-resource dev commands are explicit opt-ins; other environments
 * remain fail-closed. Inside builds map to online unless declared otherwise.
 */
export function resolveBetaFeature(
  feature: keyof BetaConfig,
  configured: unknown,
  context: BetaFeatureResolutionContext = {},
): boolean {
  const def: BetaFeatureDef = BETA_FEATURE_DEFS[feature];
  const channelRank = VISIBILITY_RANK[getBetaFeatureChannel(context)];
  const defaultBuildEnvironment =
    context.defaultBuildEnvironment ??
    context.buildEnv ??
    getBetaDefaultBuildEnvironment();
  if (
    feature === "mcodeTools" &&
    defaultBuildEnvironment === "dev" &&
    context.mcodeToolsDevMode === "published" &&
    isDefaultEnabledForPlatform(def, context)
  )
    return true;
  if (configured === false) return false;
  if (configured === true)
    return channelRank <= VISIBILITY_RANK[def.configurableVisibility];
  if (!isDefaultEnabledForPlatform(def, context)) return false;
  if (isDefaultEnabledForBuildEnvironment(def, context)) return true;
  if (isDefaultEnabledForBuildVariant(def, context)) return true;
  return channelRank <= VISIBILITY_RANK[def.defaultVisibility];
}

/** @deprecated Prefer `resolveBetaFeature`; retained for CLI compatibility. */
export function isBetaFeatureProdReady(feature: keyof BetaConfig): boolean {
  return BETA_FEATURE_DEFS[feature].configurableVisibility === "online";
}

export function isInternalBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.__MAVIS_BUILD_INTERNAL === "true";
}

export function isInsideBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.__MAVIS_BUILD_INSIDE === "true";
}

export type { AskUserConfig } from "./ask-user-config.js";

// ── Session Title Generation ──────────────────────────────────────

/**
 * LLM session-title generation flag. Default `true`. Set
 * `sessionTitle.enabled: false` to drop the extra title model request
 * (e.g. headless / evaluation runs that don't want it in the trajectory).
 */
export interface SessionTitleConfig {
  enabled: boolean;
}

// ── CLI Feature Flags ─────────────────────────────────────────────

export interface CliSpawnConfig {
  /**
   * Expose `mavis session spawn` CLI command.
   * `spawn` lets users / external scripts manually create child sessions for an agent
   * (with parent linkage, initial prompt, and optional agent auto-creation).
   * Mavis itself and its agents do NOT need this — team plans spawn worker sessions
   * via the in-process daemon API, not via CLI.
   * Default: false. Enable only if you want external tooling to drive spawn.
   */
  enabled: boolean;
}

export interface CliConfig {
  spawn: CliSpawnConfig;
}

// ── Legacy OpenCode Adapter (daemon compile compatibility) ───────

export interface OpenCodeKeepAliveConfig {
  enabled: boolean;
  maxProcesses: number;
  maxLifetimeMs: number;
  agents: string[];
}

export type OpenCodeStartupImportMode = "off" | "background" | "blocking";

export interface OpenCodeXdgConfig {
  dataIsolation: boolean;
  startupImport: OpenCodeStartupImportMode;
}

export interface OpenCodeAdapterConfig {
  keepAlive: OpenCodeKeepAliveConfig;
  xdg: OpenCodeXdgConfig;
  spawnConcurrency: number;
}

// ── Context Management ──────────────────────────────────────────

export interface DailyDigestConfig {
  /**
   * Generate daily digest files under `<dataDir>/agents/<name>/daily/`.
   *
   * This only gates digest generation and daily TTL archival. It does NOT
   * disable the scheduler itself: session-level fallback re-prompts and
   * memory-tracking cleanup continue to run.
   *
   * Default: false.
   */
  enabled: boolean;
}

export interface MemoryConfig {
  /**
   * Master switch for desktop memory behavior.
   *
   * When false, the desktop daemon/plugin stop injecting memory, showing
   * memory reminders, auto-generating/cleaning memory, and accepting memory
   * writes through Mavis APIs. Existing files are preserved and read/search
   * remains available for inspection.
   *
   * Default: true.
   */
  enabled: boolean;
  /**
   * Opt-in hot-path reminder that asks the main agent to evaluate durable memory.
   *
   * Default: false.
   */
  proactive: boolean;
  dailyDigest: DailyDigestConfig;
}

export interface ContextManagementConfig {
  /**
   * Models for which the per-message `<system-reminder>` injection is fully
   * disabled.
   *
   * Used by models with very tight context budgets where repeated SR
   * injection is too costly (e.g. minimax M2.7). Each turn the daemon would
   * normally append a `<system-reminder>` block to the user message; for
   * listed models the block is skipped entirely.
   *
   * Format: array of `"providerID/modelID"` strings.
   * Default: empty (SR enabled for every model).
   *
   * Note: this only affects the per-message SR (path B). The static
   * `<agent_memory>` / `<global_memory>` / `<daily_digest>` blocks injected
   * into the system prompt (path A) are unaffected.
   */
  disableSystemReminderModels: string[];

  /**
   * Maximum number of Computer Use screenshots to keep as inline image data
   * in the conversation context sent to the LLM.
   *
   * CU screenshots (from `desktop_screenshot`, `desktop_zoom`,
   * `desktop_screenshot_region` tools) are large base64-encoded images that
   * accumulate rapidly during CU sessions.  When the total count exceeds
   * this limit, older screenshots are replaced with a text placeholder
   * containing the on-disk file path, so the model can re-read them via
   * the Read tool if needed.
   *
   * Set to `0` to disable (keep all screenshots).
   * Default: 5.
   */
  cuMaxScreenshotsInContext: number;

  /**
   * Upper bound for the automatic context compaction trigger.
   *
   * A value in `(0, 1]` is a ratio of the current model's context window;
   * an integer above 1 is an absolute token count. The effective trigger is
   * the lower of this value and the built-in trigger, so it can only make
   * compaction start earlier. The runtime ignores invalid numbers (such as
   * `1.5`) with a warning. Unset keeps the built-in behavior.
   */
  compactionTriggerAt?: number;
}

export type McpServerDisclosureMode = "inline" | "deferred";

/**
 * MCP progressive-disclosure ("tool search") tunables.
 *
 * All fields optional; unset fields fall back to the disclosure defaults
 * applied by the local-runtime resolver (enabled by default with `['*']`
 * model whitelist and per-server auto-deferral above 16 tools). Set
 * `enabled: false` or `modelWhitelist: []` to opt out.
 */
export interface McpToolSearchConfig {
  enabled?: boolean;
  modelWhitelist?: string[];
  thresholdPct?: number;
  minDeferCount?: number;
  topKDefault?: number;
  topKMax?: number;
  systemHint?: boolean;
  maxSchemaTextLen?: number;
  /** Auto-defer any configured MCP server whose tool count exceeds this limit (default: 16). */
  perServerMaxInlineTools?: number;
  /** Explicit per-server disclosure overrides keyed by MCP server name (`'inline' | 'deferred'`). */
  servers?: Record<string, McpServerDisclosureMode>;
  /** Apply full token-budget deferral even in `--no-builtin-tools` (`externalToolsOnly`) sessions. */
  deferExternalToolsOnly?: boolean;
}

export interface ReviewConfig {
  mode: "inline" | "subagent";
  /** Generated during parsing to distinguish product defaults from explicit user choices; not read from the config file. */
  modeSource?: "default" | "explicit";
}

export interface TelemetryConfig {
  /** Send anonymous TUI usage events. Disabled until the user opts in. */
  enabled: boolean;
  /** Send runtime performance metrics. Separate opt-in, disabled by default. */
  metrics?: boolean;
  /** Send minimized, account-linked automatic error reports. Separate opt-in, disabled by default. */
  diagnostics?: boolean;
}

export interface Config {
  logLevel: string;
  devPort: number;
  provider: ModelsConfig;
  /**
   * BYOK: user's own MiniMax API key. Written only through the ModelProvider
   * API — excluded from the generic config update whitelist so a sanitized
   * GET /config payload can never be written back over the real key.
   */
  minimax_api?: MinimaxApiConfig;
  /** User-owned Context selections for the managed MiniMax catalog. */
  minimaxModelContextLimits?: Record<string, number>;
  /** BYOK: user-created external providers (same write boundary as minimax_api). */
  custom_provider?: CustomProvidersConfig;
  /** BYOK: active model source — 'token_plan' uses managed-login, 'minimax_api_key' uses user's own API key. */
  minimaxModelSource?: "token_plan" | "minimax_api_key";
  nexus?: NexusConfig;
  /** Default model for new agents, format: "providerID/modelID" */
  defaultModel?: string;
  /** Persisted variant for the default model, such as a reasoning effort. */
  defaultModelVariant?: string;
  defaultModelThinking?: { effort?: string };
  defaultModelContextWindow?: number;
  /** Optional lightweight model for auxiliary tasks (title gen, etc.). Falls back to defaultModel. Format: "providerID/modelID" */
  defaultLightModel?: string;
  /** Permission mode for tool call authorization. */
  permissionMode: PermissionMode;
  permission: PermissionConfig;
  /** Global SSE error event publishing controls. */
  sseErrorPush: SSEErrorPushConfig;
  /** Notification controls. */
  notifications?: NotificationsConfig;
  dataDir: string;
  agentsDir: string;
  sessionsDir: string;
  memoryDir: string;
  skillsDir: string;
  /** Hidden directory for daemon-bundled built-in skills (read-only). */
  builtinSkillsDir: string;
  logsDir: string;
  pluginsDir: string;
  plansDir: string;
  harnessesDir: string;
  subAgentsDir: string;
  /** Beta / experimental feature switches. */
  beta: BetaConfig;
  /** Builtin capability defaults inherited by every Agent. */
  agents: AgentsConfig;
  /** Memory feature controls. */
  memory: MemoryConfig;
  /** Skill self-evolution configuration. */
  skillEvolve: SkillEvolveConfig;
  /** Plugin policy. Fails closed (official plugins only) when the section is unreadable. */
  plugins: PluginsConfig;
  /** Problems found while resolving this config; the affected settings use defaults. */
  configIssues: ConfigIssue[];
  /** Session rotation configuration. */
  sessionRotate: SessionRotateConfig;
  /** AgentStop detector tunables (debounce, active-span backstop). */
  agentStop: AgentStopDetectorConfig;
  asr: AsrConfig; // cloud ASR (speech-to-text) — see ./asr.ts
  /** External skill source ingestion — see ./skills-config.ts */
  skills: SkillsConfig;
  /** ask_user tool feature flag — see `AskUserConfig`. */
  askUser: AskUserConfig;
  /** Session title auto-generation feature flag — see `SessionTitleConfig`. */
  sessionTitle: SessionTitleConfig;
  /** Per-image request encoding limits; see `RequestMediaSettings`. */
  requestMedia: RequestMediaSettings;
  /**
   * Post-turn next-user-prompt suggestion (composer chips) — see
   * `PromptSuggestionConfig` in ./prompt-suggestion-config.ts and
   * `resolvePromptSuggestionEnabled`.
   */
  promptSuggestion: PromptSuggestionConfig;
  /** CLI feature flags. */
  cli: CliConfig;
  /** Browser provider options; activation is owned by V2 Plugin/config policy. */
  browser: BrowserConfig;
  /** TUI presentation options, such as the status line item order. */
  tui: TuiConfig;
  /** Anonymous TUI business telemetry. */
  telemetry: TelemetryConfig;
  /** Legacy OpenCode framework adapter tunables. */
  opencode: OpenCodeAdapterConfig;
  /** Per-model context management overrides (e.g. disable SR for low-context models). */
  contextManagement: ContextManagementConfig;
  /** Local Runaway Guard policy; valid Apollo booleans override it on Desktop. */
  runawayGuard: RunawayGuardSettings;
  /** ToolResult archive/trim thresholds shared by TUI, CLI and managed Desktop. */
  toolResultCompaction: ToolResultCompactionSettings;
  /** Runtime selection knobs (e.g. `defaultFramework` for new sessions). */
  agentRuntime: AgentRuntimeConfig;
  /**
   * Number of days to retain log files before automatic cleanup.
   * Default: 3. A value of 0 or undefined also defaults to 3.
   */
  logRetentionDays: number;
  /** Automatic post-ready storage retention master switch (default enabled when omitted). */
  smartCleanup?: SmartCleanupConfig;
  /** Per-policy storage retention overrides (manual config.yaml edit only). */
  storageRetention?: StorageRetentionConfig;
  /** Content review (safety) test controls. Production routing is fixed. */
  contentReview?: { enabled?: boolean; testBaseURL?: string };
  /** MCP progressive-disclosure ("tool search") tunables — undefined when absent. */
  mcpToolSearch?: McpToolSearchConfig;
  /** Computer Use backend: 'native' (default) for in-process Electron impl; 'mcp' reserved and throws via assertCuBackendSupported. See cu-backend.ts. */
  cuBackend: CuBackend;
  /** Built-in local code review behavior. */
  review: ReviewConfig;
  /** Fetch the selected upstream before creating a new worktree. */
  worktreeRefreshBeforeCreate: boolean;
  /** Automatic prompt delivery policy. */
  promptConfig: PromptConfig;
  /** Durable Goal policy, budgets, breaker, and verifier defaults. */
  goal: GoalConfig;
  /** Process sandbox product policy. Runtime-only fields are derived elsewhere. */
  sandbox: SandboxConfig;
  /** Non-fatal corrections made while parsing Goal policy. */
  goalWarnings: readonly string[];
  /** User-facing master switch for the advisor feature (`advisor.enabled`). */
  advisor?: AdvisorConfig;
  /** Saved default advisor model and parameters (`defaultAdvisor`). */
  defaultAdvisor?: DefaultAdvisorConfig;
  /** Saved default Thinker (companion context structurer) model and effort (`defaultThinker`). */
  defaultThinker?: DefaultThinkerConfig;
  /** Explicit `beta.ptc` boolean from config.yaml when set by the user. */
  explicitPtc?: PtcConfigFields['explicitPtc'];
  /** User-facing opt-in for the end-of-turn Next Step card. */
  nextStepBox?: NextStepBoxConfig;
  /** User-facing opt-in for task suggestion cards. */
  taskSuggestion?: { enabled?: boolean };
}

export interface AdvisorConfig {
  enabled?: boolean;
}

export interface DefaultAdvisorConfig {
  enabled: boolean;
  model?: string;
  thinking?: { effort: EffortLevel };
  contextWindow?: number;
}

export interface DefaultThinkerConfig {
  model?: string;
  thinking?: { effort: EffortLevel };
}

export interface SmartCleanupConfig {
  enabled?: boolean;
}

export type StorageRetentionSettingKey =
  | "logsDays"
  | "turnDiffsDays"
  | "backgroundTasksDays"
  | "historyMutationReceiptsHours"
  | "legacyHistoryDays";

export type StorageRetentionConfig = Partial<Record<StorageRetentionSettingKey, number>>;

// --- Modality & Status ---

export type Modality = "text" | "audio" | "image" | "video" | "pdf";

export type ModelStatus = "alpha" | "beta" | "deprecated";

// --- Cost ---

export interface ModelCostTier {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

export interface ModelCost extends ModelCostTier {
  context_over_200k?: ModelCostTier;
}

// --- Limit & Modalities ---

export interface ModelLimit {
  context: number;
  input?: number;
  output: number;
}

export interface ModelModalities {
  input: Modality[];
  output: Modality[];
}

// --- Model ---

export interface ModelCapabilitiesConfig {
  support_image?: boolean;
  support_video?: boolean;
  /** Model endpoint enforces response_format: { type: 'json_object' }. */
  support_json_object_output?: boolean;
  support_files_api?: boolean;
  use_file_api?: boolean;
  files_api_upload_endpoint?: string;
  files_api_ref_scheme?: string;
  files_api_file_id_ttl_sec?: number;
  max_image_bytes_inline?: number | string;
  max_video_bytes_inline?: number | string;
  max_request_body_bytes?: number | string;
  max_attachments_count?: number | string;
  /** Most images one provider request may carry; older history images become placeholders. */
  max_images_per_request?: number | string;
  [key: string]: unknown;
}

export type ModelConfigurationSource = "manual" | "discovered";
export type ModelContextWindowOptionHint = "higher_usage";

export interface ModelConfig {
  id?: string;
  name?: string;
  enabled?: boolean;
  family?: string;
  release_date?: string;
  configuration_source?: ModelConfigurationSource;
  attachment?: boolean;
  reasoning?: boolean;
  temperature?: boolean;
  tool_call?: boolean;
  interleaved?: true | { field: "reasoning_content" | "reasoning_details" };
  cost?: ModelCost;
  limit?: ModelLimit;
  /** Ordered context choices advertised by the managed model catalog. */
  contextWindowOptions?: number[];
  /** Derived by managed catalogue sync; never read from a selection request. */
  parameterErrors?: { contextOptions?: true; effortOptions?: true };
  /** Semantic UI hints keyed by decimal context-window size. */
  contextWindowOptionHints?: Record<string, ModelContextWindowOptionHint>;
  modalities?: ModelModalities;
  experimental?: boolean;
  status?: ModelStatus;
  thinking?: ThinkingConfig;
  thinking_config?: ModelThinkingConfig;
  options?: Record<string, unknown>;
  headers?: Record<string, string>;
  capabilities?: ModelCapabilitiesConfig;
  provider?: { npm?: string; api?: string };
  variants?: Record<string, { disabled?: boolean; [key: string]: unknown }>;
  defaultVariant?: string;
  /** Managed catalog hint marking a model as recommended for advisor consultations. */
  advisorRecommended?: boolean;
}

// --- Provider ---

export interface ProviderApiKeyConfig {
  id?: string;
  name?: string;
  key: string;
  enabled?: boolean;
}

export interface ProviderOptions {
  apiKey?: string;
  apiKeys?: ProviderApiKeyConfig[];
  baseURL?: string;
  authMode?: ProviderAuthMode;
  enterpriseUrl?: string;
  setCacheKey?: boolean;
  timeout?: number | false;
  chunkTimeout?: number;
  headers?: Record<string, string>;
  [key: string]: unknown;
}

export interface ProviderConfig {
  api?: string;
  name?: string;
  env?: string[];
  id?: string;
  npm?: string;
  models?: Record<string, ModelConfig>;
  /** Read-time reference to the official catalog before user Context selections. */
  catalogModels?: Record<string, ModelConfig>;
  /** Display order for managed models; omitted models retain their catalog order. */
  model_order?: string[];
  blacklist?: string[];
  whitelist?: string[];
  options?: ProviderOptions;
}

export type ModelsConfig = Record<string, ProviderConfig>;

// --- BYOK user providers (settings-page owned; see the BYOK model configuration technical design) ---

/**
 * User's own MiniMax API key ("MiniMax API" settings tab). Stores the raw key
 * locally; every API response must mask it. v1 is replace-only through the
 * ModelProvider API (no remove/clear); `baseURL` is a hand-edited override
 * only and is intentionally not exposed via the upsert endpoint. Model list
 * and capabilities are derived by the runtime and never stored here.
 */
export interface MinimaxApiConfig {
  apiKey?: string;
  /** Optional endpoint override; defaults to the runtime's builtin MiniMax API endpoint. */
  baseURL?: string;
  /** User-owned Context selections for the API route of the shared MiniMax catalog. */
  modelContextLimits?: Record<string, number>;
}

/**
 * User-created external provider ("Custom Model" settings tab). Reuses the
 * ProviderConfig field vocabulary. Map keys (`provider_key`) are generated
 * once from the display name at creation time and are immutable afterwards —
 * renames only change `name`.
 */
export interface CustomProviderConfig extends ProviderConfig {
  /** Provider kind; user-created providers are always 'custom'. */
  kind?: string;
  /** Disabled providers keep their config but drop out of the effective model list. */
  enabled?: boolean;
}

export type CustomProvidersConfig = Record<string, CustomProviderConfig>;

// --- Nexus ---

export interface NexusModelConfig {
  providerID: string;
  modelID: string;
  variant?: string;
}

export interface NexusConfig {
  enabled?: boolean;
  model?: NexusModelConfig;
}

// ---------------------------------------------------------------------------
// Brand constants — single source of truth for all brand-related strings.
// ---------------------------------------------------------------------------
export const BRAND = {
  /** Data directory basename (e.g. '.minimax'). */
  APP_DIR: ".minimax",
  /** Environment variable prefix (e.g. 'minimax'). */
  ENV_PREFIX: "minimax",
  /** CLI binary name. */
  CLI_NAME: "minimax",
} as const;

/** Legacy runtime env prefix. New runtime identity travels via args/files. */
export const RUNTIME_ENV_PREFIX = "__MAVIS_RUNTIME";

/**
 * Read an internal runtime environment variable.
 * This lazy approach works correctly even when env vars are set after module load
 * (e.g., in test beforeEach hooks or dynamically by service managers).
 */
function runtimeEnv(suffix: string): string | undefined {
  return isLegacyRuntimeEnvAllowed()
    ? process.env[`${RUNTIME_ENV_PREFIX}_${suffix}`]
    : undefined;
}

/**
 * Read a root option value out of `process.argv`.
 *
 * This runs before commander parses anything, because the data directory and
 * the identity it selects must be known that early. Two rules keep it
 * consistent with commander:
 *
 * - Scanning stops at `--`. Everything after it is positional text, so
 *   `mcode exec -- --profile work` passes a prompt, it does not select a
 *   profile.
 * - The **last** occurrence wins, matching commander's default. Returning the
 *   first would let `--profile work --profile personal` start in one account
 *   while commander reports the other.
 */
function cliArgValue(name: string): string | undefined {
  const flag = `--${name}`;
  let value: string | undefined;
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === "--") break;
    if (arg === flag) {
      const next = process.argv[i + 1];
      // A following flag is not this option's value. Report it as missing
      // rather than passing `--env` down as a profile name and failing
      // validation with a misleading message.
      value = next === undefined || next.startsWith("-") ? undefined : next;
      i++;
      continue;
    }
    if (arg?.startsWith(`${flag}=`)) {
      const inline = arg.slice(flag.length + 1);
      value = inline.length > 0 ? inline : undefined;
    }
  }
  return value;
}

function hasCliFlag(name: string): boolean {
  const flag = `--${name}`;
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === "--") return false;
    if (arg === flag || arg?.startsWith(`${flag}=`)) return true;
  }
  return false;
}

export const DEFAULT_PORT = 5321;
const DEFAULT_UI_PORT = 5001;
const MAX_TCP_PORT = 65535;
const GIT_AUTO_PORT_SLOT_COUNT = 500;
const GIT_AUTO_PORT_STRIDE = 2;
const MAX_GIT_AUTO_PORT_OFFSET =
  GIT_AUTO_PORT_SLOT_COUNT * GIT_AUTO_PORT_STRIDE;
export const OPENCODE_PORT_OFFSET =
  MAX_GIT_AUTO_PORT_OFFSET + GIT_AUTO_PORT_STRIDE;
const OPENCODE_FALLBACK_OFFSET = 1;
const REPO_NAMES: ReadonlySet<string> = new Set(["agent-archon", "mavis"]);

// ---------------------------------------------------------------------------
// Git port / profile detection (inlined here to avoid tsx dual-module-instance
// issues that arise when importing across workspace package boundaries)
// ---------------------------------------------------------------------------

/** POSIX cksum CRC-32 table (polynomial 0x04C11DB7, big-endian) */
const CRC_TABLE = (() => {
  const POLY = 0x04c11db7;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let j = 0; j < 8; j++) {
      c = (c & 0x80000000) !== 0 ? POLY ^ (c << 1) : c << 1;
      c >>>= 0;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * POSIX cksum on UTF-8(str + '\n'), matching `echo "$str" | cksum | awk '{print $1}'`
 */
function posixCksum(str: string): number {
  const buf = Buffer.from(`${str}\n`, "utf-8");
  let crc = 0;
  for (const byte of buf) {
    crc = (CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]! ^ (crc << 8)) >>> 0;
  }
  let len = buf.length;
  while (len !== 0) {
    crc = (CRC_TABLE[((crc >>> 24) ^ (len & 0xff)) & 0xff]! ^ (crc << 8)) >>> 0;
    len >>>= 8;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function calcOffset(branchName: string): number {
  // 500 slots with stride 2 (offsets: 2,4,6,...,1000).
  // Keep even offsets to preserve historically stable branch ports and leave
  // room for per-profile sidecars without collapsing adjacent assignments.
  return (
    (posixCksum(branchName) % GIT_AUTO_PORT_SLOT_COUNT) * GIT_AUTO_PORT_STRIDE +
    2
  );
}

function runGit(args: string[], cwd?: string): string | null {
  try {
    const result = spawnSync("git", args, {
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
      ...(cwd ? { cwd } : {}),
    });
    if (result.status === 0 && result.stdout) return result.stdout.trim();
    return null;
  } catch {
    return null;
  }
}

function parseRepoName(remoteUrl: string): string | null {
  const match = remoteUrl.match(/[/:]([^/:]+?)(?:\.git)?$/);
  return match?.[1] ?? null;
}

function getExplicitPublicDataDirEnv(): string | undefined {
  return (
    process.env.MINIMAX_DATA_DIR?.trim() || process.env.MAVIS_DATA_DIR?.trim()
  );
}

function shouldUseGitAutoConfig(): boolean {
  if (
    hasCliFlag("disable-git-auto-config") ||
    runtimeEnv("DISABLE_GIT_AUTO_CONFIG")
  )
    return false;
  if (cliArgValue("data-dir")) return false;
  if (getExplicitPublicDataDirEnv()) return false;
  return true;
}

/**
 * Resolve the explicitly requested profile from `--profile`, `MINIMAX_PROFILE`,
 * or the gated legacy runtime variable.
 *
 * A non-blank selector is validated rather than sanitised. The value becomes a
 * directory segment, so an unusable name must fail loudly instead of silently
 * resolving to the default profile and its credentials.
 *
 * @throws {InvalidProfileNameError}
 */
function getExplicitProfileEnv(): string | null {
  const profile = cliArgValue("profile") ?? readProfileEnv() ?? runtimeEnv("PROFILE");
  return normalizeProfileSelector(profile);
}

function getExplicitPortEnv(): number | null {
  const explicitPort = cliArgValue("port") ?? runtimeEnv("PORT");
  const parsedExplicitPort = explicitPort ? parseInt(explicitPort, 10) : NaN;
  return Number.isNaN(parsedExplicitPort) ? null : parsedExplicitPort;
}

function getExplicitDataDirArg(): string | null {
  const dataDir =
    cliArgValue("data-dir") ??
    getExplicitPublicDataDirEnv() ??
    runtimeEnv("DATA_DIR");
  return dataDir && dataDir.length > 0 ? dataDir : null;
}

function shouldPreferExplicitDataDir(): boolean {
  return Boolean(getExplicitProfileEnv() && getExplicitDataDirArg());
}

function shouldPreferExplicitPort(): boolean {
  return Boolean(getExplicitProfileEnv() && getExplicitPortEnv() !== null);
}

interface GitPortInfo {
  runtimePort: number;
  uiPort: number;
  profile: string | null;
  autoDetected: boolean;
}

export type { GitPortInfo };

let _gitCached: GitPortInfo | null = null;

/** Reset cached git detection result (for testing) */
export function resetGitDetect(): void {
  _gitCached = null;
}

/**
 * Detect port and profile from git branch name.
 * Any branch in the mavis repo gets a hash-based offset.
 * Default port 5321 is reserved for non-git / non-mavis environments.
 */
export function detectGitPortInfo(): GitPortInfo {
  if (_gitCached !== null) return _gitCached;

  const defaults: GitPortInfo = {
    runtimePort: DEFAULT_PORT,
    uiPort: DEFAULT_UI_PORT,
    profile: null,
    autoDetected: false,
  };

  // npm build: skip git detection entirely — always use default port 5321.
  // esbuild constant-folds this to `true`, eliminating the git spawn code.
  if (typeof __IS_NPM_BUILD__ !== "undefined") {
    _gitCached = defaults;
    return defaults;
  }

  // Try to detect from process.cwd() first, then fall back to the directory
  // containing this config file. The fallback ensures correct detection when
  // a runtime helper starts from a wrong cwd — the config file is always
  // co-located with the source inside the git worktree.
  const candidateDirs: Array<string | undefined> = [
    undefined, // process.cwd() (default spawnSync behavior)
    currentModuleDir(),
  ];

  for (const cwd of candidateDirs) {
    try {
      const remoteUrl = runGit(["remote", "get-url", "origin"], cwd);
      if (!remoteUrl) continue;
      const repoName = parseRepoName(remoteUrl);
      if (!repoName || !REPO_NAMES.has(repoName)) continue;

      const branch = runGit(["branch", "--show-current"], cwd);
      if (!branch) continue;

      const offset = calcOffset(branch);
      _gitCached = {
        runtimePort: DEFAULT_PORT + offset,
        uiPort: DEFAULT_UI_PORT + offset,
        profile: branch.replace(/\//g, "-"),
        autoDetected: true,
      };
      return _gitCached;
    } catch {
      // try next candidate
    }
  }

  _gitCached = defaults;
  return defaults;
}

function currentModuleDir(): string | undefined {
  try {
    if (typeof __dirname === "string") return __dirname;
  } catch {
    /* ESM has no __dirname */
  }

  const stack = new Error().stack ?? "";
  for (const line of stack.split("\n")) {
    const fileUrl = /file:\/\/[^)\s]+/u
      .exec(line)?.[0]
      ?.replace(/:\d+:\d+$/u, "");
    if (fileUrl) {
      try {
        return path.dirname(fileURLToPath(fileUrl));
      } catch {
        /* keep scanning */
      }
    }

    const filePath =
      /\(?((?:\/|[A-Za-z]:\\)[^()]+?\.(?:cjs|mjs|js|ts)):\d+:\d+\)?/u.exec(
        line,
      )?.[1];
    if (filePath) return path.dirname(filePath);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export function getProfile(): string | null {
  const profile = getExplicitProfileEnv();
  if (profile) return profile;
  if (!shouldUseGitAutoConfig()) return null;
  return detectGitPortInfo().profile;
}

// ---------------------------------------------------------------------------
// Data directory resolution
// ---------------------------------------------------------------------------

export function getDataDir(): string {
  // Data-dir resolution priority (mirrors port resolution in getConfig):
  // 0. ${RUNTIME_ENV_PREFIX}_DISABLE_GIT_AUTO_CONFIG=1 → skip repo auto-detection entirely
  //    and fall back to the explicit env/default "user mode" resolution below.
  // 1. Explicit profile-scoped data dir (service/supervisor) → fixed data dir
  // 2. Git auto-detection (any branch in mavis repo) → profile-scoped dir
  //    This takes highest priority because the parent daemon process injects
  //    ${RUNTIME_ENV_PREFIX}_DATA_DIR into child process environments, which would
  //    incorrectly override the per-branch isolation that git detection provides.
  // 3. ${RUNTIME_ENV_PREFIX}_DATA_DIR env var → used only when git detection is not active
  // 4. ${RUNTIME_ENV_PREFIX}_PROFILE env var → manual profile override
  // 5. resolveDataDir() → non-git / non-mavis default data directory
  const explicitProfile = getExplicitProfileEnv();
  if (shouldPreferExplicitDataDir()) {
    return getExplicitDataDirArg()!;
  }

  if (shouldUseGitAutoConfig()) {
    const gitInfo = detectGitPortInfo();
    if (gitInfo.autoDetected && gitInfo.profile) {
      return resolveDataDir({ profile: gitInfo.profile });
    }
  }
  const explicitDataDir = getExplicitDataDirArg();
  if (explicitDataDir) {
    return explicitDataDir;
  }
  if (explicitProfile) {
    return resolveDataDir({ profile: explicitProfile });
  }
  return resolveDataDir();
}

export function getConfigPath(): string {
  return path.join(getDataDir(), "config.yaml");
}

// ---------------------------------------------------------------------------
// Default provider presets per environment combo (MAVIS_REGION x MAVIS_BUILD_ENV)
// ---------------------------------------------------------------------------

const PRESET_BASE_URLS: Record<PresetKey, string> = {
  "cn-test": "https://matrix-test.example.invalid/mavis/api/v1/llm/v1",
  "cn-dev": "https://matrix-test.example.invalid/mavis/api/v1/llm/v1",
  "cn-staging": "https://matrix-pre.example.invalid/mavis/api/v1/llm/v1",
  "en-test": "https://matrix-overseas-test.example.invalid/mavis/api/v1/llm/v1",
  "en-dev": "https://matrix-overseas-test.example.invalid/mavis/api/v1/llm/v1",
  "en-staging":
    "https://matrix-overseas-pre.example.invalid/mavis/api/v1/llm/v1",
  "cn-prod": "https://agent.minimax.cn/mavis/api/v1/llm/v1",
  "en-prod": "https://agent.minimax.io/mavis/api/v1/llm/v1",
};

const LEGACY_MANAGED_PRESET_BASE_URLS = [
  "https://agent.minimaxi.com/mavis/api/v1/llm/v1",
] as const;
const MANAGED_PRESET_BASE_URLS = new Set([
  ...Object.values(PRESET_BASE_URLS),
  ...LEGACY_MANAGED_PRESET_BASE_URLS,
]);
const MANAGED_PRESET_ORIGINS = new Set(
  [...Object.values(PRESET_BASE_URLS), ...LEGACY_MANAGED_PRESET_BASE_URLS].map(
    (baseURL) => new URL(baseURL).origin,
  ),
);

function isManagedPresetBaseUrl(baseURL: string): boolean {
  if (MANAGED_PRESET_BASE_URLS.has(baseURL)) return true;

  try {
    const parsed = new URL(baseURL);
    return (
      !parsed.username &&
      !parsed.password &&
      MANAGED_PRESET_ORIGINS.has(parsed.origin)
    );
  } catch {
    return false;
  }
}

/** Test desktop builds may route the builtin managed MiniMax provider through a local fault proxy. */
export function allowsManagedMinimaxProviderOverride(): boolean {
  return getRuntimeBuildEnv() === "test";
}

function shouldEnforceManagedProviderProtection(): boolean {
  return !allowsManagedMinimaxProviderOverride();
}

function syncManagedPresetBaseUrl(configPath: string): void {
  if (!isManagedRuntime() || !fs.existsSync(configPath)) {
    return;
  }

  const { raw } = readConfigDocumentLenient(configPath);
  const { provider } = raw;
  if (
    provider == null ||
    typeof provider !== "object" ||
    Array.isArray(provider)
  )
    return;

  const { minimax } = provider as Record<string, unknown>;
  if (minimax == null || typeof minimax !== "object" || Array.isArray(minimax))
    return;

  const { options } = minimax as Record<string, unknown>;
  if (options == null || typeof options !== "object" || Array.isArray(options))
    return;

  const currentBaseURL = (options as Record<string, unknown>).baseURL;
  if (typeof currentBaseURL !== "string") return;

  const presetBaseURL = PRESET_BASE_URLS[getRuntimePresetKey()];
  if (
    currentBaseURL === presetBaseURL ||
    !isManagedPresetBaseUrl(currentBaseURL)
  )
    return;

  const originalContent = fs.readFileSync(configPath);
  (options as Record<string, unknown>).baseURL = presetBaseURL;
  try {
    writePrivateConfigFileSync(
      configPath,
      yaml.dump(raw, { indent: 2, lineWidth: -1, noRefs: true }),
    );
  } catch (error) {
    // This on-disk sync is optional, but a failure after truncation is not safe
    // to hide. Only continue when the original document is still intact.
    let unchanged = false;
    try {
      unchanged = fs.readFileSync(configPath).equals(originalContent);
    } catch {
      // Preserve the original write error if integrity cannot be verified.
    }
    if (!unchanged) throw error;
    // Do not include the error message: config errors may contain credentials.
    console.warn(
      "[config] managed preset baseURL sync skipped; config file unchanged, using runtime provider settings",
    );
  }
}

function buildPresetEntry(key: PresetKey) {
  const provider: ProviderConfig = {
    name: "MiniMax",
    npm: "@ai-sdk/anthropic",
    options: {
      authMode: "managed-login",
      apiKey: "sk-xxx",
      baseURL: PRESET_BASE_URLS[key],
    },
    models: MINIMAX_MODELS,
  };
  return {
    provider: { minimax: provider } as ModelsConfig,
    defaultModel: "minimax/MiniMax-M3.1-Flash",
  };
}

export const DEFAULT_MODEL_PRESETS: Record<
  PresetKey,
  { provider: ModelsConfig; defaultModel: string }
> = {
  "cn-test": buildPresetEntry("cn-test"),
  "cn-dev": buildPresetEntry("cn-dev"),
  "cn-staging": buildPresetEntry("cn-staging"),
  "cn-prod": buildPresetEntry("cn-prod"),
  "en-test": buildPresetEntry("en-test"),
  "en-dev": buildPresetEntry("en-dev"),
  "en-staging": buildPresetEntry("en-staging"),
  "en-prod": buildPresetEntry("en-prod"),
} as const;

const DEFAULTS: Omit<
  Config,
  | "plugins"
  | "configIssues"
  | "dataDir"
  | "agentsDir"
  | "sessionsDir"
  | "memoryDir"
  | "skillsDir"
  | "builtinSkillsDir"
  | "logsDir"
  | "pluginsDir"
  | "plansDir"
  | "harnessesDir"
  | "subAgentsDir"
  | "provider"
  | "permission"
  | "promptConfig"
> = {
  logLevel: "info",
  devPort: DEFAULT_UI_PORT,
  permissionMode: "auto",
  sseErrorPush: {
    history: true,
    stream: true,
  },
  beta: Object.fromEntries(
    (Object.keys(BETA_FEATURE_DEFS) as (keyof BetaConfig)[]).map((key) => [
      key,
      resolveBetaFeature(key, undefined, { buildEnv: "dev" }),
    ]),
  ) as unknown as BetaConfig,
  agents: { default: {} },
  memory: {
    enabled: true,
    proactive: false,
    dailyDigest: {
      enabled: false,
    },
  },
  skillEvolve: {
    enabled: true,
    inSession: {
      N: 20,
      minIntervalSeconds: 30,
      maxPendingPerSession: 1,
    },
    signalCooldownHours: 24,
    minConfidence: 0.7,
    excludeAgents: ["skill-editor"],
    disableModelPrefixes: ["MiniMax-M2"],
    builtinMrEnabled: false,
    sourceRepo: undefined,
    proposal: {
      enabled: false,
      eligibleAgents: ["mavis"],
      minMessageCount: 40,
      skipPassiveSessionEnd: true,
    },
    lifecycle: { staleThresholdDays: 15, archiveThresholdDays: 30 }, // tightened from legacy 30d/90d
  },
  sessionRotate: {
    enabled: true,
    activeSessionLookbackHours: 12,
  },
  agentStop: {
    debounceMs: 500,
    maxActiveSpanMs: 30 * 60 * 1000, // 30 min
  },
  asr: { ...ASR_DEFAULTS }, // Cloud ASR master switch only. Seed / Qwen client providers and their WS bridge were retired; Amadeus uses the authenticated HTTP+SSE proxy from Web/Electron. Legacy `asr.mode` / `asr.proxyBaseUrl` / `asr.primaryProvider` / `asr.fallbackProvider` / `asr.{seed,qwen}.*` are dropped on parse with a warn.
  skills: DEFAULT_SKILLS_CONFIG,
  askUser: { ...ASK_USER_CONFIG_DEFAULTS },
  sessionTitle: {
    // Default ON. See `SessionTitleConfig`.
    enabled: true,
  },
  requestMedia: REQUEST_MEDIA_DEFAULTS,
  cli: {
    spawn: {
      enabled: false,
    },
  },
  browser: { ...BROWSER_CONFIG_DEFAULTS },
  // No status line items by default: the TUI picks its build-specific default
  // when `tui.statusLine` is absent.
  tui: {},
  telemetry: { enabled: false, metrics: false, diagnostics: false },
  opencode: {
    xdg: {
      dataIsolation: false,
      startupImport: "off",
    },
    keepAlive: {
      enabled: false,
      maxProcesses: 5,
      maxLifetimeMs: 28_800_000,
      agents: ["mavis", "main", "verifier", "code-reviewer"],
    },
    spawnConcurrency: 3,
  },
  contextManagement: {
    disableSystemReminderModels: [],
    cuMaxScreenshotsInContext: 2,
  },
  runawayGuard: { enabled: true },
  toolResultCompaction: { ...TOOL_RESULT_COMPACTION_DEFAULTS },
  agentRuntime: {
    // Single source of truth lives in `./agent-runtime-config.ts` so the
    // default and the union type cannot drift.
    defaultFramework: DEFAULT_AGENT_RUNTIME_FRAMEWORK,
  },
  logRetentionDays: 3,
  smartCleanup: {},
  cuBackend: DEFAULT_CU_BACKEND,
  worktreeRefreshBeforeCreate: true,
  review: {
    mode: "subagent",
    modeSource: "default",
  },
  goal: structuredClone(GOAL_CONFIG_DEFAULTS),
  sandbox: structuredClone(SANDBOX_CONFIG_DEFAULTS),
  goalWarnings: [],
  promptSuggestion: {},
  advisor: {},
};

function buildManagedDefaultConfigPayload(
  presetKey: PresetKey = getRuntimePresetKey(),
  includeProvider = managedPresetBaseUrlSyncEnabled,
): Record<string, unknown> {
  const preset = DEFAULT_MODEL_PRESETS[presetKey];
  return {
    logLevel: DEFAULTS.logLevel,
    ...(includeProvider ? { provider: preset.provider } : {}),
    defaultModel: preset.defaultModel,
  };
}

let cachedDefaultSerializedConfigs: ReadonlyArray<string> | undefined;

function getManagedDefaultSerializedConfigs(): ReadonlyArray<string> {
  cachedDefaultSerializedConfigs ??= (
    Object.keys(DEFAULT_MODEL_PRESETS) as PresetKey[]
  ).flatMap((presetKey) =>
    [true, false].map((includeProvider) =>
      yaml.dump(buildManagedDefaultConfigPayload(presetKey, includeProvider)),
    ),
  );
  return cachedDefaultSerializedConfigs;
}

function ensureConfigFile(): ConfigEnsureMetadata {
  const configPath = getConfigPath();
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (fs.existsSync(configPath)) {
    const beforeSha256 = readConfigFileHashInfo(configPath).sha256;
    prepareConfigFileForRead(configPath);
    const after = readConfigFileHashInfo(configPath);
    const matchesDefaults =
      after.text !== undefined &&
      isManagedRuntime() &&
      getManagedDefaultSerializedConfigs().includes(after.text);
    return {
      ...(after.sha256 !== beforeSha256
        ? {
            rewrite: {
              fromSha256: beforeSha256,
              toSha256: after.sha256,
            },
          }
        : {}),
      ...(matchesDefaults && after.sha256 ? { matchesDefaultsSha256: after.sha256 } : {}),
    };
  }

  // In non-managed runtime (pnpm dev / npm package), the UI onboarding flow
  // owns config.yaml generation — it walks the user through getting an API
  // key and writes the file. Daemon must NOT pre-seed a placeholder here,
  // otherwise the UI flow has no way to know whether the user has actually
  // configured anything.
  //
  // However, when a worktree daemon starts with a derived dataDir (e.g.
  // <dataDir>-feature-foo/), the developer's API keys live in the default
  // dataDir (<dataDir>/config.yaml). Copy it over so the worktree daemon
  // inherits the existing configuration.
  if (!isManagedRuntime()) {
    const defaultDataDir = resolveDataDir({ homeDir: os.homedir() });
    const defaultConfigPath = path.join(defaultDataDir, "config.yaml");
    if (configPath !== defaultConfigPath && fs.existsSync(defaultConfigPath)) {
      restrictConfigFileSync(defaultConfigPath);
      writePrivateConfigFileSync(configPath, fs.readFileSync(defaultConfigPath), true);
      return { copied: true };
    }
    return {};
  }

  const content = yaml.dump(buildManagedDefaultConfigPayload());
  writePrivateConfigFileSync(configPath, content, true);
  return { generatedSha256: sha256Text(content) };
}

let _cached: Config | null = null;

function parseNotificationsConfig(
  raw: unknown,
): NotificationsConfig | undefined {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw))
    return undefined;
  const obj = raw as Record<string, unknown>;
  return {
    branchFinish:
      typeof obj.branchFinish === "boolean" ? obj.branchFinish : false,
  };
}

// ── BYOK config parsing + required provider overrides: see ./byok-config.ts ──

const REQUIRED_PROVIDER_OVERRIDE_DEPS: RequiredProviderOverrideDeps = {
  isManagedRuntime,
  shouldEnforceManagedProviderProtection,
  getManagedPreset: () => DEFAULT_MODEL_PRESETS[getRuntimePresetKey()],
  isManagedPresetBaseUrl,
};

let legacyByokProviderMigrationEnabled = true;
let managedPresetBaseUrlSyncEnabled = true;

export function setLegacyByokProviderMigrationEnabled(enabled: boolean): void {
  legacyByokProviderMigrationEnabled = enabled;
}

/** Hosts sharing config with older clients can use the current preset without persisting it. */
export function setManagedPresetBaseUrlSyncEnabled(enabled: boolean): void {
  managedPresetBaseUrlSyncEnabled = enabled;
}

export function prepareConfigFileForRead(configPath: string): void {
  restrictConfigFileSync(configPath);
  restrictLegacyByokBackups(configPath);
  if (legacyByokProviderMigrationEnabled) {
    migrateLegacyByokProvidersOnDisk(
      configPath,
      REQUIRED_PROVIDER_OVERRIDE_DEPS,
    );
  }
  if (managedPresetBaseUrlSyncEnabled) syncManagedPresetBaseUrl(configPath);
}

let cachedConfigSignature: string | undefined;

export function resetConfig(): void {
  _cached = null;
  cachedConfigSignature = undefined;
}

export function getConfig(): Config {
  const configPath = getConfigPath();
  const signature = configFileSignature(configPath);
  if (_cached && signature === cachedConfigSignature) return _cached;
  _cached = null;

  const before = snapshotConfigFile(configPath);
  const write = ensureConfigFile();
  const readSignature = configFileSignature(configPath);
  const file = readConfigFileForResolve(configPath);
  const fileIssues = [
    ...trackConfigFileLifecycle(configPath, before, write, file),
    ...file.issues,
  ];
  const resolved = withWholeFileFallback(
    resolveConfigFromRaw(file.raw, getDataDir(), { fileIssues }),
    file,
  );
  _cached = resolved;
  cachedConfigSignature = readSignature;
  reportConfigIssues(_cached.configIssues);
  return _cached;
}

export interface ProfileConfigNotice {
  readonly issues: readonly ConfigIssue[];
  readonly configPath: string;
  readonly acknowledge: () => void;
}

export function acknowledgeConfigIssues(
  configPath: string = getConfigPath(),
  issues?: readonly ConfigIssue[],
): void {
  const flags = issues ? collectStateResetIssueFlags(issues) : { missing: true };
  if (!flags.missing && !flags.empty) return;
  if (flags.missing) acknowledgeConfigReset(configPath, flags);
  acknowledgeConfigStateIssues(configPath, flags);
  if (path.resolve(configPath) === path.resolve(getConfigPath())) {
    resetConfig();
  }
}

export function readProfileConfigNotice(): ProfileConfigNotice {
  const configPath = getConfigPath();
  const issues = getConfig().configIssues;
  return {
    issues,
    configPath,
    acknowledge: () => acknowledgeConfigIssues(configPath, issues),
  };
}

export interface ResolveConfigOptions {
  /**
   * Problems with the file itself, found before parsing. Any fail-closed one
   * restricts plugins to official ones for this start.
   */
  fileIssues?: readonly ConfigIssue[];
}

export function resolveConfigFromRaw(
  raw: Record<string, unknown>,
  dataDir: string,
  options: ResolveConfigOptions = {},
): Config {
  const sectionIssues: ConfigIssue[] = [];
  const resolve = createSectionResolver(raw, sectionIssues);
  const resolveFailClosed = createFailClosedResolver(resolve, sectionIssues);
  const fileIssues = options.fileIssues ?? [];

  const rawSSEErrorPush = raw.sseErrorPush;
  const sseErrorPush =
    rawSSEErrorPush != null &&
    typeof rawSSEErrorPush === "object" &&
    !Array.isArray(rawSSEErrorPush)
      ? (rawSSEErrorPush as Record<string, unknown>)
      : undefined;

  // devPort resolution (kept in Config for UI dev server)
  let devPort =
    typeof raw.devPort === "number" ? raw.devPort : DEFAULTS.devPort;
  if (shouldUseGitAutoConfig() && !shouldPreferExplicitPort()) {
    const gitInfo = detectGitPortInfo();
    if (gitInfo.autoDetected) {
      devPort = gitInfo.uiPort;
    }
  }
  const goalParsed = resolve("goal", (r) => parseGoalConfig(r.goal));
  const managedProvider = applyRequiredProviderOverrides(
    {
      provider:
        raw.provider != null &&
        typeof raw.provider === "object" &&
        !Array.isArray(raw.provider)
          ? normalizeLegacyThinkingEfforts(raw.provider as ModelsConfig)
          : {},
      defaultModel:
        typeof raw.defaultModel === "string" ? raw.defaultModel : undefined,
    },
    REQUIRED_PROVIDER_OVERRIDE_DEPS,
  );
  const minimaxModelContextLimits = parseModelContextLimits(
    raw.minimaxModelContextLimits,
  );
  const beta = resolve("beta", parseBetaConfig);

  const config: Config = {
    logLevel:
      typeof raw.logLevel === "string" ? raw.logLevel : DEFAULTS.logLevel,
    devPort,
    ...managedProvider,
    provider: applyManagedMinimaxContextLimits(
      managedProvider.provider,
      minimaxModelContextLimits,
    ),
    defaultModelVariant:
      typeof raw.defaultModelVariant === "string"
        ? raw.defaultModelVariant
        : undefined,
    defaultModelThinking:
      raw.defaultModelThinking &&
      typeof raw.defaultModelThinking === "object" &&
      typeof (raw.defaultModelThinking as Record<string, unknown>).effort ===
        "string"
        ? { effort: (raw.defaultModelThinking as { effort: string }).effort }
        : undefined,
    defaultModelContextWindow:
      Number.isSafeInteger(raw.defaultModelContextWindow) &&
      Number(raw.defaultModelContextWindow) > 0 &&
      Number(raw.defaultModelContextWindow) <= 2_147_483_647
        ? Number(raw.defaultModelContextWindow)
        : undefined,
    minimax_api: parseMinimaxApiConfig(raw.minimax_api),
    minimaxModelContextLimits,
    custom_provider: parseCustomProvidersConfig(raw.custom_provider),
    minimaxModelSource:
      typeof raw.minimaxModelSource === "string" &&
      (raw.minimaxModelSource === "token_plan" ||
        raw.minimaxModelSource === "minimax_api_key")
        ? raw.minimaxModelSource
        : undefined,
    nexus:
      raw.nexus != null &&
      typeof raw.nexus === "object" &&
      !Array.isArray(raw.nexus)
        ? (() => {
            const parsed: NexusConfig = {};
            if (typeof Reflect.get(raw.nexus, "enabled") === "boolean") {
              parsed.enabled = Reflect.get(raw.nexus, "enabled") as boolean;
            }

            const rawModel = Reflect.get(raw.nexus, "model");
            if (
              rawModel != null &&
              typeof rawModel === "object" &&
              !Array.isArray(rawModel) &&
              typeof Reflect.get(rawModel, "providerID") === "string" &&
              typeof Reflect.get(rawModel, "modelID") === "string"
            ) {
              parsed.model = {
                providerID: Reflect.get(rawModel, "providerID") as string,
                modelID: Reflect.get(rawModel, "modelID") as string,
                ...(typeof Reflect.get(rawModel, "variant") === "string"
                  ? {
                      variant: Reflect.get(rawModel, "variant") as string,
                    }
                  : {}),
              };
            }

            return Object.keys(parsed).length > 0 ? parsed : undefined;
          })()
        : undefined,
    defaultLightModel:
      typeof raw.defaultLightModel === "string"
        ? raw.defaultLightModel
        : undefined,
    permissionMode:
      typeof raw.permissionMode === "string" &&
      ["default", "bypassPermissions", "auto", "off"].includes(
        raw.permissionMode,
      )
        ? (raw.permissionMode as PermissionMode)
        : DEFAULTS.permissionMode,
    permission: resolve("permission", parsePermissionConfig),
    sseErrorPush: {
      history:
        typeof sseErrorPush?.history === "boolean"
          ? (sseErrorPush.history as boolean)
          : DEFAULTS.sseErrorPush.history,
      stream:
        typeof sseErrorPush?.stream === "boolean"
          ? (sseErrorPush.stream as boolean)
          : DEFAULTS.sseErrorPush.stream,
    },
    notifications: resolve("notifications", (r) => parseNotificationsConfig(r.notifications)),
    dataDir,
    agentsDir: path.join(dataDir, "agents"),
    sessionsDir: path.join(dataDir, "sessions"),
    memoryDir: path.join(dataDir, "memory"),
    skillsDir: path.join(dataDir, "skills"),
    builtinSkillsDir: path.join(dataDir, ".builtin-skills"),
    logsDir: path.join(dataDir, "logs"),
    pluginsDir: path.join(dataDir, "plugins"),
    plansDir: path.join(dataDir, "plans"),
    harnessesDir: path.join(dataDir, "harnesses"),
    subAgentsDir: path.join(dataDir, "subagents"),
    beta,
    agents: resolve("agents", (r) => parseAgentsConfig(r.agents)),
    memory: resolve("memory", parseMemoryConfig),
    skillEvolve: resolveFailClosed(
      "skillEvolve",
      (r) => parseSkillEvolveConfig(r, beta),
      disableSkillEvolve,
      () => structuredClone(DEFAULTS.skillEvolve),
    ),
    plugins: resolveFailClosed(
      "plugins",
      (r) => parsePluginsConfig(r.plugins),
      () => failClosedPluginsConfig(raw.plugins),
      () => failClosedPluginsConfig(raw.plugins),
    ),
    sessionRotate: resolve("sessionRotate", parseSessionRotateConfig),
    agentStop: resolve("agentStop", parseAgentStopDetectorConfig),
    asr: resolve("asr", parseAsrConfig),
    skills: resolve("skills", parseSkillsConfig),
    askUser: resolve("askUser", (r) => parseAskUserConfig(r, DEFAULTS.askUser)),
    sessionTitle: resolve("sessionTitle", parseSessionTitleConfig),
    requestMedia: resolve("requestMedia", (r) => parseRequestMediaConfig(r.requestMedia)),
    promptSuggestion: resolve("promptSuggestion", parsePromptSuggestionConfig),
    cli: resolve("cli", parseCliConfig),
    browser: resolve("browser", (r) => parseBrowserConfig(r.browser)),
    tui: resolve("tui", parseTuiConfig),
    telemetry: resolve("telemetry", (r) => parseTelemetryConfig(r.telemetry)),
    opencode: resolve("opencode", (r) => parseOpenCodeAdapterConfig(r, DEFAULTS.opencode)),
    contextManagement: resolve("contextManagement", parseContextManagementConfig),
    runawayGuard: resolve("runawayGuard", (r) => resolveRunawayGuardConfig(r.runawayGuard)),
    toolResultCompaction: resolve("toolResultCompaction", (r) =>
      parseToolResultCompactionConfig(r.toolResultCompaction),
    ),
    agentRuntime: resolve("agentRuntime", (r) => parseAgentRuntimeConfig(r.agentRuntime)),
    logRetentionDays: resolve("logRetentionDays", parseLogRetentionDays),
    smartCleanup: resolve("smartCleanup", parseSmartCleanupConfig),
    ...(() => {
      const storageRetention = parseStorageRetentionConfig(raw);
      return storageRetention ? { storageRetention } : {};
    })(),
    contentReview: resolve("contentReview", parseContentReviewConfig),
    mcpToolSearch: resolve("mcpToolSearch", parseMcpToolSearchConfig),
    cuBackend: resolve("cuBackend", (r) => parseCuBackend(r.cuBackend)),
    review: resolve("review", (r) => parseReviewConfig(r.review, DEFAULTS.review)),
    worktreeRefreshBeforeCreate: raw.worktreeRefreshBeforeCreate !== false,
    promptConfig: resolve("promptConfig", (r) => resolvePromptConfig(r.promptConfig)),
    goal: goalParsed.config,
    goalWarnings: goalParsed.warnings,
    ...parseAdvisorConfigFields(raw),
    defaultThinker: resolve("defaultThinker", parseDefaultThinkerConfig),
    ...parseExplicitPtc(raw),
    nextStepBox: resolve("nextStepBox", (r) => parseExplicitEnabled(r.nextStepBox)),
    taskSuggestion: resolve("taskSuggestion", (r) => parseExplicitEnabled(r.taskSuggestion)),
    sandbox: (() => {
      const before = sectionIssues.length;
      const parsed = resolve("sandbox", (r) => parseSandboxConfig(r.sandbox));
      if (sectionIssues.length === before) return parsed;
      const rawSandbox = raw.sandbox;
      const saysDisabled =
        typeof rawSandbox === "object" &&
        rawSandbox !== null &&
        !Array.isArray(rawSandbox) &&
        (rawSandbox as Record<string, unknown>).enabled === false;
      return saysDisabled ? parsed : { ...parsed, enabled: true };
    })(),
    configIssues: [],
  };
  const issues = [...fileIssues, ...sectionIssues];
  config.configIssues = issues;
  // An unreadable file also hides the plugin deny-list, so only official plugins may load.
  if (fileIssues.some((issue) => issue.failClosed)) {
    config.plugins = failClosedPluginsConfig();
  }
  return config;
}

function disableSkillEvolve(value: SkillEvolveConfig): SkillEvolveConfig {
  return {
    ...structuredClone(value),
    enabled: false,
    builtinMrEnabled: false,
    proposal: { ...structuredClone(value.proposal), enabled: false },
  };
}

// ── Memory config parsing ──────────────────────────────────────

function parseTelemetryConfig(raw: unknown): TelemetryConfig {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULTS.telemetry };
  }
  const enabled = Reflect.get(raw, "enabled");
  return {
    enabled: typeof enabled === "boolean" ? enabled : DEFAULTS.telemetry.enabled,
    metrics: Reflect.get(raw, "metrics") === true,
    diagnostics: Reflect.get(raw, "diagnostics") === true,
  };
}

function parseMemoryConfig(raw: Record<string, unknown>): MemoryConfig {
  const memoryRaw = raw.memory;
  const memoryObj =
    memoryRaw != null &&
    typeof memoryRaw === "object" &&
    !Array.isArray(memoryRaw)
      ? (memoryRaw as Record<string, unknown>)
      : {};
  const dailyDigestRaw = memoryObj.dailyDigest;
  const dailyDigestObj =
    dailyDigestRaw != null &&
    typeof dailyDigestRaw === "object" &&
    !Array.isArray(dailyDigestRaw)
      ? (dailyDigestRaw as Record<string, unknown>)
      : {};

  return {
    enabled:
      typeof memoryObj.enabled === "boolean"
        ? memoryObj.enabled
        : DEFAULTS.memory.enabled,
    proactive:
      typeof memoryObj.proactive === "boolean"
        ? memoryObj.proactive
        : DEFAULTS.memory.proactive,
    dailyDigest: {
      enabled:
        typeof dailyDigestObj.enabled === "boolean"
          ? dailyDigestObj.enabled
          : DEFAULTS.memory.dailyDigest.enabled,
    },
  };
}

// ── Beta features config parsing ────────────────────────────────

function parseBetaConfig(raw: Record<string, unknown>): BetaConfig {
  const obj =
    raw.beta != null && typeof raw.beta === "object" && !Array.isArray(raw.beta)
      ? (raw.beta as Record<string, unknown>)
      : {};

  const context = currentBetaResolutionContext();
  const result = {} as BetaConfig;
  for (const key of Object.keys(BETA_FEATURE_DEFS) as (keyof BetaConfig)[]) {
    result[key] = resolveBetaFeature(key, configuredBetaValue(key, obj), context);
  }
  return result;
}

function currentBetaResolutionContext(): BetaFeatureResolutionContext {
  return {
    buildEnv: getRuntimeBuildEnv(),
    defaultBuildEnvironment: getBetaDefaultBuildEnvironment(),
    internalBuild: isInternalBuild(),
    insideBuild: isInsideBuild(),
    mcodeToolsDevMode:
      process.env.MAVIS_DEV_MCODE_TOOLS_MODE === "published"
        ? "published"
        : undefined,
  };
}

/**
 * The `run_code` dev/probe hatch: an absent `beta.runCode` resolves as enabled
 * while MCODE_CODEMODE=1. Only the raw file distinguishes "absent" from an
 * explicit `false` — the resolved BetaConfig materializes every key, so this
 * hatch must live at config parse time, not at the gate. An explicit
 * `beta.runCode: false` stays an owner decision that blocks the hatch.
 */
function configuredBetaValue(
  key: keyof BetaConfig,
  obj: Record<string, unknown>,
): unknown {
  if (key === "runCode" && obj.runCode === undefined && process.env.MCODE_CODEMODE === "1") {
    return true;
  }
  return obj[key];
}

// ── Skill Evolve config parsing ─────────────────────────────────

/**
 * Collect all model IDs from the provider config.
 * Returns an empty array when no models are configured.
 */
function collectModelIds(raw: Record<string, unknown>): string[] {
  const providerRaw = raw.provider;
  if (
    providerRaw == null ||
    typeof providerRaw !== "object" ||
    Array.isArray(providerRaw)
  ) {
    return [];
  }
  const ids: string[] = [];
  for (const prov of Object.values(providerRaw as Record<string, unknown>)) {
    if (prov == null || typeof prov !== "object" || Array.isArray(prov))
      continue;
    const { models } = prov as Record<string, unknown>;
    if (models == null || typeof models !== "object" || Array.isArray(models))
      continue;
    ids.push(...Object.keys(models as Record<string, unknown>));
  }
  return ids;
}

/**
 * Auto-derive the `skillEvolve.enabled` flag from the configured model list.
 *
 * When **every** configured model ID starts with one of the
 * `disableModelPrefixes` (case-insensitive), skill-evolve has no capable
 * model to work with, so it is disabled automatically.
 * If at least one model does NOT match, the feature is enabled.
 *
 * Edge cases: no providers / no models configured → `false`
 * (no capable model means the feature cannot operate).
 */
function deriveSkillEvolveEnabled(
  raw: Record<string, unknown>,
  disableModelPrefixes: string[],
): boolean {
  if (disableModelPrefixes.length === 0) return true;
  const modelIds = collectModelIds(raw);
  if (modelIds.length === 0) return false;
  const lowerPrefixes = disableModelPrefixes.map((p) => p.toLowerCase());
  return !modelIds.every((id) =>
    lowerPrefixes.some((p) => id.toLowerCase().startsWith(p)),
  );
}

function parsePositiveDays(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function parseSkillEvolveConfig(
  raw: Record<string, unknown>,
  betaConfig: BetaConfig,
): SkillEvolveConfig {
  const defaults = DEFAULTS.skillEvolve;
  const se = raw.skillEvolve;
  const hasSection = se != null && typeof se === "object" && !Array.isArray(se);
  const obj = hasSection
    ? (se as Record<string, unknown>)
    : ({} as Record<string, unknown>);

  const inSessionRaw = obj.inSession;
  let { inSession } = defaults;
  if (
    inSessionRaw != null &&
    typeof inSessionRaw === "object" &&
    !Array.isArray(inSessionRaw)
  ) {
    const ins = inSessionRaw as Record<string, unknown>;
    inSession = {
      N: typeof ins.N === "number" && ins.N > 0 ? ins.N : defaults.inSession.N,
      minIntervalSeconds:
        typeof ins.minIntervalSeconds === "number" &&
        ins.minIntervalSeconds >= 0
          ? ins.minIntervalSeconds
          : defaults.inSession.minIntervalSeconds,
      maxPendingPerSession:
        typeof ins.maxPendingPerSession === "number" &&
        ins.maxPendingPerSession >= 1
          ? ins.maxPendingPerSession
          : defaults.inSession.maxPendingPerSession,
    };
  }

  const excludeRaw = obj.excludeAgents;
  const excludeAgents =
    Array.isArray(excludeRaw) && excludeRaw.every((e) => typeof e === "string")
      ? (excludeRaw as string[])
      : defaults.excludeAgents;

  const disableModelPrefixes =
    Array.isArray(obj.disableModelPrefixes) &&
    obj.disableModelPrefixes.every((e: unknown) => typeof e === "string")
      ? (obj.disableModelPrefixes as string[])
      : defaults.disableModelPrefixes;

  // `enabled` — beta gate wins first; then explicit config; then auto-derive from model list.
  const enabled = !betaConfig.skillEvolve
    ? false
    : typeof obj.enabled === "boolean"
      ? obj.enabled
      : deriveSkillEvolveEnabled(raw, disableModelPrefixes);

  // `builtinMrEnabled` — beta gate wins first; then explicit config; then default.
  // Implicitly false when the parent `enabled` is false (no point evolving built-ins
  // when the pipeline as a whole is off).
  const builtinMrEnabled = !enabled
    ? false
    : !betaConfig.skillEvolveBuiltinMr
      ? false
      : typeof obj.builtinMrEnabled === "boolean"
        ? obj.builtinMrEnabled
        : defaults.builtinMrEnabled;

  const sourceRepoRaw = obj.sourceRepo;
  const sourceRepo =
    typeof sourceRepoRaw === "string" && sourceRepoRaw.trim().length > 0
      ? sourceRepoRaw.trim()
      : defaults.sourceRepo;

  // v3: `proposal` — beta gate + parent gate must both be true; otherwise
  // resolved sub-config still parses but `enabled` is forced false. Other
  // fields (eligibleAgents, minMessageCount, skipPassiveSessionEnd) are
  // honored even when the gate is off so operators can pre-stage config.
  const proposalRaw = obj.proposal;
  const proposalDefaults = defaults.proposal;
  const proposalObj =
    proposalRaw != null &&
    typeof proposalRaw === "object" &&
    !Array.isArray(proposalRaw)
      ? (proposalRaw as Record<string, unknown>)
      : ({} as Record<string, unknown>);

  const proposalEligibleAgents =
    Array.isArray(proposalObj.eligibleAgents) &&
    proposalObj.eligibleAgents.every((e) => typeof e === "string")
      ? (proposalObj.eligibleAgents as string[])
      : proposalDefaults.eligibleAgents;

  const proposalMinMessageCount =
    typeof proposalObj.minMessageCount === "number" &&
    proposalObj.minMessageCount >= 1
      ? Math.floor(proposalObj.minMessageCount)
      : proposalDefaults.minMessageCount;

  const proposalSkipPassiveSessionEnd =
    typeof proposalObj.skipPassiveSessionEnd === "boolean"
      ? proposalObj.skipPassiveSessionEnd
      : proposalDefaults.skipPassiveSessionEnd;

  const proposalEnabledExplicit =
    typeof proposalObj.enabled === "boolean" ? proposalObj.enabled : null;
  const proposalEnabled = !enabled
    ? false
    : !betaConfig.skillProposal
      ? false
      : (proposalEnabledExplicit ?? true);

  // `lifecycle` — strict invariant stale < archive (fail-fast at boot).
  const lcRaw = obj.lifecycle;
  const lc =
    lcRaw && typeof lcRaw === "object" && !Array.isArray(lcRaw)
      ? (lcRaw as Record<string, unknown>)
      : {};
  const staleThresholdDays = parsePositiveDays(lc.staleThresholdDays, defaults.lifecycle.staleThresholdDays); // prettier-ignore
  const archiveThresholdDays = parsePositiveDays(lc.archiveThresholdDays, defaults.lifecycle.archiveThresholdDays); // prettier-ignore
  if (!(staleThresholdDays < archiveThresholdDays)) {
    throw new Error(
      `Invalid skillEvolve.lifecycle config: staleThresholdDays (${staleThresholdDays}) must be strictly less than archiveThresholdDays (${archiveThresholdDays}).`,
    );
  }

  return {
    enabled,
    inSession,
    signalCooldownHours:
      typeof obj.signalCooldownHours === "number" && obj.signalCooldownHours > 0
        ? obj.signalCooldownHours
        : defaults.signalCooldownHours,
    minConfidence:
      typeof obj.minConfidence === "number" &&
      obj.minConfidence >= 0 &&
      obj.minConfidence <= 1
        ? obj.minConfidence
        : defaults.minConfidence,
    scannerModel:
      typeof obj.scannerModel === "string" ? obj.scannerModel : undefined,
    excludeAgents,
    disableModelPrefixes,
    builtinMrEnabled,
    sourceRepo,
    proposal: {
      enabled: proposalEnabled,
      eligibleAgents: proposalEligibleAgents,
      minMessageCount: proposalMinMessageCount,
      skipPassiveSessionEnd: proposalSkipPassiveSessionEnd,
    },
    lifecycle: { staleThresholdDays, archiveThresholdDays },
  };
}

/**
 * v3 helper: `isProposalEligibleAgent` lives in `./skill-evolve-config.ts`
 * — re-exported above with the rest of the SkillEvolve types.
 */

// ── Session Rotate config parsing ───────────────────────────────

function parseSessionRotateConfig(
  raw: Record<string, unknown>,
): SessionRotateConfig {
  const defaults = DEFAULTS.sessionRotate;
  const sr = raw.sessionRotate;
  if (sr == null || typeof sr !== "object" || Array.isArray(sr))
    return { ...defaults };
  const obj = sr as Record<string, unknown>;
  const rawLookback = obj.activeSessionLookbackHours;
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : defaults.enabled,
    activeSessionLookbackHours:
      typeof rawLookback === "number" &&
      Number.isFinite(rawLookback) &&
      rawLookback > 0
        ? rawLookback
        : defaults.activeSessionLookbackHours,
  };
}

// ── AgentStop detector config parsing ───────────────────────────

function parseAgentStopDetectorConfig(
  raw: Record<string, unknown>,
): AgentStopDetectorConfig {
  const defaults = DEFAULTS.agentStop;
  const obj = raw.agentStop;
  if (obj == null || typeof obj !== "object" || Array.isArray(obj)) {
    return { ...defaults };
  }
  const o = obj as Record<string, unknown>;
  const rawDebounce = o.debounceMs;
  const rawSpan = o.maxActiveSpanMs;
  // `0` is a meaningful operator opt-out for both knobs (no debounce, no
  // active-span backstop). Reject negatives / non-finite values back to
  // defaults so a malformed config can't silently disable the detector.
  return {
    debounceMs:
      typeof rawDebounce === "number" &&
      Number.isFinite(rawDebounce) &&
      rawDebounce >= 0
        ? rawDebounce
        : defaults.debounceMs,
    maxActiveSpanMs:
      typeof rawSpan === "number" && Number.isFinite(rawSpan) && rawSpan >= 0
        ? rawSpan
        : defaults.maxActiveSpanMs,
  };
}

export function resolvePromptConfig(obj: unknown): PromptConfig {
  // The startup environment is injected after module loading; compute defaults during config parsing.
  const defaultAutoUpdate =
    getRuntimeBuildEnv() === "prod" && !isInternalBuild();
  if (obj == null || typeof obj !== "object" || Array.isArray(obj)) {
    return { autoUpdate: defaultAutoUpdate };
  }
  const rawAutoUpdate = (obj as Record<string, unknown>).autoUpdate;
  return {
    autoUpdate:
      typeof rawAutoUpdate === "boolean" ? rawAutoUpdate : defaultAutoUpdate,
  };
}

// ── session title config parsing ────────────────────────────────

function parseSessionTitleConfig(
  raw: Record<string, unknown>,
): SessionTitleConfig {
  const defaults = DEFAULTS.sessionTitle;
  const rawSessionTitle = raw.sessionTitle;
  if (
    rawSessionTitle == null ||
    typeof rawSessionTitle !== "object" ||
    Array.isArray(rawSessionTitle)
  ) {
    return { ...defaults };
  }
  const obj = rawSessionTitle as Record<string, unknown>;
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : defaults.enabled,
  };
}

// ── prompt suggestion config parsing ────────────────────────────

function parsePromptSuggestionConfig(raw: Record<string, unknown>): PromptSuggestionConfig {
  const value = raw.promptSuggestion;
  const enabled =
    value != null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>).enabled
      : undefined;
  // Keep "never chose" distinct from an explicit `false`: the effective default
  // depends on the remote policy, which parsing cannot see.
  return typeof enabled === "boolean" ? { enabled } : {};
}

// ── advisor config parsing ──────────────────────────────────────

const MAX_ADVISOR_CONTEXT_WINDOW = 2_147_483_647;

function isValidAdvisorModelKey(value: string): boolean {
  const slash = value.indexOf("/");
  return slash > 0 && slash < value.length - 1;
}

function isValidAdvisorContextWindow(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_ADVISOR_CONTEXT_WINDOW
  );
}

export function parseAdvisorConfig(raw: Record<string, unknown>): AdvisorConfig {
  const value = raw.advisor;
  const enabled =
    value != null && typeof value === "object" && !Array.isArray(value)
      ? Reflect.get(value, "enabled")
      : undefined;
  return typeof enabled === "boolean" ? { enabled } : {};
}

export function parseDefaultAdvisorConfig(
  raw: Record<string, unknown>,
): DefaultAdvisorConfig | undefined {
  const value = raw.defaultAdvisor;
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.enabled !== "boolean") return undefined;
  const model =
    typeof record.model === "string" && isValidAdvisorModelKey(record.model)
      ? record.model
      : undefined;
  const effort =
    record.thinking !== null && typeof record.thinking === "object"
      ? Reflect.get(record.thinking, "effort")
      : undefined;
  const contextWindow = record.contextWindow;
  return {
    enabled: record.enabled,
    ...(model ? { model } : {}),
    ...(typeof effort === "string" && effort.trim() ? { thinking: { effort } } : {}),
    ...(isValidAdvisorContextWindow(contextWindow) ? { contextWindow } : {}),
  };
}

export function readDefaultThinkerFromDisk(): DefaultThinkerConfig | undefined {
  try {
    const configPath = getConfigPath();
    const document = readConfigDocumentLenient(configPath);
    return parseDefaultThinkerConfig(document.raw);
  } catch {
    return undefined;
  }
}

export function parseDefaultThinkerConfig(
  raw: Record<string, unknown>,
): DefaultThinkerConfig | undefined {
  const value = raw.defaultThinker;
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const model =
    typeof record.model === "string" && isValidAdvisorModelKey(record.model)
      ? record.model.trim()
      : undefined;
  const effort =
    record.thinking !== null && typeof record.thinking === "object"
      ? Reflect.get(record.thinking, "effort")
      : undefined;
  const trimmedEffort =
    typeof effort === "string" && effort.trim() ? effort.trim() : undefined;
  if (!model && !trimmedEffort) return undefined;
  return {
    ...(model ? { model } : {}),
    ...(trimmedEffort ? { thinking: { effort: trimmedEffort } } : {}),
  };
}

export function isAdvisorReleasedInConfig(
  config: { readonly beta?: Partial<BetaConfig> },
): boolean {
  return (
    config.beta?.advisor ??
    resolveBetaFeature("advisor", undefined, currentBetaResolutionContext())
  );
}

function readCustomProviderBaseUrl(
  provider: { readonly options?: { readonly baseURL?: unknown } } | undefined,
): string | undefined {
  const baseURL = provider?.options?.baseURL;
  return typeof baseURL === "string" ? baseURL : undefined;
}

function toPresetKey(presetOrRegion?: PresetKey | MavisRegion): PresetKey {
  if (!presetOrRegion) return getRuntimePresetKey();
  if (presetOrRegion === "cn" || presetOrRegion === "en") {
    return `${presetOrRegion}-${getRuntimeBuildEnv()}` as PresetKey;
  }
  return presetOrRegion;
}

type AdvisorSwitchConfigView = ModelAvailabilityConfigView & {
  readonly advisor?: AdvisorConfig;
  readonly provider?: Record<
    string,
    {
      readonly models?: Record<
        string,
        { readonly enabled?: boolean; readonly advisorRecommended?: boolean } | undefined
      >;
      readonly model_order?: readonly string[];
    }
  >;
  readonly custom_provider?: Record<
    string,
    {
      readonly enabled?: boolean;
      readonly options?: { readonly baseURL?: unknown };
      readonly models?: Record<string, { readonly enabled?: boolean } | undefined>;
      readonly model_order?: readonly string[];
    }
  >;
};

function hasDefaultAdvisorCandidate(
  config: AdvisorSwitchConfigView,
  preset: PresetKey,
): boolean {
  const userProviderIds = [
    ...Object.keys(config.provider ?? {}).filter(
      (id) => id !== MANAGED_MINIMAX_PROVIDER_ID && id !== MINIMAX_API_PROVIDER_ID,
    ),
    ...Object.entries(config.custom_provider ?? {})
      .map(([key, provider]) => ({
        id: `${CUSTOM_PROVIDER_ID_PREFIX}${key}`,
        provider,
      }))
      .filter(
        ({ id, provider }) =>
          !isLegacyManagedMinimaxProvider(id, readCustomProviderBaseUrl(provider)),
      )
      .map(({ id }) => id),
  ];
  if (userProviderIds.some((id) => listRouteModelIds(config, id, preset).length > 0)) {
    return true;
  }
  const managedModels = config.provider?.[MANAGED_MINIMAX_PROVIDER_ID]?.models ?? {};
  return listRouteModelIds(config, MANAGED_MINIMAX_PROVIDER_ID, preset).some(
    (modelId) => managedModels[modelId]?.advisorRecommended === true,
  );
}

export function resolveAdvisorSwitch(
  config: AdvisorSwitchConfigView,
  presetOrRegion?: PresetKey | MavisRegion,
): boolean {
  const explicit = config.advisor?.enabled;
  if (typeof explicit === "boolean") return explicit;
  return hasDefaultAdvisorCandidate(config, toPresetKey(presetOrRegion));
}

export function withEffectiveAdvisor<
  T extends AdvisorSwitchConfigView & { readonly beta?: Partial<BetaConfig> },
>(config: T, presetOrRegion?: PresetKey | MavisRegion): T {
  const enabled =
    isAdvisorReleasedInConfig(config) &&
    resolveAdvisorSwitch(config, presetOrRegion);
  return {
    ...config,
    advisor: {
      ...config.advisor,
      enabled,
    },
  };
}

// ── CLI config parsing ──────────────────────────────────────────

function parseCliConfig(raw: Record<string, unknown>): CliConfig {
  const defaults = DEFAULTS.cli;
  const rawCli = raw.cli;
  if (rawCli == null || typeof rawCli !== "object" || Array.isArray(rawCli)) {
    return { spawn: { ...defaults.spawn } };
  }
  const rawSpawn = (rawCli as Record<string, unknown>).spawn;
  if (
    rawSpawn == null ||
    typeof rawSpawn !== "object" ||
    Array.isArray(rawSpawn)
  ) {
    return { spawn: { ...defaults.spawn } };
  }
  const spawnObj = rawSpawn as Record<string, unknown>;
  return {
    spawn: {
      enabled:
        typeof spawnObj.enabled === "boolean"
          ? spawnObj.enabled
          : defaults.spawn.enabled,
    },
  };
}

// ── Context Management config parsing ───────────────────────────

function parseContextManagementConfig(
  raw: Record<string, unknown>,
): ContextManagementConfig {
  const defaults = DEFAULTS.contextManagement;
  const rawCm = raw.contextManagement;
  if (rawCm == null || typeof rawCm !== "object" || Array.isArray(rawCm)) {
    return {
      disableSystemReminderModels: [...defaults.disableSystemReminderModels],
      cuMaxScreenshotsInContext: defaults.cuMaxScreenshotsInContext,
    };
  }
  const obj = rawCm as Record<string, unknown>;
  const rawList = obj.disableSystemReminderModels;
  const disableSystemReminderModels =
    Array.isArray(rawList) &&
    rawList.every((e) => typeof e === "string" && e.length > 0)
      ? (rawList as string[])
      : [...defaults.disableSystemReminderModels];

  const rawCuMax = obj.cuMaxScreenshotsInContext;
  const cuMaxScreenshotsInContext =
    typeof rawCuMax === "number" && Number.isFinite(rawCuMax) && rawCuMax >= 0
      ? Math.floor(rawCuMax)
      : defaults.cuMaxScreenshotsInContext;

  // Semantic validation (ratio vs. token count) lives with the trigger in
  // @mavis/context-manager; keep numbers so the runtime can warn on bad ones.
  const compactionTriggerAt =
    typeof obj.compactionTriggerAt === "number"
      ? obj.compactionTriggerAt
      : undefined;

  return {
    disableSystemReminderModels,
    cuMaxScreenshotsInContext,
    ...(compactionTriggerAt === undefined ? {} : { compactionTriggerAt }),
  };
}

// ── Agent Runtime config parsing — see ./agent-runtime-config.ts for the
// canonical implementation. Re-exposed here so the public `getConfig()`
// surface keeps a single import point for callers; the helper is the
// source of truth for the `AgentRuntimeFramework` string union and the
// Pi-only runtime selection parser.

// ── Log Retention config parsing ────────────────────────────────

function parseLogRetentionDays(raw: Record<string, unknown>): number {
  const val = raw.logRetentionDays;
  if (typeof val === "number" && val >= 1 && Number.isFinite(val)) {
    return Math.floor(val);
  }
  return DEFAULTS.logRetentionDays;
}

const STORAGE_RETENTION_SETTING_KEYS: readonly StorageRetentionSettingKey[] = [
  "logsDays",
  "turnDiffsDays",
  "backgroundTasksDays",
  "historyMutationReceiptsHours",
  "legacyHistoryDays",
];

export function parseSmartCleanupConfig(raw: Record<string, unknown>): SmartCleanupConfig {
  const obj = raw.smartCleanup;
  if (obj == null || typeof obj !== "object" || Array.isArray(obj)) return {};
  const enabled = Reflect.get(obj, "enabled");
  return typeof enabled === "boolean" ? { enabled } : {};
}

// ── Content Review config parsing ───────────────────────────────

function parseContentReviewConfig(
  raw: Record<string, unknown>,
): { enabled?: boolean; testBaseURL?: string } | undefined {
  const obj = raw.contentReview;
  if (obj == null || typeof obj !== "object" || Array.isArray(obj))
    return undefined;
  const result: { enabled?: boolean; testBaseURL?: string } = {};
  const enabled = Reflect.get(obj, "enabled");
  if (typeof enabled === "boolean") result.enabled = enabled;
  const testBaseURL = Reflect.get(obj, "testBaseURL");
  if (typeof testBaseURL === "string" && testBaseURL.trim()) {
    result.testBaseURL = testBaseURL.trim();
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

// ── MCP tool-search config parsing ──────────────────────────────

function parseMcpToolSearchConfig(
  raw: Record<string, unknown>,
): McpToolSearchConfig | undefined {
  const obj = raw.mcpToolSearch;
  if (obj == null || typeof obj !== "object" || Array.isArray(obj))
    return undefined;

  const result: McpToolSearchConfig = {};

  const enabled = Reflect.get(obj, "enabled");
  if (typeof enabled === "boolean") result.enabled = enabled;

  const systemHint = Reflect.get(obj, "systemHint");
  if (typeof systemHint === "boolean") result.systemHint = systemHint;

  const thresholdPct = Reflect.get(obj, "thresholdPct");
  if (typeof thresholdPct === "number") result.thresholdPct = thresholdPct;

  const minDeferCount = Reflect.get(obj, "minDeferCount");
  if (typeof minDeferCount === "number") result.minDeferCount = minDeferCount;

  const topKDefault = Reflect.get(obj, "topKDefault");
  if (typeof topKDefault === "number") result.topKDefault = topKDefault;

  const topKMax = Reflect.get(obj, "topKMax");
  if (typeof topKMax === "number") result.topKMax = topKMax;

  const maxSchemaTextLen = Reflect.get(obj, "maxSchemaTextLen");
  if (typeof maxSchemaTextLen === "number")
    result.maxSchemaTextLen = maxSchemaTextLen;

  const perServerMaxInlineTools = Reflect.get(obj, "perServerMaxInlineTools");
  if (
    typeof perServerMaxInlineTools === "number" &&
    Number.isFinite(perServerMaxInlineTools)
  ) {
    result.perServerMaxInlineTools = perServerMaxInlineTools;
  }

  const deferExternalToolsOnly = Reflect.get(obj, "deferExternalToolsOnly");
  if (typeof deferExternalToolsOnly === "boolean") {
    result.deferExternalToolsOnly = deferExternalToolsOnly;
  }

  const servers = parseMcpToolSearchServers(Reflect.get(obj, "servers"));
  if (servers) result.servers = servers;

  const modelWhitelist = Reflect.get(obj, "modelWhitelist");
  if (Array.isArray(modelWhitelist)) {
    result.modelWhitelist = modelWhitelist.filter(
      (v): v is string => typeof v === "string",
    );
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

function parseMcpToolSearchServers(
  raw: unknown,
): Record<string, McpServerDisclosureMode> | undefined {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw))
    return undefined;
  const parsed: Record<string, McpServerDisclosureMode> = {};
  for (const [serverName, value] of Object.entries(raw)) {
    const trimmed = serverName.trim();
    if (!trimmed) continue;
    const mode = parseMcpServerDisclosureMode(value);
    if (mode) parsed[trimmed] = mode;
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function parseMcpServerDisclosureMode(
  value: unknown,
): McpServerDisclosureMode | undefined {
  if (value === "inline" || value === "deferred") return value;
  if (typeof value === "boolean") return value ? "deferred" : "inline";
  if (value != null && typeof value === "object" && !Array.isArray(value)) {
    const disclosure = Reflect.get(value, "disclosure");
    if (disclosure === "inline" || disclosure === "deferred") return disclosure;
    const defer = Reflect.get(value, "defer");
    if (typeof defer === "boolean") return defer ? "deferred" : "inline";
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Port resolution — compute the target local runtime port from env / git / defaults
// ---------------------------------------------------------------------------

/**
 * Resolve the target local runtime port.
 *
 * Priority:
 * 0. DISABLE_GIT_AUTO_CONFIG=1 → skip git auto-detection
 * 1. Explicit profile-scoped port (__MAVIS_RUNTIME_PROFILE + __MAVIS_RUNTIME_PORT both set)
 * 2. Git auto-detection (hash-based offset from branch name in mavis repo)
 * 3. __MAVIS_RUNTIME_PORT env var (only when git detection is not active)
 * 4. DEFAULT_PORT (5321)
 *
 * Not cached — env vars and git state can change between calls.
 */
export function resolvePort(): number {
  const explicitPort = getExplicitPortEnv();

  if (shouldUseGitAutoConfig() && !shouldPreferExplicitPort()) {
    const gitInfo = detectGitPortInfo();
    if (gitInfo.autoDetected) {
      return gitInfo.runtimePort;
    }
  }

  return explicitPort ?? DEFAULT_PORT;
}

/**
 * Legacy OpenCode listens on a dedicated offset above the runtime port range.
 * New sessions do not use this; existing daemon callers still compile against it.
 */
export function getOpenCodePort(runtimePort = resolvePort()): number {
  const preferredPort = runtimePort + OPENCODE_PORT_OFFSET;
  if (preferredPort <= MAX_TCP_PORT) {
    return preferredPort;
  }

  const fallbackPort = runtimePort + OPENCODE_FALLBACK_OFFSET;
  if (fallbackPort <= MAX_TCP_PORT) {
    return fallbackPort;
  }

  throw new Error(
    `Cannot allocate an OpenCode sidecar port for runtime port ${String(runtimePort)}; choose a runtime port <= ${String(MAX_TCP_PORT - OPENCODE_FALLBACK_OFFSET)}.`,
  );
}
