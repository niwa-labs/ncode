import path from 'node:path';
import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';

import type {
  FrozenPluginAgentSource,
  SessionAgentDefinition,
} from '../../../../session-system/index.js';
import {
  pluginAgentKey,
  type AgentHostTurnCapabilityLifecycle,
  type AgentHostTurnPluginAgent,
  type AgentHostTurnSkillCapability,
} from '../../assembly/turn-capability-lifecycle.js';

/** Maximum parent/side-chat hops walked when collecting Session readable grants. */
export const MAX_LINEAGE_DEPTH = 8;

const BACKGROUND_TASK_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export interface SessionReadableGrantLineageNode {
  readonly workspaceDir?: string | null;
  readonly parentSessionId?: string | null;
  readonly sideChatOrigin?: {
    readonly mainSessionId?: string | null;
  } | null;
}

export interface SessionReadableGrantSubject {
  readonly sessionId: string;
  /** The Session's recorded working directory, when known. */
  readonly workspaceDir?: string;
}

export interface SessionReadableGrantSource {
  readonly kind: string;
  resolve(
    lineage: readonly string[],
    subject?: SessionReadableGrantSubject,
  ): Promise<readonly string[]> | readonly string[];
}

export interface SessionReadableGrantResolverOptions {
  readonly loadSession: (
    sessionId: string,
  ) => Promise<SessionReadableGrantLineageNode | null | undefined>;
  readonly sources: readonly SessionReadableGrantSource[];
  readonly logger?: PiTurnRunnerLogger;
}

/**
 * Resolves host-trusted readable paths inside the private runtime root for the
 * active Session and its ancestor/main-chat lineage. Source failures fail open
 * to an empty grant list so a transient lookup error never blocks a tool call.
 */
export function createSessionReadableGrantResolver(
  options: SessionReadableGrantResolverOptions,
): (sessionId: string) => Promise<readonly string[]> {
  return async (sessionId: string): Promise<readonly string[]> => {
    const startId = sessionId.trim();
    if (!startId || options.sources.length === 0) return [];
    const { lineage, workspaceDir } = await collectSessionLineage(
      startId,
      options.loadSession,
      options.logger,
    );
    const subject: SessionReadableGrantSubject = {
      sessionId: startId,
      ...(workspaceDir ? { workspaceDir } : {}),
    };
    const results = await Promise.all(
      options.sources.map(async (source) => {
        try {
          return await source.resolve(lineage, subject);
        } catch (error) {
          options.logger?.warn?.(
            {
              session_id: startId,
              source: source.kind,
              error: describeGrantError(error),
            },
            'permission.session_readable_grant_source_failed',
          );
          return [];
        }
      }),
    );
    const granted = new Set<string>();
    for (const paths of results) {
      for (const candidate of paths) {
        const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
        if (trimmed) granted.add(trimmed);
      }
    }
    return [...granted];
  };
}

/** Grants read access to each captured plugin skill's directory (`dirname(location)`). */
export function pluginSkillsGrantSource(options: {
  readonly capturedSkills: (
    sessionId: string,
  ) => readonly Pick<AgentHostTurnSkillCapability, 'location'>[];
}): SessionReadableGrantSource {
  return {
    kind: 'plugin-skills',
    resolve: (lineage) => {
      const dirs: string[] = [];
      for (const sessionId of lineage) {
        for (const skill of options.capturedSkills(sessionId)) {
          const location = typeof skill.location === 'string' ? skill.location.trim() : '';
          if (location) dirs.push(path.dirname(location));
        }
      }
      return dirs;
    },
  };
}

/**
 * Grants read access to a loaded plugin agent's package root when a Session in
 * the lineage is bound to that plugin agent by both normalized `scopedName` and
 * `packageDigest`.
 */
