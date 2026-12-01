/**
 * Model-card filling with cards shaped like the live catalogue (`GET /api/v2/models`): a quote is
 * filled exactly like its job, image edits keep the source size, and a TTS voice belongs to the
 * requested language.
 */
import { describe, expect, it } from 'vitest';
import { IMAGE_EDIT_KEYS, IMAGE_KEYS, MUSIC_KEYS, MUSIC_PRICE_KEYS, TTS_KEYS, UPSCALE_KEYS, VIDEO_KEYS } from '../src/cards.js';
import type { DeapiClient } from '../src/index.js';
import { MockFetch, formFields, makeClient, priced, submitted, type RecordedRequest } from './helpers.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x2d, 0x62, 0x79, 0x74, 0x65, 0x73]);
const AUDIO = new TextEncoder().encode('ID3-audio');

// Trimmed copies of catalogue entries (defaults, limits and features as the API publishes them).
const FLUX_KLEIN = {
  slug: 'Flux_2_Klein_4B_BF16',
  inference_types: ['txt2img', 'img2img'],
  info: {
    defaults: { steps: 4, width: 1024, height: 1024, prompt: 'Prompt', quality: null },
    limits: { min_steps: 4, max_steps: 4, min_width: 256, max_width: 1536, min_height: 256, max_height: 1536 },
    features: { supports_steps: true, supports_custom_output_size: true },
  },
};
const GPT_IMAGE = {
  slug: 'gpt-image-2.6',
  inference_types: ['img2img', 'txt2img'],
  info: {
    defaults: { width: 1024, height: 768, prompt: 'Ai image', quality: 'medium' },
    limits: { min_width: 640, max_width: 3840, min_height: 640, max_height: 3840 },
    features: { supports_steps: false, supports_quality: true, supports_custom_output_size: true },
  },
};
const QWEN_EDIT = {
  slug: 'QwenImageEdit_Plus_NF4',
  inference_types: ['img2img'],
  info: {
    defaults: { steps: 40, width: 768, height: 768, prompt: 'Prompt', quality: null, negative_prompt: 'Negative prompt' },
    limits: { min_steps: 1, max_steps: 50, min_width: 256, max_width: 1024, min_height: 256, max_height: 1024 },
    features: { supports_steps: true, supports_custom_output_size: false },
  },
};
const LTX = {
  slug: 'Ltx2_3_22B_Dist_INT8',
  inference_types: ['img2video', 'txt2video', 'audio2video'],
  info: {
    defaults: { fps: 24, width: 768, frames: 120, height: 768, prompt: 'Prompt' },
    limits: { min_fps: 24, max_fps: 24, min_frames: 49, max_frames: 241, min_width: 512, max_width: 1024 },
    features: { supports_steps: false, supports_guidance: false },
  },
};
const VEO = {
  slug: 'veo-3.1',
  inference_types: ['txt2video'],
  info: {
    defaults: { fps: 24, steps: 1, width: 1280, frames: 97, height: 720, prompt: 'Generate a test video' },
    limits: { min_fps: 24, max_fps: 24, min_steps: 1, max_steps: 1, min_frames: 97, max_frames: 193 },
  },
};
const KOKORO = {
  slug: 'Kokoro',
  inference_types: ['txt2audio'],
  info: {
    defaults: { lang: 'en-us', speed: 1, voice: 'af_alloy', format: 'mp3', sample_rate: 24000 },
    limits: { min_speed: 0.5, max_speed: 2 },
    features: { supports_voice_clone: false, supports_custom_voice: true, supports_voice_design: false },
  },
  languages: [
    {
      name: 'English (US)',
      slug: 'en-us',
      voices: [
        { name: 'Alloy', slug: 'af_alloy', gender: 'male' },
        { name: 'Aoede', slug: 'af_aoede', gender: 'female' },
      ],
    },
    {
      name: 'English (GB)',
      slug: 'en-gb',
      voices: [
        { name: 'Alice', slug: 'bf_alice', gender: 'female' },
        { name: 'Emma', slug: 'bf_emma', gender: 'female' },
      ],
    },
    { name: 'French', slug: 'fr-fr', voices: [{ name: 'Siwis', slug: 'ff_siwis', gender: 'female' }] },
    { name: 'Quiet', slug: 'qq', voices: [] },
  ],
};
const QWEN_TTS = {
  slug: 'Qwen3_TTS_12Hz_1_7B_CustomVoice',
  inference_types: ['txt2audio'],
  info: {
    defaults: { lang: 'English', speed: 1, voice: 'Vivian', format: 'mp3', sample_rate: 24000 },
    limits: { min_speed: 1, max_speed: 1 },
    features: { supports_voice_clone: false, supports_custom_voice: true, supports_voice_design: false },
  },
  languages: [
    { name: 'English', slug: 'English', voices: [{ name: 'Vivian', slug: 'Vivian' }, { name: 'Ryan', slug: 'Ryan' }] },
    { name: 'French', slug: 'French', voices: [{ name: 'Vivian', slug: 'Vivian' }, { name: 'Serena', slug: 'Serena' }] },
  ],
};
const QWEN_DESIGN = {
  slug: 'Qwen3_TTS_12Hz_1_7B_VoiceDesign',
  inference_types: ['txt2audio'],
  info: {
    defaults: { lang: 'English', speed: 1, voice: 'default', format: 'mp3', sample_rate: 24000 },
    features: { supports_voice_clone: false, supports_custom_voice: false, supports_voice_design: true },
  },
  languages: [{ name: 'English', slug: 'English', voices: [] }],
};
const ACE_TURBO = {
  slug: 'AceStep_1_5_XL_Turbo_INT8',
  inference_types: ['txt2music'],
  info: {
    defaults: { steps: 8, format: 'mp3', guidance: 1 },
    limits: { min_steps: 8, max_steps: 8, min_guidance: 1, max_guidance: 1, min_duration: 10, max_duration: 300 },
  },
};
const MINIMAX_MUSIC = {
  slug: 'MiniMaxMusic3_11B_INT8',
  inference_types: ['txt2music'],
  info: {
    defaults: { format: 'mp3' },
    limits: { min_steps: 30, max_steps: 30, min_guidance: 1.7, max_guidance: 1.7, min_duration: 20, max_duration: 300 },
  },
};
const UPSCALE_LIMITS = { max_side: 1344, min_side: 128, max_width: 1344, min_width: 128, max_video_duration_seconds: 11 };
const FLASHVSR = {
  slug: 'FlashVSR_Tiny',
  inference_types: ['vid-upscale'],
  info: { limits: { ...UPSCALE_LIMITS, min_scale: 2, max_scale: 4 } },
};
const FLASHVSR_DEFAULT = {
  slug: 'FlashVSR_Default',
  inference_types: ['vid-upscale'],
  info: { defaults: { scale: 3 }, limits: { ...UPSCALE_LIMITS, min_scale: 2, max_scale: 4 } },
};
const ONLY_MAX = { slug: 'Upscale_OnlyMax', inference_types: ['vid-upscale'], info: { limits: { min_scale: null, max_scale: 4 } } };
const REALESRGAN_VID = {
  slug: 'RealESRGAN_Vid_x2',
  inference_types: ['vid-upscale'],
  info: { limits: { ...UPSCALE_LIMITS, min_scale: null, max_scale: null } },
};
const TTS_NO_LANG_DEFAULT = {
  slug: 'Tts_NoLangDefault',
  inference_types: ['txt2audio'],
  info: { defaults: { voice: 'v_default', format: 'mp3' }, features: { supports_custom_voice: true } },
  languages: [{ slug: 'en', voices: [{ slug: 'v_en' }] }],
};
const CATALOGUE = [
  [FLUX_KLEIN, GPT_IMAGE, QWEN_EDIT, LTX, VEO],
  [KOKORO, QWEN_TTS, QWEN_DESIGN, ACE_TURBO, MINIMAX_MUSIC],
  [FLASHVSR, FLASHVSR_DEFAULT, ONLY_MAX, REALESRGAN_VID, TTS_NO_LANG_DEFAULT],
];

