import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import * as sdk from '../src/index.js';
import {
  AuthenticationError,
  DeapiClient,
  RealtimeError,
  parseWebSocketConfig,
  type Logger,
  type Realtime,
  type RealtimeOptions,
  type RealtimeStateChange,
} from '../src/index.js';
import { DISCOVERY_TTL_MS, discoveryCache } from '../src/realtime/discovery.js';
import { websocketUrl } from '../src/types/websocket.js';
import { FakePusherServer, sign } from './fake-pusher.js';
import { MockFetch, TEST_API_KEY, TEST_BASE_URL, makeClient, type MockResponse, type RecordedRequest } from './helpers.js';

const APP_KEY = 'test-app-key';
const CLIENT_ID = 'test-client-1';
const AUTH_PATH = '/broadcasting/auth';
const WEBSOCKET_PATH = '/api/v2/websocket';
const DISCOVERED_ID = '00000000-0000-4000-8000-000000000000';
const DISCOVERED_CHANNEL = `private-client.${DISCOVERED_ID}`;
const DISCOVERED_AUTH_PATH = '/discovered/broadcasting/auth';
const DISCOVERED_AUTH_URL = `${TEST_BASE_URL}${DISCOVERED_AUTH_PATH}`;
const ENV_NAMES = ['DEAPI_CLIENT_ID', 'DEAPI_WS_URL', 'DEAPI_WS_APP_KEY', 'DEAPI_WS_AUTH_URL'] as const;

// --------------------------------------------------------------------------- helpers

/** A `GET /websocket` body. With `forServer`, the connection points at the fake server's URL. */
function websocketBody(forServer = false, overrides: Record<string, unknown> = {}): { data: Record<string, unknown> } {
  const connection: Record<string, unknown> = forServer
    ? { protocol: 'pusher', key: APP_KEY, host: 'fake-pusher.test', port: 80, tls: false }
    : { protocol: 'pusher', key: APP_KEY, host: 'ws.example.test', port: 443, tls: true };
  return {
    data: {
      client_id: DISCOVERED_ID,
      channel: DISCOVERED_CHANNEL,
      event: 'request.status.updated',
      auth_endpoint: DISCOVERED_AUTH_URL,
      connection,
      ...overrides,
    },
  };
}

/** Channel authorization endpoint that signs like the real backend would. */
class AuthEndpoint {
  readonly bodies: Array<{ socket_id: string; channel_name: string }> = [];
  readonly urls: string[] = [];

  readonly respond = (req: RecordedRequest): MockResponse => {
    this.bodies.push(req.json);
    this.urls.push(req.url.href);
    return { json: { auth: sign(APP_KEY, req.json.socket_id, req.json.channel_name) } };
  };
}

