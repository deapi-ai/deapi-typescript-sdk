import { downloadText } from '../download.js';
import {
  InsufficientBalanceError,
  NotFoundError,
  ValidationError,
  markSyncTranscriptionUnavailable,
} from '../errors.js';
import { normalizeFile, type FileInput, type NormalizedFile } from '../files.js';
import type { FormValue, HttpClient, RequestCallOptions, RequestOptions } from '../http.js';
import { dropNone, formBool, webhookFields } from '../payload.js';
import { jobFromResponse, type Job } from '../polling.js';
import { parseTranscript, type Transcript } from '../transcript.js';
import { parsePriceResult, type JobResult, type PriceResult } from '../types/common.js';
import {
  parseSyncTranscription,
  type SyncTimestampLevel,
  type SyncTranscription,
  type TimestampLevel,
  type TranscribeParams,
} from '../types/transcription.js';
import { isPlainObject, unwrapData } from '../utils.js';

/**
 * Parameters of {@link Transcription.create}. Provide either `source_url` (video/audio URL) or
 * `source_file` (audio/video file upload), not both.
 */
export interface TranscriptionParams extends TranscribeParams {
  /** Audio/video file to upload. Makes the request multipart. */
  source_file?: FileInput | undefined;
}

/** Parameters of {@link Transcription.createPrice}. */
export interface TranscriptionPriceParams {
  model: string;
  include_ts?: boolean | undefined;
  ts_level?: TimestampLevel | (string & {}) | undefined;
  diarize?: boolean | undefined;
  lang?: string | undefined;
  include_metadata?: boolean | undefined;
  /** Source platform (e.g. `tiktok`); matters only when quoting from `duration_seconds`. */
  platform?: string | undefined;
  source_url?: string | undefined;
  source_file?: FileInput | undefined;
  /** Media length in seconds (wire format), to quote without a source. */
  duration_seconds?: number | undefined;
}

/** Default (and currently the only) model of fast (synchronous) transcription. */
export const SYNC_TRANSCRIPTION_MODEL = 'FluidSpeechPro';

/** Longest audio fast (synchronous) transcription accepts, in seconds. */
export const SYNC_TRANSCRIPTION_MAX_SECONDS = 60;

/** Largest file fast (synchronous) transcription accepts, in bytes (16 MiB). */
export const SYNC_TRANSCRIPTION_MAX_BYTES = 16 * 1024 * 1024;

const ASYNC_HINT = 'For longer audio use client.transcription.create() (regular transcription).';

/** Parameters of {@link Transcription.transcribeSync}. */
export interface TranscribeSyncParams {
  /**
   * Short audio file, **up to 60 seconds and 16 MiB** (a larger file is refused before upload).
   * AAC, MP3, MP4/M4A, OGG, WAV, WebM and FLAC are accepted (also WebM/MP4 video containers, e.g.
   * browser voice notes). URLs are not accepted: use {@link Transcription.create} for those and for
   * longer audio.
   */
  source_file: FileInput;
  /** Defaults to {@link SYNC_TRANSCRIPTION_MODEL}. */
  model?: string | undefined;
  /** Return timestamped `segments`. Implied when `ts_level` is set. */
  include_ts?: boolean | undefined;
  /** `segment` (default) or `word` (segments then carry `words`). */
  ts_level?: SyncTimestampLevel | (string & {}) | undefined;
}

/** Parameters of {@link Transcription.transcribeSyncPrice}: `source_file` or `duration_seconds`, not both. */
export interface TranscribeSyncPriceParams {
  /** Defaults to {@link SYNC_TRANSCRIPTION_MODEL}. */
  model?: string | undefined;
  /** Short audio file, up to 60 seconds and 16 MiB. */
  source_file?: FileInput | undefined;
  /** Audio length in seconds (wire format, up to 60), to quote without uploading the file. */
  duration_seconds?: number | undefined;
}

/** Options of {@link Transcription.getTranscript}. */
export interface GetTranscriptOptions extends RequestCallOptions {
  /**
   * The model card's `info.limits.output_format` (`"json"`); `"text"` forces plain text.
   * Auto-detected when omitted.
   */
  outputFormat?: string | null | undefined;
  /** Pick a rendition from `results_alt_formats` (e.g. `"txt"`) instead of the primary result. */
  altFormat?: string | null | undefined;
}

