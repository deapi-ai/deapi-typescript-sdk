import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cardCache } from '../src/cards.js';
import { Job, fileFromPath } from '../src/index.js';
import { MockFetch, formFields, formValues, makeClient, priced, submitted } from './helpers.js';
import type { RecordedRequest } from './helpers.js';

const HOOK = 'https://example.com/hook';
const SECRET = 's'.repeat(32);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x2d, 0x62, 0x79, 0x74, 0x65, 0x73]);
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

const isMultipart = (req: RecordedRequest): boolean => req.form !== undefined && req.json === undefined;
const isJson = (req: RecordedRequest): boolean =>
  req.form === undefined && (req.headers.get('content-type') ?? '').includes('application/json');

let tmp: string;
let pngPath1: string;
let pngPath2: string;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'deapi-images-'));
  pngPath1 = join(tmp, 'one.png');
  pngPath2 = join(tmp, 'two.png');
  await writeFile(pngPath1, bytes('image1'));
  await writeFile(pngPath2, bytes('image2'));
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('images.generate', () => {
  it('returns a Job', async () => {
    const mock = new MockFetch().on('POST', 'images/generations', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.images.generate({ prompt: 'a cat in space', model: 'sdxl', width: 1024, height: 1024, seed: 42 });
    expect(job).toBeInstanceOf(Job);
    expect(job.requestId).toBe('test-uuid-123');
    expect(mock.last.method).toBe('POST');
    expect(mock.last.path).toBe('/api/v2/images/generations');
  });

  it('sends the full payload', async () => {
    const mock = new MockFetch().on('POST', 'images/generations', submitted());
    const client = makeClient(mock);
    await client.images.generate({
      prompt: 'test prompt',
      negative_prompt: 'blurry',
      model: 'sdxl',
      width: 1024,
      height: 768,
      seed: 42,
      guidance: 7.5,
      steps: 30,
      loras: [{ name: 'detail', weight: 0.8 }],
      webhook_url: HOOK,
    });
    expect(mock.last.json).toEqual({
      prompt: 'test prompt',
      negative_prompt: 'blurry',
      model: 'sdxl',
      width: 1024,
      height: 768,
      seed: 42,
      guidance: 7.5,
      steps: 30,
      loras: [{ name: 'detail', weight: 0.8 }],
      webhook_url: HOOK,
    });
  });

  it('omits unset optional fields', async () => {
    const mock = new MockFetch().on('POST', 'images/generations', submitted());
    const client = makeClient(mock);
    await client.images.generate({ prompt: 'test', model: 'sdxl', width: 512, height: 512, seed: 1 });
    const body = mock.last.json;
    for (const key of ['negative_prompt', 'loras', 'guidance', 'steps', 'webhook_url']) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it('sends quality, enhance_prompt and webhook fields', async () => {
    const mock = new MockFetch().on('POST', 'images/generations', submitted());
    const client = makeClient(mock);
    await client.images.generate({
      prompt: 'cat',
      model: 'gpt-image-2',
      quality: 'high',
      enhance_prompt: true,
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    expect(mock.last.json.quality).toBe('high');
    expect(mock.last.json.enhance_prompt).toBe(true);
    expect(mock.last.json.webhook_url).toBe(HOOK);
    expect(mock.last.json.webhook_secret).toBe(SECRET);
  });

  it('async parity: quality/enhance/webhook sent, card fields not', async () => {
    const mock = new MockFetch().on('POST', 'images/generations', submitted('req-1'));
    const client = makeClient(mock);
    const job = await client.images.generate({
      prompt: 'cat',
      model: 'm',
      quality: 'medium',
      enhance_prompt: true,
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    expect(job.requestId).toBe('req-1');
    const body = mock.last.json;
    expect(body.quality).toBe('medium');
    expect(body.enhance_prompt).toBe(true);
    expect(body.webhook_secret).toBe(SECRET);
    expect(body).not.toHaveProperty('width');
    expect(body).not.toHaveProperty('seed');
  });

  it('leaves unset card fields out when defaults are off', async () => {
    const mock = new MockFetch().on('POST', 'images/generations', submitted());
    const client = makeClient(mock);
    await client.images.generate({ prompt: 'cat', model: 'm' });
    expect(mock.last.json).toEqual({ prompt: 'cat', model: 'm' });
  });

  it('sends enhance_prompt=false', async () => {
    const mock = new MockFetch().on('POST', 'images/generations', submitted());
    const client = makeClient(mock);
    await client.images.generate({ prompt: 'cat', model: 'm', enhance_prompt: false });
    expect(mock.last.json.enhance_prompt).toBe(false);
  });

  it('rejects webhook_secret without webhook_url before sending', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.images.generate({ prompt: 'cat', model: 'm', webhook_secret: SECRET })).rejects.toThrow(
      'webhook_url',
    );
    expect(mock.calls).toHaveLength(0);
  });

  it('leaves the webhook_secret length to the API (a short one is sent)', async () => {
    const mock = new MockFetch().on('POST', 'images/generations', submitted());
    const client = makeClient(mock);
    await client.images.generate({ prompt: 'cat', model: 'm', webhook_url: HOOK, webhook_secret: 'short' });
    expect(mock.last.json).toMatchObject({ webhook_url: HOOK, webhook_secret: 'short' });
  });

  it('job.status() polls /jobs/{id}', async () => {
    const mock = new MockFetch()
      .on('POST', 'images/generations', submitted('v2-job-123'))
      .on('GET', 'jobs/v2-job-123', {
        json: { data: { status: 'done', result_url: 'https://example.com/image.png', progress: 1.0 } },
      });
    const client = makeClient(mock);
    const job = await client.images.generate({ prompt: 'cat', model: 'sdxl', width: 512, height: 512, seed: 1 });
    const result = await job.status();
    expect(result.result_url).toBe('https://example.com/image.png');
    expect(mock.last.path).toBe('/api/v2/jobs/v2-job-123');
  });
});

describe('images.generatePrice', () => {
  it('returns a PriceResult', async () => {
    const mock = new MockFetch().on('POST', 'images/generations/price', priced(0.25));
    const client = makeClient(mock);
    const price = await client.images.generatePrice({ prompt: 'test', model: 'sdxl', width: 1024, height: 1024, seed: 42 });
    expect(price.price).toBe(0.25);
    expect(mock.last.path).toBe('/api/v2/images/generations/price');
    expect(mock.last.json).toEqual({ prompt: 'test', model: 'sdxl', width: 1024, height: 1024, seed: 42 });
  });

  it('takes quality, not enhance_prompt', async () => {
    const mock = new MockFetch().on('POST', 'images/generations/price', priced(0.5));
    const client = makeClient(mock);
    const result = await client.images.generatePrice({
      prompt: 'cat',
      model: 'm',
      quality: 'low',
      // extra fields from a job param object are not forwarded to the quote
      ...({ enhance_prompt: true, webhook_url: HOOK } as object),
    });
    expect(result.price).toBe(0.5);
    expect(mock.last.json).toEqual({ prompt: 'cat', model: 'm', quality: 'low' });
  });
});

describe('images.transform', () => {
  it('accepts a file read with fileFromPath', async () => {
    const mock = new MockFetch().on('POST', 'images/edits', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.images.transform({
      prompt: 'make it a painting',
      image: await fileFromPath(pngPath1),
      model: 'sdxl-img2img',
      steps: 30,
      seed: 42,
    });
    expect(job.requestId).toBe('test-uuid-123');
    const file = formValues(mock.last.form, 'image')[0] as File;
    expect(file.name).toBe('one.png');
    expect(file.type).toBe('image/png');
  });

  it('accepts raw bytes', async () => {
    const mock = new MockFetch().on('POST', 'images/edits', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.images.transform({
      prompt: 'enhance',
      image: bytes('raw-image-bytes'),
      model: 'sdxl-img2img',
      steps: 20,
      seed: 1,
    });
    expect(job.requestId).toBe('test-uuid-123');
    const file = formValues(mock.last.form, 'image')[0] as File;
    expect(file.name).toBe('image.bin');
    expect(await file.text()).toBe('raw-image-bytes');
  });

  it('accepts several files from paths', async () => {
    const mock = new MockFetch().on('POST', 'images/edits', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.images.transform({
      prompt: 'blend',
      images: [await fileFromPath(pngPath1), await fileFromPath(pngPath2)],
      model: 'sdxl-img2img',
      steps: 20,
      seed: 1,
    });
    expect(job.requestId).toBe('test-uuid-123');
    const files = formValues(mock.last.form, 'images[]') as File[];
    expect(files.map((f) => f.name)).toEqual(['one.png', 'two.png']);
  });

  it('sends multipart with the text fields', async () => {
    const mock = new MockFetch().on('POST', 'images/edits', submitted());
    const client = makeClient(mock);
    await client.images.transform({ prompt: 'test', image: bytes('fake-data'), model: 'sdxl-img2img', steps: 20, seed: 1 });
    expect(isMultipart(mock.last)).toBe(true);
    expect(formFields(mock.last.form)).toEqual({ prompt: 'test', model: 'sdxl-img2img', steps: '20', seed: '1' });
  });

  it('hits the v2 edits path', async () => {
    const mock = new MockFetch().on('POST', 'images/edits', submitted('v2-job-123'));
    const client = makeClient(mock);
    const job = await client.images.transform({ prompt: 'paint blue', model: 'sdxl-edit', image: bytes('fake-image'), steps: 4, seed: 1 });
    expect(job.requestId).toBe('v2-job-123');
    expect(mock.last.path).toBe('/api/v2/images/edits');
  });

  it('single image with quality, enhance_prompt and webhook fields', async () => {
    const mock = new MockFetch().on('POST', 'images/edits', submitted());
    const client = makeClient(mock);
    await client.images.transform({
      prompt: 'x',
      model: 'm',
      image: PNG,
      quality: 'high',
      enhance_prompt: true,
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    expect(isMultipart(mock.last)).toBe(true);
    const fields = formFields(mock.last.form);
    expect(fields.quality).toBe('high');
    expect(fields.enhance_prompt).toBe('1');
    expect(fields.webhook_secret).toBe(SECRET);
    expect(formValues(mock.last.form, 'image')).toHaveLength(1);
    // steps and seed are no longer required
    expect(fields).not.toHaveProperty('steps');
    expect(fields).not.toHaveProperty('seed');
  });

  it('sends several images as images[]', async () => {
    const mock = new MockFetch().on('POST', 'images/edits', submitted());
    const client = makeClient(mock);
    await client.images.transform({ prompt: 'x', model: 'm', images: [PNG, PNG, PNG] });
    expect(formValues(mock.last.form, 'images[]')).toHaveLength(3);
    expect(formValues(mock.last.form, 'image')).toHaveLength(0);
  });

  it('image and images are exclusive', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.images.transform({ prompt: 'x', model: 'm', image: PNG, images: [PNG] })).rejects.toThrow(
      'not both',
    );
    expect(mock.calls).toHaveLength(0);
  });

  it('requires a source image', async () => {
    const client = makeClient(new MockFetch());
    await expect(client.images.transform({ prompt: 'x', model: 'm' })).rejects.toThrow('required');
  });

  it('sends loras as bracketed keys', async () => {
    const mock = new MockFetch().on('POST', 'images/edits', submitted());
    const client = makeClient(mock);
    await client.images.transform({ prompt: 'x', model: 'm', image: PNG, loras: [{ name: 'a', weight: 0.5 }] });
    const fields = formFields(mock.last.form);
    expect(fields['loras[0][name]']).toBe('a');
    expect(fields['loras[0][weight]']).toBe('0.5');
  });

  it('async parity: images[], enhance_prompt=false, webhook, exclusivity', async () => {
    const mock = new MockFetch().on('POST', 'images/edits', submitted());
    const client = makeClient(mock);
    await client.images.transform({
      prompt: 'x',
      model: 'm',
      images: [PNG, PNG],
      quality: 'low',
      enhance_prompt: false,
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    expect(formValues(mock.last.form, 'images[]')).toHaveLength(2);
    const fields = formFields(mock.last.form);
    expect(fields.quality).toBe('low');
    expect(fields.enhance_prompt).toBe('0');
    expect(fields.webhook_secret).toBe(SECRET);
    await expect(client.images.transform({ prompt: 'x', model: 'm', image: PNG, images: [PNG] })).rejects.toThrow(
      'not both',
    );
  });

  it('refuses a plain string as a file', async () => {
    const client = makeClient(new MockFetch());
    await expect(
      client.images.transform({ prompt: 'x', model: 'm', image: '/etc/passwd' as unknown as Uint8Array }),
    ).rejects.toThrow(TypeError);
  });
});

describe('images.transformPrice', () => {
  it('returns a PriceResult (JSON without an image)', async () => {
    const mock = new MockFetch().on('POST', 'images/edits/price', priced(0.25));
    const client = makeClient(mock);
    const price = await client.images.transformPrice({ prompt: 'test', model: 'sdxl-img2img', steps: 30, seed: 42 });
    expect(price.price).toBe(0.25);
    expect(isJson(mock.last)).toBe(true);
    expect(mock.last.json).toEqual({ prompt: 'test', model: 'sdxl-img2img', steps: 30, seed: 42 });
  });

  it('sends JSON without an image', async () => {
    const mock = new MockFetch().on('POST', 'images/edits/price', priced(0.5));
    const client = makeClient(mock);
    await client.images.transformPrice({
      prompt: 'x',
      model: 'm',
      negative_prompt: 'blur',
      width: 512,
      height: 768,
      quality: 'low',
    });
    expect(mock.last.json).toEqual({
      prompt: 'x',
      model: 'm',
      negative_prompt: 'blur',
      width: 512,
      height: 768,
      quality: 'low',
    });
  });

  it('sends JSON loras as a list without an image', async () => {
    const mock = new MockFetch().on('POST', 'images/edits/price', priced(0.5));
    const client = makeClient(mock);
    await client.images.transformPrice({ prompt: 'x', model: 'm', loras: [{ name: 'a', weight: 0.5 }] });
    expect(mock.last.json).toEqual({ prompt: 'x', model: 'm', loras: [{ name: 'a', weight: 0.5 }] });
  });

  it('sends multipart with images', async () => {
    const mock = new MockFetch().on('POST', 'images/edits/price', priced(0.5));
    const client = makeClient(mock);
    await client.images.transformPrice({ prompt: 'x', model: 'm', images: [PNG, PNG], quality: 'high' });
    expect(isMultipart(mock.last)).toBe(true);
    expect(formValues(mock.last.form, 'images[]')).toHaveLength(2);
    expect(formFields(mock.last.form).quality).toBe('high');
  });

  it('image and images are exclusive', async () => {
    const client = makeClient(new MockFetch());
    await expect(
      client.images.transformPrice({ prompt: 'x', model: 'm', image: PNG, images: [PNG] }),
    ).rejects.toThrow('not both');
  });

  it('async parity: JSON quote with width', async () => {
    const mock = new MockFetch().on('POST', 'images/edits/price', priced(0.5));
    const client = makeClient(mock);
    const result = await client.images.transformPrice({ prompt: 'x', model: 'm', quality: 'low', width: 64 });
    expect(result.price).toBe(0.5);
    expect(mock.last.json.width).toBe(64);
  });
});

describe('images.upscale', () => {
  it('returns a Job and hits the v2 path', async () => {
    const mock = new MockFetch().on('POST', 'images/upscales', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.images.upscale({ image: bytes('fake-image'), model: 'realesrgan-x4' });
    expect(job.requestId).toBe('test-uuid-123');
    expect(mock.last.path).toBe('/api/v2/images/upscales');
  });

  it('sends multipart', async () => {
    const mock = new MockFetch().on('POST', 'images/upscales', submitted());
    const client = makeClient(mock);
    await client.images.upscale({ image: bytes('fake-image'), model: 'realesrgan-x4' });
    expect(isMultipart(mock.last)).toBe(true);
    expect(formFields(mock.last.form)).toEqual({ model: 'realesrgan-x4' });
    expect(formValues(mock.last.form, 'image')).toHaveLength(1);
  });

  it('accepts a file read with fileFromPath', async () => {
    const mock = new MockFetch().on('POST', 'images/upscales', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.images.upscale({ image: await fileFromPath(pngPath1), model: 'realesrgan-x4' });
    expect(job.requestId).toBe('test-uuid-123');
    expect((formValues(mock.last.form, 'image')[0] as File).name).toBe('one.png');
  });

  it('sends webhook_url', async () => {
    const mock = new MockFetch().on('POST', 'images/upscales', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.images.upscale({ image: bytes('fake-image'), model: 'realesrgan-x4', webhook_url: HOOK });
    expect(job.requestId).toBe('test-uuid-123');
    expect(formFields(mock.last.form).webhook_url).toBe(HOOK);
  });

  it('sends webhook_secret', async () => {
    const mock = new MockFetch().on('POST', 'images/upscales', submitted());
    const client = makeClient(mock);
    await client.images.upscale({ image: PNG, model: 'm', webhook_url: HOOK, webhook_secret: SECRET });
    expect(formFields(mock.last.form).webhook_secret).toBe(SECRET);
  });
});

describe('images.upscalePrice', () => {
  it('quotes by dimensions as JSON', async () => {
    const mock = new MockFetch().on('POST', 'images/upscales/price', priced(0.25));
    const client = makeClient(mock);
    const price = await client.images.upscalePrice({ model: 'realesrgan-x4', width: 1024, height: 1024 });
    expect(price.price).toBe(0.25);
    expect(isJson(mock.last)).toBe(true);
  });

  it('quotes by file as multipart', async () => {
    const mock = new MockFetch().on('POST', 'images/upscales/price', priced(0.25));
    const client = makeClient(mock);
    const price = await client.images.upscalePrice({ model: 'realesrgan-x4', image: bytes('fake-image') });
    expect(price.price).toBe(0.25);
    expect(isMultipart(mock.last)).toBe(true);
    expect(formFields(mock.last.form)).toEqual({ model: 'realesrgan-x4' });
    expect(formValues(mock.last.form, 'image')).toHaveLength(1);
  });

  it('sends exactly model, width and height', async () => {
    const mock = new MockFetch().on('POST', 'images/upscales/price', priced(0.5));
    const client = makeClient(mock);
    await client.images.upscalePrice({ model: 'm', width: 100, height: 200 });
    expect(mock.last.json).toEqual({ model: 'm', width: 100, height: 200 });
  });
});

describe('images.removeBackground', () => {
  it('returns a Job and hits the v2 path', async () => {
    const mock = new MockFetch().on('POST', 'images/background-removals', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.images.removeBackground({ image: bytes('fake-image'), model: 'rmbg-1.4' });
    expect(job.requestId).toBe('test-uuid-123');
    expect(mock.last.path).toBe('/api/v2/images/background-removals');
  });

  it('sends multipart', async () => {
    const mock = new MockFetch().on('POST', 'images/background-removals', submitted());
    const client = makeClient(mock);
    await client.images.removeBackground({ image: bytes('fake-image'), model: 'rmbg-1.4' });
    expect(isMultipart(mock.last)).toBe(true);
  });

  it('sends webhook_secret', async () => {
    const mock = new MockFetch().on('POST', 'images/background-removals', submitted());
    const client = makeClient(mock);
    await client.images.removeBackground({ image: PNG, model: 'm', webhook_url: HOOK, webhook_secret: SECRET });
    expect(formFields(mock.last.form).webhook_secret).toBe(SECRET);
  });

  it('validates webhook fields for upscale and background removal', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.images.upscale({ image: PNG, model: 'm', webhook_secret: SECRET })).rejects.toThrow(Error);
    await expect(
      client.images.removeBackground({ image: PNG, model: 'm', webhook_url: 'http://x.io', webhook_secret: SECRET }),
    ).rejects.toThrow('https');
    expect(mock.calls).toHaveLength(0);
  });

  it('removeBackgroundPrice quotes by dimensions', async () => {
    const mock = new MockFetch().on('POST', 'images/background-removals/price', priced(0.25));
    const client = makeClient(mock);
    const price = await client.images.removeBackgroundPrice({ model: 'rmbg-1.4', width: 512, height: 512 });
    expect(price.price).toBe(0.25);
    expect(mock.last.json).toEqual({ model: 'rmbg-1.4', width: 512, height: 512 });
  });

  it('removeBackgroundPrice quotes by file', async () => {
    const mock = new MockFetch().on('POST', 'images/background-removals/price', priced(0.25));
    const client = makeClient(mock);
    await client.images.removeBackgroundPrice({ model: 'rmbg-1.4', image: PNG });
    expect(isMultipart(mock.last)).toBe(true);
    expect(formValues(mock.last.form, 'image')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Model-card defaults (fillModelDefaults: true)
// ---------------------------------------------------------------------------

const FLUX = {
  slug: 'Flux1schnell',
  info: { defaults: { steps: 4, width: 768, height: 768, quality: null, negative_prompt: 'Negative prompt' } },
};
const VIDEO = { slug: 'Ltx', info: { defaults: { width: 512, height: 512, frames: 97, fps: 24, steps: 20 } } };
const TTS = { slug: 'Chatterbox', info: { defaults: { lang: 'en', speed: 1, voice: 'default' } } };
const PAGES = [[FLUX, VIDEO], [TTS]];

/** Mock the paginated `GET /models` catalogue. */
function withModels(mock: MockFetch, pages: unknown[][] = PAGES): MockFetch {
  return mock.on('GET', 'models', (req) => {
    const page = Number(req.url.searchParams.get('page') ?? '1');
    return { json: { data: pages[page - 1], meta: { current_page: page, last_page: pages.length } } };
  });
}

const modelCalls = (mock: MockFetch): number => mock.callsTo('/models', 'GET').length;
const cardClient = (mock: MockFetch, options: Parameters<typeof makeClient>[1] = {}) =>
  makeClient(mock, { fillModelDefaults: true, ...options });

describe('images: model-card defaults', () => {
  it('fills job and price payloads, fetching the catalogue once', async () => {
    const mock = withModels(new MockFetch())
      .on('POST', 'images/generations', submitted())
      .on('POST', 'images/generations/price', priced(0.5));
    const client = cardClient(mock);
    await client.images.generate({ prompt: 'cat', model: 'Flux1schnell' });
    await client.images.generatePrice({ prompt: 'cat', model: 'Flux1schnell' });
    const expected = { prompt: 'cat', model: 'Flux1schnell', width: 768, height: 768, steps: 4, seed: -1 };
    expect(mock.callsTo('images/generations', 'POST')[0]!.json).toEqual(expected);
    expect(mock.callsTo('images/generations/price', 'POST')[0]!.json).toEqual(expected);
    expect(modelCalls(mock)).toBe(2); // two pages, fetched once for both calls
  });

  it('user values win and free-text fields are not filled', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'images/generations', submitted());
    const client = cardClient(mock);
    await client.images.generate({ prompt: 'cat', model: 'Flux1schnell', width: 1024, seed: 7 });
    const body = mock.last.json;
    expect(body.width).toBe(1024);
    expect(body.seed).toBe(7);
    expect(body.height).toBe(768);
    expect(body).not.toHaveProperty('negative_prompt');
    expect(body).not.toHaveProperty('quality');
  });

  it('multipart values are strings; an edit keeps the source size (no width / height filled)', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'images/edits', submitted());
    const client = cardClient(mock);
    await client.images.transform({ prompt: 'x', model: 'Flux1schnell', image: PNG });
    const fields = formFields(mock.last.form);
    expect(fields).toEqual({ prompt: 'x', model: 'Flux1schnell', steps: '4', seed: '-1' });
  });

  it('an edit sends width / height only when the caller sets them', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'images/edits', submitted());
    const client = cardClient(mock);
    await client.images.transform({ prompt: 'x', model: 'Flux1schnell', image: PNG, width: 1024 });
    const fields = formFields(mock.last.form);
    expect(fields.width).toBe('1024');
    expect(fields).not.toHaveProperty('height');
  });

  it('transformPrice without an image fills the JSON quote like the job', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'images/edits/price', priced(0.5));
    const client = cardClient(mock);
    await client.images.transformPrice({ prompt: 'x', model: 'Flux1schnell' });
    expect(mock.last.json).toEqual({ prompt: 'x', model: 'Flux1schnell', steps: 4, seed: -1 });
  });

  it('transformPrice with an image fills the multipart quote like the job', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'images/edits/price', priced(0.5));
    const client = cardClient(mock);
    await client.images.transformPrice({ prompt: 'x', model: 'Flux1schnell', image: PNG });
    expect(formFields(mock.last.form)).toEqual({ prompt: 'x', model: 'Flux1schnell', steps: '4', seed: '-1' });
  });

  it('no catalogue fetch when every card param is set', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'images/generations', submitted());
    const client = cardClient(mock);
    await client.images.generate({ prompt: 'cat', model: 'Flux1schnell', width: 512, height: 512, steps: 4, seed: 7 });
    expect(modelCalls(mock)).toBe(0);
    expect(mock.last.json.width).toBe(512);
  });

  it('an unknown model fills only the seed', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'images/generations', submitted());
    const client = cardClient(mock);
    await client.images.generate({ prompt: 'cat', model: 'Nope' });
    expect(mock.last.json).toEqual({ prompt: 'cat', model: 'Nope', seed: -1 });
  });

  it.each([401, 403, 404, 422, 429, 500, 503])(
    'catalogue failure (%i) is logged, fills only the seed, and is retried after the cooldown',
    async (status) => {
      const warnings: string[] = [];
      let failing = true;
      const mock = new MockFetch()
        .on('GET', 'models', () =>
          failing ? { status, json: { message: 'x' } } : { json: { data: PAGES.flat(), meta: { last_page: 1 } } },
        )
        .on('POST', 'images/generations', submitted());
      const client = cardClient(mock, {
        maxRetries: 0,
        logger: { warn: (m: string) => warnings.push(m), debug: () => {} },
      });
      let now = 1_000_000;
      cardCache(client.http).now = () => now;

      await client.images.generate({ prompt: 'cat', model: 'Flux1schnell' });
      expect(warnings.join('\n')).toContain('will retry');
      expect(warnings.join('\n')).toContain('unset parameters');
      expect(mock.last.json).toEqual({ prompt: 'cat', model: 'Flux1schnell', seed: -1 });

      await client.images.generate({ prompt: 'cat', model: 'Flux1schnell' }); // inside the cooldown
      expect(modelCalls(mock)).toBe(1);

      now += 61_000;
      failing = false;
      await client.images.generate({ prompt: 'dog', model: 'Flux1schnell' });
      expect(mock.last.json.width).toBe(768);
      expect(mock.last.json.steps).toBe(4);
    },
  );

  it('a network error is transient', async () => {
    const warnings: string[] = [];
    const mock = new MockFetch()
      .on('GET', 'models', new TypeError('fetch failed'))
      .on('POST', 'images/generations', submitted());
    const client = cardClient(mock, { maxRetries: 0, logger: { warn: (m: string) => warnings.push(m), debug: () => {} } });
    await client.images.generate({ prompt: 'cat', model: 'Flux1schnell' });
    const cache = cardCache(client.http);
    expect(cache.retryAt).toBeGreaterThan(0);
    expect(cache.cards).toBeUndefined();
    expect(warnings.join('\n')).toContain('will retry');
  });

  it('concurrent calls share one catalogue fetch', async () => {
    const mock = new MockFetch()
      .on('GET', 'models', async () => {
        await new Promise((r) => setTimeout(r, 20));
        return { json: { data: [FLUX], meta: { last_page: 1 } } };
      })
      .on('POST', 'images/generations/price', priced(0.5));
    const client = cardClient(mock);
    await Promise.all(
      Array.from({ length: 12 }, () => client.images.generatePrice({ prompt: 'cat', model: 'Flux1schnell' })),
    );
    expect(modelCalls(mock)).toBe(1);
  });

  it('concurrent calls fetch every page once', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'images/generations/price', priced(0.5));
    const client = cardClient(mock);
    await Promise.all([1, 2, 3].map(() => client.images.generatePrice({ prompt: 'x', model: 'Flux1schnell' })));
    expect(modelCalls(mock)).toBe(2); // two catalogue pages, fetched once
  });

  it('fillModelDefaults: false disables filling and the catalogue fetch', async () => {
    const mock = withModels(new MockFetch())
      .on('POST', 'images/generations', submitted())
      .on('POST', 'images/generations/price', priced(0.5));
    const client = cardClient(mock, { fillModelDefaults: false });
    await client.images.generate({ prompt: 'cat', model: 'Flux1schnell' });
    expect(mock.last.json).toEqual({ prompt: 'cat', model: 'Flux1schnell' });
    await client.images.generatePrice({ prompt: 'cat', model: 'Flux1schnell' });
    expect(modelCalls(mock)).toBe(0);
  });

  it('one catalogue per client across generate and transform', async () => {
    const mock = withModels(new MockFetch())
      .on('POST', 'images/generations', submitted())
      .on('POST', 'images/edits', submitted());
    const client = cardClient(mock);
    await client.images.generate({ prompt: 'cat', model: 'Flux1schnell' });
    await client.images.transform({ prompt: 'x', model: 'Flux1schnell', image: PNG });
    const gen = mock.callsTo('images/generations', 'POST')[0]!.json;
    expect(gen.seed).toBe(-1);
    expect(gen.steps).toBe(4);
    expect(formFields(mock.last.form).steps).toBe('4');
    expect(modelCalls(mock)).toBe(2);
  });
});
