import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';
import { networkInterfaces as osNetworkInterfaces, type NetworkInterfaceInfo } from 'node:os';

export const TCP_PROBE_TIMEOUT_MS = 3_000;
export const HTTP_PROBE_TIMEOUT_MS = 15_000;
export const ONLINE_POLL_MS = 1_000;
export const RESUME_TICK_MS = 5_000;
export const RESUME_DRIFT_MS = 30_000;
export const DEFAULT_MAX_OFFLINE_WAIT_MS = 360 * 60 * 1_000;
export const OFFLINE_WAIT_BASE_DELAY_MS = 1_000;
export const OFFLINE_WAIT_MAX_DELAY_MS = 30_000;

const OFFLINE_TCP_ERROR_CODES = new Set([
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'ETIMEDOUT',
]);

const HTTP_ONLINE_ERROR_CODE_PATTERN =
  /ECONNREFUSED|ERR_CONNECTION_REFUSED|ERR_INVALID_REDIRECT|Redirect was cancelled/u;

export type NetworkProbeOutcome = 'online' | 'offline';

export interface NetworkProbeEndpoint {
  readonly origin: string;
  readonly host: string;
  readonly port: number;
}

export interface NetworkOfflineCheckInfo {
  readonly hostOnline?: boolean;
  readonly routableInterface: boolean;
  readonly probe?: NetworkProbeOutcome;
  readonly offline: boolean;
}

export interface NetworkResumeDetector {
  onResume(listener: () => void): () => void;
}

export interface NetworkOnlineDetector {
  onOnline(listener: () => void): () => void;
}

export interface OfflineWaitObserver {
  waiting?(delayMs: number): void | Promise<void>;
  resolved?(online: boolean): void | Promise<void>;
}

export interface OfflineWaitHandle {
  untilOnline(): Promise<boolean>;
}

export type LLMConnectivityVerdict = 'online' | 'offline' | 'congested';

export interface LLMConnectivityCheckOptions {
  /** User-configured BYOK endpoints keep bounded retries while the host device itself is online. */
  readonly byokProvider?: boolean;
}

export interface LLMNetworkRecovery {
  readonly maxOfflineWaitMs: number;
  readonly maxCongestedWaitMs?: number;
  markReachable(url: string | undefined): void;
  isOffline(
    url: string | undefined,
    signal?: AbortSignal,
    options?: LLMConnectivityCheckOptions,
  ): Promise<boolean>;
  classifyConnectivity?(
    baseUrl: string | undefined,
    signal?: AbortSignal,
    options?: LLMConnectivityCheckOptions,
  ): Promise<LLMConnectivityVerdict>;
  onResume(listener: () => void): () => void;
  onOnline(listener: () => void): () => void;
  createOfflineWait?(options: {
    readonly signal?: AbortSignal;
    readonly observer?: OfflineWaitObserver;
  }): OfflineWaitHandle;
}

export type NetworkRecoveryFetch = (
  input: string,
  init?: {
    readonly method?: string;
    readonly redirect?: 'manual' | 'follow' | 'error';
    readonly signal?: AbortSignal;
  },
) => Promise<unknown>;

export interface CreateNetworkRecoveryOptions {
  readonly probe?: (
    endpoint: NetworkProbeEndpoint,
    signal?: AbortSignal,
  ) => Promise<NetworkProbeOutcome>;
  readonly fetchImpl?: NetworkRecoveryFetch;
  readonly resumeDetector?: NetworkResumeDetector;
  readonly onlineDetector?: NetworkOnlineDetector;
  readonly maxOfflineWaitMs?: number;
  readonly nowMs?: () => number;
  readonly isDeviceOnline?: () => boolean;
  readonly hasRoutableInterface?: () => boolean;
  readonly onOfflineCheck?: (info: NetworkOfflineCheckInfo) => void;
}

export function isLinkLocalAddress(address: string): boolean {
  return address.startsWith('169.254.') || /^fe[89ab]/iu.test(address);
}

export function hasRoutableInterface(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = osNetworkInterfaces(),
): boolean {
  return Object.values(interfaces).some((entries) =>
    (entries ?? []).some((entry) => !entry.internal && !isLinkLocalAddress(entry.address)),
  );
}

