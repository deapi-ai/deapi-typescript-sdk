import { isPlainObject, toNumber } from '../utils.js';

/** Full page text: `true` (the API's default length), or `{ max_length }` characters per page. */
export type WebTextOption = boolean | { max_length?: number };

/** `true`, or `{ query }` to steer excerpts / a summary towards a question. */
export type WebQueryOption = boolean | { query?: string };

/** Page content to return with each search result. */
export interface WebContentOptions {
  /** The page as clean text (included in the search price). */
  text?: WebTextOption;
  /** The passages most relevant to the query (included in the search price). */
  excerpts?: WebQueryOption;
  /** An AI-written summary of each result (`balanced` mode only; billed per result). */
  summary?: WebQueryOption;
  /** Re-fetch a page whose stored copy is older than this many hours; `0` = live (`balanced` only). */
  freshness_hours?: number;
  [key: string]: unknown;
}

/**
 * Whether a page could be read: `ok`, `not_found`, `target_error`, `timeout`, `blocked`,
 * `unsupported_url` or `unknown` (open list).
 */
export type WebPageStatus =
  | 'ok'
  | 'not_found'
  | 'target_error'
  | 'timeout'
  | 'blocked'
  | 'unsupported_url'
  | 'unknown'
  | (string & {});

/**
 * One result page. Fields the page does not provide are left out (check for presence, not `null`).
 * `text`, `excerpts` and `summary` are present when requested. Unknown fields are kept.
 */
export interface WebPage {
  url: string;
  /** Always set by `contents()`; pages that are not `ok` carry only `url` and `status`. */
  status?: WebPageStatus;
  title?: string;
  /** ISO 8601 date-time. */
  published_at?: string;
  author?: string;
  image?: string;
  favicon?: string;
  text?: string;
  excerpts?: string[];
  summary?: string;
  [key: string]: unknown;
}

/** Result of `web.search()` / `web.contents()`. */
export interface WebResult {
  /** Identifies the call in your usage report (and for support); there is nothing to poll. */
  request_id: string;
  /** USD charged; `0` when the call was not charged. */
  cost: number;
  results: WebPage[];
  [key: string]: unknown;
}

/** Validate a web search / contents response. Throws `TypeError` on a malformed value. */
export function parseWebResult(value: unknown): WebResult {
  if (!isPlainObject(value)) {
    throw new TypeError(`Invalid web result: expected an object, got ${value === null ? 'null' : typeof value}`);
  }
  if (!Array.isArray(value.results)) throw new TypeError("Invalid web result: missing 'results'");
  const results = value.results.map((page, i) => {
    if (!isPlainObject(page) || typeof page.url !== 'string') {
      throw new TypeError(`Invalid web result: results[${i}] has no 'url'`);
    }
    return page as WebPage;
  });
  return {
    ...value,
    request_id: typeof value.request_id === 'string' ? value.request_id : String(value.request_id ?? ''),
    cost: toNumber(value.cost) ?? 0,
    results,
  };
}