function setup(): { client: DeapiClient; mock: MockFetch } {
  const mock = new MockFetch()
    .on('GET', 'models', (req) => {
      const page = Number(req.url.searchParams.get('page') ?? '1');
      return { json: { data: CATALOGUE[page - 1] ?? [], meta: { current_page: page, last_page: CATALOGUE.length } } };
    })
    .on('POST', /\/price$/, priced(0.5))
    .on('POST', /.*/, submitted());
  return { client: makeClient(mock, { fillModelDefaults: true }), mock };
}

/** The request's body fields (JSON or multipart) as strings, restricted to `keys`. */
function cardFields(req: RecordedRequest, keys: readonly string[]): Record<string, string> {
  const all: Record<string, unknown> = req.form ? formFields(req.form) : (req.json as Record<string, unknown>);
  const out: Record<string, string> = {};
  for (const key of keys) if (all[key] !== undefined) out[key] = String(all[key]);
  return out;
}

const lastTwo = (mock: MockFetch): [RecordedRequest, RecordedRequest] => {
  const posts = mock.calls.filter((c) => c.method === 'POST');
  return [posts[posts.length - 2]!, posts[posts.length - 1]!];
};

describe('a quote is filled like its job', () => {
  it.each([FLUX_KLEIN.slug, GPT_IMAGE.slug])('images.generate / generatePrice (%s)', async (model) => {
    const { client, mock } = setup();
    await client.images.generate({ prompt: 'cat', model });
    await client.images.generatePrice({ prompt: 'cat', model });
    const [job, quote] = lastTwo(mock);
    const keys = [...IMAGE_KEYS, 'seed'];
    expect(cardFields(quote, keys)).toEqual(cardFields(job, keys));
    expect(cardFields(job, keys)).toMatchObject({ width: expect.any(String), seed: '-1' });
  });

  it.each([FLUX_KLEIN.slug, GPT_IMAGE.slug, QWEN_EDIT.slug])('images.transform / transformPrice (%s)', async (model) => {
    const { client, mock } = setup();
    const keys = ['width', 'height', ...IMAGE_EDIT_KEYS, 'seed'];
    await client.images.transform({ prompt: 'x', model, image: PNG });
    await client.images.transformPrice({ prompt: 'x', model, image: PNG });
    let [job, quote] = lastTwo(mock);
    expect(cardFields(quote, keys)).toEqual(cardFields(job, keys));
    expect(cardFields(job, keys)).not.toHaveProperty('width');
    expect(cardFields(job, keys)).not.toHaveProperty('height');
    expect(cardFields(job, keys).seed).toBe('-1');

    await client.images.transformPrice({ prompt: 'x', model }); // JSON quote, no image
    [, quote] = lastTwo(mock);
    expect(cardFields(quote, keys)).toEqual(cardFields(job, keys));
  });

  it.each([LTX.slug, VEO.slug])('video.generate / generatePrice (%s)', async (model) => {
    const { client, mock } = setup();
    await client.video.generate({ prompt: 'p', model });
    await client.video.generatePrice({ prompt: 'p', model });
    const [job, quote] = lastTwo(mock);
    expect(cardFields(quote, VIDEO_KEYS)).toEqual(cardFields(job, VIDEO_KEYS));
    expect(cardFields(job, VIDEO_KEYS)).toMatchObject({ width: expect.any(String), fps: '24' });
    expect(cardFields(job, ['seed'])).toEqual({ seed: '-1' });
    expect(quote.json).not.toHaveProperty('seed'); // the video quotes take no seed
  });

  it('video.animate / animatePrice and generateFromAudio / generateFromAudioPrice', async () => {
    const { client, mock } = setup();
    await client.video.animate({ prompt: 'p', model: LTX.slug, first_frame_image: PNG });
    await client.video.animatePrice({ model: LTX.slug });
    let [job, quote] = lastTwo(mock);
    expect(cardFields(quote, VIDEO_KEYS)).toEqual(cardFields(job, VIDEO_KEYS));
    expect(cardFields(job, VIDEO_KEYS).frames).toBe('120');

    await client.video.generateFromAudio({ prompt: 'p', model: LTX.slug, audio: AUDIO });
    await client.video.generateFromAudioPrice({ model: LTX.slug });
    [job, quote] = lastTwo(mock);
    expect(cardFields(quote, VIDEO_KEYS)).toEqual(cardFields(job, VIDEO_KEYS));
  });

  it.each([
    [KOKORO.slug, undefined],
    [KOKORO.slug, 'fr-fr'],
    [QWEN_TTS.slug, 'French'],
    [QWEN_DESIGN.slug, undefined],
  ])('audio.synthesize / synthesizePrice (%s, lang %s)', async (model, lang) => {
    const { client, mock } = setup();
    const keys = [...TTS_KEYS, 'mode', 'voice'];
    await client.audio.synthesize({ text: 'Bonjour à tous', model, lang });
    await client.audio.synthesizePrice({ text: 'Bonjour à tous', model, lang });
    const [job, quote] = lastTwo(mock);
    expect(cardFields(quote, keys)).toEqual(cardFields(job, keys));
  });

  it.each([ACE_TURBO.slug, MINIMAX_MUSIC.slug])('audio.compose / composePrice (%s)', async (model) => {
    const { client, mock } = setup();
    expect(MUSIC_PRICE_KEYS).toEqual(MUSIC_KEYS);
    await client.audio.compose({ caption: 'calm piano', model, duration: 30, lyrics: '[Instrumental]' });
    await client.audio.composePrice({ model, duration: 30 });
    const [job, quote] = lastTwo(mock);
    expect(cardFields(quote, MUSIC_KEYS)).toEqual(cardFields(job, MUSIC_KEYS));
    expect(Object.keys(cardFields(job, MUSIC_KEYS)).sort()).toEqual(['format', 'guidance_scale', 'inference_steps']);
    expect(quote.json).not.toHaveProperty('seed'); // the music quote takes no seed
  });
});

