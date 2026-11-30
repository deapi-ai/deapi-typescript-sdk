import { IMAGE_EDIT_KEYS, IMAGE_KEYS, fillPayload } from '../cards.js';
import { normalizeFile, normalizeFiles, type FileInput, type NormalizedFile } from '../files.js';
import type { FormValue, HttpClient, RequestCallOptions } from '../http.js';
import { dropNone, formBool, webhookFields, type WebhookParams } from '../payload.js';
import { jobFromResponse, type Job } from '../polling.js';
import { parsePriceResult, type PriceResult } from '../types/common.js';
import { unwrapData } from '../utils.js';

/** A LoRA adapter and its weight. */
export interface LoraWeight {
  name: string;
  weight: number;
  [key: string]: unknown;
}

/** Parameters for {@link Images.generatePrice} (text-to-image price quote). */
export interface ImageGeneratePriceParams {
  prompt: string;
  model: string;
  /** Taken from the model card when unset. */
  width?: number | null | undefined;
  /** Taken from the model card when unset. */
  height?: number | null | undefined;
  /** Defaults to -1 (random) when unset. */
  seed?: number | null | undefined;
  negative_prompt?: string | null | undefined;
  loras?: LoraWeight[] | null | undefined;
  guidance?: number | null | undefined;
  /** Taken from the model card when unset. */
  steps?: number | null | undefined;
  /** Model tier such as `"low"` / `"medium"` / `"high"`. */
  quality?: string | null | undefined;
}

/** Parameters for {@link Images.generate} (text-to-image job). */
export interface ImageGenerateParams extends ImageGeneratePriceParams, WebhookParams {
  /** Boost the prompt inside the job (the boost fee is billed on the job). */
  enhance_prompt?: boolean | null | undefined;
}

/** Parameters for {@link Images.transformPrice} (image edit price quote). */
export interface ImageTransformPriceParams {
  prompt: string;
  model: string;
  /** Taken from the model card when unset. */
  steps?: number | null | undefined;
  /** Defaults to -1 (random) when unset. */
  seed?: number | null | undefined;
  /** One source image. Pass either `image` or `images`, not both. */
  image?: FileInput | null | undefined;
  /**
   * Several source images (sent as `images[]`; the per-model maximum is `max_input_images` on the
   * model card). Pass either `image` or `images`, not both.
   */
  images?: FileInput[] | null | undefined;
  negative_prompt?: string | null | undefined;
  loras?: LoraWeight[] | null | undefined;
  /**
   * Output width. Unset keeps the width of the (first) source image. Only models whose card has
   * `supports_custom_output_size` accept another size.
   */
  width?: number | null | undefined;
  /**
   * Output height. Unset keeps the height of the (first) source image. Only models whose card has
   * `supports_custom_output_size` accept another size.
   */
  height?: number | null | undefined;
  guidance?: number | null | undefined;
  /** Model tier such as `"low"` / `"medium"` / `"high"`. */
  quality?: string | null | undefined;
}

/** Parameters for {@link Images.transform} (image-to-image edit job). */
export interface ImageTransformParams extends ImageTransformPriceParams, WebhookParams {
  /** Boost the prompt inside the job (the boost fee is billed on the job). */
  enhance_prompt?: boolean | null | undefined;
}

/** Parameters for {@link Images.upscale}. */
export interface ImageUpscaleParams extends WebhookParams {
  image: FileInput;
  model: string;
}

/** Parameters for {@link Images.removeBackground}. */
export interface ImageRemoveBackgroundParams extends WebhookParams {
  image: FileInput;
  model: string;
}

/** Parameters for size-priced quotes: pass the `image`, or its `width` and `height`. */
export interface ImageSizePriceParams {
  model: string;
  image?: FileInput | null | undefined;
  width?: number | null | undefined;
  height?: number | null | undefined;
}

/** Parameters for {@link Images.upscalePrice}. */
export type ImageUpscalePriceParams = ImageSizePriceParams;
/** Parameters for {@link Images.removeBackgroundPrice}. */
export type ImageRemoveBackgroundPriceParams = ImageSizePriceParams;

type Files = Array<[string, NormalizedFile]>;
type Payload = Record<string, unknown>;

const isSet = <T>(v: T | null | undefined): v is T => v !== undefined && v !== null;

function serializeLoras(loras: LoraWeight[]): LoraWeight[] {
  return loras.map((lora) => ({ ...lora }));
}

