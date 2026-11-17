import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuthenticationError,
  DOWNLOAD_STREAM_HEADERS,
  DeapiClient,
  DeapiError,
  NetworkError,
  checkDownloadUrl,
} from '../src/index.js';
import { MockFetch, TEST_API_KEY, TEST_BASE_URL, makeClient } from './helpers.js';

const FILE = 'https://example.com/results/out.mp4';
const text = (u: Uint8Array): string => new TextDecoder().decode(u);

/** A fetch that answers headers at once but never finishes the body until its signal aborts. */
const slowBody = (_i: unknown, init?: RequestInit): Promise<Response> => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('partial'));
      init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
    },
  });
  return Promise.resolve(new Response(body, { status: 200 }));
};

/** A fetch that never answers until its signal aborts. */
const hanging = (_i: unknown, init?: RequestInit): Promise<Response> =>
  new Promise((_r, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));

describe('client.download / downloadText', () => {
  it('returns the bytes, content type and size', async () => {
    const mock = new MockFetch().on('GET', /\/results\/out\.mp4$/, {
      text: 'VIDEO-BYTES',
      headers: { 'Content-Type': 'video/mp4' },
    });
    const result = await makeClient(mock).download(FILE);
    expect(text(result.data)).toBe('VIDEO-BYTES');
    expect(result.contentType).toBe('video/mp4');
    expect(result.size).toBe(11);
    expect(mock.last.url.href).toBe(FILE);
    expect(mock.last.method).toBe('GET');
  });

  it('never sends the API key or defaultHeaders to the storage host', async () => {
    const mock = new MockFetch().on('GET', /\/results\//, { text: 'x' });
    const client = makeClient(mock, { defaultHeaders: { 'X-App': 'tester' } });
    await client.download(FILE);
    await client.downloadText(FILE);
    await (await client.downloadStream(FILE, { headers: { Range: 'bytes=0-1' } })).text();
    for (const call of mock.calls) {
      expect(call.headers.get('authorization')).toBeNull();
      expect(call.headers.get('x-app')).toBeNull();
      expect(JSON.stringify([...call.headers])).not.toContain(TEST_API_KEY);
    }
  });

  it('downloadText returns the body as text', async () => {
    const mock = new MockFetch().on('GET', /\/t\.txt$/, { text: 'hello transcript', headers: { 'Content-Type': 'text/plain' } });
    expect(await makeClient(mock).downloadText('https://example.com/t.txt')).toBe('hello transcript');
  });

  it('accepts a URL object', async () => {
    const mock = new MockFetch().on('GET', /\/results\//, { text: 'x' });
    await makeClient(mock).download(new URL(FILE));
    expect(mock.last.url.href).toBe(FILE);
  });

  it.each(['file:///etc/passwd', 'data:text/plain,hi', 'ftp://example.com/a', 'javascript:alert(1)', '/relative/path', 'not a url'])(
    'rejects %s with a TypeError before any request',
    async (url) => {
      const mock = new MockFetch();
      const client = makeClient(mock);
      await expect(client.download(url)).rejects.toBeInstanceOf(TypeError);
      await expect(client.downloadText(url)).rejects.toBeInstanceOf(TypeError);
      await expect(client.downloadStream(url)).rejects.toBeInstanceOf(TypeError);
      expect(mock.calls).toHaveLength(0);
    },
  );

  it('checkDownloadUrl normalises valid URLs', () => {
    expect(checkDownloadUrl('https://example.com/a b')).toBe('https://example.com/a%20b');
    expect(checkDownloadUrl(new URL('http://example.com/x'))).toBe('http://example.com/x');
  });

  it.each([401, 403, 404, 500])('HTTP %i is a plain DeapiError (never an API-key error)', async (status) => {
    const mock = new MockFetch().on('GET', /\/results\//, { status, text: 'denied', headers: { 'X-Amz-Request-Id': 'r1' } });
    const err = await makeClient(mock).download(FILE).catch((e: unknown) => e);
    expect((err as Error).constructor).toBe(DeapiError);
    expect(err).not.toBeInstanceOf(AuthenticationError);
    expect((err as DeapiError).statusCode).toBe(status);
    expect((err as DeapiError).headers?.get('x-amz-request-id')).toBe('r1');
    expect((err as Error).message).toContain(`HTTP ${status}`);
  });

  it('a transport error is a NetworkError and is not retried', async () => {
    const mock = new MockFetch().on('GET', /\/results\//, new TypeError('fetch failed'), { text: 'x' });
    await expect(makeClient(mock, { maxRetries: 3 }).download(FILE)).rejects.toBeInstanceOf(NetworkError);
    expect(mock.calls).toHaveLength(1);
  });

  it('a per-call timeout covers the body read', async () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: slowBody, timeout: 60_000 });
    const err = await client.download(FILE, { timeout: 5 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as Error).message).toContain('timed out after 5 ms');
  });

  it('a caller abort rejects with its reason', async () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: hanging });
    const controller = new AbortController();
    const p = client.downloadText(FILE, { signal: controller.signal });
    controller.abort(new Error('user cancelled'));
    await expect(p).rejects.toThrow('user cancelled');
  });
});

