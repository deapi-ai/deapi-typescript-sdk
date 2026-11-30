import { describe, expect, it } from 'vitest';
import {
  NotFoundError,
  RateLimitError,
  ServerError,
  ValidationError,
  isSyncTranscriptionUnavailable,
  isWebUnavailable,
  parseWebResult,
} from '../src/index.js';
import { MockFetch, makeClient } from './helpers.js';

const SEARCH_RESULT = {
  request_id: 'req-123',
  cost: 0.012,
  results: [
    {
      url: 'https://example.com/a',
      title: 'Example A',
      published_at: '2026-11-25T15:11:07+00:00',
      text: 'Example text',
      excerpts: ['passage'],
      summary: 'A summary',
      favicon: 'https://example.com/favicon.ico',
    },
    { url: 'https://example.com/b', title: 'Example B' },
  ],
};

const CONTENTS_RESULT = {
  request_id: 'req-456',
  cost: 0.0012,
  results: [
    { url: 'https://example.com', status: 'ok', title: 'Example Domain', text: 'Example Domain ...' },
    { url: 'https://example.com/missing', status: 'not_found' },
  ],
};

describe('web.search', () => {
  it('posts JSON to /web/search and returns the bare result', async () => {
    const mock = new MockFetch().on('POST', 'web/search', { json: SEARCH_RESULT });
    const client = makeClient(mock);
    const out = await client.web.search({
      query: 'image model release',
      mode: 'balanced',
      limit: 3,
      only_domains: ['example.com'],
      published_after: new Date('2026-01-01T00:00:00Z'),
      published_before: '2026-11-01',
      include: { text: { max_length: 2000 }, excerpts: true, summary: { query: 'What is new?' } },
    });
    expect(mock.last.path).toBe('/api/v2/web/search');
    expect(mock.last.headers.get('Accept')).toBe('application/json');
    expect(mock.last.json).toEqual({
      query: 'image model release',
      mode: 'balanced',
      limit: 3,
      only_domains: ['example.com'],
      published_after: '2026-01-01T00:00:00.000Z',
      published_before: '2026-11-01',
      include: { text: { max_length: 2000 }, excerpts: true, summary: { query: 'What is new?' } },
    });
    expect(out.request_id).toBe('req-123');
    expect(out.cost).toBe(0.012);
    expect(out.results).toHaveLength(2);
    expect(out.results[0]!.excerpts).toEqual(['passage']);
    expect(out.results[0]!.favicon).toBe('https://example.com/favicon.ico');
    expect('text' in out.results[1]!).toBe(false);
  });

  it('omits undefined fields and requires a query', async () => {
    const mock = new MockFetch().on('POST', 'web/search', { json: SEARCH_RESULT });
    const client = makeClient(mock);
    await client.web.search({ query: 'q', mode: undefined, goal: 'for a report' });
    expect(mock.last.json).toEqual({ query: 'q', goal: 'for a report' });
    await expect(client.web.search({ query: ' ' })).rejects.toThrow(/query/);
    expect(mock.calls).toHaveLength(1);
  });

  it('quotes a search (bare price)', async () => {
    const mock = new MockFetch().on('POST', 'web/search/price', { json: { price: 0.0048 } });
    const price = await makeClient(mock).web.searchPrice({ query: 'q', mode: 'quick' });
    expect(mock.last.path).toBe('/api/v2/web/search/price');
    expect(mock.last.json).toEqual({ query: 'q', mode: 'quick' });
    expect(price.price).toBe(0.0048);
  });
});

