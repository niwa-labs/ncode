/**
 * `<available_skills>` catalog renderer shared by the desktop runtime and Cloud Runtime.
 *
 * Skills are rendered deterministically in cache-stable source/plugin groups
 * (`## Built-in`, `## User`, `## Agent`, `## Project`, `## Plugin: <name>`),
 * with protected Skills first within `## Built-in` and then by name. Each entry
 * shows `Name`, optional distinct `(Title)`, and a greedily-packed logical-block
 * description (full for protected Skills, capped at 480 code points and 128
 * tokens on sentence/paragraph boundaries for the others). The budget
 * B = min(2% of the context window, 5,000 tokens) constrains descriptions only,
 * so the catalog exceeds B when names/headers alone do. Non-protected
 * descriptions stay or drop to name-only in keep order: decayed usage score,
 * new-skill protection, builtin tier, name. The same input always renders the
 * same bytes regardless of input ordering.
 */
import { createDefaultTokenEstimator, type TokenEstimator } from './token-estimator.js';

export const LOCAL_SKILL_CATALOG_MAX_BUDGET_TOKENS = 5_000;
/**
 * Longest description a non-protected Skill shows, in Unicode code points and
 * estimated BPE tokens (`o200k_base`). Dual bounds keep EN/RU/ZH descriptions
 * concise (protecting against high-token-density CJK paragraphs) while leaving
 * ~95%+ of real trigger clauses intact on complete logical block boundaries.
 */
export const SKILL_DESCRIPTION_MAX_CODE_POINTS = 480;
export const SKILL_DESCRIPTION_MAX_TOKENS = 128;
export const SKILL_TITLE_MAX_CODE_POINTS = 64;
export const PROTECTED_SKILL_NAMES: ReadonlySet<string> = new Set([
  'mcode-tools-master',
  'minimax-code-product',
  'visualize',
]);
/**
 * Official Office plugin Skills replaced the bundled `docx` / `xlsx` / `pdf` /
 * `pptx` Skills. Hosts project plugin Skills as non-builtin, so keep these four
 * runtime names in the builtin tier they had before the move.
 */
const BUILTIN_TIER_PLUGIN_SKILL_NAMES = new Set(['excel:xlsx', 'pdf:pdf', 'ppt:pptx', 'word:docx']);
const DAY_MS = 24 * 60 * 60 * 1_000;
const USAGE_HALF_LIFE_MS = 30 * DAY_MS;
const NEW_SKILL_PROTECTION_MS = 7 * DAY_MS;

const SENTENCE_ABBREVIATIONS = new Set([
  // English
  'e.g.',
  'i.e.',
  'etc.',
  'vs.',
  'mr.',
  'mrs.',
  'ms.',
  'dr.',
  'prof.',
  'sr.',
  'jr.',
  'inc.',
  'ltd.',
  'corp.',
  'co.',
  'fig.',
  'no.',
  'nos.',
  'vol.',
  'approx.',
  'est.',
  'min.',
  'max.',
  'dept.',
  'ref.',
  'ch.',
  'sec.',
  'st.',
  'ave.',
  'blvd.',
  'jan.',
  'feb.',
  'mar.',
  'apr.',
  'jun.',
  'jul.',
  'aug.',
  'sep.',
  'sept.',
  'oct.',
  'nov.',
  'dec.',
  // Russian
  'т.е.',
  'т.д.',
  'т.п.',
  'др.',
  'пр.',
  'см.',
  'напр.',
  'ср.',
  'г.',
  'гг.',
  'в.',
  'вв.',
  'стр.',
  'рис.',
  'табл.',
  'гл.',
  'разд.',
  'п.',
  'пп.',
  'ул.',
  'д.',
]);

/** Most cache-stable groups first so prefix caches stay warm across turns/sessions. */
const SOURCE_GROUP_RANK = {
  builtin: 0,
  user: 1,
  agent: 2,
  project: 3,
  plugin: 4,
} as const;

/** First line inside the block whenever a description was dropped for the budget. */
export const SKILL_NAME_ONLY_NOTICE =
  'Some skills are listed by name only to fit the context budget. If a name may fit the task, load it with the `skill` tool to read its full instructions.';
const DEFAULT_TOKEN_ESTIMATOR = createDefaultTokenEstimator();

export type LocalSkillCatalogTokenEstimator = Pick<TokenEstimator, 'estimateTextTokens'>;
export type LocalSkillCatalogSource = keyof typeof SOURCE_GROUP_RANK;

export interface LocalSkillsCatalogEntry {
  name: string;
  /** Optional human-readable title; rendered only when meaningfully distinct from `name`. */
  title?: string;
  description: string;
  builtin: boolean;
  /** Optional canonical source bucket for grouping (`builtin`, `user`, `agent`, `project`, `plugin`). */
  source?: LocalSkillCatalogSource;
  /** Optional owning plugin name for plugin-contributed skills. */
  pluginName?: string;
}

export interface SkillCatalogGroup {
  readonly source: LocalSkillCatalogSource;
  /** Normalized stable key used for grouping and deterministic sorting. */
  readonly key: string;
  /** Human-readable section heading label (without `## `). */
  readonly label: string;
}

export interface PackSkillCatalogDescriptionOptions {
  readonly maxCodePoints?: number;
  readonly maxTokens?: number;
  readonly tokenEstimator?: LocalSkillCatalogTokenEstimator;
}

