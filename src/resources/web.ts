import { NotFoundError, markFeatureUnavailable } from '../errors.js';
import type { HttpClient, RequestCallOptions } from '../http.js';
import { parsePriceResult, type PriceResult } from '../types/common.js';
import { parseWebResult, type WebResult } from '../types/web.js';
import type { WebContentOptions, WebQueryOption, WebTextOption } from '../types/web.js';
import { isPlainObject, unwrapData } from '../utils.js';

/** Parameters of {@link Web.search} and {@link Web.searchPrice}. Extra keys are sent as given. */
export interface WebSearchParams {
  /** What to search for, in natural language. */
  query: string;
  /** What the results are for; helps rank them (it is not searched for, and does not change the price). */
  goal?: string | undefined;
  /** `balanced` (API default) or `quick` (faster and cheaper; no `summary`, no `freshness_hours`). */
  mode?: 'quick' | 'balanced' | (string & {}) | undefined;
  /** Maximum number of results (API default 10). */
  limit?: number | undefined;
  /** Return results from these bare hostnames only (`arxiv.org`; no scheme, path or wildcard). */
  only_domains?: string[] | undefined;
  /** Never return results from these hostnames. */
  skip_domains?: string[] | undefined;
  /** Only pages published on or after this date (ISO 8601 string or `Date`). */
  published_after?: string | Date | undefined;
  /** Only pages published on or before this date (ISO 8601 string or `Date`). */
  published_before?: string | Date | undefined;
  /** ISO 3166-1 alpha-2 code: a ranking preference, not a filter. */
  country?: string | undefined;
  /** Page content to return with each result; omit it for links, titles and metadata only. */
  include?: WebContentOptions | undefined;
  [key: string]: unknown;
}

/**
 * Parameters of {@link Web.contents} and {@link Web.contentsPrice}. At least one of `text`,
 * `excerpts` or `summary` is required. Extra keys are sent as given.
 */
export interface WebContentsParams {
  /** Pages to read: http(s) URLs, no duplicates. Results come back in the same order. */
  urls: string[];
  /** The page as clean text: `true`, or `{ max_length }`. */
  text?: WebTextOption | undefined;
  /** The most relevant passages: `true`, or `{ query }` to say what they should be about. */
  excerpts?: WebQueryOption | undefined;
  /** An AI-written summary: `true`, or `{ query }` to focus it. */
  summary?: WebQueryOption | undefined;
  /** Re-fetch a page whose stored copy is older than this many hours; `0` always fetches it live. */
  freshness_hours?: number | undefined;
  [key: string]: unknown;
}

const UNAVAILABLE_HINT = '(web search is not available for this account)';

function isoDate(value: string | Date | undefined): string | undefined {
  return value instanceof Date ? value.toISOString() : value;
}

function searchBody(params: WebSearchParams): Record<string, unknown> {
  if (!isPlainObject(params) || typeof params.query !== 'string' || !params.query.trim()) {
    throw new Error("'query' is required");
  }
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) if (value !== undefined) body[key] = value;
  if (params.published_after !== undefined) body.published_after = isoDate(params.published_after);
  if (params.published_before !== undefined) body.published_before = isoDate(params.published_before);
  return body;
}

function contentsBody(params: WebContentsParams): Record<string, unknown> {
  if (!isPlainObject(params) || !Array.isArray(params.urls) || params.urls.length === 0) {
    throw new Error("'urls' must be a non-empty array");
  }
  const wanted = (v: unknown): boolean => v !== undefined && v !== null && v !== false;
  if (!wanted(params.text) && !wanted(params.excerpts) && !wanted(params.summary)) {
    throw new Error("Request at least one of 'text', 'excerpts' or 'summary' (each is billed per page read)");
  }
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) if (value !== undefined) body[key] = value;
  return body;
}

/** Flag a 404 as "web search is not available for this account" (see {@link isWebUnavailable}). */
function webError(err: unknown): unknown {
  if (err instanceof NotFoundError) {
    markFeatureUnavailable(err, 'web');
    err.message = `${err.message} ${UNAVAILABLE_HINT}`;
  }
  return err;
}

/**
 * Web search and page contents (`client.web`): synchronous, the results are in the response (no
 * job, no polling, no webhook). Web search is in limited availability; accounts without access get
 * a 404 (recognise it with `isWebUnavailable(err)`).
 *
 * A call that fails is not charged; a `503` (`code`: `capacity`, `timeout`, `unavailable`,
 * `upstream_error`) can be retried, after `Retry-After` on `capacity`. The SDK retries a 429 like
 * any request, but never resends after a 5xx or a timeout (a timed-out call may have completed and
 * been charged).
 */
export class Web {
  constructor(private readonly http: HttpClient) {}

  private async post(operation: string, body: Record<string, unknown>, options: RequestCallOptions): Promise<unknown> {
    try {
      return await this.http.post(this.http.resolveEndpoint(operation), { json: body, ...options });
    } catch (err) {
      throw webError(err);
    }
  }

  /**
   * Search the web (`POST /web/search`). Returns ranked results, optionally with each page's
   * `text`, `excerpts` and `summary` (`include`), and the USD charged as `cost`.
   *
   * Optional fields are left out of a result when the page does not provide them.
   */
  async search(params: WebSearchParams, options: RequestCallOptions = {}): Promise<WebResult> {
    return parseWebResult(unwrapData(await this.post('web_search', searchBody(params), options)));
  }

  /** Quote a search (free): the same body as {@link search}. Depends on `mode`, `limit` and `summary`. */
  async searchPrice(params: WebSearchParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    return parsePriceResult(unwrapData(await this.post('web_search_price', searchBody(params), options)));
  }

  /**
   * Read known pages (`POST /web/contents`): each page's `text`, `excerpts` and/or `summary`, in
   * the order of `urls`. Every result has a `status`; pages that are not `ok` carry only `url` and
   * `status` and are not charged, and one failed URL does not fail the call.
   */
  async contents(params: WebContentsParams, options: RequestCallOptions = {}): Promise<WebResult> {
    return parseWebResult(unwrapData(await this.post('web_contents', contentsBody(params), options)));
  }

  /**
   * Quote a contents call (free): the same body as {@link contents}. The quote assumes every page
   * can be read, so the actual `cost` can be lower, never higher.
   */
  async contentsPrice(params: WebContentsParams, options: RequestCallOptions = {}): Promise<PriceResult> {
    return parsePriceResult(unwrapData(await this.post('web_contents_price', contentsBody(params), options)));
  }
}
