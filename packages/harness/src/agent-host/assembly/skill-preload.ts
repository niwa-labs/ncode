import type { RuntimeTool } from '@mavis/agent-core/tools';

import type { LocalTurnAgentProfileFacts } from './local-turn-tool-catalog.js';
import type {
  SkillPreloadReceipts,
  SkillPreloadReceiptsLogger,
} from './skill-preload-receipts.js';

export type SkillPreloadTrigger = 'first_turn' | 'receipt_missing';

export type SkillPreloadSkipReason = 'reader_unavailable' | 'not_found' | 'read_failed';

export interface SkillPreloadReadResult {
  readonly content: string;
  readonly location?: string;
}

export type SkillPreloadReader = (
  name: string,
) => Promise<SkillPreloadReadResult | undefined>;

export interface SkillPreloadPlan {
  readonly names: readonly string[];
  readonly trigger: SkillPreloadTrigger;
}

export interface PlanSkillPreloadInput {
  readonly sessionId: string;
  readonly sessionFirstTurn: boolean;
  readonly sendsUserMessage?: boolean;
  readonly agentProfile?: LocalTurnAgentProfileFacts;
  readonly tools: readonly RuntimeTool[];
  readonly receipts: SkillPreloadReceipts;
  /** Optional hook returning capability-owned skill names for active tools. */
  readonly resolveCapabilityOwnedSkills?: (
    tools: readonly RuntimeTool[],
  ) => readonly string[];
}

export interface RenderPreloadedSkillsInput {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly agentName?: string;
  readonly names?: readonly string[];
  readonly trigger: SkillPreloadTrigger;
  readonly readSkill?: SkillPreloadReader;
  readonly receipts: SkillPreloadReceipts;
  readonly tools?: readonly RuntimeTool[];
  readonly formatBuiltinToolHint?: (
    skillName: string,
    tools: readonly RuntimeTool[],
  ) => string | undefined;
  readonly logger?: SkillPreloadReceiptsLogger;
}

type SkillReadOutcome =
  | { readonly kind: 'loaded'; readonly name: string; readonly text: string }
  | { readonly kind: 'skipped'; readonly name: string; readonly reason: SkillPreloadSkipReason };

/** Maps active runtime tool names to capability-owned built-in skills. */
const CAPABILITY_OWNED_SKILL_BY_TOOL: ReadonlyArray<{
  readonly skill: string;
  readonly matches: (toolName: string) => boolean;
}> = [
  { skill: 'control-in-app-browser', matches: (name) => name === 'browser' || name.startsWith('browser_') },
  { skill: 'cu-desktop', matches: (name) => name.startsWith('computer_') || name.startsWith('desktop_') },
  { skill: 'mavis', matches: (name) => name === 'mavis' },
];

export function resolveActiveCapabilityOwnedSkills(tools: readonly RuntimeTool[]): string[] {
  const toolNames = tools.map((tool) => tool.def.name);
  const owned: string[] = [];
  for (const entry of CAPABILITY_OWNED_SKILL_BY_TOOL) {
    if (toolNames.some(entry.matches)) owned.push(entry.skill);
  }
  return owned;
}

export function planSkillPreload(input: PlanSkillPreloadInput): SkillPreloadPlan | undefined {
  if (input.sendsUserMessage === false) return undefined;
  const isBuiltin = input.agentProfile?.trustedBuiltin === true;
  const owned = isBuiltin
    ? (input.resolveCapabilityOwnedSkills ?? resolveActiveCapabilityOwnedSkills)(input.tools)
    : [];
  const configured = input.agentProfile?.configSelection?.skills ?? [];
  const names = deduplicateSkillNames([...configured, ...owned]);
  if (names.length === 0) return undefined;

  if (input.sessionFirstTurn) {
    return { names, trigger: 'first_turn' };
  }

  if (isBuiltin && owned.some((name) => isUnloadedForPreload(input.receipts, input.sessionId, name))) {
    const missing = names.filter((name) =>
      isUnloadedForPreload(input.receipts, input.sessionId, name),
    );
    if (missing.length > 0) {
      return { names: missing, trigger: 'receipt_missing' };
    }
  }
  return undefined;
}

