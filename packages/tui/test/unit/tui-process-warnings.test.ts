import { describe, expect, it, vi } from 'vitest';
import {
  deferProcessWarnings,
  type ProcessWarningTarget,
} from '../../src/tui/platform/process-warnings.js';

function createProcessDouble(overrides: Partial<ProcessWarningTarget> = {}) {
  const emitted: unknown[][] = [];
  const emitWarning = vi.fn((...args: unknown[]) => {
    emitted.push(args);
  });
  const proc: ProcessWarningTarget = {
    emitWarning: emitWarning as unknown as typeof process.emitWarning,
    ...overrides,
  };
  return { proc, emitWarning, emitted };
}

describe('deferProcessWarnings', () => {
  it('buffers warnings while active, deduplicates by fingerprint, and replays once on restore', () => {
    const { proc, emitWarning, emitted } = createProcessDouble();
    const breadcrumbs: string[] = [];

    const restore = deferProcessWarnings({
      process: proc,
      onWarning: (name) => breadcrumbs.push(name),
    });

    proc.emitWarning('Experimental feature', 'ExperimentalWarning', 'EXP001');
    proc.emitWarning('Experimental feature', {
      type: 'ExperimentalWarning',
      code: 'EXP001',
    });
    proc.emitWarning('Another warning', {
      type: 'CustomWarning',
      code: 'CUST1',
      detail: 'extra context',
    });

    expect(emitWarning).not.toHaveBeenCalled();
    expect(breadcrumbs).toEqual(['ExperimentalWarning', 'CustomWarning']);

    restore();
    // Idempotent second restore does not replay again
    restore();

    expect(emitWarning).toHaveBeenCalledTimes(2);
    const first = emitted[0]?.[0] as Error & { code?: string };
    expect(first).toBeInstanceOf(Error);
    expect(first.name).toBe('ExperimentalWarning');
    expect(first.message).toBe('Experimental feature');
    expect(first.code).toBe('EXP001');

    const second = emitted[1]?.[0] as Error & { code?: string; detail?: string };
    expect(second).toBeInstanceOf(Error);
    expect(second.name).toBe('CustomWarning');
    expect(second.message).toBe('Another warning');
    expect(second.code).toBe('CUST1');
    expect(second.detail).toBe('extra context');

    // Original emitWarning is restored
    proc.emitWarning('After exit');
    expect(emitWarning).toHaveBeenCalledTimes(3);
  });

  it('passes DeprecationWarning straight through when throwDeprecation or noDeprecation is set', () => {
    for (const flag of [{ throwDeprecation: true }, { noDeprecation: true }] as const) {
      const { proc, emitWarning } = createProcessDouble(flag);
      const breadcrumbs: string[] = [];
      const restore = deferProcessWarnings({
        process: proc,
        onWarning: (name) => breadcrumbs.push(name),
      });

      proc.emitWarning('Deprecated API', 'DeprecationWarning', 'DEP001');
      expect(emitWarning).toHaveBeenCalledTimes(1);
      expect(emitWarning).toHaveBeenCalledWith('Deprecated API', 'DeprecationWarning', 'DEP001');
      expect(breadcrumbs).toEqual(['DeprecationWarning']);

      restore();
      expect(emitWarning).toHaveBeenCalledTimes(1);
    }
  });

  it('deduplicates Error instances with identical name/message/code/detail and ignores callback errors', () => {
    const { proc, emitWarning } = createProcessDouble();
    const restore = deferProcessWarnings({
      process: proc,
      onWarning: () => {
        throw new Error('breadcrumb failure');
      },
    });

    const err1 = Object.assign(new Error('dup'), { name: 'Warning', code: 'W1' });
    const err2 = Object.assign(new Error('dup'), { name: 'Warning', code: 'W1' });
    const err3 = Object.assign(new Error('dup'), { name: 'Warning', code: 'W2' });

    expect(() => proc.emitWarning(err1)).not.toThrow();
    expect(() => proc.emitWarning(err2)).not.toThrow();
    expect(() => proc.emitWarning(err3)).not.toThrow();

    restore();
    expect(emitWarning).toHaveBeenCalledTimes(2);
    expect(emitWarning).toHaveBeenNthCalledWith(1, err1);
    expect(emitWarning).toHaveBeenNthCalledWith(2, err3);
  });
});
