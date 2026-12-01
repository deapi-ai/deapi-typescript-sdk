import { describe, expect, it, vi } from 'vitest';
import {
  AccountResource,
  Audio,
  DeapiClient,
  DeapiError,
  Embeddings,
  HttpClient,
  Images,
  Jobs,
  KeysResource,
  Models,
  NetworkError,
  OCR,
  Prompts,
  RateLimitError,
  ServerError,
  Transcription,
  Video,
} from '../src/index.js';
import { resolveConfig } from '../src/config.js';
import { downloadBytes, downloadText } from '../src/download.js';
import { MockFetch, TEST_API_KEY, TEST_BASE_URL, makeClient, recordSleeps } from './helpers.js';

const BALANCE = 'account/balance';
const balance = (value = 1): { json: unknown } => ({ json: { data: { balance: value } } });

describe('client init', () => {
  it('exposes config and every resource', () => {
    const client = makeClient(new MockFetch());
    expect(client.config.apiKey).toBe(TEST_API_KEY);
    expect(client.config.baseUrl).toBe(TEST_BASE_URL);
    expect(client.http).toBeInstanceOf(HttpClient);
    expect(client.images).toBeInstanceOf(Images);
    expect(client.models).toBeInstanceOf(Models);
    expect(client.audio).toBeInstanceOf(Audio);
    expect(client.transcription).toBeInstanceOf(Transcription);
    expect(client.video).toBeInstanceOf(Video);
    expect(client.embeddings).toBeInstanceOf(Embeddings);
    expect(client.prompts).toBeInstanceOf(Prompts);
    expect(client.ocr).toBeInstanceOf(OCR);
    expect(client.jobs).toBeInstanceOf(Jobs);
    expect(client.account).toBeInstanceOf(AccountResource);
    expect(client.keys).toBeInstanceOf(KeysResource);
  });

  it('defaults to API v2', () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: new MockFetch().fetch });
    expect(client.config.apiVersion).toBe('v2');
    expect(client.config.apiPrefix).toBe('/api/v2');
  });

  it('resolveEndpoint builds v2 URLs', () => {
    const client = makeClient(new MockFetch());
    expect(client.http.resolveEndpoint('request_status')).toBe(`${TEST_BASE_URL}/api/v2/jobs`);
    expect(client.http.resolveEndpoint('txt2img')).toBe(`${TEST_BASE_URL}/api/v2/images/generations`);
    expect(client.http.url('/keys/5')).toBe(`${TEST_BASE_URL}/api/v2/keys/5`);
  });

  it('resolveEndpoint rejects an unknown operation', () => {
    const client = makeClient(new MockFetch());
    expect(() => client.http.resolveEndpoint('nope')).toThrow(DeapiError);
    expect(() => client.http.resolveEndpoint('nope')).toThrow("Unknown API operation 'nope'");
  });

  it('fails clearly without any fetch implementation', () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', undefined);
    try {
      expect(() => new DeapiClient({ apiKey: TEST_API_KEY })).toThrow('No fetch implementation');
    } finally {
      vi.stubGlobal('fetch', original);
      vi.unstubAllGlobals();
    }
  });
});

describe('balance', () => {
  it('GETs /account/balance and parses it', async () => {
    const mock = new MockFetch().on('GET', BALANCE, balance(12.345));
    const client = makeClient(mock);
    expect((await client.balance()).balance).toBe(12.345);
    expect(mock.last.path).toBe('/api/v2/account/balance');
  });

  it('keeps extra fields', async () => {
    const mock = new MockFetch().on('GET', BALANCE, { json: { data: { balance: '1.5', currency: 'USD' } } });
    const b = await makeClient(mock).balance();
    expect(b).toEqual({ balance: 1.5, currency: 'USD' });
  });
});