describe('image edits keep the source size', () => {
  it('width / height are not filled, even on a model with custom output sizes', async () => {
    const { client, mock } = setup();
    await client.images.transform({ prompt: 'x', model: GPT_IMAGE.slug, images: [PNG, PNG] });
    expect(formFields(mock.last.form)).toEqual({ prompt: 'x', model: GPT_IMAGE.slug, seed: '-1' });
  });

  it('a size the caller sets is sent to the job and the quote', async () => {
    const { client, mock } = setup();
    await client.images.transform({ prompt: 'x', model: GPT_IMAGE.slug, image: PNG, width: 1536, height: 1024 });
    await client.images.transformPrice({ prompt: 'x', model: GPT_IMAGE.slug, width: 1536, height: 1024 });
    const [job, quote] = lastTwo(mock);
    expect(cardFields(job, ['width', 'height'])).toEqual({ width: '1536', height: '1024' });
    expect(cardFields(quote, ['width', 'height'])).toEqual({ width: '1536', height: '1024' });
  });

  it('text-to-image still fills width / height from the card', async () => {
    const { client, mock } = setup();
    await client.images.generate({ prompt: 'x', model: QWEN_EDIT.slug });
    expect(mock.last.json).toMatchObject({ width: 768, height: 768, steps: 40 });
  });
});

