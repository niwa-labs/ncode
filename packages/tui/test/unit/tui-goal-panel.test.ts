import { describe, expect, it, vi } from "vitest";
import type { GlobalThreadGoal } from "@mavis/shared/global-events";
import { TuiGoalFlow } from "../../src/tui/controller/product/goal-flow.js";
import { TuiGoalPanel } from "../../src/tui/features/goal/panel.js";
import {
  DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS,
  detectGoalPreset,
} from "../../src/tui/features/goal/presets.js";
import { stripAnsi, visibleWidth } from "../../src/tui/rendering/text.js";

const KEY = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  enter: "\r",
  escape: "\x1b",
  backspace: "\x7f",
  ctrlS: "\x13",
  ctrlR: "\x12",
  tab: "\t",
};

const existingGoal: GlobalThreadGoal = {
  goalId: "goal-42",
  sessionId: "session-a",
  objective: "Migrate auth service",
  status: "active",
  createdAt: 100,
  updatedAt: 200,
  tokensUsed: 1_200_000,
  turnsUsed: 3,
  timeUsedSeconds: 1_080,
  tokenBudget: 50_000_000,
  turnBudget: 200,
  timeBudgetSeconds: 43_200,
  verifyCommand: "pnpm test",
  verifyTimeoutSeconds: 120,
  verificationMode: "subagent",
  lastVerification: {
    backend: "command",
    verdict: "not_met",
    reason: "1 failure",
    missing: [],
    notMetStreak: 1,
    at: 250,
    commandCheck: {
      command: "pnpm test",
      exitCode: 1,
      timedOut: false,
      durationMs: 1_100,
      passed: false,
    },
  },
  statusReason: null,
  hasKickoffAttachments: false,
};

function createEmptyDraft() {
  return {
    objective: "",
    timeBudgetSeconds: null,
    turnBudget: null,
    tokenBudget: null,
    verifyCommand: null,
    verifyTimeoutSeconds: DEFAULT_GOAL_VERIFY_TIMEOUT_SECONDS,
    verificationMode: null,
  };
}

