/**
 * Deterministic verbatim user-message retention (head + tail) unit tests:
 * budget scaling, strict provenance & wrapper filtering, O(n) anchored tag
 * stripping, head+tail selection, middle elision, UTF-16 surrogate-safe
 * single-message truncation, kept-tail dedup, iterative carryover across
 * repeated compactions, deterministic fallback, split turns, and exact token
 * accounting parity across `compact`, `projectContext`, `WindowUsageTracker`,
 * and `estimateProjectedContextTokens`.
 */

import { describe, expect, it } from 'vitest';

import {
  COMPACTION_ENTRY_KIND,
  COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS,
  DEFAULT_RETAINED_USER_MESSAGE_HEAD_TOKENS,
  DEFAULT_RETAINED_USER_MESSAGE_TOKENS,
  MAX_RETAINED_HEAD_MESSAGES,
  MAX_RETAINED_USER_MESSAGES,
  MAX_RETAINED_USER_MESSAGE_TOKENS,
  MIN_TRUNCATED_USER_MESSAGE_TOKENS,
  RETAINED_USER_TRUNCATION_MARKER,
  WindowUsageTracker,
  buildSummaryPrompt,
  buildTurnPrefixPrompt,
  collectRetainedUserMessages,
  compact,
  createBackgroundCompactionScheduler,
  createDeterministicSummaryProducer,
  dedupeRetainedUserMessagesAgainstKept,
  estimateMessageTokens,
  estimateProjectedContextTokens,
  estimateRetainedTextTokens,
  extractGenuineUserText,
  formatHostPreservedNote,
  formatRetainedUserMessages,
  projectContext,
  readSavedRetainedUserMessages,
  renderCompactionSummaryText,
  resolveKeepRecentTokens,
  resolveRetainedUserMessageBudget,
  stripAnchoredHostWrappers,
  truncateUserMessageToTokenBudget,
} from '../../src/index.js';
import type {
  CompactionEntryPayload,
  CompactionMessage,
  LogEntry,
  RetainedUserMessages,
  SummaryForkTask,
} from '../../src/index.js';
import {
  MemoryLog,
  RecordingSummarizer,
  assistantMessage,
  filler,
  messageEntry,
  stamp,
  toolResultMessage,
  userMessage,
} from './helpers.js';

function userWithProps(
  content: CompactionMessage['role'] extends never ? never : string | readonly { readonly type: 'text'; readonly text: string }[],
  extra: Record<string, unknown>,
): CompactionMessage {
  return { role: 'user', content, ...extra } as CompactionMessage;
}

describe('resolveRetainedUserMessageBudget and resolveKeepRecentTokens', () => {
  it('scales at 8% of contextWindow capped at 20_000, with 12_000 fallback and explicit overrides', () => {
    expect(resolveRetainedUserMessageBudget(100_000)).toBe(8_000);
    expect(resolveRetainedUserMessageBudget(200_000)).toBe(16_000);
    expect(resolveRetainedUserMessageBudget(512_000)).toBe(MAX_RETAINED_USER_MESSAGE_TOKENS);
    expect(resolveRetainedUserMessageBudget(16_000)).toBe(1_280);
    expect(resolveRetainedUserMessageBudget(undefined)).toBe(DEFAULT_RETAINED_USER_MESSAGE_TOKENS);
    expect(resolveRetainedUserMessageBudget(0)).toBe(DEFAULT_RETAINED_USER_MESSAGE_TOKENS);
    expect(resolveRetainedUserMessageBudget(-100)).toBe(DEFAULT_RETAINED_USER_MESSAGE_TOKENS);
    expect(resolveRetainedUserMessageBudget(Number.NaN)).toBe(DEFAULT_RETAINED_USER_MESSAGE_TOKENS);
    expect(resolveRetainedUserMessageBudget(200_000, 5_000)).toBe(5_000);
    expect(resolveRetainedUserMessageBudget(200_000, 0)).toBe(0);
    expect(resolveRetainedUserMessageBudget(200_000, -50)).toBe(0);
  });

  it('resolveKeepRecentTokens keeps 4-arg parity and subtracts optional 5th param retainedUserTokens', () => {
    expect(resolveKeepRecentTokens(20_000, 5_000)).toBe(2_452);
    expect(resolveKeepRecentTokens(20_000, 5_000, 2_048, 0.9, 400)).toBe(2_052);
    expect(resolveKeepRecentTokens(20_000, 200_000, 2_048, 0.9, 16_000)).toBe(20_000);
    expect(resolveKeepRecentTokens(20_000, 2_000, 2_048, 0.9, 500)).toBe(0);
  });
});

