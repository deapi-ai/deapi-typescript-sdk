/**
 * Connection engine: one WebSocket, one private channel, automatic reconnects.
 *
 * The engine owns the protocol loop (handshake, channel authorization, keepalive, reconnect
 * policy) and fans incoming job status events out to *sinks*. A sink is a non-blocking `put`
 * callback (in practice an {@link Inbox} read by `Realtime.wait()` / `Realtime.events()`).
 *
 * @internal
 * @module
 */

import type { Logger } from '../config.js';
import {
  AuthenticationError,
  DeapiError,
  NetworkError,
  PermissionDeniedError,
  RateLimitError,
  RealtimeError,
  ServerError,
} from '../errors.js';
import { parseJobStatusEvent, type JobStatusEvent } from '../types/common.js';
import { abortError, sleep } from '../utils.js';
import * as protocol from './protocol.js';

// ---------------------------------------------------------------------------
// WebSocket abstraction
// ---------------------------------------------------------------------------

/** The subset of a WHATWG `WebSocket` the SDK uses. Node's global `WebSocket` and the `ws` package both fit. */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType?: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

/**
 * A `WebSocket` constructor. The SDK calls it as
 * `new WebSocket(url, [], { headers: { 'User-Agent': ... }, maxPayload })`: the `ws` package
 * uses the options, WHATWG implementations ignore the third argument. Node's native
 * `globalThis.WebSocket` is instead called as `new WebSocket(url, { protocols: [], headers })`.
 */
export type WebSocketConstructor = new (url: string, protocols?: string | string[], options?: any) => WebSocketLike;

const WS_OPEN = 1;

/** Largest frame accepted (honoured by the `ws` package). Status events can carry a base64 preview image. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
/** How long a WebSocket close handshake may take before the connection is dropped, in ms. */
export const CLOSE_TIMEOUT = 2000;

/** Resolve the WebSocket implementation: the injected one, else `globalThis.WebSocket`. */
export function resolveWebSocket(injected: WebSocketConstructor | undefined): WebSocketConstructor {
  if (injected !== undefined) {
    if (typeof injected !== 'function') throw new RealtimeError('The WebSocket option must be a WebSocket constructor');
    return injected;
  }
  const global = (globalThis as { WebSocket?: unknown }).WebSocket;
  if (typeof global === 'function') return global as WebSocketConstructor;
  throw new RealtimeError(
    'No WebSocket implementation found. Use Node.js >= 22 (global WebSocket) or pass one in the realtime ' +
      "options, e.g. `import WebSocket from 'ws'; client.realtime({ WebSocket })`.",
  );
}

/** Real Node.js only: Deno and Bun also expose `process.versions.node` but not undici's WebSocketInit. */
export function isNode(): boolean {
  if ('Deno' in globalThis || 'Bun' in globalThis) return false;
  const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
  return typeof proc?.versions?.node === 'string';
}

/**
 * Construct the socket so the User-Agent header reaches the server where the implementation allows it:
 * - Node's native WebSocket (undici) ignores a 3rd argument but accepts a non-standard
 *   `WebSocketInit` 2nd argument `{ protocols, headers }`.
 * - Anything else (the `ws` package, injected or browser-like implementations) gets
 *   `(url, [], { headers, maxPayload })`; WHATWG implementations ignore the 3rd argument.
 * @internal
 */
export function createWebSocket(WS: WebSocketConstructor, url: string, userAgent: string): WebSocketLike {
  const headers = { 'User-Agent': userAgent };
  const native = (globalThis as { WebSocket?: unknown }).WebSocket;
  if (WS === native && isNode()) return new WS(url, { protocols: [], headers } as any);
  return new WS(url, [], { headers, maxPayload: MAX_FRAME_BYTES });
}

/** The WebSocket closed. `code` is `undefined` when no close frame was received. @internal */
export class ConnectionClosedError extends Error {
  constructor(
    readonly code: number | undefined,
    readonly reason: string,
  ) {
    super(code !== undefined ? `connection closed (code ${code})` : 'connection closed');
    this.name = 'ConnectionClosedError';
  }
}

/** The WebSocket could not be opened (handshake refused, DNS, timeout, ...). Retried with backoff. @internal */
export class WebSocketOpenError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WebSocketOpenError';
  }
}

/** A receive timed out (internal; never escapes the engine). */
class RecvTimeout extends Error {}