async function until(predicate: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeout} ms`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

// --------------------------------------------------------------------------- fixtures

let server: FakePusherServer;
let mock: MockFetch;
let client: DeapiClient;
let warn: Mock<Logger['warn']>;
let socketUrls: string[];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of ENV_NAMES) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  server = new FakePusherServer({ appKey: APP_KEY });
  mock = new MockFetch();
  warn = vi.fn<Logger['warn']>();
  client = makeClient(mock, { logger: { warn, debug: () => {} } });
  socketUrls = [];
});

afterEach(async () => {
  await client.close();
  server.stop();
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

/** The fake server's WebSocket, recording every URL it is opened with. */
function recordingWebSocket(): RealtimeOptions['WebSocket'] {
  const Base = server.WebSocket;
  return class extends Base {
    constructor(url: string, protocols?: unknown, options?: any) {
      socketUrls.push(url);
      super(url, protocols, options);
    }
  } as unknown as RealtimeOptions['WebSocket'];
}

function rt(clientId?: string, options: RealtimeOptions = {}): Realtime {
  const session = client.realtime(clientId, { connectTimeout: 2000, WebSocket: recordingWebSocket(), ...options });
  session.engine.backoff = () => 10;
  return session;
}

function discovery(...responses: MockResponse[]): void {
  mock.on('GET', 'websocket', ...(responses.length > 0 ? responses : [{ json: websocketBody(true) }]));
}

function discoveredAuth(): AuthEndpoint {
  const endpoint = new AuthEndpoint();
  mock.on('POST', DISCOVERED_AUTH_PATH, endpoint.respond);
  return endpoint;
}

function defaultAuth(): AuthEndpoint {
  const endpoint = new AuthEndpoint();
  mock.on('POST', AUTH_PATH, endpoint.respond);
  return endpoint;
}

const discoveryCalls = (): RecordedRequest[] => mock.callsTo(WEBSOCKET_PATH, 'GET');

// =========================================================================== discovery

describe('discovery', () => {
  it('no settings: discovers everything at connect time', async () => {
    discovery();
    const auth = discoveredAuth();
    const session = rt();
    expect(session.clientId).toBeUndefined();
    expect(discoveryCalls()).toHaveLength(0);
    await session.connect();
    expect(session.clientId).toBe(DISCOVERED_ID);
    expect(discoveryCalls()).toHaveLength(1);
    expect(discoveryCalls()[0]!.url.href).toBe(`${TEST_BASE_URL}${WEBSOCKET_PATH}`);
    expect(discoveryCalls()[0]!.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
    expect(server.lastPath).toBe(`/app/${APP_KEY}`);
    expect(socketUrls[0]!.startsWith(`ws://fake-pusher.test/app/${APP_KEY}?`)).toBe(true);
    expect(server.subscriptions[0]![0]).toBe(DISCOVERED_CHANNEL);
    expect(auth.bodies[0]!.channel_name).toBe(DISCOVERED_CHANNEL);
    expect(auth.urls[0]).toBe(DISCOVERED_AUTH_URL);
  });

  it('all settings given: no discovery request', async () => {
    discovery({ status: 500, json: { message: 'should not be called' } });
    defaultAuth();
    await rt(CLIENT_ID, { wsUrl: server.url, appKey: APP_KEY }).connect();
    expect(discoveryCalls()).toHaveLength(0);
  });

  it('all settings from the environment: no discovery request', async () => {
    discovery({ status: 500, json: { message: 'should not be called' } });
    defaultAuth();
    process.env.DEAPI_CLIENT_ID = CLIENT_ID;
    process.env.DEAPI_WS_URL = server.url;
    process.env.DEAPI_WS_APP_KEY = APP_KEY;
    const session = await rt().connect();
    expect(session.clientId).toBe(CLIENT_ID);
    expect(discoveryCalls()).toHaveLength(0);
  });

  it('partial settings: only the missing ones are discovered', async () => {
    // explicit clientId and appKey win; wsUrl and auth_endpoint come from discovery
    discovery({ json: websocketBody(true, { connection: { protocol: 'pusher', key: 'other-key', host: 'fake-pusher.test', port: 80, tls: false } }) });
    const auth = discoveredAuth();
    const session = await rt('mine', { appKey: APP_KEY }).connect();
    expect(session.clientId).toBe('mine');
    expect(discoveryCalls()).toHaveLength(1);
    expect(server.lastPath).toBe(`/app/${APP_KEY}`);
    expect(server.subscriptions[0]![0]).toBe('private-client.mine');
    expect(auth.bodies[0]!.channel_name).toBe('private-client.mine');
  });

  it('explicit wsUrl and appKey win over the discovered ones', async () => {
    const body = websocketBody(true);
    Object.assign(body.data.connection as object, { host: 'unreachable.example.test', port: 1, key: 'other-key' });
    discovery({ json: body });
    discoveredAuth();
    const session = await rt(undefined, { wsUrl: server.url, appKey: APP_KEY }).connect();
    expect(session.clientId).toBe(DISCOVERED_ID);
    expect(server.lastPath).toBe(`/app/${APP_KEY}`);
    expect(socketUrls[0]!.startsWith(`${server.url}/app/${APP_KEY}?`)).toBe(true);
  });

  it('a reconnect does not repeat the discovery request', async () => {
    discovery();
    discoveredAuth();
    const session = await rt().connect();
    server.dropAll();
    await until(() => server.subscriptions.length >= 2 && session.connected);
    expect(discoveryCalls()).toHaveLength(1);
    expect(server.subscriptions[1]![0]).toBe(DISCOVERED_CHANNEL);
  });

  it('a missing auth_endpoint falls back to {baseUrl}/broadcasting/auth', async () => {
    const body = websocketBody(true);
    delete body.data.auth_endpoint;
    discovery({ json: body });
    const auth = defaultAuth();
    await rt().connect();
    expect(auth.bodies[0]!.channel_name).toBe(DISCOVERED_CHANNEL);
    expect(auth.urls[0]).toBe(`${TEST_BASE_URL}${AUTH_PATH}`);
  });

  it('an HTTP error propagates; the session stays idle and connect() can be retried', async () => {
    discovery({ status: 401, json: { message: 'Unauthenticated.' } }, { json: websocketBody(true) });
    discoveredAuth();
    const changes: RealtimeStateChange[] = [];
    const session = rt(undefined, { onStateChange: (c) => void changes.push(c) });
    await expect(session.connect()).rejects.toBeInstanceOf(AuthenticationError);
    expect(session.connected).toBe(false);
    expect(session.state).toBe('idle');
    expect(changes).toEqual([]);
    await session.connect();
    expect(session.clientId).toBe(DISCOVERED_ID);
    expect(discoveryCalls()).toHaveLength(2);
    expect(changes.map((c) => `${c.previous}->${c.state}`)).toEqual(['idle->connecting', 'connecting->connected']);
  });

  it.each<[string, (d: Record<string, any>) => void, RegExp]>([
    ['no client_id', (d) => delete d.client_id, /client_id/],
    ['no connection', (d) => delete d.connection, /connection/],
    ['another protocol', (d) => (d.connection.protocol = 'mqtt'), /protocol/],
    ['another event', (d) => (d.event = 'something.else'), /event/],
    ['a non-http auth_endpoint', (d) => (d.auth_endpoint = 'ftp://x'), /auth_endpoint/],
    ['an empty host', (d) => (d.connection.host = ''), /host/],
    ['a non-numeric port', (d) => (d.connection.port = 'abc'), /connection\.port/],
    ['a numeric client_id', (d) => (d.client_id = 42), /client_id/],
  ])('a response with %s throws RealtimeError', async (_name, mutate, match) => {
    const body = websocketBody();
    mutate(body.data);
    discovery({ json: body });
    const err = await rt().connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RealtimeError);
    expect((err as Error).message).toMatch(match);
  });

  it('a non-object response throws RealtimeError', async () => {
    discovery({ json: ['nope'] });
    await expect(rt().connect()).rejects.toBeInstanceOf(RealtimeError);
  });

  it('uses the server channel when the client id was discovered', async () => {
    discovery({ json: websocketBody(true, { channel: 'private-client.custom' }) });
    discoveredAuth();
    await rt().connect();
    expect(server.subscriptions[0]![0]).toBe('private-client.custom');
  });
});

