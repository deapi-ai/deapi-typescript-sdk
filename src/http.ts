import type { ClientConfig, FetchLike, Logger } from './config.js';
import { ENDPOINTS, type Operation } from './constants.js';
import {
  AccountSuspendedError,
  ActiveKeyLimitReachedError,
  AuthenticationError,
  DeapiError,
  InsufficientBalanceError,
  InsufficientPermissionsError,
  IpNotAllowedError,
  KeyLimitExceededError,
  NetworkError,
  NotFoundError,
  PayloadTooLargeError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  ValidationError,
} from './errors.js';
import { normalizeFile, type BinaryData, type FileInput, type NormalizedFile } from './files.js';
import { anySignal, isPlainObject, sleep as defaultSleep, toNumber } from './utils.js';

/** A multipart form field value. Arrays are sent as repeated fields (e.g. `images[]`). */
export type FormValue = string | number | boolean | null | undefined | Array<string | number | boolean>;

/**
 * A file given as a tuple, like the Python SDK's / httpx's `(filename, content[, content_type])`.
 * A missing filename falls back to `<field>.bin`; a missing content type is guessed from the filename.
 */
export type FileTuple =
  | readonly [filename: string | null | undefined, content: BinaryData]
  | readonly [filename: string | null | undefined, content: BinaryData, contentType: string | null | undefined];

/** A multipart file part: a normalized file, any {@link FileInput}, or a {@link FileTuple}. */
export type FilePart = NormalizedFile | FileInput | FileTuple;

/** Multipart files: a mapping or a list of `[field, part]` pairs (repeat a field for `name[]`). */
export type RequestFiles = Record<string, FilePart> | ReadonlyArray<readonly [string, FilePart]>;

export type QueryValue = string | number | boolean | null | undefined | Array<string | number | boolean>;

export interface RequestOptions {
  /** JSON body. */
  json?: unknown;
  /** Multipart form fields (sent as multipart/form-data, together with `files`). */
  data?: Record<string, FormValue>;
  /** Multipart files. */
  files?: RequestFiles;
  /** Query string parameters (`undefined` / `null` values are skipped). */
  params?: Record<string, QueryValue>;
  /** Abort the request (and any pending retry sleep). */
  signal?: AbortSignal;
  /** Extra headers for this request. */
  headers?: Record<string, string>;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Connection-level error codes meaning the request never left this machine. */
const NEVER_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_CONNECT',
]);

function isNormalizedFile(part: FilePart): part is NormalizedFile {
  return (
    typeof part === 'object' &&
    part !== null &&
    !Array.isArray(part) &&
    'blob' in part &&
    'filename' in part &&
    (part as NormalizedFile).blob instanceof Blob
  );
}

/** Turn any accepted {@link FilePart} into a {@link NormalizedFile} for the form field `field`. */
export function normalizeFilePart(part: FilePart, field: string): NormalizedFile {
  if (isNormalizedFile(part)) return part;
  const paramName = field.replace(/\[\]$/, '');
  if (Array.isArray(part)) {
    const [filename, content, contentType] = part as FileTuple;
    return normalizeFile(
      { data: content, filename: filename ?? undefined, contentType: contentType ?? undefined },
      paramName,
    );
  }
  return normalizeFile(part as FileInput, paramName);
}

/** Parse a `Retry-After` header (seconds or HTTP-date) into seconds; garbage -> 0. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number {
  if (!value) return 0;
  const trimmed = value.trim();
  if (trimmed === '') return 0;
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(seconds, 0) : 0;
  }
  const when = Date.parse(trimmed);
  if (Number.isNaN(when)) return 0;
  return Math.max((when - now) / 1000, 0);
}

function errorCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Low-level HTTP client with auth, error mapping and safe retries.
 *
 * Exposed as `client.http` for calling endpoints the SDK does not wrap yet.
 */
export class HttpClient {
  readonly config: ClientConfig;
  readonly logger: Logger;
  private readonly fetchImpl: FetchLike;
  /** Sleep used between retries; replaceable in tests. @internal */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void> = defaultSleep;
  /** Per-client cache slot used by the model-card defaults. @internal */
  cardCache: unknown = undefined;

  constructor(config: ClientConfig, options: { fetch?: FetchLike | undefined; logger?: Logger | undefined } = {}) {
    this.config = config;
    this.logger = options.logger ?? console;
    const f = options.fetch ?? (globalThis.fetch as FetchLike | undefined);
    if (typeof f !== 'function') {
      throw new Error('No fetch implementation found. Use Node.js >= 18 or pass `fetch` in the client options.');
    }
    this.fetchImpl = f;
  }

  /** Resolve an operation name (see `ENDPOINTS`) or a relative path to a full URL. */
  resolveEndpoint(operation: Operation | (string & {})): string {
    const path = (ENDPOINTS as Record<string, string>)[operation];
    if (path === undefined) throw new DeapiError(`Unknown API operation '${operation}'`);
    return `${this.config.baseUrl}${this.config.apiPrefix}/${path}`;
  }

