// Isolated short-path sandbox, seeders, daemon inspection, and strict teardown
// for offline real-binary scenario tests.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import {
  chmodSync,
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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withoutProxyEnvironment } from '../../offline-environment.mjs';
import { startFakeWorldServer } from './fake-world-server.mjs';
import { readFlightEvents as readFlightEventsFromFile } from './flight-recorder.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PRELOAD_URL = pathToFileURL(fileURLToPath(new URL('./preload.mjs', import.meta.url))).href;
const FAILURE_LOG_DIR = path.join(os.tmpdir(), 'ncode-scenario-failures');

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
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
];

export const DEFAULT_WORLD_ROUTES = Object.freeze([
  { host: 'account.minimax.cn', pathPrefix: '/oauth2/' },
  { host: 'account.minimax.io', pathPrefix: '/oauth2/' },
  { host: 'code.minimax.cn', pathPrefix: '/v1/api/' },
  { host: 'code.minimax.cn', pathPrefix: '/matrix/api/' },
  { host: 'code.minimax.cn', pathPrefix: '/minimax-cloud/api/' },
  { host: 'code.minimax.io', pathPrefix: '/v1/api/' },
  { host: 'code.minimax.io', pathPrefix: '/matrix/api/' },
  { host: 'code.minimax.io', pathPrefix: '/minimax-cloud/api/' },
  { host: 'agent.minimaxi.com', pathPrefix: '/v1/api/' },
  { host: 'agent.minimaxi.com', pathPrefix: '/matrix/api/' },
  { host: 'agent.minimaxi.com', pathPrefix: '/minimax-cloud/api/' },
  { host: 'agent.minimax.cn', pathPrefix: '/v1/api/' },
  { host: 'agent.minimax.cn', pathPrefix: '/matrix/api/' },
  { host: 'agent.minimax.cn', pathPrefix: '/minimax-cloud/api/' },
  { host: 'agent.minimax.io', pathPrefix: '/v1/api/' },
  { host: 'agent.minimax.io', pathPrefix: '/matrix/api/' },
  { host: 'agent.minimax.io', pathPrefix: '/minimax-cloud/api/' },
  { host: 'www.minimaxi.com', pathPrefix: '/v1/api/' },
  { host: 'platform.minimax.io', pathPrefix: '/v1/api/' },
]);

export const DEFAULT_OFFLINE_503_HOSTS = Object.freeze([
  'models.dev',
  'data.hailuo.ai',
  'data.hailuoai.com',
]);

// Matches both /mavis/api/v1/models and /mavis/api/v1/models-dev/catalog.
export const DEFAULT_OFFLINE_503_ROUTES = Object.freeze([
  { host: 'code.minimax.cn', pathPrefix: '/mavis/api/v1/models' },
  { host: 'code.minimax.io', pathPrefix: '/mavis/api/v1/models' },
  { host: 'agent.minimax.cn', pathPrefix: '/mavis/api/v1/models' },
  { host: 'agent.minimax.io', pathPrefix: '/mavis/api/v1/models' },
  { host: 'agent.minimaxi.com', pathPrefix: '/mavis/api/v1/models' },
]);

const DEFAULT_EXTRA_SOCKET_PREFIXES = Object.freeze([
  '/tmp/mcode-tools-daemon-',
  '/tmp/mcode-tools-tui-',
]);
const OAUTH_CLIENT_ID = 'mcode-public';
const OAUTH_AUDIENCE = 'agent-backend';
const OAUTH_DEFAULT_SCOPES = Object.freeze(['agent.default']);
const IDENTITY_SCRYPT_SALT = 'mcode-cli-account-identity-v1';

let worldSequence = 0;
let canarySequence = 0;

function resolveShortTmpBase() {
  try {
    return realpathSync('/tmp');
  } catch {
    return realpathSync(os.tmpdir());
  }
}

function readCliVersion() {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return pkg.version;
}

