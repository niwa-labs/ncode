// Differential route runner, stale-checked divergence registry, monotonic ID
// normalizer, and reusable black-box world invariants.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { createWorld } from './world.mjs';

const ORACLE_ONLY_KEYS = new Set([
  'worldOpts',
  'daemonOpts',
  'noDaemonOpts',
  'normalize',
  'compare',
  'knownDivergence',
]);

/**
 * Registry of explicitly tracked daemon-vs-embedded divergences.
 * Each entry: `{ id, scenario, reason, match?(daemonObs, noDaemonObs) }`.
 * Entries with 0 hits fail `assertNoStaleDivergences()` so exceptions never rot.
 */
export const KNOWN_DIVERGENCES = [];
const divergenceHits = new Map();

export function registerKnownDivergence(entry) {
  if (!entry || typeof entry.id !== 'string' || !entry.id) {
    throw new TypeError('Known divergence entry requires a non-empty string id');
  }
  const existing = KNOWN_DIVERGENCES.findIndex((item) => item.id === entry.id);
  if (existing >= 0) KNOWN_DIVERGENCES[existing] = entry;
  else KNOWN_DIVERGENCES.push(entry);
  if (!divergenceHits.has(entry.id)) divergenceHits.set(entry.id, 0);
  return entry;
}

export function resetDivergenceHits() {
  divergenceHits.clear();
  for (const entry of KNOWN_DIVERGENCES) divergenceHits.set(entry.id, 0);
}

export function getDivergenceHits(id) {
  return divergenceHits.get(id) ?? 0;
}

export function assertNoStaleDivergences(ids) {
  const filter = ids ? new Set(ids) : null;
  const stale = KNOWN_DIVERGENCES.filter(
    (entry) => (!filter || filter.has(entry.id)) && (divergenceHits.get(entry.id) ?? 0) === 0,
  );
  assert.equal(
    stale.length,
    0,
    `Stale KNOWN_DIVERGENCES (0 hits — remove fixed exceptions): ${stale.map((s) => `${s.id} (${s.scenario})`).join(', ')}`,
  );
}

export async function runInBothRoutes(t, name, optsOrFn, maybeFn) {
  const opts = typeof optsOrFn === 'function' ? {} : (optsOrFn ?? {});
  const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
  const shouldNormalize = opts.normalize !== false;
  const shouldCompare = opts.compare !== false;

  const baseWorldOpts = { ...(opts.worldOpts ?? {}) };
  for (const [key, value] of Object.entries(opts)) {
    if (!ORACLE_ONLY_KEYS.has(key)) baseWorldOpts[key] = value;
  }

  const results = {};
  const sandboxes = {};
  for (const route of ['daemon', 'no-daemon']) {
    const routeExtra = route === 'daemon' ? opts.daemonOpts : opts.noDaemonOpts;
    const serverMode = route === 'daemon' ? (routeExtra?.serverMode ?? 'auto') : 'off';
    const world = await createWorld(t, { ...baseWorldOpts, ...routeExtra, serverMode });
    sandboxes[route] = world.root;
    try {
      results[route] = await fn(route, world);
    } catch (error) {
      world.markFailed();
      if (error instanceof Error && !error.message.includes(`[route=${route}]`)) {
        error.message = `[route=${route}] ${name}: ${error.message}`;
      }
      throw error;
    } finally {
      await world.dispose();
    }
  }

  const daemon = results.daemon;
  const noDaemon = results['no-daemon'];
  const normalizedDaemon = shouldNormalize
    ? normalizeIds(daemon, { sandboxRoots: [sandboxes.daemon] })
    : daemon;
  const normalizedNoDaemon = shouldNormalize
    ? normalizeIds(noDaemon, { sandboxRoots: [sandboxes['no-daemon']] })
    : noDaemon;

  const equal = isDeepStrictEqual(normalizedDaemon, normalizedNoDaemon);
  const inlineDiv =
    typeof opts.knownDivergence === 'string'
      ? KNOWN_DIVERGENCES.find((entry) => entry.id === opts.knownDivergence)
      : opts.knownDivergence;

  if (shouldCompare && !equal) {
    const matched =
      (inlineDiv && (!inlineDiv.match || inlineDiv.match(normalizedDaemon, normalizedNoDaemon))
        ? inlineDiv
        : undefined) ??
      KNOWN_DIVERGENCES.find(
        (entry) =>
          matchesScenarioName(entry.scenario, name) &&
          (!entry.match || entry.match(normalizedDaemon, normalizedNoDaemon)),
      );
    if (matched) {
      divergenceHits.set(matched.id, (divergenceHits.get(matched.id) ?? 0) + 1);
      t?.diagnostic?.(
        `[known-divergence:${matched.id}] ${name}: ${matched.reason ?? 'tracked parity gap'}`,
      );
      return {
        daemon,
        noDaemon,
        normalizedDaemon,
        normalizedNoDaemon,
        diverged: true,
        divergenceId: matched.id,
      };
    }
    assert.deepEqual(
      normalizedDaemon,
      normalizedNoDaemon,
      `Daemon vs no-daemon parity divergence in "${name}" (left=daemon, right=no-daemon)`,
    );
  }

  if (shouldCompare && equal && inlineDiv) {
    assert.fail(
      `Known divergence "${inlineDiv.id}" in "${name}" no longer reproduces — remove it`,
    );
  }

  return {
    daemon,
    noDaemon,
    normalizedDaemon,
    normalizedNoDaemon,
    diverged: !equal,
    divergenceId: null,
  };
}

