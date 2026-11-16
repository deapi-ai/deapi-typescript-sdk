import { describe, expect, it } from 'vitest';
import {
  CARD_TTL_MS,
  CardCache,
  IMAGE_KEYS,
  MAX_PAGES,
  MISS_COOLDOWN_MS,
  MUSIC_KEYS,
  PAGE_SIZE,
  RETRY_COOLDOWN_MS,
  TTS_KEYS,
  VIDEO_KEYS,
  cardCache,
  fillFromCard,
  fillPayload,
  getCard,
  hasNextPage,
} from '../src/cards.js';
import type { DeapiClient } from '../src/index.js';
import { MockFetch, captureLogger, makeClient, type MockResponse, type RecordedRequest } from './helpers.js';

const FLUX = {
  slug: 'Flux1schnell',
  info: { defaults: { steps: 4, width: 768, height: 768, quality: null, negative_prompt: 'Negative prompt' } },
};
const VIDEO = {
  slug: 'Ltx',
  info: { defaults: { width: 512, height: 512, frames: 97, fps: 24, steps: 20, prompt: 'placeholder' } },
};
const TTS = {
  slug: 'Chatterbox',
  info: { defaults: { lang: 'en', speed: 1, voice: 'default', format: 'mp3', sample_rate: 24000 } },
};
const MUSIC = {
  slug: 'Ace',
  info: { defaults: { format: 'mp3' }, limits: { min_steps: 8, max_steps: 8, min_guidance: 1, max_guidance: 1 } },
};
const MUSIC_RANGE = {
  slug: 'AceRange',
  info: { defaults: {}, limits: { min_steps: 4, max_steps: 8, min_guidance: 1, max_guidance: 1 } },
};
const PAGE1: unknown[] = [FLUX, VIDEO];
const PAGE2: unknown[] = [TTS, MUSIC, MUSIC_RANGE];

/** Serve the catalogue by the `page` query param, with `meta.last_page`. */
function catalogue(pages: unknown[][] = [PAGE1, PAGE2]) {
  return (req: RecordedRequest): MockResponse => {
    const page = Number(req.url.searchParams.get('page') ?? '1');
    return { json: { data: pages[page - 1] ?? [], meta: { current_page: page, last_page: pages.length } } };
  };
}

const slugPage = (slugs: string[], page: number, last: number): MockResponse => ({
  json: {
    data: slugs.map((slug) => ({ slug, info: { defaults: { steps: 4 } } })),
    meta: { current_page: page, last_page: last },
  },
});

function setup(mock: MockFetch, options: Parameters<typeof makeClient>[1] = {}) {
  const { warnings, logger } = captureLogger();
  const client = makeClient(mock, { fillModelDefaults: true, logger, ...options });
  const clock = { now: 1_000_000 };
  cardCache(client.http).now = () => clock.now;
  return { client, warnings, clock };
}

const fillImage = (client: DeapiClient, payload: Record<string, unknown>, form = false) =>
  fillPayload(client.http, payload, IMAGE_KEYS, { seed: true, form });

describe('fillFromCard', () => {
  it('fills only unset keys and skips null card values', () => {
    expect(
      fillFromCard({ width: null, height: 5 }, { width: 1, height: 2, steps: null }, ['width', 'height', 'steps']),
    ).toEqual({ width: 1, height: 5 });
  });
});

