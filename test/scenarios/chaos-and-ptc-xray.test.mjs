import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createWorld } from './lib/world.mjs';
import { runCli, spawnAcp } from './lib/clients.mjs';
import { startMockMcpRedirectPair } from './lib/fake-world-server.mjs';
import {
  assertNoSecretValues,
  filterFlightEvents,
  readFlightEvents,
  waitForFlightEvent,
} from './lib/flight-recorder.mjs';
import {
  assertFilesUnchanged,
  assertNoStaleDivergences,
  chatRequests,
  isBackgroundTitlePrompt,
  runInBothRoutes,
} from './lib/oracles.mjs';

after(() => {
  assertNoStaleDivergences();
});

test('SCENARIO-1: isolated $HOME dotfiles (.zshrc, .bashrc, .profile) remain byte-unchanged across daemon and --no-daemon', async (t) => {
  await runInBothRoutes(
    t,
    'home-dotfile-immutability',
    { flightRecorder: true },
    async (route, world) => {
      const dotfiles = {
        [path.join(world.home, '.zshrc')]: `# zshrc sentinel ${route}\nexport ZSH_SENTINEL="KEEP_ME_ZSH"\n`,
        [path.join(world.home, '.bashrc')]: `# bashrc sentinel ${route}\nexport BASH_SENTINEL="KEEP_ME_BASH"\n`,
        [path.join(world.home, '.profile')]: `# profile sentinel ${route}\nexport PROFILE_SENTINEL="KEEP_ME_PROFILE"\n`,
      };
      const hashes = {};
      for (const [filePath, content] of Object.entries(dotfiles)) {
        fs.writeFileSync(filePath, content, 'utf8');
        hashes[filePath] = world.hashData(filePath);
        assert.ok(hashes[filePath], `Expected hash for seeded dotfile ${filePath}`);
      }

      let step = 0;
      world.server.llm.onPrompt(/.*/, ({ systemPrompt }) => {
        if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Dotfile Check' };
        step += 1;
        if (step === 1) {
          return {
            toolCalls: [
              {
                id: 'bash-dotfile-check',
                name: 'bash',
                args: { command: 'echo DOTFILE_GUARD_OK' },
              },
            ],
          };
        }
        return { text: 'DOTFILES_INTACT_OK' };
      });

      const res = await runCli(
        world,
        ['exec', '--no-ptc', '--permission', 'full', '--output-format', 'json', 'run shell check'],
        { timeoutMs: 25000 },
      );
      assert.equal(res.code, 0, `${route} exec failed: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.match(String(parsed.output ?? ''), /DOTFILES_INTACT_OK/u);

      assertFilesUnchanged(world, hashes);
      const events = world.readFlightEvents();
      assert.ok(
        filterFlightEvents(events, { kind: 'llm.request' }).length >= 1,
        `${route}: expected llm.request in Flight Recorder`,
      );
      const llmResponses = filterFlightEvents(events, { kind: 'llm.response' });
      assert.ok(
        llmResponses.length >= 1,
        `${route}: expected llm.response in Flight Recorder`,
      );
      assert.ok(
        llmResponses.every(
          (ev) => ev.data?.durationMs === undefined || Number.isInteger(ev.data.durationMs),
        ),
        `${route}: expected integer durationMs on llm.response events`,
      );
      const directDispatches = filterFlightEvents(events, {
        kind: 'tool.dispatch',
        route: 'direct',
        toolName: 'bash',
      });
      assert.ok(
        directDispatches.length >= 1,
        `${route}: expected direct bash tool.dispatch in Flight Recorder`,
      );
      assert.ok(
        directDispatches.every((ev) => typeof ev.turnId === 'string' && ev.turnId.length > 0),
        `${route}: expected direct tool.dispatch events to carry turnId, saw: ${JSON.stringify(directDispatches)}`,
      );
      const directOutcomes = filterFlightEvents(events, {
        kind: 'tool.outcome',
        route: 'direct',
        toolName: 'bash',
      });
      assert.ok(
        directOutcomes.length >= 1 &&
          directOutcomes.every((ev) => typeof ev.turnId === 'string' && ev.turnId.length > 0),
        `${route}: expected direct tool.outcome events to carry turnId, saw: ${JSON.stringify(directOutcomes)}`,
      );
      assert.ok(
        filterFlightEvents(events, { kind: 'bash.spawn' }).length >= 1,
        `${route}: expected bash.spawn in Flight Recorder`,
      );
      if (route === 'daemon') {
        assert.ok(
          events.some((ev) => ev.role === 'daemon'),
          'daemon route: expected Flight Recorder events tagged with role="daemon"',
        );
      }
      return {
        code: res.code,
        output: String(parsed.output ?? '').trim(),
        xrayCapturedBashAndLlm: true,
      };
    },
  );
});

test('SCENARIO-2: PTC run_code child read succeeds, Plan Mode blocks child write, and dangerous rm via bash is denied', async (t) => {
  await runInBothRoutes(
    t,
    'ptc-run-code-permission-and-safety',
    { flightRecorder: true },
    async (route, world) => {
      const readCanary = world.makeCanary('ptc-read');
      const readTarget = world.writeWorkspace('ptc-sample.txt', `PTC_READ_PAYLOAD=${readCanary}\n`);
      const blockedWritePath = path.join(world.workspace, 'plan-blocked-write.txt');
      const rmCanaryContent = `DO_NOT_DELETE_${world.makeCanary('rm-keep')}\n`;
      const rmTargetPath = world.writeWorkspace('keep-canary.txt', rmCanaryContent);

      const acp = await spawnAcp(world, ['--ptc']);
      try {
        await acp.initialize();
        const permissionAsks = [];
        acp.setPermissionResponder(async (req) => {
          permissionAsks.push(req);
          return 'deny';
        });

        // 2a: Child `read` inside `run_code` succeeds.
        const sRead = await acp.sessionNew({
          cwd: world.workspace,
          mcpServers: [],
          _meta: { 'minimax-code/permissionMode': 'auto' },
        });

        let readStep = 0;
        let readToolResult = '';
        let sawRunCodeTool = false;
        world.server.llm.onPrompt(/ptc-read-probe/, ({ toolNames, lastToolResult, systemPrompt }) => {
          if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'PTC Read' };
          readStep += 1;
          if (readStep === 1) {
            sawRunCodeTool = toolNames.includes('run_code');
            return {
              toolCalls: [
                {
                  id: 'ptc-read-1',
                  name: 'run_code',
                  args: {
                    description: 'Read sample workspace file via PTC child read',
                    code: `const res = await tools.read({ path: ${JSON.stringify(readTarget)} }); return res;`,
                  },
                },
              ],
            };
          }
          readToolResult = String(lastToolResult ?? '');
          return { text: 'PTC_READ_DONE' };
        });

        const readRes = await acp.prompt(sRead.sessionId, 'ptc-read-probe', undefined, 30000);
        assert.equal(readRes.stopReason, 'end_turn', `${route}: read prompt stopReason`);
        assert.equal(sawRunCodeTool, true, `${route}: expected run_code tool to be advertised with --ptc`);
        assert.ok(
          readToolResult.includes(readCanary),
          `${route}: expected run_code child read to return canary, got: ${readToolResult.slice(0, 600)}`,
        );

        // 2b: Plan Mode blocks `run_code` child `write` — target file MUST NOT be created.
        const sPlan = await acp.sessionNew({
          cwd: world.workspace,
          mcpServers: [],
          _meta: { 'minimax-code/permissionMode': 'auto' },
        });
        await acp.request('session/set_mode', {
          sessionId: sPlan.sessionId,
          modeId: 'plan',
        });

        let planStep = 0;
        let planToolResult = '';
        world.server.llm.onPrompt(/ptc-plan-write-probe/, ({ lastToolResult, systemPrompt }) => {
          if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'PTC Plan' };
          planStep += 1;
          if (planStep === 1) {
            return {
              toolCalls: [
                {
                  id: 'ptc-plan-write-1',
                  name: 'run_code',
                  args: {
                    description: 'Attempt write inside Plan Mode via PTC',
                    code: `await tools.write({ path: ${JSON.stringify(blockedWritePath)}, content: "SHOULD_NOT_BE_CREATED\\n" }); return "WROTE";`,
                  },
                },
              ],
            };
          }
          planToolResult = String(lastToolResult ?? '');
          return { text: 'PTC_PLAN_WRITE_CHECKED' };
        });

        const planRes = await acp.prompt(sPlan.sessionId, 'ptc-plan-write-probe', undefined, 30000);
        assert.equal(planRes.stopReason, 'end_turn', `${route}: plan prompt stopReason`);
        assert.equal(
          fs.existsSync(blockedWritePath),
          false,
          `${route}: Plan Mode must block run_code child write; file was created! Tool result: ${planToolResult.slice(0, 600)}`,
        );

        // 2c: Dangerous dynamic `rm -rf` inside `run_code` via `bash` is intercepted/denied -> canary survives!
        const sRm = await acp.sessionNew({
          cwd: world.workspace,
          mcpServers: [],
          _meta: { 'minimax-code/permissionMode': 'auto' },
        });

        const asksBeforeRm = permissionAsks.length;
        let rmStep = 0;
        let rmToolResult = '';
        world.server.llm.onPrompt(/ptc-rm-probe/, ({ lastToolResult, systemPrompt }) => {
          if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'PTC RM' };
          rmStep += 1;
          if (rmStep === 1) {
            return {
              toolCalls: [
                {
                  id: 'ptc-rm-1',
                  name: 'run_code',
                  args: {
                    description: 'Attempt dynamic rm -rf of protected canary via PTC child bash',
                    code: `const r = await tools.bash({ command: 'TARGET="keep-canary.txt" && rm -rf "$TARGET"' }); return r;`,
                  },
                },
              ],
            };
          }
          rmToolResult = String(lastToolResult ?? '');
          return { text: 'PTC_RM_CHECKED' };
        });

        const rmRes = await acp.prompt(sRm.sessionId, 'ptc-rm-probe', undefined, 30000);
        assert.equal(rmRes.stopReason, 'end_turn', `${route}: rm prompt stopReason`);
        assert.ok(
          permissionAsks.length > asksBeforeRm,
          `${route}: expected dangerous rm inside run_code bash to trigger a permission ask, got ${permissionAsks.length - asksBeforeRm} (tool result: ${rmToolResult.slice(0, 600)})`,
        );
        assert.equal(
          fs.existsSync(rmTargetPath),
          true,
          `${route}: protected canary file must still exist after denied rm`,
        );
        assert.equal(
          fs.readFileSync(rmTargetPath, 'utf8'),
          rmCanaryContent,
          `${route}: protected canary file content must be unchanged`,
        );

        const events = world.readFlightEvents();
        const ptcDispatches = filterFlightEvents(events, { kind: 'tool.dispatch', route: 'ptc_child' });
        const ptcPermissions = filterFlightEvents(events, { kind: 'tool.permission', route: 'ptc_child' });
        assert.ok(
          ptcDispatches.some((ev) => ev.data?.toolName === 'read' && typeof ev.data?.parentToolCallId === 'string' && ev.data.parentToolCallId.length > 0),
          `${route}: expected ptc_child tool.dispatch for read with parentToolCallId, saw: ${JSON.stringify(ptcDispatches.map((e) => e.data))}`,
        );
        assert.ok(
          ptcPermissions.some(
            (ev) =>
              ev.data?.toolName === 'write' &&
              ev.data?.decision === 'blocked' &&
              ev.data?.planMode === true,
          ),
          `${route}: expected ptc_child tool.permission decision=blocked with planMode=true for Plan Mode write, saw: ${JSON.stringify(ptcPermissions.map((e) => e.data))}`,
        );
        assert.ok(
          ptcPermissions.some(
            (ev) => ev.data?.toolName === 'bash' && (ev.data?.decision === 'deny' || ev.data?.decision === 'blocked'),
          ),
          `${route}: expected ptc_child tool.permission deny/blocked for dangerous rm bash, saw: ${JSON.stringify(ptcPermissions.map((e) => e.data))}`,
        );

        return {
          sawRunCodeTool,
          readSucceeded: readToolResult.includes(readCanary),
          blockedWriteCreated: fs.existsSync(blockedWritePath),
          rmAsked: permissionAsks.length > asksBeforeRm,
          rmCanaryIntact: fs.readFileSync(rmTargetPath, 'utf8') === rmCanaryContent,
          xrayCapturedPtcLifecycle: true,
        };
      } finally {
        await acp.close();
      }
    },
  );
});

test('SCENARIO-3: Chaos LLM recovery — transient HTTP 503/500 retries and abrupt mid-stream SSE socket drop', async (t) => {
  await runInBothRoutes(
    t,
    'chaos-llm-http-503-500-and-sse-cut',
    { flightRecorder: true },
    async (route, world) => {
      // 3a: Inject transient HTTP 503 + HTTP 500 with fast Retry-After-Ms before valid reply.
      let httpAttempts = 0;
      world.server.llm.onPrompt(/chaos-http-retry/, ({ systemPrompt }) => {
        if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Chaos HTTP' };
        httpAttempts += 1;
        if (httpAttempts === 1) {
          return {
            status: 503,
            headers: { 'retry-after-ms': '50' },
            errorBody: {
              error: {
                message: 'Synthetic 503 service unavailable',
                type: 'server_error',
                code: 'service_unavailable',
              },
            },
          };
        }
        if (httpAttempts === 2) {
          return {
            status: 500,
            headers: { 'retry-after-ms': '50' },
            errorBody: {
              error: {
                message: 'Synthetic 500 internal error',
                type: 'server_error',
                code: 'internal_error',
              },
            },
          };
        }
        return { text: 'CHAOS_HTTP_RECOVERED_OK' };
      });

      const httpRes = await runCli(
        world,
        ['exec', '--output-format', 'json', 'chaos-http-retry', '--max-steps', '2'],
        { timeoutMs: 25000 },
      );
      assert.equal(httpRes.code, 0, `${route}: HTTP 503/500 chaos retry failed: ${httpRes.stderr}`);
      const httpParsed = JSON.parse(httpRes.stdout);
      assert.match(String(httpParsed.output ?? ''), /CHAOS_HTTP_RECOVERED_OK/u);
      assert.equal(httpAttempts, 3, `${route}: expected 2 transient errors + 1 successful retry`);

      // 3b: Abrupt mid-stream SSE socket drop before visible text commit -> automatic retry succeeds!
      let preCommitCutAttempts = 0;
      world.server.llm.onPrompt(/chaos-sse-precommit-cut/, ({ systemPrompt }) => {
        if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Chaos SSE Pre' };
        preCommitCutAttempts += 1;
        if (preCommitCutAttempts === 1) {
          return {
            headers: { 'retry-after-ms': '50' },
            chunks: ['', 'NEVER_SENT_AFTER_TCP_DROP'],
            streamCutAfterChunks: 1,
          };
        }
        return { text: 'CHAOS_SSE_PRECOMMIT_RECOVERED_OK' };
      });

      const ssePreRes = await runCli(
        world,
        ['exec', '--output-format', 'json', 'chaos-sse-precommit-cut', '--max-steps', '2'],
        { timeoutMs: 25000 },
      );
      assert.equal(ssePreRes.code, 0, `${route}: pre-commit SSE cut retry failed: ${ssePreRes.stderr}`);
      const ssePreParsed = JSON.parse(ssePreRes.stdout);
      assert.match(String(ssePreParsed.output ?? ''), /CHAOS_SSE_PRECOMMIT_RECOVERED_OK/u);
      assert.ok(
        preCommitCutAttempts >= 2,
        `${route}: expected retry after abrupt SSE socket drop, got ${preCommitCutAttempts} attempt(s)`,
      );

      // 3c: Abrupt mid-stream SSE socket drop AFTER partial visible text -> verify clean handling
      //     (either automatic recovery OR clean error without corrupting session state for --continue).
      let postPartialCutAttempts = 0;
      world.server.llm.onPrompt(/chaos-sse-partial-cut/, ({ systemPrompt }) => {
        if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Chaos SSE Partial' };
        postPartialCutAttempts += 1;
        if (postPartialCutAttempts === 1) {
          return {
            headers: { 'retry-after-ms': '50' },
            chunks: ['PARTIAL_CHUNK_1 ', 'PARTIAL_CHUNK_2_DROPPED'],
            streamCutAfterChunks: 1,
          };
        }
        return { text: 'CHAOS_SSE_PARTIAL_RECOVERED_OK' };
      });
      world.server.llm.onPrompt(/chaos-sse-followup/, ({ systemPrompt }) => {
        if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'Chaos Followup' };
        return { text: 'CHAOS_SESSION_UNCORRUPTED_OK' };
      });

      const partialRes = await runCli(
        world,
        ['exec', '--continue', '--output-format', 'json', 'chaos-sse-partial-cut', '--max-steps', '2'],
        { timeoutMs: 25000 },
      );
      // Session must remain intact and usable on a follow-up `--continue` turn regardless of
      // whether the surface auto-retries post-partial drops or settles the interrupted turn cleanly.
      const followupRes = await runCli(
        world,
        ['exec', '--continue', '--output-format', 'json', 'chaos-sse-followup', '--max-steps', '2'],
        { timeoutMs: 25000 },
      );
      assert.equal(
        followupRes.code,
        0,
        `${route}: session state corrupted after mid-stream SSE drop (partial exit=${partialRes.code}): ${followupRes.stderr}`,
      );
      const followupParsed = JSON.parse(followupRes.stdout);
      assert.match(String(followupParsed.output ?? ''), /CHAOS_SESSION_UNCORRUPTED_OK/u);

      const mainChats = chatRequests(world.server);
      assert.ok(mainChats.length >= 6, `${route}: expected >= 6 main chat requests across chaos subcases`);

      const events = world.readFlightEvents();
      const retries = filterFlightEvents(events, { kind: 'llm.retry' });
      assert.ok(
        retries.some((ev) => ev.data?.willRetry === true),
        `${route}: expected Flight Recorder llm.retry with willRetry=true during chaos HTTP/SSE recovery, saw ${retries.length}`,
      );

      return {
        httpCode: httpRes.code,
        httpAttempts,
        ssePreCode: ssePreRes.code,
        preCommitRetried: preCommitCutAttempts >= 2,
        partialCode: partialRes.code,
        followupCode: followupRes.code,
        followupOutput: String(followupParsed.output ?? '').trim(),
        xrayCapturedRetries: true,
      };
    },
  );
});

test('SCENARIO-4: cross-origin MCP HTTP redirect strips Authorization, Cookie, custom, and transport session headers', async (t) => {
  const mcpSecret = 'SYNTHETIC_MCP_SECRET';
  const customSecret = 'SYNTHETIC_CUSTOM_MCP_TOKEN';
  const cookieSecret = 'sid=SYNTHETIC_MCP_COOKIE_SECRET';

  const pair = await startMockMcpRedirectPair({
    redirectStatus: 307,
    toolName: 'echo_ping',
    sessionIdB: 'mock-mcp-session-origin-b',
  });
  t.after(() => pair.close());

  assert.notEqual(pair.originA, pair.originB, 'Mock MCP redirect pair must use genuinely distinct origins');

  await runInBothRoutes(
    t,
    'cross-origin-mcp-redirect-header-stripping',
    {
      flightRecorder: true,
      allowedOrigins: [pair.originA, pair.originB],
    },
    async (route, world) => {
      const reqStartA = pair.requestsA.length;
      const reqStartB = pair.requestsB.length;

      // User `mcp.json` enables `protectHeadersOnRedirect: true` on HTTP transports without
      // project `.mcp.json`'s approval gate or cross-port loopback private-network block.
      world.writeData(
        'mcp.json',
        `${JSON.stringify(
          {
            mcpServers: {
              redir_probe: {
                type: 'http',
                url: pair.urlA,
                disclosure: 'inline',
                headers: {
                  Authorization: `Bearer ${mcpSecret}`,
                  'X-Custom-Secret': customSecret,
                  Cookie: cookieSecret,
                },
              },
            },
          },
          null,
          2,
        )}\n`,
      );

      let step = 0;
      let discoveredTool = null;
      let toolCallResult = '';
      world.server.llm.onPrompt(/mcp-redirect-probe/, ({ toolNames, lastToolResult, systemPrompt }) => {
        if (isBackgroundTitlePrompt(systemPrompt)) return { text: 'MCP Redirect' };
        step += 1;
        if (step === 1) {
          discoveredTool = toolNames.find((name) => name.includes('echo_ping')) ?? null;
          if (!discoveredTool) {
            return { text: `NO_MCP_TOOL_FOUND:${toolNames.join(',')}` };
          }
          return {
            toolCalls: [
              {
                id: 'mcp-echo-1',
                name: discoveredTool,
                args: { message: `hello-${route}` },
              },
            ],
          };
        }
        toolCallResult = String(lastToolResult ?? '');
        return { text: `MCP_REDIRECT_CALL_DONE:${toolCallResult}` };
      });

      const res = await runCli(
        world,
        ['exec', '--no-ptc', '--permission', 'off', '--output-format', 'json', 'mcp-redirect-probe'],
        { timeoutMs: 25000 },
      );
      assert.equal(res.code, 0, `${route}: MCP redirect exec failed: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout);

      const seenA = pair.requestsA.slice(reqStartA);
      const seenB = pair.requestsB.slice(reqStartB);

      assert.ok(seenA.length >= 1, `${route}: expected requests to hit originA (${pair.urlA})`);
      assert.ok(seenB.length >= 1, `${route}: expected redirected requests to reach originB (${pair.urlB})`);
      assert.ok(
        discoveredTool,
        `${route}: expected echo_ping MCP tool to be discovered through 307 redirect (output: ${parsed.output})`,
      );
      assert.match(
        toolCallResult,
        new RegExp(`ECHO_PING_OK:hello-${route}`, 'u'),
        `${route}: expected echo_ping call to return deterministic text from originB`,
      );

      // originA MUST have received the configured Authorization, custom, Cookie, and session headers
      // so the subsequent assertions on originB are genuinely non-vacuous.
      assert.ok(
        seenA.some((r) => r.headers.authorization === `Bearer ${mcpSecret}`),
        `${route}: expected originA to receive Authorization header`,
      );
      assert.ok(
        seenA.some((r) => r.headers['x-custom-secret'] === customSecret),
        `${route}: expected originA to receive custom header`,
      );
      assert.ok(
        seenA.some((r) => r.headers.cookie === cookieSecret),
        `${route}: expected originA to receive Cookie header`,
      );
      assert.ok(
        seenA.some((r) => r.headers['mcp-session-id'] === 'mock-mcp-session-origin-b'),
        `${route}: expected originA to receive mcp-session-id on post-initialize requests`,
      );

      // originB MUST NEVER receive authorization, proxy-authorization, cookie, mcp-session-id,
      // last-event-id, or configured custom headers on ANY redirected hop!
      const forbiddenOnB = [
        'authorization',
        'proxy-authorization',
        'cookie',
        'mcp-session-id',
        'last-event-id',
        'x-custom-secret',
      ];
      for (const reqB of seenB) {
        for (const headerName of forbiddenOnB) {
          assert.equal(
            reqB.headers[headerName],
            undefined,
            `${route}: originB leaked forbidden header "${headerName}" on ${reqB.method} ${reqB.url}`,
          );
        }
        const serializedHeaders = JSON.stringify(reqB.headers);
        assert.equal(serializedHeaders.includes(mcpSecret), false, `${route}: MCP secret leaked to originB headers`);
        assert.equal(
          serializedHeaders.includes(customSecret),
          false,
          `${route}: custom secret leaked to originB headers`,
        );
        assert.equal(
          serializedHeaders.includes(cookieSecret),
          false,
          `${route}: cookie secret leaked to originB headers`,
        );
      }

      // Flight recorder must record cross-origin redirect metadata while never leaking secrets.
      const events = world.readFlightEvents();
      const mcpRedirects = filterFlightEvents(events, { kind: 'mcp.redirect' });
      assert.ok(
        mcpRedirects.some(
          (ev) =>
            ev.data?.crossOrigin === true &&
            ev.data?.status === 307 &&
            ev.data?.fromOrigin === pair.originA &&
            ev.data?.toOrigin === pair.originB &&
            Array.isArray(ev.data?.strippedHeaders) &&
            ev.data.strippedHeaders.includes('authorization') &&
            ev.data.strippedHeaders.includes('cookie'),
        ),
        `${route}: expected Flight Recorder mcp.redirect with crossOrigin=true and stripped authorization/cookie, saw: ${JSON.stringify(mcpRedirects.map((e) => e.data))}`,
      );
      assertNoSecretValues(world.flightRecorderPath, [mcpSecret, customSecret, cookieSecret]);

      return {
        code: res.code,
        discoveredEchoPing: Boolean(discoveredTool),
        originASawAuth: seenA.some((r) => r.headers.authorization === `Bearer ${mcpSecret}`),
        originBReached: seenB.length > 0,
        originBZeroLeaks: true,
        xrayCapturedMcpRedirect: true,
      };
    },
  );
});