// =========================================================================== TS extras with discovery

describe('discovery with the TS extras', () => {
  it('the authUrl option wins over the discovered auth_endpoint', async () => {
    discovery();
    mock.on('POST', '/option/auth', new AuthEndpoint().respond);
    await rt(undefined, { authUrl: 'https://example.com/option/auth' }).connect();
    expect(mock.callsTo('/option/auth')).toHaveLength(1);
    expect(mock.callsTo(DISCOVERED_AUTH_PATH)).toHaveLength(0);
  });

  it('DEAPI_WS_AUTH_URL wins over the discovered auth_endpoint', async () => {
    process.env.DEAPI_WS_AUTH_URL = 'https://example.com/env/auth';
    discovery();
    mock.on('POST', '/env/auth', new AuthEndpoint().respond);
    await rt().connect();
    expect(mock.callsTo('/env/auth')).toHaveLength(1);
    expect(mock.callsTo(DISCOVERED_AUTH_PATH)).toHaveLength(0);
  });

  it('concurrent connect() calls share one discovery request', async () => {
    discovery();
    discoveredAuth();
    const session = rt();
    const results = await Promise.allSettled([session.connect(), session.connect()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(String(rejected.reason)).toMatch(/already started/);
    expect(discoveryCalls()).toHaveLength(1);
    expect(session.connected).toBe(true);
  });

  it('close() during discovery stops waiting: connect() rejects and no socket is opened', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    mock.on('GET', 'websocket', async () => {
      await gate;
      return { json: websocketBody(true) };
    });
    const session = rt();
    const pending = session.connect().catch((e: unknown) => e);
    await until(() => discoveryCalls().length === 1);
    await session.close();
    release();
    const err = await pending;
    expect(err).toBeInstanceOf(RealtimeError);
    expect((err as Error).message).toMatch(/closed/);
    expect(socketUrls).toHaveLength(0);
    expect(session.state).toBe('closed');
  });

  it('closing one session while discovering does not fail another one sharing the request', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    mock.on('GET', 'websocket', async () => {
      await gate;
      return { json: websocketBody(true) };
    });
    discoveredAuth();
    const closing = rt();
    const staying = rt();
    const closingConnect = closing.connect().catch((e: unknown) => e);
    const stayingConnect = staying.connect();
    await until(() => discoveryCalls().length === 1);
    await closing.close();
    release();
    expect(await closingConnect).toBeInstanceOf(RealtimeError);
    await stayingConnect;
    expect(staying.connected).toBe(true);
    expect(discoveryCalls()).toHaveLength(1);
  });

  it('sessions of one client reuse the discovered settings for 5 minutes', async () => {
    discovery();
    discoveredAuth();
    const clock = { now: 1_000_000 };
    discoveryCache(client.http).now = () => clock.now;
    await rt().connect();
    await rt().connect();
    expect(discoveryCalls()).toHaveLength(1);
    clock.now += DISCOVERY_TTL_MS;
    await rt().connect();
    expect(discoveryCalls()).toHaveLength(2);
  });

  it('client.websocketConfig() always makes a fresh request', async () => {
    discovery();
    discoveredAuth();
    await rt().connect();
    await client.websocketConfig();
    expect(discoveryCalls()).toHaveLength(2);
  });

  it('connect() after close() fails without a discovery request', async () => {
    discovery();
    const session = rt();
    await session.close();
    await expect(session.connect()).rejects.toThrow(/closed/);
    expect(discoveryCalls()).toHaveLength(0);
  });

  it('a discovered client id is redacted from errors and logs like an explicit one', async () => {
    discovery();
    discoveredAuth();
    const session = await rt().connect();
    server.closeAll(4009, `denied private-client.${DISCOVERED_ID} (${DISCOVERED_ID})`);
    await until(() => session.state === 'failed');
    expect(session.lastError!.message).toContain('private-client.***');
    expect(session.lastError!.message).not.toContain(DISCOVERED_ID);
    for (const call of warn.mock.calls) expect(String(call[0])).not.toContain(DISCOVERED_ID);
  });

  it('a refused subscription on the discovered channel does not leak the client id', async () => {
    discovery();
    discoveredAuth();
    server.authValidator = () => false;
    const err = (await rt().connect().catch((e: unknown) => e)) as RealtimeError;
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.message).toContain('private-client.***');
    expect(err.message).not.toContain(DISCOVERED_ID);
  });

  it('the invalid auth_endpoint error does not echo the value', async () => {
    discovery({ json: websocketBody(false, { auth_endpoint: 'ftp://example.com/placeholder-path/auth' }) });
    const err = (await rt().connect().catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.message).not.toContain('placeholder-path');
  });

  it('works in a browser (dangerouslyAllowBrowser): discovery goes through the client fetch', async () => {
    process.env.DEAPI_CLIENT_ID = 'env-is-ignored-in-browsers';
    discovery();
    const auth = discoveredAuth();
    const { browserClient, session } = asBrowser(() => {
      const c = new DeapiClient({
        apiKey: TEST_API_KEY,
        baseUrl: TEST_BASE_URL,
        fetch: mock.fetch,
        dangerouslyAllowBrowser: true,
        logger: { warn: () => {}, debug: () => {} },
      });
      return { browserClient: c, session: c.realtime({ WebSocket: recordingWebSocket(), connectTimeout: 2000 }) };
    });
    try {
      expect(session.clientId).toBeUndefined();
      await session.connect();
      expect(session.clientId).toBe(DISCOVERED_ID);
      const call = discoveryCalls()[0]!;
      expect(call.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
      expect(call.headers.get('user-agent')).toBeNull();
      expect(auth.bodies[0]!.channel_name).toBe(DISCOVERED_CHANNEL);
    } finally {
      await browserClient.close();
    }
  });
});

