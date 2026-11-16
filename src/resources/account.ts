import type { HttpClient, QueryValue, RequestCallOptions } from '../http.js';
import { parseBalance, type Balance } from '../types/common.js';
import {
  parseAccount,
  parsePaymentsPage,
  parseUsageReport,
  type Account,
  type PaymentsPage,
  type UsageReport,
} from '../types/account.js';
import { unwrapData } from '../utils.js';

/** A point in time for usage windows: an ISO 8601 string (`2026-01-01`, `2026-01-01T00:00:00Z`) or a `Date`. */
export type DateInput = string | Date;

/** Query of the usage endpoints. Extra keys are sent as additional query parameters. */
export interface UsageParams {
  /** Start of the window (wire name `from`). */
  from?: DateInput | undefined;
  /** End of the window. */
  to?: DateInput | undefined;
  /** `day` | `hour` | `key` | `type` | `model` (`key` only for account usage). */
  group_by?: 'day' | 'hour' | 'key' | 'type' | 'model' | (string & {}) | undefined;
  [param: string]: QueryValue | Date;
}

/** Pagination of the list endpoints. Extra keys are sent as additional query parameters. */
export interface PageParams {
  /** Page size (default 50, max 100). Wins over `per_page`. */
  limit?: number | undefined;
  /** 1-based page number. */
  page?: number | undefined;
  /** Alias of `limit`. */
  per_page?: number | undefined;
  [param: string]: QueryValue;
}

function fmtTime(value: DateInput | undefined | null): string | undefined {
  if (value === undefined || value === null) return undefined;
  return value instanceof Date ? value.toISOString() : value;
}

/** Query for a usage endpoint: extra params, then `from` / `to` (ISO strings) and `group_by`. @internal */
export function usageParams(params: UsageParams = {}): Record<string, QueryValue> {
  const { from, to, group_by, ...extra } = params;
  const out: Record<string, QueryValue> = {};
  for (const [k, v] of Object.entries(extra)) out[k] = v instanceof Date ? v.toISOString() : v;
  if (from !== undefined && from !== null) out.from = fmtTime(from);
  if (to !== undefined && to !== null) out.to = fmtTime(to);
  if (group_by !== undefined && group_by !== null) out.group_by = group_by;
  return out;
}

/** Query for a paginated list endpoint (unset fields are not sent). @internal */
export function pageParams(params: PageParams = {}): Record<string, QueryValue> {
  const { limit, page, per_page, ...extra } = params;
  const out: Record<string, QueryValue> = { ...extra };
  if (limit !== undefined && limit !== null) out.limit = limit;
  if (page !== undefined && page !== null) out.page = page;
  if (per_page !== undefined && per_page !== null) out.per_page = per_page;
  return out;
}

/** Account billing and usage (API v2). Every call needs an ADMIN key (API-role keys get 403). */
export class AccountResource {
  constructor(private readonly http: HttpClient) {}

  /** Balance, currency and auto top-up settings (`GET /account`). ADMIN key only. */
  async get(options: RequestCallOptions = {}): Promise<Account> {
    const resp = await this.http.get(this.http.resolveEndpoint('account'), options);
    return parseAccount(unwrapData(resp));
  }

  /** Current balance (`GET /account/balance`). ADMIN key only. */
  async balance(options: RequestCallOptions = {}): Promise<Balance> {
    const resp = await this.http.get(this.http.resolveEndpoint('balance'), options);
    return parseBalance(unwrapData(resp));
  }

  /**
   * Usage of the whole account (`GET /account/usage`). ADMIN key only.
   *
   * `group_by` is one of `day`, `hour`, `key`, `type`, `model`.
   */
  async usage(params: UsageParams = {}, options: RequestCallOptions = {}): Promise<UsageReport> {
    const resp = await this.http.get(this.http.resolveEndpoint('account_usage'), {
      params: usageParams(params),
      ...options,
    });
    return parseUsageReport(unwrapData(resp));
  }

  /**
   * One page of balance top-ups (`GET /account/payments`). ADMIN key only.
   *
   * `limit` is the page size (default 50, max 100; `per_page` is an alias, `limit` wins).
   * Items carry `id`, `amount`, `currency`, `status`, `provider` and `created_at`.
   */
  async payments(params: PageParams = {}, options: RequestCallOptions = {}): Promise<PaymentsPage> {
    const resp = await this.http.get(this.http.resolveEndpoint('account_payments'), {
      params: pageParams(params),
      ...options,
    });
    return parsePaymentsPage(resp);
  }
}
