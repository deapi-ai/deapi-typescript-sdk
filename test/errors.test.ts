import { describe, expect, it } from 'vitest';
import {
  AccountSuspendedError,
  ActiveKeyLimitReachedError,
  AuthenticationError,
  DeapiError,
  InsufficientBalanceError,
  InsufficientPermissionsError,
  IpNotAllowedError,
  JobTimeoutError,
  KeyLimitExceededError,
  NetworkError,
  NotFoundError,
  PayloadTooLargeError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  RealtimeError,
  ServerError,
  ValidationError,
  parseRetryAfter,
} from '../src/index.js';
import { normalizeValidationErrors } from '../src/errors.js';
import { MockFetch, makeClient, recordSleeps, type MockResponse } from './helpers.js';

const BALANCE = 'account/balance';
const JOB = 'images/generations';

async function failBalance(resp: MockResponse, maxRetries = 0): Promise<DeapiError> {
  const mock = new MockFetch().on('GET', BALANCE, resp);
  const err = await makeClient(mock, { maxRetries }).balance().catch((e: unknown) => e);
  if (!(err instanceof DeapiError)) throw new Error(`expected a DeapiError, got ${String(err)}`);
  return err;
}

describe('status code mapping', () => {
  it.each<[number, Record<string, unknown>, abstract new (...args: never[]) => DeapiError, string | undefined]>([
    [401, { message: 'Unauthenticated.', code: 'missing_key' }, AuthenticationError, 'missing_key'],
    [401, { message: 'Unauthenticated.', code: 'invalid_key' }, AuthenticationError, 'invalid_key'],
    [401, { message: 'Key expired.', code: 'key_expired' }, AuthenticationError, 'key_expired'],
    [401, { message: 'Key revoked.', code: 'key_revoked' }, AuthenticationError, 'key_revoked'],
    [402, { message: 'Limit.', code: 'key_limit_exceeded' }, KeyLimitExceededError, 'key_limit_exceeded'],
    [402, { message: 'Pay up.' }, PaymentRequiredError, undefined],
    [403, { message: 'Not allowed.', code: 'ip_not_allowed' }, IpNotAllowedError, 'ip_not_allowed'],
    [403, { message: 'No.', code: 'insufficient_permissions' }, InsufficientPermissionsError, 'insufficient_permissions'],
    [403, { message: 'Account suspended.' }, AccountSuspendedError, undefined],
    [403, { message: 'Something new.', code: 'brand_new_code' }, PermissionDeniedError, 'brand_new_code'],
    [404, { message: 'Not found.' }, NotFoundError, undefined],
    [413, { message: 'Too large.' }, PayloadTooLargeError, undefined],
    [422, { message: 'Low balance.', code: 'insufficient_balance' }, InsufficientBalanceError, 'insufficient_balance'],
    [422, { message: 'Invalid.', errors: { balance: ['low'] } }, InsufficientBalanceError, undefined],
    [422, { message: 'Too many keys.', code: 'active_key_limit_reached' }, ActiveKeyLimitReachedError, 'active_key_limit_reached'],
    [422, { message: 'Invalid.', errors: { prompt: ['required'] } }, ValidationError, undefined],
    [429, { message: 'Slow down.', code: 'rate_limited' }, RateLimitError, 'rate_limited'],
    [500, { message: 'Boom.' }, ServerError, undefined],
    [418, { message: 'Teapot.' }, DeapiError, undefined],
  ])('%i %j -> %o', async (status, body, cls, code) => {
    const err = await failBalance({ status, json: body });
    expect(err.constructor).toBe(cls);
    expect(err.name).toBe(cls.name);
    expect(err.statusCode).toBe(status);
    expect(err.code).toBe(code);
    expect(err.message).toBe(body.message);
    expect(err.body).toEqual(body);
  });

  it('403 ip_not_allowed / insufficient_permissions are not AccountSuspendedError', async () => {
    const ip = await failBalance({ status: 403, json: { message: 'IP not allowed.', code: 'ip_not_allowed' } });
    expect(ip).toBeInstanceOf(PermissionDeniedError);
    expect(ip).toBeInstanceOf(IpNotAllowedError);
    expect(ip).not.toBeInstanceOf(AccountSuspendedError);
    const perm = await failBalance({ status: 403, json: { message: 'Forbidden.', code: 'insufficient_permissions' } });
    expect(perm).toBeInstanceOf(InsufficientPermissionsError);
    expect(perm).not.toBeInstanceOf(AccountSuspendedError);
  });

  it('402 key_limit_exceeded carries the limit details', async () => {
    const err = await failBalance({
      status: 402,
      json: {
        message: 'Key limit exceeded.',
        code: 'key_limit_exceeded',
        limit: 10,
        used: 10.5,
        remaining: 0,
        resets_at: '2026-11-01T00:00:00Z',
      },
    });
    expect(err).toBeInstanceOf(KeyLimitExceededError);
    expect(err).toBeInstanceOf(PaymentRequiredError);
    const e = err as KeyLimitExceededError;
    expect([e.limit, e.used, e.remaining]).toEqual([10, 10.5, 0]);
    expect(e.resetsAt).toBe('2026-11-01T00:00:00Z');
  });

  it('402 key_limit_exceeded with null / string values', async () => {
    const e = (await failBalance({
      status: 402,
      json: { message: 'x', code: 'key_limit_exceeded', resets_at: null, limit: '5', used: true },
    })) as KeyLimitExceededError;
    expect(e.resetsAt).toBeUndefined();
    expect(e.limit).toBe(5);
    expect(e.used).toBeUndefined(); // booleans are not numbers
    expect(e.remaining).toBeUndefined();
  });

  it('a code-less 403 is AccountSuspendedError and PermissionDeniedError', async () => {
    const err = await failBalance({ status: 403, json: { message: 'Account suspended.' } });
    expect(err).toBeInstanceOf(AccountSuspendedError);
    expect(err).toBeInstanceOf(PermissionDeniedError);
  });

  it('422 ValidationError exposes the field errors', async () => {
    const mock = new MockFetch().on('POST', JOB, {
      status: 422,
      json: {
        message: 'The selected model does not support Text To Image.',
        errors: { model: ['The selected model does not support Text To Image.'] },
      },
    });
    const err = await makeClient(mock).http.post(JOB, { json: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).errors).toHaveProperty('model');
  });
});

