import { isLegacyManagedMinimaxProvider } from "@mavis/config";
import {
  normalizeDangerousCommandGateEnabled,
  normalizeTuiPermissionMode,
  type TuiPermissionMode,
} from "../../application/permission-mode.js";
import {
  normalizeTuiSandboxFilesystemMode,
  type TuiSandboxFilesystemMode,
} from "../../application/sandbox-mode.js";
import type {
  TuiAccountStatus,
  TuiAccountStatusOptions,
  TuiActiveRunSnapshot,
  TuiAdvisor,
  TuiAdvisorSelection,
  TuiCompactionResult,
  TuiContextSnapshotResponse,
  TuiInstructionSource,
  TuiMcpAuthClearResult,
  TuiMcpAuthOutcome,
  TuiMcpAuthScope,
  TuiMcpAuthStartResult,
  TuiMcpAuthStateView,
  TuiMcpAuthTarget,
  TuiMcpServer,
  TuiProjectMcpApproveInput,
  TuiProjectMcpPreview,
  TuiProjectMcpRevokeInput,
  TuiModel,
  TuiModelSelection,
  TuiRuntimeDiagnostics,
  TuiSessionUsage,
  TuiSessionUsageSummary,
  TuiSkillList,
} from "../port.js";
import type { TuiRuntimeAccessContext } from "./access-context.js";
import type {
  McodeCreateProviderInput,
  McodeCodexOAuthStartResult,
  McodeCodexOAuthLoginOptions,
  McodeCodexOAuthStatus,
  McodeMiniMaxModelSource,
  McodeProviderTemplate,
  McodeProviderTestResult,
  McodeRuntimeProviderView,
  McodeSaveProviderCandidateInput,
  McodeSaveProviderCandidateResult,
  McodeUpdateProviderInput,
} from "../../provider/contract.js";
import {
  normalizeAccountStatus,
  normalizeRuntimeDiagnostics,
} from "./normalizers.js";
import { projectTuiContextSnapshot } from "../projections/context-snapshot.js";

export class TuiProductAccess {
  constructor(
    private readonly context: TuiRuntimeAccessContext,
    private readonly defaultAgentName: string,
    private readonly workspaceDir?: string,
  ) {}

  async getAccountStatus(
    sessionId?: string,
    options?: TuiAccountStatusOptions,
  ): Promise<TuiAccountStatus> {
    return normalizeAccountStatus(
      await this.context.service("runtime.account").getAccountStatus({
        ...(sessionId ? { sessionId } : {}),
        ...(options?.model
          ? { model: `${options.model.providerId}/${options.model.modelId}` }
          : {}),
      }),
    );
  }

  async getRuntimeDiagnostics(): Promise<TuiRuntimeDiagnostics> {
    return normalizeRuntimeDiagnostics(
      await this.context.service("runtime.diagnostics").getRuntimeDiagnostics(),
    );
  }

  getInstructionSources(
    workspaceDir: string,
  ): Promise<readonly TuiInstructionSource[]> {
    return this.context
      .service("runtime.instructions")
      .getInstructionSources({ workspaceDir });
  }

  async getPermissionMode(): Promise<TuiPermissionMode | undefined> {
    return normalizeTuiPermissionMode(
      await this.context.service("config.permission.read").getPermissionMode(),
    );
  }

  async setPermissionMode(mode: TuiPermissionMode): Promise<TuiPermissionMode> {
    return (
      normalizeTuiPermissionMode(
        await this.context
          .service("config.permission.write")
          .setPermissionMode({ mode }),
      ) ?? mode
    );
  }

  /**
   * The runtime owns this setting, not the TUI: an `undefined` read means the
   * host does not expose it, and the UI reports that instead of implying the
   * guard is on or off.
   */
  async getDangerousCommandGateEnabled(): Promise<boolean | undefined> {
    return normalizeDangerousCommandGateEnabled(
      await this.context
        .service("config.permission.read")
        .getDangerousCommandGateEnabled(),
    );
  }

  async setDangerousCommandGateEnabled(enabled: boolean): Promise<boolean> {
    return (
      normalizeDangerousCommandGateEnabled(
        await this.context
          .service("config.permission.write")
          .setDangerousCommandGateEnabled({ enabled }),
      ) ?? enabled
    );
  }

