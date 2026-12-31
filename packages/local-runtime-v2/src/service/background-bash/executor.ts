import path from 'node:path';
import {
  createBashTool,
  createShellOutputDecoder,
  type BashOperations,
} from '@earendil-works/pi-coding-agent/tools';
import { createBashEnvSpawnHook } from '@mavis/agent-core/bash-subprocess-env';
import {
  localBashResultFromError,
  localBashResultFromPi,
  DESKTOP_BASH_PREVIEW_BYTES,
  resolveLocalBashShell,
  type LocalSandboxBashOperationsFactory,
  type LocalBashEnvPolicySource,
  resolvePermissionBashEnvPolicy,
} from '@mavis/agent-tools/desktop';
import { isFlightRecorderEnabled, recordFlightEvent } from '@mavis/logging';

import { overlaySessionToolEnv, readSessionToolEnv } from '../turn-system/session-tool-env.js';
import type { LocalBackgroundBashExecutor } from './contracts.js';

export function createLocalBackgroundBashExecutor(
  operationsFactory: LocalSandboxBashOperationsFactory,
  /**
   * Supplied by the runtime so background bash inherits the same PATH shims as
   * the foreground tool. REQUIRED: every caller names its policy explicitly —
   * tests pass `{ mode: 'off' }`.
   */
  envPolicy: LocalBashEnvPolicySource,
): LocalBackgroundBashExecutor {
  return {
    async execute(input) {
      // Same env sanitizer as the foreground LocalBashTool and the
      // pi-turn-runner fallback — the background path must not become a side
      // door around the boundary strip (bash-tool-optimization.md §2.2).
      // Embedded local hosts opt into a shared IPC guardian because SIGKILL
      // cannot run JS cleanup; cloud keeps its sandbox-owned lifecycle.
      // The operations path owns the callback: `running` may only be persisted
      // once Sandbox admission and wrapping succeeded, never before them.
      const localOperations = operationsFactory.create({
        identity: input.identity,
        workspaceRoot: input.workspaceRoot,
        ...(input.permissionExecutionPlan
          ? { permissionExecutionPlan: input.permissionExecutionPlan }
          : {}),
        ...(input.onPreflightComplete ? { onPreflightComplete: input.onPreflightComplete } : {}),
      });
      const decoders = {
        stdout: createShellOutputDecoder(),
        stderr: createShellOutputDecoder(),
        combined: createShellOutputDecoder(),
      };
      const operations: BashOperations = {
        separatesOutputStreams: localOperations.separatesOutputStreams,
        exec: (command, cwd, options) =>
          localOperations.exec(command, cwd, {
            ...options,
            onProcessEvent: (event) => {
              options.onProcessEvent?.(event);
              if (
                event.type === 'timer_started' &&
                event.atMs !== undefined &&
                input.timeout !== undefined
              ) {
                input.onDetails?.({
                  timing: {
                    commandTimerStartedAt: event.atMs,
                    commandDeadlineAt: event.atMs + input.timeout * 1000,
                  },
                });
              }
            },
            onData: (data, stream) => {
              options.onData(data, stream);
              input.onOutput?.(decoders[stream ?? 'combined'].write(data), data.length);
            },
          }),
      };
      let envSanitized: string[] = [];
      const toolEnv = input.identity.sessionId
        ? readSessionToolEnv(input.identity.sessionId)
        : undefined;
      const sanitizeSpawn = createBashEnvSpawnHook(
        () =>
          resolvePermissionBashEnvPolicy(
            envPolicy,
            input.permissionExecutionPlan,
            input.identity.sessionId,
          ),
        (removed) => {
          envSanitized = removed;
          if (removed.length > 0) input.onDetails?.({ envSanitized: removed });
        },
      );
      const effectiveCwd = input.workdir ?? input.workspaceRoot;
      const tool = createBashTool(effectiveCwd, {
        output: {
          strategy: 'head_tail',
          maxBytes: DESKTOP_BASH_PREVIEW_BYTES,
          maxLines: Number.MAX_SAFE_INTEGER,
          persistOutput: false,
        },
        operations,
        spawnHook: (spawnContext) => {
          const next = sanitizeSpawn(overlaySessionToolEnv(spawnContext, toolEnv));
          if (isFlightRecorderEnabled()) {
            const pathHead = extractPathHead(next.env);
            const rmShimEnabled = pathHead.some(
              (entry) => path.basename(entry).toLowerCase() === 'shims',
            );
            const shell = resolveLocalBashShell();
            const shellFamily =
              shell === 'bash' || shell === 'sh'
                ? 'posix'
                : shell === 'pwsh' || shell === 'powershell'
                  ? 'powershell'
                  : shell;
            recordFlightEvent(
              'bash.spawn',
              {
                background: input.identity.operationClass === 'explicit_background',
                shellFamily,
                rmShimEnabled,
                ...(input.permissionExecutionPlan?.nativeDelete !== undefined
                  ? { nativeDelete: input.permissionExecutionPlan.nativeDelete }
                  : {}),
                pathHead,
                rewritten: Boolean(input.permissionExecutionPlan?.transforms?.length),
              },
              {
                ...(input.identity.sessionId ? { sessionId: input.identity.sessionId } : {}),
                ...(input.identity.turnId ? { turnId: input.identity.turnId } : {}),
              },
            );
          }
          return next;
        },
      });
      try {
        const result = localBashResultFromPi(
          await tool.execute('', { command: input.command, timeout: input.timeout }, input.signal),
        );
        return {
          ...result,
          details: { ...result.details, ...(envSanitized.length > 0 ? { envSanitized } : {}) },
        };
      } catch (error) {
        const result = localBashResultFromError(error, input.signal);
        return {
          ...result,
          details: { ...result.details, ...(envSanitized.length > 0 ? { envSanitized } : {}) },
        };
      } finally {
        input.onOutput?.(decoders.stdout.end(), 0);
        input.onOutput?.(decoders.stderr.end(), 0);
        input.onOutput?.(decoders.combined.end(), 0);
      }
    },
  };
}

function extractPathHead(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? '';
  if (!raw) return [];
  return raw.split(path.delimiter).filter(Boolean).slice(0, 3);
}
