import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeapiClient, NetworkError, UPLOAD_MIN_BYTES_PER_SEC } from '../src/index.js';
import type { RequestCallOptions } from '../src/index.js';
import { fillPayload, IMAGE_KEYS } from '../src/cards.js';
import { downloadText } from '../src/download.js';
import { isNode } from '../src/realtime/engine.js';
import { anySignalPolyfill, combineSignals } from '../src/utils.js';
import { MockFetch, TEST_API_KEY, TEST_BASE_URL, makeClient } from './helpers.js';

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A body every resource parser accepts. */
const UNIVERSAL = {
  json: { data: { request_id: 'req-1', price: 1, balance: 1, id: 1, status: 'done', prompt: 'p', negative_prompt: null, transcription: 't' } },
};

/** A fetch that answers after `delayMs` (or fails when its signal aborts first). */
const delayed =
  (delayMs: number) =>
  (_input: unknown, init?: RequestInit): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify(UNIVERSAL.json), { status: 200 })), delayMs);
      init?.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(init.signal?.reason);
        },
        { once: true },
      );
    });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('upload-aware timeout', () => {
  const client = (timeout?: number): DeapiClient =>
    new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, fetch: new MockFetch().fetch, timeout });

  it('exports the minimum upload speed', () => {
    expect(UPLOAD_MIN_BYTES_PER_SEC).toBe(100_000);
  });

  it('timeoutFor: base timeout + 1 s per started 100 kB of upload', () => {
    const http = client(30_000).http;
    expect(http.timeoutFor({})).toBe(30_000);
    expect(http.timeoutFor({}, 1)).toBe(31_000);
    expect(http.timeoutFor({}, 100_000)).toBe(31_000);
    expect(http.timeoutFor({}, 100_001)).toBe(32_000);
    expect(http.timeoutFor({}, 50_000_000)).toBe(30_000 + 500_000);
  });

  it('timeoutFor: a per-call value overrides the client; 0 disables', () => {
    const http = client(30_000).http;
    expect(http.timeoutFor({ timeout: 5000 })).toBe(5000);
    expect(http.timeoutFor({ timeout: 5000 }, 250_000)).toBe(8000);
    expect(http.timeoutFor({ timeout: 0 }, 250_000)).toBe(0);
    expect(client(0).http.timeoutFor({}, 250_000)).toBe(0);
    expect(() => http.timeoutFor({ timeout: -1 })).toThrow('timeout');
  });

  it('a multipart upload gets the extended deadline; the same wait on JSON times out', async () => {
    const fetch = vi.fn(delayed(40));
    const c = new DeapiClient({ apiKey: TEST_API_KEY, baseUrl: TEST_BASE_URL, fetch, timeout: 10, maxRetries: 0 });
    // 1 byte of file => deadline 10 ms + 1000 ms
    await expect(c.http.post('images/upscales', { data: { model: 'm' }, files: { image: bytes('x') } })).resolves.toEqual(
      UNIVERSAL.json,
    );
    const err = await c.http.post('embeddings', { json: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as Error).message).toContain('timed out after 10 ms');
  });

  it('the error message reports the extended deadline', async () => {
    const c = new DeapiClient({
      apiKey: TEST_API_KEY,
      baseUrl: TEST_BASE_URL,
      fetch: delayed(10_000),
      maxRetries: 0,
    });
    const err = await c.http
      .post('images/upscales', { files: { image: bytes('x') }, timeout: 0.001 })
      .catch((e: unknown) => e);
    expect((err as Error).message).toContain('timed out after 1000.001 ms');
  });
});

