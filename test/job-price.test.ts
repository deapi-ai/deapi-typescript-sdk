import { describe, expect, it } from 'vitest';
import { jobPrice, parseJobResult } from '../src/index.js';
import { MockFetch, makeClient } from './helpers.js';

describe('jobPrice', () => {
  it('reads the final cost of a finished job', () => {
    expect(jobPrice(parseJobResult({ status: 'done', price: { amount: 0.0123, is_estimated: false } }))).toEqual({
      amount: 0.0123,
      is_estimated: false,
    });
    expect(jobPrice({ price: { amount: '0.5', is_estimated: true } })).toEqual({ amount: 0.5, is_estimated: true });
    expect(jobPrice({ price: { amount: 0 } })).toEqual({ amount: 0, is_estimated: null });
    expect(jobPrice({ price: 0.2 })).toEqual({ amount: 0.2, is_estimated: null });
  });

  it('is undefined while running or without a usable price', () => {
    expect(jobPrice({ price: null })).toBeUndefined();
    expect(jobPrice({})).toBeUndefined();
    expect(jobPrice({ price: { is_estimated: true } })).toBeUndefined();
    expect(jobPrice({ price: 'n/a' as never })).toBeUndefined();
  });

  it('reports the settled music charge, lower than the quote', async () => {
    const mock = new MockFetch()
      .on('POST', 'audio/music/price', { json: { data: { price: 0.06 } } })
      .on('POST', 'audio/music', { json: { data: { request_id: 'req-123' } } })
      .on('GET', 'jobs/req-123', {
        json: { data: { status: 'done', result_url: 'https://example.com/m.mp3', price: { amount: 0.04, is_estimated: false } } },
      });
    const client = makeClient(mock);
    const quote = await client.audio.composePrice({ model: 'm', duration: 30 });
    const job = await client.audio.compose({ model: 'm', caption: 'c', lyrics: '[Instrumental]', duration: 30 });
    const result = await job.wait({ pollInterval: 1 });
    expect(quote.price).toBe(0.06);
    expect(jobPrice(result)?.amount).toBe(0.04);
  });
});
