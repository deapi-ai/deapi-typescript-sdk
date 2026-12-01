/** The bounded 429 policy: a long Retry-After is thrown at once; postRateLimitRetries caps resends of writes. */
import { describe, expect, it } from 'vitest';
import { HttpClient, RateLimitError } from '../src/index.js';
import { resolveConfig } from '../src/config.js';
import { MockFetch, makeClient, recordSleeps, type MockResponse } from './helpers.js';

const limited = (seconds = 1): MockResponse => ({ status: 429, headers: { 'Retry-After': String(seconds) }, json: { message: 'slow down' } });
const ok: MockResponse = { json: { data: { request_id: 'r1' } } };

describe('postRateLimitRetries', () => {
  it('defaults to maxRetries (unchanged behaviour)', async () => {
    expect(resolveConfig({ apiKey: 'k' }).postRateLimitRetries).toBeUndefined();
    const mock = new MockFetch().on('POST', 'x', limited(), limited(), limited(), ok);
    const client = makeClient(mock);
    recordSleeps(client);
    await client.http.post('x', { json: {} });
    expect(mock.calls).toHaveLength(4);
  });

  it('0 throws the first 429 of a POST, with the server retryAfter', async () => {
    const mock = new MockFetch().on('POST', 'x', limited(30), ok);
    const client = makeClient(mock, { postRateLimitRetries: 0 });
    const sleeps = recordSleeps(client);
    const err = await client.http.post('x', { json: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter).toBe(30);
    expect(mock.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('1 sends a POST / PATCH / DELETE / PUT at most twice', async () => {
    for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
      const mock = new MockFetch().on(method, 'x', limited());
      const client = makeClient(mock, { postRateLimitRetries: 1 });
      recordSleeps(client);
      await expect(client.http.request(method, 'x')).rejects.toBeInstanceOf(RateLimitError);
      expect(mock.calls).toHaveLength(2);
    }
  });

  it('does not limit GET (still maxRetries)', async () => {
    const mock = new MockFetch().on('GET', 'x', limited(), limited(), ok);
    const client = makeClient(mock, { postRateLimitRetries: 0 });
    recordSleeps(client);
    await client.http.get('x');
    expect(mock.calls).toHaveLength(3);
  });

  it('a typed job method follows it', async () => {
    const mock = new MockFetch().on('POST', 'images/generations', limited(), ok);
    const client = makeClient(mock, { postRateLimitRetries: 0 });
    await expect(client.images.generate({ prompt: 'p', model: 'm' })).rejects.toBeInstanceOf(RateLimitError);
    expect(mock.calls).toHaveLength(1);
  });

  it('refuses a negative or non-finite value', () => {
    expect(() => resolveConfig({ apiKey: 'k', postRateLimitRetries: -1 })).toThrow(/postRateLimitRetries/);
    expect(() => resolveConfig({ apiKey: 'k', postRateLimitRetries: Number.NaN })).toThrow(/postRateLimitRetries/);
    expect(resolveConfig({ apiKey: 'k', postRateLimitRetries: 1.7 }).postRateLimitRetries).toBe(1);
  });

  it('withOptions() keeps it', () => {
    const client = makeClient(new MockFetch(), { postRateLimitRetries: 1 });
    expect(client.withOptions({}).config.postRateLimitRetries).toBe(1);
  });
});

describe('a Retry-After longer than maxRetryAfter', () => {
  const http = (options: { maxRetryAfter?: number; postRateLimitRetries?: number } = {}): HttpClient =>
    new HttpClient(resolveConfig({ apiKey: 'k', maxRetries: 3, ...options }), { fetch: new MockFetch().fetch });

  it('is not retried, for GET and POST alike', () => {
    const err = new RateLimitError('rl', { retryAfter: 61 });
    expect(http().shouldRetry(err, 0, 'GET')).toBeUndefined();
    expect(http().shouldRetry(err, 0, 'POST')).toBeUndefined();
  });

  it('a small maxRetryAfter bounds the wait of a paid request', async () => {
    const mock = new MockFetch().on('POST', 'x', limited(30), ok);
    const client = makeClient(mock, { maxRetryAfter: 5_000, postRateLimitRetries: 1 });
    const sleeps = recordSleeps(client);
    const err = await client.http.post('x', { json: {} }).catch((e: unknown) => e);
    expect((err as RateLimitError).retryAfter).toBe(30);
    expect(sleeps).toEqual([]);
    expect(mock.calls).toHaveLength(1);
  });

  it('counts rate-limited resends separately from attempts', () => {
    const err = new RateLimitError('rl', { retryAfter: 1 });
    expect(http({ postRateLimitRetries: 2 }).shouldRetry(err, 1, 'POST', 1)).toBe(1000);
    expect(http({ postRateLimitRetries: 2 }).shouldRetry(err, 2, 'POST', 2)).toBeUndefined();
    expect(http({ postRateLimitRetries: 2 }).shouldRetry(err, 2, 'GET', 2)).toBe(1000);
  });
});
