/**
 * Public types for the `ncode exec --output-format stream-json` contract (schemaVersion 1).
 *
 * The SDK owns these types so the published package does not depend on CLI internals. A
 * repository contract test keeps them aligned with the events the CLI actually emits.
 */

export type ExecResultStatus = 'succeeded' | 'failed' | 'timeout' | 'cancelled' | 'limit_exceeded';

export type ExecErrorCategory = 'config' | 'runtime' | 'internal';

export interface ExecError {
  readonly category: ExecErrorCategory;
  readonly code?: string;
  readonly message: string;
  readonly retryable?: boolean;
}

export interface ModelIdentity {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly providerSource?: string;
  readonly providerKind?: string;
  readonly protocol?: string;
}

/**
 * Token usage. `totalTokens` is input, output, cache read and cache write tokens when
 * `usageTotalIncludesCacheRead` is `true`; earlier versions left the cache buckets out of it.
 * `reasoningTokens` is already part of `outputTokens`.
 */
export interface Usage {
  readonly totalTokens?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export type UsageSource = 'completed_responses' | 'analytics_fallback' | 'unavailable';

/** Final result of one `ncode exec` run (`exec.completed.result`). */
export interface ExecResult {
  readonly schemaVersion: 1;
  readonly type: 'exec.result';
  readonly runId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: ExecResultStatus;
  /** Final answer. Phase 1 does not support output schemas, so this is a string when present. */
  readonly output?: unknown;
  readonly error?: ExecError;
  readonly model?: ModelIdentity;
  readonly usage?: Usage;
  readonly usageSource?: UsageSource;
  readonly usageIncomplete?: boolean;
  /** `true` when `usage.totalTokens` includes cache read and cache write tokens. */
  readonly usageTotalIncludesCacheRead?: boolean;
  readonly durationMs: number;
}

/**
 * Raw tool call snapshot forwarded from the Runtime.
 *
 * @experimental `status` matches the CLI (`string | number`; often an internal numeric enum) and
 * `input` / `output` are tool-specific structures. Neither is covered by the SDK compatibility
 * promise.
 */
export interface RawToolCall {
  readonly id?: string;
  readonly name?: string;
  readonly status?: string | number;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly durationMs?: number;
  readonly [key: string]: unknown;
}

export type ExecItemType = 'agent_message' | 'reasoning' | 'tool_call';

/** Item payload carried by `item.*` events exactly as the CLI emits it. */
export interface ExecItem {
  readonly id: string;
  readonly type: ExecItemType;
  /** Full text, present on `item.completed` for messages and reasoning. */
  readonly content?: string;
  /** Incremental text, present on `item.started` / `item.updated` for messages and reasoning. */
  readonly contentDelta?: string;
  /** @experimental See {@link RawToolCall}. */
  readonly toolCall?: RawToolCall;
}

interface ThreadEventBase {
  readonly schemaVersion: 1;
  readonly sequence: number;
  readonly timestampMs: number;
  readonly runId: string;
  readonly sessionId: string;
  readonly turnId: string;
}

export type ExecStartedEvent = ThreadEventBase & { readonly type: 'exec.started' };
export type SessionStartedEvent = ThreadEventBase & {
  readonly type: 'session.started' | 'session.resumed';
};
export type TurnStartedEvent = ThreadEventBase & { readonly type: 'turn.started' };
export type ItemEvent = ThreadEventBase & {
  readonly type: 'item.started' | 'item.updated' | 'item.completed';
  readonly item: ExecItem;
};
export type TurnCompletedEvent = ThreadEventBase & {
  readonly type: 'turn.completed';
  readonly model?: ModelIdentity;
  readonly usage?: Usage;
  readonly usageSource?: UsageSource;
  readonly usageIncomplete?: boolean;
  /** `true` when `usage.totalTokens` includes cache read and cache write tokens. */
  readonly usageTotalIncludesCacheRead?: boolean;
  readonly durationMs: number;
};
export type TurnFailedEvent = ThreadEventBase & {
  readonly type: 'turn.failed';
  readonly status: Exclude<ExecResultStatus, 'succeeded'>;
  readonly error?: ExecError;
  readonly durationMs: number;
};
export type ExecCompletedEvent = ThreadEventBase & {
  readonly type: 'exec.completed';
  readonly result: ExecResult;
};

/**
 * Events yielded by `runStreamed()`, unchanged from the CLI stream.
 *
 * Event types added by newer CLI versions are passed through at runtime as well; keep a
 * `default` branch when switching on `event.type`.
 */
export type ThreadEvent =
  | ExecStartedEvent
  | SessionStartedEvent
  | TurnStartedEvent
  | ItemEvent
  | TurnCompletedEvent
  | TurnFailedEvent
  | ExecCompletedEvent;

interface ThreadItemBase {
  readonly id: string;
  /** True when the run ended before the CLI sent `item.completed` for this item. */
  readonly incomplete?: true;
}

export interface AgentMessageItem extends ThreadItemBase {
  readonly type: 'agent_message';
  readonly text: string;
}

export interface ReasoningItem extends ThreadItemBase {
  readonly type: 'reasoning';
  readonly text: string;
}

export interface ToolCallItem extends ThreadItemBase {
  readonly type: 'tool_call';
  /** @experimental See {@link RawToolCall}. */
  readonly toolCall: RawToolCall;
}

/** SDK-normalized item, merged by `id` across all `item.*` events of one Turn. */
export type ThreadItem = AgentMessageItem | ReasoningItem | ToolCallItem;

/** Result of a successful `thread.run()`. */
export interface Turn {
  readonly status: 'succeeded';
  readonly finalResponse: string;
  readonly items: ThreadItem[];
  readonly usage?: Usage;
  readonly model?: ModelIdentity;
  readonly sessionId: string;
  readonly turnId: string;
  readonly durationMs: number;
  readonly result: ExecResult;
}

export type PermissionPolicy = 'smart' | 'full' | 'off';
export type ContextMode = 'full' | 'core' | 'mini' | 'lightweight';
export type PromptTier = ContextMode;
export type PromptMode = 'tui' | 'coding' | 'work';
export type ContextPreset = 'standard' | 'guarded' | 'distilled';
export type ContextStrategyPreset = 'raw' | 'graph' | 'fold' | 'tail';
export type StageTrackingMode = 'off' | 'track' | 'steer';
export type ToolOutputAdmissionMode = 'raw' | 'stub' | 'filter';
export type WorkerCompactionStrategy =
  | 'wire_verbatim'
  | 'structured_graph'
  | 'structured_fold'
  | 'structured_tail'
  | 'off';
export type ThinkerCompactionStrategy = 'wire_verbatim' | 'hybrid_rollover' | 'off';
export type StrategyEffortLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type AdvisorSessionMode = 'off' | 'tool' | 'verify' | 'proactive' | 'guarded' | 'adaptive';
export type AdvisorStreamSource = 'auto' | 'worker' | 'thinker_raw' | 'evidence';
export type AdvisorPlanStyle = 'standard' | 'conditional';

export interface NcodeOptions {
  /** Explicit `ncode` executable or JS entry. Skips package and PATH lookup. */
  readonly bin?: string;
  /**
   * Search `process.cwd()` for the CLI: `@niwa-labs/ncode` from that directory's `package.json`,
   * then `node_modules/.bin/ncode` walking up through parent directories. Both steps run before
   * `PATH`. Default `false`. Leave this off when the working directory is an untrusted checkout
   * (for example CI); pass `bin` or use a CLI installed next to the SDK or on `PATH`.
   */
  readonly resolveFromCwd?: boolean;
  /** Data directory for Sessions and config; passed to the CLI as `MINIMAX_DATA_DIR`. */
  readonly dataDir?: string;
  /** Child process environment. Replaces `process.env` when provided. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Runtime config file, passed as `--config`. */
  readonly configPath?: string;
}

export interface ThreadOptions {
  /** Workspace directory, passed as `--cwd`. Defaults to the host process cwd. */
  readonly cwd?: string;
  /** Model as `provider/model`, for example `minimax/MiniMax-M3`. */
  readonly model?: string;
  readonly effort?: string;
  readonly permission?: PermissionPolicy;
  /** Task mode (`--mode`), e.g. `default`, `build`, `deep`, `explore`, `fast`, or a custom mode from `modes:`. Applies to a new Thread. */
  readonly mode?: string;
  /** System prompt tier (`--prompt`) for a new Thread: `full`, `core`, `mini`, or `lightweight`. Non-full tiers cannot be used with `resumeThread`. */
  readonly prompt?: PromptTier;
  readonly promptMode?: PromptMode;
  /** High-level context & runtime safety preset (`--context-preset`): `standard`, `guarded`, or `distilled`. Explicit flags override preset defaults. */
  readonly contextPreset?: ContextPreset;
  /** Context compression strategy (`--context-mode`): `raw`, `graph`, `fold`, or `tail`. */
  readonly contextMode?: ContextStrategyPreset;
  /** Companion stage progress & steering (`--stages`): `off`, `track`, or `steer`. */
  readonly stages?: StageTrackingMode;
  /** Worker context compaction strategy (`--compaction`). */
  readonly compaction?: WorkerCompactionStrategy;
  /** Companion Thinker self-compaction strategy (`--thinker-compaction`). */
  readonly thinkerCompaction?: ThinkerCompactionStrategy;
  /** Companion Thinker model (`--thinker-model`): `provider/model` or `same`. */
  readonly thinkerModel?: string;
  /** Companion Thinker reasoning effort (`--thinker-effort`). */
  readonly thinkerEffort?: StrategyEffortLevel;
  /** Optional advisor model reviewing companion Thinker plans and turn folds (`--thinker-advisor`): `provider/model` or `off`. */
  readonly thinkerAdvisor?: string;
  /** Reasoning effort for the Thinker Advisor (`--thinker-advisor-effort`). */
  readonly thinkerAdvisorEffort?: StrategyEffortLevel;
  /** Session advisor model (`--advisor`): `provider/model` or `off`. */
  readonly advisor?: string;
  /** Session advisor consultation mode (`--advisor-mode`): `off`, `tool`, `proactive`, `guarded`, or `adaptive`. */
  readonly advisorMode?: AdvisorSessionMode;
  /** Session advisor reasoning effort (`--advisor-effort`). */
  readonly advisorEffort?: StrategyEffortLevel;
  /** Stream inspected by the Advisor (`--advisor-source`): `auto`, `worker`, `thinker_raw`, or `evidence`. */
  readonly advisorSource?: AdvisorStreamSource;
  /** Proactive advisor review interval in assistant steps (`--advisor-every-steps`, 1..1000). */
  readonly advisorEverySteps?: number;
  /** Minimum worker steps between advisor consultations in `guarded`/`adaptive` modes (`--advisor-cooldown-steps`, 0..1000). */
  readonly advisorCooldownSteps?: number;
  /** Commit-horizon step threshold for off-thread evidence advisor (`--advisor-horizon-steps`, 0..1000). */
  readonly advisorHorizonSteps?: number;
  /** Evidence advisor output style (`--advisor-plan-style`): `standard` or `conditional`. */
  readonly advisorPlanStyle?: AdvisorPlanStyle;
  /** Maximum counted off-thread advisor consultations per Session (`--advisor-max-calls`, 1..100). */
  readonly advisorMaxCalls?: number;
  /** Enable structural repeat/oscillation guard, zlib stream breaker, and [budget] footer (`--structural-guards`, or `--no-structural-guards` when `false`). */
  readonly structuralGuards?: boolean;
  /** Enable or disable proactive background compaction ahead of the hard threshold (`--proactive-compaction` / `--no-proactive-compaction`). Defaults off in headless/SDK runs. */
  readonly proactiveCompaction?: boolean;
  /** Tool-result admission policy (`--tool-output-mode`): `raw`, `stub`, or `filter`. */
  readonly toolOutputMode?: ToolOutputAdmissionMode;
  /** Minimum tool-result text bytes before admitting a stub or semantic filter (`--tool-output-min-bytes`, 256..1048576). */
  readonly toolOutputMinBytes?: number;
  /** Model for semantic tool-output filtering when `toolOutputMode` is `filter` (`--tool-output-filter-model`, `provider/model`). */
  readonly toolOutputFilterModel?: string;
  /** Reasoning effort for semantic tool-output filtering (`--tool-output-filter-effort`). */
  readonly toolOutputFilterEffort?: StrategyEffortLevel;
  /** Replaces the main Agent identity prompt for each Turn. */
  readonly systemPrompt?: string;
  /** Appended after the main Agent identity prompt for each Turn. */
  readonly appendSystemPrompt?: string;
}

export interface RunOptions {
  /** Files attached to this Turn (`--file`). Relative paths resolve against `cwd`. */
  readonly files?: readonly string[];
  readonly signal?: AbortSignal;
  /** Run timeout handled by the CLI (`--timeout <n>ms`). */
  readonly timeoutMs?: number;
  /** Maximum assistant steps (`--max-steps`). */
  readonly maxSteps?: number;
}

export interface StreamedTurn {
  readonly events: AsyncGenerator<ThreadEvent, void, undefined>;
}
