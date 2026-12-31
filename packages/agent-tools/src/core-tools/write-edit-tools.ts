/**
 * Host-neutral `write` / `edit` tools: the desktop LocalWriteTool /
 * LocalEditTool with their file IO behind the CoreToolHost port. The desktop
 * subclasses pass physical-fs, so the behavior there is unchanged.
 */

import {
  attachProgrammaticErrorData,
  type ToolExecutionContext,
  type ToolImpl,
  type ToolResult,
  type ToolResultContent,
} from '@mavis/agent-core/tools';
import { parsePatch } from 'diff';
import { createEditTool, createWriteTool } from '@earendil-works/pi-coding-agent/tools';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';

import {
  buildReplaceAllEdit,
  ReplaceAllError,
  withReplaceAllCount,
} from '../shared/replace-all-edit.js';
import {
  executeEditWithLineNumberRetry,
  normalizeEditsForLineNumberRetry,
} from '../shared/edit-line-number-retry.js';
import { createCapturingEditOperations } from '../shared/edit-capture.js';
import { enrichEditFailureError } from '../shared/edit-failure-diagnostics.js';
import { withCompatibleEditToolResponse } from '../plugin-hooks/vendor-tool-response.js';
import { buildWriteToolResult, createCapturingWriteOperations } from '../shared/write-capture.js';
import { withDesktopCompletenessReport } from '../desktop/ptc-result-projection.js';
import {
  LocalEditToolDef,
  type LocalEditToolInput,
  LocalWriteToolDef,
  type LocalWriteToolInput,
} from './defs.js';
import {
  fromPiBridgePath,
  restorePiBridgePathText,
  resolveCandidatePath,
  toPiBridgePath,
} from './paths.js';
import type { CoreToolHost } from './ports.js';

export class CoreWriteTool<
  Ctx extends ToolExecutionContext = ToolExecutionContext,
> implements ToolImpl<typeof LocalWriteToolDef.schema, Ctx> {
  constructor(
    private readonly workspaceRoot: string,
    private readonly host: CoreToolHost,
  ) {}

  async execute(_ctx: Ctx, input: LocalWriteToolInput, signal?: AbortSignal): Promise<ToolResult> {
    if (signal?.aborted) throw new Error('Operation aborted');
    // Per-execute capture context. This tool instance is a process-level
    // singleton (buildLocalToolRegistry), so an instance-level pending map
    // would be shared across concurrent writes; binding capture to a single
    // execute keeps each write's byte count / diff its own. The injected
    // writeFile still runs inside pi's withFileMutationQueue slot: it captures
    // the old file (BOM/encoding/content) and writes with the preserved
    // encoding — see write-capture.ts / design doc.
    const candidatePath = resolveCandidatePath(input.file_path, this.workspaceRoot, this.host);
    const bridgedPath = toPiBridgePath(candidatePath, this.workspaceRoot);
    const piCwd = toPiBridgePath(this.workspaceRoot, this.workspaceRoot);
    const { operations, takeCapture } = createCapturingWriteOperations(this.host.fs);
    const bridgedOperations = {
      mkdir: (dir: string) => operations.mkdir(fromPiBridgePath(dir)),
      writeFile: (path: string, content: string) =>
        operations.writeFile(fromPiBridgePath(path), content),
      ...(operations.realpath
        ? {
            realpath: (
              (realpathFn) => (path: string) =>
                realpathFn(fromPiBridgePath(path))
            )(operations.realpath),
          }
        : {}),
    };
    const tool = createWriteTool(piCwd, { operations: bridgedOperations });
    const piWriteInput = {
      path: bridgedPath === candidatePath ? input.file_path : bridgedPath,
      content: input.content,
    };
    const res = await executeWithFailurePath(input.file_path, async () => {
      try {
        return await tool.execute('', piWriteInput, signal);
      } catch (error) {
        if (error instanceof Error && bridgedPath !== candidatePath) {
          error.message = restorePiBridgePathText(error.message, bridgedPath, input.file_path);
        }
        throw error;
      }
    });
    const capture = takeCapture(candidatePath);
    const fallbackText = restorePiBridgePathText(
      toToolResult(LocalWriteToolDef.name, res).text,
      bridgedPath,
      input.file_path,
    );
    const result = buildWriteToolResult(
      LocalWriteToolDef.name,
      input.file_path,
      input.content,
      capture,
      fallbackText,
    );
    const created = result.details?.created;
    const bytesWritten = result.details?.bytes_written;
    return withDesktopCompletenessReport(LocalWriteToolDef.name, result, {
      data: {
        path: input.file_path,
        ...(typeof created === 'boolean' ? { created } : {}),
        ...(typeof bytesWritten === 'number' ? { bytesWritten } : {}),
      },
    });
  }
}

