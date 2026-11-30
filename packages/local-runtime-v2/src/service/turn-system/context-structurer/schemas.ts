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

const StatusSchema = Type.Union([
  Type.Literal('done'),
  Type.Literal('in_progress'),
  Type.Literal('todo'),
  Type.Literal('blocked'),
]);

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
      epics: Type.Array(
        Type.Object({
          id: Type.String(),
          title: Type.String(),
          status: StatusSchema,
          depends_on: Type.Optional(Type.Array(Type.String())),
          subtasks: Type.Array(
            Type.Object({
              id: Type.String(),
              title: Type.String(),
              status: StatusSchema,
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
      if (title) {
        out.push({
          id: pid,
          title,
          status: asStatus(e.status),
          ...(asStringArray(e.depends_on) ? { dependsOn: asStringArray(e.depends_on) } : {}),
        });
      }
      if (Array.isArray(e.subtasks)) {
        for (const st of e.subtasks) {
          if (!st || typeof st !== 'object') continue;
          const s = st as Record<string, unknown>;
          const sid = typeof s.id === 'string' && s.id ? s.id : `${pid}.${out.length + 1}`;
          const stitle = typeof s.title === 'string' ? s.title.trim() : '';
          if (!stitle) continue;
          out.push({
            id: sid,
            ...(title ? { parentId: pid } : {}),
            title: stitle,
            status: asStatus(s.status),
            ...(typeof s.next_action === 'string' && s.next_action ? { detail: s.next_action } : {}),
            ...(asStringArray(s.depends_on) ? { dependsOn: asStringArray(s.depends_on) } : {}),
            ...(asStringArray(s.touches_files) ? { files: asStringArray(s.touches_files) } : {}),
          });
        }
      }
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
