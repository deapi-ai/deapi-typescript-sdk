import { UPSCALE_KEYS, VIDEO_KEYS, fillPayload } from '../cards.js';
import { downloadText } from '../download.js';
import { DeapiError } from '../errors.js';
import { normalizeFile, type FileInput } from '../files.js';
import type { FilePart, FormValue, HttpClient, RequestCallOptions } from '../http.js';
import { dropNone, formBool, webhookFields, type WebhookParams } from '../payload.js';
import { jobFromResponse, type Job } from '../polling.js';
import { parsePriceResult, type JobResult, type PriceResult } from '../types/common.js';
import {
  parseVideoDescription,
  type Aud2VideoParams,
  type Img2VideoParams,
  type Text2VideoParams,
  type VideoDescription,
} from '../types/video.js';
import { isPlainObject, unwrapData } from '../utils.js';

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

/** Parameters of {@link Video.generate} (text-to-video). */
export type VideoGenerateParams = Text2VideoParams;

/**
 * Parameters of {@link Video.generatePrice}: what the quote endpoint takes (the model and the output
 * settings).
 */
export interface VideoGeneratePriceParams {
  model: string;
  width?: number | undefined;
  height?: number | undefined;
  frames?: number | undefined;
  fps?: number | undefined;
  steps?: number | undefined;
  guidance?: number | undefined;
  /** @deprecated Not sent: the quote endpoint takes no prompt (it does not change the price). */
  prompt?: string | undefined;
  /** @deprecated Not sent: the quote endpoint takes no seed. */
  seed?: number | undefined;
  /** @deprecated Not sent: the quote endpoint takes no negative prompt. */
  negative_prompt?: string | undefined;
}

/** Parameters of {@link Video.animate} (image-to-video, keyframe or full-reference mode). */
export interface VideoAnimateParams extends Img2VideoParams {
  /** Keyframe mode: the first frame. */
  first_frame_image?: FileInput | undefined;
  /** Keyframe mode: the last frame (models that support it). */
  last_frame_image?: FileInput | undefined;
  /** Reference mode: images (card: `max_ref_images`); `ref_images[0]` is `<Picture 1>` in the prompt. */
  ref_images?: FileInput[] | FileInput | undefined;
  /** Reference mode: videos (card: `max_ref_videos`); `ref_videos[0]` is `<Video 1>`. */
  ref_videos?: FileInput[] | FileInput | undefined;
  /**
   * Reference mode: audios (card: `max_ref_audios`; needs an image or video reference);
   * `ref_audios[0]` is `<Audio 1>`.
   */
  ref_audios?: FileInput[] | FileInput | undefined;
}

/** Parameters of {@link Video.animatePrice}. */
export interface VideoAnimatePriceParams {
  model: string;
  width?: number | undefined;
  height?: number | undefined;
  frames?: number | undefined;
  fps?: number | undefined;
  steps?: number | undefined;
  guidance?: number | undefined;
  /** Number of reference images the job will carry. */
  ref_images_count?: number | undefined;
  /** Number of reference videos the job will carry. */
  ref_videos_count?: number | undefined;
  /** Number of reference audios the job will carry. */
  ref_audios_count?: number | undefined;
}

/** Parameters of {@link Video.generateFromAudio} (audio-to-video). */
export interface VideoFromAudioParams extends Aud2VideoParams {
  audio: FileInput;
  first_frame_image?: FileInput | undefined;
  last_frame_image?: FileInput | undefined;
}

/** Parameters of {@link Video.generateFromAudioPrice}. */
export interface VideoFromAudioPriceParams {
  model: string;
  width?: number | undefined;
  height?: number | undefined;
  frames?: number | undefined;
  fps?: number | undefined;
  guidance?: number | undefined;
  steps?: number | undefined;
}

/** Parameters of {@link Video.describe}. Pass exactly one of `video_url` / `video_file`. */
export interface VideoDescribeParams extends WebhookParams {
  model: string;
  /** YouTube, Twitter/X, Twitch, Kick, TikTok or Instagram URL. */
  video_url?: string | undefined;
  /** An uploaded video file. */
  video_file?: FileInput | undefined;
  /** `fast` | `balanced` | `detail` (models whose card has `supports_presets`). */
  preset?: string | undefined;
  /** Add source metadata to the job status (only URL sources have any). */
  include_metadata?: boolean | undefined;
  /** Also return the JSON inline in `JobResult.result`. */
  return_result_in_response?: boolean | undefined;
}

