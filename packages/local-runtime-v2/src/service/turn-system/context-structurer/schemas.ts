import { Type, type TObject } from '@sinclair/typebox';
import type {
  ContextRewriteMode,
  ContextRewriteSubtask,
  ContextRewriteSubtaskStatus,
  ContextRewriteTopology,
} from '@mavis/context-projection';

export interface StructurerTopologySpec {
  readonly topology: ContextRewriteTopology;
  readonly toolName: string;
  readonly systemPrompt: string;
  readonly parameters: TObject;
}

export interface StructurerToolSpec {
  readonly toolName: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly parameters: TObject;
}

const StatusSchema = Type.Union([
  Type.Literal('done'),
  Type.Literal('in_progress'),
  Type.Literal('todo'),
  Type.Literal('blocked'),
]);

const StageStepSchema = Type.Object({
  id: Type.String(),
  title: Type.String(),
  done: Type.Boolean(),
  blocked: Type.Optional(Type.Boolean()),
  note: Type.Optional(Type.String()),
});

const StageSchema = Type.Object({
  id: Type.String(),
  title: Type.String(),
  status: StatusSchema,
  progress_pct: Type.Number({
    minimum: 0,
    maximum: 100,
    description:
      'Current completion percentage of THIS individual stage ONLY (0..100 in 5% increments). Must be 0 for any unstarted (todo) stage — NEVER cumulative progress across the whole plan.',
  }),
  steps: Type.Array(StageStepSchema),
});

export const INIT_STAGE_PLAN_SPEC: StructurerToolSpec = {
  toolName: 'init_stage_plan',
  description:
    'Initialize the request stage plan when the task warrants decomposition: top-level stages with 5%-step per-stage completion (starting at 0), concise child steps with boolean done flags, and explicit out_of_scope guardrails — or empty arrays when no plan is needed.',
  systemPrompt:
    'You are the Companion Stage Planner & Context Structurer. On this planning pass you have ONLY ONE tool: `init_stage_plan`. ' +
    'First decide whether the user request actually needs a stage plan at all. If it is a greeting, acknowledgement, casual chat, simple one-step question, or trivial single lookup/command with nothing meaningful to decompose, return `stages: []` and `out_of_scope: []` — NEVER invent synthetic stages such as "Respond to greeting" or "Await user instructions". ' +
    'When the request involves real work, decompose it strictly within the literal scope of what the user asked into as many sequential top-level STAGES and concise boolean child `steps` (`done: false`) as the work genuinely requires (no arbitrary minimum or maximum; never use percentages on child steps). ' +
    'Every stage MUST start with `progress_pct: 0` (Stage 1 `status: "in_progress"`, subsequent stages `status: "todo"`). ' +
    'CRITICAL: `progress_pct` is THIS INDIVIDUAL STAGE completion (0 = not started, 100 = this stage finished), NEVER cumulative position in the overall project! ' +
    'Populate `out_of_scope` with concrete tempting rabbit-holes the worker must NOT wander into unless explicitly asked (for example, if asked only to inspect production logs, put codebase deep-dives, GitLab browsing, or running test suites in `out_of_scope`). ' +
    'Keep titles compact and in the same language as the user request.',
  parameters: Type.Object({
    request_summary: Type.String(),
    stages: Type.Array(StageSchema),
    out_of_scope: Type.Array(Type.String()),
  }),
};

export const UPDATE_STAGE_PROGRESS_SPEC: StructurerToolSpec = {
  toolName: 'update_stage_progress',
  description:
    'Update per-stage completion percentages (0..100 in 5% steps, 0 for unstarted stages), child step boolean done flags, and optional next-stage transition guidance from newly observed worker activity without rewriting full history.',
  systemPrompt:
    'You are the Companion Stage Tracker. Observe the new worker activity stream (including any tool outputs or TodoWrite calls) and call `update_stage_progress`. ' +
    'Keep the existing stage structure stable unless new evidence clearly requires adding or adjusting a step. ' +
    'NEVER invent meta-stages such as "Await user instructions" or "Hold for feedback"; when all real work is done, mark those stages `done` (`100%`). Returning `stages: []` is valid if no stage plan is needed. ' +
    'Update each stage `progress_pct` in 5% increments (0, 5, 10, ..., 100) and toggle child steps `done: true/false`. ' +
    'CRITICAL: `progress_pct` is THIS INDIVIDUAL STAGE completion ONLY (0 = not started, 100 = all steps in THIS stage done), NEVER cumulative milestone position across the whole plan! Any unstarted (`todo`) stage MUST have `progress_pct: 0`. ' +
    'If the worker finished the current stage or is drifting into `out_of_scope`, set `stage_transition` to a short actionable nudge telling the worker to advance to the next stage (e.g. "Stage 1 complete — move to Stage 2: ..."). ' +
    'Omit `stage_transition` when the worker is already making normal progress inside the active stage.',
  parameters: Type.Object({
    stages: Type.Array(StageSchema),
    out_of_scope: Type.Optional(Type.Array(Type.String())),
    stage_transition: Type.Optional(Type.String()),
  }),
};

/**
 * Lab 2D Winner (`F3_unified_real_tc`): ONE stable companion system prompt paired with
 * ONE stable 2-tool surface (`[patch_work_state, fold_turn]`) from Call 0 onward
 * so KV-cache stays hot across planning, progress tracking, and per-turn folding
 * with real tool-call pairs. Optional extensions (`promote_level` in legacy `thinker_gated`,
 * `belief_ledger` when active) are included strictly when enabled.
 */
export type ThinkerPromotionKind = 'stage_gate' | 'dead_end' | 'contradiction';
export type ClaimBasis = 'observed' | 'inferred';
export type BeliefHypothesisState = 'open' | 'supported' | 'refuted' | 'committed';
export type PrepareReviewKind = 'answer_check' | 'plan_check' | 'stuck';

export interface EvidenceQuoteRef {
  readonly step: string;
  readonly quote: string;
}

export interface BeliefHypothesis {
  readonly id: string;
  readonly statement: string;
  readonly state: BeliefHypothesisState;
  readonly basis: ClaimBasis;
  readonly evidence: readonly EvidenceQuoteRef[];
}

export interface BeliefLedger {
  readonly hypotheses: readonly BeliefHypothesis[];
  readonly leading: string | null;
}

export interface PreparedReviewClaim {
  readonly statement: string;
  readonly basis: ClaimBasis;
  readonly evidence: readonly EvidenceQuoteRef[];
}

export interface PreparedReviewProjection {
  readonly kind: PrepareReviewKind;
  readonly question: string;
  readonly claims: readonly PreparedReviewClaim[];
  readonly gaps: readonly string[];
}

export interface CrystallizedCommitPlan {
  readonly root_cause: string;
  readonly affected_symbols: readonly string[];
  readonly proposed_changes: readonly string[];
  readonly invariants: readonly string[];
  readonly evidence: readonly EvidenceQuoteRef[];
  readonly unverified: readonly string[];
  readonly question: string;
}

const EvidenceRefSchema = Type.Object({
  step: Type.String({
    description: 'Stable evidence record ID such as "E1", "E2", etc. from the worker stream.',
  }),
  quote: Type.String({
    description: 'Short verbatim quote copied directly from that E<n> tool output.',
  }),
});

const ClaimBasisSchema = Type.Union([Type.Literal('observed'), Type.Literal('inferred')]);

const BeliefHypothesisStateSchema = Type.Union([
  Type.Literal('open'),
  Type.Literal('supported'),
  Type.Literal('refuted'),
  Type.Literal('committed'),
]);

export const BeliefLedgerSchema = Type.Object({
  hypotheses: Type.Array(
    Type.Object({
      id: Type.String({
        description: 'Immutable hypothesis ID (e.g. "H1", "H2"); preserve prior IDs verbatim.',
      }),
      statement: Type.String(),
      state: BeliefHypothesisStateSchema,
      basis: ClaimBasisSchema,
      evidence: Type.Array(EvidenceRefSchema),
    }),
  ),
  leading: Type.Union([Type.String(), Type.Null()]),
});

export const UNIFIED_COMPANION_SYSTEM_PROMPT =
  'You are the Companion Stage Planner & Context Structurer (L1) running alongside the Worker agent. ' +
  'You have TWO stable tools registered from Call 0: `patch_work_state` and `fold_turn`.\n\n' +
  '1. `patch_work_state` (L1 routine planning & progress updates): Use for initial stage planning, incremental progress tracking, and turn-end stage finalization.\n' +
  '   - If the user request is a greeting, casual chat, simple one-step lookup, or there is no material state change, call `patch_work_state` with `mode: "noop"` (and `stages: []` on initial planning if no plan is needed) — NEVER invent synthetic meta-stages such as "Respond to greeting" or "Await user instructions".\n' +
  '   - When the request involves real work, call `patch_work_state` with `mode: "patch"`, decomposing strictly within the literal scope of the user request into sequential top-level `stages` with boolean child `steps`.\n' +
  '   - CRITICAL: `progress_pct` is THIS INDIVIDUAL STAGE completion ONLY (0..100 in 5% increments; 0 for any unstarted `todo` stage, 100 when done) — NEVER cumulative progress across the whole plan.\n' +
  '   - Maintain `out_of_scope` guardrails, `verified_facts`, `open_questions`, `do_not_repeat`, and optional `stage_transition` nudge.\n\n' +
  '2. `fold_turn` (L1 context folding/compression): Use when asked to fold/compress a turn or work delta into a self-contained structured working-state block for Worker context rewriting.\n' +
  '   - Preserve EXACT file paths, symbol names, line numbers, code conditions/regexes, edits applied, test pass/fail counts, decisions/constraints, `do_not_repeat` dead ends, `open_next` actions, and `must_keep_steps` (2-3 step IDs whose raw output holds load-bearing code or errors needed next).\n' +
  '   - Double-check file attribution before citing line numbers; never invent unseen facts. Optionally update `stages`, `out_of_scope`, and `stage_transition` alongside the folded block.\n' +
  '   - Keep titles compact and in the same language as the user request.';

const UNIFIED_PROMOTE_LEVEL_PROMPT_SECTION =
  '\n\n3. `promote_level` (legacy L1 -> L2 escalation): Call ONLY when explicitly offered on a progress pass for a high-stakes `stage_gate`, `dead_end`, or `contradiction`.';

const UNIFIED_BELIEF_LEDGER_PROMPT_SECTION =
  '\n\nBelief Ledger (`belief_ledger`) requirement:\n' +
  '- Populate the top-level `belief_ledger` field preserving immutable hypothesis IDs (`H1`, `H2`, ...) with exact `[E<n>]` verbatim quotes.\n' +
  '- CRITICAL: `belief_ledger` ONLY has TWO keys: `hypotheses` and `leading` (`"H1"` or `null`). Put `mode`, `stages`, `turn_index`, `title`, `status`, `goal`, `verified_facts`, etc. at TOP LEVEL — NEVER inside `belief_ledger`!\n' +
  '{\n' +
  '  "hypotheses": [{ "id": "H1", "statement": "Root cause ...", "state": "open", "basis": "observed", "evidence": [{ "step": "E1", "quote": "exact snippet" }] }],\n' +
  '  "leading": "H1"\n' +
  '}';

export function buildUnifiedCompanionSystemPrompt(options?: {
  readonly includeBeliefLedger?: boolean;
  readonly includePromoteLevel?: boolean;
}): string {
  let prompt = UNIFIED_COMPANION_SYSTEM_PROMPT;
  if (options?.includePromoteLevel) {
    prompt += UNIFIED_PROMOTE_LEVEL_PROMPT_SECTION;
  }
  if (options?.includeBeliefLedger) {
    prompt += UNIFIED_BELIEF_LEDGER_PROMPT_SECTION;
  }
  return prompt;
}

const UNIFIED_PATCH_WORK_STATE_BASE_PROPERTIES = {
  mode: Type.Union([Type.Literal('noop'), Type.Literal('patch')]),
  request_summary: Type.Optional(Type.String()),
  stages: Type.Optional(Type.Array(StageSchema)),
  out_of_scope: Type.Optional(Type.Array(Type.String())),
  stage_transition: Type.Optional(Type.String()),
  verified_facts: Type.Optional(Type.Array(Type.String())),
  open_questions: Type.Optional(Type.Array(Type.String())),
  do_not_repeat: Type.Optional(Type.Array(Type.String())),
  need_advisor: Type.Optional(
    Type.Boolean({
      description:
        'Set true ONLY when Worker is genuinely stuck/looping (e.g. 2+ failed edits/tests without progress), hit a contradictory root cause, or has an unverified risky code edit. Default false — NEVER set true during normal exploration or steady progress.',
    }),
  ),
  advisor_question: Type.Optional(
    Type.String({
      description:
        'When need_advisor is true, a sharp 1-3 sentence brief naming the exact stuck point, contradiction, or risk for the stronger advisor.',
    }),
  ),
};

