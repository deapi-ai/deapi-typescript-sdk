import type { HttpClient, RequestCallOptions } from '../http.js';
import { webhookFields, type WebhookParams } from '../payload.js';
import { jobFromResponse, type Job } from '../polling.js';
import { parsePriceResult, type PriceResult } from '../types/common.js';
import { unwrapData } from '../utils.js';

export interface EmbeddingPriceParams {
  /** Text, or a list of texts, to embed. */
  input: string | string[];
  model: string;
  return_result_in_response?: boolean | undefined;
}

export interface EmbeddingParams extends EmbeddingPriceParams, WebhookParams {}

function buildPayload(params: EmbeddingParams): Record<string, unknown> {
  const payload: Record<string, unknown> = { input: params.input, model: params.model };
  if (params.return_result_in_response !== undefined && params.return_result_in_response !== null) {
    payload.return_result_in_response = params.return_result_in_response;
  }
  return { ...payload, ...webhookFields(params.webhook_url, params.webhook_secret) };
}

/** Text embeddings (`POST /embeddings`). */
export class Embeddings {
  constructor(private readonly http: HttpClient) {}

  /** Submit a text-to-embedding job. */
  async create(params: EmbeddingParams, options: RequestCallOptions = {}): Promise<Job> {
    const resp = await this.http.post(this.http.resolveEndpoint('txt2embedding'), { json: buildPayload(params), ...options });
    return jobFromResponse(this.http, resp);
  }

  /** Calculate the price of a text-to-embedding job. */
  async createPrice(params: EmbeddingPriceParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    const resp = await this.http.post(this.http.resolveEndpoint('txt2embedding_price'), {
      json: buildPayload({ input: params.input, model: params.model, return_result_in_response: params.return_result_in_response }),
      ...options,
    });
    return parsePriceResult(unwrapData(resp));
  }
}
