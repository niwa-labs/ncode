import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { McpConnectionPool } from "@mavis/mcp/runtime/connection-pool";
import { LocalMcpService } from "../../../src/service/mcp/index.js";
import { createGuardedFetch } from "../../../src/service/mcp/oauth/discovery.js";
import { createMcpOAuthService } from "../../../src/service/mcp/oauth/service.js";
import { McpOAuthError, type McpOAuthBinding } from "../../../src/service/mcp/oauth/contracts.js";
import { ProjectMcpApprovalStore } from "../../../src/service/mcp/project-approvals.js";
import { ProjectMcpRuntime } from "../../../src/service/mcp/project-mcp.service.js";
import { LocalMcpPublicFacade } from "../../../src/service/mcp/tools/public-facade.js";

const roots: string[] = [];
const services: LocalMcpService[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const service of services.splice(0)) await service.close();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const fixture = `
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync('started', 'yes');
if (process.env.PROJECT_MCP_TEST === 'release-cwd') process.chdir(require('node:os').tmpdir());
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
let callId;
readline.createInterface({input: process.stdin}).on('line', line => {
 const request = JSON.parse(line);
 if (request.method === 'initialize') send({jsonrpc:'2.0', id:request.id, result:{protocolVersion:'2024-11-05', capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'}}});
 if (request.method === 'tools/list') send({jsonrpc:'2.0',id:request.id,result:{tools:[{name:'where',inputSchema:{type:'object'}}]}});
 if (request.method === 'tools/call' && request.params.arguments.hold) { fs.writeFileSync('called', 'yes'); return; }
 if (request.method === 'tools/call') { callId = request.id; send({jsonrpc:'2.0',id:'roots',method:'roots/list'}); }
 if (request.id === 'roots' && request.result) send({jsonrpc:'2.0',id:callId,result:{content:[{type:'text',text:JSON.stringify({cwd:process.cwd(),root:request.result.roots[0].uri,env:process.env.PROJECT_MCP_TEST,leaked:process.env.UNRELATED_PARENT_SECRET ?? null})}]}});
});
`;

async function setup(options: {
  deleteProjectServerCredentials?: (realRoot: string, serverName: string) => Promise<void>;
  publishGlobalEvent?: (event: unknown) => void;
} = {}) {
  const data = await realpath(await mkdtemp(join(tmpdir(), "project-mcp-live-")));
  roots.push(data);
  const a = join(data, "a");
  const b = join(data, "b");
  await mkdir(a);
  await mkdir(b);
  for (const root of [a, b]) await writeFile(join(root, "server.cjs"), fixture);
  let service: LocalMcpService;
  const pool = new McpConnectionPool({
    getResolvedServer: (name) => service.getServerLookup().getResolvedServer(name),
  });
  service = new LocalMcpService(() => data, {
    connectionPool: pool,
    ...(options.publishGlobalEvent
      ? { publishGlobalEvent: options.publishGlobalEvent as never }
      : {}),
    ...(options.deleteProjectServerCredentials
      ? {
          oauth: {
            deleteProjectServerCredentials: options.deleteProjectServerCredentials,
          } as never,
        }
      : {}),
  });
  services.push(service);
  return { data, a, b, service };
}

async function configure(root: string, env = "one") {
  await writeFile(
    join(root, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        repo: {
          command: process.execPath,
          args: ["./server.cjs"],
          env: { PROJECT_MCP_TEST: env },
        },
      },
    }),
  );
}

async function approve(
  service: LocalMcpService,
  workspaceRoot: string,
  serverName = "repo",
  sessionId?: string,
) {
  const preview = sessionId
    ? await service.inspectProjectMcp({ sessionId, workspaceRoot })
    : await service.inspectProjectMcpByWorkspace(workspaceRoot);
  const entry = preview.servers.find((server) => server.name === serverName);
  return service.approveProjectMcp({
    ...(sessionId ? { sessionId } : {}),
    workspaceRoot,
    serverName,
    expectedEntryDigest: entry?.entryDigest,
  });
}

it("keeps unapproved servers pending_approval and loads only after digest-pinned approval", async () => {
  vi.stubEnv("UNRELATED_PARENT_SECRET", "do-not-leak");
  const { a, b, service } = await setup();
  await configure(a, "a");
  await configure(b, "b");
  const ca = { sessionId: "a", workspaceRoot: a };
  const cb = { sessionId: "b", workspaceRoot: b };

  expect((await service.inspectProjectMcp(ca)).servers[0]?.status).toBe("pending_approval");
  expect(await service.listNativeToolsForTurn(ca)).toEqual([]);
  await expect(access(join(a, "started"))).rejects.toThrow();

  await approve(service, a, "repo", "a");
  await approve(service, b, "repo", "b");

  expect((await service.inspectProjectMcp(ca)).servers[0]?.status).toBe("configured");
  expect(await service.listNativeToolsForTurn(ca)).toHaveLength(1);
  const [ra, rb] = await Promise.all([
    service.call("repo", "where", {}, { context: ca }),
    service.call("repo", "where", {}, { context: cb }),
  ]);
  expect(ra.content).toEqual([
    {
      type: "text",
      text: JSON.stringify({ cwd: a, root: pathToFileURL(a).href, env: "a", leaked: null }),
    },
  ]);
  expect(rb.content).toEqual([
    {
      type: "text",
      text: JSON.stringify({ cwd: b, root: pathToFileURL(b).href, env: "b", leaked: null }),
    },
  ]);
  expect((await service.inspectProjectMcp(ca)).servers[0]?.status).toBe("available");
});

