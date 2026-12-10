import { homedir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { TuiPendingPermission } from '../../src/runtime/port.js';
import {
  TuiPermissionPicker,
  alwaysRuleNeedsReview,
} from '../../src/tui/features/interaction/permission-picker.js';
import { TuiInteractionFlow } from '../../src/tui/controller/interaction/interaction-flow.js';
import { createTuiState } from '../../src/tui/state/model.js';
import { TuiStateStore } from '../../src/tui/state/store.js';
import { TranscriptStore } from '../../src/tui/transcript/store.js';
import { stripAnsi } from '../../src/tui/rendering/text.js';

function makeRequest(overrides: Partial<TuiPendingPermission> = {}): TuiPendingPermission {
  return {
    requestId: 'perm-1',
    sessionId: 'session-1',
    agentName: 'mavis',
    toolName: 'bash',
    toolInput: 'git status',
    reason: 'Check working tree',
    allowAlwaysSupported: true,
    ruleContents: ['git status'],
    ...overrides,
  };
}

describe('TuiPermissionPicker one-line options and one-step Always', () => {
  it('keeps a constant 1-line-per-option height as selection changes and shows inline details on wide widths', () => {
    const picker = new TuiPermissionPicker(makeRequest(), vi.fn(), vi.fn());
    const initial = picker.render(100).map(stripAnsi);
    const initialJoined = initial.join('\n');

    expect(initialJoined).toContain('1 Allow once');
    expect(initialJoined).toContain('NCode asks again next time');
    expect(initialJoined).not.toContain('Allow for this conversation');
    expect(initialJoined).not.toContain('new conversation');
    expect(initialJoined).toContain('2 Always allow matching actions');
    expect(initialJoined).toContain('Stop asking for the scope below');
    expect(initialJoined).toContain('3 Deny and guide NCode');
    expect(initialJoined).toContain('Add guidance for NCode');
    expect(initialJoined).toContain('Always');
    expect(initialJoined).toContain('git status');

    // Moving selection down should not change rendered line count
    picker.handleInput('\x1b[B');
    const second = picker.render(100).map(stripAnsi);
    expect(second.length).toBe(initial.length);

    picker.handleInput('\x1b[B');
    const third = picker.render(100).map(stripAnsi);
    expect(third.length).toBe(initial.length);

    // Narrow width omits right-hand detail column while keeping 1 line per option
    const narrow = picker.render(42).map(stripAnsi).join('\n');
    expect(narrow).toContain('1 Allow once');
    expect(narrow).not.toContain('Stop asking for the scope below');

    // Pending submission copy matches one-time approval semantics
    picker.beginSubmitting('allowOnce');
    const pending = picker.render(100).map(stripAnsi).join('\n');
    expect(pending).toContain('Allowing this action once…');
    expect(pending).not.toContain('conversation');
  });

  it('uses honest Allow once guidance when /always is rejected for non-rememberable actions', async () => {
    const appended: Array<{ content: string; kind?: string }> = [];
    const stateStore = new TuiStateStore(createTuiState());
    stateStore.dispatch({
      type: 'session/activate',
      sessionId: 'session-1',
    });
    const flow = new TuiInteractionFlow({
      runtime: {
        getPendingQuestionnaire: vi.fn(async () => undefined),
        listPendingPermissions: vi.fn(async () => []),
        replyPermission: vi.fn(async () => true),
        replyQuestionnaire: vi.fn(async () => true),
        dismissQuestionnaire: vi.fn(async () => true),
        getLatestPlanReview: vi.fn(async () => undefined),
      } as never,
      controller: {
        snapshot: () => ({ session: { sessionId: 'session-1', agentName: 'mavis' }, sessions: [] }),
      } as never,
      stateStore,
      transcript: new TranscriptStore(),
      surface: { show: vi.fn(), close: vi.fn() } as never,
      append: (content, kind) => {
        appended.push({ content, kind });
      },
      onChanged: vi.fn(),
      stopTurn: vi.fn(),
    });
    flow.setPermission(makeRequest({ allowAlwaysSupported: false }), 'session-1');

    await flow.handleCommand('/always');

    expect(appended).toContainEqual({
      content: 'This action cannot be remembered; choose Allow once or Deny.',
      kind: 'warning',
    });
  });

  it('commits allowAlways in one step when a narrow inline scope is visible', () => {
    const onSelect = vi.fn();
    const picker = new TuiPermissionPicker(
      makeRequest({ ruleContents: ['git status'] }),
      onSelect,
      vi.fn(),
    );

    const rendered = picker.render(100).map(stripAnsi).join('\n');
    expect(rendered).toContain('Always');
    expect(rendered).toContain('git status');

    picker.handleInput('2');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('allowAlways');
  });

  it('falls back to two-step confirmation if the inline scope was clipped out of the viewport', () => {
    const onSelect = vi.fn();
    const picker = new TuiPermissionPicker(
      makeRequest({ ruleContents: ['git status'] }),
      onSelect,
      vi.fn(),
    );

    // Render into a tiny viewport height so the inline Always scope is clipped off
    const clipped = picker.renderViewport(100, 4).map(stripAnsi).join('\n');
    expect(clipped).not.toContain('git status');

    picker.handleInput('2');
    expect(onSelect).not.toHaveBeenCalled();
    expect(picker.render(100).map(stripAnsi).join('\n')).toContain('Save permission rule');

    // Esc returns to options; Enter confirms
    picker.handleInput('\x1b');
    expect(picker.render(100).map(stripAnsi).join('\n')).toContain('Approval required');
    // Now full render showed inline scope, so '2' confirms immediately
    picker.handleInput('2');
    expect(onSelect).toHaveBeenCalledWith('allowAlways');
  });

  it('requires two-step confirmation for broad or missing rules and shows review hint', () => {
    const onSelect = vi.fn();
    const picker = new TuiPermissionPicker(
      makeRequest({ ruleContents: ['bash:*'] }),
      onSelect,
      vi.fn(),
    );

    const rendered = picker.render(100).map(stripAnsi).join('\n');
    expect(rendered).toContain('Review the saved scope next');
    expect(rendered).not.toContain('Stop asking for the scope below');

    picker.handleInput('2');
    expect(onSelect).not.toHaveBeenCalled();
    expect(picker.render(100).map(stripAnsi).join('\n')).toContain('Save permission rule');

    picker.handleInput('\r');
    expect(onSelect).toHaveBeenCalledWith('allowAlways');
  });

  it('classifies broad vs narrow rules accurately in alwaysRuleNeedsReview', () => {
    // Needs review
    expect(alwaysRuleNeedsReview({ toolName: 'bash', ruleContents: [] })).toBe(true);
    expect(
      alwaysRuleNeedsReview({ toolName: 'bash', ruleContents: ['a', 'b', 'c'] }),
    ).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'bash', ruleContents: ['line1\nline2'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'bash', ruleContents: ['*'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'Bash', ruleContents: ['bash'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'bash', ruleContents: ['bash:*'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'bash', ruleContents: ['["git"]'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['/'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['/*'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['/**'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['~'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['~/'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['~/*'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['~/**'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: [homedir()] })).toBe(true);
    expect(
      alwaysRuleNeedsReview({ toolName: 'read', ruleContents: [`${homedir()}/*`] }),
    ).toBe(true);
    expect(
      alwaysRuleNeedsReview({ toolName: 'read', ruleContents: [`${homedir()}/**`] }),
    ).toBe(true);
    expect(
      alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['/Users/alice/*'] }),
    ).toBe(true);
    expect(
      alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['/Users/alice/**'] }),
    ).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['C:\\'] })).toBe(true);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['C:\\*'] })).toBe(true);
    expect(
      alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['C:\\Users\\alice\\**'] }),
    ).toBe(true);

    // Narrow enough for inline one-step Always
    expect(alwaysRuleNeedsReview({ toolName: 'bash', ruleContents: ['git status'] })).toBe(false);
    expect(
      alwaysRuleNeedsReview({ toolName: 'bash', ruleContents: ['["git","status"]'] }),
    ).toBe(false);
    expect(alwaysRuleNeedsReview({ toolName: 'read', ruleContents: ['/tmp/foo.txt'] })).toBe(false);
    expect(
      alwaysRuleNeedsReview({
        toolName: 'read',
        ruleContents: ['/Users/alice/projects/repo/**'],
      }),
    ).toBe(false);
    expect(
      alwaysRuleNeedsReview({
        toolName: 'read',
        ruleContents: ['src/components/**', 'test/unit/**'],
      }),
    ).toBe(false);
  });
});
