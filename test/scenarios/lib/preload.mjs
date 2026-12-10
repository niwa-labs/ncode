// Preloaded via NODE_OPTIONS=--import in scenario test children.
// MUST silently no-op when MCODE_TEST_WORLD_CONFIG is unset because
// buildWindowToolEnvSnapshot strips MCODE_* from bash tool children while
// preserving NODE_OPTIONS.
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { Socket } from 'node:net';
import path from 'node:path';

const rawConfig = process.env.MCODE_TEST_WORLD_CONFIG?.trim();
if (rawConfig) {
  installPreload(rawConfig);
}

function installPreload(spec) {
  const config = JSON.parse(spec.startsWith('{') ? spec : readFileSync(spec, 'utf8'));
  const allowed = new URL(config.origin);
  const allowedPort = allowed.port || (allowed.protocol === 'https:' ? '443' : '80');
  const allowedLoopbackPorts = new Set([allowedPort]);
  const allowedOriginSet = new Set([allowed.origin]);
  if (Array.isArray(config.extraAllowedOrigins)) {
    for (const rawOrigin of config.extraAllowedOrigins) {
      try {
        const parsedOrigin = new URL(String(rawOrigin));
        if (
          parsedOrigin.hostname === '127.0.0.1' ||
          parsedOrigin.hostname === 'localhost' ||
          parsedOrigin.hostname === '[::1]'
        ) {
          const p = parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? '443' : '80');
          allowedLoopbackPorts.add(p);
          allowedOriginSet.add(parsedOrigin.origin);
        }
      } catch {
        // Ignore invalid origin entries.
      }
    }
  }
  const allowLocalhost = config.allowLocalhost !== false;
  const auditLog = config.auditLog;
  const routes = Array.isArray(config.routes) ? config.routes : [];
  const offline503Hosts = new Set(
    (Array.isArray(config.offline503Hosts) ? config.offline503Hosts : []).map((h) =>
      String(h).toLowerCase(),
    ),
  );
  const offline503Routes = Array.isArray(config.offline503Routes) ? config.offline503Routes : [];

  const sandboxRoots = buildCanonicalRoots(config.sandboxRoot);
  const socketPrefixes = buildSocketPrefixes(config.extraSocketPrefixes);
  let auditDirReady = false;

  function appendAudit(target) {
    if (!auditLog) return;
    try {
      if (!auditDirReady) {
        mkdirSync(path.dirname(auditLog), { recursive: true });
        auditDirReady = true;
      }
      const entry = {
        ts: new Date().toISOString(),
        pid: process.pid,
        target,
        stack: new Error(`blocked-egress:${target}`).stack,
      };
      appendFileSync(auditLog, `${JSON.stringify(entry)}\n`);
    } catch {
      // Ignore if sandbox was already removed during forced teardown.
    }
  }

  function deny(target, kind) {
    appendAudit(target);
    throw new Error(`Unexpected outbound ${kind} during scenario test: ${target}`);
  }

  function isAllowedLoopback(url) {
    if (allowedOriginSet.has(url.origin)) return true;
    if (!allowLocalhost || url.protocol !== allowed.protocol) return false;
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return (
      allowedLoopbackPorts.has(port) &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
    );
  }

  function isAllowedUnixPath(socketPath) {
    const resolved = path.resolve(socketPath);
    if (!matchesRootOrPrefix(resolved, sandboxRoots, socketPrefixes)) return false;
    try {
      const realParent = realpathSync(path.dirname(resolved));
      const realTarget = path.join(realParent, path.basename(resolved));
      return matchesRootOrPrefix(realTarget, sandboxRoots, socketPrefixes);
    } catch {
      return true;
    }
  }

  function wrapFetch(delegate) {
    return function scenarioFetch(input, init) {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input && typeof input === 'object' && typeof input.url === 'string'
              ? input.url
              : String(input);
      let url;
      try {
        url = new URL(rawUrl);
      } catch {
        return deny(rawUrl, 'fetch');
      }
      if (url.protocol === 'data:' || url.protocol === 'blob:') {
        return delegate(input, init);
      }
      if (isAllowedLoopback(url)) {
        return delegate(input, init);
      }
      if (
        url.protocol === 'https:' &&
        (offline503Hosts.has(url.hostname.toLowerCase()) || matchesRoute(url, offline503Routes))
      ) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'Offline scenario test fixture' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      if (url.protocol === 'https:' && matchesRoute(url, routes)) {
        const [rewrittenUrl, rewrittenInit] = rewriteFetchRequest(input, init, url, allowed.origin);
        return delegate(rewrittenUrl, rewrittenInit);
      }
      return deny(`fetch ${url.href}`, 'fetch');
    };
  }

  let installedFetch = wrapFetch(globalThis.fetch);
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    enumerable: true,
    get: () => installedFetch,
    set: (value) => {
      if (typeof value === 'function' && value !== installedFetch) {
        installedFetch = wrapFetch(value);
      }
    },
  });

  const originalConnect = Socket.prototype.connect;
  Socket.prototype.connect = function scenarioConnect(...args) {
    const target = parseConnectTarget(args);
    if (target.kind === 'unix') {
      if (isAllowedUnixPath(target.path)) {
        return Reflect.apply(originalConnect, this, args);
      }
      return deny(`unix ${target.path}`, 'socket');
    }
    if (target.kind === 'tcp') {
      const host = target.host;
      const port = String(target.port ?? '');
      const hostOk =
        host === allowed.hostname ||
        (allowLocalhost &&
          (host === undefined || host === '127.0.0.1' || host === 'localhost' || host === '::1'));
      if (hostOk && allowedLoopbackPorts.has(port)) {
        return Reflect.apply(originalConnect, this, args);
      }
      return deny(`tcp ${host ?? 'localhost'}:${port}`, 'socket');
    }
    return deny(`socket ${target.raw}`, 'socket');
  };
}

