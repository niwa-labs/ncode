/**
 * LocalGlobTool —— `glob` 工具的 desktop 实现（对应 cloud/cloud-glob.ts）：
 * host 中立的 CoreGlobTool（`../core-tools/glob-tool.ts`）绑定物理 fs 与内置
 * ripgrep 的薄包装。argv 组装等纯函数从原路径继续导出。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { bindTool } from '@mavis/agent-core/tools';

import { CoreGlobTool } from '../core-tools/glob-tool.js';
import type { CoreToolHost } from '../core-tools/ports.js';
import { LocalGlobToolDef } from './builtin-defs.js';
import { localCoreToolHost } from './local-core-tool-host.js';
import type { RunRgOptions } from './local-rg-runner.js';
import {
  PRIVATE_RUNTIME_ROOTS_CONTEXT_SYMBOL,
  buildPrivateRuntimeExcludeArgs,
  readContextPrivateRuntimeRoots,
  resolvePrivateRuntimeRoots,
} from './private-runtime-excludes.js';
import type { LocalRuntimeTool, LocalRuntimeToolContext } from './types.js';

export { buildGlobArgs, type GlobArgsInput, splitAbsoluteGlob } from '../core-tools/glob-tool.js';
export {
  PRIVATE_RUNTIME_ROOTS_CONTEXT_SYMBOL,
  buildPrivateRuntimeExcludeArgs,
  resolvePrivateRuntimeRoots,
  type PrivateRuntimeExcludeOptions,
} from './private-runtime-excludes.js';

export type LocalGlobToolOptions = Pick<
  RunRgOptions,
  'maxStdoutBytes' | 'timeoutMs' | 'killGraceMs'
> & {
  /** Private runtime root directories (e.g. active `dataDir`, `~/.minimax`) excluded from ancestor scans. */
  privateRuntimeRoots?: readonly string[];
};

function createGlobToolHost(
  getPrivateRuntimeRoots: () => readonly string[] | undefined,
): CoreToolHost {
  return {
    ...localCoreToolHost,
    runRg(args, cwd, options) {
      const excludeArgs = buildPrivateRuntimeExcludeArgs(cwd, getPrivateRuntimeRoots());
      return localCoreToolHost.runRg(
        excludeArgs.length > 0 ? [...args, ...excludeArgs] : args,
        cwd,
        options,
      );
    },
  };
}

@bindTool(LocalGlobToolDef)
export class LocalGlobTool extends CoreGlobTool<LocalRuntimeToolContext> {
  private readonly contextRootsStorage: AsyncLocalStorage<readonly string[] | undefined>;

  constructor(
    workspaceRoot: string,
    /** Runner overrides (byte cap / timeouts / privateRuntimeRoots). */
    options: LocalGlobToolOptions = {},
  ) {
    const { privateRuntimeRoots, ...rgOptions } = options;
    const contextRootsStorage = new AsyncLocalStorage<readonly string[] | undefined>();
    const host = createGlobToolHost(() => {
      const ctxRoots = contextRootsStorage.getStore();
      if (!ctxRoots) return privateRuntimeRoots;
      return privateRuntimeRoots ? [...privateRuntimeRoots, ...ctxRoots] : ctxRoots;
    });
    super(workspaceRoot, host, { rgOptions });
    this.contextRootsStorage = contextRootsStorage;
  }

  override execute(
    ctx: LocalRuntimeToolContext,
    input: Parameters<CoreGlobTool<LocalRuntimeToolContext>['execute']>[1],
    signal?: AbortSignal,
  ): ReturnType<CoreGlobTool<LocalRuntimeToolContext>['execute']> {
    const ctxRoots = readContextPrivateRuntimeRoots(ctx);
    if (!ctxRoots) return super.execute(ctx, input, signal);
    return this.contextRootsStorage.run(ctxRoots, () => super.execute(ctx, input, signal));
  }
}

/**
 * Wrap a `LocalRuntimeTool` (`grep` / `glob`) to thread host-resolved
 * `privateRuntimeRoots` (e.g. active `dataDir` + `~/.minimax`) into execution
 * without disturbing any outer coordinator guard wrapper.
 */
export function withPrivateRuntimeRoots(
  tool: LocalRuntimeTool,
  privateRuntimeRoots: readonly string[],
): LocalRuntimeTool {
  const roots = resolvePrivateRuntimeRoots(privateRuntimeRoots);
  return {
    ...tool,
    impl: {
      execute: (ctx, input, signal, onUpdate) =>
        tool.impl.execute(
          {
            ...ctx,
            [PRIVATE_RUNTIME_ROOTS_CONTEXT_SYMBOL]: roots,
          } as LocalRuntimeToolContext,
          input,
          signal,
          onUpdate,
        ),
    },
  };
}
