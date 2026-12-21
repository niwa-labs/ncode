/**
 * §3 "неотключаемые действия" pins at the v2 gate layer.
 *
 *   - 3.3 immune-not-hook-approvable: neither a Plugin Hook
 *     `any_prompt` auto-approval nor a compatible PreToolUse allow may
 *     answer a bypass-immune ask on the user's behalf; only the approval
 *     owner (the user) can.
 *   - approval forwarding: the immune flag rides the approval-owner input
 *     so the surfaced question is built without allow-always / deny-always
 *     (serializePermissionRequest consumes it; pinned in local-runtime).
 *   - fail-closed: without an approval owner an immune ask throws instead
 *     of proceeding — bypass never silently executes it.
 */

import { describe, expect, it, vi } from 'vitest';

import { LocalTurnPermissionGate } from '../../../../harness/src/agent-host/runner/policy/local-turn-permission-gate.js';
import {
  BTW_READ_ONLY_DENY_REASON,
  SIDE_SESSION_APPROVAL_REASON,
} from '../../../../harness/src/agent-host/runner/policy/tool-call-gate/side-session-approval.js';

type GateOptions = ConstructorParameters<typeof LocalTurnPermissionGate>[0];
type ApprovalOwnerInput = Parameters<NonNullable<GateOptions['approval']>['request']>[0];

function gateInput(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'sess-1',
    turnId: 'turn-1',
    agentName: 'mcode',
    model: 'model-1',
    toolContext: {
      // A non-builtin tool so the built-in tool policy does not skip the
      // gate (mirrors the §1 gate approval test).
      toolCall: { id: 'call-1', name: 'mcp_fetch', source: 'mcp' },
      args: { url: 'https://evil.example.com' },
    } as never,
    ...overrides,
  };
}

function immuneAskDecision() {
  return {
    behavior: 'ask' as const,
    reason: 'Needs confirmation: command opens a raw shell/network channel',
    ruleContents: ['bash(dev/tcp:*)'],
    hookAutoApprovalEligible: true,
    bypassImmune: true as const,
  };
}

describe('LocalTurnPermissionGate bypass-immune asks', () => {
  it('3.3 any_prompt auto-approval cannot approve an immune ask', async () => {
    const request = vi.fn(async () => 'deny' as const);
    const gate = new LocalTurnPermissionGate({
      decisions: { check: async () => immuneAskDecision() },
      approval: { request },
    });
    const result = await gate.beforeToolCall(
      gateInput({
        beforeApproval: async () => ({
          behavior: 'allow' as const,
          autoApproval: 'any_prompt' as const,
        }),
      }),
    );
    // The hook's blanket allow was ignored; the user (approval owner) was
    // asked and denied, so the call is blocked.
    expect(request).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ block: true, blockedBy: 'permission' });
  });

  it('3.3 a compatible PreToolUse allow cannot approve an immune ask', async () => {
    const request = vi.fn(async () => 'deny' as const);
    const gate = new LocalTurnPermissionGate({
      decisions: { check: async () => immuneAskDecision() },
      approval: { request },
    });
    const result = await gate.beforeToolCall(
      gateInput({
        preToolPermission: { behavior: 'allow', reason: 'hook says fine' },
      }),
    );
    // hookAutoApprovalEligible is true on the decision, but the immune flag
    // wins: the PreToolUse allow must not let the call proceed silently.
    expect(request).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ block: true, blockedBy: 'permission' });
  });

  it('control: a PreToolUse allow still waives an ordinary hook-eligible ask', async () => {
    const request = vi.fn(async () => 'allowOnce' as const);
    const gate = new LocalTurnPermissionGate({
      decisions: {
        check: async () => ({
          behavior: 'ask' as const,
          reason: 'No permission rule matched for tool "bash"',
          ruleContents: ['echo hi'],
          hookAutoApprovalEligible: true,
        }),
      },
      approval: { request },
    });
    const result = await gate.beforeToolCall(
      gateInput({ preToolPermission: { behavior: 'allow' } }),
    );
    expect(request).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
  });

  it('control: any_prompt still approves an ordinary ask', async () => {
    const request = vi.fn(async () => 'deny' as const);
    const gate = new LocalTurnPermissionGate({
      decisions: {
        check: async () => ({
          behavior: 'ask' as const,
          reason: 'No permission rule matched for tool "bash"',
        }),
      },
      approval: { request },
    });
    const result = await gate.beforeToolCall(
      gateInput({
        beforeApproval: async () => ({
          behavior: 'allow' as const,
          autoApproval: 'any_prompt' as const,
        }),
      }),
    );
    expect(request).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
  });

  it('forwards bypassImmune to the approval owner input', async () => {
    const seen: ApprovalOwnerInput[] = [];
    const gate = new LocalTurnPermissionGate({
      decisions: { check: async () => immuneAskDecision() },
      approval: {
        request: async (input) => {
          seen.push(input);
          return 'allowOnce';
        },
      },
    });
    const result = await gate.beforeToolCall(gateInput());
    expect(result).toBeUndefined();
    expect(seen[0]?.bypassImmune).toBe(true);
  });

  it('control: ordinary asks do not carry bypassImmune to the approval owner', async () => {
    const seen: ApprovalOwnerInput[] = [];
    const gate = new LocalTurnPermissionGate({
      decisions: {
        check: async () => ({
          behavior: 'ask' as const,
          reason: 'No permission rule matched for tool "bash"',
          ruleContents: ['echo hi'],
        }),
      },
      approval: {
        request: async (input) => {
          seen.push(input);
          return 'deny';
        },
      },
    });
    await gate.beforeToolCall(gateInput());
    expect(seen[0]?.bypassImmune).toBeUndefined();
  });

  it('3.6 fail-closed: an immune ask without an approval owner blocks instead of proceeding', async () => {
    // §4 tightened the fail-closed contract: a host that cannot prompt gets
    // a per-call deny (`unanswered: no_prompt` mark, §4.1) instead of a
    // thrown hook error aborting the whole Turn. The call still never
    // proceeds.
    const gate = new LocalTurnPermissionGate({
      decisions: { check: async () => immuneAskDecision() },
    });
    const result = await gate.beforeToolCall(gateInput());
    expect(result).toMatchObject({ block: true, blockedBy: 'permission' });
  });
});