export const UNIFIED_PATCH_WORK_STATE_SPEC: StructurerToolSpec = {
  toolName: 'patch_work_state',
  description:
    'Initialize or update the working stage plan, per-stage completion percentages (0..100 in 5% steps, 0 for unstarted stages), verified facts, open questions, do_not_repeat traps, out_of_scope guardrails, and optional stage_transition nudge — or return mode: "noop" when no plan or update is warranted.',
  systemPrompt: UNIFIED_COMPANION_SYSTEM_PROMPT,
  parameters: Type.Object(UNIFIED_PATCH_WORK_STATE_BASE_PROPERTIES),
};

export const UNIFIED_PATCH_WORK_STATE_LEDGER_SPEC: StructurerToolSpec = {
  toolName: 'patch_work_state',
  description:
    'Initialize or update the working stage plan, per-stage completion percentages (0..100 in 5% steps, 0 for unstarted stages), verified facts, open questions, do_not_repeat traps, out_of_scope guardrails, optional stage_transition nudge, and required top-level belief_ledger ({ hypotheses, leading }) — or return mode: "noop" with belief_ledger when no plan update is warranted.',
  systemPrompt: buildUnifiedCompanionSystemPrompt({ includeBeliefLedger: true }),
  parameters: Type.Object({
    ...UNIFIED_PATCH_WORK_STATE_BASE_PROPERTIES,
    belief_ledger: BeliefLedgerSchema,
  }),
};

const UNIFIED_FOLD_TURN_BASE_PROPERTIES = {
  turn_index: Type.Number({
    minimum: 1,
    description: '1-based chronological user turn index covered by this folded block.',
  }),
  title: Type.String(),
  status: StatusSchema,
  goal: Type.String(),
  verified_facts: Type.Array(Type.String()),
  files_touched: Type.Array(Type.String()),
  edits_applied: Type.Array(Type.String()),
  decisions_and_constraints: Type.Array(Type.String()),
  do_not_repeat: Type.Array(Type.String()),
  open_next: Type.Array(Type.String()),
  must_keep_steps: Type.Array(Type.String()),
  stages: Type.Optional(Type.Array(StageSchema)),
  out_of_scope: Type.Optional(Type.Array(Type.String())),
  stage_transition: Type.Optional(Type.String()),
  need_advisor: Type.Optional(
    Type.Boolean({
      description:
        'Set true ONLY when Worker is genuinely stuck/looping (e.g. 2+ failed edits/tests without progress), hit a contradictory root cause, or has an unverified risky code edit. Default false — NEVER set true during normal exploration or steady progress.',
    }),
  ),
  advisor_question: Type.Optional(
    Type.String({
      description:
        'When need_advisor is true, a sharp 1-3 sentence brief naming the exact stuck point, contradiction, or risk for the stronger advisor.',
    }),
  ),
};

export const UNIFIED_FOLD_TURN_SPEC: StructurerToolSpec = {
  toolName: 'fold_turn',
  description:
    'Fold a turn or work delta into a self-contained per-turn structured working-state block preserving exact file paths, symbols, lines, verified facts, edits applied, decisions/constraints, do_not_repeat dead ends, open_next actions, and must_keep_steps.',
  systemPrompt: UNIFIED_COMPANION_SYSTEM_PROMPT,
  parameters: Type.Object(UNIFIED_FOLD_TURN_BASE_PROPERTIES),
};

export const UNIFIED_FOLD_TURN_LEDGER_SPEC: StructurerToolSpec = {
  toolName: 'fold_turn',
  description:
    'Fold a turn or work delta into a self-contained per-turn structured working-state block preserving exact file paths, symbols, lines, verified facts, edits applied, decisions/constraints, do_not_repeat dead ends, open_next actions, must_keep_steps, and required top-level belief_ledger ({ hypotheses, leading }).',
  systemPrompt: buildUnifiedCompanionSystemPrompt({ includeBeliefLedger: true }),
  parameters: Type.Object({
    ...UNIFIED_FOLD_TURN_BASE_PROPERTIES,
    belief_ledger: BeliefLedgerSchema,
  }),
};

export const UNIFIED_PROMOTE_LEVEL_SPEC: StructurerToolSpec = {
  toolName: 'promote_level',
  description:
    'Escalate from L1 Thinker to L2 Senior Advisor ONLY at a high-stakes stage_gate (e.g. Diagnosis -> Code Edit or complex verification), dead_end (spinning without progress), or contradiction (evidence conflicts with hypothesis/constraint), atomically updating stages and verified facts.',
  systemPrompt: buildUnifiedCompanionSystemPrompt({ includePromoteLevel: true }),
  parameters: Type.Object({
    promotion_kind: Type.Union([
      Type.Literal('stage_gate'),
      Type.Literal('dead_end'),
      Type.Literal('contradiction'),
    ]),
    from_stage: Type.String(),
    to_stage: Type.Optional(Type.String()),
    stages: Type.Optional(Type.Array(StageSchema)),
    out_of_scope: Type.Optional(Type.Array(Type.String())),
    stage_transition: Type.Optional(Type.String()),
    hypothesis_or_plan: Type.String(),
    verified_facts: Type.Array(Type.String()),
    failed_or_blocked: Type.Optional(Type.Array(Type.String())),
    advisor_question: Type.String(),
  }),
};

export const UNIFIED_PREPARE_REVIEW_SYSTEM_PROMPT =
  'You are a strict evidence-triage reviewer. You have ONLY ONE tool: `prepare_review`.\n' +
  'Decompose the Worker draft/question into atomic `claims` and concrete `gaps` checked strictly against the recorded `[E1..En]` primary evidence.\n' +
  '- `kind`: `"answer_check"` (verifying a direct factual finding/answer), `"plan_check"` (checking a planned edit/design), or `"stuck"` (unresolved error/contradiction/loop).\n' +
  '- `question`: the exact question to resolve.\n' +
  '- `claims`: up to 8 most load-bearing claims (merge related points concisely). Set `basis: "observed"` ONLY when directly stated in `[E<n>]` and copy a short verbatim `quote` (<=120 chars) from that exact `step: "E<n>"`; set `basis: "inferred"` otherwise.\n' +
  '- `gaps`: up to 5 concrete unverified assumptions, missing caller/file checks, failing tests, or unresolved edge cases (`[]` ONLY if nothing remains unverified).\n' +
  'Emit ONLY the 4 top-level keys (`kind`, `question`, `claims`, `gaps`) — no extra keys. Example JSON:\n' +
  '{\n' +
  '  "kind": "answer_check", "question": "Confirm MAX_WORKERS default", "gaps": [],\n' +
  '  "claims": [{ "statement": "MAX_WORKERS is 16 in src/pool.ts", "basis": "observed", "evidence": [{ "step": "E1", "quote": "export const MAX_WORKERS = 16;" }] }]\n' +
  '}';

export const UNIFIED_PREPARE_REVIEW_SPEC: StructurerToolSpec = {
  toolName: 'prepare_review',
  description:
    'Project the Worker draft/question into verifiable claims grounded by verbatim [E<n>] evidence quotes, claim basis (observed vs inferred), and open gaps so the runtime can triage whether a senior reviewer call is needed.',
  systemPrompt: UNIFIED_PREPARE_REVIEW_SYSTEM_PROMPT,
  parameters: Type.Object({
    kind: Type.Union([
      Type.Literal('answer_check'),
      Type.Literal('plan_check'),
      Type.Literal('stuck'),
    ]),
    question: Type.String(),
    claims: Type.Array(
      Type.Object({
        statement: Type.String(),
        basis: ClaimBasisSchema,
        evidence: Type.Array(EvidenceRefSchema),
      }),
    ),
    gaps: Type.Array(Type.String()),
  }),
};

export const UNIFIED_CRYSTALLIZE_PLAN_SYSTEM_PROMPT =
  'You are a strict pre-mutation engineering reviewer. You have ONLY ONE tool: `crystallize_plan`.\n' +
  'Inspect the pending repository mutation against the user request and recorded `[E1..En]` primary evidence, then emit ALL 7 required keys.\n' +
  '- `root_cause`: concise diagnosis of the bug or target requirement.\n' +
  '- `affected_symbols`: exact files, functions, classes, or config keys impacted.\n' +
  '- `proposed_changes`: concrete edits about to be applied.\n' +
  '- `invariants`: correctness invariants and edge cases this change must preserve.\n' +
  '- `evidence`: array of up to 8 `{ "step": "E<n>", "quote": "..." }` objects (NEVER bare `"E<n>"` strings!) with short verbatim quotes (<=120 chars) from `[E<n>]` above; `unverified`: unchecked callers/edge cases/tests; `question`: one sharp review question.\n' +
  'Emit ONLY those 7 top-level keys — no extra keys. Example JSON:\n' +
  '{\n' +
  '  "root_cause": "Missing null guard", "affected_symbols": ["src/a.ts:fn"], "proposed_changes": ["Add null check"], "invariants": ["Preserve return type"],\n' +
  '  "evidence": [{ "step": "E1", "quote": "return x.id;" }], "unverified": ["Callers passing null"], "question": "Can fn receive null?"\n' +
  '}';

export const UNIFIED_CRYSTALLIZE_PLAN_SPEC: StructurerToolSpec = {
  toolName: 'crystallize_plan',
  description:
    'Crystallize the root cause, affected symbols, proposed changes, invariants, verbatim [E<n>] evidence quotes, unverified assumptions, and a sharp review question immediately before a repository mutation.',
  systemPrompt: UNIFIED_CRYSTALLIZE_PLAN_SYSTEM_PROMPT,
  parameters: Type.Object({
    root_cause: Type.String(),
    affected_symbols: Type.Array(Type.String()),
    proposed_changes: Type.Array(Type.String()),
    invariants: Type.Array(Type.String()),
    evidence: Type.Array(EvidenceRefSchema),
    unverified: Type.Array(Type.String()),
    question: Type.String(),
  }),
};

const COMMON_GROUNDING_RULES =
  'Preserve EXACT file paths, symbol names, line numbers, code conditions/regexes, edits applied, and test pass/fail counts. ' +
  'Double-check file attribution before citing line numbers; never invent unseen facts. ' +
  'Always maintain `dead_ends_and_do_not_repeat` (already-read files, cache stubs, failing env commands) ' +
  'and `must_keep_steps` (2-3 step IDs whose raw output holds load-bearing code or errors needed next).';

