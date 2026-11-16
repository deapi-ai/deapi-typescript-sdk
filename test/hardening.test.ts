import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeapiClient, NetworkError, RateLimitError } from '../src/index.js';
import { resolveConfig } from '../src/config.js';
import { MockFetch, TEST_API_KEY, TEST_BASE_URL, captureLogger, makeClient, recordSleeps } from './helpers.js';

const stream = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });

describe('async onResponse hook', () => {
  it('a rejecting async hook is logged and never becomes an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { warnings, logger } = captureLogger();
      const mock = new MockFetch().on('GET', 'account/balance', { json: { data: { balance: 1 } } });
      const client = new DeapiClient({
        apiKey: TEST_API_KEY,
        baseUrl: TEST_BASE_URL,
        fetch: mock.fetch,
        logger,
        onResponse: async () => {
          throw new Error('async hook bug');
        },
      });
      expect((await client.balance()).balance).toBe(1);
      await new Promise((r) => setTimeout(r, 20)); // let any unhandled rejection surface
      expect(unhandled).toEqual([]);
      expect(warnings.join('\n')).toContain('async hook bug');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('a plain callback returning a value is accepted', async () => {
    const statuses: number[] = [];
    const mock = new MockFetch().on('GET', 'account/balance', { json: { data: { balance: 1 } } });
    await makeClient(mock, { onResponse: (i) => statuses.push(i.status) }).balance();
    expect(statuses).toEqual([200]);
  });
});

describe('ReadableStream request bodies', () => {
  let server: Server;
  let base: string;
  const received: Array<{ body: string; auth: string | undefined }> = [];

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        received.push({ body, auth: req.headers.authorization });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
  });

  it('is streamed with the real Node fetch (duplex: half)', async () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: base });
    expect(await client.http.post('upload', { body: stream('STREAMED-BODY') })).toEqual({ ok: true });
    expect(received.at(-1)).toEqual({ body: 'STREAMED-BODY', auth: `Bearer ${TEST_API_KEY}` });
  });

  it('sets duplex only for stream bodies', async () => {
    const inits: RequestInit[] = [];
    const fetch = async (_i: unknown, init?: RequestInit): Promise<Response> => {
      inits.push(init!);
      return new Response('{}', { status: 200 });
    };
    const client = new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, fetch });
    await client.http.post('x', { body: stream('a') });
    await client.http.post('x', { body: 'a' });
    await client.http.post('x', { json: {} });
    expect(inits.map((i) => (i as { duplex?: string }).duplex)).toEqual(['half', undefined, undefined]);
  });

  it('a stream body is not retried after a 429; the original error is thrown', async () => {
    const mock = new MockFetch().on(
      'POST',
      'x',
      { status: 429, json: { message: 'slow down' }, headers: { 'Retry-After': '1' } },
      { json: { ok: true } },
    );
    const client = makeClient(mock, { maxRetries: 3 });
    const sleeps = recordSleeps(client);
    const err = await client.http.post('x', { body: stream('once') }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(mock.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('a stream body is not retried after a never-sent connection error', async () => {
    const cause = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    const mock = new MockFetch().on('POST', 'x', new TypeError('fetch failed', { cause }), { json: { ok: true } });
    const client = makeClient(mock, { maxRetries: 3 });
    const err = await client.http.post('x', { body: stream('once') }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as NetworkError).neverSent).toBe(true);
    expect((err as Error).message).toContain('ECONNREFUSED');
    expect(mock.calls).toHaveLength(1);
  });

  it('re-readable bodies are still retried', async () => {
    const mock = new MockFetch().on('POST', 'x', { status: 429, json: { message: 'x' } }, { json: { ok: true } });
    expect(await makeClient(mock).http.post('x', { body: 'again' })).toEqual({ ok: true });
    expect(mock.calls).toHaveLength(2);
  });
});

describe('images.generatePrice passes the signal to the catalogue wait', () => {
  it('aborts while /models hangs and never posts', async () => {
    const mock = new MockFetch()
      .on('GET', 'models', () => new Promise(() => {}))
      .on('POST', /.*/, { json: { data: { price: 1 } } });
    const client = makeClient(mock, { fillModelDefaults: true });
    const controller = new AbortController();
    const p = client.images.generatePrice({ prompt: 'x', model: 'm' }, { signal: controller.signal });
    controller.abort(new Error('stop pricing'));
    await expect(p).rejects.toThrow('stop pricing');
    expect(mock.callsTo('images/generations/price')).toHaveLength(0);
  });
});

describe('baseUrl must be a plain origin / path', () => {
  it.each([
    ['https://example.com/?x=1', 'query string or fragment'],
    ['https://example.com/#frag', 'query string or fragment'],
    ['https://example.com?', 'query string or fragment'],
    ['https://user:pass@example.com', 'credentials'], // leak-check: allow url-credentials
    ['https://user@example.com', 'credentials'],
  ])('rejects %s', (baseUrl, message) => {
    expect(() => resolveConfig({ apiKey: TEST_API_KEY, baseUrl })).toThrow(message);
    expect(() => new DeapiClient({ apiKey: TEST_API_KEY, baseUrl })).toThrow('Invalid baseUrl');
  });

  it('the credentials error does not echo the password', () => {
    let message = '';
    try {
      resolveConfig({ apiKey: TEST_API_KEY, baseUrl: 'https://u:s3cret@example.com' }); // leak-check: allow url-credentials
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('credentials');
    expect(message).not.toContain('s3cret');
  });

  it('still accepts a path prefix', () => {
    expect(resolveConfig({ apiKey: TEST_API_KEY, baseUrl: 'https://example.com/proxy' }).baseUrl).toBe(
      'https://example.com/proxy',
    );
  });
});
