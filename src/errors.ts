/**
 * Longest error text the SDK builds from a response body (the message, {@link DeapiError.detail}).
 * A client-side bound, so an unexpected body (an HTML error page, a huge field list) cannot flood
 * logs or a caller's output.
 */
export const MAX_MESSAGE_LENGTH = 2000;

/** `text` cut to `limit` characters, ending in an ellipsis when it was longer. @internal */
export function clipMessage(text: string, limit: number = MAX_MESSAGE_LENGTH): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/**
 * `message` followed by each field error in `errors` (`{ field: [messages] }`):
 * `message [field: error; field: error]`. The text of {@link DeapiError.detail}; usable on an error
 * body from elsewhere (normalise it first, e.g. with the shape `ValidationError.errors` has). Messages
 * listed without a field name (key `_`) are listed as they are. It is just `message` when there are
 * no field errors, or only the one `message` already states. Cut to {@link MAX_MESSAGE_LENGTH}.
 */
export function formatErrorDetail(message: string, errors?: Record<string, readonly string[]> | null): string {
  const details: string[] = [];
  for (const [field, messages] of Object.entries(errors ?? {})) {
    for (const msg of messages) details.push(field === '_' ? msg : `${field}: ${msg}`);
  }
  if (details.length === 0 || (details.length === 1 && details[0]!.endsWith(message))) return clipMessage(message);
  return clipMessage(`${message} [${details.join('; ')}]`);
}

export interface DeapiErrorOptions {
  statusCode?: number | undefined;
  body?: Record<string, unknown> | undefined;
  /** Machine-readable error code sent by the API (e.g. `invalid_key`). */
  code?: string | undefined;
  /** Response headers of the failed HTTP request (e.g. `X-Request-Id`, rate-limit headers). */
  headers?: Headers | undefined;
  cause?: unknown;
}

/** Base class for every error thrown by the SDK. */
export class DeapiError extends Error {
  readonly statusCode: number | undefined;
  readonly body: Record<string, unknown> | undefined;
  /** Machine-readable error code from the API (`code` field), or `undefined`. */
  readonly code: string | undefined;
  /** Response headers of the failed HTTP request, when the error came from one. */
  readonly headers: Headers | undefined;

  constructor(message: string, options: DeapiErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.statusCode = options.statusCode;
    this.body = options.body;
    this.headers = options.headers;
    let code = options.code;
    if (code === undefined && options.body && typeof options.body.code === 'string') {
      code = options.body.code;
    }
    this.code = code;
  }

  /**
   * `message` followed by every field error the API listed, for showing to a person or an LLM:
   * `message [field: error; field: error]`. The API's own 422 message repeats only the first field
   * error ("... (and 1 more error)"), and some answers carry a generic message, so the cause is in
   * the field errors. It is just `message` when the body lists none (or only the one `message`
   * already states). `message` itself is unchanged. See {@link formatErrorDetail}.
   */
  get detail(): string {
    const own = (this as { errors?: unknown }).errors;
    const errors =
      own && typeof own === 'object' && Object.keys(own).length > 0
        ? (own as Record<string, string[]>)
        : normalizeValidationErrors(this.body?.errors);
    return formatErrorDetail(this.message, errors);
  }
}

/** 401 — Missing, invalid, expired or revoked API key (see `code`). */
export class AuthenticationError extends DeapiError {}

/** 402 — Payment required (the API key's spend limit). */
export class PaymentRequiredError extends DeapiError {}

export interface KeyLimitExceededOptions extends DeapiErrorOptions {
  limit?: number | undefined;
  used?: number | undefined;
  remaining?: number | undefined;
  resetsAt?: string | undefined;
}

/**
 * 402 `key_limit_exceeded` — the API key's spend limit is used up.
 * This is the per-key limit, not the account balance (see {@link InsufficientBalanceError}).
 */
export class KeyLimitExceededError extends PaymentRequiredError {
  readonly limit: number | undefined;
  readonly used: number | undefined;
  readonly remaining: number | undefined;
  /** Raw value from the API (ISO datetime string) or `undefined`. */
  readonly resetsAt: string | undefined;

  constructor(message: string, options: KeyLimitExceededOptions = {}) {
    super(message, { statusCode: 402, ...options });
    this.limit = options.limit;
    this.used = options.used;
    this.remaining = options.remaining;
    this.resetsAt = options.resetsAt;
  }
}

/** 403 — The request is forbidden. Inspect `code` for the reason. */
export class PermissionDeniedError extends DeapiError {}

/** 403 without a code — account suspended. */
export class AccountSuspendedError extends PermissionDeniedError {}

/** 403 `ip_not_allowed` — caller IP is outside the API key's IP allowlist. */
export class IpNotAllowedError extends PermissionDeniedError {}

/** 403 `insufficient_permissions` — the key's role cannot call this (admin-only) endpoint. */
export class InsufficientPermissionsError extends PermissionDeniedError {}

/** 404 — Resource not found. */
export class NotFoundError extends DeapiError {}

export interface ModelRetiredErrorOptions extends DeapiErrorOptions {
  retiredAt?: string | undefined;
  replacement?: string | null | undefined;
}

/**
 * 410 `model_retired`: the request named a retired model. Nothing was created and nothing was
 * charged. `replacement` is the active model to use instead (`null` when there is none);
 * `retiredAt` is the retirement date (`YYYY-MM-DD`). The message is the server's.
 */
export class ModelRetiredError extends DeapiError {
  readonly retiredAt: string | undefined;
  readonly replacement: string | null;