  /** Undefined when this Runtime cannot read the switch. */
  async getPromptSuggestionEnabled(): Promise<boolean | undefined> {
    return this.context.service('config.prompt-suggestion.read').getPromptSuggestionEnabled();
  }

  /** Undefined when this Runtime cannot persist the switch. */
  async setPromptSuggestionEnabled(enabled: boolean): Promise<boolean | undefined> {
    return this.context
      .service('config.prompt-suggestion.write')
      .setPromptSuggestionEnabled(enabled);
  }

  /** Undefined when this Runtime cannot read the switch. */
  async getAdvisorEnabled(): Promise<boolean | undefined> {
    return this.context.service('config.advisor.read').getAdvisorEnabled();
  }

  /** Undefined when this Runtime cannot persist the switch. */
  async setAdvisorEnabled(enabled: boolean): Promise<boolean | undefined> {
    return this.context.service('config.advisor.write').setAdvisorEnabled(enabled);
  }

  /** Undefined when this Runtime cannot read the switch. */
  async getPtcEnabled(): Promise<boolean | undefined> {
    return this.context.service('config.ptc.read').getPtcEnabled();
  }

  /** Undefined when this Runtime cannot persist the switch. */
  async setPtcEnabled(enabled: boolean): Promise<boolean | undefined> {
    return this.context.service('config.ptc.write').setPtcEnabled(enabled);
  }

  /**
   * The runtime owns the sandbox level, not the TUI: an `undefined` read means
   * the host runs no sandbox, and the UI reports that instead of implying a
   * filesystem policy that is not being enforced.
   */
  async getSandboxFilesystemMode(): Promise<TuiSandboxFilesystemMode | undefined> {
    return normalizeTuiSandboxFilesystemMode(
      await this.context
        .service('config.permission.read')
        .getSandboxFilesystemMode(),
    );
  }

  async setSandboxFilesystemMode(
    mode: TuiSandboxFilesystemMode,
  ): Promise<TuiSandboxFilesystemMode> {
    return (
      normalizeTuiSandboxFilesystemMode(
        await this.context
          .service("config.permission.write")
          .setSandboxFilesystemMode({ mode }),
      ) ?? mode
    );
  }

  async listModels(sessionId?: string): Promise<TuiModel[]> {
    const service = this.context.service("model.list");
    const request = { ...(sessionId ? { sessionId } : {}) };
    return (await service.listModels(request)).map(projectTuiModelCatalogEntry);
  }

  async selectModel(
    model: TuiModelSelection,
    sessionId?: string,
  ): Promise<boolean> {
    const service = this.context.service("model.select");
    const request = modelRequest(model);
    if (!sessionId) return service.selectModel(request);

    const savedAsDefault = await service.selectModel(request);
    if (!savedAsDefault) return false;
    return this.selectSessionModel(model, sessionId);
  }

  setModelFavorite(
    model: TuiModelSelection,
    favorite: boolean,
  ): Promise<boolean> {
    return this.context.service("model.favorite").setModelFavorite({
      providerId: model.providerId,
      modelId: model.modelId,
      favorite,
    });
  }

  selectSessionModel(
    model: TuiModelSelection,
    sessionId: string,
  ): Promise<boolean> {
    return this.context.service("model.select").selectModel({
      ...modelRequest(model),
      sessionId,
    });
  }

  getAdvisor(sessionId?: string): Promise<TuiAdvisor> {
    return this.context
      .service('model.advisor.read')
      .getAdvisor({ ...(sessionId ? { sessionId } : {}) });
  }

  /** Same order as `selectModel`: the default first, so a rejected default leaves the Session alone. */
  async selectAdvisor(selection: TuiAdvisorSelection, sessionId?: string): Promise<TuiAdvisor> {
    const saved = await this.context
      .service('model.advisor.select')
      .selectAdvisor(advisorRequest(selection));
    if (!sessionId) return saved;
    return this.selectSessionAdvisor(selection, sessionId);
  }

  selectSessionAdvisor(selection: TuiAdvisorSelection, sessionId: string): Promise<TuiAdvisor> {
    return this.context.service('model.advisor.select').selectAdvisor({
      ...advisorRequest(selection),
      sessionId,
    });
  }

