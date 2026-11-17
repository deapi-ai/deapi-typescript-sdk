import { describe, expect, it } from 'vitest';
import { DeapiError, NetworkError, parseJobResult } from '../src/index.js';
import { parseVideoDescription } from '../src/types/video.js';
import { MockFetch, makeClient, submitted } from './helpers.js';

const DESCRIPTION = {
  events: [{ start: 0, end: 2.5, description: 'A cat jumps', edge_distance: 0.1 }],
  scenes: [{ start: 0, end: 10 }],
  meta: { duration: 10, preset: 'fast', extra_key: 1 },
};

const STORAGE = 'https://storage.example.com';

describe('parseVideoDescription', () => {
  it('parses a JSON string, bytes and an object', () => {
    const text = JSON.stringify(DESCRIPTION);
    for (const raw of [text, new TextEncoder().encode(text), DESCRIPTION]) {
      const parsed = parseVideoDescription(raw);
      expect(parsed.events[0]!.description).toBe('A cat jumps');
      expect(parsed.events[0]!.end).toBe(2.5);
      expect(parsed.events[0]!.edge_distance).toBe(0.1);
      expect(parsed.meta.extra_key).toBe(1);
      expect(parsed.scenes).toEqual([{ start: 0, end: 10 }]);
    }
  });

  it('rejects a non-object', () => {
    expect(() => parseVideoDescription('[1]')).toThrow('Video description must be a JSON object');
    expect(() => parseVideoDescription('null')).toThrow('Video description must be a JSON object');
  });

  it('defaults missing sections and keeps unknown fields', () => {
    const parsed = parseVideoDescription({ extra: 'x' });
    expect(parsed).toEqual({ extra: 'x', events: [], scenes: [], meta: {} });
  });

  it('coerces lax numbers / booleans and keeps event extras', () => {
    const parsed = parseVideoDescription({
      events: [{ start: '1.5', end: 3, description: 'd', merged: 'true', edge_distance: '0.2', score: 9 }],
    });
    expect(parsed.events[0]).toEqual({ start: 1.5, end: 3, description: 'd', merged: true, edge_distance: 0.2, score: 9 });
  });

  it('accepts merged as a boolean flag or a count', () => {
    const merged = (value: unknown) =>
      parseVideoDescription({ events: [{ start: 0, end: 1, description: 'd', merged: value }] }).events[0]!.merged;
    expect(merged(true)).toBe(true);
    expect(merged(false)).toBe(false);
    expect(merged(1)).toBe(1);
    expect(merged(3)).toBe(3);
    expect(merged('2')).toBe(2);
    expect(merged(null)).toBeNull();
    expect(merged('0')).toBe(0);
  });

  it.each([
    ['true', true], ['TRUE', true], ['yes', true], ['on', true], ['t', true], ['Y', true],
    ['false', false], ['No', false], ['off', false], ['f', false], ['n', false],
  ])('accepts the boolean word merged = %j', (value, expected) => {
    expect(
      parseVideoDescription({ events: [{ start: 0, end: 1, description: 'd', merged: value }] }).events[0]!.merged,
    ).toBe(expected);
  });

  it.each([['maybe'], [-1], ['-1'], [Number.NaN], [{}], [[]], ['']])('rejects merged = %j', (value) => {
    expect(() =>
      parseVideoDescription({ events: [{ start: 0, end: 1, description: 'd', merged: value }] }),
    ).toThrow("'merged' must be a boolean or a non-negative number");
  });

  it('rejects invalid events', () => {
    expect(() => parseVideoDescription({ events: [{ end: 1, description: 'd' }] })).toThrow(TypeError);
    expect(() => parseVideoDescription({ events: [{ start: 0, end: 1 }] })).toThrow(TypeError);
    expect(() => parseVideoDescription({ events: [{ start: 0, end: 1, description: 2 }] })).toThrow(TypeError);
    expect(() => parseVideoDescription({ events: {} })).toThrow(TypeError);
    expect(() => parseVideoDescription({ meta: [] })).toThrow(TypeError);
  });
});

