/**
 * Realtime settings discovered from `GET /websocket`, against the live API. Runs only with
 * `npm run test:integration` and only when DEAPI_API_KEY is set. FREE calls only: it reads the
 * account's WebSocket settings and opens (then closes) one connection; it never submits a job.
 * The connection test needs a global WebSocket (Node.js >= 22).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeapiClient } from '../../src/index.js';

const hasKey = Boolean(process.env.DEAPI_API_KEY?.trim());
const hasWebSocket = typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'function';
const WS_ENV = ['DEAPI_CLIENT_ID', 'DEAPI_WS_URL', 'DEAPI_WS_APP_KEY', 'DEAPI_WS_AUTH_URL'] as const;

describe.skipIf(!hasKey)('live realtime discovery (free calls only)', () => {
  const saved: Record<string, string | undefined> = {};
  let client: DeapiClient;

  beforeEach(() => {
    for (const name of WS_ENV) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    client = new DeapiClient(); // reads DEAPI_API_KEY / DEAPI_BASE_URL
  });

  afterEach(async () => {
    await client.close();
    for (const name of WS_ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('websocketConfig returns the account settings', async () => {
    const cfg = await client.websocketConfig();
    expect(cfg.client_id).toBeTruthy();
    expect(cfg.channel).toBe(`private-client.${cfg.client_id}`);
    expect(cfg.event).toBe('request.status.updated');
    expect(cfg.connection.protocol).toBe('pusher');
    expect(cfg.connection.url).toMatch(/^wss?:\/\//);
  });

  it.skipIf(!hasWebSocket)('realtime() connects with discovered settings', async () => {
    const expected = (await client.websocketConfig()).client_id;
    const rt = client.realtime({ connectTimeout: 20_000 });
    expect(rt.clientId).toBeUndefined();
    await rt.connect();
    try {
      expect(rt.connected).toBe(true);
      expect(rt.state).toBe('connected');
      expect(rt.clientId).toBe(expected.trim());
    } finally {
      await rt.close();
    }
    expect(rt.state).toBe('closed');
  });
});
