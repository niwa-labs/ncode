import { describe, expect, it, vi } from "vitest";
import { TuiChatController } from "../../../../../src/tui/controller/chat-controller.js";
import { TuiActiveRunFlow } from "../../../../../src/tui/controller/run/active-run-flow.js";
import { TuiCommandFlow } from "../../../../../src/tui/controller/product/command-flow.js";
import { TuiRunProjection } from "../../../../../src/tui/state/run-projection.js";
import { TranscriptStore } from "../../../../../src/tui/transcript/store.js";
import type { TuiStreamEvent } from "../../../../../src/runtime/stream-events.js";
import {
  MINIMAX_CODE_TUI_LOGIN_REQUIRED_MESSAGE,
  TuiLoginRequiredError,
} from "../../../../../src/application/login-gate.js";

function createFeatureFlowMock() {
  return {
    skillCommands: () => [],
    waitForWelcomeModelSelection: vi.fn(async () => undefined),
    applyPendingModelSelection: vi.fn(async () => undefined),
    applyPendingModelSelection: vi.fn(async () => undefined),
    showChangelog: vi.fn(async () => undefined),
  };
}

function createReadinessCommandFlow(options: {
  whenReady: () => Promise<void>;
  whenControllerReady?: () => Promise<void>;
  showHelp?: () => void | Promise<void>;
  showChangelog?: () => void | Promise<void>;
  showTasks?: () => void | Promise<void>;
  showStatusLine?: () => void;
  showAccountStatus?: () => void | Promise<void>;
  copyLastAssistantReply?: () => void | Promise<void>;
  exportCurrentTranscript?: (args: string) => void | Promise<void>;
  hasSession?: boolean;
  setHint?: (message: string | undefined) => void;
  surface?: {
    show(component: unknown): void;
    close(component?: unknown): boolean;
  };
  surfaceHost?: {
    getChatMode(): "regular" | "fullscreen";
    setChatMode(mode: "regular" | "fullscreen"): boolean;
  };
  persistTuiMode?: (mode: "regular" | "fullscreen") => void;
  reloadTui?: () => Promise<void>;
  append?: (text: string, kind?: "info" | "warning" | "error") => void;
  queuedCount?: number;
  liveRunId?: () => string | undefined;
}) {
  return new TuiCommandFlow({
    workspaceDir: "/workspace",
    controller: {
      snapshot: vi.fn(() => ({
        status: "idle" as const,
        sessions: [],
        ...(options.hasSession ? { session: { sessionId: "session-a" } } : {}),
      })),
    } as never,
    activeRunFlow: { showHelp: options.showHelp ?? vi.fn() } as never,
    featureFlow: {
      ...createFeatureFlowMock(),
      skillCommands: () => [],
      showAccountStatus: options.showAccountStatus ?? vi.fn(),
      showChangelog: options.showChangelog ?? vi.fn(),
      copyLastAssistantReply: options.copyLastAssistantReply ?? vi.fn(),
      exportCurrentTranscript: options.exportCurrentTranscript ?? vi.fn(),
    } as never,
    feedbackFlow: {} as never,
    updateFlow: {} as never,
    interactionFlow: {
      handleCommand: vi.fn(async () => false),
      hasPending: vi.fn(() => false),
    } as never,
    sessionFlow: {} as never,
    queueFlow: {} as never,
    composerDraft: { hasContent: vi.fn(() => false) } as never,
    workspaceRoots: { additionalDirectories: () => [] } as never,
    runProjection: {
      snapshot: () => ({ queuedCount: options.queuedCount ?? 0 }),
    } as never,
    editor: {} as never,
    surface: (options.surface ?? {}) as never,
    surfaceHost: (options.surfaceHost ?? {}) as never,
    ...(options.showTasks ? { showTasks: options.showTasks } : {}),
    persistTuiMode: options.persistTuiMode,
    showStatusLine: options.showStatusLine,
    reloadTui: options.reloadTui,
    queueEnabled: true,
    liveRunId: options.liveRunId ?? (() => undefined),
    runtimeStopping: () => false,
    abortLiveTurn: vi.fn(async () => false),
    leaveUi: vi.fn(async () => undefined),
    whenReady: options.whenReady,
    ...(options.whenControllerReady
      ? { whenControllerReady: options.whenControllerReady }
      : {}),
    append: options.append ?? vi.fn(),
    setHint: options.setHint ?? vi.fn(),
    onChanged: vi.fn(),
  });
}

