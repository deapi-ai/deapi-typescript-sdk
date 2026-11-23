import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuthenticationError,
  JobStatus,
  JobTimeoutError,
  PermissionDeniedError,
  Realtime,
  RealtimeError,
  VERSION,
  type DeapiClient,
  type JobStatusEvent,
} from '../src/index.js';
import { Connection, Engine } from '../src/realtime/engine.js';
import * as protocol from '../src/realtime/protocol.js';
import type { RealtimeOptions } from '../src/realtime/index.js';
import { FakePusherServer, sign } from './fake-pusher.js';
import { MockFetch, TEST_API_KEY, makeClient, type MockResponse, type RecordedRequest } from './helpers.js';

const APP_KEY = 'test-app-key';
const CLIENT_ID = 'test-client-1';
const CHANNEL = `private-client.${CLIENT_ID}`;
const AUTH_PATH = '/broadcasting/auth';
const REST_URL = 'https://example.com/rest/final.png';
const EVENT_URL = 'https://example.com/event/stale.png';
const ENV_NAMES = ['DEAPI_CLIENT_ID', 'DEAPI_WS_URL', 'DEAPI_WS_APP_KEY'] as const;

// --------------------------------------------------------------------------- helpers

type StatusItem = Record<string, unknown> | (() => Record<string, unknown>);

/** Job status endpoint: replays `sequence` (the last item repeats); `onCall(n)` runs before answering. */
class Statuses {
  calls = 0;
  private readonly sequence: StatusItem[];

  constructor(sequence: StatusItem[], private readonly onCall?: (n: number) => void) {
    this.sequence = sequence;
  }

  readonly respond = (): MockResponse => {
    const n = this.calls++;
    this.onCall?.(n);
    const item = this.sequence[Math.min(n, this.sequence.length - 1)]!;
    return { json: { data: typeof item === 'function' ? item() : item } };
  };
}

/** POST /broadcasting/auth that signs like the real backend would. */
class AuthEndpoint {
  readonly bodies: Array<{ socket_id: string; channel_name: string }> = [];
  readonly headers: Headers[] = [];

  readonly respond = (req: RecordedRequest): MockResponse => {
    this.bodies.push(req.json);
    this.headers.push(req.headers);
    return { json: { auth: sign(APP_KEY, req.json.socket_id, req.json.channel_name) } };
  };
}

const processing = (): Record<string, unknown> => ({ status: 'processing', progress: 0 });
const done = (): Record<string, unknown> => ({ status: 'done', progress: 100, result_url: REST_URL });
const failed = (): Record<string, unknown> => ({ status: 'error', progress: 0 });

function push(server: FakePusherServer, requestId: string, status: string, progress?: string, extra = {}): void {
  const data: Record<string, unknown> = { request_id: requestId, status, ...extra };
  if (progress !== undefined) data.progress = progress;
  server.pushEvent(CHANNEL, protocol.STATUS_EVENT, data);
}

