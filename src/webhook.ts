/**
 * Webhook signature verification for deAPI webhook events.
 *
 * `verifySignatureAsync()` / `constructEventAsync()` use WebCrypto and run everywhere (Node.js,
 * Deno, Bun, edge workers, browsers). The synchronous `verifySignature()` / `constructEvent()`
 * (Python SDK parity) need Node.js's crypto module, loaded without a static import.
 */

import { DeapiError } from './errors.js';
import { getBuiltinModule } from './runtime.js';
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
 * fields. On `job.completed` the price may still be an estimate (`is_estimated`). A failed job
 * that is refunded is refunded before `job.failed` is sent, so that event's `refunded` and `price`
 * (0 when refunded) are final.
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
  /** `job.completed` and `job.failed` (final on `job.failed`: 0 when refunded). */
  price?: JobPrice | null;
  // Failure details (job.failed only)
  failed_at?: string | null;
  /** `WORKER_TIMEOUT` | `WORKER_ERROR` | `PROCESSING_ERROR` */
  error_code?: string | null;
  /** e.g. `SOURCE_PRIVATE`, `TIMEOUT`, `CAPACITY_UNAVAILABLE` (open list). */
  error_reason?: string | null;
  retryable?: boolean | null;
  /** The charge was returned. Final: refunds happen before `job.failed` is sent. */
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

const utf8 = new TextEncoder();

function payloadBytes(payload: WebhookPayload): Uint8Array {
  if (typeof payload === 'string') return utf8.encode(payload);
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
}

function checkTimestamp(timestamp: string, tolerance: number): void {
  if (tolerance <= 0) return;
  if (typeof timestamp !== 'string' || !/^\s*[+-]?\d+\s*$/.test(timestamp)) {
    throw new InvalidSignatureError('Invalid timestamp format');
  }
  const ts = Number(timestamp.trim());
  const age = Math.abs(Date.now() - ts * 1000);
  if (age > tolerance) {
    throw new InvalidSignatureError(`Timestamp too old: ${Math.trunc(age)} ms exceeds tolerance of ${tolerance} ms`);
  }
}

/** The signed message: `"{timestamp}." + payload bytes`. */
function signedBytes(timestamp: string, payload: WebhookPayload): Uint8Array<ArrayBuffer> {
  const prefix = utf8.encode(`${timestamp}.`);
  const body = payloadBytes(payload);
  const out = new Uint8Array(prefix.byteLength + body.byteLength);
  out.set(prefix, 0);
  out.set(body, prefix.byteLength);
  return out;
}

/** Constant-time comparison of two byte strings (length is not secret: it is fixed for valid signatures). */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

function givenSignature(signature: unknown): Uint8Array {
  return utf8.encode(typeof signature === 'string' ? signature : '');
}

interface NodeCrypto {
  createHmac(algorithm: string, key: Uint8Array): { update(data: Uint8Array): { digest(enc: 'hex'): string } };
  timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}

function nodeCrypto(fn: string): NodeCrypto {
  const crypto = getBuiltinModule<NodeCrypto>('crypto');
  if (!crypto) {
    throw new Error(
      `${fn}() needs the Node.js crypto module (Node.js 20.16+, Bun or Deno), which is not available ` +
        `in this runtime. Use the WebCrypto variant ${fn}Async() instead: it works everywhere.`,
    );
  }
  return crypto;
}

/**
 * Verify a webhook signature: `sha256=` + hex HMAC-SHA256 of `"{timestamp}.{payload}"` keyed with
 * the secret, compared in constant time. Synchronous (Python SDK parity); needs Node.js's crypto
 * module (Node.js 20.16+, Bun, Deno). Use {@link verifySignatureAsync} on edge runtimes and in
 * browsers.
 *
 * @throws {@link InvalidSignatureError} if the signature is invalid or the timestamp is too old.
 */
export function verifySignature(options: VerifySignatureOptions): void {
  const { payload, signature, timestamp, secret, tolerance = 300_000 } = options;
  const crypto = nodeCrypto('verifySignature');
  checkTimestamp(timestamp, tolerance);
  const expected = crypto.createHmac('sha256', utf8.encode(secret)).update(signedBytes(timestamp, payload)).digest('hex');
  const expectedSig = utf8.encode(`sha256=${expected}`);
  const given = givenSignature(signature);
  if (given.byteLength !== expectedSig.byteLength || !crypto.timingSafeEqual(expectedSig, given)) {
    throw new InvalidSignatureError();
  }
}

/**
 * {@link verifySignature} with WebCrypto (`crypto.subtle`): works on Node.js, Deno, Bun, edge
 * workers and in browsers.
 *
 * @throws {@link InvalidSignatureError} if the signature is invalid or the timestamp is too old.
 */
export async function verifySignatureAsync(options: VerifySignatureOptions): Promise<void> {
  const { payload, signature, timestamp, secret, tolerance = 300_000 } = options;
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (!subtle) throw new Error('verifySignatureAsync() needs WebCrypto (globalThis.crypto.subtle)');
  checkTimestamp(timestamp, tolerance);
  // WebCrypto refuses an empty HMAC key; HMAC zero-pads short keys, so one zero byte is equivalent.
  const keyBytes: Uint8Array<ArrayBuffer> = secret ? new Uint8Array(utf8.encode(secret)) : new Uint8Array(1);
  const key = await subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await subtle.sign('HMAC', key, signedBytes(timestamp, payload));
  if (!constantTimeEqual(utf8.encode(`sha256=${toHex(mac)}`), givenSignature(signature))) {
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
  return parseWebhookEvent(JSON.parse(payloadText(options.payload)));
}

/**
 * {@link constructEvent} with WebCrypto: works on Node.js, Deno, Bun, edge workers and in browsers.
 *
 * @example
 * // Cloudflare Workers / Next.js route handler / Deno / Bun
 * const event = await constructEventAsync({
 *   payload: await request.text(),
 *   signature: request.headers.get('X-DeAPI-Signature') ?? '',
 *   timestamp: request.headers.get('X-DeAPI-Timestamp') ?? '',
 *   secret: env.DEAPI_WEBHOOK_SECRET,
 * });
 *
 * @throws {@link InvalidSignatureError} if the signature is invalid or the timestamp is stale.
 */
export async function constructEventAsync(options: VerifySignatureOptions): Promise<WebhookEvent> {
  await verifySignatureAsync(options);
  return parseWebhookEvent(JSON.parse(payloadText(options.payload)));
}

function payloadText(payload: WebhookPayload): string {
  return typeof payload === 'string' ? payload : new TextDecoder().decode(payloadBytes(payload));
}