describe('strict deterministic filtering and O(n) anchored wrapper stripping', () => {
  it('excludes non-user roles, legacy compaction boundaries, background-task notices, and host-omitted messages', () => {
    expect(extractGenuineUserText(assistantMessage('hi'))).toBeUndefined();
    expect(extractGenuineUserText(toolResultMessage('ok'))).toBeUndefined();
    expect(extractGenuineUserText({ role: 'custom', customType: 'note', text: 'x' })).toBeUndefined();
    expect(extractGenuineUserText(userWithProps('compacted', { archonCompaction: { version: 2 } }))).toBeUndefined();
    expect(
      extractGenuineUserText(
        userWithProps('bg done', { hostMetadata: { backgroundTaskOrigin: { taskId: 't1' } } }),
      ),
    ).toBeUndefined();
    expect(
      extractGenuineUserText(
        userWithProps('internal', { hostMetadata: { providerVisibility: 'omit' } }),
      ),
    ).toBeUndefined();
    // Immediate-send batch linkage is genuine user input and must be kept.
    expect(
      extractGenuineUserText(
        userWithProps('keep batched user text', { hostMetadata: { immediateSendBatchId: 'b-1' } }),
      ),
    ).toBe('keep batched user text');
  });

  it('honors exact host provenance (genuineUserQueryText and canonicalTextRange) first without stripping tags', () => {
    // Empty provenance deterministically excludes cron/goal/session_send/questionnaire turns.
    expect(
      extractGenuineUserText(
        userWithProps('<system-reminder>goal continuation</system-reminder>\nContinue now.', {
          genuineUserQueryText: '',
        }),
      ),
    ).toBeUndefined();
    expect(
      extractGenuineUserText(
        userWithProps('whitespace only', { genuineUserQueryText: '   \n\t  ' }),
      ),
    ).toBeUndefined();

    // Non-empty provenance is kept verbatim without stripping tags the user intentionally typed.
    const literalTagPrompt = '<system-reminder>fix escaping of this tag</system-reminder>';
    expect(
      extractGenuineUserText(
        userWithProps(`<system-reminder>host wrapper</system-reminder>\n\n${literalTagPrompt}`, {
          genuineUserQueryText: literalTagPrompt,
        }),
      ),
    ).toBe(literalTagPrompt);

    // `/compact` command is still excluded even when carried via provenance.
    expect(
      extractGenuineUserText(userWithProps('/compact focus on tests', { genuineUserQueryText: '/compact focus on tests' })),
    ).toBeUndefined();

    // `canonicalTextRange` slices exact substring verbatim.
    const wrapped = '<system-reminder>meta</system-reminder>\n\nPreserve   exact\n  spacing!';
    const startOffset = wrapped.indexOf('Preserve');
    const endOffset = wrapped.length;
    expect(
      extractGenuineUserText(
        userWithProps(wrapped, { canonicalTextRange: { startOffset, endOffset } }),
      ),
    ).toBe('Preserve   exact\n  spacing!');

    // Empty canonicalTextRange excludes host-submitted input.
    expect(
      extractGenuineUserText(
        userWithProps(wrapped, { canonicalTextRange: { startOffset: 0, endOffset: 0 } }),
      ),
    ).toBeUndefined();
  });

  it('excludes /compact commands, Pi compaction/branch summaries, synthetic tool prefixes, and wrapper-only messages', () => {
    expect(extractGenuineUserText(userMessage('/compact'))).toBeUndefined();
    expect(extractGenuineUserText(userMessage('  /COMPACT focus on db migration  '))).toBeUndefined();
    expect(
      extractGenuineUserText(
        userMessage('The conversation history before this point was compacted into the following summary:\n\n<summary>\nfoo\n</summary>'),
      ),
    ).toBeUndefined();
    expect(
      extractGenuineUserText(
        userMessage('The conversation history before this point was compacted into the following summary.\n\n<summary>\nfoo\n</summary>'),
      ),
    ).toBeUndefined();
    const projectedBefore = renderCompactionSummaryText({
      summary: '## Goal\nDone.',
      retainedUserMessages: {
        head: [],
        tail: ['Earlier requirement'],
        omittedCount: 0,
        omittedTokens: 0,
      },
    });
    // Re-ingesting a rendered E_single_before compaction message must NEVER treat it as a genuine user message.
    expect(extractGenuineUserText(userMessage(projectedBefore))).toBeUndefined();
    expect(
      extractGenuineUserText(
        userMessage(`<system-reminder>meta</system-reminder>\n\n${projectedBefore}`),
      ),
    ).toBeUndefined();
    expect(
      extractGenuineUserText(
        userMessage(
          formatRetainedUserMessages({
            head: [],
            tail: ['Earlier requirement'],
            omittedCount: 0,
            omittedTokens: 0,
          }),
        ),
      ),
    ).toBeUndefined();
    // Legitimate user prose merely mentioning the tag is NOT skipped.
    const proseWithTag = '<verbatim-user-messages>example snippet</verbatim-user-messages>';
    expect(extractGenuineUserText(userMessage(proseWithTag))).toBe(proseWithTag);
    expect(
      extractGenuineUserText(
        userMessage('The following is a summary of a branch that this conversation came back from:\n\n<summary>\nfoo</summary>'),
      ),
    ).toBeUndefined();
    expect(
      extractGenuineUserText(
        userMessage('[Historical tool result, not a new user instruction: output]'),
      ),
    ).toBeUndefined();
    expect(extractGenuineUserText(userMessage('<system-reminder>todo cadence</system-reminder>'))).toBeUndefined();
    expect(extractGenuineUserText(userMessage('<wake reasons="user" />'))).toBeUndefined();
    expect(
      extractGenuineUserText(
        userMessage('<preloaded-skill name="foo">instructions</preloaded-skill>'),
      ),
    ).toBeUndefined();
  });

  it('strips ONLY anchored leading/trailing host wrapper tags while preserving user text byte-for-byte', () => {
    const body = 'Line 1: keep exact\n  indented line 2\n\n```ts\nconst x = 1;\n```';
    const wrapped = [
      '<wake reasons="user" />',
      '<system-reminder>\nhost preface\n</system-reminder>',
      '<skill name="demo" location="/skills/demo/SKILL.md">\nskill body\n</skill>',
      '<preloaded-skill name="extra">\npreloaded body\n</preloaded-skill>',
      body,
      '<system-reminder>trailing reminder</system-reminder>',
      '<background-task-finished id="bg1" />',
    ].join('\n\n');
    expect(stripAnchoredHostWrappers(wrapped)).toBe(body);

    // Mid-prose mentions of tags are NEVER stripped.
    const midProse = 'Please check how <system-reminder>foo</system-reminder> and <skill>bar</skill> parse.';
    expect(stripAnchoredHostWrappers(midProse)).toBe(midProse);

    // Unclosed tags are NEVER stripped.
    const unclosed = '<system-reminder>unclosed host text\nReal question here';
    expect(stripAnchoredHostWrappers(unclosed)).toBe(unclosed);

    // Adversarial linear-time check: 50k unclosed tags complete quickly with no ReDoS.
    const adversarial = '<system-reminder '.repeat(10_000) + 'payload</system-reminder>';
    const started = performance.now();
    const cleaned = stripAnchoredHostWrappers(adversarial);
    expect(performance.now() - started).toBeLessThan(200);
    expect(cleaned).toBe(adversarial);
  });
});