  constructor(message: string, options: ModelRetiredErrorOptions = {}) {
    super(message, { statusCode: 410, ...options });
    this.retiredAt = options.retiredAt;
    this.replacement = options.replacement ?? null;
  }
}

/** 413 — Uploaded payload exceeds the size limit. */
export class PayloadTooLargeError extends DeapiError {}

/** Normalize the API's `errors` field into `{ field: [messages] }`. */
export function normalizeValidationErrors(errors: unknown): Record<string, string[]> {
  if (errors && typeof errors === 'object' && !Array.isArray(errors)) {
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(errors as Record<string, unknown>)) {
      out[String(k)] = Array.isArray(v) ? v.map((m) => String(m)) : [String(v)];
    }
    return out;
  }
  if (Array.isArray(errors) && errors.length > 0) {
    return { _: errors.map((m) => String(m)) };
  }
  return {};
}

export interface ValidationErrorOptions extends DeapiErrorOptions {
  errors?: unknown;
}

/** 422 — Request validation failed. `errors` maps field name to messages. */
export class ValidationError extends DeapiError {
  readonly errors: Record<string, string[]>;

  constructor(message: string, options: ValidationErrorOptions = {}) {
    super(message, { statusCode: 422, ...options });
    this.errors = normalizeValidationErrors(options.errors);
  }
}

/** 422 `insufficient_balance` — not enough credits on the account. */
export class InsufficientBalanceError extends ValidationError {}

/** 422 `active_key_limit_reached` — would exceed the maximum number of active API keys. */
export class ActiveKeyLimitReachedError extends ValidationError {}

export interface RateLimitErrorOptions extends DeapiErrorOptions {
  /** Seconds from the `Retry-After` header (0 when absent). */
  retryAfter?: number;
  /** Value of the `X-RateLimit-Type` header ('' when absent). */
  limitType?: string;
}

/** Marks errors that mean "this feature is not available" (for this account or request). */
const FEATURE_UNAVAILABLE = Symbol.for('deapi.featureUnavailable');

/** Features whose "not available" errors are flagged. */
export type LimitedFeature = 'sync_transcription' | 'web';

/**
 * Flag `err` as "`feature` is not available".
 * @internal
 */
export function markFeatureUnavailable<T extends DeapiError>(err: T, feature: LimitedFeature): T {
  Object.defineProperty(err, FEATURE_UNAVAILABLE, { value: feature, enumerable: false, configurable: true });
  return err;
}

function unavailableFeature(err: unknown): unknown {
  return err instanceof DeapiError ? (err as unknown as Record<symbol, unknown>)[FEATURE_UNAVAILABLE] : undefined;
}

/**
 * True when an error thrown by `client.web` (search, contents or their price quotes) means web
 * search is not available for this account (a 404). Web search is in limited availability;
 * accounts without access get a 404. The error stays a {@link NotFoundError}; errors from other
 * methods never match.
 */
export function isWebUnavailable(err: unknown): boolean {
  return unavailableFeature(err) === 'web';
}

/**
 * True when an error thrown by `transcribeSync()` / `transcribeSyncPrice()` means fast
 * (synchronous) transcription is not available for this request: a 404, or a 422 on `model`.
 * Fall back to the async `transcription.create()` in that case.
 *
 * The error itself stays a {@link NotFoundError} / {@link ValidationError}, so existing handlers
 * keep working. Errors from other methods never match.
 */
export function isSyncTranscriptionUnavailable(err: unknown): boolean {
  return unavailableFeature(err) === 'sync_transcription';
}

/** 429 — Rate limited. `retryAfter` is in **seconds**, as sent by the server. */
export class RateLimitError extends DeapiError {
  readonly retryAfter: number;
  readonly limitType: string;

  constructor(message: string, options: RateLimitErrorOptions = {}) {
    super(message, { statusCode: 429, ...options });
    this.retryAfter = options.retryAfter ?? 0;
    this.limitType = options.limitType ?? '';
  }
}

/** 5xx — Server-side error. */
export class ServerError extends DeapiError {}

export interface JobTimeoutErrorOptions extends DeapiErrorOptions {
  requestId?: string | undefined;
}

/** Polling timeout — the job did not complete within `maxWait`. It keeps running on the server. */
export class JobTimeoutError extends DeapiError {
  readonly requestId: string | undefined;

  constructor(message: string, options: JobTimeoutErrorOptions = {}) {
    super(message, options);
    this.requestId = options.requestId;
  }
}

export interface NetworkErrorOptions extends DeapiErrorOptions {
  /** True when the connection was never established, so the request provably never reached the server. */
  neverSent?: boolean;
}

/** Network connectivity error (DNS, refused connection, reset, timeout, ...). */
export class NetworkError extends DeapiError {
  readonly neverSent: boolean;

  constructor(message: string, options: NetworkErrorOptions = {}) {
    super(message, options);
    this.neverSent = options.neverSent ?? false;
  }
}

export interface RealtimeErrorOptions extends DeapiErrorOptions {
  closeCode?: number | undefined;
}

/**
 * Fatal real-time (WebSocket) failure that reconnecting cannot fix, e.g. the server rejecting
 * the channel authorization (a `clientId` that does not belong to the API key) or closing the
 * connection with a "do not reconnect" code. `closeCode` is the WebSocket close code, if any.
 */
export class RealtimeError extends DeapiError {
  readonly closeCode: number | undefined;

  constructor(message: string, options: RealtimeErrorOptions = {}) {
    super(message, options);
    this.closeCode = options.closeCode;
  }
}