describe("TuiCommandFlow", () => {
  it("opens /statusline locally without waiting for hydration or submitting a model turn", async () => {
    const showStatusLine = vi.fn();
    const whenReady = vi.fn(() => new Promise<void>(() => undefined));
    const flow = createReadinessCommandFlow({ whenReady, showStatusLine });
    await expect(flow.submit("/statusline")).resolves.toBe("consumed");
    expect(showStatusLine).toHaveBeenCalledOnce();
    expect(whenReady).not.toHaveBeenCalled();
  });
  it("opens local help without waiting for application hydration", async () => {
    let releaseReady: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => {
      releaseReady = resolve;
    });
    const showHelp = vi.fn();
    const flow = createReadinessCommandFlow({
      whenReady: () => ready,
      showHelp,
    });

    const opening = flow.submit("/help");

    await vi.waitFor(() => expect(showHelp).toHaveBeenCalledOnce());
    await expect(opening).resolves.toBe("consumed");
    releaseReady?.();
  });

  it("tells the user to stop an in-flight response before /retry instead of claiming nothing failed (#425)", async () => {
    const append = vi.fn();
    const setHint = vi.fn();
    const live = createReadinessCommandFlow({
      whenReady: async () => undefined,
      hasSession: true,
      append,
      setHint,
      liveRunId: () => "run-hung",
    });
    await live.submit("/retry");
    const shown = [...append.mock.calls, ...setHint.mock.calls].map(([text]) => text);
    expect(shown).toContain("Stop the running turn before using /retry.");
    expect(shown).not.toContain("There is no failed response to retry in this Session.");

    append.mockClear();
    setHint.mockClear();
    const idle = createReadinessCommandFlow({
      whenReady: async () => undefined,
      hasSession: true,
      append,
      setHint,
    });
    await idle.submit("/retry");
    const idleShown = [...append.mock.calls, ...setHint.mock.calls].map(([text]) => text);
    expect(idleShown).toContain("There is no failed response to retry in this Session.");
  });

  it("opens the packaged changelog through the command catalog", async () => {
    const showChangelog = vi.fn(async () => undefined);
    const flow = createReadinessCommandFlow({
      whenReady: async () => undefined,
      showChangelog,
    });

    await expect(flow.submit("/changelog")).resolves.toBe("consumed");

    expect(showChangelog).toHaveBeenCalledOnce();
  });

  it("submits /review with hidden fixed transport and local_changes provenance", async () => {
    const submit = vi.fn(
      async (
        _content: string,
        options: {
          onSessionResolved?: (sessionId: string) => void;
          onRuntimeAccepted?: (sessionId: string) => void;
        },
      ) => {
        options.onSessionResolved?.("session-a");
        options.onRuntimeAccepted?.("session-a");
        return "succeeded" as const;
      },
    );
    const attachment = {
      type: "file" as const,
      filePath: "/workspace/context.txt",
      fileName: "context.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
    };
    const resources = { attachments: [attachment] };
    const restoreSubmission = vi.fn();
    const completeSubmission = vi.fn(async () => undefined);
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [],
          session: { sessionId: "session-a" },
        })),
        submit,
        refreshSessionMetadata: vi.fn(async () => undefined),
      } as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        capture: vi.fn(() => resources),
        reserveSubmission: vi.fn(),
        restoreSubmission,
        completeSubmission,
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {
        captureDraft: vi.fn(() => ({
          schemaVersion: 1,
          text: "/review",
          cursor: 7,
          pastes: [],
          pasteCounter: 0,
        })),
      } as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });

    await expect(
      flow.submit("/review", {
        sessionId: "session-a",
        editor: {
          schemaVersion: 1,
          text: "/review",
          cursor: 7,
          pastes: [],
          pasteCounter: 0,
        },
        resources,
      }),
    ).resolves.toBe("consumed");

    expect(restoreSubmission).toHaveBeenCalledWith(resources);
    expect(submit).toHaveBeenCalledWith(
      "Please review my uncommitted changes.",
      expect.objectContaining({
        displayContent: "/review",
        reviewRequest: { scope: "local_changes" },
        attachments: [],
      }),
    );
    expect(completeSubmission).toHaveBeenCalledWith({ attachments: [] });
  });

  it("opens the unified background task center for the current Session", async () => {
    const showTasks = vi.fn(async () => undefined);
    const flow = createReadinessCommandFlow({
      whenReady: async () => undefined,
      hasSession: true,
      showTasks,
    });

    await expect(flow.submit("/tasks")).resolves.toBe("consumed");

    expect(showTasks).toHaveBeenCalledOnce();
  });

  it("starts status after controller hydration without waiting for unrelated readiness", async () => {
    const fullReady = new Promise<void>(() => undefined);
    let releaseController: (() => void) | undefined;
    const controllerReady = new Promise<void>((resolve) => {
      releaseController = resolve;
    });
    let releaseStatus: (() => void) | undefined;
    const status = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const showAccountStatus = vi.fn(() => status);
    const setHint = vi.fn();
    const flow = createReadinessCommandFlow({
      whenReady: () => fullReady,
      whenControllerReady: () => controllerReady,
      showAccountStatus,
      setHint,
    });

    const loading = flow.submit("/status");

    expect(setHint).toHaveBeenCalledWith("Loading account status…");
    expect(showAccountStatus).not.toHaveBeenCalled();
    releaseController?.();
    await vi.waitFor(() => expect(showAccountStatus).toHaveBeenCalledOnce());
    expect(setHint).toHaveBeenLastCalledWith("Loading account status…");
    releaseStatus?.();
    await expect(loading).resolves.toBe("consumed");
    expect(setHint).toHaveBeenLastCalledWith(undefined);
  });

  it("dispatches /copy to the latest Assistant response clipboard action", async () => {
    const copyLastAssistantReply = vi.fn(async () => undefined);
    const flow = createReadinessCommandFlow({
      whenReady: vi.fn(async () => undefined),
      copyLastAssistantReply,
      hasSession: true,
    });

    await expect(flow.submit("/copy")).resolves.toBe("consumed");

    expect(copyLastAssistantReply).toHaveBeenCalledOnce();
  });

  it("dispatches /export with the requested Markdown path", async () => {
    const exportCurrentTranscript = vi.fn(async () => undefined);
    const flow = createReadinessCommandFlow({
      whenReady: vi.fn(async () => undefined),
      exportCurrentTranscript,
      hasSession: true,
    });

    await expect(flow.submit('/export "docs/session.md"')).resolves.toBe(
      "consumed",
    );

    expect(exportCurrentTranscript).toHaveBeenCalledWith('"docs/session.md"');
  });

  it("switches and persists the explicitly selected TUI mode", async () => {
    const surface = { show: vi.fn(), close: vi.fn(() => true) };
    const surfaceHost = {
      getChatMode: vi.fn(() => "regular" as const),
      setChatMode: vi.fn(() => true),
    };
    const persistTuiMode = vi.fn();
    const flow = createReadinessCommandFlow({
      whenReady: vi.fn(async () => undefined),
      surface,
      surfaceHost,
      persistTuiMode,
    });

    await expect(flow.submit("/settings")).resolves.toBe("consumed");
    const picker = surface.show.mock.calls.at(-1)?.[0] as {
      handleInput(data: string): void;
    };
    picker.handleInput("\u001b[B");
    picker.handleInput("\r");

    expect(surfaceHost.setChatMode).toHaveBeenCalledWith("fullscreen");
    expect(persistTuiMode).toHaveBeenCalledWith("fullscreen");
    expect(surface.close).toHaveBeenCalledWith(picker);
  });

  it("reloads TUI configuration only while the product is idle", async () => {
    const reloadTui = vi.fn(async () => undefined);
    const setHint = vi.fn();
    const flow = createReadinessCommandFlow({
      whenReady: vi.fn(async () => undefined),
      reloadTui,
      setHint,
    });

    await expect(flow.submit("/reload")).resolves.toBe("consumed");

    expect(reloadTui).toHaveBeenCalledOnce();
    expect(setHint).toHaveBeenCalledWith("Reloading TUI configuration…");
    expect(setHint).toHaveBeenLastCalledWith("TUI configuration reloaded.");
  });

  it.each(['Plugin refresh failed', 'Invalid keybindings.json'])("preserves /reload cause: %s", async (message) => {
    const append = vi.fn();
    const flow = createReadinessCommandFlow({
      whenReady: async () => {}, append,
      reloadTui: async () => { throw new Error(message); },
    });
    await expect(flow.submit('/reload')).resolves.toBe('consumed');
    expect(append).toHaveBeenCalledWith(expect.stringContaining(message), 'warning');
    expect(append).toHaveBeenCalledWith(expect.stringContaining('configuration or plugin refresh error'), 'warning');
    expect(JSON.stringify(append.mock.calls)).not.toContain('Fix keybindings.json');
  });

  it("retains /reload while queued work is present", async () => {
    const reloadTui = vi.fn(async () => undefined);
    const setHint = vi.fn();
    const flow = createReadinessCommandFlow({
      whenReady: vi.fn(async () => undefined),
      reloadTui,
      queuedCount: 1,
      setHint,
    });

    await expect(flow.submit("/reload")).resolves.toBe("retained");

    expect(reloadTui).not.toHaveBeenCalled();
    expect(setHint).toHaveBeenCalledWith(
      "Clear the Queue before reloading TUI.",
    );
  });

  it.each([
    {
      prompt: "/context  这样还是会显示上下文信息",
      stagesOptimistically: true,
    },
    { prompt: "/ALLOW", stagesOptimistically: false },
  ])(
    "submits command-like prompt $prompt after TUI readiness settles",
    async ({ prompt, stagesOptimistically }) => {
      let releaseReady: (() => void) | undefined;
      const ready = new Promise<void>((resolve) => {
        releaseReady = resolve;
      });
      const projectOptimisticUserMessage = vi.fn();
      const removeOptimisticUserMessage = vi.fn();
      const submit = vi.fn(async () => "succeeded" as const);
      const resources = { attachments: [] };
      const flow = new TuiCommandFlow({
        workspaceDir: "/workspace",
        controller: {
          snapshot: vi.fn(() => ({
            status: "idle" as const,
            sessions: [],
            session: { sessionId: "session-a" },
          })),
          projectOptimisticUserMessage,
          removeOptimisticUserMessage,
          submit,
        } as never,
        activeRunFlow: {} as never,
        featureFlow: createFeatureFlowMock() as never,
        feedbackFlow: {} as never,
        updateFlow: {} as never,
        interactionFlow: {
          handleCommand: vi.fn(async () => false),
          hasPending: vi.fn(() => false),
        } as never,
        sessionFlow: {} as never,
        queueFlow: {} as never,
        composerDraft: {
          hasContent: vi.fn(() => false),
          completeSubmission: vi.fn(async () => undefined),
        } as never,
        workspaceRoots: { additionalDirectories: () => [] } as never,
        runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
        editor: {} as never,
        surface: {} as never,
        surfaceHost: {} as never,
        queueEnabled: true,
        liveRunId: () => undefined,
        runtimeStopping: () => false,
        abortLiveTurn: vi.fn(async () => false),
        leaveUi: vi.fn(async () => undefined),
        whenReady: vi.fn(() => ready),
        append: vi.fn(),
        setHint: vi.fn(),
        onChanged: vi.fn(),
        userMessageCount: () => 0,
      });
      const seed = {
        sessionId: "session-a",
        editor: {
          schemaVersion: 1 as const,
          text: prompt,
          cursor: prompt.length,
          pasteCounter: 0,
          pastes: [],
        },
        resources,
      };

      const sending = flow.submit(prompt, seed);

      if (stagesOptimistically) {
        expect(projectOptimisticUserMessage).toHaveBeenCalledWith(
          expect.stringMatching(/^\d+-\d+$/u),
          prompt,
          expect.any(Number),
          [],
        );
      } else {
        expect(projectOptimisticUserMessage).not.toHaveBeenCalled();
      }
      expect(submit).not.toHaveBeenCalled();

      releaseReady?.();
      await expect(sending).resolves.toBe("consumed");
      expect(submit).toHaveBeenCalledWith(
        prompt,
        expect.objectContaining({ attachments: [] }),
      );
      if (stagesOptimistically)
        expect(removeOptimisticUserMessage).toHaveBeenCalled();
    },
  );

  it("reserves one captured seed and restores its resources before a Session command", async () => {
    const editorDraft = {
      schemaVersion: 1 as const,
      text: "/new [Image #1] ",
      cursor: 4,
      pasteCounter: 0,
      pastes: [],
      attachmentPlaceholders: [
        { id: "/tmp/a.png", label: "[Image #1]", start: 5, end: 15 },
      ],
    };
    const resources = {
      attachments: [
        { filePath: "/tmp/a.png", fileName: "a.png", mimeType: "image/png" },
      ],
    };
    const reserveSubmission = vi.fn();
    const restoreSubmission = vi.fn();
    const startNew = vi.fn();
    const projectOptimisticUserMessage = vi.fn();
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [],
          session: { sessionId: "session-a" },
        })),
        projectOptimisticUserMessage,
      } as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: { startNew } as never,
      queueFlow: {} as never,
      composerDraft: {
        capture: vi.fn(() => resources),
        reserveSubmission,
        restoreSubmission,
        hasContent: vi.fn(() => false),
      } as never,
      workspaceRoots: {
        additionalDirectories: () => ["/captured-root"],
      } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: { captureDraft: vi.fn(() => editorDraft) } as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });

    const seed = flow.captureSubmissionSeed(editorDraft);
    await expect(flow.submit("/new", seed)).resolves.toBe("consumed");

    expect(seed).toEqual({
      sessionId: "session-a",
      editor: editorDraft,
      resources,
    });
    expect(reserveSubmission).toHaveBeenCalledWith(resources);
    expect(restoreSubmission).toHaveBeenCalledWith(resources);
    expect(restoreSubmission.mock.invocationCallOrder[0]).toBeLessThan(
      startNew.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(projectOptimisticUserMessage).not.toHaveBeenCalled();
  });

  it("keeps Goal command attachments in the Composer instead of submitting an ordinary Turn", async () => {
    const attachment = {
      type: "image" as const,
      filePath: "/tmp/goal.png",
      fileName: "goal.png",
      mimeType: "image/png",
      sizeBytes: 100,
    };
    const resources = { attachments: [attachment] };
    const restoreSubmission = vi.fn();
    const executeGoal = vi.fn(async () => "consumed" as const);
    const submit = vi.fn(async () => "succeeded" as const);
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [],
          session: { sessionId: "session-a" },
        })),
        submit,
      } as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      goalFlow: { execute: executeGoal, canResumeForRetry: () => false },
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        restoreSubmission,
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {} as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    const seed = {
      sessionId: "session-a",
      editor: {
        schemaVersion: 1 as const,
        text: "/goal clear",
        cursor: 11,
        pasteCounter: 0,
        pastes: [],
      },
      resources,
    };

    await expect(flow.submit("/goal clear", seed)).resolves.toBe("consumed");

    expect(restoreSubmission).toHaveBeenCalledWith(resources);
    expect(executeGoal).toHaveBeenCalledWith("clear");
    expect(restoreSubmission.mock.invocationCallOrder[0]).toBeLessThan(
      executeGoal.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it("admits an attachment-only captured Submission", async () => {
    const attachment = {
      filePath: "/tmp/a.png",
      fileName: "a.png",
      mimeType: "image/png",
    };
    const submit = vi.fn(async () => "succeeded" as const);
    const completeSubmission = vi.fn(async () => undefined);
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [],
          session: { sessionId: "session-a" },
        })),
        submit,
      } as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        completeSubmission,
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {} as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    const resources = { attachments: [attachment] };

    await expect(
      flow.submit("", {
        sessionId: "session-a",
        editor: {
          schemaVersion: 1,
          text: "[Image #1] ",
          cursor: 0,
          pasteCounter: 0,
          pastes: [],
        },
        resources,
      }),
    ).resolves.toBe("consumed");

    expect(submit).toHaveBeenCalledWith(
      "",
      expect.objectContaining({ attachments: [attachment] }),
    );
    expect(completeSubmission).toHaveBeenCalledWith(resources);
  });

  it("sends directory-like @ text without resolving a directory reference", async () => {
    const resolveMentionedDirectories = vi.fn(async () => [
      {
        schemaVersion: 1 as const,
        referenceId: "dirref_src",
        rootName: "src",
        rootPath: "/workspace/src",
      },
    ]);
    const submit = vi.fn(async () => "succeeded" as const);
    const completeSubmission = vi.fn(async () => undefined);
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [],
          session: { sessionId: "session-a" },
        })),
        submit,
      } as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        resolveMentionedDirectories,
        completeSubmission,
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {} as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    const resources = { attachments: [] };

    await expect(
      flow.submit("Review @src/ ", {
        sessionId: "session-a",
        editor: {
          schemaVersion: 1,
          text: "Review @src/ ",
          cursor: 13,
          pasteCounter: 0,
          pastes: [],
        },
        resources,
      }),
    ).resolves.toBe("consumed");

    expect(resolveMentionedDirectories).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith(
      "Review @src/",
      expect.objectContaining({ attachments: [] }),
    );
    expect(completeSubmission).toHaveBeenCalledWith(resources);
  });

  it("waits for Draft recovery before releasing a Submission during shutdown", async () => {
    let stopped = false;
    let finishPrimary: ((status: "cancelled") => void) | undefined;
    let finishRecovery: (() => void) | undefined;
    const primary = new Promise<"cancelled">((resolve) => {
      finishPrimary = resolve;
    });
    const recovery = new Promise<void>((resolve) => {
      finishRecovery = resolve;
    });
    const completeSubmission = vi.fn(async () => undefined);
    const submit = vi.fn(() => primary);
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [],
          session: { sessionId: "session-a" },
        })),
        submit,
      } as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        completeSubmission,
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {} as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      whenStopping: vi.fn(() => recovery),
      isStopped: () => stopped,
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    const resources = {
      attachments: [
        { filePath: "/tmp/a.png", fileName: "a.png", mimeType: "image/png" },
      ],
    };

    const sending = flow.submit("preserve attachment", {
      sessionId: "session-a",
      editor: {
        schemaVersion: 1,
        text: "preserve attachment",
        cursor: 19,
        pasteCounter: 0,
        pastes: [],
      },
      resources,
    });
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());

    stopped = true;
    finishPrimary?.("cancelled");
    await Promise.resolve();
    expect(completeSubmission).not.toHaveBeenCalled();

    finishRecovery?.();
    await expect(sending).resolves.toBe("consumed");
    expect(completeSubmission).toHaveBeenCalledWith(resources);
  });

  it("routes a rapid follow-up into the Runtime queue", async () => {
    let liveRunId: string | undefined;
    let finishPrimary: ((status: "succeeded") => void) | undefined;
    let releaseQueueLogin: (() => void) | undefined;
    const primary = new Promise<"succeeded">((resolve) => {
      finishPrimary = resolve;
    });
    const queueLogin = new Promise<void>((resolve) => {
      releaseQueueLogin = resolve;
    });
    const projectOptimisticUserMessage = vi.fn();
    const controller = {
      snapshot: vi.fn(() => ({
        status: liveRunId ? ("running" as const) : ("idle" as const),
        sessions: [],
        session: { sessionId: "session-1" },
        activeTurnId: liveRunId,
      })),
      submit: vi.fn(() => {
        liveRunId = "turn-1";
        return primary;
      }),
      requireLoginForAgentAction: vi.fn(() => queueLogin),
      projectOptimisticUserMessage,
      removeOptimisticUserMessage: vi.fn(),
    };
    const composerDraft = {
      hasContent: vi.fn(() => false),
      capture: vi.fn(() => ({
        attachments: [],
      })),
      reserveSubmission: vi.fn(() => ({
        attachments: [],
      })),
      restoreSubmission: vi.fn(),
      completeSubmission: vi.fn(async () => undefined),
    };
    const queueFlow = {
      beginAdmission: vi.fn(),
      cancelAdmission: vi.fn(),
      enqueue: vi.fn(async () => undefined),
    };
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: controller as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
        showPending: vi.fn(),
      } as never,
      sessionFlow: {} as never,
      queueFlow: queueFlow as never,
      composerDraft: composerDraft as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: { setText: vi.fn() } as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => liveRunId,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });

    const first = flow.submit("first");
    await vi.waitFor(() => expect(controller.submit).toHaveBeenCalledTimes(1));
    const followUpSeed = {
      sessionId: "session-1",
      editor: {
        schemaVersion: 1 as const,
        text: "follow-up",
        cursor: 9,
        pasteCounter: 0,
        pastes: [],
      },
      resources: { attachments: [] },
    };
    const followUp = flow.submit("follow-up", followUpSeed);

    expect(projectOptimisticUserMessage).not.toHaveBeenCalled();
    expect(queueFlow.beginAdmission).toHaveBeenCalledWith(
      expect.stringMatching(/^\d+-\d+$/u),
      "follow-up",
      [],
    );
    expect(queueFlow.enqueue).not.toHaveBeenCalled();

    releaseQueueLogin?.();
    await vi.waitFor(() => expect(queueFlow.enqueue).toHaveBeenCalledTimes(1));
    await expect(followUp).resolves.toBe("consumed");
    expect(projectOptimisticUserMessage).not.toHaveBeenCalled();
    expect(controller.submit).toHaveBeenCalledTimes(1);
    expect(queueFlow.enqueue).toHaveBeenCalledWith(
      "follow-up",
      expect.objectContaining({ attachments: [] }),
      expect.objectContaining({ content: "follow-up" }),
      expect.stringMatching(/^\d+-\d+$/u),
    );

    finishPrimary?.("succeeded");
    await expect(first).resolves.toBe("consumed");
    expect(composerDraft.completeSubmission).toHaveBeenCalledTimes(1);
  });

  it("steers an active Turn with Enter intent and preserves structured attachments", async () => {
    const attachment = {
      type: "image" as const,
      filePath: "/workspace/diagram.png",
      fileName: "diagram.png",
      mimeType: "image/png",
      sizeBytes: 42,
    };
    const activeRunFlow = { steer: vi.fn(async () => true) };
    const controller = {
      snapshot: vi.fn(() => ({
        status: "running" as const,
        sessions: [],
        session: { sessionId: "session-1" },
        activeTurnId: "turn-active",
      })),
      hasInProcessRun: vi.fn(() => true),
      requireLoginForAgentAction: vi.fn(async () => undefined),
      projectOptimisticUserMessage: vi.fn(),
      removeOptimisticUserMessage: vi.fn(),
    };
    const composerDraft = {
      hasContent: vi.fn(() => false),
      restoreSubmission: vi.fn(),
      completeSubmission: vi.fn(async () => undefined),
    };
    const queueFlow = {
      beginAdmission: vi.fn(),
      cancelAdmission: vi.fn(),
      enqueue: vi.fn(async () => undefined),
    };
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: controller as never,
      activeRunFlow: activeRunFlow as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: queueFlow as never,
      composerDraft: composerDraft as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {} as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => "turn-active",
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    const seed = {
      sessionId: "session-1",
      editor: {
        schemaVersion: 1 as const,
        text: "[Image #1] focus on this diagram",
        cursor: 32,
        pasteCounter: 0,
        pastes: [],
      },
      resources: { attachments: [attachment] },
    };

    await expect(
      flow.submit("focus on this diagram", seed, { busyAction: "steer" }),
    ).resolves.toBe("consumed");

    expect(activeRunFlow.steer).toHaveBeenCalledWith("focus on this diagram", {
      requireActiveTurn: true,
      attachments: [attachment],
      transcriptAttachments: [attachment],
    });
    expect(queueFlow.beginAdmission).not.toHaveBeenCalled();
    expect(queueFlow.enqueue).not.toHaveBeenCalled();
    expect(controller.projectOptimisticUserMessage).not.toHaveBeenCalled();
    expect(composerDraft.completeSubmission).toHaveBeenCalledWith({
      attachments: [attachment],
    });
  });

  it.each([
    ["accepts the handoff", false, "queue-item-1"],
    ["rejects the handoff", true, undefined],
    ["drops a stale Session result", false, undefined],
  ] as const)(
    "preserves direct-admission semantics when the Runtime queue %s",
    async (_scenario, enqueueFails, queuedItemId) => {
      const draft = { attachments: [] };
      const append = vi.fn();
      const onMessageAdmitted = vi.fn();
      const controller = {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [],
          session: { sessionId: "session-1" },
          activeTurnId: undefined,
        })),
        submit: vi.fn(async () => "queue-required" as const),
        requireLoginForAgentAction: vi.fn(async () => undefined),
      };
      const composerDraft = {
        hasContent: vi.fn(() => false),
        reserveSubmission: vi.fn(() => draft),
        restoreSubmission: vi.fn(),
        completeSubmission: vi.fn(async () => undefined),
      };
      const queueFlow = {
        beginAdmission: vi.fn(),
        cancelAdmission: vi.fn(),
        enqueue: vi.fn(async () => {
          if (enqueueFails) throw new Error("queue unavailable");
          return queuedItemId;
        }),
      };
      const flow = new TuiCommandFlow({
        workspaceDir: "/workspace",
        controller: controller as never,
        activeRunFlow: {} as never,
        featureFlow: createFeatureFlowMock() as never,
        feedbackFlow: {} as never,
        updateFlow: {} as never,
        interactionFlow: {
          handleCommand: vi.fn(async () => false),
          hasPending: vi.fn(() => false),
        } as never,
        sessionFlow: {} as never,
        queueFlow: queueFlow as never,
        composerDraft: composerDraft as never,
        workspaceRoots: { additionalDirectories: () => [] } as never,
        runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
        editor: {} as never,
        surface: {} as never,
        surfaceHost: {} as never,
        queueEnabled: true,
        liveRunId: () => undefined,
        runtimeStopping: () => false,
        abortLiveTurn: vi.fn(async () => false),
        leaveUi: vi.fn(async () => undefined),
        whenReady: vi.fn(async () => undefined),
        append,
        setHint: vi.fn(),
        onChanged: vi.fn(),
        onMessageAdmitted,
      });

      await expect(flow.submit("follow-up")).resolves.toBe(
        enqueueFails ? "retained" : "consumed",
      );

      expect(queueFlow.enqueue).toHaveBeenCalledWith(
        "follow-up",
        draft,
        undefined,
        expect.stringMatching(/^\d+-\d+$/u),
      );
      expect(queueFlow.beginAdmission).toHaveBeenCalledWith(
        expect.stringMatching(/^\d+-\d+$/u),
        "follow-up",
        [],
      );
      expect(composerDraft.completeSubmission).not.toHaveBeenCalled();
      if (queuedItemId) {
        expect(onMessageAdmitted).toHaveBeenCalledOnce();
      } else {
        expect(onMessageAdmitted).not.toHaveBeenCalled();
      }
      if (enqueueFails) {
        expect(queueFlow.cancelAdmission).toHaveBeenCalledWith(
          expect.stringMatching(/^\d+-\d+$/u),
        );
        expect(composerDraft.restoreSubmission).toHaveBeenCalledWith(draft);
        expect(append).toHaveBeenCalledWith(
          "Couldn't add this message to the Queue: queue unavailable. Retry after the current response finishes. Your draft is preserved.",
          "warning",
        );
      } else {
        expect(queueFlow.cancelAdmission).not.toHaveBeenCalled();
        expect(composerDraft.restoreSubmission).not.toHaveBeenCalled();
      }
    },
  );

  it("moves a direct optimistic message into Queue projection on queue-required fallback", async () => {
    const projectOptimisticUserMessage = vi.fn();
    const removeOptimisticUserMessage = vi.fn();
    const beginAdmission = vi.fn();
    const enqueue = vi.fn(async () => undefined);
    const draft = { attachments: [] };
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [],
          session: { sessionId: "session-1" },
        })),
        submit: vi.fn(async () => "queue-required" as const),
        requireLoginForAgentAction: vi.fn(async () => undefined),
        projectOptimisticUserMessage,
        removeOptimisticUserMessage,
      } as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {
        beginAdmission,
        cancelAdmission: vi.fn(),
        enqueue,
      } as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        completeSubmission: vi.fn(async () => undefined),
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {} as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    const seed = {
      sessionId: "session-1",
      editor: {
        schemaVersion: 1 as const,
        text: "follow-up",
        cursor: 9,
        pasteCounter: 0,
        pastes: [],
      },
      resources: draft,
    };

    await expect(flow.submit("follow-up", seed)).resolves.toBe("consumed");

    expect(projectOptimisticUserMessage).toHaveBeenCalledOnce();
    expect(
      removeOptimisticUserMessage.mock.invocationCallOrder[0],
    ).toBeLessThan(
      beginAdmission.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(enqueue).toHaveBeenCalledWith(
      "follow-up",
      draft,
      expect.objectContaining({ content: "follow-up" }),
      expect.stringMatching(/^\d+-\d+$/u),
    );
  });

  it.each([true, false])("preserves Enter intent after busy refusal (accepted=%s)", async (accepted) => {
    const steer = vi.fn(async () => accepted);
    const restoreSubmission = vi.fn();
    const projectOptimisticUserMessage = vi.fn();
    const removeOptimisticUserMessage = vi.fn();
    const beginAdmission = vi.fn();
    const enqueue = vi.fn(async () => undefined);
    const draft = { attachments: [] };
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [],
          session: { sessionId: "session-1" },
        })),
        submit: vi.fn(async () => "queue-required" as const),
        requireLoginForAgentAction: vi.fn(async () => undefined),
        projectOptimisticUserMessage,
        removeOptimisticUserMessage,
      } as never,
      activeRunFlow: { steer } as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {
        beginAdmission,
        cancelAdmission: vi.fn(),
        enqueue,
      } as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        restoreSubmission,
        completeSubmission: vi.fn(async () => undefined),
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: { restoreSubmittedDraft: vi.fn() } as never,
      surface: {} as never,
      surfaceHost: { setChatFocus: vi.fn() } as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    const seed = {
      sessionId: "session-1",
      editor: {
        schemaVersion: 1 as const,
        text: "follow-up",
        cursor: 9,
        pasteCounter: 0,
        pastes: [],
      },
      resources: draft,
    };

    await expect(flow.submit("follow-up", seed, { busyAction: "steer" })).resolves.toBe(accepted ? "consumed" : "retained");
    expect(steer).toHaveBeenCalledWith("follow-up", { requireActiveTurn: true, attachments: [], transcriptAttachments: [] });
    expect(enqueue).not.toHaveBeenCalled();
    expect(beginAdmission).not.toHaveBeenCalled();
    if (!accepted) expect(restoreSubmission).toHaveBeenCalled();
  });

  it("preserves the draft and guides login when a direct Agent Turn is blocked", async () => {
    const draft = { attachments: [] };
    const append = vi.fn();
    const controller = {
      snapshot: vi.fn(() => ({ status: "idle" as const, sessions: [] })),
      submit: vi.fn(async () => {
        throw new TuiLoginRequiredError(
          { status: "needs-login", managedTokenPresent: false, warnings: [] },
          MINIMAX_CODE_TUI_LOGIN_REQUIRED_MESSAGE,
        );
      }),
      requireLoginForAgentAction: vi.fn(async () => undefined),
    };
    const composerDraft = {
      hasContent: vi.fn(() => false),
      reserveSubmission: vi.fn(() => draft),
      restoreSubmission: vi.fn(),
      completeSubmission: vi.fn(async () => undefined),
    };
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: controller as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: composerDraft as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {} as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append,
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });

    await expect(flow.submit("retry after login")).resolves.toBe("retained");

    expect(composerDraft.restoreSubmission).toHaveBeenCalledWith(draft);
    expect(composerDraft.completeSubmission).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledWith(
      MINIMAX_CODE_TUI_LOGIN_REQUIRED_MESSAGE,
      "warning",
    );
  });

  it("restores one atomic Submission to the Composer when admission throws synchronously", async () => {
    const restoreSubmittedDraft = vi.fn(() => true);
    const setChatFocus = vi.fn();
    const controller = {
      snapshot: vi.fn(() => ({
        status: "idle" as const,
        sessions: [],
        session: { sessionId: "session-1" },
      })),
      submit: vi.fn(() => {
        throw new Error("admission failed");
      }),
      requireLoginForAgentAction: vi.fn(async () => undefined),
    };
    const composerDraft = {
      hasContent: vi.fn(() => true),
      reserveSubmission: vi.fn(),
      restoreSubmission: vi.fn(),
      completeSubmission: vi.fn(async () => undefined),
    };
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: controller as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: composerDraft as never,
      workspaceRoots: { additionalDirectories: () => ["/shared"] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: { restoreSubmittedDraft } as never,
      surface: {} as never,
      surfaceHost: { setChatFocus } as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    const seed = {
      sessionId: "session-1",
      editor: {
        schemaVersion: 1 as const,
        text: "send A",
        cursor: 6,
        pasteCounter: 0,
        pastes: [],
      },
      resources: {
        attachments: [],
      },
    };

    await expect(flow.submit("send A", seed)).resolves.toBe("retained");

    expect(restoreSubmittedDraft).toHaveBeenCalledWith(seed.editor);
    expect(composerDraft.restoreSubmission).toHaveBeenCalledWith(
      seed.resources,
    );
    expect(setChatFocus).toHaveBeenCalled();
  });

  it.each(["failed", "retracted"] as const)(
    "restores an atomic Submission to the Composer when the Turn is %s",
    async (status) => {
      const restoreSubmittedDraft = vi.fn(() => true);
      const restoreSubmission = vi.fn();
      const flow = new TuiCommandFlow({
        workspaceDir: "/workspace",
        controller: {
          snapshot: vi.fn(() => ({
            status: "idle" as const,
            sessions: [],
            session: { sessionId: "session-1" },
          })),
          submit: vi.fn(async () => status),
        } as never,
        activeRunFlow: {} as never,
        featureFlow: createFeatureFlowMock() as never,
        feedbackFlow: {} as never,
        updateFlow: {} as never,
        interactionFlow: {
          handleCommand: vi.fn(async () => false),
          hasPending: vi.fn(() => false),
        } as never,
        sessionFlow: {} as never,
        queueFlow: {} as never,
        composerDraft: {
          hasContent: vi.fn(() => false),
          restoreSubmission,
        } as never,
        workspaceRoots: { additionalDirectories: () => [] } as never,
        runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
        editor: { restoreSubmittedDraft } as never,
        surface: {} as never,
        surfaceHost: { setChatFocus: vi.fn() } as never,
        queueEnabled: true,
        liveRunId: () => undefined,
        runtimeStopping: () => false,
        abortLiveTurn: vi.fn(async () => false),
        leaveUi: vi.fn(async () => undefined),
        whenReady: vi.fn(async () => undefined),
        append: vi.fn(),
        setHint: vi.fn(),
        onChanged: vi.fn(),
      });
      const seed = {
        sessionId: "session-1",
        editor: {
          schemaVersion: 1 as const,
          text: "send A",
          cursor: 6,
          pasteCounter: 0,
          pastes: [],
        },
        resources: { attachments: [] },
      };

      await expect(flow.submit("send A", seed)).resolves.toBe("retained");

      expect(restoreSubmittedDraft).toHaveBeenCalledWith(seed.editor);
      expect(restoreSubmission).toHaveBeenCalledWith(seed.resources);
    },
  );

  it("restores a captured Submission to the Composer when focus changes before admission", async () => {
    const restoreSubmittedDraft = vi.fn(() => true);
    const restoreSubmission = vi.fn();
    const controller = {
      snapshot: vi.fn(() => ({
        status: "idle" as const,
        sessions: [],
        session: { sessionId: "session-b" },
      })),
      submit: vi.fn(),
      requireLoginForAgentAction: vi.fn(),
    };
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: controller as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: {
        hasContent: vi.fn(() => true),
        restoreSubmission,
      } as never,
      workspaceRoots: {
        additionalDirectories: () => ["/current-root"],
      } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: { restoreSubmittedDraft } as never,
      surface: {} as never,
      surfaceHost: { setChatFocus: vi.fn() } as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });

    await expect(
      flow.submit("send in A", {
        sessionId: "session-a",
        editor: {
          schemaVersion: 1,
          text: "send in A",
          cursor: 9,
          pasteCounter: 0,
          pastes: [],
        },
        resources: { attachments: [] },
      }),
    ).resolves.toBe("retained");

    expect(controller.submit).not.toHaveBeenCalled();
    expect(restoreSubmittedDraft).toHaveBeenCalledWith(
      expect.objectContaining({ text: "send in A" }),
    );
    expect(restoreSubmission).toHaveBeenCalledWith({ attachments: [] });
  });

  it("does not admit protected actions when their login gate rejects", async () => {
    const loginError = new TuiLoginRequiredError(
      {
        status: "needs-login",
        managedTokenPresent: false,
        warnings: [],
      },
      MINIMAX_CODE_TUI_LOGIN_REQUIRED_MESSAGE,
    );
    const append = vi.fn();
    const queueFlow = { enqueue: vi.fn(async () => undefined) };
    const feedbackFlow = { show: vi.fn(async () => undefined) };
    const activeRunFlow = {
      handle: vi.fn(async () => {
        throw loginError;
      }),
    };
    const featureFlow = {
      skillCommands: () => [],
      compactSession: vi.fn(async () => undefined),
    };
    const controller = {
      snapshot: vi.fn(() => ({
        status: "running" as const,
        sessions: [],
        session: { sessionId: "session-1" },
        activeTurnId: "turn-1",
      })),
      submit: vi.fn(),
      requireLoginForAgentAction: vi.fn(async () => {
        throw loginError;
      }),
    };
    const composerDraft = {
      hasContent: vi.fn(() => false),
      capture: vi.fn(() => ({ attachments: [] })),
      reserveSubmission: vi.fn(),
      restoreSubmission: vi.fn(),
      completeSubmission: vi.fn(async () => undefined),
    };
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: controller as never,
      activeRunFlow: activeRunFlow as never,
      featureFlow: featureFlow as never,
      feedbackFlow: feedbackFlow as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: queueFlow as never,
      composerDraft: composerDraft as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {} as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => "run-1",
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append,
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });

    await expect(flow.submit("queue me")).resolves.toBe("retained");
    await expect(flow.submit("/compact")).resolves.toBe("consumed");
    await expect(flow.submit("/steer focus here")).resolves.toBe("retained");

    expect(queueFlow.enqueue).not.toHaveBeenCalled();
    expect(featureFlow.compactSession).not.toHaveBeenCalled();
    expect(activeRunFlow.handle).toHaveBeenCalledWith("/steer focus here");
    expect(append).toHaveBeenCalledWith(
      MINIMAX_CODE_TUI_LOGIN_REQUIRED_MESSAGE,
      "warning",
    );
  });

  it("retains steer text when fresh Runtime admission rejects it", async () => {
    const activeRunFlow = { handle: vi.fn(async () => false) };
    const controller = {
      snapshot: vi.fn(() => ({
        status: "running" as const,
        sessions: [],
        session: { sessionId: "session-1" },
        activeTurnId: "turn-1",
      })),
      requireLoginForAgentAction: vi.fn(async () => undefined),
    };
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: controller as never,
      activeRunFlow: activeRunFlow as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: { hasContent: vi.fn(() => false) } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {} as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => "turn-1",
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });

    await expect(flow.submit("/steer keep this guidance")).resolves.toBe(
      "retained",
    );
    expect(activeRunFlow.handle).toHaveBeenCalledWith(
      "/steer keep this guidance",
    );
  });

  it("retains steer guidance while an Agent interaction is pending", async () => {
    const activeRunFlow = { handle: vi.fn(async () => true) };
    const showPending = vi.fn();
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "running" as const,
          sessions: [],
          session: { sessionId: "session-1" },
          activeTurnId: "turn-1",
        })),
      } as never,
      activeRunFlow: activeRunFlow as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => true),
        showPending,
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: { hasContent: vi.fn(() => false) } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: {} as never,
      surface: {} as never,
      surfaceHost: {} as never,
      queueEnabled: true,
      liveRunId: () => "turn-1",
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });

    await expect(flow.submit("/steer keep rollback guidance")).resolves.toBe(
      "retained",
    );
    expect(showPending).toHaveBeenCalledTimes(1);
    expect(activeRunFlow.handle).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Owner bug 2026-11-06 (input lost during a live run): settings slash
