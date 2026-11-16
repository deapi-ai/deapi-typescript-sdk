import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakePusherServer, type FakeWebSocket, sign } from './fake-pusher.js';

class Closed extends Error {
  constructor(
    readonly code: number,
    readonly reason: string,
    readonly wasClean: boolean,
  ) {
    super(`closed ${code}`);
  }
}

class TimeoutErr extends Error {}

/** Minimal pull-based client over the fake WebSocket. */
class TestClient {
  private readonly frames: string[] = [];
  private closed: Closed | undefined;
  private wake: (() => void) | undefined;

  constructor(readonly ws: FakeWebSocket) {
    ws.addEventListener('message', (e) => {
      this.frames.push(e.data);
      this.wake?.();
    });
    ws.addEventListener('close', (e) => {
      this.closed = new Closed(e.code, e.reason, e.wasClean);
      this.wake?.();
    });
  }

  static async open(server: FakePusherServer, path: string): Promise<TestClient> {
    const ws = new server.WebSocket(`${server.url}${path}`);
    const client = new TestClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('close', () => reject(new Error('closed before open')));
    });
    return client;
  }

  async recv(timeout = 3000): Promise<string> {
    const deadline = Date.now() + timeout;
    for (;;) {
      if (this.frames.length > 0) return this.frames.shift()!;
      if (this.closed) throw this.closed;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new TimeoutErr('timeout');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, remaining);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
  }

  async recvJson(): Promise<any> {
    return JSON.parse(await this.recv());
  }

  send(obj: unknown): void {
    this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
  }
}

async function openPusher(server: FakePusherServer): Promise<[TestClient, string]> {
  const client = await TestClient.open(server, '/app/test-app-key?protocol=7&client=test&version=1.0');
  const msg = await client.recvJson();
  expect(msg.event).toBe('pusher:connection_established');
  return [client, JSON.parse(msg.data).socket_id];
}

