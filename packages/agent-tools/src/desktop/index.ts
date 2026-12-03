import { toRuntimeTool } from '@mavis/agent-core/tools';
import type { LocalBashEnvPolicySource } from './permission-execution.js';

import type { ToolOutputSpill } from '../truncation/spill.js';
import { LocalAskUserTool } from '../ask-user/local-ask-user.js';
import { LocalFeatureEnableTool } from '../ask-user/local-feature-enable.js';
import {
  LocalBashTool,
  LocalEditTool,
  LocalReadTool,
  LocalWriteTool,
  type WriteGuardCheckObserver,
} from './local-pi-tools.js';
import type { LocalHostTrashRuntime } from './host-trash-executor.js';
import { LocalGlobTool } from './local-glob.js';
import { LocalGrepTool } from './local-grep.js';
import { LocalSkillTool } from './local-skill.js';
import { LocalMavisTool } from './local-mavis.js';
import { LocalMemoryTool } from './local-memory.js';
import { LocalCodeReviewTool } from './local-code-review.js';
import {
  LocalTaskOutputTool,
  LocalTaskQueryTool,
  LocalTaskStopTool,
} from './local-task-control.js';
import { LocalTaskTool } from './local-task.js';
import {
  LOCAL_TASK_OUTPUT_TOOL_DESCRIPTION_NON_REACTIVE,
  LOCAL_TASK_TOOL_DESCRIPTION_NON_REACTIVE,
} from './builtin-defs.js';
import { LocalTaskAppendTool } from './local-task-append.js';
import { LocalTodoWriteTool } from './local-todowrite.js';
import { LocalWebFetchTool } from './local-webfetch.js';
import { LocalWebSearchTool } from './local-web-search.js';
import { LocalWebsiteDeployTool } from './local-website-deploy.js';
import type {
  LocalAskUserAdapter,
  LocalBashAdapter,
  LocalRuntimeTool,
  LocalSkillReader,
  LocalTaskAdapter,
  LocalTaskAppendAdapter,
  LocalTaskControlAdapter,
  LocalTodoEventSink,
  LocalWebFetchAdapter,
  LocalWebSearchAdapter,
  LocalWebsiteDeployAdapter,
  LocalMemoryAdapter,
  LocalCodeReviewAdapter,
  LocalMavisAgentAdapter,
  LocalMavisCronAdapter,
  LocalMavisMcpAdapter,
  LocalMavisSessionAdapter,
  LocalSandboxBashOperationsFactory,
} from './types.js';

export * from './builtin-defs.js';
export * from './canonical-tool-policy.js';
export * from '../ask-user/local-ask-user.js';
export * from '../ask-user/local-feature-enable.js';
export * from './local-browser.js';
export * from './local-browser-observe.js';
export * from './local-browser-program.js';
export * from './desktop-tool-result.js';
export * from './local-pi-tools.js';
export * from './local-bash-result.js';
export * from './local-bash-timing.js';
export * from './local-bash-input.js';
export * from './local-bash-contract.js';
export { executeLocalHostTrashIfRequested } from './host-trash-executor.js';
export type { LocalHostTrashRuntime } from './host-trash-executor.js';
export * from './local-glob.js';
export * from './local-grep.js';
export * from './local-rg-runner.js';
export * from './local-skill.js';
export * from './local-mavis.js';
export * from './local-mavis-commands.js';
export * from './local-mavis-cron-adapter.js';
export * from './local-memory.js';
export * from './local-code-review.js';
export * from './local-task-control.js';
export * from './local-task.js';
export * from './local-task-append.js';
export * from './saved-ptc-scripts.js';
export * from './ptc-script-roots.js';
export * from './ptc-script-save.js';
export * from './ptc-script-catalog.js';
export * from './ptc-script-text.js';
export * from './task-verification.js';
export * from './local-todowrite.js';
export * from './ptc-scripts.js';
export {
  PTC_SCRIPT_CATALOG_MAX_ENTRIES,
  PTC_SCRIPT_DESCRIPTION_PREFIX,
  renderPtcScriptCatalog,
  type PtcScriptCatalogEntry,
  type PtcScriptRoots,
  type PtcSkillRootInput,
} from './ptc-scripts.js';
export * from './local-webfetch.js';
export * from './local-web-search.js';
export * from './local-website-deploy.js';
export * from './matrix-client.js';
export * from './managed-routing.js';
export * from './matrix-env.js';
export * from './matrix-media-client.js';
export * from './matrix-mcp-server.js';
export * from './matrix-tools.js';
export * from './types.js';
export * from './subagent-roles.js';
export * from '../shared/web-search.js';
export * from '../truncation/index.js';
export {
  DEFAULT_BROAD_FILE_EXCLUDES,
  DEFAULT_SCAN_DIRECTORY_NAMES,
  isDefaultBroadFileExcluded,
  isDefaultScanNoisePath,
} from '../shared/rg-scan-policy.js';
export { isSensitiveSearchPath, isSensitiveSearchRoot } from './local-sensitive.js';

