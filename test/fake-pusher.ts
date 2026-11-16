/**
 * In-process fake Pusher Channels (protocol 7) server for tests.
 *
 * No network: `server.WebSocket` is a WHATWG-style `WebSocket` class whose instances talk to this
 * server directly. Inject it with `client.realtime(clientId, { wsUrl: server.url, WebSocket: server.WebSocket })`.
 * Every frame and close is delivered asynchronously (`setImmediate`), in order, like a real socket.
 */

type Listener = (event: any) => void;

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

/** Return the auth string the default `authValidator` accepts. */
export function sign(appKey: string, socketId: string, channel: string): string {
  return `${appKey}:sig-${socketId}-${channel}`;
}

/** Client side of a fake connection (what the SDK sees). */
export class FakeWebSocket {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;

  readyState = CONNECTING;
  binaryType = 'blob';
  readonly url: string;
  readonly protocols: unknown;
  readonly options: any;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(
    private readonly server: FakePusherServer,
    url: string,
    protocols?: unknown,
    options?: any,
  ) {
    this.url = url;
    this.protocols = protocols;
    this.options = options;
    server.lastOptions = options;
    setImmediate(() => server.accept(this));
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  private emit(type: string, event: Record<string, unknown>): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ type, target: this, ...event });
  }

  send(data: string): void {
    if (this.readyState === CONNECTING) throw new Error('InvalidStateError: still connecting');
    if (this.readyState !== OPEN) return; // WHATWG: silently discarded once closing
    setImmediate(() => this.server.receive(this, data));
  }

  /** Client-initiated close: the server answers with the same code (close handshake). */
  close(code?: number, reason = ''): void {
    if (this.readyState === CLOSING || this.readyState === CLOSED) return;
    const wasConnecting = this.readyState === CONNECTING;
    this.readyState = CLOSING;
    this.server.closedByClient(this);
    setImmediate(() => {
      if (wasConnecting) this.emit('error', {});
      this.finish(wasConnecting ? 1006 : (code ?? 1005), wasConnecting ? '' : reason, !wasConnecting);
    });
  }

  // -- server side -------------------------------------------------------

  /** @internal */
  serverOpen(): void {
    if (this.readyState !== CONNECTING) return;
    this.readyState = OPEN;
    this.emit('open', {});
  }

  /** @internal */
  serverSend(text: string): void {
    setImmediate(() => {
      if (this.readyState === OPEN) this.emit('message', { data: text });
    });
  }

  /** @internal Close with a close frame (clean). */
  serverClose(code: number, reason: string): void {
    setImmediate(() => {
      if (this.readyState === CLOSED) return;
      this.readyState = CLOSING;
      this.finish(code, reason, true);
    });
  }

  /** @internal Drop the connection without a close frame. */
  serverDrop(): void {
    setImmediate(() => {
      if (this.readyState === CLOSED) return;
      this.emit('error', { message: 'connection reset' });
      this.finish(1006, '', false);
    });
  }

  private finish(code: number, reason: string, wasClean: boolean): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.emit('close', { code, reason, wasClean });
  }
}

export interface FakePusherOptions {
  appKey?: string;
  /** Sent to clients in `connection_established`, in **seconds** (as the real server does). */
  activityTimeout?: number;
}

export class FakePusherServer {
  readonly appKey: string;
  activityTimeout: number;
  readonly url = 'ws://fake-pusher.test';

  // observation
  connectionsTotal = 0;
  readonly subscriptions: Array<[string, string]> = [];
  pingsReceived = 0;
  lastQuery: Record<string, string> = {};
  lastPath = '';
  /** Third constructor argument of the last WebSocket (headers, maxPayload). */
  lastOptions: any = undefined;

  // behaviour knobs
  authValidator: (socketId: string, channel: string, auth: string) => boolean;
  replyToPings = true;
  suppressSubscriptionReply = false;
  rejectConnectionsWith: number | undefined = undefined;

  private readonly conns = new Map<FakeWebSocket, { socketId: string; channels: Set<string> }>();
  private counter = 1;
  /** WHATWG-style WebSocket constructor bound to this server. */
  readonly WebSocket: new (url: string, protocols?: unknown, options?: any) => FakeWebSocket;

