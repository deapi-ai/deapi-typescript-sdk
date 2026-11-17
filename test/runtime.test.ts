import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DeapiClient,
  InvalidSignatureError,
  constructEvent,
  constructEventAsync,
  fileFromPath,
  verifySignature,
  verifySignatureAsync,
} from '../src/index.js';
import { createWebSocket } from '../src/realtime/engine.js';
import { getBuiltinModule, isBrowserLike, isServerRuntime } from '../src/runtime.js';
import { MockFetch, TEST_API_KEY, TEST_BASE_URL } from './helpers.js';

type G = Record<string, unknown>;

/**
 * Run `fn` synchronously while the global environment looks like a browser page (or worker):
 * no Node.js `process.versions.node`, plus the given globals. Everything is restored afterwards.
 */
function asBrowser<T>(fn: () => T, extra: G = { window: {}, document: {} }): T {
  const g = globalThis as unknown as G;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const fake: G = { process: { env: { DEAPI_API_KEY: 'env-key', DEAPI_BASE_URL: 'https://env.example.com' }, versions: {} }, ...extra };
  for (const [k, v] of Object.entries(fake)) {
    saved.set(k, Object.getOwnPropertyDescriptor(g, k));
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  }
  try {
    return fn();
  } finally {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(g, k, d);
      else delete g[k];
    }
  }
}

/** Run `fn` with `process.getBuiltinModule` removed (a runtime without Node built-ins). */
async function withoutBuiltins<T>(fn: () => Promise<T> | T): Promise<T> {
  const d = Object.getOwnPropertyDescriptor(process, 'getBuiltinModule');
  Object.defineProperty(process, 'getBuiltinModule', { value: undefined, configurable: true, writable: true });
  try {
    return await fn();
  } finally {
    if (d) Object.defineProperty(process, 'getBuiltinModule', d);
    else delete (process as unknown as G).getBuiltinModule;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runtime detection', () => {
  class WorkerGlobalScope {}
  it.each<[string, G, boolean]>([
    ['a browser page', { window: {}, document: {} }, true],
    ['Node.js', { process: { versions: { node: '22.0.0' } } }, false],
    ['Node.js with a DOM shim (jsdom / happy-dom)', { window: {}, document: {}, process: { versions: { node: '22.0.0' } } }, false],
    ['Deno', { Deno: {}, window: {}, document: {} }, false],
    ['Bun', { Bun: {} }, false],
    ['the Vercel / Next.js edge runtime', { EdgeRuntime: 'edge-runtime', self: {} }, false],
    ['Cloudflare Workers', { navigator: { userAgent: 'Cloudflare-Workers' }, self: {} }, false],
    ['a classic web worker', { importScripts: () => {}, self: {} }, true],
    ['a module worker', { WorkerGlobalScope, self: new WorkerGlobalScope() }, true],
    ['a bare JS engine', {}, false],
    ['window without a document', { window: {} }, false],
    ['a bundler process shim without versions.node', { window: {}, document: {}, process: { env: {} } }, true],
  ])('%s -> %s', (_name, globals, expected) => {
    expect(isBrowserLike(globals)).toBe(expected);
  });

  it('the test runner itself is a server runtime', () => {
    expect(isServerRuntime()).toBe(true);
    expect(isBrowserLike()).toBe(false);
  });

  it('getBuiltinModule loads by bare id and returns undefined when unavailable', async () => {
    expect(typeof getBuiltinModule<{ createHmac: unknown }>('crypto')?.createHmac).toBe('function');
    expect(getBuiltinModule('no-such-module')).toBeUndefined();
    await withoutBuiltins(() => expect(getBuiltinModule('crypto')).toBeUndefined());
  });
});

