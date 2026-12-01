/** `client.request()`: a raw request to any endpoint, with the typed methods' auth, errors and retries. */
import { describe, expect, it } from 'vitest';
import {
  NotFoundError,
  ServerError,
  ValidationError,
  isSyncTranscriptionUnavailable,
  isWebUnavailable,
} from '../src/index.js';
import { MockFetch, TEST_API_KEY, TEST_BASE_URL, formFields, formValues, makeClient, recordSleeps } from './helpers.js';

const OK = { json: { data: { price: 0.5 } } };

describe('client.request(): what is sent', () => {
  it('sends a path relative to the API prefix, with auth, and returns the body as is', async () => {
    const mock = new MockFetch().on('POST', 'images/generations/price', OK);
    const client = makeClient(mock);
    const body = await client.request('post', 'images/generations/price', { json: { model: 'm', prompt: 'p' } });
    expect(body).toEqual({ data: { price: 0.5 } }); // not unwrapped
    expect(mock.last.method).toBe('POST');
    expect(mock.last.url.href).toBe(`${TEST_BASE_URL}/api/v2/images/generations/price`);
    expect(mock.last.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`);
    expect(mock.last.json).toEqual({ model: 'm', prompt: 'p' });
  });

  it('a leading slash is the same path; params become the query string', async () => {
    const mock = new MockFetch().on('GET', 'models', { json: { data: [] } });
    const client = makeClient(mock);
    await client.request('GET', '/models', { params: { page: 2, 'filter[tags]': 'new', skip: undefined } });
    expect(mock.last.url.pathname).toBe('/api/v2/models');
    expect(mock.last.url.search).toBe('?page=2&filter%5Btags%5D=new');
  });

  it('data alone is urlencoded; data with files is multipart (a repeated field as pairs)', async () => {
    const mock = new MockFetch().on('POST', /.*/, OK);
    const client = makeClient(mock);
    await client.request('POST', 'audio/transcriptions/sync/price', { data: { duration_seconds: 10 } });
    expect(mock.last.urlencoded?.get('duration_seconds')).toBe('10');
    await client.request('POST', 'images/edits', {
      data: { model: 'm', prompt: 'p' },
      files: [
        ['images[]', ['a.png', new Uint8Array([1]), 'image/png']],
        ['images[]', ['b.png', new Uint8Array([2])]],
      ],
    });
    expect(formFields(mock.last.form)).toEqual({ model: 'm', prompt: 'p' });
    expect(formValues(mock.last.form, 'images[]')).toHaveLength(2);
  });

  it('an empty 2xx body is {}', async () => {
    const mock = new MockFetch().on('DELETE', 'keys/5', { status: 204 });
    expect(await makeClient(mock).request('DELETE', 'keys/5')).toEqual({});
  });
});

describe('client.request(): the path stays on the API', () => {
  const refused: Array<[string, RegExp]> = [
    ['https://evil.example/api/v2/models', /not a URL/],
    ['//evil.example/models', /not a URL/],
    ['..', /'\.' or '\.\.' segments/],
    ['../../broadcasting/auth', /'\.' or '\.\.' segments/],
    ['models/./x', /'\.' or '\.\.' segments/],
    ['models/..;x/keys', /'\.' or '\.\.' segments/],
    ['%2e%2e/account', /'\.' or '\.\.' segments/],
    ['%252e%252e/account', /'\.' or '\.\.' segments/],
    ['models%2f..%2faccount', /'\.' or '\.\.' segments/],
    ['models\\..\\account', /not a URL/],
    ['models%5c..', /not a URL/],
    ['%2f%2fevil.example', /not a URL/],
    ['models?x=1', /query or fragment/],
    ['models#x', /query or fragment/],
    ['models%3Fx=1', /query or fragment/],
    ['models%23x', /query or fragment/],
    ['models\nHost: x', /control characters/],
    ['models%0d%0a', /control characters/],
    ['', /empty/],
    ['  /  ', /empty/],
  ];

  it.each(refused)('refuses %j before anything is sent', async (path, message) => {
    const mock = new MockFetch().on('*', /.*/, OK);
    const client = makeClient(mock);
    await expect(client.request('GET', path)).rejects.toThrow(message);
    expect(mock.calls).toHaveLength(0);
  });

  it('refuses a non-string path with a TypeError', async () => {
    const client = makeClient(new MockFetch());
    await expect(client.request('GET', 42 as unknown as string)).rejects.toThrow(TypeError);
  });

  it('a malformed percent escape does not throw a URIError', async () => {
    const mock = new MockFetch().on('GET', /.*/, OK);
    await makeClient(mock).request('GET', 'models/%E0%A4%A');
    expect(mock.calls).toHaveLength(1);
  });

  it.each(['TRACE', 'CONNECT', 'get ', 'FOO', ''])('accepts only the usual methods (%j)', async (method) => {
    const mock = new MockFetch().on('*', /.*/, OK);
    const client = makeClient(mock);
    if (method === 'get ') {
      await client.request(method, 'models');
      expect(mock.last.method).toBe('GET');
      return;
    }
    await expect(client.request(method, 'models')).rejects.toThrow(/method must be one of/);
    expect(mock.calls).toHaveLength(0);
  });
});

describe('client.request(): errors and retries like the typed methods', () => {
  it('maps error statuses to the usual classes', async () => {
    const mock = new MockFetch().on('POST', 'x', { status: 422, json: { message: 'bad', errors: { model: ['bad'] } } });
    const err = await makeClient(mock).request('POST', 'x', { json: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).errors).toEqual({ model: ['bad'] });
  });

  it('GET is retried on a 5xx; POST is not', async () => {
    const mock = new MockFetch()
      .on('GET', 'a', { status: 500, json: { message: 'x' } }, { json: { ok: 1 } })
      .on('POST', 'b', { status: 500, json: { message: 'x' } }, { json: { ok: 1 } });
    const client = makeClient(mock);
    expect(await client.request('GET', 'a')).toEqual({ ok: 1 });
    await expect(client.request('POST', 'b', { json: {} })).rejects.toBeInstanceOf(ServerError);
    expect(mock.callsTo('/b')).toHaveLength(1);
  });

  it('a POST refused with 429 is retried after Retry-After', async () => {
    const mock = new MockFetch().on('POST', 'b', { status: 429, headers: { 'Retry-After': '2' }, json: {} }, { json: { ok: 1 } });
    const client = makeClient(mock);
    const sleeps = recordSleeps(client);
    expect(await client.request('POST', 'b', { json: {} })).toEqual({ ok: 1 });
    expect(sleeps).toEqual([2000]);
  });

  it('a 404 / 422 on model from the sync transcription endpoints is recognised', async () => {
    const mock = new MockFetch()
      .on('POST', 'audio/transcriptions/sync', { status: 404, json: { message: 'Not found' } })
      .on('POST', 'audio/transcriptions/sync/price', { status: 422, json: { message: 'm', errors: { model: ['x'] } } })
      .on('POST', 'audio/transcriptions/price', { status: 404, json: { message: 'Not found' } });
    const client = makeClient(mock);
    const a = await client.request('POST', 'audio/transcriptions/sync', { data: { model: 'm' } }).catch((e: unknown) => e);
    const b = await client.request('POST', 'audio/transcriptions/sync/price', { data: {} }).catch((e: unknown) => e);
    const other = await client.request('POST', 'audio/transcriptions/price', { json: {} }).catch((e: unknown) => e);
    expect(a).toBeInstanceOf(NotFoundError);
    expect(isSyncTranscriptionUnavailable(a)).toBe(true);
    expect((a as Error).message).toBe('Not found'); // the API's message, unchanged
    expect(isSyncTranscriptionUnavailable(b)).toBe(true);
    expect(isSyncTranscriptionUnavailable(other)).toBe(false);
  });

  it('a 404 from a web endpoint is recognised by isWebUnavailable()', async () => {
    const mock = new MockFetch().on('POST', /web\//, { status: 404, json: { message: 'Not found' } });
    const client = makeClient(mock);
    const err = await client.request('POST', 'web/search', { json: { query: 'q' } }).catch((e: unknown) => e);
    expect(isWebUnavailable(err)).toBe(true);
    expect(isSyncTranscriptionUnavailable(err)).toBe(false);
  });
});