describe('error body robustness', () => {
  it('uses a bare `error` field as the message', async () => {
    const err = await failBalance({ status: 404, json: { error: 'No such thing' } });
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toBe('No such thing');
  });

  it.each([[['a', 'b']], ['oops'], [42], [null]])('a non-object JSON body (%j) does not crash', async (payload) => {
    const err = await failBalance({ status: 403, json: payload });
    expect(err).toBeInstanceOf(AccountSuspendedError);
    expect(err.code).toBeUndefined();
    expect(err.body).toEqual({});
  });

  it('a non-JSON error body becomes the message', async () => {
    const err = await failBalance({ status: 502, text: 'Bad gateway', headers: { 'Content-Type': 'text/plain' } });
    expect(err).toBeInstanceOf(ServerError);
    expect(err.message).toBe('Bad gateway');
  });

  it('an empty error body falls back to "HTTP <status>"', async () => {
    const err = await failBalance({ status: 418 });
    expect(err.constructor).toBe(DeapiError);
    expect(err.message).toBe('HTTP 418');
  });

  it('422 errors given as a list', async () => {
    const err = await failBalance({ status: 422, json: { message: 'Bad', errors: ['one', 'two'] } });
    expect((err as ValidationError).errors).toEqual({ _: ['one', 'two'] });
  });

  it('a non-JSON 2xx body is a DeapiError', async () => {
    const err = await failBalance({ status: 200, text: '<html>nope</html>' });
    expect(err.constructor).toBe(DeapiError);
    expect(err.message).toContain('Invalid JSON');
    expect(err.statusCode).toBe(200);
  });
});

describe('Retry-After parsing', () => {
  it.each([
    ['30', 30],
    ['1.5', 1.5],
    ['-4', 0],
    ['soon', 0],
    ['', 0],
    ['nan', 0],
    ['inf', 0],
  ])('header %j -> %d s', async (header, expected) => {
    const err = await failBalance({ status: 429, json: { message: 'x' }, headers: { 'Retry-After': header } });
    expect((err as RateLimitError).retryAfter).toBe(expected);
  });

  it('a missing header is 0 and the limit type empty', async () => {
    const err = (await failBalance({ status: 429, json: { message: 'x' } })) as RateLimitError;
    expect(err.retryAfter).toBe(0);
    expect(err.limitType).toBe('');
  });

  it('an HTTP-date is converted to seconds from now', async () => {
    const when = new Date(Date.now() + 60_000).toUTCString();
    const err = (await failBalance({
      status: 429,
      json: { message: 'x' },
      headers: { 'Retry-After': when, 'X-RateLimit-Type': 'daily' },
    })) as RateLimitError;
    expect(err.retryAfter).toBeGreaterThanOrEqual(50);
    expect(err.retryAfter).toBeLessThanOrEqual(61);
    expect(err.limitType).toBe('daily');
  });

  it('an HTTP-date in the past is 0', async () => {
    const err = await failBalance({
      status: 429,
      json: { message: 'x' },
      headers: { 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' },
    });
    expect((err as RateLimitError).retryAfter).toBe(0);
  });

  it('parseRetryAfter with an explicit clock', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:10 GMT', now)).toBe(10);
    expect(parseRetryAfter(null)).toBe(0);
    expect(parseRetryAfter(' 7 ')).toBe(7);
  });
});

