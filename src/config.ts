import type { ModelCardCache } from './cards.js';
import { API_PREFIX, API_VERSION, DEFAULT_BASE_URL, DEFAULT_OAI_BASE_URL } from './constants.js';
import { isBrowserLike } from './runtime.js';
import { VERSION } from './version.js';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 3;
/**
 * Longest 429 `Retry-After` the client waits out before retrying. A 429 asking for longer (a day
 * bucket, a far-future HTTP-date) is thrown at once rather than slept on, since an early retry would
 * only be refused again; the server's value is on `RateLimitError.retryAfter`.
 */
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

/** `fetch`-compatible function. Inject your own (proxy, keep-alive agent, logging, tests...). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Minimal logger. Defaults to `console`; pass `{ warn() {}, debug() {} }` to silence the SDK. */
export interface Logger {
  warn(message: string, ...args: unknown[]): void;
  debug?(message: string, ...args: unknown[]): void;
}

/**
 * What the `onResponse` hook receives after every HTTP attempt that got a response (retries
 * included). Request headers (and so the API key) are never part of it.
 */
export interface ResponseInfo {
  method: string;
  /** Full request URL, including the query string. */
  url: string;
  status: number;
  /** Response headers (e.g. `X-Request-Id`, `X-RateLimit-*`). */
  headers: Headers;
  /** 0 for the first attempt, 1 for the first retry, ... */
  attempt: number;
}

/**
 * `ClientOptions.onResponse`: observe every HTTP attempt (logging, metrics, rate-limit headers).
 * It may be async; it is not awaited, and a rejection is logged.
 */
// A union of function types (not `=> void | Promise<void>`) so that both a plain callback that
// happens to return a value (`(i) => log.push(i)`) and an async function are accepted.
export type ResponseHook = ((info: ResponseInfo) => void) | ((info: ResponseInfo) => Promise<void>);

/** Options accepted by {@link DeapiClient}. Every option is optional; the environment fills the rest. */
export interface ClientOptions {
  /** API key (`sk-dp-<id>-<secret>`). Default: `DEAPI_API_KEY`. */
  apiKey?: string | undefined;
  /** API origin. Default: `DEAPI_BASE_URL` or `https://api.deapi.ai`. */
  baseUrl?: string | undefined;
  /**
   * Base URL of the OpenAI-compatible API used by `client.chat` (same API key).
   * Default: `DEAPI_OAI_BASE_URL` or `https://oai.deapi.ai/v1`.
   */
  oaiBaseUrl?: string | undefined;
  /** Per-request timeout in **milliseconds**. Default: 30 000. */
  timeout?: number | undefined;
  /** Retry attempts for retryable failures. Default: 3. */
  maxRetries?: number | undefined;
  /** Only `"v2"` is accepted. Default: `DEAPI_API_VERSION` or `"v2"`. */
  apiVersion?: string | undefined;
  /**
   * Fill unset model-dependent parameters (width, height, steps, ...) from the model card.
   * Default: on (`DEAPI_FILL_MODEL_DEFAULTS=0` disables).
   */
  fillModelDefaults?: boolean | undefined;
  /**
   * Longest 429 `Retry-After` the client waits out before retrying, in **milliseconds**. Default:
   * 60 000. A 429 whose `Retry-After` is longer is thrown at once as `RateLimitError` (with the
   * server's `retryAfter`) instead of being retried early, which the API would refuse again.
   */
  maxRetryAfter?: number | undefined;
  /**
   * How often a POST, PUT, PATCH or DELETE refused with 429 is sent again. Default: as many times
   * as `maxRetries`. `0` throws the first 429. GET is not affected. A 429 is refused before
   * processing, so a resend never charges twice; with a small `maxRetryAfter` this bounds the wait
   * of a paid request (e.g. on a server whose callers time out).
   */
  postRateLimitRetries?: number | undefined;
  /**
   * A {@link ModelCardCache} shared by many clients, so each account's model catalogue (used to
   * fill model-card defaults) is fetched once for all of them. By default every client keeps its
   * own. Clients on one cache share a catalogue when they have the same API key and `baseUrl`, or
   * the same `modelCacheKey`.
   */
  modelCache?: ModelCardCache | undefined;
  /**
   * The key of this client's catalogue in `modelCache` instead of its API key (e.g. an account id,
   * to share one catalogue between that account's keys). Derive it only from an authenticated
   * identity (the account the key was verified to belong to), never from a value a caller chooses:
   * clients with the same `modelCacheKey` share the catalogue and its fetch-failure state.
   */
  modelCacheKey?: string | undefined;
  /**
   * Custom `fetch` implementation (the TS counterpart of the Python SDK's injectable `http_client`).
   * Auth is sent per request, so one shared fetch/agent can serve many per-user clients.
   * Default: `globalThis.fetch`.
   */
  fetch?: FetchLike | undefined;
  /** Extra headers sent with every API request (never with result downloads). */
  defaultHeaders?: Record<string, string> | undefined;
  /** Logger for warnings (e.g. a failed model-catalogue fetch). Default: `console`. */
  logger?: Logger | undefined;
  /**
   * Called after every HTTP attempt that got a response, retries included (not for result
   * downloads). Never receives request headers. A throwing hook is logged and ignored.
   */
  onResponse?: ResponseHook | undefined;
  /**
   * Allow the client in a browser or web worker. Off by default: there the API key is visible to
   * anyone who can open DevTools. Only enable it when the end user supplies their own key (BYOK)
   * or for a local tool. Environment variables are never read in the browser.
   */
  dangerouslyAllowBrowser?: boolean | undefined;
}

