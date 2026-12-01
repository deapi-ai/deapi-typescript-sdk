import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Job, fileFromPath } from '../src/index.js';
import { MockFetch, formFields, formValues, makeClient, priced, submitted, type MockResponse, type RecordedRequest } from './helpers.js';

const SECRET = 's'.repeat(32);
const HOOK = 'https://example.com/hook';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Names of all multipart parts, in order. */
const names = (req: RecordedRequest): string[] => {
  if (!req.form) throw new Error('request had no multipart body');
  const out: string[] = [];
  req.form.forEach((_value, key) => out.push(key));
  return out;
};

/** Text content of the (single) file part `name`. */
const fileText = async (req: RecordedRequest, name: string): Promise<string> => {
  const value = formValues(req.form, name)[0];
  if (!(value instanceof Blob)) throw new Error(`${name} is not a file part`);
  return value.text();
};

describe('video.generate', () => {
  it('returns a Job', async () => {
    const mock = new MockFetch().on('POST', 'videos/generations', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.video.generate({
      prompt: 'a cat flying through space',
      model: 'ltx-video',
      width: 512,
      height: 512,
      steps: 1,
      seed: 42,
      frames: 120,
      fps: 30,
    });
    expect(job).toBeInstanceOf(Job);
    expect(job.requestId).toBe('test-uuid-123');
    expect(mock.last.path).toBe('/api/v2/videos/generations');
  });

  it('sends the full JSON payload', async () => {
    const mock = new MockFetch().on('POST', 'videos/generations', submitted());
    const client = makeClient(mock);
    await client.video.generate({
      prompt: 'test prompt',
      negative_prompt: 'blurry',
      model: 'ltx-video',
      width: 768,
      height: 512,
      steps: 1,
      seed: 42,
      frames: 120,
      fps: 30,
      guidance: 7.5,
      webhook_url: HOOK,
    });
    expect(mock.last.json).toEqual({
      prompt: 'test prompt',
      negative_prompt: 'blurry',
      model: 'ltx-video',
      width: 768,
      height: 512,
      steps: 1,
      seed: 42,
      frames: 120,
      fps: 30,
      guidance: 7.5,
      webhook_url: HOOK,
    });
  });

  it('omits unset optional fields', async () => {
    const mock = new MockFetch().on('POST', 'videos/generations', submitted());
    const client = makeClient(mock);
    await client.video.generate({ prompt: 'test', model: 'ltx', width: 512, height: 512, steps: 1, seed: 1, frames: 60, fps: 24 });
    const body = mock.last.json;
    expect(body).not.toHaveProperty('negative_prompt');
    expect(body).not.toHaveProperty('guidance');
    expect(body).not.toHaveProperty('webhook_url');
  });

  it('sends only the params that were set', async () => {
    const mock = new MockFetch().on('POST', 'videos/generations', submitted());
    const client = makeClient(mock);
    await client.video.generate({ prompt: 'p', model: 'm' });
    expect(mock.last.json).toEqual({ prompt: 'p', model: 'm' });
    await client.video.generate({ prompt: 'p', model: 'm', enhance_prompt: true });
    expect(mock.last.json).toEqual({ prompt: 'p', model: 'm', enhance_prompt: true });
  });

  it('sends enhance_prompt=false, seed=0 and the webhook secret', async () => {
    const mock = new MockFetch().on('POST', 'videos/generations', submitted());
    const client = makeClient(mock);
    await client.video.generate({
      prompt: 'p',
      model: 'm',
      seed: 0,
      enhance_prompt: false,
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    expect(mock.last.json.enhance_prompt).toBe(false);
    expect(mock.last.json.seed).toBe(0);
    expect(mock.last.json.webhook_secret).toBe(SECRET);
  });

  it('rejects a webhook secret without a URL', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.video.generate({ prompt: 'p', model: 'm', webhook_secret: SECRET })).rejects.toThrow(
      'webhook_secret requires webhook_url',
    );
    expect(mock.calls).toHaveLength(0);
  });

  it('leaves the webhook length rules to the API (a short secret is sent)', async () => {
    const mock = new MockFetch().on('POST', 'videos/generations', submitted());
    const client = makeClient(mock);
    await client.video.generate({ prompt: 'p', model: 'm', webhook_url: HOOK, webhook_secret: 'short' });
    expect(mock.last.json).toMatchObject({ webhook_url: HOOK, webhook_secret: 'short' });
  });
});

describe('video.generatePrice', () => {
  it('returns the price', async () => {
    const mock = new MockFetch().on('POST', 'videos/generations/price', priced(0.5));
    const client = makeClient(mock);
    const price = await client.video.generatePrice({
      prompt: 'test',
      model: 'ltx',
      width: 512,
      height: 512,
      steps: 1,
      seed: 1,
      frames: 60,
      fps: 24,
    });
    expect(price.price).toBe(0.5);
    // Only what the quote endpoint takes: no prompt, seed or negative prompt.
    expect(mock.last.json).toEqual({ model: 'ltx', width: 512, height: 512, steps: 1, frames: 60, fps: 24 });
  });

  it('sends a minimal payload; needs no prompt', async () => {
    const mock = new MockFetch().on('POST', 'videos/generations/price', priced(0.5));
    const client = makeClient(mock);
    expect((await client.video.generatePrice({ model: 'm', frames: 40 })).price).toBe(0.5);
    expect(mock.last.json).toEqual({ model: 'm', frames: 40 });
    await client.video.generatePrice({ prompt: 'p', negative_prompt: 'n', seed: 3, model: 'm', guidance: 2 });
    expect(mock.last.json).toEqual({ model: 'm', guidance: 2 });
  });
});

describe('video.animate (keyframes)', () => {
  it('returns a Job and sends multipart', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.video.animate({
      prompt: 'make it move',
      model: 'ltx-video',
      first_frame_image: bytes('fake-image-data'),
      seed: 42,
      width: 512,
      height: 512,
      frames: 60,
      fps: 24,
    });
    expect(job.requestId).toBe('test-uuid-123');
    expect(mock.last.path).toBe('/api/v2/videos/animations');
    expect(mock.last.form).toBeInstanceOf(FormData);
    expect(formFields(mock.last.form)).toEqual({
      prompt: 'make it move',
      model: 'ltx-video',
      seed: '42',
      width: '512',
      height: '512',
      frames: '60',
      fps: '24',
    });
    expect(await fileText(mock.last, 'first_frame_image')).toBe('fake-image-data');
  });

  describe('with a file read from disk', () => {
    let dir: string | undefined;
    afterEach(async () => {
      if (dir) await rm(dir, { recursive: true, force: true });
      dir = undefined;
    });

    it('uploads the file with its name and content type', async () => {
      dir = await mkdtemp(join(tmpdir(), 'deapi-video-'));
      const path = join(dir, 'frame.png');
      await writeFile(path, 'fake-png-data');
      const mock = new MockFetch().on('POST', 'videos/animations', submitted('test-uuid-123'));
      const client = makeClient(mock);
      const job = await client.video.animate({
        prompt: 'animate',
        model: 'ltx-video',
        first_frame_image: await fileFromPath(path),
        seed: 42,
        width: 512,
        height: 512,
        frames: 60,
        fps: 24,
      });
      expect(job.requestId).toBe('test-uuid-123');
      const part = formValues(mock.last.form, 'first_frame_image')[0] as File;
      expect(part.name).toBe('frame.png');
      expect(part.type).toBe('image/png');
      expect(await part.text()).toBe('fake-png-data');
    });
  });

  it('sends first and last frame, last in the body', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.video.animate({
      prompt: 'morph between frames',
      model: 'ltx-video',
      first_frame_image: bytes('first-frame'),
      last_frame_image: bytes('last-frame'),
      seed: 42,
      width: 512,
      height: 512,
      frames: 60,
      fps: 24,
    });
    expect(job.requestId).toBe('test-uuid-123');
    expect(await fileText(mock.last, 'first_frame_image')).toBe('first-frame');
    expect(await fileText(mock.last, 'last_frame_image')).toBe('last-frame');
  });

  it('keyframe mode puts the frames after the fields', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted());
    const client = makeClient(mock);
    await client.video.animate({ prompt: 'p', model: 'm', first_frame_image: bytes('a'), last_frame_image: bytes('b') });
    expect(names(mock.last).slice(-2)).toEqual(['first_frame_image', 'last_frame_image']);
  });

  it('sends optional params', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted());
    const client = makeClient(mock);
    await client.video.animate({
      prompt: 'animate',
      negative_prompt: 'ugly',
      model: 'ltx-video',
      first_frame_image: bytes('data'),
      seed: 42,
      width: 512,
      height: 512,
      frames: 60,
      fps: 24,
      guidance: 3.5,
      steps: 10,
      webhook_url: HOOK,
    });
    const fields = formFields(mock.last.form);
    expect(fields.negative_prompt).toBe('ugly');
    expect(fields.guidance).toBe('3.5');
    expect(fields.steps).toBe('10');
    expect(fields.webhook_url).toBe(HOOK);
  });

  it('rejects a call without any image source', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.video.animate({ prompt: 'p', model: 'm' })).rejects.toThrow(
      'Provide first_frame_image, or ref_images/ref_videos (reference mode)',
    );
    expect(mock.calls).toHaveLength(0);
  });
});