const MAX_EDIT_SUMMARY_RANGES = 6;
const MAX_REPLACE_ALL_PREVIEW_LINE_CHARS = 72;
const MAX_REPLACE_ALL_PREVIEW_CHARS = 400;
const DISPLAY_DIFF_LINE_RE = /^([+\- ])(\s*\d+)? (.*)$/;

interface EditHunkRange {
  readonly start: number;
  readonly end: number;
  readonly pureDelete: boolean;
}

interface AddedLineEntry {
  readonly line: number;
  readonly text: string;
}

interface EditDiffSummary {
  readonly ranges: EditHunkRange[];
  readonly added: number;
  readonly removed: number;
  readonly addedLines: AddedLineEntry[];
}

interface StructuredPatchHunkLike {
  readonly newStart: number;
  readonly lines: readonly string[];
}

/**
 * Replace the verbose diff echo in the model-facing edit response with a
 * compact per-hunk new-side range and +/- count summary. For `replace_all: true`
 * only, appends a ctx=0 indent-trimmed new-side preview capped at 400 chars.
 * Leaves `result.details` (including full diff/patch and hidden plugin-hook
 * symbols) untouched for UI cards and hooks.
 */
function withCompactEditSummary(
  result: ToolResult,
  options: { readonly replaceAll: boolean },
): ToolResult {
  if (result.details?.diffOmitted) return result;
  const summary = summarizeEditDiff(result.details);
  if (!summary) return result;
  const summarySuffix = formatEditSummarySuffix(summary);
  if (!summarySuffix) return result;

  const preview =
    options.replaceAll && hasPresentDiff(result.details)
      ? formatReplaceAllPreview(summary.addedLines)
      : '';
  const suffix = preview ? `${summarySuffix}\n${preview}` : summarySuffix;

  const text = `${result.text}${suffix}`;
  let updated = false;
  const content = result.content.map((block) => {
    if (!updated && block.type === 'text') {
      updated = true;
      return { ...block, text: `${block.text}${suffix}` };
    }
    return block;
  });
  return {
    ...result,
    text,
    content: updated ? content : [...content, { type: 'text', text: suffix.trimStart() }],
  };
}

function hasPresentDiff(details: Record<string, unknown> | undefined): boolean {
  if (!details || details.diffOmitted) return false;
  if (typeof details.diff === 'string' && details.diff.trim().length > 0) return true;
  if (typeof details.patch === 'string' && details.patch.trim().length > 0) return true;
  if (Array.isArray(details.structuredPatch) && details.structuredPatch.length > 0) return true;
  return false;
}

