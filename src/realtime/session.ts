/**
 * Public realtime session: {@link Realtime}.
 *
 * @module
 */

import { readEnv } from '../config.js';
import { DEFAULT_BASE_URL } from '../constants.js';
import { JobTimeoutError, NotFoundError, RealtimeError } from '../errors.js';
import type { HttpClient } from '../http.js';
import { Job } from '../polling.js';
import type { JobResult, JobStatusEvent } from '../types/common.js';
import { JobStatus } from '../types/enums.js';
import type { WebSocketConfig } from '../types/websocket.js';
import { abortError, asyncDisposeSymbol, isPlainObject, untilAborted } from '../utils.js';
import { VERSION } from '../version.js';
import {
  Closed,
  Engine,
  RECONNECTED,
  type RealtimeState,
  type SinkItem,
  type StateChangeCallback,
  type WebSocketConstructor,
} from './engine.js';
import { discoveryCache, httpOrigin, isSameOrigin } from './discovery.js';
import * as protocol from './protocol.js';

/**
 * Options for {@link DeapiClient.realtime}. All optional: `wsUrl` and `appKey` (like the Client ID)
 * are taken from the option, else from the environment, else from `GET /websocket` at connect time.
 */
export interface RealtimeOptions {
  /** WebSocket URL (`ws://` or `wss://`). Default: `DEAPI_WS_URL`, else discovered from the API. */
  wsUrl?: string | undefined;
  /** Pusher app key. Default: `DEAPI_WS_APP_KEY`, else discovered from the API. */
  appKey?: string | undefined;
  /** How long `connect()` may take, in **milliseconds**. Default 30 000. */
  connectTimeout?: number | undefined;
  /**
   * WebSocket implementation. Default: `globalThis.WebSocket` (Node.js >= 22, Deno, Bun, browsers).
   * On older Node.js versions pass the `ws` package: `import WebSocket from 'ws'`, then
   * `client.realtime({ WebSocket })`. The SDK calls it as
   * `new WebSocket(url, [], { headers: { 'User-Agent': ... }, maxPayload })`; WHATWG
   * implementations ignore the third argument. Node's native `globalThis.WebSocket` is called as
   * `new WebSocket(url, { protocols: [], headers })` so the User-Agent header is sent.
   */
  WebSocket?: WebSocketConstructor | undefined;
  /**
   * Channel authorization endpoint. Default: `DEAPI_WS_AUTH_URL`, else the `auth_endpoint` of
   * `GET /websocket` when discovery ran and it is on the API's own origin (scheme, host and port of
   * `baseUrl`; any other is ignored with a warning), else `${baseUrl}/broadcasting/auth`.
   * Must be an absolute `http://` or `https://` URL. **It receives your API key**
   * (`Authorization: Bearer ...`, plus the client's `defaultHeaders`) on every (re)connect, so point
   * it only at a server you trust, e.g. your own proxy in front of the deAPI API.
   */
  authUrl?: string | undefined;
  /**
   * Called on every connection state transition (`idle` -> `connecting` -> `connected` ->
   * `reconnecting` -> `connected` ..., finally `closed` or `failed`), e.g. to relay it to a UI.
   * May be async (it is not awaited). A callback that throws or rejects is logged and ignored.
   */
  onStateChange?: StateChangeCallback | undefined;
}

/** An environment variable, trimmed; blank counts as unset. Never read in browsers. */
function env(name: string): string | undefined {
  return readEnv(name)?.trim() || undefined;
}

function resolveAuthUrl(value: string): string {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    // The value is not echoed: it may carry credentials.
    throw new Error('authUrl must be an absolute http:// or https:// URL');
  }
  return value;
}

/** Called with every status event of the awaited job. May be `async`; it is awaited. */
export type ProgressCallback = (event: JobStatusEvent) => unknown;

/** A submitted job: a {@link Job} handle (or anything with `requestId` / `request_id`) or its request ID. */
export type JobRef = string | { readonly requestId: string } | { readonly request_id: string };

