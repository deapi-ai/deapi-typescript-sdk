import { MAX_PAGES } from '../cards.js';
import type { HttpClient, QueryValue, RequestCallOptions } from '../http.js';
import { parseModelsResponse, type ModelInfo, type ModelsResponse } from '../types/common.js';

/** Server-side page-size cap for `GET /models` (`limit` is capped at 50 by the API). */
export const MAX_PAGE_SIZE = 50;

/** Filters shared by {@link Models.list} and {@link Models.listAll}. */
export interface ModelFilterParams {
  /** Only models supporting any of these inference types (e.g. `txt2img`). */
  inference_types?: string[] | undefined;
  /** Only models with any of these tags (`new`, `beta`, ...). */
  tags?: string[] | undefined;
  /** `id`, `name`, `created_at` or `updated_at`, optionally prefixed with `-` (default `-created_at`). */
  sort?: string | undefined;
}

export interface ModelListParams extends ModelFilterParams {
  /** Page size (server default 50, cap 50). Not sent when unset. */
  limit?: number | undefined;
  /** 1-based page number. Default 1. */
  page?: number | undefined;
  /** @deprecated Alias of `limit` (`limit` wins). */
  per_page?: number | undefined;
}

function buildParams(http: HttpClient, params: ModelListParams): Record<string, QueryValue> {
  let limit = params.limit;
  if (params.per_page !== undefined && params.per_page !== null) {
    http.logger.warn("[deapi] 'per_page' is a deprecated alias of 'limit'; use 'limit' instead.");
    if (limit === undefined || limit === null) limit = params.per_page;
  }
  const query: Record<string, QueryValue> = { page: params.page ?? 1 };
  if (limit !== undefined && limit !== null) query.limit = limit;
  if (params.inference_types) query['filter[inference_types]'] = params.inference_types.join(',');
  if (params.tags) query['filter[tags]'] = params.tags.join(',');
  if (params.sort !== undefined && params.sort !== null) query.sort = params.sort;
  return query;
}

/** `meta.last_page` decides; without it, a full page means more may follow (never stop on a short one early). */
function morePages(resp: ModelsResponse, page: number): boolean {
  if (resp.data.length === 0) return false;
  const last = resp.meta?.last_page;
  if (last) return page < last;
  return resp.data.length >= MAX_PAGE_SIZE;
}

/** The model catalogue (`GET /models`). */
export class Models {
  constructor(private readonly http: HttpClient) {}

  /**
   * List one page of available models with optional filtering.
   *
   * `limit` is the page size (default 50, server cap 50). `per_page` is a deprecated alias for
   * `limit`. `tags` filters by model tag (`new`, `beta`, ...); `sort` is one of `id`, `name`,
   * `created_at`, `updated_at`, optionally prefixed with `-` (default `-created_at`).
   * Check `response.meta.last_page` to know whether more pages exist, or use {@link listAll}.
   */
  async list(params: ModelListParams = {}, options: RequestCallOptions = {}): Promise<ModelsResponse> {
    const resp = await this.http.get(this.http.resolveEndpoint('models'), {
      params: buildParams(this.http, params),
      ...options,
    });
    return parseModelsResponse(resp);
  }

  /** Fetch every page (`limit` 50, at most `MAX_PAGES` = 50 pages) and return all models. */
  async listAll(params: ModelFilterParams = {}, options: RequestCallOptions = {}): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    for (let page = 1; ; page++) {
      const resp = await this.list({
        limit: MAX_PAGE_SIZE,
        page,
        inference_types: params.inference_types,
        tags: params.tags,
        sort: params.sort,
      }, options);
      models.push(...resp.data);
      if (!morePages(resp, page)) return models;
      // Hard cap: a server reporting a wrong last_page must not make listAll() loop forever.
      if (page >= MAX_PAGES) {
        const last = resp.meta?.last_page;
        this.http.logger.warn(
          `[deapi] models.listAll() stopped after ${MAX_PAGES} pages (${models.length} models)` +
            (last ? ` although the API reports ${last} pages` : '') +
            '; the list may be truncated. Narrow it with inference_types / tags.',
        );
        return models;
      }
    }
  }

  /** Find a model by slug in the full catalogue, or `undefined` if not available. */
  async get(slug: string, options: RequestCallOptions = {}): Promise<ModelInfo | undefined> {
    return (await this.listAll({}, options)).find((m) => m.slug === slug);
  }
}