describe('web.contents', () => {
  it('reads pages with per-page status', async () => {
    const mock = new MockFetch().on('POST', 'web/contents', { json: CONTENTS_RESULT });
    const out = await makeClient(mock).web.contents({
      urls: ['https://example.com', 'https://example.com/missing'],
      text: true,
      freshness_hours: 0,
    });
    expect(mock.last.path).toBe('/api/v2/web/contents');
    expect(mock.last.json).toEqual({
      urls: ['https://example.com', 'https://example.com/missing'],
      text: true,
      freshness_hours: 0,
    });
    expect(out.results.map((p) => p.status)).toEqual(['ok', 'not_found']);
    expect(out.cost).toBe(0.0012);
  });

  it('requires urls and at least one content type, before any request', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.web.contents({ urls: [], text: true })).rejects.toThrow(/urls/);
    await expect(client.web.contents({ urls: ['https://example.com'] })).rejects.toThrow(/at least one/);
    await expect(client.web.contents({ urls: ['https://example.com'], text: false })).rejects.toThrow(/at least one/);
    await expect(client.web.contentsPrice({ urls: ['https://example.com'] })).rejects.toThrow(/at least one/);
    expect(mock.calls).toHaveLength(0);
  });

  it('quotes a contents call', async () => {
    const mock = new MockFetch().on('POST', 'web/contents/price', { json: { price: 0.0024 } });
    const price = await makeClient(mock).web.contentsPrice({
      urls: ['https://example.com'],
      text: true,
      summary: { query: 'offer?' },
    });
    expect(price.price).toBe(0.0024);
  });
});

describe('web errors', () => {
  it('flags a 404 as "web search not available for this account"', async () => {
    const mock = new MockFetch().on('POST', /\/web\//, { status: 404, json: { message: 'Not Found' } });
    const client = makeClient(mock);
    for (const call of [
      () => client.web.search({ query: 'q' }),
      () => client.web.searchPrice({ query: 'q' }),
      () => client.web.contents({ urls: ['https://example.com'], text: true }),
      () => client.web.contentsPrice({ urls: ['https://example.com'], text: true }),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotFoundError);
      expect(isWebUnavailable(err)).toBe(true);
      expect(isSyncTranscriptionUnavailable(err)).toBe(false);
      expect((err as Error).message).toMatch(/web search is not available for this account/);
    }
    expect(isWebUnavailable(new NotFoundError('x'))).toBe(false);
  });

  it('maps 422 content_rejected, 429 concurrency_limited and 503 capacity with their codes', async () => {
    const mock = new MockFetch().on(
      'POST',
      'web/search',
      { status: 422, json: { message: 'Rejected by the content policy.', code: 'content_rejected', errors: {} } },
      { status: 503, json: { message: 'The service is at capacity.', code: 'capacity' }, headers: { 'Retry-After': '5' } },
      { status: 429, json: { message: 'Too many web calls in progress.', code: 'concurrency_limited' } },
    );
    const client = makeClient(mock, { maxRetries: 0 });
    const e422 = await client.web.search({ query: 'q' }).catch((e: unknown) => e);
    expect(e422).toBeInstanceOf(ValidationError);
    expect((e422 as ValidationError).code).toBe('content_rejected');
    expect(isWebUnavailable(e422)).toBe(false);
    const e503 = await client.web.search({ query: 'q' }).catch((e: unknown) => e);
    expect(e503).toBeInstanceOf(ServerError);
    expect((e503 as ServerError).code).toBe('capacity');
    const e429 = await client.web.search({ query: 'q' }).catch((e: unknown) => e);
    expect(e429).toBeInstanceOf(RateLimitError);
    expect((e429 as RateLimitError).code).toBe('concurrency_limited');
  });

  it('never resends a search after a 5xx, retries a 429', async () => {
    const mock = new MockFetch().on(
      'POST',
      'web/search',
      { status: 429, json: { message: 'slow' } },
      { status: 503, json: { message: 'down', code: 'unavailable' } },
    );
    const client = makeClient(mock);
    await expect(client.web.search({ query: 'q' })).rejects.toBeInstanceOf(ServerError);
    expect(mock.calls).toHaveLength(2);
  });
});

describe('parseWebResult', () => {
  it('rejects malformed results and defaults cost', () => {
    expect(() => parseWebResult(null)).toThrow(TypeError);
    expect(() => parseWebResult({ results: 'x' })).toThrow(/results/);
    expect(() => parseWebResult({ results: [{ title: 'no url' }] })).toThrow(/url/);
    expect(parseWebResult({ request_id: 'r', results: [] }).cost).toBe(0);
  });
});
