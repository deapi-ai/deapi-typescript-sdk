/**
 * Download a finished job's result from its storage URL.
 *
 * A plain GET with the client's fetch: no Authorization header and no `defaultHeaders` (the API
 * key must never reach a storage host), redirects followed, the client's timeout (covering the body
 * read too, except for {@link downloadStream}). Only `http:` / `https:` URLs are accepted. HTTP
 * errors become one clear `DeapiError` (never the API-key-specific auth errors, which would
 * mislead), transport errors and timeouts become `NetworkError`.
 */
import { DeapiError, NetworkError } from './errors.js';
import type { HttpClient, RequestCallOptions } from './http.js';
import { combineSignals } from './utils.js';

/** A downloaded result. */
export interface DownloadResult {
  /** The response body. */
  data: Uint8Array;
  /** The storage host's `Content-Type`, or `null` when it sent none. */
  contentType: string | null;
  /** `data.byteLength`. */
  size: number;
}

/**
 * Request headers {@link downloadStream} may forward to the storage host (case-insensitive), so a
 * proxy can pass byte ranges and cache validators through. Anything else is refused.
 */
export const DOWNLOAD_STREAM_HEADERS = ['range', 'if-range', 'if-none-match', 'if-modified-since'] as const;

/** Options of {@link downloadStream}. */
export interface DownloadStreamOptions extends RequestCallOptions {
  /** Only `Range`, `If-Range`, `If-None-Match` and `If-Modified-Since` (any other throws `TypeError`). */
  headers?: Record<string, string> | undefined;
}

/** Validate a result URL: an absolute `http:` / `https:` URL, else `TypeError`. Returns it as a string. */
export function checkDownloadUrl(url: string | URL): string {
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new TypeError('Invalid download URL: expected an absolute http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`Unsupported download URL scheme '${parsed.protocol}': only http:// and https:// are allowed`);
  }
  return parsed.href;
}

function streamHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const allowed = new Set<string>(DOWNLOAD_STREAM_HEADERS);
  for (const name of Object.keys(headers)) {
    if (!allowed.has(name.toLowerCase())) {
      throw new TypeError(
        `Header '${name}' is not allowed for result downloads ` +
          '(allowed: Range, If-Range, If-None-Match, If-Modified-Since)',
      );
    }
  }
  return { ...headers };
}

interface Started {
  resp: Response;
  /** Turn a body-read failure into the right error. */
  fail: (err: unknown) => unknown;
  /** Stop the timeout timer only (the caller signal stays linked to the body). */
  stopTimer: () => void;
  /** Stop the timer and detach the signals. */
  finish: () => void;
}

/** Send the GET and check the status; the caller reads the body and then calls `finish()`. */
async function start(
  http: HttpClient,
  url: string | URL,
  options: RequestCallOptions,
  headers?: Record<string, string>,
): Promise<Started> {
  const href = checkDownloadUrl(url);
  const controller = new AbortController();
  const timeout = http.timeoutFor(options);
  let timer = timeout > 0 ? setTimeout(() => controller.abort(), timeout) : undefined;
  const combined = combineSignals([controller.signal, options.signal]);
  const stopTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const finish = (): void => {
    stopTimer();
    combined.dispose();
  };
  const fail = (err: unknown): unknown =>
    options.signal?.aborted
      ? err // caller abort: rethrown as-is
      : controller.signal.aborted
        ? new NetworkError(`Download timed out after ${timeout} ms`, { cause: err })
        : new NetworkError(err instanceof Error ? err.message : String(err), { cause: err });
  let resp: Response;
  try {
    // Deliberately no API headers: neither Authorization nor the client's defaultHeaders.
    const init: RequestInit = { method: 'GET', redirect: 'follow', signal: combined.signal ?? null };
    if (headers) init.headers = headers;
    resp = await http.fetchRaw(href, init);
  } catch (err) {
    finish();
    throw fail(err);
  }
  if (resp.status >= 400) {
    finish();
    await resp.body?.cancel().catch(() => {});
    throw new DeapiError(`Could not download result (HTTP ${resp.status})`, {
      statusCode: resp.status,
      headers: resp.headers,
    });
  }
  return { resp, fail, stopTimer, finish };
}

async function readAll<T>(
  http: HttpClient,
  url: string | URL,
  options: RequestCallOptions,
  read: (resp: Response) => Promise<T>,
): Promise<{ value: T; resp: Response }> {
  const { resp, fail, finish } = await start(http, url, options);
  try {
    return { value: await read(resp), resp };
  } catch (err) {
    throw fail(err);
  } finally {
    finish();
  }
}

/** Download a result URL as text (`options.timeout` overrides the client timeout). */
export async function downloadText(
  http: HttpClient,
  url: string | URL,
  options: RequestCallOptions = {},
): Promise<string> {
  return (await readAll(http, url, options, (resp) => resp.text())).value;
}

/** Download a result URL with its content type and size. */
export async function downloadResult(
  http: HttpClient,
  url: string | URL,
  options: RequestCallOptions = {},
): Promise<DownloadResult> {
  const { value, resp } = await readAll(http, url, options, (r) => r.arrayBuffer());
  const data = new Uint8Array(value);
  return { data, contentType: resp.headers.get('content-type'), size: data.byteLength };
}

/** Download a result URL as bytes (`options.timeout` overrides the client timeout). */
export async function downloadBytes(
  http: HttpClient,
  url: string | URL,
  options: RequestCallOptions = {},
): Promise<Uint8Array> {
  return (await downloadResult(http, url, options)).data;
}

/**
 * Start a download and return the storage `Response` with its body unread, for streaming large
 * results. A status >= 400 throws `DeapiError`; `206 Partial Content` and `304 Not Modified` are
 * returned as-is. The timeout covers only the wait for the response headers (a large body may
 * stream for long); `options.signal` keeps controlling the body. Only the
 * {@link DOWNLOAD_STREAM_HEADERS} may be forwarded (`TypeError` otherwise).
 */
export async function downloadStream(
  http: HttpClient,
  url: string | URL,
  options: DownloadStreamOptions = {},
): Promise<Response> {
  const headers = streamHeaders(options.headers);
  const { resp, stopTimer } = await start(http, url, options, headers);
  stopTimer();
  return resp;
}
