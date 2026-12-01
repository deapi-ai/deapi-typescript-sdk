import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileFromPath, guessContentType, normalizeFile, normalizeFiles } from '../src/index.js';
import type { FileInput, RequestFiles } from '../src/index.js';
import { normalizeFilePart } from '../src/http.js';
import { MockFetch, formFields, formValues, makeClient } from './helpers.js';

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const text = async (blob: Blob): Promise<string> => new TextDecoder().decode(await blob.arrayBuffer());

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'deapi-files-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('normalizeFile', () => {
  // A plain string is never read from disk; local files must be explicit.
  it('rejects a plain string', () => {
    expect(() => normalizeFile('some/local/path.png' as unknown as FileInput, 'image')).toThrow(
      'plain string is not accepted',
    );
  });

  it('rejects a string that looks like a secret path', () => {
    expect(() => normalizeFile('/etc/passwd' as unknown as FileInput, 'image')).toThrow(TypeError);
  });

  it('rejects a string hidden inside { data }', () => {
    expect(() => normalizeFile({ data: '/etc/passwd' } as unknown as FileInput, 'image')).toThrow(TypeError);
  });

  it('rejects unsupported values', () => {
    expect(() => normalizeFile(42 as unknown as FileInput, 'image')).toThrow('unsupported file input');
  });

  it('accepts bytes (Uint8Array)', async () => {
    const nf = normalizeFile(bytes('raw'), 'image');
    expect(nf.filename).toBe('image.bin');
    expect(nf.contentType).toBe('application/octet-stream');
    expect(await text(nf.blob)).toBe('raw');
  });

  it('accepts a Node Buffer that shares a larger pool', async () => {
    const pooled = Buffer.from('xxabcxx').subarray(2, 5);
    expect(await text(normalizeFile(pooled, 'image').blob)).toBe('abc');
  });

  it('accepts an ArrayBuffer', async () => {
    const nf = normalizeFile(bytes('ab').buffer as ArrayBuffer, 'audio');
    expect(nf.filename).toBe('audio.bin');
    expect(await text(nf.blob)).toBe('ab');
  });

  it('accepts a Blob without a name (default name)', async () => {
    const nf = normalizeFile(new Blob(['abc']), 'image');
    expect(nf.filename).toBe('image.bin');
    expect(nf.contentType).toBe('application/octet-stream');
    expect(await text(nf.blob)).toBe('abc');
  });

  it('accepts a File and keeps its name and type', () => {
    const nf = normalizeFile(new File(['x'], 'dir/pic.png', { type: 'image/png' }), 'image');
    expect(nf.filename).toBe('pic.png');
    expect(nf.contentType).toBe('image/png');
  });

  it('guesses the content type from a File name without a type', () => {
    expect(normalizeFile(new File(['x'], 'clip.mp4'), 'video').contentType).toBe('video/mp4');
  });

  it('accepts { data, filename, contentType }', () => {
    const nf = normalizeFile({ data: bytes('x'), filename: '../../a.webp' }, 'image');
    expect(nf.filename).toBe('a.webp'); // basename only
    expect(nf.contentType).toBe('image/webp');
    expect(normalizeFile({ data: bytes('x'), filename: 'a.png', contentType: 'image/x-custom' }, 'image').contentType).toBe(
      'image/x-custom',
    );
    expect(normalizeFile({ data: bytes('x') }, 'image').filename).toBe('image.bin');
  });

  it('normalizeFiles handles one file or a list', async () => {
    expect(normalizeFiles(bytes('a'), 'image')).toHaveLength(1);
    const out = normalizeFiles([bytes('a'), bytes('b')], 'image');
    expect(await Promise.all(out.map((f) => text(f.blob)))).toEqual(['a', 'b']);
  });

  it('normalizeFiles rejects a string in a list', () => {
    expect(() => normalizeFiles(['a.png'] as unknown as FileInput[], 'image')).toThrow(TypeError);
  });

  it('guessContentType', () => {
    expect(guessContentType('a.PNG')).toBe('image/png');
    expect(guessContentType('a.mp3')).toBe('audio/mpeg');
    expect(guessContentType('noext')).toBe('application/octet-stream');
    expect(guessContentType('a.unknown')).toBe('application/octet-stream');
  });
});

describe('fileFromPath', () => {
  it('reads a local file explicitly', async () => {
    const p = join(dir, 'pic.png');
    await writeFile(p, 'png-bytes');
    const fd = await fileFromPath(p);
    expect(fd.filename).toBe('pic.png');
    expect(fd.contentType).toBe('image/png');
    const nf = normalizeFile(fd, 'image');
    expect(nf.filename).toBe('pic.png');
    expect(nf.contentType).toBe('image/png');
    expect(await text(nf.blob)).toBe('png-bytes');
  });

  it('accepts filename / contentType overrides', async () => {
    const p = join(dir, 'raw.dat');
    await writeFile(p, 'x');
    const fd = await fileFromPath(p, { filename: 'clip.wav', contentType: 'audio/x-wav' });
    expect(fd.filename).toBe('clip.wav');
    expect(fd.contentType).toBe('audio/x-wav');
  });

  it('several paths', async () => {
    await writeFile(join(dir, 'a.png'), 'a');
    await writeFile(join(dir, 'b.png'), 'b');
    const files = await Promise.all([fileFromPath(join(dir, 'a.png')), fileFromPath(join(dir, 'b.png'))]);
    const out = normalizeFiles(files, 'image');
    expect(await Promise.all(out.map((f) => text(f.blob)))).toEqual(['a', 'b']);
  });

  it('rejects a missing file', async () => {
    await expect(fileFromPath(join(dir, 'missing.png'))).rejects.toThrow();
  });
});

