import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { c as createTar } from 'tar';
import {
  cliBuildVersion,
  cliExternalModules,
  cliReleaseArchiveName,
  ncodeReleaseIdentity,
} from './lib/cli-release.mjs';
import { readExtraction, dependencyLicensesPath } from './lib/release-metadata.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function resolvePackage(name, importer) {
  const require = createRequire(path.join(importer, 'package.json'));
  for (const search of require.resolve.paths(`${name}/package.json`) ?? []) {
    const candidate = path.join(search, name);
    if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate);
  }
  return undefined;
}

function copyLicenses(stage) {
  const licenses = path.join(stage, 'licenses');
  mkdirSync(licenses);
  for (const name of ['LICENSE', 'NOTICE', 'LICENSE-STATUS.md', 'THIRD_PARTY_NOTICES.md']) copyFileSync(path.join(root, name), path.join(stage, name));
  copyFileSync(path.join(root, dependencyLicensesPath), path.join(licenses, 'dependency-licenses.json'));
  for (const directory of ['third_party/chord', 'third_party/pi-durable', 'third_party/pi-mono', 'third_party/sandbox-runtime']) {
    copyFileSync(path.join(root, directory, 'LICENSE'), path.join(licenses, `${path.basename(directory)}-LICENSE`));
  }
  const metafile = json(path.join(root, 'dist/metafile.json'));
  const packageRoots = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    if (!input.includes('node_modules/')) continue;
    let directory = path.dirname(path.resolve(root, input));
    while (directory !== path.dirname(directory)) {
      const manifest = path.join(directory, 'package.json');
      if (existsSync(manifest) && json(manifest).name) break;
      directory = path.dirname(directory);
    }
    if (existsSync(path.join(directory, 'package.json'))) packageRoots.add(realpathSync(directory));
  }
  for (const directory of [...packageRoots].sort()) {
    const manifest = json(path.join(directory, 'package.json'));
    const target = path.join(licenses, `${manifest.name.replaceAll('/', '+')}@${manifest.version}`);
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(directory).filter(name => /^(licen[cs]e|copying|notice)([.-]|$)/i.test(name))) {
      cpSync(path.join(directory, name), path.join(target, name), { recursive: true });
    }
  }
}

export function releaseManifest(importers, version) {
  const source = json(path.join(root, 'package.json'));
  const dependencies = {}, optionalDependencies = {};
  for (const name of cliExternalModules) {
    const versions = new Set(importers.map(importer => resolvePackage(name, importer)).filter(Boolean)
      .map(directory => json(path.join(directory, 'package.json')).version));
    if (versions.size !== 1) throw new Error(`Expected one installed version for ${name}, found ${[...versions]}`);
    const target = name === '@mariozechner/clipboard' ? optionalDependencies : dependencies;
    target[name] = [...versions][0];
  }
  return {
    name: ncodeReleaseIdentity.packageName, version, type: 'module', license: 'MIT',
    publishConfig: { access: 'public' },
    description: source.description,
    bin: { [ncodeReleaseIdentity.command]: 'cli.js' },
    scripts: { postinstall: 'node ./verify-native-install.mjs' },
    engines: source.engines,
    repository: source.repository,
    dependencies, optionalDependencies,
  };
}

const REPO_WEB_BASE = 'https://github.com/niwa-labs/ncode';
const REPO_RAW_BASE = 'https://raw.githubusercontent.com/niwa-labs/ncode';

/**
 * Reuse the repository's README.md for the published npm package while turning
 * relative asset and document links into absolute GitHub URLs so images and
 * links render cleanly on npmjs.com.
 */