function summarizeEditDiff(
  details: Record<string, unknown> | undefined,
): EditDiffSummary | undefined {
  if (!details || details.diffOmitted) return undefined;

  if (Array.isArray(details.structuredPatch) && details.structuredPatch.length > 0) {
    const hunks = details.structuredPatch.filter(
      (item): item is StructuredPatchHunkLike =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { newStart?: unknown }).newStart === 'number' &&
        Array.isArray((item as { lines?: unknown }).lines),
    );
    if (hunks.length > 0) {
      const summary = collectFromStructuredHunks(hunks);
      if (summary.added > 0 || summary.removed > 0) return summary;
    }
  }

  if (typeof details.patch === 'string' && details.patch.trim().length > 0) {
    try {
      const parsed = parsePatch(details.patch)[0];
      if (parsed && parsed.hunks.length > 0) {
        const summary = collectFromStructuredHunks(parsed.hunks);
        if (summary.added > 0 || summary.removed > 0) return summary;
      }
    } catch {
      // Fall through to display diff parsing if unified patch is malformed.
    }
  }

  if (typeof details.diff === 'string' && details.diff.trim().length > 0) {
    return collectFromDisplayDiff(details.diff);
  }

  return undefined;
}

function collectFromStructuredHunks(hunks: readonly StructuredPatchHunkLike[]): EditDiffSummary {
  const ranges: EditHunkRange[] = [];
  const addedLines: AddedLineEntry[] = [];
  let added = 0;
  let removed = 0;

  for (const hunk of hunks) {
    let newLine = hunk.newStart;
    let groupStart: number | undefined;
    let groupEnd: number | undefined;
    let groupHasAdd = false;
    let groupHasDel = false;

    const flushGroup = () => {
      if (groupStart === undefined) return;
      if (groupHasAdd) {
        ranges.push({
          start: Math.max(1, groupStart),
          end: Math.max(1, groupEnd ?? groupStart),
          pureDelete: false,
        });
      } else if (groupHasDel) {
        const anchor = Math.max(1, groupStart);
        ranges.push({ start: anchor, end: anchor, pureDelete: true });
      }
      groupStart = undefined;
      groupEnd = undefined;
      groupHasAdd = false;
      groupHasDel = false;
    };

    for (const line of hunk.lines) {
      if (line.startsWith('+')) {
        if (groupStart === undefined) groupStart = newLine;
        groupEnd = newLine;
        groupHasAdd = true;
        added += 1;
        addedLines.push({ line: Math.max(1, newLine), text: line.slice(1) });
        newLine += 1;
      } else if (line.startsWith('-')) {
        if (groupStart === undefined) groupStart = newLine;
        groupHasDel = true;
        removed += 1;
      } else if (line.startsWith(' ')) {
        flushGroup();
        newLine += 1;
      }
    }
    flushGroup();
  }

  return { ranges: mergeEditRanges(ranges), added, removed, addedLines };
}

function collectFromDisplayDiff(diff: string): EditDiffSummary | undefined {
  const lines = diff.split('\n');
  const ranges: EditHunkRange[] = [];
  const addedLines: AddedLineEntry[] = [];
  let added = 0;
  let removed = 0;

  let groupStart: number | undefined;
  let groupEnd: number | undefined;
  let groupHasAdd = false;
  let groupHasDel = false;
  let lastSeenNewLine = 1;

  const flushGroup = () => {
    if (groupStart === undefined) return;
    if (groupHasAdd) {
      ranges.push({
        start: Math.max(1, groupStart),
        end: Math.max(1, groupEnd ?? groupStart),
        pureDelete: false,
      });
    } else if (groupHasDel) {
      const anchor = Math.max(1, groupStart);
      ranges.push({ start: anchor, end: anchor, pureDelete: true });
    }
    groupStart = undefined;
    groupEnd = undefined;
    groupHasAdd = false;
    groupHasDel = false;
  };

  for (const line of lines) {
    const match = DISPLAY_DIFF_LINE_RE.exec(line);
    if (!match) continue;
    const marker = match[1]!;
    const rawNum = match[2]?.trim();
    const content = match[3]!;
    if (!rawNum) {
      flushGroup();
      continue;
    }
    const lineNum = Number.parseInt(rawNum, 10);
    if (!Number.isFinite(lineNum)) continue;

    if (marker === '+') {
      if (groupStart === undefined) groupStart = lineNum;
      groupEnd = lineNum;
      groupHasAdd = true;
      added += 1;
      addedLines.push({ line: Math.max(1, lineNum), text: content });
      lastSeenNewLine = lineNum + 1;
    } else if (marker === '-') {
      if (groupStart === undefined) groupStart = lastSeenNewLine;
      groupHasDel = true;
      removed += 1;
    } else {
      flushGroup();
      lastSeenNewLine = lineNum + 1;
    }
  }
  flushGroup();

  if (added === 0 && removed === 0) return undefined;
  return { ranges: mergeEditRanges(ranges), added, removed, addedLines };
}