  /** Build a full URL for a path relative to the API prefix (e.g. `keys/123`). */
  url(path: string): string {
    return `${this.config.baseUrl}${this.config.apiPrefix}/${path.replace(/^\/+/, '')}`;
  }

  defaultHeaders(): Record<string, string> {
    return {
      ...this.config.defaultHeaders,
      Authorization: `Bearer ${this.config.apiKey}`,
      Accept: 'application/json',
      'User-Agent': this.config.userAgent,
    };
  }

  /** `GET` (retried on 429, 5xx and network errors). `url` is absolute or relative to the API prefix. */
  get<T = any>(url: string, options: Pick<RequestOptions, 'params' | 'signal' | 'headers'> = {}): Promise<T> {
    return this.request<T>('GET', url, options);
  }

  /** `POST` with a JSON body (`json`) or a multipart body (`data` / `files`). */
  post<T = any>(url: string, options: Omit<RequestOptions, 'params'> & { params?: RequestOptions['params'] } = {}): Promise<T> {
    return this.request<T>('POST', url, options);
  }

  /** `PATCH` with a JSON body. */
  patch<T = any>(url: string, options: Pick<RequestOptions, 'json' | 'signal' | 'headers'> = {}): Promise<T> {
    return this.request<T>('PATCH', url, options);
  }

  /** `DELETE`. An empty response body resolves to `{}`. */
  delete<T = any>(url: string, options: Pick<RequestOptions, 'signal' | 'headers' | 'params'> = {}): Promise<T> {
    return this.request<T>('DELETE', url, options);
  }

