import { describe, expect, it } from 'vitest';
import { InferenceType, parseModelInfo, parseModelsResponse } from '../src/index.js';
import { MAX_PAGES } from '../src/cards.js';
import { MAX_PAGE_SIZE } from '../src/resources/models.js';
import { MockFetch, TEST_BASE_URL, captureLogger, makeClient, type MockResponse } from './helpers.js';

const MODELS_URL = `${TEST_BASE_URL}/api/v2/models`;

const model = (slug: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: slug,
  slug,
  inference_types: ['txt2img'],
  tags: [],
  status: 'standard_model',
  info: { limits: { max_side: 1024 }, features: { supports_steps: true }, defaults: { width: 512 } },
  ...extra,
});

const pageBody = (slugs: string[], page: number, last: number): Record<string, unknown> => ({
  data: slugs.map((s) => model(s)),
  links: { first: 'f', last: 'l', prev: null, next: null },
  meta: {
    current_page: page,
    last_page: last,
    per_page: 2,
    total: 5,
    from: 1,
    to: 2,
    path: MODELS_URL,
    links: [{ url: null, label: '1', page: 1, active: true }],
  },
});
const page = (slugs: string[], p: number, last: number): MockResponse => ({ json: pageBody(slugs, p, last) });

describe('models.list', () => {
  it('sends limit and page', async () => {
    const mock = new MockFetch().on('GET', 'models', page(['a'], 2, 3));
    const result = await makeClient(mock).models.list({ limit: 50, page: 2 });
    const sp = mock.last.url.searchParams;
    expect(sp.get('limit')).toBe('50');
    expect(sp.get('page')).toBe('2');
    expect(sp.has('per_page')).toBe(false);
    expect(result.meta?.current_page).toBe(2);
    expect(mock.last.path).toBe('/api/v2/models');
  });

  it('sends page 1 and no limit by default', async () => {
    const mock = new MockFetch().on('GET', 'models', page(['a'], 1, 1));
    await makeClient(mock).models.list();
    expect(mock.last.url.searchParams.has('limit')).toBe(false);
    expect(mock.last.url.searchParams.get('page')).toBe('1');
  });

  it('per_page is a deprecated alias of limit (warns)', async () => {
    const mock = new MockFetch().on('GET', 'models', page(['a'], 1, 1));
    const { warnings, logger } = captureLogger();
    await makeClient(mock, { logger }).models.list({ per_page: 7 });
    expect(mock.last.url.searchParams.get('limit')).toBe('7');
    expect(mock.last.url.searchParams.has('per_page')).toBe(false);
    expect(warnings.join('\n')).toContain('per_page');
  });

  it('limit wins over per_page', async () => {
    const mock = new MockFetch().on('GET', 'models', page(['a'], 1, 1));
    await makeClient(mock).models.list({ limit: 10, per_page: 7 });
    expect(mock.last.url.searchParams.get('limit')).toBe('10');
  });

  it('tags and sort', async () => {
    const mock = new MockFetch().on('GET', 'models', page(['a'], 1, 1));
    await makeClient(mock).models.list({ tags: ['new', 'beta'], sort: '-name' });
    expect(mock.last.url.searchParams.get('filter[tags]')).toBe('new,beta');
    expect(mock.last.url.searchParams.get('sort')).toBe('-name');
  });

  it('inference_types filter', async () => {
    const mock = new MockFetch().on('GET', 'models', page(['a'], 1, 1));
    await makeClient(mock).models.list({ inference_types: ['txt2img', 'img2img'] });
    expect(mock.last.url.searchParams.get('filter[inference_types]')).toBe('txt2img,img2img');
    expect(mock.last.url.search).toContain('filter%5Binference_types%5D=txt2img%2Cimg2img');
  });

  it('parses the response', async () => {
    const mock = new MockFetch().on('GET', 'models', {
      json: {
        data: [
          { name: 'sdxl', slug: 'sdxl', inference_types: ['txt2img', 'img2img'], info: {} },
          { name: 'whisper', slug: 'whisper', inference_types: ['audio2text'], info: {} },
        ],
        links: { first: '...', last: '...', prev: null, next: null },
        meta: { current_page: 1, last_page: 1, per_page: 15, total: 2 },
      },
    });
    const result = await makeClient(mock).models.list();
    expect(result.data).toHaveLength(2);
    expect(result.meta?.total).toBe(2);
    expect(result.data[0]!.tags).toEqual([]);
  });

  it('an empty catalogue', async () => {
    const mock = new MockFetch().on('GET', 'models', {
      json: { data: [], links: {}, meta: { current_page: 1, last_page: 1, per_page: 15, total: 0 } },
    });
    expect((await makeClient(mock).models.list()).meta?.total).toBe(0);
  });
});