function mergeEditRanges(ranges: readonly EditHunkRange[]): EditHunkRange[] {
  if (ranges.length <= 1) return [...ranges];
  const sorted = [...ranges].sort((a, b) =>
    a.start !== b.start ? a.start - b.start : Number(a.pureDelete) - Number(b.pureDelete),
  );
  const merged: EditHunkRange[] = [];
  for (const current of sorted) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push(current);
      continue;
    }
    if (prev.pureDelete && current.pureDelete) {
      if (current.start === prev.start) continue;
      merged.push(current);
      continue;
    }
    if (!prev.pureDelete && !current.pureDelete) {
      if (current.start <= prev.end + 1) {
        merged[merged.length - 1] = {
          start: prev.start,
          end: Math.max(prev.end, current.end),
          pureDelete: false,
        };
        continue;
      }
      merged.push(current);
      continue;
    }
    const range = prev.pureDelete ? current : prev;
    const del = prev.pureDelete ? prev : current;
    if (del.start >= range.start && del.start <= range.end) {
      merged[merged.length - 1] = range;
    } else {
      merged.push(current);
    }
  }
  return merged;
}

function formatEditSummarySuffix(summary: EditDiffSummary): string | undefined {
  if (summary.added === 0 && summary.removed === 0) return undefined;
  const totalRanges = summary.ranges.length;
  const shown = summary.ranges.slice(0, MAX_EDIT_SUMMARY_RANGES);
  const moreCount = totalRanges - shown.length;
  const delta = `+${summary.added}/-${summary.removed}`;

  if (shown.length === 0) return ` (${delta})`;

  const allPureDeletes = shown.every((r) => r.pureDelete);
  const onlySingleRange = totalRanges === 1;

  let rangePart: string;
  if (allPureDeletes) {
    const label = onlySingleRange ? 'at line' : 'at lines';
    rangePart = `${label} ${shown.map((r) => String(r.start)).join(', ')}`;
  } else {
    const formatted = shown.map((r) => {
      if (r.pureDelete) return `at line ${r.start}`;
      return r.start === r.end ? `${r.start}` : `${r.start}-${r.end}`;
    });
    const hasSingleNonRange = onlySingleRange && shown[0]!.start === shown[0]!.end;
    const label = hasSingleNonRange ? 'line' : 'lines';
    rangePart = `${label} ${formatted.join(', ')}`;
  }

  const morePart = moreCount > 0 ? ` (+${moreCount} more)` : '';
  return ` (${rangePart}${morePart}; ${delta})`;
}

function formatMoreLinesMarker(count: number): string {
  return `... (+${count} more ${count === 1 ? 'line' : 'lines'})`;
}

