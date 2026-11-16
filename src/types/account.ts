import { isPlainObject } from '../utils.js';
import { asRecord, coerceNumbers, objectOrNull, type PaginationLinks, type PaginationMeta } from './common.js';

/** Automatic top-up settings: top up `amount` when the balance falls to `threshold`. */
export interface AutoTopUp {
  enabled?: boolean | null;
  threshold?: number | null;
  /** `null` when no amount is configured. */
  amount?: number | null;
  [key: string]: unknown;
}

/** Account billing (`GET /account`): balance, currency and the `auto_top_up` block. */
export interface Account {
  balance?: number | null;
  currency?: string | null;
  auto_top_up?: AutoTopUp | null;
  /** `auto_top_up.enabled`, or `null`. Non-enumerable, computed. */
  readonly auto_topup_enabled: boolean | null;
  /** `auto_top_up.threshold`, or `null`. Non-enumerable, computed. */
  readonly auto_topup_threshold: number | null;
  /** `auto_top_up.amount`, or `null`. Non-enumerable, computed. */
  readonly auto_topup_amount: number | null;
  [key: string]: unknown;
}

/** One balance top-up (any status). */
export interface Payment {
  id?: unknown;
  amount?: number | null;
  currency?: string | null;
  /** `pending` | `paid` | `disputed` | `cancelled` | `failed` | `expired` */
  status?: string | null;
  provider?: string | null;
  created_at?: string | null;
  [key: string]: unknown;
}

/** One page of balance top-ups (`GET /account/payments`). */
export interface PaymentsPage {
  data: Payment[];
  links?: PaginationLinks | null;
  meta?: PaginationMeta | null;
  [key: string]: unknown;
}

export interface UsageTotals {
  cost?: number | null;
  requests?: number | null;
  errors?: number | null;
  [key: string]: unknown;
}

/** One bucket of a usage report. `key` is a date, type, model slug or key id depending on `group_by`. */
export interface UsageGroup {
  key?: string | number | null;
  name?: string | null;
  cost?: number | null;
  requests?: number | null;
  errors?: number | null;
  [key: string]: unknown;
}

/**
 * Cost, requests and errors over a time window (account-wide or per key).
 *
 * `totals` holds the grand total and `groups` one entry per `group_by` bucket. `cost`, `requests`
 * and `errors` are shortcuts to `totals`. The window is `from` / `to` (wire names).
 */
export interface UsageReport {
  from?: string | null;
  to?: string | null;
  group_by?: string | null;
  currency?: string | null;
  totals?: UsageTotals | null;
  groups?: UsageGroup[] | null;
  /** `totals.cost`, or `null`. Non-enumerable, computed. */
  readonly cost: number | null;
  /** `totals.requests`, or `null`. Non-enumerable, computed. */
  readonly requests: number | null;
  /** `totals.errors`, or `null`. Non-enumerable, computed. */
  readonly errors: number | null;
  [key: string]: unknown;
}

const USAGE_NUMBERS = ['cost', 'requests', 'errors'] as const;

function computed(obj: object, props: Record<string, () => unknown>): void {
  for (const [name, get] of Object.entries(props)) {
    Object.defineProperty(obj, name, { get, enumerable: false, configurable: true });
  }
}

export function parseAutoTopUp(value: unknown): AutoTopUp {
  const out: AutoTopUp = { ...asRecord(value, 'auto top-up') };
  coerceNumbers(out, ['threshold', 'amount']);
  return out;
}

export function parseAccount(value: unknown): Account {
  const out: Record<string, unknown> = { ...asRecord(value, 'account') };
  coerceNumbers(out, ['balance']);
  if (out.auto_top_up !== undefined) {
    out.auto_top_up = isPlainObject(out.auto_top_up) ? parseAutoTopUp(out.auto_top_up) : null;
  }
  const topUp = (): AutoTopUp | null => (out.auto_top_up as AutoTopUp | null | undefined) ?? null;
  computed(out, {
    auto_topup_enabled: () => topUp()?.enabled ?? null,
    auto_topup_threshold: () => topUp()?.threshold ?? null,
    auto_topup_amount: () => topUp()?.amount ?? null,
  });
  return out as Account;
}

export function parsePayment(value: unknown): Payment {
  const out: Payment = { ...asRecord(value, 'payment') };
  coerceNumbers(out, ['amount']);
  return out;
}

export function parsePaymentsPage(value: unknown): PaymentsPage {
  const obj = asRecord(value, 'payments page');
  return {
    ...obj,
    data: Array.isArray(obj.data) ? obj.data.map(parsePayment) : [],
    links: objectOrNull<PaginationLinks>(obj.links),
    meta: objectOrNull<PaginationMeta>(obj.meta),
  };
}

function parseUsageTotals(value: unknown): UsageTotals {
  const out: UsageTotals = { ...asRecord(value, 'usage totals') };
  coerceNumbers(out, USAGE_NUMBERS);
  return out;
}

function parseUsageGroup(value: unknown): UsageGroup {
  const out: UsageGroup = { ...asRecord(value, 'usage group') };
  coerceNumbers(out, USAGE_NUMBERS);
  return out;
}

/**
 * Parse a usage report. Accepts the `data` object, or (defensively) a bare list of groups.
 */
export function parseUsageReport(value: unknown): UsageReport {
  const obj = Array.isArray(value) ? { groups: value } : asRecord(value, 'usage report');
  const out: Record<string, unknown> = { ...obj };
  if (out.totals !== undefined) out.totals = isPlainObject(out.totals) ? parseUsageTotals(out.totals) : null;
  if (out.groups !== undefined) out.groups = Array.isArray(out.groups) ? out.groups.map(parseUsageGroup) : null;
  const totals = (): UsageTotals | null => (out.totals as UsageTotals | null | undefined) ?? null;
  computed(out, {
    cost: () => totals()?.cost ?? null,
    requests: () => totals()?.requests ?? null,
    errors: () => totals()?.errors ?? null,
  });
  return out as UsageReport;
}