export interface LocalToolRegistryDeps {
  workspaceRoot: string;
  writeGuardCheckObserver?: WriteGuardCheckObserver;
  skillReader?: LocalSkillReader;
  todoEventSink?: LocalTodoEventSink;
  askUserAdapter?: LocalAskUserAdapter;
  bashAdapter?: LocalBashAdapter;
  sandboxOperationsFactory?: LocalSandboxBashOperationsFactory;
  hostTrashRuntime?: LocalHostTrashRuntime;
  /**
   * Layer B env sanitize policy for bash subprocesses (Layer A boundary strip
   * is always on). REQUIRED so every assembly names its policy explicitly —
   * production passes `resolveAgentBashEnvPolicy(dataDir)` (rm-shim PATH +
   * spawn preflight); tests typically pass `{ mode: 'off' }`. See
   * design/tools-optimize/bash-tool-optimization.md.
   */
  bashEnvPolicy: LocalBashEnvPolicySource;
  webFetchAdapter?: LocalWebFetchAdapter;
  webSearchAdapter?: LocalWebSearchAdapter;
  taskAdapter?: LocalTaskAdapter;
  taskAppendAdapter?: LocalTaskAppendAdapter;
  taskControlAdapter?: LocalTaskControlAdapter;
  websiteDeployAdapter?: LocalWebsiteDeployAdapter;
  memoryAdapter?: LocalMemoryAdapter;
  codeReviewAdapter?: LocalCodeReviewAdapter;
  mavisAgentAdapter?: LocalMavisAgentAdapter;
  mavisCronAdapter?: LocalMavisCronAdapter;
  mavisMcpAdapter?: LocalMavisMcpAdapter;
  mavisSessionAdapter?: LocalMavisSessionAdapter;
  /**
   * Whether this runtime releases foreground task waits on owner input (the
   * native task-wait binding of verdict 09 §1.4). Default (undefined) keeps
   * the legacy reactive description; `false` swaps the task description to the
   * honest non-reactive contract (§5.4 №19: JSONL/legacy backends must not
   * promise release). There is no `true`-only surface: runtimes with the
   * binding use the default description.
   */
  taskToolReactive?: boolean;
  /**
   * Optional full-output spill hook for truncated tool results (bash complete
   * output, oversized skill content). The CAS-backed implementation arrives
   * separately; without it tools keep their local persistence fallback.
   */
  toolOutputSpill?: ToolOutputSpill;
}