export interface PackedSkillCatalogDescription {
  readonly description: string;
  readonly truncated: boolean;
}

/** How often a Skill was loaded; times are Unix ms. */
export interface SkillCatalogUsage {
  readonly useCount: number;
  readonly lastUsedAtMs: number;
  /** When the Skill first appeared in a catalog; only hosts that track it set it. */
  readonly firstSeenAtMs?: number;
}

/** Usage by `normalizeSkillUsageKey(name)`. */
export type SkillCatalogUsageMap = ReadonlyMap<string, SkillCatalogUsage>;

export interface LocalSkillsCatalogRenderOptions {
  contextWindowTokens?: number;
  tokenEstimator?: LocalSkillCatalogTokenEstimator;
  usage?: SkillCatalogUsageMap;
  /**
   * Reference time for usage decay and new-skill protection; callers pass the
   * window start so the catalog stays stable within a window. Absent: no decay
   * and no new-skill protection.
   */
  nowMs?: number;
}

export interface LocalSkillsCatalogRenderResult {
  /** '' when there are no skills. */
  catalog: string;
  /** Non-protected skills with a non-empty description listed name-only for the budget. */
  descriptionsDropped: number;
  /** Raw names of the Skills counted by `descriptionsDropped`. */
  nameOnly: ReadonlySet<string>;
  /** Some description exceeded the per-skill cap and was compacted. */
  descriptionCapTruncated: boolean;
  /** Estimated tokens of `catalog`. */
  catalogTokens: number;
}

interface PreparedSkill {
  readonly name: string;
  readonly renderedName: string;
  /** Normalized distinct title, or undefined when absent or redundant with `name`. */
  readonly title: string | undefined;
  /** Normalized and, unless protected, greedily block-packed within the cap. */
  readonly description: string;
  readonly group: SkillCatalogGroup;
  /** XML-escaped description as rendered inside `<available_skills>`. */
  readonly renderedDescription: string;
  readonly protected: boolean;
  readonly builtinTier: boolean;
}

/** Key of a Skill in usage maps: trimmed, NFKC-normalized, lowercase. */
export function normalizeSkillUsageKey(name: string): string {
  return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

/** Maps a raw registry/plugin `sourceKind` string to a canonical catalog source bucket. */
export function normalizeSkillCatalogSource(
  sourceKind: string | undefined,
): LocalSkillCatalogSource | undefined {
  if (!sourceKind) return undefined;
  const key = normalizeSkillUsageKey(sourceKind);
  if (!key) return undefined;
  if (key === 'builtin' || key === 'built-in' || key.startsWith('builtin-')) return 'builtin';
  if (key === 'project' || key === 'workspace') return 'project';
  if (key === 'agent') return 'agent';
  if (key === 'user' || key === 'global' || key === 'skill-hub-local') return 'user';
  if (key === 'plugin' || key === 'plugins' || key === 'desktop-plugin') return 'plugin';
  return undefined;
}

/** The description budget B: min(2% of the context window, 5,000 tokens). */
export function resolveSkillCatalogBudgetTokens(contextWindowTokens?: number): number {
  if (
    typeof contextWindowTokens !== 'number' ||
    !Number.isFinite(contextWindowTokens) ||
    contextWindowTokens <= 0
  ) {
    return LOCAL_SKILL_CATALOG_MAX_BUDGET_TOKENS;
  }
  return Math.min(Math.floor(contextWindowTokens * 0.02), LOCAL_SKILL_CATALOG_MAX_BUDGET_TOKENS);
}

/** A description as the catalog shows it before any cap: control chars and whitespace collapsed and trimmed. */
export function normalizeSkillCatalogDescription(description: string): string {
  return description.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, ' ').trim();
}

/**
 * Escapes XML delimiter characters and strips line-break / control characters in a
 * Skill name while preserving internal ASCII spaces verbatim so the shown name
 * matches `readSkillByName`.
 */
export function escapeSkillCatalogName(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ')
    .trim()
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;');
}

/** Escapes XML delimiter characters and collapses control/newline characters for single-line catalog descriptions. */
export function escapeSkillCatalogText(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, ' ')
    .trim()
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;');
}

/** Only genuine builtin Skills with a protected name receive uncapped, top-pinned catalog treatment. */
export function isProtectedSkillEntry(
  entry: Pick<LocalSkillsCatalogEntry, 'name'> & { readonly builtin?: boolean },
): boolean {
  return entry.builtin === true && PROTECTED_SKILL_NAMES.has(normalizeSkillUsageKey(entry.name));
}

/**
 * Splits a raw Skill description deterministically into logical blocks:
 * 1. Blank-line paragraphs, lines after sentence/label terminators, bullet/list
 *    lines, and ALL-CAPS section labels (`USE WHEN:`, `SKIP WHEN:`, `TRIGGER:`).
 *    Soft-wrapped prose lines are unwrapped cleanly (`''` between CJK, `' '` otherwise).
 * 2. O(n) delimiter-safe sentence splitting respecting matched inline code spans
 *    (`` `...` ``) and bracketed spans (`(...)`, `（...）`, `[...]`), CJK `。！？`,
 *    ASCII `.!?` (protecting ellipses, URLs, versions, filenames, dotted symbols,
 *    abbreviations, numbered items, initials, and embedded quoted questions followed
 *    by lowercase continuation).
 */
