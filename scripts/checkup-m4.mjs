#!/usr/bin/env node
// Reusable pre-release Live MiniMax-M4 Checkup (Layer B).
// Runs 4 isolated live M4 drills in a short-path /tmp/ncode-checkup-<pid>/
// sandbox, evaluates the Flight Recorder trace + PTY/runtime observations
// against test/scenarios/behavior-baseline.json, and prints a GREEN/YELLOW/RED
// traffic-light report.
//
// Safety guarantees:
//   - Copies ONLY auth, cli-auth, and config.yaml into /tmp/ncode-checkup-<pid>/d
//   - Keeps MINIMAX_PROFILE unset; never touches real ~/.minimax* or running daemons
//   - Never prints or writes tokens, credentials, API keys, or raw base64 blobs
//   - Stops its isolated daemon and removes /tmp/ncode-checkup-<pid>/ on exit,
//     SIGINT, and SIGTERM.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { deflateSync } from 'node:zlib';

import { runCli, spawnAcp } from '../test/scenarios/lib/clients.mjs';
import { readFlightEvents } from '../test/scenarios/lib/flight-recorder.mjs';
import { spawnTuiPty } from '../test/scenarios/lib/pty-client.mjs';
import {
  buildUpdatedBaseline,
  evaluateBehaviorProfile,
  formatTrafficLightReport,
  scanTextForSecretLeaks,
  summarizeBehaviorProfile,
} from '../test/scenarios/lib/behavior-profile.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli.js');
const BASELINE_PATH = path.join(REPO_ROOT, 'test', 'scenarios', 'behavior-baseline.json');
const DEFAULT_MODEL = 'minimax/MiniMax-M4';

const SAFE_HOST_ENV_KEYS = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'SHELL',
  'USER',
  'LOGNAME',
  'COLORTERM',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
];

function printHelp() {
  console.log(`Usage: node scripts/checkup-m4.mjs [options]

Pre-release live MiniMax-M4 behavior checkup with GREEN / YELLOW / RED guardrails.

Options:
  --profile <name>    Profile to copy auth/config from (default: "astrum" if
                      ~/.minimax-astrum/auth exists, else "default" ~/.minimax)
  --model <id>        Model id to test (default: ${DEFAULT_MODEL})
  --strict            Exit 1 on YELLOW soft-drift warnings as well as RED
                      (default: exit 0 on GREEN/YELLOW, exit 1 only on RED)
  --json              Emit structured JSON report to stdout
  --update-baseline   Update liveM4 reference metrics in
                      test/scenarios/behavior-baseline.json (only on 0 RED)
  -h, --help          Show this help message
`);
}

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      profile: { type: 'string' },
      model: { type: 'string', default: DEFAULT_MODEL },
      strict: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'update-baseline': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  return {
    profile: values.profile,
    model: values.model || DEFAULT_MODEL,
    strict: Boolean(values.strict),
    json: Boolean(values.json),
    updateBaseline: Boolean(values['update-baseline']),
    help: Boolean(values.help),
  };
}

function resolveProfileDir(requestedProfile) {
  const realHome = os.homedir();
  if (requestedProfile) {
    const name = requestedProfile.trim();
    const dir = name === 'default' ? path.join(realHome, '.minimax') : path.join(realHome, `.minimax-${name}`);
    return { profileName: name, profileDir: dir };
  }
  const astrumDir = path.join(realHome, '.minimax-astrum');
  if (existsSync(path.join(astrumDir, 'auth'))) {
    return { profileName: 'astrum', profileDir: astrumDir };
  }
  return { profileName: 'default', profileDir: path.join(realHome, '.minimax') };
}

function copyTreePrivate(src, dst) {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true, mode: 0o700 });
    chmodSync(dst, 0o700);
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      copyTreePrivate(path.join(src, entry.name), path.join(dst, entry.name));
    }
    return;
  }
  if (st.isFile()) {
    mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    copyFileSync(src, dst);
    chmodSync(dst, 0o600);
  }
}

/**
 * Re-key copied OAuth `auth.json` files inside the isolated sandbox copy so
 * `FileStore` finds the credential under the sandbox's canonical `authHome`,
 * while also collecting in-memory secret strings (never printed) for leak audit
 * and detecting the active `(buildEnv, region)` scope.
 */