export const STRUCTURER_TOPOLOGY_SPECS: Readonly<Record<ContextRewriteTopology, StructurerTopologySpec>> = {
  flat_list: {
    topology: 'flat_list',
    toolName: 'emit_context_flat_list',
    systemPrompt:
      'You are a Context Structurer organizing working memory as a SIMPLE FLAT ORDERED LIST of subtasks (`T1, T2, ...`). ' +
      'No nesting, no graph edges — just a crystal-clear sequential checklist with status, files/facts, and next action. ' +
      COMMON_GROUNDING_RULES,
    parameters: Type.Object({
      global_constraints: Type.Array(Type.String()),
      tasks: Type.Array(
        Type.Object({
          id: Type.String(),
          title: Type.String(),
          status: StatusSchema,
          files_and_symbols: Type.Optional(Type.Array(Type.String())),
          facts_and_edits: Type.Array(Type.String()),
          verification_or_blocker: Type.Optional(Type.String()),
          next_action: Type.String(),
          source_steps: Type.Optional(Type.Array(Type.String())),
        }),
      ),
      dead_ends_and_do_not_repeat: Type.Array(Type.String()),
      must_keep_steps: Type.Array(Type.String()),
    }),
  },
  tree: {
    topology: 'tree',
    toolName: 'emit_context_nested_tree',
    systemPrompt:
      'You are a Context Structurer organizing working memory as a HIERARCHICAL NESTED TREE (`root_goal` -> `branches` by workstream/component -> nested `children` subtasks/checks). ' +
      'Group related work under parent branches with rolled-up status. ' +
      COMMON_GROUNDING_RULES,
    parameters: Type.Object({
      root_goal: Type.String(),
      global_constraints: Type.Array(Type.String()),
      branches: Type.Array(
        Type.Object({
          id: Type.String(),
          area: Type.String(),
          status: StatusSchema,
          summary: Type.Optional(Type.String()),
          children: Type.Array(
            Type.Object({
              id: Type.String(),
              title: Type.String(),
              status: StatusSchema,
              files_and_symbols: Type.Optional(Type.Array(Type.String())),
              facts_and_edits: Type.Array(Type.String()),
              next_action: Type.Optional(Type.String()),
              source_steps: Type.Optional(Type.Array(Type.String())),
            }),
          ),
        }),
      ),
      dead_ends_and_do_not_repeat: Type.Array(Type.String()),
      must_keep_steps: Type.Array(Type.String()),
    }),
  },
  dag: {
    topology: 'dag',
    toolName: 'emit_context_dependency_dag',
    systemPrompt:
      'You are a Context Structurer organizing working memory as an EXPLICIT DIRECTED DEPENDENCY & CAUSAL GRAPH (`nodes` + typed `edges`). ' +
      'Represent tasks, files, symbols, bugs, edits, and tests as typed nodes and connect them with directed edges (`depends_on|blocks|modifies|calls|caused_by|verified_by`). ' +
      COMMON_GROUNDING_RULES,
    parameters: Type.Object({
      global_constraints: Type.Array(Type.String()),
      nodes: Type.Array(
        Type.Object({
          id: Type.String(),
          kind: Type.Union([
            Type.Literal('task'),
            Type.Literal('file'),
            Type.Literal('symbol'),
            Type.Literal('bug'),
            Type.Literal('edit'),
            Type.Literal('test'),
          ]),
          label: Type.String(),
          status: Type.Union([
            StatusSchema,
            Type.Literal('verified'),
            Type.Literal('observed'),
          ]),
          details: Type.String(),
          source_steps: Type.Optional(Type.Array(Type.String())),
        }),
      ),
      edges: Type.Array(
        Type.Object({
          from: Type.String(),
          rel: Type.Union([
            Type.Literal('depends_on'),
            Type.Literal('blocks'),
            Type.Literal('modifies'),
            Type.Literal('calls'),
            Type.Literal('caused_by'),
            Type.Literal('verified_by'),
          ]),
          to: Type.String(),
          note: Type.Optional(Type.String()),
        }),
      ),
      ready_frontier_next_actions: Type.Array(Type.String()),
      dead_ends_and_do_not_repeat: Type.Array(Type.String()),
      must_keep_steps: Type.Array(Type.String()),
    }),
  },
  nested_graph: {
    topology: 'nested_graph',
    toolName: 'emit_context_nested_graph',
    systemPrompt:
      'You are a Context Structurer organizing working memory as a NESTED TREE WITH EXPLICIT CROSS-LINKS (`epics` -> nested `subtasks` PLUS `depends_on`, `blocks`, `touches_files` cross-links AND a compact `code_relations` map). ' +
      'Combines readable parent-child hierarchy with explicit dependency & code-flow links. ' +
      COMMON_GROUNDING_RULES,
    parameters: Type.Object({
      global_constraints: Type.Array(Type.String()),
      out_of_scope: Type.Optional(Type.Array(Type.String())),
      stage_transition: Type.Optional(Type.String()),
      epics: Type.Array(
        Type.Object({
          id: Type.String(),
          title: Type.String(),
          status: StatusSchema,
          progress_pct: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
          depends_on: Type.Optional(Type.Array(Type.String())),
          subtasks: Type.Array(
            Type.Object({
              id: Type.String(),
              title: Type.String(),
              status: StatusSchema,
              done: Type.Optional(Type.Boolean()),
              depends_on: Type.Optional(Type.Array(Type.String())),
              blocks: Type.Optional(Type.Array(Type.String())),
              touches_files: Type.Optional(Type.Array(Type.String())),
              facts_and_edits: Type.Array(Type.String()),
              next_action: Type.Optional(Type.String()),
              source_steps: Type.Optional(Type.Array(Type.String())),
            }),
          ),
        }),
      ),
      code_relations: Type.Array(Type.String()),
      dead_ends_and_do_not_repeat: Type.Array(Type.String()),
      must_keep_steps: Type.Array(Type.String()),
    }),
  },
  file_map: {
    topology: 'file_map',
    toolName: 'emit_context_file_map',
    systemPrompt:
      'You are a Context Structurer organizing working memory primarily BY CODEBASE ARCHITECTURE / FILES (`modules_and_files` -> symbols, lines, edits done, pending edits, call/test links), ' +
      'followed by a compact `verification_and_remaining_queue`. ' +
      COMMON_GROUNDING_RULES,
    parameters: Type.Object({
      global_constraints: Type.Array(Type.String()),
      modules_and_files: Type.Array(
        Type.Object({
          path: Type.String(),
          state: Type.Union([
            Type.Literal('read_only'),
            Type.Literal('edited_done'),
            Type.Literal('edited_partial'),
            Type.Literal('needs_edit'),
            Type.Literal('needs_read'),
            Type.Literal('test_file'),
          ]),
          key_symbols_and_lines: Type.Array(Type.String()),
          edits_applied: Type.Optional(Type.Array(Type.String())),
          pending_work: Type.Optional(Type.Array(Type.String())),
          links: Type.Optional(Type.Array(Type.String())),
          source_steps: Type.Optional(Type.Array(Type.String())),
        }),
      ),
      verification_and_remaining_queue: Type.Array(
        Type.Object({
          step: Type.String(),
          status: StatusSchema,
          detail: Type.String(),
        }),
      ),
      dead_ends_and_do_not_repeat: Type.Array(Type.String()),
      must_keep_steps: Type.Array(Type.String()),
    }),
  },
};

export function buildStructurerModeInstruction(
  mode: ContextRewriteMode,
  isMergePass: boolean,
  foldTargetSummary?: string,
): string {
  if (mode === 'living') {
    return (
      'MODE: LIVING STATE — Return ONE complete, unified current state replacing any earlier state. ' +
      'Collapse completed work concisely, clear resolved blockers, and keep only active/remaining items sharp.'
    );
  }
  if (mode === 'tree_fold') {
    if (isMergePass) {
      return (
        `MODE: HIERARCHICAL TREE FOLD (${foldTargetSummary ?? 'parent rollup'}) — ` +
        'Fold the specified older sibling blocks into ONE higher-level parent summary node preserving all ' +
        'verified facts, exact file/symbol edits, do_not_repeat traps, and unresolved subtasks while dropping superseded chatter.'
      );
    }
    return (
      'MODE: TREE LEAF — Emit a crisp, self-contained leaf block covering ONLY the newly ingested delta ' +
      'so it sits cleanly as a fresh leaf next to earlier folded parent summaries.'
    );
  }
  if (isMergePass) {
    return (
      'MODE: SHELF CONSOLIDATION — Merge all previously accumulated frozen shelf blocks plus the new delta ' +
      'into ONE clean consolidated block, resolving contradictions and dropping superseded facts.'
    );
  }
  return (
    'MODE: SHELF APPEND — Emit a clean self-contained structured block covering ONLY the newly ingested delta ' +
    'while referencing prior subtasks/files accurately so it can sit alongside earlier frozen shelf blocks.'
  );
}

const VALID_STATUSES = new Set<ContextRewriteSubtaskStatus>(['done', 'in_progress', 'todo', 'blocked']);

function asStatus(raw: unknown): ContextRewriteSubtaskStatus {
  if (typeof raw === 'string' && VALID_STATUSES.has(raw as ContextRewriteSubtaskStatus)) {
    return raw as ContextRewriteSubtaskStatus;
  }
  if (raw === 'verified') return 'done';
  return 'todo';
}

function asStringArray(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const filtered = raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  return filtered.length > 0 ? filtered : undefined;
}

export function snapProgressPct(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const clamped = Math.max(0, Math.min(100, raw));
  return Math.round(clamped / 5) * 5;
}

export function deriveStageProgressPct(
  rawProgress: unknown,
  status: ContextRewriteSubtaskStatus,
  childDoneFlags: readonly boolean[],
): number {
  const doneCount = childDoneFlags.filter(Boolean).length;
  const allChildrenDone = childDoneFlags.length > 0 && doneCount === childDoneFlags.length;
  const noChildrenDone = childDoneFlags.length > 0 && doneCount === 0;

  if (status === 'done' || allChildrenDone) return 100;
  // An unstarted (`todo`) stage with zero completed steps MUST be 0% — prevents cumulative
  // milestone numbers (20%, 45%, 70%, 90%) from appearing on future stages.
  if (status === 'todo' && doneCount === 0) return 0;

  const explicit = snapProgressPct(rawProgress);
  if (explicit !== undefined) {
    if (childDoneFlags.length > 0) {
      const maxPct = noChildrenDone ? 50 : 95;
      return Math.min(maxPct, explicit);
    }
    return explicit;
  }
  if (childDoneFlags.length > 0) {
    return Math.round(((doneCount / childDoneFlags.length) * 100) / 5) * 5;
  }
  return status === 'in_progress' ? 25 : 0;
}

export function extractStagesFromPlanOutput(
  parsed: Readonly<Record<string, unknown>>,
): {
  readonly subtasks: readonly ContextRewriteSubtask[];
  readonly outOfScope: readonly string[];
  readonly stageGuidance?: string;
} {
  const out: ContextRewriteSubtask[] = [];
  if (Array.isArray(parsed.stages)) {
    for (const st of parsed.stages) {
      if (!st || typeof st !== 'object') continue;
      const s = st as Record<string, unknown>;
      const pid = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `S${out.length + 1}`;
      const title = typeof s.title === 'string' ? s.title.trim() : '';
      if (!title) continue;
      const status = asStatus(s.status);
      const rawSteps = Array.isArray(s.steps) ? s.steps : [];
      const childItems: ContextRewriteSubtask[] = [];
      const childDoneFlags: boolean[] = [];
      for (const ch of rawSteps) {
        if (!ch || typeof ch !== 'object') continue;
        const c = ch as Record<string, unknown>;
        const ctitle = typeof c.title === 'string' ? c.title.trim() : '';
        if (!ctitle) continue;
        const cid =
          typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `${pid}.${childItems.length + 1}`;
        const done = c.done === true;
        const blocked = c.blocked === true;
        childDoneFlags.push(done);
        childItems.push({
          id: cid,
          parentId: pid,
          title: ctitle,
          status: done ? 'done' : blocked ? 'blocked' : 'todo',
          done,
          ...(typeof c.note === 'string' && c.note.trim() ? { detail: c.note.trim() } : {}),
        });
      }
      const progressPct = deriveStageProgressPct(s.progress_pct, status, childDoneFlags);
      const effectiveStatus = progressPct >= 100 ? 'done' : status;
      out.push({
        id: pid,
        title,
        status: effectiveStatus,
        isStage: true,
        progressPct,
      });
      out.push(...childItems);
    }
  }
  const outOfScope = asStringArray(parsed.out_of_scope) ?? [];
  const stageGuidance =
    typeof parsed.stage_transition === 'string' && parsed.stage_transition.trim()
      ? parsed.stage_transition.trim()
      : undefined;
  return {
    subtasks: out,
    outOfScope,
    ...(stageGuidance ? { stageGuidance } : {}),
  };
}

export function extractOutOfScope(parsed: Readonly<Record<string, unknown>>): readonly string[] {
  return asStringArray(parsed.out_of_scope) ?? [];
}

export function extractStageTransition(parsed: Readonly<Record<string, unknown>>): string | undefined {
  return typeof parsed.stage_transition === 'string' && parsed.stage_transition.trim()
    ? parsed.stage_transition.trim()
    : undefined;
}

/**
 * Normalizes any of the 5 structured topologies into a uniform `ContextRewriteSubtask[]`
 * list so the TUI task panel renders consistently regardless of topology.
 */
