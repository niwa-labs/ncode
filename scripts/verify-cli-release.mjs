import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ncodeReleaseIdentity, versionFromTag } from './lib/cli-release.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = versionFromTag(process.env.MCODE_RELEASE_TAG);
if (!process.env.MCODE_RELEASE_ARCHIVE) throw new Error('MCODE_RELEASE_ARCHIVE is required.');
if (!['linux', 'darwin'].includes(process.platform)) throw new Error('Package validation currently supports Linux and macOS.');
const archive = path.resolve(process.env.MCODE_RELEASE_ARCHIVE);
const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
assert.equal(readFileSync(`${archive}.sha256`, 'utf8'), `${sha256}  ${path.basename(archive)}\n`, 'Release archive checksum mismatch');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const temporary = mkdtempSync(path.join(tmpdir(), 'ncode-package-install-'));
try {
  // No global install or real user profile is modified. Dependencies and the
  // generated npm launcher must resolve from this fresh installation alone.
  const prefix = path.join(temporary, 'install');
  const home = path.join(temporary, 'home');
  mkdirSync(home);
  const env = {
    ...process.env, HOME: home, USERPROFILE: home,
    MINIMAX_DATA_DIR: path.join(home, 'data'), MAVIS_DATA_DIR: path.join(home, 'data'),
    MCODE_DISABLE_TELEMETRY: '1',
  };
  for (const name of Object.keys(env)) {
    if (/^npm_config_/i.test(name)) delete env[name];
  }
  Object.assign(env, {
    npm_config_cache: path.join(temporary, 'npm-cache'),
    npm_config_userconfig: path.join(home, '.npmrc'),
  });
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  execFileSync('npm', ['install', '--global', '--prefix', prefix,
    '--registry=https://registry.npmjs.org/', '--include=optional', '--ignore-scripts=false',
    `--allow-scripts=${ncodeReleaseIdentity.packageName},better-sqlite3`, '--no-audit', '--no-fund', archive],
  { cwd: home, env, stdio: 'inherit', timeout: 300000 });
  const installed = path.join(prefix, 'lib/node_modules', ncodeReleaseIdentity.packageName);
  const release = JSON.parse(readFileSync(path.join(installed, 'release.json'), 'utf8'));
  assert.equal(release.version, version);
  assert.equal(release.tag, process.env.MCODE_RELEASE_TAG);
  assert.equal(release.revision, revision);
  const manifest = JSON.parse(readFileSync(path.join(installed, 'package.json'), 'utf8'));
  assert.equal(manifest.name, ncodeReleaseIdentity.packageName);
  assert.deepEqual(manifest.bin, { [ncodeReleaseIdentity.command]: 'cli.js' }, 'Installed CLI must declare one launcher');
  const launcherDirectory = path.join(prefix, 'bin');
  assert.deepEqual(readdirSync(launcherDirectory), [ncodeReleaseIdentity.command], 'Fresh installation must expose one launcher');
  const launcher = path.join(launcherDirectory, ncodeReleaseIdentity.command);
  const result = execFileSync(launcher, ['--version'], { cwd: home, env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.trim().split(/\r?\n/, 1)[0], `Ncode ${version}`);
  for (const name of ['CHANGELOG.md', 'CHANGELOG.zh-CN.md']) {
    assert.ok(readFileSync(path.join(installed, name), 'utf8').includes(`## ${version} ·`), `Missing ${version} in ${name}`);
  }
  const require = createRequire(path.join(installed, 'package.json'));
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try { assert.equal(db.prepare('select 42 as value').get().value, 42); } finally { db.close(); }
  assert.match(execFileSync(require('@vscode/ripgrep').rgPath, ['--version'], { encoding: 'utf8' }), /ripgrep/);
  // BYOK exercises a chain of fresh CLI boots. Its commands have their own
  // deadlines and diagnostics. Keep a separate ceiling for each archive suite.
  for (const [suite, timeout] of [
    ['test/smoke.test.mjs', 240_000],
    ['test/byok.test.mjs', 480_000],
  ]) {
    console.log(`Verifying installed package with ${suite}`);
    execFileSync(process.execPath, ['--test', suite], {
      cwd: root, env: { ...env, MCODE_TEST_CLI: path.join(installed, 'cli.js') }, stdio: 'inherit', timeout,
    });
  }
  if (process.env.MCODE_VERIFY_REPORT_DIR) {
    mkdirSync(process.env.MCODE_VERIFY_REPORT_DIR, { recursive: true });
    writeFileSync(path.join(process.env.MCODE_VERIFY_REPORT_DIR, 'package-install.json'), JSON.stringify({
      status: 'PASS', version, revision, sha256, platform: process.platform, arch: process.arch, node: process.version,
    }, null, 2) + '\n');
  }
  console.log(`Verified npm installation of ${path.basename(archive)} (${sha256}).`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