  constructor(options: FakePusherOptions = {}) {
    this.appKey = options.appKey ?? 'test-app-key';
    this.activityTimeout = options.activityTimeout ?? 30;
    this.authValidator = (socketId, channel, auth) => auth === sign(this.appKey, socketId, channel);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const server = this;
    this.WebSocket = class extends FakeWebSocket {
      constructor(url: string, protocols?: unknown, opts?: any) {
        super(server, url, protocols, opts);
      }
    };
  }

  /** Number of open connections. */
  get openConnections(): number {
    return this.conns.size;
  }

  /** Poll `predicate` until it holds (default 5 s). */
  async waitFor(predicate: () => boolean, timeout = 5000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`condition not met within ${timeout} ms`);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  // -- control -----------------------------------------------------------

  pushEvent(channel: string, event: string, data: Record<string, unknown> | string): void {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    const frame = JSON.stringify({ event, channel, data: payload });
    this.broadcast(frame, channel);
  }

  closeAll(code = 1000, reason = ''): void {
    for (const ws of [...this.conns.keys()]) {
      this.conns.delete(ws);
      ws.serverClose(code, reason);
    }
  }

  dropAll(): void {
    for (const ws of [...this.conns.keys()]) {
      this.conns.delete(ws);
      ws.serverDrop();
    }
  }

  sendRaw(text: string): void {
    this.broadcast(text, undefined);
  }

  /** Drop every connection (test teardown). */
  stop(): void {
    this.dropAll();
  }

  // -- internals -----------------------------------------------------------

  private broadcast(frame: string, channel: string | undefined): void {
    for (const [ws, state] of this.conns) {
      if (channel === undefined || state.channels.has(channel)) ws.serverSend(frame);
    }
  }

  /** @internal */
  accept(ws: FakeWebSocket): void {
    if (ws.readyState !== CONNECTING) return;
    this.connectionsTotal += 1;
    const url = new URL(ws.url);
    this.lastPath = url.pathname;
    this.lastQuery = Object.fromEntries(url.searchParams);
    ws.serverOpen();

    const reject = this.rejectConnectionsWith;
    if (reject !== undefined) {
      ws.serverSend(JSON.stringify({ event: 'pusher:error', data: { code: reject, message: 'Rejected' } }));
      ws.serverClose(reject, 'Rejected');
      return;
    }
    if (url.pathname !== `/app/${this.appKey}`) {
      const key = url.pathname.split('/').pop();
      const msg = `App key ${key} not in this cluster. Did you forget to specify the cluster?`;
      ws.serverSend(JSON.stringify({ event: 'pusher:error', data: { code: 4001, message: msg } }));
      ws.serverClose(4001, 'App key not in this cluster');
      return;
    }

    const socketId = `${this.counter++}.${this.counter++}`;
    this.conns.set(ws, { socketId, channels: new Set() });
    const data = JSON.stringify({ socket_id: socketId, activity_timeout: this.activityTimeout });
    ws.serverSend(JSON.stringify({ event: 'pusher:connection_established', data }));
  }

  /** @internal The client started a close handshake: the server forgets the connection. */
  closedByClient(ws: FakeWebSocket): void {
    this.conns.delete(ws);
  }

  /** @internal */
  receive(ws: FakeWebSocket, text: string): void {
    const state = this.conns.get(ws);
    if (!state) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return;
    const { event } = msg as { event?: unknown };
    let data = (msg as { data?: unknown }).data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        data = null;
      }
    }
    const record = typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
    if (event === 'pusher:ping') {
      this.pingsReceived += 1;
      if (this.replyToPings) ws.serverSend(JSON.stringify({ event: 'pusher:pong', data: {} }));
    } else if (event === 'pusher:subscribe' && record) {
      const channel = record.channel;
      if (typeof channel !== 'string') return;
      const auth = typeof record.auth === 'string' ? record.auth : '';
      this.subscriptions.push([channel, auth]);
      if (this.suppressSubscriptionReply) return;
      if (channel.startsWith('private-') && !this.authValidator(state.socketId, channel, auth)) {
        const err = { type: 'AuthError', error: 'The connection is unauthorized.', status: 401 };
        ws.serverSend(JSON.stringify({ event: 'pusher:subscription_error', channel, data: err }));
        return;
      }
      state.channels.add(channel);
      ws.serverSend(JSON.stringify({ event: 'pusher_internal:subscription_succeeded', channel, data: '{}' }));
    } else if (event === 'pusher:unsubscribe' && record) {
      const channel = record.channel;
      if (typeof channel === 'string') state.channels.delete(channel);
    }
  }
}
