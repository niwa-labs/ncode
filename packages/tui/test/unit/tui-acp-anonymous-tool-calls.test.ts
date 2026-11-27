import { describe, expect, it } from 'vitest';
import type * as acp from '@agentclientprotocol/sdk';

import { TuiAcpUpdateProjector } from '../../src/acp/updates.js';
import type { TuiToolCall } from '../../src/runtime/stream-events.js';

function project(projector: TuiAcpUpdateProjector, tool: TuiToolCall): acp.SessionUpdate {
  const updates = projector.project({ type: 'delta', toolCalls: [tool] });
  expect(updates).toHaveLength(1);
  return updates[0] as acp.SessionUpdate;
}

function idOf(update: acp.SessionUpdate): string {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
    throw new Error(`unexpected ${update.sessionUpdate}`);
  }
  return update.toolCallId;
}

describe('TuiAcpUpdateProjector — tool calls without an id', () => {
  it('keeps two parallel calls to one tool apart when their inputs differ', () => {
    const projector = new TuiAcpUpdateProjector();

    const first = project(projector, { name: 'bash', status: 'started', input: { command: 'a' } });
    const second = project(projector, { name: 'bash', status: 'started', input: { command: 'b' } });

    expect(first.sessionUpdate).toBe('tool_call');
    expect(second.sessionUpdate).toBe('tool_call');
    expect(idOf(first)).not.toBe(idOf(second));

    const secondDone = project(projector, {
      name: 'bash',
      status: 'completed',
      input: { command: 'b' },
      output: 'B',
    });
    const firstDone = project(projector, {
      name: 'bash',
      status: 'completed',
      input: { command: 'a' },
      output: 'A',
    });
    expect(secondDone).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: idOf(second) });
    expect(firstDone).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: idOf(first) });
  });

  it('follows one call across events whatever the order of its input keys', () => {
    const projector = new TuiAcpUpdateProjector();

    const started = project(projector, {
      name: 'read',
      status: 'started',
      input: { path: 'a.ts', options: { limit: 5, offset: 1 } },
    });
    const running = project(projector, {
      name: 'read',
      status: 'running',
      input: { options: { offset: 1, limit: 5, unused: undefined }, path: 'a.ts' },
    });

    expect(running).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: idOf(started) });
  });

  it('matches a settling event without input to the only open call of that name', () => {
    const projector = new TuiAcpUpdateProjector();
    const started = project(projector, { name: 'bash', status: 'started', input: { command: 'a' } });

    const done = project(projector, { name: 'bash', status: 'completed', output: 'ok' });

    expect(done).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: idOf(started) });
  });

  it('does not guess when several open calls share the name', () => {
    const projector = new TuiAcpUpdateProjector();
    const first = project(projector, { name: 'bash', status: 'started', input: { command: 'a' } });
    const second = project(projector, { name: 'bash', status: 'started', input: { command: 'b' } });

    const done = project(projector, { name: 'bash', status: 'completed', output: 'ok' });

    expect(done.sessionUpdate).toBe('tool_call');
    expect([idOf(first), idOf(second)]).not.toContain(idOf(done));
  });

  it('does not merge calls from different parents', () => {
    const projector = new TuiAcpUpdateProjector();
    const outer = project(projector, {
      name: 'read',
      status: 'started',
      parentToolCallId: 'run-1',
      input: { path: 'a' },
    });

    const other = project(projector, {
      name: 'read',
      status: 'started',
      parentToolCallId: 'run-2',
      input: { path: 'a' },
    });
    const settledWithoutParent = project(projector, {
      name: 'read',
      status: 'completed',
      output: 'x',
    });

    expect(other.sessionUpdate).toBe('tool_call');
    expect(idOf(other)).not.toBe(idOf(outer));
    // Two open calls named read, neither without a parent: no single match.
    expect(settledWithoutParent.sessionUpdate).toBe('tool_call');
  });

  it('starts a new call once the earlier identical one has settled', () => {
    const projector = new TuiAcpUpdateProjector();
    const first = project(projector, { name: 'bash', status: 'started', input: { command: 'a' } });
    project(projector, { name: 'bash', status: 'completed', input: { command: 'a' }, output: 'x' });

    const again = project(projector, { name: 'bash', status: 'started', input: { command: 'a' } });

    expect(again.sessionUpdate).toBe('tool_call');
    expect(idOf(again)).not.toBe(idOf(first));
  });

  it('still tracks calls that have an id by that id', () => {
    const projector = new TuiAcpUpdateProjector();
    const started = project(projector, {
      id: 'call-1',
      name: 'bash',
      status: 'started',
      input: { command: 'a' },
    });
    const done = project(projector, { id: 'call-1', name: 'bash', status: 'completed', output: 'x' });

    expect(idOf(started)).toBe('call-1');
    expect(done).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1' });
  });
});