export function splitSkillCatalogDescriptionBlocks(description: string): string[] {
  const normalizedLines = description.replace(/\r\n?/gu, '\n');
  const paragraphs: string[] = [];
  let current = '';

  for (const rawLine of normalizedLines.split('\n')) {
    const line = rawLine.replace(/[ \t]+/gu, ' ').trim();
    if (!line) {
      if (current) {
        paragraphs.push(current);
        current = '';
      }
      continue;
    }
    if (!current) {
      current = line;
      continue;
    }
    if (shouldBreakBetweenLines(current, line)) {
      paragraphs.push(current);
      current = line;
    } else {
      const sep = isCjkJoin(current, line) ? '' : ' ';
      current = `${current}${sep}${line}`;
    }
  }
  if (current) paragraphs.push(current);

  const blocks: string[] = [];
  for (const paragraph of paragraphs) {
    blocks.push(...splitParagraphIntoSentences(paragraph));
  }
  return blocks;
}

/**
 * When whole-block packing stops early and BOTH code-point and token usage remain
 * below this fraction of the ceiling, pack the next oversized block along
 * delimiter-safe clause boundaries (`,`, `;`, `，`, `；`, `、`) instead of
 * discarding it and leaving most of the description budget unused.
 */
const OVERFLOW_CLAUSE_PACK_THRESHOLD = 0.65;
const OVERFLOW_CLAUSE_MIN_EXTENSION_CODE_POINTS = 16;

/**
 * Greedily packs complete logical blocks from `description` within both
 * `maxCodePoints` (default 480) and `maxTokens` (default 128). Stops cleanly on
 * a block boundary without ellipsis once enough of the ceiling is filled. When
 * an oversized next block would otherwise leave most of both budgets empty,
 * extends cleanly along delimiter-safe clause boundaries with `…`. If even
 * block 0 exceeds the ceiling, trims cleanly at a word/clause boundary with `…`.
 */
export function packSkillCatalogDescriptionResult(
  description: string,
  options: PackSkillCatalogDescriptionOptions = {},
): PackedSkillCatalogDescription {
  const maxCodePoints = options.maxCodePoints ?? SKILL_DESCRIPTION_MAX_CODE_POINTS;
  const maxTokens = options.maxTokens ?? SKILL_DESCRIPTION_MAX_TOKENS;
  const estimator = options.tokenEstimator ?? DEFAULT_TOKEN_ESTIMATOR;

  const normalized = normalizeSkillCatalogDescription(description);
  if (!normalized) return { description: '', truncated: false };
  if (maxCodePoints <= 0 || maxTokens <= 0) return { description: '', truncated: true };

  if (
    codePointLength(normalized) <= maxCodePoints &&
    estimator.estimateTextTokens(normalized) <= maxTokens
  ) {
    return { description: normalized, truncated: false };
  }

  const blocks = splitSkillCatalogDescriptionBlocks(description);
  if (blocks.length === 0) {
    return {
      description: trimOversizedBlock(normalized, maxCodePoints, maxTokens, estimator),
      truncated: true,
    };
  }

  let packed = '';
  let packedCodePoints = 0;
  let blocksTaken = 0;
  let overflowBlock: string | undefined;
  for (const block of blocks) {
    const separator = packed.length === 0 ? '' : blockJoinSeparator(packed, block);
    const candidate = packed + separator + block;
    const candidateCodePoints = packedCodePoints + separator.length + codePointLength(block);
    if (
      candidateCodePoints <= maxCodePoints &&
      estimator.estimateTextTokens(candidate) <= maxTokens
    ) {
      packed = candidate;
      packedCodePoints = candidateCodePoints;
      blocksTaken += 1;
    } else {
      overflowBlock = block;
      break;
    }
  }
  if (blocksTaken > 0) {
    if (overflowBlock !== undefined) {
      const packedTokens = estimator.estimateTextTokens(packed);
      if (
        packedCodePoints < maxCodePoints * OVERFLOW_CLAUSE_PACK_THRESHOLD &&
        packedTokens < maxTokens * OVERFLOW_CLAUSE_PACK_THRESHOLD
      ) {
        const extended = appendOverflowBlockClauses(
          packed,
          blockJoinSeparator(packed, overflowBlock),
          overflowBlock,
          maxCodePoints,
          maxTokens,
          estimator,
        );
        if (extended !== undefined) {
          return { description: extended, truncated: true };
        }
      }
    }
    return { description: packed, truncated: blocksTaken < blocks.length };
  }
  return {
    description: trimOversizedBlock(blocks[0]!, maxCodePoints, maxTokens, estimator),
    truncated: true,
  };
}

/** Convenience wrapper returning the greedily packed description string. */
export function packSkillCatalogDescription(
  description: string,
  options?: PackSkillCatalogDescriptionOptions,
): string {
  return packSkillCatalogDescriptionResult(description, options).description;
}

/**
 * The description as catalog lines, signatures and updates show it: normalized,
 * whole for protected builtin Skills, greedily block-packed within 480 code points and
 * 128 tokens for the others.
 */
export function skillCatalogDescription(
  entry: Pick<LocalSkillsCatalogEntry, 'name' | 'description'> & { readonly builtin?: boolean },
): string {
  const normalized = normalizeSkillCatalogDescription(entry.description);
  if (isProtectedSkillEntry(entry)) return normalized;
  return packSkillCatalogDescriptionResult(entry.description).description;
}