export interface RealtimeWaitOptions {
  /** Called with every status event of this job (progress updates, `done`, ...). */
  onProgress?: ProgressCallback | undefined;
  /** Give up (throw {@link JobTimeoutError}) after this many ms. Default 300 000 (5 min). */
  maxWait?: number | undefined;
  /** Also check the job status over HTTP this often, in ms. Default 10 000. */
  pollInterval?: number | undefined;
  /** Abort waiting (the job keeps running on the server). */
  signal?: AbortSignal | undefined;
}

export interface RealtimeEventsOptions {
  /** Stop iterating: the iterator throws the signal's reason. */
  signal?: AbortSignal | undefined;
}

const TERMINAL: ReadonlySet<string> = new Set([JobStatus.DONE, JobStatus.ERROR]);
/** After the socket reports a terminal status, re-check the job over HTTP this often until it agrees (ms). */
const CONFIRM_INTERVAL = 1000;

function requestIdOf(job: JobRef): string {
  let requestId: unknown;
  if (typeof job === 'string') requestId = job;
  else if (job && typeof job === 'object') {
    requestId = 'requestId' in job ? job.requestId : (job as { request_id?: unknown }).request_id;
  }
  if (typeof requestId !== 'string' || !requestId) throw new Error('request_id must not be empty');
  return requestId;
}

function isTerminal(status: string): boolean {
  return TERMINAL.has(status);
}

function authSignature(resp: unknown): string {
  const auth = isPlainObject(resp) ? resp.auth : undefined;
  if (typeof auth !== 'string' || !auth) {
    throw new RealtimeError('Channel authorization response did not include an auth signature');
  }
  return auth;
}

function raiseClosed(item: Closed): never {
  if (item.error !== undefined) throw item.error;
  throw new RealtimeError('The realtime session was closed');
}

function checkPositive(name: string, value: number): void {
  if (!(typeof value === 'number' && value > 0)) throw new RangeError(`${name} must be positive`);
}

function timeoutError(requestId: string, maxWait: number): JobTimeoutError {
  return new JobTimeoutError(
    `Job ${requestId} did not complete within ${maxWait} ms. The job is still running on the server; ` +
      `resume waiting with client.jobs.get('${requestId}').wait() or check it once with ` +
      `client.jobs.status('${requestId}').`,
    { requestId },
  );
}

/** Unbounded single-consumer queue with a timed, abortable `get()`. @internal */
class Inbox<T> {
  private readonly items: T[] = [];
  private waiter: (() => void) | undefined;

  put = (item: T): void => {
    this.items.push(item);
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.();
  };

  /** Next item, or `undefined` after `timeout` ms (no timeout when omitted). */
  async get(timeout?: number, signal?: AbortSignal): Promise<T | undefined> {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? abortError();
      if (this.items.length > 0) return this.items.shift();
      const woke = await new Promise<boolean>((resolve, reject) => {
        const done = (value: boolean, err?: unknown): void => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (this.waiter === onWake) this.waiter = undefined;
          if (err !== undefined) reject(err);
          else resolve(value);
        };
        const onWake = (): void => done(true);
        const onAbort = (): void => done(false, signal?.reason ?? abortError());
        const timer = timeout === undefined ? undefined : setTimeout(() => done(false), Math.max(0, timeout));
        this.waiter = onWake;
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (!woke) return undefined;
    }
  }
}

/**
 * Real-time job status updates over one WebSocket connection.
 *
 * Create it with {@link DeapiClient.realtime}, then `connect()`:
 *
 * @example
 * await using rt = await client.realtime().connect();
 * const job = await client.images.generate({ prompt: 'a cat in space', model: 'Flux1schnell' });
 * const result = await rt.wait(job, { onProgress: (e) => console.log(e.progress) });
 *
 * The connection subscribes to the private channel of the Client ID (shown in your deAPI
 * dashboard; discovered from the API when not given), reconnects automatically with backoff and
 * re-authorizes the channel after every reconnect. Call `close()` (or let `await using` /
 * `client.close()` do it) when done.
 */