async function until(predicate: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeout} ms`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// --------------------------------------------------------------------------- fixtures

let server: FakePusherServer;
let mock: MockFetch;
let auth: AuthEndpoint;
let client: DeapiClient;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of ENV_NAMES) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  server = new FakePusherServer({ appKey: APP_KEY });
  mock = new MockFetch();
  auth = new AuthEndpoint();
  client = makeClient(mock);
});

afterEach(async () => {
  await client.close();
  server.stop();
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  vi.unstubAllGlobals();
});

function withAuth(): AuthEndpoint {
  mock.on('POST', AUTH_PATH, auth.respond);
  return auth;
}

function statuses(requestId: string, s: Statuses): Statuses {
  mock.on('GET', `jobs/${requestId}`, s.respond);
  return s;
}

/** Fast reconnects (10 ms) and done-confirmation polling (50 ms), like the Python test fixture. */
function fast(rt: Realtime): Realtime {
  rt.engine.backoff = () => 10;
  rt.confirmInterval = 50;
  return rt;
}

function makeRt(clientId: string | number | undefined = CLIENT_ID, options: RealtimeOptions = {}): Realtime {
  return fast(
    client.realtime(clientId, {
      wsUrl: server.url,
      appKey: APP_KEY,
      connectTimeout: 2000,
      WebSocket: server.WebSocket,
      ...options,
    }),
  );
}

async function connectedAgain(rt: Realtime, subscriptions = 2): Promise<void> {
  await until(() => server.subscriptions.length >= subscriptions && rt.connected);
}

// =========================================================================== connect

describe('connect', () => {
  it('handshakes and subscribes to the private channel', async () => {
    withAuth();
    const rt = makeRt();
    expect(rt.connected).toBe(false);
    await rt.connect();
    expect(rt.connected).toBe(true);
    expect(server.lastPath).toBe(`/app/${APP_KEY}`);
    expect(server.lastQuery).toEqual({ protocol: '7', client: 'deapi-ts', version: VERSION });
    expect(server.subscriptions).toHaveLength(1);
    const [channel, signature] = server.subscriptions[0]!;
    expect(channel).toBe(CHANNEL);
    expect(auth.bodies).toHaveLength(1);
    expect(signature).toBe(sign(APP_KEY, auth.bodies[0]!.socket_id, CHANNEL));
    await rt.close();
    expect(rt.connected).toBe(false);
  });

  it('sends the channel authorization request with the API key', async () => {
    withAuth();
    const rt = await makeRt().connect();
    await rt.close();
    const body = auth.bodies[0]!;
    expect(Object.keys(body).sort()).toEqual(['channel_name', 'socket_id']);
    expect(body.channel_name).toBe(CHANNEL);
    expect(auth.headers[0]!.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
    expect(mock.callsTo(AUTH_PATH)[0]!.url.href).toBe(`https://api.example.test${AUTH_PATH}`);
  });

  it('passes the User-Agent and max frame size to the WebSocket constructor', async () => {
    withAuth();
    await makeRt().connect();
    expect(server.lastOptions.headers['User-Agent']).toBe(client.config.userAgent);
    expect(server.lastOptions.maxPayload).toBe(16 * 1024 * 1024);
  });

  it('toString / inspect hide the API key', async () => {
    withAuth();
    const rt = makeRt();
    expect(String(rt)).toContain(CLIENT_ID);
    expect(String(rt)).not.toContain(TEST_API_KEY);
    expect(inspect(rt)).not.toContain(TEST_API_KEY);
    await rt.connect();
    expect(String(rt)).toContain('state=connected');
    expect(inspect(rt)).toContain('state=connected');
    expect(inspect(rt)).not.toContain(TEST_API_KEY);
  });

  it('close is idempotent', async () => {
    withAuth();
    const rt = makeRt();
    await rt.connect();
    await rt.close();
    await rt.close();
    expect(rt.connected).toBe(false);
  });

  it('close without connect is fine', async () => {
    await makeRt().close();
  });

  it('connect twice fails', async () => {
    withAuth();
    const rt = await makeRt().connect();
    await expect(rt.connect()).rejects.toThrow(/already started/);
    expect(rt.connected).toBe(true);
  });

  it('connect resolves to the session and supports await using', async () => {
    withAuth();
    let outer: Realtime | undefined;
    {
      await using rt = await makeRt().connect();
      outer = rt;
      expect(rt).toBeInstanceOf(Realtime);
      expect(rt.connected).toBe(true);
    }
    expect(outer.connected).toBe(false);
  });

  it('client.close() closes its sessions', async () => {
    withAuth();
    const rt = await makeRt().connect();
    expect(rt.connected).toBe(true);
    await client.close();
    expect(rt.connected).toBe(false);
  });

  it('fails clearly when no WebSocket implementation is available', async () => {
    vi.stubGlobal('WebSocket', undefined);
    const rt = client.realtime(CLIENT_ID, { wsUrl: 'ws://127.0.0.1:1', appKey: APP_KEY });
    await expect(rt.connect()).rejects.toThrow(RealtimeError);
    await expect(client.realtime(CLIENT_ID, { wsUrl: server.url, appKey: APP_KEY }).connect()).rejects.toThrow(
      /WebSocket.*ws/s,
    );
  });

  it('uses globalThis.WebSocket by default', async () => {
    withAuth();
    vi.stubGlobal('WebSocket', server.WebSocket);
    const rt = fast(client.realtime(CLIENT_ID, { wsUrl: server.url, appKey: APP_KEY, connectTimeout: 2000 }));
    await rt.connect();
    expect(rt.connected).toBe(true);
  });
});

// =========================================================================== settings

