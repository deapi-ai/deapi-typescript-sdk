import { describe, expect, it } from 'vitest';
import {
  PROMPT_BOOSTER_TYPES,
  PROMPT_BOOSTER_TYPES_REQUIRING_IMAGE,
  parseEnhancePromptResult,
} from '../src/resources/prompts.js';
import { MockFetch, formFields, formValues, makeClient } from './helpers.js';

const ENHANCE_RESPONSE = { prompt: 'enhanced', negative_prompt: 'no blur' };
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const PNG = bytes('\x89PNG-bytes');

describe('prompts.enhance', () => {
  it('posts multipart even without an image and parses the result', async () => {
    const mock = new MockFetch().on('POST', 'prompts/enhancements', { json: ENHANCE_RESPONSE });
    const client = makeClient(mock);
    const result = await client.prompts.enhance({ prompt: 'a cat', type: 'images.generations', model_slug: 'sdxl' });
    expect(result.prompt).toBe('enhanced');
    expect(result.negative_prompt).toBe('no blur');
    expect(mock.last.path).toBe('/api/v2/prompts/enhancements');
    // The endpoint declares multipart/form-data only.
    expect(mock.last.form).toBeDefined();
    expect(mock.last.json).toBeUndefined();
    expect(formFields(mock.last.form)).toEqual({ prompt: 'a cat', type: 'images.generations', model_slug: 'sdxl' });
    expect(formValues(mock.last.form, 'image')).toHaveLength(0);
  });

  it('sends the image as a file part', async () => {
    const mock = new MockFetch().on('POST', 'prompts/enhancements', { json: ENHANCE_RESPONSE });
    const client = makeClient(mock);
    await client.prompts.enhance({ prompt: 'a cat', type: 'images.edits', model_slug: 'sdxl-edit', image: bytes('img') });
    const file = formValues(mock.last.form, 'image')[0] as File;
    expect(file).toBeInstanceOf(Blob);
    expect(await file.text()).toBe('img');
  });

  it('sends negative_prompt when set', async () => {
    const mock = new MockFetch().on('POST', 'prompts/enhancements', { json: ENHANCE_RESPONSE });
    const client = makeClient(mock);
    await client.prompts.enhance({ prompt: 'a cat', type: 'audio.speech', model_slug: 'm', negative_prompt: 'blur' });
    expect(formFields(mock.last.form).negative_prompt).toBe('blur');
  });

  it.each([
    ['audio.speech', undefined],
    ['audio.music', undefined],
    ['videos.generations', undefined],
    ['videos.animations', bytes('img')],
    ['images.edits', bytes('img')],
  ] as const)('sends type %s and the optional image', async (type, image) => {
    const mock = new MockFetch().on('POST', 'prompts/enhancements', { json: ENHANCE_RESPONSE });
    const client = makeClient(mock);
    const result = await client.prompts.enhance({ prompt: 'a cat', type, model_slug: 'some-model', image });
    expect(result.prompt).toBe('enhanced');
    const fields = formFields(mock.last.form);
    expect(fields.type).toBe(type);
    expect(fields.model_slug).toBe('some-model');
    expect(formValues(mock.last.form, 'image')).toHaveLength(image !== undefined ? 1 : 0);
  });

  it('sends type and model_slug; negative_prompt null becomes null', async () => {
    const mock = new MockFetch().on('POST', 'prompts/enhancements', {
      json: { prompt: 'better', negative_prompt: null },
    });
    const client = makeClient(mock);
    const result = await client.prompts.enhance({ prompt: 'a cat', type: 'audio.music', model_slug: 'AceStep_1_5_XL_Turbo_INT8' });
    expect(result.prompt).toBe('better');
    expect(result.negative_prompt).toBeNull();
    expect(formFields(mock.last.form)).toMatchObject({ type: 'audio.music', model_slug: 'AceStep_1_5_XL_Turbo_INT8' });
  });

  it('accepts a data-wrapped response', async () => {
    const mock = new MockFetch().on('POST', 'prompts/enhancements', { json: { data: { prompt: 'wrapped' } } });
    const client = makeClient(mock);
    const result = await client.prompts.enhance({ prompt: 'cat', type: 'images.generations', model_slug: 'sdxl' });
    expect(result).toEqual({ prompt: 'wrapped', negative_prompt: null });
  });

  it('rejects a response without a prompt', async () => {
    const mock = new MockFetch().on('POST', 'prompts/enhancements', { json: { negative_prompt: 'x' } });
    const client = makeClient(mock);
    await expect(
      client.prompts.enhance({ prompt: 'cat', type: 'images.generations', model_slug: 'sdxl' }),
    ).rejects.toThrow(TypeError);
  });
});

describe('prompts.enhancePrice', () => {
  it('returns a PriceResult (data-wrapped)', async () => {
    const mock = new MockFetch().on('POST', 'prompts/enhancements/price', { json: { data: { price: 0.001 } } });
    const client = makeClient(mock);
    const price = await client.prompts.enhancePrice({ prompt: 'a cat', type: 'images.generations', model_slug: 'sdxl' });
    expect(price.price).toBe(0.001);
    expect(mock.last.path).toBe('/api/v2/prompts/enhancements/price');
    expect(mock.last.form).toBeDefined();
  });

  it('parses a top-level price and sends the image', async () => {
    const mock = new MockFetch().on('POST', 'prompts/enhancements/price', { json: { price: 0.01 } });
    const client = makeClient(mock);
    const result = await client.prompts.enhancePrice({ prompt: 'a cat', type: 'images.edits', model_slug: 'm', image: PNG });
    expect(result.price).toBe(0.01);
    expect(formValues(mock.last.form, 'image')).toHaveLength(1);
  });
});

describe('prompt booster types', () => {
  it('exports the accepted booster types', () => {
    expect(new Set(PROMPT_BOOSTER_TYPES)).toEqual(
      new Set([
        'images.generations',
        'images.edits',
        'videos.generations',
        'videos.animations',
        'audio.speech',
        'audio.music',
      ]),
    );
    expect([...PROMPT_BOOSTER_TYPES_REQUIRING_IMAGE]).toEqual(['images.edits', 'videos.animations']);
  });

  it('parseEnhancePromptResult validates the shape', () => {
    expect(parseEnhancePromptResult({ prompt: 'p' })).toEqual({ prompt: 'p', negative_prompt: null });
    expect(() => parseEnhancePromptResult({ prompt: 'p', negative_prompt: 3 })).toThrow(TypeError);
    expect(() => parseEnhancePromptResult(null)).toThrow(TypeError);
  });
});