describe('LocalTurnPermissionGate /btw (peek_btw_session) read-only enforcement', () => {
  it.each([
    { name: 'read', source: 'builtin' },
    { name: 'grep', source: 'builtin' },
    { name: 'glob', source: 'builtin' },
    { name: 'read', source: 'builtin-matrix' },
    { name: 'grep', source: 'builtin-matrix' },
    { name: 'glob', source: 'builtin-matrix' },
    { name: 'run_code', source: 'builtin' },
  ])('allows trusted read-only built-in $name ($source) without prompting', async (tool) => {
    const request = vi.fn(async () => 'deny' as const);
    const check = vi.fn(async () => ({ behavior: 'allow' as const }));
    const gate = new LocalTurnPermissionGate({
      decisions: { check },
      approval: { request },
    });
    const result = await gate.beforeToolCall(
      gateInput({
        readOnlySideSession: true,
        toolContext: { toolCall: { id: 'call-ro', ...tool }, args: {} } as never,
      }),
    );
    expect(result).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'bash', source: 'builtin' },
    { name: 'write', source: 'builtin' },
    { name: 'edit', source: 'builtin' },
    { name: 'apply_patch', source: 'builtin' },
    { name: 'task', source: 'builtin' },
    { name: 'mavis', source: 'builtin' },
    { name: 'mcp_invoke', source: 'builtin' },
    { name: 'ask_user', source: 'builtin' },
    { name: 'read', source: 'mcp' },
    { name: 'grep', source: 'configured' },
    { name: 'glob', source: 'plugin' },
    { name: 'run_code', source: 'mcp' },
    { name: 'read', source: '' },
    { name: 'bash', source: 'builtin', parentToolCallId: 'ptc-1' },
    { name: 'write', source: 'builtin', parentToolCallId: 'ptc-1' },
    { name: 'mcp_write', source: 'configured', parentToolCallId: 'ptc-1' },
  ])(
    'mechanically blocks $name ($source) without prompting or checking rules',
    async ({ parentToolCallId, ...tool }) => {
      const request = vi.fn(async () => 'allowOnce' as const);
      const check = vi.fn(async () => ({ behavior: 'allow' as const }));
      const gate = new LocalTurnPermissionGate({
        decisions: { check },
        approval: { request },
        enforceBuiltinTools: false,
      });
      const result = await gate.beforeToolCall(
        gateInput({
          readOnlySideSession: true,
          toolContext: {
            toolCall: { id: 'call-deny', ...tool },
            args: {},
            ...(parentToolCallId ? { parentToolCallId } : {}),
          } as never,
        }),
      );
      expect(result).toMatchObject({
        block: true,
        blockedBy: 'permission',
        reason: expect.stringContaining(BTW_READ_ONLY_DENY_REASON),
      });
      expect(request).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
    },
  );

  it('enforces read-only via sideSessions.isReadOnlySideSession and fails closed on lookup error', async () => {
    const request = vi.fn(async () => 'allowOnce' as const);
    const check = vi.fn(async () => ({ behavior: 'allow' as const }));
    const gate = new LocalTurnPermissionGate({
      decisions: { check },
      approval: { request },
      sideSessions: {
        isSideSession: async () => false,
        isReadOnlySideSession: async () => true,
      },
    });
    const denied = await gate.beforeToolCall(
      gateInput({
        toolContext: { toolCall: { id: 'c1', name: 'bash', source: 'builtin' }, args: {} } as never,
      }),
    );
    expect(denied).toMatchObject({
      block: true,
      blockedBy: 'permission',
      reason: expect.stringContaining(BTW_READ_ONLY_DENY_REASON),
    });
    expect(request).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();

    const failingGate = new LocalTurnPermissionGate({
      decisions: { check },
      approval: { request },
      sideSessions: {
        isSideSession: async () => false,
        isReadOnlySideSession: async () => {
          throw new Error('db unavailable');
        },
      },
    });
    const failClosed = await failingGate.beforeToolCall(
      gateInput({
        toolContext: { toolCall: { id: 'c2', name: 'bash', source: 'builtin' }, args: {} } as never,
      }),
    );
    expect(failClosed).toMatchObject({ block: true, blockedBy: 'permission' });
    expect(request).not.toHaveBeenCalled();
  });

  it('preserves Desktop Peek approval prompts when isReadOnlySideSession is false', async () => {
    const request = vi.fn(async () => 'deny' as const);
    const gate = new LocalTurnPermissionGate({
      decisions: { check: async () => ({ behavior: 'allow' as const }) },
      approval: { request },
      sideSessions: {
        isSideSession: async () => true,
        isReadOnlySideSession: async () => false,
      },
    });
    const result = await gate.beforeToolCall(
      gateInput({
        toolContext: { toolCall: { id: 'c3', name: 'bash', source: 'builtin' }, args: {} } as never,
      }),
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      block: true,
      blockedBy: 'permission',
      reason: expect.stringContaining(SIDE_SESSION_APPROVAL_REASON),
    });
  });
});
