/**
 * Pure Codex/DeepSeek-compatible patch parser and hunk applier.
 *
 * Host-neutral (zero Node IO): parses `*** Begin Patch` ... `*** End Patch`
 * blocks with `*** Add File:`, `*** Update File:`, `*** Move to:`, and
 * `*** Delete File:` operations, and applies hunks with 4-pass fuzzy line
 * matching (exact → trim-end → trim-both → Unicode punctuation normalization).
 */

export interface PatchHunk {
  /** One-based line number in the patch input. */
  readonly lineNumber: number;
  /** Optional anchor text following `@@ `. */
  context?: string;
  /** Context and removed lines (without prefix or line endings). */
  readonly oldLines: string[];
  /** Context and added lines (without prefix or line endings). */
  readonly newLines: string[];
  /** Whether `*** End of File` anchors this hunk to the tail of the file. */
  isEndOfFile: boolean;
}

export type PatchOperation =
  | {
      readonly kind: 'add';
      readonly path: string;
      readonly lineNumber: number;
      content: string;
    }
  | {
      readonly kind: 'delete';
      readonly path: string;
      readonly lineNumber: number;
    }
  | {
      readonly kind: 'update';
      readonly path: string;
      readonly lineNumber: number;
      moveTo?: string;
      readonly hunks: PatchHunk[];
    };

export interface HunkApplyFailure {
  readonly hunkLineNumber: number;
  readonly stage: 'context' | 'oldLines';
  readonly searchStart: number;
  readonly pattern: readonly string[];
}

export type ApplyHunksResult =
  | { readonly ok: true; readonly after: string }
  | { readonly ok: false; readonly failure: HunkApplyFailure };

export class PatchParseError extends Error {
  constructor(
    readonly lineNumber: number,
    readonly reason: string,
  ) {
    super(`Invalid patch at line ${lineNumber}: ${reason}`);
    this.name = 'PatchParseError';
  }
}

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const EOF = '*** End of File';
const MOVE = '*** Move to: ';
const ADD = '*** Add File: ';
const DELETE = '*** Delete File: ';
const UPDATE = '*** Update File: ';

const WHITE_SPACE = /\p{White_Space}/u;

function trimWhitespace(value: string, leading: boolean): string {
  let start = 0;
  let end = value.length;
  if (leading) {
    while (start < end && WHITE_SPACE.test(value.charAt(start))) start += 1;
  }
  while (end > start && WHITE_SPACE.test(value.charAt(end - 1))) end -= 1;
  return value.slice(start, end);
}

function trimBoth(value: string): string {
  return trimWhitespace(value, true);
}

function trimEnd(value: string): string {
  return trimWhitespace(value, false);
}

function normalizePunctuation(value: string): string {
  return trimWhitespace(value, true)
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(/[\u2018-\u201B]/gu, "'")
    .replace(/[\u201C-\u201F]/gu, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, ' ');
}

const MATCH_PASSES: ReadonlyArray<(value: string) => string> = [
  (value) => value,
  (value) => trimWhitespace(value, false),
  (value) => trimWhitespace(value, true),
  normalizePunctuation,
];

interface InputLine {
  readonly text: string;
  readonly number: number;
}

function extractPatchLines(patch: string): InputLine[] {
  const leadingWhitespaceCount =
    patch.length - patch.replace(/^\p{White_Space}+/u, '').length;
  const leading = patch.slice(0, leadingWhitespaceCount);
  const lineOffset = leading.split('\n').length - 1;
  let lines = trimBoth(patch)
    .split(/\r?\n/u)
    .map((text, index) => ({ text, number: lineOffset + index + 1 }));
  const first = lines[0]!;
  const last = lines.at(-1)!;
  if (
    ['<<EOF', "<<'EOF'", '<<"EOF"'].includes(first.text) &&
    last.text.endsWith('EOF') &&
    lines.length >= 4
  ) {
    lines = lines.slice(1, -1);
  }
  const start = lines[0]!;
  const end = lines.at(-1)!;
  if (trimBoth(start.text) !== BEGIN) {
    throw new PatchParseError(start.number, `Expected '${BEGIN}'`);
  }
  if (trimBoth(end.text) !== END) {
    throw new PatchParseError(end.number, `Expected '${END}'`);
  }
  return lines.map((line, index) =>
    index < lines.length - 1 ? { ...line, text: line.text.replace(/\r$/u, '') } : line,
  );
}

