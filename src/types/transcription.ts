import type { WebhookParams } from '../payload.js';
import { parseTranscriptSegment, type TranscriptSegment } from '../transcript.js';
import { isPlainObject, toNumber } from '../utils.js';

/** Timestamp granularity; only levels listed in the model's `info.limits.timestamp_levels` are accepted. */
export type TimestampLevel = 'segment' | 'word' | 'char';

/**
 * Wire parameters of the unified transcription endpoint (`POST /audio/transcriptions`) for a
 * URL source. A file upload sends the same fields as multipart together with `source_file`.
 */
export interface TranscribeParams extends WebhookParams {
  model: string;
  /** Return timestamps. Sent as `true` whenever `ts_level` or `diarize` is set. */
  include_ts?: boolean | undefined;
  ts_level?: TimestampLevel | (string & {}) | undefined;
  diarize?: boolean | undefined;
  /** ISO language code; unset or `auto` = detect. */
  lang?: string | undefined;
  include_metadata?: boolean | undefined;
  source_url?: string | undefined;
  return_result_in_response?: boolean | undefined;
}

/** Timestamp granularity of synchronous transcription. */
export type SyncTimestampLevel = 'segment' | 'word';

/**
 * Result of a fast (synchronous) transcription of a short audio clip
 * (`POST /audio/transcriptions/sync`), returned in the HTTP response itself (no job). Wire field names, as the API sends them.
 *
 * `ts_level` and `segments` are `null` unless timestamps were requested. With `ts_level: "segment"`
 * the segments have `words: null`. Words keep their punctuation (`"dobry."`), and a short clip may be
 * a single segment. Segment and word objects are the same types as in an async `Transcript`
 * (`speaker` / `score` are `null` here). Unknown fields are kept.
 */
export interface SyncTranscription {
  request_id: string;
  /** The transcript text (`''` when the API returns none). */
  transcription: string;
  /** Audio length in seconds (the billing unit), or `null` if absent. */
  duration: number | null;
  /** Detected language code (e.g. `"en"`), or `null` if absent. */
  language: string | null;
  /** USD actually charged, or `null` if absent. */
  price: number | null;
  ts_level: SyncTimestampLevel | (string & {}) | null;
  segments: TranscriptSegment[] | null;
  [key: string]: unknown;
}

function optionalString(value: Record<string, unknown>, key: string): string | null {
  const v = value[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new TypeError(`Invalid sync transcription: '${key}' is not a string`);
  return v;
}

/** Validate a synchronous transcription response (`data` already unwrapped). Throws `TypeError`. */
export function parseSyncTranscription(value: unknown): SyncTranscription {
  if (!isPlainObject(value)) {
    throw new TypeError(
      `Invalid sync transcription: expected an object, got ${value === null ? 'null' : typeof value}`,
    );
  }
  // A clip without speech can come back as a null transcription: that is an empty transcript.
  const transcription = value.transcription === null ? '' : value.transcription;
  if (typeof transcription !== 'string') {
    throw new TypeError("Invalid sync transcription: missing 'transcription'");
  }
  let segments: TranscriptSegment[] | null = null;
  if (value.segments !== undefined && value.segments !== null) {
    if (!Array.isArray(value.segments)) throw new TypeError("Invalid sync transcription: 'segments' is not a list");
    segments = value.segments.map(parseTranscriptSegment);
  }
  return {
    ...value,
    request_id: optionalString(value, 'request_id') ?? '',
    transcription,
    duration: toNumber(value.duration) ?? null,
    language: optionalString(value, 'language'),
    price: toNumber(value.price) ?? null,
    ts_level: optionalString(value, 'ts_level'),
    segments,
  };
}
