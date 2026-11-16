import type { HttpClient } from '../http.js';

// TODO(team): port from the Python SDK _realtime/ (Pusher protocol over WebSocket).
export interface RealtimeOptions {
  /** WebSocket URL. Default: DEAPI_WS_URL or the production server. */
  wsUrl?: string | undefined;
  /** Pusher app key. Default: DEAPI_WS_APP_KEY or the public production key. */
  appKey?: string | undefined;
  /** Connection timeout in ms. Default 30 000. */
  connectTimeout?: number | undefined;
}

export class Realtime {
  constructor(
    protected readonly http: HttpClient,
    readonly clientId: string | number | undefined,
    protected readonly options: RealtimeOptions = {},
  ) {}

  async close(): Promise<void> {}
}
