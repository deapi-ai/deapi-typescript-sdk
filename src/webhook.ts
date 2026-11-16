/** Webhook signature verification for DeAPI webhook events. */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { DeapiError } from './errors.js';
import { isPlainObject, toNumber } from './utils.js';

/** Cost of a job: `amount` and whether it is still an estimate. */
export interface JobPrice {
  amount: number;
  is_estimated: boolean;
  [key: string]: unknown;
}

/**
 * Data payload from a webhook event.
 *
 * `job.processing` sets `started_at`; `job.completed` sets `completed_at`, `result_url`,
 * `processing_time_ms` and `price`; `job.failed` sets `failed_at`, `price` and the failure
 * fields. On `job.completed` the price may still be an estimate (`is_estimated`); for the final
 * amount and refund state of a failed job, read the job status endpoint
 * (`client.jobs.status(request_id)`).
 *
 * `error_reason` is an open list: treat a value you do not recognise as `PROCESSING_FAILED`, and
 * branch on `retryable` to decide whether to resubmit.
 */
export interface WebhookEventData {
  job_request_id: string;
  status: string;
  previous_status?: string | null;
  job_type?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  result_url?: string | null;
  processing_time_ms?: number | null;
  /** `job.completed` and `job.failed`. */
  price?: JobPrice | null;
  // Failure details (job.failed only)
  failed_at?: string | null;
  /** `WORKER_TIMEOUT` | `WORKER_ERROR` | `PROCESSING_ERROR` */
  error_code?: string | null;
  /** e.g. `SOURCE_PRIVATE`, `TIMEOUT`, `CAPACITY_UNAVAILABLE` (open list). */
  error_reason?: string | null;
  retryable?: boolean | null;
  refunded?: boolean | null;
  [key: string]: unknown;
}

/** Parsed and verified webhook event. */
export interface WebhookEvent {
  event: string;
  delivery_id: string;
  timestamp: string;
  data: WebhookEventData;
  /** Alias for `event` (e.g. `'job.completed'`). Non-enumerable. */
  readonly type: string;
}

/** Thrown when webhook signature verification fails. */
export class InvalidSignatureError extends DeapiError {
  constructor(message = 'Invalid webhook signature') {
    super(message);
  }
}

/** Raw request body: the exact bytes received (a `Buffer` / `Uint8Array` / `ArrayBuffer`) or a string. */
export type WebhookPayload = string | Uint8Array | ArrayBuffer;

export interface VerifySignatureOptions {
  /** Raw request body. Verify the bytes as received, before any JSON parsing. */
  payload: WebhookPayload;
  /** Value of the `X-DeAPI-Signature` header (e.g. `"sha256=abcdef..."`). */
  signature: string;
  /** Value of the `X-DeAPI-Timestamp` header (unix timestamp in seconds, as a string). */
  timestamp: string;
  /** Your webhook signing secret. */
  secret: string;
  /** Maximum age of the timestamp in **milliseconds** before rejecting. Default 300 000 (5 min); 0 disables the check. */
  tolerance?: number;
}

function payloadBytes(payload: WebhookPayload): Buffer {
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  if (payload instanceof ArrayBuffer) return Buffer.from(payload);
  return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
}

/**
 * Verify a webhook signature: `sha256=` + hex HMAC-SHA256 of `"{timestamp}.{payload}"` keyed with
 * the secret, compared in constant time.
 *
 * @throws {@link InvalidSignatureError} if the signature is invalid or the timestamp is too old.
 */
export function verifySignature(options: VerifySignatureOptions): void {
  const { payload, signature, timestamp, secret, tolerance = 300_000 } = options;
  if (tolerance > 0) {
    if (typeof timestamp !== 'string' || !/^\s*[+-]?\d+\s*$/.test(timestamp)) {
      throw new InvalidSignatureError('Invalid timestamp format');
    }
    const ts = Number(timestamp.trim());
    const age = Math.abs(Date.now() - ts * 1000);
    if (age > tolerance) {
      throw new InvalidSignatureError(`Timestamp too old: ${Math.trunc(age)} ms exceeds tolerance of ${tolerance} ms`);
    }
  }

  const expected = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(Buffer.from(`${timestamp}.`, 'utf8'))
    .update(payloadBytes(payload))
    .digest('hex');
  const expectedSig = Buffer.from(`sha256=${expected}`, 'utf8');
  const given = Buffer.from(typeof signature === 'string' ? signature : '', 'utf8');
  if (given.length !== expectedSig.length || !timingSafeEqual(expectedSig, given)) {
    throw new InvalidSignatureError();
  }
}