  async listUserModelProviders(): Promise<readonly McodeRuntimeProviderView[]> {
    const providers = (await this.context
      .service("provider.list")
      .listUserModelProviders()) as unknown as readonly McodeRuntimeProviderView[];
    return providers.filter(
      (provider) =>
        !isLegacyManagedMinimaxProvider(provider.providerId, provider.baseUrl),
    );
  }

  async listProviderPresets(): Promise<readonly McodeProviderTemplate[]> {
    return (await this.context
      .service("provider.presets")
      .listProviderPresets()) as readonly McodeProviderTemplate[];
  }

  async getCodexOAuthStatus(): Promise<McodeCodexOAuthStatus> {
    return (await this.context
      .service("provider.codex-oauth.status")
      .getCodexOAuthStatus()) as McodeCodexOAuthStatus;
  }

  async startCodexOAuthLogin(
    options?: McodeCodexOAuthLoginOptions,
  ): Promise<McodeCodexOAuthStartResult> {
    return (await this.context
      .service("provider.codex-oauth.start")
      .startCodexOAuthLogin(options)) as McodeCodexOAuthStartResult;
  }

  async cancelCodexOAuthLogin(loginId: string): Promise<McodeCodexOAuthStatus> {
    return (await this.context
      .service("provider.codex-oauth.cancel")
      .cancelCodexOAuthLogin(loginId)) as McodeCodexOAuthStatus;
  }

  async getMiniMaxApiKeyStatus(): Promise<{
    readonly hasApiKey: boolean;
    readonly maskedApiKey?: string;
    readonly cachedStatus?: McodeProviderTestResult["status"];
  }> {
    return (await this.context
      .service("provider.minimax.status")
      .getMiniMaxApiKeyStatus()) as {
      hasApiKey: boolean;
      maskedApiKey?: string;
      cachedStatus?: McodeProviderTestResult["status"];
    };
  }

  getMiniMaxModelSource(): Promise<McodeMiniMaxModelSource> {
    return this.context
      .service("provider.minimax.source")
      .getMiniMaxModelSource();
  }

  setMiniMaxModelSource(
    source: McodeMiniMaxModelSource,
  ): Promise<McodeMiniMaxModelSource> {
    return this.context
      .service("provider.minimax.source")
      .setMiniMaxModelSource({ source });
  }

  async upsertMiniMaxApiKey(input: {
    readonly apiKey: string;
    readonly saveAndUse?: boolean;
  }): Promise<void> {
    await this.context
      .service("provider.minimax.upsert")
      .upsertMiniMaxApiKey(input);
  }

  async createUserModelProvider(
    input: McodeCreateProviderInput,
  ): Promise<void> {
    await this.context.service("provider.create").createUserModelProvider({
      ...input,
      models: [...input.models],
    });
  }

  discoverUserModelsCandidate(
    input: import("../../provider/contract.js").McodeDiscoverProviderModelsInput,
  ) {
    return this.context
      .service("provider.discover")
      .discoverUserModelsCandidate(input);
  }

  async saveUserModelProviderCandidate({
    modelId,
    saveAndUse,
    skipConnectionTest,
    ...candidate
  }: McodeSaveProviderCandidateInput): Promise<McodeSaveProviderCandidateResult> {
    return (await this.context
      .service("provider.save-candidate")
      .saveUserModelProviderCandidate({
        candidate: {
          ...candidate,
          ...(candidate.apiKeys
            ? { apiKeys: candidate.apiKeys.map((entry) => ({ ...entry })) }
            : {}),
          ...(candidate.models
            ? { models: candidate.models.map((model) => ({ ...model })) }
            : {}),
        },
        modelId,
        ...(skipConnectionTest !== undefined ? { skipConnectionTest } : {}),
        ...(saveAndUse !== undefined ? { saveAndUse } : {}),
      })) as McodeSaveProviderCandidateResult;
  }

  async updateUserModelProvider(
    input: McodeUpdateProviderInput,
  ): Promise<void> {
    await this.context.service("provider.update").updateUserModelProvider({
      ...input,
      ...(input.models ? { models: [...input.models] } : {}),
    });
  }

  async deleteUserModelProvider(providerId: string): Promise<void> {
    await this.context
      .service("provider.delete")
      .deleteUserModelProvider({ providerId });
  }