describe('video.animate (references)', () => {
  it('sends reference parts in order with indexed names', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted());
    const client = makeClient(mock);
    await client.video.animate({
      prompt: '<Picture 1> runs',
      model: 'm',
      ref_images: [bytes('img1'), bytes('img2')],
      ref_videos: [bytes('vid')],
      ref_audios: [bytes('aud')],
      enhance_prompt: true,
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    const req = mock.last;
    const fileParts = names(req).filter((n) => n.endsWith(']'));
    expect(fileParts).toEqual(['ref_images[0]', 'ref_images[1]', 'ref_videos[0]', 'ref_audios[0]']);
    expect(await Promise.all(fileParts.map((n) => fileText(req, n)))).toEqual(['img1', 'img2', 'vid', 'aud']);
    const fields = formFields(req.form);
    expect(fields.enhance_prompt).toBe('1');
    expect(fields.webhook_secret).toBe(SECRET);
    // card params not set -> not sent
    for (const absent of ['width', 'height', 'frames', 'fps', 'seed', 'steps', 'guidance', 'first_frame_image']) {
      expect(names(req)).not.toContain(absent);
    }
  });

  it('orders parts images, videos, audios regardless of argument order', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted());
    const client = makeClient(mock);
    await client.video.animate({
      prompt: 'p',
      model: 'm',
      ref_audios: [bytes('a')],
      ref_videos: [bytes('v')],
      ref_images: [bytes('1'), bytes('2')],
    });
    expect(names(mock.last).slice(-4)).toEqual(['ref_images[0]', 'ref_images[1]', 'ref_videos[0]', 'ref_audios[0]']);
  });

  it('sends enhance_prompt=false as "0"', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted());
    const client = makeClient(mock);
    await client.video.animate({ prompt: 'p', model: 'm', ref_images: [bytes('x')], enhance_prompt: false });
    expect(formFields(mock.last.form).enhance_prompt).toBe('0');
  });

  it.each(['first_frame_image', 'last_frame_image'] as const)('refs cannot be combined with %s', async (keyframe) => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(
      client.video.animate({ prompt: 'p', model: 'm', ref_images: [bytes('x')], [keyframe]: bytes('y') }),
    ).rejects.toThrow('cannot be combined');
    expect(mock.calls).toHaveLength(0);
  });

  it.each(['ref_images', 'ref_videos', 'ref_audios'] as const)('%s: every file is sent, the count is left to the API', async (field) => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted());
    const client = makeClient(mock);
    const params = {
      prompt: 'p',
      model: 'm',
      ref_images: [bytes('i')],
      [field]: Array.from({ length: 12 }, () => bytes('x')),
    };
    await client.video.animate(params);
    expect(formValues(mock.last.form, `${field}[11]`)).toHaveLength(1);
  });

  it('rejects audio-only references', async () => {
    const client = makeClient(new MockFetch());
    await expect(client.video.animate({ prompt: 'p', model: 'm', ref_audios: [bytes('x')] })).rejects.toThrow(
      'ref_audios requires at least one ref_images or ref_videos entry',
    );
  });

  it('accepts video-only references', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted());
    const client = makeClient(mock);
    await client.video.animate({ prompt: 'p', model: 'm', ref_videos: [bytes('v')] });
    expect(names(mock.last)).toContain('ref_videos[0]');
  });

  it('accepts a single file instead of a list', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted());
    const client = makeClient(mock);
    await client.video.animate({ prompt: 'p', model: 'm', ref_images: bytes('only') });
    expect(await fileText(mock.last, 'ref_images[0]')).toBe('only');
  });

  it('refuses a bare string as a file', async () => {
    const client = makeClient(new MockFetch());
    await expect(
      client.video.animate({ prompt: 'p', model: 'm', ref_images: ['/etc/passwd' as never] }),
    ).rejects.toThrow(TypeError);
  });
});