// commands apply immediately and are NEVER parked in the Runtime Queue, and
// an unrecognized slash command refuses the parking with a visible warning
// instead of dying silently as queue text. The Enter steer intent (canon
// verdict 09) stays untouched: input routed through steer is delivered, not
// parked.
// ---------------------------------------------------------------------------
describe("TuiCommandFlow: slash commands vs the Queue while busy", () => {
  function createBusyQueueFlow(options: {
    permissionModeFlow?: Record<string, unknown>;
    activeRunFlow?: Record<string, unknown>;
    queueFlow?: Record<string, unknown>;
    append?: (text: string, kind?: string) => void;
    editor?: Record<string, unknown>;
  }) {
    const controller = {
      snapshot: vi.fn(() => ({
        status: "running" as const,
        sessions: [],
        session: { sessionId: "session-1" },
        activeTurnId: "turn-active",
      })),
      hasInProcessRun: vi.fn(() => true),
      requireLoginForAgentAction: vi.fn(async () => undefined),
      projectOptimisticUserMessage: vi.fn(),
      removeOptimisticUserMessage: vi.fn(),
    };
    const composerDraft = {
      hasContent: vi.fn(() => false),
      capture: vi.fn(() => ({ attachments: [] })),
      reserveSubmission: vi.fn(() => ({ attachments: [] })),
      restoreSubmission: vi.fn(),
      completeSubmission: vi.fn(async () => undefined),
    };
    const queueFlow = {
      beginAdmission: vi.fn(),
      cancelAdmission: vi.fn(),
      enqueue: vi.fn(async () => undefined),
      ...(options.queueFlow ?? {}),
    };
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: controller as never,
      activeRunFlow: (options.activeRunFlow ?? {
        steer: vi.fn(async () => true),
      }) as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
        showPending: vi.fn(),
      } as never,
      sessionFlow: {} as never,
      queueFlow: queueFlow as never,
      composerDraft: composerDraft as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: (options.editor ?? { setText: vi.fn() }) as never,
      surface: {} as never,
      surfaceHost: { setChatFocus: vi.fn() } as never,
      ...(options.permissionModeFlow ? { permissionModeFlow: options.permissionModeFlow } : {}),
      queueEnabled: true,
      liveRunId: () => "run-active",
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: options.append ?? vi.fn(),
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    return { flow, controller, composerDraft, queueFlow };
  }

  const busySeed = {
    sessionId: "session-1",
    editor: {
      schemaVersion: 1 as const,
      text: "text",
      cursor: 4,
      pasteCounter: 0,
      pastes: [],
    },
    resources: { attachments: [] },
  };

  it("applies a settings command immediately during a live run and never parks it in the Queue", async () => {
    const permissionModeFlow = { set: vi.fn(async () => undefined) };
    const { flow, queueFlow } = createBusyQueueFlow({ permissionModeFlow });

    // Alt+Enter during a run expresses the QUEUE intent: a settings command
    // must still apply immediately instead of becoming queue text.
    await expect(
      flow.submit("/permission auto", busySeed, { busyAction: "queue" }),
    ).resolves.toBe("consumed");

    expect(permissionModeFlow.set).toHaveBeenCalledWith("auto");
    expect(queueFlow.enqueue).not.toHaveBeenCalled();
    expect(queueFlow.beginAdmission).not.toHaveBeenCalled();
  });

  it("applies a settings command during a live run with no explicit busy intent", async () => {
    const permissionModeFlow = { set: vi.fn(async () => undefined) };
    const { flow, queueFlow } = createBusyQueueFlow({ permissionModeFlow });

    await expect(flow.submit("/permission auto", busySeed)).resolves.toBe("consumed");

    expect(permissionModeFlow.set).toHaveBeenCalledWith("auto");
    expect(queueFlow.enqueue).not.toHaveBeenCalled();
  });

  it("refuses to park an unrecognized slash command in the Queue and keeps the draft", async () => {
    const append = vi.fn();
    const restoreSubmittedDraft = vi.fn();
    const editor = {
      setText: vi.fn(),
      restoreSubmittedDraft,
      captureDraft: vi.fn(() => ({
        schemaVersion: 1 as const,
        text: "/unknowncmd 80000",
        cursor: 17,
        pastes: [],
        pasteCounter: 0,
      })),
    };
    const { flow, queueFlow } = createBusyQueueFlow({ append, editor });

    const disposition = await flow.submit("/unknowncmd 80000", busySeed, {
      busyAction: "queue",
    });

    expect(disposition).toBe("retained");
    expect(queueFlow.enqueue).not.toHaveBeenCalled();
    // The admission preview opened in submit() is rolled back...
    expect(queueFlow.cancelAdmission).toHaveBeenCalled();
    // ...the user is told NOW that the command does not exist...
    const warning = append.mock.calls.map(([text]) => text).join("\n");
    expect(warning).toContain("/unknowncmd is not a recognized NCode command");
    expect(warning).toContain("not queued");
    // ...and the draft is preserved for correction.
    expect(restoreSubmittedDraft).toHaveBeenCalled();
  });

  it("still steers unrecognized slash text with the Enter intent (canon verdict 09)", async () => {
    const activeRunFlow = { steer: vi.fn(async () => true) };
    const { flow, queueFlow } = createBusyQueueFlow({ activeRunFlow });

    await expect(
      flow.submit("/unknowncmd 80000", busySeed, { busyAction: "steer" }),
    ).resolves.toBe("consumed");

    expect(activeRunFlow.steer).toHaveBeenCalledWith(
      "/unknowncmd 80000",
      expect.objectContaining({ requireActiveTurn: true }),
    );
    expect(queueFlow.enqueue).not.toHaveBeenCalled();
  });

  it("refuses to park an unrecognized slash command at the queue-required fallback too", async () => {
    const append = vi.fn();
    const restoreSubmittedDraft = vi.fn();
    const editor = {
      setText: vi.fn(),
      restoreSubmittedDraft,
      captureDraft: vi.fn(() => ({
        schemaVersion: 1 as const,
        text: "/nope 1",
        cursor: 7,
        pastes: [],
        pasteCounter: 0,
      })),
    };
    const queueFlow = {
      beginAdmission: vi.fn(),
      cancelAdmission: vi.fn(),
      enqueue: vi.fn(async () => undefined),
    };
    // The TUI believed the run was over (no live-run signals at submit time),
    // but the controller answered `queue-required`: the fallback park point
    // must obey the same no-slash-parking rule.
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [],
          session: { sessionId: "session-1" },
        })),
        hasInProcessRun: vi.fn(() => false),
        submit: vi.fn(async () => "queue-required" as const),
        requireLoginForAgentAction: vi.fn(async () => undefined),
        projectOptimisticUserMessage: vi.fn(),
        removeOptimisticUserMessage: vi.fn(),
        refreshSessionMetadata: vi.fn(async () => undefined),
      } as never,
      activeRunFlow: { steer: vi.fn(async () => true) } as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
        showPending: vi.fn(),
      } as never,
      sessionFlow: {} as never,
      queueFlow: queueFlow as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        capture: vi.fn(() => ({ attachments: [] })),
        reserveSubmission: vi.fn(() => ({ attachments: [] })),
        restoreSubmission: vi.fn(),
        completeSubmission: vi.fn(async () => undefined),
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: editor as never,
      surface: {} as never,
      surfaceHost: { setChatFocus: vi.fn() } as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append,
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });

    const disposition = await flow.submit("/nope 1", busySeed);

    expect(disposition).toBe("retained");
    expect(queueFlow.enqueue).not.toHaveBeenCalled();
    const warning = append.mock.calls.map(([text]) => text).join("\n");
    expect(warning).toContain("/nope is not a recognized NCode command");
    expect(restoreSubmittedDraft).toHaveBeenCalled();
  });
});


