import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { DeapiClient } from '../src/index.js';
import { cardCache } from '../src/cards.js';
import { discoveryCache } from '../src/realtime/discovery.js';
import { FakePusherServer, sign } from './fake-pusher.js';
import { MockFetch, TEST_API_KEY, TEST_BASE_URL, makeClient, submitted, type RecordedRequest } from './helpers.js';

const FLUX = { slug: 'Flux1schnell', info: { defaults: { steps: 4, width: 768, height: 768 } } };
const catalogue = { json: { data: [FLUX], meta: { current_page: 1, last_page: 1 } } };
const silent = { warn: () => {}, debug: () => {} };

const clients: DeapiClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

function setup(): { mock: MockFetch; parent: DeapiClient } {
  const mock = new MockFetch();
  mock.on('GET', 'models', catalogue).on('POST', 'images/generations', submitted());
  const parent = makeClient(mock, { fillModelDefaults: true, timeout: 5000, defaultHeaders: { 'X-Team': 'a' } });
  clients.push(parent);
  return { mock, parent };
}

/** A fetch that records the requests it sees and forwards them to `mock`. */
function recorder(mock: MockFetch): { fetch: typeof mock.fetch; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: (input, init) => {
      urls.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname);
      return mock.fetch(input, init);
    },
  };
}

const generate = (c: DeapiClient) => c.images.generate({ prompt: 'a lighthouse', model: 'Flux1schnell' });
const modelCalls = (mock: MockFetch): RecordedRequest[] => mock.callsTo('/api/v2/models', 'GET');

describe('client.withOptions()', () => {
  it('merges the overrides over the parent options', async () => {
    const { mock, parent } = setup();
    const rec = recorder(mock);
    const child = parent.withOptions({ fetch: rec.fetch, timeout: 1234 });
    clients.push(child);
    expect(child).toBeInstanceOf(DeapiClient);
    expect(child).not.toBe(parent);
    expect(child.config.timeout).toBe(1234);
    expect(child.config.apiKey).toBe(TEST_API_KEY);
    expect(child.config.baseUrl).toBe(TEST_BASE_URL);
    expect(child.config.fillModelDefaults).toBe(true);
    expect(child.config.defaultHeaders).toEqual({ 'X-Team': 'a' });
    await generate(child);
    expect(rec.urls).toContain('/api/v2/images/generations');
    expect(mock.last.headers.get('x-team')).toBe('a');
    expect(mock.last.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
  });

  it('leaves the parent unchanged', async () => {
    const { mock, parent } = setup();
    const rec = recorder(mock);
    const child = parent.withOptions({ fetch: rec.fetch, timeout: 1234, defaultHeaders: { 'X-Team': 'b' } });
    clients.push(child);
    await generate(parent);
    expect(parent.config.timeout).toBe(5000);
    expect(parent.config.defaultHeaders).toEqual({ 'X-Team': 'a' });
    expect(rec.urls).toEqual([]); // the parent still uses its own fetch
    expect(mock.last.headers.get('x-team')).toBe('a');
    expect(child.config.defaultHeaders).toEqual({ 'X-Team': 'b' });
  });

  it('an undefined override inherits the parent value', () => {
    const { parent } = setup();
    const child = parent.withOptions({ timeout: undefined, apiKey: undefined });
    clients.push(child);
    expect(child.config.timeout).toBe(5000);
    expect(child.config.apiKey).toBe(TEST_API_KEY);
  });

  it('inherits the resolved API key, not the environment', () => {
    const saved = process.env.DEAPI_API_KEY;
    process.env.DEAPI_API_KEY = 'env-key-1';
    try {
      const parent = new DeapiClient({ baseUrl: TEST_BASE_URL, fetch: new MockFetch().fetch, logger: silent });
      clients.push(parent);
      process.env.DEAPI_API_KEY = 'env-key-2';
      const child = parent.withOptions({});
      clients.push(child);
      expect(child.config.apiKey).toBe('env-key-1');
    } finally {
      if (saved === undefined) delete process.env.DEAPI_API_KEY;
      else process.env.DEAPI_API_KEY = saved;
    }
  });

  it('shares the model-card catalogue cache: no repeated GET /models', async () => {
    const { mock, parent } = setup();
    await generate(parent);
    expect(modelCalls(mock)).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      const rec = recorder(mock);
      const child = parent.withOptions({ fetch: rec.fetch });
      clients.push(child);
      await generate(child);
      expect(rec.urls).toEqual(['/api/v2/images/generations']);
      expect(mock.last.json.steps).toBe(4); // defaults still applied from the shared cache
    }
    expect(modelCalls(mock)).toHaveLength(1);
    expect(cardCache(parent.withOptions({}).http)).toBe(cardCache(parent.http));
  });

  it('a child that loads the catalogue first fills the parent cache too', async () => {
    const { mock, parent } = setup();
    const child = parent.withOptions({ timeout: 1000 });
    clients.push(child);
    await generate(child);
    await generate(parent);
    expect(modelCalls(mock)).toHaveLength(1);
  });

  it.each([
    ['apiKey', { apiKey: 'other-key' }],
    ['baseUrl', { baseUrl: 'https://other.example.test' }],
  ])('does not share the caches when %s changes', async (_name, override) => {
    const { mock, parent } = setup();
    await generate(parent);
    const child = parent.withOptions(override);
    clients.push(child);
    expect(cardCache(child.http)).not.toBe(cardCache(parent.http));
    expect(discoveryCache(child.http)).not.toBe(discoveryCache(parent.http));
    await generate(child);
    expect(modelCalls(mock)).toHaveLength(2);
    expect(mock.last.url.origin).toBe(new URL(child.config.baseUrl).origin);
    expect(mock.last.headers.get('authorization')).toBe(`Bearer ${child.config.apiKey}`);
  });

  it('shares the realtime discovery cache; sessions stay per client', async () => {
    const { mock, parent } = setup();
    const server = new FakePusherServer({ appKey: 'k' });
    try {
      mock
        .on('GET', 'websocket', {
          json: {
            data: {
              client_id: 'acct-1',
              channel: 'private-client.acct-1',
              event: 'request.status.updated',
              connection: { protocol: 'pusher', key: 'k', host: 'fake-pusher.test', port: 80, tls: false },
            },
          },
        })
        .on('POST', '/broadcasting/auth', (req) => ({
          json: { auth: sign('k', req.json.socket_id, req.json.channel_name) },
        }));
      const child = parent.withOptions({ logger: silent });
      clients.push(child);
      const a = await parent.realtime({ WebSocket: server.WebSocket }).connect();
      const b = await child.realtime({ WebSocket: server.WebSocket }).connect();
      expect(mock.callsTo('/api/v2/websocket')).toHaveLength(1);
      expect(b.clientId).toBe('acct-1');
      await child.close(); // closes the child's session only
      expect(b.connected).toBe(false);
      expect(a.connected).toBe(true);
    } finally {
      server.stop();
    }
  });

  it('does not expose the API key or the options when the client is logged', () => {
    const { parent } = setup();
    const child = parent.withOptions({ timeout: 1 });
    clients.push(child);
    for (const c of [parent, child]) {
      expect(inspect(c, { depth: 4 })).not.toContain(TEST_API_KEY);
      expect(JSON.stringify(c.config)).not.toContain(TEST_API_KEY);
      expect(Object.keys(c)).not.toContain('options');
    }
  });
});