describe('models.listAll', () => {
  it('walks every page with limit 50 and the filters', async () => {
    const mock = new MockFetch().on('GET', 'models', page(['a', 'b'], 1, 3), page(['c', 'd'], 2, 3), page(['e'], 3, 3));
    const models = await makeClient(mock).models.listAll({ inference_types: ['txt2img'] });
    expect(models.map((m) => m.slug)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(mock.calls.map((c) => c.url.searchParams.get('page'))).toEqual(['1', '2', '3']);
    expect(mock.calls.every((c) => c.url.searchParams.get('limit') === String(MAX_PAGE_SIZE))).toBe(true);
    expect(mock.calls.every((c) => c.url.searchParams.get('filter[inference_types]') === 'txt2img')).toBe(true);
  });

  it('keeps going past full pages until meta.last_page', async () => {
    const slugs = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => `m${from + i}`);
    const mock = new MockFetch().on(
      'GET',
      'models',
      page(slugs(0, 50), 1, 3),
      page(slugs(50, 100), 2, 3),
      page(slugs(100, 123), 3, 3),
    );
    const models = await makeClient(mock).models.listAll();
    expect(models.map((m) => m.slug)).toEqual(slugs(0, 123));
    expect(mock.calls).toHaveLength(3);
  });

  it('without meta a full page fetches the next one', async () => {
    const full = { json: { data: Array.from({ length: 50 }, (_, i) => model(`m${i}`)) } };
    const mock = new MockFetch().on('GET', 'models', full, { json: { data: [model('last')] } });
    expect(await makeClient(mock).models.listAll()).toHaveLength(51);
    expect(mock.calls).toHaveLength(2);
  });

  it('without meta a short page is the last', async () => {
    const mock = new MockFetch().on('GET', 'models', { json: { data: [model('a')] } });
    expect((await makeClient(mock).models.listAll()).map((m) => m.slug)).toEqual(['a']);
    expect(mock.calls).toHaveLength(1);
  });

  it('passes tags and sort through', async () => {
    const mock = new MockFetch().on('GET', 'models', page(['a'], 1, 1));
    await makeClient(mock).models.listAll({ tags: ['new'], sort: 'name' });
    expect(mock.last.url.searchParams.get('filter[tags]')).toBe('new');
    expect(mock.last.url.searchParams.get('sort')).toBe('name');
  });
});

describe('models.get', () => {
  it('finds a model by slug across pages', async () => {
    const mock = new MockFetch().on('GET', 'models', page(['a'], 1, 2), page(['b'], 2, 2));
    const found = await makeClient(mock).models.get('b');
    expect(found?.slug).toBe('b');
  });

  it('returns undefined when missing', async () => {
    const mock = new MockFetch().on('GET', 'models', page(['a'], 1, 1));
    expect(await makeClient(mock).models.get('nope')).toBeUndefined();
  });
});

describe('model types', () => {
  it('lenient pagination fields', () => {
    let r = parseModelsResponse({ data: [model('a')] });
    expect(r.links).toBeNull();
    expect(r.meta).toBeNull();
    r = parseModelsResponse({ data: [], links: [], meta: { total: 3, path: 'x' } });
    expect(r.links).toBeNull();
    expect(r.meta?.total).toBe(3);
    expect(r.meta?.last_page).toBeUndefined();
  });

  it('the live meta shape', () => {
    const r = parseModelsResponse(pageBody(['a'], 1, 1));
    expect(r.meta?.last_page).toBe(1);
    expect(r.meta?.path).toBe(MODELS_URL);
    expect(r.meta?.from).toBe(1);
    expect(r.meta?.to).toBe(2);
    expect(r.meta?.links?.[0]?.label).toBe('1');
  });

  it('card fields', () => {
    const m = parseModelInfo(model('a', { tags: ['new', 'experimental'], status: 'test_model' }));
    expect(m.status).toBe('test_model');
    expect(m.tags).toEqual(['new', 'experimental']);
    expect(m.limits).toEqual({ max_side: 1024 });
    expect(m.features).toEqual({ supports_steps: true });
    expect(m.defaults).toEqual({ width: 512 });
    // computed accessors are not serialised
    expect(Object.keys(m)).not.toContain('limits');
    expect(JSON.parse(JSON.stringify(m))).not.toHaveProperty('defaults');
  });

  it('an empty info ([] from PHP) and null tags', () => {
    const m = parseModelInfo({ name: 'a', slug: 'a', inference_types: [], info: [], tags: null });
    expect(m.info).toEqual({});
    expect(m.limits).toEqual({});
    expect(m.features).toEqual({});
    expect(m.defaults).toEqual({});
    expect(m.tags).toEqual([]);
  });

  it('a non-empty list as info becomes null', () => {
    const m = parseModelInfo({ slug: 'a', info: [1] });
    expect(m.info).toBeNull();
    expect(m.defaults).toEqual({});
    expect(m.name).toBe('a');
  });

  it('a model without a slug is rejected', () => {
    expect(() => parseModelInfo({ name: 'a' })).toThrow('slug');
  });

  it('inference types', () => {
    expect(InferenceType.VIDEO2DESC).toBe('video2desc');
    expect(InferenceType.VIDEO_FILE2DESC).toBe('video_file2desc');
    expect(InferenceType.AUDIO2VIDEO).toBe('audio2video');
  });
});

describe('models.listAll page cap', () => {
  it('stops after MAX_PAGES even if the server keeps reporting more pages', async () => {
    let n = 0;
    const mock = new MockFetch().on('GET', 'models', () => {
      n += 1;
      return page([`m${n}`], n, 10_000); // wrong last_page: would loop for 10 000 pages
    });
    const models = await makeClient(mock).models.listAll();
    expect(mock.calls).toHaveLength(MAX_PAGES);
    expect(models).toHaveLength(MAX_PAGES);
  });

  it('warns when the cap cuts the list short of meta.last_page', async () => {
    let n = 0;
    const mock = new MockFetch().on('GET', 'models', () => page([`m${(n += 1)}`], n, 80));
    const { warnings, logger } = captureLogger();
    await makeClient(mock, { logger }).models.listAll();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`stopped after ${MAX_PAGES} pages`);
    expect(warnings[0]).toContain('reports 80 pages');
    expect(warnings[0]).toContain('truncated');
  });

  it('does not warn when the last page is exactly the cap', async () => {
    let n = 0;
    const mock = new MockFetch().on('GET', 'models', () => page([`m${(n += 1)}`], n, MAX_PAGES));
    const { warnings, logger } = captureLogger();
    expect(await makeClient(mock, { logger }).models.listAll()).toHaveLength(MAX_PAGES);
    expect(warnings).toEqual([]);
  });
});
