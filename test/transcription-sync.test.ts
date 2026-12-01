import { describe, expect, it } from 'vitest';
import {
  InsufficientBalanceError,
  NotFoundError,
  RateLimitError,
  SYNC_TRANSCRIPTION_MODEL,
  ServerError,
  ValidationError,
  isSyncTranscriptionUnavailable,
  parseSyncTranscription,
} from '../src/index.js';
import { MockFetch, formFields, formValues, makeClient, priced } from './helpers.js';

const BYTES = (s: string): Uint8Array => new TextEncoder().encode(s);
const SYNC = 'audio/transcriptions/sync';
const SYNC_PRICE = 'audio/transcriptions/sync/price';

const PLAIN = {
  request_id: 'req-123',
  transcription: 'Hello there. This is a short test.',
  duration: 9.528,
  language: 'en',
  price: 0.0038,
};

const WORDS = {
  ...PLAIN,
  ts_level: 'word',
  segments: [
    {
      start: 0,
      end: 9.02,
      text: 'Hello there. This is a short test.',
      words: [
        { word: 'Hello', start: 0, end: 0.46 },
        { word: 'there.', start: 0.46, end: 1.1 },
      ],
    },
  ],
};

const unavailable422 = {
  status: 422,
  json: {
    message: 'This model is not available on your plan.',
    errors: { model: ['This model is not available on your plan. Contact support.'] },
  },
};