describe('Head + Tail selection, elision, truncation, and dedup', () => {
  it('normalizes un-elided form to head=[], tail=[...all], omittedCount=0, omittedTokens=0', () => {
    const retained = collectRetainedUserMessages({
      summarizedMessages: [
        userMessage('Initial requirements'),
        assistantMessage('Ack'),
        userMessage('Second instruction'),
        assistantMessage('Done'),
      ],
      contextWindow: 200_000,
    });
    expect(retained).toEqual({
      head: [],
      tail: ['Initial requirements', 'Second instruction'],
      omittedCount: 0,
      omittedTokens: 0,
    });
    const rendered = formatRetainedUserMessages(retained);
    expect(rendered.startsWith('<verbatim-user-messages>\n')).toBe(true);
    expect(rendered).toContain('see the summary immediately below');
    expect(rendered).toContain('[User 1]:\nInitial requirements');
    expect(rendered).toContain('[User 2]:\nSecond instruction');
    expect(rendered).not.toContain('omitted');
  });

  it('renders E_single_before with <verbatim-user-messages> strictly before preamble and <summary>, and returns raw summary when empty', () => {
    expect(renderCompactionSummaryText({ summary: 'PLAIN' })).toBe('PLAIN');
    expect(
      renderCompactionSummaryText({
        summary: 'PLAIN',
        retainedUserMessages: { head: [], tail: [], omittedCount: 0, omittedTokens: 0 },
      }),
    ).toBe('PLAIN');

    const rendered = renderCompactionSummaryText({
      summary: '## Goal\nBuild widget.',
      retainedUserMessages: {
        head: ['Initial rule'],
        tail: ['Final rule'],
        omittedCount: 2,
        omittedTokens: 600,
      },
    });
    expect(rendered.startsWith('<verbatim-user-messages>\n')).toBe(true);
    expect(rendered.endsWith('\n</summary>')).toBe(true);
    const closeVerbatim = rendered.indexOf('</verbatim-user-messages>');
    const preambleIdx = rendered.indexOf(COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS);
    const openSummary = rendered.indexOf('\n<summary>\n');
    const closeSummary = rendered.indexOf('\n</summary>');
    expect(closeVerbatim).toBeGreaterThan(0);
    expect(preambleIdx).toBeGreaterThan(closeVerbatim);
    expect(openSummary).toBeGreaterThan(preambleIdx);
    expect(closeSummary).toBeGreaterThan(openSummary);
    expect(rendered.match(/^<summary>$/gmu)).toHaveLength(1);
    expect(rendered.match(/^<\/summary>$/gmu)).toHaveLength(1);
    expect(rendered).toContain(
      'Messages appearing after </summary> occurred after this summary was prepared and take precedence over both the verbatim history and the summary.',
    );
    expect(rendered).toContain('covered by the summary below');
    expect(rendered).not.toContain('covered by the summary above');

    // Also verify before / after elision markers reference the summary below.
    expect(
      formatRetainedUserMessages({ head: [], tail: ['recent'], omittedCount: 1, omittedTokens: 50 }),
    ).toContain('1 earlier user message (~50 tokens) omitted; covered by the summary below');
    expect(
      formatRetainedUserMessages({ head: ['first'], tail: [], omittedCount: 2, omittedTokens: 120 }),
    ).toContain('2 later user messages (~120 tokens) omitted; covered by the summary below');
  });

  it('selects head + tail with middle elision marker when token budget overflows', () => {
    const budget = 2_000;
    const headTokens = 400; // 1600 chars
    const u1 = `HEAD-1 ${'a'.repeat(1_000)}`; // ~252 tokens (fits in head)
    const u2 = `MID-2 ${'b'.repeat(2_000)}`; // ~502 tokens (omitted)
    const u3 = `MID-3 ${'c'.repeat(2_000)}`; // ~502 tokens (omitted)
    const u4 = `TAIL-4 ${'d'.repeat(2_000)}`; // ~502 tokens (fits in tail)
    const u5 = `TAIL-5 ${'e'.repeat(2_000)}`; // ~502 tokens (fits in tail)
    const u6 = `TAIL-6 ${'f'.repeat(2_000)}`; // ~502 tokens (fits in tail)

    const retained = collectRetainedUserMessages({
      summarizedMessages: [u1, u2, u3, u4, u5, u6].map(userMessage),
      options: { maxTokens: budget, headTokens },
    });

    expect(retained).toBeDefined();
    expect(retained!.head).toEqual([u1]);
    // Tail budget = 2000 - 252 = 1748 -> u6 (502) + u5 (502) + u4 (502) = 1506,
    // remaining = 242 >= 128 -> u3 gets cleanly truncated into tail! u2 is omitted.
    expect(retained!.tail.at(-1)).toBe(u6);
    expect(retained!.tail.at(-2)).toBe(u5);
    expect(retained!.tail.at(-3)).toBe(u4);
    expect(retained!.omittedCount).toBe(1);
    expect(retained!.omittedTokens).toBe(estimateRetainedTextTokens(u2));

    const totalRetainedTokens = [...retained!.head, ...retained!.tail].reduce(
      (sum, text) => sum + estimateRetainedTextTokens(text),
      0,
    );
    expect(totalRetainedTokens).toBeLessThanOrEqual(budget);

    const rendered = formatRetainedUserMessages(retained);
    expect(rendered).toContain('[User 1]:\nHEAD-1');
    expect(rendered).toContain(
      '1 user message (~502 tokens) omitted between initial and recent prompts; covered by the summary below',
    );
    expect(rendered).toContain('[User 6]:\nTAIL-6');
  });

  it('does not truncate a tail predecessor when remaining budget < MIN_TRUNCATED_USER_MESSAGE_TOKENS (128)', () => {
    const u1 = 'h'.repeat(400); // 100 tokens (head)
    const u2 = 'm'.repeat(2_000); // 500 tokens (omitted because remaining 50 < 128)
    const u3 = 't'.repeat(2_000); // 500 tokens (kept in tail)
    const u4 = 'z'.repeat(2_000); // 500 tokens (kept in tail)
    const retained = collectRetainedUserMessages({
      summarizedMessages: [u1, u2, u3, u4].map(userMessage),
      options: { maxTokens: 1_150, headTokens: 200 },
    });
    expect(MIN_TRUNCATED_USER_MESSAGE_TOKENS).toBe(128);
    expect(retained).toEqual({
      head: [u1],
      tail: [u3, u4],
      omittedCount: 1,
      omittedTokens: 500,
    });
  });

  it('enforces MAX_RETAINED_USER_MESSAGES=20 and MAX_RETAINED_HEAD_MESSAGES=4 when >20 tiny messages exist', () => {
    const messages = Array.from({ length: 30 }, (_, i) => userMessage(`msg-${i + 1}`));
    const retained = collectRetainedUserMessages({
      summarizedMessages: messages,
      contextWindow: 200_000,
    });
    expect(retained).toBeDefined();
    expect(retained!.head).toHaveLength(MAX_RETAINED_HEAD_MESSAGES);
    expect(retained!.head).toEqual(['msg-1', 'msg-2', 'msg-3', 'msg-4']);
    expect(retained!.tail).toHaveLength(MAX_RETAINED_USER_MESSAGES - MAX_RETAINED_HEAD_MESSAGES);
    expect(retained!.tail[0]).toBe('msg-15');
    expect(retained!.tail.at(-1)).toBe('msg-30');
    expect(retained!.omittedCount).toBe(10);
    expect(retained!.omittedTokens).toBeGreaterThan(0);

    const rendered = formatRetainedUserMessages(retained);
    expect(rendered).toContain('[User 4]:\nmsg-4');
    expect(rendered).toContain('10 user messages');
    expect(rendered).toContain('[User 15]:\nmsg-15');
    expect(rendered).toContain('[User 30]:\nmsg-30');
  });

  it('truncates a single huge message safely without splitting UTF-16 surrogate pairs', () => {
    // Emoji `🚀` is a UTF-16 surrogate pair (length 2).
    const emojiPrompt = `START-${'🚀'.repeat(4_000)}-END`;
    const truncated = truncateUserMessageToTokenBudget(emojiPrompt, 200);
    expect(estimateRetainedTextTokens(truncated)).toBeLessThanOrEqual(200);
    expect(truncated).toContain(RETAINED_USER_TRUNCATION_MARKER);
    expect(truncated.startsWith('START-')).toBe(true);
    expect(truncated.endsWith('-END')).toBe(true);
    // Verify no lone UTF-16 surrogates remain.
    for (let i = 0; i < truncated.length; i += 1) {
      const code = truncated.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = truncated.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i += 1;
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
      }
    }

    // Single summarized message exceeding totalBudget uses full totalBudget (not headBudget).
    const single = collectRetainedUserMessages({
      summarizedMessages: [userMessage(`HEAD-${'x'.repeat(40_000)}-TAIL`)],
      options: { maxTokens: 1_000, headTokens: 200 },
    });
    expect(single).toBeDefined();
    expect(single!.head).toEqual([]);
    expect(single!.tail).toHaveLength(1);
    expect(single!.omittedCount).toBe(0);
    expect(estimateRetainedTextTokens(single!.tail[0]!)).toBeLessThanOrEqual(1_000);
    expect(estimateRetainedTextTokens(single!.tail[0]!)).toBeGreaterThan(500);
  });

  it('truncates both an oversized initial head prompt and an oversized newest tail prompt when both exceed slices', () => {
    const hugeFirst = `FIRST-${'a'.repeat(20_000)}-FIRST_END`;
    const middle = 'middle prompt';
    const hugeLast = `LAST-${'z'.repeat(40_000)}-LAST_END`;

    const retained = collectRetainedUserMessages({
      summarizedMessages: [userMessage(hugeFirst), userMessage(middle), userMessage(hugeLast)],
      options: { maxTokens: 1_000, headTokens: 300 },
    });

    expect(retained).toBeDefined();
    expect(retained!.head).toHaveLength(1);
    expect(retained!.head[0]).toContain('FIRST-');
    expect(retained!.head[0]).toContain(RETAINED_USER_TRUNCATION_MARKER);
    expect(estimateRetainedTextTokens(retained!.head[0]!)).toBeLessThanOrEqual(300);
    expect(retained!.tail).toHaveLength(1);
    expect(retained!.tail[0]).toContain('LAST-');
    expect(retained!.tail[0]).toContain(RETAINED_USER_TRUNCATION_MARKER);
    expect(estimateRetainedTextTokens(retained!.tail[0]!)).toBeLessThanOrEqual(700);
    expect(retained!.omittedCount).toBe(1);
    expect(retained!.omittedTokens).toBe(estimateRetainedTextTokens(middle));
  });

  it('deduplicates newest-wins and excludes messages already verbatim in the kept tail', () => {
    const retained = collectRetainedUserMessages({
      summarizedMessages: [
        userMessage('Initial architecture constraint'),
        userMessage('continue'),
        userMessage('Keep strict types'),
        userMessage('continue'),
        userMessage('Already in kept tail'),
      ],
      keptMessages: [userMessage('Already in kept tail'), assistantMessage('working')],
      contextWindow: 200_000,
    });
    expect(retained).toEqual({
      head: [],
      tail: ['Initial architecture constraint', 'Keep strict types', 'continue'],
      omittedCount: 0,
      omittedTokens: 0,
    });

    // Re-dedup helper removes newly steered identical message from kept tail.
    const rededuped = dedupeRetainedUserMessagesAgainstKept(retained, [
      userMessage('continue'),
    ]);
    expect(rededuped).toEqual({
      head: [],
      tail: ['Initial architecture constraint', 'Keep strict types'],
      omittedCount: 0,
      omittedTokens: 0,
    });
  });

  it('readSavedRetainedUserMessages tolerates malformed values and legacy string[] arrays', () => {
    expect(readSavedRetainedUserMessages(undefined)).toBeUndefined();
    expect(readSavedRetainedUserMessages({})).toBeUndefined();
    expect(readSavedRetainedUserMessages({ retainedUserMessages: 'bad' })).toBeUndefined();
    expect(
      readSavedRetainedUserMessages({ retainedUserMessages: ['legacy 1', 'legacy 2'] }),
    ).toEqual({
      head: [],
      tail: ['legacy 1', 'legacy 2'],
      omittedCount: 0,
      omittedTokens: 0,
    });
  });
});

