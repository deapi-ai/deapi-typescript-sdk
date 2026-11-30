import { MUSIC_KEYS, MUSIC_PRICE_KEYS, TTS_KEYS, fillPayload } from '../cards.js';
import { normalizeFile, type FileInput, type NormalizedFile } from '../files.js';
import type { FormValue, HttpClient, RequestCallOptions } from '../http.js';
import { dropNone, webhookFields } from '../payload.js';
import { jobFromResponse, type Job } from '../polling.js';
import type { Text2AudioParams, Text2MusicParams, TtsMode } from '../types/audio.js';
import { parsePriceResult, type PriceResult } from '../types/common.js';
import { unwrapData } from '../utils.js';

/** Parameters of {@link Audio.synthesize}. */
export interface SynthesizeParams extends Text2AudioParams {
  /** Reference voice for `voice_clone` mode. Makes the request multipart. */
  ref_audio?: FileInput | undefined;
}

/** Parameters of {@link Audio.synthesizePrice} (pass `text` or `count_text`). */
export interface SynthesizePriceParams {
  model: string;
  lang?: string | undefined;
  format?: string | undefined;
  speed?: number | undefined;
  sample_rate?: number | undefined;
  text?: string | undefined;
  /** Number of characters to quote for, instead of `text`. */
  count_text?: number | undefined;
  mode?: TtsMode | (string & {}) | undefined;
  voice?: string | undefined;
  instruct?: string | undefined;
}

/** Parameters of {@link Audio.compose}. */
export interface ComposeParams extends Text2MusicParams {
  /** Style reference audio (length within the model's window). Makes the request multipart. */
  reference_audio?: FileInput | undefined;
}

/** Parameters of {@link Audio.composePrice} (only model, duration and steps affect the price). */
export interface ComposePriceParams {
  model: string;
  /** Length in seconds (wire format). */
  duration: number;
  inference_steps?: number | undefined;
  guidance_scale?: number | undefined;
  /** Output format; does not change the price, but is checked against the model like on the job. */
  format?: string | undefined;
  caption?: string | undefined;
  lyrics?: string | undefined;
  bpm?: number | undefined;
  keyscale?: string | undefined;
  timesignature?: number | undefined;
  vocal_language?: string | undefined;
}

type Body = Record<string, unknown>;
type Files = Array<[string, NormalizedFile]>;

/**
 * Build the TTS request body. Returns `[fields, files]`; when `ref_audio` is given the request
 * must be multipart/form-data, otherwise the caller sends JSON.
 */
function buildTtsRequest(params: SynthesizeParams): [Body, Files] {
  const webhook = webhookFields(params.webhook_url, params.webhook_secret);
  const data: Body = {
    ...dropNone({
      text: params.text,
      model: params.model,
      lang: params.lang,
      format: params.format,
      speed: params.speed,
      sample_rate: params.sample_rate,
      mode: params.mode,
      voice: params.voice,
      ref_text: params.ref_text,
      instruct: params.instruct,
    }),
    ...webhook,
  };
  const files: Files = [];
  if (params.ref_audio !== undefined && params.ref_audio !== null) {
    files.push(['ref_audio', normalizeFile(params.ref_audio, 'ref_audio')]);
  }
  return [data, files];
}

/** Build the music request body. Returns `[fields, files]`; non-empty files -> multipart. */
function buildMusicRequest(params: ComposeParams): [Body, Files] {
  const webhook = webhookFields(params.webhook_url, params.webhook_secret);
  const payload: Body = {
    ...dropNone({
      caption: params.caption,
      model: params.model,
      duration: params.duration,
      inference_steps: params.inference_steps,
      guidance_scale: params.guidance_scale,
      seed: params.seed,
      format: params.format,
      lyrics: params.lyrics,
      bpm: params.bpm,
      keyscale: params.keyscale,
      timesignature: params.timesignature,
      vocal_language: params.vocal_language,
    }),
    ...webhook,
  };
  const files: Files = [];
  if (params.reference_audio !== undefined && params.reference_audio !== null) {
    files.push(['reference_audio', normalizeFile(params.reference_audio, 'reference_audio')]);
  }
  return [payload, files];
}

/** Audio resource: text-to-speech and music generation. */
export class Audio {
  constructor(private readonly http: HttpClient) {}

  private async send(url: string, body: Body, files: Files, options: RequestCallOptions): Promise<unknown> {
    return files.length > 0
      ? this.http.post(url, { data: body as Record<string, FormValue>, files, ...options })
      : this.http.post(url, { json: body, ...options });
  }