describe('settings', () => {
  it('explicit clientId wins over the environment', async () => {
    withAuth();
    process.env.DEAPI_CLIENT_ID = 'from-env';
    const rt = await makeRt('explicit-id').connect();
    expect(rt.clientId).toBe('explicit-id');
    expect(server.subscriptions[0]![0]).toBe('private-client.explicit-id');
  });

  it('uses DEAPI_CLIENT_ID', async () => {
    withAuth();
    process.env.DEAPI_CLIENT_ID = 'from-env';
    const rt = client.realtime(undefined, {
      wsUrl: server.url,
      appKey: APP_KEY,
      connectTimeout: 2000,
      WebSocket: server.WebSocket,
    });
    await fast(rt).connect();
    expect(rt.clientId).toBe('from-env');
    expect(server.subscriptions[0]![0]).toBe('private-client.from-env');
  });

  it('constructs without any settings and without I/O', () => {
    const rt = client.realtime();
    expect(rt.clientId).toBeUndefined();
    expect(String(rt)).toBe('Realtime(clientId=undefined, state=idle)');
    expect(mock.calls).toHaveLength(0);
  });

  it('treats a blank DEAPI_CLIENT_ID as missing', () => {
    process.env.DEAPI_CLIENT_ID = '   ';
    expect(client.realtime().clientId).toBeUndefined();
  });

  it('a blank clientId argument falls back to DEAPI_CLIENT_ID', () => {
    process.env.DEAPI_CLIENT_ID = 'from-env';
    expect(client.realtime('  ').clientId).toBe('from-env');
  });

  it('accepts the options as the only argument', async () => {
    withAuth();
    process.env.DEAPI_CLIENT_ID = CLIENT_ID;
    const rt = fast(client.realtime({ wsUrl: server.url, appKey: APP_KEY, WebSocket: server.WebSocket }));
    await rt.connect();
    expect(rt.clientId).toBe(CLIENT_ID);
    expect(server.subscriptions[0]![0]).toBe(CHANNEL);
  });

  it('accepts a numeric client id', async () => {
    withAuth();
    const rt = await makeRt(12345).connect();
    expect(rt.clientId).toBe('12345');
    expect(server.subscriptions[0]![0]).toBe('private-client.12345');
  });

  it('reads DEAPI_WS_URL and DEAPI_WS_APP_KEY', async () => {
    withAuth();
    process.env.DEAPI_WS_URL = server.url;
    process.env.DEAPI_WS_APP_KEY = APP_KEY;
    const rt = await client.realtime(CLIENT_ID, { connectTimeout: 2000, WebSocket: server.WebSocket }).connect();
    await rt.close();
    expect(server.lastPath).toBe(`/app/${APP_KEY}`);
  });

  it('has no built-in server: a client id alone asks the API where to connect', async () => {
    let url = '';
    class Capture {
      readyState = 0;
      constructor(u: string) {
        url = u;
        throw new Error('stop here');
      }
    }
    mock.on('GET', 'websocket', {
      json: {
        data: {
          client_id: 'other',
          channel: 'private-client.other',
          event: protocol.STATUS_EVENT,
          connection: { protocol: 'pusher', key: 'k', host: 'ws.example.test', port: 443, tls: true },
        },
      },
    });
    const rt = client.realtime(CLIENT_ID, { connectTimeout: 50, WebSocket: Capture as any });
    await expect(rt.connect()).rejects.toThrow(RealtimeError);
    expect(mock.callsTo('/api/v2/websocket')).toHaveLength(1);
    expect(url.startsWith('wss://ws.example.test/app/k?protocol=7')).toBe(true);
    expect(rt.clientId).toBe(CLIENT_ID);
  });

  it('rejects an invalid wsUrl', () => {
    expect(() => client.realtime(CLIENT_ID, { wsUrl: 'https://example.test' })).toThrow(/wsUrl/);
  });

  it('rejects an invalid DEAPI_WS_URL at construction', () => {
    process.env.DEAPI_WS_URL = 'https://example.test';
    expect(() => client.realtime()).toThrow(/wsUrl/);
  });

  it('rejects a non-positive connectTimeout', () => {
    expect(() => client.realtime(CLIENT_ID, { connectTimeout: 0 })).toThrow(/connectTimeout/);
  });
});

// =========================================================================== connect failures