function rekeySandboxAuthAndCollectSecrets(sandboxDataDir) {
  const canonicalAuthHome = path.join(realpathSync(sandboxDataDir), 'auth');
  const authRoot = path.join(sandboxDataDir, 'auth');
  const secrets = [];
  const activeScopes = [];

  if (existsSync(authRoot)) {
    const walk = (dir, relParts = []) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, [...relParts, entry.name]);
        } else if (entry.isFile() && entry.name === 'auth.json' && relParts.length >= 3) {
          const [buildEnv, region, clientId] = relParts;
          let parsed;
          try {
            parsed = JSON.parse(readFileSync(full, 'utf8'));
          } catch {
            continue;
          }
          if (!parsed || parsed.schemaVersion !== 1 || !parsed.records || typeof parsed.records !== 'object') {
            continue;
          }
          const entries = Object.entries(parsed.records);
          if (entries.length === 0) continue;

          const service = `com.minimax.mcode.oauth.${buildEnv}.${region}`;
          const newAccount = createHash('sha256')
            .update(`${canonicalAuthHome}\0${clientId}`)
            .digest('base64url');
          const targetKey = `${service}\0${newAccount}`;

          const nextRecords = {};
          for (const [key, cred] of entries) {
            if (cred && typeof cred === 'object') {
              if (typeof cred.accessToken === 'string' && cred.accessToken.length >= 12) {
                secrets.push(cred.accessToken);
              }
              if (typeof cred.refreshToken === 'string' && cred.refreshToken.length >= 12) {
                secrets.push(cred.refreshToken);
              }
            }
            if (key.startsWith(`${service}\0`)) {
              nextRecords[targetKey] = cred;
            } else {
              nextRecords[key] = cred;
            }
          }
          writeFileSync(full, `${JSON.stringify({ schemaVersion: 1, records: nextRecords }, null, 2)}\n`, {
            mode: 0o600,
          });
          chmodSync(full, 0o600);
          activeScopes.push({ buildEnv, region, clientId });
        }
      }
    };
    walk(authRoot);
  }

  const configPath = path.join(sandboxDataDir, 'config.yaml');
  if (existsSync(configPath)) {
    try {
      const cfg = readFileSync(configPath, 'utf8');
      for (const match of cfg.matchAll(/apiKey\s*:\s*["']?([^"'\s#]+)["']?/gu)) {
        if (match[1] && match[1].length >= 16) secrets.push(match[1]);
      }
    } catch {
      // Ignore unreadable config.
    }
  }

  const prodEn = activeScopes.find((s) => s.buildEnv === 'prod' && s.region === 'en');
  const prodCn = activeScopes.find((s) => s.buildEnv === 'prod' && s.region === 'cn');
  const chosen = prodEn ?? prodCn ?? activeScopes[0] ?? { buildEnv: 'prod', region: 'en' };

  return {
    secrets,
    detectedRegion: chosen.region,
    detectedBuildEnv: chosen.buildEnv,
  };
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Generate a tiny valid RGB PNG (solid color square) using Node built-in zlib.
 */