describe('FakePusherServer', () => {
  let server: FakePusherServer;
  beforeEach(() => {
    server = new FakePusherServer();
  });
  afterEach(() => server.stop());

  it('sends connection_established', async () => {
    const client = await TestClient.open(server, '/app/test-app-key?protocol=7&client=js&version=8');
    const msg = await client.recvJson();
    expect(typeof msg.data).toBe('string');
    const payload = JSON.parse(msg.data);
    const [left, right] = payload.socket_id.split('.');
    expect(left).toMatch(/^\d+$/);
    expect(right).toMatch(/^\d+$/);
    expect(payload.activity_timeout).toBe(30);
    expect(server.connectionsTotal).toBe(1);
    expect(server.lastPath).toBe('/app/test-app-key');
    expect(server.lastQuery).toEqual({ protocol: '7', client: 'js', version: '8' });
  });

  it('rejects a wrong app key with 4001', async () => {
    const client = await TestClient.open(server, '/app/other');
    expect((await client.recvJson()).data.code).toBe(4001);
    const err = await client.recv().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Closed);
    expect((err as Closed).code).toBe(4001);
  });

  it('answers pings', async () => {
    const [client] = await openPusher(server);
    client.send({ event: 'pusher:ping', data: {} });
    expect(await client.recvJson()).toEqual({ event: 'pusher:pong', data: {} });
    expect(server.pingsReceived).toBe(1);
  });

  it('does not answer pings when disabled', async () => {
    server.replyToPings = false;
    const [client] = await openPusher(server);
    client.send({ event: 'pusher:ping', data: {} });
    await server.waitFor(() => server.pingsReceived === 1);
    await expect(client.recv(100)).rejects.toBeInstanceOf(TimeoutErr);
  });

  it('subscribes a private channel, pushes events and unsubscribes', async () => {
    const [client, sid] = await openPusher(server);
    const auth = sign('test-app-key', sid, 'private-x');
    client.send({ event: 'pusher:subscribe', data: { channel: 'private-x', auth } });
    expect(await client.recvJson()).toEqual({
      event: 'pusher_internal:subscription_succeeded',
      channel: 'private-x',
      data: '{}',
    });
    expect(server.subscriptions).toEqual([['private-x', auth]]);

    server.pushEvent('private-x', 'done', { a: 1 });
    const msg = await client.recvJson();
    expect(msg.event).toBe('done');
    expect(msg.channel).toBe('private-x');
    expect(msg.data).toBe('{"a":1}');

    client.send({ event: 'pusher:unsubscribe', data: { channel: 'private-x' } });
    client.send({ event: 'pusher:ping', data: {} });
    expect((await client.recvJson()).event).toBe('pusher:pong');
    server.pushEvent('private-x', 'later', 'x');
    await expect(client.recv(100)).rejects.toBeInstanceOf(TimeoutErr);
  });

  it('refuses a private subscription with a bad signature', async () => {
    const [client] = await openPusher(server);
    client.send({ event: 'pusher:subscribe', data: { channel: 'private-x', auth: 'bad' } });
    const msg = await client.recvJson();
    expect(msg.event).toBe('pusher:subscription_error');
    expect(msg.data.status).toBe(401);
  });

  it('subscribes a public channel without auth', async () => {
    const [client] = await openPusher(server);
    client.send({ event: 'pusher:subscribe', data: { channel: 'pub' } });
    expect((await client.recvJson()).event).toBe('pusher_internal:subscription_succeeded');
  });

  it('ignores garbage and sends raw frames', async () => {
    const [client] = await openPusher(server);
    client.send('not json');
    client.send('[1]');
    server.sendRaw('hello');
    expect(await client.recv()).toBe('hello');
  });

  it('closeAll closes with a code and reason', async () => {
    const [client] = await openPusher(server);
    server.closeAll(4200, 'bye');
    const err = (await client.recv().catch((e: unknown) => e)) as Closed;
    expect(err).toBeInstanceOf(Closed);
    expect(err.code).toBe(4200);
    expect(err.reason).toBe('bye');
    expect(err.wasClean).toBe(true);
  });

  it('dropAll drops without a close frame', async () => {
    const [client] = await openPusher(server);
    server.dropAll();
    const err = (await client.recv().catch((e: unknown) => e)) as Closed;
    expect(err).toBeInstanceOf(Closed);
    expect(err.code).toBe(1006);
    expect(err.wasClean).toBe(false);
  });

  it('rejects connections with a configured code', async () => {
    server.rejectConnectionsWith = 4100;
    const client = await TestClient.open(server, '/app/test-app-key');
    const msg = await client.recvJson();
    expect(msg.event).toBe('pusher:error');
    expect(msg.data.code).toBe(4100);
    const err = (await client.recv().catch((e: unknown) => e)) as Closed;
    expect(err.code).toBe(4100);
  });

  it('round-trips a private event', async () => {
    const [client, sid] = await openPusher(server);
    const auth = sign('test-app-key', sid, 'private-a');
    client.send({ event: 'pusher:subscribe', data: { channel: 'private-a', auth } });
    expect((await client.recvJson()).event).toBe('pusher_internal:subscription_succeeded');
    server.pushEvent('private-a', 'evt', { k: 'v' });
    const got = await client.recvJson();
    expect(JSON.parse(got.data)).toEqual({ k: 'v' });
  });

  it('records constructor options and handles a client close handshake', async () => {
    const ws = new server.WebSocket(`${server.url}/app/test-app-key`, [], { headers: { 'User-Agent': 'ua' } });
    const client = new TestClient(ws);
    await client.recv();
    expect(server.lastOptions).toEqual({ headers: { 'User-Agent': 'ua' } });
    expect(server.openConnections).toBe(1);
    ws.close(1000);
    const err = (await client.recv().catch((e: unknown) => e)) as Closed;
    expect(err.code).toBe(1000);
    expect(server.openConnections).toBe(0);
  });
});