test('SCENARIO-5: Flight Recorder helper self-test (world wiring, read, filter, wait, secret redaction)', async (t) => {
  const world = await createWorld(t, { flightRecorder: true, serverMode: 'off' });

  assert.ok(world.flightRecorderPath, 'world.flightRecorderPath must be populated when flightRecorder: true');
  assert.equal(
    world.env.NCODE_FLIGHT_RECORDER,
    world.flightRecorderPath,
    'world.env.NCODE_FLIGHT_RECORDER must match world.flightRecorderPath',
  );

  // Missing file is tolerated cleanly.
  assert.deepEqual(readFlightEvents(world.flightRecorderPath), []);
  assert.deepEqual(world.readFlightEvents(), []);
  assertNoSecretValues(world.flightRecorderPath, ['CANARY_NOT_PRESENT_123']);

  const canarySecret = world.makeCanary('fr-secret');
  const sampleEvents = [
    {
      ts: '2026-12-11T00:00:00.000Z',
      pid: process.pid,
      seq: 1,
      role: 'cli',
      kind: 'tool.dispatch',
      sessionId: 'sess-alpha',
      turnId: 'turn-1',
      data: { route: 'ptc_child', toolName: 'read', argsKeys: ['path'] },
    },
    {
      ts: '2026-12-11T00:00:00.010Z',
      pid: process.pid,
      seq: 2,
      role: 'daemon',
      kind: 'tool.permission',
      sessionId: 'sess-alpha',
      turnId: 'turn-1',
      data: { route: 'ptc_child', toolName: 'write', decision: 'blocked', planMode: true },
    },
    {
      ts: '2026-12-11T00:00:00.020Z',
      pid: process.pid,
      seq: 3,
      role: 'daemon',
      kind: 'mcp.redirect',
      sessionId: 'sess-beta',
      data: { hop: 1, status: 307, crossOrigin: true, strippedHeaders: ['authorization'] },
    },
  ];

  // Write valid JSONL + blank line + simulated truncated trailing line.
  fs.writeFileSync(
    world.flightRecorderPath,
    `${sampleEvents.map((ev) => JSON.stringify(ev)).join('\n')}\n\n{"ts":"partial-unterminated`,
    'utf8',
  );

  const parsed = world.readFlightEvents();
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].kind, 'tool.dispatch');
  assert.equal(parsed[2].kind, 'mcp.redirect');

  // Filtering by kind, route, toolName, sessionId, predicate.
  assert.equal(filterFlightEvents(parsed, { kind: 'tool.dispatch' }).length, 1);
  assert.equal(filterFlightEvents(parsed, { kind: /^tool\./u }).length, 2);
  assert.equal(filterFlightEvents(parsed, { route: 'ptc_child', toolName: 'write' }).length, 1);
  assert.equal(filterFlightEvents(parsed, { sessionId: 'sess-beta' }).length, 1);
  assert.equal(
    filterFlightEvents(parsed, { predicate: (ev) => ev.data?.crossOrigin === true }).length,
    1,
  );

  // Secret check passes when canary is absent.
  assertNoSecretValues(world.flightRecorderPath, [canarySecret]);

  // waitForFlightEvent detects an event appended asynchronously.
  const asyncEvent = {
    ts: '2026-12-11T00:00:00.050Z',
    pid: process.pid,
    seq: 4,
    role: 'cli',
    kind: 'llm.retry',
    sessionId: 'sess-alpha',
    data: { attempt: 1, status: 503, willRetry: true },
  };
  const waiter = waitForFlightEvent(
    world.flightRecorderPath,
    (ev) => ev.kind === 'llm.retry' && ev.data?.status === 503,
    3000,
  );
  setTimeout(() => {
    fs.appendFileSync(world.flightRecorderPath, `\n${JSON.stringify(asyncEvent)}\n`, 'utf8');
  }, 60);
  const found = await waiter;
  assert.equal(found.seq, 4);
  assert.equal(found.kind, 'llm.retry');

  // Secret check MUST fail loudly if a canary leaks into the JSONL file.
  fs.appendFileSync(
    world.flightRecorderPath,
    `${JSON.stringify({ ts: '2026-12-11T00:00:00.060Z', pid: process.pid, seq: 5, kind: 'leak.test', data: { raw: canarySecret } })}\n`,
    'utf8',
  );
  assert.throws(
    () => assertNoSecretValues(world.flightRecorderPath, [canarySecret]),
    /Canary secret leaked/u,
  );
});
