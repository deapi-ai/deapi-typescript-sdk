/** `ModelCardCache` (a catalogue cache shared by many clients) and `models.cachedList()` / `cachedGet()`. */
import { describe, expect, it } from 'vitest';
import { AuthenticationError, DeapiClient, ModelCardCache, NetworkError } from '../src/index.js';
import { MockFetch, TEST_BASE_URL, captureLogger, type MockResponse, type RecordedRequest } from './helpers.js';

const FLUX = { slug: 'Flux1schnell', name: 'Flux', inference_types: ['txt2img'], info: { defaults: { steps: 4, width: 768, height: 768 } } };
const LTX = { slug: 'Ltx', name: 'LTX', inference_types: ['txt2video'], info: { defaults: { width: 512, height: 512, frames: 97, fps: 24 } } };

/** A catalogue endpoint that serves `models` to every key and records which key asked. */
function catalogueMock(models: unknown[] = [FLUX, LTX]): { mock: MockFetch; keys: string[] } {
  const keys: string[] = [];
  const mock = new MockFetch()
    .on('GET', 'models', (req: RecordedRequest): MockResponse => {
      keys.push(req.headers.get('authorization') ?? '');
      return { json: { data: models, meta: { current_page: 1, last_page: 1 } } };
    })
    .on('POST', /.*/, { json: { data: { request_id: 'r1' } } });
  return { mock, keys };
}

function clientFor(mock: MockFetch, apiKey: string, cache: ModelCardCache | undefined, extra: Record<string, unknown> = {}): DeapiClient {
  const client = new DeapiClient({
    apiKey,
    baseUrl: TEST_BASE_URL,
    fetch: mock.fetch,
    fillModelDefaults: true,
    logger: { warn: () => {}, debug: () => {} },
    modelCache: cache,
    ...extra,
  });
  client.http.sleep = async () => {};
  return client;
}