describe('low-level multipart files (client.http)', () => {
  // Every `files` shape the Python low-level request() accepts (via httpx) has a TS equivalent.
  const URL = 'images/upscales';
  const OK = { json: { data: { request_id: 'req-1' } } };

  const shapes = (): Array<[string, RequestFiles]> => [
    ['mapping of a (filename, content, type) tuple', { image: ['a.png', bytes('PNGDATA-1'), 'image/png'] }],
    ['list of pairs with a tuple', [['image', ['a.png', bytes('PNGDATA-1'), 'image/png']]]],
    ['list of pairs with a FileData', [['image', { data: bytes('PNGDATA-1'), filename: 'a.png', contentType: 'image/png' }]]],
    ['mapping of a File', { image: new File(['PNGDATA-1'], 'a.png', { type: 'image/png' }) }],
    ['mapping of a 2-tuple', { image: ['a.png', bytes('PNGDATA-1')] }],
  ];

  it.each(shapes())('accepts %s', async (_name, files) => {
    const mock = new MockFetch().on('POST', URL, OK);
    const client = makeClient(mock);
    expect(await client.http.post(URL, { data: { model: 'm' }, files })).toEqual(OK.json);
    const form = mock.last.form;
    expect(formFields(form)).toEqual({ model: 'm' });
    const [file] = formValues(form, 'image') as File[];
    expect(file).toBeInstanceOf(File);
    expect(file!.name).toBe('a.png');
    expect(file!.type).toBe('image/png');
    expect(await text(file!)).toBe('PNGDATA-1');
  });

  it('accepts raw bytes (default name + octet-stream)', async () => {
    const mock = new MockFetch().on('POST', URL, OK);
    await makeClient(mock).http.post(URL, { files: { image: bytes('x') } });
    const [file] = formValues(mock.last.form, 'image') as File[];
    expect(file!.name).toBe('image.bin');
    expect(file!.type).toBe('application/octet-stream');
  });

  it('a tuple without a filename falls back to <field>.bin', async () => {
    const mock = new MockFetch().on('POST', URL, OK);
    await makeClient(mock).http.post(URL, { files: { image: [null, bytes('x'), 'image/png'] } });
    const [file] = formValues(mock.last.form, 'image') as File[];
    expect(file!.name).toBe('image.bin');
    expect(file!.type).toBe('image/png');
  });

  it('repeated fields send several files (name[])', async () => {
    const mock = new MockFetch().on('POST', URL, OK);
    await makeClient(mock).http.post(URL, {
      files: [
        ['images[]', ['a.png', bytes('A')]],
        ['images[]', ['b.png', bytes('B')]],
      ],
    });
    const files = formValues(mock.last.form, 'images[]') as File[];
    expect(files.map((f) => f.name)).toEqual(['a.png', 'b.png']);
    expect(await Promise.all(files.map(text))).toEqual(['A', 'B']);
  });

  it('a field-name fallback strips []', () => {
    expect(normalizeFilePart(bytes('x'), 'images[]').filename).toBe('images.bin');
  });

  const FIELDS = { t: true, f: false, n: 3, list: ['a', 'b'], skip: null, gone: undefined };

  it('multipart fields with files: booleans as 1/0, arrays repeated, null/undefined skipped', async () => {
    const mock = new MockFetch().on('POST', URL, OK);
    await makeClient(mock).http.post(URL, { data: FIELDS, files: { image: bytes('x') } });
    const form = mock.last.form;
    expect(formValues(form, 't')).toEqual(['1']);
    expect(formValues(form, 'f')).toEqual(['0']);
    expect(formValues(form, 'n')).toEqual(['3']);
    expect(formValues(form, 'list')).toEqual(['a', 'b']);
    expect(form!.has('skip')).toBe(false);
    expect(form!.has('gone')).toBe(false);
    expect(mock.last.urlencoded).toBeUndefined();
    // multipart: fetch sets the boundary content type itself
    expect(mock.last.headers.get('content-type')).toBeNull();
  });

  it('fields without files are urlencoded (like httpx), with the same value rules', async () => {
    const mock = new MockFetch().on('POST', URL, OK);
    await makeClient(mock).http.post(URL, { data: FIELDS });
    expect(mock.last.form).toBeUndefined();
    expect(mock.last.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(mock.last.urlencoded?.toString()).toBe('t=1&f=0&n=3&list=a&list=b');
  });

  it('an explicit empty `files` list forces multipart', async () => {
    const mock = new MockFetch().on('POST', URL, OK);
    await makeClient(mock).http.post(URL, { data: { a: 'b' }, files: [] });
    expect(formFields(mock.last.form)).toEqual({ a: 'b' });
    expect(mock.last.urlencoded).toBeUndefined();
  });

  it('a rate-limited resend sends the whole file again', async () => {
    const mock = new MockFetch().on(
      'POST',
      URL,
      { status: 429, headers: { 'Retry-After': '1' }, json: { message: 'slow down' } },
      OK,
    );
    const client = makeClient(mock, { maxRetryAfter: 1_000 });
    await client.http.post(URL, { data: { model: 'm' }, files: { image: ['a.png', bytes('PNGDATA-RETRY'), 'image/png'] } });
    expect(mock.calls).toHaveLength(2);
    for (const call of mock.calls) {
      const [file] = formValues(call.form, 'image') as File[];
      expect(await text(file!)).toBe('PNGDATA-RETRY');
    }
  });

  it('rejects a plain string as a file part', async () => {
    const client = makeClient(new MockFetch());
    await expect(
      client.http.post(URL, { files: { image: '/etc/passwd' as unknown as FileInput } }),
    ).rejects.toThrow(TypeError);
  });
});
