import { describe, expect, it } from 'vitest';
import {
  AuthenticationError,
  CHAT_MIN_TIMEOUT_MS,
  ChatCompletionStream,
  DeapiClient,
  DeapiError,
  NetworkError,
  PaymentRequiredError,
  RateLimitError,
  ServerError,
  readSse,
  type ChatCompletionChunk,
} from '../src/index.js';
import { MockFetch, TEST_API_KEY, makeClient } from './helpers.js';

const OAI_CHAT = '/v1/chat/completions';
const MESSAGES = [{ role: 'user' as const, content: 'Say hi' }];

const COMPLETION = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1700000000,
  model: 'qwen3.8-flash',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'Hi!', reasoning_content: 'The user greets me.' },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, cost: 0.0000123 },
};

const enc = new TextEncoder();

/** A fetch that answers with an SSE body delivered in the given raw pieces. */
function sseFetch(pieces: string[], record: { init?: RequestInit; url?: string; cancelled?: boolean } = {}) {
  return async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    record.url = String(input);
    record.init = init;
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < pieces.length) controller.enqueue(enc.encode(pieces[i++]!));
        else controller.close();
      },
      cancel() {
        record.cancelled = true;
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
}

function chunk(delta: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  const c = {
    id: 'chatcmpl-2',
    object: 'chat.completion.chunk',
    created: 1700000001,
    model: 'seed-2.0-mini',
    choices: [{ index: 0, delta, finish_reason: null }],
    ...extra,
  };
  return `data: ${JSON.stringify(c)}\n\n`;
}

function client(fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>, extra = {}) {
  const c = new DeapiClient({ apiKey: TEST_API_KEY, fetch, logger: { warn: () => {} }, ...extra });
  c.http.sleep = async () => {};
  return c;
}

