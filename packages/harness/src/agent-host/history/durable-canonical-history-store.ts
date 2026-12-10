import type {
  CanonicalHistoryChange,
  CanonicalHistoryCommit,
  CanonicalHistoryCompactionChange,
  CanonicalHistorySnapshot,
  CanonicalHistoryStore,
  HistoryCommitOperationKind,
  RetractTurnMutation,
  SettleTurnTailMutation,
  TurnHistoryMutationCommit,
} from './contracts.js';
import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';
import { isFlightRecorderEnabled, recordFlightEvent } from '@mavis/logging';
import {
  AgentHostDependencyUnavailableError,
  assertAgentHostCapabilityAvailable,
} from '../empty-dependencies.js';
import {
  validateCanonicalHistoryChange,
  validateCanonicalHistorySessionId,
  validateCanonicalHistorySnapshot,
} from './canonical-history-validation.js';
import { captureSemanticSnapshot } from './semantic-identity.js';

export { CanonicalHistoryValidationError } from './canonical-history-validation.js';

/**
 * Session-owned durable canonical history. Ordinary runs read only the active
 * history; the compaction chain is read for compaction, Rewind, Fork, Turn
 * retraction and anchor lookups. The shared history rules
 * (`createSinkCanonicalHistory`) implement this provider over a Host
 * `CanonicalHistorySink`; a Host may also call the rule functions from its own
 * provider.
 */
export interface DurableCanonicalHistoryProvider {
  /** Settled execution history; the provider may recover a crash-left tool-call tail. */
  read(sessionId: string): Promise<CanonicalHistorySnapshot>;
  /** Active post-mutation history; the final tool round may still await results. */
  readActive(sessionId: string): Promise<CanonicalHistorySnapshot>;
  /** Return the verified post-write snapshot from the same lane, or request a reread with void. */
  append(change: CanonicalHistoryChange): Promise<CanonicalHistorySnapshot | void>;
  replace(change: CanonicalHistoryChange): Promise<CanonicalHistorySnapshot | void>;
  /**
   * Every compaction first archives the active history as an immutable
   * artifact of its generation, then switches to the replacement one
   * generation later under the read revision; a failed switch leaves the
   * archive unreachable and a retry of the same change reuses it. Without it
   * the store rejects typed compaction.
   */
  compact?(change: CanonicalHistoryCompactionChange): Promise<CanonicalHistorySnapshot | void>;
  /**
   * Folds the abort, network or safety tail of the Turn in the active history;
   * the chain is not read. Without it the store fails closed.
   */
  settleTurnTail?(mutation: SettleTurnTailMutation): Promise<TurnHistoryMutationCommit>;
  /**
   * Removes the Turn suffix across the reachable chain as a staged Rewind keyed
   * by the operation id; a retry resumes that stage. Without it the store fails closed.
   */
  retractTurn?(mutation: RetractTurnMutation): Promise<TurnHistoryMutationCommit>;
  /**
   * Wave 2 (canon 05 §2.2, item 2.4): the durable TEXT offload seam — one
   * `history.v2.offload` event per item (artifact with the full text, stub
   * receipt in the active history). Present only on the durable provider;
   * the JSONL compatibility provider keeps the frozen legacy semantics.
   */
  offloadToolText?(
    sessionId: string,
    items: readonly {
      readonly envelopeIndex: number;
      readonly replacement: string;
      readonly reference: string;
    }[],
  ): Promise<void>;
}

/**
 * Adds AgentHost ordering and validation around the Session-owned durable
 * history provider. The provider remains the sole owner of storage layout,
 * migration, checkpoints, and recovery.
 */
export class DurableCanonicalHistoryStore implements CanonicalHistoryStore {
  private readonly lane = new KeyedOperationLane<string>();
  private previousSnapshot?: CanonicalHistorySnapshot;

  constructor(private readonly provider: DurableCanonicalHistoryProvider) {
    assertAgentHostCapabilityAvailable(
      'canonical-history-provider',
      typeof provider?.read === 'function' &&
        typeof provider.readActive === 'function' &&
        typeof provider.append === 'function' &&
        typeof provider.replace === 'function',
    );
  }

  read(sessionId: string): Promise<CanonicalHistorySnapshot> {
    validateCanonicalHistorySessionId(sessionId);
    return this.lane.run(sessionId, () => this.readCommitted(sessionId));
  }

  append(change: CanonicalHistoryChange): Promise<CanonicalHistoryCommit> {
    return this.commit('append', change, (snapshot) => this.provider.append(snapshot));
  }

  replace(change: CanonicalHistoryChange): Promise<CanonicalHistoryCommit> {
    return this.commit('replace', change, (snapshot) => this.provider.replace(snapshot));
  }

