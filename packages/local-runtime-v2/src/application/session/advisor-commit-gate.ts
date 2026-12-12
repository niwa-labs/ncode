import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { AgentExtension } from '@mavis/agent-runtime';
import { isAdvisorAnsweredOutcome } from '@mavis/shared/advisor-call';

import type { ResolvedAdvisorModel } from '../../service/model-system/index.js';
import {
  readAdvisorBinding,
  type CrystallizedCommitPlan,
  type EvidenceBriefPacketInput,
  type EvidenceBriefPacketResult,
  type EvidenceBriefPendingToolCall,
  type EvidenceQuoteVerification,
  type StructurerCrystallizePlanResult,
} from '../../service/turn-system/index.js';
import { buildAdvisorMaterial, resolveAdvisorSourceMessages, type ThinkerRawStreamReader } from './advisor-capture.js';
import type { AdvisorCompletionFacts, AdvisorCoordinationGuard } from './advisor-coordination.js';
import {
  EVIDENCE_ADVISOR_SYSTEM_PROMPT,
  logAdvisorLabEvent,
  parseAdvisorVerdict,
  runAdvisorConsultation,
  shortReason,
  type AdvisorConsultationDependencies,
} from './advisor-tool.js';

const MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'multi_edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'patch',
]);

const SCRATCH_ROOTS: readonly string[] = [
  '/tmp',
  '/private/tmp',
  '/var/folders',
  '/private/var/folders',
  resolve(tmpdir()),
];

const PENDING_ARGS_MAX_CHARS = 5_000;

export type ThinkerCrystallizePlanRunner = (input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly workspaceDir?: string;
  readonly workerMessages?: readonly AgentMessage[];
  readonly pendingToolCall: EvidenceBriefPendingToolCall;
  readonly fallbackModel: Model<Api>;
  readonly signal?: AbortSignal;
}) => Promise<StructurerCrystallizePlanResult | undefined>;

export interface AdvisorCommitGateDependencies extends AdvisorConsultationDependencies {
  readonly coordinationGuard?: AdvisorCoordinationGuard;
  readonly getThinkerRawStream?: ThinkerRawStreamReader;
  readonly observeRawWorkerMessages?: (
    sessionId: string,
    messages: readonly AgentMessage[],
  ) => void;
  readonly getMaxEvidenceOrdinal?: (sessionId: string) => number;
  readonly verifyEvidenceQuote?: (
    sessionId: string,
    stepId: string,
    quote: string,
    mode?: 'exact' | 'tokens',
  ) => EvidenceQuoteVerification;
  readonly buildEvidenceBriefPacket?: (
    sessionId: string,
    input: EvidenceBriefPacketInput,
  ) => EvidenceBriefPacketResult | undefined;
  readonly runThinkerCrystallizePlan?: ThinkerCrystallizePlanRunner;
  readonly isEnabled?: (sessionId?: string) => boolean;
}

interface TurnCommitGateState {
  checksRun: number;
  blocksIssued: number;
  latestRequest?: {
    readonly systemPrompt: string;
    readonly messages: readonly AgentMessage[];
    readonly model: Model<Api>;
    readonly tools: readonly { readonly name: string }[];
  };
}