export function renderPackageReadme(markdown, ref = 'main') {
  const isExternalOrAnchor = (target) =>
    /^(?:https?:|mailto:|#)/i.test(target.trim());
  const normalizePath = (target) => target.trim().replace(/^\.\//, '');
  // Rewrite image targets first (`![alt](relative/path)` and `<img ... src="relative/path">` -> raw GitHub URL).
  const withMarkdownImages = markdown.replace(
    /!\[([^\]]*)\]\(([^)\s]+)\)/g,
    (match, alt, target) =>
      isExternalOrAnchor(target)
        ? match
        : `![${alt}](${REPO_RAW_BASE}/${ref}/${normalizePath(target)})`,
  );
  const withImages = withMarkdownImages
    .replace(
      /(<img\b[^>]*?\bsrc=["'])([^"']+)(["'])/gi,
      (match, prefix, target, suffix) =>
        isExternalOrAnchor(target)
          ? match
          : `${prefix}${REPO_RAW_BASE}/${ref}/${normalizePath(target)}${suffix}`,
    )
    .replace(
      /(<source\b[^>]*?\bsrcset=["'])([^"']+)(["'])/gi,
      (match, prefix, target, suffix) =>
        isExternalOrAnchor(target)
          ? match
          : `${prefix}${REPO_RAW_BASE}/${ref}/${normalizePath(target)}${suffix}`,
    );
  // Rewrite nested image links (`[![alt](img)](relative/path)`), plain links (`[text](relative/path)`),
  // and HTML `<a ... href="relative/path">` links so all navigation works on npmjs.com.
  const withMarkdownLinks = withImages.replace(
    /(?<!!)\[((?:!\[[^\]]*\]\([^)\s]+\)|[^\]])+)\]\(([^)\s]+)\)/g,
    (match, label, target) =>
      isExternalOrAnchor(target)
        ? match
        : `[${label}](${REPO_WEB_BASE}/blob/${ref}/${normalizePath(target)})`,
  );
  return withMarkdownLinks.replace(
    /(<a\b[^>]*?\bhref=["'])([^"']+)(["'])/gi,
    (match, prefix, target, suffix) =>
      isExternalOrAnchor(target)
        ? match
        : `${prefix}${REPO_WEB_BASE}/blob/${ref}/${normalizePath(target)}${suffix}`,
  );
}

export async function packageCliRelease({ tag, out }) {
  const version = cliBuildVersion(root, tag);
  const dist = path.join(root, 'dist');
  if (json(path.join(dist, 'package.json')).version !== version) throw new Error('Build version does not match the release tag. Build with MCODE_RELEASE_TAG first.');
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  if (execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' }).trim()) throw new Error('Packaging requires a clean committed working tree.');
  if (json(path.join(dist, 'package.json')).gitHead !== revision) throw new Error('Build revision does not match HEAD. Rebuild with MCODE_RELEASE_TAG.');
  const temporary = mkdtempSync(path.join(tmpdir(), 'ncode-release-'));
  try {
    const stage = path.join(temporary, 'package');
    cpSync(dist, stage, { recursive: true, filter: file => path.basename(file) !== 'metafile.json' });
    copyFileSync(path.join(root, 'scripts/verify-native-install.mjs'), path.join(stage, 'verify-native-install.mjs'));
    const manifest = releaseManifest(readExtraction(root).packageRoots.map(directory => path.join(root, directory)), version);
    writeFileSync(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    copyLicenses(stage);
    writeFileSync(path.join(stage, 'release.json'), JSON.stringify({ version, tag, revision, buildNode: process.version }, null, 2) + '\n');
    const sourceReadme = readFileSync(path.join(root, 'README.md'), 'utf8');
    writeFileSync(path.join(stage, 'README.md'), renderPackageReadme(sourceReadme));
    mkdirSync(out, { recursive: true });
    const archive = path.join(out, cliReleaseArchiveName(version));
    if (existsSync(archive) || existsSync(`${archive}.sha256`)) throw new Error(`Output already exists: ${archive}`);
    await createTar({ file: archive, gzip: true, cwd: temporary, portable: true }, ['package']);
    writeFileSync(`${archive}.sha256`, `${digest(readFileSync(archive))}  ${path.basename(archive)}\n`, { flag: 'wx' });
    console.log(archive);
    return archive;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [tag, out] = process.argv.slice(2);
  if (!tag || !out) throw new Error('Usage: node scripts/package-cli-release.mjs vX.Y.Z /path/to/output');
  await packageCliRelease({ tag, out: path.resolve(out) });
}
