import { describe, expect, it } from 'vitest';

import {
  TabControl,
  tabErrorResult,
  programTabErrorResult,
  programTabNotControlledError,
} from '../src/tab-control.js';

describe('TabControl', () => {
  it('tracks controlled tab, returns lease to live opener when popup self-closes, and clears on explicit close', () => {
    const control = new TabControl();
    control.beginAgentCall('s1', 't1');
    control.registerTab('s1', 1, 'agent');
    control.grantLease('s1', 1);
    expect(control.controlledTabId('s1')).toBe(1);

    control.registerTab('s1', 2, 'agent', { openerTabId: 1 });
    control.grantLease('s1', 2);
    expect(control.controlledTabId('s1')).toBe(2);

    const selfClose = control.forgetTab(2, { isAlive: (id) => id === 1 });
    expect(selfClose).toEqual({ sessionId: 's1', wasControlled: true, leaseReturnedTo: 1 });
    expect(control.controlledTabId('s1')).toBe(1);

    control.registerTab('s1', 3, 'agent', { openerTabId: 1 });
    control.grantLease('s1', 3);
    const agentClose = control.forgetTab(3, { closedBy: 'agent', isAlive: () => true });
    expect(agentClose).toEqual({ sessionId: 's1', wasControlled: true });
    expect(control.controlledTabId('s1')).toBeNull();
  });

  it('finalizes turn by closing temporary, downgrading carryover, and promoting deliverable/touched tabs', () => {
    const control = new TabControl();
    control.beginAgentCall('s1', 't1');
    control.registerTab('s1', 1, 'agent'); // temporary -> closes
    control.registerTab('s1', 2, 'agent'); // carryover -> stays as temporary
    control.setRetention(2, 'carryover');
    control.registerTab('s1', 3, 'agent'); // deliverable -> promoted to user
    control.setRetention(3, 'deliverable');
    control.registerTab('s1', 4, 'agent'); // userTouched -> promoted to user
    control.noteUserTouched(4);
    control.registerTab('s1', 5, 'user'); // user tab -> untouched
    control.grantLease('s1', 1);

    const first = control.finalizeTurn('s1', 't1', {
      visibleTabId: null,
      isMiniApp: () => false,
      sessionTabIds: [1, 2, 3, 4, 5],
    });
    expect(first.close).toEqual([1]);
    expect(first.promoteToUser).toEqual([3, 4]);
    expect(control.controlledTabId('s1')).toBeNull();
    expect(control.ownerOf(3)).toBe('user');
    expect(control.ownerOf(4)).toBe('user');
    expect(control.tab(2)?.retention).toBe('temporary');

    // Duplicate finalize for same turnId is idempotent.
    const dup = control.finalizeTurn('s1', 't1', {
      visibleTabId: null,
      isMiniApp: () => false,
      sessionTabIds: [2, 3, 4, 5],
    });
    expect(dup.close).toEqual([]);

    // Next turn: tab 2 is now temporary and closes at turn end unless re-marked.
    control.beginAgentCall('s1', 't2');
    const second = control.finalizeTurn('s1', 't2', {
      visibleTabId: null,
      isMiniApp: () => false,
      sessionTabIds: [2, 3, 4, 5],
    });
    expect(second.close).toEqual([2]);
  });

  it('formats standard and program tab errors', () => {
    expect(tabErrorResult('TAB_NOT_FOUND', 99)).toMatchObject({
      success: false,
      code: 'TAB_NOT_FOUND',
      tabId: 99,
    });
    expect(programTabErrorResult('TAB_LIMIT_REACHED', null)).toMatchObject({
      success: false,
      code: 'TAB_LIMIT_REACHED',
    });
    const err = programTabNotControlledError(7);
    expect(err.code).toBe('TAB_NOT_CONTROLLED');
    expect(err.message).toContain('Page 7');
  });
});
