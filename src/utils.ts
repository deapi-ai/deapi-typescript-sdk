/** Resolve after `ms` milliseconds; rejects with the signal's reason if it aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function abortError(message = 'The operation was aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/** A combined abort signal plus a `dispose()` that detaches it from its sources. */
export interface CombinedSignal {
  signal: AbortSignal | undefined;
  /** Remove the listeners added to the source signals (idempotent). Call when the operation ends. */
  dispose: () => void;
}

const noop = (): void => {};

/**
 * `AbortSignal.any` fallback for runtimes without it (Node < 20.3). The listeners it adds to the
 * source signals are removed as soon as the combined signal aborts or `dispose()` is called, so a
 * long-lived caller signal reused across many requests does not accumulate listeners.
 * @internal
 */
export function anySignalPolyfill(list: AbortSignal[]): CombinedSignal & { signal: AbortSignal } {
  const controller = new AbortController();
  const listeners: Array<[AbortSignal, () => void]> = [];
  const dispose = (): void => {
    for (const [s, fn] of listeners.splice(0)) s.removeEventListener('abort', fn);
  };
  for (const s of list) {
    if (s.aborted) {
      dispose();
      controller.abort(s.reason);
      return { signal: controller.signal, dispose: noop };
    }
    const fn = (): void => {
      dispose();
      controller.abort(s.reason);
    };
    listeners.push([s, fn]);
    s.addEventListener('abort', fn, { once: true });
  }
  return { signal: controller.signal, dispose };
}

/**
 * Combine signals into one that aborts when any of them does (`AbortSignal.any`, or a polyfill).
 * Always call `dispose()` when the operation is over.
 */
export function combineSignals(signals: Array<AbortSignal | undefined>): CombinedSignal {
  const list = signals.filter((s): s is AbortSignal => s !== undefined);
  if (list.length === 0) return { signal: undefined, dispose: noop };
  if (list.length === 1) return { signal: list[0], dispose: noop };
  const anyFn = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === 'function') return { signal: anyFn.call(AbortSignal, list), dispose: noop };
  return anySignalPolyfill(list);
}

/**
 * `AbortSignal.any` with a fallback. Returns `undefined` when no signal is given.
 * Prefer {@link combineSignals}, whose `dispose()` detaches the fallback's listeners.
 */
export function anySignal(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  return combineSignals(signals).signal;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Return `resp.data` when the response is wrapped in `{ data: ... }`, else `resp` itself. */
export function unwrapData<T = unknown>(resp: unknown): T {
  if (isPlainObject(resp) && 'data' in resp) return resp.data as T;
  return resp as T;
}

/** Numeric value or `undefined` (booleans and non-numeric strings are rejected). */
export function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * `Symbol.asyncDispose`, or the well-known registry symbol on runtimes that predate it
 * (so `await using` works where supported and nothing breaks where it is not).
 */
export const asyncDisposeSymbol: typeof Symbol.asyncDispose =
  (Symbol as { asyncDispose?: typeof Symbol.asyncDispose }).asyncDispose ??
  (Symbol.for('Symbol.asyncDispose') as typeof Symbol.asyncDispose);

/** `promise`, or a rejection with the signal's reason as soon as `signal` aborts. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}