/** Resolved, immutable client configuration. */
export interface ClientConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  /** Base URL of the OpenAI-compatible API (`client.chat`), without a trailing slash. */
  readonly oaiBaseUrl: string;
  readonly apiPrefix: string;
  readonly timeout: number;
  readonly maxRetries: number;
  readonly apiVersion: string;
  readonly fillModelDefaults: boolean;
  readonly maxRetryAfter: number;
  /** Resends of a POST / PUT / PATCH / DELETE refused with 429 (`undefined` = as many as `maxRetries`). */
  readonly postRateLimitRetries: number | undefined;
  readonly userAgent: string;
  readonly defaultHeaders: Readonly<Record<string, string>>;
  /**
   * Running in a browser or web worker: the `User-Agent` header is not sent (it would break the
   * API's CORS preflight) and environment variables are not read.
   */
  readonly browserLike: boolean;
}

const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

/** Parse a boolean env value: "0"/"false"/"no"/"off" disable, anything else enables. */
export function parseFlag(raw: string | undefined | null, defaultValue = true): boolean {
  if (raw == null || !raw.trim()) return defaultValue;
  return !FALSE_VALUES.has(raw.trim().toLowerCase());
}

/**
 * Read an environment variable when running where `process.env` exists (Node, Bun, Deno compat).
 * Always `undefined` in a browser or web worker (a bundler's `process.env` shim is ignored).
 */
export function readEnv(name: string): string | undefined {
  if (isBrowserLike()) return undefined;
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const value = proc?.env?.[name];
  return value === undefined || value === '' ? undefined : value;
}

/** Only deAPI API v2 is supported; anything else is a configuration error. */
export function checkApiVersion(value: string | undefined): string {
  const version = (value || API_VERSION).trim().toLowerCase();
  if (version !== API_VERSION) {
    throw new Error(
      `Unsupported API version ${JSON.stringify(value)}: this SDK supports deAPI API ${API_VERSION} only. ` +
        `Omit apiVersion / DEAPI_API_VERSION or set it to '${API_VERSION}'.`,
    );
  }
  return version;
}