describe('per-call options (timeout / signal) reach every resource method', () => {
  type Call = (c: DeapiClient, o: RequestCallOptions) => Promise<unknown>;
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const p = (v: Record<string, unknown>): any => v;
  const calls: Array<[string, Call]> = [
    ['balance', (c, o) => c.balance(o)],
    ['images.generate', (c, o) => c.images.generate(p({ prompt: 'x', model: 'm' }), o)],
    ['images.generatePrice', (c, o) => c.images.generatePrice(p({ prompt: 'x', model: 'm' }), o)],
    ['images.transform', (c, o) => c.images.transform(p({ prompt: 'x', model: 'm', image: bytes('i') }), o)],
    ['images.transformPrice', (c, o) => c.images.transformPrice(p({ prompt: 'x', model: 'm' }), o)],
    ['images.upscale', (c, o) => c.images.upscale(p({ image: bytes('i'), model: 'm' }), o)],
    ['images.upscalePrice', (c, o) => c.images.upscalePrice(p({ model: 'm', width: 1, height: 1 }), o)],
    ['images.removeBackground', (c, o) => c.images.removeBackground(p({ image: bytes('i'), model: 'm' }), o)],
    ['images.removeBackgroundPrice', (c, o) => c.images.removeBackgroundPrice(p({ model: 'm', image: bytes('i') }), o)],
    ['audio.synthesize', (c, o) => c.audio.synthesize(p({ text: 'hi', model: 'm' }), o)],
    ['audio.synthesizePrice', (c, o) => c.audio.synthesizePrice(p({ text: 'hi', model: 'm' }), o)],
    ['audio.compose', (c, o) => c.audio.compose(p({ caption: 'c', model: 'm', duration: 10, lyrics: 'l' }), o)],
    ['audio.composePrice', (c, o) => c.audio.composePrice(p({ model: 'm', duration: 10 }), o)],
    ['video.generate', (c, o) => c.video.generate(p({ prompt: 'x', model: 'm' }), o)],
    ['video.generatePrice', (c, o) => c.video.generatePrice(p({ prompt: 'x', model: 'm' }), o)],
    ['video.animate', (c, o) => c.video.animate(p({ prompt: 'x', model: 'm', first_frame_image: bytes('i') }), o)],
    ['video.animatePrice', (c, o) => c.video.animatePrice(p({ model: 'm' }), o)],
    ['video.generateFromAudio', (c, o) => c.video.generateFromAudio(p({ prompt: 'x', model: 'm', audio: bytes('a') }), o)],
    ['video.generateFromAudioPrice', (c, o) => c.video.generateFromAudioPrice(p({ model: 'm' }), o)],
    ['video.describe', (c, o) => c.video.describe(p({ model: 'm', video_url: 'https://example.com/v' }), o)],
    ['video.describePrice', (c, o) => c.video.describePrice(p({ model: 'm', duration_seconds: 5 }), o)],
    ['video.upscale', (c, o) => c.video.upscale(p({ model: 'm', video: bytes('v') }), o)],
    ['video.upscalePrice', (c, o) => c.video.upscalePrice(p({ model: 'm', width: 1, height: 1, duration: 1 }), o)],
    ['transcription.create', (c, o) => c.transcription.create(p({ source_url: 'https://example.com/a', model: 'm' }), o)],
    ['transcription.createPrice', (c, o) => c.transcription.createPrice(p({ model: 'm', duration_seconds: 5 }), o)],
    ['transcription.transcribeSync', (c, o) => c.transcription.transcribeSync({ source_file: bytes('a') }, o)],
    ['transcription.transcribeSyncPrice', (c, o) => c.transcription.transcribeSyncPrice({ duration_seconds: 5 }, o)],
    ['embeddings.create', (c, o) => c.embeddings.create({ input: 'x', model: 'm' }, o)],
    ['embeddings.createPrice', (c, o) => c.embeddings.createPrice({ input: 'x', model: 'm' }, o)],
    ['ocr.extract', (c, o) => c.ocr.extract(p({ image: bytes('i'), model: 'm' }), o)],
    ['ocr.extractPrice', (c, o) => c.ocr.extractPrice(p({ model: 'm', width: 1, height: 1 }), o)],
    ['prompts.enhance', (c, o) => c.prompts.enhance(p({ prompt: 'x', type: 'images.generations', model_slug: 'm' }), o)],
    ['prompts.enhancePrice', (c, o) => c.prompts.enhancePrice(p({ prompt: 'x', type: 'images.generations', model_slug: 'm' }), o)],
    ['models.list', (c, o) => c.models.list({}, o)],
    ['models.listAll', (c, o) => c.models.listAll({}, o)],
    ['models.get', (c, o) => c.models.get('m', o)],
    ['account.get', (c, o) => c.account.get(o)],
    ['account.balance', (c, o) => c.account.balance(o)],
    ['account.usage', (c, o) => c.account.usage({}, o)],
    ['account.payments', (c, o) => c.account.payments({}, o)],
    ['keys.current', (c, o) => c.keys.current(o)],
    ['keys.currentUsage', (c, o) => c.keys.currentUsage({}, o)],
    ['keys.list', (c, o) => c.keys.list({}, o)],
    ['keys.get', (c, o) => c.keys.get(1, o)],
    ['keys.usage', (c, o) => c.keys.usage(1, {}, o)],
    ['keys.create', (c, o) => c.keys.create({ name: 'n' }, o)],
    ['keys.update', (c, o) => c.keys.update(1, { active: true }, o)],
    ['keys.delete', (c, o) => c.keys.delete(1, o)],
    ['jobs.status', (c, o) => c.jobs.status('r', o)],
    ['job.status', (c, o) => c.jobs.get('r').status(o)],
    ['job.isDone', (c, o) => c.jobs.get('r').isDone(o)],
  ];

  it.each(calls)('%s: the caller signal is linked to the request', async (_name, call) => {
    const mock = new MockFetch().on('*', /.*/, UNIVERSAL);
    const client = makeClient(mock);
    const controller = new AbortController();
    await call(client, { signal: controller.signal });
    expect(mock.calls.length).toBeGreaterThan(0);
    const signals = mock.calls.map((c) => c.signal);
    expect(signals.every((s) => s !== undefined && !s.aborted)).toBe(true);
    controller.abort();
    expect(signals.every((s) => s!.aborted)).toBe(true);
  });

  it.each(calls)('%s: a per-call timeout applies', async (_name, call) => {
    const client = new DeapiClient({
      apiKey: TEST_API_KEY,
      baseUrl: TEST_BASE_URL,
      fetch: delayed(5_000),
      maxRetries: 0,
      fillModelDefaults: false,
    });
    const err = await call(client, { timeout: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as Error).message).toMatch(/timed out after \d+ ms/);
  });

  it('an aborted caller signal rejects with its reason and is not retried', async () => {
    const mock = new MockFetch().on('*', /.*/, (req) => {
      throw req.signal?.reason;
    });
    const client = makeClient(mock, { maxRetries: 3 });
    const controller = new AbortController();
    controller.abort(new Error('user cancelled'));
    await expect(client.images.generate({ prompt: 'x', model: 'm' }, { signal: controller.signal })).rejects.toThrow(
      'user cancelled',
    );
    expect(mock.calls).toHaveLength(1);
  });

  it('downloads take a per-call timeout', async () => {
    const client = new DeapiClient({ apiKey: TEST_API_KEY, fetch: delayed(5_000), timeout: 60_000 });
    const err = await downloadText(client.http, 'https://example.com/r.txt', { timeout: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as Error).message).toContain('timed out after 1 ms');
  });

  it('getTranscript / getDescription accept the options', async () => {
    const mock = new MockFetch().on('GET', /\/r\.json$/, { json: { text: 'hello' } });
    const client = makeClient(mock);
    const controller = new AbortController();
    await client.transcription
      .getTranscript({ status: 'done', result_url: 'https://example.com/r.json' }, { signal: controller.signal })
      .catch(() => {});
    await client.video.getDescription('https://example.com/r.json', { signal: controller.signal }).catch(() => {});
    expect(mock.calls).toHaveLength(2);
    controller.abort();
    expect(mock.calls.every((c) => c.signal?.aborted)).toBe(true);
  });
});