  /**
   * Send a request and return the parsed JSON body (`{}` for an empty 2xx).
   *
   * `url` is absolute (e.g. from {@link resolveEndpoint}) or a path relative to the API prefix
   * (`keys/5`). GET/HEAD/OPTIONS are retried on 429, 5xx and network errors. Other methods are
   * retried only when the request provably did not reach processing: 429, or a connection that was
   * never established. Retrying anything else could resubmit (and double-charge) an accepted job.
   * The timeout covers each attempt from sending until the response body has been read.
   */
  async request<T = any>(method: string, url: string, options: RequestOptions = {}): Promise<T> {
    const upper = method.toUpperCase();
    const fullUrl = this.buildUrl(url, options.params);
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      try {
        return (await this.attempt(upper, fullUrl, options)) as T;
      } catch (err) {
        if (!(err instanceof RateLimitError || err instanceof ServerError || err instanceof NetworkError)) {
          throw err;
        }
        lastError = err;
        const wait = this.shouldRetry(err, attempt, upper);
        if (wait === undefined) throw err;
        await this.sleep(wait, options.signal);
      }
    }
    throw lastError ?? new DeapiError('Request failed');
  }

  private buildUrl(url: string, params: RequestOptions['params']): string {
    const base = /^https?:\/\//i.test(url) ? url : this.url(url);
    if (!params) return base;
    const u = new URL(base);
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const v of value) u.searchParams.append(key, String(v));
      } else {
        u.searchParams.append(key, typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value));
      }
    }
    return u.toString();
  }

  private buildBody(options: RequestOptions): { body?: BodyInit; contentType?: string } {
    if (options.files !== undefined || options.data !== undefined) {
      if (options.json !== undefined) {
        throw new DeapiError('Pass either json or data/files, not both');
      }
      const form = new FormData();
      for (const [key, value] of Object.entries(options.data ?? {})) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
          for (const v of value) form.append(key, String(v));
        } else {
          form.append(key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
        }
      }
      const files = options.files ?? [];
      const pairs: ReadonlyArray<readonly [string, FilePart]> = Array.isArray(files)
        ? (files as ReadonlyArray<readonly [string, FilePart]>)
        : Object.entries(files as Record<string, FilePart>);
      for (const [field, part] of pairs) {
        const nf = normalizeFilePart(part, field);
        const blob = nf.blob.type === nf.contentType ? nf.blob : new Blob([nf.blob], { type: nf.contentType });
        form.append(field, blob, nf.filename);
      }
      return { body: form };
    }
    if (options.json !== undefined) {
      return { body: JSON.stringify(options.json), contentType: 'application/json' };
    }
    return {};
  }

  /** One attempt: send, map the status, read and parse the body, all under the client timeout. */
  private async attempt(method: string, url: string, options: RequestOptions): Promise<unknown> {
    const { body, contentType } = this.buildBody(options);
    const headers: Record<string, string> = { ...this.defaultHeaders(), ...(options.headers ?? {}) };
    if (contentType) headers['Content-Type'] = contentType;

    const timeoutController = new AbortController();
    const timer =
      this.config.timeout > 0
        ? setTimeout(() => timeoutController.abort(new Error('timeout')), this.config.timeout)
        : undefined;
    const signal = anySignal([timeoutController.signal, options.signal]);
    try {
      const init: RequestInit = { method, headers };
      if (body !== undefined) init.body = body;
      if (signal) init.signal = signal;
      let response: Response;
      try {
        response = await this.fetchImpl(url, init);
      } catch (err) {
        throw this.transportError(err, options, timeoutController, true);
      }
      await this.raiseForStatus(response);
      let text: string;
      try {
        text = await response.text();
      } catch (err) {
        throw this.transportError(err, options, timeoutController, false);
      }
      return this.parseBody(text, response.status);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Map a fetch / body-read failure to {@link NetworkError}; a caller abort is returned as-is. */
  private transportError(
    err: unknown,
    options: RequestOptions,
    timeoutController: AbortController,
    beforeResponse: boolean,
  ): unknown {
    if (options.signal?.aborted) return err; // caller aborted: never retry, rethrow as-is
    if (timeoutController.signal.aborted) {
      return new NetworkError(`Request timed out after ${this.config.timeout} ms`, { cause: err });
    }
    if (err instanceof DeapiError) return err;
    const code = errorCode(err);
    const message = err instanceof Error ? err.message : String(err);
    return new NetworkError(code ? `${message} (${code})` : message, {
      cause: err,
      neverSent: beforeResponse && code !== undefined && NEVER_SENT_CODES.has(code),
    });
  }

  /** Map an HTTP error response to a typed error. Resolves for 2xx. */
  async raiseForStatus(response: Response): Promise<void> {
    if (response.ok) return;
    const status = response.status;
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    const body: Record<string, unknown> = isPlainObject(parsed) ? parsed : {};

    let message: unknown = body.message;
    if (typeof message !== 'string' || !message) message = body.error;
    if (typeof message !== 'string' || !message) message = text || `HTTP ${status}`;
    const msg = message as string;

    const code = typeof body.code === 'string' && body.code ? body.code : undefined;
    const base = { statusCode: status, body, code };

    if (status === 401) throw new AuthenticationError(msg, base);
    if (status === 402) {
      if (code === 'key_limit_exceeded') {
        throw new KeyLimitExceededError(msg, {
          ...base,
          limit: toNumber(body.limit),
          used: toNumber(body.used),
          remaining: toNumber(body.remaining),
          resetsAt: typeof body.resets_at === 'string' ? body.resets_at : undefined,
        });
      }
      throw new PaymentRequiredError(msg, base);
    }
    if (status === 403) {
      if (code === 'ip_not_allowed') throw new IpNotAllowedError(msg, base);
      if (code === 'insufficient_permissions') throw new InsufficientPermissionsError(msg, base);
      // Only a code-less 403 means the account is suspended.
      if (code === undefined) throw new AccountSuspendedError(msg, base);
      throw new PermissionDeniedError(msg, base);
    }
    if (status === 404) throw new NotFoundError(msg, base);
    if (status === 413) throw new PayloadTooLargeError(msg, base);
    if (status === 422) {
      const errors = body.errors;
      if (code === 'insufficient_balance' || (isPlainObject(errors) && 'balance' in errors)) {
        throw new InsufficientBalanceError(msg, { ...base, errors });
      }
      if (code === 'active_key_limit_reached') throw new ActiveKeyLimitReachedError(msg, { ...base, errors });
      throw new ValidationError(msg, { ...base, errors });
    }
    if (status === 429) {
      throw new RateLimitError(msg, {
        ...base,
        retryAfter: parseRetryAfter(response.headers.get('Retry-After')),
        limitType: response.headers.get('X-RateLimit-Type') ?? '',
      });
    }
    if (status >= 500) throw new ServerError(msg, base);
    throw new DeapiError(msg, base);
  }

  /** Parse a 2xx body: JSON, or `{}` when empty (e.g. 204). */
  async parseSuccess(response: Response): Promise<unknown> {
    return this.parseBody(await response.text(), response.status);
  }

  private parseBody(text: string, status: number): unknown {
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new DeapiError(`Invalid JSON in response (HTTP ${status})`, { statusCode: status, cause: err });
    }
  }

  /** Milliseconds to wait before retrying, or `undefined` when the error must not be retried. */
  shouldRetry(err: Error, attempt: number, method = 'GET'): number | undefined {
    if (attempt >= this.config.maxRetries) return undefined;
    if (err instanceof RateLimitError) {
      // Honour Retry-After (at least 1 s) but never sleep longer than the configured cap.
      return Math.min(Math.max(err.retryAfter * 1000, 1000), this.config.maxRetryAfter);
    }
    const safe = SAFE_METHODS.has(method.toUpperCase());
    const backoff = Math.min(2 ** attempt * 1000, 8000);
    if (err instanceof ServerError) return safe ? backoff : undefined;
    if (err instanceof NetworkError && (safe || err.neverSent)) return backoff;
    return undefined;
  }

  /** Plain GET of an absolute URL with the client's fetch (no API auth). Used for result downloads. */
  async fetchRaw(url: string, init: RequestInit = {}): Promise<Response> {
    return this.fetchImpl(url, init);
  }
}
