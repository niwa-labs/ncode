import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfigFromRaw } from "../src/config.js";

let dataDir: string;

beforeEach(() => {
  dataDir = fs.mkdtempSync(join(os.tmpdir(), "mcode-mcp-tool-search-"));
  vi.stubEnv("MINIMAX_DATA_DIR", dataDir);
  vi.stubEnv("__MAVIS_RUNTIME_DATA_DIR", dataDir);
  vi.stubEnv("__MAVIS_RUNTIME_DISABLE_GIT_AUTO_CONFIG", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function mcpToolSearch(raw: Record<string, unknown>) {
  return resolveConfigFromRaw(raw, dataDir).mcpToolSearch;
}

describe("mcpToolSearch config parsing", () => {
  it("is absent by default", () => {
    expect(mcpToolSearch({})).toBeUndefined();
    expect(mcpToolSearch({ mcpToolSearch: {} })).toBeUndefined();
  });

  it("parses perServerMaxInlineTools, deferExternalToolsOnly, and per-server disclosure overrides", () => {
    expect(
      mcpToolSearch({
        mcpToolSearch: {
          enabled: true,
          modelWhitelist: ["*"],
          perServerMaxInlineTools: 20,
          deferExternalToolsOnly: true,
          servers: {
            niwa: "deferred",
            git: "inline",
            linear: true,
            sqlite: false,
            github: { defer: true },
            sentry: { defer: false },
            slack: { disclosure: "deferred" },
            precedence: { disclosure: "inline", defer: true },
          },
        },
      }),
    ).toEqual({
      enabled: true,
      modelWhitelist: ["*"],
      perServerMaxInlineTools: 20,
      deferExternalToolsOnly: true,
      servers: {
        niwa: "deferred",
        git: "inline",
        linear: "deferred",
        sqlite: "inline",
        github: "deferred",
        sentry: "inline",
        slack: "deferred",
        precedence: "inline",
      },
    });
  });

  it("ignores invalid server entries and non-finite numeric fields", () => {
    expect(
      mcpToolSearch({
        mcpToolSearch: {
          perServerMaxInlineTools: Number.NaN,
          deferExternalToolsOnly: "yes",
          servers: {
            "": "deferred",
            badMode: "auto",
            badObj: { defer: "yes" },
            valid: { defer: true },
          },
        },
      }),
    ).toEqual({
      servers: {
        valid: "deferred",
      },
    });
  });
});
