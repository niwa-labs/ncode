import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

import { inferTuiAudioPdfMimeType } from '../../../application/audio-pdf-mime.js';

const TERMINAL_IMAGE_EXTENSIONS = new Set([
  '.avif',
  '.bmp',
  '.gif',
  '.jpeg',
  '.jpg',
  '.png',
  '.webp',
]);

const POSIX_SHELL_ESCAPABLE_CHARS = new Set([
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  "'",
  '"',
  '&',
  ';',
  '$',
  '#',
  '!',
  '~',
  '*',
  '?',
  '<',
  '>',
  '|',
  '`',
  '=',
  ',',
  '+',
]);

const POSIX_SHELL_ESCAPE_PATTERN = /\\([\\\s()[\]{}'"&;$#!~*?<>|`=,+])/gu;

/**
 * Resolves a pasted value into attachment references.
 * `undefined` — not an attachment paste (plain text); otherwise one or more
 * file references to attach, already unescaped where splitting applied.
 * A multi-file drop wins over the whole-string reading (the concatenation of
 * several .png paths also LOOKS like one absolute .png path); a single path
 * with bare spaces inside (an unquoted Windows filename) fails the
 * every-token test and falls back to the whole-string reference.
 */
export function resolveTuiTerminalPasteReferences(value: string): string[] | undefined {
  const references = splitTuiTerminalPastePaths(value);
  if (references.length > 1 && references.every(isSingleImagePathPaste)) {
    return references;
  }
  // The single-path case passes the value VERBATIM (quotes included — the
  // attachment resolver strips them itself), exactly as the paste handler
  // always did before multi-file support.
  if (isSingleImagePathPaste(value)) return [value];
  return undefined;
}

export function isTuiTerminalImagePaste(value: string): boolean {
  return resolveTuiTerminalPasteReferences(value) !== undefined;
}

/**
 * Splits a pasted value into individual file references.
 *
 * Dragging N files from Finder drops them as ONE line of space-separated
 * absolute paths (filenames with spaces arrive backslash-escaped or quoted by
 * the terminal), so the paste handler must never treat the whole line as a
 * single path — a 3-file drop used to stat the concatenation and fail with
 * ENOENT. A backslash-escaped space belongs to the token; bare ASCII space/tab
 * separates (never Unicode non-breaking spaces like U+00A0 or U+202F that
 * macOS embeds inside screenshot filenames). Values with line breaks are not
 * path pastes and split into nothing.
 */
export function splitTuiTerminalPastePaths(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n]/u.test(trimmed)) return [];
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | undefined;
  let justClosedQuote = false;
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index]!;
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
        justClosedQuote = true;
      } else {
        current += char;
      }
      continue;
    }
    if (
      (char === "'" || char === '"') &&
      (current.length === 0 || justClosedQuote) &&
      trimmed.indexOf(char, index + 1) !== -1
    ) {
      quote = char;
      hasToken = true;
      justClosedQuote = false;
      continue;
    }
    justClosedQuote = false;
    const next = trimmed[index + 1];
    // Backslash escapes whitespace and itself everywhere, plus POSIX shell
    // metacharacters inside POSIX absolute path tokens; other backslashes
    // survive verbatim (Windows path separators).
    const isPosixPath = current.startsWith('/') && !current.startsWith('//');
    if (
      char === '\\' &&
      next !== undefined &&
      (next === '\\' ||
        /\s/u.test(next) ||
        (isPosixPath && POSIX_SHELL_ESCAPABLE_CHARS.has(next)))
    ) {
      current += next;
      hasToken = true;
      index += 1;
    } else if (char === ' ' || char === '\t') {
      if (hasToken && current) tokens.push(current);
      current = '';
      hasToken = false;
    } else {
      current += char;
      hasToken = true;
    }
  }
  if (hasToken && current) tokens.push(current);
  return tokens;
}

export function decodeTuiFileUrlPath(value: string): string | undefined {
  if (!/^file:\/\//iu.test(value) || /[\r\n]/u.test(value)) return undefined;
  try {
    return fileURLToPath(value);
  } catch {
    return undefined;
  }
}

function isSingleImagePathPaste(value: string): boolean {
  const trimmed = stripMatchingQuotes(value.trim());
  if (!trimmed || /[\r\n]/u.test(trimmed)) return false;
  const fileUrlPath = decodeTuiFileUrlPath(trimmed);
  const candidate = fileUrlPath ?? trimmed;
  const normalized = candidate.replaceAll('\\', '/');
  if (
    fileUrlPath === undefined &&
    !normalized.includes('/otty-paste/') &&
    !posix.isAbsolute(normalized) &&
    !win32.isAbsolute(candidate)
  ) {
    return false;
  }
  const extension = posix.extname(normalized).toLocaleLowerCase();
  return (
    TERMINAL_IMAGE_EXTENSIONS.has(extension) || inferTuiAudioPdfMimeType(normalized) !== undefined
  );
}

export function getTuiTerminalImagePasteFallbackPath(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const trimmed = value.trim();
  if (
    platform === 'win32' ||
    !isTuiTerminalImagePaste(trimmed) ||
    !posix.isAbsolute(trimmed) ||
    win32.parse(trimmed).root !== posix.parse(trimmed).root
  ) {
    return undefined;
  }
  const unescaped = trimmed.replace(POSIX_SHELL_ESCAPE_PATTERN, '$1');
  return unescaped === trimmed ? undefined : unescaped;
}

function stripMatchingQuotes(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value.at(-1);
  return (first === '"' && last === '"') || (first === "'" && last === "'")
    ? value.slice(1, -1)
    : value;
}
