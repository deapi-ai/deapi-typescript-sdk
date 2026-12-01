import { describe, expect, it } from 'vitest';
import {
  AuthenticationError,
  DeapiError,
  Job,
  NetworkError,
  PermissionDeniedError,
  parseJobResult,
  type JobResult,
} from '../src/index.js';
import { pickResultSource } from '../src/resources/transcription.js';
import { MockFetch, formFields, formValues, makeClient, priced, submitted } from './helpers.js';

const STORAGE = 'https://storage.example.com/results/tr-1.json';
const STORAGE_PATH = '/results/tr-1.json';
const SECRET = 's'.repeat(32);
const BYTES = (s: string): Uint8Array => new TextEncoder().encode(s);

const CT2_JSON = {
  text: 'Hello there. Hi!',
  language: 'en',
  ts_level: 'word',
  diarization_available: true,
  segments: [
    {
      start: 0.0,
      end: 1.5,
      text: 'Hello there.',
      speaker: 'SPEAKER_00',
      words: [
        { word: 'Hello', start: 0.0, end: 0.6, score: 0.98, speaker: 'SPEAKER_00' },
        { word: 'there.', start: 0.7, end: 1.5, score: 0.91 },
      ],
    },
    { start: 1.6, end: 2.0, text: 'Hi!', speaker: 'SPEAKER_01', avg_logprob: -0.2 },
  ],
};

const done = (extra: Record<string, unknown> = {}): JobResult => parseJobResult({ status: 'done', ...extra });

describe('transcription.create', () => {
  it('sends JSON for a URL source and returns a Job', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions', submitted('transcription-job-123'));
    const client = makeClient(mock);
    const job = await client.transcription.create({
      source_url: 'https://example.com/watch?v=abc123',
      include_ts: true,
      model: 'whisper-v3',
      return_result_in_response: true,
    });
    expect(job).toBeInstanceOf(Job);
    expect(job.requestId).toBe('transcription-job-123');
    expect(mock.last.path).toBe('/api/v2/audio/transcriptions');
    expect(mock.last.json).toEqual({
      source_url: 'https://example.com/watch?v=abc123',
      model: 'whisper-v3',
      include_ts: true,
      return_result_in_response: true,
    });
  });

  it('sends multipart for a file source', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions', submitted('transcription-job-123'));
    const client = makeClient(mock);
    const job = await client.transcription.create({
      source_file: BYTES('fake-audio-data'),
      include_ts: false,
      model: 'whisper-v3',
    });
    expect(job.requestId).toBe('transcription-job-123');
    expect(mock.last.form).toBeDefined();
    expect(formFields(mock.last.form)).toEqual({ model: 'whisper-v3', include_ts: '0' });
    const [file] = formValues(mock.last.form, 'source_file');
    expect(await (file as File).text()).toBe('fake-audio-data');
  });

  it('rejects both sources', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(
      client.transcription.create({
        source_url: 'https://example.com',
        source_file: BYTES('data'),
        include_ts: true,
        model: 'whisper-v3',
      }),
    ).rejects.toThrow('not both');
    expect(mock.calls).toHaveLength(0);
  });

  it('requires a source', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.transcription.create({ include_ts: true, model: 'whisper-v3' })).rejects.toThrow(
      "Either 'source_url' or 'source_file' is required.",
    );
    expect(mock.calls).toHaveLength(0);
  });

  it('sends every v2 field; ts_level / diarize imply include_ts', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions', submitted('tr-1'));
    const client = makeClient(mock);
    await client.transcription.create({
      model: 'WhisperLargeV3Ct2',
      source_url: 'https://example.com/v/x',
      ts_level: 'word',
      diarize: true,
      lang: 'pl',
      include_metadata: true,
      webhook_url: 'https://example.com/h',
      webhook_secret: SECRET,
    });
    expect(mock.last.json).toEqual({
      source_url: 'https://example.com/v/x',
      model: 'WhisperLargeV3Ct2',
      include_ts: true,
      ts_level: 'word',
      diarize: true,
      lang: 'pl',
      include_metadata: true,
      webhook_url: 'https://example.com/h',
      webhook_secret: SECRET,
    });
  });

  it('omits unset fields', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions', submitted());
    const client = makeClient(mock);
    await client.transcription.create({ model: 'WhisperLargeV3Ct2', source_url: 'https://example.com/a.mp3' });
    expect(mock.last.json).toEqual({ source_url: 'https://example.com/a.mp3', model: 'WhisperLargeV3Ct2' });
  });

  it('keeps an explicit include_ts: false, but ts_level / diarize always send include_ts: true', async () => {
    const mock = new MockFetch().on('POST', /audio\/transcriptions/, submitted()).on('POST', /price$/, priced());
    const client = makeClient(mock);
    await client.transcription.create({ model: 'm', source_url: 'https://example.com/a', include_ts: false });
    expect(mock.last.json.include_ts).toBe(false);
    await client.transcription.create({ model: 'm', source_url: 'https://example.com/a', include_ts: false, diarize: true });
    expect(mock.last.json).toMatchObject({ include_ts: true, diarize: true });
    await client.transcription.create({ model: 'm', source_url: 'https://example.com/a', include_ts: false, ts_level: 'word' });
    expect(mock.last.json).toMatchObject({ include_ts: true, ts_level: 'word' });
    await client.transcription.createPrice({ model: 'm', duration_seconds: 10, include_ts: false, diarize: true });
    expect(mock.last.json).toMatchObject({ include_ts: true, diarize: true });
  });

  it('encodes booleans as 1 / 0 in a multipart body', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions', submitted());
    const client = makeClient(mock);
    await client.transcription.create({
      model: 'WhisperLargeV3Ct2',
      source_file: BYTES('audio'),
      diarize: true,
      lang: 'en',
      return_result_in_response: false,
    });
    const fields = formFields(mock.last.form);
    expect(fields).toEqual({
      model: 'WhisperLargeV3Ct2',
      include_ts: '1',
      diarize: '1',
      lang: 'en',
      return_result_in_response: '0',
    });
    expect(fields).not.toHaveProperty('ts_level');
    expect(fields).not.toHaveProperty('include_metadata');
  });

  it('allows include_metadata with a file (job and price)', async () => {
    // Spec: a file upload simply returns null metadata and is never charged for the flag.
    const mock = new MockFetch()
      .on('POST', 'audio/transcriptions', submitted())
      .on('POST', 'audio/transcriptions/price', priced(0.07));
    const client = makeClient(mock);
    await client.transcription.create({ model: 'm', source_file: BYTES('a'), include_metadata: true });
    expect(formFields(mock.last.form).include_metadata).toBe('1');
    await client.transcription.createPrice({ model: 'm', source_file: BYTES('a'), include_metadata: true });
    expect(formFields(mock.last.form).include_metadata).toBe('1');
  });

  it('validates the webhook before sending', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(
      client.transcription.create({ model: 'm', source_url: 'https://example.com/a', webhook_secret: SECRET }),
    ).rejects.toThrow('requires webhook_url');
    await expect(
      client.transcription.create({
        model: 'm',
        source_url: 'https://example.com/a',
        webhook_url: 'http://example.com/x',
        webhook_secret: SECRET,
      }),
    ).rejects.toThrow('must use https');
    expect(mock.calls).toHaveLength(0);
  });

  it('rejects a plain string as source_file', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(
      client.transcription.create({ model: 'm', source_file: '/etc/passwd' as never }),
    ).rejects.toThrow(TypeError);
    expect(mock.calls).toHaveLength(0);
  });
});

