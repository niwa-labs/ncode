import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  acknowledgeConfigIssues,
  getConfig,
  readProfileConfigNotice,
  resetConfig,
  resolveConfigFromRaw,
} from "../src/config.js";
import {
  buildConfigNotice,
  createSectionResolver,
  formatConfigIssue,
  formatConfigIssueNotice,
  maskConfigErrorMessage,
  readConfigDocumentLenient,
  type ConfigIssue,
} from "../src/config-issues.js";
import {
  CONFIG_RESET_PENDING_FILE,
  CONFIG_STATE_FILE,
  CONFIG_STATE_LOCK_FILE,
  readConfigState,
  reconcileConfigState,
  sha256Text,
} from "../src/config-state.js";
import {
  ConfigFileError,
  inspectConfigIssues,
  loadConfigFromFile,
} from "../src/file-loader.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ncode-config-issues-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeConfig(text: string): string {
  const file = path.join(dir, "config.yaml");
  fs.writeFileSync(file, text);
  return file;
}

describe("maskConfigErrorMessage", () => {
  it("hides quoted values except enumerated sandbox modes", () => {
    expect(maskConfigErrorMessage(new Error('Invalid sandbox.filesystem.policy.mode "bogus"'))).toBe(
      'Invalid sandbox.filesystem.policy.mode "bogus"',
    );
    expect(maskConfigErrorMessage(new Error('Invalid sandbox.network.deniedDomains entry "a b.example"'))).toBe(
      'Invalid sandbox.network.deniedDomains entry "…"',
    );
    expect(maskConfigErrorMessage(new Error('Invalid sandbox.localAccess "x y z"'))).toBe(
      'Invalid sandbox.localAccess "…"',
    );
  });

  it("collapses whitespace and control characters, and bounds the length", () => {
    expect(maskConfigErrorMessage(new Error("a\n  b\u001b[31mc"))).toBe("a b [31mc");
    expect(maskConfigErrorMessage(new Error("  "))).toBe("Invalid configuration");
    const long = maskConfigErrorMessage(new Error("x".repeat(1000)));
    expect(long).toHaveLength(300);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("createSectionResolver", () => {
  it("drops the failing section and lets the parser supply the default", () => {
    const issues: ConfigIssue[] = [];
    const resolve = createSectionResolver({ a: "bad", b: 1 }, issues);
    const value = resolve("a", (raw) => {
      if (raw.a !== undefined) throw new Error("nope");
      return "default";
    });
    expect(value).toBe("default");
    expect(issues).toEqual([{ kind: "invalid_section", section: "a", message: "nope" }]);
  });

  it("uses the fallback, then rethrows, when the parser fails without the section", () => {
    const parse = () => {
      throw new Error("always");
    };
    expect(createSectionResolver({}, [])("a", parse, () => "fallback")).toBe("fallback");
    expect(() => createSectionResolver({}, [])("a", parse)).toThrow("always");
  });
});

describe("resolveConfigFromRaw", () => {
  it("reports nothing for a valid config", () => {
    const config = resolveConfigFromRaw({}, dir);
    expect(config.configIssues).toEqual([]);
    expect(config.plugins).toEqual({ forbidden: [], onlyOfficial: false });
  });

  it("resets an invalid section to its default instead of throwing", () => {
    const config = resolveConfigFromRaw(
      { sandbox: { enabled: false, filesystem: { policy: { mode: "bogus" } } }, logLevel: "debug" },
      dir,
    );
    expect(config.logLevel).toBe("debug");
    expect(config.sandbox.enabled).toBe(false);
    expect(config.configIssues).toEqual([
      {
        kind: "invalid_section",
        section: "sandbox",
        message: 'Invalid sandbox.filesystem.policy.mode "bogus"',
      },
    ]);
  });

  describe("an invalid sandbox section never turns the sandbox off by itself", () => {
    it.each([
      ["a bad list value", { enabled: true, filesystem: { denyWrite: "x" } }],
      ["an unknown key", { enabled: true, bogusKey: 1 }],
      ["a mistyped policy mode", { enabled: true, filesystem: { policy: { mode: "bogus" } } }],
      ["no enabled flag", { bogusKey: 1 }],
      ["a non-object section", "yes"],
      ["an array section", [1]],
      ["enabled set to a string", { enabled: "false", bogusKey: 1 }],
    ])("falls back to enabled sandbox and reports %s", (_name, sandbox) => {
      const config = resolveConfigFromRaw({ sandbox }, dir);
      expect(config.sandbox.enabled).toBe(true);
      expect(config.configIssues).toMatchObject([{ kind: "invalid_section", section: "sandbox" }]);
    });

    it("keeps the cause out of the notice text but still names the problem", () => {
      const config = resolveConfigFromRaw(
        { sandbox: { enabled: true, network: { deniedDomains: ["secret.example"], bogus: 1 } } },
        dir,
      );
      expect(config.sandbox.enabled).toBe(true);
      expect(config.configIssues).toMatchObject([
        { kind: "invalid_section", section: "sandbox", message: expect.stringMatching(/Unknown sandbox\.network\.bogus/) },
      ]);
    });

    it("resets only when the section plainly says enabled: false, and reports it", () => {
      const config = resolveConfigFromRaw({ sandbox: { enabled: false, bogusKey: 1 } }, dir);

      expect(config.sandbox.enabled).toBe(false);
      expect(config.configIssues).toMatchObject([
        { kind: "invalid_section", section: "sandbox", message: "Unknown sandbox.bogusKey" },
      ]);
    });

    it("accepts a valid enabled sandbox as before", () => {
      const config = resolveConfigFromRaw({ sandbox: { enabled: true } }, dir);

      expect(config.sandbox.enabled).toBe(true);
      expect(config.configIssues).toEqual([]);
    });

    it("rejects an explicit config file when invalidSections is reject", () => {
      const file = writeConfig("sandbox:\n  enabled: true\n  bogusKey: 1\n");

      expect(() => loadConfigFromFile(file, { dataDir: dir, invalidSections: "reject" })).toThrow(
        /Config has invalid settings/,
      );
    });
  });

  it("turns skillEvolve off when its section is invalid", () => {
    const config = resolveConfigFromRaw(
      { skillEvolve: { lifecycle: { staleThresholdDays: 90, archiveThresholdDays: 30 } } },
      dir,
    );
    expect(config.skillEvolve.enabled).toBe(false);
    expect(config.skillEvolve.proposal.enabled).toBe(false);
    expect(config.configIssues).toMatchObject([
      { kind: "invalid_section", section: "skillEvolve", failClosed: true },
    ]);
  });

  it("limits plugins to official ones and keeps readable deny-list names", () => {
    const config = resolveConfigFromRaw(
      { plugins: { forbidden: [" Bad-Plugin ", "", 3, "Other"] } },
      dir,
    );
    expect(config.plugins).toEqual({
      forbidden: ["bad-plugin", "other"],
      onlyOfficial: true,
    });
    expect(config.configIssues).toMatchObject([
      { kind: "invalid_section", section: "plugins", failClosed: true },
    ]);
  });

  it("parses a valid plugin deny-list", () => {
    const config = resolveConfigFromRaw({ plugins: { forbidden: ["A", "a ", "B"] } }, dir);
    expect(config.plugins).toEqual({ forbidden: ["a", "b"], onlyOfficial: false });
  });

  it("fails plugins closed and lists file issues first when the file was unusable", () => {
    const fileIssues: ConfigIssue[] = [
      { kind: "invalid_yaml", line: 2, message: "", failClosed: true },
    ];
    const config = resolveConfigFromRaw({ sandbox: { enabled: false, bogusKey: 1 } }, dir, {
      fileIssues,
    });
    expect(config.plugins).toEqual({ forbidden: [], onlyOfficial: true });
    expect(config.configIssues.map((issue) => issue.kind)).toEqual([
      "invalid_yaml",
      "invalid_section",
    ]);
  });
});

describe("readConfigDocumentLenient", () => {
  it("treats a missing or empty file as no problem and reports exists/sha256", () => {
    expect(readConfigDocumentLenient(path.join(dir, "missing.yaml"))).toEqual({
      raw: {},
      issues: [],
      exists: false,
    });
    expect(readConfigDocumentLenient(writeConfig(""))).toEqual({
      raw: {},
      issues: [],
      exists: true,
      sha256: sha256Text(""),
    });
  });

  it("reports invalid YAML with its line and fails closed", () => {
    const document = readConfigDocumentLenient(writeConfig("a: 1\nb: [unclosed\n"));
    expect(document.raw).toEqual({});
    expect(document.issues).toMatchObject([{ kind: "invalid_yaml", failClosed: true }]);
    expect(document.issues[0]?.line).toBeGreaterThan(0);
  });

  it("reports a non-mapping root", () => {
    expect(readConfigDocumentLenient(writeConfig("- a\n- b\n")).issues).toMatchObject([
      { kind: "invalid_root", failClosed: true },
    ]);
  });

  it("reports an unreadable path", () => {
    expect(readConfigDocumentLenient(dir).issues).toMatchObject([
      { kind: "unreadable", failClosed: true },
    ]);
  });
});

describe("inspectConfigIssues and loadConfigFromFile", () => {
  it("never throws and describes a broken file", () => {
    const file = writeConfig("a: [unclosed\n");
    expect(inspectConfigIssues(file, dir)).toMatchObject([{ kind: "invalid_yaml" }]);
    expect(inspectConfigIssues(path.join(dir, "missing.yaml"), dir)).toEqual([]);
  });

  it("tolerates an invalid section by default and rejects it on request", () => {
    const file = writeConfig(
      "sandbox:\n  enabled: false\n  network:\n    policy:\n      mode: bogus\n",
    );
    expect(loadConfigFromFile(file, { dataDir: dir }).configIssues).toMatchObject([
      { section: "sandbox" },
    ]);
    expect(() => loadConfigFromFile(file, { dataDir: dir, invalidSections: "reject" })).toThrowError(
      expect.objectContaining({ code: "CONFIG_SECTION_INVALID" }),
    );
    expect(() => loadConfigFromFile(file, { dataDir: dir, invalidSections: "reject" })).toThrow(
      ConfigFileError,
    );
  });

  it("still throws for an unparseable explicit file", () => {
    const file = writeConfig("a: [unclosed\n");
    expect(() => loadConfigFromFile(file, { dataDir: dir })).toThrowError(
      expect.objectContaining({ code: "CONFIG_PARSE_FAILED" }),
    );
  });
});

describe("formatConfigIssueNotice", () => {
  it("is empty without issues", () => {
    expect(formatConfigIssueNotice([], "/x/config.yaml")).toBeUndefined();
  });

  it("lists one line per issue and tells the user how to fix the file", () => {
    const text = formatConfigIssueNotice(
      [
        { kind: "invalid_section", section: "sandbox", message: "bad" },
        { kind: "invalid_section", section: "plugins", message: "worse", failClosed: true },
        { kind: "invalid_section", section: "skillEvolve", message: "off", failClosed: true },
        { kind: "invalid_yaml", line: 3, message: "", failClosed: true },
      ],
      "/x/config.yaml",
    );
    expect(text).toContain(
      "- sandbox settings were invalid and were reset (the section said enabled: false): the sandbox is off for this start: bad",
    );
    expect(text).toContain("- plugins could not be read, so only official plugins are loaded this time");
    expect(text).toContain("- skillEvolve is invalid and is off this time: off");
    expect(text).toContain(
      "- The file is not valid YAML (line 3); all settings use defaults, so the sandbox is off for this start; the plugin deny-list could not be read, so only official plugins load this time",
    );
    expect(text?.split("\n").at(-1)).toBe("Fix /x/config.yaml, save it, and restart to apply it.");
  });

  it("localizes issues and notice blocks in zh and preserves the sandbox fail-closed clause", () => {
    const notice = buildConfigNotice(
      [
        { kind: "invalid_section", section: "logLevel", message: "bad" },
        { kind: "invalid_section", section: "sandbox", message: "bad" },
        { kind: "invalid_section", section: "plugins", message: "worse", failClosed: true },
        { kind: "invalid_section", section: "skillEvolve", message: "off", failClosed: true },
        { kind: "invalid_section", section: "other", message: "off", failClosed: true },
        { kind: "invalid_yaml", line: 3, message: "", failClosed: true },
        { kind: "invalid_root", message: "", failClosed: true },
        { kind: "unreadable", code: "EACCES", message: "", failClosed: true },
      ],
      "zh-CN",
      "/x/config.yaml",
    );
    expect(notice.title).toBe("配置文件有误");
    expect(notice.summary).toBe(
      "config.yaml 中有配置无法使用，Ncode 已对这些配置改用默认值启动（原文件未被修改）。",
    );
    expect(notice.lines).toEqual([
      "logLevel 已改用默认值：bad",
      "sandbox 配置有误，已重置（配置中为 enabled: false），本次启动已关闭沙箱：bad",
      "plugins 无法读取，本次只加载官方插件（能读出的禁用名单仍然生效）：worse",
      "skillEvolve 配置有误，本次已关闭：off",
      "other 配置有误，本次已停用：off",
      "文件不是合法的 YAML（第 3 行），全部配置已改用默认值，本次启动已关闭沙箱；插件禁用名单读不出来，本次只加载官方插件",
      "文件顶层不是键值映射，全部配置已改用默认值，本次启动已关闭沙箱；插件禁用名单读不出来，本次只加载官方插件",
      "无法读取文件（EACCES），全部配置已改用默认值，本次启动已关闭沙箱；插件禁用名单读不出来，本次只加载官方插件",
    ]);
    expect(notice.footer).toBe("修正 /x/config.yaml 并保存后重启即可生效。");

    const lostZh = buildConfigNotice(
      [{ kind: "missing", message: "config.yaml was deleted; all settings use defaults" }],
      "zh",
      "/x/config.yaml",
    );
    expect(lostZh.summary).toBe("config.yaml 中的配置已丢失，Ncode 已改用默认值启动。");
    expect(lostZh.lines[0]).toContain("文件曾被删除，其中的设置");
    expect(lostZh.footer).toBe("可以在 /x/config.yaml 或设置中重新配置。");

    const replacedEn = buildConfigNotice(
      [
        {
          kind: "missing",
          fileInUse: true,
          message: "config.yaml was deleted; all settings use defaults",
        },
      ],
      "en-US",
      "/x/config.yaml",
    );
    expect(replacedEn.summary).toBe(
      "config.yaml was deleted earlier; Ncode uses the file written afterwards.",
    );
    expect(replacedEn.lines[0]).toContain("written afterwards is in use");
    expect(replacedEn.footer).toBe("Set them up again in /x/config.yaml or in Settings.");

    expect(formatConfigIssue({ kind: "empty", message: "" }, "zh")).toBe(
      "文件内容为空，全部配置已改用默认值",
    );
    expect(formatConfigIssue({ kind: "empty", message: "" }, "en")).toBe(
      "The file is empty; all settings use defaults",
    );
  });
});

describe("config state tracking (.config-state.json & .config-reset-pending)", () => {
  it("tracks user settings, reports missing/replaced/empty, and acknowledges once", () => {
    const configPath = writeConfig("logLevel: debug\n");
    const doc1 = readConfigDocumentLenient(configPath);
    expect(reconcileConfigState(configPath, { existed: true }, {}, doc1)).toEqual([]);
    expect(readConfigState(configPath)).toMatchObject({
      hadUserSettings: true,
      lastUserSha256: doc1.sha256,
    });

    // Delete config.yaml -> reports missing and creates .config-reset-pending
    fs.rmSync(configPath);
    const docMissing = readConfigDocumentLenient(configPath);
    const missingIssues = reconcileConfigState(configPath, { existed: false }, {}, docMissing);
    expect(missingIssues).toMatchObject([{ kind: "missing" }]);
    expect(missingIssues[0]?.fileInUse).toBeUndefined();
    expect(fs.existsSync(path.join(dir, CONFIG_RESET_PENDING_FILE))).toBe(true);

    // If a new different file is written before acknowledgement -> missing with fileInUse: true
    writeConfig("logLevel: warn\n");
    const docReplaced = readConfigDocumentLenient(configPath);
    const replacedIssues = reconcileConfigState(configPath, { existed: true }, {}, docReplaced);
    expect(replacedIssues).toMatchObject([{ kind: "missing", fileInUse: true }]);

    // Acknowledge clears .config-reset-pending
    acknowledgeConfigIssues(configPath, replacedIssues);
    expect(fs.existsSync(path.join(dir, CONFIG_RESET_PENDING_FILE))).toBe(false);
    expect(reconcileConfigState(configPath, { existed: true }, {}, docReplaced)).toEqual([]);

    // Now write user settings again, then truncate to empty -> reports empty once until acknowledged
    writeConfig("logLevel: info\n");
    expect(
      reconcileConfigState(configPath, { existed: true }, {}, readConfigDocumentLenient(configPath)),
    ).toEqual([]);
    writeConfig("");
    const emptyDoc = readConfigDocumentLenient(configPath);
    const emptyIssues = reconcileConfigState(configPath, { existed: true }, {}, emptyDoc);
    expect(emptyIssues).toMatchObject([{ kind: "empty" }]);
    expect(inspectConfigIssues(configPath, dir)).toMatchObject([{ kind: "empty" }]);

    acknowledgeConfigIssues(configPath, emptyIssues);
    expect(reconcileConfigState(configPath, { existed: true }, {}, emptyDoc)).toEqual([]);
    expect(inspectConfigIssues(configPath, dir)).toEqual([]);

    // Restoring user settings clears emptyAcknowledged so a future truncation warns again
    writeConfig("logLevel: error\n");
    expect(
      reconcileConfigState(configPath, { existed: true }, {}, readConfigDocumentLenient(configPath)),
    ).toEqual([]);
    expect(readConfigState(configPath).emptyAcknowledged).toBe(false);
  });

  it("reclaims a stale lock left by a dead PID and exposes readProfileConfigNotice", () => {
    const prevDataDir = process.env.MAVIS_DATA_DIR;
    process.env.MAVIS_DATA_DIR = dir;
    resetConfig();
    try {
      const configPath = writeConfig("logLevel: debug\n");
      // Place a stale lock owned by a non-existent PID
      fs.writeFileSync(path.join(dir, CONFIG_STATE_LOCK_FILE), "99999999 dead-token", {
        mode: 0o600,
      });
      expect(getConfig().configIssues).toEqual([]);
      expect(fs.existsSync(path.join(dir, CONFIG_STATE_FILE))).toBe(true);
      expect(fs.existsSync(path.join(dir, CONFIG_STATE_LOCK_FILE))).toBe(false);

      // Delete config.yaml and reload via readProfileConfigNotice
      fs.rmSync(configPath);
      resetConfig();
      const notice = readProfileConfigNotice();
      expect(notice.configPath).toBe(configPath);
      expect(notice.issues).toMatchObject([{ kind: "missing" }]);
      notice.acknowledge();

      // After acknowledge, next getConfig() is clean
      expect(getConfig().configIssues).toEqual([]);
    } finally {
      if (prevDataDir === undefined) delete process.env.MAVIS_DATA_DIR;
      else process.env.MAVIS_DATA_DIR = prevDataDir;
      resetConfig();
    }
  });

  it("does not clear a pending reset marker when acknowledging an empty config issue", () => {
    const configPath = writeConfig("logLevel: debug\n");
    expect(
      reconcileConfigState(configPath, { existed: true }, {}, readConfigDocumentLenient(configPath)),
    ).toEqual([]);

    // Delete config.yaml to create .config-reset-pending
    fs.rmSync(configPath);
    expect(
      reconcileConfigState(configPath, { existed: false }, {}, readConfigDocumentLenient(configPath)),
    ).toMatchObject([{ kind: "missing" }]);
    const pendingMarkerPath = path.join(dir, CONFIG_RESET_PENDING_FILE);
    expect(fs.existsSync(pendingMarkerPath)).toBe(true);

    // Replace with an empty file before the missing reset is acknowledged
    writeConfig("");
    const emptyIssues = reconcileConfigState(
      configPath,
      { existed: true },
      {},
      readConfigDocumentLenient(configPath),
    );
    expect(emptyIssues).toMatchObject([{ kind: "empty" }]);

    // Acknowledging the empty issue must preserve .config-reset-pending
    acknowledgeConfigIssues(configPath, emptyIssues);
    expect(fs.existsSync(pendingMarkerPath)).toBe(true);
    expect(readConfigState(configPath).emptyAcknowledged).toBe(true);
  });
});