export async function createWorld(t, opts = {}) {
  const region = opts.region ?? 'cn';
  const serverMode = opts.serverMode ?? 'auto';
  const profile = opts.profile ?? null;
  const cliPath = opts.cliPath ?? process.env.MCODE_TEST_CLI ?? path.join(REPO_ROOT, 'dist', 'cli.js');
  const cliVersion = readCliVersion();

  const seq = ++worldSequence;
  const root = path.join(resolveShortTmpBase(), `nc-${process.pid}-${seq}`);
  const home = opts.longDataDir ? path.join(root, 'l'.repeat(88), 'h') : path.join(root, 'h');
  const workspace = path.join(root, 'w');
  const tempDir = path.join(root, 't');
  const explicitDataDir =
    opts.dataDir !== undefined
      ? path.resolve(opts.dataDir)
      : opts.useExplicitDataDir
        ? path.join(root, 'd')
        : undefined;
  const dataDir =
    explicitDataDir ?? path.join(home, '.ncode', 'profiles', profile ?? 'default');

  for (const dir of [
    root,
    home,
    dataDir,
    workspace,
    tempDir,
    path.join(home, '.config'),
    path.join(home, '.local', 'share'),
    path.join(home, '.cache'),
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const controlRoot = computeControlRoot(home, dataDir, profile);
  const socketPath = path.join(controlRoot, 'ncoded.sock');
  if (!opts.longDataDir) {
    const byteLen = Buffer.byteLength(socketPath, 'utf8');
    assert.ok(
      byteLen <= 95,
      `Sandbox daemon socket path exceeds 95 bytes (${byteLen}B): ${socketPath}`,
    );
  }

  const server = await startFakeWorldServer();
  const auditLog = path.join(root, 'net.audit.log');
  const flightRecorderPath =
    opts.flightRecorder === true
      ? path.join(root, 'flight-recorder.jsonl')
      : typeof opts.flightRecorder === 'string' && opts.flightRecorder.trim()
        ? path.resolve(opts.flightRecorder)
        : null;
  const preloadConfigPath = path.join(root, 'world-preload.json');
  const preloadConfig = {
    origin: server.origin,
    auditLog,
    sandboxRoot: root,
    routes: opts.routes ?? [...DEFAULT_WORLD_ROUTES],
    offline503Hosts: opts.offline503Hosts ?? [...DEFAULT_OFFLINE_503_HOSTS],
    offline503Routes: opts.offline503Routes ?? [...DEFAULT_OFFLINE_503_ROUTES],
    extraSocketPrefixes: [
      ...DEFAULT_EXTRA_SOCKET_PREFIXES,
      ...(opts.extraSocketPrefixes ?? []),
    ],
    extraAllowedOrigins: Array.isArray(opts.allowedOrigins) ? [...opts.allowedOrigins] : [],
    allowLocalhost: true,
  };
  writeFileSync(preloadConfigPath, `${JSON.stringify(preloadConfig, null, 2)}\n`, { mode: 0o600 });

  const baseHostEnv = {};
  for (const key of SAFE_HOST_ENV_KEYS) {
    if (process.env[key] !== undefined) baseHostEnv[key] = process.env[key];
  }
  // Prevent real-binary CLI commands (e.g. `logout` opening a sign-out URL) from
  // launching the host desktop browser during offline scenario test runs.
  const stubBinDir = path.join(root, 'stub-bin');
  mkdirSync(stubBinDir, { recursive: true });
  if (process.platform !== 'win32') {
    for (const command of ['open', 'xdg-open']) {
      const stubPath = path.join(stubBinDir, command);
      writeFileSync(stubPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      chmodSync(stubPath, 0o755);
    }
  }
  const env = {
    ...withoutProxyEnvironment(baseHostEnv),
    ...(process.platform !== 'win32'
      ? { PATH: `${stubBinDir}${path.delimiter}${baseHostEnv.PATH ?? process.env.PATH ?? ''}` }
      : {}),
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tempDir,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    MAVIS_REGION: region,
    MAVIS_BUILD_ENV: 'prod',
    MCODE_SERVER_MODE: serverMode,
    MCODE_DISABLE_TELEMETRY: '1',
    MCODE_PROVIDER_API_KEY: 'SYNTHETIC_FIXTURE_API_KEY',
    MCODE_TEST_WORLD_CONFIG: preloadConfigPath,
    NODE_OPTIONS: `--import=${PRELOAD_URL}`,
    ...(explicitDataDir ? { MINIMAX_DATA_DIR: explicitDataDir, MAVIS_DATA_DIR: explicitDataDir } : {}),
    ...(profile ? { MINIMAX_PROFILE: profile } : {}),
    ...(flightRecorderPath ? { NCODE_FLIGHT_RECORDER: flightRecorderPath } : {}),
  };
  if (opts.env) {
    for (const [key, value] of Object.entries(opts.env)) {
      if (value === undefined || value === null) delete env[key];
      else env[key] = String(value);
    }
  }

  function writeWorkspace(rel, content, fileOpts) {
    const target = path.join(workspace, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, fileOpts);
    return target;
  }

  function readWorkspace(rel) {
    return readFileSync(path.join(workspace, rel), 'utf8');
  }

  function writeData(rel, content, fileOpts) {
    const target = path.join(dataDir, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, fileOpts);
    if (fileOpts?.mode !== undefined) chmodSync(target, fileOpts.mode);
    return target;
  }

  function readData(rel) {
    return readFileSync(path.join(dataDir, rel), 'utf8');
  }

  function allowOrigin(origin) {
    if (typeof origin !== 'string' || !origin.trim()) return;
    if (!preloadConfig.extraAllowedOrigins.includes(origin)) {
      preloadConfig.extraAllowedOrigins.push(origin);
      writeFileSync(preloadConfigPath, `${JSON.stringify(preloadConfig, null, 2)}\n`, { mode: 0o600 });
    }
  }

  function readFlightEvents() {
    return flightRecorderPath ? readFlightEventsFromFile(flightRecorderPath) : [];
  }

  function hashData(rel) {
    const target = path.isAbsolute(rel) ? rel : path.join(dataDir, rel);
    if (!existsSync(target)) return null;
    return createHash('sha256').update(readFileSync(target)).digest('hex');
  }

  function seedAuth(seed = {}) {
    const targetDataDir = seed.dataDir
      ? path.resolve(seed.dataDir)
      : seed.profile
        ? path.join(home, '.ncode', 'profiles', seed.profile)
        : dataDir;
    const authRegion = seed.region ?? region;
    const buildEnv = seed.buildEnv ?? 'prod';
    const accessToken = seed.accessToken ?? 'SYNTHETIC_ACCESS_TOKEN_001';
    const refreshToken = seed.refreshToken ?? 'SYNTHETIC_REFRESH_TOKEN_001';
    const expiresAtMs = seed.expiresAtMs ?? Date.now() + 3_600_000;
    const generation = seed.generation ?? 1;
    const scopes = Array.isArray(seed.scopes) ? seed.scopes : [...OAUTH_DEFAULT_SCOPES];
    const status = seed.status ?? 'authenticated';
    const loginEpoch = seed.loginEpoch === null ? undefined : (seed.loginEpoch ?? 'epoch-1');

    const resolvedTargetDir = path.resolve(targetDataDir);
    let canonicalTargetDir = resolvedTargetDir;
    try {
      canonicalTargetDir = realpathSync(resolvedTargetDir);
    } catch {
      const tail = [];
      let cur = resolvedTargetDir;
      for (;;) {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        tail.push(path.basename(cur));
        cur = parent;
        try {
          canonicalTargetDir = path.join(realpathSync(cur), ...tail.reverse());
          break;
        } catch {
          // Keep walking upward until an existing ancestor is found.
        }
      }
    }
    const authHome = path.join(canonicalTargetDir, 'auth');
    const namespaceHome = path.join(authHome, buildEnv, authRegion, OAUTH_CLIENT_ID);
    ensurePrivateDirChain(targetDataDir, namespaceHome);

    const service = `com.minimax.mcode.oauth.${buildEnv}.${authRegion}`;
    const account = createHash('sha256')
      .update(`${authHome}\0${OAUTH_CLIENT_ID}`)
      .digest('base64url');
    const recordKey = `${service}\0${account}`;
    const credentialPath = path.join(namespaceHome, 'auth.json');
    const credentialPayload = {
      schemaVersion: 1,
      records: {
        [recordKey]: {
          schemaVersion: 1,
          accessToken,
          refreshToken,
          tokenType: 'Bearer',
          clientId: OAUTH_CLIENT_ID,
          scopes,
          audience: OAUTH_AUDIENCE,
          expiresAtMs,
          generation,
          ...(seed.subject ? { subject: seed.subject } : {}),
          ...(seed.accountId ? { accountId: seed.accountId } : {}),
          ...(loginEpoch ? { loginEpoch } : {}),
        },
      },
    };
    writeFileSync(credentialPath, `${JSON.stringify(credentialPayload, null, 2)}\n`, { mode: 0o600 });
    chmodSync(credentialPath, 0o600);

    const statePath = path.join(namespaceHome, 'auth-state.json');
    if (seed.writeState !== false) {
      const statePayload = {
        schemaVersion: 2,
        status,
        storeKind: 'file',
        clientId: OAUTH_CLIENT_ID,
        scopes,
        audience: OAUTH_AUDIENCE,
        buildEnv,
        region: authRegion,
        expiresAtMs,
        generation,
      };
      writeFileSync(statePath, `${JSON.stringify(statePayload, null, 2)}\n`, { mode: 0o600 });
      chmodSync(statePath, 0o600);
    }

    const identityPath = path.join(
      targetDataDir,
      'cli-auth',
      buildEnv,
      authRegion,
      'account-identity.json',
    );
    if (seed.realUserID && seed.cacheIdentity !== false) {
      ensurePrivateDirChain(targetDataDir, path.dirname(identityPath));
      const identityRecord = {
        version: 1,
        region: authRegion,
        buildEnv,
        status: seed.identityStatus ?? 'verified',
        tokenFingerprint: fingerprintAccessToken(accessToken),
        realUserID: seed.realUserID,
        ...(seed.userEmail ?? seed.email ? { userEmail: seed.userEmail ?? seed.email } : {}),
        ...(seed.userName ?? seed.name ? { userName: seed.userName ?? seed.name } : {}),
        ...(seed.subUserName ? { subUserName: seed.subUserName } : {}),
        updatedAtMs: seed.identityUpdatedAtMs ?? Date.now(),
      };
      writeFileSync(identityPath, `${JSON.stringify(identityRecord, null, 2)}\n`, { mode: 0o600 });
      chmodSync(identityPath, 0o600);
    } else if (seed.clearIdentity === true) {
      rmSync(identityPath, { force: true });
    }

    return { namespaceHome, credentialPath, statePath, identityPath, recordKey };
  }

  function makeCanary(label = 'secret') {
    const clean = String(label)
      .toUpperCase()
      .replace(/[^A-Z0-9]+/gu, '_')
      .replace(/^_|_$/gu, '') || 'SECRET';
    return `SYNTHETIC_CANARY_${clean}_${++canarySequence}_${randomBytes(3).toString('hex').toUpperCase()}`;
  }

  function daemonStatus(extraEnv) {
    const runEnv = mergeEnv(env, extraEnv);
    const res = spawnSync(process.execPath, [cliPath, 'daemon', 'status', '--json'], {
      cwd: workspace,
      env: runEnv,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (res.stdout?.trim()) {
      try {
        const parsed = JSON.parse(res.stdout);
        if (
          parsed &&
          typeof parsed === 'object' &&
          parsed.pid === undefined &&
          Number.isInteger(parsed.manifest?.pid)
        ) {
          return { ...parsed, pid: parsed.manifest.pid };
        }
        return parsed;
      } catch {
        // Fall through with raw diagnostic payload.
      }
    }
    return { running: false, code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  function listBrokerFiles() {
    const roots = new Set([path.join(dataDir, 'run'), path.join(home, '.ncode', 'run')]);
    const found = [];
    for (const runDir of roots) {
      if (!existsSync(runDir)) continue;
      collectBrokerFiles(runDir, found);
    }
    const ownedDaemonPids = readWorldDaemonPids(home, controlRoot);
    const ownedChildPids = new Set();
    for (const child of children) {
      if (Number.isInteger(child.pid) && child.pid > 0) ownedChildPids.add(child.pid);
    }
    collectTmpBrokerFiles(ownedDaemonPids, ownedChildPids, found);
    return [...new Set(found)].sort();
  }

  function dumpDiagnostics(label = t?.name ?? `world-${seq}`) {
    mkdirSync(FAILURE_LOG_DIR, { recursive: true });
    const safeLabel = String(label)
      .replace(/[^A-Za-z0-9._-]+/gu, '_')
      .slice(0, 64);
    const logFile = path.join(
      FAILURE_LOG_DIR,
      `${Date.now()}-${process.pid}-${seq}-${safeLabel || 'scenario'}.log`,
    );
    const lines = [
      `=== Scenario Failure Diagnostics ===`,
      `timestamp: ${new Date().toISOString()}`,
      `label: ${label}`,
      `root: ${root}`,
      `dataDir: ${dataDir}`,
      `controlRoot: ${controlRoot}`,
      `region: ${region} | serverMode: ${serverMode}`,
      `cliPath: ${cliPath} (v${cliVersion})`,
      '',
      `--- HTTP Requests (${server.requests.length}) ---`,
      ...server.requests.map((r) => {
        const extra =
          r.pathname.endsWith('/chat/completions') && r.body && typeof r.body === 'object'
            ? ` model=${r.body.model} tools=${Array.isArray(r.body.tools) ? r.body.tools.length : 0} stream=${Boolean(r.body.stream)}`
            : '';
        const orig = r.fakeOrigin ? ` origin=${r.fakeOrigin}` : '';
        return `[${r.index}] ${r.status}${r.mapped ? '' : ' UNMAPPED'} ${r.method} ${r.url}${orig}${extra}`;
      }),
      '',
      `--- Unmapped Requests (${server.unmapped.length}) ---`,
      server.unmapped.length ? JSON.stringify(server.unmapped, null, 2) : '(none)',
      '',
      `--- Network Audit Log ---`,
      existsSync(auditLog) ? readFileSync(auditLog, 'utf8') : '(absent)',
      '',
      `--- Broker Files ---`,
      listBrokerFiles().join('\n') || '(none)',
      '',
      ...(flightRecorderPath
        ? [
            `--- Flight Recorder (${flightRecorderPath}) ---`,
            existsSync(flightRecorderPath)
              ? readFileSync(flightRecorderPath, 'utf8').slice(-8000)
              : '(absent)',
            '',
          ]
        : []),
      ...collectDaemonLogTails(home),
    ];
    writeFileSync(logFile, `${lines.join('\n')}\n`, 'utf8');
    return logFile;
  }

  // Seed config.yaml
  if (opts.rawConfigYaml !== undefined) {
    writeData('config.yaml', opts.rawConfigYaml, { mode: 0o600 });
  } else if (opts.config !== null && opts.skipConfig !== true) {
    const configObj = buildConfigObject(server.llmBaseUrl, opts);
    writeData('config.yaml', toYaml(configObj), { mode: 0o600 });
  }

  // Seed initial workspace / data files / auth
  if (opts.workspace) {
    for (const [rel, text] of Object.entries(opts.workspace)) {
      writeWorkspace(rel, text);
    }
  }
  if (opts.dataFiles) {
    for (const [rel, text] of Object.entries(opts.dataFiles)) {
      writeData(rel, text);
    }
  }
  if (opts.auth) {
    seedAuth(opts.auth);
  }

  const closers = new Set();
  const children = new Set();
  let markedFailed = false;
  let disposed = false;

  async function dispose() {
    if (disposed) return;
    disposed = true;

    for (const closeFn of [...closers]) {
      try {
        await closeFn();
      } catch {
        // Best-effort client cleanup.
      }
    }
    closers.clear();

    for (const child of [...children]) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
    children.clear();

    await stopAllWorldDaemons({ home, controlRoot, cliPath, workspace, env, dataDir });
    await server.close();

    const violations = [];
    if (!opts.allowNetworkAudit && existsSync(auditLog)) {
      const content = readFileSync(auditLog, 'utf8').trim();
      if (content.length > 0) {
        violations.push(`Unexpected outbound network attempts logged in net.audit.log:\n${content}`);
      }
    }
    if (!opts.allowUnmapped && server.unmapped.length > 0) {
      const summary = server.unmapped
        .map((u) => `${u.method} ${u.url}${u.fakeOrigin ? ` (${u.fakeOrigin})` : ''}`)
        .join('\n  ');
      violations.push(`Unmapped fake-world HTTP requests (${server.unmapped.length}):\n  ${summary}`);
    }

    const testAlreadyFailed = markedFailed || t?.passed === false;
    let diagPath;
    try {
      if (testAlreadyFailed || violations.length > 0) {
        diagPath = dumpDiagnostics(t?.name ?? `world-${seq}`);
      }
    } finally {
      makeTreeWritable(root);
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        makeTreeWritable(root, true);
        rmSync(root, { recursive: true, force: true });
      }
    }

    if (violations.length > 0 && !testAlreadyFailed) {
      throw new Error(
        `${violations.join('\n\n')}${diagPath ? `\nDiagnostics written to: ${diagPath}` : ''}`,
      );
    }
  }

  const world = {
    root,
    home,
    dataDir,
    controlRoot,
    socketPath,
    workspace,
    auditLog,
    flightRecorderPath,
    preloadConfigPath,
    env,
    server,
    cliPath,
    cliVersion,
    region,
    serverMode,
    writeWorkspace,
    readWorkspace,
    writeData,
    readData,
    hashData,
    allowOrigin,
    readFlightEvents,
    seedAuth,
    makeCanary,
    daemonStatus,
    listBrokerFiles,
    dumpDiagnostics,
    markFailed() {
      markedFailed = true;
    },
    dispose,
    _registerCloser(fn) {
      closers.add(fn);
      return () => closers.delete(fn);
    },
    _registerChild(child) {
      children.add(child);
      return () => children.delete(child);
    },
  };

  t?.after?.(() => world.dispose());
  return world;
}

export async function withSharedDaemon(t, optsOrFn, maybeFn) {
  const opts = typeof optsOrFn === 'function' ? {} : (optsOrFn ?? {});
  const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
  const world = await createWorld(t, { ...opts, serverMode: opts.serverMode ?? 'auto' });
  try {
    const start = await spawnAsync(
      process.execPath,
      [world.cliPath, 'daemon', 'restart'],
      { cwd: world.workspace, env: world.env, timeoutMs: 20000 },
    );
    if (start.code !== 0) {
      world.markFailed();
      throw new Error(
        `Failed to start shared daemon (exit ${start.code}): ${start.stderr}\n${start.stdout}`,
      );
    }
    return await fn(world);
  } catch (error) {
    world.markFailed();
    throw error;
  } finally {
    await world.dispose();
  }
}

function spawnAsync(command, args, { cwd, env, timeoutMs = 10000 }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore.
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

export function mergeEnv(baseEnv, overrides) {
  if (!overrides) return { ...baseEnv };
  const merged = { ...baseEnv };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined || value === null) delete merged[key];
    else merged[key] = String(value);
  }
  return merged;
}

function computeControlRoot(home, dataDir, profile) {
  const profileName = profile ?? 'default';
  const primary = path.join(home, '.ncode', 'profiles', profileName);
  if (path.resolve(dataDir) === path.resolve(primary)) {
    return path.join(primary, 'durable');
  }
  const digest = createHash('sha256').update(path.resolve(dataDir)).digest('hex').slice(0, 16);
  return path.join(home, '.ncode', 'durable', `dd-${digest}`);
}

function fingerprintAccessToken(accessToken) {
  return `scrypt:${scryptSync(accessToken.trim(), IDENTITY_SCRYPT_SALT, 16, { N: 1024 }).toString('hex')}`;
}

function ensurePrivateDirChain(anchorDir, leafDir) {
  const rel = path.relative(path.resolve(anchorDir), path.resolve(leafDir));
  mkdirSync(anchorDir, { recursive: true, mode: 0o700 });
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    mkdirSync(leafDir, { recursive: true, mode: 0o700 });
    chmodSync(leafDir, 0o700);
    return;
  }
  let current = path.resolve(anchorDir);
  for (const segment of rel.split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    mkdirSync(current, { recursive: true, mode: 0o700 });
    chmodSync(current, 0o700);
  }
}

function buildConfigObject(llmBaseUrl, opts) {
  const modelList = Array.isArray(opts.models) && opts.models.length > 0 ? opts.models : ['fixture-model'];
  const modelsMap = {};
  for (const entry of modelList) {
    if (typeof entry === 'string') {
      modelsMap[entry] = { limit: { context: 32768, output: 4096 } };
    } else if (entry && typeof entry === 'object' && entry.id) {
      const { id, ...rest } = entry;
      modelsMap[id] = { limit: { context: 32768, output: 4096 }, ...rest };
    }
  }
  const firstModelId = Object.keys(modelsMap)[0] ?? 'fixture-model';
  const extraProviders = {};
  if (opts.extraProviders) {
    for (const [key, spec] of Object.entries(opts.extraProviders)) {
      extraProviders[key] = normalizeProviderSpec(key, spec, llmBaseUrl);
    }
  }
  const base = {
    defaultModel: opts.defaultModel ?? `custom_provider:fixture/${firstModelId}`,
    promptSuggestion: { enabled: false },
    telemetry: { enabled: false },
    custom_provider: {
      fixture: {
        name: 'fixture',
        kind: 'custom',
        enabled: true,
        api: 'openai-completions',
        options: {
          apiKey: 'SYNTHETIC_FIXTURE_API_KEY',
          baseURL: llmBaseUrl,
          authMode: 'api-key',
        },
        models: modelsMap,
      },
      ...extraProviders,
    },
  };
  if (!opts.config) return base;
  return opts.replaceConfig ? opts.config : deepMerge(base, opts.config);
}

function normalizeProviderSpec(key, spec, defaultBaseUrl) {
  if (!spec || typeof spec !== 'object') return spec;
  const rawModels = spec.models ?? { [`${key}-model`]: { limit: { context: 32768, output: 4096 } } };
  const models = Array.isArray(rawModels)
    ? Object.fromEntries(rawModels.map((m) => [m, { limit: { context: 32768, output: 4096 } }]))
    : rawModels;
  return {
    name: spec.name ?? key,
    kind: spec.kind ?? 'custom',
    enabled: spec.enabled ?? true,
    api: spec.api ?? 'openai-completions',
    ...spec,
    options: {
      apiKey: 'SYNTHETIC_FIXTURE_API_KEY',
      baseURL: defaultBaseUrl,
      authMode: 'api-key',
      ...(spec.options ?? {}),
    },
    models,
  };
}

function deepMerge(target, source) {
  const out = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else if (value === undefined) {
      delete out[key];
    } else {
      out[key] = value;
    }
  }
  return out;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function findDaemonManifests(home, primaryControlRoot) {
  const candidates = new Set([path.join(primaryControlRoot, 'daemon.json')]);
  const ncodeHome = path.join(home, '.ncode');
  try {
    const profilesDir = path.join(ncodeHome, 'profiles');
    if (existsSync(profilesDir)) {
      for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          candidates.add(path.join(profilesDir, entry.name, 'durable', 'daemon.json'));
        }
      }
    }
    const foreignDurable = path.join(ncodeHome, 'durable');
    if (existsSync(foreignDurable)) {
      for (const sub of readdirSync(foreignDurable, { withFileTypes: true })) {
        if (sub.isDirectory() && sub.name.startsWith('dd-')) {
          candidates.add(path.join(foreignDurable, sub.name, 'daemon.json'));
        }
      }
    }
  } catch {
    // Ignore missing home.
  }
  return [...candidates].filter((p) => existsSync(p));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

async function stopAllWorldDaemons({ home, controlRoot, cliPath, workspace, env, dataDir }) {
  const manifests = findDaemonManifests(home, controlRoot);
  for (const manifestPath of manifests) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      continue;
    }
    const pid = manifest?.pid;
    if (!isPidAlive(pid)) continue;
    const stopEnv = { ...env };
    if (manifest.dataDir && path.resolve(manifest.dataDir) !== path.resolve(dataDir)) {
      stopEnv.MINIMAX_DATA_DIR = manifest.dataDir;
      stopEnv.MAVIS_DATA_DIR = manifest.dataDir;
    } else if (manifest.profile && manifest.profile !== 'default') {
      delete stopEnv.MINIMAX_DATA_DIR;
      delete stopEnv.MAVIS_DATA_DIR;
      stopEnv.MINIMAX_PROFILE = manifest.profile;
    }
    await spawnAsync(process.execPath, [cliPath, 'daemon', 'stop', '--force'], {
      cwd: existsSync(workspace) ? workspace : os.tmpdir(),
      env: stopEnv,
      timeoutMs: 8000,
    });
    if (!(await waitForPidExit(pid, 2000))) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Exited concurrently.
      }
      await waitForPidExit(pid, 500);
      removeDaemonTmpBrokerDirs(pid);
    }
  }
}

