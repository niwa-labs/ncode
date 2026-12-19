/**
 * Host-neutral `apply_patch` tool over {@link CoreToolHost}.
 *
 * Two-phase execution:
 * 1. Parse and validate the entire patch against disk (plus an in-memory overlay
 *    for multi-operation patches) without writing a single byte. Any syntax,
 *    path, existence, or hunk-matching error rejects cleanly with zero side effects.
 * 2. Commit planned writes, moves, and deletes in order, preserving UTF-8 BOM
 *    and CRLF/LF line endings of existing files.
 */

import { dirname } from 'node:path';
import { formatPatch, structuredPatch } from 'diff';
import type { ToolExecutionContext, ToolImpl, ToolResult } from '@mavis/agent-core/tools';

import { withDesktopCompletenessReport } from '../desktop/ptc-result-projection.js';
import { trimDiff } from '../shared/write-capture.js';
import {
  applyHunks,
  parsePatch,
  PatchParseError,
  type HunkApplyFailure,
  type PatchOperation,
} from './apply-patch-engine.js';
import { LocalApplyPatchToolDef, type LocalApplyPatchToolInput } from './defs.js';
import { resolveCandidatePath } from './paths.js';
import type { CoreToolHost } from './ports.js';

export interface ApplyPatchHooks {
  /** Called right before committing validated file mutations to disk. */
  readonly beforeCommit?: () => void;
  /** Called after writing or moving into `absolutePath` so read-ledger state stays fresh. */
  readonly refreshFile?: (absolutePath: string) => Promise<void>;
}

interface TextEncoding {
  readonly hasBom: boolean;
  readonly lineEnding: '\r\n' | '\n';
}

interface VirtualFileState {
  readonly exists: boolean;
  readonly lfContent?: string;
  readonly encoding?: TextEncoding;
}

const MAX_APPLY_PATCH_DIFF_CHARS = 3_000;
const APPLY_PATCH_DIFF_MAX_FILE_CHARS = 1024 * 1024;
const APPLY_PATCH_DIFF_TIMEOUT_MS = 5_000;

type PlannedCommit =
  | {
      readonly kind: 'add';
      readonly displayPath: string;
      readonly absolutePath: string;
      readonly rawContent: string;
    }
  | {
      readonly kind: 'update';
      readonly displayPath: string;
      readonly absolutePath: string;
      readonly moveDisplayPath?: string;
      readonly moveAbsolutePath?: string;
      readonly rawContent: string;
      readonly beforeLfContent: string;
      readonly afterLfContent: string;
    }
  | {
      readonly kind: 'delete';
      readonly displayPath: string;
      readonly absolutePath: string;
    };

function buildCompactApplyPatchDiff(commits: readonly PlannedCommit[]): string {
  const sections: string[] = [];
  for (const commit of commits) {
    if (commit.kind !== 'update') continue;
    if (commit.beforeLfContent === commit.afterLfContent) continue;
    if (commit.beforeLfContent.length + commit.afterLfContent.length > APPLY_PATCH_DIFF_MAX_FILE_CHARS) {
      sections.push(`--- ${commit.displayPath}\n+++ ${commit.moveDisplayPath ?? commit.displayPath}\n(diff omitted: file too large)`);
      continue;
    }
    const patch = structuredPatch(
      commit.displayPath,
      commit.moveDisplayPath ?? commit.displayPath,
      commit.beforeLfContent,
      commit.afterLfContent,
      undefined,
      undefined,
      { timeout: APPLY_PATCH_DIFF_TIMEOUT_MS },
    );
    if (!patch || patch.hunks.length === 0) continue;
    const formatted = stripPatchPreamble(trimDiff(formatPatch(patch))).trimEnd();
    if (formatted) sections.push(formatted);
  }
  if (sections.length === 0) return '';
  const combined = sections.join('\n\n');
  if (combined.length <= MAX_APPLY_PATCH_DIFF_CHARS) return combined;
  const slice = combined.slice(0, MAX_APPLY_PATCH_DIFF_CHARS);
  const lastNewline = slice.lastIndexOf('\n');
  const cut =
    lastNewline >= Math.floor(MAX_APPLY_PATCH_DIFF_CHARS * 0.6) ? slice.slice(0, lastNewline) : slice;
  const omittedChars = combined.length - cut.length;
  return `${cut}\n... (diff preview truncated; ${omittedChars} chars omitted)`;
}

function stripPatchPreamble(patch: string): string {
  const lines = patch.split('\n');
  const start = lines.findIndex((line) => line.startsWith('--- '));
  return start >= 0 ? lines.slice(start).join('\n') : patch;
}

