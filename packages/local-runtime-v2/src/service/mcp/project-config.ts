import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { stripRuntimeBoundaryKeysFrom } from '@mavis/shared/runtime-boundary-env';
import type { LocalMcpOAuthConfig, LocalMcpServerConfig } from './contracts.js';
import { normalizeServerName, readRecord } from './runtime/config.js';
import { assertOAuthHeaderExclusive, parseMcpOAuthConfig } from './auth/oauth-config.js';

export type ProjectMcpTransportType = 'stdio' | 'http' | 'streamable-http' | 'sse';

interface ProjectMcpCommonTemplate {
  enabled: boolean;
  timeout?: number;
  defer?: boolean;
  disclosure?: 'inline' | 'deferred';
}

export type ProjectMcpServerTemplate = ProjectMcpCommonTemplate &
  (
    | {
        type: 'stdio';
        command: string;
        args: string[];
        env: Record<string, string>;
      }
    | {
        type: 'http' | 'streamable-http' | 'sse';
        url: string;
        headers: Record<string, string>;
        oauth?: LocalMcpOAuthConfig;
      }
  );

export interface ProjectMcpEntry {
  name: string;
  transport: ProjectMcpTransportType | 'none';
  target: string;
  referencedEnvVars: string[];
  /** SHA-256 hex digest of the canonical pre-expansion template (excludes `enabled` & `timeout`). */
  entryDigest?: string;
  template?: ProjectMcpServerTemplate;
  error?: string;
}

export interface ProjectMcpDocument {
  root: string;
  path: string;
  digest: string;
  entries: ProjectMcpEntry[];
  error?: string;
}

const MAX_PROJECT_MCP_BYTES = 1024 * 1024;
const BLOCKED_INTERNAL_PREFIX_RE =
  /^(__MAVIS_|__MINIMAX_|__MCODE_|__NCODE_|MAVIS_|NCODE_|AGENTARCHON_|AGENT_ARCHON_|MINIMAX_CODE_)/i;
const BLOCKED_CODE_ENV_RE =
  /^(MCODE|NCODE)_(.*(TOKEN|SECRET|KEY|AUTH|PASSWORD|COOKIE|SESSION)|TUI_RESULT_PATH|DATA_DIR)/i;

export function projectMcpDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function isBlockedProjectEnvVar(name: string): boolean {
  if (name.toUpperCase() === 'E2E_AUTH_TOKEN') return true;
  if (BLOCKED_INTERNAL_PREFIX_RE.test(name)) return true;
  if (BLOCKED_CODE_ENV_RE.test(name)) return true;
  return stripRuntimeBoundaryKeysFrom({ [name]: '1' }, 'agent-runtime').length > 0;
}

/** Read-only: validates pre-expansion templates and computes entry digests without reading `process.env`. */
export async function readProjectMcpConfig(workspaceRoot: string): Promise<ProjectMcpDocument> {
  let root = resolve(workspaceRoot);
  let path = resolve(root, '.mcp.json');
  try {
    root = await realpath(root);
    path = resolve(root, '.mcp.json');
    const target = await realpath(path);
    const child = relative(root, target);
    if (isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) {
      throw new Error('Project MCP configuration must remain inside the workspace.');
    }
    const openFlags =
      constants.O_RDONLY |
      constants.O_NONBLOCK |
      (process.platform !== 'win32' && typeof constants.O_NOFOLLOW === 'number'
        ? constants.O_NOFOLLOW
        : 0);
    const file = await open(target, openFlags);
    let text: string;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_PROJECT_MCP_BYTES) {
        throw new Error('Invalid MCP file.');
      }
      const buffer = Buffer.alloc(MAX_PROJECT_MCP_BYTES + 1);
      let totalRead = 0;
      while (totalRead < buffer.length) {
        const { bytesRead } = await file.read(
          buffer,
          totalRead,
          buffer.length - totalRead,
          totalRead,
        );
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
      if (totalRead > MAX_PROJECT_MCP_BYTES) throw new Error('MCP file is too large.');
      text = buffer.subarray(0, totalRead).toString('utf8');
    } finally {
      await file.close();
    }
    return parseProjectMcpConfig(root, path, text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { root, path, digest: 'missing', entries: [] };
    }
    return {
      root,
      path,
      digest: 'unreadable',
      entries: [],
      error:
        'Cannot read .mcp.json safely. Check JSON syntax, file size and workspace-local path.',
    };
  }
}

