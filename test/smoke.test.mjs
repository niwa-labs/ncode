import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync, existsSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { parse as parseYaml } from "yaml";
import { withoutProxyEnvironment } from "./offline-environment.mjs";
import { cliBuildVersion, cliComponentVersions } from '../scripts/lib/cli-release.mjs';

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = process.env.MCODE_TEST_CLI ?? path.join(root, "dist/cli.js");
// Full runtime startup can exceed 15s on Windows CI (ACP took 22s).
// Match the ACP startup budget; lightweight help/validation stays at 15s.
const runtimeTimeoutMs = process.platform === "win32" ? 30000 : 15000;
function assertSuccessfulChild(result) {
  assert.equal(result.error, undefined,
    `CLI spawn failed: ${result.error?.message}; signal=${result.signal}; stderr=${result.stderr}`);
  assert.equal(result.status, 0, result.stderr);
}
const version = cliBuildVersion(root);
const { mcodeBaseVersion, piVendorVersion } = cliComponentVersions(root);
function fixture(t, environment = process.env) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "minimax-code-smoke-"));
  const audit = path.join(dataDir, "network-attempts.log");
  t.after(() => {
    try {
      assert.equal(
        existsSync(audit),
        false,
        existsSync(audit)
          ? readFileSync(audit, "utf8")
          : "Unexpected outbound network attempt",
      );
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  return {
    cwd: dataDir,
    env: {
      ...withoutProxyEnvironment(environment),
      MINIMAX_DATA_DIR: dataDir,
      MAVIS_DATA_DIR: dataDir,
      MCODE_TEST_NETWORK_AUDIT: audit,
      MCODE_TEST_MANAGED_OFFLINE: "1",
      MCODE_TEST_PROCESS_PROBE: "1",
      // The auto default (since 2026-10-29) may reach the mcoded control
      // socket — local IPC, allowed for this suite only.
      MCODE_TEST_ALLOW_UNIX_SOCKETS: "1",
      NODE_OPTIONS: `--import=${new URL("./network-deny.mjs", import.meta.url).href}`,
    },
  };
}
test("CLI version and command help work outside the source directory", (t) => {
  const options = fixture(t);
  const checks = [
    [["--version"], `Ncode ${version}\nMCode ${mcodeBaseVersion}\nPi ${piVendorVersion}`],
    [["--help"], "Ncode — terminal coding agent for MiniMax"],
    [["exec", "--help"], "prompt"],
  ];
  if (!process.env.MCODE_TEST_CLI) {
    checks.push([["update"], "npm install --global @niwa-labs/ncode"]);
  }
  for (const [args, expected] of checks) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      ...options,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(expected), result.stdout);
  }
});
test("installed npm CLI queries @niwa-labs/ncode during ncode update", {
  skip: !process.env.MCODE_TEST_CLI || process.platform === "win32",
}, (t) => {
  const options = fixture(t);
  const fakeBin = path.join(options.cwd, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const npmShim = path.join(fakeBin, "npm");
  const argsLog = path.join(options.cwd, "npm-args.json");
  writeFileSync(
    npmShim,
    `#!/bin/sh
exec ${JSON.stringify(process.execPath)} -e '
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(1)));
console.log(JSON.stringify(process.env.NCODE_TEST_FAKE_NPM_VERSION));
' -- "$@"
`,
    { mode: 0o755 },
  );
  const env = {
    ...options.env,
    PATH: `${fakeBin}${path.delimiter}${options.env.PATH ?? ""}`,
  };

  const currentResult = spawnSync(process.execPath, [cli, "update"], {
    cwd: options.cwd,
    env: { ...env, NCODE_TEST_FAKE_NPM_VERSION: version },
    encoding: "utf8",
    timeout: 15000,
  });
  assertSuccessfulChild(currentResult);
  assert.ok(currentResult.stdout.includes(`NCode ${version} is current on @`), currentResult.stdout);
  const recordedArgs = JSON.parse(readFileSync(argsLog, "utf8"));
  assert.equal(recordedArgs[0], "view");
  assert.match(recordedArgs[1], /^@niwa-labs\/ncode@/);
  assert.ok(recordedArgs.includes("https://registry.npmjs.org/"), JSON.stringify(recordedArgs));

  const availableResult = spawnSync(process.execPath, [cli, "update"], {
    cwd: options.cwd,
    env: { ...env, NCODE_TEST_FAKE_NPM_VERSION: "99.0.0" },
    encoding: "utf8",
    timeout: 15000,
  });
  assertSuccessfulChild(availableResult);
  assert.ok(availableResult.stdout.includes("NCode 99.0.0 is available on @"), availableResult.stdout);
  assert.ok(
    availableResult.stdout.includes("npm install --global @niwa-labs/ncode@99.0.0"),
    availableResult.stdout,
  );
});
test("CLI defaults to ~/.ncode/profiles/default without migrating legacy directories", (t) => {
  const options = fixture(t);
  const home = options.cwd;
  const config = path.join(home, ".ncode", "profiles", "default", "config.yaml");
  const oldConfig = path.join(home, ".minimax", "config.yaml");
  for (const file of [config, oldConfig]) mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(config, "telemetry:\n  enabled: true\n", { mode: 0o600 });
  const oldContents = "telemetry:\n  enabled: false\n";
  writeFileSync(oldConfig, oldContents, { mode: 0o600 });
  for (const name of Object.keys(options.env)) {
    if (name.startsWith("__MAVIS_RUNTIME")) delete options.env[name];
  }
  delete options.env.NCODE_HOME;
  delete options.env.NCODE_DATA_DIR;
  delete options.env.MINIMAX_DATA_DIR;
  delete options.env.MAVIS_DATA_DIR;
  Object.assign(options.env, {
    HOME: home,
    USERPROFILE: home,
    NCODE_DISABLE_TELEMETRY: "1",
  });
  const result = spawnSync(process.execPath, [cli, "telemetry", "status"], {
    ...options,
    encoding: "utf8",
    timeout: runtimeTimeoutMs,
  });
  assertSuccessfulChild(result);
  const status = JSON.parse(result.stdout);
  assert.equal(status.configFile, config);
  assert.equal(status.configured, true);
  assert.equal(readFileSync(oldConfig, "utf8"), oldContents);
});
test("provider configuration loads from an isolated data directory", (t) => {
  const result = spawnSync(process.execPath, [cli, "provider", "list"], {
    ...fixture(t),
    encoding: "utf8",
    timeout: runtimeTimeoutMs,
  });
  assertSuccessfulChild(result);
  assert.match(result.stdout, /minimax/);

  assert.doesNotMatch(result.stdout, /custom_provider:/);
});
test("config permission failures preserve private reads and terminate unsafe startup", {
  skip: process.platform !== "darwin",
}, (t) => {
  const options = fixture(t);
  const config = path.join(options.env.MINIMAX_DATA_DIR, "config.yaml");
  const backup = `${config}.bak.byok-legacy-provider.smoke`;
  const flag = (file, value) => {
    const result = spawnSync("chflags", [value, file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const list = () => {
    const result = spawnSync(process.execPath, [cli, "provider", "list"], {
      ...options,
      encoding: "utf8",
      timeout: 15000,
      // A leaked startup watcher can handle SIGTERM without releasing the process.
      killSignal: "SIGKILL",
    });
    assert.equal(result.error, undefined, result.stderr);
    return result;
  };
  try {
    for (const file of [config, backup]) {
      writeFileSync(file, "logLevel: info\n", { mode: 0o400 });
      flag(file, "uchg");
    }
    const privateRead = list();
    assert.equal(privateRead.status, 0, privateRead.stderr);
    assert.doesNotMatch(privateRead.stderr, /Could not restrict legacy BYOK backup/);
    assert.equal(statSync(config).mode & 0o777, 0o400);
    assert.equal(statSync(backup).mode & 0o777, 0o400);

    flag(backup, "nouchg");
    chmodSync(backup, 0o644);
    flag(backup, "uchg");
    const backupWarning = list();
    assert.equal(backupWarning.status, 0, backupWarning.stderr);
    assert.match(backupWarning.stderr, /Could not restrict legacy BYOK backup/);
    assert.ok(backupWarning.stderr.includes(JSON.stringify(backup)));
    assert.equal(statSync(backup).mode & 0o777, 0o644);

    flag(config, "nouchg");
    chmodSync(config, 0o644);
    flag(config, "uchg");
    const unsafeRead = list();
    assert.equal(unsafeRead.status, 1, unsafeRead.stderr);
    assert.match(unsafeRead.stderr, /EPERM/);
    assert.equal(statSync(config).mode & 0o777, 0o644);
  } finally {
    for (const file of [config, backup]) {
      if (existsSync(file)) flag(file, "nouchg");
    }
  }
});

test("offline smoke children ignore ambient proxy variables", (t) => {
  const proxyNames = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ];
  const proxies = Object.fromEntries(proxyNames.map((name) => [
    name, name.toLowerCase() === "no_proxy" ? "*" : "http://127.0.0.1:9",
  ]));
  const environment = Object.freeze({ ...process.env, ...proxies });
  const options = fixture(t, environment);
  for (const name of proxyNames) {
    assert.equal(options.env[name], "");
    assert.equal(environment[name], proxies[name]);
  }
  assert.equal(options.env.PATH, environment.PATH);
  const result = spawnSync(process.execPath, [cli, "provider", "list"], {
    ...options,
    encoding: "utf8",
    timeout: runtimeTimeoutMs,
  });
  assertSuccessfulChild(result);
  assert.match(result.stdout, /minimax/);
});
test("native SQLite binding opens and reads a real database", () => {
  const db = new Database(":memory:");
  try {
    assert.equal(db.prepare("select 42 as value").get().value, 42);
  } finally {
    db.close();
  }
});
test(
  "ACP starts the real runtime and answers initialize over stdio",
  { timeout: 45000 },
  async (t) => {
    const child = spawn(process.execPath, [cli, "acp"], {
      ...fixture(t),
      stdio: ["pipe", "pipe", "pipe"],
    });
    t.after(() => {
      if (child.exitCode === null) child.kill("SIGTERM");
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const response = await new Promise((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(
        () => reject(new Error(`ACP initialize timed out: ${stderr}`)),
        30000,
      );
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`ACP exited ${code}: ${stderr}`));
      });
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        while (buffer.includes("\n")) {
          const index = buffer.indexOf("\n");
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          try {
            const message = JSON.parse(line);
            if (message.id === 1) {
              clearTimeout(timer);
              resolve(message);
            }
          } catch {
            reject(new Error(`Non-JSON ACP stdout: ${line}`));
          }
        }
      });
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientCapabilities: { _meta: { "terminal-auth": true } },
            clientInfo: { name: "minimax-code-smoke", version: "1" },
          },
        }) + "\n",
      );
    });
    assert.equal(response.error, undefined, JSON.stringify(response));
    assert.equal(response.result.protocolVersion, 1);
    assert.equal(response.result.authMethods[0].id, "minimax-code-login");
    assert.equal(response.result.agentInfo.version, version);
    child.stdin.end();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error("ACP did not shut down after EOF"));
      }, 10000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        code === 0
          ? resolve()
          : reject(new Error(`ACP shutdown ${code}: ${stderr}`));
      });
    });
  },
);