function buildTxt2ImgPayload(params: ImageGenerateParams): Payload {
  const payload: Payload = dropNone({
    prompt: params.prompt,
    model: params.model,
    width: params.width,
    height: params.height,
    seed: params.seed,
    negative_prompt: params.negative_prompt,
    guidance: params.guidance,
    steps: params.steps,
    quality: params.quality,
    enhance_prompt: params.enhance_prompt,
  });
  if (isSet(params.loras)) payload.loras = serializeLoras(params.loras);
  return { ...payload, ...webhookFields(params.webhook_url, params.webhook_secret) };
}

function checkImageArgs(image: unknown, images: unknown): void {
  if (isSet(image) && isSet(images)) throw new Error("Provide either 'image' or 'images', not both.");
}

/** Multipart text fields shared by edits and edits/price (loras as bracketed keys). */
function img2imgFields(params: ImageTransformPriceParams): Record<string, FormValue> {
  const data = dropNone({
    prompt: params.prompt,
    model: params.model,
    steps: params.steps,
    seed: params.seed,
    negative_prompt: params.negative_prompt,
    width: params.width,
    height: params.height,
    guidance: params.guidance,
    quality: params.quality,
  }) as Record<string, FormValue>;
  if (isSet(params.loras)) {
    serializeLoras(params.loras).forEach((lora, i) => {
      data[`loras[${i}][name]`] = lora.name;
      data[`loras[${i}][weight]`] = lora.weight;
    });
  }
  return data;
}

function img2imgFiles(image: FileInput | null | undefined, images: FileInput[] | null | undefined): Files {
  const files: Files = [];
  if (isSet(image)) {
    files.push(['image', normalizeFile(image, 'image')]);
  } else if (isSet(images)) {
    for (const f of normalizeFiles(images, 'image')) files.push(['images[]', f]);
  }
  return files;
}

function buildImg2ImgMultipart(params: ImageTransformParams): { data: Record<string, FormValue>; files: Files } {
  checkImageArgs(params.image, params.images);
  if (!isSet(params.image) && !isSet(params.images)) throw new Error("Either 'image' or 'images' is required.");
  const webhook = webhookFields(params.webhook_url, params.webhook_secret);
  const data = img2imgFields(params);
  if (isSet(params.enhance_prompt)) data.enhance_prompt = formBool(params.enhance_prompt);
  Object.assign(data, webhook);
  return { data, files: img2imgFiles(params.image, params.images) };
}

type PriceRequest = { json: Payload } | { data: Record<string, FormValue>; files: Files };

/** JSON or multipart body for edits/price: multipart when a source image is given. */
function buildImg2ImgPriceRequest(params: ImageTransformPriceParams): PriceRequest {
  checkImageArgs(params.image, params.images);
  if (!isSet(params.image) && !isSet(params.images)) {
    const payload: Payload = dropNone({
      prompt: params.prompt,
      model: params.model,
      steps: params.steps,
      seed: params.seed,
      negative_prompt: params.negative_prompt,
      width: params.width,
      height: params.height,
      guidance: params.guidance,
      quality: params.quality,
    });
    if (isSet(params.loras)) payload.loras = serializeLoras(params.loras);
    return { json: payload };
  }
  return { data: img2imgFields(params), files: img2imgFiles(params.image, params.images) };
}

/** JSON or multipart body for size-priced quotes: the image itself, or width/height. */
function buildSizePriceRequest(params: ImageSizePriceParams): PriceRequest {
  if (isSet(params.image)) {
    return { data: { model: params.model }, files: [['image', normalizeFile(params.image, 'image')]] };
  }
  return { json: dropNone({ model: params.model, width: params.width, height: params.height }) };
}

/** Image generation and transformation (`/images/...`). */
export class Images {
  constructor(private readonly http: HttpClient) {}

  /**
   * Submit a text-to-image generation job.
   *
   * Unset `width`, `height` and `steps` are taken from the model's `info.defaults` (one catalogue
   * request per client, cached; disable with `fillModelDefaults: false`) and `seed` defaults to -1
   * (random). `seed`, `steps` and `guidance` are otherwise only sent when set. `quality` is a model
   * tier such as `"low"` / `"medium"` / `"high"`. `enhance_prompt: true` boosts the prompt inside
   * the job (the boost fee is billed on the job).
   */
  async generate(params: ImageGenerateParams, options: RequestCallOptions = {}): Promise<Job> {
    const url = this.http.resolveEndpoint('txt2img');
    const payload = await fillPayload(this.http, buildTxt2ImgPayload(params), IMAGE_KEYS, { seed: true, signal: options.signal });
    const resp = await this.http.post(url, { json: payload, ...options });
    return jobFromResponse(this.http, resp);
  }