describe('transcription.createPrice', () => {
  it('quotes a URL source', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions/price', priced(0.05));
    const client = makeClient(mock);
    const price = await client.transcription.createPrice({
      source_url: 'https://example.com/watch?v=abc',
      include_ts: true,
      model: 'whisper-v3',
    });
    expect(price.price).toBe(0.05);
    expect(mock.last.path).toBe('/api/v2/audio/transcriptions/price');
    expect(mock.last.json).toEqual({
      model: 'whisper-v3',
      include_ts: true,
      source_url: 'https://example.com/watch?v=abc',
    });
  });

  it('quotes from duration_seconds', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions/price', priced(0.05));
    const client = makeClient(mock);
    const price = await client.transcription.createPrice({ duration_seconds: 120.0, include_ts: true, model: 'whisper-v3' });
    expect(price.price).toBe(0.05);
    expect(mock.last.json.duration_seconds).toBe(120);
  });

  it('sends lang', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions/price', priced(0.07));
    const client = makeClient(mock);
    await client.transcription.createPrice({ model: 'm', source_url: 'https://example.com/a', lang: 'pl' });
    expect(mock.last.json).toEqual({ model: 'm', lang: 'pl', source_url: 'https://example.com/a' });
  });

  it('sends platform, ts_level and include_metadata (ts_level implies include_ts)', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions/price', priced(0.07));
    const client = makeClient(mock);
    const price = await client.transcription.createPrice({
      model: 'WhisperLargeV3Ct2',
      duration_seconds: 240,
      platform: 'tiktok',
      ts_level: 'word',
      include_metadata: true,
    });
    expect(price.price).toBe(0.07);
    expect(mock.last.json).toEqual({
      model: 'WhisperLargeV3Ct2',
      include_ts: true,
      ts_level: 'word',
      include_metadata: true,
      platform: 'tiktok',
      duration_seconds: 240,
    });
  });

  it('diarize implies include_ts', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions/price', priced(0.07));
    const client = makeClient(mock);
    await client.transcription.createPrice({ model: 'm', duration_seconds: 10, diarize: true });
    expect(mock.last.json).toMatchObject({ diarize: true, include_ts: true });
  });

  it('sends multipart for a file source', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions/price', priced(0.07));
    const client = makeClient(mock);
    await client.transcription.createPrice({ model: 'm', source_file: BYTES('a'), diarize: true });
    expect(mock.last.form).toBeDefined();
    expect(formFields(mock.last.form).diarize).toBe('1');
    expect(formValues(mock.last.form, 'source_file')).toHaveLength(1);
  });

  it('rejects both sources', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(
      client.transcription.createPrice({ model: 'm', source_url: 'https://example.com/a.mp3', source_file: BYTES('x') }),
    ).rejects.toThrow('not both');
    expect(mock.calls).toHaveLength(0);
  });
});

