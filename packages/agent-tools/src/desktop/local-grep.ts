/**
 * LocalGrepTool —— `grep` 工具的 desktop 实现（对应 cloud/cloud-grep.ts）：
 * host 中立的 CoreGrepTool（`../core-tools/grep-tool.ts`）绑定物理 fs 与内置
 * ripgrep 的薄包装。argv 组装等纯函数从原路径继续导出。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { bindTool } from '@mavis/agent-core/tools';

import { CoreGrepTool } from '../core-tools/grep-tool.js';
import type { CoreToolHost } from '../core-tools/ports.js';
import { LocalGrepToolDef } from './builtin-defs.js';
import { localCoreToolHost } from './local-core-tool-host.js';
import type { RunRgOptions } from './local-rg-runner.js';
import {
  buildPrivateRuntimeExcludeArgs,
  readContextPrivateRuntimeRoots,
} from './private-runtime-excludes.js';
import type { LocalRuntimeToolContext } from './types.js';

export {
  buildGrepArgs,
  type GrepArgsInput,
  MAX_FILESIZE_FLAG,
  sortFilesByMtime,
} from '../core-tools/grep-tool.js';

export type LocalGrepToolOptions = Pick<
  RunRgOptions,
  'maxStdoutBytes' | 'timeoutMs' | 'killGraceMs'
> & {
  /** Private runtime root directories (e.g. active `dataDir`, `~/.minimax`) excluded from ancestor scans. */
  privateRuntimeRoots?: readonly string[];
};

function insertGrepExcludeArgs(args: readonly string[], excludeArgs: readonly string[]): string[] {
  if (excludeArgs.length === 0) return [...args];
  // `buildGrepArgs` appends `'--', pattern, searchPath` at the end.
  // Only apply private-root exclusions to directory searches (`searchPath === '.'`);
  // direct single-file grep targets are reviewed by fs-permission directly.
  if (args.length >= 3 && args[args.length - 3] === '--') {
    const searchPath = args[args.length - 1];
    if (searchPath !== '.') return [...args];
    const sepIdx = args.length - 3;
    return [...args.slice(0, sepIdx), ...excludeArgs, ...args.slice(sepIdx)];
  }
  return [...args, ...excludeArgs];
}

function createGrepToolHost(
  getPrivateRuntimeRoots: () => readonly string[] | undefined,
): CoreToolHost {
  return {
    ...localCoreToolHost,
    runRg(args, cwd, options) {
      const excludeArgs = buildPrivateRuntimeExcludeArgs(cwd, getPrivateRuntimeRoots());
      return localCoreToolHost.runRg(
        insertGrepExcludeArgs(args, excludeArgs),
        cwd,
        options,
      );
    },
  };
}

@bindTool(LocalGrepToolDef)
export class LocalGrepTool extends CoreGrepTool<LocalRuntimeToolContext> {
  private readonly contextRootsStorage: AsyncLocalStorage<readonly string[] | undefined>;

  constructor(
    workspaceRoot: string,
    /** Runner overrides (byte cap / timeouts / privateRuntimeRoots). */
    options: LocalGrepToolOptions = {},
  ) {
    const { privateRuntimeRoots, ...rgOptions } = options;
    const contextRootsStorage = new AsyncLocalStorage<readonly string[] | undefined>();
    const host = createGrepToolHost(() => {
      const ctxRoots = contextRootsStorage.getStore();
      if (!ctxRoots) return privateRuntimeRoots;
      return privateRuntimeRoots ? [...privateRuntimeRoots, ...ctxRoots] : ctxRoots;
    });
    super(workspaceRoot, host, { rgOptions });
    this.contextRootsStorage = contextRootsStorage;
  }

  override execute(
    ctx: LocalRuntimeToolContext,
    input: Parameters<CoreGrepTool<LocalRuntimeToolContext>['execute']>[1],
    signal?: AbortSignal,
  ): ReturnType<CoreGrepTool<LocalRuntimeToolContext>['execute']> {
    const ctxRoots = readContextPrivateRuntimeRoots(ctx);
    if (!ctxRoots) return super.execute(ctx, input, signal);
    return this.contextRootsStorage.run(ctxRoots, () => super.execute(ctx, input, signal));
  }
}