export async function renderPreloadedSkills(
  input: RenderPreloadedSkillsInput,
): Promise<string> {
  const requestedNames = deduplicateSkillNames(input.names ?? []);
  if (requestedNames.length === 0) return '';

  const results = await Promise.all(
    requestedNames.map((name) => readSkillForPreload(input.readSkill, name)),
  );
  const loaded = results.filter(
    (entry): entry is Extract<SkillReadOutcome, { kind: 'loaded' }> => entry.kind === 'loaded',
  );
  const newlyLoadedNames = loaded
    .map(({ name }) => name)
    .filter((name) => !input.receipts.hasLoaded(input.sessionId, name));

  const rendered =
    loaded.length === 0
      ? ''
      : [
          [
            '<system-reminder>',
            `This conversation preloads these skills: ${loaded.map(({ name }) => name).join(', ')}. Their full instructions follow. Apply them when relevant; do not load them again with the skill tool.`,
            '</system-reminder>',
          ].join('\n'),
          ...loaded.map(({ name, text }) => {
            input.receipts.markLoaded(input.sessionId, name);
            const hint =
              input.tools && input.formatBuiltinToolHint
                ? input.formatBuiltinToolHint(name, input.tools)
                : undefined;
            const body = hint ? `${text}\n\n${hint}` : text;
            return [`<preloaded-skill name="${escapeAttribute(name)}">`, body, '</preloaded-skill>'].join(
              '\n',
            );
          }),
        ].join('\n\n');

  if (input.turnId && newlyLoadedNames.length > 0) {
    input.receipts.recordPreloadReceipts(input.sessionId, input.turnId, newlyLoadedNames);
  }
  for (const outcome of results) {
    if (outcome.kind === 'skipped') {
      input.receipts.markPreloadFailed(input.sessionId, outcome.name);
    }
  }

  emitPreloadLog(input, {
    requested: requestedNames.length,
    loaded: loaded.map(({ name }) => name),
    skipped: results.flatMap((entry) =>
      entry.kind === 'skipped' ? [{ name: entry.name, reason: entry.reason }] : [],
    ),
    injectedBytes: new TextEncoder().encode(rendered).length,
  });

  return rendered;
}

export async function renderTurnSkillPreload(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly agentName?: string;
  readonly sessionFirstTurn: boolean;
  readonly sendsUserMessage?: boolean;
  readonly agentProfile?: LocalTurnAgentProfileFacts;
  readonly tools: readonly RuntimeTool[];
  readonly receipts: SkillPreloadReceipts;
  readonly readSkill?: SkillPreloadReader;
  readonly resolveCapabilityOwnedSkills?: PlanSkillPreloadInput['resolveCapabilityOwnedSkills'];
  readonly logger?: SkillPreloadReceiptsLogger;
}): Promise<string> {
  const plan = planSkillPreload({
    sessionId: input.sessionId,
    sessionFirstTurn: input.sessionFirstTurn,
    sendsUserMessage: input.sendsUserMessage,
    agentProfile: input.agentProfile,
    tools: input.tools,
    receipts: input.receipts,
    resolveCapabilityOwnedSkills: input.resolveCapabilityOwnedSkills,
  });
  if (!plan) return '';
  return renderPreloadedSkills({
    sessionId: input.sessionId,
    turnId: input.turnId,
    agentName: input.agentName,
    names: plan.names,
    trigger: plan.trigger,
    readSkill: input.readSkill,
    receipts: input.receipts,
    tools: input.tools,
    logger: input.logger,
  });
}

export function deduplicateSkillNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of names) {
    const trimmed = raw.trim();
    const key = trimmed.normalize('NFKC').toLocaleLowerCase('en-US');
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
  }
  return unique;
}

function isUnloadedForPreload(
  receipts: SkillPreloadReceipts,
  sessionId: string,
  skillName: string,
): boolean {
  return !receipts.hasLoaded(sessionId, skillName) && !receipts.hasPreloadFailed(sessionId, skillName);
}

async function readSkillForPreload(
  readSkill: SkillPreloadReader | undefined,
  name: string,
): Promise<SkillReadOutcome> {
  if (!readSkill) {
    return { kind: 'skipped', name, reason: 'reader_unavailable' };
  }
  try {
    const skill = await readSkill(name);
    if (!skill) {
      return { kind: 'skipped', name, reason: 'not_found' };
    }
    return {
      kind: 'loaded',
      name,
      text: formatPreloadedSkillContent(name, skill.content, skill.location),
    };
  } catch {
    return { kind: 'skipped', name, reason: 'read_failed' };
  }
}

function formatPreloadedSkillContent(name: string, content: string, location?: string): string {
  const header = [`# Skill: ${name}`];
  if (location) header.push(`Location: ${location}`);
  return `${header.join('\n')}\n\n${content}`;
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function emitPreloadLog(
  input: RenderPreloadedSkillsInput,
  summary: {
    readonly requested: number;
    readonly loaded: readonly string[];
    readonly skipped: readonly { readonly name: string; readonly reason: SkillPreloadSkipReason }[];
    readonly injectedBytes: number;
  },
): void {
  try {
    input.logger?.info?.(
      {
        event: 'agent_skill_preload',
        trigger: input.trigger,
        session_id: input.sessionId,
        ...(input.turnId ? { turn_id: input.turnId } : {}),
        ...(input.agentName ? { agent_name: input.agentName } : {}),
        requested: summary.requested,
        loaded: summary.loaded,
        skipped: summary.skipped,
        injected_bytes: summary.injectedBytes,
      },
      '[local-runtime-v2] agent skill preload',
    );
  } catch {
    // Best-effort preload logging cannot affect Turn assembly.
  }
}
