import { describe, expect, it } from 'vitest';
import { Job } from '../src/index.js';
import { MockFetch, formFields, formValues, makeClient, priced, submitted } from './helpers.js';

const HOOK = 'https://example.com/hook';
const SECRET = 's'.repeat(32);
const MODEL = 'LightOnOcr_3_4B_Q8';
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const PNG = bytes('fake-png-data');

describe('ocr.extract', () => {
  it('returns a Job', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr', submitted('ocr-uuid-123'));
    const client = makeClient(mock);
    const job = await client.ocr.extract({ image: PNG, model: MODEL });
    expect(job).toBeInstanceOf(Job);
    expect(job.requestId).toBe('ocr-uuid-123');
    expect(mock.last.path).toBe('/api/v2/images/ocr');
  });

  it('sends multipart', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr', submitted());
    const client = makeClient(mock);
    await client.ocr.extract({ image: PNG, model: MODEL });
    expect(mock.last.form).toBeDefined();
    expect(mock.last.json).toBeUndefined();
    const file = formValues(mock.last.form, 'image')[0] as File;
    expect(file.name).toBe('image.bin');
    expect(await file.text()).toBe('fake-png-data');
  });

  it('sends all parameters', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr', submitted());
    const client = makeClient(mock);
    await client.ocr.extract({
      image: PNG,
      model: MODEL,
      language: 'en',
      format: 'json',
      return_result_in_response: true,
      webhook_url: HOOK,
    });
    expect(formFields(mock.last.form)).toEqual({
      model: MODEL,
      language: 'en',
      format: 'json',
      return_result_in_response: '1',
      webhook_url: HOOK,
    });
  });

  it('sends return_result_in_response=false as 0', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr', submitted());
    const client = makeClient(mock);
    await client.ocr.extract({ image: PNG, model: MODEL, return_result_in_response: false });
    expect(formFields(mock.last.form).return_result_in_response).toBe('0');
  });

  it('sends only the model with minimal parameters', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr', submitted());
    const client = makeClient(mock);
    await client.ocr.extract({ image: PNG, model: MODEL });
    expect(formFields(mock.last.form)).toEqual({ model: MODEL });
  });

  it('hits the v2 path', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr', submitted('v2-job-123'));
    const client = makeClient(mock);
    const job = await client.ocr.extract({ image: bytes('img'), model: 'paddleocr' });
    expect(job.requestId).toBe('v2-job-123');
  });

  it('sends webhook_secret', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr', submitted());
    const client = makeClient(mock);
    await client.ocr.extract({ image: PNG, model: 'm', webhook_url: HOOK, webhook_secret: SECRET });
    expect(formFields(mock.last.form).webhook_secret).toBe(SECRET);
  });

  it('validates webhook fields before sending', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.ocr.extract({ image: PNG, model: 'm', webhook_secret: SECRET })).rejects.toThrow(
      'webhook_secret requires webhook_url',
    );
    expect(mock.calls).toHaveLength(0);
  });

  it('refuses a plain string as a file', async () => {
    const client = makeClient(new MockFetch());
    await expect(
      client.ocr.extract({ image: 'photo.png' as unknown as Uint8Array, model: 'm' }),
    ).rejects.toThrow(TypeError);
  });
});

describe('ocr.extractPrice', () => {
  it('quotes with an image', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr/price', priced(0.003));
    const client = makeClient(mock);
    const price = await client.ocr.extractPrice({ model: MODEL, image: PNG });
    expect(price.price).toBe(0.003);
  });

  it('quotes with dimensions as JSON', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr/price', priced(0.003));
    const client = makeClient(mock);
    const price = await client.ocr.extractPrice({ model: MODEL, width: 1024, height: 768 });
    expect(price.price).toBe(0.003);
    expect(mock.last.json).toEqual({ model: MODEL, width: 1024, height: 768 });
  });

  it('sends multipart with an image (model and language only)', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr/price', priced(0.003));
    const client = makeClient(mock);
    await client.ocr.extractPrice({ model: MODEL, image: bytes('fake'), language: 'en', width: 1, height: 2 });
    expect(mock.last.form).toBeDefined();
    expect(formFields(mock.last.form)).toEqual({ model: MODEL, language: 'en' });
    expect(formValues(mock.last.form, 'image')).toHaveLength(1);
  });

  it('sends JSON without an image', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr/price', priced(0.003));
    const client = makeClient(mock);
    await client.ocr.extractPrice({ model: MODEL, width: 512, height: 512 });
    expect(mock.last.headers.get('content-type')).toContain('application/json');
  });

  it('sends language in the JSON quote', async () => {
    const mock = new MockFetch().on('POST', 'images/ocr/price', priced(0.5));
    const client = makeClient(mock);
    await client.ocr.extractPrice({ model: 'm', width: 10, height: 20, language: 'en' });
    expect(mock.last.json).toEqual({ model: 'm', language: 'en', width: 10, height: 20 });
  });
});
