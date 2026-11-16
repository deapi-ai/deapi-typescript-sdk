import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeapiClient } from '../src/index.js';
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_RETRY_AFTER_MS,
  DEFAULT_TIMEOUT_MS,
  checkApiVersion,
  parseFlag,
  resolveConfig,
} from '../src/config.js';
import { MockFetch, TEST_API_KEY, TEST_BASE_URL } from './helpers.js';

const ENV = ['DEAPI_API_KEY', 'DEAPI_BASE_URL', 'DEAPI_API_VERSION', 'DEAPI_FILL_MODEL_DEFAULTS'];

beforeEach(() => {
  for (const name of ENV) vi.stubEnv(name, '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('resolveConfig', () => {
  it('uses explicit values', () => {
    const c = resolveConfig({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL });
    expect(c.apiKey).toBe(TEST_API_KEY);
    expect(c.baseUrl).toBe(TEST_BASE_URL);
  });

  it('reads the API key from DEAPI_API_KEY', () => {
    vi.stubEnv('DEAPI_API_KEY', 'env-key');
    expect(resolveConfig({ baseUrl: TEST_BASE_URL }).apiKey).toBe('env-key');
  });

  it('requires an API key', () => {
    expect(() => resolveConfig({ baseUrl: TEST_BASE_URL })).toThrow('API key is required');
  });

  it.each([[''], ['   '], [null]])(
    'an explicitly passed but empty apiKey (%j) throws and never falls back to DEAPI_API_KEY',
    (apiKey) => {
      vi.stubEnv('DEAPI_API_KEY', 'env-key');
      expect(() => resolveConfig({ apiKey: apiKey as string })).toThrow('apiKey was passed but is empty');
      expect(() => new DeapiClient({ apiKey: apiKey as string })).toThrow('never falls back');
    },
  );

  it('an omitted apiKey (undefined) still uses DEAPI_API_KEY', () => {
    vi.stubEnv('DEAPI_API_KEY', 'env-key');
    expect(resolveConfig({ apiKey: undefined }).apiKey).toBe('env-key');
  });

  it('an empty baseUrl / apiVersion counts as unset, like Python `or`', () => {
    vi.stubEnv('DEAPI_BASE_URL', 'https://env.example.com');
    const c = resolveConfig({ apiKey: TEST_API_KEY, baseUrl: '', apiVersion: '' });
    expect(c.baseUrl).toBe('https://env.example.com');
    expect(c.apiVersion).toBe('v2');
  });

  it.each([['not a url'], ['example.com'], ['ftp://example.com'], ['ws://example.com'], ['/api']])(
    'rejects an invalid baseUrl (%j)',
    (baseUrl) => {
      expect(() => resolveConfig({ apiKey: TEST_API_KEY, baseUrl })).toThrow('Invalid baseUrl');
      expect(() => new DeapiClient({ apiKey: TEST_API_KEY, baseUrl })).toThrow('Invalid baseUrl');
    },
  );

  it('rejects an invalid DEAPI_BASE_URL', () => {
    vi.stubEnv('DEAPI_BASE_URL', 'nope');
    expect(() => resolveConfig({ apiKey: TEST_API_KEY })).toThrow('Invalid baseUrl');
  });

  it.each([['http://localhost:8080'], ['https://example.com/proxy/'], [' https://example.com ']])(
    'accepts an http(s) baseUrl (%j)',
    (baseUrl) => {
      expect(resolveConfig({ apiKey: TEST_API_KEY, baseUrl }).baseUrl).toMatch(/^https?:\/\/[^ ]*[^/ ]$/);
    },
  );

  it('has the documented defaults', () => {
    const c = resolveConfig({ apiKey: TEST_API_KEY });
    expect(c.baseUrl).toBe('https://api.deapi.ai');
    expect(c.timeout).toBe(DEFAULT_TIMEOUT_MS);
    expect(c.timeout).toBe(30_000);
    expect(c.maxRetries).toBe(DEFAULT_MAX_RETRIES);
    expect(c.maxRetries).toBe(3);
    expect(c.maxRetryAfter).toBe(DEFAULT_MAX_RETRY_AFTER_MS);
    expect(c.maxRetryAfter).toBe(60_000);
    expect(c.apiVersion).toBe('v2');
    expect(c.apiPrefix).toBe('/api/v2');
    expect(c.fillModelDefaults).toBe(true);
    expect(c.userAgent).toMatch(/^deapi-sdk-ts\//);
  });

  it('accepts custom values and strips a trailing slash from baseUrl', () => {
    const c = resolveConfig({
      apiKey: TEST_API_KEY,
      baseUrl: 'https://custom.example.com/',
      timeout: 60_000,
      maxRetries: 5,
      maxRetryAfter: 45_000,
      defaultHeaders: { 'X-Test': '1' },
    });
    expect(c.baseUrl).toBe('https://custom.example.com');
    expect(c.timeout).toBe(60_000);
    expect(c.maxRetries).toBe(5);
    expect(c.maxRetryAfter).toBe(45_000);
    expect(c.defaultHeaders).toEqual({ 'X-Test': '1' });
  });

  it('reads DEAPI_BASE_URL', () => {
    vi.stubEnv('DEAPI_BASE_URL', 'https://env.example.com');
    expect(resolveConfig({ apiKey: TEST_API_KEY }).baseUrl).toBe('https://env.example.com');
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects an invalid timeout (%s)', (timeout) => {
    expect(() => resolveConfig({ apiKey: TEST_API_KEY, timeout })).toThrow('timeout');
  });

  it('is frozen', () => {
    const c = resolveConfig({ apiKey: TEST_API_KEY });
    expect(Object.isFrozen(c)).toBe(true);
  });
});

describe('api version', () => {
  it.each(['v1', 'v99', '2'])('rejects %s', (version) => {
    expect(() => new DeapiClient({ apiKey: TEST_API_KEY, apiVersion: version })).toThrow('v2 only');
  });

  it('rejects v1 from DEAPI_API_VERSION', () => {
    vi.stubEnv('DEAPI_API_KEY', 'k');
    vi.stubEnv('DEAPI_API_VERSION', 'v1');
    expect(() => new DeapiClient()).toThrow('v2 only');
    expect(() => resolveConfig()).toThrow('v2 only');
  });

  it.each([undefined, 'v2', 'V2', ' v2 '])('accepts %s', (version) => {
    const c = resolveConfig({ apiKey: TEST_API_KEY, apiVersion: version });
    expect(c.apiVersion).toBe('v2');
    expect(c.apiPrefix).toBe('/api/v2');
  });

  it('accepts V2 from the environment', () => {
    vi.stubEnv('DEAPI_API_KEY', 'k');
    vi.stubEnv('DEAPI_API_VERSION', 'V2');
    expect(resolveConfig().apiVersion).toBe('v2');
  });

  it('checkApiVersion defaults to v2', () => {
    expect(checkApiVersion(undefined)).toBe('v2');
  });
});

describe('fillModelDefaults flag', () => {
  it.each([
    [undefined, true],
    ['', true],
    ['  ', true],
    ['0', false],
    ['false', false],
    ['False', false],
    ['no', false],
    ['OFF', false],
    ['1', true],
    ['yes', true],
  ])('parseFlag(%j) -> %s', (raw, expected) => {
    expect(parseFlag(raw)).toBe(expected);
  });

  it.each(['0', 'false', 'False'])('DEAPI_FILL_MODEL_DEFAULTS=%s disables', (value) => {
    vi.stubEnv('DEAPI_FILL_MODEL_DEFAULTS', value);
    expect(resolveConfig({ apiKey: TEST_API_KEY }).fillModelDefaults).toBe(false);
  });

  it('an explicit option beats the environment', () => {
    vi.stubEnv('DEAPI_FILL_MODEL_DEFAULTS', '0');
    expect(resolveConfig({ apiKey: TEST_API_KEY, fillModelDefaults: true }).fillModelDefaults).toBe(true);
  });
});

describe('API key is not leaked', () => {
  it('is absent from inspect / JSON of the config, client and HTTP client', () => {
    const config = resolveConfig({ apiKey: TEST_API_KEY });
    expect(inspect(config)).not.toContain(TEST_API_KEY);
    expect(JSON.stringify(config)).not.toContain(TEST_API_KEY);
    expect(Object.keys(config)).not.toContain('apiKey');
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: new MockFetch().fetch });
    expect(inspect(client, { depth: 5 })).not.toContain(TEST_API_KEY);
    expect(inspect(client.http, { depth: 5 })).not.toContain(TEST_API_KEY);
    expect(String(client)).not.toContain(TEST_API_KEY);
  });

  it('is still sent as the bearer token', async () => {
    const mock = new MockFetch().on('GET', 'account/balance', { json: { data: { balance: 1 } } });
    const client = new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, fetch: mock.fetch });
    await client.balance();
    expect(mock.last.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
  });
});
