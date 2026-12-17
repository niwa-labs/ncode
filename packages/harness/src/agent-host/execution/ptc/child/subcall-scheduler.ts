import type { PtcToolExecutionMode } from '../contracts.js';

/**
 * Brief cooperative yield after a sequential child settles with an error before
 * launching the next queued sequential call. When a script did not wrap a
 * `Promise.all([tools.bash(a), tools.bash(b)])` in `try/catch` or
 * `Promise.allSettled`, this lets the guest VM reject and call `stop()` before
 * queued sequential siblings ever spawn subprocesses or trigger `outcome_unknown`.
 */
const DEFAULT_SEQUENTIAL_ERROR_PUMP_DELAY_MS = 50;

export interface PtcSubcallRunOptions<T> {
  /** Returns true when a resolved value represents a tool failure that will reject inside the guest script. */
  readonly isErrorResult?: (value: T) => boolean;
}

interface QueuedCall<T> {
  readonly mode: PtcToolExecutionMode;
  readonly task: (signal: AbortSignal) => Promise<T>;
  readonly isErrorResult?: (value: T) => boolean;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
  readonly controller: AbortController;
  readonly removeAbortListener?: () => void;
  completion?: Promise<void>;
}

/**
 * A turn-local queue. A waiting sequential call blocks later parallel calls,
 * which lets writes become exclusive without allowing a read stream to starve
 * them forever.
 */
export class PtcSubcallScheduler {
  private readonly queue: QueuedCall<unknown>[] = [];
  private readonly active = new Set<QueuedCall<unknown>>();
  private readonly drainWaiters = new Set<() => void>();
  private deferredPumpTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    private readonly maxConcurrent = 4,
    private readonly sequentialErrorPumpDelayMs = DEFAULT_SEQUENTIAL_ERROR_PUMP_DELAY_MS,
  ) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error('PtcSubcallScheduler requires at least one parallel slot.');
    }
  }

  run<T>(
    mode: PtcToolExecutionMode | undefined,
    task: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    options?: PtcSubcallRunOptions<T>,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error('PTC subcall scheduler is closed.'));
    if (signal?.aborted)
      return Promise.reject(signal.reason ?? new Error('PTC subcall cancelled.'));
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const item: QueuedCall<T> = {
        mode: mode ?? 'sequential',
        task,
        ...(options?.isErrorResult ? { isErrorResult: options.isErrorResult } : {}),
        resolve,
        reject,
        controller,
        ...(signal
          ? {
              removeAbortListener: forwardAbort(signal, controller, () => {
                const index = this.queue.indexOf(item as QueuedCall<unknown>);
                if (index >= 0) {
                  this.queue.splice(index, 1);
                  reject(signal.reason ?? new Error('PTC subcall cancelled.'));
                  this.notifyDrained();
                  this.pump();
                }
              }),
            }
          : {}),
      };
      this.queue.push(item as QueuedCall<unknown>);
      this.pump();
    });
  }

  stop(reason: unknown = new Error('PTC subcall scheduler stopped.')): void {
    if (this.closed) return;
    this.closed = true;
    this.clearDeferredPump();
    for (const item of this.queue.splice(0)) {
      item.removeAbortListener?.();
      item.controller.abort(reason);
      item.reject(reason);
    }
    for (const item of this.active) item.controller.abort(reason);
    this.notifyDrained();
  }

  isIdle(): boolean {
    return this.queue.length === 0 && this.active.size === 0;
  }

  async drain(): Promise<void> {
    if (this.queue.length === 0 && this.active.size === 0) return;
    await new Promise<void>((resolve) => this.drainWaiters.add(resolve));
  }

  private clearDeferredPump(): void {
    if (this.deferredPumpTimer === undefined) return;
    clearTimeout(this.deferredPumpTimer);
    this.deferredPumpTimer = undefined;
  }

  private scheduleDeferredPump(): void {
    if (this.closed || this.deferredPumpTimer !== undefined) return;
    this.deferredPumpTimer = setTimeout(() => {
      this.deferredPumpTimer = undefined;
      this.pump();
    }, this.sequentialErrorPumpDelayMs);
    this.deferredPumpTimer.unref?.();
  }

  private pump(): void {
    if (this.closed || this.deferredPumpTimer !== undefined || this.activeSequential()) return;
    for (;;) {
      const next = this.queue[0];
      if (!next) {
        this.notifyDrained();
        return;
      }
      if (next.mode === 'sequential') {
        if (this.active.size > 0) return;
        this.start(this.queue.shift()!);
        return;
      }
      if (this.active.size >= this.maxConcurrent) return;
      this.start(this.queue.shift()!);
    }
  }

  private start(item: QueuedCall<unknown>): void {
    this.active.add(item);
    item.completion = this.executeTask(item);
  }

  private async executeTask(item: QueuedCall<unknown>): Promise<void> {
    let failed = false;
    try {
      if (item.controller.signal.aborted) throw item.controller.signal.reason;
      const result = await item.task(item.controller.signal);
      failed = item.isErrorResult?.(result) === true;
      item.resolve(result);
    } catch (error) {
      failed = true;
      item.reject(error);
    } finally {
      item.removeAbortListener?.();
      this.active.delete(item);
      this.notifyDrained();
      if (
        failed &&
        !this.closed &&
        this.sequentialErrorPumpDelayMs > 0 &&
        (item.mode === 'sequential' || this.queue[0]?.mode === 'sequential')
      ) {
        this.scheduleDeferredPump();
      } else {
        this.pump();
      }
    }
  }

  private activeSequential(): boolean {
    for (const item of this.active) if (item.mode === 'sequential') return true;
    return false;
  }

  private notifyDrained(): void {
    if (this.queue.length !== 0 || this.active.size !== 0) return;
    for (const resolve of this.drainWaiters) resolve();
    this.drainWaiters.clear();
  }
}

function forwardAbort(
  source: AbortSignal,
  target: AbortController,
  onAbort: () => void,
): () => void {
  const abort = () => {
    target.abort(source.reason);
    onAbort();
  };
  source.addEventListener('abort', abort, { once: true });
  return () => source.removeEventListener('abort', abort);
}