function readWorldDaemonPids(home, primaryControlRoot) {
  const pids = new Set();
  for (const manifestPath of findDaemonManifests(home, primaryControlRoot)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (Number.isInteger(manifest?.pid) && manifest.pid > 0) pids.add(manifest.pid);
    } catch {
      // Ignore unreadable/partial manifests.
    }
  }
  return pids;
}

function collectTmpBrokerFiles(daemonPids, childPids, out) {
  if (daemonPids.size === 0 && childPids.size === 0) return;
  const tmpParent = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  let entries;
  try {
    entries = readdirSync(tmpParent, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let owned = false;
    for (const pid of daemonPids) {
      if (entry.name.startsWith(`mcode-tools-daemon-${pid}-`)) {
        owned = true;
        break;
      }
    }
    if (!owned) {
      for (const pid of childPids) {
        if (entry.name.startsWith(`mcode-tools-tui-${pid}-`)) {
          owned = true;
          break;
        }
      }
    }
    if (owned) collectBrokerFiles(path.join(tmpParent, entry.name), out);
  }
}

function removeDaemonTmpBrokerDirs(pid) {
  const tmpParent = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  try {
    for (const entry of readdirSync(tmpParent, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(`mcode-tools-daemon-${pid}-`)) {
        rmSync(path.join(tmpParent, entry.name), { recursive: true, force: true });
      }
    }
  } catch {
    // Best-effort cleanup after SIGKILL.
  }
}

function collectBrokerFiles(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectBrokerFiles(full, out);
    } else if (
      entry.name === 'mcode-auth-lease-v1.sock' ||
      entry.name === 'mcode-auth-lease-v1.cap'
    ) {
      out.push(full);
    }
  }
}