export function extractSubtasksFromStructuredOutput(
  topology: ContextRewriteTopology,
  parsed: Readonly<Record<string, unknown>>,
): readonly ContextRewriteSubtask[] {
  const out: ContextRewriteSubtask[] = [];
  if (topology === 'flat_list' && Array.isArray(parsed.tasks)) {
    for (const item of parsed.tasks) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const id = typeof r.id === 'string' && r.id ? r.id : `T${out.length + 1}`;
      const title = typeof r.title === 'string' ? r.title.trim() : '';
      if (!title) continue;
      out.push({
        id,
        title,
        status: asStatus(r.status),
        ...(typeof r.next_action === 'string' && r.next_action ? { detail: r.next_action } : {}),
        ...(asStringArray(r.files_and_symbols) ? { files: asStringArray(r.files_and_symbols) } : {}),
      });
    }
    return out;
  }

  if (topology === 'tree' && Array.isArray(parsed.branches)) {
    for (const br of parsed.branches) {
      if (!br || typeof br !== 'object') continue;
      const b = br as Record<string, unknown>;
      const pid = typeof b.id === 'string' && b.id ? b.id : `B${out.length + 1}`;
      const area = typeof b.area === 'string' ? b.area.trim() : '';
      if (area) {
        out.push({ id: pid, title: area, status: asStatus(b.status) });
      }
      if (Array.isArray(b.children)) {
        for (const ch of b.children) {
          if (!ch || typeof ch !== 'object') continue;
          const c = ch as Record<string, unknown>;
          const cid = typeof c.id === 'string' && c.id ? c.id : `${pid}.${out.length + 1}`;
          const title = typeof c.title === 'string' ? c.title.trim() : '';
          if (!title) continue;
          out.push({
            id: cid,
            ...(area ? { parentId: pid } : {}),
            title,
            status: asStatus(c.status),
            ...(typeof c.next_action === 'string' && c.next_action ? { detail: c.next_action } : {}),
            ...(asStringArray(c.files_and_symbols) ? { files: asStringArray(c.files_and_symbols) } : {}),
          });
        }
      }
    }
    return out;
  }

  if (topology === 'nested_graph' && Array.isArray(parsed.epics)) {
    for (const ep of parsed.epics) {
      if (!ep || typeof ep !== 'object') continue;
      const e = ep as Record<string, unknown>;
      const pid = typeof e.id === 'string' && e.id ? e.id : `E${out.length + 1}`;
      const title = typeof e.title === 'string' ? e.title.trim() : '';
      const epicStatus = asStatus(e.status);
      const childItems: ContextRewriteSubtask[] = [];
      const childDoneFlags: boolean[] = [];
      if (Array.isArray(e.subtasks)) {
        for (const st of e.subtasks) {
          if (!st || typeof st !== 'object') continue;
          const s = st as Record<string, unknown>;
          const sid = typeof s.id === 'string' && s.id ? s.id : `${pid}.${childItems.length + 1}`;
          const stitle = typeof s.title === 'string' ? s.title.trim() : '';
          if (!stitle) continue;
          const stStatus = asStatus(s.status);
          const done = typeof s.done === 'boolean' ? s.done : stStatus === 'done';
          childDoneFlags.push(done);
          childItems.push({
            id: sid,
            ...(title ? { parentId: pid } : {}),
            title: stitle,
            status: stStatus,
            done,
            ...(typeof s.next_action === 'string' && s.next_action ? { detail: s.next_action } : {}),
            ...(asStringArray(s.depends_on) ? { dependsOn: asStringArray(s.depends_on) } : {}),
            ...(asStringArray(s.touches_files) ? { files: asStringArray(s.touches_files) } : {}),
          });
        }
      }
      if (title) {
        const progressPct = deriveStageProgressPct(e.progress_pct, epicStatus, childDoneFlags);
        const effectiveStatus = progressPct >= 100 ? 'done' : epicStatus;
        out.push({
          id: pid,
          title,
          status: effectiveStatus,
          isStage: true,
          progressPct,
          ...(asStringArray(e.depends_on) ? { dependsOn: asStringArray(e.depends_on) } : {}),
        });
      }
      out.push(...childItems);
    }
    return out;
  }

  if (topology === 'dag' && Array.isArray(parsed.nodes)) {
    const depMap = new Map<string, string[]>();
    if (Array.isArray(parsed.edges)) {
      for (const edge of parsed.edges) {
        if (!edge || typeof edge !== 'object') continue;
        const e = edge as Record<string, unknown>;
        if (e.rel === 'depends_on' && typeof e.from === 'string' && typeof e.to === 'string') {
          const list = depMap.get(e.from) ?? [];
          list.push(e.to);
          depMap.set(e.from, list);
        }
      }
    }
    for (const node of parsed.nodes) {
      if (!node || typeof node !== 'object') continue;
      const n = node as Record<string, unknown>;
      if (n.kind !== 'task' && n.kind !== 'test' && n.kind !== 'bug') continue;
      const id = typeof n.id === 'string' && n.id ? n.id : `N${out.length + 1}`;
      const label = typeof n.label === 'string' ? n.label.trim() : '';
      if (!label) continue;
      const deps = depMap.get(id);
      out.push({
        id,
        title: label,
        status: asStatus(n.status),
        ...(typeof n.details === 'string' && n.details ? { detail: n.details } : {}),
        ...(deps && deps.length > 0 ? { dependsOn: deps } : {}),
      });
    }
    return out;
  }

  if (topology === 'file_map') {
    if (Array.isArray(parsed.modules_and_files)) {
      for (const f of parsed.modules_and_files) {
        if (!f || typeof f !== 'object') continue;
        const r = f as Record<string, unknown>;
        const path = typeof r.path === 'string' ? r.path.trim() : '';
        if (!path) continue;
        const state = typeof r.state === 'string' ? r.state : 'read_only';
        if (state === 'read_only') continue;
        const status: ContextRewriteSubtaskStatus =
          state === 'edited_done'
            ? 'done'
            : state === 'edited_partial'
              ? 'in_progress'
              : 'todo';
        out.push({
          id: `F${out.length + 1}`,
          title: `${state}: ${path}`,
          status,
          files: [path],
        });
      }
    }
    if (Array.isArray(parsed.verification_and_remaining_queue)) {
      for (const q of parsed.verification_and_remaining_queue) {
        if (!q || typeof q !== 'object') continue;
        const r = q as Record<string, unknown>;
        const step = typeof r.step === 'string' ? r.step.trim() : '';
        if (!step) continue;
        out.push({
          id: `V${out.length + 1}`,
          title: step,
          status: asStatus(r.status),
          ...(typeof r.detail === 'string' && r.detail ? { detail: r.detail } : {}),
        });
      }
    }
  }
  return out;
}

export function extractMustKeepSteps(parsed: Readonly<Record<string, unknown>>): readonly string[] {
  return asStringArray(parsed.must_keep_steps) ?? [];
}

export function extractBeliefLedger(parsed: Readonly<Record<string, unknown>>): BeliefLedger | undefined {
  const raw = parsed.belief_ledger;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.hypotheses)) return undefined;
  const hypotheses: BeliefHypothesis[] = [];
  for (const item of obj.hypotheses) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const h = item as Record<string, unknown>;
    const id = typeof h.id === 'string' ? h.id.trim() : '';
    const statement = typeof h.statement === 'string' ? h.statement.trim() : '';
    const state =
      h.state === 'open' || h.state === 'supported' || h.state === 'refuted' || h.state === 'committed'
        ? h.state
        : undefined;
    const basis = h.basis === 'observed' || h.basis === 'inferred' ? h.basis : undefined;
    if (!id || !statement || !state || !basis) continue;
    const evidence: EvidenceQuoteRef[] = [];
    if (Array.isArray(h.evidence)) {
      for (const ref of h.evidence) {
        if (!ref || typeof ref !== 'object' || Array.isArray(ref)) continue;
        const r = ref as Record<string, unknown>;
        const step = typeof r.step === 'string' ? r.step.trim() : '';
        const quote = typeof r.quote === 'string' ? r.quote.trim() : '';
        if (step && quote) evidence.push({ step, quote });
      }
    }
    hypotheses.push({ id, statement, state, basis, evidence });
  }
  const leading =
    typeof obj.leading === 'string' && obj.leading.trim().length > 0 ? obj.leading.trim() : null;
  return { hypotheses, leading };
}

export interface SchemaValidationIssue {
  readonly path: string;
  readonly expected: string;
  readonly actual: string;
  readonly message: string;
}

export type SchemaValidationResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly issues: readonly SchemaValidationIssue[];
      readonly errorText: string;
    };

const STATUS_ALIASES: Readonly<Record<string, ContextRewriteSubtaskStatus>> = {
  done: 'done',
  completed: 'done',
  complete: 'done',
  finished: 'done',
  verified: 'done',
  in_progress: 'in_progress',
  'in-progress': 'in_progress',
  'in progress': 'in_progress',
  active: 'in_progress',
  running: 'in_progress',
  working: 'in_progress',
  todo: 'todo',
  pending: 'todo',
  not_started: 'todo',
  'not started': 'todo',
  queued: 'todo',
  open: 'todo',
  blocked: 'blocked',
  stuck: 'blocked',
  waiting: 'blocked',
};

const DAG_NODE_KINDS = new Set(['task', 'file', 'symbol', 'bug', 'edit', 'test']);
const DAG_EDGE_RELS = new Set([
  'depends_on',
  'blocks',
  'modifies',
  'calls',
  'caused_by',
  'verified_by',
]);
const FILE_MAP_STATES = new Set([
  'read_only',
  'edited_done',
  'edited_partial',
  'needs_edit',
  'needs_read',
  'test_file',
]);

const LEAKED_JSON_PATTERNS: readonly RegExp[] = [
  /\\?"\s*,\s*\\?"/u,
  /\\?"\s*:\s*\\?"/u,
  /\\?"\s*:\s*(?:true|false|null|-?\d+|\[|\{)/u,
  /\{\s*\\?"/u,
  /\\?"\s*\}/u,
  /\[\s*\{\s*\\?"/u,
  /\\?"\s*\}\s*\]/u,
];

function detectLeakedJsonStructure(value: string): boolean {
  return LEAKED_JSON_PATTERNS.some((pattern) => pattern.test(value));
}

function formatActualValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') {
    const clipped = value.length > 80 ? `${value.slice(0, 77)}...` : value;
    return JSON.stringify(clipped);
  }
  try {
    const serialized = JSON.stringify(value);
    if (!serialized) return String(value);
    return serialized.length > 80 ? `${serialized.slice(0, 77)}...` : serialized;
  } catch {
    return String(value);
  }
}

class ValidationCollector {
  readonly issues: SchemaValidationIssue[] = [];

  add(path: string, expected: string, actual: unknown, reason?: string): void {
    const actualStr = formatActualValue(actual);
    const message = reason
      ? `${path}: expected ${expected}, got ${actualStr} (${reason})`
      : `${path}: expected ${expected}, got ${actualStr}`;
    this.issues.push({ path, expected, actual: actualStr, message });
  }

  checkUnknownKeys(
    obj: Record<string, unknown>,
    allowedKeys: ReadonlySet<string>,
    path: string,
  ): void {
    for (const key of Object.keys(obj)) {
      if (!allowedKeys.has(key)) {
        this.add(
          `${path}.${key}`,
          `one of [${[...allowedKeys].join(', ')}]`,
          obj[key],
          `unknown field "${key}"`,
        );
      }
    }
  }

  requireObject(raw: unknown, path: string): Record<string, unknown> | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.add(path, 'object', raw);
      return undefined;
    }
    return raw as Record<string, unknown>;
  }

  requireString(
    raw: unknown,
    path: string,
    opts: { readonly nonEmpty?: boolean; readonly checkJsonLeak?: boolean } = {},
  ): string | undefined {
    if (typeof raw !== 'string') {
      this.add(path, 'string', raw);
      return undefined;
    }
    const trimmed = raw.trim();
    if (opts.nonEmpty !== false && trimmed.length === 0) {
      this.add(path, 'non-empty string', raw, 'cannot be empty');
      return undefined;
    }
    if (opts.checkJsonLeak !== false && detectLeakedJsonStructure(trimmed)) {
      this.add(
        path,
        'clean string without leaked JSON syntax',
        raw,
        'contains leaked JSON structure',
      );
      return undefined;
    }
    return trimmed;
  }

  optionalString(
    raw: unknown,
    path: string,
    opts: { readonly checkJsonLeak?: boolean } = {},
  ): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string') {
      this.add(path, 'string', raw);
      return undefined;
    }
    const trimmed = raw.trim();
    if (opts.checkJsonLeak !== false && trimmed.length > 0 && detectLeakedJsonStructure(trimmed)) {
      this.add(
        path,
        'clean string without leaked JSON syntax',
        raw,
        'contains leaked JSON structure',
      );
      return undefined;
    }
    return trimmed.length > 0 ? trimmed : undefined;
  }

  requireBoolean(raw: unknown, path: string): boolean | undefined {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string') {
      const lower = raw.trim().toLowerCase();
      if (lower === 'true') return true;
      if (lower === 'false') return false;
    }
    this.add(path, 'boolean (true | false)', raw);
    return undefined;
  }

  optionalBoolean(raw: unknown, path: string): boolean | undefined {
    if (raw === undefined || raw === null) return undefined;
    return this.requireBoolean(raw, path);
  }

  requireNumberInRange(
    raw: unknown,
    path: string,
    min: number,
    max: number,
  ): number | undefined {
    let num: number | undefined;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      num = raw;
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) num = parsed;
      }
    }
    if (num === undefined) {
      this.add(path, `number (${min}..${max})`, raw);
      return undefined;
    }
    if (num < min || num > max) {
      this.add(path, `number between ${min} and ${max}`, raw, 'out of range');
      return undefined;
    }
    return num;
  }

  requireStatus(raw: unknown, path: string): ContextRewriteSubtaskStatus | undefined {
    if (typeof raw === 'string') {
      const normalized = STATUS_ALIASES[raw.trim().toLowerCase()];
      if (normalized) return normalized;
    }
    this.add(path, '"done" | "in_progress" | "todo" | "blocked"', raw);
    return undefined;
  }

  requireEnum(raw: unknown, path: string, allowed: ReadonlySet<string>): string | undefined {
    if (typeof raw === 'string') {
      const lower = raw.trim().toLowerCase();
      if (allowed.has(lower)) return lower;
    }
    this.add(path, [...allowed].map((v) => `"${v}"`).join(' | '), raw);
    return undefined;
  }

  requireStringArray(
    raw: unknown,
    path: string,
    opts: { readonly nonEmptyItems?: boolean; readonly checkJsonLeak?: boolean } = {},
  ): string[] | undefined {
    if (!Array.isArray(raw)) {
      this.add(path, 'string[]', raw);
      return undefined;
    }
    const out: string[] = [];
    for (let i = 0; i < raw.length; i += 1) {
      const item = this.requireString(raw[i], `${path}[${i}]`, {
        nonEmpty: opts.nonEmptyItems ?? true,
        checkJsonLeak: opts.checkJsonLeak ?? true,
      });
      if (item !== undefined) out.push(item);
    }
    return out;
  }

  optionalStringArray(
    raw: unknown,
    path: string,
    opts: { readonly nonEmptyItems?: boolean; readonly checkJsonLeak?: boolean } = {},
  ): string[] | undefined {
    if (raw === undefined || raw === null) return undefined;
    return this.requireStringArray(raw, path, opts);
  }
}

