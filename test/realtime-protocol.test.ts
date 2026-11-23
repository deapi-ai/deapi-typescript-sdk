import { describe, expect, it } from 'vitest';
import * as protocol from '../src/realtime/protocol.js';
import { CloseAction } from '../src/realtime/protocol.js';
import { JobStatus, parseJobStatusEvent } from '../src/index.js';

describe('buildUrl', () => {
  it.each(['ws', 'wss'])('accepts the %s scheme', (scheme) => {
    const url = protocol.buildUrl(`${scheme}://example.test`, 'key', '1.2.3');
    expect(url.startsWith(`${scheme}://example.test/app/key?`)).toBe(true);
  });

  it('builds the exact path and query', () => {
    const url = protocol.buildUrl('wss://example.test', 'my-key', '1.2.3');
    expect(url).toBe('wss://example.test/app/my-key?protocol=7&client=deapi-ts&version=1.2.3');
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/app/my-key');
    expect(Object.fromEntries(parsed.searchParams)).toEqual({ protocol: '7', client: 'deapi-ts', version: '1.2.3' });
  });

  it('strips a trailing slash', () => {
    const a = protocol.buildUrl('wss://example.test/', 'key', '1');
    const b = protocol.buildUrl('wss://example.test', 'key', '1');
    expect(a).toBe(b);
    expect(a.split('://', 2)[1]).not.toContain('//app');
  });

  it('preserves the port', () => {
    expect(protocol.buildUrl('ws://127.0.0.1:6001', 'key', '1').startsWith('ws://127.0.0.1:6001/app/key?')).toBe(true);
  });

  it.each(['https://example.test', 'http://example.test', 'example.test', 'wss://', ''])(
    'rejects invalid wsUrl %j',
    (bad) => {
      expect(() => protocol.buildUrl(bad, 'key', '1')).toThrow(/wsUrl/);
      expect(() => protocol.checkWsUrl(bad)).toThrow(/wsUrl/);
    },
  );

  it('checkWsUrl accepts ws:// and wss:// URLs', () => {
    expect(() => protocol.checkWsUrl('ws://127.0.0.1:6001')).not.toThrow();
    expect(() => protocol.checkWsUrl('WSS://example.test/path')).not.toThrow();
  });

  it('rejects an empty app key', () => {
    expect(() => protocol.buildUrl('wss://example.test', '', '1')).toThrow(/appKey/);
  });

  it('quotes the app key', () => {
    expect(protocol.buildUrl('wss://example.test', 'a/b', '1')).toContain('/app/a%2Fb?');
  });
});

describe('channelFor', () => {
  it('prefixes the client id', () => {
    expect(protocol.channelFor('test-client-1')).toBe('private-client.test-client-1');
  });
});

describe('decode', () => {
  it('decodes double-encoded data', () => {
    const frame = JSON.stringify({ event: 'x', data: JSON.stringify({ a: 1 }) });
    expect(protocol.decode(frame)).toEqual({ event: 'x', data: { a: 1 }, channel: null });
  });

  it('keeps object data', () => {
    expect(protocol.decode(JSON.stringify({ event: 'x', data: { a: 1 } }))?.data).toEqual({ a: 1 });
  });

  it('keeps non-JSON string data', () => {
    expect(protocol.decode(JSON.stringify({ event: 'x', data: 'hello world' }))?.data).toBe('hello world');
  });

  it('maps missing data to null', () => {
    const msg = protocol.decode(JSON.stringify({ event: 'x' }));
    expect(msg).toBeDefined();
    expect(msg?.data).toBeNull();
  });

  it('reads the channel', () => {
    const msg = protocol.decode(JSON.stringify({ event: 'x', channel: 'private-client.1', data: '{}' }));
    expect(msg?.channel).toBe('private-client.1');
    expect(msg?.data).toEqual({});
  });

  it('ignores a non-string channel', () => {
    const msg = protocol.decode(JSON.stringify({ event: 'x', channel: 5 }));
    expect(msg).toBeDefined();
    expect(msg?.channel).toBeNull();
  });

  it('decodes binary frames', () => {
    const bytes = new TextEncoder().encode('{"event":"x","data":"{}"}');
    expect(protocol.decode(bytes)?.event).toBe('x');
    expect(protocol.decode(bytes.buffer as ArrayBuffer)?.event).toBe('x');
  });

  it.each(['not json', '', '[1, 2]', '42', 'null', '"str"', '{'])('returns undefined for garbage %j', (garbage) => {
    expect(protocol.decode(garbage)).toBeUndefined();
  });

  it.each(['{"data": "{}"}', '{"event": 5}', '{"event": null}'])('returns undefined without a string event: %s', (frame) => {
    expect(protocol.decode(frame)).toBeUndefined();
  });
});

describe('frames', () => {
  it('builds a subscribe frame', () => {
    expect(JSON.parse(protocol.subscribeFrame('private-client.1', 'key:sig'))).toEqual({
      event: 'pusher:subscribe',
      data: { channel: 'private-client.1', auth: 'key:sig' },
    });
  });

  it('has ping and pong frames', () => {
    expect(JSON.parse(protocol.PING_FRAME)).toEqual({ event: 'pusher:ping', data: {} });
    expect(JSON.parse(protocol.PONG_FRAME)).toEqual({ event: 'pusher:pong', data: {} });
  });

  it('encodes compactly', () => {
    expect(protocol.encode('e', { a: 1 })).toBe('{"event":"e","data":{"a":1}}');
  });
});