/**
 * Parameters of {@link Video.describePrice}. Pass exactly one of `video_url`, `video_file` or
 * `duration_seconds`.
 */
export interface VideoDescribePriceParams {
  model: string;
  video_url?: string | undefined;
  video_file?: FileInput | undefined;
  /** Video length in **seconds** (API wire field). */
  duration_seconds?: number | undefined;
  /** `youtube` | `twitter` | `twitch` | `kick` | `tiktok` | `instagram`; only with `duration_seconds`. */
  platform?: string | undefined;
  preset?: string | undefined;
  include_metadata?: boolean | undefined;
}

/** Parameters of {@link Video.upscale}. */
export interface VideoUpscaleParams extends WebhookParams {
  video: FileInput;
  model: string;
  /**
   * Upscale factor. A model whose card has a `min_scale` / `max_scale` range requires it; left unset,
   * the card's default factor is sent, else the smallest of the range. A model without a range has a
   * fixed factor and refuses `scale` (the API's 422).
   */
  scale?: number | undefined;
}

/** Parameters of {@link Video.upscalePrice}. Pass `video`, or its `width`, `height` and `duration`. */
export interface VideoUpscalePriceParams {
  model: string;
  video?: FileInput | undefined;
  width?: number | undefined;
  height?: number | undefined;
  scale?: number | undefined;
  /** Video length in **seconds** (API wire field). */
  duration?: number | undefined;
}

type FormData_ = Record<string, FormValue>;
type FileList_ = Array<[string, FilePart]>;

// ---------------------------------------------------------------------------
// Resource
// ---------------------------------------------------------------------------

/** Video resource — generation, animation, audio-to-video, description, upscale. */
export class Video {
  constructor(private readonly http: HttpClient) {}

  /**
   * Submit a text-to-video generation job.
   *
   * Unset `width`, `height`, `frames`, `fps` and `steps` are taken from the model's `info.defaults`
   * (one catalogue request per client, cached; disable with `fillModelDefaults: false`); `seed`
   * defaults to -1 (random). Other parameters left unset are not sent.
   * `enhance_prompt` rewrites the prompt server-side (needs a prompt-booster guide for the model).
   */
  async generate(params: VideoGenerateParams, options: RequestCallOptions = {}): Promise<Job> {
    const webhook = webhookFields(params.webhook_url, params.webhook_secret);
    const payload = { ...buildTxt2VideoPayload(params), ...webhook };
    await fillPayload(this.http, payload, VIDEO_KEYS, { seed: true, signal: options.signal });
    const resp = await this.http.post(this.http.resolveEndpoint('txt2video'), { json: payload, ...options });
    return jobFromResponse(this.http, resp);
  }

  /**
   * Calculate the price of a text-to-video generation.
   *
   * Takes what the quote endpoint takes: the model and the output settings (`prompt`, `seed` and
   * `negative_prompt` are accepted for compatibility but not sent; they do not change the price).
   * Unset `width`, `height`, `frames`, `fps` and `steps` are filled from the model card exactly as
   * for {@link Video.generate}.
   */
  async generatePrice(params: VideoGeneratePriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const payload = dropNone({
      model: params.model,
      width: params.width,
      height: params.height,
      frames: params.frames,
      fps: params.fps,
      steps: params.steps,
      guidance: params.guidance,
    });
    await fillPayload(this.http, payload, VIDEO_KEYS, { signal: options.signal });
    const resp = await this.http.post(this.http.resolveEndpoint('txt2video_price'), { json: payload, ...options });
    return parsePriceResult(unwrapData(resp));
  }

