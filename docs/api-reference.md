# deAPI TypeScript SDK: API Reference

Reference for the classes, methods and types exported by the `@deapi/sdk` package. The SDK targets
deAPI API **v2**. The HTTP API itself is documented at <https://docs.deapi.ai>.

Install: `npm install @deapi/sdk`.

## Table of Contents

- [Client](#client)
- [Conventions](#conventions)
- [Resource: images](#resource-images)
- [Resource: audio](#resource-audio)
- [Resource: video](#resource-video)
- [Resource: transcription](#resource-transcription)
- [Resource: chat](#resource-chat)
- [Resource: web](#resource-web)
- [Resource: embeddings](#resource-embeddings)
- [Resource: ocr](#resource-ocr)
- [Resource: prompts](#resource-prompts)
- [Resource: models](#resource-models)
- [Resource: jobs](#resource-jobs)
- [Resource: account](#resource-account)
- [Resource: keys](#resource-keys)
- [Job polling](#job-polling)
- [Result downloads](#result-downloads)
- [Realtime (WebSocket)](#realtime-websocket)
- [Types](#types)
- [Errors](#errors)
- [Webhook utilities](#webhook-utilities)
- [Files](#files)
- [Low-level HTTP](#low-level-http)
- [Environment variables](#environment-variables)

---

## Client

### `DeapiClient`

```ts
import { DeapiClient } from '@deapi/sdk';

const client = new DeapiClient({
  apiKey?: string,                 // falls back to DEAPI_API_KEY. Format: sk-dp-<id>-<secret>
  baseUrl?: string,                // falls back to DEAPI_BASE_URL (default "https://api.deapi.ai")
  oaiBaseUrl?: string,             // OpenAI-compatible API for client.chat; DEAPI_OAI_BASE_URL (default "https://oai.deapi.ai/v1")
  timeout?: number,                // per-request timeout in ms (default 30 000; 0 disables)
  maxRetries?: number,             // retry attempts (default 3), see "Retry policy"
  apiVersion?: string,             // falls back to DEAPI_API_VERSION (only "v2" is accepted, default)
  fillModelDefaults?: boolean,     // falls back to DEAPI_FILL_MODEL_DEFAULTS (default on)
  maxRetryAfter?: number,          // longest 429 Retry-After waited out, in ms (default 60 000); longer: thrown at once
  postRateLimitRetries?: number,   // resends of a POST / PUT / PATCH / DELETE refused with 429 (default: maxRetries)
  modelCache?: ModelCardCache,     // model catalogue cache shared by many clients (default: one per client)
  modelCacheKey?: string,          // its key instead of the API key, e.g. an authenticated account id
  fetch?: FetchLike,               // custom fetch (default globalThis.fetch)
  defaultHeaders?: Record<string, string>, // extra headers on every API request
  logger?: Logger,                 // { warn(msg, ...args), debug?(msg, ...args) }, default console
  onResponse?: ResponseHook,       // ({ method, url, status, headers, attempt }) after every attempt
  dangerouslyAllowBrowser?: boolean, // allow a browser / web worker (bring-your-own-key apps only)
});
```

The constructor throws `Error` for a missing (or explicitly empty) API key, a `baseUrl` that is not
a plain http(s) URL, a negative `timeout` / `maxRetries` / `maxRetryAfter` / `postRateLimitRetries`,
an empty `modelCacheKey` (a `modelCache` that is not a `ModelCardCache` is a `TypeError`), an `apiVersion` other
than `v2`, or when it runs in a browser or web worker without `dangerouslyAllowBrowser: true`
(there the key is visible to the user; acceptable only when the user supplies their own key).

In a browser (`config.browserLike`), environment variables are never read and the `User-Agent`
header is not sent (it is not in the API's CORS allowlist: `Content-Type`, `Authorization`,
`X-Acting-As-User`, `X-Requested-With`, `Accept`, `Origin`; any `defaultHeaders` must be allowed
there too).

API keys look like `sk-dp-<id>-<secret>`; older `<id>|<secret>` keys keep working. Keys have a
role: ADMIN keys can use every endpoint, API keys get 403 `insufficient_permissions` on balance,
account and key-management endpoints.

| Member | Returns | Description |
|--------|---------|-------------|
| `client.balance()` | `Promise<Balance>` | Account balance (ADMIN key) |
| `client.withOptions(overrides)` | `DeapiClient` | New client with merged options; shares the model-card and `GET /websocket` caches while `apiKey` and `baseUrl` are unchanged |
| `client.websocketConfig(options?)` | `Promise<WebSocketConfig>` | Realtime WebSocket parameters of the account (`GET /websocket`, any key) |
| `client.realtime(clientId?, options?)` / `client.realtime(options?)` | `Realtime` | Real-time job status session, see [Realtime](#realtime-websocket) |
| `client.close()` | `Promise<void>` | Close the realtime sessions this client opened. Safe to call twice |
| `client[Symbol.asyncDispose]()` | `Promise<void>` | `await using client = new DeapiClient()` support |
| `client.config` | `ClientConfig` | Resolved, frozen configuration (contains the API key: never log it) |
| `client.http` | `HttpClient` | Low-level HTTP layer, see [Low-level HTTP](#low-level-http) |
| `client.chat` | `Chat` | LLM chat on the OpenAI-compatible API, see [Resource: chat](#resource-chat) |

**Resources:** `images`, `audio`, `video`, `transcription`, `chat`, `web`, `embeddings`, `ocr`,
`prompts`, `models`, `jobs`, `account` and `keys`.

### Model-card defaults

Parameters that depend on the model (`width`, `height`, `steps`, `frames`, `fps`, `seed`, `lang`,
`speed`, `format`, `sample_rate`, `inference_steps`, `guidance_scale`, ...) are optional. When one
is unset, the SDK fills it from the model's `info.defaults` in `GET /models` (one catalogue request
per client, cached) and `seed` defaults to `-1` (random). Explicit values always win. A price
quote is filled exactly like its job. An image edit (`transform()`) keeps the size of its source
image: `width` / `height` are sent only when set. A text-to-speech `voice` is taken from the
model's voices for the requested `lang` (the card's default voice when that language offers it,
else its first voice, else none, so the API answers). Disable with
`new DeapiClient({ fillModelDefaults: false })` or `DEAPI_FILL_MODEL_DEFAULTS=0`; the API then
applies its own defaults. If the catalogue cannot be fetched, the SDK logs a warning through
`logger` and sends what you set.

---

## Conventions

- Every method is `async` and takes **one parameters object**. Parameter keys are the API's wire
  names (snake_case: `negative_prompt`, `webhook_url`); method names and SDK-only options are
  camelCase (`generatePrice`, `job.wait({ pollInterval })`).
- **All SDK durations are milliseconds** (`timeout`, `maxWait`, `pollInterval`, `tolerance`, ...).
  API parameters keep the API's units (`duration` of a music track, `duration_seconds` of a price
  quote are seconds). `RateLimitError.retryAfter` is in seconds, as sent by the server.
- `FileInput` is a `Blob` / `File`, `Uint8Array` / `Buffer`, `ArrayBuffer`, or
  `{ data, filename?, contentType? }`. A bare `string` is rejected with `TypeError`; read local
  files explicitly with [`fileFromPath()`](#files).
- Every job method resolves to a [`Job`](#job-polling) and has a `...Price` counterpart resolving to
  `PriceResult`. Price methods take the same model parameters (not `webhook_*`). The
  `enhance_prompt` fee is billed on the job and is **not** included in a price quote.
- **Webhook parameters** on every job method: `webhook_url?: string` (must be `https`) and
  `webhook_secret?: string` (requires `webhook_url`). The secret is a per-job HMAC key used to sign
  that job's deliveries; verify with [`constructEvent`](#webhook-utilities). A secret without a URL
  or a URL that is not `https` throws `Error` before any request is sent; length rules are the
  API's (a value it refuses is a `ValidationError`). `webhookFields(url, secret)` applies the same
  checks for requests built by hand.
- `undefined` and `null` parameters are not sent.
- Responses are plain objects with the API's snake_case field names. Unknown fields are kept.

---

## Resource: images

### `generate()` / `generatePrice()`

Text-to-image.

```ts
const job: Job = await client.images.generate({
  prompt: string,
  model: string,
  width?: number,
  height?: number,
  seed?: number,
  steps?: number,
  guidance?: number,
  negative_prompt?: string,
  loras?: Array<{ name: string; weight: number }>,
  quality?: string,              // model tier, e.g. "low" | "medium" | "high"
  enhance_prompt?: boolean,      // boost the prompt inside the job
  webhook_url?: string,
  webhook_secret?: string,
});
```

`generatePrice()` takes the same parameters except `enhance_prompt` and `webhook_*`.

### `transform()` / `transformPrice()`

Image edit (image-to-image).

```ts
const job = await client.images.transform({
  prompt: string,
  model: string,
  image?: FileInput,             // one source ...
  images?: FileInput[],          // ... or several (sent as images[]); not both
  steps?: number,
  seed?: number,
  negative_prompt?: string,
  loras?: Array<{ name: string; weight: number }>,
  width?: number,
  height?: number,
  guidance?: number,
  quality?: string,
  enhance_prompt?: boolean,
  webhook_url?: string,
  webhook_secret?: string,
});
```

The per-model maximum number of sources is `max_input_images` on the model card. Without `width` /
`height` the output keeps the size of the (first) source image; only models whose card has
`supports_custom_output_size` accept another size.
`transformPrice()` takes the same parameters (pass the same `image` / `images`: some models price
by input size).

### `upscale()` / `removeBackground()`

```ts
await client.images.upscale({ image: FileInput, model: string, webhook_url?, webhook_secret? }): Promise<Job>
await client.images.removeBackground({ image: FileInput, model: string, webhook_url?, webhook_secret? }): Promise<Job>
```

`upscalePrice()` / `removeBackgroundPrice()`: `model`, plus `image` **or** `width` + `height`.

---

## Resource: audio

### `synthesize()` / `synthesizePrice()`

Text-to-speech, with voice cloning via `ref_audio`.

```ts
const job = await client.audio.synthesize({
  text: string,
  model: string,
  lang?: string,                 // e.g. "en-us"
  format?: string,               // "wav" | "flac" | "mp3"
  speed?: number,
  sample_rate?: number,
  mode?: string,                 // "custom_voice" | "voice_clone" | "voice_design"
  voice?: string,                // for "custom_voice"
  ref_audio?: FileInput,         // for "voice_clone"
  ref_text?: string,
  instruct?: string,             // for "voice_design"
  webhook_url?: string,
  webhook_secret?: string,
});
```

`synthesizePrice()`: same, but pass `text` **or** `count_text` (character count), no `ref_*`.

### `compose()` / `composePrice()`

Text-to-music, optionally conditioned on a style reference clip.

```ts
const job = await client.audio.compose({
  caption: string,
  model: string,
  duration: number,              // seconds of music
  inference_steps?: number,
  guidance_scale?: number,
  seed?: number,
  format?: string,               // "wav" | "flac" | "mp3"
  lyrics?: string,               // use "[Instrumental]" for instrumentals
  bpm?: number,                  // 30-300
  keyscale?: string,
  timesignature?: number,        // 2, 3, 4 or 6
  vocal_language?: string,
  reference_audio?: FileInput,   // style reference; switches the request to multipart
  webhook_url?: string,
  webhook_secret?: string,
});
```

`composePrice()`: `model`, `duration`, and optionally `inference_steps`, `guidance_scale`, `format`,
`caption`, `lyrics`, `bpm`, `keyscale`, `timesignature`, `vocal_language`.

Music is billed by the **generated** length: the requested `duration` is charged up front, and when
the model ends the track early the difference is credited as the job completes. So the
`composePrice()` quote is the most the job costs; the final amount is `jobPrice(result)` of the
finished job (and the `price` of the `job.completed` webhook).

---

## Resource: video

### `generate()` / `generatePrice()`

Text-to-video.

```ts
const job = await client.video.generate({
  prompt: string,
  model: string,
  width?: number,
  height?: number,
  steps?: number,
  seed?: number,
  frames?: number,
  fps?: number,
  negative_prompt?: string,
  guidance?: number,
  enhance_prompt?: boolean,      // needs a prompt-booster guide for the model
  webhook_url?: string,
  webhook_secret?: string,
});
```

`generatePrice()` takes what the quote endpoint takes: `model`, `width`, `height`, `frames`, `fps`,
`steps`, `guidance` (filled from the card exactly as for `generate()`). `prompt`, `seed` and
`negative_prompt` are still accepted (deprecated) but not sent; they do not change the price.

### `animate()` / `animatePrice()`

Image-to-video. Two input modes, pick one:

- **Keyframes**: `first_frame_image` and, on models that support it, `last_frame_image`.
- **Reference mode**: `ref_images` and/or `ref_videos`, optionally with `ref_audios`. Mutually
  exclusive with first/last frame; audio alone is not enough.

```ts
const job = await client.video.animate({
  prompt: string,
  model: string,
  first_frame_image?: FileInput,
  last_frame_image?: FileInput,
  ref_images?: FileInput[],
  ref_videos?: FileInput[],
  ref_audios?: FileInput[],
  width?: number, height?: number,
  frames?: number, fps?: number,
  steps?: number, seed?: number,
  negative_prompt?: string, guidance?: number,
  enhance_prompt?: boolean,
  webhook_url?: string, webhook_secret?: string,
});
```

List order binds files to prompt tags: `ref_images[0]` is `<Picture 1>`, `ref_videos[0]` is
`<Video 1>`, `ref_audios[0]` is `<Audio 1>` (`<Audio 2>` if the reference video has its own audio
track). Numbering is independent per type. How many references a model takes is on its card
(`max_ref_images`, `max_ref_videos`, `max_ref_audios`, `max_ref_files`); every file is sent and the
API checks the counts (a 422 states its limit). Throws `Error` for mixed modes, audio-only
references or no image source.

`animatePrice()`: `model`, `width`, `height`, `frames`, `fps`, `steps`, `guidance`, plus the
*counts* `ref_images_count`, `ref_videos_count`, `ref_audios_count` (reference images and videos
can raise the price; the API checks the counts).

### `generateFromAudio()` / `generateFromAudioPrice()`

Audio-to-video: `prompt`, `audio: FileInput` (MP3/WAV/OGG/FLAC), `model`, optional
`first_frame_image`, `last_frame_image`, `width`, `height`, `frames`, `fps`, `steps`, `seed`,
`negative_prompt`, `guidance`, webhook params. `generateFromAudioPrice()` takes the sizing
parameters.

### `describe()` / `describePrice()` / `getDescription()`

Timestamped index of what happens on screen (reads the picture, not the audio).

```ts
const job = await client.video.describe({
  model: string,                       // e.g. "Marlin_2B"
  video_url?: string,                  // exactly one of video_url / video_file
  video_file?: FileInput,
  preset?: string,                     // "fast" | "balanced" | "detail" (models with supports_presets)
  include_metadata?: boolean,          // URL sources only
  return_result_in_response?: boolean,
  webhook_url?: string, webhook_secret?: string,
});

const price = await client.video.describePrice({
  model: string,
  video_url?: string,
  video_file?: FileInput,
  duration_seconds?: number,
  platform?: string,                   // youtube | twitter | twitch | kick | tiktok | instagram; only with duration_seconds
  preset?: string,
  include_metadata?: boolean,
});

const description = await client.video.getDescription(result: JobResult | string); // VideoDescription
```

`VideoDescription` has `events`, `scenes` and `meta`. `getDescription()` uses the inline result
when present (or the raw JSON string you pass), else downloads `result_url` without the API key.

```ts
interface VideoEvent {
  start: number;                          // seconds
  end: number;                            // seconds
  description: string;
  merged?: boolean | number | null;       // boolean flag or count of merged events, as sent by the API
  edge_distance?: number | null;
}
```

### `upscale()` / `upscalePrice()`

```ts
await client.video.upscale({ video: FileInput, model: string, scale?: number, webhook_url?, webhook_secret? }): Promise<Job>
```

`scale` is the upscale factor. A model whose card has a `min_scale` / `max_scale` range requires it;
left unset, the card's default factor is sent, else the smallest of the range (the low end, or the
upper end when only that is listed). A model without a range has a fixed factor and gets no
`scale` (it refuses one: the API's 422). `upscalePrice()` takes `model` plus `video` **or**
`width` + `height` + `duration` (seconds), and fills `scale` the same way, so the quote is for the
factor the job will use.

To replace a character in a video, use `animate()` with the character as `ref_images` and the
source motion as `ref_videos`.

---

## Resource: transcription

### `create()` / `createPrice()`

One endpoint for URLs and file uploads, audio and video.

```ts
const job = await client.transcription.create({
  model: string,
  source_url?: string,                 // exactly one of source_url / source_file
  source_file?: FileInput,
  include_ts?: boolean,                // sent as true whenever ts_level or diarize is set
  ts_level?: string,                   // "segment" | "word" | "char" (per model card timestamp_levels)
  diarize?: boolean,                   // label speakers (models with supports_diarization)
  lang?: string,                       // ISO code; unset or "auto" = detect
  include_metadata?: boolean,          // URL sources only
  return_result_in_response?: boolean,
  webhook_url?: string,
  webhook_secret?: string,
});
```

`createPrice()` takes the same options plus `platform` and `duration_seconds` (quote without a
source). Pass the same `ts_level` / `diarize` / `lang` / `include_metadata` as the job, otherwise
the quote is lower than the charge.

### `transcribeSync()` / `transcribeSyncPrice()`

Fast transcription for short audio clips; use the regular (async) transcription, `create()`, for
longer audio. For voice notes, commands and short clips. The API sets the length and size limits
(see the [deAPI docs](https://docs.deapi.ai)); the SDK does not check them itself.

The transcript is in the HTTP response, with no job, polling or webhook. File uploads only (no
URLs). The language is detected (no `lang` parameter) and returned as `language`.

```ts
const result: SyncTranscription = await client.transcription.transcribeSync({
  source_file: FileInput,              // short clip; AAC, MP3, MP4/M4A, OGG, WAV, WebM, FLAC
  model?: string,                      // default SYNC_TRANSCRIPTION_MODEL ('FluidSpeechPro')
  include_ts?: boolean,                // sent as true whenever ts_level is set
  ts_level?: 'segment' | 'word',       // default 'segment'
}, options?: RequestCallOptions);

const quote: PriceResult = await client.transcription.transcribeSyncPrice({
  model?: string,                      // default SYNC_TRANSCRIPTION_MODEL
  source_file?: FileInput,             // exactly one of source_file / duration_seconds
  duration_seconds?: number,
});
```

```ts
interface SyncTranscription {
  request_id: string;
  transcription: string;
  duration: number | null;             // seconds of audio (the billing unit)
  language: string | null;             // detected, e.g. "en"
  price: number | null;                // USD charged
  ts_level: string | null;             // null without timestamps
  segments: TranscriptSegment[] | null; // null without timestamps; words is null at segment level
}
```

Errors (the usual classes, see [Errors](#errors)):

| Error | Cause |
|-------|-------|
| `ValidationError` with `errors.source_file` | Clip too long (the API's message states the limit), empty, unreadable, wrong type or too large; the message also points to `create()` |
| `NotFoundError` (404), or `ValidationError` with `errors.model` | Fast transcription is not available for this request |
| `InsufficientBalanceError` | Account out of credit |
| `RateLimitError` | Rate limited (shares the transcription limit); 429s are retried |

A 404 or a 422 on `model` means synchronous transcription is not available for that request.
`isSyncTranscriptionUnavailable(err)` returns `true` for both, so you can fall back to
`create()`. Like other uploads, the request is not resent after a timeout or a 5xx.

### `getTranscript()`

```ts
const transcript: Transcript = await client.transcription.getTranscript(result: JobResult, {
  outputFormat?: string,   // model card info.limits.output_format; "text" forces plain text
  altFormat?: string,      // pick a rendition from results_alt_formats, e.g. "txt"
});
```

Uses the inline `result` if present, otherwise downloads `result_url` with a plain GET that sends
**no** Authorization header.

**Two result formats**, decided by the model card:

| `info.limits.output_format` | Example model | Result |
|-----------------------------|---------------|--------|
| `"json"` | `WhisperLargeV3Ct2` | Always a JSON document: `text`, `language`, `segments` (`start`, `end`, `speaker`, `words`) |
| `null` | — | Plain text; timestamps inline (`[0:50 - 1:49] ...`) when requested |

`parseTranscript(raw, { outputFormat? })` does the parsing without a client and never throws (`raw`
is the result string or an already-decoded object).
`transcriptOutputFormat(modelCard)` reads the card field.

```ts
interface Transcript {
  text: string;
  format: 'json' | 'text';
  language: string | null;
  ts_level: string | null;
  diarization_available: boolean | null;
  segments: TranscriptSegment[];   // empty for format "text"
  raw: string;                     // untouched result string
}
interface TranscriptSegment { start; end; text; speaker; words }
interface TranscriptWord { word; start; end; speaker; score }
```

---

## Resource: chat

LLM chat on deAPI's OpenAI-compatible API (`config.oaiBaseUrl`, default `https://oai.deapi.ai/v1`),
authenticated with the same API key. Shapes follow OpenAI Chat Completions; unknown fields are
kept on responses and sent as given on requests.

### `chat.completions.create()`

```ts
const completion: ChatCompletion = await client.chat.completions.create({
  model: string,                       // e.g. "qwen3.8-flash", see chat.models()
  messages: ChatMessageParam[],        // system | developer | user | assistant | tool
  max_tokens?: number,
  max_completion_tokens?: number,
  temperature?: number,
  top_p?: number,
  stop?: string | string[],
  tools?: ChatFunctionTool[],
  tool_choice?: 'none' | 'auto' | 'required' | { type: 'function', function: { name } },
  parallel_tool_calls?: boolean,
  response_format?: { type: 'text' | 'json_object' } | { type: 'json_schema', json_schema },
  reasoning_effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max',
  stream?: false,
  // ...any other OpenAI parameter
}, options?: RequestCallOptions);

const stream: ChatCompletionStream = await client.chat.completions.create({ ...params, stream: true });
```

| Field | Meaning |
|-------|---------|
| `choices[i].message.content` | Answer text (`null` with tool calls) |
| `choices[i].message.reasoning_content` | Reasoning text, when the model returns it |
| `choices[i].message.reasoning_details` | Opaque reasoning blocks (some models); send them back in the next assistant message |
| `choices[i].message.tool_calls` | Function calls (`function.arguments` is a JSON string) |
| `usage.cost` | USD charged |

`ChatCompletionStream` is an async iterable of `ChatCompletionChunk` (`choices[i].delta` with
`content`, `reasoning_content`, `reasoning_details`, `tool_calls`), readable once. Unless you pass
`stream_options`, the SDK sends `{ include_usage: true }`, so the last chunk has empty `choices` and
`usage` (with `cost`). `stream.finalCompletion()` reads the rest and assembles a `ChatCompletion`;
`stream.abort()` closes the connection, as does leaving the loop early; `stream.response` has the
headers. An error event inside the stream throws `DeapiError`; a dropped connection throws
`NetworkError`. The stream uses only `fetch`, `ReadableStream` and `TextDecoder` (every runtime).

`createWithResponse(params)` (non-streaming) resolves to `{ data, response, cost }`, where `cost`
is the `X-DeAPI-Cost` header as a number (`undefined` when absent).

Timeouts: without a per-call `timeout`, chat waits `max(client timeout, CHAT_MIN_TIMEOUT_MS)`
(10 minutes); for a stream, that covers the wait for the response headers only.

Retries: chat requests are **never retried automatically**, not even after a 429: the API bills a
retried completion again (it ignores `Idempotency-Key`). Catch `RateLimitError` and wait
`err.retryAfter` seconds yourself if you want to retry.

API rules worth knowing (see the [deAPI docs](https://docs.deapi.ai)): `max_tokens` includes
reasoning tokens (a small cap with reasoning on can return empty content and
`finish_reason: "length"`); `n` must be 1; `logprobs` is rejected; images are most reliable as
base64 `data:` URLs; not every model accepts every `reasoning_effort` (400 lists the supported
ones).

Errors: the OpenAI-shaped body `{"error": {"message", "type", "code"}}` maps to the usual classes
(401 `AuthenticationError`, 402 `PaymentRequiredError`, 429 `RateLimitError`, 5xx `ServerError`);
`err.code` is `error.code`, else `error.type`.

### `chat.models()`

```ts
const models: ChatModel[] = await client.chat.models(options?);
```

`GET /models` on the OpenAI-compatible API, keeping the chat models (entries with `pricing`; media
models are listed there too, without it). Each has `id`, `context_length`,
`top_provider.max_completion_tokens`, `architecture.input_modalities`, `supported_parameters` and
`pricing` (`prompt`, `completion`, `input_cache_read`, `input_cache_write`: USD per token as decimal
strings). A model with a scheduled retirement also has `deprecation_date` (`YYYY-MM-DD`); once that
date passes, requests for it fail with `ModelRetiredError`.

The official `openai` package also works against `https://oai.deapi.ai/v1` with a deAPI key.

## Resource: web

Web search and page contents. Synchronous: results are in the response, with no job, polling or
webhook. Web search is in limited availability; accounts without access get a 404. The responses (and the price quotes) are bare JSON, without a `data` wrapper.

### `search()` / `searchPrice()`

```ts
const result: WebResult = await client.web.search({
  query: string,                       // natural language
  goal?: string,                       // what the results are for (ranking only)
  mode?: 'balanced' | 'quick',         // API default "balanced"; quick: no summary, no freshness_hours
  limit?: number,                      // API default 10
  only_domains?: string[],             // bare hostnames
  skip_domains?: string[],
  published_after?: string | Date,     // ISO 8601 (a Date is sent as toISOString())
  published_before?: string | Date,
  country?: string,                    // ISO 3166-1 alpha-2: a ranking preference, not a filter
  include?: {
    text?: boolean | { max_length?: number },
    excerpts?: boolean | { query?: string },
    summary?: boolean | { query?: string },   // balanced only, billed per result
    freshness_hours?: number,                  // 0 = fetch live; balanced only
  },
}, options?: RequestCallOptions);

const quote: PriceResult = await client.web.searchPrice(sameParams);
```

The price depends on `mode`, `limit` and `summary`.

### `contents()` / `contentsPrice()`

```ts
const result: WebResult = await client.web.contents({
  urls: string[],                      // http(s), no duplicates; results keep this order
  text?: boolean | { max_length?: number },
  excerpts?: boolean | { query?: string },
  summary?: boolean | { query?: string },
  freshness_hours?: number,            // 0 = fetch live
}, options?: RequestCallOptions);
```

At least one of `text`, `excerpts`, `summary` is required (checked before the request). Each result
has a `status` (`ok`, `not_found`, `target_error`, `timeout`, `blocked`, `unsupported_url`,
`unknown`); pages that are not `ok` carry only `url` and `status` and are not charged. The
`contentsPrice()` quote assumes every page can be read, so `cost` can be lower, never higher.

```ts
interface WebResult {
  request_id: string;                  // for your usage report and support; nothing to poll
  cost: number;                        // USD charged (0 when not charged)
  results: WebPage[];
}
interface WebPage {                     // fields a page does not have are left out, not null
  url: string;
  status?: string;                     // always set by contents()
  title?: string; published_at?: string; author?: string; image?: string; favicon?: string;
  text?: string; excerpts?: string[]; summary?: string;
}
```

Errors: 404 means web search is not available for the account (`isWebUnavailable(err)` returns
`true`; the error stays a `NotFoundError`). 422 `ValidationError` (`code`: `content_rejected`,
`insufficient_balance`, or a field error), 429 `RateLimitError` (`code`: `concurrency_limited`
when too many web calls run at once), 503 `ServerError` with `code` `capacity` (retry after
`Retry-After`), `timeout`, `unavailable` or `upstream_error`. A call that fails is not charged. A
429 is retried like any request; a 5xx or a timeout is not (a timed-out call may have completed).

## Resource: embeddings

```ts
const job = await client.embeddings.create({
  input: string | string[],
  model: string,
  return_result_in_response?: boolean,
  webhook_url?: string, webhook_secret?: string,
});
```

`createPrice()`: `input`, `model`, `return_result_in_response`.

---

## Resource: ocr

```ts
const job = await client.ocr.extract({
  image: FileInput,
  model: string,
  language?: string,
  format?: string,
  return_result_in_response?: boolean,
  webhook_url?: string, webhook_secret?: string,
});
```

`extractPrice()`: `model`, `image` **or** `width` + `height`, optional `language`.

---

## Resource: prompts

Prompt methods resolve to their result **immediately** (no polling).

### `enhance()` / `enhancePrice()`

```ts
const result = await client.prompts.enhance({
  prompt: string,              // min 3 characters
  type: string,
  model_slug: string,
  negative_prompt?: string,
  image?: FileInput,           // required for images.edits and videos.animations
}); // EnhancePromptResult: { prompt, negative_prompt }
```

`type` is one of `images.generations`, `images.edits`, `videos.generations`, `videos.animations`,
`audio.speech`, `audio.music` (`images.edits` and `videos.animations` also need `image`). Other
inference types have no prompt booster and are rejected with 422. `enhancePrice()` takes the same
parameters.

---

## Resource: models

```ts
const response: ModelsResponse = await client.models.list({
  limit?: number,              // page size (default 50, server cap 50)
  page?: number,               // default 1
  per_page?: number,           // deprecated alias for limit (logs a warning)
  inference_types?: string[],  // e.g. ["txt2img", "img2img"]
  tags?: string[],             // e.g. ["new", "beta"]
  sort?: string,               // id | name | created_at | updated_at, "-" prefix = descending
});

const models: ModelInfo[] = await client.models.listAll({ inference_types?, tags?, sort? });
const model = await client.models.get(slug: string); // ModelInfo | undefined

// From the client's model cache (the catalogue used for model-card defaults): no request while fresh
const cached: ModelInfo[] = await client.models.cachedList({ signal? });
const one = await client.models.cachedGet(slug: string, { signal? }); // ModelInfo | undefined
```

`cachedList()` / `cachedGet()` read the catalogue the client keeps for model-card defaults (or the
one in its shared `modelCache`), fetched on first use and refreshed after the cache's `ttl`. A slug
missing from a catalogue older than `missCooldown` fetches it again once. They throw the fetch error
(a fresh copy per call, without its `cause`) when no catalogue could be loaded; a stale catalogue is
returned when a refresh fails. Treat the models as read-only.

### `ModelCardCache`

```ts
const cards = new ModelCardCache({
  ttl?: number,            // ms a catalogue is used before it is fetched again (default 300 000)
  missCooldown?: number,   // a missing slug refetches a catalogue at least this old (default 30 000)
  retryCooldown?: number,  // ms before a failed fetch is tried again (default 60 000)
  maxEntries?: number,     // catalogues kept, least recently used evicted first (default 1000)
  maxUnconfirmed?: number, // keys whose catalogue has not loaded yet, kept apart (default 256)
});
const client = new DeapiClient({ apiKey: userKey, modelCache: cards, modelCacheKey?: accountId });
cards.size;    // catalogues loaded
cards.clear(); // forget them all
```

Shared by many clients (e.g. one client per user on a server), it fetches each account's catalogue
once. One catalogue per API key and `baseUrl`, or per `modelCacheKey` when given (derive it only from
an authenticated identity: clients with the same one share the catalogue and its fetch-failure
state). Keys are stored as an HMAC under a random secret of the cache, never as given, so it needs
WebCrypto (`globalThis.crypto.subtle`). One fetch per key runs at a time.

`ModelInfo` has `name`, `slug`, `inference_types`, `status`, `tags`, `info` (with `limits`,
`features`, `defaults`), `loras`, `languages`, plus computed getters `limits`, `features` and
`defaults` (each `{}` when absent).

---

## Resource: jobs

Resume or inspect a job by id, for example after a `JobTimeoutError`.

```ts
const job = client.jobs.get(requestId);           // Job handle, no HTTP request (an id of letters, digits, - and _)
const result = await client.jobs.status(requestId); // poll once -> JobResult
const final = await client.jobs.get(requestId).wait();
```

---

## Resource: account

**Every call needs an ADMIN key**; an API key gets 403 `insufficient_permissions`
(`InsufficientPermissionsError`).

| Method | Resolves to | Endpoint |
|--------|-------------|----------|
| `account.get()` | `Account` (`balance`, `currency`, `auto_top_up`) | `GET /account` |
| `account.balance()` | `Balance` | `GET /account/balance` |
| `account.usage({ from?, to?, group_by? })` | `UsageReport` | `GET /account/usage` |
| `account.payments({ limit?, page?, per_page? })` | `PaymentsPage` | `GET /account/payments` |

`group_by` is `day`, `hour`, `key`, `type` or `model`. `from` / `to` accept ISO strings or `Date`.
`limit` defaults to 50 (max 100); `per_page` is an alias. Extra keys are sent as additional query
parameters.

---

## Resource: keys

`current()` and `currentUsage()` work with any key; everything else needs an ADMIN key.

| Method | Resolves to |
|--------|-------------|
| `keys.current()` | `ApiKey` (the calling key) |
| `keys.currentUsage({ from?, to?, group_by? })` | `UsageReport` (`group_by`: day, hour, type, model) |
| `keys.list({ limit?, page?, per_page? })` | `ApiKeysPage` |
| `keys.get(keyId)` | `ApiKey` |
| `keys.usage(keyId, { from?, to?, group_by? })` | `UsageReport` |
| `keys.create({ name, expires_at?, limit?, reset_interval?, ip_whitelist?, role? })` | `ApiKeyCreated` |
| `keys.update(keyId, { active?, expires_at?, limit?, reset_interval?, ip_whitelist? })` | `ApiKey` |
| `keys.delete(keyId)` | `void` |

`keyId` is a `number` or `string`.

- `create()` makes an API-role key. `reset_interval`: `none` (default), `daily`, `weekly`,
  `monthly`. `limit` is the spend cap (omit for unlimited). `ip_whitelist` holds at most 20
  entries. The returned `secret` is shown **once**; store it immediately.
- `update()` sends only the fields you pass; pass `null` to clear `expires_at` / `limit`.
  `active: false` disables the key (status `revoked`), `active: true` re-enables it.
- Creating beyond the account's cap throws `ActiveKeyLimitReachedError`.
- `list()` returns the account's API-role keys only; ADMIN keys (managed in the dashboard) are not
  listed.

---

## Job polling

### `Job`

```ts
class Job {
  readonly requestId: string;

  status(options?: { signal?: AbortSignal }): Promise<JobResult>; // poll once
  wait(options?: WaitOptions): Promise<JobResult>;  // throws JobTimeoutError (has .requestId) on timeout
  isDone(): Promise<boolean>;                        // each makes an HTTP request
  isError(): Promise<boolean>;
  toJSON(): { request_id: string };
}

interface WaitOptions {
  pollInterval?: number;     // first delay between polls in ms (default 1000)
  maxWait?: number;          // give up after this many ms (default 300 000)
  backoffFactor?: number;    // interval multiplier after each poll (default 1.5)
  maxInterval?: number;      // interval cap in ms (default 10 000)
  onStatus?: (result: JobResult) => void; // every polled status
  signal?: AbortSignal;      // stop waiting (rejects with the abort reason)
}
```

`wait()` resolves when the job is `done` **or** `error`; a failed job is not thrown, check
`result.status`. A timeout or abort does not cancel the job on the server: resume with
`client.jobs.get(requestId).wait()`.

---

## Result downloads

Download a finished job's file (`result.result_url`, or a URL from `result.results_alt_formats`).
Not part of the Python SDK.

| Method | Returns |
|--------|---------|
| `client.download(url, options?)` | `Promise<DownloadResult>`: `{ data: Uint8Array; contentType: string \| null; size: number }` |
| `client.downloadText(url, options?)` | `Promise<string>` |
| `client.downloadStream(url, options?)` | `Promise<Response>` with the body unread |

`url` is a `string` or `URL`; only `http:` / `https:` are accepted (`TypeError` otherwise, before
any request). `options` is `{ timeout?, signal? }` (`RequestCallOptions`); `downloadStream` also
takes `headers?: Record<string, string>`, restricted to `DOWNLOAD_STREAM_HEADERS` (`Range`,
`If-Range`, `If-None-Match`, `If-Modified-Since`, case-insensitive; anything else throws
`TypeError`).

Rules:

- A plain `GET` through the client's `fetch`, redirects followed. Neither the `Authorization`
  header nor `defaultHeaders` is sent: the API key never reaches a storage host.
- HTTP >= 400 throws `DeapiError` with `statusCode` and the response `headers` (never an
  API-key error such as `AuthenticationError`). `206` and `304` are not errors (`downloadStream`).
- Transport failures and timeouts throw `NetworkError`; downloads are not retried. A caller abort
  rejects with the signal's reason.
- `download` / `downloadText`: the timeout covers the whole transfer. `downloadStream`: the timeout
  covers the wait for the response headers only; `signal` keeps controlling the body.

`checkDownloadUrl(url)` validates a URL by the same rule and returns it normalised.

---

## Realtime (WebSocket)

Live job status over one WebSocket connection.

### `client.realtime()`

```ts
const rt: Realtime = client.realtime(clientId?: string | number, { // or client.realtime({ ... })
  wsUrl?: string,              // falls back to DEAPI_WS_URL, then discovery, then the production server (404 only)
  appKey?: string,             // falls back to DEAPI_WS_APP_KEY, then discovery, then the production app key (404 only)
  connectTimeout?: number,     // ms (default 30 000)
  WebSocket?: WebSocketConstructor, // default globalThis.WebSocket; pass the `ws` package on Node 20
  authUrl?: string,            // falls back to DEAPI_WS_AUTH_URL, then the discovered auth_endpoint, then "{baseUrl}/broadcasting/auth"
  onStateChange?: (change: RealtimeStateChange) => unknown, // every state transition; may be async
});
```

Every setting is optional. Per field the precedence is: explicit argument, then the environment
variable (`DEAPI_CLIENT_ID`, `DEAPI_WS_URL`, `DEAPI_WS_APP_KEY`; blank counts as unset; never read
in a browser), then the value from `GET /websocket` (`client.websocketConfig()`, below). When
`clientId`, `wsUrl` and `appKey` are all set, no extra request is made. Otherwise the SDK fetches
the parameters **once, in `connect()`** (creating the session does no I/O), fills only the missing
fields and keeps the result for reconnects. The client (and clients made from it with
`withOptions()` for the same key and base URL) reuses the response for its other sessions for
5 minutes; concurrent `connect()` calls share one request, a failed request is not cached, and
`close()` stops waiting for it. `client.websocketConfig()` always makes a fresh request. When the Client ID itself was discovered, the server's `channel` is used.

`clientId` is the "Client ID" from the dashboard, an opaque string; servers handling many users
should pass it per user. Until `connect()`, `rt.clientId` is `undefined` if it was neither passed nor
set in the environment. A failed discovery request throws the normal API error (for example
`AuthenticationError`) and leaves the session `idle`, so `connect()` can be retried; a malformed
response, an unsupported `connection.protocol` or an unexpected `event` throws `RealtimeError`.
A discovered Client ID is redacted from error messages like an explicit one.

**When discovery is not available.** If `GET /websocket` answers **404**, `connect()` does not
fail: with the production `baseUrl` it uses the
built-in production WebSocket server and public app key for whatever is missing, and the channel
`private-client.{clientId}` authorized at `{baseUrl}/broadcasting/auth`. The Client ID has no
default, so pass `clientId` or set `DEAPI_CLIENT_ID`; without it (or, for a non-production
`baseUrl`, without `wsUrl` and `appKey`) `connect()` throws `RealtimeError` (`statusCode` 404, the
`NotFoundError` as `cause`) naming the missing settings, and the session stays `idle`.
`client.websocketConfig()` itself still throws `NotFoundError` there.

`authUrl` overrides the channel authorization endpoint (it also wins over a discovered
`auth_endpoint`). It must be an absolute `http://` or `https://` URL (validated when the session is
created; the value is not echoed in the error).
**It receives your API key** as `Authorization: Bearer ...` (plus the client's `defaultHeaders`) on
every connect and reconnect, so point it only at a server you trust, such as your own proxy in
front of the deAPI API. No other request of the session goes there.

A **discovered** `auth_endpoint` is used only when it is on the API's own origin (scheme, host and
port of `baseUrl`, so `https://` unless the API itself is `http://`, e.g. a local development API).
Any other is ignored with a warning (the value is not echoed) and `{baseUrl}/broadcasting/auth` is
used, so the API key never goes to another origin. Pass `authUrl` to choose the endpoint
explicitly; explicit values are not restricted.

`onStateChange` is called on every transition, including `reconnecting -> connected`. It may be
async (it is not awaited); a callback that throws or rejects is logged with `logger.warn` and
otherwise ignored.

```ts
type RealtimeState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'failed';

interface RealtimeStateChange {
  state: RealtimeState;
  previous: RealtimeState;
  error?: Error;   // on reconnecting / failed (and a transient error while connecting is in lastError)
}
```

| State | Meaning |
|-------|---------|
| `idle` | created, `connect()` not called yet |
| `connecting` | `connect()` is opening the first connection (transient failures are retried until `connectTimeout`) |
| `connected` | the channel subscription is live |
| `reconnecting` | the connection was lost after being connected; reconnecting with backoff |
| `closed` | `close()` was called (terminal; `connect()` then throws) |
| `failed` | stopped for good: refused authorization, a 4000-4099 close code, or a `connect()` timeout (terminal; stays `failed` after `close()`) |

### `client.websocketConfig()`

```ts
const cfg: WebSocketConfig = await client.websocketConfig(options?: RequestCallOptions);
cfg.client_id                            // UUID string of the account's channel owner
cfg.channel                              // "private-client.<client_id>"
cfg.event                                // "request.status.updated"
cfg.auth_endpoint                        // URL that authorizes the private channel, or null
cfg.connection.url                       // "wss://host" (port only when non-default); computed by the SDK
```

`GET /websocket` works with any API key and returns no secrets. It throws `RealtimeError` when the
response is unusable (the same checks `connect()` applies) and the usual API errors when the request
fails. `parseWebSocketConfig(body)` validates a body you fetched yourself. See `WebSocketConfig`
under [Types](#types).

### `Realtime`

```ts
class Realtime {
  readonly clientId: string | undefined; // undefined until connect() when it is discovered
  readonly connected: boolean;         // is the socket currently up (state === 'connected')
  readonly state: RealtimeState;       // see the table above
  readonly lastError: Error | undefined; // most recent error: the fatal one once failed, else the last transient one (kept after recovery)
  connect(): Promise<this>;            // discover missing settings (once), open the socket, subscribe
  close(): Promise<void>;              // idempotent; cancels a pending discovery; pending wait() calls and events() iterators stop
  [Symbol.asyncDispose](): Promise<void>;
  wait(job: Job | string, options?: {
    onProgress?: (event: JobStatusEvent) => unknown, // may be async; it is awaited
    maxWait?: number,                  // ms (default 300 000)
    pollInterval?: number,             // ms between HTTP checks (default 10 000)
    signal?: AbortSignal,              // stop waiting (the job keeps running)
  }): Promise<JobResult>;              // throws JobTimeoutError (has .requestId) after maxWait
  events(options?: { signal?: AbortSignal }): AsyncGenerator<JobStatusEvent>; // all status events on the channel; ends when closed
}
```

`client.close()` closes every session the client opened. With TypeScript 5.2+:

```ts
await using rt = await client.realtime().connect();
```

`wait()` accepts a `Job` or a request id:

- WebSocket events drive progress and completion. On `done` the SDK fetches the final `JobResult`
  over HTTP (fresh signed `result_url`, all fields).
- Failed jobs are **usually not** announced over WebSocket. `wait()` checks the job status over HTTP
  right away, every `pollInterval`, and right after every reconnect. A failed job resolves with
  `status === 'error'`, exactly like `Job.wait()`; it is not thrown.
- Open the connection **before** submitting jobs so no event is missed. A job that finished earlier
  is still returned thanks to the immediate check.

The connection reconnects automatically with exponential backoff and re-subscribes. Events sent
while disconnected are lost; `wait()` compensates with the HTTP check after reconnecting. Fatal
failures (channel authorization refused, a "do not reconnect" close code) throw `RealtimeError`.
Error messages exposed through `connect()`, `lastError` and `onStateChange` never contain the API key
or the client ID: a channel name echoed by the server reads `private-client.***`.

---

## Types

```ts
interface JobResult {
  status: 'pending' | 'processing' | 'done' | 'error'; // "failed" is read as "error"; other values kept as is
  preview?: string | null;
  result_url?: string | null;
  results_alt_formats?: Record<string, unknown> | null; // { jpg: '...', webp: '...' }
  result?: string | null;                 // inline result (return_result_in_response: true)
  progress?: number | null;               // 0-100; null when the response has none
  error_code?: string | null;             // on failure: WORKER_TIMEOUT | WORKER_ERROR | PROCESSING_ERROR
  error_reason?: string | null;
  retryable?: boolean | null;
  refunded?: boolean | null;
  failed_at?: string | null;
  price?: Record<string, unknown> | number | null; // cost once terminal, e.g. { amount: 0.01, is_estimated: false }; read with jobPrice()
  metadata?: Record<string, unknown> | null;
  prompt_boosted?: boolean | null;
  prompt_boost?: PromptBoost | null;
}

interface JobStatusEvent {               // realtime status event
  request_id: string;
  status: string;                         // "processing" (repeated with growing progress) | "done"
  progress?: number | null;               // 0-100
  preview?: string | null;                // base64 data URI preview (image jobs)
  result_url?: string | null;             // only on "done"; signed, expires
}

interface PriceResult {
  price?: number | null;                  // absent when estimate_basis is "unavailable"
  is_estimated?: boolean | null;
  estimate_basis?: string | null;         // request_params | model_history | model_default | unavailable
}
interface Balance { balance: number }

interface WebSocketConnection {          // GET /websocket -> connection
  protocol: string;                       // "pusher"
  key: string;                            // public application key (not a secret)
  host: string;
  port: number;
  tls: boolean;
  url: string;                            // computed: "wss://host" / "ws://host[:port]"
}
interface WebSocketConfig {              // GET /websocket
  client_id: string;
  channel: string;                        // "private-client.<client_id>"
  event: string;                          // "request.status.updated"
  auth_endpoint: string | null;
  connection: WebSocketConnection;
}
interface ModelsResponse { data: ModelInfo[]; links; meta } // meta.current_page, last_page, per_page, total
interface EnhancePromptResult { prompt: string; negative_prompt?: string | null }
```

`jobPrice(result)` normalizes `JobResult.price` to `{ amount, is_estimated }` (`is_estimated` is
`null` when the API does not say), or `undefined` while the job runs. It is the amount to account
with: price quotes are made before the job runs, and some jobs are billed by what they produced
(text-to-music by the generated length); a refunded job reports 0.

Every response type also has an index signature: fields the SDK does not know yet are kept.

Account and key types: `Account`, `AutoTopUp`, `Payment`, `PaymentsPage`, `UsageReport`
(`totals`, `groups`), `ApiKey` (never contains the secret), `ApiKeyCreated` (adds `secret`),
`ApiKeysPage`. Video: `VideoDescription`, `VideoEvent`. All are exported from the package root.

```ts
const JobStatus = { PENDING: 'pending', PROCESSING: 'processing', DONE: 'done', ERROR: 'error' } as const;
const InferenceType = { TXT2IMG: 'txt2img', IMG2IMG: 'img2img', TXT2AUDIO: 'txt2audio', ... } as const;
```

`JobStatus` and `InferenceType` are both a value (the constants) and a type (the union of values).

---

## Errors

Import everything from the package root: `import { ... } from '@deapi/sdk'`.

```
DeapiError                              // .message  .detail  .statusCode  .body  .code  .cause
├── AuthenticationError                 // 401  missing_key | invalid_key | key_expired | key_revoked
├── PaymentRequiredError                // 402
│   └── KeyLimitExceededError           // 402  key_limit_exceeded - the KEY's spend limit
├── PermissionDeniedError               // 403  unknown code
│   ├── IpNotAllowedError               // 403  ip_not_allowed
│   ├── InsufficientPermissionsError    // 403  insufficient_permissions
│   └── AccountSuspendedError           // 403  without a code
├── NotFoundError                       // 404
├── ModelRetiredError                   // 410  model_retired; .retiredAt  .replacement (nothing charged)
├── PayloadTooLargeError                // 413
├── ValidationError                     // 422  .errors
│   ├── InsufficientBalanceError        // 422  insufficient_balance - the ACCOUNT is out of credit
│   └── ActiveKeyLimitReachedError      // 422  active_key_limit_reached
├── RateLimitError                      // 429  .retryAfter  .limitType
├── ServerError                         // 5xx
├── NetworkError                        // connection failure / timeout; .neverSent
├── RealtimeError                       // fatal WebSocket connection / subscription failure; .closeCode
├── InvalidSignatureError               // webhook signature / timestamp check failed
└── JobTimeoutError                     // polling exceeded maxWait; .requestId
```

| Property | Meaning |
|----------|---------|
| `code` | Machine-readable code from the API body (`undefined` if absent) |
| `statusCode` | HTTP status (`undefined` for `NetworkError` / `JobTimeoutError`) |
| `message` | Human-readable message (cut to 2000 characters when built from a response body) |
| `detail` | `message` followed by every field error the API listed: `message [field: error; field: error]` (the API's 422 message names only the first); `formatErrorDetail(message, errors)` builds the same text |
| `body` | Parsed response body, if any |
| `name` | The class name, e.g. `"RateLimitError"` |

Specific properties:

```ts
class ValidationError extends DeapiError {
  readonly errors: Record<string, string[]>;   // { field: ['message', ...] }
}

class KeyLimitExceededError extends PaymentRequiredError {
  readonly limit: number | undefined;
  readonly used: number | undefined;
  readonly remaining: number | undefined;
  readonly resetsAt: string | undefined;       // ISO datetime
}

class ModelRetiredError extends DeapiError {
  readonly retiredAt: string | undefined;      // "YYYY-MM-DD"
  readonly replacement: string | null;         // active model to use instead, or null
}

class RateLimitError extends DeapiError {
  readonly retryAfter: number;                 // seconds (Retry-After header), 0 when absent
  readonly limitType: string;                  // X-RateLimit-Type, e.g. "minute" or "daily"
}

class NetworkError extends DeapiError {
  readonly neverSent: boolean;                 // the connection was never established
}

class JobTimeoutError extends DeapiError {
  readonly requestId: string | undefined;      // resume: client.jobs.get(requestId).wait()
}

class RealtimeError extends DeapiError {
  readonly closeCode: number | undefined;      // WebSocket close code, when caused by one
}
```

`RealtimeError` covers fatal realtime failures, such as the channel authorization being refused (a
`clientId` that does not belong to this API key) or the server refusing the connection. HTTP
authentication failures during the channel authorization surface as the usual
`AuthenticationError` / `PermissionDeniedError`.

`ModelRetiredError` (410, code `model_retired`): the request named a retired model; nothing was
created or charged, and the message is the server's. Any other 410 is a plain `DeapiError`.

`KeyLimitExceededError` (402) is the **key's** spend limit; `InsufficientBalanceError` (422) means
the **account** has no credit. They need different fixes (raise the key's limit vs. top up).

`isWebUnavailable(err)` tells whether an error from `client.web` means web search is not available
for the account (a 404). Errors from other methods never match.

`isSyncTranscriptionUnavailable(err)` tells whether an error from `transcribeSync()` /
`transcribeSyncPrice()` means fast (synchronous) transcription is not available for the account
(a 404, or a 422 on `model`). Errors from other methods never match.

`instanceof` follows the hierarchy: test subclasses first. Catch `PermissionDeniedError` to handle
every 403 and `ValidationError` to handle every 422.

Local argument errors (bare string as a file, `image` with `images`, invalid webhook params, mixed
video input modes) throw `Error` / `TypeError` before any request. A caller's aborted `signal`
rejects with the abort reason.

### Retry policy

Up to `maxRetries` attempts with exponential backoff (1 s, 2 s, 4 s, ... capped at 8 s). A 429
waits for `Retry-After` (at least 1 s) when that is at most `maxRetryAfter`; a longer one is thrown
at once as `RateLimitError` (`retryAfter` holds the server's value). `postRateLimitRetries` caps the
429 resends of a POST, PUT, PATCH or DELETE (default: `maxRetries`; `0` throws the first 429).

| Request | Retried on |
|---------|-----------|
| `GET` (job status, models, account, keys) | 429, 5xx, network errors |
| Every other method: job-creating `POST` (price quotes are POSTs too), `PATCH`, `DELETE` | 429, or when the connection was never established |

Non-idempotent requests are **never** retried after a timeout or a 5xx, because the server may
already have accepted (and billed) the job. After a `NetworkError` / `ServerError` on submission,
check your jobs before resubmitting.

---

## Webhook utilities

```ts
import {
  verifySignature, constructEvent,                 // sync: Node.js crypto (Node.js 20.16+, Bun, Deno)
  verifySignatureAsync, constructEventAsync,       // async: WebCrypto, every runtime
  InvalidSignatureError,
} from '@deapi/sdk';
```

HMAC-SHA256 with a constant-time comparison. The `...Async` variants take the same options, return
a `Promise` (`Promise<void>` / `Promise<WebhookEvent>`) and run everywhere (Node.js, Deno, Bun,
Cloudflare Workers, Next.js edge, browsers). The sync variants (Python SDK parity) load Node.js's
`crypto` at run time (`process.getBuiltinModule`); where it is unavailable they throw an `Error`
that points to the async variants.

### `verifySignature()`

Verify a webhook's signature; throws `InvalidSignatureError` on failure.

```ts
verifySignature({
  payload: string | Uint8Array | ArrayBuffer, // raw request body (Buffer works)
  signature: string,             // X-DeAPI-Signature header ("sha256=<hex>")
  timestamp: string,             // X-DeAPI-Timestamp header (unix seconds)
  secret: string,                // the webhook_secret you passed when creating the job
  tolerance?: number,            // max age in ms (default 300 000; 0 disables the age check)
}): void
```

### `constructEvent()`

Verify and parse into a `WebhookEvent`. Same parameters as `verifySignature()`.

```ts
interface WebhookEvent {
  event: string;                 // "job.completed" | "job.processing" | "job.failed"
  delivery_id: string;
  timestamp: string;
  data: WebhookEventData;
  readonly type: string;         // alias for event (non-enumerable)
}

interface JobPrice {
  amount: number;
  is_estimated: boolean;         // job.completed may report an estimate first
}

interface WebhookEventData {     // unknown extra fields are kept
  job_request_id: string;
  status: string;                // "processing" | "done" | "error"
  previous_status?: string | null;
  job_type?: string | null;
  started_at?: string | null;          // job.processing
  completed_at?: string | null;        // job.completed
  result_url?: string | null;          // job.completed
  processing_time_ms?: number | null;  // job.completed
  price?: JobPrice | null;             // job.completed (may be an estimate), job.failed (final; 0 when refunded)
  failed_at?: string | null;           // job.failed
  error_code?: string | null;          // job.failed: WORKER_TIMEOUT | WORKER_ERROR | PROCESSING_ERROR
  error_reason?: string | null;        // job.failed: open list, e.g. SOURCE_PRIVATE, TIMEOUT
  retryable?: boolean | null;          // job.failed: resubmitting the same request could succeed
  refunded?: boolean | null;           // job.failed: the upfront charge was returned (final: refunds precede job.failed)
}
```

`constructEvent()` rejects bad signatures and timestamps outside `tolerance`, but an identical
delivery replayed within that window still verifies. Deduplicate on `event.delivery_id` (e.g.
store it with a TTL longer than `tolerance`) so a retried or replayed delivery is processed once.

---

## Files

```ts
type BinaryData = Blob | Uint8Array | ArrayBuffer;
interface FileData { data: BinaryData; filename?: string; contentType?: string }
type FileInput = BinaryData | FileData;

fileFromPath(path: string, options?: { filename?: string; contentType?: string }): Promise<FileData>
guessContentType(filename: string): string   // by extension, "application/octet-stream" when unknown
```

`fileFromPath()` (Node.js 20.16+, Bun, Deno; it throws in browsers and edge workers, pass a `File`
/ `Blob` there) reads a local file and guesses its content type; it is the explicit way
to upload from disk. A `File` keeps its own name and type. Bytes without a name are sent as
`<param>.bin` / `application/octet-stream`; wrap them as `{ data, filename }` so the API sees the
real type. A bare `string` throws `TypeError`.

---

## Low-level HTTP

### `client.request()`

```ts
const body = await client.request<T>(method: string, path: string, {
  json?: unknown,                       // JSON body
  data?: Record<string, FormValue>,     // form fields (urlencoded; multipart with files)
  files?: RequestFiles,                 // { field: part } or [field, part][] (repeat a field for name[])
  params?: Record<string, QueryValue>,  // query string
  timeout?: number, signal?: AbortSignal,
}?): Promise<T>;
```

A raw request to any endpoint (for endpoints the SDK has no typed method for yet), with the typed
methods' auth, error mapping and retry policy. `path` is relative to the API prefix
(`'images/generations'`); a full or scheme-relative URL, a `.` / `..` segment (also as `..;x` or
percent-encoded), a backslash, a control character, a query or a fragment throws `Error` before
anything is sent, so the API key only goes to `baseUrl`. `method` is GET, POST, PUT, PATCH, DELETE,
HEAD or OPTIONS (`Error` otherwise). Returns the parsed JSON body as is (`{}` when empty). Errors of
the synchronous transcription and web endpoints are recognised by `isSyncTranscriptionUnavailable()`
/ `isWebUnavailable()`. A file part's `contentType` with a line break or another control character
throws `Error`.

Helpers for such requests: `formBool(value)` (`'1'` / `'0'`, the multipart boolean the API
accepts) and `webhookFields(url, secret)` (the checked webhook fields of a job).

### `client.http`

`client.http` is the `HttpClient` every resource uses: auth headers, error mapping and the retry
policy above. It also accepts absolute URLs, so give it only paths and URLs you trust; prefer
`client.request()` for paths that come from elsewhere.

```ts
client.http.url(path: string): string                  // `${baseUrl}/api/v2/${path}`
client.http.get<T>(url, { params?, headers?, signal? }): Promise<T>
client.http.post<T>(url, { json? | data? + files?, params?, headers?, signal? }): Promise<T>
client.http.patch<T>(url, { json?, headers?, signal? }): Promise<T>
client.http.delete<T>(url, { params?, headers?, signal? }): Promise<T>
client.http.request<T>(method, url, options): Promise<T>
```

- `json` sends a JSON body; `data` (fields) and `files` (`{ field: FileInput }` or
  `[field, FileInput][]` to repeat a field such as `images[]`) send multipart. Not both.
- Resolves to the parsed JSON body (`{}` for an empty 2xx). Errors are the typed errors above.
- `parseRetryAfter(header)` parses a `Retry-After` value (seconds or HTTP date) into seconds.

---

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `DEAPI_API_KEY` | *(required)* | API key, `sk-dp-<id>-<secret>` |
| `DEAPI_BASE_URL` | `https://api.deapi.ai` | API base URL |
| `DEAPI_OAI_BASE_URL` | `https://oai.deapi.ai/v1` | OpenAI-compatible API base URL (`client.chat`) |
| `DEAPI_API_VERSION` | `v2` | API version (only `v2` is accepted) |
| `DEAPI_FILL_MODEL_DEFAULTS` | on | `0` / `false` / `no` / `off` stops the SDK filling unset parameters from model-card defaults |
| `DEAPI_CLIENT_ID` | *(discovered; required where discovery answers 404)* | Client ID for `client.realtime()` when `clientId` is not passed |
| `DEAPI_WS_URL` | *(discovered, else the production server)* | WebSocket URL override for `client.realtime()` |
| `DEAPI_WS_APP_KEY` | *(discovered, else the production app key)* | WebSocket app key override for `client.realtime()` |
| `DEAPI_WS_AUTH_URL` | *(discovered, else `{baseUrl}/broadcasting/auth`)* | Channel authorization endpoint for `client.realtime()` (receives the API key) |

Unset realtime values are fetched from `GET /websocket` at connect time.

Explicit constructor options always win over the environment. In a browser or web worker no
environment variable is read.
