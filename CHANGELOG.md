# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.3] - 2026-12-01

### Changed

- Synchronous (fast) transcription is now available to all accounts; the limited-availability notes
  were removed. Error handling for a 404 / 422 on `model` is unchanged:
  `isSyncTranscriptionUnavailable(err)` still recognises both, and the hint added to the error
  message now says fast transcription "is not available for this request".
- Development tooling updated to TypeScript 7, vitest 5 and tsup 9. Building and testing the SDK
  now needs Node.js 22.18 or newer. The published package is unaffected: it still has zero runtime
  dependencies and supports Node.js 20.16+, and CI runs the built files on Node.js 20.

## [0.1.2] - 2026-11-30

### Fixed

- The release workflow publishes the packed tarball by an explicit `./` path. npm read
  `release/<name>.tgz` as a GitHub repository shorthand, so 0.1.1 was tagged but never reached npm.
  0.1.2 is the first version published from GitHub Actions with provenance; the package itself
  is unchanged since 0.1.0.

## [0.1.1] - 2026-11-30

### Changed

- Releases are published from GitHub Actions through npm trusted publishing (OIDC), with a
  provenance statement for every version. No npm token is stored anywhere.

## [0.1.0] - 2026-11-30

Initial release: a TypeScript / Node.js port of the official deAPI Python SDK, at feature parity
with Python SDK 0.6.1 (deAPI API v2).

### Added

- `client.web`: web search (`search()`, `searchPrice()`) and page contents (`contents()`,
  `contentsPrice()`), synchronous with typed results (`WebResult`, `WebPage`) and the USD `cost`.
  Web search is in limited availability; accounts without access get a 404. `isWebUnavailable(err)` recognises that 404.
- Webhook docs and types: a failed job is refunded before `job.failed` is sent, so that event's
  `refunded` and `price` are final (no job status call needed).
- `jobPrice(result)`: the final cost of a finished job (`{ amount, is_estimated }`). Text-to-music
  is billed by the generated length, so its `composePrice()` quote (for the requested `duration`)
  is an upper bound; the docs now say so.
- `ModelRetiredError` (HTTP 410, code `model_retired`): a request that names a retired model fails
  with the server's message, `retiredAt` and `replacement` (the model to use instead, or `null`).
- `client.chat`: LLM chat through deAPI's OpenAI-compatible API (`oaiBaseUrl`, default
  `https://oai.deapi.ai/v1`, env `DEAPI_OAI_BASE_URL`; same API key).
  `chat.completions.create()` returns a typed `ChatCompletion` (with `reasoning_content`,
  `reasoning_details` and `usage.cost`) or, with `stream: true`, a `ChatCompletionStream` (async
  iterable of chunks, `finalCompletion()`, `abort()`), which works in every supported runtime.
  `createWithResponse()` also returns the `X-DeAPI-Cost` header. `chat.models()` lists the chat
  models with their per-token pricing. OpenAI-shaped error bodies map to the usual error classes. Chat requests are never retried
  automatically (a retried completion is billed again).
- `client.http.requestStream()`: a request with the usual retries and error mapping whose response
  body is left unread for streaming; `retry: false` request option disables automatic retries.
- `client.transcription.transcribeSync()` and `transcribeSyncPrice()`: fast transcription for
  short audio clips, with the transcript, detected language, duration, price and optional segment
  or word timestamps in the response (`SyncTranscription`). Longer audio goes to the regular
  `create()`; a clip the API rejects as too long gets a pointer to it, and so does a
  `transcribeSyncPrice()` quote for a file or `duration_seconds` it rejects (to `createPrice()`).
  Synchronous transcription is in limited availability; accounts without access get a 404 or a 422
  on `model`, which `isSyncTranscriptionUnavailable(err)` recognises.
- `DeapiClient` with `apiKey`, `baseUrl`, `timeout`, `maxRetries`, `apiVersion`,
  `fillModelDefaults`, `maxRetryAfter`, `fetch`, `defaultHeaders` and `logger` options, read from
  the same `DEAPI_*` environment variables as the Python SDK. All durations are milliseconds.
- Resources: `images` (generate, transform, upscale, removeBackground), `video` (generate, animate
  with keyframes or reference images/videos/audio, generateFromAudio, describe, getDescription,
  upscale), `audio` (synthesize with voice cloning, compose with a style reference),
  `transcription` (create, getTranscript for JSON and plain-text transcripts), `embeddings`,
  `ocr`, `prompts` (enhance), `models` (list, listAll, get), `jobs`, `account` and `keys`, plus
  `client.balance()`. Every job method has a `...Price` counterpart.
- Model-card defaults: unset model-dependent parameters are filled from the model catalogue
  (`fillModelDefaults`, `DEAPI_FILL_MODEL_DEFAULTS=0` disables). Every price quote is filled like
  its job; an image edit keeps the size of its source image (no `width` / `height` unless set);
  a text-to-speech `voice` is one the requested `lang` offers.
- `Job.wait()` with exponential backoff, `onStatus` and `AbortSignal` support; `JobTimeoutError`
  carries the `requestId` to resume with `client.jobs.get(requestId).wait()`.
