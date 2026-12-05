import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { Parser } from 'tar';
import { validateEmbeddedResourceManifest } from '../../packages/mcode-tools-host/src/resource-manifest.mjs';

const MCODE_TOOLS_RESOURCES = Object.freeze({
  'cli.mjs': '40ed9f6bfb30b68c3b53834d30ed9332f5f2dbab20a0086b7ae611416a429873',
  'native/registry-js.LICENSE': '371fcc6c09ada2d6103115f65cbe5e892893086c3abe837859753150fcfb808e',
  'native/win32-arm64/registry.node': '81081e71c8eaadab4d8d1c489a67ff1cddf7c876d409021e92b7cfc565bee3d5',
  'native/win32-ia32/registry.node': '30e04d544498ab1fba51dda5bf1471e74ae96bb8b6af058f17bcdd6b2e8dfd80',
  'native/win32-x64/registry.node': 'c46fa65cb72a22c4ed846df91c4ca733c5ab7b6bfff711eb2510dba15b1e3033',
});

export const MCODE_TOOLS_ARTIFACT = Object.freeze({
  cacheFile: 'code-0.8.3.tgz',
  url: 'https://registry.npmjs.org/@minimax-ai/code/-/code-0.8.3.tgz',
  integrity: 'sGHnYDVUZSRCNsy7uSqiPlgYRunMD11AlS9XtwRkCQrYb2mbBSl7NpPbehevAMiIQkj6PeQYrv1/gpRyABe6pg==',
  version: '0.0.6',
  schemaVersion: 4,
  sha256: MCODE_TOOLS_RESOURCES['cli.mjs'],
  resources: MCODE_TOOLS_RESOURCES,
});

// Extract unchanged artifacts from the public release package without running package scripts or extracting other files to disk.
export async function extractMcodeToolsArtifact(bytes) {
  if (createHash('sha512').update(bytes).digest('base64') !== MCODE_TOOLS_ARTIFACT.integrity)
    throw new Error('Public MCode archive integrity mismatch.');
  const files = new Map();
  const prefix = 'package/embedded/mcode-tools/';
  const resourcePaths = Object.keys(MCODE_TOOLS_ARTIFACT.resources).sort();
  const wantedEntries = new Set([
    `${prefix}manifest.json`,
    'package/THIRD_PARTY_NOTICES.md',
    ...resourcePaths.map((relativePath) => `${prefix}${relativePath}`),
  ]);
  await new Promise((resolve, reject) => {
    const parser = new Parser({
      strict: true,
      onReadEntry(entry) {
        if (!wantedEntries.has(entry.path)) {
          entry.resume();
          return;
        }
        if (entry.type !== 'File' || files.has(entry.path)) {
          reject(new Error('Unexpected mcode-tools archive entry.'));
          entry.resume();
          return;
        }
        const chunks = [];
        entry.on('data', chunk => chunks.push(chunk));
        entry.on('end', () => files.set(entry.path, Buffer.concat(chunks)));
      },
    });
    parser.on('error', reject);
    parser.on('end', resolve);
    Readable.from([bytes]).pipe(parser);
  });
  const manifestBytes = files.get(`${prefix}manifest.json`);
  const notices = files.get('package/THIRD_PARTY_NOTICES.md');
  if (!manifestBytes || !notices) throw new Error('Public archive is missing mcode-tools or its notices.');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const declared = validateEmbeddedResourceManifest(manifest);
  if (
    manifest.schemaVersion !== MCODE_TOOLS_ARTIFACT.schemaVersion ||
    manifest.version !== MCODE_TOOLS_ARTIFACT.version ||
    manifest.buildEnv !== 'prod' ||
    manifest.entry !== 'cli.mjs' ||
    manifest.packageName !== '@minimax/mcode-tools' ||
    JSON.stringify(declared.map((item) => item.path).sort()) !== JSON.stringify(resourcePaths)
  ) {
    throw new Error('Embedded mcode-tools manifest or resource integrity mismatch.');
  }
  const resources = {};
  for (const item of declared) {
    const resourceBytes = files.get(`${prefix}${item.path}`);
    if (!resourceBytes) throw new Error(`Public archive is missing mcode-tools resource ${item.path}.`);
    const pinnedSha = MCODE_TOOLS_ARTIFACT.resources[item.path];
    if (
      item.sha256 !== pinnedSha ||
      createHash('sha256').update(resourceBytes).digest('hex') !== pinnedSha
    ) {
      throw new Error(`Embedded mcode-tools resource integrity mismatch for ${item.path}.`);
    }
    resources[item.path] = resourceBytes;
  }
  return { cli: resources['cli.mjs'], manifest: manifestBytes, notices, resources };
}

const transientNetworkCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);
const transientHttpStatuses = new Set([408, 429, 500, 502, 503, 504]);

export async function downloadMcodeToolsArtifact(fetchImpl = fetch, { wait = sleep, warn = console.warn } = {}) {
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let retryAfterMs = 0;
    try {
      // A new deadline covers both connection setup and the complete response body.
      const response = await fetchImpl(MCODE_TOOLS_ARTIFACT.url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) {
        const retryAfter = response.headers.get('retry-after');
        if (retryAfter !== null) {
          const milliseconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
          if (!Number.isNaN(milliseconds)) retryAfterMs = Math.min(30_000, Math.max(0, milliseconds));
        }
        await response.body?.cancel().catch(() => {});
        const error = new Error(`Cannot download public mcode-tools artifact: HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      const code = error.cause?.code ?? error.code;
      const retryable = transientHttpStatuses.has(error.status) ||
        transientNetworkCodes.has(code) || error.name === 'TimeoutError';
      if (!retryable) throw error;
      if (attempt === attempts)
        throw new Error(`Cannot download public mcode-tools artifact after ${attempts} attempts`, { cause: error });
      const delayMs = Math.max(1000 * 2 ** (attempt - 1), retryAfterMs);
      warn(`[mcode-tools] Download attempt ${attempt}/${attempts} failed (${code ?? error.message}); retrying in ${delayMs} ms.`);
      await wait(delayMs);
    }
  }
}

export async function copyMcodeToolsArtifact(root, outdir, fetchImpl = fetch) {
  const cache = path.join(root, '.cache', 'artifacts', MCODE_TOOLS_ARTIFACT.cacheFile);
  let bytes;
  let fromCache = true;
  try { bytes = await readFile(cache); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fromCache = false;
    bytes = await downloadMcodeToolsArtifact(fetchImpl);
  }
  const artifact = await extractMcodeToolsArtifact(bytes);
  if (!fromCache) {
    await mkdir(path.dirname(cache), { recursive: true });
    await writeFile(cache, bytes);
  }
  const destination = path.join(outdir, 'embedded', 'mcode-tools');
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  for (const [relativePath, resourceBytes] of Object.entries(artifact.resources)) {
    const targetPath = path.join(destination, ...relativePath.split('/'));
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, resourceBytes);
  }
  await writeFile(path.join(destination, 'manifest.json'), artifact.manifest);
  await writeFile(path.join(outdir, 'MCODE_TOOLS_NOTICES.md'), artifact.notices);
}