function formatReplaceAllPreview(addedLines: readonly AddedLineEntry[]): string {
  if (addedLines.length === 0) return '';

  const formattedLines = addedLines.map((entry) => {
    const trimmed = entry.text.trim();
    const raw = `L${entry.line}: ${trimmed}`;
    if (raw.length <= MAX_REPLACE_ALL_PREVIEW_LINE_CHARS) return raw;
    return `${raw.slice(0, MAX_REPLACE_ALL_PREVIEW_LINE_CHARS - 1)}…`;
  });

  const out: string[] = [];
  let length = 0;

  for (let i = 0; i < formattedLines.length; i += 1) {
    const line = formattedLines[i]!;
    const sep = out.length > 0 ? 1 : 0;
    const remainingAfter = formattedLines.length - (i + 1);

    if (remainingAfter === 0) {
      if (length + sep + line.length <= MAX_REPLACE_ALL_PREVIEW_CHARS) {
        out.push(line);
      } else {
        out.push(formatMoreLinesMarker(formattedLines.length - out.length));
      }
      break;
    }

    const markerAfter = formatMoreLinesMarker(remainingAfter);
    if (length + sep + line.length + 1 + markerAfter.length <= MAX_REPLACE_ALL_PREVIEW_CHARS) {
      out.push(line);
      length += sep + line.length;
    } else {
      out.push(formatMoreLinesMarker(formattedLines.length - out.length));
      break;
    }
  }

  return out.join('\n');
}

export class CoreEditTool<
  Ctx extends ToolExecutionContext = ToolExecutionContext,
> implements ToolImpl<typeof LocalEditToolDef.schema, Ctx> {
  constructor(
    private readonly workspaceRoot: string,
    private readonly host: CoreToolHost,
  ) {}

  async execute(_ctx: Ctx, input: LocalEditToolInput, signal?: AbortSignal): Promise<ToolResult> {
    if (signal?.aborted) throw new Error('Operation aborted');

    // Translate the compatible style public schema (file_path + old_string +
    // new_string + optional replace_all) into pi's internal
    // { path, edits: [{ oldText, newText }] } shape so we still get
    // pi's BOM strip / line-ending restore / unified-diff /
    // withFileMutationQueue locking for free. The execution is then routed
    // through the line-number-retry wrapper so a model that pasted read's
    // `N→` prefixes into old_string still recovers (CR !4027 P1).
    const candidatePath = resolveCandidatePath(input.file_path, this.workspaceRoot, this.host);
    const bridgedPath = toPiBridgePath(candidatePath, this.workspaceRoot);
    const piCwd = toPiBridgePath(this.workspaceRoot, this.workspaceRoot);
    const capture = createCapturingEditOperations(this.host.fs);
    const bridgedEditOps = {
      access: (path: string) => capture.operations.access(fromPiBridgePath(path)),
      readFile: (path: string) => capture.operations.readFile(fromPiBridgePath(path)),
      writeFile: (path: string, content: string) =>
        capture.operations.writeFile(fromPiBridgePath(path), content),
      ...(capture.operations.realpath
        ? {
            realpath: (
              (realpathFn) => (path: string) =>
                realpathFn(fromPiBridgePath(path))
            )(capture.operations.realpath),
          }
        : {}),
    };
    const { piInput, piResult } = await executeWithFailurePath(input.file_path, async () => {
      const prepared = await buildPiEditInput(input, this.workspaceRoot, this.host);
      const tool = createEditTool(piCwd, { operations: bridgedEditOps });
      const effectivePrepared =
        bridgedPath === candidatePath ? prepared : { ...prepared, path: bridgedPath };
      try {
        const rawResult = await executeEditWithLineNumberRetry(tool, effectivePrepared, signal);
        return {
          piInput: prepared,
          piResult: restoreBridgedEditResult(rawResult, bridgedPath, prepared.path),
        };
      } catch (error) {
        if (error instanceof Error && bridgedPath !== candidatePath) {
          error.message = restorePiBridgePathText(error.message, bridgedPath, prepared.path);
        }
        if (input.replace_all === true) throw error;
        throw enrichEditFailureError(error, {
          displayPath: prepared.path,
          oldString: input.old_string,
          newString: input.new_string,
          rawContent: capture.getLastReadContent(candidatePath),
        });
      }
    });
    const res =
      piInput.replacedCount === undefined
        ? piResult
        : withReplaceAllCount(piResult, piInput.path, piInput.replacedCount);
    const result = withCompactEditSummary(toToolResult(LocalEditToolDef.name, res), {
      replaceAll: input.replace_all === true,
    });
    const editCapture = capture.takeCapture(candidatePath);

    // replace_all counts every occurrence it replaced; a single edit replaces one.
    const data = {
      path: input.file_path,
      replacements: piInput.replacedCount ?? 1,
      replaceAll: input.replace_all === true,
    };
    if (!editCapture) return withDesktopCompletenessReport(LocalEditToolDef.name, result, { data });
    const normalized =
      result.details?.line_number_prefixes_stripped === true
        ? normalizeEditsForLineNumberRetry([
            { oldText: input.old_string, newText: input.new_string },
          ])?.[0]
        : undefined;
    return withDesktopCompletenessReport(
      LocalEditToolDef.name,
      withCompatibleEditToolResponse(result, {
        filePath: editCapture.path,
        oldString: normalized?.oldText ?? input.old_string,
        newString: normalized?.newText ?? input.new_string,
        originalFile: editCapture.originalFile,
        replaceAll: input.replace_all === true,
        userModified: false,
      }),
      { data },
    );
  }
}