  compact(change: CanonicalHistoryCompactionChange): Promise<CanonicalHistoryCommit> {
    return this.commit('replace', change, async (snapshot) => {
      if (!this.provider.compact) throw new Error('Typed canonical compaction is unavailable.');
      return this.provider.compact({
        ...snapshot,
        reason: 'replaceMessages',
        operation: {
          id: snapshot.operation?.id ?? change.operation.id,
          kind: 'compaction',
        },
      });
    });
  }

  settleTurnTail(mutation: SettleTurnTailMutation): Promise<TurnHistoryMutationCommit> {
    const snapshot = captureSemanticSnapshot(mutation).value;
    return this.mutateTurn(snapshot, () => {
      if (!this.provider.settleTurnTail) {
        throw new AgentHostDependencyUnavailableError('history-settle-turn-tail');
      }
      return this.provider.settleTurnTail(snapshot);
    });
  }

  retractTurn(mutation: RetractTurnMutation): Promise<TurnHistoryMutationCommit> {
    const snapshot = captureSemanticSnapshot(mutation).value;
    return this.mutateTurn(snapshot, () => {
      if (!this.provider.retractTurn) {
        throw new AgentHostDependencyUnavailableError('history-retract-turn');
      }
      return this.provider.retractTurn(snapshot);
    });
  }

  private commit(
    kind: 'append' | 'replace',
    change: CanonicalHistoryChange,
    mutate: (snapshot: CanonicalHistoryChange) => Promise<CanonicalHistorySnapshot | void>,
  ): Promise<CanonicalHistoryCommit> {
    const snapshot = captureSemanticSnapshot(change).value;
    validateCanonicalHistoryChange(snapshot, kind);
    return this.lane.run(snapshot.sessionId, async () => {
      const committed = await mutate(snapshot);
      // Session-owned providers already reread and validate inside their lane.
      // Legacy adapters returning void retain the strict post-write read.
      return committed === undefined
        ? this.readActiveCommitted(snapshot.sessionId)
        : this.readProviderSnapshot(committed);
    });
  }

  private mutateTurn(
    mutation: SettleTurnTailMutation | RetractTurnMutation,
    mutate: () => Promise<TurnHistoryMutationCommit>,
  ): Promise<TurnHistoryMutationCommit> {
    validateTurnMutation(mutation);
    return this.lane.run(mutation.sessionId, async () => {
      let committed: TurnHistoryMutationCommit;
      let snapshot: CanonicalHistorySnapshot;
      try {
        committed = await mutate();
        snapshot = this.readProviderSnapshot(committed);
        validateTurnMutationCommit(committed);
      } catch (error) {
        if (mutation.kind === 'settle-turn-tail' && isFlightRecorderEnabled()) {
          recordFlightEvent(
            'turn.settlement',
            {
              mode: mutation.mode,
              ...(mutation.operation.variant !== undefined
                ? { variant: mutation.operation.variant }
                : {}),
              accepted: false,
              reason: error instanceof Error ? error.message : String(error),
            },
            { sessionId: mutation.sessionId, turnId: mutation.turnId },
          );
        }
        throw error;
      }
      if (mutation.kind === 'settle-turn-tail' && isFlightRecorderEnabled()) {
        recordFlightEvent(
          'turn.settlement',
          {
            mode: mutation.mode,
            ...(mutation.operation.variant !== undefined
              ? { variant: mutation.operation.variant }
              : {}),
            accepted: true,
            ...(committed.status !== 'committed' ? { reason: committed.status } : {}),
          },
          { sessionId: mutation.sessionId, turnId: mutation.turnId },
        );
      }
      return Object.freeze({
        ...snapshot,
        status: committed.status,
        deletedMessageIds: Object.freeze([...committed.deletedMessageIds]),
      });
    });
  }

  private async readCommitted(sessionId: string): Promise<CanonicalHistorySnapshot> {
    return this.readProviderSnapshot(await this.provider.read(sessionId));
  }

  private async readActiveCommitted(sessionId: string): Promise<CanonicalHistorySnapshot> {
    return this.readProviderSnapshot(await this.provider.readActive(sessionId));
  }

  private readProviderSnapshot(snapshot: CanonicalHistorySnapshot): CanonicalHistorySnapshot {
    const detached = captureSemanticSnapshot(snapshot, this.previousSnapshot).value;
    validateCanonicalHistorySnapshot(detached);
    assertCanonicalIdentityVector(detached);
    const result = captureSemanticSnapshot({
      revision: detached.revision.trim(),
      // Keep the separately owned arrays reusable at the next snapshot boundary.
      messages: captureSemanticSnapshot([...detached.messages]).value,
      identityVector: captureSemanticSnapshot([...detached.identityVector]).value,
    }).value;
    this.previousSnapshot = result;
    return result;
  }
}

