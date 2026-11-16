/**
 * End-to-end check of the realtime engine on Node's native `globalThis.WebSocket` (undici),
 * against a minimal RFC 6455 + Pusher responder on 127.0.0.1 (loopback only, no external network).
 * Skipped where the runtime has no global WebSocket (Node < 22).
 */
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JobStatus, RealtimeError, type DeapiClient, type JobStatusEvent } from '../src/index.js';
import * as protocol from '../src/realtime/protocol.js';
import { sign } from './fake-pusher.js';
import { MockFetch, makeClient, type RecordedRequest } from './helpers.js';

const APP_KEY = 'test-app-key';
const CLIENT_ID = 'native-1';
const CHANNEL = `private-client.${CLIENT_ID}`;
const hasNativeWebSocket = typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'function';

function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len]) : Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff]);
  return Buffer.concat([head, payload]);
}

const textFrame = (text: string): Buffer => frame(0x1, Buffer.from(text, 'utf8'));
const closeFrame = (code: number, reason = ''): Buffer => {
  const body = Buffer.alloc(2 + Buffer.byteLength(reason));
  body.writeUInt16BE(code, 0);
  body.write(reason, 2);
  return frame(0x8, body);
};

/** Minimal Pusher server over a hand-rolled WebSocket (text, ping-less, close). */
class NativePusher {
  readonly server: Server;
  readonly sockets = new Set<Socket>();
  readonly userAgents: string[] = [];
  readonly paths: string[] = [];
  readonly received: any[] = [];
  closeCodesFromClient: number[] = [];
  rejectWith: number | undefined;
  port = 0;

  constructor() {
    this.server = createServer();
    this.server.on('upgrade', (req, socket: Socket) => this.onUpgrade(req.headers, req.url ?? '', socket));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as { port: number }).port;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  send(text: string): void {
    for (const s of this.sockets) s.write(textFrame(text));
  }

  closeAll(code: number, reason: string): void {
    for (const s of this.sockets) s.end(closeFrame(code, reason));
  }

  private onUpgrade(headers: Record<string, string | string[] | undefined>, url: string, socket: Socket): void {
    this.userAgents.push(String(headers['user-agent']));
    this.paths.push(url);
    const accept = createHash('sha1')
      .update(`${headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    if (this.rejectWith !== undefined) {
      socket.write(textFrame(JSON.stringify({ event: 'pusher:error', data: { code: this.rejectWith, message: 'Rejected' } })));
      socket.end(closeFrame(this.rejectWith, 'Rejected'));
      return;
    }
    const data = JSON.stringify({ socket_id: '11.22', activity_timeout: 30 });
    socket.write(textFrame(JSON.stringify({ event: protocol.CONNECTION_ESTABLISHED, data })));
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = buffer[0]! & 0x0f;
        let len = buffer[1]! & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          len = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        if (buffer.length < offset + 4 + len) return;
        const mask = buffer.subarray(offset, offset + 4);
        const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + len));
        for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
        buffer = buffer.subarray(offset + 4 + len);
        if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          this.closeCodesFromClient.push(code);
          socket.end(closeFrame(code));
          return;
        }
        if (opcode === 0x1) this.onText(socket, payload.toString('utf8'));
      }
    });
  }

  private onText(socket: Socket, text: string): void {
    const msg = JSON.parse(text);
    this.received.push(msg);
    if (msg.event === protocol.SUBSCRIBE) {
      const ok = msg.data.auth === sign(APP_KEY, '11.22', msg.data.channel);
      const reply = ok
        ? { event: protocol.SUBSCRIPTION_SUCCEEDED, channel: msg.data.channel, data: '{}' }
        : { event: protocol.SUBSCRIPTION_ERROR, channel: msg.data.channel, data: { status: 401, error: 'nope' } };
      socket.write(textFrame(JSON.stringify(reply)));
    } else if (msg.event === protocol.PING) {
      socket.write(textFrame(protocol.PONG_FRAME));
    }
  }
}

describe.skipIf(!hasNativeWebSocket)('realtime over the native global WebSocket', () => {
  let pusher: NativePusher;
  let mock: MockFetch;
  let client: DeapiClient;

  beforeEach(async () => {
    pusher = new NativePusher();
    await pusher.start();
    mock = new MockFetch().on('POST', '/broadcasting/auth', (req: RecordedRequest) => ({
      json: { auth: sign(APP_KEY, req.json.socket_id, req.json.channel_name) },
    }));
    client = makeClient(mock);
  });

  afterEach(async () => {
    await client.close();
    await pusher.stop();
  });

  const makeRt = () => client.realtime(CLIENT_ID, { wsUrl: pusher.url, appKey: APP_KEY, connectTimeout: 3000 });

  it('handshakes, sends the SDK User-Agent, delivers events and closes cleanly', async () => {
    let calls = 0;
    mock.on('GET', 'jobs/req-1', () => {
      if (calls++ === 0) {
        pusher.send(
          JSON.stringify({
            event: protocol.STATUS_EVENT,
            channel: CHANNEL,
            data: JSON.stringify({ request_id: 'req-1', status: 'processing', progress: '40' }),
          }),
        );
        pusher.send(
          JSON.stringify({
            event: protocol.STATUS_EVENT,
            channel: CHANNEL,
            data: JSON.stringify({ request_id: 'req-1', status: 'done' }),
          }),
        );
        return { json: { data: { status: 'processing' } } };
      }
      return { json: { data: { status: 'done', result_url: 'https://example.com/r.png' } } };
    });

    const rt = await makeRt().connect();
    expect(rt.connected).toBe(true);
    expect(pusher.userAgents).toEqual([client.config.userAgent]);
    expect(pusher.paths[0]).toMatch(new RegExp(`^/app/${APP_KEY}\\?protocol=7&client=deapi-ts&version=`));
    expect(pusher.received[0]).toEqual({
      event: protocol.SUBSCRIBE,
      data: { channel: CHANNEL, auth: sign(APP_KEY, '11.22', CHANNEL) },
    });

    const seen: JobStatusEvent[] = [];
    const result = await rt.wait('req-1', { onProgress: (e) => seen.push(e), pollInterval: 30_000 });
    expect(seen.map((e) => [e.status, e.progress ?? null])).toEqual([
      [JobStatus.PROCESSING, 40],
      [JobStatus.DONE, null],
    ]);
    expect(result.result_url).toBe('https://example.com/r.png');

    await rt.close();
    expect(rt.connected).toBe(false);
    expect(pusher.closeCodesFromClient).toEqual([1000]);
  });

  it('maps a fatal server close code (4001) to RealtimeError.closeCode', async () => {
    pusher.rejectWith = 4001;
    const err = (await makeRt().connect().catch((e: unknown) => e)) as RealtimeError;
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.closeCode).toBe(4001);
  });

  it('reconnects after a 4200 close and re-subscribes', async () => {
    const rt = await makeRt().connect();
    rt.engine.backoff = () => 10;
    pusher.closeAll(4200, 'reconnect');
    const deadline = Date.now() + 3000;
    while (!(pusher.userAgents.length >= 2 && rt.connected)) {
      if (Date.now() > deadline) throw new Error('did not reconnect');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(pusher.received.filter((m) => m.event === protocol.SUBSCRIBE)).toHaveLength(2);
  });
});
