export interface ProcessWarningTarget {
  emitWarning: typeof process.emitWarning;
  readonly throwDeprecation?: boolean;
  readonly noDeprecation?: boolean;
}

export interface DeferProcessWarningsOptions {
  readonly process: ProcessWarningTarget;
  readonly onWarning?: (name: string) => void;
}

interface WarningWithMetadata extends Error {
  code?: string;
  detail?: string;
}

interface NormalizedWarning {
  readonly fingerprint: string;
  readonly name: string;
  readonly warning: Error;
}

/**
 * Buffers Node.js `process.emitWarning` calls while the TUI owns the terminal
 * so warnings do not corrupt the live screen, deduplicating by fingerprint and
 * replaying them once on restore.
 */
export function deferProcessWarnings(options: DeferProcessWarningsOptions): () => void {
  const originalEmitWarning = options.process.emitWarning;
  const emitOriginal = originalEmitWarning as (...args: unknown[]) => void;
  const deferred = new Map<string, Error>();

  const intercept = (...args: unknown[]): void => {
    const normalized = normalizeProcessWarning(args, intercept);
    if (
      normalized.name === 'DeprecationWarning' &&
      (options.process.throwDeprecation === true || options.process.noDeprecation === true)
    ) {
      notifyWarning(options.onWarning, normalized.name);
      emitOriginal.apply(options.process, args);
      return;
    }
    if (!deferred.has(normalized.fingerprint)) {
      deferred.set(normalized.fingerprint, normalized.warning);
      notifyWarning(options.onWarning, normalized.name);
    }
  };

  options.process.emitWarning = intercept as typeof process.emitWarning;

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    options.process.emitWarning = originalEmitWarning;
    for (const warning of deferred.values()) {
      emitOriginal.call(options.process, warning);
    }
  };
}

function notifyWarning(onWarning: ((name: string) => void) | undefined, name: string): void {
  if (!onWarning) return;
  try {
    onWarning(name);
  } catch {
    // Diagnostic callbacks must never break process warning handling.
  }
}

function normalizeProcessWarning(
  args: readonly unknown[],
  via: (...args: unknown[]) => void,
): NormalizedWarning {
  const [warningArg, typeOrOptions, codeArg, ctorArg] = args;
  const warningOptions =
    typeof typeOrOptions === 'object' && typeOrOptions !== null
      ? (typeOrOptions as {
          readonly type?: unknown;
          readonly code?: unknown;
          readonly detail?: unknown;
          readonly ctor?: unknown;
        })
      : undefined;
  const existingError = warningArg instanceof Error ? warningArg : undefined;
  let normalized: WarningWithMetadata;
  if (!existingError) {
    const name =
      typeof typeOrOptions === 'string'
        ? typeOrOptions
        : typeof warningOptions?.type === 'string'
          ? warningOptions.type
          : undefined;
    const code =
      typeof codeArg === 'string'
        ? codeArg
        : typeof warningOptions?.code === 'string'
          ? warningOptions.code
          : undefined;
    const detail = typeof warningOptions?.detail === 'string' ? warningOptions.detail : undefined;
    normalized = new Error(String(warningArg));
    normalized.name = name ?? 'Warning';
    if (code !== undefined) normalized.code = code;
    if (detail !== undefined) normalized.detail = detail;
    const ctor = [ctorArg, warningOptions?.ctor].find(
      (candidate): candidate is (...args: never[]) => unknown => typeof candidate === 'function',
    );
    captureWarningStackTrace(normalized, ctor, via);
  } else {
    normalized = existingError as WarningWithMetadata;
  }
  const name = normalized.name;
  const fingerprint = JSON.stringify([
    name,
    normalized.message,
    typeof normalized.code === 'string' ? normalized.code : '',
    typeof normalized.detail === 'string' ? normalized.detail : '',
  ]);
  return {
    fingerprint,
    name,
    warning: normalized,
  };
}

function captureWarningStackTrace(
  target: Error,
  ctor: ((...args: never[]) => unknown) | undefined,
  fallback: (...args: unknown[]) => void,
): void {
  if (typeof Error.captureStackTrace === 'function') {
    Error.captureStackTrace(target, typeof ctor === 'function' ? ctor : fallback);
  }
}