const STAGE_STEP_KEYS = new Set(['id', 'title', 'name', 'label', 'description', 'done', 'blocked', 'note']);
const STAGE_KEYS = new Set(['id', 'title', 'name', 'label', 'status', 'progress_pct', 'steps']);
const INIT_STAGE_PLAN_KEYS = new Set(['request_summary', 'stages', 'out_of_scope']);
const UPDATE_STAGE_PROGRESS_KEYS = new Set(['stages', 'out_of_scope', 'stage_transition']);
const PATCH_WORK_STATE_KEYS = new Set([
  'belief_ledger',
  'mode',
  'request_summary',
  'stages',
  'out_of_scope',
  'stage_transition',
  'verified_facts',
  'open_questions',
  'do_not_repeat',
  'need_advisor',
  'advisor_question',
]);
const PATCH_WORK_STATE_MODES = new Set(['noop', 'patch']);
const FOLD_TURN_KEYS = new Set([
  'belief_ledger',
  'mode',
  'turn_index',
  'title',
  'status',
  'goal',
  'verified_facts',
  'files_touched',
  'edits_applied',
  'decisions_and_constraints',
  'do_not_repeat',
  'open_next',
  'must_keep_steps',
  'stages',
  'out_of_scope',
  'stage_transition',
  'need_advisor',
  'advisor_question',
]);
const PROMOTE_LEVEL_KEYS = new Set([
  'promotion_kind',
  'from_stage',
  'to_stage',
  'stages',
  'out_of_scope',
  'stage_transition',
  'hypothesis_or_plan',
  'verified_facts',
  'failed_or_blocked',
  'advisor_question',
]);
const PROMOTE_LEVEL_KINDS = new Set<ThinkerPromotionKind>([
  'stage_gate',
  'dead_end',
  'contradiction',
]);
const EVIDENCE_REF_KEYS = new Set(['step', 'quote']);
const CLAIM_BASES = new Set<ClaimBasis>(['observed', 'inferred']);
const BELIEF_LEDGER_KEYS = new Set(['hypotheses', 'leading', 'turn_index', 'mode']);
const BELIEF_HYPOTHESIS_KEYS = new Set(['id', 'statement', 'state', 'basis', 'evidence']);
const BELIEF_HYPOTHESIS_STATES = new Set<BeliefHypothesisState>([
  'open',
  'supported',
  'refuted',
  'committed',
]);
const PREPARE_REVIEW_KEYS = new Set(['kind', 'question', 'claims', 'gaps']);
const PREPARE_REVIEW_KINDS = new Set<PrepareReviewKind>(['answer_check', 'plan_check', 'stuck']);
const PREPARE_REVIEW_CLAIM_KEYS = new Set(['statement', 'basis', 'evidence']);
const CRYSTALLIZE_PLAN_KEYS = new Set([
  'root_cause',
  'affected_symbols',
  'proposed_changes',
  'invariants',
  'evidence',
  'unverified',
  'question',
]);