describe('fillPayload', () => {
  it('fills unset image keys and a random seed; one catalogue load (two pages) for several calls', async () => {
    const mock = new MockFetch().on('GET', 'models', catalogue());
    const { client } = setup(mock);
    const a = await fillImage(client, { prompt: 'cat', model: 'Flux1schnell' });
    const b = await fillImage(client, { prompt: 'cat', model: 'Flux1schnell' });
    for (const p of [a, b]) {
      expect(p).toEqual({ prompt: 'cat', model: 'Flux1schnell', width: 768, height: 768, steps: 4, seed: -1 });
    }
    expect(mock.callsTo('/models')).toHaveLength(2);
  });

  it('a caller value wins; free-text and non-key fields are never filled', async () => {
    const { client } = setup(new MockFetch().on('GET', 'models', catalogue()));
    const p = await fillImage(client, { prompt: 'cat', model: 'Flux1schnell', width: 1024, seed: 7 });
    expect(p.width).toBe(1024);
    expect(p.seed).toBe(7);
    expect(p.height).toBe(768);
    expect(p).not.toHaveProperty('negative_prompt');
    expect(p).not.toHaveProperty('quality');
  });

  it('form mode stringifies the filled values only', async () => {
    const { client } = setup(new MockFetch().on('GET', 'models', catalogue()));
    const p = await fillImage(client, { prompt: 'x', model: 'Flux1schnell', steps: 9 }, true);
    expect(p).toEqual({ prompt: 'x', model: 'Flux1schnell', width: '768', height: '768', steps: 9, seed: '-1' });
  });

  it('video keys', async () => {
    const { client } = setup(new MockFetch().on('GET', 'models', catalogue()));
    const p = await fillPayload(client.http, { prompt: 'p', model: 'Ltx', fps: 30 }, VIDEO_KEYS);
    expect(p).toEqual({ prompt: 'p', model: 'Ltx', width: 512, height: 512, frames: 97, fps: 30, steps: 20 });
  });

  it('values pinned by limits (min == max) are used; ranges are not derived', async () => {
    const { client } = setup(new MockFetch().on('GET', 'models', catalogue()));
    const pinned = await fillPayload(client.http, { caption: 'c', model: 'Ace' }, MUSIC_KEYS, { seed: true });
    expect(pinned).toMatchObject({ format: 'mp3', inference_steps: 8, guidance_scale: 1, seed: -1 });
    const range = await fillPayload(client.http, { caption: 'c', model: 'AceRange' } as Record<string, unknown>, MUSIC_KEYS);
    expect(range).not.toHaveProperty('inference_steps');
    expect(range.guidance_scale).toBe(1);
  });

  it('TTS: lang / speed / format / sample_rate and voice from the card', async () => {
    const { client } = setup(new MockFetch().on('GET', 'models', catalogue()));
    const p = await fillPayload(client.http, { text: 'hi', model: 'Chatterbox', speed: 1.5 }, TTS_KEYS, { tts: true });
    expect(p).toEqual({
      text: 'hi',
      model: 'Chatterbox',
      lang: 'en',
      speed: 1.5,
      format: 'mp3',
      sample_rate: 24000,
      voice: 'default',
    });
  });

  it('TTS: mode from the card features; explicit values win', async () => {
    const design = {
      slug: 'Design',
      info: {
        defaults: { voice: 'default' },
        features: { supports_custom_voice: false, supports_voice_design: true, supports_voice_clone: false },
      },
    };
    const clone = {
      slug: 'Clone',
      info: {
        defaults: { voice: 'default' },
        features: { supports_custom_voice: false, supports_voice_design: false, supports_voice_clone: true },
      },
    };
    const { client } = setup(new MockFetch().on('GET', 'models', catalogue([[...PAGE1, design, clone], PAGE2])));
    const d = await fillPayload(client.http, { text: 'hi', model: 'Design' } as Record<string, unknown>, TTS_KEYS, { tts: true });
    expect(d.mode).toBe('voice_design');
    expect(d).not.toHaveProperty('voice');
    const c = await fillPayload(client.http, { text: 'hi', model: 'Clone' } as Record<string, unknown>, TTS_KEYS, { tts: true });
    expect(c.mode).toBe('voice_clone');
    const explicit = await fillPayload(
      client.http,
      { text: 'hi', model: 'Design', mode: 'voice_design', voice: 'x' },
      TTS_KEYS,
      { tts: true },
    );
    expect(explicit.voice).toBe('x');
  });

  it('no catalogue fetch when every card key is set', async () => {
    const mock = new MockFetch().on('GET', 'models', catalogue());
    const { client } = setup(mock);
    const p = await fillImage(client, { prompt: 'cat', model: 'Flux1schnell', width: 512, height: 512, steps: 4, seed: 7 });
    expect(p.width).toBe(512);
    expect(mock.calls).toHaveLength(0);
  });

  it('an unknown model fills nothing but the seed', async () => {
    const { client } = setup(new MockFetch().on('GET', 'models', catalogue()));
    expect(await fillImage(client, { prompt: 'cat', model: 'Nope' })).toEqual({ prompt: 'cat', model: 'Nope', seed: -1 });
  });

  it('without a model nothing is filled and nothing fetched', async () => {
    const mock = new MockFetch().on('GET', 'models', catalogue());
    const { client } = setup(mock);
    expect(await fillImage(client, { prompt: 'cat' })).toEqual({ prompt: 'cat' });
    expect(mock.calls).toHaveLength(0);
  });

  it('fillModelDefaults: false sends exactly what was set', async () => {
    const mock = new MockFetch().on('GET', 'models', catalogue());
    const { client } = setup(mock, { fillModelDefaults: false });
    expect(await fillImage(client, { prompt: 'cat', model: 'Flux1schnell' })).toEqual({
      prompt: 'cat',
      model: 'Flux1schnell',
    });
    expect(mock.calls).toHaveLength(0);
  });

  it.each([401, 403, 404, 422, 429, 500, 503])(
    'a failed catalogue fetch (%i) is logged, fills nothing, and is retried after the cooldown',
    async (status) => {
      let down = true;
      const mock = new MockFetch().on('GET', 'models', (req) =>
        down ? { status, json: { message: 'x' } } : catalogue()(req),
      );
      const { client, warnings, clock } = setup(mock, { maxRetries: 0 });
      expect(await fillImage(client, { prompt: 'cat', model: 'Flux1schnell' })).toEqual({
        prompt: 'cat',
        model: 'Flux1schnell',
        seed: -1,
      });
      expect(warnings.join('\n')).toContain('will retry');
      expect(warnings.join('\n')).toContain('unset parameters');
      await fillImage(client, { prompt: 'cat', model: 'Flux1schnell' }); // inside the cooldown: no refetch
      expect(mock.calls).toHaveLength(1);
      clock.now += RETRY_COOLDOWN_MS + 1000;
      down = false;
      const p = await fillImage(client, { prompt: 'dog', model: 'Flux1schnell' });
      expect(p.width).toBe(768);
      expect(p.steps).toBe(4);
    },
  );

  it('a network error is transient', async () => {
    const mock = new MockFetch().on('GET', 'models', new TypeError('fetch failed'));
    const { client, warnings } = setup(mock, { maxRetries: 0 });
    await fillImage(client, { prompt: 'cat', model: 'Flux1schnell' });
    const cache = cardCache(client.http);
    expect(cache.retryAt).toBeGreaterThan(0);
    expect(cache.cards).toBeUndefined();
    expect(warnings.join('\n')).toContain('will retry');
  });

  it('an unexpected catalogue shape is a logged failure and fills nothing', async () => {
    const { client, warnings } = setup(new MockFetch().on('GET', 'models', { json: { oops: 1 } }));
    expect(await fillImage(client, { prompt: 'cat', model: 'Flux1schnell' })).toEqual({
      prompt: 'cat',
      model: 'Flux1schnell',
      seed: -1,
    });
    expect(warnings.join('\n')).toContain('model catalogue');
    const cache = cardCache(client.http);
    expect(cache.cards).toBeUndefined(); // not cached as an empty catalogue
    expect(cache.retryAt).toBeGreaterThan(0); // retried after the cooldown
  });

  it('a non-object model entry fails the whole fetch (logged, retried after the cooldown)', async () => {
    const mock = new MockFetch().on('GET', 'models', { json: { data: [FLUX, 'oops'], meta: { last_page: 1 } } });
    const { client, warnings, clock } = setup(mock);
    expect(await fillImage(client, { prompt: 'cat', model: 'Flux1schnell' })).toEqual({
      prompt: 'cat',
      model: 'Flux1schnell',
      seed: -1,
    });
    expect(warnings.join('\n')).toContain('model catalogue');
    expect(cardCache(client.http).cards).toBeUndefined();
    await fillImage(client, { prompt: 'cat', model: 'Flux1schnell' }); // inside the cooldown: no refetch
    expect(mock.calls).toHaveLength(1);
    clock.now += RETRY_COOLDOWN_MS + 1000;
    await fillImage(client, { prompt: 'cat', model: 'Flux1schnell' });
    expect(mock.calls).toHaveLength(2);
  });

  it('concurrent calls share one catalogue fetch', async () => {
    const mock = new MockFetch().on('GET', 'models', async (req) => {
      await new Promise((r) => setTimeout(r, 10));
      return catalogue()(req);
    });
    const { client } = setup(mock);
    const results = await Promise.all(
      Array.from({ length: 12 }, () => fillImage(client, { prompt: 'x', model: 'Flux1schnell' })),
    );
    expect(results.every((p) => p.width === 768)).toBe(true);
    expect(mock.calls).toHaveLength(2); // two pages, fetched once
  });

  it('the cache is per HTTP client', async () => {
    const mock = new MockFetch().on('GET', 'models', catalogue());
    const a = setup(mock).client;
    const b = setup(mock).client;
    await fillImage(a, { model: 'Flux1schnell' });
    await fillImage(b, { model: 'Flux1schnell' });
    expect(mock.calls).toHaveLength(4);
    expect(cardCache(a.http)).not.toBe(cardCache(b.http));
    expect(cardCache(a.http)).toBeInstanceOf(CardCache);
  });
});