describe('browser guard', () => {
  it('refuses to construct in a browser without dangerouslyAllowBrowser', () => {
    const err = asBrowser(() => {
      try {
        new DeapiClient({ apiKey: TEST_API_KEY, fetch: new MockFetch().fetch });
      } catch (e) {
        return e as Error;
      }
      return undefined;
    });
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('DevTools');
    expect(err!.message).toContain('dangerouslyAllowBrowser: true');
    expect(err!.message).toContain('bring your own key');
    expect(err!.message).not.toContain(TEST_API_KEY);
  });

  it('also refuses in a web worker', () => {
    expect(() =>
      asBrowser(() => new DeapiClient({ apiKey: TEST_API_KEY, fetch: new MockFetch().fetch }), {
        importScripts: () => {},
        self: {},
      }),
    ).toThrow('dangerouslyAllowBrowser');
  });

  it('dangerouslyAllowBrowser: true allows it', () => {
    const client = asBrowser(
      () => new DeapiClient({ apiKey: TEST_API_KEY, fetch: new MockFetch().fetch, dangerouslyAllowBrowser: true }),
    );
    expect(client.config.browserLike).toBe(true);
  });

  it('a value other than true does not unlock it', () => {
    expect(() =>
      asBrowser(
        () =>
          new DeapiClient({
            apiKey: TEST_API_KEY,
            fetch: new MockFetch().fetch,
            dangerouslyAllowBrowser: 'yes' as unknown as boolean,
          }),
      ),
    ).toThrow('dangerouslyAllowBrowser');
  });

  it('environment variables are never read in the browser', () => {
    // the fake process.env has DEAPI_API_KEY / DEAPI_BASE_URL (as a bundler shim might)
    expect(() =>
      asBrowser(() => new DeapiClient({ fetch: new MockFetch().fetch, dangerouslyAllowBrowser: true })),
    ).toThrow('API key is required');
    const client = asBrowser(
      () => new DeapiClient({ apiKey: TEST_API_KEY, fetch: new MockFetch().fetch, dangerouslyAllowBrowser: true }),
    );
    expect(client.config.baseUrl).toBe('https://api.deapi.ai');
  });

  it('server runtimes are unaffected (no flag needed)', () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: new MockFetch().fetch });
    expect(client.config.browserLike).toBe(false);
  });
});

describe('CORS-safe headers in the browser', () => {
  it('omits User-Agent in the browser; keeps Authorization / Accept / Content-Type', async () => {
    const mock = new MockFetch().on('POST', 'embeddings', { json: { data: { request_id: 'r' } } });
    const client = asBrowser(
      () => new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, fetch: mock.fetch, dangerouslyAllowBrowser: true }),
    );
    await client.embeddings.create({ input: 'x', model: 'm' });
    const h = mock.last.headers;
    expect(h.get('user-agent')).toBeNull();
    expect(h.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
    expect(h.get('accept')).toBe('application/json');
    expect(h.get('content-type')).toBe('application/json');
    // only CORS-allowlisted request headers are set by the SDK
    const allowed = new Set(['content-type', 'authorization', 'x-acting-as-user', 'x-requested-with', 'accept', 'origin']);
    expect([...h.keys()].filter((k) => !allowed.has(k))).toEqual([]);
  });

  it('sends User-Agent on servers', async () => {
    const mock = new MockFetch().on('GET', 'account/balance', { json: { data: { balance: 1 } } });
    await new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, fetch: mock.fetch }).balance();
    expect(mock.last.headers.get('user-agent')).toMatch(/^deapi-sdk-ts\//);
  });

  it('defaultHeaders stay under the caller control in the browser', async () => {
    const mock = new MockFetch().on('GET', 'account/balance', { json: { data: { balance: 1 } } });
    const client = asBrowser(
      () =>
        new DeapiClient({
          apiKey: TEST_API_KEY,
          baseUrl: TEST_BASE_URL,
          fetch: mock.fetch,
          dangerouslyAllowBrowser: true,
          defaultHeaders: { 'X-Requested-With': 'XMLHttpRequest' },
        }),
    );
    await client.balance();
    expect(mock.last.headers.get('x-requested-with')).toBe('XMLHttpRequest');
  });

  it('realtime: the browser WebSocket is constructed with (url, protocols) only, no header init', () => {
    const calls: unknown[][] = [];
    class BrowserWS {
      constructor(...args: unknown[]) {
        calls.push(args);
      }
    }
    asBrowser(
      () => {
        createWebSocket((globalThis as unknown as { WebSocket: never }).WebSocket, 'wss://example.com/app/k', 'ua');
      },
      { window: {}, document: {}, WebSocket: BrowserWS },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('wss://example.com/app/k');
    expect(calls[0]![1]).toEqual([]); // no subprotocols; a browser ignores the 3rd argument
    // and in this branch the 2nd argument is never the Node-only `{ protocols, headers }` init
    expect(Array.isArray(calls[0]![1])).toBe(true);
  });
});

