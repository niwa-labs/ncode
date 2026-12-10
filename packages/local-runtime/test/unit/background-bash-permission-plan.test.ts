import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSandboxConfigDefaults } from '@mavis/config';
import {
  withPermissionExecutionPlan,
  type LocalBackgroundBashExecutor,
  type LocalPermissionExecutionPlan,
  type LocalSandboxBashOperationsFactory,
} from '@mavis/agent-tools/desktop';

import {
  abortBackgroundLocalBashTasksForHost,
  buildLocalBashAdapter,
  stopBackgroundLocalBashTask,
} from '../../src/background-task/bash-runner.js';
import { closeLocalBackgroundTaskDelivery } from '../../src/background-task/delivery.js';
import { LocalBackgroundTaskService } from '../../src/background-task/service.js';
import {
  FsLocalTaskOutputStore,
  SqliteLocalBackgroundTaskStore,
} from '../../src/background-task/store.js';
import { ensureRmShim, resolveRmShimDir } from '../../src/infra/ensure-rm-shim.js';
import type { LocalRuntimeConfig } from '../../src/config/types.js';
import { closeLocalRuntimeDb } from '../../src/persistence/db.js';
import { createLocalRuntimeHostV2ForTest } from '../../../local-runtime-v2/src/runtime.js';
import { createLocalBackgroundBashExecutor } from '../../../local-runtime-v2/src/service/background-bash/executor.js';
import {
  clearSessionToolEnvProvider,
  setSessionToolEnvProvider,
} from '../../../local-runtime-v2/src/service/turn-system/session-tool-env.js';
import {
  backgroundBashHost,
  parentSessionRecord,
  toolContext,
} from './background-task-test-helpers.js';