describe('catalogue loading (getCard)', () => {
  it('loads every page with the API page size', async () => {
    const pages = [
      Array.from({ length: 50 }, (_, i) => `a${i}`),
      Array.from({ length: 50 }, (_, i) => `b${i}`),
      ['c0', 'c1'],
    ];
    const mock = new MockFetch().on('GET', 'models', ...pages.map((p, n) => slugPage(p, n + 1, 3)));
    const { client } = setup(mock);
    for (const slug of ['a0', 'a49', 'b0', 'b49', 'c1']) {
      expect(await getCard(client.http, slug)).toEqual({ defaults: { steps: 4 } });
    }
    expect(mock.calls.map((c) => c.url.searchParams.get('limit'))).toEqual(['50', '50', '50']);
    expect(mock.calls.map((c) => c.url.searchParams.get('page'))).toEqual(['1', '2', '3']);
  });

  it('without meta, a full page means another may follow', async () => {
    const full = { json: { data: Array.from({ length: 50 }, (_, i) => ({ slug: `a${i}`, info: {} })) } };
    const mock = new MockFetch().on('GET', 'models', full, { json: { data: [{ slug: 'z', info: [] }] } });
    const { client } = setup(mock);
    expect(await getCard(client.http, 'z')).toEqual({});
    expect(mock.calls).toHaveLength(2);
  });

  it('is refreshed after the TTL', async () => {
    const mock = new MockFetch().on('GET', 'models', slugPage(['m'], 1, 1));
    const { client, clock } = setup(mock);
    await getCard(client.http, 'm');
    clock.now += 10_000;
    await getCard(client.http, 'm');
    expect(mock.calls).toHaveLength(1);
    clock.now += CARD_TTL_MS;
    await getCard(client.http, 'm');
    expect(mock.calls).toHaveLength(2);
  });

  it('a slug miss refreshes, throttled by the miss cooldown', async () => {
    const mock = new MockFetch().on('GET', 'models', slugPage(['old'], 1, 1), slugPage(['old', 'new'], 1, 1));
    const { client, clock } = setup(mock);
    expect(await getCard(client.http, 'new')).toBeUndefined(); // first load: not there yet
    expect(await getCard(client.http, 'new')).toBeUndefined(); // miss inside the cooldown: no refetch
    expect(mock.calls).toHaveLength(1);
    clock.now += MISS_COOLDOWN_MS + 1000;
    expect(await getCard(client.http, 'new')).toBeDefined();
    expect(mock.calls).toHaveLength(2);
  });

  it('stale cards are kept when a refresh fails', async () => {
    const mock = new MockFetch().on('GET', 'models', slugPage(['m'], 1, 1), { status: 401, json: { message: 'x' } });
    const { client, clock, warnings } = setup(mock, { maxRetries: 0 });
    await getCard(client.http, 'm');
    clock.now += CARD_TTL_MS + 1000;
    expect(await getCard(client.http, 'm')).toBeDefined();
    expect(warnings.join('\n')).toContain('may be stale');
  });

  it('pagination stops at MAX_PAGES', async () => {
    let n = 0;
    const mock = new MockFetch().on('GET', 'models', () => {
      n += 1;
      return { json: { data: Array.from({ length: PAGE_SIZE }, (_, i) => ({ slug: `p${n}-${i}` })) } };
    });
    const { client } = setup(mock);
    await getCard(client.http, 'p1-0');
    expect(mock.calls).toHaveLength(MAX_PAGES);
  });
});

describe('hasNextPage', () => {
  it('meta.last_page is authoritative', () => {
    expect(hasNextPage({ data: [1], meta: { last_page: 3 } }, 1)).toBe(true);
    expect(hasNextPage({ data: [1], meta: { last_page: 3 } }, 3)).toBe(false);
  });

  it('without meta only a full page continues', () => {
    expect(hasNextPage({ data: new Array(PAGE_SIZE).fill(0) }, 1)).toBe(true);
    expect(hasNextPage({ data: [1] }, 1)).toBe(false);
  });

  it('an empty page or the page cap ends', () => {
    expect(hasNextPage({ data: [], meta: { last_page: 3 } }, 1)).toBe(false);
    expect(hasNextPage({ data: [1], meta: { last_page: 100 } }, MAX_PAGES)).toBe(false);
  });
});
