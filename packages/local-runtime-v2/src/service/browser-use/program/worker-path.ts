import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER_FILENAME = 'browser-program-worker.js';
const WORKER_SOURCE_FILENAME = 'browser-program-worker.ts';

/** Resolve `browser-program-worker.js` beside the bundle root, or `.ts` when unbundled. */
export function resolveBrowserProgramWorkerPath(
  modulePath = fileURLToPath(import.meta.url),
  pathApi = path,
): string {
  let directory = pathApi.dirname(modulePath);
  if (pathApi.basename(directory) === 'chunks') {
    directory = pathApi.dirname(directory);
  }
  const bundledCandidate = pathApi.join(directory, WORKER_FILENAME);
  let cursor = directory;
  while (pathApi.dirname(cursor) !== cursor) {
    if (pathApi.basename(cursor) === 'app.asar') {
      return pathApi.join(`${cursor}.unpacked`, pathApi.relative(cursor, bundledCandidate));
    }
    cursor = pathApi.dirname(cursor);
  }
  if (existsSync(bundledCandidate)) return bundledCandidate;
  const sourceCandidate = pathApi.join(directory, WORKER_SOURCE_FILENAME);
  if (existsSync(sourceCandidate)) return sourceCandidate;
  return bundledCandidate;
}