  /**
   * Submit a text-to-audio (TTS) job.
   *
   * Unset `lang`, `format`, `speed` and `sample_rate` are taken from the model's `info.defaults`
   * (one catalogue request per client, cached; disable with `fillModelDefaults: false`). An unset
   * `mode` / `voice` is filled from the card too (voice-design or voice-clone only models get their
   * mode, custom-voice models a voice of the requested `lang`: the card's default voice when that
   * language offers it, otherwise the language's first voice, or none when it has no voices).
   * `ref_audio` makes the request multipart.
   */
  async synthesize(params: SynthesizeParams, options: RequestCallOptions = {}): Promise<Job> {
    const url = this.http.resolveEndpoint('txt2audio');
    const [data, files] = buildTtsRequest(params);
    await fillPayload(this.http, data, TTS_KEYS, { form: files.length > 0, tts: true, signal: options.signal });
    const resp = await this.send(url, data, files, options);
    return jobFromResponse(this.http, resp);
  }

  /**
   * Calculate the price of a TTS job (pass `text` or `count_text`).
   *
   * Filled like {@link Audio.synthesize}: unset `lang`, `format`, `speed`, `sample_rate`, `mode`
   * and `voice` are taken from the model card (one catalogue request per client, cached; disable
   * with `fillModelDefaults: false`).
   */
  async synthesizePrice(params: SynthesizePriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const url = this.http.resolveEndpoint('txt2audio_price');
    const payload: Body = dropNone({
      model: params.model,
      lang: params.lang,
      format: params.format,
      speed: params.speed,
      sample_rate: params.sample_rate,
      text: params.text,
      count_text: params.count_text,
      mode: params.mode,
      voice: params.voice,
      instruct: params.instruct,
    });
    await fillPayload(this.http, payload, TTS_KEYS, { tts: true, signal: options.signal });
    const resp = await this.http.post(url, { json: payload, ...options });
    return parsePriceResult(unwrapData(resp));
  }

  /**
   * Submit a text-to-music generation job.
   *
   * `reference_audio` (style reference, length within the model's window) turns the request into
   * multipart/form-data; without it the request is JSON. The API requires non-empty `lyrics` (use
   * `"[Instrumental]"` for instrumentals) and an integer `timesignature` (2, 3, 4 or 6).
   *
   * Unset `format`, `inference_steps` and `guidance_scale` are taken from the model's
   * `info.defaults` (one catalogue request per client, cached; disable with
   * `fillModelDefaults: false`); `seed` defaults to -1 (random).
   *
   * Billing follows the generated length: the requested `duration` is charged up front, and if the
   * model ends the track early the difference is credited when the job completes. The final amount
   * is the finished job's `price` (`jobPrice(await job.wait())`) and the `job.completed` webhook's.
   */
  async compose(params: ComposeParams, options: RequestCallOptions = {}): Promise<Job> {
    const url = this.http.resolveEndpoint('txt2music');
    const [payload, files] = buildMusicRequest(params);
    await fillPayload(this.http, payload, MUSIC_KEYS, { seed: true, form: files.length > 0, signal: options.signal });
    const resp = await this.send(url, payload, files, options);
    return jobFromResponse(this.http, resp);
  }

  /**
   * Calculate the price of a music generation job (only model, duration and steps affect the price).
   *
   * The quote is for the requested `duration`, the most the job will cost: music is billed by the
   * generated length, so the final charge (`jobPrice()` of the finished job) can be lower.
   *
   * Filled like {@link Audio.compose}: unset `format`, `inference_steps` and `guidance_scale` are
   * taken from the model's `info.defaults` (one catalogue request per client, cached; disable with
   * `fillModelDefaults: false`). The quote takes no `seed`.
   */
  async composePrice(params: ComposePriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const url = this.http.resolveEndpoint('txt2music_price');
    const payload: Body = dropNone({
      model: params.model,
      duration: params.duration,
      inference_steps: params.inference_steps,
      guidance_scale: params.guidance_scale,
      format: params.format,
      caption: params.caption,
      lyrics: params.lyrics,
      bpm: params.bpm,
      keyscale: params.keyscale,
      timesignature: params.timesignature,
      vocal_language: params.vocal_language,
    });
    await fillPayload(this.http, payload, MUSIC_PRICE_KEYS, { signal: options.signal });
    const resp = await this.http.post(url, { json: payload, ...options });
    return parsePriceResult(unwrapData(resp));
  }
}
