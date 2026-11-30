import { DeapiError, NetworkError } from '../errors.js';
import type { HttpClient, RequestCallOptions } from '../http.js';
import { readSse } from '../sse.js';
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateParams,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessage,
  ChatModel,
  ChatToolCall,
} from '../types/chat.js';
import { anySignal, isPlainObject, toNumber } from '../utils.js';

/**
 * Minimum wait for a chat response when the call sets no `timeout` (ms). LLM completions,
 * especially with reasoning, often take longer than the client's default timeout; a timed-out
 * completion is not resent (it may already be charged).
 */
export const CHAT_MIN_TIMEOUT_MS = 600_000;

/** Header carrying the USD charge of a non-streaming completion. */
export const COST_HEADER = 'X-DeAPI-Cost';

function chatTimeout(http: HttpClient, options: RequestCallOptions): number {
  return options.timeout ?? Math.max(http.config.timeout, CHAT_MIN_TIMEOUT_MS);
}

function oaiUrl(http: HttpClient, path: string): string {
  return `${http.config.oaiBaseUrl}/${path}`;
}

function checkParams(params: ChatCompletionCreateParams): void {
  if (!isPlainObject(params)) throw new TypeError('chat.completions.create() expects a params object');
  if (typeof params.model !== 'string' || !params.model) throw new Error("'model' is required");
  if (!Array.isArray(params.messages) || params.messages.length === 0) {
    throw new Error("'messages' must be a non-empty array");
  }
}

/** Throw a {@link DeapiError} for an error event inside a stream (`{"error": {...}}`). */
function streamError(event: Record<string, unknown>): DeapiError {
  const inner = isPlainObject(event.error) ? event.error : {};
  const message = typeof inner.message === 'string' && inner.message ? inner.message : 'Stream error';
  const code =
    typeof inner.code === 'string' ? inner.code : typeof inner.type === 'string' ? inner.type : undefined;
  return new DeapiError(message, { body: event, code, statusCode: toNumber(inner.code) });
}

/**
 * A streamed chat completion: an async iterable of {@link ChatCompletionChunk}s (iterate once).
 *
 * With the default `stream_options.include_usage`, the last chunk carries `usage` (with `cost`).
 * Leaving the loop early (`break`) or calling {@link abort} closes the connection.
 *
 * @example
 * const stream = await client.chat.completions.create({ model, messages, stream: true });
 * for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? '');
 */
export class ChatCompletionStream implements AsyncIterable<ChatCompletionChunk> {
  /** The HTTP response (status and headers); its body is consumed by iterating. */
  readonly response: Response;
  private iterated = false;

  /** @internal */
  constructor(
    response: Response,
    private readonly release: () => void,
    private readonly controller: AbortController,
    private readonly callerSignal: AbortSignal | undefined,
  ) {
    this.response = response;
  }

  /** Close the connection; a running iteration rejects with an abort error. */
  abort(reason?: unknown): void {
    this.controller.abort(reason);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<ChatCompletionChunk> {
    if (this.iterated) throw new Error('A chat completion stream can be iterated only once');
    this.iterated = true;
    const body = this.response.body;
    try {
      if (!body) return;
      try {
        for await (const ev of readSse(body)) {
          if (ev.data === '[DONE]') return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(ev.data);
          } catch (err) {
            throw new DeapiError('Invalid JSON in a chat completion stream event', { cause: err });
          }
          if (isPlainObject(parsed) && parsed.error !== undefined && parsed.error !== null) {
            throw streamError(parsed);
          }
          yield parsed as ChatCompletionChunk;
        }
      } catch (err) {
        if (err instanceof DeapiError || this.controller.signal.aborted || this.callerSignal?.aborted) throw err;
        throw new NetworkError(err instanceof Error ? err.message : String(err), { cause: err });
      }
    } finally {
      this.release();
    }
  }