describe('client.downloadStream', () => {
  it('returns the Response with the body unread', async () => {
    const mock = new MockFetch().on('GET', /\/results\//, { text: 'STREAM', headers: { 'Content-Type': 'video/mp4' } });
    const resp = await makeClient(mock).downloadStream(FILE);
    expect(resp.bodyUsed).toBe(false);
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-type')).toBe('video/mp4');
    expect(await resp.text()).toBe('STREAM');
  });

  it('forwards Range and the other allowlisted headers (any case); 206 and 304 are fine', async () => {
    const mock = new MockFetch().on(
      'GET',
      /\/results\//,
      { status: 206, text: 'BY', headers: { 'Content-Range': 'bytes 0-1/10' } },
      { status: 304 },
    );
    const client = makeClient(mock);
    const partial = await client.downloadStream(FILE, { headers: { range: 'bytes=0-1', 'If-Range': '"etag-1"' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 0-1/10');
    expect(mock.last.headers.get('range')).toBe('bytes=0-1');
    expect(mock.last.headers.get('if-range')).toBe('"etag-1"');
    const notModified = await client.downloadStream(FILE, {
      headers: { 'If-None-Match': '"etag-1"', 'IF-MODIFIED-SINCE': 'Wed, 21 Oct 2015 07:28:00 GMT' },
    });
    expect(notModified.status).toBe(304);
    expect(mock.last.headers.get('if-none-match')).toBe('"etag-1"');
  });

  it.each(['Authorization', 'Cookie', 'X-Api-Key', 'Host', 'Content-Type'])(
    'refuses the %s header with a TypeError before any request',
    async (name) => {
      const mock = new MockFetch();
      await expect(makeClient(mock).downloadStream(FILE, { headers: { [name]: 'v' } })).rejects.toThrow(TypeError);
      expect(mock.calls).toHaveLength(0);
    },
  );

  it('exports the header allowlist', () => {
    expect([...DOWNLOAD_STREAM_HEADERS]).toEqual(['range', 'if-range', 'if-none-match', 'if-modified-since']);
  });

  it('HTTP >= 400 throws DeapiError', async () => {
    const mock = new MockFetch().on('GET', /\/results\//, { status: 416, text: 'bad range' });
    const err = await makeClient(mock).downloadStream(FILE, { headers: { Range: 'bytes=99-' } }).catch((e: unknown) => e);
    expect((err as Error).constructor).toBe(DeapiError);
    expect((err as DeapiError).statusCode).toBe(416);
  });

  it('the timeout covers the headers only, not a long-running body', async () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: slowBody });
    const resp = await client.downloadStream(FILE, { timeout: 5 });
    const reader = resp.body!.getReader();
    expect(text((await reader.read()).value!)).toBe('partial');
    await new Promise((r) => setTimeout(r, 30)); // well past the 5 ms timeout: the body is still open
    const pending = reader.read();
    const state = await Promise.race([pending.then(() => 'settled', () => 'errored'), new Promise((r) => setTimeout(() => r('open'), 10))]);
    expect(state).toBe('open');
    await reader.cancel();
  });

  it('a timeout while waiting for the headers is a NetworkError', async () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: hanging });
    const err = await client.downloadStream(FILE, { timeout: 5 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
  });

  it('the caller signal still cancels the body after the Response is returned', async () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: slowBody });
    const controller = new AbortController();
    const resp = await client.downloadStream(FILE, { signal: controller.signal });
    const reader = resp.body!.getReader();
    await reader.read();
    controller.abort(new Error('client went away'));
    await expect(reader.read()).rejects.toThrow('client went away');
  });
});

describe('against a real HTTP storage server', () => {
  const CONTENT = 'abcdefghijklmnopqrstuvwxyz';
  let server: Server;
  let base: string;
  const seen: IncomingHttpHeaders[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(req.headers);
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/file.bin' });
        res.end();
        return;
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      if (range) {
        const [from, to] = [Number(range[1]), Number(range[2])];
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes ${from}-${to}/${CONTENT.length}`,
        });
        res.end(CONTENT.slice(from, to + 1));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(CONTENT);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
  });

  it('follows redirects, serves byte ranges and never receives the API key', async () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, defaultHeaders: { 'X-App': 'tester' } });
    const full = await client.download(`${base}/redirect`);
    expect(text(full.data)).toBe(CONTENT);
    expect(full.contentType).toBe('application/octet-stream');
    const part = await client.downloadStream(`${base}/file.bin`, { headers: { Range: 'bytes=2-5' } });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe('cdef');
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const h of seen) {
      expect(h.authorization).toBeUndefined();
      expect(h['x-app']).toBeUndefined();
    }
  });
});