  /**
   * Submit an image-to-video animation job.
   *
   * Two input modes (pick one):
   *
   * - **Keyframes** — `first_frame_image` and, on models that support it, `last_frame_image`.
   * - **Full-reference** — `ref_images` and/or `ref_videos`, optionally with `ref_audios` (models
   *   whose card reports `supports_image_refs` / `supports_video_refs` / `supports_audio_refs`).
   *   Cannot be combined with keyframes; audio alone is not enough.
   *
   * The order of each reference list binds the files to prompt tags: `ref_images[0]` is
   * `<Picture 1>`, `ref_images[1]` is `<Picture 2>`, `ref_videos[0]` is `<Video 1>` and
   * `ref_audios[0]` is `<Audio 1>` (`<Audio 2>` if the reference video has its own audio track).
   * Numbering is independent per type. How many references a model takes is on its card
   * (`max_ref_images`, `max_ref_videos`, `max_ref_audios`, `max_ref_files`); the API checks the
   * counts (a 422 states its limit). Parts are sent as `ref_images[0]`, `ref_images[1]`, ...
   *
   * Unset `width`, `height`, `frames`, `fps` and `steps` are taken from the model's `info.defaults`;
   * `seed` defaults to -1 (random).
   *
   * @throws Error on mixed modes, audio-only references, or no image source.
   */
  async animate(params: VideoAnimateParams, options: RequestCallOptions = {}): Promise<Job> {
    const webhook = webhookFields(params.webhook_url, params.webhook_secret);
    const { data, files } = buildImg2VideoMultipart(params, webhook);
    await fillPayload(this.http, data, VIDEO_KEYS, { seed: true, form: true, signal: options.signal });
    const resp = await this.http.post(this.http.resolveEndpoint('img2video'), { data, files, ...options });
    return jobFromResponse(this.http, resp);
  }

  /**
   * Calculate the price of an image-to-video animation.
   *
   * For reference mode pass the *number* of reference files the job will carry, not the files
   * (`ref_images_count`, `ref_videos_count`, `ref_audios_count`): reference images and videos can
   * raise the price. The API checks the counts; the quote does not check the model's own limits.
   *
   * Unset `width`, `height`, `frames`, `fps` and `steps` are taken from the model's `info.defaults`.
   */
  async animatePrice(params: VideoAnimatePriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const payload = dropNone({
      model: params.model,
      width: params.width,
      height: params.height,
      frames: params.frames,
      fps: params.fps,
      steps: params.steps,
      guidance: params.guidance,
      ref_images_count: params.ref_images_count,
      ref_videos_count: params.ref_videos_count,
      ref_audios_count: params.ref_audios_count,
    });
    await fillPayload(this.http, payload, VIDEO_KEYS, { signal: options.signal });
    const resp = await this.http.post(this.http.resolveEndpoint('img2video_price'), { json: payload, ...options });
    return parsePriceResult(unwrapData(resp));
  }

  /**
   * Submit an audio-to-video generation job (`videos/audio-syncs`).
   *
   * Unset `width`, `height`, `frames`, `fps` and `steps` are taken from the model's `info.defaults`;
   * `seed` defaults to -1 (random). Other parameters left unset are not sent.
   */
  async generateFromAudio(params: VideoFromAudioParams, options: RequestCallOptions = {}): Promise<Job> {
    const webhook = webhookFields(params.webhook_url, params.webhook_secret);
    const { data, files } = buildAud2VideoMultipart(params, webhook);
    await fillPayload(this.http, data, VIDEO_KEYS, { seed: true, form: true, signal: options.signal });
    const resp = await this.http.post(this.http.resolveEndpoint('aud2video'), { data, files, ...options });
    return jobFromResponse(this.http, resp);
  }

  /**
   * Calculate the price of an audio-to-video generation.
   *
   * Unset `width`, `height`, `frames`, `fps` and `steps` are taken from the model's `info.defaults`.
   */
  async generateFromAudioPrice(params: VideoFromAudioPriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const payload = dropNone({
      model: params.model,
      width: params.width,
      height: params.height,
      frames: params.frames,
      fps: params.fps,
      guidance: params.guidance,
      steps: params.steps,
    });
    await fillPayload(this.http, payload, VIDEO_KEYS, { signal: options.signal });
    const resp = await this.http.post(this.http.resolveEndpoint('aud2video_price'), { json: payload, ...options });
    return parsePriceResult(unwrapData(resp));
  }