function eventCloseCode(event: any): number | undefined {
  const code = event?.code;
  // 1005 = no status received, 1006 = abnormal closure (no close frame at all).
  if (typeof code !== 'number' || code === 1005 || code === 1006) return undefined;
  return code;
}

/** Pull-based view over an event-based WebSocket: `recv(timeout)` like Python's `websockets`. @internal */
export class Connection {
  private readonly queue: protocol.Frame[] = [];
  private waiter: (() => void) | undefined;
  private closed: ConnectionClosedError | undefined;
  private closedPromise: Promise<void>;
  private resolveClosed!: () => void;

  private constructor(private readonly ws: WebSocketLike) {
    this.closedPromise = new Promise((resolve) => (this.resolveClosed = resolve));
    ws.addEventListener('message', (event: any) => {
      this.queue.push(event?.data as protocol.Frame);
      this.wake();
    });
    ws.addEventListener('close', (event: any) => {
      const code = eventCloseCode(event);
      const reason = typeof event?.reason === 'string' ? event.reason : '';
      this.closed ??= new ConnectionClosedError(code, reason);
      this.resolveClosed();
      this.wake();
    });
    ws.addEventListener('error', () => {
      // An error is always followed by a close event; nothing to do here.
    });
  }

  /** Open a WebSocket and wait for the handshake. */
  static open(
    WS: WebSocketConstructor,
    url: string,
    options: { userAgent: string; timeout: number; signal: AbortSignal },
  ): Promise<Connection> {
    return new Promise<Connection>((resolve, reject) => {
      if (options.signal.aborted) {
        reject(options.signal.reason ?? abortError());
        return;
      }
      let ws: WebSocketLike;
      try {
        ws = createWebSocket(WS, url, options.userAgent);
      } catch (err) {
        reject(new WebSocketOpenError(err instanceof Error ? err.message : String(err), { cause: err }));
        return;
      }
      try {
        ws.binaryType = 'arraybuffer';
      } catch {
        // read-only on some implementations
      }
      const conn = new Connection(ws);
      let settled = false;
      const finish = (err?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal.removeEventListener('abort', onAbort);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onError);
        if (err === undefined) {
          resolve(conn);
        } else {
          conn.abort();
          reject(err);
        }
      };
      const onOpen = (): void => finish();
      const onError = (event: any): void => {
        const detail = event?.message ?? event?.error?.message;
        finish(new WebSocketOpenError(`WebSocket connection failed${detail ? `: ${detail}` : ''}`));
      };
      const onAbort = (): void => finish(options.signal.reason ?? abortError());
      const timer = setTimeout(
        () => finish(new WebSocketOpenError(`WebSocket handshake timed out after ${options.timeout} ms`)),
        options.timeout,
      );
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onError);
      options.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.();
  }

  /**
   * Receive one frame. Resolves `undefined` when nothing arrived within `timeout` ms; rejects with
   * {@link ConnectionClosedError} once the connection is closed (after the queued frames).
   */
  async recv(timeout: number, signal?: AbortSignal): Promise<protocol.Frame | undefined> {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? abortError();
      if (this.queue.length > 0) return this.queue.shift();
      if (this.closed) throw this.closed;
      try {
        await this.waitForActivity(timeout, signal);
      } catch (err) {
        if (err instanceof RecvTimeout) return undefined;
        throw err;
      }
    }
  }

  private waitForActivity(timeout: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const done = (err?: unknown): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (this.waiter === onWake) this.waiter = undefined;
        if (err === undefined) resolve();
        else reject(err);
      };
      const onWake = (): void => done();
      const onAbort = (): void => done(signal?.reason ?? abortError());
      const timer = setTimeout(() => done(new RecvTimeout()), Math.max(0, timeout));
      this.waiter = onWake;
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Send a text frame. Throws {@link ConnectionClosedError} when the connection is no longer open. */
  send(text: string): void {
    if (this.closed) throw this.closed;
    if (this.ws.readyState !== WS_OPEN) throw new ConnectionClosedError(undefined, 'connection closed');
    this.ws.send(text);
  }

  /** Graceful close (code 1000), bounded by {@link CLOSE_TIMEOUT}; the socket is dropped after that. */
  async close(): Promise<void> {
    if (this.closed) return;
    try {
      this.ws.close(1000);
    } catch {
      this.abort();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      this.closedPromise.then(() => false),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), CLOSE_TIMEOUT))),
    ]);
    clearTimeout(timer);
    if (timedOut) this.abort();
  }

  /** Drop the connection without waiting for the close handshake. */
  abort(): void {
    const ws = this.ws as WebSocketLike & { terminate?: () => void };
    try {
      if (typeof ws.terminate === 'function') ws.terminate();
      else ws.close();
    } catch {
      // already gone
    }
    this.closed ??= new ConnectionClosedError(undefined, 'connection closed');
    this.resolveClosed();
    this.wake();
  }
}