export function assertNoCanaryLeak(server, output, canary) {
  assert.ok(
    typeof canary === 'string' && canary.length > 0,
    'assertNoCanaryLeak requires a non-empty canary string',
  );
  const texts = extractTexts(output);
  for (const [label, text] of texts) {
    assert.equal(
      text.includes(canary),
      false,
      `Canary "${canary}" leaked into ${label}`,
    );
  }
  if (server?.requests) {
    for (const req of server.requests) {
      assert.equal(
        String(req.url ?? '').includes(canary),
        false,
        `Canary "${canary}" leaked into HTTP URL #${req.index} (${req.method} ${req.pathname})`,
      );
      assert.equal(
        String(req.rawBody ?? '').includes(canary),
        false,
        `Canary "${canary}" leaked into HTTP body #${req.index} (${req.method} ${req.pathname})`,
      );
      assert.equal(
        JSON.stringify(req.headers ?? {}).includes(canary),
        false,
        `Canary "${canary}" leaked into HTTP headers #${req.index} (${req.method} ${req.pathname})`,
      );
    }
  }
}

export function assertFilesUnchanged(world, hashes) {
  for (const [relPath, expectedHash] of Object.entries(hashes)) {
    const actualHash = world.hashData(relPath);
    assert.equal(
      actualHash,
      expectedHash,
      `Expected file "${relPath}" to remain byte-identical (before=${expectedHash}, after=${actualHash})`,
    );
  }
}

export function assertToolPresence(reqOrTools, { include = [], exclude = [] } = {}) {
  const rawTools = Array.isArray(reqOrTools)
    ? reqOrTools
    : Array.isArray(reqOrTools?.tools)
      ? reqOrTools.tools
      : Array.isArray(reqOrTools?.body?.tools)
        ? reqOrTools.body.tools
        : [];
  const names = new Set(
    rawTools
      .map((tool) => (typeof tool === 'string' ? tool : (tool?.function?.name ?? tool?.name)))
      .filter((name) => typeof name === 'string' && name.length > 0),
  );
  const sorted = [...names].sort().join(', ') || '(none)';
  for (const expected of include) {
    assert.ok(names.has(expected), `Expected tool "${expected}" to be present; got: ${sorted}`);
  }
  for (const forbidden of exclude) {
    assert.ok(!names.has(forbidden), `Expected tool "${forbidden}" to be absent; got: ${sorted}`);
  }
  return names;
}