function optionalString(obj: Record<string, unknown>, key: string, what: string): void {
  const value = obj[key];
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new TypeError(`Invalid ${what}: ${key} must be a string`);
  }
}

function optionalBoolean(obj: Record<string, unknown>, key: string, what: string): void {
  const value = obj[key];
  if (value !== undefined && value !== null && typeof value !== 'boolean') {
    throw new TypeError(`Invalid ${what}: ${key} must be a boolean`);
  }
}

function parseJobPrice(value: unknown): JobPrice {
  if (!isPlainObject(value)) throw new TypeError('Invalid webhook price: expected an object');
  const amount = toNumber(value.amount);
  if (amount === undefined) throw new TypeError('Invalid webhook price: missing amount');
  if (typeof value.is_estimated !== 'boolean') throw new TypeError('Invalid webhook price: missing is_estimated');
  return { ...value, amount, is_estimated: value.is_estimated };
}

function parseWebhookEventData(value: unknown): WebhookEventData {
  const what = 'webhook event data';
  if (!isPlainObject(value)) throw new TypeError(`Invalid ${what}: expected an object`);
  if (typeof value.job_request_id !== 'string') throw new TypeError(`Invalid ${what}: missing job_request_id`);
  if (typeof value.status !== 'string') throw new TypeError(`Invalid ${what}: missing status`);
  for (const key of [
    'previous_status',
    'job_type',
    'started_at',
    'completed_at',
    'result_url',
    'failed_at',
    'error_code',
    'error_reason',
  ]) {
    optionalString(value, key, what);
  }
  optionalBoolean(value, 'retryable', what);
  optionalBoolean(value, 'refunded', what);
  const out: WebhookEventData = { ...value, job_request_id: value.job_request_id, status: value.status };
  if (value.processing_time_ms !== undefined && value.processing_time_ms !== null) {
    const ms = toNumber(value.processing_time_ms);
    if (ms === undefined || !Number.isInteger(ms)) {
      throw new TypeError(`Invalid ${what}: processing_time_ms must be an integer`);
    }
    out.processing_time_ms = ms;
  }
  if (value.price !== undefined && value.price !== null) out.price = parseJobPrice(value.price);
  return out;
}

/** Validate a decoded webhook body (already verified) into a {@link WebhookEvent}. Throws `TypeError` when malformed. */
export function parseWebhookEvent(value: unknown): WebhookEvent {
  const what = 'webhook event';
  if (!isPlainObject(value)) throw new TypeError(`Invalid ${what}: expected an object`);
  for (const key of ['event', 'delivery_id', 'timestamp']) {
    if (typeof value[key] !== 'string') throw new TypeError(`Invalid ${what}: missing ${key}`);
  }
  const event = {
    ...value,
    event: value.event as string,
    delivery_id: value.delivery_id as string,
    timestamp: value.timestamp as string,
    data: parseWebhookEventData(value.data),
  };
  Object.defineProperty(event, 'type', { get: () => event.event, enumerable: false });
  return event as WebhookEvent;
}

/**
 * Verify the signature and parse the webhook payload into a {@link WebhookEvent}.
 *
 * @example
 * // Express: app.post('/webhook', express.raw({ type: 'application/json' }), handler)
 * const event = constructEvent({
 *   payload: req.body, // the raw Buffer
 *   signature: req.get('X-DeAPI-Signature') ?? '',
 *   timestamp: req.get('X-DeAPI-Timestamp') ?? '',
 *   secret: process.env.DEAPI_WEBHOOK_SECRET!,
 * });
 * if (event.type === 'job.completed') console.log(event.data.result_url);
 *
 * @throws {@link InvalidSignatureError} if the signature is invalid or the timestamp is stale.
 */
export function constructEvent(options: VerifySignatureOptions): WebhookEvent {
  verifySignature(options);
  const { payload } = options;
  const text = typeof payload === 'string' ? payload : payloadBytes(payload).toString('utf8');
  return parseWebhookEvent(JSON.parse(text));
}