const directories: string[] = [];
const shutdowns: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const shutdown of shutdowns.splice(0)) await shutdown();
  for (const dir of directories.splice(0)) {
    closeLocalRuntimeDb(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

describe('background bash permissionExecutionPlan propagation', () => {
  it.each(['startBackground', 'runManagedForeground'] as const)(
    'extracts and forwards permissionExecutionPlan in bash-runner (%s)',
    async (mode) => {
      const dataDir = await mkdtemp(join(tmpdir(), 'bg-bash-plan-runner-'));
      directories.push(dataDir);
      const service = new LocalBackgroundTaskService({
        store: new SqliteLocalBackgroundTaskStore(dataDir),
        outputStore: new FsLocalTaskOutputStore(dataDir),
        stopRuntime: (task, reason) => stopBackgroundLocalBashTask(task, reason),
      });
      const host = backgroundBashHost(service, dataDir);
      shutdowns.push(async () => {
        closeLocalBackgroundTaskDelivery(host);
        await abortBackgroundLocalBashTasksForHost(host, 'test shutdown');
      });

      const receivedPlans: Array<LocalPermissionExecutionPlan | undefined> = [];
      const executor: LocalBackgroundBashExecutor = {
        execute: vi.fn(async (input) => {
          receivedPlans.push(input.permissionExecutionPlan);
          await input.onPreflightComplete?.();
          return { text: 'ok', details: { execution: { status: 'succeeded' } } };
        }),
      };
      const session = parentSessionRecord(dataDir);
      const adapter = buildLocalBashAdapter(host, session, executor);
      const plan: LocalPermissionExecutionPlan = { nativeDelete: true };
      const bashInput = withPermissionExecutionPlan({ command: 'echo ok' }, plan);

      if (mode === 'startBackground') {
        const started = await adapter.startBackground(toolContext(session.sessionId), bashInput);
        expect(started.status).toBe('started');
        await vi.waitFor(() => expect(receivedPlans).toHaveLength(1));
      } else {
        const result = await adapter.runManagedForeground!(
          toolContext(session.sessionId),
          bashInput,
          5_000,
        );
        expect(result.status).toBe('completed');
      }

      expect(receivedPlans).toEqual([plan]);
    },
  );

  it('forwards permissionExecutionPlan to operationsFactory and resolves env policy dynamically while keeping session toolEnv', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'bg-bash-plan-exec-'));
    directories.push(workspaceRoot);
    const sessionId = `session-bg-plan-${Date.now()}`;
    const shimDir = process.platform === 'win32' ? 'C:\\runtime\\shims' : '/runtime/shims';
    const managedBin = process.platform === 'win32' ? 'C:\\runtime\\bin' : '/runtime/bin';
    const sep = process.platform === 'win32' ? ';' : ':';

    setSessionToolEnvProvider((id) =>
      id === sessionId ? { env: { SESSION_CUSTOM_FLAG: 'from-attach' } } : undefined,
    );
    shutdowns.push(async () => {
      clearSessionToolEnvProvider();
    });

    const createSpy = vi.fn<LocalSandboxBashOperationsFactory['create']>((createInput) => ({
      exec: async (_command, _cwd, options) => {
        options.onData(Buffer.from(JSON.stringify({ path: options.env?.PATH, flag: options.env?.SESSION_CUSTOM_FLAG })));
        return { exitCode: 0 };
      },
    }));

    const resolvedPlans: Array<LocalPermissionExecutionPlan | undefined> = [];
    const executor = createLocalBackgroundBashExecutor(
      { create: createSpy },
      (plan) => {
        resolvedPlans.push(plan);
        return plan?.nativeDelete
          ? { mode: 'off', prependPath: [managedBin], removePath: [shimDir] }
          : { mode: 'off', prependPath: [managedBin, shimDir] };
      },
    );

    const plan: LocalPermissionExecutionPlan = { nativeDelete: true };
    const prevPath = process.env.PATH;
    process.env.PATH = [shimDir, prevPath ?? '/usr/bin'].join(sep);
    try {
      const result = await executor.execute({
        identity: {
          operationClass: 'explicit_background',
          invocationId: 'inv-1',
          sessionId,
          turnId: 'turn-1',
        },
        workspaceRoot,
        command: 'echo probe',
        permissionExecutionPlan: plan,
        signal: new AbortController().signal,
      });

      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceRoot,
          permissionExecutionPlan: plan,
        }),
      );
      expect(resolvedPlans).toEqual([plan]);
      const observed = JSON.parse(result.text) as { path?: string; flag?: string };
      expect(observed.flag).toBe('from-attach');
      expect(observed.path?.split(sep)[0]).toBe(managedBin);
      expect(observed.path?.split(sep)).not.toContain(shimDir);
    } finally {
      process.env.PATH = prevPath;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'aligns hosted delete-guard decisions with foreground and background bash in real runtime composition (main vs task vs unattributed)',
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), 'bg-bash-prod-wiring-'));
      directories.push(dataDir);
      const workspaceDir = join(dataDir, 'workspace');
      await mkdir(workspaceDir, { recursive: true });
      ensureRmShim(dataDir);
      const shimDir = resolveRmShimDir(dataDir);

      const config = {
        dataDir,
        defaultModel: 'test/model',
        permissionMode: 'default',
        permission: { dangerousCommandGateEnabled: false },
        sandbox: {
          ...getSandboxConfigDefaults(),
          enabled: false,
        },
        provider: {
          test: {
            options: { apiKey: 'test-key', baseURL: 'https://provider.test/v1' },
            models: {
              model: { modalities: { input: ['text'], output: ['text'] } },
            },
          },
        },
      } as LocalRuntimeConfig;

      const host = await createLocalRuntimeHostV2ForTest({
        dataDir,
        runtimeOwnerKind: 'tui',
        capabilityProfile: 'cli',
        capabilities: { cliEmbedded: true },
        configGetter: () => config,
        defaultWorkspaceDir: workspaceDir,
        fetchImpl: async () => new Response(JSON.stringify({ error: 'offline test' }), { status: 503 }),
      });
      shutdowns.push(async () => {
        await host.apiHost.close().catch(() => undefined);
        await host.metricsClient.close().catch(() => undefined);
      });

      const conversation = host.apiHost.runtimeConversation!;
      const mainSession = await conversation.lifecycle.createSession({
        agentName: 'mavis',
        workspaceDir,
        sessionType: 'root',
        sessionKind: 'conversation',
      });
      const taskSession = await conversation.lifecycle.createSession({
        agentName: 'mavis',
        workspaceDir,
        sessionType: 'branch',
        sessionKind: 'task',
        parentSessionId: mainSession.sessionId,
      });

      const hosted = host.apiHost.createHostedAgentCapabilities();
      const mainDecision = await hosted.permissions.decisions.check({
        sessionId: mainSession.sessionId,
        agentName: 'mavis',
        toolName: 'bash',
        toolInput: { command: 'rm -rf ./tmp-build' },
      });
      const taskDecision = await hosted.permissions.decisions.check({
        sessionId: taskSession.sessionId,
        agentName: 'mavis',
        toolName: 'bash',
        toolInput: { command: 'rm -rf ./tmp-build' },
      });
      const unknownDecision = await hosted.permissions.decisions.check({
        sessionId: 'unknown-session-id',
        agentName: 'mavis',
        toolName: 'bash',
        toolInput: { command: 'rm -rf ./tmp-build' },
      });

      expect(mainDecision.behavior).toBe('allow');
      expect(mainDecision.executionPlan?.nativeDelete).toBe(true);
      expect(mainDecision.executionPlan?.transforms).toEqual([]);

      expect(taskDecision.executionPlan?.nativeDelete).toBe(false);
      expect(taskDecision.executionPlan?.effectiveInput?.command).toContain('mavis-trash');

      expect(unknownDecision.executionPlan?.nativeDelete).toBe(false);
      expect(unknownDecision.executionPlan?.effectiveInput?.command).toContain('mavis-trash');

      const readBashPath = async (
        session: typeof mainSession,
        plan: LocalPermissionExecutionPlan | undefined,
        runInBackground: boolean,
      ): Promise<string[]> => {
        const sources = await hosted.toolSources.resolve({
          session,
          turnId: `turn-${session.sessionId}-${runInBackground ? 'bg' : 'fg'}`,
          resourceAgentName: 'mavis',
          toolsDisabled: false,
          cuModeActive: false,
        });
        const bash = sources.nativeTools.find((tool) => tool.def.name === 'bash');
        expect(bash).toBeDefined();
        const rawInput = runInBackground
          ? { command: 'printf "%s" "$PATH"', run_in_background: true }
          : { command: 'printf "%s" "$PATH"' };
        const toolInput = plan ? withPermissionExecutionPlan(rawInput, plan) : rawInput;
        const result = await bash!.impl.execute(
          {
            sessionId: session.sessionId,
            turnId: `turn-${session.sessionId}-${runInBackground ? 'bg' : 'fg'}`,
            agentName: 'mavis',
            canConsumeBackgroundBashOutput: true,
          },
          toolInput,
        );
        if (!runInBackground) {
          return result.text.trim().split(':');
        }
        const taskId = (result.details as { task_id?: string } | undefined)?.task_id;
        expect(taskId).toBeTruthy();
        await vi.waitFor(
          async () => {
            const task = await host.apiHost.backgroundTaskService.get(taskId!);
            expect(task?.status).toBe('succeeded');
          },
          { timeout: 10_000 },
        );
        const output = await host.apiHost.backgroundTaskService.readOutput(taskId!);
        return output.content.trim().split(':');
      };

      const mainForegroundPath = await readBashPath(
        mainSession,
        mainDecision.executionPlan,
        false,
      );
      const mainBackgroundPath = await readBashPath(
        mainSession,
        mainDecision.executionPlan,
        true,
      );
      expect(mainForegroundPath).not.toContain(shimDir);
      expect(mainBackgroundPath).not.toContain(shimDir);

      const taskForegroundPath = await readBashPath(
        taskSession,
        taskDecision.executionPlan,
        false,
      );
      const taskBackgroundPath = await readBashPath(
        taskSession,
        taskDecision.executionPlan,
        true,
      );
      expect(taskForegroundPath).toContain(shimDir);
      expect(taskBackgroundPath).toContain(shimDir);

      // Unattributed background bash (no execution plan) must stay guarded.
      const unattributedBackgroundPath = await readBashPath(mainSession, undefined, true);
      expect(unattributedBackgroundPath).toContain(shimDir);
    },
    15_000,
  );
});