function decodeUtf8WithFormat(buffer: Buffer): { lfContent: string; encoding: TextEncoding } {
  const raw = buffer.toString('utf8');
  const hasBom = raw.startsWith('\uFEFF');
  const withoutBom = hasBom ? raw.slice(1) : raw;
  const lineEnding: '\r\n' | '\n' = withoutBom.includes('\r\n') ? '\r\n' : '\n';
  const lfContent = lineEnding === '\r\n' ? withoutBom.replaceAll('\r\n', '\n') : withoutBom;
  return { lfContent, encoding: { hasBom, lineEnding } };
}

function encodeUtf8WithFormat(lfContent: string, encoding: TextEncoding): string {
  const body =
    encoding.lineEnding === '\r\n' ? lfContent.replaceAll('\n', '\r\n') : lfContent;
  return encoding.hasBom ? `\uFEFF${body}` : body;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function formatHunkFailure(filePath: string, failure: HunkApplyFailure): string {
  const snippet = failure.pattern.slice(0, 6).join('\n');
  const ellipsis = failure.pattern.length > 6 ? '\n...' : '';
  const target =
    failure.stage === 'context'
      ? `context anchor '@@ ${failure.pattern[0] ?? ''}'`
      : `expected lines:\n${snippet}${ellipsis}`;
  return (
    `Failed to match hunk at patch line ${failure.hunkLineNumber} in '${filePath}': ` +
    `could not locate ${target}. Re-read the file and provide exact surrounding context lines.`
  );
}

function errorResult(message: string): ToolResult {
  return {
    tool_name: LocalApplyPatchToolDef.name,
    text: message,
    content: [{ type: 'text', text: message }],
    isError: true,
    details: { ok: false },
  };
}

export class CoreApplyPatchTool<Ctx extends ToolExecutionContext = ToolExecutionContext>
  implements ToolImpl<typeof LocalApplyPatchToolDef.schema, Ctx>
{
  constructor(
    private readonly workspaceRoot: string,
    private readonly host: CoreToolHost,
    private readonly hooks: ApplyPatchHooks = {},
  ) {}

  async execute(
    _ctx: Ctx,
    args: LocalApplyPatchToolInput,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (signal?.aborted) throw new Error('Operation aborted');

    let operations: PatchOperation[];
    try {
      operations = parsePatch(args.input);
    } catch (error) {
      if (error instanceof PatchParseError) {
        return errorResult(error.message);
      }
      throw error;
    }

    if (operations.length === 0) {
      return errorResult('Patch contains no file operations.');
    }

    // Phase 1: pre-flight validation against disk + in-memory overlay (zero writes).
    const virtual = new Map<string, VirtualFileState>();
    const commits: PlannedCommit[] = [];

    const readVirtual = async (absolutePath: string): Promise<VirtualFileState> => {
      const cached = virtual.get(absolutePath);
      if (cached !== undefined) return cached;
      try {
        const stats = await this.host.fs.stat(absolutePath);
        if (stats.isDirectory()) {
          throw new Error(`Target path '${absolutePath}' is a directory, not a file.`);
        }
        const buffer = await this.host.fs.readFile(absolutePath);
        const decoded = decodeUtf8WithFormat(buffer);
        const state: VirtualFileState = {
          exists: true,
          lfContent: decoded.lfContent,
          encoding: decoded.encoding,
        };
        virtual.set(absolutePath, state);
        return state;
      } catch (error) {
        if (isEnoent(error)) {
          const missing: VirtualFileState = { exists: false };
          virtual.set(absolutePath, missing);
          return missing;
        }
        throw error;
      }
    };

    for (const op of operations) {
      if (signal?.aborted) throw new Error('Operation aborted');
      let absolutePath: string;
      try {
        absolutePath = resolveCandidatePath(op.path, this.workspaceRoot, this.host);
      } catch (error) {
        return errorResult(
          `Invalid path '${op.path}' at patch line ${op.lineNumber}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (op.kind === 'add') {
        let state: VirtualFileState;
        try {
          state = await readVirtual(absolutePath);
        } catch (error) {
          return errorResult(error instanceof Error ? error.message : String(error));
        }
        if (state.exists) {
          return errorResult(
            `Cannot add '${op.path}' (patch line ${op.lineNumber}): file already exists.`,
          );
        }
        const encoding: TextEncoding = { hasBom: false, lineEnding: '\n' };
        virtual.set(absolutePath, { exists: true, lfContent: op.content, encoding });
        commits.push({
          kind: 'add',
          displayPath: op.path,
          absolutePath,
          rawContent: op.content,
        });
        continue;
      }

      if (op.kind === 'delete') {
        if (!this.host.fs.unlink) {
          return errorResult('File deletion is not supported by this host.');
        }
        let state: VirtualFileState;
        try {
          state = await readVirtual(absolutePath);
        } catch (error) {
          return errorResult(error instanceof Error ? error.message : String(error));
        }
        if (!state.exists) {
          return errorResult(
            `Cannot delete '${op.path}' (patch line ${op.lineNumber}): file does not exist.`,
          );
        }
        virtual.set(absolutePath, { exists: false });
        commits.push({ kind: 'delete', displayPath: op.path, absolutePath });
        continue;
      }

      // op.kind === 'update'
      let state: VirtualFileState;
      try {
        state = await readVirtual(absolutePath);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
      if (!state.exists || state.lfContent === undefined || !state.encoding) {
        return errorResult(
          `Cannot update '${op.path}' (patch line ${op.lineNumber}): file does not exist.`,
        );
      }

      const applied = applyHunks(state.lfContent, op.hunks);
      if (!applied.ok) {
        return errorResult(formatHunkFailure(op.path, applied.failure));
      }

      let moveAbsolutePath: string | undefined;
      if (op.moveTo !== undefined) {
        try {
          moveAbsolutePath = resolveCandidatePath(op.moveTo, this.workspaceRoot, this.host);
        } catch (error) {
          return errorResult(
            `Invalid move path '${op.moveTo}' at patch line ${op.lineNumber}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (moveAbsolutePath !== absolutePath) {
          if (!this.host.fs.unlink) {
            return errorResult('Moving files is not supported by this host.');
          }
          let destState: VirtualFileState;
          try {
            destState = await readVirtual(moveAbsolutePath);
          } catch (error) {
            return errorResult(error instanceof Error ? error.message : String(error));
          }
          if (destState.exists) {
            return errorResult(
              `Cannot move '${op.path}' to '${op.moveTo}' (patch line ${op.lineNumber}): destination already exists.`,
            );
          }
          virtual.set(absolutePath, { exists: false });
        }
      }

      const targetPath = moveAbsolutePath ?? absolutePath;
      virtual.set(targetPath, {
        exists: true,
        lfContent: applied.after,
        encoding: state.encoding,
      });

      commits.push({
        kind: 'update',
        displayPath: op.path,
        absolutePath,
        ...(op.moveTo !== undefined && moveAbsolutePath !== absolutePath
          ? { moveDisplayPath: op.moveTo, moveAbsolutePath }
          : {}),
        rawContent: encodeUtf8WithFormat(applied.after, state.encoding),
        beforeLfContent: state.lfContent,
        afterLfContent: applied.after,
      });
    }

    // Phase 2: commit validated mutations in order.
    this.hooks.beforeCommit?.();

    const summaryLines: string[] = [];
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    const moved: Array<{ from: string; to: string }> = [];

    for (const commit of commits) {
      if (signal?.aborted) throw new Error('Operation aborted');
      if (commit.kind === 'add') {
        if (!this.host.fs.writesCreateParents) {
          await this.host.fs.mkdir(dirname(commit.absolutePath), { recursive: true });
        }
        await this.host.fs.writeFile(commit.absolutePath, commit.rawContent);
        await this.hooks.refreshFile?.(commit.absolutePath);
        added.push(commit.displayPath);
        summaryLines.push(`A ${commit.displayPath}`);
      } else if (commit.kind === 'delete') {
        await this.host.fs.unlink!(commit.absolutePath);
        deleted.push(commit.displayPath);
        summaryLines.push(`D ${commit.displayPath}`);
      } else {
        const destination = commit.moveAbsolutePath ?? commit.absolutePath;
        if (!this.host.fs.writesCreateParents) {
          await this.host.fs.mkdir(dirname(destination), { recursive: true });
        }
        await this.host.fs.writeFile(destination, commit.rawContent);
        if (commit.moveAbsolutePath && commit.moveAbsolutePath !== commit.absolutePath) {
          await this.host.fs.unlink!(commit.absolutePath);
          await this.hooks.refreshFile?.(commit.moveAbsolutePath);
          moved.push({ from: commit.displayPath, to: commit.moveDisplayPath! });
          summaryLines.push(`R ${commit.displayPath} -> ${commit.moveDisplayPath!}`);
        } else {
          await this.hooks.refreshFile?.(commit.absolutePath);
          modified.push(commit.displayPath);
          summaryLines.push(`M ${commit.displayPath}`);
        }
      }
    }

    const diffPreview = buildCompactApplyPatchDiff(commits);
    const baseText = `Success. Updated the following files:\n${summaryLines.join('\n')}`;
    const text = diffPreview ? `${baseText}\n\n${diffPreview}` : baseText;
    const result: ToolResult = {
      tool_name: LocalApplyPatchToolDef.name,
      text,
      content: [{ type: 'text', text }],
      details: {
        ok: true,
        added,
        modified,
        deleted,
        moved,
        files_changed: commits.length,
      },
    };
    return withDesktopCompletenessReport(LocalApplyPatchToolDef.name, result, {
      data: {
        added,
        modified,
        deleted,
        moved,
        filesChanged: commits.length,
      },
    });
  }
}
