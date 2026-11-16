import { normalizeFile, type FileInput, type NormalizedFile } from '../files.js';
import type { FormValue, HttpClient, RequestCallOptions } from '../http.js';
import { formBool, webhookFields, type WebhookParams } from '../payload.js';
import { jobFromResponse, type Job } from '../polling.js';
import { parsePriceResult, type PriceResult } from '../types/common.js';
import { unwrapData } from '../utils.js';

/** Parameters for {@link OCR.extract} (image-to-text job). */
export interface OCRExtractParams extends WebhookParams {
  image: FileInput;
  model: string;
  language?: string | null | undefined;
  /** Output format, e.g. `"json"`. */
  format?: string | null | undefined;
  return_result_in_response?: boolean | null | undefined;
}

/** Parameters for {@link OCR.extractPrice}: pass the `image`, or its `width` and `height`. */
export interface OCRExtractPriceParams {
  model: string;
  image?: FileInput | null | undefined;
  width?: number | null | undefined;
  height?: number | null | undefined;
  language?: string | null | undefined;
}

const isSet = <T>(v: T | null | undefined): v is T => v !== undefined && v !== null;

/** Image-to-text (OCR) (`/images/ocr`). */
export class OCR {
  constructor(private readonly http: HttpClient) {}

  /** Submit an image-to-text (OCR) job. */
  async extract(params: OCRExtractParams, options: RequestCallOptions = {}): Promise<Job> {
    const url = this.http.resolveEndpoint('img2txt');
    const webhook = webhookFields(params.webhook_url, params.webhook_secret);
    const data: Record<string, FormValue> = { model: params.model };
    if (isSet(params.language)) data.language = params.language;
    if (isSet(params.format)) data.format = params.format;
    if (isSet(params.return_result_in_response)) {
      data.return_result_in_response = formBool(params.return_result_in_response);
    }
    Object.assign(data, webhook);
    const files: Array<[string, NormalizedFile]> = [['image', normalizeFile(params.image, 'image')]];
    const resp = await this.http.post(url, { data, files, ...options });
    return jobFromResponse(this.http, resp);
  }

  /** Calculate the price of image-to-text (OCR): pass the `image`, or its `width` and `height`. */
  async extractPrice(params: OCRExtractPriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const url = this.http.resolveEndpoint('img2txt_price');
    let resp: unknown;
    if (isSet(params.image)) {
      const data: Record<string, FormValue> = { model: params.model };
      if (isSet(params.language)) data.language = params.language;
      resp = await this.http.post(url, { data, files: [['image', normalizeFile(params.image, 'image')]], ...options });
    } else {
      const payload: Record<string, unknown> = { model: params.model };
      if (isSet(params.language)) payload.language = params.language;
      if (isSet(params.width)) payload.width = params.width;
      if (isSet(params.height)) payload.height = params.height;
      resp = await this.http.post(url, { json: payload, ...options });
    }
    return parsePriceResult(unwrapData(resp));
  }
}