// ---------------------------------------------------------------------------
// Sinks
// ---------------------------------------------------------------------------

/** Sink item: the channel was re-subscribed after a connection loss (events may have been missed). */
export const RECONNECTED: unique symbol = Symbol('RECONNECTED');

/** Sink item: the engine stopped. `error` is set when it stopped because of a fatal failure. */
export class Closed {
  constructor(readonly error: unknown = undefined) {}
}

export type SinkItem = JobStatusEvent | typeof RECONNECTED | Closed;
export type Sink = (item: SinkItem) => void;

/** `(socketId, channel, signal) -> auth signature` for a private channel subscription. */
export type Authorizer = (socketId: string, channel: string, signal: AbortSignal) => Promise<string>;

/**
 * Connection state of a realtime session.
 *
 * - `idle`: created, `connect()` not called yet.
 * - `connecting`: `connect()` is opening the first connection (transient failures are retried).
 * - `connected`: the channel subscription is live.
 * - `reconnecting`: the connection was lost after being connected; the SDK is reconnecting.
 * - `closed`: `close()` was called (terminal).
 * - `failed`: stopped for good, e.g. refused authorization, a "do not reconnect" close code or a
 *   `connect()` timeout (terminal; `lastError` says why).
 */
export type RealtimeState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'failed';

/** Argument of the `onStateChange` callback. */
export interface RealtimeStateChange {
  state: RealtimeState;
  previous: RealtimeState;
  /** Why the connection was lost / failed (`reconnecting`, `failed`); absent otherwise. */
  error?: Error | undefined;
}

/** Called on every state transition. May be async; a throw or rejection is logged and ignored. */
export type StateChangeCallback = (change: RealtimeStateChange) => unknown;

/** Internal: the current connection ended and the reconnect policy says what to do next. */
class ConnectionLost extends Error {
  /** Set once the loss was reported (state + lastError), so it is not reported twice. */
  reported = false;