export class Realtime {
  private readonly http: HttpClient;
  private resolvedClientId: string | undefined;
  private readonly wsUrl: string | undefined;
  private readonly appKey: string | undefined;
  /** `authUrl` option or `DEAPI_WS_AUTH_URL`; wins over a discovered `auth_endpoint`. */
  private readonly explicitAuthUrl: string | undefined;
  private authUrl: string;
  private discoveryAbort: AbortController | undefined;
  /** @internal */
  readonly engine: Engine;
  /** @internal After the socket reports done/error, re-check over HTTP this often (ms). Tunable in tests. */
  confirmInterval = CONFIRM_INTERVAL;
  /** @internal Called once by the first {@link close} (the owning client forgets the session). */
  onClose: (() => void) | undefined = undefined;

  /**
   * Prefer {@link DeapiClient.realtime}. Does no I/O. Throws when `wsUrl` (or `DEAPI_WS_URL`) is
   * not a `ws://` / `wss://` URL, `authUrl` is not an absolute http(s) URL or `connectTimeout` is
   * not positive.
   */
  constructor(http: HttpClient, clientId?: string | number | null, options: RealtimeOptions = {}) {
    this.http = http;
    const connectTimeout = options.connectTimeout ?? 30_000;
    checkPositive('connectTimeout', connectTimeout);
    this.resolvedClientId =
      (clientId !== undefined && clientId !== null ? String(clientId).trim() : '') || env('DEAPI_CLIENT_ID');
    this.wsUrl = options.wsUrl || env('DEAPI_WS_URL');
    this.appKey = options.appKey || env('DEAPI_WS_APP_KEY');
    if (this.wsUrl !== undefined) protocol.checkWsUrl(this.wsUrl);
    const authUrl = options.authUrl || env('DEAPI_WS_AUTH_URL');
    this.explicitAuthUrl = authUrl !== undefined ? resolveAuthUrl(authUrl) : undefined;
    this.authUrl =
      this.explicitAuthUrl ?? `${http.config.baseUrl.replace(/\/+$/, '')}${protocol.BROADCASTING_AUTH_PATH}`;
    this.engine = new Engine({
      authorize: (socketId, channel, signal) => this.authorize(socketId, channel, signal),
      userAgent: http.config.userAgent,
      connectTimeout,
      WebSocket: options.WebSocket,
      logger: http.logger,
      onStateChange: options.onStateChange,
      secrets: [http.config.apiKey, this.resolvedClientId],
    });
    if (this.resolvedClientId && this.wsUrl && this.appKey) {
      this.finish(this.resolvedClientId, this.wsUrl, this.appKey, protocol.channelFor(this.resolvedClientId));
    }
  }

  private finish(clientId: string, wsUrl: string, appKey: string, channel: string): void {
    const url = protocol.buildUrl(wsUrl, appKey, VERSION);
    this.resolvedClientId = clientId;
    this.engine.configure(url, channel);
  }

  /** Fill every missing setting from the discovery response (explicit values keep precedence). */
  private applyDiscovered(discovered: WebSocketConfig): void {
    let useAuthEndpoint = Boolean(discovered.auth_endpoint) && this.explicitAuthUrl === undefined;
    const baseUrl = this.http.config.baseUrl;
    if (useAuthEndpoint && !isSameOrigin(discovered.auth_endpoint!, baseUrl)) {
      // The channel authorization carries the API key, so it only goes to the API's own origin.
      // The value is not echoed (it could carry credentials).
      useAuthEndpoint = false;
      this.http.logger.warn(
        `[deapi] Ignoring the discovered auth_endpoint: it is not on the API's origin (${
          httpOrigin(baseUrl) ?? 'unknown'
        }); using ${this.authUrl}. Pass authUrl (or DEAPI_WS_AUTH_URL) to choose another endpoint.`,
      );
    }
    const conn = discovered.connection;
    let clientId: string;
    let channel: string;
    if (this.resolvedClientId) {
      clientId = this.resolvedClientId;
      channel = protocol.channelFor(clientId);
    } else {
      // The server's channel is authoritative for the account it announced.
      clientId = discovered.client_id.trim();
      channel = discovered.channel;
      this.engine.addSecret(clientId);
    }
    this.finish(clientId, this.wsUrl ?? conn.url, this.appKey ?? conn.key, channel);
    if (useAuthEndpoint) this.authUrl = discovered.auth_endpoint!;
  }