describe('compact() integration: purity, iterative carryover, fallback, split-turn, and token parity', () => {
  it('defaults retainUserMessages to false in standalone compact(), and keeps summary & details pure when enabled', async () => {
    const entries: LogEntry[] = [
      messageEntry(userMessage('Initial constraint: never break API compatibility')),
      messageEntry({
        role: 'assistant',
        content: [{ type: 'toolCall', name: 'read', arguments: { path: '/src/api.ts' } }],
      }),
      messageEntry(toolResultMessage(filler(16_000))),
      messageEntry(userMessage('Latest kept prompt')),
      messageEntry(assistantMessage('Working on latest')),
    ];

    // Default standalone compact(): no retainedUserMessages.
    const defaultOutcome = await compact({
      entries,
      summarizer: new RecordingSummarizer('SUMMARY').call,
      keepRecentTokens: 100,
    });
    expect(defaultOutcome).not.toBeNull();
    expect(defaultOutcome!.retainedUserMessages).toBeUndefined();
    expect((defaultOutcome!.draft.payload as CompactionEntryPayload).retainedUserMessages).toBeUndefined();

    // Enabled: top-level retainedUserMessages persisted, summary & details remain pure.
    const enabled = await compact({
      entries,
      summarizer: new RecordingSummarizer('SUMMARY').call,
      keepRecentTokens: 100,
      tokenBudget: 100_000,
      retainUserMessages: true,
    });
    expect(enabled).not.toBeNull();
    expect(enabled!.summary).toBe('SUMMARY\n\n<read-files>\n/src/api.ts\n</read-files>');
    expect(enabled!.summary).not.toContain('<verbatim-user-messages>');
    expect(enabled!.details).toEqual({ readFiles: ['/src/api.ts'], modifiedFiles: [] });
    expect(enabled!.retainedUserMessages).toEqual({
      head: [],
      tail: ['Initial constraint: never break API compatibility'],
      omittedCount: 0,
      omittedTokens: 0,
    });

    // Projection, estimateProjectedContextTokens, WindowUsageTracker (incremental & resync),
    // and compact().estimatedTokensAfter all agree to the exact token.
    const fullLog = [...entries, stamp(enabled!.draft, 6, 0)];
    const projected = projectContext(fullLog);
    // 1 checkpoint entry = 1 projected user message.
    expect(projected.messages).toHaveLength(3);
    expect(projected.messages[0]).toEqual({
      role: 'user',
      content: renderCompactionSummaryText({
        summary: enabled!.summary,
        retainedUserMessages: enabled!.retainedUserMessages,
      }),
    });

    const oracle = estimateProjectedContextTokens(fullLog);
    expect(enabled!.estimatedTokensAfter).toBe(oracle.tokens);

    const incrementalTracker = new WindowUsageTracker();
    incrementalTracker.ingest(entries);
    incrementalTracker.ingest(fullLog);
    expect(incrementalTracker.usage().tokens).toBe(oracle.tokens);

    const resyncTracker = new WindowUsageTracker();
    resyncTracker.ingest(fullLog);
    expect(resyncTracker.usage().tokens).toBe(oracle.tokens);
  });

  it('carries head + accumulated omittedCount/omittedTokens across 1st, 2nd, and 3rd compactions without nesting', async () => {
    const log = new MemoryLog();
    // Round 1: 6 messages that overflow a 1_200-token budget (headBudget = 400).
    const u1 = `TURN-1-CONSTRAINT: ${'a'.repeat(800)}`; // ~205 tokens
    const u2 = `TURN-2-MID: ${'b'.repeat(2_000)}`; // ~503 tokens
    const u3 = `TURN-3-MID: ${'c'.repeat(2_000)}`; // ~503 tokens
    const u4 = `TURN-4-TAIL: ${'d'.repeat(1_600)}`; // ~403 tokens
    const u5 = `TURN-5-KEPT: ${'e'.repeat(1_600)}`; // ~403 tokens
    await log.append([
      messageEntry(userMessage(u1)),
      messageEntry(assistantMessage('a1')),
      messageEntry(userMessage(u2)),
      messageEntry(assistantMessage('a2')),
      messageEntry(userMessage(u3)),
      messageEntry(assistantMessage('a3')),
      messageEntry(userMessage(u4)),
      messageEntry(assistantMessage('a4')),
      messageEntry(userMessage(u5)),
      messageEntry(assistantMessage('a5')),
    ]);

    const first = await compact({
      entries: log.entries,
      summarizer: new RecordingSummarizer('SUMMARY-1').call,
      keepRecentTokens: 400,
      retainUserMessages: { maxTokens: 700, headTokens: 300 },
    });
    expect(first).not.toBeNull();
    expect(first!.retainedUserMessages).toBeDefined();
    expect(first!.retainedUserMessages!.head).toEqual([u1]);
    expect(first!.retainedUserMessages!.tail).toEqual([u4]);
    expect(first!.retainedUserMessages!.omittedCount).toBe(2);
    const omittedAfterFirst = first!.retainedUserMessages!.omittedTokens;
    expect(omittedAfterFirst).toBe(estimateRetainedTextTokens(u2) + estimateRetainedTextTokens(u3));
    await log.append([first!.draft]);

    // Round 2: append more turns; Turn 5 gets summarized, Turn 6 is kept.
    const u6 = `TURN-6-NEW: ${'f'.repeat(1_600)}`;
    await log.append([
      messageEntry(userMessage(u6)),
      messageEntry(assistantMessage('a6')),
    ]);
    const summarizer2 = new RecordingSummarizer('SUMMARY-2');
    const second = await compact({
      entries: log.entries,
      summarizer: summarizer2.call,
      keepRecentTokens: 400,
      retainUserMessages: { maxTokens: 700, headTokens: 300 },
    });
    expect(second).not.toBeNull();
    // previousSummary and <conversation> stay pure — never nest <verbatim-user-messages>.
    expect(summarizer2.prompts[0]).toContain('<previous-summary>\nSUMMARY-1\n</previous-summary>');
    const previousSummarySection = summarizer2.prompts[0]!
      .split('<previous-summary>')[1]!
      .split('</previous-summary>')[0]!;
    const conversationSection = summarizer2.prompts[0]!.split('</conversation>')[0]!;
    expect(previousSummarySection).not.toContain('<verbatim-user-messages>');
    expect(conversationSection).not.toContain('<verbatim-user-messages>');
    // The instruction section explicitly tells the summarizer exact head/tail/omitted counts.
    expect(summarizer2.prompts[0]).toContain('Host-preserved context (do NOT duplicate):');
    expect(summarizer2.prompts[0]).toContain(
      'initial 1 and most recent 1 genuine user message(s) verbatim in <verbatim-user-messages> immediately above your summary, while 3 middle user message(s) are omitted',
    );
    // Turn 1 head stays pinned; u4 rolled into omitted; u5 is new tail; historical gap preserved.
    expect(second!.retainedUserMessages).toBeDefined();
    expect(second!.retainedUserMessages!.head).toEqual([u1]);
    expect(second!.retainedUserMessages!.tail).toEqual([u5]);
    expect(second!.retainedUserMessages!.omittedCount).toBe(3);
    expect(second!.retainedUserMessages!.omittedTokens).toBe(
      omittedAfterFirst + estimateRetainedTextTokens(u4),
    );
    await log.append([second!.draft]);

    // Round 3: even if budget expands so remaining messages would all fit,
    // the historical elision gap (omittedCount >= 3) is NEVER erased!
    const u7 = 'TURN-7-KEPT';
    await log.append([
      messageEntry(userMessage(u7)),
      messageEntry(assistantMessage('a7')),
    ]);
    const third = await compact({
      entries: log.entries,
      summarizer: new RecordingSummarizer('SUMMARY-3').call,
      keepRecentTokens: 20,
      retainUserMessages: { maxTokens: 10_000, headTokens: 2_000 },
    });
    expect(third).not.toBeNull();
    expect(third!.retainedUserMessages).toBeDefined();
    expect(third!.retainedUserMessages!.head).toEqual([u1]);
    expect(third!.retainedUserMessages!.tail).toEqual([u5, u6]);
    expect(third!.retainedUserMessages!.omittedCount).toBe(3);
    expect(third!.retainedUserMessages!.omittedTokens).toBe(
      omittedAfterFirst + estimateRetainedTextTokens(u4),
    );
  });

  it('works identically on deterministic fallback and split-turn compactions', async () => {
    const entries: LogEntry[] = [
      messageEntry(userMessage('Original task constraint')),
      messageEntry(assistantMessage('started')),
      messageEntry(toolResultMessage(filler(24_000), 'c1')),
      messageEntry(userMessage('Split turn request')),
      messageEntry(assistantMessage('step 1')),
      messageEntry(toolResultMessage(filler(60_000), 'c2')),
      messageEntry(assistantMessage('step 2')),
    ];

    const outcome = await compact({
      entries,
      summarizer: async () => {
        throw new Error('must not be called');
      },
      deterministicSummary: createDeterministicSummaryProducer(),
      keepRecentTokens: 4_000,
      tokenBudget: 100_000,
      retainUserMessages: true,
    });

    expect(outcome).not.toBeNull();
    expect(outcome!.deterministic).toBe(true);
    expect(outcome!.isSplitTurn).toBe(true);
    expect(outcome!.summary).toContain('## Tool Activity');
    expect(outcome!.summary).not.toContain('<verbatim-user-messages>');
    expect(outcome!.retainedUserMessages).toEqual({
      head: [],
      tail: ['Original task constraint', 'Split turn request'],
      omittedCount: 0,
      omittedTokens: 0,
    });
    const rendered = renderCompactionSummaryText({
      summary: outcome!.summary,
      retainedUserMessages: outcome!.retainedUserMessages,
    });
    expect(rendered).toContain('<verbatim-user-messages>');
    expect(rendered).toContain('Original task constraint');
    expect(rendered).toContain('Split turn request');
    expect(outcome!.estimatedTokensAfter).toBe(
      estimateMessageTokens({ role: 'user', content: rendered }) +
        estimateMessageTokens(assistantMessage('step 2')),
    );
  });

  it('scheduler enables retainUserMessages by default and supports opting out with false', async () => {
    const makeWindow = (): LogEntry[] => [
      messageEntry(userMessage('Preserve this exact scheduler prompt')),
      messageEntry(assistantMessage('step 1', { totalTokens: 92_000 })),
      messageEntry(toolResultMessage(filler(16_000), 'c1')),
      messageEntry(userMessage('kept tail prompt')),
      messageEntry(assistantMessage('kept answer', { totalTokens: 95_000 })),
    ];

    const logDefault = new MemoryLog();
    logDefault.entries.push(...makeWindow());
    const defaultScheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: logDefault.entries, append: (drafts) => logDefault.append(drafts) },
      summarizer: new RecordingSummarizer('SUM').call,
      keepRecentTokens: 100,
    });
    const defaultOutcome = await defaultScheduler.runBlocking({ force: true });
    expect(defaultOutcome).not.toBeNull();
    expect(defaultOutcome!.retainedUserMessages).toEqual({
      head: [],
      tail: ['Preserve this exact scheduler prompt'],
      omittedCount: 0,
      omittedTokens: 0,
    });
    expect(logDefault.entries.at(-1)!.kind).toBe(COMPACTION_ENTRY_KIND);
    expect((logDefault.entries.at(-1)!.payload as CompactionEntryPayload).retainedUserMessages).toEqual(
      defaultOutcome!.retainedUserMessages,
    );

    const logDisabled = new MemoryLog();
    logDisabled.entries.push(...makeWindow());
    const disabledScheduler = createBackgroundCompactionScheduler({
      budgets: { tokenBudget: 100_000 },
      session: { entries: logDisabled.entries, append: (drafts) => logDisabled.append(drafts) },
      summarizer: new RecordingSummarizer('SUM').call,
      keepRecentTokens: 100,
      retainUserMessages: false,
    });
    const disabledOutcome = await disabledScheduler.runBlocking({ force: true });
    expect(disabledOutcome).not.toBeNull();
    expect(disabledOutcome!.retainedUserMessages).toBeUndefined();
  });

  it('DEFAULT_RETAINED_USER_MESSAGE_HEAD_TOKENS is 2_000', () => {
    expect(DEFAULT_RETAINED_USER_MESSAGE_HEAD_TOKENS).toBe(2_000);
  });
});