describe('retry policy', () => {
  // POST/PATCH/DELETE must not be retried unless the request provably never reached processing.
  const connectError = (code: string): Error => {
    const cause = Object.assign(new Error(`connect ${code}`), { code });
    return new TypeError('fetch failed', { cause });
  };

  it('a GET is retried on 500', async () => {
    const mock = new MockFetch().on('GET', BALANCE, { status: 500, json: { message: 'x' } }, { json: { data: { balance: 1 } } });
    const client = makeClient(mock, { maxRetries: 2 });
    const sleeps = recordSleeps(client);
    expect((await client.balance()).balance).toBe(1);
    expect(mock.calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
  });

  it('a GET is retried on a read error (connection reset)', async () => {
    const mock = new MockFetch().on('GET', BALANCE, connectError('ECONNRESET'), { json: { data: { balance: 1 } } });
    const client = makeClient(mock, { maxRetries: 2 });
    await client.balance();
    expect(mock.calls).toHaveLength(2);
  });

  it('a POST is not retried on 500', async () => {
    const mock = new MockFetch().on('POST', JOB, { status: 500, json: { message: 'x' } });
    const client = makeClient(mock, { maxRetries: 3 });
    const sleeps = recordSleeps(client);
    await expect(client.http.post(JOB, { json: {} })).rejects.toBeInstanceOf(ServerError);
    expect(mock.calls).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  it.each(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'])('a POST is not retried on %s (may have been sent)', async (code) => {
    const mock = new MockFetch().on('POST', JOB, connectError(code));
    const client = makeClient(mock, { maxRetries: 3 });
    const err = await client.http.post(JOB, { json: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as NetworkError).neverSent).toBe(false);
    expect((err as NetworkError).message).toContain(code);
    expect(mock.calls).toHaveLength(1);
  });

  it('a POST is retried on 429', async () => {
    const mock = new MockFetch().on(
      'POST',
      JOB,
      { status: 429, json: { message: 'x' }, headers: { 'Retry-After': '0' } },
      { json: { data: { request_id: 'abc' } } },
    );
    const client = makeClient(mock, { maxRetries: 2 });
    expect(await client.http.post(JOB, { json: {} })).toEqual({ data: { request_id: 'abc' } });
    expect(mock.calls).toHaveLength(2);
  });

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'])(
    'a POST is retried when the connection was never established (%s)',
    async (code) => {
      const mock = new MockFetch().on('POST', JOB, connectError(code), { json: { ok: true } });
      const client = makeClient(mock, { maxRetries: 2 });
      expect(await client.http.post(JOB, { json: {} })).toEqual({ ok: true });
      expect(mock.calls).toHaveLength(2);
    },
  );

  it('PATCH and DELETE are not retried on 5xx', async () => {
    const mock = new MockFetch()
      .on('PATCH', JOB, { status: 503, json: { message: 'x' } })
      .on('DELETE', JOB, { status: 503, json: { message: 'x' } });
    const client = makeClient(mock, { maxRetries: 3 });
    await expect(client.http.patch(JOB, { json: {} })).rejects.toBeInstanceOf(ServerError);
    await expect(client.http.delete(JOB)).rejects.toBeInstanceOf(ServerError);
    expect(mock.callsTo(JOB, 'PATCH')).toHaveLength(1);
    expect(mock.callsTo(JOB, 'DELETE')).toHaveLength(1);
  });

  it('non-retryable errors are thrown immediately even for GET', async () => {
    const mock = new MockFetch().on('GET', BALANCE, { status: 401, json: { message: 'no' } });
    const client = makeClient(mock, { maxRetries: 3 });
    await expect(client.balance()).rejects.toBeInstanceOf(AuthenticationError);
    expect(mock.calls).toHaveLength(1);
  });

  it('a DeapiError thrown by a custom fetch is passed through', async () => {
    const mock = new MockFetch().on('GET', BALANCE, new NotFoundError('custom'));
    await expect(makeClient(mock, { maxRetries: 3 }).balance()).rejects.toBeInstanceOf(NotFoundError);
    expect(mock.calls).toHaveLength(1);
  });

  it('a caller abort is rethrown as-is and not retried', async () => {
    const controller = new AbortController();
    controller.abort(new Error('caller abort'));
    const mock = new MockFetch().on('GET', BALANCE, (req) => {
      throw req.signal?.reason;
    });
    const client = makeClient(mock, { maxRetries: 3 });
    await expect(client.http.get(BALANCE, { signal: controller.signal })).rejects.toThrow('caller abort');
    expect(mock.calls).toHaveLength(1);
  });
});

describe('error classes', () => {
  it('everything inherits from DeapiError and Error', () => {
    for (const cls of [
      AuthenticationError,
      AccountSuspendedError,
      NotFoundError,
      ValidationError,
      InsufficientBalanceError,
      RateLimitError,
      ServerError,
      JobTimeoutError,
      NetworkError,
      RealtimeError,
      PayloadTooLargeError,
    ]) {
      const err = new cls('x');
      expect(err).toBeInstanceOf(DeapiError);
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe(cls.name);
    }
  });

  it('hierarchy', () => {
    expect(new KeyLimitExceededError('x')).toBeInstanceOf(PaymentRequiredError);
    expect(new AccountSuspendedError('x')).toBeInstanceOf(PermissionDeniedError);
    expect(new IpNotAllowedError('x')).toBeInstanceOf(PermissionDeniedError);
    expect(new InsufficientPermissionsError('x')).toBeInstanceOf(PermissionDeniedError);
    expect(new IpNotAllowedError('x')).not.toBeInstanceOf(AccountSuspendedError);
    expect(new InsufficientBalanceError('x')).toBeInstanceOf(ValidationError);
    expect(new ActiveKeyLimitReachedError('x')).toBeInstanceOf(ValidationError);
  });

  it('DeapiError attributes', () => {
    const err = new DeapiError('test error', { statusCode: 400, body: { key: 'val' } });
    expect(String(err)).toBe('DeapiError: test error');
    expect(err.message).toBe('test error');
    expect(err.statusCode).toBe(400);
    expect(err.body).toEqual({ key: 'val' });
  });

  it('defaults', () => {
    const err = new DeapiError('simple error');
    expect(err.statusCode).toBeUndefined();
    expect(err.body).toBeUndefined();
    expect(err.code).toBeUndefined();
  });

  it('code comes from the option or the body', () => {
    expect(new DeapiError('x', { code: 'foo' }).code).toBe('foo');
    expect(new DeapiError('x', { body: { code: 'bar' } }).code).toBe('bar');
    expect(new DeapiError('x', { body: { code: 1 } }).code).toBeUndefined();
  });

  it('default status codes of the specialised errors', () => {
    expect(new ValidationError('x').statusCode).toBe(422);
    expect(new RateLimitError('x').statusCode).toBe(429);
    expect(new KeyLimitExceededError('x').statusCode).toBe(402);
  });

  it('ValidationError normalises errors', () => {
    expect(new ValidationError('x', { errors: { field: ['Error 1', 'Error 2'] } }).errors).toEqual({
      field: ['Error 1', 'Error 2'],
    });
    expect(normalizeValidationErrors({ a: 'one', b: [1, 2] })).toEqual({ a: ['one'], b: ['1', '2'] });
    expect(normalizeValidationErrors(['x'])).toEqual({ _: ['x'] });
    expect(normalizeValidationErrors([])).toEqual({});
    expect(normalizeValidationErrors(null)).toEqual({});
  });

  it('RateLimitError attributes', () => {
    const err = new RateLimitError('Too many requests', { retryAfter: 30, limitType: 'minute' });
    expect(err.retryAfter).toBe(30);
    expect(err.limitType).toBe('minute');
  });

  it('JobTimeoutError requestId', () => {
    expect(new JobTimeoutError('t').requestId).toBeUndefined();
    expect(new JobTimeoutError('t', { requestId: 'r1' }).requestId).toBe('r1');
  });

  it('NetworkError neverSent and cause', () => {
    const cause = new Error('low level');
    const err = new NetworkError('x', { neverSent: true, cause });
    expect(err.neverSent).toBe(true);
    expect(err.cause).toBe(cause);
    expect(new NetworkError('x').neverSent).toBe(false);
  });

  it('RealtimeError closeCode', () => {
    expect(new RealtimeError('x', { closeCode: 4001 }).closeCode).toBe(4001);
  });
});
