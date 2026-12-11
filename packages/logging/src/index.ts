export type { Logger, LogFields } from './logger.js';
export { createLogger } from './logger.js';
export type { LogLevel } from './levels.js';
export { traffic } from './traffic.js';
export type {
  FlightEventKind,
  FlightEventMeta,
  FlightEventRecord,
  FlightRecorderRole,
} from './flight-recorder.js';
export {
  _initFlightRecorderForTests,
  isFlightRecorderEnabled,
  markFlightEventRecorded,
  recordFlightEvent,
  setFlightRecorderRole,
  wasFlightEventRecorded,
} from './flight-recorder.js';