export function pluginAgentPackageGrantSource(options: {
  readonly capturedAgents: (
    sessionId: string,
  ) => readonly Pick<AgentHostTurnPluginAgent, 'scopedName' | 'packageDigest' | 'pluginRoot'>[];
  readonly pluginAgentOf: (
    sessionId: string,
  ) =>
    | Promise<Pick<FrozenPluginAgentSource, 'scopedName' | 'packageDigest'> | undefined>
    | Pick<FrozenPluginAgentSource, 'scopedName' | 'packageDigest'>
    | undefined;
}): SessionReadableGrantSource {
  return {
    kind: 'plugin-agent-package',
    resolve: async (lineage) => {
      const agents = lineage.flatMap((sessionId) => options.capturedAgents(sessionId));
      if (agents.length === 0) return [];
      const roots: string[] = [];
      for (const sessionId of lineage) {
        const matching = await options.pluginAgentOf(sessionId);
        if (!matching) continue;
        const matchingKey = pluginAgentKey(matching.scopedName);
        for (const agent of agents) {
          if (
            pluginAgentKey(agent.scopedName) === matchingKey &&
            agent.packageDigest === matching.packageDigest
          ) {
            const pluginRoot =
              typeof agent.pluginRoot === 'string' ? agent.pluginRoot.trim() : '';
            if (pluginRoot) roots.push(pluginRoot);
          }
        }
      }
      return roots;
    },
  };
}

/** Builds the plugin-backed readable grant sources from the active turn capability lease. */
export function createPluginReadableGrantSources(
  turnCapabilities: Pick<AgentHostTurnCapabilityLifecycle, 'capturedCapabilities'> | undefined,
  options: {
    readonly getSessionAgentDefinition: (
      sessionId: string,
    ) => Promise<SessionAgentDefinition | undefined>;
  },
): readonly SessionReadableGrantSource[] {
  if (!turnCapabilities) return [];
  return [
    pluginSkillsGrantSource({
      capturedSkills: (sessionId) =>
        turnCapabilities.capturedCapabilities(sessionId).flatMap((view) => view.skills),
    }),
    pluginAgentPackageGrantSource({
      capturedAgents: (sessionId) =>
        turnCapabilities.capturedCapabilities(sessionId).flatMap((view) => view.agents ?? []),
      pluginAgentOf: async (sessionId) => {
        const record = await options.getSessionAgentDefinition(sessionId);
        return record?.definition.definitionVersion === 2
          ? record.definition.pluginSource
          : undefined;
      },
    }),
  ];
}

/**
 * Exact `<dataDir>/background-tasks/<taskId>/output.log` files owned by
 * Sessions in the active lineage (both managed foreground bash spills and
 * explicit background tasks). Never grants the `background-tasks/` directory,
 * sibling files, or tasks owned by unrelated Sessions.
 */
export function backgroundTaskOutputGrantSource(input: {
  readonly dataDir: () => string;
  readonly listTaskIds: (
    ownerSessionId: string,
  ) => Promise<readonly string[]> | readonly string[];
  readonly platform?: NodeJS.Platform;
}): SessionReadableGrantSource {
  return {
    kind: 'background-task-outputs',
    resolve: async (lineage) => {
      const rawDataDir = input.dataDir().trim();
      if (!rawDataDir || lineage.length === 0) return [];
      const pathApi = (input.platform ?? process.platform) === 'win32' ? path.win32 : path.posix;
      if (!pathApi.isAbsolute(rawDataDir)) return [];
      const resolvedDataDir = pathApi.resolve(rawDataDir);
      const perSession = await Promise.all(
        lineage.map((sessionId) => input.listTaskIds(sessionId)),
      );
      const paths: string[] = [];
      for (const taskIds of perSession) {
        for (const rawId of taskIds) {
          const taskId = typeof rawId === 'string' ? rawId.trim() : '';
          if (!taskId || !BACKGROUND_TASK_ID_PATTERN.test(taskId)) continue;
          paths.push(pathApi.join(resolvedDataDir, 'background-tasks', taskId, 'output.log'));
        }
      }
      return paths;
    },
  };
}

/** The Session's externalized oversized tool results (read back by the Agent). */
export function toolOutputGrantSource(input: {
  readonly readableDirectory: (sessionId: string) => Promise<string | undefined>;
}): SessionReadableGrantSource {
  return {
    kind: 'tool-outputs',
    resolve: async (lineage) => {
      const sessionId = lineage[0];
      if (!sessionId) return [];
      const directory = await input.readableDirectory(sessionId);
      return directory ? [directory] : [];
    },
  };
}