export function isRepositoryMutationToolName(toolName: string | undefined): boolean {
  if (!toolName) return false;
  return MUTATION_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

function isUnderRoot(targetPath: string, root: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(targetPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isPathInsideWorkspace(targetPath: string, workspaceDir: string | undefined): boolean {
  if (!workspaceDir || !workspaceDir.trim()) return false;
  const resolvedWs = resolve(workspaceDir);
  const resolvedTarget = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(resolvedWs, targetPath);
  return isUnderRoot(resolvedTarget, resolvedWs);
}

function isScratchPath(targetPath: string, workspaceDir: string | undefined): boolean {
  const trimmed = targetPath.trim();
  if (!trimmed) return false;
  if (isPathInsideWorkspace(trimmed, workspaceDir)) {
    return false;
  }
  const resolvedTarget =
    isAbsolute(trimmed) || !workspaceDir?.trim()
      ? resolve(trimmed)
      : resolve(workspaceDir, trimmed);
  return SCRATCH_ROOTS.some((root) => isUnderRoot(resolvedTarget, root));
}

export function extractMutationTargetPaths(
  toolName: string,
  args: unknown,
): readonly string[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const rec = args as Record<string, unknown>;
  const paths: string[] = [];
  const add = (val: unknown): void => {
    if (typeof val === 'string' && val.trim().length > 0) {
      paths.push(val.trim());
    }
  };
  add(rec.file_path);
  add(rec.path);
  add(rec.target_file);
  add(rec.filePath);

  if (Array.isArray(rec.edits)) {
    for (const item of rec.edits) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const entry = item as Record<string, unknown>;
        add(entry.file_path);
        add(entry.path);
        add(entry.target_file);
      }
    }
  }

  const normalizedTool = toolName.trim().toLowerCase();
  if (normalizedTool === 'apply_patch' || normalizedTool === 'patch') {
    for (const key of ['patch', 'input', 'diff', 'content']) {
      const text = rec[key];
      if (typeof text !== 'string') continue;
      for (const match of text.matchAll(
        /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gmu,
      )) {
        add(match[1]);
      }
      for (const match of text.matchAll(/^\+\+\+\s+(?:b\/)?([^\s\t]+)$/gmu)) {
        if (match[1] && match[1] !== '/dev/null') add(match[1]);
      }
    }
  }

  return [...new Set(paths)];
}

export function isScratchOnlyMutation(
  targetPaths: readonly string[],
  workspaceDir: string | undefined,
): boolean {
  if (targetPaths.length === 0) return false;
  return targetPaths.every((p) => isScratchPath(p, workspaceDir));
}

function formatPendingToolArgs(args: unknown): string {
  let raw = '';
  try {
    raw = JSON.stringify(args ?? {}, null, 2) ?? '{}';
  } catch {
    raw = String(args ?? '');
  }
  if (raw.length <= PENDING_ARGS_MAX_CHARS) return raw;
  const head = Math.floor(PENDING_ARGS_MAX_CHARS * 0.6);
  const tail = PENDING_ARGS_MAX_CHARS - head;
  return `${raw.slice(0, head)}\n...[truncated ${raw.length - PENDING_ARGS_MAX_CHARS} chars]...\n${raw.slice(-tail)}`;
}

function resolveMaxChecksPerTurn(): number {
  const raw = process.env.NCODE_ADVISOR_COMMIT_GATE_MAX_PER_TURN?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 1) return parsed;
  }
  return 1;
}

function turnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\u0000${turnId}`;
}

function isCommitGateActiveBinding(binding: ResolvedAdvisorModel | undefined): binding is ResolvedAdvisorModel {
  if (!binding) return false;
  if (binding.mode === 'commit_gate' || binding.mode === 'dual') return true;
  if (
    binding.mode === 'belief_ledger' &&
    process.env.NCODE_ADVISOR_LEDGER_COMMIT_GATE === '1'
  ) {
    return true;
  }
  return false;
}

function formatCommitGateBlockReason(verdict: 'revise' | 'wrong_track', adviceText: string): string {
  return (
    `[Advisor Commit Gate — VERDICT: ${verdict}]\n` +
    'This file edit was paused before writing so you can address the senior reviewer diagnosis below, then retry your edit:\n\n' +
    adviceText.trim()
  );
}

/**
 * Mode B (`commit_gate`) and `dual` synchronous pre-mutation crystallization barrier.
 *
 * Fires before the first eligible workspace mutation (`edit`, `write`, `multi_edit`, `apply_patch`, etc.)
 * in a turn (ignoring scratch writes outside the workspace like `/tmp/...`):
 * 1. Checks `AdvisorCoordinationGuard` coverage dedupe (skips at 0 tokens if `triage` just reviewed `E<max>`).
 * 2. Calls Thinker's forced `crystallize_plan` tool (free Flash).
 * 3. Calls M4 with a lean `evidence` brief packet (including pending edit diff + blind-spot error slot)
 *    under `EVIDENCE_ADVISOR_SYSTEM_PROMPT`.
 * 4. Blocks this tool call once when `verdict === 'revise' | 'wrong_track'`, or allows it immediately on `proceed`.
 */
export function createAdvisorCommitGateExtension(
  dependencies: AdvisorCommitGateDependencies,
): AgentExtension {
  const isEnabled = dependencies.isEnabled ?? (() => true);
  const turns = new Map<string, TurnCommitGateState>();

  const ensureTurn = (sessionId: string, turnId: string): TurnCommitGateState => {
    const key = turnKey(sessionId, turnId);
    let state = turns.get(key);
    if (!state) {
      state = { checksRun: 0, blocksIssued: 0 };
      turns.set(key, state);
    }
    return state;
  };

  return {
    id: 'advisor-commit-gate',
    description:
      'Synchronous pre-mutation crystallization barrier (`crystallize_plan` + lean M4 evidence check) in commit_gate and dual advisor modes.',
    init(api) {
      api.on('on_llm_call_prepared', (input, ctx) => {
        if (!isEnabled(ctx.sessionId)) return;
        const binding = readAdvisorBinding(ctx.agentConfig.advisor);
        if (!isCommitGateActiveBinding(binding)) return;
        const state = ensureTurn(input.sessionId, input.turnId);
        state.latestRequest = {
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          model: input.model,
          tools: input.tools.map((t) => ({ name: t.name })),
        };
      });

      api.on('before_llm_call', (input, ctx) => {
        if (!isEnabled(ctx.sessionId)) return undefined;
        const binding = readAdvisorBinding(ctx.agentConfig.advisor);
        if (!isCommitGateActiveBinding(binding)) return undefined;
        const state = ensureTurn(input.sessionId, input.turnId);
        state.latestRequest = {
          systemPrompt: input.systemPrompt ?? '',
          messages: input.canonicalMessages,
          model: input.model,
          tools: (input.tools ?? []).map((t) => ({ name: t.name })),
        };
        return undefined;
      });

      api.on('before_tool_call', async (toolContext, signal, ctx) => {
        const parentToolCallId = (toolContext as { readonly parentToolCallId?: string })
          .parentToolCallId;
        if (parentToolCallId) return undefined;
        const toolName = toolContext.toolCall?.name;
        if (!isRepositoryMutationToolName(toolName)) return undefined;
        if (!isEnabled(ctx.sessionId)) return undefined;
        const binding = readAdvisorBinding(ctx.agentConfig.advisor);
        if (!isCommitGateActiveBinding(binding)) return undefined;

        const rawArgs =
          toolContext.args ??
          (toolContext.toolCall as { readonly arguments?: unknown } | undefined)?.arguments;
        const targetPaths = extractMutationTargetPaths(toolName, rawArgs);
        if (isScratchOnlyMutation(targetPaths, ctx.workspaceDir)) {
          logAdvisorLabEvent(
            dependencies.logger,
            {
              session_id: ctx.sessionId,
              turn_id: ctx.turnId,
              tool_name: toolName,
              target_paths: targetPaths,
            },
            'commit_gate_ignored_scratch_path',
          );
          return undefined;
        }

        const turnState = ensureTurn(ctx.sessionId, ctx.turnId);
        const maxPerTurn = resolveMaxChecksPerTurn();
        if (turnState.checksRun >= maxPerTurn) {
          return undefined;
        }

        const latest = turnState.latestRequest;
        const baseMessages = latest?.messages ?? [];
        const workerMessages: readonly AgentMessage[] = toolContext.assistantMessage
          ? [...baseMessages, toolContext.assistantMessage]
          : [...baseMessages];
        dependencies.observeRawWorkerMessages?.(ctx.sessionId, workerMessages);

        const currentEvidenceOrdinal = dependencies.getMaxEvidenceOrdinal?.(ctx.sessionId);
        const guard = dependencies.coordinationGuard;
        const priorFacts = guard?.getLastConsultationFacts(ctx.sessionId);
        if (guard) {
          const acquired = guard.tryAcquire(ctx.sessionId, 'commit_gate', {
            cooldownSteps: binding.cooldownSteps ?? 0,
            ...(currentEvidenceOrdinal !== undefined ? { currentEvidenceOrdinal } : {}),
          });
          if (!acquired.allowed) {
            logAdvisorLabEvent(
              dependencies.logger,
              {
                session_id: ctx.sessionId,
                turn_id: ctx.turnId,
                tool_name: toolName,
                target_paths: targetPaths,
                reason: acquired.reason,
                ...(acquired.lastSource ? { last_source: acquired.lastSource } : {}),
                ...(acquired.lastEvidenceOrdinal !== undefined
                  ? { last_evidence_ordinal: acquired.lastEvidenceOrdinal }
                  : {}),
                ...(currentEvidenceOrdinal !== undefined
                  ? { current_evidence_ordinal: currentEvidenceOrdinal }
                  : {}),
              },
              'commit_gate_suppressed_by_guard',
            );
            return undefined;
          }
        }

        const pendingToolCall: EvidenceBriefPendingToolCall = {
          toolName,
          ...(targetPaths[0] ? { pathHint: targetPaths[0] } : {}),
          argsText: formatPendingToolArgs(rawArgs),
        };

        let counted = false;
        let completionFacts: AdvisorCompletionFacts | undefined;
        try {
          let plan: CrystallizedCommitPlan | undefined;
          if (dependencies.runThinkerCrystallizePlan && latest?.model) {
            try {
              const crystallized = await dependencies.runThinkerCrystallizePlan({
                sessionId: ctx.sessionId,
                turnId: ctx.turnId,
                workspaceDir: ctx.workspaceDir,
                workerMessages,
                pendingToolCall,
                fallbackModel: latest.model,
                signal,
              });
              plan = crystallized?.plan;
            } catch (error) {
              logAdvisorLabEvent(
                dependencies.logger,
                {
                  session_id: ctx.sessionId,
                  turn_id: ctx.turnId,
                  tool_name: toolName,
                  error: shortReason(error),
                },
                'commit_gate_crystallize_failed_open',
              );
            }
          }

          if (plan && process.env.NCODE_ADVISOR_COMMIT_GATE_SKIP_OBSERVED === '1') {
            const quoteMode: 'exact' | 'tokens' =
              process.env.NCODE_ADVISOR_QUOTE_MODE === 'exact' ? 'exact' : 'tokens';
            const allVerified =
              plan.unverified.length === 0 &&
              plan.evidence.length > 0 &&
              Boolean(dependencies.verifyEvidenceQuote) &&
              plan.evidence.every(
                (ref) =>
                  dependencies.verifyEvidenceQuote!(ctx.sessionId, ref.step, ref.quote, quoteMode)
                    .matched,
              );
            if (allVerified) {
              turnState.checksRun += 1;
              logAdvisorLabEvent(
                dependencies.logger,
                {
                  session_id: ctx.sessionId,
                  turn_id: ctx.turnId,
                  tool_name: toolName,
                  target_paths: targetPaths,
                  evidence_ordinal: currentEvidenceOrdinal ?? 0,
                },
                'commit_gate_skipped_observed',
              );
              return undefined;
            }
          }

          const evidencePacket = dependencies.buildEvidenceBriefPacket?.(ctx.sessionId, {
            workerMessages,
            artifactTitle: plan
              ? 'Pre-Mutation Crystallized Plan (crystallize_plan)'
              : 'Pre-Mutation Repository Edit Review',
            artifactBody: plan
              ? JSON.stringify(plan, null, 2)
              : `Worker is about to mutate ${targetPaths.join(', ') || toolName}.`,
            ...(plan?.evidence && plan.evidence.length > 0 ? { citedRefs: plan.evidence } : {}),
            ...(priorFacts?.lastEvidenceOrdinal !== undefined
              ? { sinceEvidenceOrdinal: priorFacts.lastEvidenceOrdinal }
              : {}),
            pendingToolCall,
            ...(plan?.question ? { question: plan.question } : {}),
          });

          const fallbackModel: Model<Api> =
            latest?.model ??
            ({
              id: 'unknown',
              name: 'unknown',
              api: 'anthropic-messages',
              provider: binding.providerId,
              baseUrl: '',
              reasoning: false,
              input: ['text'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: binding.contextWindow,
              maxTokens: binding.maxOutputTokens,
            } as Model<Api>);

          const hasEvidencePacket = Boolean(evidencePacket && evidencePacket.packetText.trim());
          const sourceMessages = hasEvidencePacket
            ? workerMessages
            : resolveAdvisorSourceMessages({
                sessionId: ctx.sessionId,
                workerMessages,
                binding,
                ...(dependencies.getThinkerRawStream
                  ? { getThinkerRawStream: dependencies.getThinkerRawStream }
                  : {}),
              });

          const material = buildAdvisorMaterial({
            systemPrompt: latest?.systemPrompt ?? '',
            messages: sourceMessages,
            model: fallbackModel,
            tools: latest?.tools ?? [],
            binding,
            ...(hasEvidencePacket ? { evidencePacketText: evidencePacket!.packetText } : {}),
          });

          const { settlement, durationMs } = await runAdvisorConsultation(dependencies, {
            scope: { sessionId: ctx.sessionId, turnId: ctx.turnId },
            material,
            signal,
            systemPrompt: EVIDENCE_ADVISOR_SYSTEM_PROMPT,
          });

          turnState.checksRun += 1;
          const verdict = parseAdvisorVerdict(settlement.text);
          const answered = isAdvisorAnsweredOutcome(settlement.outcome);
          if (answered) {
            counted = true;
            completionFacts = {
              ...(currentEvidenceOrdinal !== undefined
                ? { evidenceOrdinal: currentEvidenceOrdinal }
                : {}),
              adviceText: settlement.text,
              verdict,
            };
          }

          logAdvisorLabEvent(
            dependencies.logger,
            {
              session_id: ctx.sessionId,
              turn_id: ctx.turnId,
              tool_name: toolName,
              target_paths: targetPaths,
              outcome: settlement.outcome,
              verdict,
              duration_ms: durationMs,
              evidence_ordinal: currentEvidenceOrdinal ?? 0,
              cited_evidence: evidencePacket?.citedEvidenceIds ?? [],
              blind_spot_evidence: evidencePacket?.blindSpotEvidenceIds ?? [],
            },
            'commit_gate_settled',
          );

          if (answered && (verdict === 'revise' || verdict === 'wrong_track')) {
            turnState.blocksIssued += 1;
            return {
              block: true,
              reason: formatCommitGateBlockReason(verdict, settlement.text),
            };
          }
          return undefined;
        } finally {
          guard?.complete(ctx.sessionId, 'commit_gate', counted, completionFacts);
        }
      });

      api.on('turn_end', (event) => {
        turns.delete(turnKey(event.sessionId, event.turnId));
      });
    },
  };
}