  async testUserModelProvider(
    providerId: string,
  ): Promise<McodeProviderTestResult> {
    return (await this.context
      .service("provider.test")
      .testUserModelProvider({ providerId })) as McodeProviderTestResult;
  }

  async testUserModel(
    providerId: string,
    modelId: string,
  ): Promise<McodeProviderTestResult> {
    return (await this.context
      .service("provider.test-model")
      .testUserModel({ providerId, modelId })) as McodeProviderTestResult;
  }

  async testUserModelApiKey(
    input: import("../../provider/contract.js").McodeTestProviderApiKeyInput,
  ): Promise<import("../../provider/contract.js").McodeProviderApiKeyProbeResult> {
    return await this.context.service("provider.test-api-key").testUserModelApiKey({
      candidate: {
        ...input.candidate,
        ...(input.candidate.apiKeys
          ? { apiKeys: input.candidate.apiKeys.map((entry) => ({ ...entry })) }
          : {}),
        ...(input.candidate.models
          ? { models: input.candidate.models.map((model) => ({ ...model })) }
          : {}),
      },
      keyIndex: input.keyIndex,
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
    });
  }

  async unrestUserModelApiKey(
    providerId: string,
    keyId: string,
  ): Promise<import("../../provider/contract.js").McodeProviderApiKey> {
    return await this.context
      .service("provider.unrest-api-key")
      .unrestUserModelApiKey({ providerId, keyId });
  }

  async getSessionUsage(sessionId: string): Promise<TuiSessionUsage> {
    const response = await this.context
      .service("session.usage")
      .getSessionUsage({ id: sessionId });
    const extended = response as typeof response & {
      readonly bySource?: TuiSessionUsage["bySource"];
      readonly totalWithBuiltins?: TuiSessionUsage["totalWithBuiltins"];
    };
    return {
      summary: response.summary,
      rows: response.rows,
      ...(extended.bySource ? { bySource: extended.bySource } : {}),
      ...(extended.totalWithBuiltins ? { totalWithBuiltins: extended.totalWithBuiltins } : {}),
    } as TuiSessionUsage;
  }

  async getSessionUsageSummary(
    sessionId: string,
  ): Promise<TuiSessionUsageSummary> {
    return (await this.context
      .service("session.usage-summary")
      .getSessionUsageSummary({ id: sessionId })) as TuiSessionUsageSummary;
  }

  async getSessionCacheWarmingStatus(sessionId: string): Promise<string | undefined> {
    return this.context
      .service("session.cache-warming-status")
      .getSessionCacheWarmingStatus(sessionId);
  }

  async requestCompaction(
    sessionId: string,
    agentName = this.defaultAgentName,
    customInstructions?: string,
    reason = 'ui_request',
  ): Promise<TuiCompactionResult> {
    const response = await this.context.service('session.compaction').requestCompaction({
      name: agentName,
      id: sessionId,
      reason,
      ...(customInstructions ? { customInstructions } : {}),
    });
    return {
      ...response,
      ...(response.tokensBefore !== undefined
        ? { tokensBefore: Number(response.tokensBefore) }
        : {}),
      ...(response.tokensAfter !== undefined
        ? { tokensAfter: Number(response.tokensAfter) }
        : {}),
    };
  }