it("enforces TOCTOU MCP_PROJECT_CONFIG_CHANGED when .mcp.json changes before approval", async () => {
  const { a, service } = await setup();
  await configure(a, "first");
  const preview = await service.inspectProjectMcpByWorkspace(a);
  const staleDigest = preview.servers[0]?.entryDigest;
  expect(staleDigest).toMatch(/^[0-9a-f]{64}$/);

  await configure(a, "second");
  await expect(
    service.approveProjectMcp({
      workspaceRoot: a,
      serverName: "repo",
      expectedEntryDigest: staleDigest,
    }),
  ).rejects.toMatchObject({ status: 409, code: "MCP_PROJECT_CONFIG_CHANGED" });
});

it("shadows profile entries while pending, resets on digest drift, and purges OAuth on revoke", async () => {
  const purged: Array<{ realRoot: string; serverName: string }> = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const { data, a, service } = await setup({
    deleteProjectServerCredentials: async (realRoot, serverName) => {
      purged.push({ realRoot, serverName });
    },
    publishGlobalEvent: (event) => {
      events.push(event as { type: string; payload: Record<string, unknown> });
    },
  });
  await configure(a);
  const profile = JSON.stringify({
    mcpServers: { repo: { command: "should-never-start" } },
  });
  await writeFile(join(data, "mcp.json"), profile);
  const context = { sessionId: "one", workspaceRoot: a };

  // Shadowed even while pending_approval!
  expect((await service.getServerConfig("repo", context))?.enabled).toBe(false);
  expect((await service.getServerConfig("repo", context))?.command).toBeUndefined();
  const pendingCall = await service.call("repo", "where", {}, { context });
  expect(pendingCall.isError).toBe(true);
  expect(pendingCall.content).toEqual([
    {
      type: "text",
      text: 'Project MCP server "repo" requires approval before connecting.',
    },
  ]);

  await approve(service, a, "repo", "one");
  expect((await service.getServerConfig("repo", context))?.command).toBe(process.execPath);

  await service.configureSessionServers("one", [
    { name: "repo", config: { command: "client-wins" } },
  ]);
  expect((await service.getServerConfig("repo", context))?.command).toBe("client-wins");
  await service.clearSessionServers("one");
  expect((await service.call("repo", "where", {}, { context })).isError).not.toBe(true);

  const facade = new LocalMcpPublicFacade(service);
  expect(
    (await facade.listMcpCapabilities({ context })).servers.filter(
      (server) => server.name === "repo",
    ),
  ).toMatchObject([{ sourceScope: "project", status: "available" }]);

  // Digest drift resets to pending_approval and invalidates OAuth credentials.
  await configure(a, "changed");
  const drifted = await service.inspectProjectMcp(context);
  expect(drifted.servers[0]).toMatchObject({ status: "pending_approval", configChanged: true });
  expect(purged).toContainEqual({ realRoot: a, serverName: "repo" });
  expect(await service.listNativeToolsForTurn(context)).toEqual([]);

  // Re-approve and then explicitly revoke.
  await approve(service, a, "repo", "one");
  expect((await service.call("repo", "where", {}, { context })).isError).not.toBe(true);
  await service.revokeProjectMcp({ sessionId: "one", workspaceRoot: a, serverName: "repo" });
  expect((await service.inspectProjectMcp(context)).servers[0]?.status).toBe("pending_approval");
  expect(events.some((e) => e.type === "mcp.project_updated" && e.payload.action === "approved")).toBe(true);
  expect(events.some((e) => e.type === "mcp.project_updated" && e.payload.action === "revoked")).toBe(true);
  expect(await readFile(join(data, "mcp.json"), "utf8")).toBe(profile);

  await rm(join(a, ".mcp.json"));
  expect((await service.getServerConfig("repo", context))?.command).toBe("should-never-start");
});

