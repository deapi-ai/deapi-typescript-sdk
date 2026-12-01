import { JobStatus } from './enums.js';
import { isPlainObject, toNumber } from '../utils.js';

export interface JobSubmission {
  request_id: string;
}

/** What the inline prompt booster did to the prompt (present only once the boost ran). */
export interface PromptBoost {
  prompt?: string | null;
  prompt_original?: string | null;
  negative_prompt?: string | null;
  negative_prompt_original?: string | null;
  [key: string]: unknown;
}

/** The status (and, when finished, the result) of a job: `GET /jobs/{request_id}`. */
export interface JobResult {
  status: JobStatus | (string & {});
  preview?: string | null;
  result_url?: string | null;
  results_alt_formats?: Record<string, unknown> | null;
  result?: string | null;
  /** Percentage 0–100, as the API reports it; `null` when the response has none. */
  progress?: number | null;
  // Failure surface (all null unless the job failed)
  /** `WORKER_TIMEOUT` | `WORKER_ERROR` | `PROCESSING_ERROR` */
  error_code?: string | null;
  error_reason?: string | null;
  retryable?: boolean | null;
  refunded?: boolean | null;
  failed_at?: string | null;
  /**
   * What the request cost, e.g. `{ amount: 0.01, is_estimated: false }`; present once the job is
   * terminal. A refunded request reports 0. Read it with {@link jobPrice}.
   */
  price?: Record<string, unknown> | number | null;
  metadata?: Record<string, unknown> | null;
  prompt_boosted?: boolean | null;
  prompt_boost?: PromptBoost | null;
  /** Not in the v2 spec (current responses omit it); kept for compatibility. */
  reference_labels?: unknown;
  [key: string]: unknown;
}

/**
 * A real-time job status update delivered over WebSocket (`request.status.updated`).
 * `status` is `processing` (repeated while `progress` grows) or `done`; failed jobs are usually
 * not announced over WebSocket. `progress` is a percentage (0–100).
 */
export interface JobStatusEvent {
  request_id: string;
  status: JobStatus | (string & {});
  progress?: number | null;
  preview?: string | null;
  result_url?: string | null;
  [key: string]: unknown;
}

/** A price quote. `price` may be absent when `estimate_basis` is `"unavailable"`. */
export interface PriceResult {
  price?: number | null;
  is_estimated?: boolean | null;
  /** `request_params` | `model_history` | `model_default` | `unavailable` (only on estimated quotes). */
  estimate_basis?: string | null;
  [key: string]: unknown;
}

export interface Balance {
  balance: number;
  [key: string]: unknown;
}

export interface PaginationLinks {
  first?: string | null;
  last?: string | null;
  prev?: string | null;
  next?: string | null;
  [key: string]: unknown;
}

export interface PaginationMeta {
  current_page?: number | null;
  from?: number | null;
  last_page?: number | null;
  per_page?: number | null;
  to?: number | null;
  total?: number | null;
  path?: string | null;
  links?: Array<Record<string, unknown>> | null;
  [key: string]: unknown;
}

/** A model from the catalogue (`GET /models`). */
export interface ModelInfo {
  name: string;
  slug: string;
  inference_types: string[];
  /** `standard_model` | `test_model` */
  status?: string | null;
  tags: string[];
  info?: Record<string, unknown> | null;
  loras?: Array<Record<string, unknown>> | null;
  languages?: Array<Record<string, unknown>> | null;
  /** `info.limits` (resolution, duration, steps, ...) or `{}`. Non-enumerable, computed. */
  readonly limits: Record<string, unknown>;
  /** `info.features` (feature flags such as `supports_steps`) or `{}`. Non-enumerable, computed. */
  readonly features: Record<string, unknown>;
  /** `info.defaults` (default parameter values) or `{}`. Non-enumerable, computed. */
  readonly defaults: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ModelsResponse {
  data: ModelInfo[];
  links?: PaginationLinks | null;
  meta?: PaginationMeta | null;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Parsers: light runtime validation of API responses (the TS counterpart of the pydantic models).
// ---------------------------------------------------------------------------

/** The value as an object, or a `TypeError` naming `what`. @internal */
export function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new TypeError(`Invalid ${what}: expected an object, got ${value === null ? 'null' : typeof value}`);
  }
  return value;
}

/**
 * Coerce the numeric fields `keys` of `obj` in place (pydantic's lax `float` / `int`): numeric
 * strings become numbers, an unusable value becomes `null`; absent and `null` fields are kept.
 * @internal
 */
export function coerceNumbers(obj: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of keys) {
    const v = obj[key];
    if (v !== undefined && v !== null) obj[key] = toNumber(v) ?? null;
  }
}

/** The value when it is an object, else `null` (PHP sends `[]` for empty objects). @internal */
export function objectOrNull<T = Record<string, unknown>>(value: unknown): T | null {
  return isPlainObject(value) ? (value as T) : null;
}

