import { describe, expect, it } from 'vitest';
import { InsufficientPermissionsError } from '../src/index.js';
import { parseAccount, parsePaymentsPage, parseUsageReport } from '../src/types/account.js';
import { parseApiKey, parseApiKeysPage } from '../src/types/keys.js';
import { MockFetch, makeClient, type MockResponse } from './helpers.js';

const KEY = {
  id: 1234,
  name: 'ci',
  preview: 'sk-dp-1234-...abc',
  role: 'api',
  status: 'active',
  created_at: '2026-01-01T00:00:00Z',
  expires_at: null,
  last_used_at: null,
  ip_whitelist: [],
  ip_whitelist_count: 0,
  limit: null,
  reset_interval: 'none',
  limit_used: null,
  limit_remaining: null,
  limit_resets_at: null,
};
const USAGE: MockResponse = {
  json: {
    data: {
      from: '2026-01-01T00:00:00Z',
      to: '2026-01-08T00:00:00Z',
      group_by: 'day',
      currency: 'USD',
      totals: { cost: 1.5, requests: 10, errors: 1 },
      groups: [{ key: '2026-01-01', name: null, cost: 1.5, requests: 10, errors: 1 }],
    },
  },
};
const data = (value: unknown, status = 200): MockResponse => ({ status, json: { data: value } });

describe('availability', () => {
  it('client.balance() and client.account.balance()', async () => {
    const mock = new MockFetch().on('GET', 'account/balance', data({ balance: 100 }));
    const client = makeClient(mock);
    expect((await client.balance()).balance).toBe(100);
    expect((await client.account.balance()).balance).toBe(100);
  });
});

describe('account', () => {
  it('get()', async () => {
    const mock = new MockFetch().on(
      'GET',
      'account',
      data({ balance: 10.5, currency: 'USD', auto_top_up: { enabled: true, threshold: 5, amount: 20 }, future_field: 1 }),
    );
    const acc = await makeClient(mock).account.get();
    expect(mock.last.path).toBe('/api/v2/account');
    expect(acc.balance).toBe(10.5);
    expect(acc.currency).toBe('USD');
    expect(acc.auto_top_up).toEqual({ enabled: true, threshold: 5, amount: 20 });
    expect(acc.auto_topup_enabled).toBe(true);
    expect(acc.auto_topup_threshold).toBe(5);
    expect(acc.auto_topup_amount).toBe(20);
    expect(acc.future_field).toBe(1);
  });

  it('get() without auto_top_up', async () => {
    const acc = parseAccount({ balance: '3' });
    expect(acc.balance).toBe(3);
    expect(acc.auto_topup_enabled).toBeNull();
    expect(acc.auto_topup_amount).toBeNull();
    expect(Object.keys(acc)).toEqual(['balance']);
    expect(parseAccount({ auto_top_up: [] }).auto_top_up).toBeNull();
  });

  it('usage() params and report', async () => {
    const mock = new MockFetch().on('GET', 'account/usage', USAGE);
    const rep = await makeClient(mock).account.usage({
      from: new Date(Date.UTC(2026, 0, 1)),
      to: '2026-01-31',
      group_by: 'key',
      foo: 'bar',
    });
    const sp = mock.last.url.searchParams;
    expect(sp.get('from')).toBe('2026-01-01T00:00:00.000Z');
    expect(sp.get('to')).toBe('2026-01-31');
    expect(sp.get('group_by')).toBe('key');
    expect(sp.get('foo')).toBe('bar');
    expect(rep.cost).toBe(1.5);
    expect(rep.requests).toBe(10);
    expect(rep.errors).toBe(1);
    expect(rep.groups?.[0]?.key).toBe('2026-01-01');
    expect(rep.groups?.[0]?.requests).toBe(10);
    expect(rep.totals?.cost).toBe(1.5);
    expect(rep.currency).toBe('USD');
    expect(rep.group_by).toBe('day');
    expect(rep.from).toBe('2026-01-01T00:00:00Z');
    expect(rep.to).toBe('2026-01-08T00:00:00Z');
  });

  it('usage() accepts a bare list of groups', async () => {
    const mock = new MockFetch().on('GET', 'account/usage', data([{ key: 1 }]));
    const rep = await makeClient(mock).account.usage();
    expect(rep.groups?.[0]?.key).toBe(1);
    expect(rep.cost).toBeNull();
  });

  it('usage() without params sends no query', async () => {
    const mock = new MockFetch().on('GET', 'account/usage', USAGE);
    await makeClient(mock).account.usage();
    expect([...mock.last.url.searchParams.keys()]).toEqual([]);
  });

  it('payments()', async () => {
    const mock = new MockFetch().on('GET', 'account/payments', {
      json: {
        data: [
          { id: 1, status: 'paid', amount: 20, currency: 'USD', provider: 'stripe', created_at: '2026-01-01T00:00:00Z' },
        ],
        links: { first: 'x', last: 'y', prev: null, next: null },
        meta: { current_page: 1, from: 1, to: 1, last_page: 1, per_page: 15, total: 1 },
      },
    });
    const page = await makeClient(mock).account.payments({ page: 2, limit: 100 });
    const sp = mock.last.url.searchParams;
    expect(sp.get('page')).toBe('2');
    expect(sp.get('limit')).toBe('100');
    expect(page.data[0]?.status).toBe('paid');
    expect(page.data[0]?.provider).toBe('stripe');
    expect(page.meta?.total).toBe(1);
    expect(page.meta?.from).toBe(1);
    expect(page.meta?.to).toBe(1);
  });

  it('payments() lenient page', () => {
    const page = parsePaymentsPage({ data: [{ amount: '2.5' }], links: [], meta: [] });
    expect(page.data[0]?.amount).toBe(2.5);
    expect(page.links).toBeNull();
    expect(page.meta).toBeNull();
    expect(parsePaymentsPage({}).data).toEqual([]);
  });

  it('an API-role key gets InsufficientPermissionsError', async () => {
    const mock = new MockFetch().on('GET', 'account', {
      status: 403,
      json: { message: 'Forbidden.', code: 'insufficient_permissions' },
    });
    await expect(makeClient(mock).account.get()).rejects.toBeInstanceOf(InsufficientPermissionsError);
  });
});

