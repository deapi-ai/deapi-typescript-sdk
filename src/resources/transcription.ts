import { downloadText } from '../download.js';
import { normalizeFile, type FileInput } from '../files.js';
import type { FormValue, HttpClient, RequestCallOptions, RequestOptions } from '../http.js';
import { dropNone, formBool, webhookFields } from '../payload.js';
import { jobFromResponse, type Job } from '../polling.js';
import { parseTranscript, type Transcript } from '../transcript.js';
import { parsePriceResult, type JobResult, type PriceResult } from '../types/common.js';
import type { TimestampLevel, TranscribeParams } from '../types/transcription.js';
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
 * Transcription resource: one endpoint for audio and video, URL or file.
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