/**
 * The title as catalog lines and updates show it: sanitized, stripped of
 * redundant name prefixes/suffixes, and kept only when meaningfully distinct
 * from `entry.name` (and any unqualified `plugin:skill` tail) and <= 64 code
 * points. Rejects `<` / `>` to block XML/tag injection and CLI usage H1s.
 */
export function skillCatalogTitle(
  entry: Pick<LocalSkillsCatalogEntry, 'name' | 'title'>,
): string | undefined {
  const raw = entry.title ? normalizeSkillCatalogDescription(entry.title) : '';
  if (!raw || /[<>]/u.test(raw)) return undefined;

  const colonIndex = entry.name.lastIndexOf(':');
  const localName = colonIndex >= 0 ? entry.name.slice(colonIndex + 1) : entry.name;

  let cleaned = stripRedundantNameAffix(raw, entry.name);
  if (localName !== entry.name) {
    cleaned = stripRedundantNameAffix(cleaned, localName);
  }
  cleaned = normalizeSkillCatalogDescription(cleaned);
  if (!cleaned || codePointLength(cleaned) > SKILL_TITLE_MAX_CODE_POINTS) return undefined;

  const titleTokens = dropTrailingSkillToken(tokenizeIdentity(cleaned));
  if (titleTokens.length === 0) return undefined;

  const fullNameTokens = dropTrailingSkillToken(tokenizeIdentity(entry.name));
  const localNameTokens = dropTrailingSkillToken(tokenizeIdentity(localName));

  if (
    tokensEqual(titleTokens, fullNameTokens) ||
    tokensEqual(titleTokens, localNameTokens) ||
    titleTokens.join('') === fullNameTokens.join('') ||
    titleTokens.join('') === localNameTokens.join('')
  ) {
    return undefined;
  }

  const meaningfulTitleTokens = titleTokens.filter((token) => !/^v\d+(?:\.\d+)*$/u.test(token));
  if (
    meaningfulTitleTokens.length > 0 &&
    meaningfulTitleTokens.every((token) => isTokenCovered(token, fullNameTokens))
  ) {
    return undefined;
  }

  return cleaned;
}

/**
 * Visible catalog signature of a Skill used by `skill-catalog-window` to detect
 * changes the model would actually see. Equals `skillCatalogDescription(entry)`
 * when there is no distinct title; uses `\0` separator when a distinct title is
 * present.
 */
export function skillCatalogSignature(
  entry: Pick<LocalSkillsCatalogEntry, 'name' | 'title' | 'description'>,
): string {
  const title = skillCatalogTitle(entry);
  const description = skillCatalogDescription(entry);
  return title ? `${title}\0${description}` : description;
}

/** Deterministically resolves a Skill's display group from source/plugin metadata. */
export function resolveSkillCatalogGroup(
  entry: Pick<LocalSkillsCatalogEntry, 'name' | 'builtin' | 'source' | 'pluginName'>,
): SkillCatalogGroup {
  const inferredPlugin = extractPluginPrefix(entry.name);
  const explicitPlugin = entry.pluginName?.trim();
  const isPlugin =
    entry.source === 'plugin' ||
    Boolean(explicitPlugin) ||
    (entry.source === undefined && Boolean(inferredPlugin));

  if (isPlugin) {
    const pluginName = explicitPlugin || inferredPlugin;
    return pluginName
      ? {
          source: 'plugin',
          key: `plugin:${normalizeSkillUsageKey(pluginName)}`,
          label: `Plugin: ${pluginName}`,
        }
      : { source: 'plugin', key: 'plugin:', label: 'Plugin' };
  }

  const source: LocalSkillCatalogSource = entry.source ?? (entry.builtin ? 'builtin' : 'user');
  switch (source) {
    case 'builtin':
      return { source: 'builtin', key: 'builtin', label: 'Built-in' };
    case 'user':
      return { source: 'user', key: 'user', label: 'User' };
    case 'agent':
      return { source: 'agent', key: 'agent', label: 'Agent' };
    case 'project':
      return { source: 'project', key: 'project', label: 'Project' };
    case 'plugin':
      return { source: 'plugin', key: 'plugin:', label: 'Plugin' };
  }
}

/** Builtin Skills and the official Office plugin Skills share the builtin keep tier. */
function isBuiltinTierSkill(entry: Pick<LocalSkillsCatalogEntry, 'name' | 'builtin'>): boolean {
  return entry.builtin || BUILTIN_TIER_PLUGIN_SKILL_NAMES.has(entry.name);
}