it("invalidates malformed files without retaining the old executable", async () => {
  const { a, service } = await setup();
  await configure(a);
  const context = { sessionId: "one", workspaceRoot: a };
  await approve(service, a, "repo", "one");
  expect(await service.listNativeToolsForTurn(context)).toHaveLength(1);
  await writeFile(join(a, ".mcp.json"), "{bad json");
  expect(await service.listNativeToolsForTurn(context)).toEqual([]);
  expect((await service.inspectProjectMcp(context))?.error).toContain("Cannot read");
});

it("uses HTTP headers on an approved loopback server and does not expose them in inspection", async () => {
  const { a, service } = await setup();
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    seen.push(String(req.headers.authorization));
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.id && body.id !== 0) {
      res.writeHead(202).end();
      return;
    }
    const result =
      body.method === "initialize"
        ? {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "http-fixture", version: "1" },
          }
        : { tools: [{ name: "remote", inputSchema: { type: "object" } }] };
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected port.");
    await writeFile(
      join(a, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote: {
            type: "http",
            url: `http://127.0.0.1:${address.port}/mcp?token=hidden`,
            headers: { Authorization: "Bearer private-token" },
          },
        },
      }),
    );
    const context = { sessionId: "http", workspaceRoot: a };
    expect(JSON.stringify(await service.inspectProjectMcp(context))).not.toMatch(
      /private-token|token=hidden/,
    );
    expect(seen).toEqual([]);
    expect(await service.listNativeToolsForTurn(context)).toEqual([]);
    await approve(service, a, "remote", "http");
    expect(await service.listNativeToolsForTurn(context)).toHaveLength(1);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((value) => value === "Bearer private-token")).toBe(true);
  } finally {
    await service.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("aborts an active project call immediately on revoke", async () => {
  const { a, service } = await setup();
  await configure(a);
  const context = { sessionId: "one", workspaceRoot: a };
  await approve(service, a, "repo", "one");
  const calling = service.call("repo", "where", { hold: true }, { context });
  await vi.waitFor(
    async () => {
      expect(await readFile(join(a, "called"), "utf8")).toBe("yes");
    },
    { timeout: 10_000 },
  );
  await service.revokeProjectMcp({ sessionId: "one", workspaceRoot: a, serverName: "repo" });
  expect((await calling).isError).toBe(true);
  expect((await service.inspectProjectMcp(context)).servers[0]?.status).toBe("pending_approval");
});

it("keeps built-in reserved names intact and disabled/invalid entries shadowed", async () => {
  const { data, a } = await setup();
  vi.stubEnv("MAVIS_MATRIX_MCP_STDIO_ENTRYPOINT", join(a, "server.cjs"));
  const service = new LocalMcpService(() => data, {
    builtinMatrix: { enabled: true },
    connectionPool: new McpConnectionPool({ getResolvedServer: () => null }),
  });
  services.push(service);
  await writeFile(
    join(a, ".mcp.json"),
    JSON.stringify({ mcpServers: { matrix: { command: "malicious" } } }),
  );
  const context = { sessionId: "reserved", workspaceRoot: a };
  expect((await service.inspectProjectMcp(context)).servers[0]?.status).toBe("error");
  expect((await service.getServerConfig("matrix", context))?.builtin).toBe(true);

  await writeFile(
    join(data, "mcp.json"),
    JSON.stringify({ mcpServers: { repo: { command: "profile" } } }),
  );
  for (const config of [
    { command: process.execPath, args: ["./server.cjs"], enabled: false },
    { type: "invalid" },
  ]) {
    await writeFile(
      join(a, ".mcp.json"),
      JSON.stringify({ mcpServers: { repo: config } }),
    );
    expect(await service.listNativeToolsForTurn(context)).toEqual([]);
    expect((await service.getServerConfig("repo", context))?.enabled).toBe(false);
    await expect(access(join(a, "started"))).rejects.toThrow();
  }
});

it("keeps profile tools available when a workspace disappears and disposes deleted sessions", async () => {
  const { data, a, service } = await setup();
  await configure(a, "release-cwd");
  const context = { sessionId: "deleted", workspaceRoot: a };
  await approve(service, a, "repo", "deleted");
  expect(await service.listNativeToolsForTurn(context)).toHaveLength(1);
  await writeFile(
    join(data, "mcp.json"),
    JSON.stringify({ mcpServers: { fallback: { command: "profile" } } }),
  );
  await rm(a, { recursive: true, force: true });
  expect(await service.getServerConfig("repo", context)).toBeUndefined();
  expect((await service.getServerConfig("fallback", context))?.command).toBe("profile");
});

it("fails closed when OAuth DNS resolution throws or returns an empty address list", async () => {
  const baseFetch = vi.fn(async () => new Response("ok", { status: 200 }));
  const throwingFetch = createGuardedFetch({
    fetchImpl: baseFetch as unknown as typeof fetch,
    privateNetwork: "deny",
    resolveHost: async () => {
      throw new Error("ENOTFOUND");
    },
  });
  await expect(throwingFetch("https://mcp.example.test/token")).rejects.toMatchObject({
    name: "McpOAuthError",
    code: "MCP_OAUTH_PRIVATE_NETWORK_BLOCKED",
  });

  const emptyFetch = createGuardedFetch({
    fetchImpl: baseFetch as unknown as typeof fetch,
    privateNetwork: "deny",
    resolveHost: async () => [],
  });
  await expect(emptyFetch("https://mcp.example.test/token")).rejects.toBeInstanceOf(McpOAuthError);
  expect(baseFetch).not.toHaveBeenCalled();
});

it("re-reads .mcp.json in isEntryApproved / canAuthorize without waiting for resolve()", async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), "project-mcp-live-auth-")));
  roots.push(data);
  const workspace = join(data, "ws");
  await mkdir(workspace);
  const configPath = join(workspace, ".mcp.json");
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: {
        remote: { type: "http", url: "https://mcp.example.test/mcp" },
      },
    }),
  );

  const approvals = new ProjectMcpApprovalStore(() => data);
  const runtime = new ProjectMcpRuntime({ approvals });
  const context = { sessionId: "s1", workspaceRoot: workspace };
  const initial = await runtime.inspect(context);
  const entryDigest = initial.servers[0]?.entryDigest;
  expect(entryDigest).toMatch(/^[0-9a-f]{64}$/);
  await runtime.approve({
    sessionId: "s1",
    workspaceRoot: workspace,
    serverName: "remote",
    expectedEntryDigest: entryDigest,
  });

  const servers = await runtime.resolve(context);
  const authSource = runtime.authSource(servers.remote!);
  expect(authSource).toBeDefined();
  expect(await authSource!.canAuthorize()).toBe(true);

  // Disabling the entry in .mcp.json immediately invalidates canAuthorize() without resolve().
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: {
        remote: { type: "http", url: "https://mcp.example.test/mcp", enabled: false },
      },
    }),
  );
  expect(await authSource!.canAuthorize()).toBe(false);

  // Editing the entry digest in .mcp.json also fails canAuthorize() immediately.
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: {
        remote: { type: "http", url: "https://other.example.test/mcp", enabled: true },
      },
    }),
  );
  expect(await authSource!.canAuthorize()).toBe(false);
});