describe('video.animatePrice', () => {
  it('returns the price', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations/price', priced(0.5));
    const client = makeClient(mock);
    const price = await client.video.animatePrice({ model: 'ltx-video', width: 512, height: 512, frames: 60, fps: 24 });
    expect(price.price).toBe(0.5);
    expect(mock.last.json).toEqual({ model: 'ltx-video', width: 512, height: 512, frames: 60, fps: 24 });
  });

  it('sends the reference audio count', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations/price', priced(0.5));
    const client = makeClient(mock);
    await client.video.animatePrice({ model: 'm', ref_audios_count: 2 });
    expect(mock.last.json).toEqual({ model: 'm', ref_audios_count: 2 });
  });

  it('sends image and video counts', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations/price', priced(0.5));
    const client = makeClient(mock);
    await client.video.animatePrice({ model: 'm', ref_images_count: 3, ref_videos_count: 1 });
    expect(mock.last.json).toEqual({ model: 'm', ref_images_count: 3, ref_videos_count: 1 });
    await client.video.animatePrice({ model: 'm', ref_images_count: 4 });
    expect(mock.last.json).toEqual({ model: 'm', ref_images_count: 4 });
  });

  it('omits counts that are not set', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations/price', priced(0.5));
    const client = makeClient(mock);
    await client.video.animatePrice({ model: 'm', width: 512, height: 512, frames: 24, fps: 24 });
    expect(mock.last.json).not.toHaveProperty('ref_images_count');
  });
});