describe('card defaults and the caller signal', () => {
  it('an abort stops waiting for the catalogue but does not poison the shared fetch', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const mock = new MockFetch().on('GET', 'models', async () => {
      await gate;
      return { json: { data: [{ slug: 'F', info: { defaults: { width: 768 } } }], meta: { last_page: 1 } } };
    });
    const client = makeClient(mock, { fillModelDefaults: true });
    const controller = new AbortController();
    const aborted = fillPayload(client.http, { model: 'F' }, IMAGE_KEYS, { signal: controller.signal });
    const other = fillPayload(client.http, { model: 'F' }, IMAGE_KEYS);
    controller.abort(new Error('cancel'));
    await expect(aborted).rejects.toThrow('cancel');
    release();
    expect(((await other) as Record<string, unknown>).width).toBe(768);
    expect(mock.calls).toHaveLength(1);
  });

  it('resource methods pass the signal to the catalogue wait', async () => {
    const mock = new MockFetch().on('GET', 'models', () => new Promise(() => {})).on('POST', /.*/, UNIVERSAL);
    const client = makeClient(mock, { fillModelDefaults: true });
    const controller = new AbortController();
    const p = client.images.generate({ prompt: 'x', model: 'm' }, { signal: controller.signal });
    controller.abort(new Error('stop'));
    await expect(p).rejects.toThrow('stop');
    expect(mock.callsTo('images/generations')).toHaveLength(0);
  });
});

