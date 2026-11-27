import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { installTuiProcessGuards, type TuiProcessLike } from '../../src/tui/platform/process-guards.js';
import { isDeadTerminalFailure } from '../../src/tui/platform/process-stop-cause.js';

function fakeProcess(options: { stdin?: boolean } = {}) {
  const process = Object.assign(new EventEmitter(), {
    stdin: options.stdin === false ? undefined : new EventEmitter(),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    exitCode: undefined as string | number | null | undefined,
  });
  return process as typeof process & TuiProcessLike;
}

function install(process: TuiProcessLike) {
  const calls = {
    stop: vi.fn(async () => undefined),
    report: vi.fn(),
    capture: vi.fn(),
    onStopCause: vi.fn(),
  };
  const dispose = installTuiProcessGuards({ process, ...calls });
  return { ...calls, dispose };
}

const errno = (code: string, message = `read ${code}`) =>
  Object.assign(new Error(message), { code });

describe('isDeadTerminalFailure', () => {
  it('counts a failed read of stdin like a failed write to the terminal', () => {
    expect(isDeadTerminalFailure('stdin.error', errno('EIO'))).toBe(true);
    expect(isDeadTerminalFailure('stdin.error', errno('EPIPE'))).toBe(true);
    expect(isDeadTerminalFailure('stdin.error', errno('EACCES'))).toBe(false);
    expect(isDeadTerminalFailure('stdin.error', new Error('no code'))).toBe(false);
    expect(isDeadTerminalFailure('uncaughtException', errno('EIO'))).toBe(false);
  });
});

describe('installTuiProcessGuards stream errors', () => {
  it('stops quietly, as a dead terminal, when stdin fails with read EIO', async () => {
    const process = fakeProcess();
    const { stop, report, capture, onStopCause } = install(process);
    const error = errno('EIO');

    process.stdin?.emit('error', error);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());

    expect(onStopCause).toHaveBeenCalledWith({ source: 'stdin.error', error, terminalDead: true });
    expect(capture).toHaveBeenCalledWith(error, { origin: 'stdin', terminalDead: true });
    expect(process.exitCode).toBe(1);
    expect(report).not.toHaveBeenCalled();
  });

  it('still reports a stdin error that is not a dead terminal', async () => {
    const process = fakeProcess();
    const { stop, report, capture, onStopCause } = install(process);
    const error = errno('EACCES', 'permission denied');

    process.stdin?.emit('error', error);
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(error));

    expect(onStopCause).toHaveBeenCalledWith({ source: 'stdin.error', error, terminalDead: false });
    expect(capture).toHaveBeenCalledWith(error, { origin: 'stdin' });
    expect(stop).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });

  it('keeps treating stdout and stderr the same way', async () => {
    for (const stream of ['stdout', 'stderr'] as const) {
      const process = fakeProcess();
      const { stop, report, capture } = install(process);
      const error = errno('EPIPE', 'write EPIPE');

      process[stream].emit('error', error);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());

      expect(capture).toHaveBeenCalledWith(error, { origin: stream, terminalDead: true });
      expect(report).not.toHaveBeenCalled();
    }
  });

  it('stops listening to stdin when disposed', () => {
    const process = fakeProcess();
    const { dispose } = install(process);
    expect(process.stdin?.listenerCount('error')).toBe(1);

    dispose();

    expect(process.stdin?.listenerCount('error')).toBe(0);
    expect(process.stdout.listenerCount('error')).toBe(0);
  });

  it('works with a process that has no stdin', () => {
    const process = fakeProcess({ stdin: false });

    expect(() => install(process).dispose()).not.toThrow();
  });
});