describe('connect failures', () => {
  it('channel authorization 403 throws PermissionDeniedError', async () => {
    mock.on('POST', AUTH_PATH, { status: 403, json: { message: 'Forbidden' } });
    const rt = makeRt();
    await expect(rt.connect()).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(rt.connected).toBe(false);
  });

  it('channel authorization 401 throws AuthenticationError', async () => {
    mock.on('POST', AUTH_PATH, { status: 401, json: { message: 'Unauthenticated.' } });
    await expect(makeRt().connect()).rejects.toBeInstanceOf(AuthenticationError);
  });

  it('authorization response without a signature', async () => {
    mock.on('POST', AUTH_PATH, { json: { nope: 1 } });
    await expect(makeRt().connect()).rejects.toThrow(/auth signature/);
  });

  it('subscription refused by the server', async () => {
    withAuth();
    server.authValidator = () => false;
    const err = (await makeRt().connect().catch((e: unknown) => e)) as RealtimeError;
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.message).toMatch(/clientId/);
    expect(err.message).toContain('private-client.***');
    expect(err.message).not.toContain(CLIENT_ID);
    expect(err.statusCode).toBe(401);
  });

  it('server rejects the connection (fatal, no retries)', async () => {
    withAuth();
    server.rejectConnectionsWith = 4001;
    const started = Date.now();
    const err = (await makeRt(CLIENT_ID, { connectTimeout: 10_000 }).connect().catch((e: unknown) => e)) as RealtimeError;
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.closeCode).toBe(4001);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(server.connectionsTotal).toBe(1);
  });

  it('wrong app key', async () => {
    withAuth();
    const started = Date.now();
    const err = (await makeRt(CLIENT_ID, { appKey: 'wrong-key', connectTimeout: 10_000 })
      .connect()
      .catch((e: unknown) => e)) as RealtimeError;
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.closeCode).toBe(4001);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('connect timeout', async () => {
    withAuth();
    server.suppressSubscriptionReply = true;
    const rt = makeRt(CLIENT_ID, { connectTimeout: 300 });
    rt.engine.subscribeTimeout = 50;
    const started = Date.now();
    await expect(rt.connect()).rejects.toThrow(/within 300 ms/);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(server.connectionsTotal).toBeGreaterThanOrEqual(1);
    expect(rt.connected).toBe(false);
  });
});

// =========================================================================== wait