describe('keys', () => {
  it('current()', async () => {
    const mock = new MockFetch().on('GET', 'key', data(KEY));
    const k = await makeClient(mock).keys.current();
    expect(mock.last.path).toBe('/api/v2/key');
    expect(k.id).toBe(1234);
    expect(k.role).toBe('api');
    expect(k.limit).toBeNull();
    expect(k.ip_whitelist).toEqual([]);
  });

  it('currentUsage()', async () => {
    const mock = new MockFetch().on('GET', 'key/usage', USAGE);
    const rep = await makeClient(mock).keys.currentUsage({ group_by: 'model', from: '2026-01-01' });
    expect(mock.last.url.searchParams.get('group_by')).toBe('model');
    expect(mock.last.url.searchParams.get('from')).toBe('2026-01-01');
    expect(rep.cost).toBe(1.5);
  });

  it('list()', async () => {
    const mock = new MockFetch().on('GET', 'keys', {
      json: { data: [KEY], meta: { current_page: 1, last_page: 2, per_page: 15, total: 20 } },
    });
    const page = await makeClient(mock).keys.list({ page: 2, per_page: 20 });
    expect(mock.last.url.searchParams.get('page')).toBe('2');
    expect(mock.last.url.searchParams.get('per_page')).toBe('20');
    expect(page.data[0]?.id).toBe(1234);
    expect(page.meta?.last_page).toBe(2);
    expect(page.links).toBeNull();
  });

  it('list() without params sends no query', async () => {
    const mock = new MockFetch().on('GET', 'keys', { json: { data: [KEY] } });
    expect((await makeClient(mock).keys.list()).data).toHaveLength(1);
    expect(mock.last.url.search).toBe('');
  });

  it('get() and usage()', async () => {
    const mock = new MockFetch().on('GET', 'keys/5/usage', USAGE).on('GET', 'keys/5', data({ ...KEY, id: 5 }));
    const client = makeClient(mock);
    expect((await client.keys.get(5)).id).toBe(5);
    expect((await client.keys.usage(5, { to: '2026-02-01' })).requests).toBe(10);
    expect(mock.last.path).toBe('/api/v2/keys/5/usage');
    expect(mock.last.url.searchParams.get('to')).toBe('2026-02-01');
  });

  it('create() exposes the secret and sends only the given fields', async () => {
    const mock = new MockFetch().on('POST', 'keys', data({ ...KEY, id: 9, secret: 'sk-dp-9-placeholder' }, 201)); // leak-check: allow secret-assignment
    const k = await makeClient(mock).keys.create({
      name: 'ci',
      expires_at: new Date(Date.UTC(2027, 0, 1)),
      limit: 25,
      reset_interval: 'monthly',
      ip_whitelist: ['192.0.2.1'],
    });
    expect(mock.last.method).toBe('POST');
    expect(mock.last.json).toEqual({
      name: 'ci',
      expires_at: '2027-01-01T00:00:00.000Z',
      limit: 25,
      reset_interval: 'monthly',
      ip_whitelist: ['192.0.2.1'],
    });
    expect(k.secret).toBe('sk-dp-9-placeholder');
    expect(k.id).toBe(9);
  });

  it('create() with a role', async () => {
    const mock = new MockFetch().on('POST', 'keys', data({ ...KEY, secret: 's' }, 201));
    await makeClient(mock).keys.create({ name: 'x', role: 'api' });
    expect(mock.last.json).toEqual({ name: 'x', role: 'api' });
  });

  it('create() minimal body; null / undefined fields are dropped; extras pass through', async () => {
    const mock = new MockFetch().on('POST', 'keys', data({ ...KEY, secret: 's' }, 201));
    const client = makeClient(mock);
    await client.keys.create({ name: 'x' });
    expect(mock.last.json).toEqual({ name: 'x' });
    await client.keys.create({ name: 'x', limit: null, expires_at: undefined, note: 'n' });
    expect(mock.last.json).toEqual({ name: 'x', note: 'n' });
  });

  it('update() sends only the given fields', async () => {
    const mock = new MockFetch().on('PATCH', 'keys/5', data({ ...KEY, id: 5, status: 'revoked' }));
    const k = await makeClient(mock).keys.update(5, { active: false });
    expect(mock.last.method).toBe('PATCH');
    expect(mock.last.json).toEqual({ active: false });
    expect(k.status).toBe('revoked');
  });

  it('update() can clear fields with null', async () => {
    const mock = new MockFetch().on('PATCH', 'keys/5', data(KEY));
    await makeClient(mock).keys.update(5, { limit: null, ip_whitelist: [], expires_at: null, reset_interval: undefined });
    expect(mock.last.json).toEqual({ limit: null, ip_whitelist: [], expires_at: null });
  });

  it('update() formats a Date', async () => {
    const mock = new MockFetch().on('PATCH', 'keys/5', data(KEY));
    await makeClient(mock).keys.update(5, { expires_at: new Date(Date.UTC(2027, 5, 1)) });
    expect(mock.last.json).toEqual({ expires_at: '2027-06-01T00:00:00.000Z' });
  });

  it('delete() resolves to undefined', async () => {
    const mock = new MockFetch().on('DELETE', 'keys/5', { json: { message: 'deleted' } });
    expect(await makeClient(mock).keys.delete(5)).toBeUndefined();
    expect(mock.last.method).toBe('DELETE');
    expect(mock.last.path).toBe('/api/v2/keys/5');
  });

  it('a key id that is not a plain id is refused before anything is sent', async () => {
    const mock = new MockFetch().on('*', /.*/, data(KEY));
    const client = makeClient(mock);
    for (const bad of ['a/b', '..', '../account', '5?x=1', '5#f', '', ' 5', '%2e%2e', '1.5']) {
      await expect(client.keys.get(bad)).rejects.toThrow(/keyId must be an id/);
      await expect(client.keys.delete(bad)).rejects.toThrow(/keyId must be an id/);
      await expect(client.keys.update(bad, { name: 'x' })).rejects.toThrow(/keyId must be an id/);
      await expect(client.keys.usage(bad)).rejects.toThrow(/keyId must be an id/);
    }
    await expect(client.keys.get(Number.NaN)).rejects.toThrow(TypeError);
    expect(mock.calls).toHaveLength(0);
    await client.keys.get(42);
    await client.keys.get('key_7-a');
    expect(mock.calls.map((c) => c.path)).toEqual(['/api/v2/keys/42', '/api/v2/keys/key_7-a']);
  });
});

describe('key types', () => {
  it('parseApiKey coerces numbers and normalises ip_whitelist', () => {
    const k = parseApiKey({ id: '7', limit: '2.5', ip_whitelist: null, extra: true });
    expect(k.id).toBe(7);
    expect(k.limit).toBe(2.5);
    expect(k.ip_whitelist).toEqual([]);
    expect(k.extra).toBe(true);
  });

  it('parseApiKey requires an id', () => {
    expect(() => parseApiKey({ name: 'x' })).toThrow('id');
  });

  it('parseApiKeysPage is lenient', () => {
    const page = parseApiKeysPage({ data: [KEY], links: [], meta: 'x' });
    expect(page.links).toBeNull();
    expect(page.meta).toBeNull();
    expect(parseApiKeysPage({}).data).toEqual([]);
  });

  it('parseUsageReport computed shortcuts are not serialised', () => {
    const rep = parseUsageReport({ totals: { cost: '1.25', requests: 3 } });
    expect(rep.cost).toBe(1.25);
    expect(rep.requests).toBe(3);
    expect(rep.errors).toBeNull();
    expect(JSON.parse(JSON.stringify(rep))).toEqual({ totals: { cost: 1.25, requests: 3 } });
  });
});