describe('closeAction', () => {
  it.each([
    [4000, CloseAction.FATAL],
    [4001, CloseAction.FATAL],
    [4009, CloseAction.FATAL],
    [4099, CloseAction.FATAL],
    [4100, CloseAction.BACKOFF],
    [4101, CloseAction.BACKOFF],
    [4199, CloseAction.BACKOFF],
    [4200, CloseAction.RECONNECT],
    [4201, CloseAction.RECONNECT],
    [4299, CloseAction.RECONNECT],
    [4300, CloseAction.BACKOFF],
    [3999, CloseAction.BACKOFF],
    [1000, CloseAction.BACKOFF],
    [1001, CloseAction.BACKOFF],
    [1006, CloseAction.BACKOFF],
    [undefined, CloseAction.BACKOFF],
    [null, CloseAction.BACKOFF],
  ])('maps %s to %s', (code, expected) => {
    expect(protocol.closeAction(code)).toBe(expected);
  });
});

describe('backoffDelay (ms)', () => {
  it.each([0, 1, 2, 3, 4, 5, 6, 7])('stays within bounds for attempt %i', (attempt) => {
    const ceiling = Math.min(30_000, 1000 * 2 ** attempt);
    const low = protocol.backoffDelay(attempt, { rand: () => 0 });
    const high = protocol.backoffDelay(attempt, { rand: () => 1 });
    expect(low).toBeCloseTo(Math.max(1000, ceiling * 0.5));
    expect(high).toBeCloseTo(ceiling);
    expect(low).toBeGreaterThanOrEqual(1000);
    expect(low).toBeLessThanOrEqual(high);
  });

  it('is capped', () => {
    expect(protocol.backoffDelay(20, { rand: () => 1 })).toBe(30_000);
    expect(protocol.backoffDelay(20, { cap: 5000, rand: () => 1 })).toBe(5000);
  });

  it('is never below base', () => {
    for (let attempt = -2; attempt < 12; attempt++) {
      expect(protocol.backoffDelay(attempt, { rand: () => 0 })).toBeGreaterThanOrEqual(1000);
    }
    expect(protocol.backoffDelay(0, { base: 250, rand: () => 0 })).toBe(250);
  });

  it('uses Math.random by default within bounds', () => {
    for (let i = 0; i < 50; i++) {
      const d = protocol.backoffDelay(3);
      expect(d).toBeGreaterThanOrEqual(1000);
      expect(d).toBeLessThanOrEqual(8000);
    }
  });

  it('treats a negative attempt as zero', () => {
    expect(protocol.backoffDelay(-5, { rand: () => 1 })).toBe(1000);
  });
});

describe('error helpers', () => {
  it('extracts the error code', () => {
    expect(protocol.errorCode({ code: 4001, message: 'x' })).toBe(4001);
  });

  it.each([null, 'x', {}, { code: '4001' }, { code: true }, { code: 4.5 }, [4001]])('has no code for %j', (data) => {
    expect(protocol.errorCode(data)).toBeUndefined();
  });

  it('prefers message, then error, then type', () => {
    expect(protocol.errorText({ message: 'm', error: 'e', type: 't' })).toBe('m');
    expect(protocol.errorText({ error: 'e', type: 't' })).toBe('e');
    expect(protocol.errorText({ type: 't' })).toBe('t');
  });

  it('uses a plain string', () => {
    expect(protocol.errorText('plain')).toBe('plain');
  });

  it.each([null, {}, '', { message: '' }, { message: 5 }, 5])('falls back to "no details" for %j', (data) => {
    expect(protocol.errorText(data)).toBe('no details');
  });
});

describe('parseJobStatusEvent', () => {
  it('parses a string progress', () => {
    const ev = parseJobStatusEvent({ request_id: 'req-1', status: 'processing', progress: '45.50' });
    expect(ev.progress).toBe(45.5);
  });

  it.each(['', '   ', 'garbage', '12%'])('maps unparseable progress %j to null', (raw) => {
    expect(parseJobStatusEvent({ request_id: 'req-1', status: 'processing', progress: raw }).progress).toBeNull();
  });

  it('handles null and missing progress', () => {
    expect(parseJobStatusEvent({ request_id: 'r', status: 'done', progress: null }).progress).toBeNull();
    expect(parseJobStatusEvent({ request_id: 'r', status: 'done' }).progress ?? null).toBeNull();
  });

  it.each([
    [10, 10],
    [55.5, 55.5],
    [0, 0],
  ])('passes numeric progress %s through', (raw, expected) => {
    expect(parseJobStatusEvent({ request_id: 'r', status: 'processing', progress: raw }).progress).toBe(expected);
  });

  it.each([
    ['processing', JobStatus.PROCESSING],
    ['done', JobStatus.DONE],
  ])('keeps known status %s', (raw, member) => {
    expect(parseJobStatusEvent({ request_id: 'r', status: raw }).status).toBe(member);
  });

  it('keeps "in_progress" (not a known status) as a string', () => {
    const ev = parseJobStatusEvent({ request_id: 'r', status: 'in_progress' });
    expect(ev.status).toBe('in_progress');
    expect(Object.values(JobStatus)).not.toContain(ev.status);
  });

  it('keeps unknown statuses', () => {
    expect(parseJobStatusEvent({ request_id: 'r', status: 'queued_for_gpu' }).status).toBe('queued_for_gpu');
  });

  it('keeps extra fields', () => {
    const ev = parseJobStatusEvent({ request_id: 'r', status: 'done', future_field: { a: 1 } });
    expect(ev.future_field).toEqual({ a: 1 });
  });

  it('reads optional fields', () => {
    const ev = parseJobStatusEvent({
      request_id: 'r',
      status: 'done',
      preview: 'p',
      result_url: 'https://example.com/x.png',
    });
    expect(ev.preview).toBe('p');
    expect(ev.result_url).toBe('https://example.com/x.png');
  });

  it('requires request_id', () => {
    expect(() => parseJobStatusEvent({ status: 'done' })).toThrow(TypeError);
  });
});
