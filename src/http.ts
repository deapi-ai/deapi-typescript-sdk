import type { ClientConfig, FetchLike, Logger, ResponseHook } from './config.js';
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
  ModelRetiredError,
  NetworkError,
  NotFoundError,
  PayloadTooLargeError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  ValidationError,
  clipMessage,
} from './errors.js';
import { normalizeFile, type BinaryData, type FileInput, type NormalizedFile } from './files.js';
import { combineSignals, isPlainObject, sleep as defaultSleep, toNumber } from './utils.js';

/** A form field value. Arrays are sent as repeated fields (e.g. `images[]`); booleans as `1` / `0`. */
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

/**
 * Minimum upload speed assumed when a multipart request's deadline is extended for its body:
 * the timeout grows by one second per this many bytes uploaded (see {@link RequestCallOptions.timeout}).
 */
export const UPLOAD_MIN_BYTES_PER_SEC = 100_000;

/** Per-call options, accepted as the optional last argument of every resource method. */
export interface RequestCallOptions {
  /**
   * Timeout for this call in **milliseconds** (overrides the client's `timeout`; `0` disables it).
   * It is a total deadline per attempt (sending, waiting, reading the response), extended for
   * multipart uploads by one second per {@link UPLOAD_MIN_BYTES_PER_SEC} bytes.
   */
  timeout?: number | undefined;
  /** Abort the call (the request and any pending retry sleep). */
  signal?: AbortSignal | undefined;
}

export interface RequestOptions extends RequestCallOptions {
  /**
   * A ready-made body (`FormData`, `URLSearchParams`, `Blob`, string, ...) sent unchanged.
   * Exclusive with `json` / `data` / `files`. The Content-Type is left to fetch unless you set one
   * in `headers`. Use a re-readable body (not a one-shot stream) if the request may be retried.
   */
  body?: BodyInit;
  /** JSON body. */
  json?: unknown;
  /**
   * Form fields. Sent as `application/x-www-form-urlencoded` on their own, or as
   * `multipart/form-data` together with `files`.
   */
  data?: Record<string, FormValue>;
  /** Multipart files. Passing `files` (even an empty list) makes the body multipart. */
  files?: RequestFiles;
  /** Query string parameters (`undefined` / `null` values are skipped). */
  params?: Record<string, QueryValue>;
  /** Extra headers for this request. */
  headers?: Record<string, string>;
  /** `false` disables automatic retries for this request (e.g. a request a retry would bill again). */
  retry?: boolean;
}

function formString(value: string | number | boolean): string {
  return typeof value === 'boolean' ? (value ? '1' : '0') : String(value);
}

/** The `[key, value]` pairs of form fields: unset values skipped, arrays repeated. */
function formEntries(data: Record<string, FormValue> | undefined): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(data ?? {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const v of value) out.push([key, formString(v)]);
    } else {
      out.push([key, formString(value)]);
    }
  }
  return out;
}

const utf8 = new TextEncoder();

/** Whether a request body is a one-shot `ReadableStream` (not re-sendable; needs `duplex`). */
function isStream(body: unknown): body is ReadableStream {
  return typeof ReadableStream !== 'undefined' && body instanceof ReadableStream;
}