function matchesRoute(url, routeList) {
  const host = url.hostname.toLowerCase();
  return routeList.some(
    (route) =>
      route &&
      String(route.host).toLowerCase() === host &&
      url.pathname.startsWith(route.pathPrefix ?? '/'),
  );
}

function rewriteFetchRequest(input, init, url, targetOrigin) {
  const target = `${targetOrigin}${url.pathname}${url.search}`;
  if (typeof input === 'string' || input instanceof URL) {
    const headers = new Headers(init?.headers);
    headers.set('x-fake-origin', url.origin);
    const nextInit = { ...init, headers };
    if (isReadableStream(nextInit.body) && nextInit.duplex === undefined) {
      nextInit.duplex = 'half';
    }
    return [target, nextInit];
  }
  const headers = new Headers(input.headers);
  if (init?.headers) {
    for (const [key, value] of new Headers(init.headers)) {
      headers.set(key, value);
    }
  }
  headers.set('x-fake-origin', url.origin);
  const method = String(init?.method ?? input.method ?? 'GET').toUpperCase();
  const nextInit = { method, headers };
  for (const field of [
    'cache',
    'credentials',
    'integrity',
    'keepalive',
    'mode',
    'redirect',
    'referrer',
    'referrerPolicy',
    'duplex',
  ]) {
    if (init && field in init && init[field] !== undefined) {
      nextInit[field] = init[field];
    } else if (field in input && input[field] !== undefined) {
      nextInit[field] = input[field];
    }
  }
  const signal = init && 'signal' in init ? init.signal : input.signal;
  if (signal !== undefined && signal !== null) nextInit.signal = signal;
  if (init && 'body' in init) {
    nextInit.body = init.body;
  } else if (method !== 'GET' && method !== 'HEAD' && input.body !== null && input.body !== undefined) {
    nextInit.body = input.body;
  }
  if (isReadableStream(nextInit.body) && nextInit.duplex === undefined) {
    nextInit.duplex = 'half';
  }
  return [target, nextInit];
}

function isReadableStream(value) {
  return value !== null && typeof value === 'object' && typeof value.getReader === 'function';
}

function parseConnectTarget(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === 'object') {
    if (typeof first.path === 'string' && !first.host && first.port === undefined) {
      return { kind: 'unix', path: first.path };
    }
    return { kind: 'tcp', host: first.host, port: first.port };
  }
  if (typeof first === 'string') {
    const port = Number(first);
    if (Number.isInteger(port) && port >= 0 && !first.includes('/') && !first.includes('\\')) {
      return { kind: 'tcp', host: typeof args[1] === 'string' ? args[1] : undefined, port };
    }
    return { kind: 'unix', path: first };
  }
  if (typeof first === 'number') {
    return { kind: 'tcp', host: typeof args[1] === 'string' ? args[1] : undefined, port: first };
  }
  return { kind: 'unknown', raw: String(first) };
}

function buildCanonicalRoots(sandboxRoot) {
  if (!sandboxRoot) return [];
  const resolved = path.resolve(sandboxRoot);
  const roots = new Set([resolved]);
  try {
    roots.add(realpathSync(resolved));
  } catch {
    // Directory may not exist yet.
  }
  return [...roots];
}

function buildSocketPrefixes(rawPrefixes) {
  if (!Array.isArray(rawPrefixes)) return [];
  let tmpReal = '/tmp';
  try {
    tmpReal = realpathSync('/tmp');
  } catch {
    // Non-POSIX fallback.
  }
  const prefixes = new Set();
  for (const item of rawPrefixes) {
    if (typeof item !== 'string' || !item) continue;
    prefixes.add(item);
    if (tmpReal !== '/tmp') {
      if (item.startsWith('/tmp/')) prefixes.add(`${tmpReal}${item.slice(4)}`);
      else if (item.startsWith(`${tmpReal}/`)) prefixes.add(`/tmp${item.slice(tmpReal.length)}`);
    }
  }
  return [...prefixes];
}

function matchesRootOrPrefix(target, roots, prefixes) {
  for (const root of roots) {
    if (target === root || target.startsWith(`${root}${path.sep}`)) return true;
  }
  for (const prefix of prefixes) {
    if (target.startsWith(prefix)) return true;
  }
  return false;
}