function parseStringEvidenceRef(raw: string): EvidenceQuoteRef | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const bracketMatch = /^\[?(E\d+|S\d+)\]?[\s:;\-—]+(.+)$/iu.exec(trimmed);
  if (bracketMatch) {
    const step = bracketMatch[1]!.toUpperCase();
    const quote = bracketMatch[2]!.trim().replace(/^["']|["']$/gu, '').trim();
    if (quote.length > 0) return { step, quote };
  }
  const bareId = /^\[?(E\d+|S\d+)\]?$/iu.exec(trimmed);
  if (bareId) {
    return { step: bareId[1]!.toUpperCase(), quote: '' };
  }
  return undefined;
}

function validateEvidenceRefArray(
  rawRefs: unknown,
  path: string,
  v: ValidationCollector,
  opts: { readonly optional?: boolean } = {},
): EvidenceQuoteRef[] {
  if (opts.optional && (rawRefs === undefined || rawRefs === null)) {
    return [];
  }
  if (!Array.isArray(rawRefs)) {
    v.add(path, 'array of { step, quote } evidence references', rawRefs);
    return [];
  }
  const refs: EvidenceQuoteRef[] = [];
  for (let i = 0; i < rawRefs.length; i += 1) {
    const rPath = `${path}[${i}]`;
    const entry = rawRefs[i];
    if (typeof entry === 'string') {
      const parsed = parseStringEvidenceRef(entry);
      if (parsed) {
        refs.push(parsed);
        continue;
      }
    }
    const rObj = v.requireObject(entry, rPath);
    if (!rObj) continue;
    v.checkUnknownKeys(rObj, EVIDENCE_REF_KEYS, rPath);
    const step = v.requireString(rObj.step, `${rPath}.step`, { checkJsonLeak: false });
    const quote = v.requireString(rObj.quote, `${rPath}.quote`, {
      nonEmpty: false,
      checkJsonLeak: false,
    });
    if (step !== undefined && quote !== undefined) {
      refs.push({ step, quote });
    }
  }
  return refs;
}

function validateBeliefLedger(
  rawLedger: unknown,
  path: string,
  v: ValidationCollector,
): BeliefLedger | undefined {
  const lObj = v.requireObject(rawLedger, path);
  if (!lObj) return undefined;
  v.checkUnknownKeys(lObj, BELIEF_LEDGER_KEYS, path);
  const hypotheses: BeliefHypothesis[] = [];
  if (!Array.isArray(lObj.hypotheses)) {
    v.add(`${path}.hypotheses`, 'array of hypothesis objects', lObj.hypotheses);
  } else {
    for (let i = 0; i < lObj.hypotheses.length; i += 1) {
      const hPath = `${path}.hypotheses[${i}]`;
      const hObj = v.requireObject(lObj.hypotheses[i], hPath);
      if (!hObj) continue;
      v.checkUnknownKeys(hObj, BELIEF_HYPOTHESIS_KEYS, hPath);
      const id = v.requireString(hObj.id, `${hPath}.id`, { checkJsonLeak: false });
      const statement = v.requireString(hObj.statement, `${hPath}.statement`, {
        checkJsonLeak: false,
      });
      const state = v.requireEnum(
        hObj.state,
        `${hPath}.state`,
        BELIEF_HYPOTHESIS_STATES,
      ) as BeliefHypothesisState | undefined;
      const basis =
        hObj.basis === undefined || hObj.basis === null
          ? ('inferred' as ClaimBasis)
          : (v.requireEnum(hObj.basis, `${hPath}.basis`, CLAIM_BASES) as ClaimBasis | undefined);
      const evidence = validateEvidenceRefArray(hObj.evidence, `${hPath}.evidence`, v, {
        optional: true,
      });
      if (id !== undefined && statement !== undefined && state !== undefined && basis !== undefined) {
        hypotheses.push({ id, statement, state, basis, evidence });
      }
    }
  }
  let leading: string | null = null;
  if (lObj.leading === null || lObj.leading === undefined) {
    leading = null;
  } else if (typeof lObj.leading === 'string') {
    const trimmed = lObj.leading.trim();
    leading = trimmed.length > 0 ? trimmed : null;
  } else {
    v.add(`${path}.leading`, 'string | null', lObj.leading);
  }
  return { hypotheses, leading };
}

function validateStageArray(
  rawStages: unknown,
  path: string,
  v: ValidationCollector,
  opts: { readonly checkJsonLeak?: boolean } = {},
): Record<string, unknown>[] {
  const checkJsonLeak = opts.checkJsonLeak ?? true;
  if (!Array.isArray(rawStages)) {
    v.add(path, 'array of stage objects', rawStages);
    return [];
  }
  const stages: Record<string, unknown>[] = [];
  for (let i = 0; i < rawStages.length; i += 1) {
    const sPath = `${path}[${i}]`;
    const sObj = v.requireObject(rawStages[i], sPath);
    if (!sObj) continue;
    v.checkUnknownKeys(sObj, STAGE_KEYS, sPath);
    const id = v.requireString(sObj.id, `${sPath}.id`, { checkJsonLeak });
    const rawStageTitle =
      sObj.title ?? sObj.name ?? sObj.label ?? (typeof id === 'string' ? id : undefined);
    const title = v.requireString(rawStageTitle, `${sPath}.title`, { checkJsonLeak });
    const status = v.requireStatus(sObj.status, `${sPath}.status`);
    const rawPct =
      sObj.progress_pct === undefined || sObj.progress_pct === null
        ? status === 'done'
          ? 100
          : 0
        : sObj.progress_pct;
    const progressPct = v.requireNumberInRange(rawPct, `${sPath}.progress_pct`, 0, 100);
    const steps: Record<string, unknown>[] = [];
    if (sObj.steps !== undefined && sObj.steps !== null) {
      if (!Array.isArray(sObj.steps)) {
        v.add(`${sPath}.steps`, 'array of step objects', sObj.steps);
      } else {
        for (let j = 0; j < sObj.steps.length; j += 1) {
          const cPath = `${sPath}.steps[${j}]`;
          const cObj = v.requireObject(sObj.steps[j], cPath);
          if (!cObj) continue;
          v.checkUnknownKeys(cObj, STAGE_STEP_KEYS, cPath);
          const cid = v.requireString(cObj.id, `${cPath}.id`, { checkJsonLeak });
          const rawStepTitle =
            cObj.title ??
            cObj.name ??
            cObj.label ??
            cObj.description ??
            cObj.note ??
            (typeof cid === 'string' ? cid : undefined);
          const ctitle = v.requireString(rawStepTitle, `${cPath}.title`, { checkJsonLeak });
          const done =
            cObj.done === undefined || cObj.done === null
              ? status === 'done'
              : v.requireBoolean(cObj.done, `${cPath}.done`);
          const blocked = v.optionalBoolean(cObj.blocked, `${cPath}.blocked`);
          const note = v.optionalString(cObj.note, `${cPath}.note`, { checkJsonLeak });
          if (cid !== undefined && ctitle !== undefined && done !== undefined) {
            steps.push({
              id: cid,
              title: ctitle,
              done,
              ...(blocked !== undefined ? { blocked } : {}),
              ...(note !== undefined ? { note } : {}),
            });
          }
        }
      }
    }
    if (
      id !== undefined &&
      title !== undefined &&
      status !== undefined &&
      progressPct !== undefined
    ) {
      stages.push({
        id,
        title,
        status,
        progress_pct: snapProgressPct(progressPct) ?? progressPct,
        steps,
      });
    }
  }
  return stages;
}

const FLAT_LIST_KEYS = new Set([
  'global_constraints',
  'tasks',
  'dead_ends_and_do_not_repeat',
  'must_keep_steps',
]);
const FLAT_LIST_TASK_KEYS = new Set([
  'id',
  'title',
  'status',
  'files_and_symbols',
  'facts_and_edits',
  'verification_or_blocker',
  'next_action',
  'source_steps',
]);

const TREE_KEYS = new Set([
  'root_goal',
  'global_constraints',
  'branches',
  'dead_ends_and_do_not_repeat',
  'must_keep_steps',
]);
const TREE_BRANCH_KEYS = new Set(['id', 'area', 'status', 'summary', 'children']);
const TREE_CHILD_KEYS = new Set([
  'id',
  'title',
  'status',
  'files_and_symbols',
  'facts_and_edits',
  'next_action',
  'source_steps',
]);

const DAG_KEYS = new Set([
  'global_constraints',
  'nodes',
  'edges',
  'ready_frontier_next_actions',
  'dead_ends_and_do_not_repeat',
  'must_keep_steps',
]);
const DAG_NODE_KEYS = new Set(['id', 'kind', 'label', 'status', 'details', 'source_steps']);
const DAG_EDGE_KEYS = new Set(['from', 'rel', 'to', 'note']);

const NESTED_GRAPH_KEYS = new Set([
  'global_constraints',
  'out_of_scope',
  'stage_transition',
  'epics',
  'code_relations',
  'dead_ends_and_do_not_repeat',
  'must_keep_steps',
]);
const NESTED_GRAPH_EPIC_KEYS = new Set([
  'id',
  'title',
  'status',
  'progress_pct',
  'depends_on',
  'subtasks',
]);
const NESTED_GRAPH_SUBTASK_KEYS = new Set([
  'id',
  'title',
  'status',
  'done',
  'depends_on',
  'blocks',
  'touches_files',
  'facts_and_edits',
  'next_action',
  'source_steps',
]);

const FILE_MAP_KEYS = new Set([
  'global_constraints',
  'modules_and_files',
  'verification_and_remaining_queue',
  'dead_ends_and_do_not_repeat',
  'must_keep_steps',
]);
const FILE_MAP_MODULE_KEYS = new Set([
  'path',
  'state',
  'key_symbols_and_lines',
  'edits_applied',
  'pending_work',
  'links',
  'source_steps',
]);
const FILE_MAP_QUEUE_KEYS = new Set(['step', 'status', 'detail']);

/**
 * Deterministically validates and safely normalizes/coerces payloads for
 * `init_stage_plan`, `update_stage_progress`, and all `emit_context_*` tools.
 * Rejects missing required fields, unknown fields, out-of-range/invalid enums,
 * and leaked JSON structure inside string fields, emitting a readable error
 * suitable for LLM self-repair.
 */
export interface StructurerPayloadValidationOptions {
  readonly requireBeliefLedger?: boolean;
}

export function validateAndNormalizeStructurerPayload(
  toolName: string,
  rawPayload: unknown,
  options?: StructurerPayloadValidationOptions,
): SchemaValidationResult {
  const v = new ValidationCollector();
  const root = v.requireObject(rawPayload, '$');
  if (!root) {
    return buildValidationFailure(toolName, v.issues);
  }

  let normalized: Record<string, unknown> = {};

  if (toolName === INIT_STAGE_PLAN_SPEC.toolName) {
    v.checkUnknownKeys(root, INIT_STAGE_PLAN_KEYS, '$');
    const requestSummary = v.requireString(root.request_summary, '$.request_summary');
    const stages = validateStageArray(root.stages, '$.stages', v);
    const outOfScope = v.requireStringArray(root.out_of_scope, '$.out_of_scope');
    if (requestSummary !== undefined && outOfScope !== undefined) {
      normalized = {
        request_summary: requestSummary,
        stages,
        out_of_scope: outOfScope,
      };
    }
  } else if (toolName === UPDATE_STAGE_PROGRESS_SPEC.toolName) {
    v.checkUnknownKeys(root, UPDATE_STAGE_PROGRESS_KEYS, '$');
    const stages = validateStageArray(root.stages, '$.stages', v);
    const outOfScope = v.optionalStringArray(root.out_of_scope, '$.out_of_scope');
    const stageTransition = v.optionalString(root.stage_transition, '$.stage_transition');
    normalized = {
      stages,
      ...(outOfScope !== undefined ? { out_of_scope: outOfScope } : {}),
      ...(stageTransition !== undefined ? { stage_transition: stageTransition } : {}),
    };
  } else if (toolName === UNIFIED_PATCH_WORK_STATE_SPEC.toolName) {
    v.checkUnknownKeys(root, PATCH_WORK_STATE_KEYS, '$');
    const beliefLedger =
      root.belief_ledger !== undefined && root.belief_ledger !== null
        ? validateBeliefLedger(root.belief_ledger, '$.belief_ledger', v)
        : options?.requireBeliefLedger
          ? (v.add(
              '$.belief_ledger',
              '{ hypotheses: [...], leading: string | null }',
              root.belief_ledger,
              'required when belief_ledger mode is active',
            ),
            undefined)
          : undefined;
    const mode = v.requireEnum(root.mode, '$.mode', PATCH_WORK_STATE_MODES);
    const requestSummary = v.optionalString(root.request_summary, '$.request_summary', {
      checkJsonLeak: false,
    });
    const stages =
      root.stages !== undefined && root.stages !== null
        ? validateStageArray(root.stages, '$.stages', v, { checkJsonLeak: false })
        : undefined;
    const outOfScope = v.optionalStringArray(root.out_of_scope, '$.out_of_scope', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const stageTransition = v.optionalString(root.stage_transition, '$.stage_transition', {
      checkJsonLeak: false,
    });
    const verifiedFacts = v.optionalStringArray(root.verified_facts, '$.verified_facts', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const openQuestions = v.optionalStringArray(root.open_questions, '$.open_questions', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const doNotRepeat = v.optionalStringArray(root.do_not_repeat, '$.do_not_repeat', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const needAdvisor = v.optionalBoolean(root.need_advisor, '$.need_advisor');
    const advisorQuestion = v.optionalString(root.advisor_question, '$.advisor_question', {
      checkJsonLeak: false,
    });
    normalized = {
      ...(beliefLedger !== undefined ? { belief_ledger: beliefLedger } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(requestSummary !== undefined ? { request_summary: requestSummary } : {}),
      ...(stages !== undefined ? { stages } : {}),
      ...(outOfScope !== undefined ? { out_of_scope: outOfScope.filter((s) => s.length > 0) } : {}),
      ...(stageTransition !== undefined ? { stage_transition: stageTransition } : {}),
      ...(verifiedFacts !== undefined
        ? { verified_facts: verifiedFacts.filter((s) => s.length > 0) }
        : {}),
      ...(openQuestions !== undefined
        ? { open_questions: openQuestions.filter((s) => s.length > 0) }
        : {}),
      ...(doNotRepeat !== undefined
        ? { do_not_repeat: doNotRepeat.filter((s) => s.length > 0) }
        : {}),
      ...(needAdvisor !== undefined ? { need_advisor: needAdvisor } : {}),
      ...(advisorQuestion !== undefined ? { advisor_question: advisorQuestion } : {}),
    };
  } else if (toolName === UNIFIED_FOLD_TURN_SPEC.toolName) {
    v.checkUnknownKeys(root, FOLD_TURN_KEYS, '$');
    const beliefLedger =
      root.belief_ledger !== undefined && root.belief_ledger !== null
        ? validateBeliefLedger(root.belief_ledger, '$.belief_ledger', v)
        : options?.requireBeliefLedger
          ? (v.add(
              '$.belief_ledger',
              '{ hypotheses: [...], leading: string | null }',
              root.belief_ledger,
              'required when belief_ledger mode is active',
            ),
            undefined)
          : undefined;
    const turnIndexRaw = v.requireNumberInRange(root.turn_index, '$.turn_index', 1, 100_000);
    const title = v.requireString(root.title, '$.title', { checkJsonLeak: false });
    const status = v.requireStatus(root.status, '$.status');
    const goal = v.requireString(root.goal, '$.goal', { nonEmpty: false, checkJsonLeak: false });
    const verifiedFacts = v.requireStringArray(root.verified_facts, '$.verified_facts', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const filesTouched =
      root.files_touched === undefined || root.files_touched === null
        ? []
        : v.requireStringArray(root.files_touched, '$.files_touched', {
            nonEmptyItems: false,
            checkJsonLeak: false,
          });
    const editsApplied =
      root.edits_applied === undefined || root.edits_applied === null
        ? []
        : v.requireStringArray(root.edits_applied, '$.edits_applied', {
            nonEmptyItems: false,
            checkJsonLeak: false,
          });
    const decisionsAndConstraints =
      root.decisions_and_constraints === undefined || root.decisions_and_constraints === null
        ? []
        : v.requireStringArray(root.decisions_and_constraints, '$.decisions_and_constraints', {
            nonEmptyItems: false,
            checkJsonLeak: false,
          });
    const doNotRepeat =
      root.do_not_repeat === undefined || root.do_not_repeat === null
        ? []
        : v.requireStringArray(root.do_not_repeat, '$.do_not_repeat', {
            nonEmptyItems: false,
            checkJsonLeak: false,
          });
    const openNext =
      root.open_next === undefined || root.open_next === null
        ? []
        : v.requireStringArray(root.open_next, '$.open_next', {
            nonEmptyItems: false,
            checkJsonLeak: false,
          });
    const mustKeepSteps =
      root.must_keep_steps === undefined || root.must_keep_steps === null
        ? []
        : v.requireStringArray(root.must_keep_steps, '$.must_keep_steps', {
            nonEmptyItems: false,
            checkJsonLeak: false,
          });
    const stages =
      root.stages !== undefined && root.stages !== null
        ? validateStageArray(root.stages, '$.stages', v, { checkJsonLeak: false })
        : undefined;
    const outOfScope = v.optionalStringArray(root.out_of_scope, '$.out_of_scope', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const stageTransition = v.optionalString(root.stage_transition, '$.stage_transition', {
      checkJsonLeak: false,
    });
    const needAdvisor = v.optionalBoolean(root.need_advisor, '$.need_advisor');
    const advisorQuestion = v.optionalString(root.advisor_question, '$.advisor_question', {
      checkJsonLeak: false,
    });
    normalized = {
      ...(beliefLedger !== undefined ? { belief_ledger: beliefLedger } : {}),
      turn_index: turnIndexRaw !== undefined ? Math.max(1, Math.floor(turnIndexRaw)) : 1,
      title: title ?? '',
      status: status ?? 'in_progress',
      goal: goal ?? '',
      verified_facts: (verifiedFacts ?? []).filter((s) => s.length > 0),
      files_touched: (filesTouched ?? []).filter((s) => s.length > 0),
      edits_applied: (editsApplied ?? []).filter((s) => s.length > 0),
      decisions_and_constraints: (decisionsAndConstraints ?? []).filter((s) => s.length > 0),
      do_not_repeat: (doNotRepeat ?? []).filter((s) => s.length > 0),
      open_next: (openNext ?? []).filter((s) => s.length > 0),
      must_keep_steps: (mustKeepSteps ?? []).filter((s) => s.length > 0),
      ...(stages !== undefined ? { stages } : {}),
      ...(outOfScope !== undefined ? { out_of_scope: outOfScope.filter((s) => s.length > 0) } : {}),
      ...(stageTransition !== undefined ? { stage_transition: stageTransition } : {}),
      ...(needAdvisor !== undefined ? { need_advisor: needAdvisor } : {}),
      ...(advisorQuestion !== undefined ? { advisor_question: advisorQuestion } : {}),
    };
  } else if (toolName === UNIFIED_PROMOTE_LEVEL_SPEC.toolName) {
    v.checkUnknownKeys(root, PROMOTE_LEVEL_KEYS, '$');
    const promotionKind = v.requireEnum(
      root.promotion_kind,
      '$.promotion_kind',
      PROMOTE_LEVEL_KINDS,
    );
    const fromStage = v.requireString(root.from_stage, '$.from_stage', { checkJsonLeak: false });
    const toStage = v.optionalString(root.to_stage, '$.to_stage', { checkJsonLeak: false });
    const stages =
      root.stages !== undefined && root.stages !== null
        ? validateStageArray(root.stages, '$.stages', v, { checkJsonLeak: false })
        : undefined;
    const outOfScope = v.optionalStringArray(root.out_of_scope, '$.out_of_scope', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const stageTransition = v.optionalString(root.stage_transition, '$.stage_transition', {
      checkJsonLeak: false,
    });
    const hypothesisOrPlan = v.requireString(root.hypothesis_or_plan, '$.hypothesis_or_plan', {
      checkJsonLeak: false,
    });
    const verifiedFacts = v.requireStringArray(root.verified_facts, '$.verified_facts', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const failedOrBlocked = v.optionalStringArray(root.failed_or_blocked, '$.failed_or_blocked', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const advisorQuestion = v.requireString(root.advisor_question, '$.advisor_question', {
      checkJsonLeak: false,
    });
    normalized = {
      ...(promotionKind !== undefined ? { promotion_kind: promotionKind } : {}),
      ...(fromStage !== undefined ? { from_stage: fromStage } : {}),
      ...(toStage !== undefined ? { to_stage: toStage } : {}),
      ...(stages !== undefined ? { stages } : {}),
      ...(outOfScope !== undefined ? { out_of_scope: outOfScope.filter((s) => s.length > 0) } : {}),
      ...(stageTransition !== undefined ? { stage_transition: stageTransition } : {}),
      ...(hypothesisOrPlan !== undefined ? { hypothesis_or_plan: hypothesisOrPlan } : {}),
      verified_facts: (verifiedFacts ?? []).filter((s) => s.length > 0),
      ...(failedOrBlocked !== undefined
        ? { failed_or_blocked: failedOrBlocked.filter((s) => s.length > 0) }
        : {}),
      ...(advisorQuestion !== undefined ? { advisor_question: advisorQuestion } : {}),
    };
  } else if (toolName === UNIFIED_PREPARE_REVIEW_SPEC.toolName) {
    v.checkUnknownKeys(root, PREPARE_REVIEW_KEYS, '$');
    const kind = v.requireEnum(root.kind, '$.kind', PREPARE_REVIEW_KINDS) as
      | PrepareReviewKind
      | undefined;
    const question = v.requireString(root.question, '$.question', {
      nonEmpty: false,
      checkJsonLeak: false,
    });
    const claims: PreparedReviewClaim[] = [];
    if (!Array.isArray(root.claims)) {
      v.add('$.claims', 'array of claim objects', root.claims);
    } else {
      for (let i = 0; i < root.claims.length; i += 1) {
        const cPath = `$.claims[${i}]`;
        const cObj = v.requireObject(root.claims[i], cPath);
        if (!cObj) continue;
        v.checkUnknownKeys(cObj, PREPARE_REVIEW_CLAIM_KEYS, cPath);
        const statement = v.requireString(cObj.statement, `${cPath}.statement`, {
          checkJsonLeak: false,
        });
        const basis = v.requireEnum(cObj.basis, `${cPath}.basis`, CLAIM_BASES) as
          | ClaimBasis
          | undefined;
        const evidence = validateEvidenceRefArray(cObj.evidence, `${cPath}.evidence`, v);
        if (statement !== undefined && basis !== undefined) {
          claims.push({ statement, basis, evidence });
        }
      }
    }
    const gaps = v.requireStringArray(root.gaps, '$.gaps', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    normalized = {
      ...(kind !== undefined ? { kind } : {}),
      question: question ?? '',
      claims,
      gaps: (gaps ?? []).filter((s) => s.length > 0),
    };
  } else if (toolName === UNIFIED_CRYSTALLIZE_PLAN_SPEC.toolName) {
    v.checkUnknownKeys(root, CRYSTALLIZE_PLAN_KEYS, '$');
    const rootCause = v.requireString(root.root_cause, '$.root_cause', {
      nonEmpty: false,
      checkJsonLeak: false,
    });
    const affectedSymbols = v.requireStringArray(root.affected_symbols, '$.affected_symbols', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const proposedChanges = v.requireStringArray(root.proposed_changes, '$.proposed_changes', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const invariants = v.requireStringArray(root.invariants, '$.invariants', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const evidence = validateEvidenceRefArray(root.evidence, '$.evidence', v);
    const unverified = v.requireStringArray(root.unverified, '$.unverified', {
      nonEmptyItems: false,
      checkJsonLeak: false,
    });
    const question = v.requireString(root.question, '$.question', {
      nonEmpty: false,
      checkJsonLeak: false,
    });
    normalized = {
      root_cause: rootCause ?? '',
      affected_symbols: (affectedSymbols ?? []).filter((s) => s.length > 0),
      proposed_changes: (proposedChanges ?? []).filter((s) => s.length > 0),
      invariants: (invariants ?? []).filter((s) => s.length > 0),
      evidence,
      unverified: (unverified ?? []).filter((s) => s.length > 0),
      question: question ?? '',
    };
  } else if (toolName === STRUCTURER_TOPOLOGY_SPECS.flat_list.toolName) {
    v.checkUnknownKeys(root, FLAT_LIST_KEYS, '$');
    const globalConstraints = v.requireStringArray(root.global_constraints, '$.global_constraints');
    const deadEnds = v.requireStringArray(
      root.dead_ends_and_do_not_repeat,
      '$.dead_ends_and_do_not_repeat',
      { checkJsonLeak: false },
    );
    const mustKeepSteps = v.requireStringArray(root.must_keep_steps, '$.must_keep_steps');
    const tasks: Record<string, unknown>[] = [];
    if (!Array.isArray(root.tasks)) {
      v.add('$.tasks', 'array of task objects', root.tasks);
    } else {
      for (let i = 0; i < root.tasks.length; i += 1) {
        const tPath = `$.tasks[${i}]`;
        const tObj = v.requireObject(root.tasks[i], tPath);
        if (!tObj) continue;
        v.checkUnknownKeys(tObj, FLAT_LIST_TASK_KEYS, tPath);
        const id = v.requireString(tObj.id, `${tPath}.id`);
        const title = v.requireString(tObj.title, `${tPath}.title`);
        const status = v.requireStatus(tObj.status, `${tPath}.status`);
        const filesAndSymbols = v.optionalStringArray(
          tObj.files_and_symbols,
          `${tPath}.files_and_symbols`,
          { checkJsonLeak: false },
        );
        const factsAndEdits = v.requireStringArray(tObj.facts_and_edits, `${tPath}.facts_and_edits`, {
          checkJsonLeak: false,
        });
        const verificationOrBlocker = v.optionalString(
          tObj.verification_or_blocker,
          `${tPath}.verification_or_blocker`,
          { checkJsonLeak: false },
        );
        const nextAction = v.requireString(tObj.next_action, `${tPath}.next_action`, {
          nonEmpty: false,
          checkJsonLeak: false,
        });
        const sourceSteps = v.optionalStringArray(tObj.source_steps, `${tPath}.source_steps`);
        if (
          id !== undefined &&
          title !== undefined &&
          status !== undefined &&
          factsAndEdits !== undefined &&
          nextAction !== undefined
        ) {
          tasks.push({
            id,
            title,
            status,
            ...(filesAndSymbols !== undefined ? { files_and_symbols: filesAndSymbols } : {}),
            facts_and_edits: factsAndEdits,
            ...(verificationOrBlocker !== undefined
              ? { verification_or_blocker: verificationOrBlocker }
              : {}),
            next_action: nextAction,
            ...(sourceSteps !== undefined ? { source_steps: sourceSteps } : {}),
          });
        }
      }
    }
    normalized = {
      global_constraints: globalConstraints ?? [],
      tasks,
      dead_ends_and_do_not_repeat: deadEnds ?? [],
      must_keep_steps: mustKeepSteps ?? [],
    };
  } else if (toolName === STRUCTURER_TOPOLOGY_SPECS.tree.toolName) {
    v.checkUnknownKeys(root, TREE_KEYS, '$');
    const rootGoal = v.requireString(root.root_goal, '$.root_goal');
    const globalConstraints = v.requireStringArray(root.global_constraints, '$.global_constraints');
    const deadEnds = v.requireStringArray(
      root.dead_ends_and_do_not_repeat,
      '$.dead_ends_and_do_not_repeat',
      { checkJsonLeak: false },
    );
    const mustKeepSteps = v.requireStringArray(root.must_keep_steps, '$.must_keep_steps');
    const branches: Record<string, unknown>[] = [];
    if (!Array.isArray(root.branches)) {
      v.add('$.branches', 'array of branch objects', root.branches);
    } else {
      for (let i = 0; i < root.branches.length; i += 1) {
        const bPath = `$.branches[${i}]`;
        const bObj = v.requireObject(root.branches[i], bPath);
        if (!bObj) continue;
        v.checkUnknownKeys(bObj, TREE_BRANCH_KEYS, bPath);
        const id = v.requireString(bObj.id, `${bPath}.id`);
        const area = v.requireString(bObj.area, `${bPath}.area`);
        const status = v.requireStatus(bObj.status, `${bPath}.status`);
        const summary = v.optionalString(bObj.summary, `${bPath}.summary`, { checkJsonLeak: false });
        const children: Record<string, unknown>[] = [];
        if (!Array.isArray(bObj.children)) {
          v.add(`${bPath}.children`, 'array of child task objects', bObj.children);
        } else {
          for (let j = 0; j < bObj.children.length; j += 1) {
            const cPath = `${bPath}.children[${j}]`;
            const cObj = v.requireObject(bObj.children[j], cPath);
            if (!cObj) continue;
            v.checkUnknownKeys(cObj, TREE_CHILD_KEYS, cPath);
            const cid = v.requireString(cObj.id, `${cPath}.id`);
            const ctitle = v.requireString(cObj.title, `${cPath}.title`);
            const cstatus = v.requireStatus(cObj.status, `${cPath}.status`);
            const filesAndSymbols = v.optionalStringArray(
              cObj.files_and_symbols,
              `${cPath}.files_and_symbols`,
              { checkJsonLeak: false },
            );
            const factsAndEdits = v.requireStringArray(
              cObj.facts_and_edits,
              `${cPath}.facts_and_edits`,
              { checkJsonLeak: false },
            );
            const nextAction = v.optionalString(cObj.next_action, `${cPath}.next_action`, {
              checkJsonLeak: false,
            });
            const sourceSteps = v.optionalStringArray(cObj.source_steps, `${cPath}.source_steps`);
            if (
              cid !== undefined &&
              ctitle !== undefined &&
              cstatus !== undefined &&
              factsAndEdits !== undefined
            ) {
              children.push({
                id: cid,
                title: ctitle,
                status: cstatus,
                ...(filesAndSymbols !== undefined ? { files_and_symbols: filesAndSymbols } : {}),
                facts_and_edits: factsAndEdits,
                ...(nextAction !== undefined ? { next_action: nextAction } : {}),
                ...(sourceSteps !== undefined ? { source_steps: sourceSteps } : {}),
              });
            }
          }
        }
        if (id !== undefined && area !== undefined && status !== undefined) {
          branches.push({
            id,
            area,
            status,
            ...(summary !== undefined ? { summary } : {}),
            children,
          });
        }
      }
    }
    normalized = {
      root_goal: rootGoal ?? '',
      global_constraints: globalConstraints ?? [],
      branches,
      dead_ends_and_do_not_repeat: deadEnds ?? [],
      must_keep_steps: mustKeepSteps ?? [],
    };
  } else if (toolName === STRUCTURER_TOPOLOGY_SPECS.dag.toolName) {
    v.checkUnknownKeys(root, DAG_KEYS, '$');
    const globalConstraints = v.requireStringArray(root.global_constraints, '$.global_constraints');
    const readyFrontier = v.requireStringArray(
      root.ready_frontier_next_actions,
      '$.ready_frontier_next_actions',
      { checkJsonLeak: false },
    );
    const deadEnds = v.requireStringArray(
      root.dead_ends_and_do_not_repeat,
      '$.dead_ends_and_do_not_repeat',
      { checkJsonLeak: false },
    );
    const mustKeepSteps = v.requireStringArray(root.must_keep_steps, '$.must_keep_steps');
    const nodes: Record<string, unknown>[] = [];
    if (!Array.isArray(root.nodes)) {
      v.add('$.nodes', 'array of DAG node objects', root.nodes);
    } else {
      for (let i = 0; i < root.nodes.length; i += 1) {
        const nPath = `$.nodes[${i}]`;
        const nObj = v.requireObject(root.nodes[i], nPath);
        if (!nObj) continue;
        v.checkUnknownKeys(nObj, DAG_NODE_KEYS, nPath);
        const id = v.requireString(nObj.id, `${nPath}.id`);
        const kind = v.requireEnum(nObj.kind, `${nPath}.kind`, DAG_NODE_KINDS);
        const label = v.requireString(nObj.label, `${nPath}.label`);
        let status: string | undefined;
        if (typeof nObj.status === 'string') {
          const lower = nObj.status.trim().toLowerCase();
          if (lower === 'verified' || lower === 'observed') {
            status = lower;
          } else {
            status = v.requireStatus(nObj.status, `${nPath}.status`);
          }
        } else {
          v.add(
            `${nPath}.status`,
            '"done" | "in_progress" | "todo" | "blocked" | "verified" | "observed"',
            nObj.status,
          );
        }
        const details = v.requireString(nObj.details, `${nPath}.details`, {
          nonEmpty: false,
          checkJsonLeak: false,
        });
        const sourceSteps = v.optionalStringArray(nObj.source_steps, `${nPath}.source_steps`);
        if (
          id !== undefined &&
          kind !== undefined &&
          label !== undefined &&
          status !== undefined &&
          details !== undefined
        ) {
          nodes.push({
            id,
            kind,
            label,
            status,
            details,
            ...(sourceSteps !== undefined ? { source_steps: sourceSteps } : {}),
          });
        }
      }
    }
    const edges: Record<string, unknown>[] = [];
    if (!Array.isArray(root.edges)) {
      v.add('$.edges', 'array of DAG edge objects', root.edges);
    } else {
      for (let i = 0; i < root.edges.length; i += 1) {
        const ePath = `$.edges[${i}]`;
        const eObj = v.requireObject(root.edges[i], ePath);
        if (!eObj) continue;
        v.checkUnknownKeys(eObj, DAG_EDGE_KEYS, ePath);
        const from = v.requireString(eObj.from, `${ePath}.from`);
        const rel = v.requireEnum(eObj.rel, `${ePath}.rel`, DAG_EDGE_RELS);
        const to = v.requireString(eObj.to, `${ePath}.to`);
        const note = v.optionalString(eObj.note, `${ePath}.note`);
        if (from !== undefined && rel !== undefined && to !== undefined) {
          edges.push({ from, rel, to, ...(note !== undefined ? { note } : {}) });
        }
      }
    }
    normalized = {
      global_constraints: globalConstraints ?? [],
      nodes,
      edges,
      ready_frontier_next_actions: readyFrontier ?? [],
      dead_ends_and_do_not_repeat: deadEnds ?? [],
      must_keep_steps: mustKeepSteps ?? [],
    };
  } else if (toolName === STRUCTURER_TOPOLOGY_SPECS.nested_graph.toolName) {
    v.checkUnknownKeys(root, NESTED_GRAPH_KEYS, '$');
    const globalConstraints = v.requireStringArray(root.global_constraints, '$.global_constraints');
    const outOfScope = v.optionalStringArray(root.out_of_scope, '$.out_of_scope');
    const stageTransition = v.optionalString(root.stage_transition, '$.stage_transition');
    const codeRelations = v.requireStringArray(root.code_relations, '$.code_relations', {
      checkJsonLeak: false,
    });
    const deadEnds = v.requireStringArray(
      root.dead_ends_and_do_not_repeat,
      '$.dead_ends_and_do_not_repeat',
      { checkJsonLeak: false },
    );
    const mustKeepSteps = v.requireStringArray(root.must_keep_steps, '$.must_keep_steps');
    const epics: Record<string, unknown>[] = [];
    if (!Array.isArray(root.epics)) {
      v.add('$.epics', 'array of epic objects', root.epics);
    } else {
      for (let i = 0; i < root.epics.length; i += 1) {
        const ePath = `$.epics[${i}]`;
        const eObj = v.requireObject(root.epics[i], ePath);
        if (!eObj) continue;
        v.checkUnknownKeys(eObj, NESTED_GRAPH_EPIC_KEYS, ePath);
        const id = v.requireString(eObj.id, `${ePath}.id`);
        const title = v.requireString(eObj.title, `${ePath}.title`);
        const status = v.requireStatus(eObj.status, `${ePath}.status`);
        const progressPct =
          eObj.progress_pct !== undefined && eObj.progress_pct !== null
            ? v.requireNumberInRange(eObj.progress_pct, `${ePath}.progress_pct`, 0, 100)
            : undefined;
        const dependsOn = v.optionalStringArray(eObj.depends_on, `${ePath}.depends_on`);
        const subtasks: Record<string, unknown>[] = [];
        if (!Array.isArray(eObj.subtasks)) {
          v.add(`${ePath}.subtasks`, 'array of subtask objects', eObj.subtasks);
        } else {
          for (let j = 0; j < eObj.subtasks.length; j += 1) {
            const sPath = `${ePath}.subtasks[${j}]`;
            const sObj = v.requireObject(eObj.subtasks[j], sPath);
            if (!sObj) continue;
            v.checkUnknownKeys(sObj, NESTED_GRAPH_SUBTASK_KEYS, sPath);
            const sid = v.requireString(sObj.id, `${sPath}.id`);
            const stitle = v.requireString(sObj.title, `${sPath}.title`);
            const sstatus = v.requireStatus(sObj.status, `${sPath}.status`);
            const done = v.optionalBoolean(sObj.done, `${sPath}.done`);
            const sDependsOn = v.optionalStringArray(sObj.depends_on, `${sPath}.depends_on`);
            const blocks = v.optionalStringArray(sObj.blocks, `${sPath}.blocks`);
            const touchesFiles = v.optionalStringArray(
              sObj.touches_files,
              `${sPath}.touches_files`,
            );
            const factsAndEdits = v.requireStringArray(
              sObj.facts_and_edits,
              `${sPath}.facts_and_edits`,
              { checkJsonLeak: false },
            );
            const nextAction = v.optionalString(sObj.next_action, `${sPath}.next_action`, {
              checkJsonLeak: false,
            });
            const sourceSteps = v.optionalStringArray(sObj.source_steps, `${sPath}.source_steps`);
            if (
              sid !== undefined &&
              stitle !== undefined &&
              sstatus !== undefined &&
              factsAndEdits !== undefined
            ) {
              subtasks.push({
                id: sid,
                title: stitle,
                status: sstatus,
                ...(done !== undefined ? { done } : {}),
                ...(sDependsOn !== undefined ? { depends_on: sDependsOn } : {}),
                ...(blocks !== undefined ? { blocks } : {}),
                ...(touchesFiles !== undefined ? { touches_files: touchesFiles } : {}),
                facts_and_edits: factsAndEdits,
                ...(nextAction !== undefined ? { next_action: nextAction } : {}),
                ...(sourceSteps !== undefined ? { source_steps: sourceSteps } : {}),
              });
            }
          }
        }
        if (id !== undefined && title !== undefined && status !== undefined) {
          epics.push({
            id,
            title,
            status,
            ...(progressPct !== undefined
              ? { progress_pct: snapProgressPct(progressPct) ?? progressPct }
              : {}),
            ...(dependsOn !== undefined ? { depends_on: dependsOn } : {}),
            subtasks,
          });
        }
      }
    }
    normalized = {
      global_constraints: globalConstraints ?? [],
      ...(outOfScope !== undefined ? { out_of_scope: outOfScope } : {}),
      ...(stageTransition !== undefined ? { stage_transition: stageTransition } : {}),
      epics,
      code_relations: codeRelations ?? [],
      dead_ends_and_do_not_repeat: deadEnds ?? [],
      must_keep_steps: mustKeepSteps ?? [],
    };
  } else if (toolName === STRUCTURER_TOPOLOGY_SPECS.file_map.toolName) {
    v.checkUnknownKeys(root, FILE_MAP_KEYS, '$');
    const globalConstraints = v.requireStringArray(root.global_constraints, '$.global_constraints');
    const deadEnds = v.requireStringArray(
      root.dead_ends_and_do_not_repeat,
      '$.dead_ends_and_do_not_repeat',
      { checkJsonLeak: false },
    );
    const mustKeepSteps = v.requireStringArray(root.must_keep_steps, '$.must_keep_steps');
    const modulesAndFiles: Record<string, unknown>[] = [];
    if (!Array.isArray(root.modules_and_files)) {
      v.add('$.modules_and_files', 'array of file/module objects', root.modules_and_files);
    } else {
      for (let i = 0; i < root.modules_and_files.length; i += 1) {
        const mPath = `$.modules_and_files[${i}]`;
        const mObj = v.requireObject(root.modules_and_files[i], mPath);
        if (!mObj) continue;
        v.checkUnknownKeys(mObj, FILE_MAP_MODULE_KEYS, mPath);
        const path = v.requireString(mObj.path, `${mPath}.path`);
        const state = v.requireEnum(mObj.state, `${mPath}.state`, FILE_MAP_STATES);
        const keySymbols = v.requireStringArray(
          mObj.key_symbols_and_lines,
          `${mPath}.key_symbols_and_lines`,
          { checkJsonLeak: false },
        );
        const editsApplied = v.optionalStringArray(mObj.edits_applied, `${mPath}.edits_applied`, {
          checkJsonLeak: false,
        });
        const pendingWork = v.optionalStringArray(mObj.pending_work, `${mPath}.pending_work`, {
          checkJsonLeak: false,
        });
        const links = v.optionalStringArray(mObj.links, `${mPath}.links`, { checkJsonLeak: false });
        const sourceSteps = v.optionalStringArray(mObj.source_steps, `${mPath}.source_steps`);
        if (path !== undefined && state !== undefined && keySymbols !== undefined) {
          modulesAndFiles.push({
            path,
            state,
            key_symbols_and_lines: keySymbols,
            ...(editsApplied !== undefined ? { edits_applied: editsApplied } : {}),
            ...(pendingWork !== undefined ? { pending_work: pendingWork } : {}),
            ...(links !== undefined ? { links } : {}),
            ...(sourceSteps !== undefined ? { source_steps: sourceSteps } : {}),
          });
        }
      }
    }
    const queue: Record<string, unknown>[] = [];
    if (!Array.isArray(root.verification_and_remaining_queue)) {
      v.add(
        '$.verification_and_remaining_queue',
        'array of queue step objects',
        root.verification_and_remaining_queue,
      );
    } else {
      for (let i = 0; i < root.verification_and_remaining_queue.length; i += 1) {
        const qPath = `$.verification_and_remaining_queue[${i}]`;
        const qObj = v.requireObject(root.verification_and_remaining_queue[i], qPath);
        if (!qObj) continue;
        v.checkUnknownKeys(qObj, FILE_MAP_QUEUE_KEYS, qPath);
        const step = v.requireString(qObj.step, `${qPath}.step`);
        const status = v.requireStatus(qObj.status, `${qPath}.status`);
        const detail = v.requireString(qObj.detail, `${qPath}.detail`, {
          nonEmpty: false,
          checkJsonLeak: false,
        });
        if (step !== undefined && status !== undefined && detail !== undefined) {
          queue.push({ step, status, detail });
        }
      }
    }
    normalized = {
      global_constraints: globalConstraints ?? [],
      modules_and_files: modulesAndFiles,
      verification_and_remaining_queue: queue,
      dead_ends_and_do_not_repeat: deadEnds ?? [],
      must_keep_steps: mustKeepSteps ?? [],
    };
  } else {
    v.add('$', 'known context-structurer tool name', toolName);
  }

  if (v.issues.length > 0) {
    return buildValidationFailure(toolName, v.issues);
  }
  return { ok: true, value: normalized };
}

function buildValidationFailure(
  toolName: string,
  issues: readonly SchemaValidationIssue[],
): SchemaValidationResult {
  const lines = [
    `Schema validation failed for tool \`${toolName}\` (${issues.length} error${issues.length === 1 ? '' : 's'}):`,
    ...issues.slice(0, 12).map((issue) => `- ${issue.message}`),
    ...(issues.length > 12 ? [`- ...and ${issues.length - 12} more error(s)`] : []),
    `Fix ONLY the invalid fields above and call \`${toolName}\` again with clean JSON arguments (no leaked JSON fragments inside string values).`,
  ];
  return {
    ok: false,
    issues,
    errorText: lines.join('\n'),
  };
}
