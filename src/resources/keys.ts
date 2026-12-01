import type { HttpClient, RequestCallOptions } from '../http.js';
import { pathSegment } from '../paths.js';
import { parseUsageReport, type UsageReport } from '../types/account.js';
import {
  parseApiKey,
  parseApiKeyCreated,
  parseApiKeysPage,
  type ApiKey,
  type ApiKeyCreated,
  type ApiKeysPage,
} from '../types/keys.js';
import { unwrapData } from '../utils.js';
import { pageParams, usageParams, type DateInput, type PageParams, type UsageParams } from './account.js';

/** Body of `POST /keys`. Extra keys are sent as-is. */
export interface KeyCreateParams {
  name: string;
  /** Expiry (ISO 8601 string or `Date`); omit for a key that never expires. */
  expires_at?: DateInput | null | undefined;
  /** Spend cap (0–999999.999999); omit / `null` = unlimited. */
  limit?: number | null | undefined;
  /** `none` (default) | `daily` | `weekly` | `monthly` */
  reset_interval?: 'none' | 'daily' | 'weekly' | 'monthly' | (string & {}) | null | undefined;
  /** At most 20 IPs / CIDR ranges. */
  ip_whitelist?: string[] | null | undefined;
  /** `api` (default); the created key's `role` is always `api`. */
  role?: string | null | undefined;
  [field: string]: unknown;
}

/**
 * Body of `PATCH /keys/{id}`. Only the fields present (not `undefined`) are sent; `null` clears
 * `expires_at` / `limit`. Extra keys are sent as-is.
 */
export interface KeyUpdateParams {
  /** `false` disables the key (`status` reads `revoked`), `true` re-enables it. */
  active?: boolean | undefined;
  expires_at?: DateInput | null | undefined;
  limit?: number | null | undefined;
  reset_interval?: 'none' | 'daily' | 'weekly' | 'monthly' | (string & {}) | null | undefined;
  ip_whitelist?: string[] | null | undefined;
  [field: string]: unknown;
}

const iso = (value: unknown): unknown => (value instanceof Date ? value.toISOString() : value);

function createBody(params: KeyCreateParams): Record<string, unknown> {
  const { name, role, expires_at, limit, reset_interval, ip_whitelist, ...extra } = params;
  const body: Record<string, unknown> = { name };
  const fields: Array<[string, unknown]> = [
    ['role', role],
    ['expires_at', iso(expires_at)],
    ['limit', limit],
    ['reset_interval', reset_interval],
    ['ip_whitelist', ip_whitelist],
  ];
  for (const [key, value] of fields) {
    if (value !== undefined && value !== null) body[key] = value;
  }
  return { ...body, ...extra };
}

function updateBody(params: KeyUpdateParams): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) body[key] = iso(value);
  }
  return body;
}

/**
 * API key inspection and management (API v2).
 *
 * `current()` and `currentUsage()` work with any key. Everything else needs an ADMIN key
 * (API-role keys get 403 `insufficient_permissions`).
 */
export class KeysResource {
  constructor(private readonly http: HttpClient) {}

  private keyUrl(keyId: number | string): string {
    // One path segment of letters, digits, '-' and '_' (key ids are integers): never another endpoint.
    return `${this.http.resolveEndpoint('keys')}/${pathSegment(keyId, 'keyId')}`;
  }

  /** The key sending the request (`GET /key`). Works with any key role. */
  async current(options: RequestCallOptions = {}): Promise<ApiKey> {
    return parseApiKey(unwrapData(await this.http.get(this.http.resolveEndpoint('key'), options)));
  }

  /**
   * Usage of the calling key (`GET /key/usage`). Works with any key role.
   *
   * `group_by` is one of `day`, `hour`, `type`, `model`.
   */
  async currentUsage(params: UsageParams = {}, options: RequestCallOptions = {}): Promise<UsageReport> {
    const resp = await this.http.get(this.http.resolveEndpoint('key_usage'), { params: usageParams(params), ...options });
    return parseUsageReport(unwrapData(resp));
  }

  /**
   * One page of the account's keys (`GET /keys`). ADMIN key only.
   *
   * `limit` is the page size (default 50, max 100; `per_page` is an alias, `limit` wins).
   */
  async list(params: PageParams = {}, options: RequestCallOptions = {}): Promise<ApiKeysPage> {
    const resp = await this.http.get(this.http.resolveEndpoint('keys'), { params: pageParams(params), ...options });
    return parseApiKeysPage(resp);
  }

  /** One key by id (`GET /keys/{id}`). ADMIN key only. */
  async get(keyId: number | string, options: RequestCallOptions = {}): Promise<ApiKey> {
    return parseApiKey(unwrapData(await this.http.get(this.keyUrl(keyId), options)));
  }

  /** Usage of any key of the account (`GET /keys/{id}/usage`). ADMIN key only. */
  async usage(keyId: number | string, params: UsageParams = {}, options: RequestCallOptions = {}): Promise<UsageReport> {
    const resp = await this.http.get(`${this.keyUrl(keyId)}/usage`, { params: usageParams(params), ...options });
    return parseUsageReport(unwrapData(resp));
  }

  /**
   * Create an API-role key (`POST /keys`). ADMIN key only.
   *
   * `reset_interval` is `none` (default), `daily`, `weekly` or `monthly`; `limit` is the spend cap
   * (0–999999.999999, omitted = unlimited); `ip_whitelist` holds at most 20 entries. `role` is `api`
   * (default); the created key's `role` is always `api`.
   * The returned `secret` is shown ONCE; store it immediately.
   */
  async create(params: KeyCreateParams, options: RequestCallOptions = {}): Promise<ApiKeyCreated> {
    const resp = await this.http.post(this.http.resolveEndpoint('keys'), { json: createBody(params), ...options });
    return parseApiKeyCreated(unwrapData(resp));
  }

  /**
   * Change a key (`PATCH /keys/{id}`). ADMIN key only.
   *
   * Only the fields you pass are sent; pass `null` to clear `expires_at` / `limit`. Disable a key
   * with `active: false` and re-enable it with `active: true` (the key's `status` then reads
   * `revoked` / `active`).
   */
  async update(keyId: number | string, params: KeyUpdateParams, options: RequestCallOptions = {}): Promise<ApiKey> {
    const resp = await this.http.patch(this.keyUrl(keyId), { json: updateBody(params), ...options });
    return parseApiKey(unwrapData(resp));
  }

  /** Permanently delete an API-role key (`DELETE /keys/{id}`). ADMIN key only. */
  async delete(keyId: number | string, options: RequestCallOptions = {}): Promise<void> {
    await this.http.delete(this.keyUrl(keyId), options);
  }
}