describe('request headers', () => {
  it('sends auth, accept, user agent and default headers', async () => {
    const mock = new MockFetch().on('GET', BALANCE, balance());
    const client = makeClient(mock, { defaultHeaders: { 'X-Trace': 't-1' } });
    await client.balance();
    const h = mock.last.headers;
    expect(h.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
    expect(h.get('accept')).toBe('application/json');
    expect(h.get('user-agent')).toMatch(/^deapi-sdk-ts\//);
    expect(h.get('x-trace')).toBe('t-1');
  });

  it('default headers cannot override the Authorization header', async () => {
    const mock = new MockFetch().on('GET', BALANCE, balance());
    const client = makeClient(mock, { defaultHeaders: { Authorization: 'Bearer other' } });
    await client.balance();
    expect(mock.last.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
  });

  it('JSON bodies get a JSON content type', async () => {
    const mock = new MockFetch().on('POST', 'embeddings', { json: { ok: 1 } });
    await makeClient(mock).http.post('embeddings', { json: { a: 1 } });
    expect(mock.last.headers.get('content-type')).toBe('application/json');
    expect(mock.last.json).toEqual({ a: 1 });
  });
});

describe('low-level http (client.http)', () => {
  it('accepts a path relative to the API prefix', async () => {
    const mock = new MockFetch().on('GET', 'keys/5', { json: { data: { id: 5 } } });
    expect(await makeClient(mock).http.get('keys/5')).toEqual({ data: { id: 5 } });
    expect(mock.last.url.href).toBe(`${TEST_BASE_URL}/api/v2/keys/5`);
  });

  it('encodes query params: skips null/undefined, repeats arrays, booleans as true/false', async () => {
    const mock = new MockFetch().on('GET', 'models', { json: { data: [] } });
    await makeClient(mock).http.get('models', {
      params: { a: 1, b: undefined, c: null, d: ['x', 'y'], e: true, f: false, 'filter[tags]': 'new,beta' },
    });
    const sp = mock.last.url.searchParams;
    expect(sp.get('a')).toBe('1');
    expect(sp.has('b')).toBe(false);
    expect(sp.has('c')).toBe(false);
    expect(sp.getAll('d')).toEqual(['x', 'y']);
    expect(sp.get('e')).toBe('true');
    expect(sp.get('f')).toBe('false');
    expect(sp.get('filter[tags]')).toBe('new,beta');
  });

  it('PATCH returns JSON and sends the JSON body', async () => {
    const mock = new MockFetch().on('PATCH', 'keys/1', { json: { data: { x: 1 } } });
    expect(await makeClient(mock).http.patch('keys/1', { json: { a: 1 } })).toEqual({ data: { x: 1 } });
    expect(mock.last.json).toEqual({ a: 1 });
  });

  it('DELETE with an empty (204) body returns {}', async () => {
    const mock = new MockFetch().on('DELETE', 'keys/1', { status: 204 });
    expect(await makeClient(mock).http.delete('keys/1')).toEqual({});
  });

  it('request() works with any method', async () => {
    const mock = new MockFetch().on('PUT', 'things/1', { json: { ok: true } });
    expect(await makeClient(mock).http.request('put', 'things/1', { json: {} })).toEqual({ ok: true });
    expect(mock.last.method).toBe('PUT');
  });

  it('rejects json together with data/files', async () => {
    const client = makeClient(new MockFetch());
    await expect(client.http.post('x', { json: {}, data: { a: 1 } })).rejects.toThrow('either json or data/files');
  });

  it('per-request headers are sent', async () => {
    const mock = new MockFetch().on('GET', BALANCE, balance());
    await makeClient(mock).http.get(BALANCE, { headers: { 'X-Req': 'r' } });
    expect(mock.last.headers.get('x-req')).toBe('r');
  });
});

describe('retries', () => {
  it('retries a GET on 429 and honours Retry-After', async () => {
    const mock = new MockFetch().on(
      'GET',
      BALANCE,
      { status: 429, json: { message: 'Too Many Attempts.' }, headers: { 'Retry-After': '2' } },
      balance(5),
    );
    const client = makeClient(mock, { maxRetries: 2 });
    const sleeps = recordSleeps(client);
    expect((await client.balance()).balance).toBe(5);
    expect(mock.calls).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  it('retries a GET on 500 with exponential backoff', async () => {
    const err = { status: 500, json: { message: 'Server Error' } };
    const mock = new MockFetch().on('GET', BALANCE, err, err, err, balance(5));
    const client = makeClient(mock, { maxRetries: 3 });
    const sleeps = recordSleeps(client);
    expect((await client.balance()).balance).toBe(5);
    expect(mock.calls).toHaveLength(4);
    expect(sleeps).toEqual([1000, 2000, 4000]);
  });

  it('caps the backoff at 8 s', () => {
    const client = makeClient(new MockFetch(), { maxRetries: 10 });
    expect(client.http.shouldRetry(new ServerError('x'), 5)).toBe(8000);
  });

  it('gives up after maxRetries', async () => {
    const mock = new MockFetch().on('GET', BALANCE, { status: 500, json: { message: 'Server Error' } });
    const client = makeClient(mock, { maxRetries: 1 });
    await expect(client.balance()).rejects.toBeInstanceOf(ServerError);
    expect(mock.calls).toHaveLength(2);
  });

  it('maxRetries 0 surfaces the first 429 with its details', async () => {
    const mock = new MockFetch().on('GET', BALANCE, {
      status: 429,
      json: { message: 'Too Many Attempts.' },
      headers: { 'Retry-After': '30', 'X-RateLimit-Type': 'minute' },
    });
    const err = await makeClient(mock, { maxRetries: 0 }).balance().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter).toBe(30);
    expect((err as RateLimitError).limitType).toBe('minute');
    expect(mock.calls).toHaveLength(1);
  });

  it('uses the real sleep (fake timers) when not replaced', async () => {
    vi.useFakeTimers();
    try {
      const mock = new MockFetch().on('GET', BALANCE, { status: 503, json: { message: 'x' } }, balance(7));
      const client = new DeapiClient({
        apiKey: TEST_API_KEY,
        baseUrl: TEST_BASE_URL,
        fetch: mock.fetch,
        fillModelDefaults: false,
      });
      const p = client.balance();
      await vi.advanceTimersByTimeAsync(999);
      expect(mock.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect((await p).balance).toBe(7);
      expect(mock.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a caller abort during the retry sleep stops retrying', async () => {
    const mock = new MockFetch().on('GET', BALANCE, { status: 503, json: { message: 'x' } });
    const client = new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, fetch: mock.fetch });
    const controller = new AbortController();
    const p = client.http.get(BALANCE, { signal: controller.signal });
    await vi.waitFor(() => expect(mock.calls).toHaveLength(1));
    controller.abort(new Error('stop'));
    await expect(p).rejects.toThrow('stop');
    expect(mock.calls).toHaveLength(1);
  });
});

describe('Retry-After cap (maxRetryAfter)', () => {
  const http = (maxRetryAfter?: number): HttpClient =>
    new HttpClient(resolveConfig({ apiKey: 'k', maxRetries: 3, maxRetryAfter }), { fetch: new MockFetch().fetch });

  it('defaults to 60 s', () => {
    expect(resolveConfig({ apiKey: 'k' }).maxRetryAfter).toBe(60_000);
  });

  it('honours a value below the cap', () => {
    expect(http().shouldRetry(new RateLimitError('rl', { retryAfter: 5 }), 0)).toBe(5000);
  });

  it('does not retry a value over the cap (thrown at once instead of retried early)', () => {
    expect(http().shouldRetry(new RateLimitError('rl', { retryAfter: 3600 }), 0)).toBeUndefined();
    expect(http().shouldRetry(new RateLimitError('rl', { retryAfter: 60 }), 0)).toBe(60_000);
  });

  it('is configurable', () => {
    expect(http(45_000).shouldRetry(new RateLimitError('rl', { retryAfter: 30 }), 0)).toBe(30_000);
    expect(http(45_000).shouldRetry(new RateLimitError('rl', { retryAfter: 46 }), 0)).toBeUndefined();
  });

  it('has a 1 s floor', () => {
    expect(http().shouldRetry(new RateLimitError('rl', { retryAfter: 0 }), 0)).toBe(1000);
  });

  it('a long Retry-After is thrown without sleeping, with the server value', async () => {
    const mock = new MockFetch().on(
      'GET',
      BALANCE,
      { status: 429, json: { message: 'x' }, headers: { 'Retry-After': '86400' } },
      balance(),
    );
    const client = makeClient(mock, { maxRetryAfter: 10_000 });
    const sleeps = recordSleeps(client);
    const err = await client.balance().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter).toBe(86400);
    expect(sleeps).toEqual([]);
    expect(mock.calls).toHaveLength(1);
  });

  it('a Retry-After within the cap is slept on', async () => {
    const mock = new MockFetch().on(
      'GET',
      BALANCE,
      { status: 429, json: { message: 'x' }, headers: { 'Retry-After': '2' } },
      balance(),
    );
    const client = makeClient(mock, { maxRetryAfter: 10_000 });
    const sleeps = recordSleeps(client);
    await client.balance();
    expect(sleeps).toEqual([2000]);
  });

  it('never retries once attempts are exhausted', () => {
    expect(http().shouldRetry(new RateLimitError('rl'), 3)).toBeUndefined();
  });
});

describe('timeouts', () => {
  /** A fetch that never answers until its signal aborts. */
  const hanging = (): MockFetch['fetch'] => (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });

  it('a timed-out request becomes a NetworkError (and a GET is retried)', async () => {
    const fetch = vi.fn(hanging());
    const client = new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, fetch, timeout: 5, maxRetries: 1 });
    recordSleeps(client);
    const err = await client.balance().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as NetworkError).message).toContain('timed out after 5 ms');
    expect((err as NetworkError).neverSent).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('a timed-out POST is not retried', async () => {
    const fetch = vi.fn(hanging());
    const client = new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, fetch, timeout: 5, maxRetries: 3 });
    recordSleeps(client);
    await expect(client.http.post('embeddings', { json: {} })).rejects.toBeInstanceOf(NetworkError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('the timeout also covers a stalled response body', async () => {
    const fetch = async (_input: unknown, init?: RequestInit): Promise<Response> => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"data":'));
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
        },
      });
      return new Response(body, { status: 200 });
    };
    const client = new DeapiClient({
      apiKey: TEST_API_KEY,
      baseUrl: TEST_BASE_URL,
      fetch,
      timeout: 5,
      maxRetries: 0,
    });
    const err = await client.balance().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as Error).message).toContain('timed out');
  });

  it('timeout 0 disables the timer', async () => {
    const mock = new MockFetch().on('GET', BALANCE, balance(3));
    const client = makeClient(mock, { timeout: 0 });
    expect((await client.balance()).balance).toBe(3);
  });
});

