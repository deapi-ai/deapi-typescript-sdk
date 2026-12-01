import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  AuthenticationError,
  RealtimeError,
  type DeapiClient,
  type Logger,
  type Realtime,
  type RealtimeOptions,
  type RealtimeStateChange,
} from '../src/index.js';
import { FakePusherServer, sign } from './fake-pusher.js';
import { MockFetch, TEST_API_KEY, makeClient, type MockResponse, type RecordedRequest } from './helpers.js';

const APP_KEY = 'test-app-key';
const CLIENT_ID = 'test-client-1';
const AUTH_PATH = '/broadcasting/auth';

let server: FakePusherServer;
let mock: MockFetch;
let client: DeapiClient;
let warn: Mock<Logger['warn']>;
const savedAuthUrl = process.env.DEAPI_WS_AUTH_URL;

const signAuth = (req: RecordedRequest): MockResponse => ({
  json: { auth: sign(APP_KEY, req.json.socket_id, req.json.channel_name) },
});

beforeEach(() => {
  delete process.env.DEAPI_WS_AUTH_URL;
  server = new FakePusherServer({ appKey: APP_KEY });
  mock = new MockFetch();
  warn = vi.fn<Logger['warn']>();
  client = makeClient(mock, { logger: { warn, debug: () => {} } });
});

afterEach(async () => {
  await client.close();
  server.stop();
  if (savedAuthUrl === undefined) delete process.env.DEAPI_WS_AUTH_URL;
  else process.env.DEAPI_WS_AUTH_URL = savedAuthUrl;
});

function makeRt(options: RealtimeOptions = {}, backoff = 10): Realtime {
  const rt = client.realtime(CLIENT_ID, {
    wsUrl: server.url,
    appKey: APP_KEY,
    connectTimeout: 2000,
    WebSocket: server.WebSocket,
    ...options,
  });
  rt.engine.backoff = () => backoff;
  return rt;
}

/** A session that records every state change. */
function recorded(options: RealtimeOptions = {}, backoff = 10): { rt: Realtime; changes: RealtimeStateChange[] } {
  const changes: RealtimeStateChange[] = [];
  const rt = makeRt({ ...options, onStateChange: (c) => void changes.push(c) }, backoff);
  return { rt, changes };
}

