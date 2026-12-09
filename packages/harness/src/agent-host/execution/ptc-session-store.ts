/**
 * Compatibility facade re-exporting the unified `PtcSessionStore` from
 * `./ptc/session-store/index.js` so Ncode modules and tests share the same
 * store class as `@mavis/harness` and `local-runtime-v2`.
 */
export {
  PtcSessionStore,
  ptcStoredValuesBlock,
  type PtcSessionStoreLogger,
  type PtcSessionStoreOptions,
  type PtcStoreCommitAdmission as PtcStoreCommitOptions,
  type PtcStoreFilePort,
} from './ptc/session-store/index.js';
export {
  validatePtcStoreWrite,
  type PtcStoreCommit as PtcStoreCommitResult,
  type PtcStoreIndexEntry,
  type PtcStoredValueType as PtcStoreValueType,
  type PtcStoreWrite as PtcStoreWriteEntry,
} from './ptc/contracts.js';