describe('a TTS voice belongs to the requested language', () => {
  const synth = async (params: { model: string; lang?: string; voice?: string; mode?: string }) => {
    const { client, mock } = setup();
    await client.audio.synthesize({ text: 'Hello there', ...params });
    return mock.last.json as Record<string, unknown>;
  };

  it("keeps the card's default voice when the language offers it", async () => {
    expect(await synth({ model: KOKORO.slug })).toMatchObject({ lang: 'en-us', voice: 'af_alloy' });
    expect(await synth({ model: QWEN_TTS.slug, lang: 'French' })).toMatchObject({ voice: 'Vivian' });
  });

  it("uses the language's first voice when the default is not one of its voices", async () => {
    expect(await synth({ model: KOKORO.slug, lang: 'fr-fr' })).toMatchObject({ lang: 'fr-fr', voice: 'ff_siwis' });
    expect(await synth({ model: KOKORO.slug, lang: 'en-gb' })).toMatchObject({ voice: 'bf_alice' });
  });

  it('leaves the voice unset for a language without voices or one the model does not list', async () => {
    expect(await synth({ model: KOKORO.slug, lang: 'qq' })).not.toHaveProperty('voice');
    expect(await synth({ model: KOKORO.slug, lang: 'xx' })).not.toHaveProperty('voice');
  });

  it('an explicit voice wins, and non-custom-voice modes get none', async () => {
    expect(await synth({ model: KOKORO.slug, lang: 'fr-fr', voice: 'af_bella' })).toMatchObject({ voice: 'af_bella' });
    const design = await synth({ model: QWEN_DESIGN.slug });
    expect(design.mode).toBe('voice_design');
    expect(design).not.toHaveProperty('voice');
  });

  it('the quote gets the same voice', async () => {
    const { client, mock } = setup();
    await client.audio.synthesizePrice({ count_text: 100, model: KOKORO.slug, lang: 'fr-fr' });
    expect(mock.last.json).toMatchObject({ lang: 'fr-fr', voice: 'ff_siwis' });
  });
});