function isEmptyHunk(hunk: PatchHunk): boolean {
  return hunk.oldLines.length === 0 && hunk.newLines.length === 0;
}

function finalizeUpdate(operation: PatchOperation | undefined, lineNumber: number): void {
  if (operation?.kind !== 'update') return;
  const last = operation.hunks.at(-1);
  if (last === undefined) {
    throw new PatchParseError(
      operation.lineNumber,
      `Update for '${operation.path}' requires at least one hunk`,
    );
  }
  if (isEmptyHunk(last)) {
    throw new PatchParseError(lineNumber, 'Update hunk must contain context, added, or removed lines');
  }
}

function newHunk(lineNumber: number): PatchHunk {
  return { lineNumber, oldLines: [], newLines: [], isEndOfFile: false };
}

function readUpdateLine(
  operation: Extract<PatchOperation, { kind: 'update' }>,
  line: InputLine,
): void {
  const text = trimEnd(line.text);
  const previous = operation.hunks.at(-1);
  const isMarker = text === '@@' || text.startsWith('@@ ');
  if (previous?.isEndOfFile) {
    if (text === '') return;
    if (!isMarker) {
      throw new PatchParseError(line.number, "Expected '@@' after '*** End of File'");
    }
  }
  if (previous === undefined && operation.moveTo === undefined && text.startsWith(MOVE)) {
    const moveTarget = trimBoth(text.slice(MOVE.length));
    if (!moveTarget) {
      throw new PatchParseError(line.number, "Expected non-empty path after '*** Move to: '");
    }
    operation.moveTo = moveTarget;
    return;
  }
  if (isMarker) {
    if (previous !== undefined && isEmptyHunk(previous)) {
      throw new PatchParseError(
        line.number,
        'Update hunk must contain context, added, or removed lines',
      );
    }
    const hunk = newHunk(line.number);
    if (text.startsWith('@@ ')) hunk.context = text.slice(3);
    operation.hunks.push(hunk);
    return;
  }
  if (text === EOF) {
    if (previous !== undefined) {
      if (isEmptyHunk(previous)) {
        throw new PatchParseError(
          line.number,
          'Update hunk must contain context, added, or removed lines',
        );
      }
      previous.isEndOfFile = true;
    }
    return;
  }
  const prefix = line.text[0];
  if (line.text !== '' && prefix !== ' ' && prefix !== '+' && prefix !== '-') {
    throw new PatchParseError(
      line.number,
      "Expected a context (' '), added ('+'), removed ('-') line, or '@@'",
    );
  }
  const hunk = previous ?? newHunk(line.number);
  if (previous === undefined) operation.hunks.push(hunk);
  const content = line.text.slice(1);
  if (prefix === '+') {
    hunk.newLines.push(content);
  } else if (prefix === '-') {
    hunk.oldLines.push(content);
  } else {
    hunk.oldLines.push(content);
    hunk.newLines.push(content);
  }
}

function requireHeaderPath(rawPath: string, lineNumber: number, headerPrefix: string): string {
  const filePath = trimBoth(rawPath);
  if (!filePath) {
    throw new PatchParseError(lineNumber, `Expected non-empty file path after '${headerPrefix}'`);
  }
  return filePath;
}

/**
 * Parse a complete Codex-style patch without reading or modifying files.
 */