  async getContextSnapshot(
    sessionId: string,
  ): Promise<TuiContextSnapshotResponse> {
    const service = this.context.service("session.context-snapshot");
    const [sessionResponse, messagesResponse, models, strategy, advisorConfig, compactionBuffer] = await Promise.all([
      service.getSession({ id: sessionId }),
      service.getMessages({ id: sessionId, limit: 80 }),
      service.listModels({ sessionId }) as Promise<readonly TuiModel[]>,
      typeof service.getSessionContextStrategy === "function"
        ? (
            service.getSessionContextStrategy(sessionId) as Promise<
              TuiContextSnapshotResponse["strategy"]
            >
          ).catch(() => undefined)
        : Promise.resolve(undefined),
      typeof service.getAdvisor === "function"
        ? service.getAdvisor({ sessionId }).catch(() => undefined)
        : Promise.resolve(undefined),
      typeof service.getCompactionBuffer === "function"
        ? (
            service.getCompactionBuffer(sessionId) as Promise<
              TuiContextSnapshotResponse["compactionBuffer"]
            >
          ).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);
    const session = sessionResponse.session;
    if (!session)
      throw new Error(`Runtime did not return Session ${sessionId}.`);
    const selected = models.find((model) => model.selected === true);
    const model =
      selected &&
      (selected.providerId !== session.model?.providerId ||
        selected.modelId !== session.model?.modelId)
        ? selected
        : session.model
          ? {
              ...session.model,
              ...(session.model.contextLimit === undefined && selected?.contextLimit !== undefined
                ? { contextLimit: selected.contextLimit }
                : {}),
            }
          : selected;
    return projectTuiContextSnapshot({
      messages: messagesResponse.messages ?? [],
      active: session.status?.statusType === 1,
      model,
      ...(strategy ? { strategy } : {}),
      ...(advisorConfig ? { advisorConfig } : {}),
      ...(compactionBuffer ? { compactionBuffer } : {}),
    });
  }

  async getActiveRun(sessionId: string): Promise<TuiActiveRunSnapshot> {
    const service = this.context.service("session.active-run");
    const sessionResponse = await service.getSession({ id: sessionId });
    const session = sessionResponse.session;
    if (!session)
      throw new Error(`Runtime did not return Session ${sessionId}.`);
    const started = session.status?.statusType === 1;
    const [activeTurn, permissions, questionnaire] = started
      ? await Promise.all([
          service.getActiveTurn(sessionId),
          service.listPendingPermissions({}),
          service.getPendingQuestionnaire({
            name: session.agentName ?? this.defaultAgentName,
            sessionId,
          }),
        ])
      : [undefined, { requests: [] }, {}];
    const hasPendingPermission = (permissions.requests ?? []).some(
      (request) => request.sessionId === sessionId,
    );
    const hasPendingQuestionnaire = questionnaire.request !== undefined;
    const decisionBlocked =
      started && (hasPendingPermission || hasPendingQuestionnaire);
    const pendingDecision = decisionBlocked
      ? hasPendingPermission
        ? ("permission" as const)
        : ("questionnaire" as const)
      : undefined;
    const turnId = activeTurn?.turnId;
    const steerable =
      started &&
      !decisionBlocked &&
      activeTurn?.busyReason === "turn" &&
      activeTurn.locallyOwned;
    return {
      schemaVersion: 1,
      sessionId,
      state: started
        ? decisionBlocked
          ? "decision-blocked"
          : "running"
        : session.status?.statusType === 2 || session.status?.statusType === 3
          ? "terminal"
          : "idle",
      ...(pendingDecision ? { pendingDecision } : {}),
      ...(turnId ? { turnId } : {}),
      ...(started && activeTurn?.ownedByOtherRuntime
        ? { runningElsewhere: true }
        : {}),
      actions: { steer: steerable },
    };
  }

  async listSkills(
    agentName = this.defaultAgentName,
    keyword?: string,
    workspaceDir = this.workspaceDir,
  ): Promise<TuiSkillList> {
    const service = this.context.service("skill.list");
    const result = await service.listRuntimeSkills({
      agentName,
      ...(workspaceDir ? { workspaceDir } : {}),
      includePluginSkills: true,
    });
    const skills = filterTuiSkills(result.skills ?? [], keyword);
    return { skills, hasMore: false };
  }

  async listManageableSkills(
    agentName = this.defaultAgentName,
    keyword?: string,
    workspaceDir = this.workspaceDir,
  ): Promise<TuiSkillList> {
    const service = this.context.service("skill.list");
    const [standaloneResult, runtimeResult] = await Promise.allSettled([
      paginateManageableStandaloneSkills(service, agentName, workspaceDir),
      service.listRuntimeSkills({
        agentName,
        ...(workspaceDir ? { workspaceDir } : {}),
        includePluginSkills: true,
      }),
    ]);
    if (standaloneResult.status === "rejected" && runtimeResult.status === "rejected") {
      throw standaloneResult.reason;
    }
    const standalone =
      standaloneResult.status === "fulfilled"
        ? standaloneResult.value
        : { skills: [] as NonNullable<TuiSkillList["skills"]>, hasMore: false };
    const runtimeSkills =
      runtimeResult.status === "fulfilled" ? (runtimeResult.value.skills ?? []) : [];
    const seen = new Set(
      standalone.skills.map((skill) => skill.name.trim().toLocaleLowerCase()),
    );
    const pluginSkills = runtimeSkills
      .filter((skill) => skill.sourceKind === "plugin")
      .filter((skill) => {
        const key = skill.name.trim().toLocaleLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((skill) => ({
        ...skill,
        sourceKind: "plugin",
        pluginManaged: true as const,
      }));
    const merged = [...standalone.skills, ...pluginSkills];
    return {
      skills: filterTuiSkills(merged, keyword),
      hasMore: standalone.hasMore,
    };
  }

  setSkillEnabled(
    input: {
      readonly skillName: string;
      readonly locationUri?: string;
      readonly agentName?: string;
      readonly workspaceDir?: string;
    },
    enabled: boolean,
  ): Promise<{ readonly ok: true; readonly name: string; readonly enabled: boolean } | undefined> {
    const workspaceDir = input.workspaceDir ?? this.workspaceDir;
    return this.context.service("skill.setEnabled").setSkillEnabled(
      {
        skillName: input.skillName,
        ...(input.locationUri ? { locationUri: input.locationUri } : {}),
        ...(input.agentName ? { agentName: input.agentName } : {}),
        ...(workspaceDir ? { workspaceDir } : {}),
      },
      enabled,
    );
  }

  inspectProjectMcp(
    sessionId: string,
  ): Promise<TuiProjectMcpPreview | undefined> {
    return this.context
      .service("mcp.project.inspect")
      .inspectProjectMcp(sessionId);
  }
  async inspectProjectMcpByWorkspace(
    workspaceRoot: string,
  ): Promise<TuiProjectMcpPreview | undefined> {
    const service = this.context.service("mcp.project.inspect-workspace");
    if (typeof service.inspectProjectMcpByWorkspace !== "function") return undefined;
    try {
      return await service.inspectProjectMcpByWorkspace(workspaceRoot);
    } catch (error) {
      if (isMethodNotAllowedError(error)) return undefined;
      throw error;
    }
  }
  async approveProjectMcp(
    input: TuiProjectMcpApproveInput,
  ): Promise<TuiProjectMcpPreview> {
    const service = this.context.service("mcp.project.approve");
    if (typeof service.approveProjectMcp !== "function") {
      throw new Error("Project MCP approval requires restarting the local daemon (ncode daemon restart).");
    }
    try {
      return await service.approveProjectMcp(input);
    } catch (error) {
      if (isMethodNotAllowedError(error)) {
        throw new Error("Project MCP approval requires restarting the local daemon (ncode daemon restart).");
      }
      throw error;
    }
  }
  async revokeProjectMcp(
    input: TuiProjectMcpRevokeInput,
  ): Promise<TuiProjectMcpPreview> {
    const service = this.context.service("mcp.project.revoke");
    if (typeof service.revokeProjectMcp !== "function") {
      throw new Error("Project MCP approval requires restarting the local daemon (ncode daemon restart).");
    }
    try {
      return await service.revokeProjectMcp(input);
    } catch (error) {
      if (isMethodNotAllowedError(error)) {
        throw new Error("Project MCP approval requires restarting the local daemon (ncode daemon restart).");
      }
      throw error;
    }
  }
  async listMcpServers(
    keyword?: string,
    sessionId?: string,
  ): Promise<TuiMcpServer[]> {
    const request = {
      ...(keyword ? { keyword } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    const result = await this.context
      .service("mcp.list")
      .listMcpServers(request);
    return result.servers as TuiMcpServer[];
  }
  async listMcpAuthStates(scope: TuiMcpAuthScope = {}): Promise<TuiMcpAuthStateView[]> {
    const result = await this.context.service('mcp.auth.list').listMcpAuthStates(scope);
    return result.states;
  }
  startMcpAuth(
    target: TuiMcpAuthTarget,
    options: { readonly force?: boolean } = {},
  ): Promise<TuiMcpAuthStartResult> {
    return this.context
      .service('mcp.auth.start')
      .startMcpAuth(target, options.force ? { force: true } : {});
  }
  cancelMcpAuth(attemptId: string): Promise<boolean> {
    return this.context.service('mcp.auth.cancel').cancelMcpAuth(attemptId);
  }
  completeMcpAuth(attemptId: string, callbackUrl: string): Promise<TuiMcpAuthOutcome> {
    return this.context.service('mcp.auth.complete').completeMcpAuth(attemptId, callbackUrl);
  }
  clearMcpAuth(target: TuiMcpAuthTarget): Promise<TuiMcpAuthClearResult> {
    return this.context.service('mcp.auth.clear').clearMcpAuth(target);
  }
  setMcpUserClientSecret(serverName: string, secret: string | undefined): Promise<boolean> {
    return this.context
      .service('mcp.auth.client-secret')
      .setMcpUserClientSecret(serverName, secret);
  }
}

function modelRequest(model: TuiModelSelection): {
  providerId: string;
  modelId: string;
  variant?: string;
  contextLimit?: number;
  thinking?: TuiModelSelection["thinking"];
} {
  const effort = model.thinking?.effort?.trim();
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    ...(model.variant !== undefined ? { variant: model.variant } : {}),
    ...(model.contextLimit !== undefined
      ? { contextLimit: model.contextLimit }
      : {}),
    ...(effort ? { thinking: { effort } } : {}),
  };
}

/** A thinking without an effort clears the stored one (`null`); no thinking keeps it. */
function advisorRequest(selection: TuiAdvisorSelection): {
  enabled: boolean;
  providerId?: string;
  modelId?: string;
  thinking?: { effort: string } | null;
  contextLimit?: number;
} {
  const effort = selection.thinking?.effort?.trim();
  return {
    enabled: selection.enabled,
    ...(selection.providerId && selection.modelId
      ? { providerId: selection.providerId, modelId: selection.modelId }
      : {}),
    ...(selection.thinking !== undefined ? { thinking: effort ? { effort } : null } : {}),
    ...(selection.contextLimit !== undefined ? { contextLimit: selection.contextLimit } : {}),
  };
}

function projectTuiModelCatalogEntry(input: unknown): TuiModel {
  const model = input as TuiModel & {
    readonly thinkingConfig?: TuiModel["thinkingConfig"] & {
      readonly default_value?: string;
    };
  };
  const thinkingConfig = model.thinkingConfig;
  if (!thinkingConfig) return model;
  const { default_value: defaultValueSnakeCase, ...fields } = thinkingConfig;
  return {
    ...model,
    thinkingConfig: {
      ...fields,
      ...(fields.defaultValue !== undefined
        ? { defaultValue: fields.defaultValue }
        : defaultValueSnakeCase !== undefined
          ? { defaultValue: defaultValueSnakeCase }
          : {}),
    },
  };
}

const MAX_MANAGEABLE_SKILL_PAGES = 10;
const MANAGEABLE_SKILL_PAGE_SIZE = 200;

type TuiSkillItem = NonNullable<TuiSkillList["skills"]>[number];

async function paginateManageableStandaloneSkills(
  service: Pick<ReturnType<TuiRuntimeAccessContext["service"]>, "listSkills">,
  agentName: string | undefined,
  workspaceDir: string | undefined,
): Promise<{ readonly skills: TuiSkillItem[]; readonly hasMore: boolean }> {
  const skills: TuiSkillItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let hasMore = false;
  for (let pageIndex = 0; pageIndex < MAX_MANAGEABLE_SKILL_PAGES; pageIndex += 1) {
    const page = await service.listSkills({
      ...(agentName ? { agentName } : {}),
      ...(workspaceDir ? { workspaceDir } : {}),
      limit: MANAGEABLE_SKILL_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    if (Array.isArray(page.skills)) {
      skills.push(...(page.skills as TuiSkillItem[]));
    }
    hasMore = page.hasMore === true;
    const nextCursor = page.nextCursor?.trim();
    if (!hasMore || !nextCursor || seenCursors.has(nextCursor)) {
      if (!nextCursor) hasMore = false;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return { skills, hasMore };
}

function filterTuiSkills(skills: readonly TuiSkillItem[], keyword?: string): TuiSkillItem[] {
  const normalizedKeyword = keyword?.trim().toLocaleLowerCase();
  if (!normalizedKeyword) return [...skills];
  return skills.filter((skill) =>
    [skill.name, skill.displayName, skill.description, skill.displayDescription]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .some((value) => value.toLocaleLowerCase().includes(normalizedKeyword)),
  );
}

function isMethodNotAllowedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "METHOD_NOT_ALLOWED") return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && message.includes("METHOD_NOT_ALLOWED");
}