- Real-time job status over WebSocket (`client.realtime()`), using the global `WebSocket` or an
  injected implementation such as `ws`. No settings are needed: `clientId`, `wsUrl` and `appKey` are
  each taken from the argument, then `DEAPI_CLIENT_ID` / `DEAPI_WS_URL` / `DEAPI_WS_APP_KEY`, then
  the account's `GET /websocket` response, which `connect()` requests once and only when something is
  still missing (reconnects reuse it; concurrent `connect()` calls share it; `close()` stops
  waiting for it). The client reuses the response for its other sessions for 5 minutes, where the
  Python SDK requests it once per session; a failed request is not cached.
  Where `GET /websocket` is not available (404), `connect()` falls back to the
  built-in production WebSocket server and app key and needs only the Client ID (`clientId` or
  `DEAPI_CLIENT_ID`); without it, a `RealtimeError` names what to set. `rt.clientId` is `undefined`
  until `connect()` when it is discovered. A failed discovery request throws the usual API error and leaves the session `idle`
  (retryable); an unusable response throws `RealtimeError`. `client.realtime(options)` is accepted
  besides `client.realtime(clientId, options)`.
- `client.websocketConfig()` returns the account's realtime connection settings (`GET /websocket`,
  any API key, no secrets) as `WebSocketConfig` / `WebSocketConnection` (with a computed
  `connection.url`); `parseWebSocketConfig()` validates such a body.
- Observable realtime connection state: `rt.state` (`idle` / `connecting` / `connected` /
  `reconnecting` / `closed` / `failed`), `rt.lastError` and an `onStateChange` option (errors never
  carry the API key or client ID, discovered or not). `authUrl` option (`DEAPI_WS_AUTH_URL`)
  overrides the channel authorization endpoint, which receives the API key; without it the
  discovered `auth_endpoint` is used, else `{baseUrl}/broadcasting/auth`. A discovered
  `auth_endpoint` is refused (`RealtimeError`, nothing sent) unless it is `https://` or on the exact
  origin of `baseUrl`, since it receives the API key; the Python SDK has no such check.
- Webhook helpers `verifySignature()` and `constructEvent()` (HMAC-SHA256, timestamp tolerance).
- Typed error hierarchy matching the Python SDK, with the API's machine-readable `code` on every
  error.
- Safe retries: GETs retry on 429/5xx/network errors; job-creating requests retry only on 429 or
  when the connection was never established, so a job is never submitted (and billed) twice.
- File inputs as `Blob`/`File`, `Uint8Array`/`Buffer`, `ArrayBuffer`, `{ data, filename }` or
  `fileFromPath()`. A bare string is never read as a path.
- `client.http` for calling endpoints the SDK does not wrap yet.
- `client.withOptions(overrides)` (not in the Python SDK): a new client with merged options that
  shares the parent's model-card catalogue cache and realtime discovery cache while `apiKey` and
  `baseUrl` are unchanged, e.g. `client.withOptions({ fetch: recorder })` to record one request's
  traffic without refetching `GET /models` (works in browsers, without `AsyncLocalStorage`). The
  parent is not changed; realtime sessions stay per client.
- Result downloads through the client (not in the Python SDK): `client.download(url)` (bytes,
  `contentType`, `size`), `client.downloadText(url)` and `client.downloadStream(url)` (the storage
  `Response` with its body unread, for streaming large files; `Range`, `If-Range`, `If-None-Match`
  and `If-Modified-Since` may be forwarded, so a `206` / `304` passes through). They use the
  client's `fetch`, follow redirects, accept only http(s) URLs, never send the API key or
  `defaultHeaders` to the storage host, throw `DeapiError` for HTTP >= 400 and take per-call
  `{ timeout, signal }`.
- `parseTranscript()` / `getTranscript()` keep unknown top-level fields of a JSON transcript (such
  as `language_probability`); the Python SDK drops them.
- `VideoEvent.merged` is typed `boolean | number | null`: the parser accepts a boolean flag or a
  non-negative count of merged events (numeric strings become numbers; the lax boolean words such
  as `'true'` / `'no'` still become booleans), as the API spec does not define the field. This is
  more lenient than the Python SDK, which only accepts a boolean.
- Universal package: one ESM + CommonJS build with type declarations and zero runtime dependencies
  for Node.js 20.16+, Deno, Bun, edge runtimes (Cloudflare Workers, Vercel / Next.js edge) and
  browsers. No Node.js built-in is imported statically; `fileFromPath()` and the sync webhook
  helpers load Node.js modules at run time (`process.getBuiltinModule`) and throw a clear error
  elsewhere. `npm run check:runtime` (in CI and `prepublishOnly`) bundles the package for a browser
  and a worker and fails on any Node.js built-in.
- Browser support for bring-your-own-key apps: `new DeapiClient()` throws in a browser page or web
  worker unless `dangerouslyAllowBrowser: true` is passed (the key is visible to anyone with
  DevTools). In the browser the SDK never reads environment variables and does not send its
  `User-Agent` header (not in the API's CORS allowlist). Example page in `examples/browser/`.
- `verifySignatureAsync()` / `constructEventAsync()`: webhook verification with WebCrypto that runs
  on every runtime (the sync `verifySignature()` / `constructEvent()` keep Python parity and need
  Node.js 20.16+, Bun or Deno).
