import type { WebhookParams } from '../payload.js';
import { isPlainObject, toNumber } from '../utils.js';

// ---------------------------------------------------------------------------
// Request parameter models (wire names). The resource methods extend these with file inputs.
// ---------------------------------------------------------------------------

/** Text-to-video (`POST /videos/generations`) parameters. */
export interface Text2VideoParams extends WebhookParams {
  prompt: string;
  model: string;
  width?: number | undefined;
  height?: number | undefined;
  steps?: number | undefined;
  seed?: number | undefined;
  frames?: number | undefined;
  fps?: number | undefined;
  negative_prompt?: string | undefined;
  guidance?: number | undefined;
  /** Rewrite the prompt server-side (needs a prompt-booster guide for the model). */
  enhance_prompt?: boolean | undefined;
}

/** Image-to-video (`POST /videos/animations`) form fields (files excluded). */
export interface Img2VideoParams extends WebhookParams {
  prompt: string;
  model: string;
  seed?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  frames?: number | undefined;
  fps?: number | undefined;
  negative_prompt?: string | undefined;
  guidance?: number | undefined;
  steps?: number | undefined;
  /** Rewrite the prompt server-side (needs a prompt-booster guide for the model). */
  enhance_prompt?: boolean | undefined;
}

/** Audio-to-video (`POST /videos/audio-syncs`) form fields (files excluded). */
export interface Aud2VideoParams extends WebhookParams {
  prompt: string;
  model: string;
  width?: number | undefined;
  height?: number | undefined;
  seed?: number | undefined;
  frames?: number | undefined;
  fps?: number | undefined;
  negative_prompt?: string | undefined;
  guidance?: number | undefined;
  steps?: number | undefined;
}

// ---------------------------------------------------------------------------
// Video description result
// ---------------------------------------------------------------------------

/** One timestamped on-screen event (`start` / `end` in seconds, as the API sends them). */
export interface VideoEvent {
  /** Start of the event, in seconds. */
  start: number;
  /** End of the event, in seconds. */
  end: number;
  description: string;
  /**
   * Boolean flag or count of merged events, as sent by the API (the spec does not define it).
   * Kept as received; a numeric string becomes a number and a boolean word (`'true'`, `'no'`, ...)
   * a boolean.
   */
  merged?: boolean | number | null;
  edge_distance?: number | null;
  [key: string]: unknown;
}

/** Result of a video description job: `events`, `scenes` and source `meta`. */
export interface VideoDescription {
  events: VideoEvent[];
  scenes: unknown[];
  meta: Record<string, unknown>;
  [key: string]: unknown;
}

/** Lenient float (pydantic lax mode): numbers, numeric strings and booleans. */
function laxFloat(value: unknown): number | undefined {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return toNumber(value);
}

const TRUE_STRINGS = new Set(['true', 'yes', 'on', 't', 'y']);
const FALSE_STRINGS = new Set(['false', 'no', 'off', 'f', 'n']);

/**
 * `merged`: a boolean flag or a non-negative count of merged events. A superset of the Python SDK
 * (`bool | None`, pydantic lax mode): numeric strings become numbers, and the lax boolean words
 * (`true`/`false`, `yes`/`no`, `on`/`off`, `t`/`f`, `y`/`n`, any case) become booleans.
 */
function parseMerged(value: unknown): boolean | number | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const n = toNumber(value);
  if (n !== undefined) return n >= 0 ? n : undefined;
  const word = value.trim().toLowerCase();
  if (TRUE_STRINGS.has(word)) return true;
  if (FALSE_STRINGS.has(word)) return false;
  return undefined;
}

function parseVideoEvent(value: unknown, index: number): VideoEvent {
  const where = `video description events[${index}]`;
  if (!isPlainObject(value)) throw new TypeError(`Invalid ${where}: expected an object`);
  const start = laxFloat(value.start);
  if (start === undefined) throw new TypeError(`Invalid ${where}: 'start' must be a number`);
  const end = laxFloat(value.end);
  if (end === undefined) throw new TypeError(`Invalid ${where}: 'end' must be a number`);
  if (typeof value.description !== 'string') {
    throw new TypeError(`Invalid ${where}: 'description' must be a string`);
  }
  const out: VideoEvent = { ...value, start, end, description: value.description };
  if (value.merged !== undefined && value.merged !== null) {
    const merged = parseMerged(value.merged);
    if (merged === undefined) {
      throw new TypeError(`Invalid ${where}: 'merged' must be a boolean or a non-negative number`);
    }
    out.merged = merged;
  }
  if (value.edge_distance !== undefined && value.edge_distance !== null) {
    const edge = laxFloat(value.edge_distance);
    if (edge === undefined) throw new TypeError(`Invalid ${where}: 'edge_distance' must be a number`);
    out.edge_distance = edge;
  }
  return out;
}

/**
 * Parse a video description result: a JSON string (e.g. from `JobResult.result`), its UTF-8 bytes,
 * or an already parsed object.
 *
 * Throws `Error` when the JSON is not an object (or `SyntaxError` for invalid JSON), and
 * `TypeError` when a field has the wrong type. Unknown fields are kept.
 */
export function parseVideoDescription(raw: string | Uint8Array | ArrayBuffer | Record<string, unknown>): VideoDescription {
  let value: unknown = raw;
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) value = new TextDecoder().decode(raw);
  if (typeof value === 'string') value = JSON.parse(value);
  if (!isPlainObject(value)) throw new Error('Video description must be a JSON object');

  let events: VideoEvent[] = [];
  if (value.events !== undefined) {
    if (!Array.isArray(value.events)) throw new TypeError("Invalid video description: 'events' must be a list");
    events = value.events.map(parseVideoEvent);
  }
  let scenes: unknown[] = [];
  if (value.scenes !== undefined) {
    if (!Array.isArray(value.scenes)) throw new TypeError("Invalid video description: 'scenes' must be a list");
    scenes = value.scenes;
  }
  let meta: Record<string, unknown> = {};
  if (value.meta !== undefined) {
    if (!isPlainObject(value.meta)) throw new TypeError("Invalid video description: 'meta' must be an object");
    meta = value.meta;
  }
  return { ...value, events, scenes, meta };
}