describe('ModelCardCache shared by many clients', () => {
  it('10 clients of one key fetch the catalogue once', async () => {
    const { mock } = catalogueMock();
    const cache = new ModelCardCache();
    const clients = Array.from({ length: 10 }, () => clientFor(mock, 'key-a', cache));
    await Promise.all(clients.map((c) => c.images.generate({ prompt: 'p', model: 'Flux1schnell' })));
    expect(mock.callsTo('models', 'GET')).toHaveLength(1);
    for (const post of mock.callsTo('images/generations', 'POST')) expect(post.json).toMatchObject({ width: 768, steps: 4 });
    expect(cache.size).toBe(1);
  });

  it('keeps one catalogue per API key (accounts can see different models)', async () => {
    const { mock, keys } = catalogueMock();
    const cache = new ModelCardCache();
    await clientFor(mock, 'key-a', cache).models.cachedList();
    await clientFor(mock, 'key-b', cache).models.cachedList();
    await clientFor(mock, 'key-a', cache).models.cachedList();
    expect(keys).toEqual(['Bearer key-a', 'Bearer key-b']);
    expect(cache.size).toBe(2);
  });

  it('the same key on another baseUrl is another catalogue', async () => {
    const { mock } = catalogueMock();
    const cache = new ModelCardCache();
    await clientFor(mock, 'key-a', cache).models.cachedList();
    await clientFor(mock, 'key-a', cache, { baseUrl: 'https://other.example.test' }).models.cachedList();
    expect(mock.callsTo('models', 'GET').map((c) => c.url.host)).toEqual(['api.example.test', 'other.example.test']);
  });

  it('modelCacheKey shares one catalogue between keys of an account', async () => {
    const { mock, keys } = catalogueMock();
    const cache = new ModelCardCache();
    await clientFor(mock, 'key-a', cache, { modelCacheKey: 'account-1' }).models.cachedList();
    await clientFor(mock, 'key-b', cache, { modelCacheKey: 'account-1' }).models.cachedList();
    await clientFor(mock, 'key-b', cache).models.cachedList(); // no modelCacheKey: its own catalogue
    expect(keys).toEqual(['Bearer key-a', 'Bearer key-b']);
  });

  it('stores keys only as HMACs, never as given', async () => {
    const { mock } = catalogueMock();
    const cache = new ModelCardCache();
    await clientFor(mock, 'sk-dp-secret-value', cache, {}).models.cachedList();
    await clientFor(mock, 'key-b', cache, { modelCacheKey: 'account-xyz' }).models.cachedList();
    const internals = cache as unknown as { entries: Map<string, unknown>; unconfirmed: Map<string, unknown> };
    const stored = [...internals.entries.keys(), ...internals.unconfirmed.keys()];
    expect(stored).toHaveLength(2);
    for (const key of stored) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      expect(key).not.toContain('secret');
      expect(key).not.toContain('account');
    }
    expect(String(cache)).toBe('ModelCardCache(ttl=300000, catalogues=2)');
  });

  it('evicts the least recently used catalogue beyond maxEntries', async () => {
    const { mock, keys } = catalogueMock();
    const cache = new ModelCardCache({ maxEntries: 2 });
    for (const key of ['a', 'b', 'a', 'c', 'a', 'b']) await clientFor(mock, key, cache).models.cachedList();
    // 'b' was evicted by 'c' (least recently used), so it is fetched again; 'a' never is.
    expect(keys).toEqual(['Bearer a', 'Bearer b', 'Bearer c', 'Bearer b']);
    expect(cache.size).toBe(2);
  });

  it('keys that never loaded are held apart and cannot evict loaded catalogues', async () => {
    const mock = new MockFetch().on('GET', 'models', (req: RecordedRequest): MockResponse =>
      req.headers.get('authorization') === 'Bearer good'
        ? { json: { data: [FLUX], meta: { last_page: 1 } } }
        : { status: 401, json: { message: 'Unauthenticated.' } },
    );
    const cache = new ModelCardCache({ maxEntries: 1, maxUnconfirmed: 2 });
    await clientFor(mock, 'good', cache).models.cachedList();
    for (const bad of ['x1', 'x2', 'x3']) {
      await expect(clientFor(mock, bad, cache).models.cachedList()).rejects.toBeInstanceOf(AuthenticationError);
    }
    await clientFor(mock, 'good', cache).models.cachedList();
    expect(mock.calls.filter((c) => c.headers.get('authorization') === 'Bearer good')).toHaveLength(1);
    expect(cache.size).toBe(1);
  });

  it('clear() forgets every catalogue', async () => {
    const { mock } = catalogueMock();
    const cache = new ModelCardCache();
    await clientFor(mock, 'a', cache).models.cachedList();
    cache.clear();
    expect(cache.size).toBe(0);
    await clientFor(mock, 'a', cache).models.cachedList();
    expect(mock.callsTo('models', 'GET')).toHaveLength(2);
  });

  it('ttl: a catalogue older than it is fetched again', async () => {
    const { mock } = catalogueMock();
    const cache = new ModelCardCache({ ttl: 0 });
    const client = clientFor(mock, 'a', cache);
    await client.models.cachedList();
    await client.models.cachedList();
    expect(mock.callsTo('models', 'GET')).toHaveLength(2);
  });

  it('checks its options', () => {
    expect(() => new ModelCardCache({ ttl: -1 })).toThrow(/ttl/);
    expect(() => new ModelCardCache({ missCooldown: Number.NaN })).toThrow(/missCooldown/);
    expect(() => new ModelCardCache({ maxEntries: 0 })).toThrow(/maxEntries/);
    expect(() => new ModelCardCache({ maxUnconfirmed: 1.5 })).toThrow(/maxUnconfirmed/);
    const { mock } = catalogueMock();
    expect(() => clientFor(mock, 'a', {} as ModelCardCache)).toThrow(TypeError);
    expect(() => clientFor(mock, 'a', new ModelCardCache(), { modelCacheKey: '' })).toThrow(/modelCacheKey/);
  });

  it('withOptions() keeps the shared cache', async () => {
    const { mock } = catalogueMock();
    const cache = new ModelCardCache();
    const parent = clientFor(mock, 'a', cache);
    await parent.models.cachedList();
    await parent.withOptions({ apiKey: 'a', timeout: 5000 }).models.cachedList();
    await clientFor(mock, 'a', cache).models.cachedList();
    expect(mock.callsTo('models', 'GET')).toHaveLength(1);
  });
});

