import { describe, expect, it } from 'vitest';
import { DeapiClient, DeapiError, NetworkError, NotFoundError, RateLimitError } from '../src/index.js';
import type { ResponseInfo } from '../src/index.js';
import { MockFetch, TEST_API_KEY, TEST_BASE_URL, captureLogger, makeClient, recordSleeps } from './helpers.js';

const URL_ = 'images/upscales';
const OK = { json: { data: { request_id: 'req-1' } } };

describe('RequestOptions.body (ready-made body)', () => {
  it('a FormData is sent unchanged, field order kept, no Content-Type forced', async () => {
    const mock = new MockFetch().on('POST', URL_, OK);
    const form = new FormData();
    form.append('z_last_alphabetically', '1');
    form.append('image', new Blob(['PNG'], { type: 'image/png' }), 'a.png');
    form.append('a_first_alphabetically', '2');
    expect(await makeClient(mock).http.post(URL_, { body: form })).toEqual(OK.json);
    expect(mock.last.form).toBe(form);
    expect([...mock.last.form!.keys()]).toEqual(['z_last_alphabetically', 'image', 'a_first_alphabetically']);
    expect(mock.last.headers.get('content-type')).toBeNull();
    expect(mock.last.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
  });

  it('URLSearchParams and strings pass through; a Content-Type from headers is kept', async () => {
    const mock = new MockFetch().on('POST', URL_, OK);
    const client = makeClient(mock);
    const params = new URLSearchParams([['b', '1'], ['a', '2']]);
    await client.http.post(URL_, { body: params });
    expect(mock.last.urlencoded).toBe(params);
    await client.http.post(URL_, { body: '{"raw":true}', headers: { 'Content-Type': 'application/json' } });
    expect(mock.last.json).toEqual({ raw: true });
    expect(mock.last.headers.get('content-type')).toBe('application/json');
  });

  it('is exclusive with json / data / files', async () => {
    const client = makeClient(new MockFetch());
    for (const extra of [{ json: {} }, { data: { a: 1 } }, { files: [] }]) {
      await expect(client.http.post(URL_, { body: 'x', ...extra })).rejects.toThrow('Pass only one of body');
    }
  });

  it('a Blob / FormData body extends the upload deadline', () => {
    const http = makeClient(new MockFetch(), { timeout: 1000 }).http;
    // the size computation is internal; check it through the effective timeout of a 250 kB body
    const big = new Blob([new Uint8Array(250_000)]);
    const form = new FormData();
    form.append('f', big, 'f.bin');
    const sizeOf = (body: BodyInit): number =>
      (http as unknown as { buildBody(o: { body: BodyInit }): { uploadBytes: number } }).buildBody({ body }).uploadBytes;
    expect(sizeOf(big)).toBe(250_000);
    expect(sizeOf(form)).toBe(250_000 + 0);
    expect(sizeOf('small')).toBe(0);
    expect(http.timeoutFor({}, sizeOf(big))).toBe(4000);
  });

  it('a Blob body is resent whole on a 429 retry', async () => {
    const mock = new MockFetch().on('POST', URL_, { status: 429, json: { message: 'x' } }, OK);
    const client = makeClient(mock);
    const blob = new Blob(['PAYLOAD']);
    await client.http.post(URL_, { body: blob });
    expect(mock.calls).toHaveLength(2);
  });
});

describe('requestWithResponse', () => {
  it('returns the parsed data and the final Response', async () => {
    const mock = new MockFetch().on(
      'GET',
      'account/balance',
      { status: 503, json: { message: 'x' } },
      { json: { data: { balance: 1 } }, headers: { 'X-Request-Id': 'req-123' } },
    );
    const client = makeClient(mock);
    const { data, response } = await client.http.requestWithResponse<{ data: { balance: number } }>(
      'GET',
      'account/balance',
    );
    expect(data).toEqual({ data: { balance: 1 } });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-request-id')).toBe('req-123');
    expect(response.bodyUsed).toBe(true);
    expect(mock.calls).toHaveLength(2);
  });

  it('maps errors like request()', async () => {
    const mock = new MockFetch().on('GET', 'keys/1', { status: 404, json: { message: 'nope' } });
    await expect(makeClient(mock).http.requestWithResponse('GET', 'keys/1')).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('typed errors carry the response headers', () => {
  it('headers are set on HTTP errors', async () => {
    const mock = new MockFetch().on('GET', 'account/balance', {
      status: 429,
      json: { message: 'slow down' },
      headers: { 'Retry-After': '3', 'X-RateLimit-Limit': '60', 'X-Request-Id': 'req-9' },
    });
    const err = (await makeClient(mock, { maxRetries: 0 }).balance().catch((e: unknown) => e)) as RateLimitError;
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.headers?.get('x-ratelimit-limit')).toBe('60');
    expect(err.headers?.get('x-request-id')).toBe('req-9');
  });

  it('errors that did not come from a response have no headers', () => {
    expect(new DeapiError('x').headers).toBeUndefined();
    expect(new NetworkError('x').headers).toBeUndefined();
  });
});

describe('ClientOptions.onResponse', () => {
  it('is called after every attempt (retries included) without request headers', async () => {
    const seen: ResponseInfo[] = [];
    const mock = new MockFetch().on(
      'GET',
      'models',
      { status: 500, json: { message: 'x' }, headers: { 'X-Request-Id': 'a' } },
      { json: { data: [] }, headers: { 'X-Request-Id': 'b' } },
    );
    const client = makeClient(mock, { onResponse: (info) => seen.push(info) });
    recordSleeps(client);
    await client.models.list({ limit: 5 });
    expect(seen.map((i) => [i.method, i.status, i.attempt, i.headers.get('x-request-id')])).toEqual([
      ['GET', 500, 0, 'a'],
      ['GET', 200, 1, 'b'],
    ]);
    expect(seen[0]!.url).toBe(`${TEST_BASE_URL}/api/v2/models?page=1&limit=5`);
    for (const info of seen) {
      expect(Object.keys(info).sort()).toEqual(['attempt', 'headers', 'method', 'status', 'url']);
      expect(JSON.stringify(info)).not.toContain(TEST_API_KEY);
      expect(info.headers.get('authorization')).toBeNull();
    }
  });

  it('is called for error responses that are not retried', async () => {
    const seen: number[] = [];
    const mock = new MockFetch().on('POST', 'embeddings', { status: 422, json: { message: 'bad' } });
    const client = makeClient(mock, { onResponse: (i) => seen.push(i.status) });
    await expect(client.embeddings.create({ input: 'x', model: 'm' })).rejects.toBeInstanceOf(DeapiError);
    expect(seen).toEqual([422]);
  });

  it('is not called when no response arrived', async () => {
    const seen: number[] = [];
    const mock = new MockFetch().on('GET', 'account/balance', new TypeError('fetch failed'));
    const client = makeClient(mock, { maxRetries: 0, onResponse: (i) => seen.push(i.status) });
    await expect(client.balance()).rejects.toBeInstanceOf(NetworkError);
    expect(seen).toEqual([]);
  });

  it('a throwing hook is logged and does not break the request', async () => {
    const { warnings, logger } = captureLogger();
    const mock = new MockFetch().on('GET', 'account/balance', { json: { data: { balance: 2 } } });
    const client = new DeapiClient({
      apiKey: TEST_API_KEY,
      baseUrl: TEST_BASE_URL,
      fetch: mock.fetch,
      logger,
      onResponse: () => {
        throw new Error('hook bug');
      },
    });
    expect((await client.balance()).balance).toBe(2);
    expect(warnings.join('\n')).toContain('hook bug');
  });
});