  /**
   * Submit a video description job (`videos/descriptions`).
   *
   * Produces a timestamped index of what happens on screen (events, scenes, metadata); it reads the
   * picture, not the audio (use `client.transcription` for speech). Pass exactly one source:
   * `video_url` (YouTube, Twitter/X, Twitch, Kick, TikTok, Instagram) or `video_file` (file upload).
   *
   * `preset` is honoured only by models whose card has `supports_presets` (`available_presets`
   * lists the choices: `fast`, `balanced`, `detail`). `include_metadata` adds source metadata to the
   * job status; only URL sources have any (a file returns null, uncharged). With
   * `return_result_in_response: true` the JSON is also returned inline in `JobResult.result`;
   * otherwise download `JobResult.result_url`. Use {@link Video.getDescription} to get a typed
   * {@link VideoDescription}.
   *
   * @throws Error when not exactly one source is given.
   */
  async describe(params: VideoDescribeParams, options: RequestCallOptions = {}): Promise<Job> {
    rejectRenamedVideoParam(params, 'describe');
    const webhook = webhookFields(params.webhook_url, params.webhook_secret);
    const { data, files } = buildDescribeForm(params, webhook);
    const resp = await this.http.post(
      this.http.resolveEndpoint('vid_description'),
      { ...(files ? { data, files } : { data }), ...options },
    );
    return jobFromResponse(this.http, resp);
  }

  /**
   * Calculate the price of a video description.
   *
   * Pass exactly one source: `video_url`, `video_file` or `duration_seconds`. `platform`
   * (`youtube`, `twitter`, `twitch`, `kick`, `tiktok`, `instagram`) is only accepted with
   * `duration_seconds`; TikTok and Instagram are priced on a fixed card by length (max 10 minutes)
   * and their URLs cannot be quoted, so quote them by duration. Use the same `preset` / `include_metadata` as the job.
   *
   * @throws Error when not exactly one source is given, or `platform` comes without `duration_seconds`.
   */
  async describePrice(params: VideoDescribePriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    rejectRenamedVideoParam(params, 'describePrice');
    const { data, files } = buildDescribePriceForm(params);
    const resp = await this.http.post(
      this.http.resolveEndpoint('vid_description_price'),
      { ...(files ? { data, files } : { data }), ...options },
    );
    return parsePriceResult(unwrapData(resp));
  }

  /**
   * Submit a video upscale job.
   *
   * `scale` is the upscale factor. A model whose card has a `min_scale` / `max_scale` range requires
   * it; left unset, the card's default factor is sent, else the smallest of the range. A model
   * without a range has a fixed factor and refuses `scale` (the API's 422).
   */
  async upscale(params: VideoUpscaleParams, options: RequestCallOptions = {}): Promise<Job> {
    const data: FormData_ = { model: params.model };
    if (!isUnset(params.scale)) data.scale = params.scale;
    Object.assign(data, webhookFields(params.webhook_url, params.webhook_secret));
    const files: FileList_ = [['video', normalizeFile(params.video, 'video')]];
    await fillPayload(this.http, data, UPSCALE_KEYS, { form: true, signal: options.signal });
    const resp = await this.http.post(this.http.resolveEndpoint('vid_upscale'), { data, files, ...options });
    return jobFromResponse(this.http, resp);
  }

  /**
   * Calculate the price of a video upscale.
   *
   * Pass the `video` itself (sent as multipart with `scale` / `duration`), or its `width`, `height`
   * and `duration` (seconds). An unset `scale` is filled as for {@link Video.upscale}, so the quote is
   * for the factor the job will use.
   */
  async upscalePrice(params: VideoUpscalePriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const url = this.http.resolveEndpoint('vid_upscale_price');
    let resp: unknown;
    if (!isUnset(params.video)) {
      const data: FormData_ = { model: params.model };
      if (!isUnset(params.scale)) data.scale = params.scale;
      if (!isUnset(params.duration)) data.duration = params.duration;
      const files: FileList_ = [['video', normalizeFile(params.video as FileInput, 'video')]];
      await fillPayload(this.http, data, UPSCALE_KEYS, { form: true, signal: options.signal });
      resp = await this.http.post(url, { data, files, ...options });
    } else {
      const payload = dropNone({
        model: params.model,
        width: params.width,
        height: params.height,
        scale: params.scale,
        duration: params.duration,
      });
      await fillPayload(this.http, payload, UPSCALE_KEYS, { signal: options.signal });
      resp = await this.http.post(url, { json: payload, ...options });
    }
    return parsePriceResult(unwrapData(resp));
  }