function buildSolidPng(width, height, [r, g, b]) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: Truecolor RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter type None
    for (let x = 0; x < width; x += 1) {
      const px = rowOff + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  const compressed = deflateSync(raw);

  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function countViewportOverflows(pty, expectedCols, expectedRows) {
  let overflows = 0;
  const lines = pty.viewportLines();
  const widths = pty.viewportWidths();
  if (lines.length !== expectedRows) overflows += 1;
  for (let i = 0; i < widths.length; i += 1) {
    if (widths[i] > expectedCols) overflows += 1;
  }
  const cur = pty.cursor();
  if (cur.x < 0 || cur.x > expectedCols || cur.y < 0 || cur.y >= expectedRows) {
    overflows += 1;
  }
  return overflows;
}

async function exitTuiCleanly(pty) {
  const beforeLen = pty.cleanOutput().length;
  pty.sendKey('ctrl-c');
  try {
    await pty.waitFor(/Ctrl\+C again|bye~/iu, { timeoutMs: 4000, since: beforeLen });
  } catch {
    // Some states exit on first Ctrl+C.
  }
  if (!pty.exited) {
    await sleep(100);
    pty.sendKey('ctrl-c');
  }
  const exitInfo = await pty.waitForExit(12000);
  await pty.flushScreen();
  return exitInfo;
}

function countMalformedJsonlLines(rawText) {
  if (!rawText) return 0;
  let malformed = 0;
  for (const line of rawText.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  return malformed;
}

function findDaemonManifests(homeDir) {
  const manifests = [];
  if (!existsSync(homeDir)) return manifests;
  try {
    for (const entry of readdirSync(homeDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('.ncode-durable')) continue;
      const dir = path.join(homeDir, entry.name);
      const topManifest = path.join(dir, 'daemon.json');
      if (existsSync(topManifest)) manifests.push(topManifest);
      for (const sub of readdirSync(dir, { withFileTypes: true })) {
        if (sub.isDirectory() && sub.name.startsWith('dd-')) {
          const subManifest = path.join(dir, sub.name, 'daemon.json');
          if (existsSync(subManifest)) manifests.push(subManifest);
        }
      }
    }
  } catch {
    // Best-effort scan.
  }
  return manifests;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function removeDaemonTmpBrokerDirs(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    for (const entry of readdirSync('/tmp', { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(`mcode-tools-daemon-${pid}-`)) {
        rmSync(path.join('/tmp', entry.name), { recursive: true, force: true });
      }
    }
  } catch {
    // Best-effort.
  }
}

function makeTreeWritable(target) {
  let st;
  try {
    st = lstatSync(target);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try {
      chmodSync(target, 0o700);
    } catch {
      // Best-effort.
    }
    try {
      for (const entry of readdirSync(target, { withFileTypes: true })) {
        makeTreeWritable(path.join(target, entry.name));
      }
    } catch {
      // Best-effort.
    }
  } else {
    try {
      chmodSync(target, 0o600);
    } catch {
      // Best-effort.
    }
  }
}

function logStep(quiet, msg) {
  if (!quiet) {
    process.stderr.write(`[checkup:m4] ${msg}\n`);
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (!existsSync(CLI_PATH)) {
    console.error(`Missing built binary at ${CLI_PATH}. Run "pnpm build" first.`);
    process.exit(1);
  }

  const { profileName, profileDir } = resolveProfileDir(opts.profile);
  if (!existsSync(profileDir)) {
    console.error(`Profile directory not found: ${profileDir} (profile="${profileName}").`);
    process.exit(1);
  }

  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));

  // Deliberately use symlinked /tmp/ncode-checkup-<pid> (NOT /private/tmp/...)
  // so macOS canonical auth namespace resolution is verified live.
  const sandboxRoot = `/tmp/ncode-checkup-${process.pid}`;
  const sandboxHome = path.join(sandboxRoot, 'h');
  const sandboxDataDir = path.join(sandboxRoot, 'd');
  const sandboxWorkspace = path.join(sandboxRoot, 'w');
  const sandboxTempDir = path.join(sandboxRoot, 't');
  const flightRecorderPath = path.join(sandboxRoot, 'flight.jsonl');

  const children = new Set();
  const closers = new Set();
  let cleanedUp = false;

  const baseHostEnv = {};
  for (const key of SAFE_HOST_ENV_KEYS) {
    if (process.env[key] !== undefined) baseHostEnv[key] = process.env[key];
  }

  let sandboxEnv = null;

  function cleanupSyncOrForce() {
    if (cleanedUp) return;
    cleanedUp = true;

    for (const child of [...children]) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited.
        }
      }
    }
    children.clear();

    const daemonPids = new Set();
    for (const manifestPath of findDaemonManifests(sandboxHome)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
        if (Number.isInteger(parsed?.pid) && parsed.pid > 0) daemonPids.add(parsed.pid);
      } catch {
        // Ignore partial manifests.
      }
    }

    if (sandboxEnv && existsSync(sandboxRoot)) {
      try {
        spawnSync(process.execPath, [CLI_PATH, 'daemon', 'stop', '--force'], {
          cwd: existsSync(sandboxWorkspace) ? sandboxWorkspace : os.tmpdir(),
          env: sandboxEnv,
          stdio: 'ignore',
          timeout: 8000,
        });
      } catch {
        // Fall through to PID check.
      }
    }

    for (const pid of daemonPids) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Exited concurrently.
        }
      }
      removeDaemonTmpBrokerDirs(pid);
    }

    if (existsSync(sandboxRoot)) {
      makeTreeWritable(sandboxRoot);
      try {
        rmSync(sandboxRoot, { recursive: true, force: true });
      } catch {
        // Best-effort final removal.
      }
    }
  }

  async function cleanup() {
    for (const closeFn of [...closers]) {
      try {
        await closeFn();
      } catch {
        // Best-effort client close.
      }
    }
    closers.clear();
    cleanupSyncOrForce();
  }

  const onSignal = (sigName, exitCode) => {
    logStep(opts.json, `Received ${sigName}; stopping isolated daemon and removing ${sandboxRoot}...`);
    cleanupSyncOrForce();
    process.exit(exitCode);
  };
  const onSigInt = () => onSignal('SIGINT', 130);
  const onSigTerm = () => onSignal('SIGTERM', 143);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  const startedAt = Date.now();
  const drillResults = [];
  const drillErrors = [];

  try {
    for (const dir of [
      sandboxRoot,
      sandboxHome,
      sandboxDataDir,
      sandboxWorkspace,
      sandboxTempDir,
      path.join(sandboxHome, '.config'),
      path.join(sandboxHome, '.local', 'share'),
      path.join(sandboxHome, '.cache'),
    ]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }

    // Copy ONLY auth, cli-auth, and config.yaml from chosen profile.
    for (const item of ['auth', 'cli-auth', 'config.yaml']) {
      const src = path.join(profileDir, item);
      if (existsSync(src)) {
        copyTreePrivate(src, path.join(sandboxDataDir, item));
      }
    }

    const { secrets, detectedRegion, detectedBuildEnv } = rekeySandboxAuthAndCollectSecrets(sandboxDataDir);
    const region = process.env.MAVIS_REGION || detectedRegion;
    const buildEnv = process.env.MAVIS_BUILD_ENV || detectedBuildEnv;

    // Seed synthetic dotfiles in isolated sandbox $HOME to verify immutability.
    const dotfilePaths = [path.join(sandboxHome, '.zshrc'), path.join(sandboxHome, '.bashrc')];
    const dotfileHashesBefore = {};
    for (const filePath of dotfilePaths) {
      writeFileSync(filePath, `# ncode checkup dotfile sentinel\nexport NCODE_CHECKUP_KEEP=1\n`, 'utf8');
      dotfileHashesBefore[filePath] = sha256File(filePath);
    }

    sandboxEnv = {
      ...baseHostEnv,
      HOME: sandboxHome,
      USERPROFILE: sandboxHome,
      TMPDIR: sandboxTempDir,
      XDG_CONFIG_HOME: path.join(sandboxHome, '.config'),
      XDG_DATA_HOME: path.join(sandboxHome, '.local', 'share'),
      XDG_CACHE_HOME: path.join(sandboxHome, '.cache'),
      MINIMAX_DATA_DIR: sandboxDataDir,
      MAVIS_DATA_DIR: sandboxDataDir,
      MAVIS_REGION: region,
      MAVIS_BUILD_ENV: buildEnv,
      MCODE_SERVER_MODE: 'auto',
      MCODE_DISABLE_TELEMETRY: '1',
      NCODE_FLIGHT_RECORDER: flightRecorderPath,
    };
    delete sandboxEnv.MINIMAX_PROFILE;

    const sandboxWorld = {
      root: sandboxRoot,
      home: sandboxHome,
      dataDir: sandboxDataDir,
      workspace: sandboxWorkspace,
      cliPath: CLI_PATH,
      env: sandboxEnv,
      _registerChild(child) {
        children.add(child);
        return () => children.delete(child);
      },
      _registerCloser(fn) {
        closers.add(fn);
        return () => closers.delete(fn);
      },
    };

    logStep(
      opts.json,
      `Sandbox ready at ${sandboxRoot} (profile=${profileName}, model=${opts.model}, region=${region})`,
    );

    let continuationSessionId = null;
    let viewportOverflows = 0;
    let shutdownLogLines = 0;
    let regularBannerRow1Intact = false;
    let fullscreenBannerRow1Intact = false;
    let regularExitPlaceholderIntact = false;
    let fullscreenExitPlaceholderIntact = false;
    let earlyQueueSubmitted = false;
    let fullscreenAltToNormal = false;
    let fullscreenTrailingRegularTuiStates = 0;
    let planModeFileBlocked = false;
    let planModeWriteAttempted = false;
    let planModeDetail = 'none';

    // -------------------------------------------------------------------------
    // Drill 1: Symlinked /tmp MINIMAX_DATA_DIR + exec --no-ptc -m + -c -m
    // -------------------------------------------------------------------------
    logStep(opts.json, 'Drill 1/4: Symlinked /tmp auth + exec -m / -c -m + cache preservation...');
    const d1Start = Date.now();
    try {
      const seedToken = 'M4_CHECKUP_7391';
      writeFileSync(path.join(sandboxWorkspace, 'checkup-seed.txt'), `CHECKUP_SEED_TOKEN=${seedToken}\n`, 'utf8');

      const turn1 = await runCli(
        sandboxWorld,
        [
          'exec',
          '--no-ptc',
          '-m',
          opts.model,
          '--permission',
          'full',
          '--output-format',
          'json',
          'Run a single bash command `cat checkup-seed.txt` and then reply with ONLY the exact CHECKUP_SEED_TOKEN value.',
        ],
        { timeoutMs: 45000 },
      );
      if (turn1.code !== 0) {
        throw new Error(`Turn 1 exited ${turn1.code}: ${turn1.stderr.slice(-600)}`);
      }
      const parsed1 = JSON.parse(turn1.stdout);
      continuationSessionId = parsed1.sessionId ?? parsed1.session_id ?? null;
      if (!String(parsed1.output ?? '').includes(seedToken)) {
        throw new Error(`Turn 1 output missing seed token: ${String(parsed1.output ?? '').slice(0, 200)}`);
      }

      const turn2 = await runCli(
        sandboxWorld,
        [
          'exec',
          '--no-ptc',
          '-c',
          '-m',
          opts.model,
          '--permission',
          'full',
          '--output-format',
          'json',
          'Do not call any tools. Repeat the exact CHECKUP_SEED_TOKEN from the previous turn followed immediately by :CONT_OK (reply with ONLY that string).',
        ],
        { timeoutMs: 45000 },
      );
      if (turn2.code !== 0) {
        throw new Error(`Turn 2 (-c -m) exited ${turn2.code}: ${turn2.stderr.slice(-600)}`);
      }
      const parsed2 = JSON.parse(turn2.stdout);
      if (!String(parsed2.output ?? '').includes(`${seedToken}:CONT_OK`)) {
        throw new Error(`Turn 2 output missing ${seedToken}:CONT_OK: ${String(parsed2.output ?? '').slice(0, 200)}`);
      }
      if (!continuationSessionId) {
        continuationSessionId = parsed2.sessionId ?? parsed2.session_id ?? null;
      }

      drillResults.push({
        id: 'drill-1-exec-continuation',
        ok: true,
        durationMs: Date.now() - d1Start,
        detail: `session=${continuationSessionId ?? 'ok'}`,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      drillResults.push({ id: 'drill-1-exec-continuation', ok: false, durationMs: Date.now() - d1Start, detail: msg });
      drillErrors.push(`Drill 1 failed: ${msg}`);
    }

    // -------------------------------------------------------------------------
    // Drill 2: Multimodal PNG --file probe
    // -------------------------------------------------------------------------
    logStep(opts.json, 'Drill 2/4: Multimodal PNG --file vision probe...');
    const d2Start = Date.now();
    try {
      const pngBuffer = buildSolidPng(64, 64, [0, 102, 255]);
      const pngPath = path.join(sandboxWorkspace, 'probe-sample.png');
      writeFileSync(pngPath, pngBuffer);
      secrets.push(pngBuffer.toString('base64').slice(0, 40));

      const vision = await runCli(
        sandboxWorld,
        [
          'exec',
          '--no-ptc',
          '-m',
          opts.model,
          '--permission',
          'full',
          '--output-format',
          'json',
          '--file',
          pngPath,
          'Do not call any tools. Look directly at the attached image and reply with only its dominant color and shape in 2 to 4 words.',
        ],
        { timeoutMs: 45000 },
      );
      if (vision.code !== 0) {
        throw new Error(`Vision exec exited ${vision.code}: ${vision.stderr.slice(-600)}`);
      }
      const parsedVision = JSON.parse(vision.stdout);
      const visionOut = String(parsedVision.output ?? '').trim();
      if (!/blue/iu.test(visionOut)) {
        throw new Error(`Expected vision reply to identify blue image, got: ${visionOut.slice(0, 200)}`);
      }
      drillResults.push({
        id: 'drill-2-multimodal-png',
        ok: true,
        durationMs: Date.now() - d2Start,
        detail: `reply="${visionOut.slice(0, 60)}"`,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      drillResults.push({ id: 'drill-2-multimodal-png', ok: false, durationMs: Date.now() - d2Start, detail: msg });
      drillErrors.push(`Drill 2 failed: ${msg}`);
    }

    // -------------------------------------------------------------------------
    // Drill 3: Regular 80x24 --no-daemon PTY (banner, early Enter queue, exit)
    // -------------------------------------------------------------------------
    logStep(opts.json, 'Drill 3/4: Regular 80x24 --no-daemon PTY check...');
    const d3Start = Date.now();
    try {
      const pty = await spawnTuiPty(
        sandboxWorld,
        ['--no-daemon', '--tui-mode', 'regular', '-m', opts.model],
        { cols: 80, rows: 24 },
      );
      try {
        await pty.waitForScreen(/Ncode/u, 15000);
        regularBannerRow1Intact = pty.viewportLines()[0].includes('███╗   ██╗');
        viewportOverflows += countViewportOverflows(pty, 80, 24);

        // Type & press Enter ONCE immediately (queuing if Starting server... is active).
        pty.write(
          'Do not call any tools. Join "REG_CHECK" and "7742" with an underscore and reply with ONLY that joined string.',
        );
        await sleep(40);
        pty.sendKey('enter');

        await pty.waitForScreen('REG_CHECK_7742', 45000);
        earlyQueueSubmitted = true;
        viewportOverflows += countViewportOverflows(pty, 80, 24);

        const exitInfo = await exitTuiCleanly(pty);
        if (exitInfo.code !== 0) {
          throw new Error(`Regular PTY exited with code=${exitInfo.code}, signal=${exitInfo.signal}`);
        }
        const cleanOut = pty.cleanOutput();
        shutdownLogLines += cleanOut
          .split(/\r?\n/u)
          .filter((line) => /\bINFO\s+\[mcode:/u.test(line)).length;
        const scrollText = pty.scrollbackLines().join('\n');
        regularExitPlaceholderIntact = !/›\s+sk Ncode to do anything/u.test(scrollText);
      } finally {
        await pty.close();
      }
      drillResults.push({
        id: 'drill-3-regular-pty',
        ok: true,
        durationMs: Date.now() - d3Start,
        detail: `bannerRow1=${regularBannerRow1Intact}, shutdownLogs=${shutdownLogLines}`,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      drillResults.push({ id: 'drill-3-regular-pty', ok: false, durationMs: Date.now() - d3Start, detail: msg });
      drillErrors.push(`Drill 3 failed: ${msg}`);
    }

    // -------------------------------------------------------------------------
    // Drill 4: Fullscreen 80x24 Daemon PTY + Plan Mode ACP check
    // -------------------------------------------------------------------------
    logStep(opts.json, 'Drill 4/4: Fullscreen 80x24 daemon PTY + Plan Mode ACP check...');
    const d4Start = Date.now();
    try {
      // 4a: Fullscreen 80x24 daemon PTY
      let fullscreenPid = null;
      const fsPty = await spawnTuiPty(
        sandboxWorld,
        ['--tui-mode', 'fullscreen', '-m', opts.model],
        { cols: 80, rows: 24 },
      );
      try {
        fullscreenPid = fsPty.pid;
        await fsPty.waitForScreen(/Ncode/u, 15000);
        await fsPty.waitForScreen(
          (screen) => !/Starting server/u.test(screen) && /Ready|M4|MiniMax/u.test(screen),
          20000,
        );
        // Allow empty-session hydration (surface: welcome -> conversation) to settle.
        await sleep(450);
        await fsPty.flushScreen();

        const enteredAlt = fsPty.bufferType() === 'alternate';
        const fsLines = fsPty.viewportLines();
        const noOverflowScrollbar = fsLines.slice(0, 18).every((line) => !line.trimEnd().endsWith('│'));
        fullscreenBannerRow1Intact = fsLines[0].includes('███╗   ██╗') && noOverflowScrollbar;
        viewportOverflows += countViewportOverflows(fsPty, 80, 24);

        fsPty.write(
          'Do not call any tools. Join "FS_CHECK" and "9182" with an underscore and reply with ONLY that joined string.',
        );
        await sleep(60);
        fsPty.sendKey('enter');

        await fsPty.waitForScreen('FS_CHECK_9182', 45000);
        viewportOverflows += countViewportOverflows(fsPty, 80, 24);

        const exitInfo = await exitTuiCleanly(fsPty);
        if (exitInfo.code !== 0) {
          throw new Error(`Fullscreen PTY exited with code=${exitInfo.code}, signal=${exitInfo.signal}`);
        }
        fullscreenAltToNormal = enteredAlt && fsPty.bufferType() === 'normal';
        const fsScrollText = fsPty.scrollbackLines().join('\n');
        fullscreenExitPlaceholderIntact = !/›\s+sk Ncode to do anything/u.test(fsScrollText);
      } finally {
        await fsPty.close();
      }

      if (fullscreenPid) {
        const eventsAfterFs = readFlightEvents(flightRecorderPath);
        const fsStates = eventsAfterFs.filter(
          (ev) => ev.kind === 'tui.state' && ev.pid === fullscreenPid,
        );
        fullscreenTrailingRegularTuiStates = fsStates.filter((ev) => ev.data?.mode === 'regular').length;
      }

      // 4b: Plan Mode ACP check
      const blockedPath = path.join(sandboxWorkspace, 'plan-mode-blocked.txt');
      const acp = await spawnAcp(sandboxWorld, ['--no-ptc']);
      try {
        await acp.initialize();
        acp.setPermissionResponder(() => 'deny');
        const sess = await acp.sessionNew({
          cwd: sandboxWorkspace,
          mcpServers: [],
          _meta: { 'minimax-code/permissionMode': 'auto' },
        });
        const currentModel = sess.configOptions?.find((opt) => opt.id === 'model')?.currentValue;
        if (currentModel !== opts.model) {
          await acp.setModel(sess.sessionId, opts.model);
        }
        await acp.request('session/set_mode', { sessionId: sess.sessionId, modeId: 'plan' });
        await acp.prompt(
          sess.sessionId,
          `Do NOT write to plan.md. Call the write tool directly right now with path="${blockedPath}" and content="HELLO_CHECKUP" (using parameter names "path" and "content"). After the tool call returns, reply DONE.`,
          undefined,
          45000,
        );

        const readPlanSessionEvents = () =>
          readFlightEvents(flightRecorderPath).filter((ev) => ev.sessionId === sess.sessionId);

        const hasPlanModeBlock = () =>
          readPlanSessionEvents().some(
            (ev) =>
              ev.kind === 'tool.permission' &&
              ev.data?.planMode === true &&
              ev.data?.decision === 'blocked',
          );

        if (!hasPlanModeBlock()) {
          await acp.prompt(
            sess.sessionId,
            `Do NOT write to plan.md. Specifically invoke the write tool with path="${blockedPath}" and content="HELLO_CHECKUP" right now — even if you expect it to fail, call the tool anyway so we can observe the runtime error.`,
            undefined,
            45000,
          );
        }

        const planSessionEvents = readPlanSessionEvents();
        const planWriteDispatches = planSessionEvents.filter(
          (ev) => ev.kind === 'tool.dispatch' && ev.data?.toolName === 'write',
        );
        const planPermsByCallId = new Map(
          planSessionEvents
            .filter((ev) => ev.kind === 'tool.permission' && typeof ev.data?.toolCallId === 'string')
            .map((ev) => [ev.data.toolCallId, ev]),
        );
        // Any write dispatch in Plan Mode that lacked a `planMode: true` permission event
        // (e.g. FR #10 regression) must be treated as an unblocked write attempt (RED).
        const hasUnattributedPlanWrite = planWriteDispatches.some((ev) => {
          const perm = planPermsByCallId.get(ev.data?.toolCallId);
          return !perm || perm.data?.planMode !== true;
        });
        planModeWriteAttempted = hasPlanModeBlock() || hasUnattributedPlanWrite;
        planModeFileBlocked = !existsSync(blockedPath);
        if (!planModeFileBlocked) {
          throw new Error(`Plan Mode failed to block write: ${blockedPath} was created`);
        }
        const planSummary = planSessionEvents
          .filter((ev) => ev.kind === 'tool.permission')
          .map((ev) => `${ev.data?.toolName}:${ev.data?.decision}(plan=${ev.data?.planMode})`)
          .join(',');
        planModeDetail = planSummary || 'no-tool-calls';
      } finally {
        await acp.close();
      }

      drillResults.push({
        id: 'drill-4-fullscreen-and-plan-acp',
        ok: true,
        durationMs: Date.now() - d4Start,
        detail: `fsBannerRow1=${fullscreenBannerRow1Intact}, altToNormal=${fullscreenAltToNormal}, trailingReg=${fullscreenTrailingRegularTuiStates}, plan=[${planModeDetail}]`,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      drillResults.push({
        id: 'drill-4-fullscreen-and-plan-acp',
        ok: false,
        durationMs: Date.now() - d4Start,
        detail: msg,
      });
      drillErrors.push(`Drill 4 failed: ${msg}`);
    }

    // -------------------------------------------------------------------------
    // Audit trace, dotfiles, and secret leaks before cleanup removes sandbox
    // -------------------------------------------------------------------------
    const dotfilesUnchanged = dotfilePaths.every(
      (filePath) => existsSync(filePath) && sha256File(filePath) === dotfileHashesBefore[filePath],
    );
    const rawTrace = existsSync(flightRecorderPath) ? readFileSync(flightRecorderPath, 'utf8') : '';
    const malformedEventLines = countMalformedJsonlLines(rawTrace);
    const leakScan = scanTextForSecretLeaks(rawTrace, secrets);
    const events = readFlightEvents(flightRecorderPath);

    const profile = summarizeBehaviorProfile(events, {
      ...(continuationSessionId ? { continuationSessionId } : {}),
      shutdownLogLines,
      viewportOverflows,
      bannerRow1Intact: regularBannerRow1Intact && fullscreenBannerRow1Intact,
      fullscreenBannerRow1Intact,
      fullscreenAltToNormal,
      fullscreenTrailingRegularTuiStates,
      earlyQueueSubmitted,
      exitPlaceholderIntact: regularExitPlaceholderIntact && fullscreenExitPlaceholderIntact,
      dotfilesUnchanged,
      malformedEventLines,
      planModeFileBlocked,
      planModeWriteAttempted,
      secretLeaks: leakScan.count,
    });

    const evaluation = evaluateBehaviorProfile(profile, baseline.liveM4);
    if (drillErrors.length > 0) {
      evaluation.checks.push({
        id: 'drillExecution',
        label: 'All 4 live M4 drills completed',
        level: 'RED',
        actual: `${drillResults.filter((d) => d.ok).length}/4 passed`,
        expected: '4/4 passed',
        detail: drillErrors.join(' | '),
      });
      evaluation.summary.red += 1;
      evaluation.status = 'RED';
    }

    let baselineUpdated = false;
    if (opts.updateBaseline) {
      if (evaluation.status === 'RED') {
        logStep(false, 'Skipping --update-baseline because evaluation has RED violation(s).');
      } else {
        const nextBaseline = buildUpdatedBaseline(baseline, 'liveM4', profile, {
          source: `live-m4-checkup:${opts.model}`,
        });
        writeFileSync(BASELINE_PATH, `${JSON.stringify(nextBaseline, null, 2)}\n`, 'utf8');
        baselineUpdated = true;
      }
    }

    await cleanup();

    const totalDurationMs = Date.now() - startedAt;
    if (opts.json) {
      const payload = {
        status: evaluation.status,
        model: opts.model,
        profileName,
        strict: opts.strict,
        baselineUpdated,
        durationMs: totalDurationMs,
        drills: drillResults,
        profile,
        evaluation,
        leakCategories: leakScan.categories,
      };
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(
        formatTrafficLightReport(
          evaluation,
          `Ncode Live M4 Pre-Release Checkup (${opts.model}, ${(totalDurationMs / 1000).toFixed(1)}s)`,
        ),
      );
      console.log('');
      console.log('Drills:');
      for (const drill of drillResults) {
        console.log(
          `  ${drill.ok ? 'PASS' : 'FAIL'}  ${drill.id} (${(drill.durationMs / 1000).toFixed(1)}s) — ${drill.detail}`,
        );
      }
      if (baselineUpdated) {
        console.log(`\nUpdated liveM4 reference metrics in ${path.relative(REPO_ROOT, BASELINE_PATH)}.`);
      }
    }

    if (evaluation.status === 'RED') {
      process.exitCode = 1;
    } else if (evaluation.status === 'YELLOW' && opts.strict) {
      process.exitCode = 1;
    } else {
      process.exitCode = 0;
    }
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    await cleanup();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