describe("TuiGoalPanel", () => {
  it("cycles presets with ←/→ and switches to Custom when an individual limit changes", () => {
    const requestRender = vi.fn();
    const panel = new TuiGoalPanel({
      initial: createEmptyDraft(),
      onSubmit: vi.fn(async () => undefined),
      onClose: vi.fn(),
      requestRender,
    });

    expect(detectGoalPreset(panel.currentDraft())).toBe("unlimited");

    // Step right: Quick (30m / 15r)
    panel.handleInput(KEY.right);
    expect(panel.currentDraft()).toMatchObject({
      timeBudgetSeconds: 1_800,
      turnBudget: 15,
      tokenBudget: null,
    });
    expect(detectGoalPreset(panel.currentDraft())).toBe("quick");

    // Step right twice more: Work -> Night (12h / 200r)
    panel.handleInput(KEY.right);
    panel.handleInput(KEY.right);
    expect(panel.currentDraft()).toMatchObject({
      timeBudgetSeconds: 43_200,
      turnBudget: 200,
      tokenBudget: null,
    });
    expect(detectGoalPreset(panel.currentDraft())).toBe("night");

    // Move to Time limit (preset -> objective -> time) and bump once -> 24h (Custom!)
    panel.handleInput(KEY.down);
    panel.handleInput(KEY.down);
    expect(panel.focusedRow()).toBe("time");
    panel.handleInput(KEY.right);
    expect(panel.currentDraft().timeBudgetSeconds).toBe(86_400);
    expect(panel.currentDraft().turnBudget).toBe(200);
    expect(detectGoalPreset(panel.currentDraft())).toBe("custom");
    expect(stripAnsi(panel.renderViewport(100, 28).join("\n"))).toContain("Custom");
  });

  it("supports inline editing of Objective and Verify command with Esc cancelling only edit mode", () => {
    const onClose = vi.fn();
    const panel = new TuiGoalPanel({
      initial: createEmptyDraft(),
      onSubmit: vi.fn(async () => undefined),
      onClose,
      requestRender: vi.fn(),
    });

    // Move to Objective and edit inline
    panel.handleInput(KEY.down);
    expect(panel.focusedRow()).toBe("objective");
    panel.handleInput(KEY.enter);
    expect(panel.isEditingText()).toBe(true);
    panel.handleInput("Ship auth");
    panel.handleInput(KEY.enter);
    expect(panel.isEditingText()).toBe(false);
    expect(panel.currentDraft().objective).toBe("Ship auth");

    // Cancel edit restores previous objective and does NOT close panel
    panel.handleInput(KEY.enter);
    panel.handleInput(" oops");
    panel.handleInput(KEY.escape);
    expect(panel.isEditingText()).toBe(false);
    expect(panel.currentDraft().objective).toBe("Ship auth");
    expect(onClose).not.toHaveBeenCalled();

    // Move to Verify command, set it, then clear with Backspace
    panel.handleInput(KEY.down); // time
    panel.handleInput(KEY.down); // turns
    panel.handleInput(KEY.down); // tokens
    panel.handleInput(KEY.down); // verifyCommand
    expect(panel.focusedRow()).toBe("verifyCommand");
    panel.handleInput(KEY.enter);
    panel.handleInput("pnpm test && pnpm lint");
    panel.handleInput(KEY.enter);
    expect(panel.currentDraft().verifyCommand).toBe("pnpm test && pnpm lint");

    panel.handleInput(KEY.backspace);
    expect(panel.currentDraft().verifyCommand).toBeNull();
  });

  it("shows contextual descriptions for Fresh tokens, Verify command, and LLM verifier", () => {
    const panel = new TuiGoalPanel({
      initial: createEmptyDraft(),
      onSubmit: vi.fn(async () => undefined),
      onClose: vi.fn(),
      requestRender: vi.fn(),
    });

    // tokens row
    panel.handleInput(KEY.down); // objective
    panel.handleInput(KEY.down); // time
    panel.handleInput(KEY.down); // turns
    panel.handleInput(KEY.down); // tokens
    const tokensScreen = stripAnsi(panel.renderViewport(100, 30).join("\n"));
    expect(tokensScreen).toContain("fresh non-cached input + output tokens");

    // verifyCommand row
    panel.handleInput(KEY.down);
    const verifyScreen = stripAnsi(panel.renderViewport(100, 30).join("\n"));
    expect(verifyScreen).toContain("Operator-only shell gate");

    // verificationMode row
    panel.handleInput(KEY.down); // verifyTimeout
    panel.handleInput(KEY.down); // verificationMode
    const modeScreen = stripAnsi(panel.renderViewport(100, 30).join("\n")).replace(/[│\s]+/g, " ");
    expect(modeScreen).toContain("Runs after the shell check passes");
    expect(modeScreen).toContain("never disables an enabled LLM verifier");

    panel.handleInput(KEY.right);
    expect(panel.currentDraft().verificationMode).toBe("subagent");
    panel.handleInput(KEY.right);
    expect(panel.currentDraft().verificationMode).toBe("evaluator");
    panel.handleInput(KEY.right);
    expect(panel.currentDraft().verificationMode).toBe("none");
  });

  it("validates required objective on submit and supports Ctrl+S, Ctrl+R, pause/resume, and clear", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const onClose = vi.fn();
    const newPanel = new TuiGoalPanel({
      initial: createEmptyDraft(),
      onSubmit,
      onClose,
      requestRender: vi.fn(),
    });

    newPanel.handleInput(KEY.ctrlS);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(newPanel.focusedRow()).toBe("objective");
    expect(stripAnsi(newPanel.renderViewport(100, 28).join("\n"))).toContain("Enter an objective");

    const onTogglePause = vi.fn(async () => ({ ...existingGoal, status: "paused" as const }));
    const onClear = vi.fn(async () => undefined);
    const editSubmit = vi.fn(async () => undefined);
    const editClose = vi.fn();
    const editPanel = new TuiGoalPanel({
      initial: {
        objective: existingGoal.objective,
        timeBudgetSeconds: existingGoal.timeBudgetSeconds,
        turnBudget: existingGoal.turnBudget,
        tokenBudget: existingGoal.tokenBudget,
        verifyCommand: existingGoal.verifyCommand,
        verifyTimeoutSeconds: existingGoal.verifyTimeoutSeconds ?? 120,
        verificationMode: existingGoal.verificationMode,
      },
      existingGoal,
      onSubmit: editSubmit,
      onTogglePause,
      onClear,
      onClose: editClose,
      requestRender: vi.fn(),
    });

    const initialScreen = stripAnsi(editPanel.renderViewport(100, 30).join("\n"));
    expect(initialScreen).toContain("Verify command failed (exit 1)");
    expect(initialScreen).toContain("3/200 turns");
    expect(initialScreen).toContain("18m/12h");

    // Toggle pause with 'p'
    editPanel.handleInput("p");
    await Promise.resolve();
    expect(onTogglePause).toHaveBeenCalledOnce();

    // Reset limits with Ctrl+R (preserves objective)
    editPanel.handleInput(KEY.ctrlR);
    expect(editPanel.currentDraft()).toEqual({
      objective: "Migrate auth service",
      timeBudgetSeconds: null,
      turnBudget: null,
      tokenBudget: null,
      verifyCommand: null,
      verifyTimeoutSeconds: 120,
      verificationMode: null,
    });

    // Clear with 'x'
    editPanel.handleInput("x");
    await Promise.resolve();
    expect(onClear).toHaveBeenCalledOnce();
    expect(editClose).toHaveBeenCalledOnce();
  });

  it("fits cleanly inside both wide and narrow terminal widths", () => {
    const panel = new TuiGoalPanel({
      initial: {
        objective: "Ship full TUI Goal panel with long objective text that should truncate cleanly",
        timeBudgetSeconds: 43_200,
        turnBudget: 200,
        tokenBudget: 50_000_000,
        verifyCommand: "pnpm test && pnpm typecheck && pnpm lint",
        verifyTimeoutSeconds: 300,
        verificationMode: "subagent",
      },
      existingGoal,
      onSubmit: vi.fn(async () => undefined),
      onTogglePause: vi.fn(async () => undefined),
      onClear: vi.fn(async () => undefined),
      onClose: vi.fn(),
      requestRender: vi.fn(),
    });

    for (const [width, height] of [
      [110, 28],
      [64, 24],
      [36, 18],
    ] as const) {
      const lines = panel.renderViewport(width, height);
      expect(lines.length).toBeLessThanOrEqual(height);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    }
  });
});

