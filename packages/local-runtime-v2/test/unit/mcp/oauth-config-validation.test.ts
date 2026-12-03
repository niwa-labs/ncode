import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpAuthRequiredError } from '@mavis/mcp';
import { readProjectMcpConfig } from '../../../src/service/mcp/project-config.js';
import { readLocalMcpFile } from '../../../src/service/mcp/runtime/configuration.repository.js';
import {
  validateProjectMcpOAuthConfig,
  validateUserMcpOAuthConfig,
} from '../../../src/service/mcp/oauth/index.js';
import {
  parseCompatibleMcpObject,
  readOfficialMcpFile,
} from '../../../src/service/plugin-system/mcp/config.js';
import { PluginMcpRuntime } from '../../../src/service/plugin-system/mcp/runtime.js';
import type { CanonicalPluginRoot } from '../../../src/service/plugin-system/plugin/package/filesystem.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-oauth-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('MCP OAuth config validation (user, project, plugin)', () => {
  it('validates user mcp.json oauth fields and strips legacy auth on read', async () => {
    expect(
      validateUserMcpOAuthConfig({
        clientId: 'client-123',
        scopes: ['read', 'write'],
        callbackPort: 8765,
        callbackHost: '127.0.0.1',
        authServerMetadataUrl: 'https://auth.example.com/.well-known/oauth-authorization-server',
      }),
    ).toEqual({
      clientId: 'client-123',
      scopes: ['read', 'write'],
      callbackPort: 8765,
      callbackHost: '127.0.0.1',
      authServerMetadataUrl: 'https://auth.example.com/.well-known/oauth-authorization-server',
    });

    expect(() =>
      validateUserMcpOAuthConfig({ clientSecret: 'nope' }),
    ).toThrow(
      'Unsupported MCP oauth fields: clientSecret. Client secrets are stored through the settings secret field.',
    );

    expect(() =>
      validateUserMcpOAuthConfig({ callbackPort: 80 }),
    ).toThrow('1024 and 65535');

    expect(() =>
      validateUserMcpOAuthConfig({ authServerMetadataUrl: 'http://insecure.example.com/meta' }),
    ).toThrow('HTTPS');

    expect(() =>
      validateUserMcpOAuthConfig({ clientId: 'abc' }, { Authorization: 'Bearer static' }),
    ).toThrow('MCP oauth cannot be combined with a static Authorization header.');

    // Legacy `auth` key is stripped on read without losing the server.
    const dir = await makeTempDir();
    const filePath = join(dir, 'mcp.json');
    await writeFile(
      filePath,
      JSON.stringify({
        mcpServers: {
          legacy: {
            type: 'http',
            url: 'https://mcp.example.com/rpc',
            auth: { type: 'oauth2', accessToken: 'old-tok' },
            oauth: { clientId: 'cid-1' },
          },
        },
      }),
      'utf8',
    );
    const loaded = await readLocalMcpFile(filePath, true);
    expect(loaded.mcpServers['legacy']?.auth).toBeUndefined();
    expect(loaded.mcpServers['legacy']?.oauth).toEqual({ clientId: 'cid-1' });
  });

  it('allows only oauth.callbackPort in project .mcp.json and forbids static Authorization combination', async () => {
    expect(validateProjectMcpOAuthConfig({ callbackPort: 4567 })).toEqual({ callbackPort: 4567 });
    expect(() =>
      validateProjectMcpOAuthConfig({ clientId: 'bad', scopes: ['a'] }),
    ).toThrow('Project .mcp.json only supports oauth.callbackPort; remove: clientId, scopes.');

    const dir = await makeTempDir();
    await writeFile(
      join(dir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          okProj: {
            type: 'http',
            url: 'https://mcp.example.com/rpc',
            oauth: { callbackPort: 8123 },
          },
          badFields: {
            type: 'http',
            url: 'https://mcp.example.com/rpc',
            oauth: { clientId: 'evil' },
          },
          badCombo: {
            type: 'http',
            url: 'https://mcp.example.com/rpc',
            headers: { Authorization: 'Bearer static' },
            oauth: { callbackPort: 8124 },
          },
        },
      }),
      'utf8',
    );
    const doc = await readProjectMcpConfig(dir);
    const byName = Object.fromEntries(doc.entries.map((entry) => [entry.name, entry]));
    expect(byName['okProj']?.config?.oauth).toEqual({ callbackPort: 8123 });
    expect(byName['badFields']?.error).toBe(
      'Project .mcp.json only supports oauth.callbackPort; remove: clientId.',
    );
    expect(byName['badCombo']?.error).toBe(
      'MCP oauth cannot be combined with a static Authorization header.',
    );
  });

  it('enforces plugin MCP OAuth rules (official rejects, compatible local allows safe subset)', async () => {
    const dir = await realpath(await makeTempDir());
    const root: CanonicalPluginRoot = { path: dir } as CanonicalPluginRoot;

    // Official plugin rejects oauth with MCP_SCHEMA_INVALID.
    await writeFile(
      join(dir, 'mcp.json'),
      JSON.stringify({
        schemaVersion: 1,
        mcpServers: {
          srv: {
            type: 'streamable-http',
            url: 'https://mcp.example.com/rpc',
            oauth: { clientId: 'cid' },
          },
        },
      }),
      'utf8',
    );
    await expect(readOfficialMcpFile(root, 'mcp.json')).rejects.toMatchObject({
      code: 'MCP_SCHEMA_INVALID',
    });

    // Compatible local plugin allows safe oauth fields, rejects clientSecret / unknown / legacy / static combo.
    const parsed = await parseCompatibleMcpObject(
      root,
      {
        mcpServers: {
          good: {
            type: 'http',
            url: 'https://mcp.example.com/rpc',
            oauth: {
              clientId: 'cid-plugin',
              scopes: 'tools:read',
              callbackPort: 9001,
              authServerMetadataUrl: 'https://auth.example.com/meta',
            },
          },
          withSecret: {
            type: 'http',
            url: 'https://mcp.example.com/rpc',
            oauth: { clientId: 'cid', clientSecret: 'forbidden' },
          },
          withUnknown: {
            type: 'http',
            url: 'https://mcp.example.com/rpc',
            oauth: { foo: 'bar' },
          },
          withLegacy: {
            type: 'http',
            url: 'https://mcp.example.com/rpc',
            accessToken: 'legacy-token',
          },
          withStaticAuth: {
            type: 'http',
            url: 'https://mcp.example.com/rpc',
            headers: { Authorization: 'Bearer abc' },
            oauth: { clientId: 'cid' },
          },
        },
      },
      'localhost-callback',
    );

    expect(parsed.servers.map((s) => s.name)).toEqual(['good']);
    expect(parsed.servers[0]?.resolvedServer.oauth).toEqual({
      redirectFormat: 'localhost-callback',
      clientId: 'cid-plugin',
      scopes: ['tools:read'],
      callbackPort: 9001,
      authServerMetadataUrl: 'https://auth.example.com/meta',
    });
    const diagByName = Object.fromEntries(parsed.diagnostics.map((d) => [d.name, d.code]));
    expect(diagByName['withSecret']).toBe('MCP_OAUTH_SECRET_UNSUPPORTED');
    expect(diagByName['withUnknown']).toBe('MCP_CONFIG_UNSUPPORTED');
    expect(diagByName['withLegacy']).toBe('MCP_OAUTH_UNSUPPORTED');
    expect(diagByName['withStaticAuth']).toBe('MCP_SCHEMA_INVALID');

    const codexParsed = await parseCompatibleMcpObject(
      root,
      {
        mcpServers: {
          goodCodex: {
            type: 'http',
            url: 'https://mcp.example.com/rpc',
            scopes: ['tools:read'],
            oauth: {
              clientId: 'cid-codex',
              callbackPort: 9001,
              callbackUrl: 'http://127.0.0.1:9001/callback',
            },
          },
        },
      },
      'codex',
    );
    expect(codexParsed.servers[0]?.resolvedServer.oauth).toEqual({
      redirectFormat: 'codex',
      clientId: 'cid-codex',
      scopes: ['tools:read'],
      callbackPort: 9001,
      codexCallbackUrl: 'http://127.0.0.1:9001/callback',
    });
  });

  it('marks PluginMcpRuntime inventory auth_required and emits MCP_SERVER_AUTH_REQUIRED on auth failure', async () => {
    const recordAuthRequired = vi.fn();
    const markObserved = vi.fn(async () => undefined);
    const runtime = new PluginMcpRuntime({
      auth: {
        resolve: () => ({
          authorizer: {
            prepareHeaders: vi.fn(async () => undefined),
            onUnauthorized: vi.fn(async () => false),
          } as never,
          shouldSkipBackground: vi.fn(async () => false),
          markObserved,
          authRequired: recordAuthRequired,
        }),
      },
      pool: {
        listTools: vi.fn(async () => {
          throw new McpAuthRequiredError(new Response(null, { status: 401 }));
        }),
        callTool: vi.fn(),
        disconnect: vi.fn(async () => undefined),
        shutdown: vi.fn(async () => undefined),
      },
    });

    const result = await runtime.reconcile([
      {
        pluginName: 'custom-plug',
        pluginId: 'custom-plug@local',
        source: 'LOCAL_MINIMAX',
        packageContentDigest: 'digest-1',
        server: {
          name: 'api',
          resolvedServer: {
            name: 'api',
            enabled: true,
            transport: { type: 'http', url: 'https://mcp.example.com/rpc' },
          },
          declaredTools: [],
          configJson: '{}',
        },
      },
    ]);

    expect(recordAuthRequired).toHaveBeenCalledTimes(1);
    expect(markObserved).toHaveBeenCalledTimes(1);
    expect(result.diagnostics).toEqual([
      {
        code: 'MCP_SERVER_AUTH_REQUIRED',
        pluginName: 'custom-plug',
        capabilityName: 'api',
      },
    ]);
    await runtime.close();
  });
});
