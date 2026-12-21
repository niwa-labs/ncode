import { describe, expect, it, vi } from "vitest";
import {
  createTuiCommandCatalog,
  type TuiCommandContext,
} from "../../../../src/tui/commands/catalog.js";

describe("MiniMax Code TUI command catalog in side conversations", () => {
  const sideContext: TuiCommandContext = {
    hasSession: true,
    hasParentSession: true,
    managedTokenPresent: true,
    queueEnabled: true,
    hasLiveRun: false,
    hasPendingInteraction: false,
    queuedCount: 0,
    canRetry: false,
    sideMode: true,
  };

  it("lets a side conversation run diagnostics and send feedback in place", async () => {
    const doctorHandler = vi.fn();
    const feedbackHandler = vi.fn();
    const quitHandler = vi.fn();
    const catalog = createTuiCommandCatalog(
      [],
      { doctor: doctorHandler, feedback: feedbackHandler, quit: quitHandler },
      () => sideContext,
    );

    await expect(catalog.dispatch("/doctor")).resolves.toMatchObject({ status: "handled" });
    await expect(catalog.dispatch("/feedback side reply failed")).resolves.toMatchObject({
      status: "handled",
    });
    expect(doctorHandler).toHaveBeenCalledOnce();
    expect(feedbackHandler).toHaveBeenCalledOnce();

    // /quit stays blocked: leaving from the side view would abort only the
    // side Turn and skip side cleanup, unlike quitting from the main view.
    await expect(catalog.dispatch("/quit")).resolves.toMatchObject({ status: "unavailable" });
    expect(quitHandler).not.toHaveBeenCalled();
  });

  it("keeps commands that mutate Sessions unavailable in a side conversation", async () => {
    const sessionsHandler = vi.fn();
    const catalog = createTuiCommandCatalog([], { sessions: sessionsHandler }, () => sideContext);

    await expect(catalog.dispatch("/sessions")).resolves.toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("unavailable in side conversations"),
    });
    expect(sessionsHandler).not.toHaveBeenCalled();
  });
});

describe('manual compaction discovery', () => {
  it('shows /compact before the first turn and routes it to the session-aware handler', async () => {
    const compact = vi.fn();
    const catalog = createTuiCommandCatalog([], { compact }, () => ({
      hasSession: false, hasParentSession: false, managedTokenPresent: false,
      queueEnabled: true, hasLiveRun: false, queuedCount: 0, canRetry: false,
    }));
    expect(catalog.slashCommands.map(({ name }) => name)).toContain('compact');
    await expect(catalog.dispatch('/compact')).resolves.toMatchObject({ status: 'handled' });
    expect(compact).toHaveBeenCalledOnce();
  });

  it('submits bare /goal on Enter while keeping argument completions available', () => {
    const catalog = createTuiCommandCatalog([], {}, () => ({
      hasSession: true,
      hasParentSession: false,
      managedTokenPresent: false,
      queueEnabled: true,
      hasLiveRun: false,
      queuedCount: 0,
      canRetry: false,
    }));
    const goal = catalog.slashCommands.find(({ name }) => name === 'goal');
    expect(goal?.submitOnEnter).toBe(true);
    expect(goal?.getArgumentCompletions).toBeTypeOf('function');
  });
});