describe('transcription.getTranscript', () => {
  it('uses the inline JSON result without any HTTP request', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    const t = await client.transcription.getTranscript(done({ result: JSON.stringify(CT2_JSON) }));
    expect(t.format).toBe('json');
    expect(t.segments).toHaveLength(2);
    expect(mock.calls).toHaveLength(0);
  });

  it('returns inline plain text', async () => {
    const client = makeClient(new MockFetch());
    const t = await client.transcription.getTranscript(done({ result: '[0:00 - 0:03] hi' }), { outputFormat: null });
    expect(t.format).toBe('text');
    expect(t.text).toBe('[0:00 - 0:03] hi');
  });

  it('downloads result_url without an Authorization header', async () => {
    const mock = new MockFetch().on('GET', STORAGE_PATH, { text: JSON.stringify(CT2_JSON) });
    const client = makeClient(mock);
    const t = await client.transcription.getTranscript(done({ result_url: STORAGE }), { outputFormat: 'json' });
    expect(t.format).toBe('json');
    expect(t.language).toBe('en');
    expect(t.segments[0]!.words![0]!.word).toBe('Hello');
    expect(mock.last.url.href).toBe(STORAGE);
    expect(mock.last.headers.get('authorization')).toBeNull();
  });

  it('downloads plain text', async () => {
    const mock = new MockFetch().on('GET', STORAGE_PATH, { text: 'plain words' });
    const client = makeClient(mock);
    const t = await client.transcription.getTranscript(done({ result_url: STORAGE }));
    expect(t.format).toBe('text');
    expect(t.text).toBe('plain words');
  });

  it('throws DeapiError with the status on a download error', async () => {
    const mock = new MockFetch().on('GET', STORAGE_PATH, { status: 404, text: 'gone' });
    const client = makeClient(mock);
    const err = await client.transcription.getTranscript(done({ result_url: STORAGE })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeapiError);
    expect((err as DeapiError).message).toContain('HTTP 404');
    expect((err as DeapiError).statusCode).toBe(404);
  });

  it.each([401, 403])('a storage %i is not an account error', async (status) => {
    const mock = new MockFetch().on('GET', STORAGE_PATH, { status, text: 'denied' });
    const client = makeClient(mock);
    const err = await client.transcription.getTranscript(done({ result_url: STORAGE })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeapiError);
    expect(err).not.toBeInstanceOf(AuthenticationError);
    expect(err).not.toBeInstanceOf(PermissionDeniedError);
    expect((err as DeapiError).constructor).toBe(DeapiError);
    expect((err as DeapiError).message).toContain(`HTTP ${status}`);
    expect((err as DeapiError).statusCode).toBe(status);
  });

  it('maps a transport error to NetworkError', async () => {
    const mock = new MockFetch().on('GET', STORAGE_PATH, new TypeError('fetch failed: boom'));
    const client = makeClient(mock);
    await expect(client.transcription.getTranscript(done({ result_url: STORAGE }))).rejects.toBeInstanceOf(
      NetworkError,
    );
  });

  it('falls back to result_url when the inline result is empty', () => {
    expect(pickResultSource(done({ result: '', result_url: STORAGE }), undefined)).toEqual([undefined, STORAGE]);
  });

  it('picks an alt-format rendition and never decodes a txt rendition', async () => {
    const txtUrl = 'https://storage.example.com/results/tr-1.txt';
    const mock = new MockFetch().on('GET', '/results/tr-1.txt', { text: '{"text": "looks like json"}' });
    const client = makeClient(mock);
    const result = done({
      result: JSON.stringify(CT2_JSON),
      result_url: STORAGE,
      results_alt_formats: { txt: txtUrl },
    });
    const t = await client.transcription.getTranscript(result, { altFormat: 'txt' });
    expect(mock.callsTo('/results/tr-1.txt', 'GET')).toHaveLength(1);
    expect(t.format).toBe('text'); // a txt rendition is never decoded
    await expect(client.transcription.getTranscript(result, { altFormat: 'srt' })).rejects.toThrow(
      "No 'srt' rendition on this job (available: txt).",
    );
    await expect(client.transcription.getTranscript(done(), { altFormat: 'toString' })).rejects.toThrow(
      "No 'toString' rendition on this job (available: none).",
    );
  });

  it('throws when there is nothing to read', async () => {
    const client = makeClient(new MockFetch());
    await expect(client.transcription.getTranscript(done())).rejects.toThrow('neither');
  });
});