describe('webhook verification with WebCrypto (async variants)', () => {
  const SECRET = 'whsec_' + 'x'.repeat(32);
  const BODY = JSON.stringify({
    event: 'job.completed',
    delivery_id: 'd-1',
    timestamp: '2026-01-01T00:00:00Z',
    data: { job_request_id: 'req-123', status: 'done', result_url: 'https://example.com/r.png' },
  });
  const now = (): string => String(Math.floor(Date.now() / 1000));
  const sign = (ts: string, body: string | Uint8Array, secret = SECRET): string =>
    'sha256=' + createHmac('sha256', secret).update(`${ts}.`).update(body).digest('hex');

  const payloads: Array<[string, (s: string) => string | Uint8Array | ArrayBuffer]> = [
    ['string', (s) => s],
    ['Uint8Array', (s) => new TextEncoder().encode(s)],
    ['ArrayBuffer', (s) => new TextEncoder().encode(s).buffer as ArrayBuffer],
    ['Buffer', (s) => Buffer.from(s)],
    ['Buffer slice of a larger pool', (s) => Buffer.from(`xx${s}yy`).subarray(2, 2 + Buffer.byteLength(s))],
  ];

  it.each(payloads)('valid signature (%s payload): sync and async agree', async (_n, make) => {
    const ts = now();
    const options = { payload: make(BODY), signature: sign(ts, BODY), timestamp: ts, secret: SECRET };
    expect(() => verifySignature(options)).not.toThrow();
    await expect(verifySignatureAsync(options)).resolves.toBeUndefined();
    const sync = constructEvent(options);
    const asyncEvent = await constructEventAsync(options);
    expect(asyncEvent).toEqual(sync);
    expect(asyncEvent.type).toBe('job.completed');
    expect(asyncEvent.data.result_url).toBe('https://example.com/r.png');
  });

  it.each<[string, (ts: string) => Record<string, unknown>]>([
    ['wrong secret', (ts) => ({ signature: sign(ts, BODY, 'other-secret') })],
    ['tampered body', (ts) => ({ payload: BODY + ' ', signature: sign(ts, BODY) })],
    ['signature without prefix', (ts) => ({ signature: sign(ts, BODY).slice('sha256='.length) })],
    ['empty signature', () => ({ signature: '' })],
    ['non-string signature', () => ({ signature: undefined })],
    ['wrong timestamp in the signed message', (ts) => ({ signature: sign(String(Number(ts) - 1), BODY) })],
  ])('rejects: %s (sync and async)', async (_n, change) => {
    const ts = now();
    const options = { payload: BODY, signature: sign(ts, BODY), timestamp: ts, secret: SECRET, ...change(ts) } as never;
    expect(() => verifySignature(options)).toThrow(InvalidSignatureError);
    await expect(verifySignatureAsync(options)).rejects.toBeInstanceOf(InvalidSignatureError);
    await expect(constructEventAsync(options)).rejects.toBeInstanceOf(InvalidSignatureError);
  });

  it('stale or malformed timestamps are rejected; tolerance 0 disables the check', async () => {
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    const stale = { payload: BODY, signature: sign(old, BODY), timestamp: old, secret: SECRET };
    await expect(verifySignatureAsync(stale)).rejects.toThrow('Timestamp too old');
    await expect(verifySignatureAsync({ ...stale, tolerance: 0 })).resolves.toBeUndefined();
    await expect(verifySignatureAsync({ ...stale, timestamp: 'abc', tolerance: 1000 })).rejects.toThrow(
      'Invalid timestamp format',
    );
  });

  it('an empty secret behaves exactly like the sync (Node crypto) version', async () => {
    const ts = now();
    const options = { payload: BODY, signature: sign(ts, BODY, ''), timestamp: ts, secret: '' };
    expect(() => verifySignature(options)).not.toThrow();
    await expect(verifySignatureAsync(options)).resolves.toBeUndefined();
  });

  it('a non-ASCII payload and secret', async () => {
    const ts = now();
    const body = BODY.replace('d-1', 'dé-ł-🙂');
    const options = { payload: body, signature: sign(ts, body, 'sekret-ąę'), timestamp: ts, secret: 'sekret-ąę' };
    await expect(verifySignatureAsync(options)).resolves.toBeUndefined();
    expect(() => verifySignature(options)).not.toThrow();
  });
});

describe('without Node.js built-ins (edge / browser)', () => {
  const ts = String(Math.floor(Date.now() / 1000));
  const body = '{"event":"e","delivery_id":"d","timestamp":"t","data":{"job_request_id":"r","status":"done"}}';
  const options = {
    payload: body,
    signature: 'sha256=' + createHmac('sha256', 's').update(`${ts}.${body}`).digest('hex'),
    timestamp: ts,
    secret: 's',
  };

  it('sync verifySignature / constructEvent throw a clear error pointing to the async variants', async () => {
    await withoutBuiltins(() => {
      expect(() => verifySignature(options)).toThrow('verifySignatureAsync()');
      expect(() => constructEvent(options)).toThrow('verifySignatureAsync()');
      expect(() => verifySignature(options)).not.toThrow(InvalidSignatureError);
    });
  });

  it('the async variants still work', async () => {
    await withoutBuiltins(async () => {
      await expect(verifySignatureAsync(options)).resolves.toBeUndefined();
      expect((await constructEventAsync(options)).data.job_request_id).toBe('r');
    });
  });

  it('fileFromPath throws a clear error', async () => {
    await withoutBuiltins(async () => {
      await expect(fileFromPath('photo.jpg')).rejects.toThrow('pass a File / Blob');
    });
  });
});