export function parseProjectMcpConfig(root: string, path: string, text: string): ProjectMcpDocument {
  const document = readRecord(JSON.parse(text));
  const servers = readRecord(document?.['mcpServers']);
  if (!document || !servers) throw new Error('mcpServers must be an object.');
  const names = new Set<string>();
  const entries = Object.entries(servers).map(([rawName, value]): ProjectMcpEntry => {
    const name = normalizeServerName(rawName);
    if (names.has(name)) throw new Error('MCP names collide after normalization.');
    names.add(name);
    try {
      if (isReservedProjectMcpName(name)) {
        throw new Error('This MCP server name is reserved.');
      }
      return parseEntryTemplate(name, value);
    } catch (error) {
      return {
        name,
        transport: 'none',
        target: '',
        referencedEnvVars: [],
        error: error instanceof Error ? error.message : 'Invalid MCP server.',
      };
    }
  });
  return { root, path, entries, digest: projectMcpDigest(JSON.stringify([text, entries])) };
}

/**
 * Expands a validated, ALREADY-APPROVED project MCP template against `env`.
 * Never called before the user approves the exact `entryDigest`.
 */
export function expandProjectMcpEntry(
  template: ProjectMcpServerTemplate,
  env: NodeJS.ProcessEnv = process.env,
): LocalMcpServerConfig {
  const common: LocalMcpServerConfig = {
    type: template.type,
    enabled: template.enabled,
    configured: true,
    builtin: false,
    ...(template.timeout === undefined ? {} : { timeout: template.timeout }),
    ...(template.defer === undefined ? {} : { defer: template.defer }),
    ...(template.disclosure === undefined ? {} : { disclosure: template.disclosure }),
  };
  if (template.type === 'stdio') {
    return {
      ...common,
      command: template.command,
      args: template.args.map((arg) => expandTemplate(arg, env)),
      env: expandTemplateRecord(template.env, env),
    };
  }
  const url = validateRemoteUrl(expandTemplate(template.url, env));
  const headers = expandTemplateRecord(template.headers, env);
  assertOAuthHeaderExclusive(template.oauth, headers);
  return {
    ...common,
    url,
    headers,
    ...(template.oauth ? { oauth: { ...template.oauth } } : {}),
  };
}

export function computeProjectMcpEntryDigest(template: ProjectMcpServerTemplate): string {
  const disclosure = {
    ...(template.defer !== undefined ? { defer: template.defer } : {}),
    ...(template.disclosure !== undefined ? { disclosure: template.disclosure } : {}),
  };
  if (template.type === 'stdio') {
    return projectMcpDigest(
      JSON.stringify({
        type: 'stdio',
        command: template.command,
        args: template.args,
        env: sortedEntries(template.env),
        ...disclosure,
      }),
    );
  }
  return projectMcpDigest(
    JSON.stringify({
      type: template.type,
      url: template.url,
      headers: sortedEntries(template.headers),
      oauth: template.oauth
        ? {
            ...(template.oauth.callbackPort !== undefined
              ? { callbackPort: template.oauth.callbackPort }
              : {}),
          }
        : null,
      ...disclosure,
    }),
  );
}

function sortedEntries(record: Readonly<Record<string, string>>): Array<[string, string]> {
  return Object.entries(record).sort((a, b) => a[0].localeCompare(b[0], 'en-US'));
}

function parseEntryTemplate(name: string, value: unknown): ProjectMcpEntry {
  const raw = readRecord(value);
  if (!raw) throw new Error('MCP server must be an object.');
  const rawType = raw['type'] ?? (raw['command'] !== undefined ? 'stdio' : 'http');
  if (!['stdio', 'http', 'streamable-http', 'sse'].includes(String(rawType))) {
    throw new Error('Unsupported MCP transport.');
  }
  const type = rawType as ProjectMcpTransportType;
  const common: ProjectMcpCommonTemplate = {
    enabled: raw['enabled'] !== false,
    ...(raw['timeout'] === undefined ? {} : { timeout: positiveTimeout(raw['timeout']) }),
    ...(raw['defer'] === undefined ? {} : { defer: parseDeferFlag(raw['defer']) }),
    ...(raw['disclosure'] === undefined
      ? {}
      : { disclosure: parseDisclosureMode(raw['disclosure']) }),
  };

  const envVars = new Set<string>();
  if (type === 'stdio') {
    if (raw['oauth'] !== undefined) {
      throw new Error('Only remote HTTP and SSE servers support OAuth.');
    }
    const command = readTemplateString(raw['command']);
    if (!command.trim()) throw new Error('MCP command must not be empty.');
    if (command.includes('${')) {
      throw new Error('MCP command must not use environment variable interpolation.');
    }
    const rawArgs = raw['args'] ?? [];
    if (!Array.isArray(rawArgs)) throw new Error('MCP args must be a string array.');
    const args = rawArgs.map((arg) => {
      const text = readTemplateString(arg);
      collectEnvVars(text, envVars);
      return text;
    });
    const env = readTemplateRecord(raw['env'], envVars);
    const template: ProjectMcpServerTemplate = { ...common, type: 'stdio', command, args, env };
    return {
      name,
      transport: 'stdio',
      target: command,
      referencedEnvVars: [...envVars].sort((a, b) => a.localeCompare(b, 'en-US')),
      entryDigest: computeProjectMcpEntryDigest(template),
      template,
    };
  }

  const url = readTemplateString(raw['url']);
  if (!url.trim()) throw new Error('MCP URL must be HTTP or HTTPS.');
  collectEnvVars(url, envVars);
  if (!url.includes('${')) validateRemoteUrl(url);
  const headers = readTemplateRecord(raw['headers'], envVars);
  const oauth =
    raw['oauth'] === undefined ? undefined : parseMcpOAuthConfig(raw['oauth'], 'project');
  assertOAuthHeaderExclusive(oauth, headers);
  const template: ProjectMcpServerTemplate = {
    ...common,
    type,
    url,
    headers,
    ...(oauth ? { oauth: { ...oauth } } : {}),
  };
  return {
    name,
    transport: type,
    target: remotePreviewTarget(url),
    referencedEnvVars: [...envVars].sort((a, b) => a.localeCompare(b, 'en-US')),
    entryDigest: computeProjectMcpEntryDigest(template),
    template,
  };
}

