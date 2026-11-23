/**
 * Parsing of `GET /websocket` (realtime connection parameters). Pure functions, no I/O.
 *
 * @module
 */

import { RealtimeError } from '../errors.js';
import type { HttpClient } from '../http.js';
import { websocketUrl, type WebSocketConfig, type WebSocketConnection } from '../types/websocket.js';
import { isPlainObject, toNumber, unwrapData } from '../utils.js';
import * as protocol from './protocol.js';

const HINT =
  'set clientId, wsUrl and appKey (or DEAPI_CLIENT_ID, DEAPI_WS_URL, DEAPI_WS_APP_KEY) to skip discovery';

const TRUE_WORDS = new Set(['1', 'true', 't', 'yes', 'y', 'on']);
const FALSE_WORDS = new Set(['0', 'false', 'f', 'no', 'n', 'off']);

function asBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === 0) return value === 1;
  if (typeof value === 'string') {
    const word = value.trim().toLowerCase();
    if (TRUE_WORDS.has(word)) return true;
    if (FALSE_WORDS.has(word)) return false;
  }
  return undefined;
}

function asInt(value: unknown): number | undefined {
  if (typeof value === 'boolean') return undefined;
  const n = toNumber(value);
  return n !== undefined && Number.isInteger(n) ? n : undefined;
}

/**
 * Validate a `GET /websocket` body (wrapped in `{ data }` or not) and return it as a
 * {@link WebSocketConfig}. Throws {@link RealtimeError} when it is unusable: missing or mistyped
 * fields, a protocol other than `pusher`, an unexpected event name or an `auth_endpoint` that is
 * not an absolute `http(s)://` URL.
 */
export function parseWebSocketConfig(resp: unknown): WebSocketConfig {
  const data = unwrapData(resp);
  const invalid = new Set<string>();
  const str = (obj: Record<string, unknown>, key: string, loc: string): string => {
    const value = obj[key];
    if (typeof value === 'string') return value;
    invalid.add(loc);
    return '';
  };

  let config: WebSocketConfig | undefined;
  if (!isPlainObject(data)) {
    invalid.add('response');
  } else {
    const clientId = str(data, 'client_id', 'client_id');
    const channel = str(data, 'channel', 'channel');
    const event = str(data, 'event', 'event');
    let authEndpoint: string | null = null;
    if (data.auth_endpoint !== undefined && data.auth_endpoint !== null) {
      if (typeof data.auth_endpoint === 'string') authEndpoint = data.auth_endpoint;
      else invalid.add('auth_endpoint');
    }
    let connection: WebSocketConnection | undefined;
    const conn = data.connection;
    if (!isPlainObject(conn)) {
      invalid.add('connection');
    } else {
      const port = asInt(conn.port);
      if (port === undefined) invalid.add('connection.port');
      const tls = asBool(conn.tls);
      if (tls === undefined) invalid.add('connection.tls');
      const host = str(conn, 'host', 'connection.host');
      connection = {
        ...conn,
        protocol: str(conn, 'protocol', 'connection.protocol'),
        key: str(conn, 'key', 'connection.key'),
        host,
        port: port ?? 0,
        tls: tls ?? false,
        url: '',
      };
      connection.url = websocketUrl(connection);
    }
    if (connection !== undefined) {
      config = { ...data, client_id: clientId, channel, event, auth_endpoint: authEndpoint, connection };
    }
  }
  if (invalid.size > 0 || config === undefined) {
    const fields = [...invalid].sort().join(', ');
    throw new RealtimeError(`Unexpected response from the WebSocket discovery endpoint (invalid: ${fields}).`);
  }

  const conn = config.connection;
  if (conn.protocol !== 'pusher') {
    throw new RealtimeError(
      `Unsupported WebSocket protocol ${JSON.stringify(conn.protocol)}; this SDK speaks 'pusher'. ` +
        `Upgrade the SDK or ${HINT}.`,
    );
  }
  if (!(config.client_id.trim() && config.channel && conn.key && conn.host)) {
    throw new RealtimeError('The WebSocket discovery response is missing client_id, channel, key or host.');
  }
  if (config.event !== protocol.STATUS_EVENT) {
    throw new RealtimeError(
      `The server announces status updates as event ${JSON.stringify(config.event)}, but this SDK handles ` +
        `${JSON.stringify(protocol.STATUS_EVENT)}. Upgrade the SDK.`,
    );
  }
  if (config.auth_endpoint !== null && !isHttpUrl(config.auth_endpoint)) {
    // The value is not echoed: it receives the API key, so it may carry credentials.
    throw new RealtimeError('The WebSocket discovery response has an invalid auth_endpoint (not an http(s) URL).');
  }
  return config;
}

/**
 * Refuse a discovered `auth_endpoint` the API key must not be sent to. It receives
 * `Authorization: Bearer <key>` on every (re)connect, so it must be `https://`, or else on exactly
 * the origin of the client's `baseUrl` (e.g. a local `http://` development server). This means a
 * plain `http://` endpoint is never accepted for an `https://` API. An explicit `authUrl` /
 * `DEAPI_WS_AUTH_URL` is the caller's choice and is not checked here. The value is not echoed.
 */
export function checkDiscoveredAuthEndpoint(endpoint: string, baseUrl: string): void {
  const url = new URL(endpoint);
  if (url.protocol === 'https:') return;
  let base: URL | undefined;
  try {
    base = new URL(baseUrl);
  } catch {
    base = undefined;
  }
  if (base !== undefined && url.origin === base.origin) return;
  const why =
    base?.protocol === 'https:'
      ? 'is plain http:// while the API is https://'
      : 'is plain http:// on another origin than the API';
  throw new RealtimeError(
    `The WebSocket discovery response has an auth_endpoint that ${why}; the API key is not sent there. ` +
      'Pass authUrl (or DEAPI_WS_AUTH_URL) to choose the authorization endpoint explicitly.',
  );
}

/** How long a discovered `GET /websocket` response is reused by new realtime sessions (ms). */
export const DISCOVERY_TTL_MS = 300_000;

/**
 * The `GET /websocket` response of one HTTP client (and the clients made from it with
 * `withOptions()`), shared by its realtime sessions for {@link DISCOVERY_TTL_MS}. Concurrent
 * callers share one request; a failed request is not cached. @internal
 */
export class WebSocketDiscoveryCache {
  private pending: Promise<WebSocketConfig> | undefined;
  private fetchedAt = 0;
  now: () => number = () => Date.now();

  get(http: HttpClient): Promise<WebSocketConfig> {
    if (this.pending !== undefined && this.now() - this.fetchedAt < DISCOVERY_TTL_MS) return this.pending;
    this.fetchedAt = this.now();
    const pending = http.get(http.resolveEndpoint('websocket')).then(parseWebSocketConfig);
    this.pending = pending;
    pending.catch(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    return pending;
  }
}

/** The discovery cache attached to an HTTP client (created on first use). @internal */
export function discoveryCache(http: HttpClient): WebSocketDiscoveryCache {
  if (!(http.websocketDiscovery instanceof WebSocketDiscoveryCache)) {
    http.websocketDiscovery = new WebSocketDiscoveryCache();
  }
  return http.websocketDiscovery as WebSocketDiscoveryCache;
}

function isHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.host !== '';
}