function validateTurnMutation(mutation: SettleTurnTailMutation | RetractTurnMutation): void {
  validateCanonicalHistorySessionId(mutation.sessionId);
  if (!mutation.turnId.trim() || !mutation.operation.id.trim()) {
    if (mutation.kind === 'settle-turn-tail' && isFlightRecorderEnabled()) {
      recordFlightEvent(
        'turn.settlement',
        {
          mode: mutation.mode,
          ...(mutation.operation.variant !== undefined
            ? { variant: mutation.operation.variant }
            : {}),
          accepted: false,
          reason: 'invalid_identity',
        },
        { sessionId: mutation.sessionId, turnId: mutation.turnId },
      );
    }
    throw new TypeError('Turn history mutation identity is invalid.');
  }
  if (mutation.kind === 'settle-turn-tail') {
    validateSettlementMutation(mutation);
    return;
  }
  if (mutation.operation.kind !== expectedRetractionOperation(mutation)) {
    throw new TypeError('Turn history retraction operation is invalid.');
  }
}

const EXPECTED_SETTLEMENT_OPERATIONS = {
  abort: { kind: 'abort-reconcile', variant: undefined },
  network: { kind: 'network-reconcile', variant: 'network' },
  safety: { kind: 'safety-reconcile', variant: undefined },
  reply: { kind: 'reply-reconcile', variant: undefined },
} as const satisfies Record<
  SettleTurnTailMutation['mode'],
  { readonly kind: HistoryCommitOperationKind; readonly variant: 'network' | undefined }
>;

function validateSettlementMutation(mutation: SettleTurnTailMutation): void {
  if (!Object.prototype.hasOwnProperty.call(EXPECTED_SETTLEMENT_OPERATIONS, mutation.mode)) {
    if (isFlightRecorderEnabled()) {
      recordFlightEvent(
        'turn.settlement',
        {
          mode: mutation.mode,
          ...(mutation.operation.variant !== undefined
            ? { variant: mutation.operation.variant }
            : {}),
          accepted: false,
          reason: 'invalid_settlement_mode',
        },
        { sessionId: mutation.sessionId, turnId: mutation.turnId },
      );
    }
    throw new TypeError('Turn history settlement operation is invalid.');
  }
  const expected = EXPECTED_SETTLEMENT_OPERATIONS[mutation.mode];
  if (
    mutation.operation.kind !== expected.kind ||
    mutation.operation.variant !== expected.variant
  ) {
    if (isFlightRecorderEnabled()) {
      recordFlightEvent(
        'turn.settlement',
        {
          mode: mutation.mode,
          ...(mutation.operation.variant !== undefined
            ? { variant: mutation.operation.variant }
            : {}),
          accepted: false,
          reason: 'invalid_settlement_operation',
        },
        { sessionId: mutation.sessionId, turnId: mutation.turnId },
      );
    }
    throw new TypeError('Turn history settlement operation is invalid.');
  }
}

function expectedRetractionOperation(
  mutation: RetractTurnMutation,
): 'output-recall' | 'turn-retraction' {
  return mutation.reason.kind === 'input-safety-recall' ||
    mutation.reason.kind === 'output-final-recall'
    ? 'output-recall'
    : 'turn-retraction';
}

function validateTurnMutationCommit(commit: TurnHistoryMutationCommit): void {
  if (
    commit.status !== 'committed' &&
    commit.status !== 'unchanged' &&
    commit.status !== 'already-retracted'
  ) {
    throw new TypeError('Turn history mutation status is invalid.');
  }
  if (
    !Array.isArray(commit.deletedMessageIds) ||
    commit.deletedMessageIds.some((messageId) => typeof messageId !== 'string' || !messageId.trim())
  ) {
    throw new TypeError('Turn history mutation deleted identities are invalid.');
  }
}

function assertCanonicalIdentityVector(
  snapshot: CanonicalHistorySnapshot,
): asserts snapshot is CanonicalHistorySnapshot & { readonly identityVector: readonly string[] } {
  const identityVector = snapshot.identityVector;
  if (
    !Array.isArray(identityVector) ||
    identityVector.length !== snapshot.messages.length ||
    identityVector.some((messageId) => typeof messageId !== 'string' || !messageId.trim()) ||
    new Set(identityVector).size !== identityVector.length
  ) {
    throw new TypeError('Canonical history identity vector is invalid.');
  }
}