/**
 * Run `fn` synchronously while the global environment looks like a browser page: no Node.js
 * `process.versions.node`, plus `window` and `document`. Everything is restored afterwards.
 */
function asBrowser<T>(fn: () => T): T {
  const g = globalThis as unknown as Record<string, unknown>;
  const fake: Record<string, unknown> = { process: { env: { ...process.env }, versions: {} }, window: {}, document: {} };
  const saved = new Map<string, PropertyDescriptor | undefined>();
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

// =========================================================================== client.websocketConfig()

describe('discovered auth_endpoint safety', () => {
  /** A session on `c` whose discovery announces `authEndpoint`. */
  function withAuthEndpoint(authEndpoint: string, c: DeapiClient = client, options: RealtimeOptions = {}): Realtime {
    discovery({ json: websocketBody(true, { auth_endpoint: authEndpoint }) });
    const session = c.realtime({ connectTimeout: 2000, WebSocket: recordingWebSocket(), ...options });
    session.engine.backoff = () => 10;
    return session;
  }

  const posts = (): RecordedRequest[] => mock.calls.filter((c) => c.method === 'POST');

  it.each([
    ['https:// on another host', 'https://auth.example.test/broadcasting/auth'],
    ['plain http:// on another host', 'http://auth.example.test/broadcasting/auth'],
    ['http:// on the API host (a scheme downgrade)', 'http://api.example.test/discovered/broadcasting/auth'],
    ['another port of the API host', 'https://api.example.test:8443/discovered/broadcasting/auth'],
    ['credentials in the URL', 'https://user:pw@api.example.test/discovered/broadcasting/auth'], // leak-check: allow
  ])('ignores %s (with a warning) and authorizes at {baseUrl}/broadcasting/auth', async (_label, endpoint) => {
    const auth = defaultAuth();
    const session = withAuthEndpoint(endpoint);
    await session.connect();
    expect(auth.urls).toEqual([`${TEST_BASE_URL}${AUTH_PATH}`]);
    expect(posts().every((c) => c.url.origin === TEST_BASE_URL)).toBe(true);
    const message = warn.mock.calls.map((args) => String(args[0])).find((m) => m.includes('auth_endpoint'));
    expect(message).toMatch(/not on the API's origin \(https:\/\/api\.example\.test\)/);
    expect(message).not.toContain('auth.example.test');
    expect(message).not.toContain('pw@');
  });

  it("accepts the API's own origin", async () => {
    const auth = discoveredAuth();
    await withAuthEndpoint(DISCOVERED_AUTH_URL).connect();
    expect(auth.urls).toEqual([DISCOVERED_AUTH_URL]);
    expect(warn.mock.calls.map((args) => String(args[0])).filter((m) => m.includes('auth_endpoint'))).toEqual([]);
  });

  it('with an http:// API: accepts http:// on the same origin, ignores another origin', async () => {
    const local = makeClient(mock, { baseUrl: 'http://localhost:8000', logger: { warn: () => {}, debug: () => {} } });
    try {
      mock.on(
        'GET',
        'websocket',
        { json: websocketBody(true, { auth_endpoint: 'http://localhost:8000/local/auth' }) },
        { json: websocketBody(true, { auth_endpoint: 'http://localhost:9000/auth' }) },
      );
      const same = new AuthEndpoint();
      mock.on('POST', '/local/auth', same.respond);
      const fallback = defaultAuth();
      await local.realtime({ connectTimeout: 2000, WebSocket: recordingWebSocket() }).connect();
      expect(same.urls).toEqual(['http://localhost:8000/local/auth']);

      discoveryCache(local.http).now = () => Date.now() + 10 * DISCOVERY_TTL_MS; // force a fresh discovery
      await local.realtime({ connectTimeout: 2000, WebSocket: recordingWebSocket() }).connect();
      expect(fallback.urls).toEqual([`http://localhost:8000${AUTH_PATH}`]);
      expect(posts().some((c) => c.url.port === '9000')).toBe(false);
    } finally {
      await local.close();
    }
  });

  it('an explicit authUrl is not checked and wins', async () => {
    const auth = new AuthEndpoint();
    mock.on('POST', '/explicit/auth', auth.respond);
    const session = withAuthEndpoint('http://auth.example.test/broadcasting/auth', client, {
      authUrl: 'http://example.com/explicit/auth',
    });
    await session.connect();
    expect(auth.urls).toEqual(['http://example.com/explicit/auth']);
  });

  it('client.websocketConfig() still returns such a response (it only describes the account)', async () => {
    discovery({ json: websocketBody(false, { auth_endpoint: 'http://auth.example.test/broadcasting/auth' }) });
    expect((await client.websocketConfig()).auth_endpoint).toBe('http://auth.example.test/broadcasting/auth');
  });
});

describe('client.websocketConfig()', () => {
  it('returns the parsed settings with a computed connection.url', async () => {
    discovery({ json: websocketBody() });
    const cfg = await client.websocketConfig();
    expect(cfg.client_id).toBe(DISCOVERED_ID);
    expect(cfg.channel).toBe(DISCOVERED_CHANNEL);
    expect(cfg.event).toBe('request.status.updated');
    expect(cfg.auth_endpoint).toBe(DISCOVERED_AUTH_URL);
    expect(cfg.connection.key).toBe(APP_KEY);
    expect(cfg.connection.url).toBe('wss://ws.example.test');
    expect(discoveryCalls()[0]!.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
  });

  it('throws RealtimeError on a malformed response', async () => {
    discovery({ json: { data: {} } });
    await expect(client.websocketConfig()).rejects.toBeInstanceOf(RealtimeError);
  });

  it('throws the API error on an HTTP error', async () => {
    discovery({ status: 401, json: { message: 'Unauthenticated.' } });
    await expect(client.websocketConfig()).rejects.toBeInstanceOf(AuthenticationError);
  });

  it('passes call options (signal)', async () => {
    discovery({ json: websocketBody() });
    const controller = new AbortController();
    await client.websocketConfig({ signal: controller.signal });
    expect(discoveryCalls()[0]!.signal).toBeDefined();
  });

  it('is exported from the package root', () => {
    expect(sdk.parseWebSocketConfig).toBe(parseWebSocketConfig);
    expect(sdk.ENDPOINTS.websocket).toBe('websocket');
  });
});

// =========================================================================== parsing

describe('parseWebSocketConfig', () => {
  it('accepts an unwrapped body and keeps unknown fields', () => {
    const cfg = parseWebSocketConfig({ ...websocketBody().data, extra: 1 });
    expect(cfg.extra).toBe(1);
    expect(cfg.client_id).toBe(DISCOVERED_ID);
  });

  it('coerces a numeric-string port and boolean-like tls, like the Python SDK', () => {
    const body = websocketBody(false, {
      connection: { protocol: 'pusher', key: 'k', host: 'h.example.test', port: '6001', tls: 'true' },
    });
    const cfg = parseWebSocketConfig(body);
    expect(cfg.connection.port).toBe(6001);
    expect(cfg.connection.tls).toBe(true);
    expect(cfg.connection.url).toBe('wss://h.example.test:6001');
  });

  it('treats a null auth_endpoint as absent', () => {
    expect(parseWebSocketConfig(websocketBody(false, { auth_endpoint: null })).auth_endpoint).toBeNull();
  });

  it('lists every invalid field', () => {
    expect(() => parseWebSocketConfig({ data: { client_id: 'x' } })).toThrow(
      'Unexpected response from the WebSocket discovery endpoint (invalid: channel, connection, event).',
    );
  });

  it('suggests skipping discovery when the protocol is not supported', () => {
    const body = websocketBody();
    (body.data.connection as Record<string, unknown>).protocol = 'mqtt';
    expect(() => parseWebSocketConfig(body)).toThrow(/DEAPI_CLIENT_ID, DEAPI_WS_URL, DEAPI_WS_APP_KEY/);
  });
});

describe('websocketUrl', () => {
  it.each<[boolean, number, string]>([
    [true, 443, 'wss://h.example.test'],
    [true, 6001, 'wss://h.example.test:6001'],
    [false, 80, 'ws://h.example.test'],
    [false, 6001, 'ws://h.example.test:6001'],
    [false, 443, 'ws://h.example.test:443'],
    [true, 80, 'wss://h.example.test:80'],
  ])('tls=%s port=%s -> %s', (tls, port, expected) => {
    expect(websocketUrl({ host: 'h.example.test', port, tls })).toBe(expected);
  });

  it('brackets an IPv6 host', () => {
    expect(websocketUrl({ host: '::1', port: 6001, tls: false })).toBe('ws://[::1]:6001');
    expect(websocketUrl({ host: '[::1]', port: 443, tls: true })).toBe('wss://[::1]');
  });
});
