import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DeapiError } from '../src/errors.js';
import { InvalidSignatureError, constructEvent, verifySignature, type WebhookEvent } from '../src/webhook.js';

const SECRET = 'whsec_test_secret_123'; // leak-check: allow secret-assignment

const SAMPLE_PAYLOAD = JSON.stringify({
  event: 'job.completed',
  delivery_id: 'd1234567-abcd-efgh-ijkl-000000000001',
  timestamp: '2024-01-15T10:30:45.000Z',
  data: {
    job_request_id: '00000000-0000-4000-8000-000000000001',
    status: 'done',
    previous_status: 'processing',
    job_type: 'txt2img',
    completed_at: '2024-01-15T10:30:45.000Z',
    result_url: 'https://example.com/results/test.png',
    processing_time_ms: 45000,
  },
});

function makeSignature(payload: string, timestamp: string, secret = SECRET): string {
  const sig = createHmac('sha256', secret).update(`${timestamp}.`).update(payload, 'utf8').digest('hex');
  return `sha256=${sig}`;
}

const now = (): string => String(Math.floor(Date.now() / 1000));

describe('verifySignature', () => {
  it('accepts a valid signature', () => {
    const ts = now();
    verifySignature({ payload: SAMPLE_PAYLOAD, signature: makeSignature(SAMPLE_PAYLOAD, ts), timestamp: ts, secret: SECRET });
  });

  it('accepts a Buffer / Uint8Array / ArrayBuffer payload', () => {
    const ts = now();
    const signature = makeSignature(SAMPLE_PAYLOAD, ts);
    const buf = Buffer.from(SAMPLE_PAYLOAD, 'utf8');
    verifySignature({ payload: buf, signature, timestamp: ts, secret: SECRET });
    verifySignature({ payload: new TextEncoder().encode(SAMPLE_PAYLOAD), signature, timestamp: ts, secret: SECRET });
    const ab = new TextEncoder().encode(SAMPLE_PAYLOAD).buffer as ArrayBuffer;
    verifySignature({ payload: ab, signature, timestamp: ts, secret: SECRET });
  });

  it('verifies only the view of a Uint8Array, not its whole buffer', () => {
    const ts = now();
    const big = Buffer.from(`xxx${SAMPLE_PAYLOAD}yyy`, 'utf8');
    const view = big.subarray(3, big.length - 3);
    verifySignature({ payload: view, signature: makeSignature(SAMPLE_PAYLOAD, ts), timestamp: ts, secret: SECRET });
  });

  it('rejects an invalid signature', () => {
    const ts = now();
    expect(() =>
      verifySignature({ payload: SAMPLE_PAYLOAD, signature: 'sha256=invalid_hex_signature', timestamp: ts, secret: SECRET }),
    ).toThrow(InvalidSignatureError);
  });

  it('rejects a signature made with the wrong secret', () => {
    const ts = now();
    const signature = makeSignature(SAMPLE_PAYLOAD, ts, 'wrong-secret');
    expect(() => verifySignature({ payload: SAMPLE_PAYLOAD, signature, timestamp: ts, secret: SECRET })).toThrow(
      InvalidSignatureError,
    );
  });

  it('rejects an expired timestamp', () => {
    const oldTs = String(Math.floor(Date.now() / 1000) - 600);
    const signature = makeSignature(SAMPLE_PAYLOAD, oldTs);
    expect(() =>
      verifySignature({ payload: SAMPLE_PAYLOAD, signature, timestamp: oldTs, secret: SECRET, tolerance: 300_000 }),
    ).toThrow(/too old/);
  });

  it('rejects a timestamp too far in the future', () => {
    const futureTs = String(Math.floor(Date.now() / 1000) + 600);
    const signature = makeSignature(SAMPLE_PAYLOAD, futureTs);
    expect(() => verifySignature({ payload: SAMPLE_PAYLOAD, signature, timestamp: futureTs, secret: SECRET })).toThrow(
      /too old/,
    );
  });

  it('rejects an invalid timestamp format', () => {
    const signature = makeSignature(SAMPLE_PAYLOAD, 'not-a-number');
    expect(() =>
      verifySignature({ payload: SAMPLE_PAYLOAD, signature, timestamp: 'not-a-number', secret: SECRET }),
    ).toThrow(/Invalid timestamp/);
    expect(() => verifySignature({ payload: SAMPLE_PAYLOAD, signature, timestamp: '1.5', secret: SECRET })).toThrow(
      /Invalid timestamp/,
    );
  });

  it('zero tolerance skips the timestamp check', () => {
    const oldTs = String(Math.floor(Date.now() / 1000) - 99999);
    const signature = makeSignature(SAMPLE_PAYLOAD, oldTs);
    verifySignature({ payload: SAMPLE_PAYLOAD, signature, timestamp: oldTs, secret: SECRET, tolerance: 0 });
  });

  it('rejects a tampered payload', () => {
    const ts = now();
    const signature = makeSignature(SAMPLE_PAYLOAD, ts);
    const tampered = SAMPLE_PAYLOAD.replace('done', 'error');
    expect(() => verifySignature({ payload: tampered, signature, timestamp: ts, secret: SECRET })).toThrow(
      InvalidSignatureError,
    );
  });
});