function collectDaemonLogTails(home) {
  const sections = [];
  const logPaths = [];
  const ncodeHome = path.join(home, '.ncode');
  try {
    const profilesDir = path.join(ncodeHome, 'profiles');
    if (existsSync(profilesDir)) {
      for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          logPaths.push(path.join(profilesDir, entry.name, 'durable', 'logs', 'ncoded.log'));
        }
      }
    }
    const foreignDurable = path.join(ncodeHome, 'durable');
    if (existsSync(foreignDurable)) {
      for (const sub of readdirSync(foreignDurable, { withFileTypes: true })) {
        if (sub.isDirectory() && sub.name.startsWith('dd-')) {
          logPaths.push(path.join(foreignDurable, sub.name, 'logs', 'ncoded.log'));
        }
      }
    }
  } catch {
    return sections;
  }
  for (const logPath of logPaths) {
    if (!existsSync(logPath)) continue;
    try {
      const content = readFileSync(logPath, 'utf8');
      sections.push(`--- ${logPath} (tail) ---`, content.slice(-12000), '');
    } catch {
      // Ignore unreadable logs.
    }
  }
  return sections;
}

function makeTreeWritable(target, includeFiles = false) {
  let stat;
  try {
    stat = lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    if ((stat.mode & 0o700) !== 0o700) {
      try {
        chmodSync(target, 0o700);
      } catch {
        // Best-effort.
      }
    }
    let entries;
    try {
      entries = readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      makeTreeWritable(path.join(target, entry.name), includeFiles);
    }
  } else if (includeFiles && (stat.mode & 0o600) !== 0o600) {
    try {
      chmodSync(target, 0o600);
    } catch {
      // Best-effort.
    }
  }
}