describe("guidance after a stale local run view", () => {
  it("adopts a daemon-owned Turn even when its refreshed snapshot already has the same id", async () => {
    const session = { sessionId: "session-1", workspaceDir: "/workspace" };
    const adoptRuntimeTurn = vi.fn();
    const flow = new TuiActiveRunFlow({
      runtime: {
        getActiveRun: vi.fn(async () => ({ sessionId: session.sessionId, turnId: "daemon-turn", state: "running", actions: { steer: true } })),
        steer: vi.fn(async () => ({ mode: "steered", turnId: "daemon-turn" })),
      } as never,
      controller: {
        snapshot: () => ({ session, sessions: [], status: "idle" }),
        projectOptimisticUserMessage: vi.fn(), removeOptimisticUserMessage: vi.fn(),
        acceptOptimisticUserMessage: vi.fn(), requireLoginForAgentAction: vi.fn(async () => undefined),
      } as never,
      editor: { getText: () => "", setAutocompleteProvider: vi.fn() } as never,
      terminal: {} as never, workspaceDir: "/workspace", liveRunId: () => undefined,
      skillCommands: () => [], requireSession: () => session,
      append: vi.fn(), stage: vi.fn(), showInteraction: vi.fn(), closeInteraction: vi.fn(() => true),
      onChanged: vi.fn(), adoptRuntimeTurn, queueEnabled: true,
    });
    await expect(flow.steer("finish now", { requireActiveTurn: true })).resolves.toBe(true);
    expect(adoptRuntimeTurn).toHaveBeenCalledWith(session.sessionId, "daemon-turn", expect.any(Number));
  });

  it.each(["idle", "terminal"] as const)(
    "omits the steer-unavailable warning when requireActiveTurn observes a settled %s runtime",
    async (state) => {
      const session = { sessionId: "session-1", workspaceDir: "/workspace" };
      const append = vi.fn();
      const removeOptimisticUserMessage = vi.fn();
      const runtimeSteer = vi.fn();
      const flow = new TuiActiveRunFlow({
        runtime: {
          getActiveRun: vi.fn(async () => ({
            schemaVersion: 1 as const,
            sessionId: session.sessionId,
            state,
            actions: { steer: false },
          })),
          steer: runtimeSteer,
        } as never,
        controller: {
          snapshot: () => ({ session, sessions: [], status: "idle" }),
          projectOptimisticUserMessage: vi.fn(),
          removeOptimisticUserMessage,
          acceptOptimisticUserMessage: vi.fn(),
          requireLoginForAgentAction: vi.fn(async () => undefined),
        } as never,
        editor: { getText: () => "", setAutocompleteProvider: vi.fn() } as never,
        terminal: {} as never,
        workspaceDir: "/workspace",
        liveRunId: () => "turn-cancelled",
        skillCommands: () => [],
        requireSession: () => session,
        append,
        stage: vi.fn(),
        showInteraction: vi.fn(),
        closeInteraction: vi.fn(() => true),
        onChanged: vi.fn(),
        queueEnabled: true,
      });

      await expect(flow.steer("and now?", { requireActiveTurn: true })).resolves.toBe(false);
      expect(removeOptimisticUserMessage).toHaveBeenCalledOnce();
      expect(runtimeSteer).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
      expect(flow.currentSnapshot()).toMatchObject({
        sessionId: session.sessionId,
        state,
        actions: { steer: false },
      });
    },
  );

  it("still warns when requireActiveTurn encounters non-steerable running work or a pending decision", async () => {
    const session = { sessionId: "session-1", workspaceDir: "/workspace" };
    const append = vi.fn();
    let state: "running" | "decision-blocked" = "running";
    const flow = new TuiActiveRunFlow({
      runtime: {
        getActiveRun: vi.fn(async () => ({
          schemaVersion: 1 as const,
          sessionId: session.sessionId,
          turnId: "turn-compacting",
          state,
          actions: { steer: false },
        })),
        steer: vi.fn(),
      } as never,
      controller: {
        snapshot: () => ({ session, sessions: [], status: "running" }),
        projectOptimisticUserMessage: vi.fn(),
        removeOptimisticUserMessage: vi.fn(),
        acceptOptimisticUserMessage: vi.fn(),
        requireLoginForAgentAction: vi.fn(async () => undefined),
      } as never,
      editor: { getText: () => "", setAutocompleteProvider: vi.fn() } as never,
      terminal: {} as never,
      workspaceDir: "/workspace",
      liveRunId: () => "turn-compacting",
      skillCommands: () => [],
      requireSession: () => session,
      append,
      stage: vi.fn(),
      showInteraction: vi.fn(),
      closeInteraction: vi.fn(() => true),
      onChanged: vi.fn(),
      queueEnabled: true,
    });

    await expect(flow.steer("hello", { requireActiveTurn: true })).resolves.toBe(false);
    expect(append).toHaveBeenLastCalledWith(
      "Steer is not available for the current work.",
      "warning",
    );

    state = "decision-blocked";
    await expect(flow.steer("hello", { requireActiveTurn: true })).resolves.toBe(false);
    expect(append).toHaveBeenLastCalledWith(
      "Resolve the pending question or permission request first.",
      "warning",
    );
  });

  it("self-heals pending interactions on decision-blocked steer in master/single-window mode with specific copy", async () => {
    const session = { sessionId: "session-1", workspaceDir: "/workspace" };
    const append = vi.fn();
    const recoverPendingInteractions = vi.fn(async () => undefined);
    let pendingDecision: "questionnaire" | "permission" | undefined = "questionnaire";
    let ownership:
      | {
          readonly sessionId: string;
          readonly isMaster: boolean;
          readonly otherWindows: number;
          readonly pendingDecision?: "permission" | "questionnaire" | null;
        }
      | undefined = {
      sessionId: session.sessionId,
      isMaster: true,
      otherWindows: 0,
    };

    const flow = new TuiActiveRunFlow({
      runtime: {
        getActiveRun: vi.fn(async () => ({
          schemaVersion: 1 as const,
          sessionId: session.sessionId,
          turnId: "turn-blocked",
          state: "decision-blocked" as const,
          ...(pendingDecision ? { pendingDecision } : {}),
          actions: { steer: false },
        })),
        steer: vi.fn(),
      } as never,
      controller: {
        snapshot: () => ({ session, sessions: [], status: "running" }),
        projectOptimisticUserMessage: vi.fn(),
        removeOptimisticUserMessage: vi.fn(),
        acceptOptimisticUserMessage: vi.fn(),
        requireLoginForAgentAction: vi.fn(async () => undefined),
      } as never,
      editor: { getText: () => "", setAutocompleteProvider: vi.fn() } as never,
      terminal: {} as never,
      workspaceDir: "/workspace",
      liveRunId: () => "turn-blocked",
      skillCommands: () => [],
      requireSession: () => session,
      append,
      stage: vi.fn(),
      showInteraction: vi.fn(),
      closeInteraction: vi.fn(() => true),
      onChanged: vi.fn(),
      recoverPendingInteractions,
      sessionOwnership: () => ownership,
      queueEnabled: true,
    });

    await expect(flow.steer("steer-1", { requireActiveTurn: true })).resolves.toBe(false);
    expect(recoverPendingInteractions).toHaveBeenCalledTimes(1);
    expect(recoverPendingInteractions).toHaveBeenCalledWith(session.sessionId);
    expect(append).toHaveBeenLastCalledWith(
      "Answer or dismiss the pending question first.",
      "warning",
    );

    pendingDecision = "permission";
    await expect(flow.steer("steer-2", { requireActiveTurn: true })).resolves.toBe(false);
    expect(recoverPendingInteractions).toHaveBeenCalledTimes(2);
    expect(append).toHaveBeenLastCalledWith(
      "Approve or deny the pending permission request first.",
      "warning",
    );

    // Fallback to ownership.pendingDecision when activeRun snapshot omits pendingDecision.
    pendingDecision = undefined;
    ownership = {
      sessionId: session.sessionId,
      isMaster: true,
      otherWindows: 1,
      pendingDecision: "questionnaire",
    };
    await expect(flow.steer("steer-3", { requireActiveTurn: true })).resolves.toBe(false);
    expect(recoverPendingInteractions).toHaveBeenCalledTimes(3);
    expect(append).toHaveBeenLastCalledWith(
      "Answer or dismiss the pending question first.",
      "warning",
    );

    // Tolerates recovery errors and still warns with default copy when kind is unknown.
    ownership = undefined;
    recoverPendingInteractions.mockRejectedValueOnce(new Error("rpc failed"));
    await expect(flow.steer("steer-4", { requireActiveTurn: true })).resolves.toBe(false);
    expect(recoverPendingInteractions).toHaveBeenCalledTimes(4);
    expect(append).toHaveBeenLastCalledWith(
      "Resolve the pending question or permission request first.",
      "warning",
    );
  });

  it("skips recovery and explains other-window ownership when steering a non-master decision-blocked session", async () => {
    const session = { sessionId: "session-1", workspaceDir: "/workspace" };
    const append = vi.fn();
    const recoverPendingInteractions = vi.fn(async () => undefined);
    let snapshotDecision: "questionnaire" | "permission" | undefined = "questionnaire";
    let ownershipDecision: "questionnaire" | "permission" | null | undefined = null;

    const flow = new TuiActiveRunFlow({
      runtime: {
        getActiveRun: vi.fn(async () => ({
          schemaVersion: 1 as const,
          sessionId: session.sessionId,
          turnId: "turn-blocked",
          state: "decision-blocked" as const,
          ...(snapshotDecision ? { pendingDecision: snapshotDecision } : {}),
          actions: { steer: false },
        })),
        steer: vi.fn(),
      } as never,
      controller: {
        snapshot: () => ({ session, sessions: [], status: "running" }),
        projectOptimisticUserMessage: vi.fn(),
        removeOptimisticUserMessage: vi.fn(),
        acceptOptimisticUserMessage: vi.fn(),
        requireLoginForAgentAction: vi.fn(async () => undefined),
      } as never,
      editor: { getText: () => "", setAutocompleteProvider: vi.fn() } as never,
      terminal: {} as never,
      workspaceDir: "/workspace",
      liveRunId: () => "turn-blocked",
      skillCommands: () => [],
      requireSession: () => session,
      append,
      stage: vi.fn(),
      showInteraction: vi.fn(),
      closeInteraction: vi.fn(() => true),
      onChanged: vi.fn(),
      recoverPendingInteractions,
      sessionOwnership: () => ({
        sessionId: session.sessionId,
        isMaster: false,
        otherWindows: 1,
        pendingDecision: ownershipDecision,
      }),
      queueEnabled: true,
    });

    await expect(flow.steer("steer-q", { requireActiveTurn: true })).resolves.toBe(false);
    expect(recoverPendingInteractions).not.toHaveBeenCalled();
    expect(append).toHaveBeenLastCalledWith(
      "A pending question is waiting in another window. Answer it there, or send a new message once this turn finishes.",
      "warning",
    );

    snapshotDecision = undefined;
    ownershipDecision = "permission";
    await expect(flow.steer("steer-p", { requireActiveTurn: true })).resolves.toBe(false);
    expect(recoverPendingInteractions).not.toHaveBeenCalled();
    expect(append).toHaveBeenLastCalledWith(
      "A pending permission request is waiting in another window. Resolve it there first.",
      "warning",
    );

    ownershipDecision = null;
    await expect(flow.steer("steer-d", { requireActiveTurn: true })).resolves.toBe(false);
    expect(recoverPendingInteractions).not.toHaveBeenCalled();
    expect(append).toHaveBeenLastCalledWith(
      "Another window holds a pending decision for this session. Resolve it there first.",
      "warning",
    );
  });

  it("falls through to a fresh turn when a stale liveRunId clears after cancel", async () => {
    const session = { sessionId: "session-1", workspaceDir: "/workspace" };
    const append = vi.fn();
    const submit = vi.fn(async () => "succeeded" as const);
    const runProjection = new TuiRunProjection();
    runProjection.markRecoveredTurn("turn-cancelled");
    const activeRunFlow = new TuiActiveRunFlow({
      runtime: {
        getActiveRun: vi.fn(async () => ({
          schemaVersion: 1 as const,
          sessionId: session.sessionId,
          state: "terminal" as const,
          actions: { steer: false },
        })),
        steer: vi.fn(),
      } as never,
      controller: {
        snapshot: () => ({ session, sessions: [], status: "idle" }),
        projectOptimisticUserMessage: vi.fn(),
        removeOptimisticUserMessage: vi.fn(),
        acceptOptimisticUserMessage: vi.fn(),
        requireLoginForAgentAction: vi.fn(async () => undefined),
      } as never,
      editor: { getText: () => "", setAutocompleteProvider: vi.fn() } as never,
      terminal: {} as never,
      workspaceDir: "/workspace",
      liveRunId: () => runProjection.snapshot().latestRuntimeTurnId,
      skillCommands: () => [],
      requireSession: () => session,
      append,
      stage: vi.fn(),
      showInteraction: vi.fn(),
      closeInteraction: vi.fn(() => true),
      onChanged: vi.fn(),
      queueEnabled: true,
    });
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [session],
          session,
          activeTurnId: undefined,
        })),
        hasInProcessRun: vi.fn(() => false),
        submit,
        requireLoginForAgentAction: vi.fn(async () => undefined),
      } as never,
      activeRunFlow,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      sessionMutationFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {
        beginAdmission: vi.fn(),
        cancelAdmission: vi.fn(),
        enqueue: vi.fn(),
      } as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        capture: vi.fn(() => ({ attachments: [] })),
        reserveSubmission: vi.fn(() => ({ attachments: [] })),
        restoreSubmission: vi.fn(),
        completeSubmission: vi.fn(async () => undefined),
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection,
      editor: { restoreSubmittedDraft: vi.fn() } as never,
      surface: {} as never,
      surfaceHost: { setChatFocus: vi.fn() } as never,
      queueEnabled: true,
      liveRunId: () => runProjection.snapshot().latestRuntimeTurnId,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append,
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    const seed = {
      sessionId: session.sessionId,
      editor: {
        schemaVersion: 1 as const,
        text: "and now?",
        cursor: 8,
        pasteCounter: 0,
        pastes: [],
      },
      resources: { attachments: [] },
    };

    await expect(flow.submit("and now?", seed, { busyAction: "steer" })).resolves.toBe("consumed");
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith("and now?", expect.any(Object));
    expect(runProjection.snapshot().latestRuntimeTurnId).toBeUndefined();
    expect(append).not.toHaveBeenCalled();
  });

  it("retries as a fresh turn when sendMessage returns queue-required during post-cancel teardown", async () => {
    const session = { sessionId: "session-1", workspaceDir: "/workspace" };
    const append = vi.fn();
    const submit = vi
      .fn<() => Promise<"queue-required" | "succeeded">>()
      .mockResolvedValueOnce("queue-required")
      .mockResolvedValueOnce("queue-required")
      .mockResolvedValueOnce("succeeded");
    const activeRunFlow = new TuiActiveRunFlow({
      runtime: {
        getActiveRun: vi.fn(async () => ({
          schemaVersion: 1 as const,
          sessionId: session.sessionId,
          state: "terminal" as const,
          actions: { steer: false },
        })),
        steer: vi.fn(),
      } as never,
      controller: {
        snapshot: () => ({ session, sessions: [], status: "idle" }),
        projectOptimisticUserMessage: vi.fn(),
        removeOptimisticUserMessage: vi.fn(),
        acceptOptimisticUserMessage: vi.fn(),
        requireLoginForAgentAction: vi.fn(async () => undefined),
      } as never,
      editor: { getText: () => "", setAutocompleteProvider: vi.fn() } as never,
      terminal: {} as never,
      workspaceDir: "/workspace",
      liveRunId: () => undefined,
      skillCommands: () => [],
      requireSession: () => session,
      append,
      stage: vi.fn(),
      showInteraction: vi.fn(),
      closeInteraction: vi.fn(() => true),
      onChanged: vi.fn(),
      queueEnabled: true,
    });
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller: {
        snapshot: vi.fn(() => ({
          status: "idle" as const,
          sessions: [session],
          session,
          activeTurnId: undefined,
        })),
        hasInProcessRun: vi.fn(() => false),
        submit,
        requireLoginForAgentAction: vi.fn(async () => undefined),
        projectOptimisticUserMessage: vi.fn(),
        removeOptimisticUserMessage: vi.fn(),
      } as never,
      activeRunFlow,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      sessionMutationFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {
        beginAdmission: vi.fn(),
        cancelAdmission: vi.fn(),
        enqueue: vi.fn(),
      } as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        capture: vi.fn(() => ({ attachments: [] })),
        reserveSubmission: vi.fn(() => ({ attachments: [] })),
        restoreSubmission: vi.fn(),
        completeSubmission: vi.fn(async () => undefined),
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: new TuiRunProjection(),
      editor: { restoreSubmittedDraft: vi.fn() } as never,
      surface: {} as never,
      surfaceHost: { setChatFocus: vi.fn() } as never,
      queueEnabled: true,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append,
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });
    const seed = {
      sessionId: session.sessionId,
      editor: {
        schemaVersion: 1 as const,
        text: "and now?",
        cursor: 8,
        pasteCounter: 0,
        pastes: [],
      },
      resources: { attachments: [] },
    };

    await expect(flow.submit("and now?", seed, { busyAction: "steer" })).resolves.toBe("consumed");
    expect(submit).toHaveBeenCalledTimes(3);
    expect(append).not.toHaveBeenCalled();
  });

  it("waits for a cancelled turn's metadata fence and starts a fresh turn instead of warning on steer", async () => {
    const session = { sessionId: "session-cancel-race", workspaceDir: "/workspace" };
    let resolveMetadataFence: ((value: typeof session) => void) | undefined;
    let sendCall = 0;
    let firstTurnAborted = false;
    const append = vi.fn();
    const runtime = {
      createSession: vi.fn(async () => session),
      getSession: vi.fn(async () => {
        if (sendCall === 1 && !resolveMetadataFence) {
          return await new Promise<typeof session>((resolve) => {
            resolveMetadataFence = resolve;
          });
        }
        return session;
      }),
      getActiveRun: vi.fn(async () => ({
        schemaVersion: 1 as const,
        sessionId: session.sessionId,
        state: firstTurnAborted ? ("terminal" as const) : ("running" as const),
        ...(firstTurnAborted ? {} : { turnId: "turn-1" }),
        actions: { steer: !firstTurnAborted },
      })),
      steer: vi.fn(),
      sendMessage: vi.fn(async function* sendMessage(req: { content: string; turnId?: string }): AsyncGenerator<TuiStreamEvent> {
        sendCall += 1;
        if (sendCall === 1) {
          yield { type: "delta", turnId: req.turnId ?? "turn-1", content: "Checking..." };
          firstTurnAborted = true;
          yield { type: "session-status", turnId: req.turnId ?? "turn-1", status: "aborted" };
          yield { type: "done", turnId: req.turnId ?? "turn-1" };
          return;
        }
        yield { type: "delta", turnId: req.turnId ?? "turn-2", content: "Reachable now." };
        yield { type: "done", turnId: req.turnId ?? "turn-2" };
      }),
      abortSession: vi.fn(async () => true),
    };
    const transcript = new TranscriptStore();
    let turnCounter = 0;
    const controller = new TuiChatController({
      runtime: runtime as never,
      transcript,
      workspaceDir: "/workspace",
      createTurnId: () => `turn-${String(++turnCounter)}`,
    });
    const runProjection = new TuiRunProjection();
    const liveRunId = () =>
      controller.snapshot().activeTurnId ?? runProjection.snapshot().latestRuntimeTurnId;
    const activeRunFlow = new TuiActiveRunFlow({
      runtime: runtime as never,
      controller,
      editor: { getText: () => "", setAutocompleteProvider: vi.fn() } as never,
      terminal: {} as never,
      workspaceDir: "/workspace",
      liveRunId,
      skillCommands: () => [],
      requireSession: () => controller.snapshot().session,
      append,
      stage: vi.fn(),
      showInteraction: vi.fn(),
      closeInteraction: vi.fn(() => true),
      onChanged: vi.fn(),
      queueEnabled: true,
    });
    const flow = new TuiCommandFlow({
      workspaceDir: "/workspace",
      controller,
      activeRunFlow,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      sessionMutationFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {
        beginAdmission: vi.fn(),
        cancelAdmission: vi.fn(),
        enqueue: vi.fn(),
      } as never,
      composerDraft: {
        hasContent: vi.fn(() => false),
        capture: vi.fn(() => ({ attachments: [] })),
        reserveSubmission: vi.fn(() => ({ attachments: [] })),
        restoreSubmission: vi.fn(),
        completeSubmission: vi.fn(async () => undefined),
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection,
      editor: { restoreSubmittedDraft: vi.fn() } as never,
      surface: {} as never,
      surfaceHost: { setChatFocus: vi.fn() } as never,
      queueEnabled: true,
      liveRunId,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append,
      setHint: vi.fn(),
      onChanged: vi.fn(),
    });

    const firstTurn = controller.submit("check connectivity");
    await vi.waitFor(() => expect(resolveMetadataFence).toBeTypeOf("function"));
    // UI already settled to idle/cancelled, while controller still holds the metadata fence.
    expect(controller.snapshot().status).toBe("idle");
    expect(controller.snapshot().activeTurnId).toBeUndefined();
    expect(controller.hasInProcessRun()).toBe(true);

    const seed = {
      sessionId: session.sessionId,
      editor: {
        schemaVersion: 1 as const,
        text: "and now?",
        cursor: 8,
        pasteCounter: 0,
        pastes: [],
      },
      resources: { attachments: [] },
    };
    const followUp = flow.submit("and now?", seed, { busyAction: "steer" });
    await vi.waitFor(() => expect(runtime.getActiveRun).toHaveBeenCalled());
    resolveMetadataFence?.(session);

    await expect(firstTurn).resolves.toBe("cancelled");
    await expect(followUp).resolves.toBe("consumed");
    expect(runtime.steer).not.toHaveBeenCalled();
    expect(runtime.sendMessage).toHaveBeenCalledTimes(2);
    expect(runtime.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: "and now?" }),
      expect.any(AbortSignal),
    );
    expect(append).not.toHaveBeenCalled();
  });

  it("triggers fallback interaction recovery when a submitted turn finishes blocked with no open panel", async () => {
    const session = { sessionId: "session-blocked-1", workspaceDir: "/workspace" };
    let hasPending = false;
    let isMaster: boolean | undefined = true;
    const recoverPendingInteractions = vi.fn(async () => undefined);
    const submit = vi.fn(async (_content: string, opts?: { onSessionResolved?: (id: string) => void }) => {
      opts?.onSessionResolved?.(session.sessionId);
      return "blocked" as const;
    });

    const createFlow = () =>
      new TuiCommandFlow({
        workspaceDir: "/workspace",
        controller: {
          snapshot: vi.fn(() => ({ session, sessions: [], status: "idle" as const })),
          submit,
          refreshSessionMetadata: vi.fn(async () => undefined),
        } as never,
        activeRunFlow: {} as never,
        featureFlow: createFeatureFlowMock() as never,
        feedbackFlow: {} as never,
        sessionMutationFlow: {} as never,
        updateFlow: {} as never,
        interactionFlow: {
          handleCommand: vi.fn(async () => false),
          hasPending: vi.fn(() => hasPending),
          showPending: vi.fn(),
        } as never,
        recoverPendingInteractions,
        sessionOwnership: () =>
          isMaster === undefined
            ? undefined
            : { sessionId: session.sessionId, isMaster, otherWindows: isMaster ? 0 : 1 },
        sessionFlow: {} as never,
        queueFlow: {} as never,
        composerDraft: {
          hasContent: vi.fn(() => false),
          capture: vi.fn(() => ({ attachments: [] })),
          reserveSubmission: vi.fn(() => ({ attachments: [] })),
          restoreSubmission: vi.fn(),
          completeSubmission: vi.fn(async () => undefined),
        } as never,
        workspaceRoots: { additionalDirectories: () => [] } as never,
        runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
        editor: {
          getText: () => "",
          setText: vi.fn(),
          restoreSubmittedDraft: vi.fn(),
        } as never,
        surface: {} as never,
        surfaceHost: { setChatFocus: vi.fn() } as never,
        queueEnabled: true,
        liveRunId: () => undefined,
        runtimeStopping: () => false,
        abortLiveTurn: vi.fn(async () => false),
        leaveUi: vi.fn(async () => undefined),
        whenReady: vi.fn(async () => undefined),
        append: vi.fn(),
        setHint: vi.fn(),
        onChanged: vi.fn(),
      });

    const flow = createFlow();

    // Master window + blocked turn + no open interaction → triggers fallback recovery.
    await expect(flow.submit("ask me something")).resolves.toBe("consumed");
    expect(recoverPendingInteractions).toHaveBeenCalledTimes(1);
    expect(recoverPendingInteractions).toHaveBeenCalledWith(session.sessionId);

    // Single-window/embedded (ownership undefined) + rejected recovery → still succeeds cleanly.
    isMaster = undefined;
    recoverPendingInteractions.mockRejectedValueOnce(new Error("transient"));
    await expect(flow.submit("ask again")).resolves.toBe("consumed");
    expect(recoverPendingInteractions).toHaveBeenCalledTimes(2);

    // Non-master window → does NOT attempt recovery.
    isMaster = false;
    await expect(flow.submit("ask from standby")).resolves.toBe("consumed");
    expect(recoverPendingInteractions).toHaveBeenCalledTimes(2);

    // Interaction already open by the time turn returns blocked → skips redundant recovery.
    isMaster = true;
    hasPending = false;
    submit.mockImplementationOnce(async (_content, opts) => {
      opts?.onSessionResolved?.(session.sessionId);
      hasPending = true;
      return "blocked" as const;
    });
    await expect(flow.submit("push already arrived")).resolves.toBe("consumed");
    expect(recoverPendingInteractions).toHaveBeenCalledTimes(2);
  });

  it("handles /suggestions [on|off] via promptSuggestionSetting", async () => {
    let enabled = true;
    const setHint = vi.fn();
    const append = vi.fn();
    const flow = new TuiCommandFlow({
      controller: {
        snapshot: () => ({ status: "idle", sessions: [] }),
      } as never,
      activeRunFlow: {} as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      sessionMutationFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: { hasContent: () => false } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: { snapshot: () => ({ queuedCount: 0 }) } as never,
      editor: { getText: () => "", setText: vi.fn() } as never,
      surface: {} as never,
      surfaceHost: { setChatFocus: vi.fn() } as never,
      queueEnabled: false,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      promptSuggestionSetting: {
        read: vi.fn(async () => enabled),
        write: vi.fn(async (next: boolean) => {
          enabled = next;
          return enabled;
        }),
      },
      append,
      setHint,
      onChanged: vi.fn(),
    });

    await expect(flow.submit("/suggestions")).resolves.toBe("consumed");
    expect(setHint).toHaveBeenLastCalledWith(
      "Next-message suggestions on · shown after each turn · /suggestions off to stop",
    );

    await expect(flow.submit("/suggestions off")).resolves.toBe("consumed");
    expect(enabled).toBe(false);
    expect(setHint).toHaveBeenLastCalledWith(
      "Next-message suggestions off · /suggestions on to resume",
    );

    await expect(flow.submit("/suggestions on")).resolves.toBe("consumed");
    expect(enabled).toBe(true);
    expect(setHint).toHaveBeenLastCalledWith(
      "Next-message suggestions on · shown after each turn · /suggestions off to stop",
    );

    await expect(flow.submit("/suggestions maybe")).resolves.toBe("retained");
    expect(append).toHaveBeenCalledWith("Usage: /suggestions [on | off]", "warning");
  });

  it("holds submissions while a Session is running in another NCode process and refreshes once finished", async () => {
    let snapshot: { sessionId: string; state: string; runningElsewhere?: boolean } = {
      sessionId: "session-foreign",
      state: "running",
      runningElsewhere: true,
    };
    const reconcileOwnerHistory = vi.fn(async () => true);
    const reconcileRuntimeTurn = vi.fn();
    const setHint = vi.fn();
    const submit = vi.fn(async () => "submitted" as const);
    const flow = new TuiCommandFlow({
      controller: {
        snapshot: () => ({
          status: "idle",
          session: { sessionId: "session-foreign", workspaceDir: "/workspace" },
          sessions: [],
        }),
        submit,
        reconcileOwnerHistory,
      } as never,
      activeRunFlow: {
        currentSnapshot: () => snapshot,
        refresh: vi.fn(async () => undefined),
      } as never,
      featureFlow: createFeatureFlowMock() as never,
      feedbackFlow: {} as never,
      sessionMutationFlow: {} as never,
      updateFlow: {} as never,
      interactionFlow: {
        handleCommand: vi.fn(async () => false),
        hasPending: vi.fn(() => false),
      } as never,
      sessionFlow: {} as never,
      queueFlow: {} as never,
      composerDraft: {
        hasContent: () => false,
        restoreSubmission: vi.fn(),
      } as never,
      workspaceRoots: { additionalDirectories: () => [] } as never,
      runProjection: {
        snapshot: () => ({ queuedCount: 0 }),
        reconcileRuntimeTurn,
      } as never,
      editor: { getText: () => "", setText: vi.fn() } as never,
      surface: {} as never,
      surfaceHost: { setChatFocus: vi.fn() } as never,
      queueEnabled: false,
      liveRunId: () => undefined,
      runtimeStopping: () => false,
      abortLiveTurn: vi.fn(async () => false),
      leaveUi: vi.fn(async () => undefined),
      whenReady: vi.fn(async () => undefined),
      append: vi.fn(),
      setHint,
      onChanged: vi.fn(),
    });

    await expect(flow.submit("hold this")).resolves.toBe("retained");
    expect(submit).not.toHaveBeenCalled();
    expect(setHint).toHaveBeenLastCalledWith(
      "This Session is running in another NCode process and is read-only here. Your draft is preserved.",
    );

    snapshot = { sessionId: "session-foreign", state: "idle", runningElsewhere: true };
    await expect(flow.submit("hold this")).resolves.toBe("retained");
    expect(reconcileRuntimeTurn).toHaveBeenCalledWith(undefined);
    expect(reconcileOwnerHistory).toHaveBeenCalledTimes(1);
    expect(setHint).toHaveBeenLastCalledWith(
      "The other NCode process finished; Session refreshed. Press Enter to send your draft.",
    );
  });
});
