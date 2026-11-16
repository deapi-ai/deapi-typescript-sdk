/**
 * Download a finished job's result from its storage URL.
 *
 * A plain GET with the client's fetch: no Authorization header (the API key must never reach a
 * storage host), redirects followed, the client's timeout. HTTP errors become one clear
 * `DeapiError` (never the API-key-specific auth errors, which would mislead), transport errors
 * become `NetworkError`.
 */
import { DeapiError, NetworkError } from './errors.js';
import type { HttpClient } from './http.js';

async function fetchResult(http: HttpClient, url: string): Promise<Response> {
  const controller = new AbortController();
  const timeout = http.config.timeout;
  const timer = timeout > 0 ? setTimeout(() => controller.abort(), timeout) : undefined;
  let resp: Response;
  try {
    resp = await http.fetchRaw(url, { method: 'GET', redirect: 'follow', signal: controller.signal });
  } catch (err) {
    throw new NetworkError(err instanceof Error ? err.message : String(err), { cause: err });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (resp.status >= 400) {
    throw new DeapiError(`Could not download result (HTTP ${resp.status})`, { statusCode: resp.status });
  }
  return resp;
}

/** Download a result URL as text. */
export async function downloadText(http: HttpClient, url: string): Promise<string> {
  return (await fetchResult(http, url)).text();
}

/** Download a result URL as bytes. */
export async function downloadBytes(http: HttpClient, url: string): Promise<Uint8Array> {
  return new Uint8Array(await (await fetchResult(http, url)).arrayBuffer());
}