type Fields = Record<string, unknown>;
type PostOptions = Pick<RequestOptions, 'json' | 'data' | 'files'>;

const isSet = <T>(v: T | null | undefined): v is T => v !== undefined && v !== null;

/**
 * Fields shared by the job and price payloads (unset values dropped).
 *
 * `ts_level` and `diarize` only mean something with timestamps on (the API drops `ts_level`
 * silently without them), so asking for either turns `include_ts` on unless the caller set it.
 */
function transcriptionFields(params: TranscriptionPriceParams): Fields {
  let includeTs = params.include_ts;
  if (!isSet(includeTs) && (params.ts_level || params.diarize)) includeTs = true;
  return dropNone({
    model: params.model,
    include_ts: includeTs,
    ts_level: params.ts_level,
    diarize: params.diarize,
    lang: params.lang,
    include_metadata: params.include_metadata,
  });
}

/** Encode booleans for a multipart body. */
function form(fields: Fields): Record<string, FormValue> {
  const out: Record<string, FormValue> = {};
  for (const [k, v] of Object.entries(fields)) out[k] = typeof v === 'boolean' ? formBool(v) : (v as FormValue);
  return out;
}

function checkSource(sourceUrl: unknown, sourceFile: unknown): void {
  if (isSet(sourceUrl) && isSet(sourceFile)) {
    throw new Error("Provide either 'source_url' or 'source_file', not both.");
  }
  if (!isSet(sourceUrl) && !isSet(sourceFile)) {
    throw new Error("Either 'source_url' or 'source_file' is required.");
  }
}

/** Build the request options (JSON for URLs, multipart for files). */
function buildCreate(params: TranscriptionParams): PostOptions {
  checkSource(params.source_url, params.source_file);
  const fields: Fields = {
    ...transcriptionFields(params),
    ...dropNone({ return_result_in_response: params.return_result_in_response }),
    ...webhookFields(params.webhook_url, params.webhook_secret),
  };
  if (isSet(params.source_file)) {
    return { data: form(fields), files: [['source_file', normalizeFile(params.source_file, 'source_file')]] };
  }
  return { json: { source_url: params.source_url, ...fields } };
}

/** Normalize a fast-transcription file and refuse one over the size limit before uploading it. */
function syncFile(file: FileInput): NormalizedFile {
  const normalized = normalizeFile(file, 'source_file');
  if (normalized.blob.size > SYNC_TRANSCRIPTION_MAX_BYTES) {
    const mib = (normalized.blob.size / (1024 * 1024)).toFixed(1);
    throw new Error(
      `source_file is ${mib} MiB; fast transcription takes short audio only ` +
        `(up to ${SYNC_TRANSCRIPTION_MAX_SECONDS} s and 16 MiB). ${ASYNC_HINT}`,
    );
  }
  return normalized;
}

function buildSync(params: TranscribeSyncParams): PostOptions {
  if (isSet((params as { source_url?: unknown }).source_url)) {
    throw new Error("Fast transcription takes 'source_file' only; use create() for 'source_url'.");
  }
  if (!isSet(params.source_file)) throw new Error("'source_file' is required.");
  let includeTs = params.include_ts;
  if (!isSet(includeTs) && params.ts_level) includeTs = true;
  const fields = dropNone({
    model: params.model ?? SYNC_TRANSCRIPTION_MODEL,
    include_ts: includeTs,
    ts_level: params.ts_level,
  });
  return { data: form(fields), files: [['source_file', syncFile(params.source_file)]] };
}

/** The sync price endpoint takes multipart only, so the body is multipart even without a file. */
function buildSyncPrice(params: TranscribeSyncPriceParams): PostOptions {
  const hasFile = isSet(params.source_file);
  const hasDuration = isSet(params.duration_seconds);
  if (hasFile && hasDuration) throw new Error("Provide either 'source_file' or 'duration_seconds', not both.");
  if (!hasFile && !hasDuration) throw new Error("Either 'source_file' or 'duration_seconds' is required.");
  if (hasDuration && (params.duration_seconds as number) > SYNC_TRANSCRIPTION_MAX_SECONDS) {
    throw new Error(
      `duration_seconds is ${params.duration_seconds}; fast transcription takes short audio only ` +
        `(up to ${SYNC_TRANSCRIPTION_MAX_SECONDS} s). ${ASYNC_HINT}`,
    );
  }
  const fields = dropNone({
    model: params.model ?? SYNC_TRANSCRIPTION_MODEL,
    duration_seconds: params.duration_seconds,
  });
  return {
    data: form(fields),
    files: hasFile ? [['source_file', syncFile(params.source_file as FileInput)]] : [],
  };
}