export function buildLocalToolRegistry(deps: LocalToolRegistryDeps): Map<string, LocalRuntimeTool> {
  const tools: LocalRuntimeTool[] = [
    toRuntimeTool(new LocalReadTool(deps.workspaceRoot)),
    toRuntimeTool(new LocalWriteTool(deps.workspaceRoot, deps.writeGuardCheckObserver)),
    toRuntimeTool(new LocalEditTool(deps.workspaceRoot)),
    toRuntimeTool(
      new LocalBashTool(
        deps.workspaceRoot,
        deps.bashAdapter,
        deps.bashEnvPolicy,
        deps.hostTrashRuntime,
        deps.sandboxOperationsFactory,
        deps.toolOutputSpill,
      ),
    ),
    toRuntimeTool(new LocalGrepTool(deps.workspaceRoot)),
    toRuntimeTool(new LocalGlobTool(deps.workspaceRoot)),
    toRuntimeTool(new LocalTodoWriteTool(deps.todoEventSink)),
  ];
  if (deps.skillReader) {
    tools.push(toRuntimeTool(new LocalSkillTool(deps.skillReader, deps.toolOutputSpill)));
  }
  if (deps.memoryAdapter) {
    tools.push(toRuntimeTool(new LocalMemoryTool(deps.memoryAdapter)));
  }
  if (deps.codeReviewAdapter) {
    tools.push(toRuntimeTool(new LocalCodeReviewTool(deps.codeReviewAdapter)));
  }
  if (deps.mavisAgentAdapter) {
    tools.push(
      toRuntimeTool(
        new LocalMavisTool(
          deps.mavisAgentAdapter,
          deps.mavisCronAdapter,
          deps.mavisSessionAdapter,
          deps.mavisMcpAdapter,
        ),
      ),
    );
  }
  if (deps.askUserAdapter) {
    tools.push(toRuntimeTool(new LocalAskUserTool(deps.askUserAdapter)));
    tools.push(toRuntimeTool(new LocalFeatureEnableTool(deps.askUserAdapter)));
  }
  if (deps.webFetchAdapter) {
    tools.push(toRuntimeTool(new LocalWebFetchTool(deps.webFetchAdapter)));
  }
  if (deps.webSearchAdapter) {
    tools.push(toRuntimeTool(new LocalWebSearchTool(deps.webSearchAdapter)));
  }
  if (deps.taskAdapter) {
    const taskTool = toRuntimeTool(new LocalTaskTool(deps.taskAdapter));
    tools.push(
      deps.taskToolReactive === false
        ? { ...taskTool, def: { ...taskTool.def, description: LOCAL_TASK_TOOL_DESCRIPTION_NON_REACTIVE } }
        : taskTool,
    );
  }
  if (deps.taskAppendAdapter) {
    tools.push(toRuntimeTool(new LocalTaskAppendTool(deps.taskAppendAdapter)));
  }
  if (deps.taskControlAdapter) {
    const taskOutputTool = toRuntimeTool(new LocalTaskOutputTool(deps.taskControlAdapter));
    tools.push(
      toRuntimeTool(new LocalTaskQueryTool(deps.taskControlAdapter)),
      // The owner-input early release of a bounded wait is a capability of the
      // native task-wait binding (§5.4 №19): a non-reactive runtime keeps the
      // full-wait description instead of promising a release it cannot do.
      deps.taskToolReactive === false
        ? {
            ...taskOutputTool,
            def: { ...taskOutputTool.def, description: LOCAL_TASK_OUTPUT_TOOL_DESCRIPTION_NON_REACTIVE },
          }
        : taskOutputTool,
      toRuntimeTool(new LocalTaskStopTool(deps.taskControlAdapter)),
    );
  }
  if (deps.websiteDeployAdapter) {
    tools.push(
      toRuntimeTool(new LocalWebsiteDeployTool(deps.websiteDeployAdapter, deps.workspaceRoot)),
    );
  }

  const map = new Map<string, LocalRuntimeTool>();
  for (const tool of tools) {
    if (map.has(tool.def.name)) {
      throw new Error(`buildLocalToolRegistry: duplicate tool name '${tool.def.name}'`);
    }
    map.set(tool.def.name, tool);
  }
  return map;
}

export {
  CloudSessionReader,
  CloudSessionReadError,
  type CloudSessionReaderOptions,
} from './cloud-session-reader.js';
export {
  DESKTOP_BASH_PREVIEW_BYTES,
  DESKTOP_BASH_MAX_OUTPUT_BYTES,
  DESKTOP_BASH_MAX_PENDING_OUTPUT_BYTES,
  PTC_CHILD_FULL_OUTPUT_MAX_BYTES,
} from './output-limit.js';