describe('injectable fetch (the shared HTTP client)', () => {
  it('one fetch serves many clients; auth travels per request', async () => {
    const mock = new MockFetch().on('GET', BALANCE, balance());
    const a = new DeapiClient({ apiKey: 'key-a', baseUrl: TEST_BASE_URL, fetch: mock.fetch });
    const b = new DeapiClient({ apiKey: 'key-b', baseUrl: TEST_BASE_URL, fetch: mock.fetch });
    await a.balance();
    await b.balance();
    await a.balance();
    expect(mock.calls.map((c) => c.headers.get('authorization'))).toEqual([
      'Bearer key-a',
      'Bearer key-b',
      'Bearer key-a',
    ]);
  });

  it('falls back to globalThis.fetch', async () => {
    const mock = new MockFetch().on('GET', BALANCE, balance(9));
    vi.stubGlobal('fetch', mock.fetch);
    try {
      const client = new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL });
      expect((await client.balance()).balance).toBe(9);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('close() never touches the injected fetch and the client stays usable', async () => {
    const mock = new MockFetch().on('GET', BALANCE, balance(2));
    const fetch = vi.fn(mock.fetch);
    const client = new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, fetch });
    await client.close();
    await client.close(); // idempotent
    expect(fetch).not.toHaveBeenCalled();
    const other = new DeapiClient({ apiKey: 'other', baseUrl: TEST_BASE_URL, fetch });
    expect((await other.balance()).balance).toBe(2);
  });

  it('close() closes open realtime sessions', async () => {
    const client = makeClient(new MockFetch());
    const session = client.realtime('client-1');
    const close = vi.spyOn(session, 'close');
    await client.close();
    expect(close).toHaveBeenCalledTimes(1);
    await client.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('supports `await using` (Symbol.asyncDispose)', async () => {
    const client = makeClient(new MockFetch());
    const close = vi.spyOn(client, 'close');
    await client[Symbol.asyncDispose]();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('logger', () => {
  it('defaults to console', () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: new MockFetch().fetch });
    expect(client.http.logger).toBe(console);
  });

  it('uses the injected logger', () => {
    const logger = { warn: () => {} };
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: new MockFetch().fetch, logger });
    expect(client.http.logger).toBe(logger);
  });
});

