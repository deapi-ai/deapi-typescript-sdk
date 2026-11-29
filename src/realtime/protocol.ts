/**
 * Pusher Channels protocol (version 7) helpers. Pure functions, no I/O.
 *
 * deAPI publishes job status updates over a Pusher-compatible WebSocket server.
 * Reference: https://pusher.com/docs/channels/library_auth_reference/pusher-websockets-protocol/
 *
 * @internal
 * @module
 */

import { isPlainObject } from '../utils.js';

export const PROTOCOL_VERSION = 7;
/** Library name sent in the connection URL (`client=` query parameter). */
export const CLIENT_NAME = 'deapi-ts';

export const BROADCASTING_AUTH_PATH = '/broadcasting/auth';

/**
 * Production WebSocket server and its public Pusher app key (not a secret: every client sends it in
 * the connection URL). Used only when `GET /websocket` is not available (404) and the client talks
 * to the production API; discovered or explicit settings always win.
 */
export const DEFAULT_WS_URL = 'wss://soketi.deapi.ai';
export const DEFAULT_APP_KEY = 'depin-api-prod-key';

export const STATUS_EVENT = 'request.status.updated';
export const CLIENT_CHANNEL_PREFIX = 'private-client.';

export const CONNECTION_ESTABLISHED = 'pusher:connection_established';
export const ERROR = 'pusher:error';
export const PING = 'pusher:ping';
export const PONG = 'pusher:pong';
export const SUBSCRIBE = 'pusher:subscribe';
export const SUBSCRIPTION_SUCCEEDED = 'pusher_internal:subscription_succeeded';
export const SUBSCRIPTION_ERROR = 'pusher:subscription_error';

/** One decoded protocol frame. `data` is already JSON-decoded when possible. */
export interface Message {
  event: string;
  data?: unknown;
  channel?: string | null;
}

/** What a client must do after the server closes the connection. */
export const CloseAction = {
  /** Do not reconnect with the same parameters. */
  FATAL: 'fatal',
  /** Reconnect after a delay. */
  BACKOFF: 'backoff',
  /** Reconnect immediately. */
  RECONNECT: 'reconnect',
} as const;
export type CloseAction = (typeof CloseAction)[keyof typeof CloseAction];

/** `encodeURIComponent` that also escapes `!'()*` (like Python's `quote(..., safe='')`). */
function quoteStrict(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Throw unless `wsUrl` is a `ws://` or `wss://` URL. */
export function checkWsUrl(wsUrl: string): void {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(wsUrl);
  const scheme = match?.[1]?.toLowerCase();
  if (!match || (scheme !== 'ws' && scheme !== 'wss') || !match[2]) {
    throw new Error(`wsUrl must be a ws:// or wss:// URL, got ${JSON.stringify(wsUrl)}`);
  }
}

/** Build the connection URL: `{wsUrl}/app/{appKey}?protocol=7&client=...&version=...`. */
export function buildUrl(wsUrl: string, appKey: string, clientVersion: string): string {
  checkWsUrl(wsUrl);
  if (!appKey) throw new Error('appKey must not be empty');
  const query = new URLSearchParams({
    protocol: String(PROTOCOL_VERSION),
    client: CLIENT_NAME,
    version: clientVersion,
  }).toString();
  return `${wsUrl.replace(/\/+$/, '')}/app/${quoteStrict(appKey)}?${query}`;
}

/** Name of the private channel that carries a client's job updates. */
export function channelFor(clientId: string): string {
  return `${CLIENT_CHANNEL_PREFIX}${clientId}`;
}

/** A frame as delivered by a WebSocket implementation: text, or binary data holding UTF-8 text. */
export type Frame = string | ArrayBuffer | ArrayBufferView;

function frameText(frame: Frame): string | undefined {
  if (typeof frame === 'string') return frame;
  try {
    if (frame instanceof ArrayBuffer) return new TextDecoder().decode(frame);
    if (ArrayBuffer.isView(frame)) return new TextDecoder().decode(frame);
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Decode a text frame. Returns `undefined` for anything that is not a protocol message.
 *
 * The server JSON-encodes `data` a second time for most events, so a string `data` is decoded
 * again when it holds JSON and kept as-is otherwise.
 */
export function decode(frame: Frame): Message | undefined {
  const text = frameText(frame);
  if (text === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(raw) || typeof raw.event !== 'string') return undefined;
  let data = raw.data === undefined ? null : raw.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      // not JSON: keep the string
    }
  }
  const channel = typeof raw.channel === 'string' ? raw.channel : null;
  return { event: raw.event, data, channel };
}

/** Encode an outgoing frame (compact JSON). */
export function encode(event: string, data: Record<string, unknown>): string {
  return JSON.stringify({ event, data });
}

export function subscribeFrame(channel: string, auth: string): string {
  return encode(SUBSCRIBE, { channel, auth });
}

export const PING_FRAME = encode(PING, {});
export const PONG_FRAME = encode(PONG, {});

/**
 * Map a WebSocket close code to the reconnect policy of the Pusher protocol.
 *
 * 4000-4099: the server refuses this connection (bad app key, over quota, ...).
 * 4100-4199: try again after backing off. 4200-4299: reconnect right away.
 * Anything else (network loss, server restart, ...) is retried with backoff.
 */
export function closeAction(code: number | null | undefined): CloseAction {
  if (code != null && code >= 4000 && code <= 4099) return CloseAction.FATAL;
  if (code != null && code >= 4200 && code <= 4299) return CloseAction.RECONNECT;
  return CloseAction.BACKOFF;
}

/** Extract the numeric `code` from a `pusher:error` payload. */
export function errorCode(data: unknown): number | undefined {
  if (isPlainObject(data)) {
    const code = data.code;
    if (typeof code === 'number' && Number.isInteger(code)) return code;
  }
  return undefined;
}

/** Best human-readable message from a `pusher:error` / `pusher:subscription_error` payload. */
export function errorText(data: unknown): string {
  if (isPlainObject(data)) {
    for (const key of ['message', 'error', 'type']) {
      const value = data[key];
      if (typeof value === 'string' && value) return value;
    }
  }
  if (typeof data === 'string' && data) return data;
  return 'no details';
}

export interface BackoffOptions {
  /** Smallest delay, in ms. Default 1000. */
  base?: number;
  /** Largest delay, in ms. Default 30 000. */
  cap?: number;
  /** Random source in [0, 1). Default `Math.random`. */
  rand?: () => number;
}

/**
 * Exponential backoff with jitter, in **milliseconds**: `base * 2**attempt` capped at `cap`,
 * scaled into [50%, 100%].
 *
 * Never below `base` (the protocol asks for at least one second between attempts after a
 * backoff close code).
 */
export function backoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const { base = 1000, cap = 30_000, rand = Math.random } = options;
  const ceiling = Math.min(cap, base * 2 ** Math.max(attempt, 0));
  return Math.max(base, ceiling * (0.5 + rand() / 2));
}