  /**
   * `GET /websocket` answered 404 (the account or the API does not offer discovery): use the
   * built-in production server for what is still missing. The Client ID has no default, and a
   * non-production `baseUrl` gets no built-in server; a {@link RealtimeError} names what to set.
   */
  private applyBuiltIn(cause: NotFoundError): void {
    const production = this.http.config.baseUrl === DEFAULT_BASE_URL;
    const clientId = this.resolvedClientId;
    const wsUrl = this.wsUrl ?? (production ? protocol.DEFAULT_WS_URL : undefined);
    const appKey = this.appKey ?? (production ? protocol.DEFAULT_APP_KEY : undefined);
    if (!clientId || !wsUrl || !appKey) {
      const missing = [
        !clientId && 'clientId (or DEAPI_CLIENT_ID; your Client ID is shown in the deAPI dashboard)',
        !wsUrl && 'wsUrl (or DEAPI_WS_URL)',
        !appKey && 'appKey (or DEAPI_WS_APP_KEY)',
      ].filter(Boolean);
      throw new RealtimeError(
        `The API does not provide realtime connection settings (GET /websocket answered 404). Pass ${missing.join(', ')}.`,
        { statusCode: 404, cause },
      );
    }
    this.finish(clientId, wsUrl, appKey, protocol.channelFor(clientId));
  }

  /**
   * Fill the missing settings from `GET /websocket`, through the client's shared discovery cache
   * (one request for concurrent callers; a failure is not cached, so it can be retried). A 404
   * falls back to the built-in production server ({@link applyBuiltIn}). `close()` stops waiting.
   */
  private async discover(): Promise<void> {
    const controller = new AbortController();
    this.discoveryAbort = controller;
    try {
      const config = await untilAborted(discoveryCache(this.http).get(this.http), controller.signal);
      if (!this.engine.configured) this.applyDiscovered(config);
    } catch (err) {
      if (controller.signal.aborted) {
        throw new RealtimeError('This realtime session was closed; create a new one to connect.');
      }
      if (err instanceof NotFoundError) {
        if (!this.engine.configured) this.applyBuiltIn(err);
        return;
      }
      throw err;
    } finally {
      if (this.discoveryAbort === controller) this.discoveryAbort = undefined;
    }
  }

  /**
   * The Client ID whose private channel this session listens to, or `undefined` until
   * {@link connect} when it was neither passed nor set in `DEAPI_CLIENT_ID`.
   */
  get clientId(): string | undefined {
    return this.resolvedClientId;
  }

  /**
   * Connection state: `idle`, `connecting`, `connected`, `reconnecting`, `closed` or `failed`.
   * Pass `onStateChange` in the options to be notified of every transition.
   */
  get state(): RealtimeState {
    return this.engine.state;
  }

  /**
   * The most recent connection error, or `undefined`: the fatal error once `state` is `failed`
   * (e.g. a {@link RealtimeError} with `closeCode`), otherwise the last transient failure (kept
   * after the connection recovers). Messages never contain the API key or the client ID; channel
   * names are shown as `private-client.***`.
   */
  get lastError(): Error | undefined {
    return this.engine.lastError;
  }

  /** True while the channel subscription is live (false while reconnecting or after close). */
  get connected(): boolean {
    return this.engine.connected;
  }

  /**
   * Open the connection and subscribe. Throws {@link RealtimeError} if that fails (or the API's
   * error, e.g. {@link AuthenticationError}, when the channel authorization is refused).
   * Resolves to this session, so `await using rt = await client.realtime().connect()` works.
   *
   * Connection settings that were not supplied are fetched first from `GET /websocket` (see
   * {@link DeapiClient.websocketConfig}); reconnects reuse them, and the client caches the response
   * for its other sessions (5 minutes). A failed discovery request throws
   * the API's error (e.g. {@link AuthenticationError}) and leaves the session `idle`, so `connect()`
   * can be retried; an unusable response throws {@link RealtimeError}.
   */
  async connect(): Promise<this> {
    if (!this.engine.configured) {
      this.engine.checkStartable();
      await this.discover();
    }
    await this.engine.start();
    return this;
  }

  /**
   * Close the connection (or stop waiting for a pending discovery). Pending {@link wait} calls and
   * {@link events} iterators stop. Idempotent.
   */
  async close(): Promise<void> {
    const onClose = this.onClose;
    this.onClose = undefined;
    onClose?.();
    this.discoveryAbort?.abort();
    await this.engine.close();
  }

