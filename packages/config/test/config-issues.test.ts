import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveConfigFromRaw } from "../src/config.js";
import {
  createSectionResolver,
  formatConfigIssueNotice,
  maskConfigErrorMessage,
  readConfigDocumentLenient,
  type ConfigIssue,
} from "../src/config-issues.js";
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
    ])("stops startup for %s", (_name, sandbox) => {
      expect(() => resolveConfigFromRaw({ sandbox }, dir)).toThrow(
        /Invalid sandbox settings in config\.yaml/,
      );
    });

    it("keeps the cause out of the notice text but still names the problem", () => {
      expect(() =>
        resolveConfigFromRaw(
          { sandbox: { enabled: true, network: { deniedDomains: ["secret.example"], bogus: 1 } } },
          dir,
        ),
      ).toThrow(/Unknown sandbox\.network\.bogus/);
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

    it("stops an explicit config file the same way", () => {
      const file = writeConfig("sandbox:\n  enabled: true\n  bogusKey: 1\n");

      expect(() => loadConfigFromFile(file, { dataDir: dir })).toThrow(/Invalid sandbox settings/);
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
  it("treats a missing or empty file as no problem", () => {
    expect(readConfigDocumentLenient(path.join(dir, "missing.yaml"))).toEqual({ raw: {}, issues: [] });
    expect(readConfigDocumentLenient(writeConfig(""))).toEqual({ raw: {}, issues: [] });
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
});
