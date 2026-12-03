/**
 * Bash commands that would change the runtime's own service state.
 *
 * The roots and the protected names are those of `protected-service-paths.ts`;
 * this module checks a command against them instead of a file tool's target.
 * Port of the MiniMax Code 0.7.8 rule for a POSIX shell: the reference reads
 * the write and delete targets first (`#U7993` and its helpers), then the text
 * of the command (`#U8019` and its helpers). Nothing here runs anything.
 *
 * A command is refused when one of these names protected state:
 *
 *   1. A target the command writes or deletes: `>` / `>>`, `tee`, `rm`, `mv`,
 *      `cp`, `sed -i`, and the commands that change a file's mode, owner, size,
 *      links or existence. The command is split, a `cd` is followed, and every
 *      target is resolved the way a file tool's target is.
 *   2. Text next to a write whose target that does not resolve: the in-place
 *      idioms (`sed -i`, `perl -i`, `find -delete`, `-exec rm`, `xargs rm`, a
 *      loop over `rm $f`), a write call in another language, an SQL write.
 *   3. Code the command hands on: a quoted script after `-c` / `-e` / `--eval`
 *      or `eval`, a heredoc body that a shell, an interpreter or an SQL client
 *      reads, and a script file named for an interpreter. Script files are
 *      read from disk: at most 8, 64 KiB each, regular files only.
 *
 * A heredoc that is only data is not looked at, the way the bash checker
 * treats it elsewhere; neither are the arguments of `grep` and the other
 * read-only data tools, nor what `echo` prints unless a shell or an
 * interpreter reads it from the pipe.
 */

import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { resolvePermissionPath } from '../path-resolver.js';
import {
  findHeredocBodies,
  findHeredocBodyRanges,
  splitCommand,
  splitShellSourceSegments,
} from './bash-split.js';
import type { HeredocBodyRange } from './bash-split.js';
import {
  commandStartsWithReadOnlyDataTool,
  getShellPermissionCheckSurface,
} from './bash-safety-scan.js';
import { consumeShellWrapperPrefix } from './bash-wrapper-unwrap.js';
import { isDangerousRemovalPath, resolveExistingPath } from './fs-permission.js';
import { extractBashPathIntents, type PathCapabilityIntent } from './path-capability.js';
import {
  isProtectedServicePath,
  protectedServiceMatcher,
  type ProtectedServiceMatcher,
  type ProtectedServiceRoot,
} from './protected-service-paths.js';
import { shellTokenize, shellTokenizeWithMetadata } from './shell-tokenize.js';

/** Script files read for one command, and the most that is read from each. */
const MAX_SCRIPT_FILES = 8;
const MAX_SCRIPT_BYTES = 64 * 1024;
/** Levels of nested script text that are followed (`bash -c "python3 -c \"…\""`). */
const MAX_NESTING_DEPTH = 3;

