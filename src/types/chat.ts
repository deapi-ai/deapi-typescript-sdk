/**
 * Types of deAPI chat (LLMs), served by the OpenAI-compatible API (`https://oai.deapi.ai/v1`).
 *
 * Shapes follow OpenAI Chat Completions with deAPI's additions: `reasoning_content` /
 * `reasoning_details` on messages and stream deltas, and `usage.cost` (USD charged). Wire field
 * names (snake_case) as the API sends them; unknown fields are kept (index signatures).
 */

/**
 * `none` turns reasoning off on most models; `max` is the deepest. Not every model accepts every level
 * (the API answers 400 with the supported list).
 */
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ChatTextPart {
  type: 'text';
  text: string;
}

export interface ChatImagePart {
  type: 'image_url';
  /** A `data:image/...;base64,...` URI (the reliable option) or an `https://` URL. */
  image_url: { url: string; detail?: 'auto' | 'low' | 'high' | (string & {}) };
}

export type ChatContentPart = ChatTextPart | ChatImagePart | { type: string; [key: string]: unknown };

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  [key: string]: unknown;
}

export interface ChatSystemMessage {
  role: 'system' | 'developer';
  content: string | ChatTextPart[];
  name?: string;
}

export interface ChatUserMessage {
  role: 'user';
  content: string | ChatContentPart[];
  name?: string;
}

export interface ChatAssistantMessage {
  role: 'assistant';
  content?: string | ChatTextPart[] | null;
  tool_calls?: ChatToolCall[];
  /** Send back the `reasoning_details` a model returned (some models need them in the next turn). */
  reasoning_details?: unknown[];
  name?: string;
  [key: string]: unknown;
}

export interface ChatToolMessage {
  role: 'tool';
  tool_call_id: string;
  content: string | ChatTextPart[];
}

export type ChatMessageParam = ChatSystemMessage | ChatUserMessage | ChatAssistantMessage | ChatToolMessage;

export interface ChatFunctionTool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    /** JSON Schema of the arguments. */
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
}

export type ChatToolChoice =
  | 'none'
  | 'auto'
  | 'required'
  | { type: 'function'; function: { name: string } };

export type ChatResponseFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | {
      type: 'json_schema';
      json_schema: { name: string; schema?: Record<string, unknown>; strict?: boolean; description?: string };
    };

/** Request body of `POST /chat/completions`. Extra fields are sent as given. */
export interface ChatCompletionCreateParams {
  /** Chat model id, e.g. `qwen3.8-flash` (see `client.chat.models()`). */
  model: string;
  messages: ChatMessageParam[];
  /** Includes reasoning tokens: a small cap with reasoning on can leave `content` empty. */
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  stop?: string | string[];
  seed?: number;
  /** Only `1` is accepted. */
  n?: number;
  tools?: ChatFunctionTool[];
  tool_choice?: ChatToolChoice;
  parallel_tool_calls?: boolean;
  response_format?: ChatResponseFormat;
  reasoning_effort?: ReasoningEffort | (string & {});
  user?: string;
  /** `true` returns a {@link ChatCompletionStream} of chunks (server-sent events). */
  stream?: boolean | null;
  /**
   * Streaming only. The SDK sends `{ include_usage: true }` when unset, so the last chunk carries
   * `usage` (with `cost`).
   */
  stream_options?: { include_usage?: boolean } | null;
  [key: string]: unknown;
}

export type ChatCompletionCreateParamsStreaming = ChatCompletionCreateParams & { stream: true };
export type ChatCompletionCreateParamsNonStreaming = ChatCompletionCreateParams & { stream?: false | null };

/** Token usage; `cost` is deAPI's exact charge in USD. */
export interface ChatCompletionUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** USD charged for this completion. */
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number; [key: string]: unknown } | null;
  completion_tokens_details?: { reasoning_tokens?: number; [key: string]: unknown } | null;
  [key: string]: unknown;
}

export interface ChatCompletionMessage {
  role: 'assistant';
  content: string | null;
  /** The model's reasoning text, when it reasons and returns it. */
  reasoning_content?: string | null;
  /** Opaque reasoning blocks some models return; send them back in the next assistant message. */
  reasoning_details?: unknown[] | null;
  tool_calls?: ChatToolCall[] | null;
  refusal?: string | null;
  [key: string]: unknown;
}

export interface ChatCompletionChoice {
  index: number;
  message: ChatCompletionMessage;
  /** `stop`, `length`, `tool_calls`, `content_filter`, ... */
  finish_reason: string | null;
  logprobs?: unknown;
  [key: string]: unknown;
}

/** A complete (non-streaming) chat completion. */
export interface ChatCompletion {
  id: string;
  object: 'chat.completion' | (string & {});
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage?: ChatCompletionUsage | null;
  [key: string]: unknown;
}

export interface ChatCompletionChunkToolCall {
  index: number;
  id?: string;
  type?: 'function';
  function?: { name?: string; arguments?: string };
  [key: string]: unknown;
}

export interface ChatCompletionChunkDelta {
  role?: 'assistant' | (string & {});
  content?: string | null;
  reasoning_content?: string | null;
  reasoning_details?: unknown[] | null;
  tool_calls?: ChatCompletionChunkToolCall[] | null;
  refusal?: string | null;
  [key: string]: unknown;
}

export interface ChatCompletionChunkChoice {
  index: number;
  delta: ChatCompletionChunkDelta;
  finish_reason: string | null;
  logprobs?: unknown;
  [key: string]: unknown;
}

/**
 * One server-sent event of a streamed completion. With `stream_options.include_usage` the last
 * chunk has empty `choices` and the `usage` (with `cost`).
 */
export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk' | (string & {});
  created: number;
  model: string;
  choices: ChatCompletionChunkChoice[];
  usage?: ChatCompletionUsage | null;
  [key: string]: unknown;
}

/** USD per token, as decimal strings (e.g. `"0.000000315"`). */
export interface ChatModelPricing {
  prompt: string;
  completion: string;
  input_cache_read?: string;
  input_cache_write?: string;
  [key: string]: unknown;
}

/** A chat model from `GET /models` of the OpenAI-compatible API (entries with `pricing`). */
export interface ChatModel {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
  context_length?: number;
  architecture?: { input_modalities?: string[]; output_modalities?: string[]; [key: string]: unknown };
  top_provider?: { context_length?: number; max_completion_tokens?: number; [key: string]: unknown };
  supported_parameters?: string[];
  /** `YYYY-MM-DD`: the date a scheduled retirement takes effect; absent when none is planned. */
  deprecation_date?: string;
  pricing: ChatModelPricing;
  [key: string]: unknown;
}