describe('wait', () => {
  it('returns at once when the job is already done', async () => {
    withAuth();
    const route = statuses('req-1', new Statuses([done]));
    const seen: JobStatusEvent[] = [];
    const rt = await makeRt().connect();
    const result = await rt.wait('req-1', { onProgress: (e) => seen.push(e) });
    expect(result.status).toBe(JobStatus.DONE);
    expect(result.result_url).toBe(REST_URL);
    expect(route.calls).toBe(1);
    expect(seen).toEqual([]);
  });

  it.each([false, true])('reports progress, then the REST result (async callback: %s)', async (asyncCallback) => {
    withAuth();
    const route = statuses(
      'req-1',
      new Statuses([processing, done], (n) => {
        if (n === 0) {
          push(server, 'req-1', 'processing', '10.00');
          push(server, 'req-1', 'processing', '55.5');
          push(server, 'req-1', 'done', '100.00', { result_url: EVENT_URL });
        }
      }),
    );
    const seen: JobStatusEvent[] = [];
    const onProgress = asyncCallback
      ? async (e: JobStatusEvent) => {
          await delay(0);
          seen.push(e);
        }
      : (e: JobStatusEvent) => {
          seen.push(e);
        };
    const rt = await makeRt().connect();
    const result = await rt.wait('req-1', { onProgress, pollInterval: 30_000 });
    expect(seen.map((e) => [e.status, e.progress])).toEqual([
      [JobStatus.PROCESSING, 10],
      [JobStatus.PROCESSING, 55.5],
      [JobStatus.DONE, 100],
    ]);
    expect(result.status).toBe(JobStatus.DONE);
    expect(result.result_url).toBe(REST_URL); // from REST, not the event
    expect(route.calls).toBe(2);
  });

  it('finds a failed job by polling', async () => {
    withAuth();
    const route = statuses('req-1', new Statuses([processing, processing, failed]));
    const rt = await makeRt().connect();
    const result = await rt.wait('req-1', { pollInterval: 50, maxWait: 5000 });
    expect(result.status).toBe(JobStatus.ERROR);
    expect(route.calls).toBe(3);
  });

  it('an error event triggers an immediate status check', async () => {
    withAuth();
    const route = statuses('req-1', new Statuses([processing, failed], (n) => n === 0 && push(server, 'req-1', 'error')));
    const started = Date.now();
    const rt = await makeRt().connect();
    const result = await rt.wait('req-1', { pollInterval: 30_000 });
    expect(result.status).toBe(JobStatus.ERROR);
    expect(route.calls).toBe(2);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('keeps confirming a done event until REST agrees', async () => {
    withAuth();
    const route = statuses(
      'req-1',
      new Statuses([processing, processing, done], (n) => n === 0 && push(server, 'req-1', 'done')),
    );
    const started = Date.now();
    const rt = await makeRt().connect();
    const result = await rt.wait('req-1', { pollInterval: 30_000 });
    expect(result.status).toBe(JobStatus.DONE);
    expect(route.calls).toBe(3);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('ignores events of other jobs', async () => {
    withAuth();
    const route = statuses(
      'req-1',
      new Statuses([processing, done], (n) => {
        if (n === 0) {
          push(server, 'req-other', 'processing', '20.00');
          push(server, 'req-other', 'done');
          push(server, 'req-1', 'processing', '30.00');
          push(server, 'req-1', 'done');
        }
      }),
    );
    const seen: JobStatusEvent[] = [];
    const rt = await makeRt().connect();
    const result = await rt.wait('req-1', { onProgress: (e) => seen.push(e), pollInterval: 30_000 });
    expect(new Set(seen.map((e) => e.request_id))).toEqual(new Set(['req-1']));
    expect(seen).toHaveLength(2);
    expect(result.status).toBe(JobStatus.DONE);
    expect(route.calls).toBe(2); // the other job's "done" did not trigger a status check
  });

  it('accepts a Job handle or a { request_id } object', async () => {
    withAuth();
    statuses('req-1', new Statuses([done]));
    const rt = await makeRt().connect();
    expect((await rt.wait(client.jobs.get('req-1'))).status).toBe(JobStatus.DONE);
    expect((await rt.wait({ request_id: 'req-1' })).status).toBe(JobStatus.DONE);
  });

  it('throws JobTimeoutError after maxWait', async () => {
    withAuth();
    statuses('req-1', new Statuses([processing]));
    const rt = await makeRt().connect();
    const err = (await rt.wait('req-1', { maxWait: 300, pollInterval: 50 }).catch((e: unknown) => e)) as JobTimeoutError;
    expect(err).toBeInstanceOf(JobTimeoutError);
    expect(err.requestId).toBe('req-1');
  });

  it('requires connect() first', async () => {
    const rt = makeRt();
    await expect(rt.wait('req-1')).rejects.toThrow(/not connected/);
    await expect(rt.events().next()).rejects.toThrow(/not connected/);
  });

  it.each([
    [{ maxWait: 0 }, /maxWait/],
    [{ maxWait: -1 }, /maxWait/],
    [{ pollInterval: 0 }, /pollInterval/],
    [{ pollInterval: -1 }, /pollInterval/],
  ])('rejects invalid options %j', async (options, match) => {
    const rt = makeRt();
    await expect(rt.wait('req-1', options)).rejects.toThrow(match);
    await expect(rt.wait('req-1', options)).rejects.toBeInstanceOf(RangeError);
  });

  it('rejects an empty request id', async () => {
    withAuth();
    const rt = await makeRt().connect();
    await expect(rt.wait('')).rejects.toThrow(/request_id/);
  });

  it.each([false, true])('propagates an onProgress error (async: %s)', async (asyncCallback) => {
    withAuth();
    statuses('req-1', new Statuses([processing], (n) => n === 0 && push(server, 'req-1', 'processing', '5')));
    const boom = asyncCallback
      ? async () => {
          throw new Error('boom');
        }
      : () => {
          throw new Error('boom');
        };
    const rt = await makeRt().connect();
    await expect(rt.wait('req-1', { onProgress: boom, pollInterval: 30_000 })).rejects.toThrow('boom');
    expect(rt.engine.sinks.size).toBe(0);
  });

  it('throws after the session was closed', async () => {
    withAuth();
    statuses('req-1', new Statuses([processing]));
    const rt = makeRt();
    await rt.connect();
    await rt.close();
    await expect(rt.wait('req-1', { pollInterval: 30_000 })).rejects.toThrow(/closed/);
  });

  it('a pending wait fails when the session is closed', async () => {
    withAuth();
    statuses('req-1', new Statuses([processing]));
    const rt = await makeRt().connect();
    const pending = rt.wait('req-1', { pollInterval: 30_000, maxWait: 30_000 });
    await until(() => rt.engine.sinks.size > 0);
    await rt.close();
    await expect(pending).rejects.toThrow(/closed/);
  });

  it('an aborted wait releases its listener', async () => {
    withAuth();
    statuses('req-1', new Statuses([processing]));
    const rt = await makeRt().connect();
    const controller = new AbortController();
    const pending = rt.wait('req-1', { pollInterval: 30_000, maxWait: 30_000, signal: controller.signal });
    await until(() => rt.engine.sinks.size > 0);
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
    expect(rt.engine.sinks.size).toBe(0);
  });
});

// =========================================================================== reconnect

describe('reconnect', () => {
  it.each(['close_4200', 'close_4100', 'drop', 'close_1000'])('reconnects and re-authorizes (%s)', async (how) => {
    withAuth();
    const rt = await makeRt().connect();
    if (how === 'drop') server.dropAll();
    else server.closeAll(Number(how.split('_')[1]));
    await connectedAgain(rt);
    expect(server.connectionsTotal).toBeGreaterThanOrEqual(2);
    expect(auth.bodies.length).toBeGreaterThanOrEqual(2);
    expect(auth.bodies[0]!.socket_id).not.toBe(auth.bodies[1]!.socket_id);
    expect(server.subscriptions[0]![1]).not.toBe(server.subscriptions[1]![1]);
    server.subscriptions.forEach(([channel, signature], i) => {
      expect(channel).toBe(CHANNEL);
      expect(signature).toBe(sign(APP_KEY, auth.bodies[i]!.socket_id, CHANNEL));
    });
  });

  it('wait re-checks the status after a reconnect', async () => {
    withAuth();
    const maybeDone = (): Record<string, unknown> => (server.subscriptions.length >= 2 ? done() : processing());
    statuses('req-1', new Statuses([processing, maybeDone], (n) => n === 0 && server.closeAll(4200)));
    const started = Date.now();
    const rt = await makeRt().connect();
    const result = await rt.wait('req-1', { pollInterval: 30_000, maxWait: 1000 });
    expect(result.status).toBe(JobStatus.DONE);
    expect(Date.now() - started).toBeLessThan(800);
    expect(server.connectionsTotal).toBeGreaterThanOrEqual(2);
  });

  it('events keep flowing after a reconnect', async () => {
    withAuth();
    const rt = await makeRt().connect();
    const iterator = rt.events();
    const first = iterator.next();
    await until(() => rt.engine.sinks.size > 0);
    server.closeAll(4200);
    await connectedAgain(rt);
    push(server, 'req-2', 'processing');
    const { value } = await first;
    expect((value as JobStatusEvent).request_id).toBe('req-2');
    await iterator.return(undefined);
    expect(rt.engine.sinks.size).toBe(0);
  });

  it.each([4009, 4001])('a fatal close (%i) fails a pending wait', async (code) => {
    withAuth();
    statuses('req-1', new Statuses([processing], (n) => n === 0 && server.closeAll(code)));
    const rt = await makeRt().connect();
    const err = (await rt.wait('req-1', { pollInterval: 30_000, maxWait: 10_000 }).catch((e: unknown) => e)) as RealtimeError;
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.closeCode).toBe(code);
    expect(rt.connected).toBe(false);
    await expect(rt.wait('req-1')).rejects.toBeInstanceOf(RealtimeError);
    expect(server.connectionsTotal).toBe(1); // no reconnect attempts
  });

  it('a fatal close fails events()', async () => {
    withAuth();
    const rt = await makeRt().connect();
    const consumer = (async () => {
      for await (const _ of rt.events()) {
        // drain
      }
    })();
    await until(() => rt.engine.sinks.size > 0);
    server.closeAll(4009);
    const err = (await consumer.catch((e: unknown) => e)) as RealtimeError;
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.closeCode).toBe(4009);
  });
});

// =========================================================================== keepalive

describe('keepalive', () => {
  it("pings after the server's activity timeout", async () => {
    withAuth();
    server.activityTimeout = 0.05; // seconds, as the server sends it
    const rt = await makeRt().connect();
    expect(server.pingsReceived).toBe(0);
    await server.waitFor(() => server.pingsReceived >= 1, 4000);
    expect(rt.connected).toBe(true);
    expect(server.connectionsTotal).toBe(1);
  });

  it('the ping loop keeps the connection alive', async () => {
    withAuth();
    const rt = makeRt();
    rt.engine.maxActivityTimeout = 30;
    await rt.connect();
    await server.waitFor(() => server.pingsReceived >= 3);
    expect(rt.connected).toBe(true);
    expect(server.connectionsTotal).toBe(1);
  });

  it('no pong triggers a reconnect', async () => {
    withAuth();
    server.replyToPings = false;
    const rt = makeRt();
    rt.engine.maxActivityTimeout = 50;
    rt.engine.pongTimeout = 50;
    await rt.connect();
    await server.waitFor(() => server.connectionsTotal >= 2 && auth.bodies.length >= 2);
  });

  it('server pings, garbage and non-fatal errors keep the connection', async () => {
    withAuth();
    const rt = await makeRt().connect();
    server.sendRaw('{"event":"pusher:ping","data":{}}');
    server.sendRaw('not json at all');
    server.sendRaw('{"event":"pusher:error","data":{"code":4200,"message":"minor"}}');
    await delay(100);
    expect(rt.connected).toBe(true);
    expect(server.connectionsTotal).toBe(1);
  });
});

// =========================================================================== events

describe('events', () => {
  it('yields events in order, skips malformed ones and ends on close', async () => {
    withAuth();
    const received: JobStatusEvent[] = [];
    let finished = false;
    const rt = await makeRt().connect();
    const consumer = (async () => {
      for await (const event of rt.events()) received.push(event);
      finished = true;
    })();
    await until(() => rt.engine.sinks.size > 0);
    push(server, 'req-1', 'processing');
    server.pushEvent(CHANNEL, protocol.STATUS_EVENT, { status: 'done' }); // no request_id
    server.pushEvent(CHANNEL, protocol.STATUS_EVENT, 'garbage');
    push(server, 'req-2', 'processing', '12.5');
    push(server, 'req-1', 'done');
    await until(() => received.length >= 3);
    await rt.close();
    await consumer;
    expect(finished).toBe(true);
    expect(received.map((e) => [e.request_id, e.status])).toEqual([
      ['req-1', JobStatus.PROCESSING],
      ['req-2', JobStatus.PROCESSING],
      ['req-1', JobStatus.DONE],
    ]);
    expect(received[1]!.progress).toBe(12.5);
  });

  it('ignores other channels and other events', async () => {
    withAuth();
    const received: JobStatusEvent[] = [];
    const rt = await makeRt().connect();
    const consumer = (async () => {
      for await (const event of rt.events()) received.push(event);
    })();
    await until(() => rt.engine.sinks.size > 0);
    const other = { event: protocol.STATUS_EVENT, channel: 'private-client.other' };
    server.sendRaw(JSON.stringify({ ...other, data: '{"request_id":"x","status":"done"}' }));
    server.sendRaw(JSON.stringify({ event: 'something.else', channel: CHANNEL, data: '{}' }));
    push(server, 'req-1', 'done');
    await until(() => received.length >= 1);
    await rt.close();
    await consumer;
    expect(received.map((e) => e.request_id)).toEqual(['req-1']);
  });

  it('ends immediately after close', async () => {
    withAuth();
    const rt = await makeRt().connect();
    await rt.close();
    const received: JobStatusEvent[] = [];
    for await (const event of rt.events()) received.push(event);
    expect(received).toEqual([]);
  });

  it('break releases the listener', async () => {
    withAuth();
    const rt = await makeRt().connect();
    const consumer = (async () => {
      for await (const event of rt.events()) return event;
      return undefined;
    })();
    await until(() => rt.engine.sinks.size > 0);
    push(server, 'req-9', 'processing');
    expect((await consumer)?.request_id).toBe('req-9');
    expect(rt.engine.sinks.size).toBe(0);
  });

  it('an abort signal stops the iterator', async () => {
    withAuth();
    const rt = await makeRt().connect();
    const controller = new AbortController();
    const consumer = (async () => {
      for await (const _ of rt.events({ signal: controller.signal })) {
        // drain
      }
    })();
    await until(() => rt.engine.sinks.size > 0);
    controller.abort(new Error('stop'));
    await expect(consumer).rejects.toThrow('stop');
    expect(rt.engine.sinks.size).toBe(0);
  });
});

// =========================================================================== engine frames

function makeEngine(): Engine {
  return new Engine({
    url: 'ws://x',
    channel: CHANNEL,
    authorize: async () => {
      throw new Error('not expected');
    },
    userAgent: 't',
    connectTimeout: 1000,
    logger: { warn: () => {}, debug: () => {} },
  });
}

describe('engine frames', () => {
  it('answers a server ping with a pong', async () => {
    const sent: string[] = [];
    const conn = { recv: async () => '{"event":"pusher:ping","data":"{}"}', send: (t: string) => void sent.push(t) };
    const message = await makeEngine().recv(conn, 1000);
    expect(message?.event).toBe(protocol.PING);
    expect(sent).toEqual([protocol.PONG_FRAME]);
  });

  it('an unknown frame counts as activity', async () => {
    const conn = { recv: async () => 'garbage', send: () => {} };
    expect(await makeEngine().recv(conn, 1000)).toEqual({ event: '' });
  });

  it('silence returns undefined', async () => {
    const conn = { recv: async () => undefined, send: () => {} };
    expect(await makeEngine().recv(conn, 50)).toBeUndefined();
  });

  it('a fatal pusher:error throws', async () => {
    const conn = {
      recv: async () => '{"event":"pusher:error","data":{"code":4009,"message":"Unauthorized"}}',
      send: () => {},
    };
    const err = (await makeEngine().recv(conn, 1000).catch((e: unknown) => e)) as RealtimeError;
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.message).toMatch(/Unauthorized/);
    expect(err.closeCode).toBe(4009);
  });
});

describe('connection', () => {
  async function open(): Promise<Connection> {
    const conn = await Connection.open(server.WebSocket as any, `${server.url}/app/${APP_KEY}`, {
      userAgent: 't',
      timeout: 1000,
      signal: new AbortController().signal,
    });
    const first = await conn.recv(1000);
    expect(protocol.decode(first!)?.event).toBe(protocol.CONNECTION_ESTABLISHED);
    return conn;
  }

  it('recv times out with undefined', async () => {
    const conn = await open();
    const started = Date.now();
    expect(await conn.recv(50)).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    await conn.close();
  });

  it('recv throws once closed, after the queued frames', async () => {
    const conn = await open();
    server.sendRaw('a');
    server.closeAll(4200, 'bye');
    expect(await conn.recv(1000)).toBe('a');
    await expect(conn.recv(1000)).rejects.toMatchObject({ code: 4200, reason: 'bye' });
  });

  it('an abort wins over a frame arriving at the same time', async () => {
    // A frame arrives and the wait is aborted in the same tick: the abort must not be lost.
    let socket: any;
    const Base = server.WebSocket;
    const Capturing = class extends Base {
      constructor(url: string, protocols?: unknown, options?: any) {
        super(url, protocols, options);
        socket = this;
      }
    };
    const conn = await Connection.open(Capturing as any, `${server.url}/app/${APP_KEY}`, {
      userAgent: 't',
      timeout: 1000,
      signal: new AbortController().signal,
    });
    await conn.recv(1000); // connection_established
    const controller = new AbortController();
    const pending = conn.recv(5000, controller.signal);
    socket.addEventListener('message', () => controller.abort(new Error('cancelled')));
    server.sendRaw('{"event":"x"}');
    await expect(pending).rejects.toThrow('cancelled');
    await conn.close();
  });

  it('an abort while waiting rejects at once', async () => {
    const conn = await open();
    const controller = new AbortController();
    const pending = conn.recv(5000, controller.signal);
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
    await conn.close();
  });

  it('open fails when the socket closes before opening', async () => {
    class Refused {
      readyState = 0;
      private readonly listeners: Record<string, Array<(e: any) => void>> = {};
      constructor() {
        setImmediate(() => {
          this.readyState = 3;
          for (const l of this.listeners.error ?? []) l({});
          for (const l of this.listeners.close ?? []) l({ code: 1006, reason: '' });
        });
      }
      addEventListener(type: string, l: (e: any) => void): void {
        (this.listeners[type] ??= []).push(l);
      }
      removeEventListener(type: string, l: (e: any) => void): void {
        this.listeners[type] = (this.listeners[type] ?? []).filter((x) => x !== l);
      }
      send(): void {}
      close(): void {}
    }
    await expect(
      Connection.open(Refused as any, 'ws://x', { userAgent: 't', timeout: 1000, signal: new AbortController().signal }),
    ).rejects.toThrow(/WebSocket connection failed/);
  });
});