  /**
   * Return the typed result of a finished {@link Video.describe} job.
   *
   * `result` is the `JobResult` from `job.wait()` / `job.status()`, a raw JSON string, or a
   * `result_url`. Inline `result` JSON is used when present; otherwise `result_url` is downloaded
   * **without** the Authorization header (it is a storage URL; the API key is never sent to it).
   *
   * @throws Error when there is nothing to read; `DeapiError` when the download fails or is not JSON.
   */
  async getDescription(result: JobResult | string, options: RequestCallOptions = {}): Promise<VideoDescription> {
    const source = descriptionSource(result);
    if ('inline' in source) return parseVideoDescription(source.inline);
    return parseVideoDescription(loadJson(await downloadText(this.http, source.url, options)) as Record<string, unknown>);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const isUnset = (v: unknown): v is null | undefined => v === undefined || v === null;

function asList<T>(items: T | T[] | null | undefined): T[] {
  if (isUnset(items)) return [];
  return Array.isArray(items) ? [...items] : [items];
}

/** JS callers have no type checker: catch the pre-rename `video` parameter like Python's TypeError. */
function rejectRenamedVideoParam(params: object, method: string): void {
  if ('video' in params) {
    throw new TypeError(`${method}() got an unexpected parameter 'video' (use 'video_file' or 'video_url')`);
  }
}

function buildTxt2VideoPayload(params: Text2VideoParams): Record<string, unknown> {
  return dropNone({
    prompt: params.prompt,
    model: params.model,
    width: params.width,
    height: params.height,
    steps: params.steps,
    seed: params.seed,
    frames: params.frames,
    fps: params.fps,
    negative_prompt: params.negative_prompt,
    guidance: params.guidance,
    enhance_prompt: params.enhance_prompt,
  });
}

/** Build multipart form data and files for img2video (keyframe or reference mode). */
function buildImg2VideoMultipart(
  params: VideoAnimateParams,
  webhook: Record<string, string | undefined>,
): { data: FormData_; files: FileList_ } {
  const images = asList(params.ref_images);
  const videos = asList(params.ref_videos);
  const audios = asList(params.ref_audios);
  const hasRefs = images.length > 0 || videos.length > 0 || audios.length > 0;
  const first = params.first_frame_image;
  const last = params.last_frame_image;

  if (hasRefs && (!isUnset(first) || !isUnset(last))) {
    throw new Error(
      'ref_images/ref_videos/ref_audios cannot be combined with first_frame_image/last_frame_image',
    );
  }
  if (audios.length > 0 && images.length === 0 && videos.length === 0) {
    throw new Error('ref_audios requires at least one ref_images or ref_videos entry');
  }
  if (isUnset(first) && isUnset(last) && images.length === 0 && videos.length === 0) {
    throw new Error('Provide first_frame_image, or ref_images/ref_videos (reference mode)');
  }

  const data = dropNone({
    prompt: params.prompt,
    model: params.model,
    seed: params.seed,
    width: params.width,
    height: params.height,
    frames: params.frames,
    fps: params.fps,
    negative_prompt: params.negative_prompt,
    guidance: params.guidance,
    steps: params.steps,
  }) as FormData_;
  if (!isUnset(params.enhance_prompt)) data.enhance_prompt = formBool(params.enhance_prompt);
  Object.assign(data, webhook);

  const files: FileList_ = [];
  if (!isUnset(first)) files.push(['first_frame_image', normalizeFile(first, 'first_frame_image')]);
  if (!isUnset(last)) files.push(['last_frame_image', normalizeFile(last, 'last_frame_image')]);
  // Explicit indices (`ref_images[0]`, `ref_images[1]`, ...) bind files to <Picture N>/<Video N>/<Audio N>.
  images.forEach((item, i) => files.push([`ref_images[${i}]`, normalizeFile(item, 'ref_image')]));
  videos.forEach((item, i) => files.push([`ref_videos[${i}]`, normalizeFile(item, 'ref_video')]));
  audios.forEach((item, i) => files.push([`ref_audios[${i}]`, normalizeFile(item, 'ref_audio')]));
  return { data, files };
}

/** Build multipart form data and files for aud2video. */
function buildAud2VideoMultipart(
  params: VideoFromAudioParams,
  webhook: Record<string, string | undefined>,
): { data: FormData_; files: FileList_ } {
  const data = dropNone({
    prompt: params.prompt,
    model: params.model,
    width: params.width,
    height: params.height,
    seed: params.seed,
    frames: params.frames,
    fps: params.fps,
    negative_prompt: params.negative_prompt,
    guidance: params.guidance,
    steps: params.steps,
  }) as FormData_;
  Object.assign(data, webhook);

  const files: FileList_ = [['audio', normalizeFile(params.audio, 'audio')]];
  if (!isUnset(params.first_frame_image)) {
    files.push(['first_frame_image', normalizeFile(params.first_frame_image, 'first_frame_image')]);
  }
  if (!isUnset(params.last_frame_image)) {
    files.push(['last_frame_image', normalizeFile(params.last_frame_image, 'last_frame_image')]);
  }
  return { data, files };
}

function buildDescribeForm(
  params: VideoDescribeParams,
  webhook: Record<string, string | undefined>,
): { data: FormData_; files: FileList_ | undefined } {
  if (isUnset(params.video_url) === isUnset(params.video_file)) {
    throw new Error("Provide exactly one of 'video_url' or 'video_file'");
  }
  const data: FormData_ = { model: params.model };
  if (!isUnset(params.preset)) data.preset = params.preset;
  if (!isUnset(params.include_metadata)) data.include_metadata = formBool(params.include_metadata);
  if (!isUnset(params.return_result_in_response)) {
    data.return_result_in_response = formBool(params.return_result_in_response);
  }
  Object.assign(data, webhook);
  if (!isUnset(params.video_url)) {
    data.video_url = params.video_url;
    return { data, files: undefined };
  }
  return { data, files: [['video_file', normalizeFile(params.video_file as FileInput, 'video_file')]] };
}

function buildDescribePriceForm(params: VideoDescribePriceParams): { data: FormData_; files: FileList_ | undefined } {
  const sources = [params.video_url, params.video_file, params.duration_seconds].filter((s) => !isUnset(s));
  if (sources.length !== 1) {
    throw new Error("Provide exactly one of 'video_url', 'video_file' or 'duration_seconds'");
  }
  if (!isUnset(params.platform) && isUnset(params.duration_seconds)) {
    throw new Error('platform is only accepted together with duration_seconds');
  }
  const data: FormData_ = { model: params.model };
  if (!isUnset(params.preset)) data.preset = params.preset;
  if (!isUnset(params.include_metadata)) data.include_metadata = formBool(params.include_metadata);
  if (!isUnset(params.video_url)) {
    data.video_url = params.video_url;
    return { data, files: undefined };
  }
  if (!isUnset(params.duration_seconds)) {
    data.duration_seconds = String(params.duration_seconds);
    if (!isUnset(params.platform)) data.platform = params.platform;
    return { data, files: undefined };
  }
  return { data, files: [['video_file', normalizeFile(params.video_file as FileInput, 'video_file')]] };
}

/** Split a JobResult / string into inline JSON or a URL to download. */
function descriptionSource(
  result: JobResult | string,
): { inline: string | Record<string, unknown> } | { url: string } {
  if (typeof result === 'string') {
    const text = result.trim();
    if (text.startsWith('{')) return { inline: text };
    if (!text.toLowerCase().startsWith('https://')) {
      throw new Error('Expected a JobResult, a JSON string, or an https result_url');
    }
    return { url: text };
  }
  if (!isPlainObject(result)) throw new Error('Expected a JobResult, a JSON string, or an https result_url');
  const inline = result.result as unknown;
  if (inline) {
    if (typeof inline === 'string' || isPlainObject(inline)) return { inline };
    throw new TypeError('Job result has an inline result that is neither a JSON string nor an object');
  }
  if (!result.result_url) {
    throw new Error("Job result has neither inline 'result' nor 'result_url' (is the job done?)");
  }
  return { url: result.result_url };
}

function loadJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new DeapiError('Could not parse the video description result (invalid JSON)', { cause: err });
  }
}
