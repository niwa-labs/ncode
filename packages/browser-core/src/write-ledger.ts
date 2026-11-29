import { asString } from './browser-state.js';

const TARGET_LABEL_MAX_CHARS = 120;

/** Actions that can mutate page or server state and are tracked by the WriteLedger. */
export const BROWSER_WRITE_ACTIONS: Readonly<Record<string, true>> = {
  click: true,
  click_and_wait_for_navigation: true,
  double_click: true,
  triple_click: true,
  drag: true,
  fill: true,
  type: true,
  paste: true,
  press_key: true,
  check: true,
  uncheck: true,
  select_option: true,
  upload_files: true,
};

export interface WriteLedgerEntry {
  readonly action: string;
  readonly target: string;
  readonly targetLabel?: string;
  readonly key?: string;
  readonly url?: string;
  readonly at: number;
  readonly outcome: 'confirmed' | 'uncertain';
  readonly reason?: string;
  readonly verified: boolean;
  readonly anyTarget?: boolean;
}

export interface WriteLedgerRecordOutcome {
  readonly outcome: 'confirmed' | 'uncertain';
  readonly reason?: string;
}

export interface WriteLedgerRecordMeta {
  readonly targetLabel?: string;
  readonly url?: string;
  readonly anyTarget?: boolean;
}

export interface UnverifiedWriteRetryWarning {
  readonly code: 'UNVERIFIED_WRITE_RETRY';
  readonly message: string;
  readonly previous: {
    readonly action: string;
    readonly target: string;
    readonly targetLabel?: string;
    readonly reason?: string;
    readonly at: string;
  };
}

export function formatWriteLedgerTarget(action: string, input: Record<string, unknown>): string {
  const ref = asString(input.ref);
  if (ref) return `ref:${ref}`;
  const selector = asString(input.selector);
  if (selector) return `selector:${selector}`;
  if (input.position && typeof input.position === 'object') {
    const pos = input.position as Record<string, unknown>;
    if (typeof pos.x === 'number' && typeof pos.y === 'number') {
      return `position:${Math.round(pos.x)},${Math.round(pos.y)}`;
    }
  }
  if (input.normalized_position && typeof input.normalized_position === 'object') {
    const pos = input.normalized_position as Record<string, unknown>;
    if (typeof pos.x === 'number' && typeof pos.y === 'number') {
      return `normalized:${pos.x.toFixed(3)},${pos.y.toFixed(3)}`;
    }
  }
  if (action === 'press_key') {
    const key = asString(input.key);
    return key ? `key:${key}` : 'focused';
  }
  return 'the page';
}

export function describeUnverifiedWrite(entry: WriteLedgerEntry): string {
  const target = entry.targetLabel ? `${entry.targetLabel} (${entry.target})` : entry.target;
  const reason = entry.reason ? ` (${entry.reason})` : '';
  return `The earlier ${entry.action} on ${target}${reason} had an uncertain outcome and has not been verified by a page read`;
}

export function unverifiedWriteRetryError(action: string, previous: WriteLedgerEntry): Error {
  return Object.assign(
    new Error(
      `UNVERIFIED_WRITE_RETRY: ${describeUnverifiedWrite(previous)}. The ${action} did not run. Next: Read the page (inspect or query) to check whether the earlier write took effect; the next write runs after that read.`,
    ),
    {
      code: 'UNVERIFIED_WRITE_RETRY',
      previous,
    },
  );
}

export function unverifiedWriteRetryWarning(
  action: string,
  previous: WriteLedgerEntry,
): UnverifiedWriteRetryWarning {
  return {
    code: 'UNVERIFIED_WRITE_RETRY',
    message: `${describeUnverifiedWrite(previous)}; this ${action} ran anyway and may have repeated it. Read the page and check the result before writing again.`,
    previous: {
      action: previous.action,
      target: previous.target,
      ...(previous.targetLabel ? { targetLabel: previous.targetLabel } : {}),
      ...(previous.reason ? { reason: previous.reason } : {}),
      at: new Date(previous.at).toISOString(),
    },
  };
}

/**
 * Tracks unverified or uncertain writes on a single tab.
 *
 * When page JavaScript causes a write-like side effect (non-GET network request,
 * form submission, or cross-document navigation) or a write finishes with an
 * uncertain outcome, a subsequent write is flagged or blocked with
 * `UNVERIFIED_WRITE_RETRY` until a page read (`pageRead()`) or committed
 * navigation (`documentCommitted()`) clears the unverified state.
 */
export class WriteLedger {
  private readonly now: () => number;
  private readonly loadPending: () => boolean;
  private latest: WriteLedgerEntry | undefined;
  private unverified: WriteLedgerEntry | undefined;
  private awaitsOwnDocument = false;

  constructor(now: () => number = Date.now, loadPending: () => boolean = () => false) {
    this.now = now;
    this.loadPending = loadPending;
  }

  get last(): WriteLedgerEntry | undefined {
    return this.latest;
  }

  get pendingUnverified(): WriteLedgerEntry | undefined {
    return this.unverified;
  }

  repeatedBy(action: string, input: Record<string, unknown>): WriteLedgerEntry | undefined {
    const pending = this.unverified;
    if (!pending || BROWSER_WRITE_ACTIONS[action] !== true || input.confirmRetry === true) {
      return undefined;
    }
    if (pending.anyTarget === true) return pending;
    if (pending.target === formatWriteLedgerTarget(action, input)) {
      if (pending.action === 'press_key' && action === 'press_key') {
        return pending.key === asString(input.key) ? pending : undefined;
      }
      return pending;
    }
    return undefined;
  }

  record(
    action: string,
    input: Record<string, unknown>,
    result: WriteLedgerRecordOutcome,
    meta: WriteLedgerRecordMeta = {},
  ): WriteLedgerEntry {
    const entry: WriteLedgerEntry = {
      action,
      target: meta.anyTarget === true ? 'the page' : formatWriteLedgerTarget(action, input),
      ...(meta.targetLabel ? { targetLabel: meta.targetLabel.slice(0, TARGET_LABEL_MAX_CHARS) } : {}),
      ...(action === 'press_key' && asString(input.key) ? { key: asString(input.key) } : {}),
      ...(meta.url ? { url: meta.url } : {}),
      at: this.now(),
      outcome: result.outcome,
      ...(result.reason ? { reason: result.reason } : {}),
      verified: false,
      ...(meta.anyTarget === true ? { anyTarget: true } : {}),
    };
    this.latest = entry;
    if (entry.outcome === 'uncertain') {
      this.unverified = entry;
      this.awaitsOwnDocument = this.loadPending();
    }
    return entry;
  }

  markLastUncertain(reason: string): void {
    if (!this.latest) return;
    this.latest = {
      ...this.latest,
      outcome: 'uncertain',
      reason,
      verified: false,
    };
    this.unverified = this.latest;
    this.awaitsOwnDocument = false;
  }

  pageRead(): void {
    if (this.latest && !this.latest.verified) {
      this.latest = { ...this.latest, verified: true };
    }
    this.unverified = undefined;
  }

  navigationStarted(): void {
    this.awaitsOwnDocument = false;
  }

  documentCommitted(): void {
    if (this.awaitsOwnDocument) {
      this.awaitsOwnDocument = false;
    } else {
      this.unverified = undefined;
    }
  }
}