describe('Host-preserved context notice for compaction summarizer prompts', () => {
  it('formats explicit non-duplication instructions only for active host-preserved artifacts', () => {
    expect(formatHostPreservedNote(undefined)).toBe('');
    expect(formatHostPreservedNote({})).toBe('');
    expect(
      formatHostPreservedNote({
        retainedUserMessages: { headCount: 0, tailCount: 0, omittedCount: 0 },
      }),
    ).toBe('');

    const unElided = formatHostPreservedNote({
      retainedUserMessages: { headCount: 0, tailCount: 3, omittedCount: 0 },
      hasFileOperations: true,
      hasKeptTail: true,
    });
    expect(unElided).toContain('Host-preserved context (do NOT duplicate):');
    expect(unElided).toContain(
      'The host preserves all 3 genuine user message(s) from the compacted history verbatim in <verbatim-user-messages> immediately above your summary.',
    );
    expect(unElided).toContain('exact <read-files> and <modified-files> path lists below your summary');
    expect(unElided).toContain(
      'including any turns that happen while this summary is prepared in the background',
    );
    expect(unElided).toContain('completed vs remaining work');

    const elided = formatHostPreservedNote({
      retainedUserMessages: { headCount: 2, tailCount: 4, omittedCount: 5 },
    });
    expect(elided).toContain(
      'The host preserves the initial 2 and most recent 4 genuine user message(s) verbatim in <verbatim-user-messages> immediately above your summary, while 5 middle user message(s) are omitted.',
    );
    expect(elided).toContain('DO capture any still-active constraints, requirements, or decisions from the 5 omitted middle message(s).');
    expect(elided).not.toContain('<read-files>');
    expect(elided).not.toContain('after the compaction cut');

    // Placement inside buildSummaryPrompt / buildTurnPrefixPrompt: after base, before Additional focus.
    const summaryPrompt = buildSummaryPrompt('[User]: hi', undefined, 'prioritize tests', {
      retainedUserMessages: { headCount: 0, tailCount: 1, omittedCount: 0 },
    });
    expect(summaryPrompt.indexOf('Host-preserved context (do NOT duplicate):')).toBeLessThan(
      summaryPrompt.indexOf('Additional focus: prioritize tests'),
    );
    expect(summaryPrompt.endsWith('Additional focus: prioritize tests')).toBe(true);

    const turnPrefixPrompt = buildTurnPrefixPrompt('[User]: hi', 'focus on errors', {
      hasKeptTail: true,
    });
    expect(turnPrefixPrompt.indexOf('Host-preserved context (do NOT duplicate):')).toBeLessThan(
      turnPrefixPrompt.indexOf('Additional focus: focus on errors'),
    );
  });

  it('passes un-elided retained count and file-ops notice to BOTH cold prompt and fork.instruction in compact()', async () => {
    const entries: LogEntry[] = [
      messageEntry(userMessage('First requirement')),
      messageEntry({
        role: 'assistant',
        content: [{ type: 'toolCall', name: 'edit', arguments: { path: '/src/module.ts' } }],
      }),
      messageEntry(toolResultMessage(filler(8_000), 'c1')),
      messageEntry(userMessage('Second requirement')),
      messageEntry(assistantMessage(`Ack 2 ${filler(8_000)}`)),
      messageEntry(userMessage(`Kept tail prompt ${filler(800)}`)),
      messageEntry(assistantMessage('Working on tail')),
    ];

    const calls: { prompt: string; fork?: SummaryForkTask }[] = [];
    const outcome = await compact({
      entries,
      summarizer: async (prompt, fork) => {
        calls.push({ prompt, fork });
        return 'SUMMARY';
      },
      keepRecentTokens: 100,
      tokenBudget: 100_000,
      retainUserMessages: true,
    });
    expect(outcome).not.toBeNull();
    expect(calls).toHaveLength(1);
    for (const text of [calls[0]!.prompt, calls[0]!.fork!.instruction]) {
      expect(text).toContain('Host-preserved context (do NOT duplicate):');
      expect(text).toContain(
        'The host preserves all 2 genuine user message(s) from the compacted history verbatim in <verbatim-user-messages> immediately above your summary.',
      );
      expect(text).toContain('exact <read-files> and <modified-files> path lists below your summary');
      expect(text).toContain(
        'including any turns that happen while this summary is prepared in the background',
      );
    }
  });

  it('passes exact headCount, tailCount, and omittedCount to BOTH cold prompt and fork.instruction when elided', async () => {
    const entries: LogEntry[] = [
      messageEntry(userMessage(`HEAD-1 ${'a'.repeat(800)}`)),
      messageEntry(assistantMessage('a1')),
      messageEntry(userMessage(`MID-2 ${'b'.repeat(2_000)}`)),
      messageEntry(assistantMessage('a2')),
      messageEntry(userMessage(`MID-3 ${'c'.repeat(2_000)}`)),
      messageEntry(assistantMessage('a3')),
      messageEntry(userMessage(`TAIL-4 ${'d'.repeat(1_600)}`)),
      messageEntry(assistantMessage('a4')),
      messageEntry(userMessage(`KEPT-5 ${'e'.repeat(1_600)}`)),
      messageEntry(assistantMessage('a5')),
    ];

    const calls: { prompt: string; fork?: SummaryForkTask }[] = [];
    const outcome = await compact({
      entries,
      summarizer: async (prompt, fork) => {
        calls.push({ prompt, fork });
        return 'SUMMARY';
      },
      keepRecentTokens: 400,
      retainUserMessages: { maxTokens: 700, headTokens: 300 },
    });
    expect(outcome).not.toBeNull();
    expect(outcome!.retainedUserMessages!.head).toHaveLength(1);
    expect(outcome!.retainedUserMessages!.tail).toHaveLength(1);
    expect(outcome!.retainedUserMessages!.omittedCount).toBe(2);
    expect(calls).toHaveLength(1);
    for (const text of [calls[0]!.prompt, calls[0]!.fork!.instruction]) {
      expect(text).toContain(
        'The host preserves the initial 1 and most recent 1 genuine user message(s) verbatim in <verbatim-user-messages> immediately above your summary, while 2 middle user message(s) are omitted.',
      );
      expect(text).toContain(
        'DO capture any still-active constraints, requirements, or decisions from the 2 omitted middle message(s).',
      );
    }
  });

  it('does NOT claim user messages are preserved verbatim when retainUserMessages is false', async () => {
    const entries: LogEntry[] = [
      messageEntry(userMessage(`First ${filler(16_000)}`)),
      messageEntry(assistantMessage('Done 1')),
      messageEntry(userMessage(`Kept tail ${filler(800)}`)),
      messageEntry(assistantMessage('Done 2')),
    ];

    const calls: { prompt: string; fork?: SummaryForkTask }[] = [];
    const outcome = await compact({
      entries,
      summarizer: async (prompt, fork) => {
        calls.push({ prompt, fork });
        return 'SUMMARY';
      },
      keepRecentTokens: 100,
      retainUserMessages: false,
    });
    expect(outcome).not.toBeNull();
    expect(calls).toHaveLength(1);
    for (const text of [calls[0]!.prompt, calls[0]!.fork!.instruction]) {
      expect(text).not.toContain('<verbatim-user-messages>');
      expect(text).not.toContain('genuine user message(s)');
    }
  });
});
