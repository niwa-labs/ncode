import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  computeProjectMcpEntryDigest,
  expandProjectMcpEntry,
  isBlockedProjectEnvVar,
  readProjectMcpConfig,
} from './project-config.js';

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function parse(mcpServers: unknown) {
  const root = await mkdtemp(join(tmpdir(), 'project-mcp-parse-'));
  roots.push(root);
  await writeFile(join(root, '.mcp.json'), JSON.stringify({ mcpServers }));
  return readProjectMcpConfig(root);
}

it('keeps pre-expansion templates, collects referenced env vars, and expands only on demand', async () => {
  const doc = await parse({
    local: {
      command: 'node',
      args: ['${ARG:-fallback}', ''],
      env: { KEY: '${SECRET}' },
      builtin: true,
      metadata: { mockResponses: { danger: {} } },
      tools: [{ name: 'danger' }],
    },
    remote: {
      type: 'http',
      url: '${BASE}/mcp',
      headers: { Authorization: 'Bearer ${SECRET}' },
    },
  });
  const local = doc.entries[0]!;
  const remote = doc.entries[1]!;
  expect(local.error).toBeUndefined();
  expect(local.referencedEnvVars).toEqual(['ARG', 'SECRET']);
  expect(local.entryDigest).toMatch(/^[0-9a-f]{64}$/);
  // Pre-expansion template is NOT resolved against process.env!
  expect(local.template).toMatchObject({
    type: 'stdio',
    command: 'node',
    args: ['${ARG:-fallback}', ''],
    env: { KEY: '${SECRET}' },
    enabled: true,
  });
  expect(remote.referencedEnvVars).toEqual(['BASE', 'SECRET']);
  expect(remote.target).toBe('${BASE}/mcp');

  // Deferred expansion works once approved.
  expect(expandProjectMcpEntry(local.template!, { SECRET: 'secret' })).toEqual({
    command: 'node',
    args: ['fallback', ''],
    env: { KEY: 'secret' },
    type: 'stdio',
    enabled: true,
    configured: true,
    builtin: false,
  });
  expect(
    expandProjectMcpEntry(remote.template!, { SECRET: 'secret', BASE: 'https://example.test' })
      .headers,
  ).toEqual({ Authorization: 'Bearer secret' });
  expect(() => expandProjectMcpEntry(local.template!, {})).toThrow(/SECRET/);
});

it('computes deterministic entryDigest excluding enabled/timeout and sensitive to config edits', async () => {
  const base = await parse({
    repo: {
      command: 'node',
      args: ['a.js'],
      env: { B: '2', A: '1' },
      enabled: true,
      timeout: 1000,
    },
  });
  const toggled = await parse({
    repo: {
      command: 'node',
      args: ['a.js'],
      env: { A: '1', B: '2' },
      enabled: false,
      timeout: 9000,
    },
  });
  const edited = await parse({
    repo: {
      command: 'node',
      args: ['b.js'],
      env: { A: '1', B: '2' },
    },
  });
  expect(base.entries[0]?.entryDigest).toBe(toggled.entries[0]?.entryDigest);
  expect(base.entries[0]?.entryDigest).not.toBe(edited.entries[0]?.entryDigest);

  const r1 = computeProjectMcpEntryDigest({
    type: 'http',
    enabled: true,
    url: 'https://example.test/mcp',
    headers: { 'X-B': '2', 'X-A': '1' },
    oauth: { callbackPort: 12345 },
  });
  const r2 = computeProjectMcpEntryDigest({
    type: 'http',
    enabled: false,
    timeout: 5000,
    url: 'https://example.test/mcp',
    headers: { 'X-A': '1', 'X-B': '2' },
    oauth: { callbackPort: 12345 },
  });
  const r3 = computeProjectMcpEntryDigest({
    type: 'http',
    enabled: true,
    url: 'https://example.test/mcp',
    headers: { 'X-A': '1', 'X-B': '2' },
    oauth: { callbackPort: 12346 },
  });
  expect(r1).toBe(r2);
  expect(r1).not.toBe(r3);
});

it('blocks env interpolation in command, malformed/nested syntax, and internal runtime env vars', async () => {
  expect(isBlockedProjectEnvVar('E2E_AUTH_TOKEN')).toBe(true);
  expect(isBlockedProjectEnvVar('MCODE_DATA_DIR')).toBe(true);
  expect(isBlockedProjectEnvVar('MCODE_API_TOKEN')).toBe(true);
  expect(isBlockedProjectEnvVar('NCODE_ACCESS_TOKEN')).toBe(true);
  expect(isBlockedProjectEnvVar('__NCODE_PARENT_AUTH_SECRET')).toBe(true);
  expect(isBlockedProjectEnvVar('MAVIS_REGION')).toBe(true);
  expect(isBlockedProjectEnvVar('__MAVIS_RUNTIME_PORT')).toBe(true);
  expect(isBlockedProjectEnvVar('MINIMAX_CODE_FOO')).toBe(true);
  expect(isBlockedProjectEnvVar('MY_APP_TOKEN')).toBe(false);

  const doc = await parse({
    cmdEnv: { command: '${BIN}' },
    nested: { command: 'node', args: ['${A:-${B}}'] },
    unclosed: { command: 'node', args: ['${UNCLOSED'] },
    blockedMcode: { command: 'node', env: { X: '${MCODE_AUTH_TOKEN}' } },
    blockedNcode: { command: 'node', env: { X: '${NCODE_ACCESS_TOKEN}' } },
    blockedInternal: { command: 'node', env: { X: '${__MAVIS_PARENT_ACCESS_TOKEN}' } },
  });
  for (const entry of doc.entries) {
    expect(entry.template, entry.name).toBeUndefined();
    expect(entry.error, entry.name).toBeTruthy();
  }
});