describe("TuiGoalFlow interactive menu and Variant 1 commands", () => {
  function setupFlow(goal: GlobalThreadGoal | undefined) {
    let shownPanel: TuiGoalPanel | undefined;
    const runtime = {
      isGoalEnabled: () => true,
      getGoal: vi.fn(async () => goal),
      createGoal: vi.fn(async (input: Record<string, unknown>) => ({
        ...existingGoal,
        ...input,
      })),
      patchGoal: vi.fn(async (_sessionId: string, patch: Record<string, unknown>) => ({
        ...(goal ?? existingGoal),
        ...patch,
      })),
      clearGoal: vi.fn(async () => true),
    };
    const surface = {
      show: vi.fn((panel: unknown) => {
        shownPanel = panel as TuiGoalPanel;
      }),
      close: vi.fn(),
      request: vi.fn(),
    };
    const append = vi.fn();
    const setHint = vi.fn();
    const banner = { setGoal: vi.fn(), getGoal: vi.fn(() => goal) };
    const flow = new TuiGoalFlow({
      runtime: runtime as never,
      currentSessionId: () => "session-a",
      banner: banner as never,
      composerDraft: {
        capture: vi.fn(() => ({ text: "", attachments: [] })),
        reserveSubmission: vi.fn(),
        completeSubmission: vi.fn(async () => undefined),
        restoreSubmission: vi.fn(),
      } as never,
      editor: {} as never,
      surfaceHost: {} as never,
      surface,
      append,
      setHint,
      onChanged: vi.fn(),
    });
    return {
      flow,
      runtime,
      surface,
      append,
      setHint,
      banner,
      getShownPanel: () => shownPanel,
    };
  }

  it("opens TuiGoalPanel on empty /goal and pre-fills configure-only prefixes when no goal exists", async () => {
    const { flow, surface, getShownPanel } = setupFlow(undefined);
    await expect(flow.execute("")).resolves.toBe("consumed");
    expect(surface.show).toHaveBeenCalledOnce();
    expect(getShownPanel()).toBeInstanceOf(TuiGoalPanel);

    await expect(flow.execute('night t=50M !"pnpm test"')).resolves.toBe("consumed");
    expect(getShownPanel()?.currentDraft()).toMatchObject({
      timeBudgetSeconds: 43_200,
      turnBudget: 200,
      tokenBudget: 50_000_000,
      verifyCommand: "pnpm test",
    });
  });

  it("patches active goal on configure and /goal verify without changing objective", async () => {
    const { flow, runtime, setHint } = setupFlow(existingGoal);
    await expect(flow.execute("24h 400r")).resolves.toBe("consumed");
    expect(runtime.patchGoal).toHaveBeenCalledWith("session-a", {
      timeBudgetSeconds: 86_400,
      turnBudget: 400,
    });
    expect(setHint).toHaveBeenCalledWith("Goal limits updated.");

    await expect(flow.execute("verify pnpm test && pnpm lint")).resolves.toBe("consumed");
    expect(runtime.patchGoal).toHaveBeenCalledWith("session-a", {
      verifyCommand: "pnpm test && pnpm lint",
    });
    expect(setHint).toHaveBeenCalledWith("Verify command updated.");
  });

  it("forwards all Variant 1 prefixes to createGoal", async () => {
    const { flow, runtime } = setupFlow(undefined);
    await expect(
      flow.execute('night 50mt !"pnpm test" Ship release'),
    ).resolves.toBe("consumed");
    expect(runtime.createGoal).toHaveBeenCalledWith({
      sessionId: "session-a",
      objective: "Ship release",
      timeBudgetSeconds: 43_200,
      turnBudget: 200,
      tokenBudget: 50_000_000,
      verifyCommand: "pnpm test",
    });
  });

  it("hints how to raise/clear exhausted limits when resuming a budget_limited Goal", async () => {
    const { flow, append, runtime } = setupFlow({
      ...existingGoal,
      status: "budget_limited",
      statusReason: "budget_limited(active_time)",
    });
    await expect(flow.execute("resume")).resolves.toBe("consumed");
    expect(runtime.patchGoal).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledWith(
      expect.stringContaining("/goal 24h, /goal 400r, /goal t=clear"),
      "warning",
    );
  });

  it("sends only changed verifyCommand when editing a budget_limited(main_turn) Goal via panel", async () => {
    const budgetLimitedGoal: GlobalThreadGoal = {
      ...existingGoal,
      status: "budget_limited",
      statusReason: "budget_limited(main_turn)",
      turnBudget: 5,
      turnsUsed: 5,
      verifyCommand: null,
      verifyTimeoutSeconds: null,
    };
    const { flow, runtime, surface, getShownPanel } = setupFlow(budgetLimitedGoal);
    await flow.execute("");
    const panel = getShownPanel()!;

    // Move to verifyCommand: preset -> objective -> time -> turns -> tokens -> verifyCommand
    for (let i = 0; i < 5; i += 1) panel.handleInput(KEY.down);
    expect(panel.focusedRow()).toBe("verifyCommand");
    panel.handleInput(KEY.enter);
    panel.handleInput("pnpm test");
    panel.handleInput(KEY.enter);
    panel.handleInput(KEY.ctrlS);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runtime.patchGoal).toHaveBeenCalledTimes(1);
    expect(runtime.patchGoal).toHaveBeenCalledWith("session-a", {
      verifyCommand: "pnpm test",
    });
    expect(surface.close).toHaveBeenCalledWith(panel);
  });

  it("closes cleanly without calling patchGoal when submitting an unchanged existing Goal", async () => {
    const { flow, runtime, surface, getShownPanel } = setupFlow(existingGoal);
    await flow.execute("");
    const panel = getShownPanel()!;

    panel.handleInput(KEY.ctrlS);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runtime.patchGoal).not.toHaveBeenCalled();
    expect(surface.close).toHaveBeenCalledWith(panel);
  });

  it("rejects clearing objective inline on an existing Goal without calling patchGoal", async () => {
    const { flow, runtime, surface, getShownPanel } = setupFlow(existingGoal);
    await flow.execute("");
    const panel = getShownPanel()!;

    panel.handleInput(KEY.down); // objective
    expect(panel.focusedRow()).toBe("objective");
    panel.handleInput(KEY.enter);
    panel.handleInput("\x15"); // Ctrl+U deletes from cursor (end) to start
    panel.handleInput(KEY.enter);
    expect(panel.currentDraft().objective).toBe("");

    panel.handleInput(KEY.ctrlS);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runtime.patchGoal).not.toHaveBeenCalled();
    expect(surface.close).not.toHaveBeenCalled();
    expect(stripAnsi(panel.renderViewport(100, 28).join("\n"))).toContain(
      "Objective cannot be empty.",
    );
  });

  it.each(["blocked", "usage_limited"] as const)(
    "renders 'p resume' and resumes a %s Goal when pressing p",
    async (status) => {
      const goal: GlobalThreadGoal = {
        ...existingGoal,
        status,
        statusReason: status === "usage_limited" ? "usage_limited(provider_quota)" : null,
      };
      const { flow, runtime, getShownPanel } = setupFlow(goal);
      await flow.execute("");
      const panel = getShownPanel()!;

      expect(stripAnsi(panel.renderViewport(100, 28).join("\n"))).toContain("p resume");
      panel.handleInput("p");
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(runtime.patchGoal).toHaveBeenCalledWith("session-a", { status: "active" });
    },
  );
});
