import { createHash } from 'node:crypto';

import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';
import { incrementMetric } from '@mavis/shared/local-runtime-logging/metric-registry';

import type { ContextUsagePromptRange } from '../../preparation/contracts.js';
import type { PtcMetrics } from '../ptc/ptc-observability.js';

/**
 * Which system prompt sections changed bytes between a Session's prepared requests, for
 * metrics and logs only. Any change breaks the provider prompt cache from that section
 * on; the skill catalog window exists to keep `SKILLS` still between compactions. A
 * committed compaction rewrites the history anyway, so it starts a new baseline.
 * Content never reaches a log, only truncated sha256 digests.
 */

export type PromptSection = 'skills' | 'memory' | 'other';

export type PromptSectionChangeScope = 'within_turn' | 'across_turn';

type SectionDigests = Readonly<Record<PromptSection, string>>;

export interface PromptSectionChangeObservation {
  readonly scope: PromptSectionChangeScope;
  readonly previousTurnId: string;
  readonly changed: readonly PromptSection[];
  readonly previousDigests: SectionDigests;
  readonly digests: SectionDigests;
}

interface Baseline {
  readonly turnId: string;
  readonly digests: SectionDigests;
}

export const PROMPT_SECTION_DELTA_NOTICE_TAG = 'prompt-section-update';

/** Sessions remembered per process; the least recently observed one is dropped first. */
const MAX_TRACKED_SESSIONS = 512;
const DIGEST_LENGTH = 16;
const SECTION_BY_KIND: Readonly<Record<ContextUsagePromptRange['kind'], PromptSection>> = {
  SKILLS: 'skills',
  MEMORY: 'memory',
  OTHER: 'other',
};

const baselines = new Map<string, Baseline>();

/** Opt-in env gate for diff-gated prompt section delta notices (off by default). */
export function isPromptSectionDeltaNoticeEnvEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.NCODE_PROMPT_SECTION_DELTA_NOTICES?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

/**
 * Renders a compact host reminder naming only the changed section kinds and scope.
 * Never includes raw prompt bytes; returns `undefined` when nothing changed.
 */
export function renderPromptSectionDeltaNotice(
  change: PromptSectionChangeObservation,
): string | undefined {
  if (change.changed.length === 0) return undefined;
  const sections = change.changed.join(', ');
  return `<system-reminder>\nSystem prompt section update (${change.scope}): ${sections} changed. Apply the updated guidance in those sections.\n</system-reminder>`;
}

/**
 * Remembers this request's section digests and counts every section that differs from
 * the Session's previous prepared request: `within_turn` when the same Turn prepared
 * again, `across_turn` otherwise. The first request after a process start, a committed
 * compaction or an eviction only sets the baseline. Returns the diff observation only
 * when at least one section changed.
 */
export function observePromptSectionChange(
  input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly systemPrompt: string;
    readonly ranges: readonly ContextUsagePromptRange[] | undefined;
  },
  sinks: {
    readonly logger?: Pick<PiTurnRunnerLogger, 'info'>;
    readonly metricsClient?: Pick<PtcMetrics, 'counter'>;
  } = {},
): PromptSectionChangeObservation | undefined {
  try {
    if (!input.ranges) {
      // Without section boundaries there is nothing to compare, nor a baseline to keep.
      baselines.delete(input.sessionId);
      return undefined;
    }
    const digests = sectionDigests(input.systemPrompt, input.ranges);
    const previous = baselines.get(input.sessionId);
    baselines.delete(input.sessionId);
    baselines.set(input.sessionId, { turnId: input.turnId, digests });
    evictOldest();
    if (!previous) return undefined;
    const changed = (Object.keys(digests) as PromptSection[]).filter(
      (section) => previous.digests[section] !== digests[section],
    );
    if (changed.length === 0) return undefined;
    const scope: PromptSectionChangeScope =
      previous.turnId === input.turnId ? 'within_turn' : 'across_turn';
    for (const section of changed) {
      incrementMetric(sinks.metricsClient, 'prompt_section_change_total', 1, { section, scope });
    }
    sinks.logger?.info?.(
      {
        event: 'prompt_section_changed',
        session_id: input.sessionId,
        turn_id: input.turnId,
        previous_turn_id: previous.turnId,
        scope,
        changed,
      },
      'system prompt section changed',
    );
    return {
      scope,
      previousTurnId: previous.turnId,
      changed,
      previousDigests: previous.digests,
      digests,
    };
  } catch {
    // Diagnostics must not affect the Turn.
    return undefined;
  }
}

/** Drops the Session's baseline: a committed compaction, a context reset or a deleted Session. */
export function resetPromptSectionBaseline(sessionId: string): void {
  baselines.delete(sessionId);
}

function sectionDigests(
  systemPrompt: string,
  ranges: readonly ContextUsagePromptRange[],
): SectionDigests {
  const parts: Record<PromptSection, string[]> = { skills: [], memory: [], other: [] };
  for (const range of ranges) {
    parts[SECTION_BY_KIND[range.kind]].push(systemPrompt.slice(range.startOffset, range.endOffset));
  }
  return {
    skills: digest(parts.skills),
    memory: digest(parts.memory),
    other: digest(parts.other),
  };
}

function digest(parts: readonly string[]): string {
  if (parts.length === 0) return 'none';
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, DIGEST_LENGTH);
}

function evictOldest(): void {
  while (baselines.size > MAX_TRACKED_SESSIONS) {
    const oldest = baselines.keys().next();
    if (oldest.done) return;
    baselines.delete(oldest.value);
  }
}
