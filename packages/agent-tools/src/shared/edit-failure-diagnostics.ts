/**
 * Deterministic, model-agnostic failure diagnostics for `edit` (`non_unique`
 * and `no_match`). Runs purely in `packages/agent-tools` without touching
 * `third_party/pi-mono` or making any extra filesystem reads when the captured
 * pre-edit buffer is supplied.
 */

const MAX_DISPLAY_MATCH_LINES = 10;
const MAX_CLOSEST_HUNK_BYTES = 500 * 1024;
const MAX_CLOSEST_HUNK_LINES = 10_000;
const MAX_HUNK_LINES = 12;
const MAX_HUNK_LINE_CHARS = 120;
const MAX_POSTINGS_PER_LINE = 64;
const MAX_VOTED_CANDIDATES = 16;
const MIN_SINGLE_LINE_FUZZY_LEN = 6;
const MIN_SINGLE_LINE_SIMILARITY = 0.6;
const MIN_MULTI_LINE_SCORE = 0.5;
const MIN_MULTI_LINE_UNANCHORED_SCORE = 0.6;
const MIN_DISTINCTIVE_LINE_LEN = 6;

const NON_UNIQUE_ERROR_RE = /^Found (\d+) occurrences of the text in /;

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizeToLf(text: string): string {
  return text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n');
}

/**
 * Mirrors pi's `normalizeForFuzzyMatch` in `edit-diff.ts` so line counts and
 * match positions agree with pi's own duplicate/not-found checks.
 */
function normalizeForFuzzyMatch(text: string): string {
  return text
    .normalize('NFKC')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/[\u2018\u2019\u201A\u201B]/gu, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/gu, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/gu, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, ' ');
}

function normalizeLineKey(line: string): string {
  return normalizeForFuzzyMatch(line).trim().replace(/\s+/gu, ' ');
}

function countLineNumberAtOffset(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function collectNonOverlappingStartLines(haystack: string, needle: string): number[] {
  if (needle.length === 0) return [];
  const startLines: number[] = [];
  let cursor = 0;
  let line = 1;
  while (true) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx === -1) break;
    for (let i = cursor; i < idx; i += 1) {
      if (haystack.charCodeAt(i) === 10) line += 1;
    }
    startLines.push(line);
    const nextCursor = idx + needle.length;
    for (let i = idx; i < nextCursor; i += 1) {
      if (haystack.charCodeAt(i) === 10) line += 1;
    }
    cursor = nextCursor;
  }
  return startLines;
}

/**
 * 1-based starting line numbers of every non-overlapping match of `oldString`
 * in `rawContent`, using the same BOM/LF/fuzzy-normalization semantics as pi's
 * edit matcher.
 */
export function findMatchStartLines(rawContent: string, oldString: string): number[] {
  const content = normalizeToLf(stripBom(rawContent));
  const needle = normalizeToLf(oldString);
  if (needle.length === 0) return [];

  const exactLines = collectNonOverlappingStartLines(content, needle);
  const fuzzyContent = normalizeForFuzzyMatch(content);
  const fuzzyNeedle = normalizeForFuzzyMatch(needle);
  const fuzzyLines = collectNonOverlappingStartLines(fuzzyContent, fuzzyNeedle);

  if (fuzzyLines.length > exactLines.length) return fuzzyLines;
  return exactLines;
}

/**
 * Find the 1-based line number where `newString` already appears in
 * `rawContent`, or `undefined` when absent / empty / equal to `oldString`.
 */
export function findAlreadyAppliedLine(
  rawContent: string,
  oldString: string,
  newString: string,
): number | undefined {
  const oldNorm = normalizeToLf(oldString);
  const newNorm = normalizeToLf(newString);
  if (newNorm.trim().length === 0 || newNorm === oldNorm) return undefined;

  const content = normalizeToLf(stripBom(rawContent));
  const exactIdx = content.indexOf(newNorm);
  if (exactIdx !== -1) {
    return countLineNumberAtOffset(content, exactIdx);
  }

  const fuzzyContent = normalizeForFuzzyMatch(content);
  const fuzzyNew = normalizeForFuzzyMatch(newNorm);
  const fuzzyIdx = fuzzyContent.indexOf(fuzzyNew);
  if (fuzzyIdx !== -1) {
    return countLineNumberAtOffset(fuzzyContent, fuzzyIdx);
  }

  return undefined;
}