/** Compaction tells the Agent to read the full history it replaced. */
export function compactionSnapshotGrantSource(input: {
  readonly inspectSnapshotsDirectory: (sessionId: string) => Promise<string | undefined>;
}): SessionReadableGrantSource {
  return {
    kind: 'compaction-snapshots',
    resolve: async (lineage) => {
      const sessionId = lineage[0];
      if (!sessionId) return [];
      const directory = await input.inspectSnapshotsDirectory(sessionId);
      return directory ? [directory] : [];
    },
  };
}

/**
 * The Session's working directory when the runtime allocated it inside its
 * own data directory: the per-Session default `sessions/<id>/workspace`, the
 * runtime-wide `workspace` used by cron / IM Sessions, or an Agent's internal
 * `agents/<name>/workspace`. Only these runtime-allocated shapes qualify.
 */
export function runtimeWorkspaceGrantSource(input: {
  readonly dataDir: () => string;
  readonly platform?: NodeJS.Platform;
}): SessionReadableGrantSource {
  return {
    kind: 'session-workspace',
    resolve: (_lineage, subject) => {
      const workspaceDir = subject?.workspaceDir;
      return workspaceDir &&
        isRuntimeAllocatedWorkspace(workspaceDir, input.dataDir(), input.platform ?? process.platform)
        ? [workspaceDir]
        : [];
    },
  };
}

async function collectSessionLineage(
  startId: string,
  loadSession: SessionReadableGrantResolverOptions['loadSession'],
  logger?: PiTurnRunnerLogger,
): Promise<{ readonly lineage: readonly string[]; readonly workspaceDir?: string }> {
  const lineage: string[] = [];
  let workspaceDir: string | undefined;
  const visited = new Set<string>([startId]);
  const queue: Array<{ readonly sessionId: string; readonly depth: number }> = [
    { sessionId: startId, depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    lineage.push(current.sessionId);
    if (current.depth >= MAX_LINEAGE_DEPTH) continue;
    let session: SessionReadableGrantLineageNode | null | undefined;
    try {
      session = await loadSession(current.sessionId);
    } catch (error) {
      logger?.warn?.(
        {
          session_id: current.sessionId,
          error: describeGrantError(error),
        },
        'permission.session_readable_grant_lineage_load_failed',
      );
      continue;
    }
    if (!session) continue;
    if (current.depth === 0 && typeof session.workspaceDir === 'string') {
      const trimmedWorkspace = session.workspaceDir.trim();
      if (trimmedWorkspace) workspaceDir = trimmedWorkspace;
    }
    for (const candidate of [session.parentSessionId, session.sideChatOrigin?.mainSessionId]) {
      const nextId = typeof candidate === 'string' ? candidate.trim() : '';
      if (!nextId || visited.has(nextId)) continue;
      visited.add(nextId);
      queue.push({ sessionId: nextId, depth: current.depth + 1 });
    }
  }
  return {
    lineage,
    ...(workspaceDir ? { workspaceDir } : {}),
  };
}

function isRuntimeAllocatedWorkspace(
  workspaceDir: string,
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const parts = relativeSegments(workspaceDir, dataDir, platform);
  if (!parts) return false;
  const shape = parts.map((part) => (platform === 'win32' ? part.toLowerCase() : part));
  if (shape.length === 1) return shape[0] === 'workspace';
  return (
    shape.length === 3 &&
    (shape[0] === 'sessions' || shape[0] === 'agents') &&
    shape[2] === 'workspace'
  );
}

/** Segments of `target` strictly below `root`, or `undefined` when it is not below it. */
function relativeSegments(
  target: string,
  root: string,
  platform: NodeJS.Platform,
): string[] | undefined {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(target) || !pathApi.isAbsolute(root)) return undefined;
  const relative = pathApi.relative(pathApi.resolve(root), pathApi.resolve(target));
  if (!relative || relative.startsWith('..') || pathApi.isAbsolute(relative)) return undefined;
  return relative.split(pathApi.sep);
}

function describeGrantError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1_024);
}