function checkNonNegative(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative finite number (got ${value})`);
  }
  return value;
}

/** `baseUrl` must be an absolute http(s) URL; throws a clear `Error` otherwise. */
export function checkBaseUrl(value: string, name = 'baseUrl', example: string = DEFAULT_BASE_URL): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid ${name} ${JSON.stringify(value)}: expected an absolute URL such as ${example}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Invalid ${name} ${JSON.stringify(value)}: only http:// and https:// are supported`);
  }
  if (url.username || url.password) {
    throw new Error(`Invalid ${name}: credentials in the URL are not supported (the API key is sent as a header)`);
  }
  if (url.search || url.hash || /[?#]/.test(value)) {
    throw new Error(
      `Invalid ${name} ${JSON.stringify(value)}: it must not contain a query string or fragment ` +
        '(endpoint paths are appended to it)',
    );
  }
  return value;
}

/**
 * Resolve {@link ClientOptions} + environment into a {@link ClientConfig}.
 *
 * An omitted (`undefined`) `apiKey` falls back to `DEAPI_API_KEY`. An `apiKey` that is passed but
 * empty, blank or `null` throws instead: on a multi-tenant server a missing per-user key must never
 * silently become the server's own key (a deliberate difference from the Python SDK). An empty
 * `baseUrl` / `apiVersion` counts as unset, like in Python. The API key is a non-enumerable
 * property, so it does not show up when the config (or the client) is logged or serialised.
 */
export function resolveConfig(options: ClientOptions = {}): ClientConfig {
  const browserLike = isBrowserLike();
  if (browserLike && options.dangerouslyAllowBrowser !== true) {
    throw new Error(
      'DeapiClient refuses to run in a browser-like environment: an API key in frontend code is ' +
        'visible to anyone who can open DevTools. This is only acceptable when the end user supplies ' +
        'their own key (bring your own key) or for a local tool; then pass ' +
        '`new DeapiClient({ apiKey, dangerouslyAllowBrowser: true })`. Otherwise call the API from ' +
        'your server.',
    );
  }
  let apiKey: string;
  if (options.apiKey !== undefined) {
    apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
    if (!apiKey) {
      throw new Error(
        'apiKey was passed but is empty. Pass a non-empty API key, or omit apiKey to use the ' +
          'DEAPI_API_KEY environment variable (an empty apiKey never falls back to it).',
      );
    }
  } else {
    apiKey = (readEnv('DEAPI_API_KEY') ?? '').trim();
    if (!apiKey) {
      throw new Error('API key is required. Pass apiKey or set the DEAPI_API_KEY environment variable.');
    }
  }
  const baseUrl = checkBaseUrl(
    (options.baseUrl || readEnv('DEAPI_BASE_URL') || DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
  );
  const oaiBaseUrl = checkBaseUrl(
    (options.oaiBaseUrl || readEnv('DEAPI_OAI_BASE_URL') || DEFAULT_OAI_BASE_URL).trim().replace(/\/+$/, ''),
    'oaiBaseUrl',
    DEFAULT_OAI_BASE_URL,
  );
  const config = {
    baseUrl,
    oaiBaseUrl,
    apiPrefix: API_PREFIX,
    timeout: checkNonNegative('timeout', options.timeout ?? DEFAULT_TIMEOUT_MS),
    maxRetries: Math.floor(checkNonNegative('maxRetries', options.maxRetries ?? DEFAULT_MAX_RETRIES)),
    apiVersion: checkApiVersion(options.apiVersion || readEnv('DEAPI_API_VERSION')),
    fillModelDefaults: options.fillModelDefaults ?? parseFlag(readEnv('DEAPI_FILL_MODEL_DEFAULTS')),
    maxRetryAfter: checkNonNegative('maxRetryAfter', options.maxRetryAfter ?? DEFAULT_MAX_RETRY_AFTER_MS),
    postRateLimitRetries:
      options.postRateLimitRetries === undefined || options.postRateLimitRetries === null
        ? undefined
        : Math.floor(checkNonNegative('postRateLimitRetries', options.postRateLimitRetries)),
    userAgent: `deapi-sdk-ts/${VERSION}`,
    defaultHeaders: Object.freeze({ ...(options.defaultHeaders ?? {}) }),
    browserLike,
  };
  Object.defineProperty(config, 'apiKey', { value: apiKey, enumerable: false, writable: false });
  return Object.freeze(config) as ClientConfig;
}