/** Bytes to upload for a ready-made body, for the upload-aware deadline (0 when unknown/small). */
function bodySize(body: BodyInit): number {
  if (body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof FormData) {
    let size = 0;
    body.forEach((value) => {
      size += typeof value === 'string' ? utf8.encode(value).byteLength : value.size;
    });
    return size;
  }
  return 0;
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
  /** Per-client cache slot used by the model-card defaults (without a shared `modelCache`). @internal */
  cardCache: unknown = undefined;
  /** The shared model catalogue cache (`ClientOptions.modelCache`), if any. @internal */
  modelCache: unknown = undefined;
  /** `ClientOptions.modelCacheKey`. @internal */
  modelCacheKey: string | undefined = undefined;
  /** This client's entry key in `modelCache` (an HMAC, computed once). @internal */
  modelCacheEntryKey: Promise<string> | undefined = undefined;
  /** Per-client cache slot used by the realtime settings discovery (`GET /websocket`). @internal */
  websocketDiscovery: unknown = undefined;
  /** Called after every HTTP attempt that got a response (see `ClientOptions.onResponse`). */
  readonly onResponse: ResponseHook | undefined;

  constructor(
    config: ClientConfig,
    options: {
      fetch?: FetchLike | undefined;
      logger?: Logger | undefined;
      onResponse?: ResponseHook | undefined;
      modelCache?: unknown;
      modelCacheKey?: string | undefined;
    } = {},
  ) {
    this.config = config;
    this.logger = options.logger ?? console;
    this.onResponse = options.onResponse;
    if (options.modelCacheKey !== undefined && (typeof options.modelCacheKey !== 'string' || !options.modelCacheKey)) {
      throw new Error('modelCacheKey must be a non-empty string');
    }
    this.modelCache = options.modelCache ?? undefined;
    this.modelCacheKey = options.modelCacheKey;
    const f = options.fetch ?? (globalThis.fetch as FetchLike | undefined);
    if (typeof f !== 'function') {
      throw new Error('No fetch implementation found. Use Node.js >= 20.16 or pass `fetch` in the client options.');
    }
    // Call fetch as a plain function, never as a method of this client: browsers throw
    // "Illegal invocation" when window.fetch runs with a foreign `this`.
    this.fetchImpl = (input, init) => f(input, init);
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

  /**
   * Headers of every API request. In a browser the `User-Agent` is left out: it is not in the API's
   * CORS allowlist, and browsers that let a page set it would add it to the preflight and fail.
   */
  defaultHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.config.defaultHeaders,
      Authorization: `Bearer ${this.config.apiKey}`,
      Accept: 'application/json',
    };
    if (!this.config.browserLike) headers['User-Agent'] = this.config.userAgent;
    return headers;
  }

  /** `GET` (retried on 429, 5xx and network errors). `url` is absolute or relative to the API prefix. */
  get<T = any>(url: string, options: Pick<RequestOptions, 'params' | 'signal' | 'headers' | 'timeout'> = {}): Promise<T> {
    return this.request<T>('GET', url, options);
  }

  /** `POST` with a JSON body (`json`), a form (`data`) or a multipart body (`data` + `files`). */
  post<T = any>(url: string, options: Omit<RequestOptions, 'params'> & { params?: RequestOptions['params'] } = {}): Promise<T> {
    return this.request<T>('POST', url, options);
  }

  /** `PATCH` with a JSON body. */
  patch<T = any>(url: string, options: Pick<RequestOptions, 'json' | 'signal' | 'headers' | 'timeout'> = {}): Promise<T> {
    return this.request<T>('PATCH', url, options);
  }

  /** `DELETE`. An empty response body resolves to `{}`. */
  delete<T = any>(url: string, options: Pick<RequestOptions, 'signal' | 'headers' | 'params' | 'timeout'> = {}): Promise<T> {
    return this.request<T>('DELETE', url, options);
  }

  /**
   * Send a request and return the parsed JSON body (`{}` for an empty 2xx).
   *
   * `url` is absolute (e.g. from {@link resolveEndpoint}) or a path relative to the API prefix
   * (`keys/5`). GET/HEAD/OPTIONS are retried on 429, 5xx and network errors. Other methods are
   * retried only when the request provably did not reach processing: 429, or a connection that was
   * never established. Retrying anything else could resubmit (and double-charge) an accepted job.
   * The timeout (client `timeout`, or `options.timeout`) is a total deadline per attempt, from
   * sending until the response body has been read; for a multipart body it is extended by one
   * second per {@link UPLOAD_MIN_BYTES_PER_SEC} bytes so a slow upload of an accepted job does not
   * time out (and get resubmitted).
   */
  async request<T = any>(method: string, url: string, options: RequestOptions = {}): Promise<T> {
    return (await this.requestWithResponse<T>(method, url, options)).data;
  }

  /**
   * Like {@link request} (same retries and error mapping), but also returns the final successful
   * `Response` (status, headers; its body is already consumed into `data`).
   */
  async requestWithResponse<T = any>(
    method: string,
    url: string,
    options: RequestOptions = {},
  ): Promise<{ data: T; response: Response }> {
    const { data, response } = await this.withRetries(method, url, options, false);
    return { data: data as T, response };
  }

  /**
   * Like {@link requestWithResponse} (same retries and error mapping), but returns the successful
   * `Response` with its body **unread**, for streaming (e.g. server-sent events). The timeout covers
   * only the wait for the response headers; `options.signal` keeps controlling the body. Call
   * `release()` once the body is consumed or cancelled.
   */
  async requestStream(
    method: string,
    url: string,
    options: RequestOptions = {},
  ): Promise<{ response: Response; release: () => void }> {
    const { response, release } = await this.withRetries(method, url, options, true);
    return { response, release: release ?? (() => {}) };
  }

  private async withRetries(
    method: string,
    url: string,
    options: RequestOptions,
    raw: boolean,
  ): Promise<{ data: unknown; response: Response; release?: () => void }> {
    const upper = method.toUpperCase();
    const fullUrl = this.buildUrl(url, options.params);
    let lastError: Error | undefined;
    let rateLimited = 0; // 429s of this request already retried

    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      try {
        return await this.attempt(upper, fullUrl, options, attempt, raw);
      } catch (err) {
        if (!(err instanceof RateLimitError || err instanceof ServerError || err instanceof NetworkError)) {
          throw err;
        }
        lastError = err;
        // A one-shot stream body was consumed by this attempt and cannot be sent again.
        if (isStream(options.body)) throw err;
        if (options.retry === false) throw err;
        const wait = this.shouldRetry(err, attempt, upper, rateLimited);
        if (wait === undefined) throw err;
        if (err instanceof RateLimitError) rateLimited++;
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

  private buildBody(options: RequestOptions): { body?: BodyInit; contentType?: string; uploadBytes: number } {
    if (options.body !== undefined && options.body !== null) {
      if (options.json !== undefined || options.data !== undefined || options.files !== undefined) {
        throw new DeapiError('Pass only one of body, json or data/files');
      }
      return { body: options.body, uploadBytes: bodySize(options.body) };
    }
    if (options.files !== undefined || options.data !== undefined) {
      if (options.json !== undefined) {
        throw new DeapiError('Pass either json or data/files, not both');
      }
      const fields = formEntries(options.data);
      if (options.files === undefined) {
        // Form fields alone are urlencoded, like httpx does.
        return {
          body: new URLSearchParams(fields),
          contentType: 'application/x-www-form-urlencoded',
          uploadBytes: 0,
        };
      }
      const form = new FormData();
      let uploadBytes = 0;
      for (const [key, value] of fields) {
        form.append(key, value);
        uploadBytes += utf8.encode(value).byteLength;
      }
      const files = options.files;
      const pairs: ReadonlyArray<readonly [string, FilePart]> = Array.isArray(files)
        ? (files as ReadonlyArray<readonly [string, FilePart]>)
        : Object.entries(files as Record<string, FilePart>);
      for (const [field, part] of pairs) {
        const nf = normalizeFilePart(part, field);
        const blob = nf.blob.type === nf.contentType ? nf.blob : new Blob([nf.blob], { type: nf.contentType });
        form.append(field, blob, nf.filename);
        uploadBytes += blob.size;
      }
      return { body: form, uploadBytes };
    }
    if (options.json !== undefined) {
      return { body: JSON.stringify(options.json), contentType: 'application/json', uploadBytes: 0 };
    }
    return { uploadBytes: 0 };
  }

  /**
   * The deadline of one attempt in ms (`0` = none): the call's or the client's timeout, plus one
   * second per {@link UPLOAD_MIN_BYTES_PER_SEC} bytes of a multipart upload.
   */
  timeoutFor(options: Pick<RequestOptions, 'timeout'>, uploadBytes = 0): number {
    const base = options.timeout ?? this.config.timeout;
    if (!Number.isFinite(base) || base < 0) {
      throw new Error(`timeout must be a non-negative finite number (got ${base})`);
    }
    if (base === 0) return 0;
    return base + Math.ceil(uploadBytes / UPLOAD_MIN_BYTES_PER_SEC) * 1000;
  }

  /**
   * One attempt: send, map the status, read and parse the body, all under the timeout. With `raw`,
   * the body is left unread, the timeout stops at the response headers, and the caller signal stays
   * linked until `release()`.
   */
  private async attempt(
    method: string,
    url: string,
    options: RequestOptions,
    attempt: number,
    raw = false,
  ): Promise<{ data: unknown; response: Response; release?: () => void }> {
    const { body, contentType, uploadBytes } = this.buildBody(options);
    const headers: Record<string, string> = { ...this.defaultHeaders(), ...(options.headers ?? {}) };
    if (contentType) headers['Content-Type'] = contentType;

    const timeout = this.timeoutFor(options, uploadBytes);
    const timeoutController = new AbortController();
    const timer = timeout > 0 ? setTimeout(() => timeoutController.abort(new Error('timeout')), timeout) : undefined;
    const combined = combineSignals([timeoutController.signal, options.signal]);
    const fail = (err: unknown, beforeResponse: boolean): unknown =>
      this.transportError(err, options, timeoutController, timeout, beforeResponse);
    let keepSignals = false;
    try {
      const init: RequestInit = { method, headers };
      if (body !== undefined) init.body = body;
      // Node's fetch requires `duplex: 'half'` for a streaming request body.
      if (isStream(body)) (init as RequestInit & { duplex?: 'half' }).duplex = 'half';
      if (combined.signal) init.signal = combined.signal;
      let response: Response;
      try {
        response = await this.fetchImpl(url, init);
      } catch (err) {
        throw fail(err, true);
      }
      this.notifyResponse(method, url, response, attempt);
      await this.raiseForStatus(response);
      if (raw) {
        keepSignals = true;
        return { data: undefined, response, release: () => combined.dispose() };
      }
      let text: string;
      try {
        text = await response.text();
      } catch (err) {
        throw fail(err, false);
      }
      return { data: this.parseBody(text, response.status), response };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (!keepSignals) combined.dispose();
    }
  }

  /**
   * Call the `onResponse` hook (never with request headers). A hook that throws, or returns a
   * promise that rejects, is logged and otherwise ignored (never an unhandled rejection).
   */
  private notifyResponse(method: string, url: string, response: Response, attempt: number): void {
    if (!this.onResponse) return;
    const warn = (err: unknown): void =>
      this.logger.warn(`[deapi] onResponse hook threw: ${err instanceof Error ? err.message : String(err)}`);
    try {
      const result: unknown = this.onResponse({
        method,
        url,
        status: response.status,
        headers: response.headers,
        attempt,
      });
      if (result && typeof (result as PromiseLike<void>).then === 'function') {
        Promise.resolve(result as PromiseLike<void>).catch(warn);
      }
    } catch (err) {
      warn(err);
    }
  }

  /** Map a fetch / body-read failure to {@link NetworkError}; a caller abort is returned as-is. */
  private transportError(
    err: unknown,
    options: RequestOptions,
    timeoutController: AbortController,
    timeout: number,
    beforeResponse: boolean,
  ): unknown {
    if (options.signal?.aborted) return err; // caller aborted: never retry, rethrow as-is
    if (timeoutController.signal.aborted) {
      return new NetworkError(`Request timed out after ${timeout} ms`, { cause: err });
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

    // The OpenAI-compatible API nests its error: {"error": {"message", "type", "code"}}.
    const nested = isPlainObject(body.error) ? body.error : undefined;
    let message: unknown = body.message;
    if (typeof message !== 'string' || !message) message = nested ? nested.message : body.error;
    if (typeof message !== 'string' || !message) message = text || `HTTP ${status}`;
    const msg = clipMessage(message as string); // a non-JSON body (an HTML error page) can be large

    let code = typeof body.code === 'string' && body.code ? body.code : undefined;
    if (code === undefined && nested) {
      if (typeof nested.code === 'string' && nested.code) code = nested.code;
      else if (typeof nested.type === 'string' && nested.type) code = nested.type;
    }
    const base = { statusCode: status, body, code, headers: response.headers };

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
    if (status === 410 && (code === 'model_retired' || 'retired_at' in body || (nested && 'retired_at' in nested))) {
      // The native API puts retired_at / replacement at the top level, the OpenAI-compatible API
      // inside "error". Read the top level first, then the envelope.
      const retiredAt = typeof body.retired_at === 'string' ? body.retired_at : nested?.retired_at;
      const replacement = typeof body.replacement === 'string' && body.replacement ? body.replacement : nested?.replacement;
      throw new ModelRetiredError(msg, {
        ...base,
        code: code ?? 'model_retired',
        retiredAt: typeof retiredAt === 'string' ? retiredAt : undefined,
        replacement: typeof replacement === 'string' && replacement ? replacement : null,
      });
    }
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

  /**
   * Milliseconds to wait before retrying, or `undefined` when the error must not be retried.
   *
   * A 429 is retried after its `Retry-After` (at least 1 s) only when that is at most
   * `maxRetryAfter`; a longer one is thrown at once. `rateLimited` is how many 429s of this request
   * were already retried: a non-GET/HEAD/OPTIONS request gets at most `postRateLimitRetries` of them
   * (when set).
   */
  shouldRetry(err: Error, attempt: number, method = 'GET', rateLimited = 0): number | undefined {
    if (attempt >= this.config.maxRetries) return undefined;
    const safe = SAFE_METHODS.has(method.toUpperCase());
    if (err instanceof RateLimitError) {
      // A 429 was refused before processing, so resending cannot double-charge; the cost is the
      // wait. Waiting less than the server asks would only earn another 429, so a Retry-After over
      // the cap is thrown now (its value stays on err.retryAfter).
      const limit = this.config.postRateLimitRetries;
      if (!safe && limit !== undefined && rateLimited >= limit) return undefined;
      const wanted = err.retryAfter * 1000;
      if (wanted > this.config.maxRetryAfter) return undefined;
      return Math.min(Math.max(wanted, 1000), this.config.maxRetryAfter);
    }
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
