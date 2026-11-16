import type { WebhookParams } from '../payload.js';

/** Timestamp granularity; only levels listed in the model's `info.limits.timestamp_levels` are accepted. */
export type TimestampLevel = 'segment' | 'word' | 'char';

/**
 * Wire parameters of the unified transcription endpoint (`POST /audio/transcriptions`) for a
 * URL source. A file upload sends the same fields as multipart together with `source_file`.
 */
export interface TranscribeParams extends WebhookParams {
  model: string;
  /** Return timestamps. Implied when `ts_level` or `diarize` is set. */
  include_ts?: boolean | undefined;
  ts_level?: TimestampLevel | (string & {}) | undefined;
  diarize?: boolean | undefined;
  /** ISO language code; unset or `auto` = detect. */
  lang?: string | undefined;
  include_metadata?: boolean | undefined;
  source_url?: string | undefined;
  return_result_in_response?: boolean | undefined;
}