/** Runs a write or edit and, when it throws, leaves the path in PTC data. */
async function executeWithFailurePath<T>(path: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    attachProgrammaticErrorData(error, { path });
    throw error;
  }
}

/**
 * Translate LocalEditTool's compatible style input into the `{ path, edits }`
 * shape pi's `createEditTool` expects. `replace_all: true` collapses
 * every occurrence of `old_string` into a single full-file replacement
 * driven through pi's own edit pipeline (see `replace-all-edit.ts` for
 * why we don't model each occurrence as its own edit).
 */
async function buildPiEditInput(
  input: LocalEditToolInput,
  workspaceRoot: string,
  host: CoreToolHost,
): Promise<{
  path: string;
  edits: Array<{ oldText: string; newText: string }>;
  replacedCount?: number;
}> {
  if (input.replace_all === true) {
    // replace_all reads the file itself (outside pi), so it MUST resolve the
    // path exactly like pi's createEditTool does: workspace-relative paths
    // resolve against workspaceRoot, never the runtime process cwd (which is
    // wherever Electron/CLI launched, not the session workspace). Without this,
    // a relative file_path that single-edit handles fine ENOENTs here. Mirrors
    // cloud-edit's resolveWithinWorkspace-before-buildReplaceAllEdit order.
    const absolutePath = resolveCandidatePath(input.file_path, workspaceRoot, host);
    try {
      const replacement = await buildReplaceAllEdit(
        absolutePath,
        input.old_string,
        input.new_string,
        host.fs,
      );
      return {
        path: replacement.path,
        edits: replacement.edits,
        replacedCount: replacement.replacedCount,
      };
    } catch (err) {
      if (err instanceof ReplaceAllError) {
        throw new Error(err.message);
      }
      throw err;
    }
  }
  return {
    path: input.file_path,
    edits: [{ oldText: input.old_string, newText: input.new_string }],
  };
}

function restoreBridgedEditResult<T extends AgentToolResult<Record<string, unknown> | undefined>>(
  res: T,
  bridgedPath: string,
  displayPath: string,
): T {
  if (bridgedPath === displayPath) return res;
  const content = res.content.map((item) =>
    item.type === 'text'
      ? { ...item, text: restorePiBridgePathText(item.text, bridgedPath, displayPath) }
      : item,
  );
  const details =
    res.details && typeof res.details === 'object' && typeof res.details.patch === 'string'
      ? {
          ...res.details,
          patch: restorePiBridgePathText(res.details.patch, bridgedPath, displayPath),
        }
      : res.details;
  return { ...res, content, details };
}

function toToolResult(toolName: string, res: AgentToolResult<Record<string, unknown>>): ToolResult {
  const content = res.content as ToolResultContent[];
  return {
    tool_name: toolName,
    text: content
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n'),
    content,
    details: (res.details ?? {}) as Record<string, unknown>,
    ...(res.terminate !== undefined ? { terminate: res.terminate } : {}),
  };
}
