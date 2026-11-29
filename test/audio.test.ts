import { describe, expect, it } from 'vitest';
import { Job } from '../src/index.js';
import { MockFetch, formFields, formValues, makeClient, priced, submitted, type RecordedRequest } from './helpers.js';

const HOOK = 'https://example.com/hook';
const SECRET = 's'.repeat(32);
const BYTES = (s: string): Uint8Array => new TextEncoder().encode(s);

const isMultipart = (req: RecordedRequest): boolean => req.form !== undefined;

// --- model-card fixtures (fillModelDefaults) ---
const FLUX = { slug: 'Flux1schnell', info: { defaults: { steps: 4, width: 768, height: 768 } } };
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
const PAGE1: unknown[] = [FLUX];
const PAGE2: unknown[] = [TTS, MUSIC, MUSIC_RANGE];

/** Serve the paginated catalogue on `GET /models`. */
function withModels(mock: MockFetch, pages: unknown[][] = [PAGE1, PAGE2]): MockFetch {
  return mock.on('GET', 'models', (req) => {
    const page = Number(req.url.searchParams.get('page') ?? '1');
    return { json: { data: pages[page - 1], meta: { current_page: page, last_page: pages.length } } };
  });
}

describe('audio.synthesize (TTS)', () => {
  it('sends JSON without ref_audio and returns a Job', async () => {
    const mock = new MockFetch().on('POST', 'audio/speech', submitted('audio-job-123'));
    const client = makeClient(mock);
    const job = await client.audio.synthesize({
      text: 'Hello world',
      model: 'tts-v1',
      lang: 'en',
      format: 'mp3',
      speed: 1.0,
      sample_rate: 22050,
      mode: 'custom_voice',
      voice: 'alloy',
    });
    expect(job).toBeInstanceOf(Job);
    expect(job.requestId).toBe('audio-job-123');
    expect(mock.last.path).toBe('/api/v2/audio/speech');
    expect(mock.last.headers.get('content-type')).toContain('application/json');
    expect(mock.last.json).toEqual({
      text: 'Hello world',
      model: 'tts-v1',
      lang: 'en',
      format: 'mp3',
      speed: 1,
      sample_rate: 22050,
      mode: 'custom_voice',
      voice: 'alloy',
    });
  });

  it('voice clone with ref_audio is multipart', async () => {
    const mock = new MockFetch().on('POST', 'audio/speech', submitted('audio-job-123'));
    const client = makeClient(mock);
    const job = await client.audio.synthesize({
      text: 'Clone this voice',
      model: 'tts-v1',
      lang: 'en',
      format: 'wav',
      speed: 1.0,
      sample_rate: 22050,
      mode: 'voice_clone',
      ref_audio: BYTES('fake-audio-bytes'),
      ref_text: 'reference transcript',
    });
    expect(job.requestId).toBe('audio-job-123');
    expect(isMultipart(mock.last)).toBe(true);
    expect(formFields(mock.last.form)).toEqual({
      text: 'Clone this voice',
      model: 'tts-v1',
      lang: 'en',
      format: 'wav',
      speed: '1',
      sample_rate: '22050',
      mode: 'voice_clone',
      ref_text: 'reference transcript',
    });
    const [file] = formValues(mock.last.form, 'ref_audio');
    expect(file).toBeInstanceOf(File);
    expect(await (file as File).text()).toBe('fake-audio-bytes');
  });

  it('minimal request omits mode, voice and webhook', async () => {
    const mock = new MockFetch().on('POST', 'audio/speech', submitted());
    const client = makeClient(mock);
    await client.audio.synthesize({
      text: 'test',
      model: 'tts-v1',
      lang: 'en',
      format: 'mp3',
      speed: 1.0,
      sample_rate: 22050,
    });
    expect(mock.last.json).not.toHaveProperty('mode');
    expect(mock.last.json).not.toHaveProperty('voice');
    expect(mock.last.json).not.toHaveProperty('webhook_url');
  });

  it('leaves card defaults unset when filling is off', async () => {
    const mock = new MockFetch().on('POST', 'audio/speech', submitted());
    const client = makeClient(mock);
    await client.audio.synthesize({ text: 'hello there', model: 'Kokoro' });
    expect(mock.last.json).toEqual({ text: 'hello there', model: 'Kokoro' });
  });

  it('sends explicit values and webhook fields', async () => {
    const mock = new MockFetch().on('POST', 'audio/speech', submitted());
    const client = makeClient(mock);
    await client.audio.synthesize({
      text: 'hello there',
      model: 'Kokoro',
      lang: 'en-us',
      format: 'mp3',
      speed: 1.0,
      sample_rate: 24000,
      voice: 'af_alloy',
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    expect(mock.last.json.lang).toBe('en-us');
    expect(mock.last.json.sample_rate).toBe(24000);
    expect(mock.last.json.webhook_secret).toBe(SECRET);

    await client.audio.synthesize({ text: 'hello there', model: 'm', webhook_url: HOOK, webhook_secret: SECRET });
    expect(mock.last.json).toEqual({ text: 'hello there', model: 'm', webhook_url: HOOK, webhook_secret: SECRET });
  });

  it('ref_audio multipart carries webhook fields and no unset fields', async () => {
    const mock = new MockFetch().on('POST', 'audio/speech', submitted());
    const client = makeClient(mock);
    await client.audio.synthesize({
      text: 'hello there',
      model: 'm',
      mode: 'voice_clone',
      ref_audio: BYTES('RIFF'),
      ref_text: 'hi',
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    expect(isMultipart(mock.last)).toBe(true);
    const fields = formFields(mock.last.form);
    expect(formValues(mock.last.form, 'ref_audio')).toHaveLength(1);
    expect(fields.webhook_secret).toBe(SECRET);
    expect(fields).not.toHaveProperty('lang');
  });

  it('validates the webhook before sending', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.audio.synthesize({ text: 'hello there', model: 'm', webhook_secret: SECRET })).rejects.toThrow(
      'webhook_secret requires webhook_url',
    );
    expect(mock.calls).toHaveLength(0);
  });

  it('rejects a plain string as ref_audio', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(
      client.audio.synthesize({ text: 'x', model: 'm', ref_audio: 'voice.wav' as never }),
    ).rejects.toThrow(TypeError);
    expect(mock.calls).toHaveLength(0);
  });
});

describe('audio.synthesizePrice', () => {
  it('quotes with text', async () => {
    const mock = new MockFetch().on('POST', 'audio/speech/price', priced(0.1));
    const client = makeClient(mock);
    const price = await client.audio.synthesizePrice({
      text: 'Hello world',
      model: 'tts-v1',
      lang: 'en',
      format: 'mp3',
      speed: 1.0,
      sample_rate: 22050,
    });
    expect(price.price).toBe(0.1);
    expect(mock.last.path).toBe('/api/v2/audio/speech/price');
  });

  it('quotes with count_text', async () => {
    const mock = new MockFetch().on('POST', 'audio/speech/price', priced(0.1));
    const client = makeClient(mock);
    const price = await client.audio.synthesizePrice({
      count_text: 500,
      model: 'tts-v1',
      lang: 'en',
      format: 'mp3',
      speed: 1.0,
      sample_rate: 22050,
    });
    expect(price.price).toBe(0.1);
    expect(mock.last.json.count_text).toBe(500);
    expect(mock.last.json).not.toHaveProperty('text');
  });

  it('sends only what was set', async () => {
    const mock = new MockFetch().on('POST', 'audio/speech/price', priced(0.5));
    const client = makeClient(mock);
    await client.audio.synthesizePrice({ model: 'Kokoro', count_text: 100 });
    expect(mock.last.json).toEqual({ model: 'Kokoro', count_text: 100 });
    await client.audio.synthesizePrice({ model: 'm', text: 'hello' });
    expect(mock.last.json).toEqual({ model: 'm', text: 'hello' });
  });
});

describe('audio.compose (music)', () => {
  it('sends JSON with every field', async () => {
    const mock = new MockFetch().on('POST', 'audio/music', submitted('audio-job-123'));
    const client = makeClient(mock);
    const job = await client.audio.compose({
      caption: 'upbeat electronic dance track',
      model: 'music-v1',
      duration: 30.0,
      inference_steps: 50,
      guidance_scale: 7.0,
      seed: 42,
      format: 'mp3',
      lyrics: 'la la la',
      bpm: 120,
    });
    expect(job.requestId).toBe('audio-job-123');
    expect(mock.last.path).toBe('/api/v2/audio/music');
    expect(mock.last.json).toEqual({
      caption: 'upbeat electronic dance track',
      model: 'music-v1',
      duration: 30,
      inference_steps: 50,
      guidance_scale: 7,
      seed: 42,
      format: 'mp3',
      lyrics: 'la la la',
      bpm: 120,
    });
  });

  it('minimal request omits optional fields', async () => {
    const mock = new MockFetch().on('POST', 'audio/music', submitted());
    const client = makeClient(mock);
    await client.audio.compose({
      caption: 'test',
      model: 'music-v1',
      duration: 10.0,
      inference_steps: 20,
      guidance_scale: 5.0,
      seed: 1,
      format: 'wav',
    });
    for (const key of ['lyrics', 'bpm', 'keyscale']) expect(mock.last.json).not.toHaveProperty(key);
  });

  it('is JSON without reference_audio', async () => {
    const mock = new MockFetch().on('POST', 'audio/music', submitted());
    const client = makeClient(mock);
    await client.audio.compose({ caption: 'lofi', model: 'AceStep_1_5_XL_Turbo_INT8', duration: 30, lyrics: '[Instrumental]' });
    expect(isMultipart(mock.last)).toBe(false);
    expect(mock.last.json).toEqual({
      caption: 'lofi',
      model: 'AceStep_1_5_XL_Turbo_INT8',
      duration: 30,
      lyrics: '[Instrumental]',
    });
  });

  it('reference_audio makes it multipart', async () => {
    const mock = new MockFetch().on('POST', 'audio/music', submitted());
    const client = makeClient(mock);
    await client.audio.compose({
      caption: 'lofi',
      model: 'm',
      duration: 30,
      lyrics: '[Instrumental]',
      reference_audio: BYTES('ID3'),
      seed: 7,
      bpm: 90,
      timesignature: 4,
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    expect(isMultipart(mock.last)).toBe(true);
    expect(formValues(mock.last.form, 'reference_audio')).toHaveLength(1);
    const fields = formFields(mock.last.form);
    expect(fields).toMatchObject({ seed: '7', timesignature: '4', webhook_secret: SECRET, duration: '30' });
    expect(fields).not.toHaveProperty('inference_steps');
    expect(fields).not.toHaveProperty('format');
  });

  it('sends explicit card params', async () => {
    const mock = new MockFetch().on('POST', 'audio/music', submitted());
    const client = makeClient(mock);
    await client.audio.compose({
      caption: 'c',
      model: 'm',
      duration: 10,
      inference_steps: 8,
      guidance_scale: 1.0,
      seed: -1,
      format: 'mp3',
    });
    expect(mock.last.json).toMatchObject({ inference_steps: 8, guidance_scale: 1, seed: -1, format: 'mp3' });
  });

  it('validates the webhook before sending', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.audio.compose({ caption: 'c', model: 'm', duration: 10, webhook_secret: SECRET })).rejects.toThrow(
      Error,
    );
    await expect(
      client.audio.compose({
        caption: 'c',
        model: 'm',
        duration: 10,
        reference_audio: BYTES('ID3'),
        webhook_url: HOOK,
        webhook_secret: 'x',
      }),
    ).rejects.toThrow('webhook_secret must be 32-255 characters');
    expect(mock.calls).toHaveLength(0);
  });
});

describe('audio.composePrice', () => {
  it('sends only the set fields', async () => {
    const mock = new MockFetch().on('POST', 'audio/music/price', priced(0.1));
    const client = makeClient(mock);
    const price = await client.audio.composePrice({ model: 'music-v1', duration: 30.0, inference_steps: 50 });
    expect(price.price).toBe(0.1);
    expect(mock.last.path).toBe('/api/v2/audio/music/price');
    expect(Object.keys(mock.last.json).sort()).toEqual(['duration', 'inference_steps', 'model']);
  });

  it('inference_steps is optional', async () => {
    const mock = new MockFetch().on('POST', 'audio/music/price', priced(0.5));
    const client = makeClient(mock);
    await client.audio.composePrice({ model: 'm', duration: 30 });
    expect(mock.last.json).toEqual({ model: 'm', duration: 30 });
    await client.audio.composePrice({ model: 'm', duration: 30, inference_steps: 8 });
    expect(mock.last.json.inference_steps).toBe(8);
  });
});

describe('audio model-card defaults', () => {
  it('fills TTS job and price from the card; explicit values win', async () => {
    const mock = withModels(new MockFetch())
      .on('POST', 'audio/speech', submitted())
      .on('POST', 'audio/speech/price', priced(0.5));
    const client = makeClient(mock, { fillModelDefaults: true });
    await client.audio.synthesize({ text: 'hi', model: 'Chatterbox', speed: 1.5 });
    expect(mock.callsTo('audio/speech', 'POST').at(-1)!.json).toEqual({
      text: 'hi',
      model: 'Chatterbox',
      lang: 'en',
      speed: 1.5,
      format: 'mp3',
      sample_rate: 24000,
      voice: 'default',
    });
    await client.audio.synthesizePrice({ model: 'Chatterbox', text: 'hi' });
    expect(mock.last.json).toMatchObject({ sample_rate: 24000, voice: 'default' });
    expect(mock.callsTo('models', 'GET')).toHaveLength(2); // two pages, fetched once
  });

  it('stringifies filled values in a multipart TTS body', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'audio/speech', submitted());
    const client = makeClient(mock, { fillModelDefaults: true });
    await client.audio.synthesize({ text: 'hi', model: 'Chatterbox', mode: 'voice_clone', ref_audio: BYTES('RIFF') });
    expect(formFields(mock.last.form)).toEqual({
      text: 'hi',
      model: 'Chatterbox',
      mode: 'voice_clone',
      lang: 'en',
      speed: '1',
      format: 'mp3',
      sample_rate: '24000',
    });
  });

  it('fills TTS mode and voice from the card features', async () => {
    // Live API: a missing mode means custom_voice, which then requires a voice and is rejected
    // by design-only models.
    const design = {
      slug: 'Design',
      info: {
        defaults: { lang: 'English', speed: 1, voice: 'default', format: 'mp3', sample_rate: 24000 },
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
    const mock = withModels(new MockFetch(), [[...PAGE1, design, clone], PAGE2]).on(
      'POST',
      'audio/speech',
      submitted(),
    );
    const client = makeClient(mock, { fillModelDefaults: true });

    await client.audio.synthesize({ text: 'hi', model: 'Design', instruct: 'calm' });
    expect(mock.last.json.mode).toBe('voice_design');
    expect(mock.last.json).not.toHaveProperty('voice');

    await client.audio.synthesize({ text: 'hi', model: 'Clone', ref_audio: BYTES('\x89PNG-bytes') });
    expect(formFields(mock.last.form).mode).toBe('voice_clone');

    await client.audio.synthesize({ text: 'hi', model: 'Design', mode: 'voice_design', voice: 'x' });
    expect(mock.last.json.voice).toBe('x'); // explicit values win
  });

  it('fills music seed, format and limit-pinned steps / guidance', async () => {
    const mock = withModels(new MockFetch())
      .on('POST', 'audio/music', submitted())
      .on('POST', 'audio/music/price', priced(0.5));
    const client = makeClient(mock, { fillModelDefaults: true });
    await client.audio.compose({ caption: 'c', model: 'Ace', duration: 30, lyrics: '[Instrumental]' });
    const body = mock.last.json;
    expect(body.format).toBe('mp3');
    expect(body.seed).toBe(-1);
    expect(body.inference_steps).toBe(8); // pinned by limits
    expect(body.guidance_scale).toBe(1);
    expect(body).toHaveProperty('lyrics');
    await client.audio.composePrice({ model: 'Ace', duration: 30 });
    expect(mock.last.json.inference_steps).toBe(8);
    expect(mock.last.json).not.toHaveProperty('seed');
  });

  it('does not derive music params from unpinned limits', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'audio/music', submitted());
    const client = makeClient(mock, { fillModelDefaults: true });
    await client.audio.compose({ caption: 'c', model: 'AceRange', duration: 30 });
    expect(mock.last.json).not.toHaveProperty('inference_steps');
    expect(mock.last.json.guidance_scale).toBe(1);
  });

  it('stringifies filled music values in a multipart body', async () => {
    const mock = withModels(new MockFetch()).on('POST', 'audio/music', submitted());
    const client = makeClient(mock, { fillModelDefaults: true });
    await client.audio.compose({ caption: 'c', model: 'Ace', duration: 30, reference_audio: BYTES('ID3') });
    expect(formFields(mock.last.form)).toMatchObject({
      format: 'mp3',
      seed: '-1',
      inference_steps: '8',
      guidance_scale: '1',
    });
  });
});
