import { describe, expect, it } from 'vitest';
import { DeapiError, ModelRetiredError, NotFoundError } from '../src/index.js';
import { MockFetch, makeClient } from './helpers.js';

const RETIRED = {
  status: 410,
  json: {
    message: 'Model old-model has been retired. Use new-model instead. Check available models: GET /api/v2/models.',
    code: 'model_retired',
    retired_at: '2026-11-30',
    replacement: 'new-model',
  },
};

describe('HTTP 410 model_retired', () => {
  it('throws ModelRetiredError with the server message, retiredAt and replacement', async () => {
    const mock = new MockFetch().on('POST', 'audio/transcriptions', RETIRED);
    const client = makeClient(mock);
    const err = await client.transcription
      .create({ model: 'old-model', source_url: 'https://example.com/a.mp3' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelRetiredError);
    expect(err).toBeInstanceOf(DeapiError);
    expect(err).not.toBeInstanceOf(NotFoundError);
    const e = err as ModelRetiredError;
    expect(e.message).toBe(RETIRED.json.message);
    expect(e.statusCode).toBe(410);
    expect(e.code).toBe('model_retired');
    expect(e.retiredAt).toBe('2026-11-30');
    expect(e.replacement).toBe('new-model');
    expect(e.name).toBe('ModelRetiredError');
    expect(mock.calls).toHaveLength(1);
  });

  it('has a null replacement when there is none', async () => {
    const mock = new MockFetch().on('POST', 'images/generations/price', {
      status: 410,
      json: { ...RETIRED.json, replacement: null },
    });
    const err = await makeClient(mock)
      .images.generatePrice({ prompt: 'x', model: 'old-model', width: 512, height: 512, steps: 4 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelRetiredError);
    expect((err as ModelRetiredError).replacement).toBeNull();
  });

  it('maps an OpenAI-shaped 410 from the chat API too', async () => {
    const mock = new MockFetch().on('POST', '/v1/chat/completions', {
      status: 410,
      json: { message: 'Model old-chat has been retired.', code: 'model_retired', retired_at: '2026-11-30', replacement: 'new-chat' },
    });
    const err = await makeClient(mock)
      .chat.completions.create({ model: 'old-chat', messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelRetiredError);
    expect((err as ModelRetiredError).replacement).toBe('new-chat');
  });

  it('reads retired_at and replacement from the OpenAI error envelope', async () => {
    const mock = new MockFetch().on('POST', '/v1/chat/completions', {
      status: 410,
      json: {
        error: {
          message: 'Model old-chat has been retired. Use new-chat instead.',
          type: 'invalid_request_error',
          param: 'model',
          code: 'model_retired',
          retired_at: '2026-12-30',
          replacement: 'new-chat',
        },
      },
    });
    const err = await makeClient(mock)
      .chat.completions.create({ model: 'old-chat', messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelRetiredError);
    const e = err as ModelRetiredError;
    expect(e.code).toBe('model_retired');
    expect(e.retiredAt).toBe('2026-12-30');
    expect(e.replacement).toBe('new-chat');
  });

  it('has a null replacement in the OpenAI envelope when there is none', async () => {
    const mock = new MockFetch().on('POST', '/v1/chat/completions', {
      status: 410,
      json: { error: { message: 'Model old-chat has been retired.', code: 'model_retired', retired_at: '2026-12-30', replacement: null } },
    });
    const err = await makeClient(mock)
      .chat.completions.create({ model: 'old-chat', messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelRetiredError);
    expect((err as ModelRetiredError).retiredAt).toBe('2026-12-30');
    expect((err as ModelRetiredError).replacement).toBeNull();
  });

  it('leaves any other 410 a plain DeapiError', async () => {
    const mock = new MockFetch().on('GET', 'jobs/abc', { status: 410, json: { message: 'Gone' } });
    const err = await makeClient(mock).jobs.status('abc').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeapiError);
    expect(err).not.toBeInstanceOf(ModelRetiredError);
    expect((err as DeapiError).statusCode).toBe(410);
  });
});
