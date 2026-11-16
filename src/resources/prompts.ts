import { normalizeFile, type FileInput, type NormalizedFile } from '../files.js';
import type { FormValue, HttpClient, RequestCallOptions } from '../http.js';
import { parsePriceResult, type PriceResult } from '../types/common.js';
import { isPlainObject, unwrapData } from '../utils.js';

/**
 * Inference types the prompt booster accepts (dot notation). Upscaling, background removal, OCR,
 * transcription and embeddings have no booster and are rejected with 422.
 */
export const PROMPT_BOOSTER_TYPES = [
  'images.generations',
  'images.edits',
  'videos.generations',
  'videos.animations',
  'audio.speech',
  'audio.music',
] as const;

/** A prompt booster `type` (see {@link PROMPT_BOOSTER_TYPES}). */
export type PromptBoosterType = (typeof PROMPT_BOOSTER_TYPES)[number];

/** Types that need a reference `image` alongside the prompt. */
export const PROMPT_BOOSTER_TYPES_REQUIRING_IMAGE = ['images.edits', 'videos.animations'] as const;

/** Parameters for {@link Prompts.enhance} and {@link Prompts.enhancePrice}. */
export interface EnhancePromptParams {
  prompt: string;
  /**
   * Dot-notation resource the prompt is for, e.g. `"images.generations"`, `"images.edits"`,
   * `"videos.animations"`, `"videos.generations"`, `"audio.speech"`, `"audio.music"`.
   */
  type: PromptBoosterType | (string & {});
  model_slug: string;
  negative_prompt?: string | null | undefined;
  /** Required for `images.edits` and `videos.animations`. */
  image?: FileInput | null | undefined;
}

/** Parameters for {@link Prompts.enhancePrice}. */
export type EnhancePromptPriceParams = EnhancePromptParams;

/** Result of the prompt enhancement endpoint. */
export interface EnhancePromptResult {
  prompt: string;
  negative_prompt: string | null;
  [key: string]: unknown;
}

/** Validate a prompt enhancement response. */
export function parseEnhancePromptResult(value: unknown): EnhancePromptResult {
  if (!isPlainObject(value)) {
    throw new TypeError(
      `Invalid enhance prompt result: expected an object, got ${value === null ? 'null' : typeof value}`,
    );
  }
  if (typeof value.prompt !== 'string') throw new TypeError('Invalid enhance prompt result: missing prompt');
  const negative = value.negative_prompt;
  if (negative !== undefined && negative !== null && typeof negative !== 'string') {
    throw new TypeError('Invalid enhance prompt result: negative_prompt must be a string or null');
  }
  return { ...value, prompt: value.prompt, negative_prompt: negative ?? null };
}

/**
 * Build the multipart parts for the unified prompt enhancer. The endpoint declares
 * `multipart/form-data` as its only content type, so the request is multipart even without an image.
 */
function buildEnhanceParts(params: EnhancePromptParams): {
  data: Record<string, FormValue>;
  files: Array<[string, NormalizedFile]>;
} {
  const data: Record<string, FormValue> = {
    prompt: params.prompt,
    type: params.type,
    model_slug: params.model_slug,
  };
  if (params.negative_prompt !== undefined && params.negative_prompt !== null) {
    data.negative_prompt = params.negative_prompt;
  }
  const files: Array<[string, NormalizedFile]> = [];
  if (params.image !== undefined && params.image !== null) files.push(['image', normalizeFile(params.image, 'image')]);
  return { data, files };
}

/**
 * Prompt booster (`/prompts/enhancements`).
 *
 * All prompt boosting goes through one endpoint that takes a `type` discriminator
 * (e.g. `"images.generations"`, `"videos.animations"`, `"audio.speech"`).
 */
export class Prompts {
  constructor(private readonly http: HttpClient) {}

  /**
   * Enhance a prompt via the unified v2 endpoint.
   *
   * `type` uses dot notation matching the API resource (e.g. `"images.generations"`,
   * `"images.edits"`, `"videos.animations"`, `"videos.generations"`, `"audio.speech"`,
   * `"audio.music"`). `image` is required for `images.edits` and `videos.animations`. Other types
   * (upscales, background removal, OCR, transcription, embeddings) are rejected with 422; see
   * {@link PromptBoosterType}. The returned `negative_prompt` is ignored by models without
   * negative-prompt support.
   */
  async enhance(params: EnhancePromptParams, options: RequestCallOptions = {}): Promise<EnhancePromptResult> {
    const url = this.http.resolveEndpoint('prompts_enhance');
    const resp = await this.http.post(url, { ...buildEnhanceParts(params), ...options });
    return parseEnhancePromptResult(unwrapData(resp));
  }

  /** Calculate the price of a prompt enhancement. */
  async enhancePrice(params: EnhancePromptPriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const url = this.http.resolveEndpoint('prompts_enhance_price');
    const resp = await this.http.post(url, { ...buildEnhanceParts(params), ...options });
    return parsePriceResult(unwrapData(resp));
  }
}