export function parsePatch(patch: string): PatchOperation[] {
  const lines = extractPatchLines(patch);
  const operations: PatchOperation[] = [];
  let ended = false;

  for (const line of lines.slice(1)) {
    const operation = operations.at(-1);
    const isFinalLine = line === lines.at(-1);
    const header =
      operation?.kind === 'update' && !isFinalLine ? trimEnd(line.text) : trimBoth(line.text);
    const trimmedHeader = trimBoth(line.text);

    if (ended && !isFinalLine) {
      if (trimmedHeader !== '') {
        throw new PatchParseError(line.number, `Unexpected content after '${END}'`);
      }
      continue;
    }
    if (header === END || (isFinalLine && trimmedHeader === END)) {
      finalizeUpdate(operation, line.number);
      ended = true;
    } else if (trimmedHeader.startsWith(ADD)) {
      finalizeUpdate(operation, line.number);
      operations.push({
        kind: 'add',
        path: requireHeaderPath(trimmedHeader.slice(ADD.length), line.number, ADD),
        lineNumber: line.number,
        content: '',
      });
    } else if (trimmedHeader.startsWith(DELETE)) {
      finalizeUpdate(operation, line.number);
      operations.push({
        kind: 'delete',
        path: requireHeaderPath(trimmedHeader.slice(DELETE.length), line.number, DELETE),
        lineNumber: line.number,
      });
    } else if (trimmedHeader.startsWith(UPDATE)) {
      finalizeUpdate(operation, line.number);
      operations.push({
        kind: 'update',
        path: requireHeaderPath(trimmedHeader.slice(UPDATE.length), line.number, UPDATE),
        lineNumber: line.number,
        hunks: [],
      });
    } else if (operation?.kind === 'add') {
      if (!line.text.startsWith('+')) {
        throw new PatchParseError(
          line.number,
          `Added file '${operation.path}' lines must start with '+'`,
        );
      }
      operation.content += `${line.text.slice(1)}\n`;
    } else if (operation?.kind === 'update') {
      readUpdateLine(operation, line);
    } else if (trimmedHeader === '') {
      continue;
    } else {
      throw new PatchParseError(
        line.number,
        `Unexpected line '${trimmedHeader}'; expected '*** Add File:', '*** Update File:', or '*** Delete File:'`,
      );
    }
  }

  return operations;
}

function seekSequence(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  eof: boolean,
): number | undefined {
  if (pattern.length === 0) return start;
  if (pattern.length > lines.length) return undefined;
  const last = lines.length - pattern.length;
  const first = eof ? last : start;
  for (const normalize of MATCH_PASSES) {
    const expected = pattern.map(normalize);
    for (let index = first; index <= last; index += 1) {
      if (expected.every((line, offset) => normalize(lines[index + offset]!) === line)) {
        return index;
      }
    }
  }
  return undefined;
}

interface LineReplacement {
  readonly start: number;
  readonly oldLength: number;
  readonly newLines: readonly string[];
}

/**
 * Apply parsed hunks to LF-normalized text without I/O or mutating input.
 */
export function applyHunks(before: string, hunks: readonly PatchHunk[]): ApplyHunksResult {
  const original = before.split('\n');
  if (original.at(-1) === '') original.pop();
  const replacements: LineReplacement[] = [];
  let lineIndex = 0;

  for (const hunk of hunks) {
    if (hunk.context !== undefined) {
      const pattern = [hunk.context];
      const found = seekSequence(original, pattern, lineIndex, false);
      if (found === undefined) {
        return {
          ok: false,
          failure: {
            hunkLineNumber: hunk.lineNumber,
            stage: 'context',
            searchStart: lineIndex,
            pattern,
          },
        };
      }
      lineIndex = found + 1;
    }

    if (hunk.oldLines.length === 0) {
      const start = original.at(-1) === '' ? original.length - 1 : original.length;
      replacements.push({ start, oldLength: 0, newLines: hunk.newLines });
      continue;
    }

    let pattern = hunk.oldLines;
    let newLines = hunk.newLines;
    let found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile);
    if (found === undefined && pattern.at(-1) === '') {
      pattern = pattern.slice(0, -1);
      if (newLines.at(-1) === '') newLines = newLines.slice(0, -1);
      found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile);
    }
    if (found === undefined) {
      return {
        ok: false,
        failure: {
          hunkLineNumber: hunk.lineNumber,
          stage: 'oldLines',
          searchStart: lineIndex,
          pattern: [...hunk.oldLines],
        },
      };
    }

    replacements.push({ start: found, oldLength: pattern.length, newLines });
    lineIndex = found + pattern.length;
  }

  replacements.sort((left, right) => left.start - right.start);
  let lines = original;
  for (const replacement of replacements.reverse()) {
    lines = [
      ...lines.slice(0, replacement.start),
      ...replacement.newLines,
      ...lines.slice(replacement.start + replacement.oldLength),
    ];
  }
  if (lines.at(-1) !== '') lines.push('');
  return { ok: true, after: lines.join('\n') };
}