export function renderLocalSkillsCatalogResult(
  skills: readonly LocalSkillsCatalogEntry[],
  options: LocalSkillsCatalogRenderOptions = {},
): LocalSkillsCatalogRenderResult {
  if (skills.length === 0) {
    return {
      catalog: '',
      descriptionsDropped: 0,
      nameOnly: new Set(),
      descriptionCapTruncated: false,
      catalogTokens: 0,
    };
  }

  const estimator = options.tokenEstimator ?? DEFAULT_TOKEN_ESTIMATOR;
  const budgetTokens = resolveSkillCatalogBudgetTokens(options.contextWindowTokens);
  const { prepared, descriptionCapTruncated } = prepareSkills(skills);
  const result = (catalog: string, nameOnly: ReadonlySet<string>) => ({
    catalog,
    descriptionsDropped: nameOnly.size,
    nameOnly,
    descriptionCapTruncated,
    catalogTokens: estimator.estimateTextTokens(catalog),
  });

  /**
   * B constrains the descriptions only: names, titles, group headers and the
   * notice are not budgeted, so the catalog may exceed B when those alone do.
   */
  const tokensOf = (described: ReadonlySet<number>): number =>
    descriptionTokens(prepared, described, estimator);

  const everyIndex = new Set(prepared.keys());
  const droppable = prepared.flatMap((skill, index) =>
    !skill.protected && skill.renderedDescription ? [index] : [],
  );
  if (tokensOf(everyIndex) <= budgetTokens || droppable.length === 0) {
    return result(renderCatalog(prepared, everyIndex), new Set());
  }

  // Protected descriptions are always placed; the notice comes with any drop.
  const described = new Set(prepared.flatMap((skill, index) => (skill.protected ? [index] : [])));
  let remaining = budgetTokens - tokensOf(described);
  const added: number[] = [];
  for (const index of keepOrder(prepared, droppable, options)) {
    const cost = estimator.estimateTextTokens(`: ${prepared[index]!.renderedDescription}`);
    if (cost > remaining) continue;
    remaining -= cost;
    described.add(index);
    added.push(index);
  }
  // Per-line estimates can undercount the whole (BPE is not additive): drop the
  // last-added descriptions until the descriptions fit again.
  while (tokensOf(described) > budgetTokens && added.length > 0) {
    described.delete(added.pop()!);
  }
  const nameOnly = new Set(
    droppable.flatMap((index) => (described.has(index) ? [] : [prepared[index]!.name])),
  );
  return result(renderCatalog(prepared, described, SKILL_NAME_ONLY_NOTICE), nameOnly);
}

/** No description placed: every Skill is listed by name. */
const NO_DESCRIPTIONS: ReadonlySet<number> = new Set<number>();

/**
 * Estimated tokens the placed descriptions add to a catalog: the difference
 * against the same catalog with every Skill name-only, which cancels the name
 * lines, titles, group headers, notice and block overhead. This is the number B
 * constrains.
 */
function descriptionTokens(
  prepared: readonly PreparedSkill[],
  described: ReadonlySet<number>,
  estimator: LocalSkillCatalogTokenEstimator,
): number {
  return (
    estimator.estimateTextTokens(renderCatalog(prepared, described, SKILL_NAME_ONLY_NOTICE)) -
    estimator.estimateTextTokens(renderCatalog(prepared, NO_DESCRIPTIONS, SKILL_NAME_ONLY_NOTICE))
  );
}

/** `descriptionTokens` of a catalog rendered by this renderer with `described` placed. */
export function measureSkillCatalogDescriptionTokens(
  skills: readonly LocalSkillsCatalogEntry[],
  described: readonly string[],
  options: Pick<LocalSkillsCatalogRenderOptions, 'tokenEstimator'> = {},
): number {
  const { prepared } = prepareSkills(skills);
  const wanted = new Set(described);
  const indexes = new Set(
    prepared.flatMap((skill, index) => (wanted.has(skill.name) ? [index] : [])),
  );
  return descriptionTokens(prepared, indexes, options.tokenEstimator ?? DEFAULT_TOKEN_ESTIMATOR);
}

/** Listing order: cache-stable group order, then protected builtin Skills first, then by name. */
function prepareSkills(skills: readonly LocalSkillsCatalogEntry[]): {
  prepared: PreparedSkill[];
  descriptionCapTruncated: boolean;
} {
  let descriptionCapTruncated = false;
  const prepared = skills
    .map((skill): PreparedSkill => {
      const protectedSkill = isProtectedSkillEntry(skill);
      const packed = protectedSkill
        ? { description: normalizeSkillCatalogDescription(skill.description), truncated: false }
        : packSkillCatalogDescriptionResult(skill.description);
      if (packed.truncated) descriptionCapTruncated = true;
      return {
        name: skill.name,
        renderedName: escapeSkillCatalogName(skill.name),
        title: skillCatalogTitle(skill),
        description: packed.description,
        renderedDescription: packed.description ? escapeSkillCatalogText(packed.description) : '',
        group: resolveSkillCatalogGroup(skill),
        protected: protectedSkill,
        builtinTier: isBuiltinTierSkill(skill),
      };
    })
    .sort(
      (left, right) =>
        SOURCE_GROUP_RANK[left.group.source] - SOURCE_GROUP_RANK[right.group.source] ||
        compareDeterministic(left.group.key, right.group.key) ||
        Number(right.protected) - Number(left.protected) ||
        compareDeterministic(left.name, right.name) ||
        compareDeterministic(left.group.label, right.group.label),
    );
  return { prepared, descriptionCapTruncated };
}

/**
 * Which descriptions stay first: higher decayed usage score, then never-used
 * Skills first seen within 7 days, then the builtin tier, then name.
 */
function keepOrder(
  skills: readonly PreparedSkill[],
  indexes: readonly number[],
  options: Pick<LocalSkillsCatalogRenderOptions, 'usage' | 'nowMs'>,
): number[] {
  const ranked = indexes.map((index) => {
    const skill = skills[index]!;
    const usage = options.usage?.get(normalizeSkillUsageKey(skill.name));
    const useCount = usage && Number.isFinite(usage.useCount) ? Math.max(0, usage.useCount) : 0;
    return {
      index,
      skill,
      score: usageScore(useCount, usage?.lastUsedAtMs, options.nowMs),
      fresh: useCount === 0 && isNewSkill(usage?.firstSeenAtMs, options.nowMs),
    };
  });
  return ranked
    .sort(
      (left, right) =>
        right.score - left.score ||
        Number(right.fresh) - Number(left.fresh) ||
        Number(right.skill.builtinTier) - Number(left.skill.builtinTier) ||
        compareDeterministic(left.skill.name, right.skill.name),
    )
    .map(({ index }) => index);
}

