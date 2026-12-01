/** `DeapiError.detail`, `formatErrorDetail()`, the bound on error text, and small public helpers. */
import { describe, expect, it } from 'vitest';
import {
  DeapiError,
  JobStatus,
  MAX_MESSAGE_LENGTH,
  NotFoundError,
  ServerError,
  ValidationError,
  formBool,
  formatErrorDetail,
  normalizeFile,
  parseJobResult,
  webhookFields,
} from '../src/index.js';
import { MockFetch, makeClient } from './helpers.js';

describe('DeapiError.detail', () => {
  it('lists every field error after the message (the API message names only the first)', async () => {
    const body = {
      message: 'The width field is required. (and 1 more error)',
      errors: { width: ['The width field is required.'], height: ['The height field is required.'] },
    };
    const mock = new MockFetch().on('POST', 'x', { status: 422, json: body });
    const err = (await makeClient(mock).http.post('x', { json: {} }).catch((e: unknown) => e)) as ValidationError;
    expect(err.message).toBe(body.message); // unchanged
    expect(err.detail).toBe(
      'The width field is required. (and 1 more error) [width: The width field is required.; height: The height field is required.]',
    );
  });

  it('is just the message without field errors, or with only the one the message states', () => {
    expect(new DeapiError('Boom').detail).toBe('Boom');
    expect(new ValidationError('The model field is required.', { errors: { model: ['The model field is required.'] } }).detail).toBe(
      'The model field is required.',
    );
  });

  it("reads errors from the body of any error class, and lists unnamed ones as they are", () => {
    const err = new NotFoundError('Gone', { body: { errors: ['first', 'second'] } });
    expect(err.detail).toBe('Gone [first; second]');
    expect(new ServerError('Down', { body: { errors: { queue: 'full' } } }).detail).toBe('Down [queue: full]');
  });

  it('formatErrorDetail() builds the same text and is bounded', () => {
    expect(formatErrorDetail('Invalid', { a: ['x'], b: ['y', 'z'] })).toBe('Invalid [a: x; b: y; b: z]');
    expect(formatErrorDetail('Invalid', null)).toBe('Invalid');
    const long = formatErrorDetail('m', { f: ['e'.repeat(5000)] });
    expect(long).toHaveLength(MAX_MESSAGE_LENGTH);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('error text from a response body is bounded', () => {
  it('a large non-JSON body (an HTML page) is cut to MAX_MESSAGE_LENGTH', async () => {
    const html = `<html>${'x'.repeat(10_000)}</html>`;
    const mock = new MockFetch().on('POST', 'x', { status: 400, text: html, headers: { 'Content-Type': 'text/html' } });
    const err = (await makeClient(mock).http.post('x', { json: {} }).catch((e: unknown) => e)) as DeapiError;
    expect(MAX_MESSAGE_LENGTH).toBe(2000);
    expect(err.message).toHaveLength(2000);
    expect(err.message.endsWith('…')).toBe(true);
  });

  it('a short message is kept as is', async () => {
    const mock = new MockFetch().on('POST', 'x', { status: 400, json: { message: 'Bad request' } });
    const err = (await makeClient(mock).http.post('x', { json: {} }).catch((e: unknown) => e)) as DeapiError;
    expect(err.message).toBe('Bad request');
  });
});

describe('request helpers are public', () => {
  it('formBool() encodes a multipart boolean as 1 / 0', () => {
    expect(formBool(true)).toBe('1');
    expect(formBool(false)).toBe('0');
  });

  it('webhookFields() checks the https URL and the secret pairing, not lengths', () => {
    expect(webhookFields(undefined, undefined)).toEqual({});
    expect(webhookFields('https://example.com/h', 'short')).toEqual({ webhook_url: 'https://example.com/h', webhook_secret: 'short' });
    expect(webhookFields(`https://example.com/${'p'.repeat(3000)}`, undefined).webhook_url).toHaveLength(3020);
    expect(() => webhookFields(undefined, 's'.repeat(32))).toThrow('webhook_secret requires webhook_url');
    expect(() => webhookFields('http://example.com/h', undefined)).toThrow('webhook_url must use https');
  });
});

describe('job status values', () => {
  it("'failed' is read as error, so a wait ends", async () => {
    expect(parseJobResult({ status: 'failed' }).status).toBe(JobStatus.ERROR);
    expect(parseJobResult({ status: ' FAILED ' }).status).toBe(JobStatus.ERROR);
    const mock = new MockFetch().on('GET', 'jobs/j1', { json: { data: { status: 'failed', error_code: 'WORKER_ERROR' } } });
    const result = await makeClient(mock).jobs.get('j1').wait({ pollInterval: 1, maxWait: 1000 });
    expect(result.status).toBe('error');
    expect(result.error_code).toBe('WORKER_ERROR');
  });

  it('an unknown status is kept as is and is not terminal', () => {
    expect(parseJobResult({ status: 'queued' }).status).toBe('queued');
  });
});

describe('file content types become multipart header lines', () => {
  it.each(['image/png\r\nX-Injected: 1', 'image/png\n', 'text/plain\u0000', 'a\u007f'])(
    'a content type with control characters is refused (%j)',
    (contentType) => {
      expect(() => normalizeFile({ data: new Uint8Array([1]), filename: 'a.png', contentType }, 'image')).toThrow(
        /control characters/,
      );
    },
  );

  it('also in a file tuple given to a request, before anything is sent', async () => {
    const mock = new MockFetch().on('POST', /.*/, { json: {} });
    const client = makeClient(mock);
    await expect(
      client.request('POST', 'images/edits', { files: { image: ['a.png', new Uint8Array([1]), 'image/png\r\nX: y'] } }),
    ).rejects.toThrow(/control characters/);
    expect(mock.calls).toHaveLength(0);
  });

  it('a normal content type is kept', () => {
    expect(normalizeFile({ data: new Uint8Array([1]), filename: 'a.bin', contentType: 'image/png; q=1' }).contentType).toBe(
      'image/png; q=1',
    );
  });
});