  /**
   * Read the whole stream and assemble it into one {@link ChatCompletion}: content, reasoning,
   * tool calls, finish reason and the final `usage` (with `cost`).
   */
  async finalCompletion(): Promise<ChatCompletion> {
    let head: ChatCompletionChunk | undefined;
    let usage: ChatCompletion['usage'];
    const choices = new Map<
      number,
      { content: string; reasoning: string; details: unknown[]; tools: ChatToolCall[]; finish: string | null; role: boolean }
    >();
    for await (const chunk of this) {
      head ??= chunk;
      if (chunk.usage) usage = chunk.usage;
      for (const choice of chunk.choices ?? []) {
        let acc = choices.get(choice.index);
        if (!acc) {
          acc = { content: '', reasoning: '', details: [], tools: [], finish: null, role: false };
          choices.set(choice.index, acc);
        }
        const d = choice.delta ?? {};
        if (typeof d.content === 'string') acc.content += d.content;
        if (typeof d.reasoning_content === 'string') acc.reasoning += d.reasoning_content;
        if (Array.isArray(d.reasoning_details)) acc.details.push(...d.reasoning_details);
        for (const tc of d.tool_calls ?? []) {
          const slot = (acc.tools[tc.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.function.name += tc.function.name;
          if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
        }
        if (choice.finish_reason) acc.finish = choice.finish_reason;
      }
    }
    return {
      id: head?.id ?? '',
      object: 'chat.completion',
      created: head?.created ?? 0,
      model: head?.model ?? '',
      choices: [...choices.entries()]
        .sort(([a], [b]) => a - b)
        .map(([index, acc]) => {
          const message: ChatCompletionMessage = { role: 'assistant', content: acc.content || null };
          if (acc.reasoning) message.reasoning_content = acc.reasoning;
          if (acc.details.length > 0) message.reasoning_details = acc.details;
          const tools = acc.tools.filter(Boolean);
          if (tools.length > 0) message.tool_calls = tools;
          return { index, message, finish_reason: acc.finish };
        }),
      usage: usage ?? null,
    };
  }
}

/** `client.chat.completions`: OpenAI-compatible Chat Completions. */
export class ChatCompletions {
  constructor(private readonly http: HttpClient) {}

  /**
   * Create a chat completion (`POST /chat/completions` on the OpenAI-compatible API, same key).
   *
   * With `stream: true` resolves to a {@link ChatCompletionStream} (async iterable of chunks; the
   * SDK asks for the final usage chunk unless you set `stream_options`). Otherwise resolves to a
   * {@link ChatCompletion}; `usage.cost` is the USD charged. Reasoning text is in
   * `reasoning_content`; `reasoning_effort: 'none'` turns reasoning off where supported.
   *
   * Without a per-call `timeout` the SDK waits at least {@link CHAT_MIN_TIMEOUT_MS}. Completions are
   * never retried automatically (the API bills a retried completion again, whatever the
   * `Idempotency-Key`): handle `RateLimitError` (`retryAfter`) yourself. `max_tokens` includes
   * reasoning tokens, so a small cap with reasoning on can return empty content
   * (`finish_reason: "length"`).
   */
  create(params: ChatCompletionCreateParamsStreaming, options?: RequestCallOptions): Promise<ChatCompletionStream>;
  create(params: ChatCompletionCreateParamsNonStreaming, options?: RequestCallOptions): Promise<ChatCompletion>;
  create(
    params: ChatCompletionCreateParams,
    options?: RequestCallOptions,
  ): Promise<ChatCompletion | ChatCompletionStream>;
  async create(
    params: ChatCompletionCreateParams,
    options: RequestCallOptions = {},
  ): Promise<ChatCompletion | ChatCompletionStream> {
    checkParams(params);
    if (params.stream === true) return this.stream(params, options);
    return (await this.createWithResponse(params as ChatCompletionCreateParamsNonStreaming, options)).data;
  }

  /**
   * Like {@link create} (non-streaming), also returning the HTTP `Response` and `cost`, the USD
   * charge from the `X-DeAPI-Cost` header (`undefined` when absent).
   */
  async createWithResponse(
    params: ChatCompletionCreateParamsNonStreaming,
    options: RequestCallOptions = {},
  ): Promise<{ data: ChatCompletion; response: Response; cost: number | undefined }> {
    checkParams(params);
    if ((params as ChatCompletionCreateParams).stream === true) {
      throw new Error('createWithResponse() does not stream; use create({ stream: true })');
    }
    const { data, response } = await this.http.requestWithResponse<ChatCompletion>(
      'POST',
      oaiUrl(this.http, 'chat/completions'),
      { json: params, signal: options.signal, timeout: chatTimeout(this.http, options), retry: false },
    );
    if (!isPlainObject(data) || !Array.isArray((data as ChatCompletion).choices)) {
      throw new DeapiError('Invalid chat completion response: missing choices', {
        statusCode: response.status,
        body: isPlainObject(data) ? data : undefined,
      });
    }
    return { data, response, cost: toNumber(response.headers.get(COST_HEADER)) };
  }

  private async stream(params: ChatCompletionCreateParams, options: RequestCallOptions): Promise<ChatCompletionStream> {
    const body: ChatCompletionCreateParams = { ...params, stream: true };
    if (body.stream_options === undefined) body.stream_options = { include_usage: true };
    const controller = new AbortController();
    const signal = anySignal([controller.signal, options.signal]);
    const { response, release } = await this.http.requestStream('POST', oaiUrl(this.http, 'chat/completions'), {
      json: body,
      signal,
      timeout: chatTimeout(this.http, options),
      headers: { Accept: 'text/event-stream' },
      retry: false,
    });
    return new ChatCompletionStream(response, release, controller, options.signal);
  }
}

/** `client.chat`: LLM chat through deAPI's OpenAI-compatible API (`oaiBaseUrl`, same API key). */
export class Chat {
  readonly completions: ChatCompletions;

  constructor(private readonly http: HttpClient) {
    this.completions = new ChatCompletions(http);
  }

  /**
   * Chat models with their pricing (`GET /models` on the OpenAI-compatible API, keeping the entries
   * that have `pricing`; media models are listed there too, without it). Prices are USD per token,
   * as decimal strings.
   */
  async models(options: RequestCallOptions = {}): Promise<ChatModel[]> {
    const resp: unknown = await this.http.get(oaiUrl(this.http, 'models'), options);
    const list = isPlainObject(resp) && Array.isArray(resp.data) ? resp.data : Array.isArray(resp) ? resp : [];
    return list.filter(
      (m): m is ChatModel => isPlainObject(m) && typeof m.id === 'string' && isPlainObject(m.pricing),
    );
  }
}