  /** `await using` support: closes the session. */
  async [asyncDisposeSymbol](): Promise<void> {
    await this.close();
  }

  private async authorize(socketId: string, channel: string, signal: AbortSignal): Promise<string> {
    const resp = await this.http.post(this.authUrl, { json: { socket_id: socketId, channel_name: channel }, signal });
    return authSignature(resp);
  }

  /**
   * Wait for a job to finish and return its final {@link JobResult}.
   *
   * Status events from the socket drive `onProgress` and completion; the returned result always
   * comes from the job status endpoint (fresh `result_url`, all fields). Failed jobs are usually
   * not announced over the socket, so the status is also checked over HTTP right away, every
   * `pollInterval` ms, after each reconnect and as soon as the socket reports `done` or `error`.
   * A failed job is returned with `status === 'error'`, like {@link Job.wait}.
   *
   * Throws {@link JobTimeoutError} after `maxWait` ms, and {@link RealtimeError} when the session
   * is closed or fails for good while waiting.
   */
  async wait(job: JobRef, options: RealtimeWaitOptions = {}): Promise<JobResult> {
    const { onProgress, maxWait = 300_000, pollInterval = 10_000, signal } = options;
    checkPositive('maxWait', maxWait);
    checkPositive('pollInterval', pollInterval);
    this.engine.requireStarted();
    const requestId = requestIdOf(job);
    const handle = new Job(requestId, this.http, this.http.resolveEndpoint('request_status'));
    const statusOptions = signal ? { signal } : {};
    const inbox = new Inbox<SinkItem>();
    const sinkId = this.engine.addSink(requestId, inbox.put);
    try {
      const deadline = performance.now() + maxWait;
      let result = await handle.status(statusOptions);
      if (isTerminal(result.status)) return result;
      let nextCheck = performance.now() + pollInterval;
      let doneSeen = false; // the socket reported done/error; confirm over HTTP until the endpoint agrees
      for (;;) {
        const now = performance.now();
        if (now >= deadline) throw timeoutError(requestId, maxWait);
        const item = await inbox.get(Math.min(nextCheck, deadline) - now, signal);
        if (item instanceof Closed) raiseClosed(item);
        if (item !== undefined && item !== RECONNECTED) {
          if (onProgress) {
            const outcome = onProgress(item);
            if (outcome && typeof (outcome as PromiseLike<unknown>).then === 'function') await outcome;
          }
          if (!isTerminal(item.status)) continue;
          doneSeen = true;
          nextCheck = Math.min(nextCheck, performance.now());
        }
        if (item === undefined || item === RECONNECTED || performance.now() >= nextCheck) {
          result = await handle.status(statusOptions);
          if (isTerminal(result.status)) return result;
          nextCheck = performance.now() + (doneSeen ? this.confirmInterval : pollInterval);
        }
      }
    } finally {
      this.engine.removeSink(sinkId);
    }
  }

  /**
   * Iterate over status events of every job on the channel, as they arrive.
   *
   * Only events received after iteration starts are yielded; the iterator ends when the session is
   * closed and throws if the connection fails for good. Events sent while the connection was down
   * are not replayed. Leaving the loop (`break`) unregisters the listener.
   *
   * @example
   * for await (const event of rt.events()) console.log(event.request_id, event.status, event.progress);
   */
  async *events(options: RealtimeEventsOptions = {}): AsyncGenerator<JobStatusEvent, void, undefined> {
    const { signal } = options;
    this.engine.requireStarted();
    const inbox = new Inbox<SinkItem>();
    const sinkId = this.engine.addSink(null, inbox.put);
    try {
      for (;;) {
        const item = await inbox.get(undefined, signal);
        if (item instanceof Closed) {
          if (item.error !== undefined) throw item.error;
          return;
        }
        if (item !== undefined && item !== RECONNECTED) yield item;
      }
    } finally {
      this.engine.removeSink(sinkId);
    }
  }

  toString(): string {
    return `Realtime(clientId=${JSON.stringify(this.clientId)}, state=${this.state})`;
  }

  /** Keeps `console.log(rt)` short and free of the client's API key. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString();
  }
}