/** useCount × 0.5^(days since last use / 30). */
function usageScore(useCount: number, lastUsedAtMs: number | undefined, nowMs: number | undefined) {
  if (useCount === 0) return 0;
  if (nowMs === undefined || lastUsedAtMs === undefined || !Number.isFinite(lastUsedAtMs)) {
    return useCount;
  }
  return useCount * 0.5 ** (Math.max(0, nowMs - lastUsedAtMs) / USAGE_HALF_LIFE_MS);
}

function isNewSkill(firstSeenAtMs: number | undefined, nowMs: number | undefined): boolean {
  return (
    nowMs !== undefined &&
    firstSeenAtMs !== undefined &&
    Number.isFinite(firstSeenAtMs) &&
    nowMs - firstSeenAtMs <= NEW_SKILL_PROTECTION_MS
  );
}

function renderCatalog(
  skills: readonly PreparedSkill[],
  described: ReadonlySet<number>,
  notice?: string,
): string {
  const sections: string[] = [];
  if (notice) sections.push(notice);

  let currentGroupKey: string | undefined;
  let currentLines: string[] = [];
  const flushGroup = () => {
    if (currentLines.length > 0) {
      sections.push(currentLines.join('\n'));
      currentLines = [];
    }
  };

  for (let index = 0; index < skills.length; index += 1) {
    const skill = skills[index]!;
    if (skill.group.key !== currentGroupKey) {
      flushGroup();
      currentGroupKey = skill.group.key;
      currentLines.push(`## ${skill.group.label}`);
    }
    const label = skill.title
      ? `${skill.renderedName} (${escapeSkillCatalogText(skill.title)})`
      : skill.renderedName;
    currentLines.push(
      described.has(index) && skill.renderedDescription
        ? `- ${label}: ${skill.renderedDescription}`
        : `- ${label}`,
    );
  }
  flushGroup();

  return `<available_skills>\n${sections.join('\n\n')}\n</available_skills>`;
}

function shouldBreakBetweenLines(previous: string, next: string): boolean {
  if (/^(?:[-*•▪▸]|\d+[.)])\s+/u.test(next)) return true;
  if (/^[A-Z][A-Z0-9 /-]{1,24}(?:\s*[:：]|\s+[—–-]\s+)/u.test(next)) return true;
  if (/[!?。！？:：]["')\]»”’」』）】》`]*$/u.test(previous)) return true;
  const dotEnd = /\.["')\]»”’`]*$/u.exec(previous);
  if (dotEnd) {
    const dotIndex = dotEnd.index;
    const isEllipsis = dotIndex > 0 && previous[dotIndex - 1] === '.';
    if (!isEllipsis && !isNonTerminatingPeriod(previous, dotIndex, true)) return true;
  }
  return false;
}

function isCjkJoin(previous: string, next: string): boolean {
  return (
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}。！？，、；：」』”’）】》]$/u.test(
      previous,
    ) && /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}「『“‘（【《]/u.test(next)
  );
}

/**
 * O(n) pre-pass marking indices inside matched inline code spans (`` `...` ``)
 * and matched bracket spans (`(...)`, `（...）`, `[...]`). Unmatched stray
 * delimiters are ignored so they can never suppress sentence boundaries.
 */
function buildProtectedSpanMask(text: string): Uint8Array {
  const length = text.length;
  const diff = new Int32Array(length + 1);

  // Pass 1: matched backtick runs (same run length pairs left-to-right).
  const codeRanges: Array<readonly [number, number]> = [];
  const openBacktickByLen = new Map<number, number>();
  let idx = 0;
  while (idx < length) {
    if (text[idx] === '`') {
      const start = idx;
      while (idx < length && text[idx] === '`') idx += 1;
      const runLen = idx - start;
      const openPos = openBacktickByLen.get(runLen);
      if (openPos !== undefined) {
        diff[openPos] += 1;
        diff[idx] -= 1;
        codeRanges.push([openPos, idx]);
        openBacktickByLen.clear();
      } else {
        openBacktickByLen.set(runLen, start);
      }
    } else {
      idx += 1;
    }
  }

  // Pass 2: matched parentheses / CJK parentheses / square brackets outside code spans.
  const codeMask = new Uint8Array(length);
  for (const [start, end] of codeRanges) {
    codeMask.fill(1, start, end);
  }
  const stack: Array<{ readonly close: string; readonly pos: number }> = [];
  for (let i = 0; i < length; i += 1) {
    if (codeMask[i]) continue;
    const ch = text[i]!;
    if (ch === '(') {
      stack.push({ close: ')', pos: i });
    } else if (ch === '（') {
      stack.push({ close: '）', pos: i });
    } else if (ch === '[') {
      stack.push({ close: ']', pos: i });
    } else if (ch === ')' || ch === '）' || ch === ']') {
      for (let top = stack.length - 1; top >= 0; top -= 1) {
        if (stack[top]!.close === ch) {
          const openPos = stack[top]!.pos;
          diff[openPos] += 1;
          diff[i + 1] -= 1;
          stack.length = top;
          break;
        }
      }
    }
  }

  const mask = new Uint8Array(length);
  let depth = 0;
  for (let i = 0; i < length; i += 1) {
    depth += diff[i]!;
    mask[i] = depth > 0 ? 1 : 0;
  }
  return mask;
}