describe('signal combination does not leak listeners', () => {
  it('the polyfill removes its listeners when the request finishes', async () => {
    vi.stubGlobal('AbortSignal', Object.assign(Object.create(AbortSignal), { any: undefined }));
    // AbortSignal.any is now missing: requests go through the polyfill.
    const mock = new MockFetch().on('GET', 'account/balance', { json: { data: { balance: 1 } } });
    const client = makeClient(mock);
    const longLived = new AbortController().signal;
    for (let i = 0; i < 200; i++) await client.balance({ signal: longLived });
    expect(getEventListeners(longLived, 'abort')).toHaveLength(0);
  });

  it('anySignalPolyfill: aborting via one source detaches from the others', () => {
    const a = new AbortController();
    const b = new AbortController();
    const { signal } = anySignalPolyfill([a.signal, b.signal]);
    expect(getEventListeners(a.signal, 'abort')).toHaveLength(1);
    expect(getEventListeners(b.signal, 'abort')).toHaveLength(1);
    b.abort('why');
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe('why');
    expect(getEventListeners(a.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(b.signal, 'abort')).toHaveLength(0);
  });

  it('anySignalPolyfill: dispose() detaches; an already aborted source aborts at once', () => {
    const a = new AbortController();
    const combined = anySignalPolyfill([a.signal, new AbortController().signal]);
    combined.dispose();
    combined.dispose();
    expect(getEventListeners(a.signal, 'abort')).toHaveLength(0);
    a.abort();
    expect(combined.signal.aborted).toBe(false);

    const done = new AbortController();
    done.abort('early');
    const other = new AbortController();
    const c2 = anySignalPolyfill([other.signal, done.signal]);
    expect(c2.signal.aborted).toBe(true);
    expect(c2.signal.reason).toBe('early');
    expect(getEventListeners(other.signal, 'abort')).toHaveLength(0);
  });

  it('combineSignals: none / one / many', () => {
    expect(combineSignals([undefined]).signal).toBeUndefined();
    const s = new AbortController().signal;
    expect(combineSignals([s, undefined]).signal).toBe(s);
    const a = new AbortController();
    const many = combineSignals([a.signal, new AbortController().signal]);
    a.abort();
    expect(many.signal?.aborted).toBe(true);
    many.dispose();
  });
});

describe('realtime sessions', () => {
  it('closed sessions are forgotten by the client (no leak)', async () => {
    const client = makeClient(new MockFetch());
    const sessions = (client as unknown as { realtimeSessions: Set<unknown> }).realtimeSessions;
    for (let i = 0; i < 1000; i++) {
      const rt = client.realtime('client-1');
      expect(sessions.has(rt)).toBe(true);
      await rt.close();
    }
    expect(sessions.size).toBe(0);
  });

  it('open sessions are still closed by client.close()', async () => {
    const client = makeClient(new MockFetch());
    const rt = client.realtime('client-1');
    const close = vi.spyOn(rt.engine, 'close');
    await client.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect((client as unknown as { realtimeSessions: Set<unknown> }).realtimeSessions.size).toBe(0);
  });

  it('isNode() is false on Deno and Bun', () => {
    expect(isNode()).toBe(true);
    vi.stubGlobal('Deno', {});
    expect(isNode()).toBe(false);
    vi.unstubAllGlobals();
    vi.stubGlobal('Bun', {});
    expect(isNode()).toBe(false);
  });
});