describe('models.cachedList() / cachedGet()', () => {
  it('make no request while the catalogue is fresh (also with fillModelDefaults off)', async () => {
    const { mock } = catalogueMock();
    const client = clientFor(mock, 'a', undefined, { fillModelDefaults: false });
    const models = await client.models.cachedList();
    expect(models.map((m) => m.slug)).toEqual(['Flux1schnell', 'Ltx']);
    expect(models[0]!.defaults).toEqual({ steps: 4, width: 768, height: 768 });
    expect((await client.models.cachedGet('Ltx'))?.name).toBe('LTX');
    expect(mock.callsTo('models', 'GET')).toHaveLength(1);
  });

  it('share the catalogue that card defaults use', async () => {
    const { mock } = catalogueMock();
    const client = clientFor(mock, 'a', undefined);
    await client.images.generate({ prompt: 'p', model: 'Flux1schnell' });
    await client.models.cachedList();
    expect(mock.callsTo('models', 'GET')).toHaveLength(1);
  });

  it('cachedGet() of a missing slug refetches the catalogue (after missCooldown), finding a new model', async () => {
    let served: unknown[] = [FLUX];
    const mock = new MockFetch().on('GET', 'models', () => ({ json: { data: served, meta: { last_page: 1 } } }));
    const client = clientFor(mock, 'a', new ModelCardCache({ missCooldown: 0 }));
    expect(await client.models.cachedGet('Ltx')).toBeUndefined();
    served = [FLUX, LTX]; // the account gained a model
    expect((await client.models.cachedGet('Ltx'))?.slug).toBe('Ltx');
    expect(mock.callsTo('models', 'GET')).toHaveLength(2);
  });

  it('list what the API listed; an entry without a string slug is left out', async () => {
    const { warnings, logger } = captureLogger();
    const { mock } = catalogueMock([FLUX, { slug: 'Odd', name: 'Odd', info: 'x' }, { slug: 5 }]);
    const client = clientFor(mock, 'a', undefined, { logger });
    const slugs = (await client.models.cachedList()).map((m) => m.slug);
    expect(slugs).toEqual(['Flux1schnell', 'Odd']);
    expect(warnings).toEqual([]);
  });

  it('throw the fetch error when no catalogue could be loaded: a fresh copy per caller, without its cause', async () => {
    const mock = new MockFetch().on('GET', 'models', { status: 401, json: { message: 'Invalid key', code: 'invalid_key' } });
    const cache = new ModelCardCache();
    const a = clientFor(mock, 'bad', cache);
    const b = clientFor(mock, 'bad', cache);
    const first = (await a.models.cachedList().catch((e: unknown) => e)) as AuthenticationError;
    const second = (await b.models.cachedGet('Flux1schnell').catch((e: unknown) => e)) as AuthenticationError;
    expect(first).toBeInstanceOf(AuthenticationError);
    expect(second).toBeInstanceOf(AuthenticationError);
    expect(first).not.toBe(second);
    expect(first.message).toBe('Invalid key');
    expect(first.code).toBe('invalid_key');
    expect(first.statusCode).toBe(401);
    expect(first.body).toEqual(second.body);
    expect(first.body).not.toBe(second.body);
    expect(first.cause).toBeUndefined();
    expect(first.stack).toBe('AuthenticationError: Invalid key');
    expect(mock.callsTo('models', 'GET')).toHaveLength(1); // inside the retry cooldown: not fetched again
  });

  it('a network failure is thrown as a NetworkError without the underlying cause', async () => {
    const mock = new MockFetch().on('GET', 'models', new TypeError('fetch failed'));
    const client = clientFor(mock, 'a', undefined);
    const err = (await client.models.cachedList().catch((e: unknown) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.cause).toBeUndefined();
  });

  it('a stale catalogue is served when a refresh fails', async () => {
    const mock = new MockFetch().on('GET', 'models', { json: { data: [FLUX], meta: { last_page: 1 } } }, { status: 500, json: { message: 'down' } });
    const client = clientFor(mock, 'a', new ModelCardCache({ ttl: 0 }));
    await client.models.cachedList();
    expect((await client.models.cachedList()).map((m) => m.slug)).toEqual(['Flux1schnell']);
  });
});