function splitParagraphIntoSentences(text: string): string[] {
  const sentences: string[] = [];
  const length = text.length;
  const insideSpan = buildProtectedSpanMask(text);
  let start = 0;
  let index = 0;

  while (index < length) {
    if (insideSpan[index]) {
      index += 1;
      continue;
    }
    const ch = text[index]!;
    let endPos = -1;

    if (ch === '。' || ch === '！' || ch === '？') {
      let next = index + 1;
      while (next < length && /[。！？!?]/u.test(text[next]!)) {
        next += 1;
      }
      while (next < length && /[」』”’）】》"')\]»]/u.test(text[next]!)) {
        next += 1;
      }
      endPos = next;
    } else if (ch === '.' || ch === '!' || ch === '?') {
      const isEllipsis =
        ch === '.' &&
        ((index > 0 && text[index - 1] === '.') || (index + 1 < length && text[index + 1] === '.'));
      if (!isEllipsis) {
        let next = index + 1;
        if (ch !== '.') {
          while (next < length && (text[next] === '!' || text[next] === '?')) {
            next += 1;
          }
        }
        let consumedQuote = false;
        while (next < length && /["')\]»”’`]/u.test(text[next]!)) {
          if (/["'»”’]/u.test(text[next]!)) consumedQuote = true;
          next += 1;
        }
        const atBoundary = next === length || /\s/u.test(text[next]!);
        if (atBoundary) {
          let nextWordStart = next;
          while (nextWordStart < length && /\s/u.test(text[nextWordStart]!)) {
            nextWordStart += 1;
          }
          const embeddedQuotedContinuation =
            consumedQuote && nextWordStart < length && /^\p{Ll}/u.test(text[nextWordStart]!);
          if (
            !embeddedQuotedContinuation &&
            (ch !== '.' || !isNonTerminatingPeriod(text, index, nextWordStart < length))
          ) {
            endPos = next;
          }
        }
      }
    }

    if (endPos !== -1) {
      const segment = text.slice(start, endPos).trim();
      if (segment) sentences.push(segment);
      while (endPos < length && /\s/u.test(text[endPos]!)) endPos += 1;
      start = endPos;
      index = endPos;
    } else {
      index += 1;
    }
  }

  const tail = text.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

function isNonTerminatingPeriod(text: string, dotIndex: number, hasMoreText: boolean): boolean {
  let tokenStart = dotIndex - 1;
  while (tokenStart >= 0 && !/[\s([{"'`«„“‘]/u.test(text[tokenStart]!)) {
    tokenStart -= 1;
  }
  const token = text
    .slice(tokenStart + 1, dotIndex + 1)
    .normalize('NFKC')
    .toLocaleLowerCase('en-US');
  if (!token) return false;
  if (SENTENCE_ABBREVIATIONS.has(token)) return true;
  if (/^(?:[\p{L}]\.){2,}$/u.test(token)) return true;
  if (hasMoreText && /^[\p{L}]\.$/u.test(token)) return true;
  if (/^\d+\.$/u.test(token)) return true;
  if (/^v\d+\.$/iu.test(token)) return true;
  return false;
}

function blockJoinSeparator(previous: string, next: string): string {
  const prevEndsCjkPunct = /[。！？][」』”’）】》]*$/u.test(previous);
  const nextStartsCjk = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}「『“‘（【《]/u.test(
    next,
  );
  return prevEndsCjkPunct && nextStartsCjk ? '' : ' ';
}

function appendOverflowBlockClauses(
  packed: string,
  separator: string,
  overflowBlock: string,
  maxCodePoints: number,
  maxTokens: number,
  estimator: LocalSkillCatalogTokenEstimator,
): string | undefined {
  const base = packed + separator;
  const baseCp = codePointLength(base);
  const remainingCp = maxCodePoints - baseCp;
  if (remainingCp <= OVERFLOW_CLAUSE_MIN_EXTENSION_CODE_POINTS + 1) return undefined;

  const clauseEnds = collectClauseBoundaries(overflowBlock);
  let bestCandidate: string | undefined;
  let bestPrefixCp = 0;

  for (const endIdx of clauseEnds) {
    const rawPrefix = overflowBlock.slice(0, endIdx).replace(/[\s,;；、，:\-—–(/]+$/u, '');
    if (!rawPrefix) continue;
    const prefixCp = codePointLength(rawPrefix);
    if (baseCp + prefixCp + 1 > maxCodePoints) break;
    const candidate = `${base}${rawPrefix}…`;
    if (estimator.estimateTextTokens(candidate) <= maxTokens) {
      bestCandidate = candidate;
      bestPrefixCp = prefixCp;
    } else {
      break;
    }
  }

  if (bestCandidate && bestPrefixCp >= OVERFLOW_CLAUSE_MIN_EXTENSION_CODE_POINTS) {
    return bestCandidate;
  }
  return undefined;
}

/**
 * Returns end indices right before delimiter-safe clause separators (`,`, `;`,
 * `，`, `；`, `、`, `—`, `–`) outside inline code spans, brackets, and matched
 * quotes. Ignores digit-grouping commas like `1,000`.
 */
function collectClauseBoundaries(text: string): number[] {
  const baseMask = buildProtectedSpanMask(text);
  const length = text.length;
  const quoteMask = new Uint8Array(length);

  // Protect matched double/CJK quotes outside code/bracket spans so clause cuts never strand a quote.
  const quotePairs: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ['「', '」'],
    ['『', '』'],
    ['“', '”'],
  ];
  for (const [open, close] of quotePairs) {
    if (open === close) {
      let openPos = -1;
      for (let i = 0; i < length; i += 1) {
        if (baseMask[i] || text[i] !== open) continue;
        if (openPos === -1) {
          openPos = i;
        } else {
          quoteMask.fill(1, openPos, i + 1);
          openPos = -1;
        }
      }
    } else {
      const stack: number[] = [];
      for (let i = 0; i < length; i += 1) {
        if (baseMask[i]) continue;
        if (text[i] === open) {
          stack.push(i);
        } else if (text[i] === close && stack.length > 0) {
          const start = stack.pop()!;
          quoteMask.fill(1, start, i + 1);
        }
      }
    }
  }

  const ends: number[] = [];
  for (let i = 0; i < length; i += 1) {
    if (baseMask[i] || quoteMask[i]) continue;
    const ch = text[i]!;
    if (
      ch === ',' &&
      i > 0 &&
      i + 1 < length &&
      /\d/u.test(text[i - 1]!) &&
      /\d/u.test(text[i + 1]!)
    ) {
      continue;
    }
    if (
      ch === ';' ||
      ch === '；' ||
      ch === ',' ||
      ch === '，' ||
      ch === '、' ||
      ch === '—' ||
      ch === '–'
    ) {
      ends.push(i);
    }
  }
  return ends;
}

function trimOversizedBlock(
  block: string,
  maxCodePoints: number,
  maxTokens: number,
  estimator: LocalSkillCatalogTokenEstimator,
): string {
  const ellipsis = '…';
  const codePoints = Array.from(block);
  if (codePoints.length <= maxCodePoints && estimator.estimateTextTokens(block) <= maxTokens) {
    return block;
  }
  const upper = Math.min(codePoints.length - 1, maxCodePoints - 1);
  if (upper <= 0) {
    return maxCodePoints >= 1 && estimator.estimateTextTokens(ellipsis) <= maxTokens
      ? ellipsis
      : '';
  }

  let lo = 0;
  let hi = upper;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = codePoints.slice(0, mid).join('') + ellipsis;
    if (estimator.estimateTextTokens(candidate) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo === 0) {
    return estimator.estimateTextTokens(ellipsis) <= maxTokens ? ellipsis : '';
  }

  let cutLen = lo;
  const nextChar = codePoints[lo];
  if (nextChar !== undefined && !/[\s,;；、，]/u.test(nextChar)) {
    const minSnap = Math.floor(lo * 0.6);
    for (let i = lo - 1; i >= minSnap; i -= 1) {
      if (/[\s,;；、，—–]/u.test(codePoints[i]!)) {
        cutLen = i;
        break;
      }
    }
  }

  const formatPrefix = (len: number) => {
    const rawPrefix = codePoints.slice(0, len).join('');
    const trimmed = rawPrefix.replace(/[\s,;；、，:\-—–(/]+$/u, '');
    return `${trimmed || rawPrefix.trimEnd()}${ellipsis}`;
  };

  let result = formatPrefix(cutLen);
  while (cutLen > 1 && estimator.estimateTextTokens(result) > maxTokens) {
    cutLen -= 1;
    result = formatPrefix(cutLen);
  }
  return result;
}

function codePointLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function stripRedundantNameAffix(title: string, name: string): string {
  const escaped = escapeRegExp(name);
  const leading = new RegExp(`^\\/?${escaped}\\s*(?:—|–|-|:|：)\\s*`, 'iu');
  const trailing = new RegExp(`\\s*\\(\\s*\\/?${escaped}\\s*\\)$`, 'iu');
  const withoutLeading = title.replace(leading, '').trim();
  const base = withoutLeading || title;
  const withoutTrailing = base.replace(trailing, '').trim();
  return withoutTrailing || base;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function tokenizeIdentity(value: string): string[] {
  return (
    value
      .normalize('NFKC')
      .toLocaleLowerCase('en-US')
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function dropTrailingSkillToken(tokens: readonly string[]): string[] {
  return tokens.length > 1 && tokens[tokens.length - 1] === 'skill'
    ? tokens.slice(0, -1)
    : [...tokens];
}

function tokensEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((token, index) => token === right[index]);
}

function isTokenCovered(token: string, nameTokens: readonly string[]): boolean {
  return nameTokens.some(
    (nameToken) =>
      token === nameToken ||
      (token.length > 2 && token === `${nameToken}s`) ||
      (nameToken.length > 2 && nameToken === `${token}s`),
  );
}

function extractPluginPrefix(name: string): string | undefined {
  const colonIndex = name.indexOf(':');
  if (colonIndex <= 0 || colonIndex >= name.length - 1) return undefined;
  const prefix = name.slice(0, colonIndex).trim();
  return prefix && !/\s/u.test(prefix) ? prefix : undefined;
}

function compareDeterministic(left: string, right: string): number {
  return left.localeCompare(right, 'en-US') || (left < right ? -1 : left > right ? 1 : 0);
}