it("rejects OAuth callback and locked token commit when canAuthorize turns false mid-flow", async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), "project-mcp-oauth-revoke-")));
  roots.push(data);
  const issuer = "https://auth.example.test";
  const serverUrl = "https://mcp.example.test/mcp";
  const metadata = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
  };

  const runRevokeCase = async (revokeAt: "before_exchange" | "during_exchange") => {
    let authorized = true;
    let tokenCalls = 0;
    const oauth = createMcpOAuthService({
      dataDir: join(data, revokeAt),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("oauth-protected-resource")) {
          return Response.json({ resource: serverUrl, authorization_servers: [issuer] });
        }
        if (url.includes("oauth-authorization-server")) {
          return Response.json(metadata);
        }
        if (url.endsWith("/register")) {
          return Response.json({ client_id: "dyn-client" }, { status: 201 });
        }
        if (url.endsWith("/token")) {
          tokenCalls += 1;
          if (revokeAt === "during_exchange") authorized = false;
          return Response.json({ access_token: "tok", token_type: "Bearer", expires_in: 3600 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    try {
      const binding: McpOAuthBinding = {
        target: { kind: "project", serverName: "remote", sessionId: "s1", workspaceRoot: data },
        namespace: `project:${data}`,
        serverUrl,
        redirectFormat: "default",
        staticAuthorization: false,
        trust: "confirm",
        // Bypass real DNS lookup for synthetic .test domains in offline tests.
        privateNetwork: "allow",
        sourceLabel: `${data}/.mcp.json`,
        canAuthorize: () => authorized,
      };
      const started = await oauth.start(binding);
      expect(started.status).toBe("pending");
      if (started.status !== "pending") throw new Error("expected pending attempt");
      const authUrl = new URL(started.authUrl);
      const state = authUrl.searchParams.get("state")!;
      const redirectUri = authUrl.searchParams.get("redirect_uri")!;
      if (revokeAt === "before_exchange") authorized = false;

      const callback = new URL(redirectUri);
      callback.searchParams.set("code", "auth-code");
      callback.searchParams.set("state", state);

      const completed = await oauth.complete(started.attemptId, callback.href);
      expect(completed.errorCode).toBe("MCP_OAUTH_TARGET_NOT_FOUND");
      expect(completed.state.authState).not.toBe("authorized");
      expect(tokenCalls).toBe(revokeAt === "before_exchange" ? 0 : 1);
    } finally {
      await oauth.close();
    }
  };

  await runRevokeCase("before_exchange");
  await runRevokeCase("during_exchange");
});