describe('result downloads', () => {
  it('a plain GET without the API key', async () => {
    const mock = new MockFetch().on('GET', /\/files\/out\.txt$/, { text: 'hello', headers: { 'Content-Type': 'text/plain' } });
    const client = makeClient(mock);
    expect(await downloadText(client.http, 'https://example.com/files/out.txt')).toBe('hello');
    expect(mock.last.headers.get('authorization')).toBeNull();
    expect(new TextDecoder().decode(await downloadBytes(client.http, 'https://example.com/files/out.txt'))).toBe('hello');
  });

  it('an HTTP error is one plain DeapiError (never an auth error)', async () => {
    const mock = new MockFetch().on('GET', /\/files\//, { status: 403, text: 'denied' });
    const err = await downloadText(makeClient(mock).http, 'https://example.com/files/x').catch((e: unknown) => e);
    expect((err as Error).constructor).toBe(DeapiError);
    expect((err as DeapiError).statusCode).toBe(403);
    expect((err as Error).message).toContain('HTTP 403');
  });

  it('a transport error is a NetworkError', async () => {
    const mock = new MockFetch().on('GET', /\/files\//, new TypeError('fetch failed'));
    await expect(downloadText(makeClient(mock).http, 'https://example.com/files/x')).rejects.toBeInstanceOf(NetworkError);
  });

  it('the timeout covers a stalled body', async () => {
    const fetch = async (_input: unknown, init?: RequestInit): Promise<Response> => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
        },
      });
      return new Response(body, { status: 200 });
    };
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch, timeout: 5 });
    const err = await downloadText(client.http, 'https://example.com/files/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as Error).message).toContain('timed out');
  });
});
