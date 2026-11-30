/**
 * Realtime when `GET /websocket` is not available (404): the session falls back to the built-in
 * production WebSocket server (production `baseUrl` only) and needs only the Client ID.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BASE_URL,
  DeapiClient,
  NotFoundError,
  RealtimeError,
  type Realtime,
  type RealtimeOptions,
} from '../src/index.js';
import { DEFAULT_APP_KEY, DEFAULT_WS_URL } from '../src/realtime/protocol.js';
import { FakePusherServer, sign } from './fake-pusher.js';
import { MockFetch, TEST_API_KEY, type MockResponse, type RecordedRequest } from './helpers.js';

const CLIENT_ID = 'client-123';
const ENV_NAMES = ['DEAPI_CLIENT_ID', 'DEAPI_WS_URL', 'DEAPI_WS_APP_KEY', 'DEAPI_WS_AUTH_URL'] as const;
const NOT_FOUND: MockResponse = { status: 404, json: { message: 'Not Found' } };

let server: FakePusherServer;
let mock: MockFetch;
let client: DeapiClient;
let socketUrls: string[];
let authBodies: Array<{ socket_id: string; channel_name: string }>;
let authUrls: string[];
const savedEnv: Record<string, string | undefined> = {};

function makeClient(baseUrl: string = DEFAULT_BASE_URL): DeapiClient {
  const c = new DeapiClient({
    apiKey: TEST_API_KEY,
    baseUrl,
    fetch: mock.fetch,
    fillModelDefaults: false,
    logger: { warn: () => {}, debug: () => {} },
  });
  c.http.sleep = async () => {};
  return c;
}

beforeEach(() => {
  for (const name of ENV_NAMES) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  server = new FakePusherServer({ appKey: DEFAULT_APP_KEY });
  mock = new MockFetch();
  socketUrls = [];
  authBodies = [];
  authUrls = [];
  mock.on('POST', '/broadcasting/auth', (req: RecordedRequest) => {
    authBodies.push(req.json);
    authUrls.push(req.url.href);
    return { json: { auth: sign(DEFAULT_APP_KEY, req.json.socket_id, req.json.channel_name) } };
  });
  client = makeClient();
});

afterEach(async () => {
  await client.close();
  server.stop();
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

function recordingWebSocket(): RealtimeOptions['WebSocket'] {
  const Base = server.WebSocket;
  return class extends Base {
    constructor(url: string, protocols?: unknown, options?: any) {
      socketUrls.push(url);
      super(url, protocols, options);
    }
  } as unknown as RealtimeOptions['WebSocket'];
}

function rt(clientId?: string, options: RealtimeOptions = {}, c: DeapiClient = client): Realtime {
  const session = c.realtime(clientId, { connectTimeout: 2000, WebSocket: recordingWebSocket(), ...options });
  session.engine.backoff = () => 10;
  return session;
}

describe('realtime when GET /websocket answers 404', () => {
  it('connects to the built-in production server with the Client ID alone', async () => {
    mock.on('GET', 'websocket', NOT_FOUND);
    const session = await rt(CLIENT_ID).connect();
    expect(session.connected).toBe(true);
    expect(session.clientId).toBe(CLIENT_ID);
    expect(mock.callsTo('/api/v2/websocket', 'GET')).toHaveLength(1);
    expect(socketUrls).toHaveLength(1);
    expect(socketUrls[0]!.startsWith(`${DEFAULT_WS_URL}/app/${DEFAULT_APP_KEY}?protocol=7`)).toBe(true);
    expect(authUrls).toEqual([`${DEFAULT_BASE_URL}/broadcasting/auth`]);
    expect(authBodies[0]!.channel_name).toBe(`private-client.${CLIENT_ID}`);
    expect(DEFAULT_WS_URL).toBe('wss://soketi.deapi.ai');
  });

  it('takes the Client ID from DEAPI_CLIENT_ID', async () => {
    process.env.DEAPI_CLIENT_ID = CLIENT_ID;
    mock.on('GET', 'websocket', NOT_FOUND);
    const session = await rt().connect();
    expect(session.connected).toBe(true);
    expect(authBodies[0]!.channel_name).toBe(`private-client.${CLIENT_ID}`);
  });

  it('keeps an explicit wsUrl / appKey and fills only what is missing', async () => {
    mock.on('GET', 'websocket', NOT_FOUND);
    const session = await rt(CLIENT_ID, { wsUrl: server.url }).connect();
    expect(session.connected).toBe(true);
    expect(socketUrls[0]!.startsWith(`${server.url}/app/${DEFAULT_APP_KEY}?`)).toBe(true);
  });

  it('without a Client ID: RealtimeError naming clientId; the session stays idle and can be retried', async () => {
    mock.on('GET', 'websocket', NOT_FOUND);
    const session = rt();
    const err = await session.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RealtimeError);
    expect((err as RealtimeError).statusCode).toBe(404);
    expect((err as RealtimeError).cause).toBeInstanceOf(NotFoundError);
    expect((err as Error).message).toMatch(/GET \/websocket answered 404.*clientId \(or DEAPI_CLIENT_ID/);
    expect((err as Error).message).not.toMatch(/wsUrl|appKey/);
    expect((err as Error).message).not.toContain(TEST_API_KEY);
    expect(session.state).toBe('idle');
    expect(socketUrls).toHaveLength(0);

    process.env.DEAPI_CLIENT_ID = CLIENT_ID; // read at construction: a new session picks it up
    const retry = await rt().connect();
    expect(retry.connected).toBe(true);
  });

  it('a non-production baseUrl gets no built-in server: RealtimeError naming wsUrl and appKey', async () => {
    const staging = makeClient('https://api.example.test');
    mock.on('GET', 'websocket', NOT_FOUND);
    const err = await rt(CLIENT_ID, {}, staging).connect().catch((e: unknown) => e);
    await staging.close();
    expect(err).toBeInstanceOf(RealtimeError);
    expect((err as Error).message).toMatch(/wsUrl \(or DEAPI_WS_URL\), appKey \(or DEAPI_WS_APP_KEY\)/);
    expect((err as Error).message).not.toMatch(/clientId/);
    expect(socketUrls).toHaveLength(0);
  });

  it('other HTTP errors still propagate (no fallback)', async () => {
    mock.on('GET', 'websocket', { status: 401, json: { message: 'Unauthenticated.' } });
    const err = await rt(CLIENT_ID).connect().catch((e: unknown) => e);
    expect((err as Error).name).toBe('AuthenticationError');
    expect(socketUrls).toHaveLength(0);
  });

  it('all three settings given: no discovery request at all', async () => {
    const session = await rt(CLIENT_ID, { wsUrl: server.url, appKey: DEFAULT_APP_KEY }).connect();
    expect(session.connected).toBe(true);
    expect(mock.callsTo('/api/v2/websocket', 'GET')).toHaveLength(0);
  });

  it('client.websocketConfig() itself still throws NotFoundError', async () => {
    mock.on('GET', 'websocket', NOT_FOUND);
    await expect(client.websocketConfig()).rejects.toBeInstanceOf(NotFoundError);
  });
});