describe('chat.completions.create (non-streaming)', () => {
  it('posts OpenAI-shaped JSON to the OAI base URL with the same key', async () => {
    const mock = new MockFetch().on('POST', OAI_CHAT, { json: COMPLETION, headers: { 'X-DeAPI-Cost': '0.0000123' } });
    const c = makeClient(mock);
    const out = await c.chat.completions.create({
      model: 'qwen3.8-flash',
      messages: MESSAGES,
      max_tokens: 16,
      reasoning_effort: 'none',
    });
    expect(mock.last.url.href).toBe('https://oai.deapi.ai/v1/chat/completions');
    expect(mock.last.headers.get('Authorization')).toBe(`Bearer ${TEST_API_KEY}`);
    expect(mock.last.headers.get('Content-Type')).toBe('application/json');
    expect(mock.last.json).toEqual({
      model: 'qwen3.8-flash',
      messages: MESSAGES,
      max_tokens: 16,
      reasoning_effort: 'none',
    });
    expect(out.choices[0]!.message.content).toBe('Hi!');
    expect(out.choices[0]!.message.reasoning_content).toBe('The user greets me.');
    expect(out.usage?.cost).toBe(0.0000123);
  });

  it('createWithResponse returns the X-DeAPI-Cost header as a number', async () => {
    const mock = new MockFetch().on('POST', OAI_CHAT, { json: COMPLETION, headers: { 'X-DeAPI-Cost': '0.0000123' } });
    const c = makeClient(mock);
    const { data, response, cost } = await c.chat.completions.createWithResponse({ model: 'm', messages: MESSAGES });
    expect(data.id).toBe('chatcmpl-1');
    expect(response.status).toBe(200);
    expect(cost).toBe(0.0000123);

    const mock2 = new MockFetch().on('POST', OAI_CHAT, { json: COMPLETION });
    expect((await makeClient(mock2).chat.completions.createWithResponse({ model: 'm', messages: MESSAGES })).cost).toBe(
      undefined,
    );
  });

  it('keeps reasoning_details and tool calls, and passes extra params through', async () => {
    const withTools = {
      ...COMPLETION,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            reasoning_details: [{ type: 'reasoning.encrypted', data: 'abc' }],
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
    };
    const mock = new MockFetch().on('POST', OAI_CHAT, { json: withTools });
    const c = makeClient(mock);
    const out = await c.chat.completions.create({
      model: 'seed-2.0-mini',
      messages: MESSAGES,
      tools: [{ type: 'function', function: { name: 'get_time', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'auto',
      response_format: { type: 'json_object' },
      custom_flag: true,
    });
    expect(mock.last.json.custom_flag).toBe(true);
    expect(mock.last.json.tool_choice).toBe('auto');
    expect(out.choices[0]!.message.tool_calls?.[0]?.function.name).toBe('get_time');
    expect(out.choices[0]!.message.reasoning_details).toHaveLength(1);
  });

  it('uses a custom oaiBaseUrl (trailing slash dropped)', async () => {
    const mock = new MockFetch().on('POST', /\/proxy\/v1\/chat\/completions$/, { json: COMPLETION });
    const c = makeClient(mock, { oaiBaseUrl: 'https://llm.example.com/proxy/v1/' });
    await c.chat.completions.create({ model: 'm', messages: MESSAGES });
    expect(mock.last.url.href).toBe('https://llm.example.com/proxy/v1/chat/completions');
    expect(c.withOptions({}).config.oaiBaseUrl).toBe('https://llm.example.com/proxy/v1');
    expect(() => makeClient(mock, { oaiBaseUrl: 'ftp://x' })).toThrow(/oaiBaseUrl/);
  });

  it('maps OpenAI-shaped errors to the SDK error classes', async () => {
    const mock = new MockFetch().on(
      'POST',
      OAI_CHAT,
      { status: 401, json: { error: { message: 'Invalid API key', type: 'authentication_error', code: 'invalid_key' } } },
      { status: 402, json: { error: { message: 'Insufficient balance', type: 'insufficient_balance' } } },
    );
    const c = makeClient(mock);
    const e1 = await c.chat.completions.create({ model: 'm', messages: MESSAGES }).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(AuthenticationError);
    expect((e1 as DeapiError).message).toBe('Invalid API key');
    expect((e1 as DeapiError).code).toBe('invalid_key');
    const e2 = await c.chat.completions.create({ model: 'm', messages: MESSAGES }).catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(PaymentRequiredError);
    expect((e2 as DeapiError).code).toBe('insufficient_balance');
  });

  it('never retries a completion (a retry is billed again): not after a 429, not after a 5xx', async () => {
    const mock = new MockFetch().on(
      'POST',
      OAI_CHAT,
      { status: 429, json: { error: { message: 'slow down' } }, headers: { 'Retry-After': '2' } },
      { json: COMPLETION },
    );
    const c = makeClient(mock);
    const err = await c.chat.completions.create({ model: 'm', messages: MESSAGES }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter).toBe(2);
    expect(mock.calls).toHaveLength(1);

    const sse = new MockFetch().on('POST', OAI_CHAT, { status: 429, json: { error: { message: 'slow' } } });
    await expect(
      makeClient(sse).chat.completions.create({ model: 'm', messages: MESSAGES, stream: true }),
    ).rejects.toBeInstanceOf(RateLimitError);
    expect(sse.calls).toHaveLength(1);

    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const never = new MockFetch().on('POST', OAI_CHAT, refused);
    await expect(makeClient(never).chat.completions.create({ model: 'm', messages: MESSAGES })).rejects.toBeInstanceOf(
      NetworkError,
    );
    expect(never.calls).toHaveLength(1);

    const mock5 = new MockFetch().on('POST', OAI_CHAT, { status: 503, json: { error: { message: 'down' } } });
    await expect(makeClient(mock5).chat.completions.create({ model: 'm', messages: MESSAGES })).rejects.toBeInstanceOf(
      ServerError,
    );
    expect(mock5.calls).toHaveLength(1);

  });

  it('validates params locally and rejects a response without choices', async () => {
    const mock = new MockFetch().on('POST', OAI_CHAT, { json: { id: 'x' } });
    const c = makeClient(mock);
    await expect(c.chat.completions.create({ model: '', messages: MESSAGES })).rejects.toThrow(/model/);
    await expect(c.chat.completions.create({ model: 'm', messages: [] })).rejects.toThrow(/messages/);
    expect(mock.calls).toHaveLength(0);
    await expect(c.chat.completions.create({ model: 'm', messages: MESSAGES })).rejects.toThrow(/choices/);
  });

  it('waits at least CHAT_MIN_TIMEOUT_MS unless the call sets a timeout', async () => {
    let seenSignal: AbortSignal | undefined;
    const slow = (_i: string | URL | Request, init: RequestInit = {}): Promise<Response> =>
      new Promise((resolve, reject) => {
        seenSignal = init.signal ?? undefined;
        const t = setTimeout(() => resolve(new Response(JSON.stringify(COMPLETION))), 50);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(init.signal?.reason);
        });
      });
    // Client timeout of 10 ms would fail a 50 ms reply; chat raises it to the minimum.
    const c = client(slow, { timeout: 10, maxRetries: 0 });
    await expect(c.chat.completions.create({ model: 'm', messages: MESSAGES })).resolves.toMatchObject({ id: 'chatcmpl-1' });
    expect(seenSignal).toBeDefined();
    expect(CHAT_MIN_TIMEOUT_MS).toBeGreaterThan(30_000);
    const err = await c.chat.completions
      .create({ model: 'm', messages: MESSAGES }, { timeout: 5 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
  });
});

describe('chat.completions.create (streaming)', () => {
  it('streams chunks split across reads, with CRLF, comments and [DONE]', async () => {
    const raw =
      ': keep-alive\r\n\r\n' +
      chunk({ role: 'assistant', reasoning_content: 'think' }).replace(/\n/g, '\r\n') +
      chunk({ content: 'Hel' }) +
      chunk({ content: 'lo' }, { choices: [{ index: 0, delta: { content: 'lo' }, finish_reason: 'stop' }] }) +
      `data: ${JSON.stringify({ id: 'chatcmpl-2', object: 'chat.completion.chunk', created: 1, model: 'seed-2.0-mini', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost: 0.00001 } })}\n\n` +
      'data: [DONE]\n\n';
    // Split into awkward pieces (mid-line, between \r and \n).
    const pieces: string[] = [];
    for (let i = 0; i < raw.length; i += 7) pieces.push(raw.slice(i, i + 7));
    const rec: { init?: RequestInit; url?: string } = {};
    const c = client(sseFetch(pieces, rec));
    const stream = await c.chat.completions.create({ model: 'seed-2.0-mini', messages: MESSAGES, stream: true });
    expect(stream).toBeInstanceOf(ChatCompletionStream);
    expect(rec.url).toBe('https://oai.deapi.ai/v1/chat/completions');
    expect(new Headers(rec.init?.headers).get('Accept')).toBe('text/event-stream');
    expect(JSON.parse(String(rec.init?.body))).toEqual({
      model: 'seed-2.0-mini',
      messages: MESSAGES,
      stream: true,
      stream_options: { include_usage: true },
    });
    const chunks: ChatCompletionChunk[] = [];
    for await (const ch of stream) chunks.push(ch);
    expect(chunks).toHaveLength(4);
    expect(chunks.map((ch) => ch.choices[0]?.delta.content ?? '').join('')).toBe('Hello');
    expect(chunks[0]!.choices[0]!.delta.reasoning_content).toBe('think');
    expect(chunks[3]!.usage?.cost).toBe(0.00001);
    await expect(
      (async () => {
        for await (const _ of stream) void _;
      })(),
    ).rejects.toThrow(/only once/);
  });

  it('keeps an explicit stream_options', async () => {
    const rec: { init?: RequestInit } = {};
    const c = client(sseFetch(['data: [DONE]\n\n'], rec));
    const stream = await c.chat.completions.create({
      model: 'm',
      messages: MESSAGES,
      stream: true,
      stream_options: { include_usage: false },
    });
    for await (const _ of stream) void _;
    expect(JSON.parse(String(rec.init?.body)).stream_options).toEqual({ include_usage: false });
  });

  it('finalCompletion() assembles content, reasoning, tool calls and usage', async () => {
    const pieces = [
      chunk({ role: 'assistant', reasoning_content: 'a', reasoning_details: [{ type: 'r', data: 1 }] }),
      chunk({ reasoning_content: 'b', content: 'x' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_', arguments: '{"a"' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { name: 'time', arguments: ':1}' } }] }),
      chunk({}, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      chunk({}, { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.5 } }),
      'data: [DONE]\n\n',
    ];
    const c = client(sseFetch(pieces));
    const final = await (await c.chat.completions.create({ model: 'm', messages: MESSAGES, stream: true })).finalCompletion();
    expect(final.object).toBe('chat.completion');
    expect(final.id).toBe('chatcmpl-2');
    const msg = final.choices[0]!.message;
    expect(msg.content).toBe('x');
    expect(msg.reasoning_content).toBe('ab');
    expect(msg.reasoning_details).toEqual([{ type: 'r', data: 1 }]);
    expect(msg.tool_calls).toEqual([{ id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{"a":1}' } }]);
    expect(final.choices[0]!.finish_reason).toBe('tool_calls');
    expect(final.usage?.cost).toBe(0.5);
  });

  it('throws an error event as DeapiError', async () => {
    const c = client(
      sseFetch([chunk({ content: 'a' }), `data: ${JSON.stringify({ error: { message: 'model overloaded', code: 'overloaded' } })}\n\n`]),
    );
    const stream = await c.chat.completions.create({ model: 'm', messages: MESSAGES, stream: true });
    const seen: string[] = [];
    const err = await (async () => {
      for await (const ch of stream) seen.push(String(ch.choices[0]?.delta.content));
    })().catch((e: unknown) => e);
    expect(seen).toEqual(['a']);
    expect(err).toBeInstanceOf(DeapiError);
    expect((err as DeapiError).message).toBe('model overloaded');
    expect((err as DeapiError).code).toBe('overloaded');
  });

  it('breaking out of the loop cancels the connection', async () => {
    const rec: { cancelled?: boolean } = {};
    const c = client(sseFetch([chunk({ content: 'a' }), chunk({ content: 'b' }), chunk({ content: 'c' })], rec));
    const stream = await c.chat.completions.create({ model: 'm', messages: MESSAGES, stream: true });
    for await (const _ of stream) break;
    expect(rec.cancelled).toBe(true);
  });

  it('abort() stops a running stream', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const fetch = async (_i: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          c.enqueue(enc.encode(chunk({ content: 'a' })));
        },
      });
      init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
      return new Response(body);
    };
    const c = client(fetch);
    const stream = await c.chat.completions.create({ model: 'm', messages: MESSAGES, stream: true });
    const err = await (async () => {
      for await (const _ of stream) stream.abort(new Error('stop'));
    })().catch((e: unknown) => e);
    expect((err as Error).message).toBe('stop');
  });

  it('maps an HTTP error before the stream starts', async () => {
    const mock = new MockFetch().on('POST', OAI_CHAT, { status: 401, json: { error: { message: 'bad key' } } });
    await expect(
      makeClient(mock).chat.completions.create({ model: 'm', messages: MESSAGES, stream: true }),
    ).rejects.toBeInstanceOf(AuthenticationError);
  });
});

describe('chat.models', () => {
  it('lists only chat models (entries with pricing)', async () => {
    const mock = new MockFetch().on('GET', '/v1/models', {
      json: {
        object: 'list',
        data: [
          { id: 'Flux1schnell', object: 'model', owned_by: 'deapi' },
          {
            id: 'qwen3.8-flash',
            object: 'model',
            context_length: 1000000,
            supported_parameters: ['tools', 'reasoning_effort'],
            pricing: { prompt: '0.0000001', completion: '0.0000004', input_cache_read: '0.00000001' },
          },
        ],
      },
    });
    const models = await makeClient(mock).chat.models();
    expect(mock.last.url.href).toBe('https://oai.deapi.ai/v1/models');
    expect(models.map((m) => m.id)).toEqual(['qwen3.8-flash']);
    expect(models[0]!.pricing.prompt).toBe('0.0000001');
  });
});

describe('readSse', () => {
  it('joins multi-line data, reads event names and dispatches a final event without a blank line', async () => {
    const body = new Response('event: ping\ndata: a\ndata: b\n\nid: 7\ndata:c').body!;
    const events = [];
    for await (const ev of readSse(body)) events.push(ev);
    expect(events).toEqual([
      { event: 'ping', data: 'a\nb', id: undefined },
      { event: undefined, data: 'c', id: '7' },
    ]);
  });
});