export function parseNetworkProbeEndpoint(
  rawUrl: string | undefined,
): NetworkProbeEndpoint | undefined {
  if (!rawUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.replace(/^\[|\]$/gu, '');
  if (!host || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return undefined;
  return {
    origin: parsed.origin,
    host,
    port: parsed.port ? Number(parsed.port) : parsed.protocol === 'http:' ? 80 : 443,
  };
}

export function createHttpHeadProbe(
  fetchImpl: NetworkRecoveryFetch,
  options: {
    readonly timeoutMs?: number;
    readonly lookupHost?: (host: string) => Promise<readonly { readonly address: string }[]>;
  } = {},
): (endpoint: NetworkProbeEndpoint, signal?: AbortSignal) => Promise<NetworkProbeOutcome> {
  const timeoutMs = options.timeoutMs ?? HTTP_PROBE_TIMEOUT_MS;
  const lookupHost = options.lookupHost ?? ((host: string) => dnsLookup(host, { all: true }));
  return async (endpoint, signal) => {
    if (signal?.aborted) return 'online';
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    try {
      await fetchImpl(endpoint.origin, {
        method: 'HEAD',
        redirect: 'manual',
        signal: controller.signal,
      });
      return 'online';
    } catch (error) {
      if (signal?.aborted) return 'online';
      return (await isReachableHostError(error, endpoint, lookupHost)) ? 'online' : 'offline';
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    }
  };
}

interface RefusedConnectionError {
  readonly code?: unknown;
  readonly port?: unknown;
  readonly address?: unknown;
  readonly errors?: unknown;
  readonly cause?: unknown;
}

async function isReachableHostError(
  error: unknown,
  endpoint: NetworkProbeEndpoint,
  lookupHost: (host: string) => Promise<readonly { readonly address: string }[]>,
): Promise<boolean> {
  const classified = inspectHttpProbeError(error);
  if (classified === undefined || classified === true) return classified === true;
  for (const refused of classified) {
    if (await matchesRefusedEndpoint(refused, endpoint, lookupHost)) return true;
  }
  return false;
}

function inspectHttpProbeError(
  error: unknown,
): true | readonly RefusedConnectionError[] | undefined {
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    if (typeof current !== 'object') break;
    const record = current as RefusedConnectionError;
    const code = record.code;
    if (code === 'ECONNREFUSED') {
      return collectRefusedErrors(record);
    }
    if (typeof code === 'string' && HTTP_ONLINE_ERROR_CODE_PATTERN.test(code)) {
      return true;
    }
    current = record.cause;
  }
  return undefined;
}

function collectRefusedErrors(error: RefusedConnectionError): readonly RefusedConnectionError[] {
  const nested = error.errors;
  if (!Array.isArray(nested) || nested.length === 0) return [error];
  return nested.filter(
    (entry): entry is RefusedConnectionError =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as RefusedConnectionError).code === 'ECONNREFUSED',
  );
}

async function matchesRefusedEndpoint(
  refused: RefusedConnectionError,
  endpoint: NetworkProbeEndpoint,
  lookupHost: (host: string) => Promise<readonly { readonly address: string }[]>,
): Promise<boolean> {
  if (typeof refused.port === 'number' && refused.port !== endpoint.port) return false;
  if (typeof refused.address !== 'string') return true;
  return addressMatchesHost(refused.address, endpoint.host, lookupHost);
}

async function addressMatchesHost(
  address: string,
  host: string,
  lookupHost: (host: string) => Promise<readonly { readonly address: string }[]>,
): Promise<boolean> {
  if (net.isIP(host)) return address === host;
  try {
    const resolved = await withTimeout(lookupHost(host), TCP_PROBE_TIMEOUT_MS);
    return resolved.some((entry) => entry.address === address);
  } catch {
    return false;
  }
}

export async function tcpConnectivityProbe(
  endpoint: NetworkProbeEndpoint,
  signal?: AbortSignal,
): Promise<NetworkProbeOutcome> {
  let address: string;
  try {
    ({ address } = await withTimeout(dnsLookup(endpoint.host), TCP_PROBE_TIMEOUT_MS));
  } catch {
    return 'offline';
  }
  return probeTcpSocket(address, endpoint.port, signal);
}

