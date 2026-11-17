/**
 * Transcript result parsing for v2 transcription jobs.
 *
 * A transcription job's result comes in one of two shapes, decided by the model card in
 * `GET /models` (`info.limits.output_format`):
 *
 * - `"json"` (e.g. `WhisperLargeV3Ct2`): the transcript is always a JSON document
 *   `{ text, language, ts_level, diarization_available, segments: [...] }`, even with timestamps off.
 * - `null` (e.g. `WhisperLargeV3`): plain text, with timestamps written into the text itself
 *   (`[0:50 - 1:49] ...`) when requested.
 *
 * {@link parseTranscript} turns either into one {@link Transcript} object.
 */
import { isPlainObject } from './utils.js';

/** One word with timing (seconds, as the API sends them). Extra fields (e.g. `chars`) are kept. */
export interface TranscriptWord {
  word: string;
  start: number | null;
  end: number | null;
  speaker: string | null;
  score: number | null;
  [key: string]: unknown;
}

/**
 * One timed segment (seconds, as the API sends them). `speaker` is set when diarization ran,
 * `words` at word level. Extra fields (e.g. `avg_logprob`) are kept.
 */
export interface TranscriptSegment {
  start: number | null;
  end: number | null;
  text: string;
  speaker: string | null;
  words: TranscriptWord[] | null;
  [key: string]: unknown;
}

/**
 * A parsed transcription result.
 *
 * `format` is `"json"` for a structured document and `"text"` for plain text (`segments` is then
 * empty and `language` / `ts_level` are `null`). `raw` is always the untouched result string.
 *
 * Unknown top-level fields of a JSON document (e.g. `language_probability`) are kept; they never
 * override the fields above. (The Python SDK drops them.)
 */
export interface Transcript {
  text: string;
  format: 'json' | 'text';
  language: string | null;
  ts_level: string | null;
  diarization_available: boolean | null;
  segments: TranscriptSegment[];
  raw: string;
  [key: string]: unknown;
}

const FLOAT_RE = /^[+-]?(\d+(_\d+)*\.?(\d+(_\d+)*)?|\.\d+(_\d+)*)([eE][+-]?\d+)?$/;

/** Lenient float field (pydantic lax mode): numbers, booleans, numeric strings; missing -> null. */
function floatField(obj: Record<string, unknown>, key: string, what: string): number | null {
  const v = obj[key];
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const s = v.trim();
    if (FLOAT_RE.test(s)) return Number(s.replace(/_/g, ''));
  }
  throw new TypeError(`Invalid ${what}: '${key}' is not a number`);
}

/** Optional string field: missing -> `fallback`; any non-string -> TypeError. */
function strField<T extends string | null>(
  obj: Record<string, unknown>,
  key: string,
  fallback: T,
  what: string,
): string | T {
  const v = obj[key];
  if (v === undefined) return fallback;
  if (v === null && fallback === null) return null as T;
  if (typeof v === 'string') return v;
  throw new TypeError(`Invalid ${what}: '${key}' is not a string`);
}

/** Validate one word. Throws `TypeError` on a malformed value. */
export function parseTranscriptWord(value: unknown): TranscriptWord {
  if (!isPlainObject(value)) throw new TypeError('Invalid transcript word: expected an object');
  return {
    ...value,
    word: strField(value, 'word', '', 'transcript word'),
    start: floatField(value, 'start', 'transcript word'),
    end: floatField(value, 'end', 'transcript word'),
    speaker: strField(value, 'speaker', null, 'transcript word'),
    score: floatField(value, 'score', 'transcript word'),
  };
}

/** Validate one segment (and its words). Throws `TypeError` on a malformed value. */
export function parseTranscriptSegment(value: unknown): TranscriptSegment {
  if (!isPlainObject(value)) throw new TypeError('Invalid transcript segment: expected an object');
  let words: TranscriptWord[] | null = null;
  if (value.words !== undefined && value.words !== null) {
    if (!Array.isArray(value.words)) throw new TypeError("Invalid transcript segment: 'words' is not a list");
    words = value.words.map(parseTranscriptWord);
  }
  return {
    ...value,
    start: floatField(value, 'start', 'transcript segment'),
    end: floatField(value, 'end', 'transcript segment'),
    text: strField(value, 'text', '', 'transcript segment'),
    speaker: strField(value, 'speaker', null, 'transcript segment'),
    words,
  };
}

/**
 * Read `info.limits.output_format` from a model card (a `ModelInfo` or a plain object
 * `{ info: { limits: { output_format } } }`).
 *
 * Returns `"json"` or `null` (`null` means the model returns plain text).
 */
export function transcriptOutputFormat(modelCard: unknown): string | null {
  if (!isPlainObject(modelCard)) return null;
  const info = modelCard.info;
  const limits = isPlainObject(info) ? info.limits : undefined;
  const value = isPlainObject(limits) ? limits.output_format : undefined;
  return typeof value === 'string' && value ? value : null;
}

/** Return the transcript JSON object, or `undefined` if `raw` is not one. */
function decodeObject(raw: string | Record<string, unknown>): Record<string, unknown> | undefined {
  let doc: unknown;
  if (typeof raw !== 'string') {
    doc = raw;
  } else {
    if (!raw.trimStart().startsWith('{')) return undefined;
    try {
      doc = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (!isPlainObject(doc) || typeof doc.text !== 'string') return undefined;
  return doc;
}

/** Options of {@link parseTranscript}. */
export interface ParseTranscriptOptions {
  /**
   * The model card's `info.limits.output_format`. `"json"` or `null` / unset (auto): a JSON object
   * with a `text` field is parsed as a structured transcript. `"text"`: never decode, the string
   * is returned as is.
   */
  outputFormat?: string | null | undefined;
}

/**
 * Parse a transcription result (`JobResult.result` or a downloaded file).
 *
 * `raw` is the result string, or an already-decoded JSON object. Never throws on malformed or
 * unexpected input: anything that is not a structured transcript comes back as `format: "text"`.
 */
export function parseTranscript(
  raw: string | Record<string, unknown> | null | undefined,
  options: ParseTranscriptOptions = {},
): Transcript {
  const empty = { language: null, ts_level: null, diarization_available: null, segments: [] };
  if (raw === null || raw === undefined) return { text: '', format: 'text', ...empty, raw: '' };
  const rawStr = typeof raw === 'string' ? raw : isPlainObject(raw) ? JSON.stringify(raw) : String(raw);

  const doc =
    options.outputFormat === 'text' || (typeof raw !== 'string' && !isPlainObject(raw)) ? undefined : decodeObject(raw);
  if (doc === undefined) return { text: rawStr, format: 'text', ...empty, raw: rawStr };

  const segments: TranscriptSegment[] = [];
  if (Array.isArray(doc.segments)) {
    for (const seg of doc.segments) {
      try {
        segments.push(parseTranscriptSegment(seg));
      } catch {
        continue;
      }
    }
  }

  const { language, ts_level: tsLevel, diarization_available: diarization } = doc;
  return {
    ...doc, // unknown top-level fields; the parsed known fields below take precedence
    text: doc.text as string,
    format: 'json',
    language: typeof language === 'string' ? language : null,
    ts_level: typeof tsLevel === 'string' ? tsLevel : null,
    diarization_available: typeof diarization === 'boolean' ? diarization : null,
    segments,
    raw: rawStr,
  };
}
