import { describe, expect, it } from 'vitest';
import { Job } from '../src/index.js';
import { MockFetch, makeClient, priced, submitted } from './helpers.js';

describe('embeddings', () => {
  it('create submits JSON and returns a Job', async () => {
    const mock = new MockFetch().on('POST', 'embeddings', submitted('emb-1'));
    const client = makeClient(mock);
    const job = await client.embeddings.create({ input: ['a', 'b'], model: 'Bge_M3_FP16' });
    expect(job).toBeInstanceOf(Job);
    expect(job.requestId).toBe('emb-1');
    expect(mock.last.method).toBe('POST');
    expect(mock.last.path).toBe('/api/v2/embeddings');
    expect(mock.last.json).toEqual({ input: ['a', 'b'], model: 'Bge_M3_FP16' });
    expect(mock.last.headers.get('authorization')).toBe('Bearer test-key-123');
  });

  it('sends return_result_in_response and webhook fields when set', async () => {
    const mock = new MockFetch().on('POST', 'embeddings', submitted());
    const client = makeClient(mock);
    await client.embeddings.create({
      input: 'x',
      model: 'm',
      return_result_in_response: false,
      webhook_url: 'https://example.com/hook',
      webhook_secret: 's'.repeat(32),
    });
    expect(mock.last.json).toEqual({
      input: 'x',
      model: 'm',
      return_result_in_response: false,
      webhook_url: 'https://example.com/hook',
      webhook_secret: 's'.repeat(32),
    });
  });

  it('rejects a non-https webhook before sending', async () => {
    const mock = new MockFetch();
    const client = makeClient(mock);
    await expect(
      client.embeddings.create({ input: 'x', model: 'm', webhook_url: 'http://example.com/hook' }),
    ).rejects.toThrow('webhook_url must use https');
    expect(mock.calls).toHaveLength(0);
  });

  it('createPrice returns a PriceResult', async () => {
    const mock = new MockFetch().on('POST', 'embeddings/price', priced(0.002));
    const client = makeClient(mock);
    const price = await client.embeddings.createPrice({ input: 'x', model: 'm' });
    expect(price.price).toBe(0.002);
    expect(mock.last.json).toEqual({ input: 'x', model: 'm' });
  });
});