function probeTcpSocket(
  host: string,
  port: number,
  signal?: AbortSignal,
): Promise<NetworkProbeOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve('online');
      return;
    }
    const socket = net.connect({ host, port, timeout: TCP_PROBE_TIMEOUT_MS });
    let settled = false;
    const finish = (outcome: NetworkProbeOutcome) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(outcome);
    };
    const onAbort = () => finish('online');
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', () => finish('online'));
    socket.once('timeout', () => finish('offline'));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(error.code && OFFLINE_TCP_ERROR_CODES.has(error.code) ? 'offline' : 'online');
    });
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('connectivity probe timed out')), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createResumeDetector(
  options: {
    readonly now?: () => number;
    readonly tickMs?: number;
    readonly driftMs?: number;
  } = {},
): NetworkResumeDetector {
  const now = options.now ?? Date.now;
  const tickMs = options.tickMs ?? RESUME_TICK_MS;
  const driftMs = options.driftMs ?? RESUME_DRIFT_MS;
  const listeners = new Set<() => void>();
  let interval: ReturnType<typeof setInterval> | undefined;
  let lastTick = 0;

  const tick = () => {
    const current = now();
    const delta = current - lastTick;
    lastTick = current;
    if (delta <= tickMs + driftMs) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Resume listeners are isolated from each other.
      }
    }
  };

  return {
    onResume(listener) {
      listeners.add(listener);
      if (!interval) {
        lastTick = now();
        interval = setInterval(tick, tickMs);
        (interval as { unref?: () => void }).unref?.();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && interval) {
          clearInterval(interval);
          interval = undefined;
        }
      };
    },
  };
}

export function createOnlineDetector(options: {
  readonly hasNetwork: () => boolean;
  readonly tickMs?: number;
}): NetworkOnlineDetector {
  const tickMs = options.tickMs ?? ONLINE_POLL_MS;
  const listeners = new Set<() => void>();
  let interval: ReturnType<typeof setInterval> | undefined;
  let wasOnline = false;

  const tick = () => {
    const online = options.hasNetwork();
    const transitionedOnline = online && !wasOnline;
    wasOnline = online;
    if (!transitionedOnline) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Online listeners are isolated from each other.
      }
    }
  };

  return {
    onOnline(listener) {
      listeners.add(listener);
      if (!interval) {
        wasOnline = options.hasNetwork();
        interval = setInterval(tick, tickMs);
        (interval as { unref?: () => void }).unref?.();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && interval) {
          clearInterval(interval);
          interval = undefined;
        }
      };
    },
  };
}

export function createNetworkRecovery(
  options: CreateNetworkRecoveryOptions = {},
): LLMNetworkRecovery {
  const probe =
    options.probe ??
    (options.fetchImpl ? createHttpHeadProbe(options.fetchImpl) : tcpConnectivityProbe);
  const resumeDetector = options.resumeDetector ?? createResumeDetector();
  const maxOfflineWaitMs = options.maxOfflineWaitMs ?? DEFAULT_MAX_OFFLINE_WAIT_MS;
  const nowMs = options.nowMs ?? Date.now;

  const readDeviceSignals = () => ({
    ...(options.isDeviceOnline ? { hostOnline: safeBooleanProbe(options.isDeviceOnline) } : {}),
    routableInterface: safeBooleanProbe(options.hasRoutableInterface ?? hasRoutableInterface),
  });

  const onlineDetector =
    options.onlineDetector ??
    createOnlineDetector({
      hasNetwork: () => {
        const signals = readDeviceSignals();
        return signals.hostOnline !== false && signals.routableInterface;
      },
    });

  const hints = {
    onResume: (listener: () => void) => resumeDetector.onResume(listener),
    onOnline: (listener: () => void) => onlineDetector.onOnline(listener),
  };

  const reportOfflineCheck = (info: NetworkOfflineCheckInfo): boolean => {
    try {
      options.onOfflineCheck?.(info);
    } catch {
      // Observability must never affect network recovery.
    }
    return info.offline;
  };

  const reachableEndpoints = new Map<string, NetworkProbeEndpoint>();

  const checkEndpointOffline = async (
    endpoint: NetworkProbeEndpoint,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const signals = readDeviceSignals();
    const outcome = await probe(endpoint, signal);
    return reportOfflineCheck({
      ...signals,
      probe: outcome,
      offline: outcome === 'offline',
    });
  };

  const checkDeviceOffline = async (signal?: AbortSignal): Promise<boolean> => {
    const lastKnown = [...reachableEndpoints.values()].at(-1);
    if (lastKnown) return checkEndpointOffline(lastKnown, signal);
    const signals = readDeviceSignals();
    return reportOfflineCheck({
      ...signals,
      offline: !signals.routableInterface,
    });
  };

  return {
    maxOfflineWaitMs,
    markReachable(url) {
      const endpoint = parseNetworkProbeEndpoint(url);
      if (!endpoint) return;
      const key = `${endpoint.host}:${String(endpoint.port)}`;
      reachableEndpoints.delete(key);
      reachableEndpoints.set(key, endpoint);
    },
    async isOffline(url, signal) {
      const endpoint = parseNetworkProbeEndpoint(url);
      return endpoint ? checkEndpointOffline(endpoint, signal) : false;
    },
    onResume: hints.onResume,
    onOnline: hints.onOnline,
    createOfflineWait: ({ signal, observer }) =>
      createOfflineWaitHandle({
        deviceOffline: () => checkDeviceOffline(signal),
        hints,
        maxOfflineWaitMs,
        nowMs,
        ...(signal ? { signal } : {}),
        ...(observer ? { observer } : {}),
      }),
  };
}