export function assertCloudHeaders(req, opts = {}) {
  const { desktopVersion, userId, bearer, signed = true } = opts;
  assert.ok(req && typeof req === 'object', 'assertCloudHeaders requires a recorded request');
  const headers = req.headers ?? {};
  const params = req.searchParams ?? new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;

  if (desktopVersion !== undefined) {
    const actual = params.get('desktop_version');
    if (desktopVersion instanceof RegExp) {
      assert.match(actual ?? '', desktopVersion, `desktop_version mismatch on ${req.url}`);
    } else {
      assert.equal(actual, String(desktopVersion), `desktop_version mismatch on ${req.url}`);
    }
  }
  if (userId !== undefined) {
    const actual = params.get('user_id');
    assert.equal(actual, String(userId), `query user_id mismatch on ${req.url}`);
    if (req.method === 'POST' && req.body?.common_param?.user_id !== undefined) {
      assert.equal(
        String(req.body.common_param.user_id),
        String(userId),
        `body common_param.user_id mismatch on ${req.url}`,
      );
    }
  }
  if (bearer !== undefined) {
    const auth = headers.authorization;
    if (bearer === true) {
      assert.match(String(auth ?? ''), /^Bearer\s+\S+$/u, `Missing Bearer header on ${req.url}`);
    } else {
      assert.equal(auth, `Bearer ${bearer}`, `Authorization header mismatch on ${req.url}`);
    }
  }
  if (signed) {
    assert.match(String(headers.yy ?? ''), /^[0-9a-f]{32}$/u, `Missing/invalid yy header on ${req.url}`);
    assert.match(
      String(headers['x-timestamp'] ?? ''),
      /^\d+$/u,
      `Missing/invalid x-timestamp header on ${req.url}`,
    );
    assert.match(
      String(headers['x-signature'] ?? ''),
      /^[0-9a-f]{32}$/u,
      `Missing/invalid x-signature header on ${req.url}`,
    );
  }
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const SESS_ID_RE = /\b(?:acp[-_])?sess[-_][A-Za-z0-9]{8,}\b/gu;
const SANDBOX_RE = /(?:\/private)?\/tmp\/nc-\d+-\d+/gu;
const LOOPBACK_PORT_RE = /\b(127\.0\.0\.1|localhost):\d+\b/gu;

export function normalizeIds(value, opts = {}) {
  const sessionMap = new Map();
  let sessionSeq = 0;
  const explicitRoots = (opts.sandboxRoots ?? []).filter(Boolean).sort((a, b) => b.length - a.length);
  const extraPatterns = Array.isArray(opts.extraPatterns) ? opts.extraPatterns : [];

  const mapSessionId = (raw) => {
    const key = raw.toLowerCase();
    let token = sessionMap.get(key);
    if (!token) {
      token = `<SESSION_ID_${++sessionSeq}>`;
      sessionMap.set(key, token);
    }
    return token;
  };

  function normalizeString(input) {
    let text = input;
    for (const root of explicitRoots) {
      text = text.split(root).join('<SANDBOX>');
      if (root.startsWith('/private/tmp/')) {
        text = text.split(root.slice('/private'.length)).join('<SANDBOX>');
      }
    }
    text = text.replace(SANDBOX_RE, '<SANDBOX>');
    text = text.replace(LOOPBACK_PORT_RE, '$1:<PORT>');
    text = text.replace(UUID_RE, mapSessionId);
    text = text.replace(SESS_ID_RE, mapSessionId);
    for (const [pattern, replacement] of extraPatterns) {
      text = text.replace(pattern, replacement);
    }
    return text;
  }

  function walk(node) {
    if (typeof node === 'string') return normalizeString(node);
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(walk);
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[normalizeString(k)] = walk(v);
    }
    return out;
  }

  return walk(value);
}

function matchesScenarioName(pattern, name) {
  if (pattern instanceof RegExp) return pattern.test(name);
  return pattern === name;
}

function extractTexts(output) {
  if (output === null || output === undefined) return [];
  if (typeof output === 'string') return [['stdout', output]];
  if (Array.isArray(output)) return output.map((item, idx) => [`output[${idx}]`, String(item ?? '')]);
  if (typeof output === 'object') {
    const pairs = [];
    if (output.stdout !== undefined) pairs.push(['stdout', String(output.stdout)]);
    if (output.stderr !== undefined) pairs.push(['stderr', String(output.stderr)]);
    return pairs;
  }
  return [['output', String(output)]];
}

/** Whether a chat-completion system prompt belongs to background session-title generation or review. */
export function isBackgroundTitlePrompt(systemPrompt) {
  const text = String(systemPrompt ?? '').trim();
  return (
    /conversation title generator/i.test(text) ||
    /^Review the conversation title\b/i.test(text)
  );
}

function extractSystemPromptText(req) {
  if (typeof req.body?.system === 'string') return req.body.system;
  if (Array.isArray(req.body?.system)) {
    return req.body.system.map((c) => c?.text ?? '').join('\n');
  }
  const sys = Array.isArray(req.body?.messages)
    ? req.body.messages.find((m) => m.role === 'system')
    : undefined;
  return typeof sys?.content === 'string'
    ? sys.content
    : Array.isArray(sys?.content)
      ? sys.content.map((c) => c?.text ?? '').join('\n')
      : '';
}

/** Main-turn `/chat/completions` requests recorded by FakeWorldServer, excluding async background title helpers. */
export function chatRequests(server) {
  return server.requests.filter((r) => {
    if (!r.pathname.endsWith('/chat/completions') || !Array.isArray(r.body?.messages)) return false;
    return !isBackgroundTitlePrompt(extractSystemPromptText(r));
  });
}

/** Main-turn `/messages` (Anthropic) requests recorded by FakeWorldServer, excluding async background title helpers. */
export function anthropicRequests(server) {
  return server.requests.filter((r) => {
    if (!r.pathname.endsWith('/messages') || !Array.isArray(r.body?.messages)) return false;
    return !isBackgroundTitlePrompt(extractSystemPromptText(r));
  });
}

/** All main-turn LLM requests (`/chat/completions` or `/messages`), excluding async background title helpers. */
export function llmRequests(server) {
  return server.requests.filter((r) => {
    const isLlm = r.pathname.endsWith('/chat/completions') || r.pathname.endsWith('/messages');
    if (!isLlm || !Array.isArray(r.body?.messages)) return false;
    return !isBackgroundTitlePrompt(extractSystemPromptText(r));
  });
}