/**
 * Validate a job status. `status` is one of the API's values (`pending`, `processing`, `done`,
 * `error`); `failed` (not sent by the current API) is read as `error`, so a payload that uses it
 * still ends a wait as a failure. Any other value is kept as it is (and is not terminal).
 * `progress` is `null` when the response has none (the API sends `0` for a job that has not
 * reported progress yet).
 */
export function parseJobResult(value: unknown): JobResult {
  const obj = asRecord(value, 'job result');
  if (typeof obj.status !== 'string') throw new TypeError('Invalid job result: missing status');
  const status = obj.status.trim().toLowerCase() === 'failed' ? JobStatus.ERROR : obj.status;
  const progress = obj.progress === undefined || obj.progress === null ? null : (toNumber(obj.progress) ?? null);
  return { ...obj, status, progress } as JobResult;
}

/** The cost of a finished job, normalized from {@link JobResult.price}. */
export interface JobCost {
  /** USD charged (0 for a refunded request). */
  amount: number;
  /** `true` while the charge is still the submission-time estimate (`null` when not reported). */
  is_estimated: boolean | null;
}

/**
 * The final cost of a job from its status (`job.wait()` / `jobs.status()`): `{ amount,
 * is_estimated }`, or `undefined` while the job is still running or when the API sent no price.
 *
 * Use it rather than the price quote for accounting: some jobs are billed by what they actually
 * produced (text-to-music is charged for the generated length, which can be shorter than the
 * requested `duration`), and a refunded job reports 0.
 */
export function jobPrice(result: Pick<JobResult, 'price'>): JobCost | undefined {
  const price = result.price;
  if (price === undefined || price === null) return undefined;
  if (typeof price === 'number' || typeof price === 'string') {
    const amount = toNumber(price);
    return amount === undefined ? undefined : { amount, is_estimated: null };
  }
  if (!isPlainObject(price)) return undefined;
  const amount = toNumber(price.amount);
  if (amount === undefined) return undefined;
  return { amount, is_estimated: typeof price.is_estimated === 'boolean' ? price.is_estimated : null };
}

export function parseJobStatusEvent(value: unknown): JobStatusEvent {
  const obj = asRecord(value, 'job status event');
  const requestId = obj.request_id;
  if (typeof requestId !== 'string' && typeof requestId !== 'number') {
    throw new TypeError('Invalid job status event: missing request_id');
  }
  if (typeof obj.status !== 'string') throw new TypeError('Invalid job status event: missing status');
  let progress: number | null | undefined;
  if (obj.progress === undefined) progress = undefined;
  else if (obj.progress === null) progress = null;
  else progress = toNumber(obj.progress) ?? null;
  const out: JobStatusEvent = { ...obj, request_id: String(requestId), status: obj.status };
  if (progress !== undefined) out.progress = progress;
  return out;
}

export function parsePriceResult(value: unknown): PriceResult {
  const obj = asRecord(value, 'price result');
  const out: PriceResult = { ...obj };
  if (obj.price !== undefined && obj.price !== null) out.price = toNumber(obj.price) ?? null;
  return out;
}

export function parseBalance(value: unknown): Balance {
  const obj = asRecord(value, 'balance');
  const balance = toNumber(obj.balance);
  if (balance === undefined) throw new TypeError('Invalid balance: missing balance');
  return { ...obj, balance };
}

function section(info: Record<string, unknown> | null | undefined, key: string): Record<string, unknown> {
  const s = info?.[key];
  return isPlainObject(s) ? s : {};
}

export function parseModelInfo(value: unknown): ModelInfo {
  const obj = asRecord(value, 'model');
  if (typeof obj.slug !== 'string') throw new TypeError('Invalid model: missing slug');
  let info = obj.info;
  // PHP/Laravel returns empty objects as [] instead of {}.
  if (Array.isArray(info)) info = info.length === 0 ? {} : null;
  if (info !== undefined && info !== null && !isPlainObject(info)) info = null;
  const model = {
    ...obj,
    name: typeof obj.name === 'string' ? obj.name : obj.slug,
    slug: obj.slug,
    inference_types: Array.isArray(obj.inference_types) ? obj.inference_types.map(String) : [],
    tags: Array.isArray(obj.tags) ? obj.tags.map(String) : [],
    info: info as Record<string, unknown> | null | undefined,
  } as Record<string, unknown>;
  Object.defineProperties(model, {
    limits: { get: () => section(model.info as Record<string, unknown> | null, 'limits'), enumerable: false },
    features: { get: () => section(model.info as Record<string, unknown> | null, 'features'), enumerable: false },
    defaults: { get: () => section(model.info as Record<string, unknown> | null, 'defaults'), enumerable: false },
  });
  return model as unknown as ModelInfo;
}

export function parseModelsResponse(value: unknown): ModelsResponse {
  const obj = asRecord(value, 'models response');
  const data = Array.isArray(obj.data) ? obj.data.map(parseModelInfo) : [];
  // PHP may send [] for empty objects; anything non-object is dropped.
  return {
    ...obj,
    data,
    links: isPlainObject(obj.links) ? (obj.links as PaginationLinks) : null,
    meta: isPlainObject(obj.meta) ? (obj.meta as PaginationMeta) : null,
  };
}