/**
 * Make fast-transcription API errors self-explanatory: flag "not available for this account" (a
 * 404, or a 422 on `model`) for {@link isSyncTranscriptionUnavailable}, and point a rejected file
 * (too long, too large) to the regular transcription. The error keeps its class.
 */
function syncError(err: unknown): unknown {
  if (err instanceof NotFoundError) {
    markSyncTranscriptionUnavailable(err);
    err.message = `${err.message} (fast transcription is not available for this account; use client.transcription.create())`;
  } else if (err instanceof ValidationError && !(err instanceof InsufficientBalanceError)) {
    if (err.errors.model) {
      markSyncTranscriptionUnavailable(err);
      err.message = `${err.message} (fast transcription is not available for this account; use client.transcription.create())`;
    } else if (err.errors.source_file) {
      err.message = `${err.message} Fast transcription takes short audio only (up to ${SYNC_TRANSCRIPTION_MAX_SECONDS} s and 16 MiB). ${ASYNC_HINT}`;
    }
  }
  return err;
}

function buildPrice(params: TranscriptionPriceParams): PostOptions {
  const fields: Fields = {
    ...transcriptionFields(params),
    ...dropNone({ platform: params.platform, duration_seconds: params.duration_seconds }),
  };
  if (isSet(params.source_url) && isSet(params.source_file)) {
    throw new Error("Provide either 'source_url' or 'source_file', not both.");
  }
  if (isSet(params.source_file)) {
    return { data: form(fields), files: [['source_file', normalizeFile(params.source_file, 'source_file')]] };
  }
  if (isSet(params.source_url)) fields.source_url = params.source_url;
  return { json: fields };
}

/**
 * Return `[inlineResult, urlToDownload]` for {@link Transcription.getTranscript}.
 * @internal
 */
export function pickResultSource(
  result: JobResult,
  altFormat: string | null | undefined,
): [string | Record<string, unknown> | undefined, string | undefined] {
  if (isSet(altFormat)) {
    const alts = isPlainObject(result.results_alt_formats) ? result.results_alt_formats : {};
    if (!Object.prototype.hasOwnProperty.call(alts, altFormat)) {
      const available = Object.keys(alts).sort().join(', ') || 'none';
      throw new Error(`No '${altFormat}' rendition on this job (available: ${available}).`);
    }
    return [undefined, String(alts[altFormat])];
  }
  const inline = result.result as unknown;
  if (inline) {
    return [isPlainObject(inline) ? inline : String(inline), undefined];
  }
  if (result.result_url) return [undefined, result.result_url];
  throw new Error(
    "The job result has neither an inline 'result' nor a 'result_url'. " +
      'Submit with return_result_in_response: true or wait until the job is done.',
  );
}

function formatHint(outputFormat: string | null | undefined, altFormat: string | null | undefined): string | null | undefined {
  // A txt rendition is plain text whatever the model's primary format is.
  if (isSet(altFormat) && ['txt', 'text'].includes(altFormat.toLowerCase())) return 'text';
  return outputFormat;
}

/**
 * Transcription resource: one endpoint for audio and video, URL or file, plus fast transcription
 * of short audio (up to 60 s and 16 MiB, {@link Transcription.transcribeSync}).
 *
 * The result of a finished job is either a JSON document or plain text, depending on the model;
 * {@link Transcription.getTranscript} returns both as a {@link Transcript}.
 */
export class Transcription {
  constructor(private readonly http: HttpClient) {}

