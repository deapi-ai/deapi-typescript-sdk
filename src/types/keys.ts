import { toNumber } from '../utils.js';
import { asRecord, coerceNumbers, objectOrNull, type PaginationLinks, type PaginationMeta } from './common.js';

/** An API key as returned by `GET /key`, `GET /keys` and `GET /keys/{id}`. Never contains the secret. */
export interface ApiKey {
  id: number;
  name?: string | null;
  /** Masked key, e.g. `sk-dp-1234-...abc`. */
  preview?: string | null;
  /** `admin` | `api` */
  role?: string | null;
  /** `active` | `revoked` (disabled) | `expired` */
  status?: string | null;
  created_at?: string | null;
  expires_at?: string | null;
  last_used_at?: string | null;
  ip_whitelist: string[];
  ip_whitelist_count?: number | null;
  /** Spend cap, `null` = unlimited. */
  limit?: number | null;
  /** `none` | `daily` | `weekly` | `monthly` */
  reset_interval?: string | null;
  limit_used?: number | null;
  limit_remaining?: number | null;
  limit_resets_at?: string | null;
  [key: string]: unknown;
}

/** Response of `POST /keys`. `secret` is shown ONCE; store it immediately. */
export interface ApiKeyCreated extends ApiKey {
  secret?: string | null;
}

/** One page of the account's keys (`GET /keys`). */
export interface ApiKeysPage {
  data: ApiKey[];
  links?: PaginationLinks | null;
  meta?: PaginationMeta | null;
  [key: string]: unknown;
}

const KEY_NUMBERS = ['ip_whitelist_count', 'limit', 'limit_used', 'limit_remaining'] as const;

export function parseApiKey(value: unknown): ApiKey {
  const obj = asRecord(value, 'API key');
  const id = toNumber(obj.id);
  if (id === undefined) throw new TypeError('Invalid API key: missing id');
  const out: Record<string, unknown> = {
    ...obj,
    id,
    ip_whitelist: Array.isArray(obj.ip_whitelist) ? obj.ip_whitelist.map(String) : [],
  };
  coerceNumbers(out, KEY_NUMBERS);
  return out as ApiKey;
}

export function parseApiKeyCreated(value: unknown): ApiKeyCreated {
  return parseApiKey(value) as ApiKeyCreated;
}

export function parseApiKeysPage(value: unknown): ApiKeysPage {
  const obj = asRecord(value, 'API keys page');
  return {
    ...obj,
    data: Array.isArray(obj.data) ? obj.data.map(parseApiKey) : [],
    links: objectOrNull<PaginationLinks>(obj.links),
    meta: objectOrNull<PaginationMeta>(obj.meta),
  };
}