describe('video.getDescription', () => {
  it('uses an inline result', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    const result = parseJobResult({ status: 'done', result: JSON.stringify(DESCRIPTION) });
    expect((await client.video.getDescription(result)).scenes).toEqual([{ start: 0, end: 10 }]);
    expect(mock.calls).toHaveLength(0);
  });

  it('accepts a raw JSON string', async () => {
    const client = makeClient(new MockFetch());
    const inline = await client.video.getDescription(`  ${JSON.stringify(DESCRIPTION)}\n`);
    expect(inline.meta.preset).toBe('fast');
  });

  it('downloads result_url without the Authorization header', async () => {
    const mock = new MockFetch().on('GET', '/out.json', { json: DESCRIPTION });
    const client = makeClient(mock, { baseUrl: 'https://api.example.com' });
    const result = parseJobResult({ status: 'done', result_url: `${STORAGE}/out.json` });
    const out = await client.video.getDescription(result);
    expect(out.events).toHaveLength(1);
    expect(out.events[0]!.start).toBe(0);
    expect(mock.last.url.href).toBe(`${STORAGE}/out.json`);
    expect(mock.last.headers.get('authorization')).toBeNull();
    // a bare URL string works as well
    await client.video.getDescription(`${STORAGE}/out.json`);
    expect(mock.calls).toHaveLength(2);
    expect(mock.last.headers.get('authorization')).toBeNull();
  });

  it('turns a failed download into a plain DeapiError', async () => {
    for (const status of [404, 403, 500]) {
      const mock = new MockFetch().on('GET', '/x.json', { status, text: 'nope' });
      const client = makeClient(mock);
      const err = await client.video.getDescription(`${STORAGE}/x.json`).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DeapiError);
      expect((err as DeapiError).constructor).toBe(DeapiError);
      expect((err as DeapiError).message).toContain(`HTTP ${status}`);
      expect((err as DeapiError).statusCode).toBe(status);
    }
  });

  it('rejects a body that is not JSON', async () => {
    const mock = new MockFetch().on('GET', '/x.json', { text: '<html>nope' });
    const client = makeClient(mock);
    await expect(client.video.getDescription(`${STORAGE}/x.json`)).rejects.toThrow(
      'Could not parse the video description result (invalid JSON)',
    );
    await expect(client.video.getDescription(`${STORAGE}/x.json`)).rejects.toBeInstanceOf(DeapiError);
  });

  it('maps a transport failure to NetworkError', async () => {
    const mock = new MockFetch().on('GET', '/x.json', new Error('boom'));
    const client = makeClient(mock);
    await expect(client.video.getDescription(`${STORAGE}/x.json`)).rejects.toBeInstanceOf(NetworkError);
  });

  it('throws when there is nothing to read', async () => {
    const client = makeClient(new MockFetch());
    await expect(client.video.getDescription(parseJobResult({ status: 'processing' }))).rejects.toThrow(
      "Job result has neither inline 'result' nor 'result_url' (is the job done?)",
    );
    await expect(client.video.getDescription('not-a-url')).rejects.toThrow(
      'Expected a JobResult, a JSON string, or an https result_url',
    );
    await expect(client.video.getDescription('http://storage.example.com/x.json')).rejects.toThrow(
      'Expected a JobResult, a JSON string, or an https result_url',
    );
  });

  it('end to end: describe, wait, getDescription', async () => {
    const mock = new MockFetch()
      .on('POST', 'videos/descriptions', submitted('job-1'))
      .on('GET', 'jobs/job-1', { json: { data: { status: 'done', result_url: `${STORAGE}/o.json` } } })
      .on('GET', '/o.json', { json: DESCRIPTION });
    const client = makeClient(mock);
    const job = await client.video.describe({ model: 'm', video_file: new Uint8Array([1]) });
    const result = await job.wait({ pollInterval: 1 });
    const out = await client.video.getDescription(result);
    expect(out.events[0]!.description).toBe('A cat jumps');
    expect(mock.last.headers.get('authorization')).toBeNull();
  });
});