describe('video.generateFromAudio', () => {
  it('returns a Job and sends multipart', async () => {
    const mock = new MockFetch().on('POST', 'videos/audio-syncs', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.video.generateFromAudio({
      prompt: 'sync to beat',
      audio: bytes('fake-audio-data'),
      model: 'ltx-audio2video',
      width: 512,
      height: 512,
      seed: 42,
      frames: 97,
      fps: 24,
    });
    expect(job.requestId).toBe('test-uuid-123');
    expect(mock.last.path).toBe('/api/v2/videos/audio-syncs');
    expect(mock.last.form).toBeInstanceOf(FormData);
    expect(formFields(mock.last.form)).toEqual({
      prompt: 'sync to beat',
      model: 'ltx-audio2video',
      width: '512',
      height: '512',
      seed: '42',
      frames: '97',
      fps: '24',
    });
    expect(await fileText(mock.last, 'audio')).toBe('fake-audio-data');
  });

  it('sends frame images and optional params', async () => {
    const mock = new MockFetch().on('POST', 'videos/audio-syncs', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.video.generateFromAudio({
      prompt: 'test',
      audio: bytes('audio-data'),
      model: 'ltx',
      width: 512,
      height: 512,
      seed: 42,
      frames: 97,
      fps: 24,
      first_frame_image: bytes('first-frame'),
      last_frame_image: bytes('last-frame'),
      guidance: 7.5,
      steps: 20,
      webhook_url: HOOK,
    });
    expect(job.requestId).toBe('test-uuid-123');
    expect(names(mock.last).slice(-3)).toEqual(['audio', 'first_frame_image', 'last_frame_image']);
    const fields = formFields(mock.last.form);
    expect(fields.guidance).toBe('7.5');
    expect(fields.steps).toBe('20');
    expect(fields.webhook_url).toBe(HOOK);
  });

  it('sends only the set fields', async () => {
    const mock = new MockFetch().on('POST', 'videos/audio-syncs', submitted());
    const client = makeClient(mock);
    await client.video.generateFromAudio({
      prompt: 'p',
      audio: bytes('a'),
      model: 'm',
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    expect([...names(mock.last)].sort()).toEqual(['audio', 'model', 'prompt', 'webhook_secret', 'webhook_url']);
  });
});

describe('video.generateFromAudioPrice', () => {
  it('returns the price', async () => {
    const mock = new MockFetch().on('POST', 'videos/audio-syncs/price', priced(0.5));
    const client = makeClient(mock);
    const price = await client.video.generateFromAudioPrice({ model: 'ltx', width: 512, height: 512, frames: 97, fps: 24 });
    expect(price.price).toBe(0.5);
  });

  it('sends guidance and steps', async () => {
    const mock = new MockFetch().on('POST', 'videos/audio-syncs/price', priced(0.5));
    const client = makeClient(mock);
    const price = await client.video.generateFromAudioPrice({
      model: 'ltx',
      width: 512,
      height: 512,
      frames: 97,
      fps: 24,
      guidance: 7.5,
      steps: 20,
    });
    expect(price.price).toBe(0.5);
    expect(mock.last.json.guidance).toBe(7.5);
    expect(mock.last.json.steps).toBe(20);
  });

  it('sends a minimal payload', async () => {
    const mock = new MockFetch().on('POST', 'videos/audio-syncs/price', priced(0.5));
    const client = makeClient(mock);
    await client.video.generateFromAudioPrice({ model: 'm', frames: 10 });
    expect(mock.last.json).toEqual({ model: 'm', frames: 10 });
  });
});

describe('video.upscale', () => {
  it('returns a Job and sends multipart', async () => {
    const mock = new MockFetch().on('POST', 'videos/upscales', submitted('test-uuid-123'));
    const client = makeClient(mock);
    const job = await client.video.upscale({ video: bytes('fake-video-data'), model: 'realesrgan-video' });
    expect(job.requestId).toBe('test-uuid-123');
    expect(mock.last.path).toBe('/api/v2/videos/upscales');
    expect(mock.last.form).toBeInstanceOf(FormData);
    expect(await fileText(mock.last, 'video')).toBe('fake-video-data');
  });

  it('sends scale and the webhook secret', async () => {
    const mock = new MockFetch().on('POST', 'videos/upscales', submitted());
    const client = makeClient(mock);
    await client.video.upscale({ video: bytes('v'), model: 'm', scale: 3, webhook_url: HOOK, webhook_secret: SECRET });
    const fields = formFields(mock.last.form);
    expect(fields.scale).toBe('3');
    expect(fields.webhook_secret).toBe(SECRET);
  });

  it('omits scale when unset', async () => {
    const mock = new MockFetch().on('POST', 'videos/upscales', submitted());
    const client = makeClient(mock);
    await client.video.upscale({ video: bytes('v'), model: 'm' });
    expect(names(mock.last)).not.toContain('scale');
  });
});

describe('video.upscalePrice', () => {
  it('quotes by dimensions (JSON)', async () => {
    const mock = new MockFetch().on('POST', 'videos/upscales/price', priced(0.5));
    const client = makeClient(mock);
    const price = await client.video.upscalePrice({ model: 'realesrgan-video', width: 1920, height: 1080 });
    expect(price.price).toBe(0.5);
    expect(mock.last.json).toEqual({ model: 'realesrgan-video', width: 1920, height: 1080 });
  });

  it('quotes by size, scale and duration', async () => {
    const mock = new MockFetch().on('POST', 'videos/upscales/price', priced(0.5));
    const client = makeClient(mock);
    await client.video.upscalePrice({ model: 'm', width: 640, height: 360, scale: 2, duration: 4 });
    expect(mock.last.json).toEqual({ model: 'm', width: 640, height: 360, scale: 2, duration: 4 });
  });

  it('quotes by file (multipart)', async () => {
    const mock = new MockFetch().on('POST', 'videos/upscales/price', priced(0.5));
    const client = makeClient(mock);
    const price = await client.video.upscalePrice({ model: 'realesrgan-video', video: bytes('fake-video'), scale: 2, duration: 4 });
    expect(price.price).toBe(0.5);
    expect(mock.last.json).toBeUndefined();
    expect(formFields(mock.last.form)).toEqual({ model: 'realesrgan-video', scale: '2', duration: '4' });
    expect(await fileText(mock.last, 'video')).toBe('fake-video');
  });
});

describe('video.describe', () => {
  it('URL source sends form fields', async () => {
    const mock = new MockFetch().on('POST', 'videos/descriptions', submitted('job-1'));
    const client = makeClient(mock);
    const job = await client.video.describe({
      model: 'Marlin_2B',
      video_url: 'https://example.com/v',
      preset: 'fast',
      include_metadata: true,
      return_result_in_response: true,
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
    expect(job.requestId).toBe('job-1');
    expect(mock.last.path).toBe('/api/v2/videos/descriptions');
    expect(mock.last.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(mock.last.form).toBeUndefined();
    expect(formFields(mock.last.urlencoded)).toEqual({
      model: 'Marlin_2B',
      video_url: 'https://example.com/v',
      preset: 'fast',
      include_metadata: '1',
      return_result_in_response: '1',
      webhook_url: HOOK,
      webhook_secret: SECRET,
    });
  });

  it('file source sends model then video_file', async () => {
    const mock = new MockFetch().on('POST', 'videos/descriptions', submitted());
    const client = makeClient(mock);
    await client.video.describe({ model: 'Marlin_2B', video_file: bytes('bytes') });
    expect(names(mock.last)).toEqual(['model', 'video_file']);
    expect(await fileText(mock.last, 'video_file')).toBe('bytes');
  });

  it('file source with webhook', async () => {
    const mock = new MockFetch().on('POST', 'videos/descriptions', submitted());
    const client = makeClient(mock);
    await client.video.describe({ model: 'm', video_file: bytes('x'), webhook_url: HOOK, webhook_secret: SECRET });
    expect(await fileText(mock.last, 'video_file')).toBe('x');
    expect(formFields(mock.last.form).webhook_secret).toBe(SECRET);
  });

  it('requires exactly one source', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.video.describe({ model: 'm' })).rejects.toThrow(
      "Provide exactly one of 'video_url' or 'video_file'",
    );
    await expect(
      client.video.describe({ model: 'm', video_url: 'https://example.com/v', video_file: bytes('x') }),
    ).rejects.toThrow("Provide exactly one of 'video_url' or 'video_file'");
    expect(mock.calls).toHaveLength(0);
  });

  it('allows include_metadata with a file', async () => {
    // Spec: include_metadata is valid for file sources too (returns null metadata, never charged).
    const mock = new MockFetch().on('POST', 'videos/descriptions', submitted());
    const client = makeClient(mock);
    await client.video.describe({ model: 'm', video_file: bytes('x'), include_metadata: true });
    expect(formFields(mock.last.form).include_metadata).toBe('1');
  });

  it('rejects the old `video` parameter name', async () => {
    const client = makeClient(new MockFetch());
    await expect(client.video.describe({ model: 'm', video: bytes('x') } as never)).rejects.toThrow(TypeError);
  });
});

describe('video.describePrice', () => {
  it('quotes by duration with platform and preset', async () => {
    const mock = new MockFetch().on('POST', 'videos/descriptions/price', priced(0.5));
    const client = makeClient(mock);
    const price = await client.video.describePrice({ model: 'm', duration_seconds: 90, platform: 'tiktok', preset: 'balanced' });
    expect(price.price).toBe(0.5);
    expect(formFields(mock.last.urlencoded)).toEqual({ model: 'm', duration_seconds: '90', platform: 'tiktok', preset: 'balanced' });
    await client.video.describePrice({ model: 'm', duration_seconds: 30 });
    expect(formFields(mock.last.urlencoded)).toEqual({ model: 'm', duration_seconds: '30' });
  });

  it('quotes by URL and by file', async () => {
    const mock = new MockFetch().on('POST', 'videos/descriptions/price', priced(0.5));
    const client = makeClient(mock);
    await client.video.describePrice({ model: 'm', video_url: 'https://example.com/v', include_metadata: false });
    expect(formFields(mock.last.urlencoded).include_metadata).toBe('0');
    await client.video.describePrice({ model: 'm', video_file: bytes('f') });
    expect(await fileText(mock.last, 'video_file')).toBe('f');
  });

  it('enforces the source rules', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.video.describePrice({ model: 'm' })).rejects.toThrow(
      "Provide exactly one of 'video_url', 'video_file' or 'duration_seconds'",
    );
    await expect(
      client.video.describePrice({ model: 'm', video_url: 'https://example.com/v', duration_seconds: 5 }),
    ).rejects.toThrow('Provide exactly one');
    await expect(
      client.video.describePrice({ model: 'm', video_url: 'https://example.com/v', platform: 'youtube' }),
    ).rejects.toThrow('platform is only accepted together with duration_seconds');
    expect(mock.calls).toHaveLength(0);
  });
});

describe('video v2 paths', () => {
  const JOB = submitted('v2-job-123');

  it('generate hits /api/v2/videos/generations', async () => {
    const mock = new MockFetch().on('POST', '/api/v2/videos/generations', JOB);
    const job = await makeClient(mock).video.generate({
      prompt: 'ocean', model: 'wan2.2', width: 512, height: 512, steps: 4, seed: 1, frames: 24, fps: 24,
    });
    expect(job.requestId).toBe('v2-job-123');
  });

  it('animate hits /api/v2/videos/animations', async () => {
    const mock = new MockFetch().on('POST', '/api/v2/videos/animations', JOB);
    const job = await makeClient(mock).video.animate({
      prompt: 'zoom in', model: 'wan-i2v', first_frame_image: bytes('img'), seed: 1, width: 512, height: 512, frames: 24, fps: 24,
    });
    expect(job.requestId).toBe('v2-job-123');
  });

  it('upscale hits /api/v2/videos/upscales', async () => {
    const mock = new MockFetch().on('POST', '/api/v2/videos/upscales', JOB);
    const job = await makeClient(mock).video.upscale({ video: bytes('vid'), model: 'real-esrgan' });
    expect(job.requestId).toBe('v2-job-123');
  });

  it('generateFromAudio hits /api/v2/videos/audio-syncs', async () => {
    const mock = new MockFetch().on('POST', '/api/v2/videos/audio-syncs', JOB);
    const job = await makeClient(mock).video.generateFromAudio({
      prompt: 'dance', audio: bytes('audio'), model: 'wan-a2v', width: 512, height: 512, seed: 1, frames: 24, fps: 24,
    });
    expect(job.requestId).toBe('v2-job-123');
  });
});

describe('video model-card defaults', () => {
  const FLUX = { slug: 'Flux1schnell', info: { defaults: { steps: 4, width: 768, height: 768 } } };
  const LTX = {
    slug: 'Ltx',
    info: { defaults: { width: 512, height: 512, frames: 97, fps: 24, steps: 20, prompt: 'placeholder' } },
  };
  const PAGES = [[FLUX, LTX], [{ slug: 'Other', info: {} }]];

  const models = (req: RecordedRequest): MockResponse => {
    const page = Number(req.url.searchParams.get('page') ?? '1');
    return { json: { data: PAGES[page - 1], meta: { current_page: page, last_page: PAGES.length } } };
  };

  const cardClient = (mock: MockFetch) => makeClient(mock.on('GET', 'models', models), { fillModelDefaults: true });

  it('fills generate and generatePrice (seed only for the job)', async () => {
    const mock = new MockFetch()
      .on('POST', 'videos/generations/price', priced(0.5))
      .on('POST', 'videos/generations', submitted());
    const client = cardClient(mock);
    await client.video.generate({ prompt: 'p', model: 'Ltx' });
    await client.video.generatePrice({ prompt: 'p', model: 'Ltx' });
    expect(mock.callsTo('videos/generations', 'POST')[0]!.json).toEqual({
      prompt: 'p', model: 'Ltx', width: 512, height: 512, frames: 97, fps: 24, steps: 20, seed: -1,
    });
    const price = mock.callsTo('videos/generations/price', 'POST')[0]!.json;
    expect(price).not.toHaveProperty('seed');
    expect(price.fps).toBe(24);
    expect(price.steps).toBe(20);
    expect(mock.callsTo('models', 'GET')).toHaveLength(2); // two pages, fetched once for both calls
  });

  it('fills animate multipart fields as strings; the user value wins', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations', submitted());
    const client = cardClient(mock);
    await client.video.animate({ prompt: 'p', model: 'Ltx', first_frame_image: PNG, fps: 30 });
    const fields = formFields(mock.last.form);
    expect(fields.frames).toBe('97');
    expect(fields.fps).toBe('30');
    expect(fields.seed).toBe('-1');
    expect(fields).not.toHaveProperty('prompt', 'placeholder');
  });

  it('fills generateFromAudio and generateFromAudioPrice', async () => {
    const mock = new MockFetch()
      .on('POST', 'videos/audio-syncs/price', priced(0.5))
      .on('POST', 'videos/audio-syncs', submitted());
    const client = cardClient(mock);
    await client.video.generateFromAudioPrice({ model: 'Ltx' });
    expect(mock.last.json.frames).toBe(97);
    expect(mock.last.json).not.toHaveProperty('seed');
    await client.video.generateFromAudio({ prompt: 'p', model: 'Ltx', audio: bytes('a') });
    const fields = formFields(mock.last.form);
    expect(fields.width).toBe('512');
    expect(fields.seed).toBe('-1');
  });

  it('fills animatePrice', async () => {
    const mock = new MockFetch().on('POST', 'videos/animations/price', priced(0.5));
    const client = cardClient(mock);
    await client.video.animatePrice({ model: 'Ltx', ref_images_count: 2 });
    expect(mock.last.json).toEqual({
      model: 'Ltx', ref_images_count: 2, width: 512, height: 512, frames: 97, fps: 24, steps: 20,
    });
  });

  it('describe never consults the catalogue; upscale does only for an unset scale', async () => {
    const mock = new MockFetch()
      .on('POST', 'videos/descriptions', submitted())
      .on('POST', 'videos/upscales', submitted());
    const client = cardClient(mock);
    await client.video.describe({ model: 'Ltx', video_url: 'https://example.com/v' });
    await client.video.upscale({ model: 'Ltx', video: bytes('v'), scale: 2 });
    expect(mock.callsTo('models', 'GET')).toHaveLength(0);
    await client.video.upscale({ model: 'Ltx', video: bytes('v') });
    expect(mock.callsTo('models', 'GET').length).toBeGreaterThan(0);
    expect(formFields(mock.last.form)).toEqual({ model: 'Ltx' }); // Ltx has no scale range: none sent
  });
});
