import { DeapiClient } from '../src/index.js';
import type { ClientOptions } from '../src/index.js';

export const TEST_BASE_URL = 'https://api.example.test';
export const TEST_API_KEY = 'test-key-123';

export interface RecordedRequest {
  method: string;
  url: URL;
  /** Path including the API prefix, e.g. `/api/v2/images/generations`. */
  path: string;
  headers: Headers;
  /** Parsed JSON body, or `undefined`. */
  json: any;
  /** Multipart body, or `undefined`. */
  form: FormData | undefined;
  /** `application/x-www-form-urlencoded` body (form fields without files), or `undefined`. */
  urlencoded: URLSearchParams | undefined;
  signal: AbortSignal | undefined;
}

export interface MockResponse {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

type Responder = MockResponse | Error | ((req: RecordedRequest) => MockResponse | Error | Promise<MockResponse | Error>);

interface Route {
  method: string;
  match: string | RegExp;
  queue: Responder[];
  sticky: Responder | undefined;
}

/**
 * A `fetch` replacement for unit tests. Register responses per method + path (path relative to
 * the API prefix, or a full path / RegExp); every call is recorded in `calls`.
 * `on()` with several responders answers them in order, then repeats the last one.
 */
export class MockFetch {
  readonly calls: RecordedRequest[] = [];
  private readonly routes: Route[] = [];

  on(method: string, match: string | RegExp, ...responders: Responder[]): this {
    if (responders.length === 0) throw new Error('on() needs at least one responder');
    this.routes.push({
      method: method.toUpperCase(),
      match,
      queue: responders.slice(0, -1),
      sticky: responders[responders.length - 1],
    });
    return this;
  }

  /** Requests whose path ends with `suffix` (and optionally match a method). */
  callsTo(suffix: string, method?: string): RecordedRequest[] {
    return this.calls.filter((c) => c.path.endsWith(suffix) && (!method || c.method === method.toUpperCase()));
  }

  get last(): RecordedRequest {
    const c = this.calls[this.calls.length - 1];
    if (!c) throw new Error('no calls recorded');
    return c;
  }

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init.method ?? 'GET').toUpperCase();
    let json: unknown;
    let form: FormData | undefined;
    let urlencoded: URLSearchParams | undefined;
    if (typeof init.body === 'string') {
      try {
        json = JSON.parse(init.body);
      } catch {
        json = init.body;
      }
    } else if (init.body instanceof FormData) {
      form = init.body;
    } else if (init.body instanceof URLSearchParams) {
      urlencoded = init.body;
    }
    const req: RecordedRequest = {
      method,
      url,
      path: url.pathname,
      headers: new Headers(init.headers),
      json,
      form,
      urlencoded,
      signal: init.signal ?? undefined,
    };
    this.calls.push(req);

    const route = this.routes.find((r) => {
      if (r.method !== method && r.method !== '*') return false;
      if (r.match instanceof RegExp) return r.match.test(url.pathname);
      return url.pathname === r.match || url.pathname.endsWith(`/api/v2/${r.match.replace(/^\/+/, '')}`);
    });
    if (!route) {
      return new Response(JSON.stringify({ message: `No mock for ${method} ${url.pathname}` }), {
        status: 599,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const responder = route.queue.length > 0 ? route.queue.shift()! : route.sticky!;
    const result = typeof responder === 'function' ? await responder(req) : responder;
    if (result instanceof Error) throw result;
    const body =
      result.text !== undefined ? result.text : result.json !== undefined ? JSON.stringify(result.json) : '';
    return new Response(body === '' ? null : body, {
      status: result.status ?? 200,
      headers: { 'Content-Type': 'application/json', ...(result.headers ?? {}) },
    });
  };
}

/** A client wired to a {@link MockFetch}, with retries' sleeps made instant. */
export function makeClient(
  mock: MockFetch,
  options: ClientOptions = {},
): DeapiClient {
  const client = new DeapiClient({
    apiKey: TEST_API_KEY,
    baseUrl: TEST_BASE_URL,
    fillModelDefaults: false,
    logger: { warn: () => {}, debug: () => {} },
    ...options,
    fetch: mock.fetch,
  });
  client.http.sleep = async () => {};
  return client;
}

/** Make the client's retry sleep instant and record every requested delay (ms). */
export function recordSleeps(client: DeapiClient): number[] {
  const sleeps: number[] = [];
  client.http.sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  return sleeps;
}

/** A silent logger that records the warnings it receives. */
export function captureLogger(): { warnings: string[]; logger: { warn: (m: string) => void; debug: () => void } } {
  const warnings: string[] = [];
  return { warnings, logger: { warn: (m: string) => void warnings.push(m), debug: () => {} } };
}

/** `{ data: { request_id } }` — the job-creating response. */
export const submitted = (requestId = 'req-123'): MockResponse => ({ json: { data: { request_id: requestId } } });

/** `{ data: { price } }` — a price quote response. */
export const priced = (price = 0.01, extra: Record<string, unknown> = {}): MockResponse => ({
  json: { data: { price, ...extra } },
});

/** Read a form field (all values) as strings / files, from a multipart or urlencoded body. */
export function formValues(form: FormData | URLSearchParams | undefined, key: string): Array<string | File> {
  if (!form) throw new Error('request had no form body');
  return form.getAll(key) as Array<string | File>;
}

/** Plain object of the string form fields (last value wins), from a multipart or urlencoded body. */
export function formFields(form: FormData | URLSearchParams | undefined): Record<string, string> {
  if (!form) throw new Error('request had no form body');
  const out: Record<string, string> = {};
  form.forEach((value, key) => {
    if (typeof value === 'string') out[key] = value;
  });
  return out;
}
