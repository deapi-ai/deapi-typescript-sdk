/**
 * Download a finished job's result from its storage URL.
 *
 * A plain GET with the client's fetch: no Authorization header (the API key must never reach a
 * storage host), redirects followed, the client's timeout (covering the body read too). HTTP errors
 * become one clear `DeapiError` (never the API-key-specific auth errors, which would mislead),
 * transport errors and timeouts become `NetworkError`.
 */
import { DeapiError, NetworkError } from './errors.js';
import type { HttpClient, RequestCallOptions } from './http.js';
import { combineSignals } from './utils.js';

async function download<T>(
  http: HttpClient,
  url: string,
  read: (resp: Response) => Promise<T>,
  options: RequestCallOptions,
): Promise<T> {
  const controller = new AbortController();
  const timeout = http.timeoutFor(options);
  const timer = timeout > 0 ? setTimeout(() => controller.abort(), timeout) : undefined;
  const combined = combineSignals([controller.signal, options.signal]);
  const transportError = (err: unknown): unknown =>
    options.signal?.aborted
      ? err // caller abort: rethrown as-is
      : controller.signal.aborted
      ? new NetworkError(`Download timed out after ${timeout} ms`, { cause: err })
      : new NetworkError(err instanceof Error ? err.message : String(err), { cause: err });
  try {
    let resp: Response;
    try {
      resp = await http.fetchRaw(url, { method: 'GET', redirect: 'follow', signal: combined.signal ?? null });
    } catch (err) {
      throw transportError(err);
    }
    if (resp.status >= 400) {
      throw new DeapiError(`Could not download result (HTTP ${resp.status})`, { statusCode: resp.status });
    }
    try {
      return await read(resp);
    } catch (err) {
      throw transportError(err);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    combined.dispose();
  }
}

/** Download a result URL as text (`options.timeout` overrides the client timeout). */
export function downloadText(http: HttpClient, url: string, options: RequestCallOptions = {}): Promise<string> {
  return download(http, url, (resp) => resp.text(), options);
}

/** Download a result URL as bytes (`options.timeout` overrides the client timeout). */
export async function downloadBytes(
  http: HttpClient,
  url: string,
  options: RequestCallOptions = {},
): Promise<Uint8Array> {
  return new Uint8Array(await download(http, url, (resp) => resp.arrayBuffer(), options));
}