  constructor(
    readonly action: protocol.CloseAction,
    reason: string,
    readonly closeCode?: number,
  ) {
    super(reason);
    this.name = 'ConnectionLost';
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function describe(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

function delayText(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

export interface EngineOptions {
  /** Connection URL; may be left empty and set later with {@link Engine.configure}. */
  url?: string | undefined;
  /** Private channel; may be left empty and set later with {@link Engine.configure}. */
  channel?: string | undefined;
  authorize: Authorizer;
  userAgent: string;
  /** In ms. */
  connectTimeout: number;
  WebSocket?: WebSocketConstructor | undefined;
  logger?: Logger | undefined;
  /** In ms. Default 10 000. */
  subscribeTimeout?: number;
  /** In ms. Default 30 000. */
  pongTimeout?: number;
  /** In ms. Default 120 000. */
  maxActivityTimeout?: number;
  /** Called on every state transition. */
  onStateChange?: StateChangeCallback | undefined;
  /**
   * Values that must never appear in error messages (API key, client ID). Every
   * `private-client.<id>` channel name is redacted to `private-client.***` as well.
   */
  secrets?: Array<string | undefined>;
}

/** Keeps one authorized subscription to a private channel alive until closed. @internal */
export class Engine {
  private url: string;
  private channel: string;
  private readonly authorize: Authorizer;
  private readonly userAgent: string;
  private readonly connectTimeout: number;
  private readonly webSocket: WebSocketConstructor | undefined;
  private readonly logger: Logger;
  /** @internal Tunable in tests. */
  subscribeTimeout: number;
  /** @internal Tunable in tests. */
  pongTimeout: number;
  /** @internal Tunable in tests. */
  maxActivityTimeout: number;
  /** @internal Reconnect delay policy (ms); replaceable in tests. */
  backoff: (attempt: number) => number = (attempt) => protocol.backoffDelay(attempt);

  /** @internal Registered consumers, by id. */
  readonly sinks = new Map<number, [string | null, Sink]>();
  private nextSinkId = 0;

  private task: Promise<void> | undefined;
  private abortController: AbortController | undefined;
  private started = false;
  private ready = false;
  private resolveReady: (() => void) | undefined;
  private subscribedOnce = false;
  private sessionSubscribed = false;
  private stopped = false;
  private fatal: unknown = undefined;
  /** Why the current connect attempt is failing (cleared once subscribed); used in the timeout message. */
  private lastConnectError: Error | undefined;
  private currentState: RealtimeState = 'idle';
  private latestError: Error | undefined;
  private readonly onStateChange: StateChangeCallback | undefined;
  private readonly secretPatterns: RegExp[] = [];

  constructor(options: EngineOptions) {
    this.url = options.url ?? '';
    this.channel = options.channel ?? '';
    this.authorize = options.authorize;
    this.userAgent = options.userAgent;
    this.connectTimeout = options.connectTimeout;
    this.webSocket = options.WebSocket;
    this.logger = options.logger ?? console;
    this.subscribeTimeout = options.subscribeTimeout ?? 10_000;
    this.pongTimeout = options.pongTimeout ?? 30_000;
    this.maxActivityTimeout = options.maxActivityTimeout ?? 120_000;
    this.onStateChange = options.onStateChange;
    for (const secret of options.secrets ?? []) this.addSecret(secret);
  }

  /** Never show `value` in error messages or logs (e.g. a Client ID learned at connect time). @internal */
  addSecret(value: string | undefined): void {
    if (typeof value !== 'string' || value.length === 0) return;
    // Whole tokens only, so a short ID does not mangle unrelated text.
    this.secretPatterns.push(new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(value)}(?![A-Za-z0-9_-])`, 'g'));
  }

  /** Set the target when it was not known at construction (discovered at connect time). */
  configure(url: string, channel: string): void {
    if (this.started) throw new RealtimeError('Cannot reconfigure a started realtime session.');
    this.url = url;
    this.channel = channel;
  }

  /** True once a URL and a channel are set. */
  get configured(): boolean {
    return this.url !== '' && this.channel !== '';
  }

  /** Throw what {@link start} would throw for a session that was already started or closed. */
  checkStartable(): void {
    if (this.started) {
      throw new RealtimeError('This realtime session was already started; create a new one to reconnect.');
    }
    if (this.currentState === 'closed') {
      throw new RealtimeError('This realtime session was closed; create a new one to connect.');
    }
  }

  // -- state -------------------------------------------------------------

  /** Current connection state. */
  get state(): RealtimeState {
    return this.currentState;
  }

  /** The most recent connection error (transient or fatal); not cleared when the connection recovers. */
  get lastError(): Error | undefined {
    return this.latestError;
  }

  /** Remove the client ID, channel name and API key from a message. @internal */
  redact(text: string): string {
    let out = text.replace(/private-client\.[^\s"'`,;:)\]}]+/g, 'private-client.***');
    for (const re of this.secretPatterns) out = out.replace(re, '***');
    return out;
  }

  /** Redact an error's message in place (errors created elsewhere, e.g. by the HTTP layer). */
  private scrub(err: unknown): void {
    if (!(err instanceof Error)) return;
    const clean = this.redact(err.message);
    if (clean !== err.message) {
      try {
        err.message = clean;
      } catch {
        // non-writable message: leave it
      }
    }
  }

  private setState(next: RealtimeState, error?: Error): void {
    if (error !== undefined) this.latestError = error;
    const previous = this.currentState;
    if (next === previous) return;
    this.currentState = next;
    const callback = this.onStateChange;
    if (!callback) return;
    const warn = (err: unknown): void =>
      this.logger.warn(`[deapi] onStateChange hook threw: ${err instanceof Error ? err.message : String(err)}`);
    try {
      const change: RealtimeStateChange = error !== undefined ? { state: next, previous, error } : { state: next, previous };
      const result: unknown = callback(change);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        Promise.resolve(result as PromiseLike<unknown>).then(undefined, warn);
      }
    } catch (err) {
      warn(err);
    }
  }

  /** Stop for good with `error` (state `failed`). */
  private fail(error: unknown): void {
    this.fatal = error;
    this.scrub(error);
    this.setState('failed', error instanceof Error ? error : new RealtimeError(this.redact(String(error))));
  }

  /** Classify a failure: a {@link ConnectionLost} (retry) or the fatal error itself. */
  private toLoss(err: unknown): unknown {
    if (err instanceof ConnectionLost) return err;
    if (err instanceof ConnectionClosedError) return connectionClosedAsLost(err, (t) => this.redact(t));
    if (isTransient(err)) return new ConnectionLost(protocol.CloseAction.BACKOFF, this.redact(describe(err)));
    return err;
  }

  /** Record a lost connection: `lastError`, and `reconnecting` when it had been connected. */
  private reportLoss(loss: ConnectionLost): void {
    if (loss.reported) return;
    loss.reported = true;
    const error = new RealtimeError(loss.message, { closeCode: loss.closeCode });
    this.lastConnectError = error;
    this.setState(this.subscribedOnce ? 'reconnecting' : 'connecting', error);
  }

  // -- sinks -------------------------------------------------------------

  /**
   * Register a consumer for events of one job (`requestId`) or of all jobs (`null`).
   * A sink added after the engine stopped immediately receives {@link Closed}.
   */
  addSink(requestId: string | null, sink: Sink): number {
    const sinkId = this.nextSinkId++;
    if (!this.stopped) {
      this.sinks.set(sinkId, [requestId, sink]);
      return sinkId;
    }
    sink(new Closed(this.fatal));
    return sinkId;
  }

  removeSink(sinkId: number): void {
    this.sinks.delete(sinkId);
  }

  /** Deliver a job event to the sinks of that job and to catch-all sinks; `requestId` `null` reaches all. */
  private dispatch(item: SinkItem, requestId: string | null = null): void {
    const targets: Sink[] = [];
    for (const [wanted, sink] of this.sinks.values()) {
      if (requestId === null || wanted === null || wanted === requestId) targets.push(sink);
    }
    for (const sink of targets) sink(item);
  }

  // -- lifecycle ---------------------------------------------------------

  /** True while the channel subscription is active. */
  get connected(): boolean {
    return this.currentState === 'connected';
  }

  /** Throw unless {@link start} was called (a closed engine is fine: consumers get {@link Closed}). */
  requireStarted(): void {
    if (!this.started) {
      throw new RealtimeError(
        'The realtime session is not connected. Call `await rt.connect()` first ' +
          '(e.g. `await using rt = await client.realtime().connect()`).',
      );
    }
  }

  /**
   * Connect and subscribe; resolve once the first subscription succeeded.
   *
   * Transient failures are retried until `connectTimeout`. Fatal ones (refused authorization,
   * refused connection) are thrown right away.
   */
  async start(): Promise<void> {
    this.checkStartable();
    const WS = resolveWebSocket(this.webSocket);
    if (!this.configured) {
      throw new RealtimeError('The realtime session has no WebSocket URL or channel configured.');
    }
    this.started = true;
    const controller = new AbortController();
    this.abortController = controller;
    const readyPromise = new Promise<void>((resolve) => (this.resolveReady = resolve));
    this.setState('connecting');
    const task = this.run(WS, controller.signal);
    this.task = task;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      readyPromise,
      task,
      new Promise<void>((resolve) => (timer = setTimeout(resolve, this.connectTimeout))),
    ]);
    clearTimeout(timer);
    if (this.ready) return;
    let error = this.fatal;
    if (error === undefined) {
      const detail = this.lastConnectError !== undefined ? `: ${this.lastConnectError.message}` : '';
      error = new RealtimeError(`Could not open the realtime connection within ${this.connectTimeout} ms${detail}`);
      this.fail(error);
    }
    await this.close();
    throw error;
  }

  /** Stop the engine and release every waiting consumer. Idempotent. */
  async close(): Promise<void> {
    if (this.currentState !== 'failed') this.setState('closed');
    const task = this.task;
    this.task = undefined;
    if (task !== undefined) {
      this.abortController?.abort(abortError('The realtime session was closed'));
      // Longer than CLOSE_TIMEOUT, so a graceful WebSocket close is not interrupted.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([task, new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_TIMEOUT + 3000)))]);
      clearTimeout(timer);
    }
    this.stop(this.fatal);
  }

  private stop(error: unknown): void {
    if (this.stopped) return;
    this.stopped = true;
    const sinks = [...this.sinks.values()];
    this.sinks.clear();
    for (const [, sink] of sinks) sink(new Closed(error));
  }

  // -- connection loop ---------------------------------------------------

  /** The reconnect loop. Never rejects: a fatal error is recorded and passed to the sinks. */
  private async run(WS: WebSocketConstructor, signal: AbortSignal): Promise<void> {
    let attempt = 0;
    try {
      for (;;) {
        this.sessionSubscribed = false;
        let loss: ConnectionLost;
        try {
          await this.connectOnce(WS, signal);
          loss = new ConnectionLost(protocol.CloseAction.BACKOFF, 'connection closed');
        } catch (err) {
          if (signal.aborted) return;
          const classified = this.toLoss(err);
          if (!(classified instanceof ConnectionLost)) throw classified;
          loss = classified;
        }
        if (loss.action === protocol.CloseAction.FATAL) {
          throw new RealtimeError(`The realtime server refused the connection: ${loss.message}`, {
            closeCode: loss.closeCode,
          });
        }
        this.reportLoss(loss);
        if (this.sessionSubscribed) attempt = 0; // the connection worked, so start the backoff sequence over
        const delay = loss.action === protocol.CloseAction.RECONNECT && attempt === 0 ? 0 : this.backoff(attempt);
        attempt += 1;
        this.logger.warn(`Realtime connection lost (${loss.message}); reconnecting in ${delayText(delay)}`);
        await sleep(delay, signal);
      }
    } catch (err) {
      if (signal.aborted) return;
      this.fail(err);
      this.logger.warn(`Realtime connection stopped: ${err instanceof Error ? err.message : String(err)}`);
      this.stop(err);
    }
  }

  private async connectOnce(WS: WebSocketConstructor, signal: AbortSignal): Promise<void> {
    const conn = await Connection.open(WS, this.url, {
      userAgent: this.userAgent,
      timeout: this.connectTimeout,
      signal,
    });
    try {
      const [socketId, activityTimeout] = await this.handshake(conn, signal);
      const auth = await this.authorize(socketId, this.channel, signal);
      conn.send(protocol.subscribeFrame(this.channel, auth));
      await this.awaitSubscription(conn, signal);
      this.onSubscribed();
      await this.listen(conn, activityTimeout, signal);
    } catch (err) {
      const classified = this.toLoss(err);
      // Report the loss before the (possibly slow) close handshake, so `state` changes at once.
      if (classified instanceof ConnectionLost && !signal.aborted) this.reportLoss(classified);
      throw classified;
    } finally {
      await conn.close();
    }
  }

  /** Receive one frame; `undefined` when nothing arrived within `timeout` ms. Answers server pings. @internal */
  async recv(conn: Pick<Connection, 'recv' | 'send'>, timeout: number, signal?: AbortSignal): Promise<protocol.Message | undefined> {
    const frame = await conn.recv(timeout, signal);
    if (frame === undefined) return undefined;
    const message = protocol.decode(frame);
    if (message === undefined) return { event: '' }; // unknown frame: still proof of life
    if (message.event === protocol.PING) {
      conn.send(protocol.PONG_FRAME);
    } else if (message.event === protocol.ERROR) {
      this.onPusherError(message);
    }
    return message;
  }

  private async handshake(conn: Connection, signal: AbortSignal): Promise<[string, number]> {
    let message = await this.recv(conn, this.connectTimeout, signal);
    while (message !== undefined && message.event !== protocol.CONNECTION_ESTABLISHED) {
      message = await this.recv(conn, this.connectTimeout, signal);
    }
    if (message === undefined) {
      throw new ConnectionLost(protocol.CloseAction.BACKOFF, 'no connection_established from server');
    }
    const data = isRecord(message.data) ? message.data : {};
    const socketId = data.socket_id;
    if (typeof socketId !== 'string' || !socketId) {
      throw new ConnectionLost(protocol.CloseAction.BACKOFF, 'connection_established without socket_id');
    }
    // The server sends activity_timeout in seconds.
    const serverTimeout = data.activity_timeout;
    let activityTimeout = this.maxActivityTimeout;
    if (typeof serverTimeout === 'number' && Number.isFinite(serverTimeout) && serverTimeout > 0) {
      activityTimeout = Math.min(serverTimeout * 1000, this.maxActivityTimeout);
    }
    return [socketId, activityTimeout];
  }

  private async awaitSubscription(conn: Connection, signal: AbortSignal): Promise<void> {
    const deadline = performance.now() + this.subscribeTimeout;
    let remaining: number;
    while ((remaining = deadline - performance.now()) > 0) {
      const message = await this.recv(conn, remaining, signal);
      if (message === undefined) break;
      if (message.channel !== this.channel) continue;
      if (message.event === protocol.SUBSCRIPTION_SUCCEEDED) return;
      if (message.event === protocol.SUBSCRIPTION_ERROR) throw this.subscriptionRefused(message.data);
    }
    throw new ConnectionLost(protocol.CloseAction.BACKOFF, this.redact(`no answer to the subscription of ${this.channel}`));
  }

  private onSubscribed(): void {
    const reconnect = this.subscribedOnce;
    this.subscribedOnce = true;
    this.sessionSubscribed = true;
    this.lastConnectError = undefined;
    this.ready = true;
    this.setState('connected');
    this.resolveReady?.();
    if (reconnect) {
      this.logger.debug?.('Realtime connection restored');
      this.dispatch(RECONNECTED);
    }
  }

  private async listen(conn: Connection, activityTimeout: number, signal: AbortSignal): Promise<void> {
    for (;;) {
      let message = await this.recv(conn, activityTimeout, signal);
      if (message === undefined) {
        // Quiet for a full activity window: check the connection is still alive.
        conn.send(protocol.PING_FRAME);
        message = await this.recv(conn, this.pongTimeout, signal);
        if (message === undefined) throw new ConnectionLost(protocol.CloseAction.RECONNECT, 'no pong from server');
      }
      if (message.event === protocol.STATUS_EVENT && message.channel === this.channel) {
        this.onStatusEvent(message);
      } else if (message.event === protocol.SUBSCRIPTION_ERROR && message.channel === this.channel) {
        throw this.subscriptionRefused(message.data);
      }
    }
  }

  private onStatusEvent(message: protocol.Message): void {
    let event: JobStatusEvent;
    try {
      event = parseJobStatusEvent(message.data);
    } catch {
      this.logger.debug?.(`Ignoring malformed ${protocol.STATUS_EVENT} payload`);
      return;
    }
    this.dispatch(event, event.request_id);
  }

  private subscriptionRefused(data: unknown): RealtimeError {
    const status = isRecord(data) ? data.status : undefined;
    const hint =
      status === 401 || status === 403
        ? ' Check that clientId is the Client ID of the account that owns this API key.'
        : '';
    const message = this.redact(`Subscription to ${this.channel} was refused: ${protocol.errorText(data)}.${hint}`);
    return new RealtimeError(message, {
      statusCode: typeof status === 'number' && Number.isInteger(status) ? status : undefined,
    });
  }

  private onPusherError(message: protocol.Message): void {
    const code = protocol.errorCode(message.data);
    const text = this.redact(protocol.errorText(message.data));
    if (protocol.closeAction(code) === protocol.CloseAction.FATAL) {
      throw new RealtimeError(`The realtime server refused the connection: ${text} (code ${code})`, {
        closeCode: code,
      });
    }
    this.logger.debug?.(`Realtime server error: ${text} (code ${code})`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}


/** Turn a closed connection into a reconnect decision (or a fatal error). */
function connectionClosedAsLost(err: ConnectionClosedError, redact: (text: string) => string): Error {
  const code = err.code;
  const reason = redact(err.reason || 'connection closed');
  const action = protocol.closeAction(code);
  if (action === protocol.CloseAction.FATAL) {
    return new RealtimeError(`The realtime server refused the connection: ${reason} (code ${code})`, {
      closeCode: code,
    });
  }
  return new ConnectionLost(action, code !== undefined ? `${reason} (code ${code})` : reason, code);
}

/** Network-level failures are worth retrying; SDK errors (refused auth, ...) and bugs are not. */
function isTransient(err: unknown): boolean {
  if (err instanceof NetworkError || err instanceof ServerError || err instanceof RateLimitError) return true;
  if (err instanceof AuthenticationError || err instanceof PermissionDeniedError || err instanceof RealtimeError) {
    return false;
  }
  if (err instanceof DeapiError) return false;
  return err instanceof WebSocketOpenError || err instanceof ConnectionClosedError;
}
