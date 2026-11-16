/**
 * Download a finished job's result from its storage URL.
 *
 * A plain GET with the client's fetch: no Authorization header (the API key must never reach a
 * storage host), redirects followed, the client's timeout (covering the body read too). HTTP errors
 * become one clear `DeapiError` (never the API-key-specific auth errors, which would mislead),
 * transport errors and timeouts become `NetworkError`.
 */
import { DeapiError, NetworkError } from './errors.js';
import type { HttpClient } from './http.js';

async function download<T>(http: HttpClient, url: string, read: (resp: Response) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeout = http.config.timeout;
  const timer = timeout > 0 ? setTimeout(() => controller.abort(), timeout) : undefined;
  const transportError = (err: unknown): NetworkError =>
    controller.signal.aborted
      ? new NetworkError(`Download timed out after ${timeout} ms`, { cause: err })
      : new NetworkError(err instanceof Error ? err.message : String(err), { cause: err });
  try {
    let resp: Response;
    try {
      resp = await http.fetchRaw(url, { method: 'GET', redirect: 'follow', signal: controller.signal });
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
  }
}

/** Download a result URL as text. */
export function downloadText(http: HttpClient, url: string): Promise<string> {
  return download(http, url, (resp) => resp.text());
}

/** Download a result URL as bytes. */
export async function downloadBytes(http: HttpClient, url: string): Promise<Uint8Array> {
  return new Uint8Array(await download(http, url, (resp) => resp.arrayBuffer()));
}