function readTemplateString(value: unknown): string {
  if (typeof value !== 'string') throw new Error('MCP configuration values must be strings.');
  return value;
}

function readTemplateRecord(value: unknown, envVars: Set<string>): Record<string, string> {
  if (value === undefined) return Object.create(null);
  const record = readRecord(value);
  if (!record) throw new Error('MCP env and headers must be string maps.');
  const out: Record<string, string> = Object.create(null);
  for (const [key, item] of Object.entries(record)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`Reserved key "${key}" is not allowed in MCP env or headers.`);
    }
    const text = readTemplateString(item);
    collectEnvVars(text, envVars);
    out[key] = text;
  }
  return out;
}

/**
 * Validates `${VAR}` / `${VAR:-default}` syntax, blocks nested/malformed `${` and
 * internal runtime env vars, and records referenced variable names.
 */
function collectEnvVars(value: string, envVars: Set<string>): void {
  let index = 0;
  while (index < value.length) {
    const start = value.indexOf('${', index);
    if (start === -1) break;
    const end = value.indexOf('}', start + 2);
    if (end === -1) {
      throw new Error('Malformed environment variable interpolation in MCP configuration.');
    }
    const inner = value.slice(start + 2, end);
    if (inner.includes('${')) {
      throw new Error('Nested environment variable interpolation is not supported.');
    }
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(?::-([\s\S]*))?$/u.exec(inner);
    if (!match) {
      throw new Error('Malformed environment variable interpolation in MCP configuration.');
    }
    const name = match[1]!;
    if (isBlockedProjectEnvVar(name)) {
      throw new Error(`Environment variable "${name}" is blocked for project MCP configuration.`);
    }
    envVars.add(name);
    index = end + 1;
  }
}

function expandTemplate(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/gu,
    (_match, name: string, fallback?: string) => {
      if (isBlockedProjectEnvVar(name)) {
        throw new Error(`Environment variable "${name}" is blocked for project MCP configuration.`);
      }
      const resolved = env[name] ?? fallback;
      if (resolved === undefined) throw new Error(`Missing environment variable: ${name}.`);
      return resolved;
    },
  );
}

function expandTemplateRecord(
  record: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [key, expandTemplate(item, env)]),
  );
}

function validateRemoteUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('MCP URL must be HTTP or HTTPS.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('MCP URL must be HTTP or HTTPS without embedded credentials.');
  }
  return url;
}

function remotePreviewTarget(url: string): string {
  if (!url) return '';
  if (!url.includes('${')) {
    try {
      return new URL(url).origin;
    } catch {
      return '';
    }
  }
  // Never expose query strings or credentials in pre-expansion templates.
  const withoutQuery = url.split('?')[0]?.split('#')[0] ?? '';
  return withoutQuery.replace(/\/\/[^/@]+@/u, '//');
}

function positiveTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error('MCP timeout must be a positive integer.');
  }
  return value;
}

function parseDeferFlag(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new Error('MCP defer must be a boolean.');
  }
  return value;
}

function parseDisclosureMode(value: unknown): 'inline' | 'deferred' {
  if (value !== 'inline' && value !== 'deferred') {
    throw new Error('MCP disclosure must be "inline" or "deferred".');
  }
  return value;
}

export function isReservedProjectMcpName(name: string): boolean {
  return ['matrix', 'nd', 'cu', '__proto__', 'constructor', 'prototype'].includes(name);
}