function toYaml(value, indent = 0) {
  const pad = ' '.repeat(indent);
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return formatYamlString(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return value
      .map((item) => {
        if (isScalar(item) || isEmptyContainer(item)) return `${pad}- ${toYaml(item, indent + 2)}`;
        return `${pad}-\n${toYaml(item, indent + 2)}`;
      })
      .join('\n');
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return '{}';
  const lines = entries.map(([key, val]) => {
    const safeKey = /^[A-Za-z0-9_-]+$/u.test(key) ? key : JSON.stringify(key);
    if (isScalar(val) || isEmptyContainer(val)) return `${pad}${safeKey}: ${toYaml(val, indent + 2)}`;
    return `${pad}${safeKey}:\n${toYaml(val, indent + 2)}`;
  });
  return indent === 0 ? `${lines.join('\n')}\n` : lines.join('\n');
}

function isScalar(value) {
  return value === null || value === undefined || typeof value !== 'object';
}

function isEmptyContainer(value) {
  if (Array.isArray(value)) return value.length === 0;
  return isPlainObject(value) && Object.values(value).every((v) => v === undefined);
}

function formatYamlString(str) {
  if (
    /^[A-Za-z0-9._/@:-]+$/u.test(str) &&
    !/^(?:true|false|null|yes|no|on|off|~|-?\d+(?:\.\d+)?)$/iu.test(str)
  ) {
    return str;
  }
  return JSON.stringify(str);
}