async function until(predicate: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeout} ms`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const states = (changes: RealtimeStateChange[]): string[] => changes.map((c) => `${c.previous}->${c.state}`);

describe('state and onStateChange', () => {
  it('goes idle -> connecting -> connected -> reconnecting -> connected -> closed', async () => {
    mock.on('POST', AUTH_PATH, signAuth);
    const { rt, changes } = recorded();
    expect(rt.state).toBe('idle');
    expect(rt.lastError).toBeUndefined();
    await rt.connect();
    expect(rt.state).toBe('connected');
    expect(rt.connected).toBe(true);

    server.closeAll(4200, 'please reconnect');
    await until(() => changes.length >= 4);
    expect(rt.state).toBe('connected');
    await rt.close();
    expect(rt.state).toBe('closed');
    expect(rt.connected).toBe(false);

    expect(states(changes)).toEqual([
      'idle->connecting',
      'connecting->connected',
      'connected->reconnecting',
      'reconnecting->connected',
      'connected->closed',
    ]);
    const lost = changes[2]!.error as RealtimeError;
    expect(lost).toBeInstanceOf(RealtimeError);
    expect(lost.closeCode).toBe(4200);
    expect(lost.message).toContain('please reconnect');
    expect(changes[1]!.error).toBeUndefined();
    expect(changes[4]!.error).toBeUndefined();
    // lastError keeps the last transient failure after the connection recovered.
    expect(rt.lastError).toBe(lost);
  });

  it('reports reconnecting while the reconnect is pending', async () => {
    mock.on('POST', AUTH_PATH, signAuth);
    const { rt } = recorded({}, 200);
    await rt.connect();
    server.closeAll(1001, 'going away');
    await until(() => rt.state === 'reconnecting');
    expect(rt.connected).toBe(false);
    expect((rt.lastError as RealtimeError).closeCode).toBe(1001);
    await until(() => rt.state === 'connected');
  });

  it('a fatal close moves to failed and stays failed after close()', async () => {
    mock.on('POST', AUTH_PATH, signAuth);
    const { rt, changes } = recorded();
    await rt.connect();
    server.closeAll(4009, 'Unauthorized');
    await until(() => rt.state === 'failed');
    const error = rt.lastError as RealtimeError;
    expect(error).toBeInstanceOf(RealtimeError);
    expect(error.closeCode).toBe(4009);
    expect(changes.at(-1)).toEqual({ state: 'failed', previous: 'connected', error });
    await rt.close();
    expect(rt.state).toBe('failed');
    expect(states(changes)).toEqual(['idle->connecting', 'connecting->connected', 'connected->failed']);
  });

  it('a refused subscription fails connect(): the thrown error is lastError', async () => {
    mock.on('POST', AUTH_PATH, signAuth);
    server.authValidator = () => false;
    const { rt, changes } = recorded();
    const err = await rt.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RealtimeError);
    expect(rt.state).toBe('failed');
    expect(rt.lastError).toBe(err);
    expect(states(changes)).toEqual(['idle->connecting', 'connecting->failed']);
  });

  it('a connect timeout ends in failed with the timeout error', async () => {
    mock.on('POST', AUTH_PATH, signAuth);
    server.suppressSubscriptionReply = true;
    const { rt, changes } = recorded({ connectTimeout: 200 });
    rt.engine.subscribeTimeout = 30;
    const err = await rt.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RealtimeError);
    expect((err as Error).message).toMatch(/within 200 ms/);
    expect((err as Error).message).not.toContain(CLIENT_ID);
    expect(rt.state).toBe('failed');
    expect(rt.lastError).toBe(err);
    expect(states(changes)).toEqual(['idle->connecting', 'connecting->failed']);
  });

  it('transient failures while connecting keep the state and set lastError', async () => {
    mock.on('POST', AUTH_PATH, { status: 503, json: { message: 'busy' } }, signAuth);
    const { rt, changes } = recorded();
    await rt.connect();
    expect(rt.state).toBe('connected');
    expect(states(changes)).toEqual(['idle->connecting', 'connecting->connected']);
    expect(rt.lastError).toBeInstanceOf(RealtimeError);
    expect(rt.lastError!.message).toMatch(/ServerError: busy/);
  });

  it('close() before connect() goes idle -> closed; connect() then fails', async () => {
    const { rt, changes } = recorded();
    await rt.close();
    expect(rt.state).toBe('closed');
    expect(states(changes)).toEqual(['idle->closed']);
    await expect(rt.connect()).rejects.toThrow(/closed/);
  });

  it('a throwing or rejecting callback is logged and never breaks the session', async () => {
    mock.on('POST', AUTH_PATH, signAuth);
    const rtSync = makeRt({
      onStateChange: () => {
        throw new Error('sync boom');
      },
    });
    await rtSync.connect();
    expect(rtSync.state).toBe('connected');

    const rtAsync = makeRt({
      onStateChange: async () => {
        throw new Error('async boom');
      },
    });
    await rtAsync.connect();
    await rtAsync.close();
    await until(() => warn.mock.calls.some((c) => String(c[0]).includes('async boom')));
    expect(warn.mock.calls.some((c) => String(c[0]).includes('onStateChange hook threw: sync boom'))).toBe(true);
    expect(rtAsync.state).toBe('closed');
  });
});

describe('redaction', () => {
  it('never exposes the client id or channel name echoed by the server', async () => {
    mock.on('POST', AUTH_PATH, signAuth);
    const { rt, changes } = recorded();
    await rt.connect();
    server.closeAll(4009, `denied private-client.${CLIENT_ID} (${CLIENT_ID})`);
    await until(() => rt.state === 'failed');
    const message = rt.lastError!.message;
    expect(message).toContain('private-client.***');
    expect(message).not.toContain(CLIENT_ID);
    expect(changes.at(-1)!.error!.message).not.toContain(CLIENT_ID);
    for (const call of warn.mock.calls) expect(String(call[0])).not.toContain(CLIENT_ID);
  });

  it('redacts a pusher:error that echoes the client id', async () => {
    mock.on('POST', AUTH_PATH, signAuth);
    const rt = makeRt();
    await rt.connect();
    server.sendRaw(
      JSON.stringify({ event: 'pusher:error', data: { code: 4001, message: `no access to private-client.${CLIENT_ID}` } }),
    );
    await until(() => rt.state === 'failed');
    expect(rt.lastError!.message).toBe('The realtime server refused the connection: no access to private-client.*** (code 4001)');
  });

  it('redacts the API key from an authorization error', async () => {
    mock.on('POST', AUTH_PATH, { status: 401, json: { message: `Invalid key ${TEST_API_KEY}` } });
    const rt = makeRt();
    const err = (await rt.connect().catch((e: unknown) => e)) as AuthenticationError;
    expect(err).toBeInstanceOf(AuthenticationError);
    expect(err.message).toBe('Invalid key ***');
    expect(rt.lastError).toBe(err);
  });

  it('does not mangle text that merely contains the id as part of a word', () => {
    const rt = makeRt();
    expect(rt.engine.redact(`x${CLIENT_ID}y and ${CLIENT_ID}`)).toBe(`x${CLIENT_ID}y and ***`);
  });
});

describe('authUrl', () => {
  it('sends the channel authorization (with the Bearer key) to authUrl', async () => {
    mock.on('POST', '/custom/auth', signAuth);
    const rt = makeRt({ authUrl: 'https://example.com/custom/auth' });
    await rt.connect();
    const calls = mock.callsTo('/custom/auth', 'POST');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.href).toBe('https://example.com/custom/auth');
    expect(calls[0]!.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
    expect(mock.callsTo(AUTH_PATH)).toHaveLength(0);
  });

  it('falls back to DEAPI_WS_AUTH_URL; the option wins over it', async () => {
    mock.on('POST', '/env/auth', signAuth).on('POST', '/option/auth', signAuth);
    process.env.DEAPI_WS_AUTH_URL = 'http://example.com/env/auth';
    await makeRt().connect();
    expect(mock.callsTo('/env/auth')[0]!.url.href).toBe('http://example.com/env/auth');
    await makeRt({ authUrl: 'https://example.com/option/auth' }).connect();
    expect(mock.callsTo('/option/auth')).toHaveLength(1);
  });

  it('defaults to {baseUrl}/broadcasting/auth', async () => {
    mock.on('POST', AUTH_PATH, signAuth);
    await makeRt().connect();
    expect(mock.callsTo(AUTH_PATH)[0]!.url.href).toBe(`https://api.example.test${AUTH_PATH}`);
  });

  it.each(['ftp://example.com/auth', 'relative/auth', '/broadcasting/auth', 'wss://example.com/auth'])(
    'rejects %j without echoing it',
    (authUrl) => {
      let err: unknown;
      try {
        client.realtime(CLIENT_ID, { authUrl });
      } catch (e) {
        err = e;
      }
      expect((err as Error).message).toBe('authUrl must be an absolute http:// or https:// URL');
    },
  );

  it('validates DEAPI_WS_AUTH_URL too', () => {
    process.env.DEAPI_WS_AUTH_URL = 'not a url';
    expect(() => client.realtime(CLIENT_ID)).toThrow(/authUrl/);
  });
});
