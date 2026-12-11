import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import {
  COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS,
  renderCompactionSummaryText,
} from '@mavis/context-compaction';
import { describe, expect, it } from 'vitest';

import { projectAgentMessagesForModel } from '../../../src/pi-turn-runner/outbound-message-normalizer.js';

const MODEL: Model<Api> = {
  id: 'claude-sonnet-4-5',
  name: 'Claude Sonnet 4.5',
  api: 'anthropic-messages',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
};

describe('outbound-message-normalizer compactionSummary retainedUserMessages projection', () => {
  it('non-mutatingly renders E_single_before with <verbatim-user-messages> strictly before a single <summary> block', () => {
    const retainedUserMessages = {
      head: ['Initial rule: zero magic heuristics'],
      tail: ['Latest requirement: preserve byte-for-byte'],
      omittedCount: 3,
      omittedTokens: 2400,
    };
    const summaryMessage = {
      role: 'compactionSummary',
      summary: '## Goal\nShip deterministic retention.',
      tokensBefore: 120_000,
      timestamp: 100,
      retainedUserMessages,
    } as unknown as AgentMessage;

    const result = projectAgentMessagesForModel([summaryMessage], MODEL);
    expect(result.messages).toHaveLength(1);
    const out = result.messages[0]!;
    expect(out.role).toBe('user');
    const text =
      typeof out.content === 'string'
        ? out.content
        : out.content
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('');

    expect(text).toBe(
      renderCompactionSummaryText({
        summary: '## Goal\nShip deterministic retention.',
        retainedUserMessages,
      }),
    );
    expect(text.startsWith('<verbatim-user-messages>\n')).toBe(true);
    expect(text.endsWith('\n</summary>')).toBe(true);
    expect(text.indexOf('</verbatim-user-messages>')).toBeLessThan(text.indexOf('\n<summary>\n'));
    expect(text.indexOf('\n<summary>\n')).toBeLessThan(text.indexOf('\n</summary>'));
    // Zero Pi double-wrapping: exactly ONE <summary> and ONE </summary> tag.
    expect(text.match(/^<summary>$/gmu)).toHaveLength(1);
    expect(text.match(/^<\/summary>$/gmu)).toHaveLength(1);
    expect(text).toContain(COMPACTION_SUMMARY_PREAMBLE_WITH_RETAINED_USERS);
    expect(text).toContain('## Goal\nShip deterministic retention.');
    expect(text).toContain('[User 1]:\nInitial rule: zero magic heuristics');
    expect(text).toContain(
      '3 user messages (~2400 tokens) omitted between initial and recent prompts; covered by the summary below',
    );
    expect(text).toContain('[User 5]:\nLatest requirement: preserve byte-for-byte');

    // Original canonical AgentMessage must never be mutated.
    expect((summaryMessage as { summary: string }).summary).toBe(
      '## Goal\nShip deterministic retention.',
    );
  });

  it('leaves compactionSummary without retainedUserMessages unchanged with exact Pi framing', () => {
    const plainSummary = {
      role: 'compactionSummary',
      summary: 'Plain summary text',
      tokensBefore: 50_000,
      timestamp: 200,
    } as unknown as AgentMessage;

    const result = projectAgentMessagesForModel([plainSummary], MODEL);
    expect(result.messages).toHaveLength(1);
    const text =
      typeof result.messages[0]!.content === 'string'
        ? result.messages[0]!.content
        : result.messages[0]!.content
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('');
    expect(text).toBe(
      'The conversation history before this point was compacted into the following summary:\n\n<summary>\nPlain summary text\n</summary>',
    );
    expect(text).not.toContain('<verbatim-user-messages>');
  });
});
