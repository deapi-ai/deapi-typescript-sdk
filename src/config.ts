import { API_PREFIX, API_VERSION, DEFAULT_BASE_URL } from './constants.js';
import { VERSION } from './version.js';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 3;
/**
 * Upper bound on how long the SDK actually sleeps for a 429 `Retry-After`, whatever the server
 * sends. The true value is still carried on the thrown {@link RateLimitError}.
 */
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

/** `fetch`-compatible function. Inject your own (proxy, keep-alive agent, logging, tests...). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Minimal logger. Defaults to `console`; pass `{ warn() {}, debug() {} }` to silence the SDK. */
export interface Logger {
  warn(message: string, ...args: unknown[]): void;
  debug?(message: string, ...args: unknown[]): void;
}

/** Options accepted by {@link DeapiClient}. Every option is optional; the environment fills the rest. */
export interface ClientOptions {
  /** API key (`sk-dp-<id>-<secret>`). Default: `DEAPI_API_KEY`. */
  apiKey?: string | undefined;
  /** API origin. Default: `DEAPI_BASE_URL` or `https://api.deapi.ai`. */
  baseUrl?: string | undefined;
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
  /** Cap on a 429 `Retry-After` sleep, in **milliseconds**. Default: 60 000. */
  maxRetryAfter?: number | undefined;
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
}

/** Resolved, immutable client configuration. */
export interface ClientConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly apiPrefix: string;
  readonly timeout: number;
  readonly maxRetries: number;
  readonly apiVersion: string;
  readonly fillModelDefaults: boolean;
  readonly maxRetryAfter: number;
  readonly userAgent: string;
  readonly defaultHeaders: Readonly<Record<string, string>>;
}

const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

/** Parse a boolean env value: "0"/"false"/"no"/"off" disable, anything else enables. */
export function parseFlag(raw: string | undefined | null, defaultValue = true): boolean {
  if (raw == null || !raw.trim()) return defaultValue;
  return !FALSE_VALUES.has(raw.trim().toLowerCase());
}

/** Read an environment variable when running where `process.env` exists (Node, Bun, Deno compat). */
export function readEnv(name: string): string | undefined {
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

/**
 * Resolve {@link ClientOptions} + environment into a {@link ClientConfig}.
 *
 * Like the Python SDK, an empty `apiKey` / `baseUrl` / `apiVersion` counts as unset and falls back
 * to the environment, then to the default. The API key is a non-enumerable property, so it does not
 * show up when the config (or the client) is logged or serialised.
 */
export function resolveConfig(options: ClientOptions = {}): ClientConfig {
  const apiKey = (options.apiKey || readEnv('DEAPI_API_KEY') || '').trim();
  if (!apiKey) {
    throw new Error('API key is required. Pass apiKey or set the DEAPI_API_KEY environment variable.');
  }
  const baseUrl = (options.baseUrl || readEnv('DEAPI_BASE_URL') || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const config = {
    baseUrl,
    apiPrefix: API_PREFIX,
    timeout: checkNonNegative('timeout', options.timeout ?? DEFAULT_TIMEOUT_MS),
    maxRetries: Math.floor(checkNonNegative('maxRetries', options.maxRetries ?? DEFAULT_MAX_RETRIES)),
    apiVersion: checkApiVersion(options.apiVersion || readEnv('DEAPI_API_VERSION')),
    fillModelDefaults: options.fillModelDefaults ?? parseFlag(readEnv('DEAPI_FILL_MODEL_DEFAULTS')),
    maxRetryAfter: checkNonNegative('maxRetryAfter', options.maxRetryAfter ?? DEFAULT_MAX_RETRY_AFTER_MS),
    userAgent: `deapi-sdk-ts/${VERSION}`,
    defaultHeaders: Object.freeze({ ...(options.defaultHeaders ?? {}) }),
  };
  Object.defineProperty(config, 'apiKey', { value: apiKey, enumerable: false, writable: false });
  return Object.freeze(config) as ClientConfig;
}