describe('video upscale: scale from the card', () => {
  const VIDEO = new TextEncoder().encode('mp4-bytes');

  it.each([
    [FLASHVSR.slug, '2'], // a range without a default: the smallest factor
    [FLASHVSR_DEFAULT.slug, '3'], // the card's default factor
    [ONLY_MAX.slug, '4'], // only an upper end: that one
  ])('a model with a range gets scale (%s -> %s), the job and both quote forms alike', async (model, scale) => {
    const { client, mock } = setup();
    await client.video.upscale({ model, video: VIDEO });
    await client.video.upscalePrice({ model, video: VIDEO });
    const [job, quote] = lastTwo(mock);
    expect(cardFields(job, UPSCALE_KEYS)).toEqual({ scale });
    expect(cardFields(quote, UPSCALE_KEYS)).toEqual(cardFields(job, UPSCALE_KEYS));
    await client.video.upscalePrice({ model, width: 640, height: 360, duration: 5 });
    expect(mock.last.json).toEqual({ model, width: 640, height: 360, duration: 5, scale: Number(scale) });
  });

  it('a fixed-factor model gets no scale', async () => {
    const { client, mock } = setup();
    await client.video.upscale({ model: REALESRGAN_VID.slug, video: VIDEO });
    expect(formFields(mock.last.form)).toEqual({ model: REALESRGAN_VID.slug });
    await client.video.upscalePrice({ model: REALESRGAN_VID.slug, width: 640, height: 360, duration: 5 });
    expect(mock.last.json).not.toHaveProperty('scale');
  });

  it('a scale the caller sets wins', async () => {
    const { client, mock } = setup();
    await client.video.upscale({ model: FLASHVSR.slug, video: VIDEO, scale: 4 });
    expect(formFields(mock.last.form)).toMatchObject({ scale: '4' });
  });

  it('nothing is filled with fillModelDefaults off', async () => {
    const mock = new MockFetch().on('POST', /.*/, submitted());
    const client = makeClient(mock, { fillModelDefaults: false });
    await client.video.upscale({ model: FLASHVSR.slug, video: VIDEO });
    expect(formFields(mock.last.form)).toEqual({ model: FLASHVSR.slug });
    expect(mock.callsTo('models')).toHaveLength(0);
  });
});

describe('TTS without a lang keeps the card default voice', () => {
  it('a request whose lang stays unset sends the card voice (models that list languages included)', async () => {
    const { client, mock } = setup();
    await client.audio.synthesize({ text: 'hi', model: TTS_NO_LANG_DEFAULT.slug });
    expect(mock.last.json).toMatchObject({ voice: 'v_default' });
    expect(mock.last.json).not.toHaveProperty('lang');
    await client.audio.synthesize({ text: 'hi', model: TTS_NO_LANG_DEFAULT.slug, lang: 'en' });
    expect(mock.last.json).toMatchObject({ voice: 'v_en', lang: 'en' });
  });
});