function formatLineNumberList(lines: readonly number[]): string {
  if (lines.length <= MAX_DISPLAY_MATCH_LINES) return lines.join(', ');
  const shown = lines.slice(0, MAX_DISPLAY_MATCH_LINES).join(', ');
  return `${shown}, ... (+${lines.length - MAX_DISPLAY_MATCH_LINES} more)`;
}

function truncateLine(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars - 1)}…`;
}

function buildBigrams(text: string): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < text.length - 1; i += 1) {
    const gram = text.slice(i, i + 2);
    map.set(gram, (map.get(gram) ?? 0) + 1);
  }
  return map;
}

function diceSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const aGrams = buildBigrams(a);
  const bGrams = buildBigrams(b);
  let overlap = 0;
  for (const [gram, countA] of aGrams) {
    const countB = bGrams.get(gram);
    if (countB !== undefined) overlap += Math.min(countA, countB);
  }
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function lineSimilarity(queryNorm: string, fileNorm: string): number {
  if (queryNorm === fileNorm) return 1;
  if (queryNorm.length === 0 && fileNorm.length === 0) return 1;
  if (queryNorm.length === 0 || fileNorm.length === 0) return 0;
  return diceSimilarity(queryNorm, fileNorm);
}

export interface ClosestHunk {
  /** 1-based start line of the returned snippet. */
  readonly startLine: number;
  /** 1-based end line of the returned snippet. */
  readonly endLine: number;
  readonly lines: readonly string[];
  readonly score: number;
}

function formatHunkResult(
  fileLines: readonly string[],
  startIdx: number,
  windowLen: number,
): ClosestHunk {
  const spanLen = Math.max(1, Math.min(windowLen, MAX_HUNK_LINES, fileLines.length - startIdx));
  const endIdx = startIdx + spanLen - 1;
  const lines: string[] = [];
  for (let i = startIdx; i <= endIdx; i += 1) {
    lines.push(`L${i + 1}: ${truncateLine(fileLines[i] ?? '', MAX_HUNK_LINE_CHARS)}`);
  }
  return {
    startLine: startIdx + 1,
    endLine: endIdx + 1,
    lines,
    score: 1,
  };
}

function scoreMultiLineWindow(
  queryNorms: readonly string[],
  fileNorms: readonly string[],
  startIdx: number,
): { score: number; exactDistinctiveMatches: number } {
  let weightedSum = 0;
  let totalWeight = 0;
  let exactDistinctiveMatches = 0;

  for (let qIdx = 0; qIdx < queryNorms.length; qIdx += 1) {
    const qNorm = queryNorms[qIdx]!;
    if (qNorm.length === 0) continue;
    const weight = qNorm.length >= MIN_DISTINCTIVE_LINE_LEN ? 1 : 0.25;
    totalWeight += weight;

    const fIdx = startIdx + qIdx;
    if (fIdx < 0 || fIdx >= fileNorms.length) continue;
    const fNorm = fileNorms[fIdx]!;
    const sim = lineSimilarity(qNorm, fNorm);
    if (qNorm === fNorm && qNorm.length >= MIN_DISTINCTIVE_LINE_LEN) {
      exactDistinctiveMatches += 1;
    }
    weightedSum += sim * weight;
  }

  if (totalWeight === 0) return { score: 0, exactDistinctiveMatches: 0 };
  return { score: weightedSum / totalWeight, exactDistinctiveMatches };
}

/**
 * Deterministic O(lines)-bounded closest-hunk matcher using normalized line
 * voting with a secondary bigram-similarity fallback. Returns `undefined` for
 * oversized files (> 500 KB or > 10,000 lines), empty queries, or weak noise
 * matches below the similarity threshold.
 */
export function findClosestHunk(rawContent: string, oldString: string): ClosestHunk | undefined {
  if (Buffer.byteLength(rawContent, 'utf8') > MAX_CLOSEST_HUNK_BYTES) return undefined;

  const content = normalizeToLf(stripBom(rawContent));
  const queryRaw = normalizeToLf(oldString);
  const fileLines = content.split('\n');
  if (fileLines.length > MAX_CLOSEST_HUNK_LINES) return undefined;

  const queryLines = queryRaw.split('\n');
  const queryNorms = queryLines.map(normalizeLineKey);
  const nonEmptyQueryEntries = queryNorms
    .map((norm, index) => ({ norm, index }))
    .filter((entry) => entry.norm.length > 0);
  if (nonEmptyQueryEntries.length === 0) return undefined;

  const fileNorms = fileLines.map(normalizeLineKey);

  // Single non-empty query line: exact normalized match first, then bounded
  // Dice bigram similarity for minor typos on sufficiently long lines.
  if (nonEmptyQueryEntries.length === 1) {
    const target = nonEmptyQueryEntries[0]!;
    const exactIdx = fileNorms.indexOf(target.norm);
    if (exactIdx !== -1 && target.norm.length >= MIN_DISTINCTIVE_LINE_LEN) {
      const start = Math.max(0, exactIdx - 1);
      const end = Math.min(fileLines.length - 1, exactIdx + 1);
      return formatHunkResult(fileLines, start, end - start + 1);
    }

    if (target.norm.length < MIN_SINGLE_LINE_FUZZY_LEN) return undefined;
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < fileNorms.length; i += 1) {
      const fNorm = fileNorms[i]!;
      if (fNorm.length < MIN_SINGLE_LINE_FUZZY_LEN) continue;
      // Fast length-ratio bound on Dice coefficient: max possible is 2*min/(a+b).
      const maxPossible = (2 * Math.min(target.norm.length, fNorm.length)) / (target.norm.length + fNorm.length);
      if (maxPossible < MIN_SINGLE_LINE_SIMILARITY || maxPossible <= bestScore) continue;
      const sim = diceSimilarity(target.norm, fNorm);
      if (sim > bestScore) {
        bestScore = sim;
        bestIdx = i;
      }
    }
    if (bestIdx === -1 || bestScore < MIN_SINGLE_LINE_SIMILARITY) return undefined;
    const start = Math.max(0, bestIdx - 1);
    const end = Math.min(fileLines.length - 1, bestIdx + 1);
    return {
      ...formatHunkResult(fileLines, start, end - start + 1),
      score: bestScore,
    };
  }

  // Multi-line query: build a bounded inverted index of normalized lines.
  const lineIndex = new Map<string, number[]>();
  for (let i = 0; i < fileNorms.length; i += 1) {
    const norm = fileNorms[i]!;
    if (norm.length === 0) continue;
    let postings = lineIndex.get(norm);
    if (!postings) {
      postings = [i];
      lineIndex.set(norm, postings);
    } else if (postings.length < MAX_POSTINGS_PER_LINE) {
      postings.push(i);
    }
  }

  const votes = new Map<number, number>();
  for (const entry of nonEmptyQueryEntries) {
    const postings = lineIndex.get(entry.norm);
    if (!postings) continue;
    const weight = entry.norm.length >= MIN_DISTINCTIVE_LINE_LEN ? 1 : 0.25;
    for (const fIdx of postings) {
      const startIdx = Math.max(0, fIdx - entry.index);
      votes.set(startIdx, (votes.get(startIdx) ?? 0) + weight);
    }
  }

  // If no exact normalized line matched, anchor on the longest non-empty query
  // line via a single bounded bigram scan so multi-line blocks with small typos
  // on every line still surface their closest region.
  let candidates: number[];
  if (votes.size > 0) {
    candidates = [...votes.entries()]
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] - b[0]))
      .slice(0, MAX_VOTED_CANDIDATES)
      .map(([startIdx]) => startIdx);
  } else {
    const anchor = [...nonEmptyQueryEntries].sort((a, b) =>
      b.norm.length !== a.norm.length ? b.norm.length - a.norm.length : a.index - b.index,
    )[0]!;
    if (anchor.norm.length < MIN_SINGLE_LINE_FUZZY_LEN) return undefined;
    const scored: Array<{ startIdx: number; sim: number }> = [];
    for (let i = 0; i < fileNorms.length; i += 1) {
      const fNorm = fileNorms[i]!;
      if (fNorm.length < MIN_SINGLE_LINE_FUZZY_LEN) continue;
      const maxPossible = (2 * Math.min(anchor.norm.length, fNorm.length)) / (anchor.norm.length + fNorm.length);
      if (maxPossible < 0.5) continue;
      const sim = diceSimilarity(anchor.norm, fNorm);
      if (sim >= 0.5) {
        scored.push({ startIdx: Math.max(0, i - anchor.index), sim });
      }
    }
    scored.sort((a, b) => (b.sim !== a.sim ? b.sim - a.sim : a.startIdx - b.startIdx));
    candidates = [...new Set(scored.slice(0, 8).map((item) => item.startIdx))];
  }

  let bestStart = -1;
  let bestScore = 0;
  let bestDistinctive = 0;
  for (const startIdx of candidates) {
    const { score, exactDistinctiveMatches } = scoreMultiLineWindow(queryNorms, fileNorms, startIdx);
    const better =
      score > bestScore ||
      (score === bestScore && startIdx < bestStart);
    if (better) {
      bestScore = score;
      bestStart = startIdx;
      bestDistinctive = exactDistinctiveMatches;
    }
  }

  if (bestStart === -1) return undefined;
  const threshold = bestDistinctive > 0 ? MIN_MULTI_LINE_SCORE : MIN_MULTI_LINE_UNANCHORED_SCORE;
  if (bestScore < threshold) return undefined;

  return {
    ...formatHunkResult(fileLines, bestStart, queryLines.length),
    score: bestScore,
  };
}

/**
 * Enrich a `CoreEditTool` `non_unique` or `no_match` error with actionable,
 * deterministic location hints while keeping unrelated errors untouched.
 */
export function enrichEditFailureError(
  error: unknown,
  context: {
    readonly displayPath: string;
    readonly oldString: string;
    readonly newString: string;
    readonly rawContent: string | undefined;
  },
): unknown {
  if (!(error instanceof Error)) return error;
  const { displayPath, oldString, newString, rawContent } = context;

  // 1. Duplicate match (`non_unique`)
  const dupMatch = NON_UNIQUE_ERROR_RE.exec(error.message);
  if (dupMatch) {
    if (rawContent === undefined) return error;
    const matchLines = findMatchStartLines(rawContent, oldString);
    if (matchLines.length === 0) return error;
    const count = matchLines.length > 0 ? matchLines.length : Number.parseInt(dupMatch[1]!, 10);
    return new Error(
      `Found ${count} occurrences of the text in ${displayPath} at lines ${formatLineNumberList(matchLines)}. ` +
        'Include more surrounding context to make the match unique, or set replace_all: true.',
    );
  }

  // 2. Missing match (`no_match`)
  if (error.message.startsWith(`Could not find the exact text in ${displayPath}. `)) {
    if (rawContent === undefined) return error;
    const alreadyLine = findAlreadyAppliedLine(rawContent, oldString, newString);
    if (alreadyLine !== undefined) {
      return new Error(
        `${error.message}\n\nNote: new_string is already present in the file (line ${alreadyLine}); this edit may already be applied.`,
      );
    }

    const closest = findClosestHunk(rawContent, oldString);
    if (closest) {
      const header =
        closest.startLine === closest.endLine
          ? `Closest match in file (line ${closest.startLine}):`
          : `Closest match in file (lines ${closest.startLine}-${closest.endLine}):`;
      return new Error(`${error.message}\n\n${header}\n${closest.lines.join('\n')}`);
    }
  }

  return error;
}