describe('constructEvent', () => {
  it('parses the payload', () => {
    const ts = now();
    const event = constructEvent({
      payload: SAMPLE_PAYLOAD,
      signature: makeSignature(SAMPLE_PAYLOAD, ts),
      timestamp: ts,
      secret: SECRET,
    });
    expect(event.event).toBe('job.completed');
    expect(event.type).toBe('job.completed');
    expect(Object.keys(event)).not.toContain('type');
    expect(event.delivery_id).toBe('d1234567-abcd-efgh-ijkl-000000000001');
    expect(event.data.job_request_id).toBe('00000000-0000-4000-8000-000000000001');
    expect(event.data.status).toBe('done');
    expect(event.data.previous_status).toBe('processing');
    expect(event.data.job_type).toBe('txt2img');
    expect(event.data.result_url).toBe('https://example.com/results/test.png');
    expect(event.data.processing_time_ms).toBe(45000);
  });

  it('accepts a Buffer payload', () => {
    const ts = now();
    const event = constructEvent({
      payload: Buffer.from(SAMPLE_PAYLOAD, 'utf8'),
      signature: makeSignature(SAMPLE_PAYLOAD, ts),
      timestamp: ts,
      secret: SECRET,
    });
    expect(event.event).toBe('job.completed');
  });

  it('rejects an invalid signature', () => {
    expect(() =>
      constructEvent({ payload: SAMPLE_PAYLOAD, signature: 'sha256=bad', timestamp: now(), secret: SECRET }),
    ).toThrow(InvalidSignatureError);
  });

  it('parses minimal data', () => {
    const payload = JSON.stringify({
      event: 'job.processing',
      delivery_id: 'uuid-123',
      timestamp: '2024-01-15T10:30:00.000Z',
      data: { job_request_id: 'job-uuid', status: 'processing' },
    });
    const ts = now();
    const event = constructEvent({ payload, signature: makeSignature(payload, ts), timestamp: ts, secret: SECRET });
    expect(event.type).toBe('job.processing');
    expect(event.data.status).toBe('processing');
    expect(event.data.result_url ?? null).toBeNull();
    expect(event.data.processing_time_ms ?? null).toBeNull();
  });

  it('rejects a malformed (but correctly signed) body', () => {
    const payload = JSON.stringify({ event: 'job.completed', delivery_id: 'd-1', timestamp: 't', data: { status: 'done' } });
    const ts = now();
    expect(() => constructEvent({ payload, signature: makeSignature(payload, ts), timestamp: ts, secret: SECRET })).toThrow(
      /job_request_id/,
    );
  });
});

const KNOWN_DATA_FIELDS = new Set([
  'job_request_id',
  'status',
  'previous_status',
  'job_type',
  'started_at',
  'completed_at',
  'result_url',
  'processing_time_ms',
  'price',
  'failed_at',
  'error_code',
  'error_reason',
  'retryable',
  'refunded',
]);

function extra(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([k]) => !KNOWN_DATA_FIELDS.has(k)));
}

describe('event fields', () => {
  function construct(data: Record<string, unknown>, event: string): WebhookEvent {
    const payload = JSON.stringify({ event, delivery_id: 'd-1', timestamp: '2026-01-01T00:00:00+00:00', data });
    const ts = now();
    return constructEvent({ payload, signature: makeSignature(payload, ts), timestamp: ts, secret: SECRET });
  }

  it('reads the failure fields', () => {
    const event = construct(
      {
        job_request_id: 'job-1',
        status: 'error',
        previous_status: 'processing',
        job_type: 'txt2img',
        failed_at: '2026-01-01T00:00:05+00:00',
        error_code: 'WORKER_TIMEOUT',
        error_reason: 'TIMEOUT',
        retryable: true,
        refunded: true,
      },
      'job.failed',
    );
    const { data } = event;
    expect(event.type).toBe('job.failed');
    expect(data.status).toBe('error');
    expect(data.failed_at).toBe('2026-01-01T00:00:05+00:00');
    expect(data.error_code).toBe('WORKER_TIMEOUT');
    expect(data.error_reason).toBe('TIMEOUT');
    expect(data.retryable).toBe(true);
    expect(data.refunded).toBe(true);
    expect(extra(data)).toEqual({});
  });

  it('reads started_at on job.processing', () => {
    const event = construct(
      {
        job_request_id: 'job-1',
        status: 'processing',
        previous_status: 'pending',
        started_at: '2026-01-01T00:00:01+00:00',
      },
      'job.processing',
    );
    expect(event.data.started_at).toBe('2026-01-01T00:00:01+00:00');
    expect(event.data.error_code ?? null).toBeNull();
    expect(event.data.retryable ?? null).toBeNull();
  });

  it('reads the price on job.completed and job.failed', () => {
    const completed = construct(
      { job_request_id: 'job-1', status: 'done', price: { amount: 0.0123, is_estimated: true } },
      'job.completed',
    );
    expect(completed.data.price).toEqual({ amount: 0.0123, is_estimated: true });
    const failedEvent = construct(
      { job_request_id: 'job-1', status: 'error', price: { amount: 0, is_estimated: false } },
      'job.failed',
    );
    expect(failedEvent.data.price?.amount).toBe(0);
    expect(failedEvent.data.price?.is_estimated).toBe(false);
    expect(extra(failedEvent.data)).toEqual({});
  });

  it('handles a missing or null price', () => {
    expect(construct({ job_request_id: 'job-1', status: 'processing' }, 'job.processing').data.price ?? null).toBeNull();
    expect(construct({ job_request_id: 'job-1', status: 'done', price: null }, 'job.completed').data.price).toBeNull();
  });

  it('keeps unknown fields', () => {
    const event = construct({ job_request_id: 'job-1', status: 'done', new_field: 1 }, 'job.completed');
    expect(extra(event.data)).toEqual({ new_field: 1 });
  });
});

describe('InvalidSignatureError', () => {
  it('is a DeapiError', () => {
    const err = new InvalidSignatureError();
    expect(err).toBeInstanceOf(DeapiError);
    expect(err.message).toBe('Invalid webhook signature');
    expect(err.name).toBe('InvalidSignatureError');
  });

  it('takes a custom message', () => {
    expect(new InvalidSignatureError('custom message').message).toBe('custom message');
  });
});