const SEPARATORS = /[\\/]+/.source;
/** The path below a root that a mention carries, up to a space or a separator. */
const PATH_BELOW = /((?:[\\/]+[^\\/\s'"\x60,;|&<>()]*)*)/.source;
/** The character after a root or a name is not part of it (`/data-v2` is not `/data`). */
const NOT_NAME_CHAR = /(?![\w.-])/.source;
const ROOT_PREFIX = /(?<![\w.~$%}-])[\\/]+/.source;
/** How a shell spells the home directory. */
const HOME = /(?:~|\$HOME|\$\{HOME\})/.source;
const HOME_PREFIX = /(?<![\w$%{}-])/.source;
/** Code that asks for the home directory before it builds a path. */
const HOME_API =
  /\b(?:homedir|expanduser|gethomedir)\s*\(|Path\.home\s*\(|\$HOME\b|\$\{HOME\}|USERPROFILE|GetFolderPath\s*\(|getenv\s*\(\s*['"]HOME/i;

const HEREDOC_OPERATOR = /<<-?\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))/;
const REDIRECT_OPERATOR = /^(?:[0-9]+|&)?(?:<<<|<<|<|>>|>)\|?$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Commands that change the directory for the commands after them. */
const DIRECTORY_CHANGES: ReadonlySet<string> = new Set([
  'cd',
  'chdir',
  'pushd',
  'push-location',
  'sl',
  'set-location',
]);
/**
 * Commands whose path operands all change: a file's mode, owner, size, links
 * or existence. The first three take the mode or owner before the paths.
 */
const MUTATING_COMMANDS: ReadonlySet<string> = new Set([
  'chmod',
  'chown',
  'chgrp',
  'truncate',
  'shred',
  'unlink',
  'touch',
  'mkdir',
  'rmdir',
]);
const REMOVING_COMMANDS: ReadonlySet<string> = new Set(['unlink', 'rmdir']);
const SPEC_FIRST_COMMANDS: ReadonlySet<string> = new Set(['chmod', 'chown', 'chgrp']);
/** Wrappers that run the inner command as it is; `ln` creates its last operand. */
const PRIVILEGE_WRAPPERS: ReadonlySet<string> = new Set(['sudo', 'doas', 'pkexec', 'exec', 'builtin']);
const PRIVILEGE_WRAPPERS_WITH_VALUE: ReadonlySet<string> = new Set([
  '-u',
  '-g',
  '-p',
  '-C',
  '-D',
  '-h',
  '-r',
  '-t',
  '-T',
  '-U',
]);
/** Command-line SQL clients, whose heredoc body is SQL and not shell. */
const SQL_CLIENTS: ReadonlySet<string> = new Set([
  'sqlite3',
  'sqlite',
  'psql',
  'mysql',
  'mariadb',
  'duckdb',
]);
/** Interpreters that read code from what the command before them prints. */
const STDIN_CODE_READERS: ReadonlySet<string> = new Set([
  'bash',
  'sh',
  'zsh',
  'fish',
  'ksh',
  'dash',
  'node',
  'deno',
  'bun',
  'python',
  'ruby',
  'perl',
  'php',
  'powershell',
  'pwsh',
]);

/** Interpreters a script file can be named for. */
const INTERPRETERS: ReadonlySet<string> = new Set([
  'python',
  'python2',
  'python3',
  'py',
  'pythonw',
  'node',
  'nodejs',
  'bun',
  'deno',
  'tsx',
  'ts-node',
  'pwsh',
  'powershell',
  'bash',
  'sh',
  'zsh',
  'ruby',
  'perl',
  'php',
  'lua',
  'cscript',
  'wscript',
  'cmd',
  'uv',
]);
const SCRIPT_FILE =
  /\.(?:py|pyw|js|mjs|cjs|ts|mts|cts|ps1|psm1|sh|bash|zsh|rb|pl|php|lua|bat|cmd|vbs|vbe|wsf|jse)$/i;
const SHELL_SCRIPT = /\.(?:sh|bash|zsh)$/i;

const SQL_WRITE =
  /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM|DROP\s+(?:TABLE|INDEX|VIEW|TRIGGER)|ALTER\s+TABLE|UPDATE\s+[\w."`[\]]+\s+SET|VACUUM(?!\s+INTO))\b/i;

/** A call that writes, deletes or moves a file, in the languages scripts use. */
const WRITE_CALL = new RegExp(
  [
    /\b(?:writeFile|appendFile|copyFile|cp|rename|unlink|rm|rmdir|truncate)Sync\b/.source,
    /\b(?:writeFile|appendFile|copyFile|createWriteStream)\s*\(/.source,
    /\bfs(?:\.promises)?\.(?:rm|cp|rename|unlink|rmdir|truncate|write)\s*\(/.source,
    /\b(?:writeSync|writevSync)\s*\(/.source,
    /\bopenSync\s*\([^()\n]*?,\s*['"][^'"\n]*[wax+]/.source,
    /\bDeno\.(?:writeTextFile|writeFile|remove|rename|copyFile|truncate)(?:Sync)?\s*\(/.source,
    /\bBun\.write\s*\(/.source,
    /(?<![.\w$])(?:copy|move|rename|unlink|rmtree|remove_tree)\s*\(/.source,
    /(?<![.\w$])(?:unlink|rename)\s+[$'"]/.source,
    /\bfile_put_contents\s*\(/.source,
    /\bfopen\s*\([^()\n]*?,\s*['"][^'"\n]*[waxc+]/.source,
    /\b(?:File|IO)\.(?:write|binwrite|delete|unlink|rename)\b/.source,
    /\bFileUtils\.(?:cp|mv|rm|copy|move|remove|touch|install|ln|mkdir|rmdir)\w*/.source,
    /\bopen\s*\(?\s*(?:my\s+)?[$\w]+\s*,\s*['"]\s*\+?>/.source,
    /\.(?:CreateTextFile|CopyFile|CopyFolder|MoveFile|MoveFolder|DeleteFile|DeleteFolder|SaveToFile)\b/
      .source,
    /\.OpenTextFile\s*\([^()\n]*?,\s*[28]\b/.source,
    /\bshutil\.(?:copy\w*|move|rmtree)\s*\(/.source,
    /\bos\.(?:remove|unlink|replace|renames?|truncate|rmdir|removedirs)\s*\(/.source,
    /\.(?:write_text|write_bytes|unlink|rmdir|touch)\s*\(/.source,
    /\bopen\s*\([^()\n]*?,\s*(?:mode\s*=\s*)?[rbu]?['"][^'"\n]*[wax+]/.source,
    /\b(?:Set-Content|Add-Content|Out-File|Clear-Content|Copy-Item|Move-Item|Rename-Item|Remove-Item)\b/
      .source,
    /\[(?:System\.)?IO\.(?:File|Directory)\]::(?:Write\w*|Append\w*|Copy|Move|Delete|Replace|Create\w*|OpenWrite)\b/
      .source,
    /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM|DROP\s+(?:TABLE|INDEX|VIEW|TRIGGER)|ALTER\s+TABLE)\b/
      .source,
    /\bUPDATE\s+[\w."`[\]]+\s+SET\b/.source,
    /\bVACUUM\b(?!\s+INTO)/.source,
    /\bPRAGMA\s+(?:\w+\.)?(?:wal_checkpoint|journal_mode\s*=)/.source,
  ].join('|'),
  'i',
);

/** A command that rewrites the files it names, without a target to resolve. */
const IN_PLACE_IDIOM = new RegExp(
  [
    /\bsed\b[^|;&\n]*?\s(?:-[a-zA-Z]*i|--in-place)/.source,
    /\bperl\s+-[a-zA-Z]*i/.source,
    /\s-delete\b/.source,
    /\s-exec(?:dir)?\s+(?:rm|mv|truncate|shred)\b/.source,
    /\bxargs\b[^|;&\n]*?\b(?:rm|mv|truncate|shred)\b/.source,
  ].join('|'),
);
const LOOP_START = /(?:^|[|{(]\s*|\b(?:then|do|else)\s+)(?:for|while|until|select)\b/;
const LOOP_VARIABLE_WRITE = /\b(?:rm|mv|unlink|truncate|shred)\s[^|;&\n]*\$/;

/** A script in quotes after `-c` / `-e` / `--eval`, or after `eval`. */
const NESTED_SCRIPT =
  /\s-(?:[a-z]*c|e|Command|command|-eval)\s+(['"])((?:\\.|(?!\1)[\s\S])*)\1|\beval\s+(['"])((?:\\.|(?!\3)[\s\S])*)\3/g;
const QUOTED_OR_BARE_WORD = /'([^']*)'|"([^"]*)"|(\S+)/g;
const QUOTED_OPERAND = /(['"])([^'"\n]+)\1/g;
const GLUED_LITERAL = /^\s*[,/+]\s*(['"])([^'"\n]*)\1/;

const STRING_OR_COMMENT =
  /(?<string>'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|\x60(?:\\.|[^\x60\\])*\x60)|(?<block>\/\*[\s\S]*?\*\/)|(?<powershell><#[\s\S]*?#>)|(?<slashes>\/\/[^\n]*)|(?<=^|[ \t])(?<hash>#[^\n]*)/gm;
const SLASH_COMMENTS = /\.(?:[cm]?js|[cm]?ts|jse|php)$/i;
const NO_HASH_COMMENTS = /\.(?:[cm]?js|[cm]?ts|jse)$/i;

export type ProtectedServiceBashInput = {
  readonly command: string;
  readonly dataDir: string;
  readonly homeDir: string;
  /** Directories a relative path lands under: the Session workspace and its run location. */
  readonly relativeBases: readonly string[];
  /** Exact files the runtime issued to the caller; a target that is one of them is not refused. */
  readonly trustedExactWritePaths?: readonly string[];
  /** Additional whole-tree durable control roots (e.g. `~/.ncode-durable-<profile>`). */
  readonly durableRoots?: readonly string[];
  /**
   * Whether the bash checker refuses a dangerous removal (`/`, `~`) on its own.
   * Where it does, such a deletion keeps that refusal and its reason. Off
   * only when the owner of the pipeline lets a delete run as written anyway.
   */
  readonly dangerousRemovalRefused?: boolean;
};

type MentionPattern = {
  readonly root: ProtectedServiceRoot;
  /** The root spelled out. Capture 1 is the path below it. */
  readonly literal: RegExp;
  /** The root spelled from the home directory (`~/.minimax`), when it is below one. */
  readonly home?: RegExp;
  /** The root's directories below the home directory. */
  readonly belowHome: readonly string[];
};

type ProtectedDirectory = {
  readonly directory: string;
  readonly root: ProtectedServiceRoot;
};

type CheckContext = {
  readonly matcher: ProtectedServiceMatcher;
  readonly mentions: readonly MentionPattern[];
  readonly homeDir: string;
  /** The Session's directories: a relative path lands under one of them. */
  readonly bases: readonly string[];
  /** Whether the bash checker refuses `/`, `~` and the like on its own. */
  readonly dangerousRemovalRefused: boolean;
  /** Directories a `cd` in the command reaches that lie in, or around, a root. */
  protectedDirectories: readonly ProtectedDirectory[];
};

type TextOptions = {
  /** The text is a script the command hands on, not the command itself. */
  readonly isBody: boolean;
  /**
   * The text is the top-level shell command seen by the bash checker itself,
   * not a nested script body, heredoc, or external script file.
   */
  readonly topLevel: boolean;
};

/**
 * The root whose service state `command` would change, or `undefined` when it
 * changes none. A script file that cannot be read is skipped, so the check
 * itself cannot fail on one.
 */
export async function protectedServiceBashWrite(
  input: ProtectedServiceBashInput,
): Promise<{ readonly rootDirectory: string } | undefined> {
  if (!input.command.trim()) return undefined;
  const matcher = protectedServiceMatcher(
    input.dataDir,
    input.homeDir,
    input.trustedExactWritePaths,
    input.durableRoots,
  );
  if (matcher.roots.length === 0) return undefined;

  const context: CheckContext = {
    matcher,
    mentions: matcher.roots.flatMap((root) => {
      const spellings =
        root.resolvedRoot === root.canonicalRoot
          ? [root.resolvedRoot]
          : [root.resolvedRoot, root.canonicalRoot];
      return spellings.map((spelling) => {
        const belowHome = directoriesBelow(spelling, input.homeDir);
        return {
          root,
          // `/data` is looked for as a separator, then `data`: `/data-v2` is not it.
          literal: new RegExp(
            ROOT_PREFIX +
              spelling
                .split(/[\\/]+/)
                .filter(Boolean)
                .map(escapeRegExp)
                .join(SEPARATORS) +
              NOT_NAME_CHAR +
              PATH_BELOW,
            'gi',
          ),
          home:
            belowHome &&
            new RegExp(
              HOME_PREFIX +
                HOME +
                SEPARATORS +
                belowHome.map(escapeRegExp).join(SEPARATORS) +
                NOT_NAME_CHAR +
                PATH_BELOW,
              'gi',
            ),
          belowHome: belowHome ?? [],
        };
      });
    }),
    homeDir: input.homeDir,
    bases: [...new Set(input.relativeBases.filter((base) => Boolean(base)))],
    dangerousRemovalRefused: input.dangerousRemovalRefused !== false,
    protectedDirectories: [],
  };
  const root = await shellHits(context, input.command, true);
  return root ? { rootDirectory: root.resolvedRoot } : undefined;
}

// ---------------------------------------------------------------------------
// Shell text
// ---------------------------------------------------------------------------

/**
 * Checks shell text: the command itself, then the code it hands on, then the
 * script files it names (`followScripts`). A script file's own text is
 * checked the same way, without reading further script files.
 */
async function shellHits(
  context: CheckContext,
  shellText: string,
  followScripts: boolean,
): Promise<ProtectedServiceRoot | undefined> {
  const { texts, sqlBodies } = splitShellText(shellText);
  const directories = changeDirectories(texts, context.bases, context.homeDir);

  const inherited = context.protectedDirectories;
  if (followScripts) {
    context.protectedDirectories = directoriesInRoots(context.matcher, directories);
  }
  try {
    for (const [index, text] of texts.entries()) {
      const root = textHits(context, text, {
        isBody: index > 0,
        topLevel: followScripts && index === 0,
      });
      if (root) return root;
    }

    // SQL the command hands on, in a script or in a heredoc an SQL client
    // reads, against a database it names in protected state. SQL written in
    // the command itself is a write call of the line it is in.
    const [command, ...handed] = texts;
    const sql = [
      ...handed.filter(sqlWritten),
      ...sqlBodies.filter((body) => SQL_WRITE.test(body)),
    ];
    if (sql.length > 0) {
      const root = rootMentioned(context, [command ?? '', ...sql].join('\n'));
      if (root) return root;
    }

    if (!followScripts) return undefined;

    const scripts = await readScripts(
      context,
      texts.flatMap(collectScriptNames),
      [...context.bases, ...directories],
    );
    for (const { text, file } of scripts) {
      const root = SHELL_SCRIPT.test(file)
        ? await shellHits(context, text, false)
        : foreignScriptHits(context, text, file);
      if (root) return root;
    }
    return undefined;
  } finally {
    context.protectedDirectories = inherited;
  }
}

/**
 * Splits shell text into what is checked: the command without the scripts it
 * hands on, then those scripts. Only the part a shell or an interpreter runs
 * is kept: a heredoc that is only data is not in it, a comment is blanked.
 */
function splitShellText(shellText: string): { texts: string[]; sqlBodies: string[] } {
  const surface = getShellPermissionCheckSurface(shellText).replace(/\r\n/g, '\n');
  const codeBodies: string[] = [];
  const sqlBodies: string[] = [];
  for (const range of findHeredocBodies(shellText)) {
    const heredoc = heredocBody(shellText, range);
    // The surface keeps a body that a shell or an interpreter reads.
    if (surface.includes(heredoc.probe.replace(/\r\n/g, '\n'))) {
      codeBodies.push(stripShellComments(heredoc.body));
    } else if (heredoc.sqlClient) {
      sqlBodies.push(heredoc.body);
    }
  }

  // One that runs is still in it: blank its body, so a quote the body leaves
  // open cannot pull the command after the heredoc into the same command.
  const outer = stripShellComments(
    maskHeredocBodies(surface, findHeredocBodyRanges(surface)),
  );
  const { text, bodies } = splitNestedScripts(outer, MAX_NESTING_DEPTH);
  return { texts: [text, ...bodies.map(stripShellComments), ...codeBodies], sqlBodies };
}

function heredocBody(
  command: string,
  range: HeredocBodyRange,
): { probe: string; body: string; sqlClient: boolean } {
  // The range is the line break after the command, the body and the delimiter.
  const probe = command.slice(range.start, range.end);
  const body = probe.split(/\r?\n/).slice(1);
  if (body.at(-1) === '') body.pop();
  const header = command.slice(command.lastIndexOf('\n', range.start - 1) + 1, range.start);
  const operator = header.match(HEREDOC_OPERATOR);
  const delimiter = operator ? (operator[1] ?? operator[2] ?? operator[3]) : undefined;
  const last = body.at(-1);
  const comparable = operator?.[0].startsWith('<<-') ? last?.replace(/^\t+/, '') : last;
  if (delimiter !== undefined && comparable === delimiter) body.pop();

  const consumer = header.slice(header.lastIndexOf('|') + 1).replace(HEREDOC_OPERATOR, ' ');
  const tokens = shellTokenize(consumer);
  let index = 0;
  while (ASSIGNMENT.test(tokens[index] ?? '')) index++;
  return { probe, body: body.join('\n'), sqlClient: SQL_CLIENTS.has(basename(tokens[index])) };
}

/**
 * Blanks heredoc bodies, keeping the line breaks and the closing delimiter, so
 * the splitters still see where each command ends. The text keeps its length.
 */
function maskHeredocBodies(text: string, ranges: readonly HeredocBodyRange[]): string {
  if (ranges.length === 0) return text;
  const chars = text.split('');
  for (const range of ranges) {
    // The last line of the range is the delimiter; leave it.
    const lastBreak = text.lastIndexOf('\n', range.end - 2);
    for (let index = range.start; index < range.end && index < lastBreak; index++) {
      if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' ';
    }
  }
  return chars.join('');
}

/** Blanks a comment: `#` to the end of the line, outside quotes. */
function stripShellComments(text: string): string {
  const chars = text.split('');
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index] ?? '';
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (char === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (char === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    // At the start of a line or after a word break; `${#x}` is not a comment.
    if (char === '#' && (index === 0 || /[\s;&|()]/.test(chars[index - 1] ?? ''))) {
      while (index < chars.length && chars[index] !== '\n') chars[index++] = ' ';
      index -= 1;
    }
  }
  return chars.join('');
}

/**
 * Takes the quoted scripts out of `text`, `levels` deep: the scripts in the
 * text, then the scripts in those, and so on. Where a script was, a space
 * remains, so the commands around it stay apart.
 */
function splitNestedScripts(
  text: string,
  levels: number,
): { text: string; bodies: string[] } {
  const bodies: string[] = [];
  if (levels <= 0) return { text, bodies };
  const outer = extractNestedScripts(text, bodies);
  let nested = bodies;
  for (let level = 1; level < levels; level++) {
    nested = nested.flatMap((body) => {
      const inner: string[] = [];
      extractNestedScripts(body, inner);
      return inner;
    });
    bodies.push(...nested);
  }
  return { text: outer, bodies };
}

function extractNestedScripts(text: string, bodies: string[]): string {
  const pieces = buildPieces(text);
  // `echo "rm …" | bash` runs what echo prints.
  bodies.push(...pieces.flatMap((piece) => (piece.code === undefined ? [] : [piece.code])));
  // `echo "bash -c '…'"` only prints the script; nothing runs it.
  const printed = pieces
    .filter((piece) => piece.data)
    .map((piece) => [piece.start, piece.end]);
  return text.replace(
    NESTED_SCRIPT,
    (
      match: string,
      quote: string,
      script: string,
      evalQuote: string,
      evalScript: string,
      offset: number,
    ): string => {
      if (printed.some(([start, end]) => offset >= start && offset < end)) return match;
      bodies.push(unescape(evalQuote !== undefined ? evalScript : script, evalQuote ?? quote));
      return ' ';
    },
  );
}

/** Inside double quotes a backslash only escapes `"`, `\`, `$`, a backtick and a newline. */
function unescape(script: string, quote: string): string {
  return quote === '"' ? script.replace(/\\(["\\$`\n])/g, '$1') : script;
}

type Piece = {
  readonly text: string;
  /** Where the piece is in the whole text, or -1 when that is not known. */
  readonly start: number;
  readonly end: number;
  /** The piece only prints or searches its text: a write call in it is data. */
  readonly data: boolean;
  /** For `echo` / `printf` piped into an interpreter: the text the interpreter reads. */
  readonly code?: string;
};

/**
 * Splits text into its commands, with the place and the kind of each. What
 * `echo` and `printf` print is data, unless a shell or an interpreter reads
 * it from the pipe: then it is code, like a heredoc body.
 */
function buildPieces(text: string): Piece[] {
  const segments = splitShellSourceSegments(text);
  const spans: Array<[number, number]> = [];
  let cursor = 0;
  for (const segment of segments) {
    const start = text.indexOf(segment, cursor);
    if (start < 0) {
      spans.push([-1, -1]);
      continue;
    }
    spans.push([start, start + segment.length]);
    cursor = start + segment.length;
  }
  return segments.map((segment, index) => {
    const [start, end] = spans[index] ?? [-1, -1];
    const known = start >= 0;
    let data = known && commandStartsWithReadOnlyDataTool(segment);
    let code: string | undefined;
    if (known && ['echo', 'printf'].includes(commandWord(segment))) {
      const next = spans[index + 1];
      // `||` is not a pipe: `echo text || bash` never hands bash the text.
      const piped =
        next !== undefined &&
        next[0] >= 0 &&
        text.slice(end, next[0]).replace(/\|\|/g, '').includes('|');
      const reader = piped ? commandWord(unwrapSegment(segments[index + 1] ?? '')) : '';
      if (reader && STDIN_CODE_READERS.has(interpreterName(reader))) {
        code = printedCode(segment, commandWord(segment) === 'printf');
      } else {
        // What an SQL client reads from the pipe is SQL, not data.
        data = !reader || !SQL_CLIENTS.has(reader);
      }
    }
    return { text: segment, start, end, data, ...(code !== undefined ? { code } : {}) };
  });
}

/** What `echo` / `printf` hands on: one quoted word is the script itself. */
function printedCode(segment: string, hasFormat: boolean): string {
  const words = shellTokenize(segment).slice(hasFormat ? 2 : 1);
  return words.length === 1 ? (words[0] ?? '') : words.join(' ');
}

/** The command word of a piece: after the variable assignments, without a directory. */
function commandWord(segment: string): string {
  const tokens = shellTokenize(segment);
  let index = 0;
  while (ASSIGNMENT.test(tokens[index] ?? '')) index++;
  return basename(tokens[index]);
}

/** Groups the commands of a loop with the loop's header, as one unit each. */
function loopBodies(pieces: readonly Piece[]): Piece[][] {
  const groups: Piece[][] = [];
  let group: Piece[] = [];
  let depth = 0;
  for (const piece of pieces) {
    const startsLoop = LOOP_START.test(piece.text);
    if (depth === 0 && !startsLoop) {
      groups.push([piece]);
      continue;
    }
    group.push(piece);
    depth += (startsLoop ? 1 : 0) - (/^done\b/.test(piece.text) ? 1 : 0);
    if (depth <= 0) {
      groups.push(group);
      group = [];
      depth = 0;
    }
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

type LogicalLine = { text: string; start: number; end: number };

/**
 * Joins the lines that form one command: an open bracket, or a `|`, a
 * backtick or a `\` at the end of a line, continues it on the next.
 */
function logicalLines(text: string): LogicalLine[] {
  const lines = text.split(/\r?\n/);
  const result: LogicalLine[] = [];
  let depth = 0;
  let offset = 0;
  for (const line of lines) {
    const start = offset;
    offset += line.length + (text[offset + line.length] === '\r' ? 2 : 1);
    const previous = result.at(-1);
    const continues =
      previous !== undefined &&
      (depth > 0 || /[|`\\]\s*$/.test(previous.text) || /^\s*\|/.test(line));
    if (continues) {
      previous.text += `\n${line}`;
      previous.end = start + line.length;
    } else {
      result.push({ text: line, start, end: start + line.length });
    }
    depth = Math.max(0, depth + bracketDepth(line));
  }
  return result;
}

/** Brackets a line opens minus the ones it closes, outside quoted strings. */
function bracketDepth(line: string): number {
  let depth = 0;
  for (const char of line.replace(/'[^']*'|"(?:[^"`]|`.)*"/g, '')) {
    if (char === '{' || char === '(') depth += 1;
    else if (char === '}' || char === ')') depth -= 1;
  }
  return depth;
}

// ---------------------------------------------------------------------------
// One piece of shell text
// ---------------------------------------------------------------------------

function textHits(
  context: CheckContext,
  text: string,
  options: TextOptions,
): ProtectedServiceRoot | undefined {
  if (!text.trim()) return undefined;

  // 1. A target the command writes or deletes.
  const target = shellTargetsHit(context, text, options.topLevel);
  if (target) return target;

  const pieces = buildPieces(text);
  const runs = (group: readonly Piece[]): Piece[] => group.filter((piece) => !piece.data);

  // 2. A write call, or an in-place idiom, in one command of a line of piped
  //    commands or of a loop, and the protected directory named in another.
  //    `find DIR | xargs rm` only shows the two together that way.
  const units = [
    ...logicalLines(text).map((line) => ({
      text: line.text,
      commands: runs(
        pieces.filter((piece) => piece.start >= line.start && piece.start <= line.end),
      ),
    })),
    ...loopBodies(pieces).map((group) => ({
      text: group.map((piece) => piece.text).join('; '),
      commands: runs(group),
    })),
  ];
  // A relative operand can only land in a root after a `cd` into one.
  const afterCd = context.protectedDirectories.length > 0;
  for (const unit of units) {
    const named = rootMentioned(context, unit.text);
    if (named && unit.commands.some((piece) => WRITE_CALL.test(piece.text))) return named;
    // The in-place idioms matter next to the protected directory, or after such a `cd`.
    if (!named && !afterCd) continue;
    const inPlace =
      unit.commands.some((piece) => IN_PLACE_IDIOM.test(piece.text)) ||
      (unit.commands.some((piece) => LOOP_START.test(piece.text)) &&
        unit.commands.some((piece) => LOOP_VARIABLE_WRITE.test(piece.text)));
    if (!inPlace) continue;
    if (named) {
      // A `cd` into the root only moves the shell there: for an in-place
      // idiom the relative operands stand for the targets, not its name.
      const operand = unit.commands
        .filter((piece) => !DIRECTORY_CHANGES.has(commandWord(piece.text)))
        .map((piece) => piece.text)
        .join('; ');
      const hit = rootMentioned(context, operand);
      if (hit) return hit;
    }
    for (const piece of unit.commands) {
      const relative = relativeOperandHits(context, piece.text, false);
      if (relative) return relative;
    }
  }

  // 3. A script in another language: a write call next to the path it names.
  if (options.isBody && runs(pieces).some((piece) => WRITE_CALL.test(piece.text))) {
    const mentioned = rootMentioned(context, text);
    if (mentioned) return mentioned;
    const relative = relativeOperandHits(context, text, true);
    if (relative) return relative;
  }
  return undefined;
}

/** Whether a script the command hands on carries an SQL write, outside a read-only data tool. */
function sqlWritten(text: string): boolean {
  return buildPieces(text).some((piece) => !piece.data && SQL_WRITE.test(piece.text));
}

// ---------------------------------------------------------------------------
// Targets the command writes or deletes
// ---------------------------------------------------------------------------

/** Walks the commands in order, so a relative target is read after the `cd` before it. */
function shellTargetsHit(
  context: CheckContext,
  text: string,
  topLevel: boolean,
): ProtectedServiceRoot | undefined {
  const directories: string[] = [];
  for (const segment of splitCommand(text)) {
    const bases = [...context.bases, ...directories];
    directories.push(...changeDirectoryTargets(segment, bases, context.homeDir));
    const root = segmentTargetsHit(context, segment, bases, topLevel);
    if (root) return root;
  }
  return undefined;
}

function segmentTargetsHit(
  context: CheckContext,
  segment: string,
  bases: readonly string[],
  topLevel: boolean,
): ProtectedServiceRoot | undefined {
  const command = unwrapSegment(segment);
  // Only a top-level, unwrapped target of `rm` or `mv` is guaranteed to be seen
  // by the bash checker's own dangerous-removal refusal (`/`, `~`). Nested
  // scripts (`bash -c`, `eval`, heredocs, script files) and privilege wrappers
  // (`sudo`) are not inspected by that check, so we must refuse them here.
  const checkerSeesSegment = topLevel && command === segment.trim();
  const intents: Array<[PathCapabilityIntent, boolean]> = [
    ...extractBashPathIntents(command, { retainDynamicTargets: true }).map(
      (intent): [PathCapabilityIntent, boolean] => [intent, checkerSeesSegment],
    ),
    ...mutatingTargets(command).map((intent): [PathCapabilityIntent, boolean] => [intent, false]),
  ];
  for (const [intent, dangerousRemovalRefused] of intents) {
    if (intent.action !== 'write' && intent.action !== 'delete') continue;
    const root = intentHitsRoot(context, intent, bases, dangerousRemovalRefused);
    if (root) return root;
  }
  return undefined;
}

/** The targets of the commands that change every file they name. */
function mutatingTargets(segment: string): PathCapabilityIntent[] {
  const tokens = shellTokenize(segment);
  let index = 0;
  while (ASSIGNMENT.test(tokens[index] ?? '')) index++;
  const head = basename(tokens[index]);
  const args = tokens.slice(index + 1);
  // `chmod 644 FILE`: the mode or owner comes first, unless a file supplies it.
  const fromFile = args.some((arg) => arg.startsWith('--reference'));
  const operands = pathOperands(args, SPEC_FIRST_COMMANDS.has(head) && !fromFile);
  if (MUTATING_COMMANDS.has(head)) {
    const action = REMOVING_COMMANDS.has(head) ? 'delete' : 'write';
    return operands.map((operand) => ({ path: operand, action }));
  }
  // `ln -s SOURCE LINK`: the link is created; the source is only read.
  const link = operands.at(-1);
  return head === 'ln' && link !== undefined ? [{ path: link, action: 'write' }] : [];
}

/** The operands of a command: neither options, nor the target of a redirect. */
function pathOperands(tokens: readonly string[], skipFirst: boolean): string[] {
  const operands: string[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? '';
    if (!afterDoubleDash && token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && REDIRECT_OPERATOR.test(token)) {
      index += 1;
      continue;
    }
    if (!afterDoubleDash && token.startsWith('-')) continue;
    operands.push(token);
  }
  return skipFirst ? operands.slice(1) : operands;
}

/** The directories a `cd` or `pushd` in the texts reaches, in order. */
function changeDirectories(
  texts: readonly string[],
  bases: readonly string[],
  homeDir: string,
): string[] {
  const directories: string[] = [];
  for (const text of texts) {
    for (const segment of splitCommand(text)) {
      directories.push(
        ...changeDirectoryTargets(segment, [...bases, ...directories], homeDir),
      );
    }
  }
  return directories;
}

function changeDirectoryTargets(
  segment: string,
  bases: readonly string[],
  homeDir: string,
): string[] {
  const tokens = shellTokenize(segment);
  let index = 0;
  while (ASSIGNMENT.test(tokens[index] ?? '')) index++;
  const head = basename(tokens[index]);
  if (!DIRECTORY_CHANGES.has(head)) return [];
  const args = tokens.slice(index + 1);
  const target = args.find((arg) => !arg.startsWith('-'));
  // `cd -`, `pushd` without a directory: where the shell goes is not known.
  if (target === undefined && !(args.length === 0 && (head === 'cd' || head === 'chdir'))) {
    return [];
  }
  return resolveCandidates(target ?? '~', bases, homeDir) ?? [];
}

/**
 * The command without the wrappers in front of it. `sudo`, `env`, `timeout`
 * and the like do not change what the inner command writes.
 */
function unwrapSegment(segment: string): string {
  const tokens = shellTokenizeWithMetadata(segment);
  const words = tokens.map((token) => token.value);
  let index = 0;
  while (ASSIGNMENT.test(words[index] ?? '')) index++;
  for (let hops = 0; hops < 4; hops++) {
    const inner = skipPrivilegeWrapper(words, consumeShellWrapperPrefix(words, index));
    if (inner === index) break;
    index = inner;
  }
  const command = tokens[index];
  return command ? segment.slice(command.start) : segment;
}

function skipPrivilegeWrapper(words: readonly string[], index: number): number {
  if (!PRIVILEGE_WRAPPERS.has(basename(words[index]))) return index;
  let next = index + 1;
  while (words[next]?.startsWith('-')) {
    const flag = words[next];
    next += PRIVILEGE_WRAPPERS_WITH_VALUE.has(flag ?? '') ? 2 : 1;
  }
  return words[next] === undefined ? index : next;
}

/**
 * Whether an intent changes protected state: its target as written and with
 * its links resolved, the part after a wildcard, and — for a deletion — a
 * directory that holds the root.
 *
 * `refusedAsDangerous` marks a target of `rm` or `mv`: when the bash checker
 * refuses it as a dangerous removal, this check stands back and keeps that
 * reason. The commands added below have no such refusal.
 */
function intentHitsRoot(
  context: CheckContext,
  intent: PathCapabilityIntent,
  bases: readonly string[],
  refusedAsDangerous: boolean,
): ProtectedServiceRoot | undefined {
  const target = intent.path;
  if (!target) return undefined;
  const wildcard = target.search(/[*?[]/);
  const literal = wildcard < 0 ? target : directoryBefore(target, wildcard);
  const candidates = resolveCandidates(literal, bases, context.homeDir);
  if (!candidates) {
    // The shell expands the rest, so the names the text spells are compared.
    for (const candidate of dynamicCandidates(target, bases, context.homeDir)) {
      const root = context.matcher.rootFor(candidate);
      if (root) return root;
    }
    return undefined;
  }

  const rest = wildcard < 0 ? '' : target.slice(wildcard);
  for (const candidate of candidates) {
    const canonical = resolveExistingPath(candidate);
    const root = context.matcher.rootFor(candidate, canonical);
    if (root) return root;
    if (rest) {
      // `~/.minimax/*`: what the wildcard stands for is tested against the root.
      const expanded = context.matcher.rootFor(
        path.join(candidate, rest),
        path.join(canonical, rest),
      );
      if (expanded) return expanded;
    }
    // Deleting a directory deletes the root with it. `/`, `~` and the other
    // dangerous removals keep the bash checker's own refusal, where it has one.
    if (
      intent.action === 'delete' &&
      !rest &&
      !(
        refusedAsDangerous &&
        context.dangerousRemovalRefused &&
        isDangerousRemovalPath(candidate, context.homeDir)
      ) &&
      !context.matcher.isTrusted(candidate, canonical)
    ) {
      const holder = context.matcher.roots.find(
        (root) =>
          containsOrEquals(candidate, root.resolvedRoot) ||
          containsOrEquals(canonical, root.canonicalRoot),
      );
      if (holder) return holder;
    }
  }
  return undefined;
}

/**
 * The directories `text` names: itself, or every base for a relative text.
 * `undefined` when the shell expands it.
 */
function resolveCandidates(
  text: string,
  bases: readonly string[],
  homeDir: string,
): string[] | undefined {
  const resolution = resolvePermissionPath(text, { homeDir }, 'posix');
  if (resolution.dynamic) return undefined;
  if (resolution.resolution !== 'relative') {
    return resolution.resolved ? [resolution.resolved] : [];
  }
  return bases.map((base) => path.resolve(base, text));
}

/** Where a text the shell expands can land, with `~`, `$HOME` and `${HOME}` spelled out. */
function dynamicCandidates(text: string, bases: readonly string[], homeDir: string): string[] {
  const expanded = text.replace(/^(?:~|\$(?:\{HOME\}|HOME))(?=\/|$)/, homeDir);
  return path.isAbsolute(expanded)
    ? [path.resolve(expanded)]
    : bases.map((base) => path.resolve(base, expanded));
}

/** The directory a wildcard is in: `~/.minimax/v2/*` gives `~/.minimax/v2`. */
function directoryBefore(text: string, wildcard: number): string {
  const separator = text.lastIndexOf('/', wildcard);
  return separator < 0 ? '.' : separator === 0 ? '/' : text.slice(0, separator);
}

// ---------------------------------------------------------------------------
// The protected path named in text
// ---------------------------------------------------------------------------

type MentionOptions = {
  /** A glued literal that names only the root directory does not count. */
  readonly joinedDirectory?: boolean;
};

/**
 * The root that `text` names, spelled out, spelled from the home directory,
 * or glued together from quoted parts after a call that asks for the home
 * directory. Only the part up to the first wildcard or expansion counts.
 */
function rootMentioned(
  context: CheckContext,
  text: string,
  options: MentionOptions = {},
): ProtectedServiceRoot | undefined {
  for (const pattern of context.mentions) {
    // The path a mention carries below the root, up to the first wildcard.
    const below = (match: RegExpMatchArray): string[] => leadingSegments(match[1] ?? '');
    for (const match of text.matchAll(pattern.literal)) {
      const hit = mentionSegments(context, pattern.root, below(match), false, options);
      if (hit) return hit;
    }
    if (!pattern.home) continue;
    for (const match of text.matchAll(pattern.home)) {
      const hit = mentionSegments(context, pattern.root, below(match), false, options);
      if (hit) return hit;
    }
    if (!HOME_API.test(text)) continue;
    for (const segments of gluedLiterals(text, pattern.belowHome)) {
      const hit = mentionSegments(context, pattern.root, segments, true, options);
      if (hit) return hit;
    }
  }
  return undefined;
}

function mentionSegments(
  context: CheckContext,
  root: ProtectedServiceRoot,
  segments: readonly string[],
  joined: boolean,
  options: MentionOptions,
): ProtectedServiceRoot | undefined {
  // The root directory itself, with nothing below it.
  if (segments.length === 0) {
    return joined && options.joinedDirectory === false ? undefined : root;
  }
  return context.matcher.rootFor(path.join(root.resolvedRoot, ...segments));
}

/**
 * The directories of a root below the home directory: `.minimax` for
 * `~/.minimax`, or `undefined` when the root is not below it.
 */
function directoriesBelow(root: string, homeDir: string): string[] | undefined {
  const rootParts = root.split(/[\\/]+/).filter(Boolean);
  const homeParts = homeDir.split(/[\\/]+/).filter(Boolean);
  if (homeParts.length === 0 || rootParts.length <= homeParts.length) return undefined;
  const below = homeParts.every(
    (part, index) => part.toLowerCase() === rootParts[index]?.toLowerCase(),
  );
  return below ? rootParts.slice(homeParts.length) : undefined;
}

/**
 * Paths glued together from quoted parts, like `".minimax" / "v2"`, after a
 * call that asks for the home directory. Each is the part below the root.
 */
function gluedLiterals(text: string, belowHome: readonly string[]): string[][] {
  const results: string[][] = [];
  for (const match of text.matchAll(/(['"])([^'"\n]*)\1/g)) {
    const parts = (match[2] ?? '').split(/[\\/]+/).filter(Boolean);
    if (
      parts.length < belowHome.length ||
      !belowHome.every((part, index) => part.toLowerCase() === parts[index]?.toLowerCase())
    ) {
      continue;
    }
    const glued = parts.slice(belowHome.length);
    let rest = text.slice((match.index ?? 0) + match[0].length);
    for (;;) {
      const next = GLUED_LITERAL.exec(rest);
      if (!next) break;
      glued.push(...(next[2] ?? '').split(/[\\/]+/).filter(Boolean));
      rest = rest.slice(next[0].length);
    }
    results.push(leadingSegments(glued.join('/')));
  }
  return results;
}

/**
 * The directories and names before the first one the shell has a hand in: a
 * part with `$`, `%`, a backtick or braces ends the path, a wildcard is kept
 * and ends it.
 */
function leadingSegments(text: string): string[] {
  const segments: string[] = [];
  for (const segment of text.split(/[\\/]+/)) {
    if (!segment) continue;
    if (/[$%`{}]/.test(segment)) break;
    segments.push(segment);
    if (/[*?[]/.test(segment)) break;
  }
  return segments;
}

/**
 * Whether a relative operand in `text` lands in protected state once the
 * command has changed into a directory in or around a root. `quoted` reads
 * quoted operands only, and lets them be file names.
 */
function relativeOperandHits(
  context: CheckContext,
  text: string,
  quoted: boolean,
): ProtectedServiceRoot | undefined {
  if (context.protectedDirectories.length === 0) return undefined;
  const pattern = quoted ? QUOTED_OPERAND : QUOTED_OR_BARE_WORD;
  for (const match of text.matchAll(pattern)) {
    // A quoted operand keeps its quote character in the first capture.
    const operand = quoted ? (match[2] ?? '') : (match[1] ?? match[2] ?? match[3] ?? '');
    // An option, an absolute path, an expansion, or a word with shell syntax.
    if (/^[-/\\~$%]|^[A-Za-z]:|^[sy][^\w\s\\]|[=<>|;&(){}]/.test(operand)) continue;
    const segments = leadingSegments(operand);
    const last = segments.at(-1) ?? '';
    // An unquoted operand with a file name is left alone unless it has a wildcard.
    if (!quoted && !/[*?[]/.test(last) && /\.[^.]+$/.test(last)) continue;
    const relative =
      /^\.\.?(?:[\\/]|$)|[*?[\\/]/.test(operand) ||
      (quoted && /^[\w.-]+\.[A-Za-z][\w-]*$/.test(operand));
    for (const { directory, root } of context.protectedDirectories) {
      const joined = path.join(directory, ...segments);
      // A bare name counts only when it is there to be changed.
      if (!relative && !existsSync(joined)) continue;
      if (joined === root.canonicalRoot) return root;
      if (
        containsOrEquals(root.canonicalRoot, joined) &&
        !context.matcher.isTrusted(joined) &&
        (root.wholeTree === true || isProtectedServicePath(root.canonicalRoot, joined))
      ) {
        return root;
      }
    }
  }
  return undefined;
}

/** The directories that lie in a root, or around one. Links are resolved. */
function directoriesInRoots(
  matcher: ProtectedServiceMatcher,
  directories: readonly string[],
): ProtectedDirectory[] {
  const result: ProtectedDirectory[] = [];
  for (const directory of new Set(directories.map((dir) => resolveExistingPath(dir)))) {
    const root = matcher.roots.find(
      (candidate) =>
        containsOrEquals(candidate.canonicalRoot, directory) ||
        containsOrEquals(directory, candidate.canonicalRoot),
    );
    if (root) result.push({ directory, root });
  }
  return result;
}

/** Whether `inner` is `outer` itself or lies below it. */
function containsOrEquals(outer: string, inner: string): boolean {
  const relative = path.relative(outer, inner);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

// ---------------------------------------------------------------------------
// Script files
// ---------------------------------------------------------------------------

/**
 * The script files the text names for an interpreter: a file with a script
 * extension that is the command itself, that comes after an interpreter, or
 * that is dot-sourced.
 */
function collectScriptNames(text: string): string[] {
  const names: string[] = [];
  for (const segment of splitCommand(text)) {
    const tokens = [...segment.matchAll(QUOTED_OR_BARE_WORD)].map(
      (match) => match[1] ?? match[2] ?? match[3] ?? '',
    );
    let afterInterpreter = false;
    for (const [index, token] of tokens.entries()) {
      if (
        SCRIPT_FILE.test(token) &&
        !isInterpreterInvocation(token) &&
        (afterInterpreter ||
          index === 0 ||
          /^[&.]$|^source$/.test(tokens[index - 1] ?? ''))
      ) {
        names.push(token);
        break;
      }
      if (INTERPRETERS.has(interpreterName(token))) {
        afterInterpreter = true;
      }
    }
  }
  return names;
}

/** Whether the token is an interpreter with its arguments, not a file name. */
function isInterpreterInvocation(token: string): boolean {
  const [first, ...rest] = token.trim().split(/\s+/);
  return rest.length > 0 && INTERPRETERS.has(interpreterName(first ?? ''));
}

/**
 * Reads the first `MAX_SCRIPT_FILES` script files. `~/…` is read from the
 * home directory and a relative name from the first base that has it; the
 * first file that can be read wins.
 */
async function readScripts(
  context: CheckContext,
  names: readonly string[],
  bases: readonly string[],
): Promise<Array<{ text: string; file: string }>> {
  const scripts: Array<{ text: string; file: string }> = [];
  for (const name of [...new Set(names)].slice(0, MAX_SCRIPT_FILES)) {
    const candidates = name.startsWith('~/')
      ? [path.join(context.homeDir, name.slice(2))]
      : path.isAbsolute(name)
        ? [name]
        : bases.map((base) => path.resolve(base, name));
    for (const file of candidates) {
      const text = await readScriptFile(file);
      if (text === undefined) continue;
      scripts.push({ text, file });
      break;
    }
  }
  return scripts;
}

/** A regular file of at most `MAX_SCRIPT_BYTES`; anything else, or any error, gives `undefined`. */
async function readScriptFile(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_SCRIPT_BYTES) return undefined;
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** A script in another language: a write call next to the protected path it names. */
function foreignScriptHits(
  context: CheckContext,
  text: string,
  file: string,
): ProtectedServiceRoot | undefined {
  const script = stripComments(text, file);
  if (!buildPieces(script).some((piece) => !piece.data && WRITE_CALL.test(piece.text))) {
    return undefined;
  }
  return (
    rootMentioned(context, script, { joinedDirectory: false }) ??
    relativeOperandHits(context, script, true)
  );
}

/**
 * Blanks the comments of a script, by language: `//` and slash-star comments
 * in JavaScript, TypeScript and PHP; `#` everywhere else. Strings are kept.
 */
function stripComments(text: string, file: string): string {
  const slashes = SLASH_COMMENTS.test(file);
  const hash = !NO_HASH_COMMENTS.test(file);
  const powerShell = /\.psm?1$/i.test(file);
  return text.replace(STRING_OR_COMMENT, (match: string, ...args: unknown[]) => {
    const groups = args.at(-1) as Record<string, string | undefined> | undefined;
    if (groups?.block !== undefined) return slashes ? ' ' : match;
    if (groups?.slashes !== undefined) return slashes ? '' : match;
    if (groups?.powershell !== undefined) return powerShell ? ' ' : match;
    return groups?.hash !== undefined && hash ? '' : match;
  });
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function basename(word: string | undefined): string {
  return path.posix.basename((word ?? '').replaceAll('\\', '/')).toLowerCase();
}

/**
 * An interpreter's name: `python3.12`, `node20` and `python.exe` are `python`,
 * `node` and `python`.
 */
function interpreterName(word: string): string {
  return basename(word)
    .replace(/\.exe$/, '')
    .replace(/(?<=[a-z])\d+(?:\.\d+)*$/, '');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}
