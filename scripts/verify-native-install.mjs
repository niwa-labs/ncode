import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = '@niwa-labs/ncode';
const MIRROR_HOST = 'https://npmmirror.com/mirrors/better-sqlite3';
const SUBPROCESS_TIMEOUT_MS = 60_000;

export const TRUSTED_BETTER_SQLITE3_PREBUILD_SHA256 = Object.freeze({
  '12.11.1': Object.freeze([
    '682f2d9850acd02e6209a2c1c5f7db19ec8c51ecc761b71a5501df56557c2f11',
    'c6fac315df023cf5efec45a3511e6515c6b0f7461a4a284b1b7a79c7ef8febe7',
    '45cb92a176fb758533db6d9a343acdfc73e4de27ac4c20a0cb2a6fb5be3e84f2',
    '9205c98574900414ce2f9c74b1c3b77054c99e90eef1bd23e44a8854e347ce18',
    'a7cd5fae36ad0bc08b2679e2e510d6b273b2c122dffd1844dff9a0a6d9212575',
    '42b8dd2a364d068f3042dc48f00f79da83b0a60ea7ab64d172e7f4d39c840de8',
    'e75b8c024a85179d8e0e51203a8b8867916e9a51327ce3953db5f8483cc9a91e',
    'af06501f296956768765571b3a78ff0f66e10cfcb31a635941ffb1d37c4115e3',
    '098e2ca10709bdb5e54628639cd0a2ba9e034be89f9344ec91348ed93da54425',
    '0000d73c6e2e94318ed2b9339139623d5a0908b195f1e761c16cfd98f9cc6229',
    '44170d6656cd1a6b67c88816db5820f8f3719417b634f5218182e306c63784f7',
    '41762ec6699d0741b6856b47c404ce7695b9976f7d11082e172a57b31be3cb31',
    '8eb90f4aaaa5d4b1212e6d0086295c67ba393e4c8e898160637b90b98b8d2104',
    '46fd00687ab9f5c2c1d1ce5a6ed4b4170eb7591bb5d45a87d58cd15ddfcf2470',
    '1aabe4eeb892f0899e7bc9682c1ab3f5168ac02d08a9d4aa5f5828ece227e0dc',
    '0e8be7e8a33c508d13d990a45b15764af207c7adae83a873da9dd2e6a371b7f7',
  ]),
});

const SUPPORTED_NODE_LABEL = 'Node 22.19+, 24, 25, or 26';

const LINUX_GLIBC_MINIMUMS = Object.freeze({
  127: '2.29',
  137: '2.29',
  141: '2.34',
  147: '2.34',
});

const ALLOWED_PUBLIC_REGISTRIES = Object.freeze([
  'https://registry.npmjs.org/',
  'https://registry.npmmirror.com/',
]);

function parseNumericVersion(version) {
  if (typeof version !== 'string' || !/^\d+(?:\.\d+)+$/u.test(version)) return undefined;
  return version.split('.').map((part) => Number.parseInt(part, 10));
}