describe('transcription.transcribeSync', () => {
  it('uploads multipart with the default model and returns the transcript', async () => {
    const mock = new MockFetch().on('POST', SYNC, { json: { data: PLAIN } });
    const client = makeClient(mock);
    const out = await client.transcription.transcribeSync({
      source_file: { data: BYTES('fake-audio'), filename: 'note.webm' },
    });

    expect(mock.calls).toHaveLength(1);
    expect(mock.last.path).toBe('/api/v2/audio/transcriptions/sync');
    expect(mock.last.method).toBe('POST');
    expect(mock.last.headers.get('Accept')).toBe('application/json');
    expect(mock.last.headers.get('Authorization')).toBe('Bearer test-key-123');
    expect(formFields(mock.last.form)).toEqual({ model: SYNC_TRANSCRIPTION_MODEL });
    const [file] = formValues(mock.last.form, 'source_file') as File[];
    expect(file!.name).toBe('note.webm');
    expect(file!.type).toBe('video/webm'); // guessed from the extension; accepted by the API
    expect(await file!.text()).toBe('fake-audio');

    expect(out).toEqual({ ...PLAIN, ts_level: null, segments: null });
    expect(SYNC_TRANSCRIPTION_MODEL).toBe('FluidSpeechPro');
  });

  it('accepts a Blob (e.g. a browser voice note) and keeps its type', async () => {
    const mock = new MockFetch().on('POST', SYNC, { json: { data: PLAIN } });
    const client = makeClient(mock);
    const blob = new Blob(['opus'], { type: 'audio/webm;codecs=opus' });
    await client.transcription.transcribeSync({ source_file: blob });
    const [file] = formValues(mock.last.form, 'source_file') as File[];
    expect(file!.type).toBe('audio/webm;codecs=opus');
    expect(await file!.text()).toBe('opus');
  });

  it('sends model, include_ts and ts_level; ts_level implies include_ts', async () => {
    const mock = new MockFetch().on('POST', SYNC, { json: { data: WORDS } });
    const client = makeClient(mock);
    const out = await client.transcription.transcribeSync({
      source_file: BYTES('a'),
      model: 'OtherModel',
      ts_level: 'word',
    });
    expect(formFields(mock.last.form)).toEqual({ model: 'OtherModel', include_ts: '1', ts_level: 'word' });

    expect(out.ts_level).toBe('word');
    expect(out.segments).toHaveLength(1);
    const seg = out.segments![0]!;
    expect(seg.start).toBe(0);
    expect(seg.end).toBe(9.02);
    expect(seg.words?.map((w) => w.word)).toEqual(['Hello', 'there.']);
    expect(seg.words?.[1]?.end).toBe(1.1);
  });

  it('keeps an explicit include_ts: false, but ts_level sends include_ts: true', async () => {
    const mock = new MockFetch().on('POST', SYNC, { json: { data: PLAIN } });
    const client = makeClient(mock);
    await client.transcription.transcribeSync({ source_file: BYTES('a'), include_ts: false });
    expect(formFields(mock.last.form)).toEqual({ model: SYNC_TRANSCRIPTION_MODEL, include_ts: '0' });
    await client.transcription.transcribeSync({ source_file: BYTES('a'), include_ts: false, ts_level: 'word' });
    expect(formFields(mock.last.form)).toEqual({ model: SYNC_TRANSCRIPTION_MODEL, include_ts: '1', ts_level: 'word' });
  });

  it('segment-level timestamps have no words', async () => {
    const data = { ...PLAIN, ts_level: 'segment', segments: [{ start: 0, end: 9.02, text: PLAIN.transcription }] };
    const mock = new MockFetch().on('POST', SYNC, { json: { data } });
    const client = makeClient(mock);
    const out = await client.transcription.transcribeSync({ source_file: BYTES('a'), include_ts: true });
    expect(formFields(mock.last.form)).toEqual({ model: SYNC_TRANSCRIPTION_MODEL, include_ts: '1' });
    expect(out.segments![0]!.words).toBeNull();
    expect(out.segments![0]!.text).toBe(PLAIN.transcription);
  });

  it('rejects a missing file, a bare string and a URL before any request', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.transcription.transcribeSync({} as never)).rejects.toThrow(/source_file/);
    await expect(
      client.transcription.transcribeSync({ source_file: '/etc/passwd' as never }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.transcription.transcribeSync({
        source_file: BYTES('a'),
        source_url: 'https://example.com/a.mp3',
      } as never),
    ).rejects.toThrow(/create\(\)/);
    expect(mock.calls).toHaveLength(0);
  });

  it('returns an empty transcription when the API sends null (no speech)', async () => {
    const mock = new MockFetch().on('POST', SYNC, { json: { data: { ...PLAIN, transcription: null } } });
    const client = makeClient(mock);
    const out = await client.transcription.transcribeSync({ source_file: BYTES('a') });
    expect(out.transcription).toBe('');
  });

  it('maps a too-long clip to ValidationError with errors.source_file', async () => {
    const mock = new MockFetch().on('POST', SYNC, {
      status: 422,
      json: {
        message: 'The audio is too long.',
        errors: { source_file: ['The audio is 66.0 s long; synchronous transcription takes up to 60 s.'] },
      },
    });
    const client = makeClient(mock);
    const err = await client.transcription.transcribeSync({ source_file: BYTES('a') }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).errors.source_file?.[0]).toMatch(/up to 60 s/);
    expect((err as Error).message).toBe(
      'The audio is too long. Fast transcription is for short audio clips; for longer audio use the ' +
        'regular transcription, client.transcription.create().',
    );
    expect(isSyncTranscriptionUnavailable(err)).toBe(false);
  });

  it('leaves length and size limits to the API (no local checks)', async () => {
    const mock = new MockFetch().on('POST', SYNC, { json: { data: PLAIN } }).on('POST', SYNC_PRICE, priced(1));
    const client = makeClient(mock);
    await client.transcription.transcribeSync({ source_file: new Uint8Array(17 * 1024 * 1024) });
    await client.transcription.transcribeSyncPrice({ duration_seconds: 3600 });
    expect(mock.calls).toHaveLength(2);
  });

  it('recognises "not available" as a 404', async () => {
    const mock = new MockFetch().on('POST', SYNC, { status: 404, json: { message: 'Not Found' } });
    const client = makeClient(mock);
    const err = await client.transcription.transcribeSync({ source_file: BYTES('a') }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(isSyncTranscriptionUnavailable(err)).toBe(true);
    expect((err as Error).message).toMatch(/not available for this request; use the regular transcription, client\.transcription\.create\(\)/);
    expect(mock.calls).toHaveLength(1);
  });

  it('recognises "not available" as a 422 on model, still a ValidationError', async () => {
    const mock = new MockFetch().on('POST', SYNC, unavailable422);
    const client = makeClient(mock);
    const err = await client.transcription.transcribeSync({ source_file: BYTES('a') }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(isSyncTranscriptionUnavailable(err)).toBe(true);
  });

  it('only flags errors thrown by the fast transcription methods', async () => {
    // A 404 or a 422 on model from any other method, or built by hand, is not flagged.
    expect(isSyncTranscriptionUnavailable(new NotFoundError('Not Found', { statusCode: 404 }))).toBe(false);
    expect(
      isSyncTranscriptionUnavailable(new ValidationError('x', { errors: { model: ['This model is not available.'] } })),
    ).toBe(false);
    const mock = new MockFetch().on('POST', 'audio/transcriptions', { status: 404, json: { message: 'Not Found' } });
    const client = makeClient(mock);
    const err = await client.transcription
      .create({ model: 'm', source_url: 'https://example.com/a.mp3' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(isSyncTranscriptionUnavailable(err)).toBe(false);
  });

  it('does not treat balance errors or other failures as unavailable', async () => {
    const mock = new MockFetch().on('POST', SYNC, {
      status: 422,
      json: { message: 'Not enough balance.', errors: { balance: ['Not enough balance.'] } },
    });
    const client = makeClient(mock);
    const err = await client.transcription.transcribeSync({ source_file: BYTES('a') }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InsufficientBalanceError);
    expect(isSyncTranscriptionUnavailable(err)).toBe(false);
    expect(isSyncTranscriptionUnavailable(new Error('x'))).toBe(false);
    expect(isSyncTranscriptionUnavailable(undefined)).toBe(false);
  });

  it('retries a 429 (the request was not processed)', async () => {
    const mock = new MockFetch().on(
      'POST',
      SYNC,
      { status: 429, json: { message: 'Too Many Attempts.' }, headers: { 'Retry-After': '1' } },
      { json: { data: PLAIN } },
    );
    const client = makeClient(mock);
    const out = await client.transcription.transcribeSync({ source_file: BYTES('a') });
    expect(out.transcription).toBe(PLAIN.transcription);
    expect(mock.calls).toHaveLength(2);
    const [file] = formValues(mock.calls[1]!.form, 'source_file') as File[];
    expect(await file!.text()).toBe('a');
  });

  it('raises RateLimitError once retries are exhausted', async () => {
    const mock = new MockFetch().on('POST', SYNC, { status: 429, json: { message: 'Too Many Attempts.' } });
    const client = makeClient(mock, { maxRetries: 0 });
    await expect(client.transcription.transcribeSync({ source_file: BYTES('a') })).rejects.toBeInstanceOf(
      RateLimitError,
    );
  });

  it('never resubmits after a 5xx (it may have been charged)', async () => {
    const mock = new MockFetch().on('POST', SYNC, { status: 502, json: { message: 'Bad Gateway' } });
    const client = makeClient(mock);
    await expect(client.transcription.transcribeSync({ source_file: BYTES('a') })).rejects.toBeInstanceOf(
      ServerError,
    );
    expect(mock.calls).toHaveLength(1);
  });
});

describe('transcription.transcribeSyncPrice', () => {
  it('quotes by duration as multipart', async () => {
    const mock = new MockFetch().on('POST', SYNC_PRICE, priced(0.024));
    const client = makeClient(mock);
    const price = await client.transcription.transcribeSyncPrice({ duration_seconds: 60 });
    expect(price.price).toBe(0.024);
    expect(mock.last.path).toBe('/api/v2/audio/transcriptions/sync/price');
    expect(mock.last.form).toBeDefined();
    expect(formFields(mock.last.form)).toEqual({ model: SYNC_TRANSCRIPTION_MODEL, duration_seconds: '60' });
    expect(formValues(mock.last.form, 'source_file')).toEqual([]);
  });

  it('quotes by file', async () => {
    const mock = new MockFetch().on('POST', SYNC_PRICE, priced(0.004));
    const client = makeClient(mock);
    await client.transcription.transcribeSyncPrice({
      source_file: { data: BYTES('wav'), filename: 'clip.wav' },
      model: 'OtherModel',
    });
    expect(formFields(mock.last.form)).toEqual({ model: 'OtherModel' });
    const [file] = formValues(mock.last.form, 'source_file') as File[];
    expect(file!.name).toBe('clip.wav');
    expect(await file!.text()).toBe('wav');
  });

  it('requires exactly one of source_file and duration_seconds', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(client.transcription.transcribeSyncPrice({})).rejects.toThrow(/is required/);
    await expect(
      client.transcription.transcribeSyncPrice({ source_file: BYTES('a'), duration_seconds: 5 }),
    ).rejects.toThrow(/not both/);
    expect(mock.calls).toHaveLength(0);
  });

  it('maps a 404 to NotFoundError recognised as unavailable', async () => {
    const mock = new MockFetch().on('POST', SYNC_PRICE, { status: 404, json: { message: 'Not Found' } });
    const client = makeClient(mock);
    const err = await client.transcription
      .transcribeSyncPrice({ duration_seconds: 10 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(isSyncTranscriptionUnavailable(err)).toBe(true);
  });

  it.each([
    ['duration_seconds', { duration_seconds: 3600 }],
    ['source_file', { source_file: BYTES('a') }],
  ])('points a too-long clip (422 on %s) to the regular transcription quote', async (field, params) => {
    const mock = new MockFetch().on('POST', SYNC_PRICE, {
      status: 422,
      json: { message: 'The audio is too long.', errors: { [field]: ['The audio is longer than allowed.'] } },
    });
    const client = makeClient(mock);
    const err = await client.transcription.transcribeSyncPrice(params).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).errors[field]?.[0]).toBe('The audio is longer than allowed.');
    expect((err as Error).message).toBe(
      'The audio is too long. Fast transcription is for short audio clips; for longer audio quote the ' +
        'regular transcription, client.transcription.createPrice().',
    );
    expect(isSyncTranscriptionUnavailable(err)).toBe(false);
    expect(mock.calls).toHaveLength(1);
  });
});

describe('parseSyncTranscription', () => {
  it('keeps unknown fields and coerces numeric strings', () => {
    const out = parseSyncTranscription({ ...PLAIN, duration: '9.5', price: '0.01', extra: 1 });
    expect(out.duration).toBe(9.5);
    expect(out.price).toBe(0.01);
    expect(out.extra).toBe(1);
  });

  it('fills absent optional fields with null', () => {
    expect(parseSyncTranscription({ transcription: '' })).toEqual({
      request_id: '',
      transcription: '',
      duration: null,
      language: null,
      price: null,
      ts_level: null,
      segments: null,
    });
  });

  it('a null transcription (no speech) is an empty string', () => {
    const out = parseSyncTranscription({ ...PLAIN, transcription: null });
    expect(out.transcription).toBe('');
    expect(out.request_id).toBe('req-123');
  });

  it('rejects malformed responses', () => {
    expect(() => parseSyncTranscription(null)).toThrow(TypeError);
    expect(() => parseSyncTranscription({ text: 'x' })).toThrow(/transcription/);
    expect(() => parseSyncTranscription({ transcription: 5 })).toThrow(/transcription/);
    expect(() => parseSyncTranscription({ transcription: 'x', segments: 'no' })).toThrow(/segments/);
    expect(() => parseSyncTranscription({ transcription: 'x', language: 5 })).toThrow(/language/);
  });
});