test("internal environment overrides are rejected", (t) => {
  const options = fixture(t);
  for (const args of [
    ["--lane", "internal"],
    ["--env", "test"],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      ...options,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.notEqual(
      result.status,
      0,
      `${args.join(" ")} unexpectedly succeeded`,
    );
    assert.equal(result.error, undefined);
  }
});

/**
 * Profile selection resolves the data directory from the profile name under
 * $HOME. The shared `fixture` pins MINIMAX_DATA_DIR, which by design overrides
 * the profile, so this one varies HOME instead and leaves the data-dir override
 * unset.
 */
function profileFixture(t, environment = process.env) {
  const home = mkdtempSync(path.join(tmpdir(), "minimax-code-profile-"));
  const audit = path.join(home, "network-attempts.log");
  t.after(() => {
    try {
      assert.equal(
        existsSync(audit),
        false,
        existsSync(audit) ? readFileSync(audit, "utf8") : "Unexpected outbound network attempt",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  const env = {
    ...withoutProxyEnvironment(environment),
    HOME: home,
    USERPROFILE: home,
    MCODE_TEST_NETWORK_AUDIT: audit,
    MCODE_TEST_MANAGED_OFFLINE: "1",
    MCODE_TEST_PROCESS_PROBE: "1",
    NODE_OPTIONS: `--import=${new URL("./network-deny.mjs", import.meta.url).href}`,
  };
  delete env.MINIMAX_DATA_DIR;
  delete env.MAVIS_DATA_DIR;
  delete env.NCODE_HOME;
  delete env.NCODE_DATA_DIR;
  delete env.NCODE_PROFILE;
  delete env.MINIMAX_PROFILE;
  return { home, env: { ...env, cwd: home } };
}

test("--profile selects an isolated account and refuses an unsafe name", (t) => {
  const { home, env } = profileFixture(t);

  // The default profile lives under ~/.ncode/profiles/default.
  const currentDefault = spawnSync(process.execPath, [cli, "profile", "current"], {
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(currentDefault.status, 0, currentDefault.stderr);
  assert.match(currentDefault.stdout, /Current profile: default/);
  assert.ok(
    currentDefault.stdout.includes(path.join(home, ".ncode", "profiles", "default")),
    currentDefault.stdout,
  );

  for (const flag of [["--profile", "work"], ["--profile=work"]]) {
    const result = spawnSync(process.execPath, [cli, ...flag, "profile", "current"], {
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Current profile: work/);
    assert.ok(
      result.stdout.includes(path.join(home, ".ncode", "profiles", "work")),
      result.stdout,
    );
  }

  const listed = spawnSync(process.execPath, [cli, "profile", "list", "--json"], {
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(
    JSON.parse(listed.stdout).map((profile) => profile.name),
    ["default"],
  );
});

test("an unsafe profile name is refused without leaving $HOME", (t) => {
  const { home, env } = profileFixture(t);
  const outside = path.join(tmpdir(), `minimax-code-profile-escape-${process.pid}`);
  for (const name of ["../../etc", "..", "has space"]) {
    const result = spawnSync(
      process.execPath,
      [cli, "--profile", name, "profile", "current"],
      { env, encoding: "utf8", timeout: 15000 },
    );
    assert.notEqual(result.status, 0, `"${name}" unexpectedly succeeded`);
    assert.match(result.stderr, /Invalid (?:--)?profile name/);
  }
  assert.equal(existsSync(outside), false);
  const profilesDir = path.join(home, ".ncode", "profiles");
  assert.deepEqual(existsSync(profilesDir) ? readdirSync(profilesDir) : [], []);
});

test("the reserved name default selects the default profile, not a second account", (t) => {
  const { home, env } = profileFixture(t);
  for (const args of [["--profile", "default"], ["--profile=default"]]) {
    const result = spawnSync(process.execPath, [cli, ...args, "profile", "current"], {
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Current profile: default/);
    assert.ok(
      result.stdout.includes(path.join(home, ".ncode", "profiles", "default")),
      result.stdout,
    );
  }
  assert.equal(existsSync(path.join(home, ".minimax-default")), false);
});

test("the profile flag outranks the environment", (t) => {
  const { home, env } = profileFixture(t);
  const result = spawnSync(process.execPath, [cli, "--profile", "from-flag", "profile", "current"], {
    env: { ...env, NCODE_PROFILE: "from-env", MINIMAX_PROFILE: "from-legacy-env" },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Current profile: from-flag/);
  assert.ok(
    result.stdout.includes(path.join(home, ".ncode", "profiles", "from-flag")),
    result.stdout,
  );
});

test("text after -- is not read as a profile selector", (t) => {
  const { home, env } = profileFixture(t);
  const result = spawnSync(
    process.execPath,
    [cli, "exec", "--", "--profile", "hijacked"],
    { env, encoding: "utf8", timeout: 15000 },
  );
  assert.notEqual(result.status, 0, "exec with two positionals should be rejected");
  assert.equal(existsSync(path.join(home, ".ncode", "profiles", "hijacked")), false);
});

test("removing a profile requires confirmation and refuses the default", (t) => {
  const { home, env } = profileFixture(t);
  const workDir = path.join(home, ".ncode", "profiles", "work");
  mkdirSync(workDir, { recursive: true });
  writeFileSync(path.join(workDir, "marker.txt"), "keep me");

  const unconfirmed = spawnSync(
    process.execPath,
    [cli, "profile", "remove", "work"],
    { env, encoding: "utf8", timeout: 15000 },
  );
  assert.notEqual(unconfirmed.status, 0);
  assert.match(unconfirmed.stderr, /without --yes/);
  assert.equal(existsSync(workDir), true);

  const refusedDefault = spawnSync(
    process.execPath,
    [cli, "profile", "remove", "default", "--yes"],
    { env, encoding: "utf8", timeout: 15000 },
  );
  assert.notEqual(refusedDefault.status, 0);
  assert.match(refusedDefault.stderr, /Refusing to remove the default profile/);

  const removed = spawnSync(
    process.execPath,
    [cli, "profile", "remove", "work", "--yes"],
    { env, encoding: "utf8", timeout: 15000 },
  );
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(existsSync(workDir), false);
});

test("local plugin browsing remains available with managed services offline", (t) => {
  const options = fixture(t);
  for (const args of [
    ["plugin", "list", "--marketplace", "local", "--json"],
    ["plugin", "list", "--available", "--marketplace", "local", "--json"],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      ...options,
      encoding: "utf8",
      timeout: runtimeTimeoutMs,
    });
    assertSuccessfulChild(result);
    const output = JSON.parse(result.stdout);
    assert.ok(output !== null);
    assert.doesNotMatch(result.stdout, /"official"/);
  }
});

 test("managed commands remain discoverable without logging in", (t) => {
  for (const args of [["login", "--help"], ["logout", "--help"], ["update", "--help"], ["acp", "login", "--help"], ["provider", "use", "--help"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { ...fixture(t), encoding: "utf8", timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:/);
  }
});

test("provider add rejects invalid token limits without saving a provider", async (t) => {
  const args = [
    "provider", "add", "--name", "Invalid limits", "--base-url", "http://127.0.0.1:1/v1",
    "--model", "synthetic-model",
  ];
  for (const seeded of [false, true]) {
    await t.test(seeded ? "default config already exists" : "fresh data directory", (t) => {
      const options = fixture(t);
      // Keep data separate from cwd so assertions must use the CLI's config location.
      const dataDir = path.join(options.cwd, "data");
      mkdirSync(dataDir);
      options.env.MINIMAX_DATA_DIR = dataDir;
      options.env.MAVIS_DATA_DIR = dataDir;
      const configPath = path.join(dataDir, "config.yaml");
      if (seeded) writeFileSync(configPath, "logLevel: info\ndefaultModel: minimax/MiniMax-M3\n", { mode: 0o600 });
      for (const flag of ["--context-limit", "--output-limit"]) {
        for (const value of ["0", "-1", "1.5", "NaN", "Infinity", "9007199254740992"]) {
          const result = spawnSync(process.execPath, [cli, ...args, `${flag}=${value}`], {
            ...options, encoding: "utf8", timeout: 15000,
          });
          assert.equal(result.error, undefined, result.stderr);
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr, /positive safe integer/);
          assert.ok(result.stderr.includes(flag), result.stderr);
          // Startup may seed defaults; only persisting a custom provider is a failure.
          const config = existsSync(configPath) ? parseYaml(readFileSync(configPath, "utf8")) : {};
          assert.deepEqual(config?.custom_provider ?? {}, {});
        }
      }
    });
  }
});
