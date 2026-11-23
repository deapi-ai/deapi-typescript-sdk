/** Where to open the realtime WebSocket (the `connection` block of `GET /websocket`). */
export interface WebSocketConnection {
  /** Wire protocol of the server; `"pusher"` (the only one this SDK speaks). */
  protocol: string;
  /** Public application key of the WebSocket server (not a secret). */
  key: string;
  host: string;
  port: number;
  tls: boolean;
  /**
   * Computed by the SDK (not part of the response): `wss://host` / `ws://host`, with `:port` only
   * when it is not the scheme default (443 for TLS, 80 otherwise).
   */
  url: string;
  [key: string]: unknown;
}

/** Realtime WebSocket parameters of the calling account (`GET /websocket`). No secrets. */
export interface WebSocketConfig {
  /** The Client ID of the account (a UUID string). */
  client_id: string;
  /** Private channel that carries the account's job updates: `private-client.<client_id>`. */
  channel: string;
  /** Name of the status event: `request.status.updated`. */
  event: string;
  /** URL that authorizes the private channel, or `null` when the server does not announce one. */
  auth_endpoint: string | null;
  connection: WebSocketConnection;
  [key: string]: unknown;
}

/** `wss://host` / `ws://host`; the port is included only when it is not the scheme default. */
export function websocketUrl(connection: Pick<WebSocketConnection, 'host' | 'port' | 'tls'>): string {
  const { host, port, tls } = connection;
  const scheme = tls ? 'wss' : 'ws';
  const defaultPort = tls ? 443 : 80;
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const suffix = port === defaultPort ? '' : `:${port}`;
  return `${scheme}://${bracketed}${suffix}`;
}
