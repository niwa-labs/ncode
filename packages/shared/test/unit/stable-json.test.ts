import { describe, expect, it } from 'vitest';

import {
  buildForkedChildDirectivePrompt,
  createForkTaskPurpose,
  isForkedTaskFirstTurn,
  stableJson,
} from '../../src/index.js';

describe('stableJson', () => {
  it('serializes primitives, arrays, sorted objects, and handles circular references cleanly', () => {
    expect(stableJson(null)).toBe('null');
    expect(stableJson(undefined)).toBe('undefined');
    expect(stableJson(true)).toBe('true');
    expect(stableJson(42)).toBe('42');
    expect(stableJson(Number.NaN)).toBe('null');
    expect(stableJson(Number.POSITIVE_INFINITY)).toBe('null');
    expect(stableJson(123n)).toBe('"123"');
    expect(stableJson({ b: 2, a: 1, c: undefined })).toBe('{"a":1,"b":2}');
    expect(stableJson([{ y: 1, x: 2 }, { b: 3, a: 4 }])).toBe('[{"x":2,"y":1},{"a":4,"b":3}]');

    const shared = { k: 1 };
    expect(stableJson({ first: shared, second: shared })).toBe('{"first":{"k":1},"second":{"k":1}}');

    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(stableJson(cyclic)).toBe('{"a":1,"self":"[circular]"}');
  });

  it('supports omitObjectKeys predicate with key and owning record', () => {
    const payload = {
      role: 'assistant',
      timestamp: 999,
      usage: { input: 10 },
      nested: { timestamp: 123, keep: true },
    };
    expect(
      stableJson(payload, {
        omitObjectKeys: (key) => key === 'timestamp',
      }),
    ).toBe('{"nested":{"keep":true},"role":"assistant","usage":{"input":10}}');

    expect(
      stableJson(payload, {
        omitObjectKeys: (key, record) =>
          typeof record.role === 'string' && (key === 'timestamp' || key === 'usage'),
      }),
    ).toBe('{"nested":{"keep":true,"timestamp":123},"role":"assistant"}');
  });
});

describe('isForkedTaskFirstTurn', () => {
  const forkedSession = {
    purpose: createForkTaskPurpose({ parentTurnId: 'turn-1', identifier: 'call-1' }),
  };

  it('returns true only on non-continuation first turn of a forked task session', () => {
    expect(isForkedTaskFirstTurn(forkedSession, undefined, [])).toBe(true);
    expect(
      isForkedTaskFirstTurn(forkedSession, undefined, [
        { role: 'user', content: [{ type: 'text', text: 'parent msg' }] },
      ]),
    ).toBe(true);
    expect(isForkedTaskFirstTurn(forkedSession, 'continuation', [])).toBe(false);
    expect(
      isForkedTaskFirstTurn(forkedSession, undefined, [
        { role: 'user', content: [{ type: 'text', text: buildForkedChildDirectivePrompt('do it') }] },
      ]),
    ).toBe(false);
    expect(isForkedTaskFirstTurn({ purpose: 'local-task:t1:c1' }, undefined, [])).toBe(false);
    expect(isForkedTaskFirstTurn(undefined, undefined, [])).toBe(false);
  });
});
