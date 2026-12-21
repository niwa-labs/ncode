import { describe, expect, it } from "vitest";
import {
  parseTuiThreadGoalCommand,
  TUI_THREAD_GOAL_COMMAND_HELP,
} from "../../src/application/thread-goal-command.js";

describe("parseTuiThreadGoalCommand", () => {
  it("opens interactive menu when called with empty args", () => {
    expect(parseTuiThreadGoalCommand("")).toEqual({ kind: "menu" });
    expect(parseTuiThreadGoalCommand("   ")).toEqual({ kind: "menu" });
  });

  it("handles lifecycle subcommands and /goal status", () => {
    expect(parseTuiThreadGoalCommand("status")).toEqual({ kind: "view" });
    expect(parseTuiThreadGoalCommand("STATUS")).toEqual({ kind: "view" });
    expect(parseTuiThreadGoalCommand("status extra").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("help")).toEqual({ kind: "help" });
    expect(parseTuiThreadGoalCommand("pause")).toEqual({ kind: "pause" });
    expect(parseTuiThreadGoalCommand("resume")).toEqual({ kind: "resume" });
    expect(parseTuiThreadGoalCommand("edit")).toEqual({ kind: "edit" });
    expect(parseTuiThreadGoalCommand("clear")).toEqual({ kind: "clear" });
    expect(parseTuiThreadGoalCommand("cancel")).toEqual({ kind: "clear" });
    expect(parseTuiThreadGoalCommand("delete")).toEqual({ kind: "clear" });
  });

  it("parses /goal verify verbatim without quotes and clears on clear/none/off", () => {
    expect(parseTuiThreadGoalCommand("verify pnpm test && pnpm lint")).toEqual({
      kind: "verify",
      verifyCommand: "pnpm test && pnpm lint",
    });
    expect(parseTuiThreadGoalCommand('verify pytest -k "auth and api"')).toEqual({
      kind: "verify",
      verifyCommand: 'pytest -k "auth and api"',
    });
    expect(parseTuiThreadGoalCommand("verify clear")).toEqual({
      kind: "verify",
      verifyCommand: null,
    });
    expect(parseTuiThreadGoalCommand("verify NONE")).toEqual({
      kind: "verify",
      verifyCommand: null,
    });
    expect(parseTuiThreadGoalCommand("verify off")).toEqual({
      kind: "verify",
      verifyCommand: null,
    });
    expect(parseTuiThreadGoalCommand("verify").kind).toBe("error");
  });

  it("parses preset names and overnight alias strictly at the start", () => {
    expect(parseTuiThreadGoalCommand("night")).toEqual({
      kind: "configure",
      timeBudgetSeconds: 43_200,
      turnBudget: 200,
      tokenBudget: null,
    });
    expect(parseTuiThreadGoalCommand("overnight Ship v2")).toEqual({
      kind: "create",
      objective: "Ship v2",
      timeBudgetSeconds: 43_200,
      turnBudget: 200,
      tokenBudget: null,
    });
    expect(parseTuiThreadGoalCommand("Quick fix flaky test")).toEqual({
      kind: "create",
      objective: "fix flaky test",
      timeBudgetSeconds: 1_800,
      turnBudget: 15,
      tokenBudget: null,
    });
    expect(parseTuiThreadGoalCommand("work")).toEqual({
      kind: "configure",
      timeBudgetSeconds: 7_200,
      turnBudget: 50,
      tokenBudget: null,
    });
    expect(parseTuiThreadGoalCommand("day")).toEqual({
      kind: "configure",
      timeBudgetSeconds: 86_400,
      turnBudget: 400,
      tokenBudget: null,
    });
    expect(parseTuiThreadGoalCommand("marathon")).toEqual({
      kind: "configure",
      timeBudgetSeconds: 172_800,
      turnBudget: 800,
      tokenBudget: null,
    });
    expect(parseTuiThreadGoalCommand("unlimited")).toEqual({
      kind: "configure",
      timeBudgetSeconds: null,
      turnBudget: null,
      tokenBudget: null,
    });
    // Preset word inside the objective is NOT consumed.
    expect(parseTuiThreadGoalCommand("Improve the night mode colors")).toEqual({
      kind: "create",
      objective: "Improve the night mode colors",
    });
  });

  it("allows overriding preset fields with explicit limits in any order", () => {
    expect(parseTuiThreadGoalCommand("night 24h t=50M Refactor core")).toEqual({
      kind: "create",
      objective: "Refactor core",
      timeBudgetSeconds: 86_400,
      turnBudget: 200,
      tokenBudget: 50_000_000,
    });
    expect(parseTuiThreadGoalCommand("30m 10r 500kt !pytest Run checks")).toEqual({
      kind: "create",
      objective: "Run checks",
      timeBudgetSeconds: 1_800,
      turnBudget: 10,
      tokenBudget: 500_000,
      verifyCommand: "pytest",
    });
    expect(parseTuiThreadGoalCommand('1d 400r 1bt !"pnpm test && pnpm lint" Ship release')).toEqual({
      kind: "create",
      objective: "Ship release",
      timeBudgetSeconds: 86_400,
      turnBudget: 400,
      tokenBudget: 1_000_000_000,
      verifyCommand: "pnpm test && pnpm lint",
    });
    expect(parseTuiThreadGoalCommand("50mt !'make check'")).toEqual({
      kind: "configure",
      tokenBudget: 50_000_000,
      verifyCommand: "make check",
    });
    // Tokens prefix 'm' never collides with minutes prefix 'm'.
    expect(parseTuiThreadGoalCommand("2h 50mt Ship it")).toEqual({
      kind: "create",
      objective: "Ship it",
      timeBudgetSeconds: 7_200,
      tokenBudget: 50_000_000,
    });
  });

  it("supports clearing fields via time=, rounds=, t=, and budget= directives", () => {
    expect(parseTuiThreadGoalCommand("time=clear rounds=clear t=clear")).toEqual({
      kind: "configure",
      timeBudgetSeconds: null,
      turnBudget: null,
      tokenBudget: null,
    });
    expect(parseTuiThreadGoalCommand("time=2h rounds=50 t=1B")).toEqual({
      kind: "configure",
      timeBudgetSeconds: 7_200,
      turnBudget: 50,
      tokenBudget: 1_000_000_000,
    });
    expect(parseTuiThreadGoalCommand("budget=50K")).toEqual({
      kind: "budget",
      tokenBudget: 50_000,
    });
    expect(parseTuiThreadGoalCommand("budget=1.5B")).toEqual({
      kind: "budget",
      tokenBudget: 1_500_000_000,
    });
    expect(parseTuiThreadGoalCommand("budget=clear")).toEqual({
      kind: "budget",
      tokenBudget: null,
    });
    expect(parseTuiThreadGoalCommand("Ship auth budget=2B")).toEqual({
      kind: "create",
      objective: "Ship auth",
      tokenBudget: 2_000_000_000,
    });
    expect(parseTuiThreadGoalCommand("budget=50M Ship auth")).toEqual({
      kind: "create",
      objective: "Ship auth",
      tokenBudget: 50_000_000,
    });
  });

  it("rejects invalid verify prefixes, double budget, and non-positive values", () => {
    expect(parseTuiThreadGoalCommand("!").kind).toBe("error");
    expect(parseTuiThreadGoalCommand('!"" Ship it').kind).toBe("error");
    expect(parseTuiThreadGoalCommand('!"   "').kind).toBe("error");
    expect(parseTuiThreadGoalCommand('!"unclosed Ship it').kind).toBe("error");
    expect(parseTuiThreadGoalCommand("0m Ship it").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("0r Ship it").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("0mt Ship it").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("budget=50K Ship it budget=100K").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("t=50M fix bug budget=10M").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("50mt fix bug budget=10M").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("t=99999999999999999999").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("99999999999999999999mt").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("99999999999999999999r").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("99999999999999999999d").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("budget=invalid").kind).toBe("error");
    expect(parseTuiThreadGoalCommand("budget").kind).toBe("error");
  });

  it("does not mangle ordinary objective text containing numbers or bangs", () => {
    expect(parseTuiThreadGoalCommand("Fix issue 42 in 30m handler")).toEqual({
      kind: "create",
      objective: "Fix issue 42 in 30m handler",
    });
    expect(parseTuiThreadGoalCommand("Ship fast! Add 10r retry logic")).toEqual({
      kind: "create",
      objective: "Ship fast! Add 10r retry logic",
    });
    expect(parseTuiThreadGoalCommand("Optimize night rendering pipeline")).toEqual({
      kind: "create",
      objective: "Optimize night rendering pipeline",
    });
  });

  it("documents presets, prefixes, verify, and status in help text", () => {
    expect(TUI_THREAD_GOAL_COMMAND_HELP).toContain("/goal");
    expect(TUI_THREAD_GOAL_COMMAND_HELP).toContain("night");
    expect(TUI_THREAD_GOAL_COMMAND_HELP).toContain("t=50M");
    expect(TUI_THREAD_GOAL_COMMAND_HELP).toContain("50mt");
    expect(TUI_THREAD_GOAL_COMMAND_HELP).toContain('!"pnpm test && pnpm lint"');
    expect(TUI_THREAD_GOAL_COMMAND_HELP).toContain("/goal verify");
    expect(TUI_THREAD_GOAL_COMMAND_HELP).toContain("/goal status");
  });
});