function compareVersions(left, right) {
  const a = parseNumericVersion(left);
  const b = parseNumericVersion(right);
  if (!a || !b) return undefined;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

export function isSupportedMcodeNodeVersion(version) {
  const parts = parseNumericVersion(version);
  if (!parts) return false;
  const [major = -1, minor = 0] = parts;
  return (major === 22 && minor >= 19) || (major >= 24 && major <= 26);
}

export function collectNativeInstallEnvironment() {
  const platform = process.platform;
  let glibcVersion = '';
  if (platform === 'linux') {
    try {
      glibcVersion = process.report?.getReport?.()?.header?.glibcVersionRuntime || '';
    } catch {
      glibcVersion = '';
    }
  }
  return {
    platform,
    arch: process.arch,
    nodeVersion: process.versions.node,
    modulesAbi: process.versions.modules,
    glibcVersion,
    npmRegistry: process.env.npm_config_registry,
    packageVersion: process.env.npm_package_version,
  };
}

export function detectNativeInstallCompatibility(env) {
  if (!isSupportedMcodeNodeVersion(env.nodeVersion)) {
    return { type: 'unsupported-node' };
  }
  if (env.platform !== 'linux' || !env.glibcVersion) return undefined;
  const requiredGlibc = LINUX_GLIBC_MINIMUMS[Number.parseInt(env.modulesAbi, 10)];
  const comparison = requiredGlibc ? compareVersions(env.glibcVersion, requiredGlibc) : undefined;
  if (comparison === undefined || comparison >= 0) return undefined;
  const supportsNode24 = (compareVersions(env.glibcVersion, '2.29') ?? -1) >= 0;
  return {
    type: 'glibc',
    requiredGlibc,
    ...(supportsNode24 && ['141', '147'].includes(String(env.modulesAbi))
      ? { recommendedNode: '24' }
      : {}),
  };
}

export function formatNativeInstallCompatibilityFailure(issue, env) {
  const detected = `${env.platform}-${env.arch}, Node ${env.nodeVersion} (ABI ${env.modulesAbi})`;
  if (issue.type === 'unsupported-node') {
    const note =
      parseNumericVersion(env.nodeVersion)?.[0] === 23
        ? 'Node 23 has no prebuilt SQLite runtime for this Ncode release.'
        : 'This Node.js release is outside the verified Ncode compatibility range.';
    return [
      '[Ncode] Unsupported Node.js environment.',
      `Detected: ${detected}`,
      `Supported: ${SUPPORTED_NODE_LABEL}.`,
      note,
      '',
      'Switch to Node 24 LTS and retry:',
      '  nvm install 24',
      '  nvm use 24',
    ].join('\n');
  }
  const remediation = issue.recommendedNode
    ? [
        'Switch to Node 24, whose SQLite prebuild supports glibc >= 2.29:',
        '  nvm install 24',
        '  nvm use 24',
      ]
    : [`Use an OS or container with glibc >= ${issue.requiredGlibc}.`];
  return [
    '[Ncode] Linux native runtime is incompatible with this system.',
    `Detected: ${detected}, glibc ${env.glibcVersion}`,
    `This Node ABI requires glibc >= ${issue.requiredGlibc}.`,
    '',
    ...remediation,
    'Do not upgrade glibc in place.',
  ].join('\n');
}

export function verifyBetterSqlite3(loadDatabase) {
  try {
    const loaded = loadDatabase();
    const Database = loaded?.default || loaded;
    const db = new Database(':memory:');
    try {
      if (db.prepare('SELECT 1 AS value').get()?.value !== 1) {
        throw new Error('better-sqlite3 returned an unexpected smoke result');
      }
    } finally {
      db.close();
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

function downloadMirrorPrebuild(moduleDir, targetDir, env) {
  const prebuildBin = createRequire(path.join(moduleDir, 'package.json')).resolve(
    'prebuild-install/bin.js',
  );
  return (
    spawnSync(process.execPath, [prebuildBin], {
      cwd: targetDir,
      env: {
        ...env,
        npm_config_better_sqlite3_binary_host: MIRROR_HOST,
      },
      stdio: 'ignore',
      timeout: SUBPROCESS_TIMEOUT_MS,
    }).status === 0
  );
}

function smokeTestBinding(moduleDir, bindingPath) {
  const script =
    `const D = require(${JSON.stringify(moduleDir)});` +
    `const db = new D(':memory:', { nativeBinding: ${JSON.stringify(bindingPath)} });` +
    `if (db.prepare('SELECT 1 AS value').get().value !== 1) process.exit(1);` +
    `db.close();`;
  return (
    spawnSync(process.execPath, ['-e', script], {
      stdio: 'ignore',
      timeout: SUBPROCESS_TIMEOUT_MS,
    }).status === 0
  );
}

export function hasBrokenObjectWrapHeaders(nodeVersion) {
  const [major = 0, minor = 0] = String(nodeVersion).split('.').map(Number);
  return (major === 24 && minor >= 19) || major === 26;
}

function fileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function preferBetterSqlite3Prebuild(
  moduleDir,
  {
    env = process.env,
    nodeVersion = process.versions.node,
    trusted = TRUSTED_BETTER_SQLITE3_PREBUILD_SHA256,
    download = downloadMirrorPrebuild,
    loads = smokeTestBinding,
  } = {},
) {
  if (!existsSync(path.join(moduleDir, 'build', 'config.gypi'))) return 'prebuilt';
  if (!hasBrokenObjectWrapHeaders(nodeVersion)) return 'local-build';
  const buildFromSource = env.npm_config_build_from_source;
  if (
    buildFromSource === 'true' ||
    buildFromSource === 'better-sqlite3' ||
    env.npm_config_better_sqlite3_binary_host ||
    env.npm_config_better_sqlite3_binary_host_mirror
  ) {
    return 'local-build';
  }
  const { version } = JSON.parse(readFileSync(path.join(moduleDir, 'package.json'), 'utf8'));
  const digests = trusted[version];
  if (!digests) return 'local-build';
  const tempDir = mkdtempSync(path.join(moduleDir, 'build', '.mirror-prebuild-'));
  try {
    copyFileSync(path.join(moduleDir, 'package.json'), path.join(tempDir, 'package.json'));
    const candidate = path.join(tempDir, 'build', 'Release', 'better_sqlite3.node');
    let ok = false;
    try {
      ok =
        download(moduleDir, tempDir, env) &&
        existsSync(candidate) &&
        digests.includes(fileSha256(candidate)) &&
        loads(moduleDir, candidate);
    } catch {
      ok = false;
    }
    if (!ok) return 'local-build';
    renameSync(candidate, path.join(moduleDir, 'build', 'Release', 'better_sqlite3.node'));
    return 'mirror-prebuilt';
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function resolveBetterSqlite3Dir(req) {
  try {
    return path.dirname(req.resolve('better-sqlite3/package.json'));
  } catch {
    return undefined;
  }
}

function classifyNativeInstallError(error) {
  const message = String(error?.message || error || 'Unknown native module error');
  if (/Could not locate the bindings file/iu.test(message)) {
    return 'The native SQLite binding is missing. npm installation scripts may have been blocked or skipped.';
  }
  if (error?.code === 'MODULE_NOT_FOUND' || /Cannot find (?:module|package).*better-sqlite3/iu.test(message)) {
    return 'better-sqlite3 was not installed. npm may have skipped it after its optional native build failed.';
  }
  if (/NODE_MODULE_VERSION|compiled against a different Node|Module did not self-register/iu.test(message)) {
    return 'The installed native addon was built for a different Node.js ABI.';
  }
  if (/GLIBC_|GLIBCXX_|glibc|libstdc\+\+|musl/iu.test(message)) {
    return 'The installed native addon does not match this Linux system runtime environment.';
  }
  return 'better-sqlite3 could not load or complete an in-memory SQLite query.';
}

export function formatNativeInstallFailure(error, env) {
  const originalError = String(error?.message || error || 'Unknown error').replace(/\s+/gu, ' ').trim();
  const registry =
    ALLOWED_PUBLIC_REGISTRIES.find(
      (candidate) => candidate === env.npmRegistry || candidate.slice(0, -1) === env.npmRegistry,
    ) || 'https://registry.npmjs.org/';
  const version = env.packageVersion;
  const spec =
    typeof version === 'string' &&
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(version)
      ? `${PACKAGE_NAME}@${version}`
      : PACKAGE_NAME;
  return [
    '[Ncode] Native SQLite installation failed.',
    `Detected: ${env.platform}-${env.arch}, Node ${env.nodeVersion} (ABI ${env.modulesAbi})`,
    `Reason: ${classifyNativeInstallError(error)}`,
    `Original error: ${originalError}`,
    '',
    'Reinstall with lifecycle output visible:',
    `  npm install -g ${spec} --foreground-scripts --ignore-scripts=false --include=optional --allow-scripts=${PACKAGE_NAME},better-sqlite3 --registry ${registry}`,
    '',
    'If it still fails, report the complete install output with the detected platform, Node version, and ABI.',
  ]
    .filter((line, index, lines) => line !== '' || lines[index - 1] !== '')
    .join('\n');
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  }
}

if (isDirectExecution()) {
  const env = collectNativeInstallEnvironment();
  const incompatibility = detectNativeInstallCompatibility(env);
  if (incompatibility) {
    console.error(formatNativeInstallCompatibilityFailure(incompatibility, env));
    process.exitCode = 1;
  } else {
    const req = createRequire(import.meta.url);
    const moduleDir = resolveBetterSqlite3Dir(req);
    try {
      if (moduleDir && preferBetterSqlite3Prebuild(moduleDir) === 'mirror-prebuilt') {
        console.log('[Ncode] Replaced the locally built SQLite binding with the npmmirror prebuild.');
      }
    } catch (error) {
      console.warn(`[Ncode] Skipped the npmmirror SQLite prebuild: ${error?.message || error}`);
    }
    const result = verifyBetterSqlite3(() => req('better-sqlite3'));
    if (result.ok) {
      console.log('[Ncode] Native SQLite check passed.');
    } else {
      console.error(formatNativeInstallFailure(result.error, collectNativeInstallEnvironment()));
      process.exitCode = 1;
    }
  }
}