  /**
   * Submit a transcription job via the unified endpoint.
   *
   * Provide either `source_url` (video/audio URL) or `source_file` (audio/video file upload), not
   * both; throws `Error` otherwise.
   *
   * - `model`: model slug, e.g. `WhisperLargeV3Ct2`.
   * - `include_ts`: return timestamps. Implied when `ts_level` or `diarize` is set.
   * - `ts_level`: `segment`, `word` or `char`; only levels the model lists under
   *   `info.limits.timestamp_levels` are accepted.
   * - `diarize`: label speakers (models with `supports_diarization`); implies timestamps.
   * - `lang`: ISO language code; unset or `auto` = detect.
   * - `include_metadata`: return source info as `metadata` on the job status. Only URL sources
   *   have any (a file upload returns null and is never charged for the flag).
   * - `webhook_secret`: 32–255 char key to sign webhooks with; requires `webhook_url`.
   */
  async create(params: TranscriptionParams, options: RequestCallOptions = {}): Promise<Job> {
    const body = buildCreate(params);
    const resp = await this.http.post(this.http.resolveEndpoint('transcribe'), { ...body, ...options });
    return jobFromResponse(this.http, resp);
  }

  /**
   * Calculate the price of a transcription.
   *
   * Pass the same `ts_level` / `diarize` / `lang` / `include_metadata` you will pass to
   * `create()`: a quote that omits them comes in under the real charge. `platform` (e.g. `tiktok`)
   * matters only when quoting from `duration_seconds`.
   */
  async createPrice(params: TranscriptionPriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const body = buildPrice(params);
    const resp = await this.http.post(this.http.resolveEndpoint('transcribe_price'), { ...body, ...options });
    return parsePriceResult(unwrapData(resp));
  }

  /**
   * Fast transcription of SHORT audio only: **up to 60 seconds and 16 MiB per file.** For voice
   * notes, commands and short clips; for anything longer use the regular transcription,
   * {@link Transcription.create} (also for URLs).
   *
   * The transcript comes back in this HTTP response (no job, no polling, no webhook). A file over
   * 16 MiB is refused before upload; a clip over 60 s comes back as a `ValidationError` whose message
   * points to `create()`.
   *
   * Synchronous transcription is in limited availability; accounts without access get a 404 or a
   * 422 on `model` (recognise them with `isSyncTranscriptionUnavailable(err)`). The model detects the
   * language itself (there is no `lang` parameter) and returns it as `language`.
   *
   * - `model`: defaults to {@link SYNC_TRANSCRIPTION_MODEL}.
   * - `include_ts`: return timestamped `segments`. Implied when `ts_level` is set.
   * - `ts_level`: `segment` (default) or `word`.
   *
   * Errors: `ValidationError` (422) with `errors.source_file` for a clip over 60 s or a bad file,
   * `InsufficientBalanceError` when the account is out of credit, `RateLimitError` (429; shares the
   * transcription rate limit, retried like any 429). The request is not retried after it reached
   * the server, so a 5xx or a timeout is never resubmitted (and never charged twice).
   */
  async transcribeSync(params: TranscribeSyncParams, options: RequestCallOptions = {}): Promise<SyncTranscription> {
    const body = buildSync(params);
    let resp: unknown;
    try {
      resp = await this.http.post(this.http.resolveEndpoint('transcribe_sync'), { ...body, ...options });
    } catch (err) {
      throw syncError(err);
    }
    return parseSyncTranscription(unwrapData(resp));
  }

  /**
   * Price of a fast transcription of SHORT audio (up to 60 seconds and 16 MiB); free to call, billed
   * per second of audio. Pass either the `source_file` you will transcribe or its
   * `duration_seconds` (up to 60), not both. For longer audio quote {@link Transcription.createPrice}.
   */
  async transcribeSyncPrice(
    params: TranscribeSyncPriceParams,
    options: RequestCallOptions = {},
  ): Promise<PriceResult> {
    const body = buildSyncPrice(params);
    let resp: unknown;
    try {
      resp = await this.http.post(this.http.resolveEndpoint('transcribe_sync_price'), { ...body, ...options });
    } catch (err) {
      throw syncError(err);
    }
    return parsePriceResult(unwrapData(resp));
  }

  /**
   * Turn a finished job's result into a {@link Transcript}.
   *
   * Uses the inline `result` when present, otherwise downloads `result_url`. The download is a
   * plain GET that carries **no** Authorization header (result URLs are storage URLs; the API key
   * must not leak to them).
   *
   * @param result - `job.wait()` / `job.status()` result.
   */
  async getTranscript(result: JobResult, options: GetTranscriptOptions = {}): Promise<Transcript> {
    const [inline, url] = pickResultSource(result, options.altFormat);
    const raw = inline ?? (await downloadText(this.http, url as string, options));
    return parseTranscript(raw, { outputFormat: formatHint(options.outputFormat, options.altFormat) });
  }
}
