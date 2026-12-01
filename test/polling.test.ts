import { afterEach, describe, expect, it, vi } from 'vitest';
import { Job, JobStatus, JobTimeoutError, parseBalance, parseJobResult, parsePriceResult } from '../src/index.js';
import { jobFromResponse } from '../src/polling.js';
import { MockFetch, makeClient, submitted, type MockResponse } from './helpers.js';

const status = (data: Record<string, unknown>): MockResponse => ({ json: { data } });

afterEach(() => {
  vi.useRealTimers();
});

describe('Job', () => {
  it('status() polls /jobs/{id} once', async () => {
    const mock = new MockFetch()
      .on('POST', 'embeddings', submitted('job-123'))
      .on(
        'GET',
        'jobs/job-123',
        status({ status: 'processing', preview: 'https://example.com/p.png', result_url: null, result: null, progress: 45.5 }),
      );
    const client = makeClient(mock);
    const job = await client.embeddings.create({ input: 'x', model: 'm' });
    const result = await job.status();
    expect(result.status).toBe(JobStatus.PROCESSING);
    expect(result.progress).toBe(45.5);
    expect(result.preview).toBe('https://example.com/p.png');
    expect(mock.last.path).toBe('/api/v2/jobs/job-123');
    expect(mock.last.method).toBe('GET');
  });

  it('wait() polls until done', async () => {
    const mock = new MockFetch().on(
      'GET',
      'jobs/job-123',
      status({ status: 'pending', progress: 0 }),
      status({ status: 'processing', progress: 50 }),
      status({
        status: 'done',
        progress: 100,
        result_url: 'https://example.com/image.png',
        results_alt_formats: { jpg: 'https://example.com/image.jpg', webp: 'https://example.com/image.webp' },
      }),
    );
    const client = makeClient(mock);
    const seen: string[] = [];
    const result = await client.jobs.get('job-123').wait({ pollInterval: 1, maxWait: 5000, onStatus: (r) => seen.push(r.status) });
    expect(result.status).toBe(JobStatus.DONE);
    expect(result.result_url).toBe('https://example.com/image.png');
    expect(result.results_alt_formats).not.toBeNull();
    expect(mock.calls).toHaveLength(3);
    expect(seen).toEqual(['pending', 'processing', 'done']);
  });

  it('wait() resolves (does not throw) on a failed job', async () => {
    const mock = new MockFetch().on('GET', 'jobs/job-1', status({ status: 'error', progress: 0, error_code: 'WORKER_ERROR' }));
    const result = await makeClient(mock).jobs.get('job-1').wait({ pollInterval: 1 });
    expect(result.status).toBe(JobStatus.ERROR);
    expect(result.error_code).toBe('WORKER_ERROR');
  });

  it('wait() uses exponential backoff capped at maxInterval (fake timers)', async () => {
    vi.useFakeTimers();
    const mock = new MockFetch().on('GET', 'jobs/j', status({ status: 'pending' }));
    const client = makeClient(mock);
    const p = client.jobs.get('j').wait({ pollInterval: 1000, backoffFactor: 2, maxInterval: 3000, maxWait: 60_000 });
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000); // 1 s
    expect(mock.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(mock.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1); // 2 s
    expect(mock.calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(3000); // capped at 3 s (not 4 s)
    expect(mock.calls).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mock.calls).toHaveLength(5);
  });

  it('wait() throws JobTimeoutError with the request id and a resume hint', async () => {
    vi.useFakeTimers();
    const mock = new MockFetch().on('GET', 'jobs/job-9', status({ status: 'processing', progress: 1 }));
    const job = makeClient(mock).jobs.get('job-9');
    const p = job.wait({ pollInterval: 10, maxWait: 50 });
    const caught = p.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    const err = await caught;
    expect(err).toBeInstanceOf(JobTimeoutError);
    expect((err as JobTimeoutError).requestId).toBe('job-9');
    expect((err as Error).message).toContain('did not complete');
    expect((err as Error).message).toContain('still running');
    expect((err as Error).message).toContain('client.jobs');
  });

  it('wait() with real timers and tiny intervals times out quickly', async () => {
    const mock = new MockFetch().on('GET', 'jobs/job-9', status({ status: 'pending', progress: 0 }));
    await expect(makeClient(mock).jobs.get('job-9').wait({ pollInterval: 5, maxWait: 30 })).rejects.toBeInstanceOf(
      JobTimeoutError,
    );
  });

  it('wait() can be aborted', async () => {
    const mock = new MockFetch().on('GET', 'jobs/j', status({ status: 'pending' }));
    const controller = new AbortController();
    const p = makeClient(mock).jobs.get('j').wait({ pollInterval: 10_000, signal: controller.signal });
    await vi.waitFor(() => expect(mock.calls).toHaveLength(1));
    controller.abort(new Error('stop waiting'));
    await expect(p).rejects.toThrow('stop waiting');
  });

  it('isDone / isError make one request each', async () => {
    const mock = new MockFetch().on('GET', 'jobs/j', status({ status: 'done' }));
    const job = makeClient(mock).jobs.get('j');
    expect(await job.isDone()).toBe(true);
    expect(await job.isError()).toBe(false);
    expect(mock.calls).toHaveLength(2);
  });

  it('toString / toJSON', () => {
    const job = makeClient(new MockFetch()).jobs.get('job-123');
    expect(String(job)).toBe('Job(requestId="job-123")');
    expect(JSON.stringify(job)).toBe('{"request_id":"job-123"}');
  });

  it('a request id that is not a plain id is refused before anything is sent', async () => {
    const mock = new MockFetch().on('GET', /.*/, status({ status: 'done' }));
    const client = makeClient(mock);
    for (const bad of ['a/b', '..', '.', '../keys/5', 'r?x=1', 'r#f', '', '%2e%2e', 'r\n']) {
      expect(() => client.jobs.get(bad)).toThrow(/requestId must be an id/);
      await expect(client.jobs.status(bad)).rejects.toThrow(/requestId must be an id/);
      expect(() => new Job(bad, client.http)).toThrow(/requestId must be an id/);
    }
    expect(mock.calls).toHaveLength(0);
    await client.jobs.status('3fa85f64-5717-4562-b3fc-2c963f66afa6');
    expect(mock.last.url.pathname).toBe('/api/v2/jobs/3fa85f64-5717-4562-b3fc-2c963f66afa6');
  });

  it('accepts an unwrapped status body', async () => {
    const mock = new MockFetch().on('GET', 'jobs/j', { json: { status: 'done', result_url: 'https://example.com/r' } });
    expect((await makeClient(mock).jobs.status('j')).result_url).toBe('https://example.com/r');
  });
});