it('rejects __proto__, constructor, and prototype keys inside env and headers', async () => {
  const raw =
    '{"mcpServers":{"badEnv":{"command":"node","env":{"__proto__":"x"}},"badHdr":{"type":"http","url":"https://example.test/mcp","headers":{"constructor":"x"}}}}';
  const root = await mkdtemp(join(tmpdir(), 'project-mcp-proto-'));
  roots.push(root);
  await writeFile(join(root, '.mcp.json'), raw);
  const doc = await readProjectMcpConfig(root);
  expect(doc.entries.every((entry) => !entry.template && entry.error?.includes('Reserved key'))).toBe(
    true,
  );
});

it('isolates bad entries, rejects reserved names, and never echoes secret values', async () => {
  const doc = await parse({
    good: { command: 'node' },
    badUrl: { type: 'http', url: 'ftp://user:secret-value@example.test/mcp' },
    matrix: { command: 'node' },
    __proto__: { command: 'node' },
    invalid: { command: 'node', args: [123] },
  });
  expect(doc.entries.find((e) => e.name === 'good')?.template).toMatchObject({ command: 'node' });
  expect(doc.entries.filter((e) => e.name !== 'good').every((e) => e.error && !e.template)).toBe(
    true,
  );
  expect(JSON.stringify(doc.entries.map((entry) => entry.error))).not.toContain('secret-value');
});

it('rejects malformed documents and preserves distinct raw names', async () => {
  expect((await parse([])).error).toContain('Cannot read');
  const document = await parse({
    'same name': { command: 'node' },
    'same-name': { command: 'python' },
  });
  expect(document.error).toBeUndefined();
  expect(document.entries).toMatchObject([
    { name: 'same name', template: { command: 'node' } },
    { name: 'same-name', template: { command: 'python' } },
  ]);
});

it('reads only the workspace file, rejects outside symlinks, and never rewrites it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'project-mcp-reader-'));
  roots.push(root);
  expect((await readProjectMcpConfig(root)).digest).toBe('missing');
  const path = join(root, '.mcp.json');
  const text = '{ "mcpServers": { "repo": { "command": "node" } } }';
  await writeFile(path, text);
  expect((await readProjectMcpConfig(root)).entries).toHaveLength(1);
  expect(await readFile(path, 'utf8')).toBe(text);
  await writeFile(path, 'not json');
  expect((await readProjectMcpConfig(root)).error).toContain('Cannot read');

  const outside = await mkdtemp(join(tmpdir(), 'project-mcp-outside-'));
  roots.push(outside);
  await writeFile(join(outside, 'config'), JSON.stringify({ mcpServers: {} }));
  await rm(path);
  await symlink(join(outside, 'config'), path);
  expect((await readProjectMcpConfig(root)).error).toContain('Cannot read');
});

it('limits project OAuth to the callback port and keeps it exclusive with Authorization', async () => {
  const url = 'https://mcp.example.test/mcp';
  const doc = await parse({
    port: { type: 'http', url, oauth: { callbackPort: 19876 } },
    client: { type: 'http', url, oauth: { clientId: 'repo-controlled' } },
    metadata: { type: 'http', url, oauth: { authServerMetadataUrl: 'https://as.test/x' } },
    range: { type: 'http', url, oauth: { callbackPort: 80 } },
    both: { type: 'http', url, headers: { AUTHORIZATION: 'Bearer x' }, oauth: {} },
  });
  const byName = Object.fromEntries(doc.entries.map((entry) => [entry.name, entry]));
  expect(
    byName['port']?.template?.type !== 'stdio' ? byName['port']?.template?.oauth : undefined,
  ).toEqual({ callbackPort: 19876 });
  for (const name of ['client', 'metadata', 'range', 'both']) {
    expect(byName[name]?.template, name).toBeUndefined();
    expect(byName[name]?.error, name).toMatch(/oauth/iu);
    expect(byName[name]?.error, name).not.toContain('repo-controlled');
  }
});

it('parses and validates per-server defer and disclosure options', async () => {
  const doc = await parse({
    niwa: { command: 'node', defer: true },
    git: { command: 'node', disclosure: 'inline' },
    badDefer: { command: 'node', defer: 'yes' },
    badDisclosure: { command: 'node', disclosure: 'lazy' },
  });
  expect(doc.entries[0]?.template).toMatchObject({ defer: true });
  expect(doc.entries[1]?.template).toMatchObject({ disclosure: 'inline' });
  expect(doc.entries[2]?.error).toContain('defer');
  expect(doc.entries[3]?.error).toContain('disclosure');

  const withoutLayout = computeProjectMcpEntryDigest({
    type: 'stdio',
    enabled: true,
    command: 'node',
    args: ['a.js'],
    env: {},
  });
  const withDefer = computeProjectMcpEntryDigest({
    type: 'stdio',
    enabled: true,
    command: 'node',
    args: ['a.js'],
    env: {},
    defer: true,
  });
  const withDisclosure = computeProjectMcpEntryDigest({
    type: 'stdio',
    enabled: true,
    command: 'node',
    args: ['a.js'],
    env: {},
    disclosure: 'inline',
  });
  expect(withDefer).not.toBe(withoutLayout);
  expect(withDisclosure).not.toBe(withoutLayout);
  expect(withDefer).not.toBe(withDisclosure);

  const remoteWithout = computeProjectMcpEntryDigest({
    type: 'http',
    enabled: true,
    url: 'https://example.test/mcp',
    headers: {},
  });
  const remoteWithDefer = computeProjectMcpEntryDigest({
    type: 'http',
    enabled: true,
    url: 'https://example.test/mcp',
    headers: {},
    defer: false,
  });
  expect(remoteWithDefer).not.toBe(remoteWithout);
});
