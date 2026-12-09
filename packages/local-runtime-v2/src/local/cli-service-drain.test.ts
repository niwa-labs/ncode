import { describe, expect, it, vi } from "vitest";

import { CliService } from "./cli-service.js";

describe("CliService process drain projection", () => {
  it("projects activeBackgroundTaskCount onto beginProcessDrain and defaults missing counts to 0", () => {
    const idle = Promise.resolve();
    const withCount = new CliService({
      applications: {} as never,
      application: {} as never,
      conversation: {} as never,
      turnSystem: {
        processLifecycle: {
          beginDrain: () => ({
            activeTurnCount: 1,
            pendingAdmissionCount: 2,
            activeBackgroundTaskCount: 3,
            idle,
          }),
          tryBeginDrainIfIdle: vi.fn(),
        },
      },
    });
    expect(withCount.beginProcessDrain()).toEqual({
      activeTurnCount: 1,
      pendingAdmissionCount: 2,
      activeBackgroundTaskCount: 3,
      idle,
    });

    const withoutCount = new CliService({
      applications: {} as never,
      application: {} as never,
      conversation: {} as never,
      turnSystem: {
        processLifecycle: {
          beginDrain: () => ({
            activeTurnCount: 0,
            pendingAdmissionCount: 0,
            idle,
          }),
          tryBeginDrainIfIdle: vi.fn(),
        },
      },
    });
    expect(withoutCount.beginProcessDrain()).toEqual({
      activeTurnCount: 0,
      pendingAdmissionCount: 0,
      activeBackgroundTaskCount: 0,
      idle,
    });
  });

  it("projects activeBackgroundTaskCount on both refused and acquired tryBeginProcessDrainIfIdle results", () => {
    const idle = Promise.resolve();
    const tryBeginDrainIfIdle = vi
      .fn()
      .mockReturnValueOnce({
        acquired: false as const,
        activeTurnCount: 0,
        pendingAdmissionCount: 0,
        activeBackgroundTaskCount: 2,
      })
      .mockReturnValueOnce({
        acquired: false as const,
        activeTurnCount: 1,
        pendingAdmissionCount: 0,
      })
      .mockReturnValueOnce({
        acquired: true as const,
        drain: {
          activeTurnCount: 0,
          pendingAdmissionCount: 0,
          idle,
        },
      });
    const cli = new CliService({
      applications: {} as never,
      application: {} as never,
      conversation: {} as never,
      turnSystem: {
        processLifecycle: {
          beginDrain: vi.fn(),
          tryBeginDrainIfIdle,
        },
      },
    });

    expect(cli.tryBeginProcessDrainIfIdle()).toEqual({
      acquired: false,
      activeTurnCount: 0,
      pendingAdmissionCount: 0,
      activeBackgroundTaskCount: 2,
    });
    expect(cli.tryBeginProcessDrainIfIdle()).toEqual({
      acquired: false,
      activeTurnCount: 1,
      pendingAdmissionCount: 0,
      activeBackgroundTaskCount: 0,
    });
    expect(cli.tryBeginProcessDrainIfIdle()).toEqual({
      acquired: true,
      drain: {
        activeTurnCount: 0,
        pendingAdmissionCount: 0,
        activeBackgroundTaskCount: 0,
        idle,
      },
    });
  });
});