describe('Jobs (resume)', () => {
  it('get() makes no request; status() polls once', async () => {
    const mock = new MockFetch().on('GET', 'jobs/job-9', status({ status: 'done', result_url: 'https://example.com/y.png' }));
    const client = makeClient(mock);
    const job = client.jobs.get('job-9');
    expect(job).toBeInstanceOf(Job);
    expect(job.requestId).toBe('job-9');
    expect(mock.calls).toHaveLength(0);
    expect((await job.wait({ pollInterval: 1 })).result_url).toBe('https://example.com/y.png');
    expect((await client.jobs.status('job-9')).status).toBe(JobStatus.DONE);
  });

  it('a null progress is kept as null', async () => {
    const mock = new MockFetch().on('GET', 'jobs/job-9', status({ status: 'processing', progress: null }));
    expect((await makeClient(mock).jobs.status('job-9')).progress).toBeNull();
  });
});

describe('jobFromResponse', () => {
  it('reads data.request_id (string or number)', () => {
    const client = makeClient(new MockFetch());
    expect(jobFromResponse(client.http, { data: { request_id: 'r' } }).requestId).toBe('r');
    expect(jobFromResponse(client.http, { data: { request_id: 42 } }).requestId).toBe('42');
  });

  it('rejects a response without a request id', () => {
    const client = makeClient(new MockFetch());
    expect(() => jobFromResponse(client.http, { data: {} })).toThrow('request_id');
  });
});

describe('JobResult / PriceResult / Balance parsing', () => {
  it('keeps the failure fields and unknown extras', () => {
    const r = parseJobResult({
      status: 'error',
      progress: null,
      error_code: 'PROCESSING_ERROR',
      error_reason: 'boom',
      retryable: true,
      refunded: true,
      failed_at: '2026-01-01T00:00:00Z',
      price: { amount: 0.02, is_estimated: false },
      metadata: { a: 1 },
      prompt_boosted: true,
      prompt_boost: { prompt: 'p2', prompt_original: 'p', negative_prompt: null },
      reference_labels: ['a'],
      brand_new: 7,
    });
    expect(r.progress).toBeNull();
    expect(r.error_code).toBe('PROCESSING_ERROR');
    expect(r.retryable).toBe(true);
    expect(r.refunded).toBe(true);
    expect((r.price as Record<string, unknown>).amount).toBe(0.02);
    expect(r.prompt_boost?.prompt_original).toBe('p');
    expect(r.brand_new).toBe(7);
  });

  it('a minimal result has progress null (no progress reported), not 0', () => {
    const r = parseJobResult({ status: 'pending' });
    expect(r.progress).toBeNull();
    expect(parseJobResult({ status: 'pending', progress: 0 }).progress).toBe(0);
    expect(r.error_code).toBeUndefined();
    expect(r.prompt_boost).toBeUndefined();
  });

  it('progress given as a string becomes a number', () => {
    expect(parseJobResult({ status: 'processing', progress: '45.5' }).progress).toBe(45.5);
    expect(parseJobResult({ status: 'processing', progress: 'n/a' }).progress).toBeNull();
  });

  it('rejects a result without a status', () => {
    expect(() => parseJobResult({ progress: 1 })).toThrow('status');
    expect(() => parseJobResult(null)).toThrow(TypeError);
  });

  it('PriceResult and Balance keep extras', () => {
    const p = parsePriceResult({ price: 0.1, is_estimated: true, estimate_basis: 'model_history', x: 1 });
    expect(p.is_estimated).toBe(true);
    expect(p.estimate_basis).toBe('model_history');
    expect(p.x).toBe(1);
    expect(parsePriceResult({ price: 0.1 }).is_estimated).toBeUndefined();
    // The spec requires nothing: an unavailable estimate may carry no price.
    expect(parsePriceResult({ is_estimated: true, estimate_basis: 'unavailable' }).price).toBeUndefined();
    expect(parsePriceResult({ price: '0.25' }).price).toBe(0.25);
    expect(parseBalance({ balance: 1, currency: 'USD' }).currency).toBe('USD');
    expect(() => parseBalance({ currency: 'USD' })).toThrow('balance');
  });
});