  /**
   * Calculate the price of a text-to-image generation.
   *
   * Unset `width`, `height` and `steps` are taken from the model's `info.defaults` (one catalogue
   * request per client, cached; disable with `fillModelDefaults: false`); `seed` defaults to -1
   * (random).
   */
  async generatePrice(params: ImageGeneratePriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const url = this.http.resolveEndpoint('txt2img_price');
    const payload = await fillPayload(
      this.http,
      buildTxt2ImgPayload({
        prompt: params.prompt,
        model: params.model,
        width: params.width,
        height: params.height,
        seed: params.seed,
        negative_prompt: params.negative_prompt,
        loras: params.loras,
        guidance: params.guidance,
        steps: params.steps,
        quality: params.quality,
      }),
      IMAGE_KEYS,
      { seed: true, signal: options.signal },
    );
    const resp = await this.http.post(url, { json: payload, ...options });
    return parsePriceResult(unwrapData(resp));
  }

  /**
   * Submit an image-to-image transformation (edit) job.
   *
   * Pass either `image` (one source) or `images` (several, sent as `images[]`; the per-model maximum
   * is `max_input_images` on the model card), not both.
   *
   * The output keeps the size of the (first) source image unless `width` / `height` are set (models
   * with `supports_custom_output_size` only). Unset `steps` is taken from the model's
   * `info.defaults` (one catalogue request per client, cached; disable with
   * `fillModelDefaults: false`); `seed` defaults to -1 (random).
   */
  async transform(params: ImageTransformParams, options: RequestCallOptions = {}): Promise<Job> {
    const url = this.http.resolveEndpoint('img2img');
    const { data, files } = buildImg2ImgMultipart(params);
    await fillPayload(this.http, data, IMAGE_EDIT_KEYS, { seed: true, form: true, signal: options.signal });
    const resp = await this.http.post(url, { data, files, ...options });
    return jobFromResponse(this.http, resp);
  }

  /**
   * Calculate the price of an image edit.
   *
   * Some models price by the input size, so pass the same `image` / `images` the job will use.
   * Without a source image the quote is sent as JSON.
   *
   * Filled like {@link Images.transform}: `width` / `height` are sent only when set, unset `steps`
   * is taken from the model's `info.defaults` (disable with `fillModelDefaults: false`) and `seed`
   * defaults to -1 (random).
   */
  async transformPrice(params: ImageTransformPriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const url = this.http.resolveEndpoint('img2img_price');
    const req = buildImg2ImgPriceRequest({
      prompt: params.prompt,
      model: params.model,
      steps: params.steps,
      seed: params.seed,
      image: params.image,
      images: params.images,
      negative_prompt: params.negative_prompt,
      loras: params.loras,
      width: params.width,
      height: params.height,
      guidance: params.guidance,
      quality: params.quality,
    });
    if ('json' in req) {
      await fillPayload(this.http, req.json, IMAGE_EDIT_KEYS, { seed: true, form: false, signal: options.signal });
    } else {
      await fillPayload(this.http, req.data, IMAGE_EDIT_KEYS, { seed: true, form: true, signal: options.signal });
    }
    const resp = await this.http.post(url, { ...req, ...options });
    return parsePriceResult(unwrapData(resp));
  }

  /** Submit an image upscale job. */
  async upscale(params: ImageUpscaleParams, options: RequestCallOptions = {}): Promise<Job> {
    const url = this.http.resolveEndpoint('img_upscale');
    const data = { model: params.model, ...webhookFields(params.webhook_url, params.webhook_secret) };
    const files: Files = [['image', normalizeFile(params.image, 'image')]];
    const resp = await this.http.post(url, { data, files, ...options });
    return jobFromResponse(this.http, resp);
  }

  /** Calculate the price of an image upscale (pass the `image`, or its `width` and `height`). */
  async upscalePrice(params: ImageUpscalePriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const url = this.http.resolveEndpoint('img_upscale_price');
    const resp = await this.http.post(url, { ...buildSizePriceRequest(params), ...options });
    return parsePriceResult(unwrapData(resp));
  }

  /** Submit an image background removal job. */
  async removeBackground(params: ImageRemoveBackgroundParams, options: RequestCallOptions = {}): Promise<Job> {
    const url = this.http.resolveEndpoint('img_rmbg');
    const data = { model: params.model, ...webhookFields(params.webhook_url, params.webhook_secret) };
    const files: Files = [['image', normalizeFile(params.image, 'image')]];
    const resp = await this.http.post(url, { data, files, ...options });
    return jobFromResponse(this.http, resp);
  }

  /** Calculate the price of an image background removal (pass the `image`, or its `width` and `height`). */
  async removeBackgroundPrice(params: ImageRemoveBackgroundPriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const url = this.http.resolveEndpoint('img_rmbg_price');
    const resp = await this.http.post(url, { ...buildSizePriceRequest(params), ...options });
    return parsePriceResult(unwrapData(resp));
  }
}