function createOfflineWaitHandle(input: {
  readonly deviceOffline: () => Promise<boolean>;
  readonly hints: {
    readonly onResume: (listener: () => void) => () => void;
    readonly onOnline: (listener: () => void) => () => void;
  };
  readonly maxOfflineWaitMs: number;
  readonly nowMs: () => number;
  readonly signal?: AbortSignal;
  readonly observer?: OfflineWaitObserver;
}): OfflineWaitHandle {
  let startedAtMs: number | undefined;
  const isAborted = () => input.signal?.aborted === true;
  const stillOffline = async () => !isAborted() && input.deviceOffline();
  const finishOffline = async () => {
    await runObserverBestEffort(() => input.observer?.resolved?.(false));
    return false;
  };
  const exceeded = (started: number) =>
    isAborted() || input.nowMs() - started > input.maxOfflineWaitMs;

  return {
    async untilOnline() {
      if (!(await stillOffline())) return false;
      startedAtMs ??= input.nowMs();
      let attempt = 0;
      while (await stillOffline()) {
        if (exceeded(startedAtMs)) return finishOffline();
        attempt += 1;
        const delayMs = Math.min(
          OFFLINE_WAIT_MAX_DELAY_MS,
          OFFLINE_WAIT_BASE_DELAY_MS * 2 ** (attempt - 1),
        );
        await runObserverBestEffort(() => input.observer?.waiting?.(delayMs));
        const sleepStart = input.nowMs();
        const wokeByResume =
          (await waitForWakeOrDelay(delayMs, input.hints, input.signal)) ||
          input.nowMs() - sleepStart > delayMs + RESUME_DRIFT_MS;
        if (wokeByResume) {
          startedAtMs = input.nowMs();
          attempt = 0;
        }
      }
      if (isAborted()) return finishOffline();
      startedAtMs = undefined;
      await runObserverBestEffort(() => input.observer?.resolved?.(true));
      return true;
    },
  };
}

function waitForWakeOrDelay(
  delayMs: number,
  hints: {
    readonly onResume: (listener: () => void) => () => void;
    readonly onOnline: (listener: () => void) => () => void;
  },
  signal?: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let unsubResume = () => {};
    let unsubOnline = () => {};
    let settled = false;
    const finish = (wokeByResume: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubResume();
      unsubOnline();
      signal?.removeEventListener('abort', onAbort);
      resolve(wokeByResume);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), delayMs);
    (timer as { unref?: () => void }).unref?.();
    unsubResume = hints.onResume(() => finish(true));
    unsubOnline = hints.onOnline(() => finish(false));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runObserverBestEffort(fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
  } catch {
    // Observer failures never disrupt offline recovery.
  }
}

function safeBooleanProbe(probe: () => boolean): boolean {
  try {
    return probe();
  } catch {
    return true;
  }
}
