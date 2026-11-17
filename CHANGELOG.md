# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - Unreleased

Initial release: a TypeScript / Node.js port of the official DeAPI Python SDK, at feature parity
with Python SDK 0.5.2 (deAPI API v2).

### Added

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
  (`fillModelDefaults`, `DEAPI_FILL_MODEL_DEFAULTS=0` disables).
- `Job.wait()` with exponential backoff, `onStatus` and `AbortSignal` support; `JobTimeoutError`
  carries the `requestId` to resume with `client.jobs.get(requestId).wait()`.
- Real-time job status over WebSocket (`client.realtime()`), using the global `WebSocket` or an
  injected implementation such as `ws`. Observable connection state: `rt.state`
  (`idle` / `connecting` / `connected` / `reconnecting` / `closed` / `failed`), `rt.lastError` and an
  `onStateChange` option (errors never carry the API key or client ID). `authUrl` option
  (`DEAPI_WS_AUTH_URL`) overrides the channel authorization endpoint, which receives the API key.
- Webhook helpers `verifySignature()` and `constructEvent()` (HMAC-SHA256, timestamp tolerance).
- Typed error hierarchy matching the Python SDK, with the API's machine-readable `code` on every
  error.
- Safe retries: GETs retry on 429/5xx/network errors; job-creating requests retry only on 429 or
  when the connection was never established, so a job is never submitted (and billed) twice.
- File inputs as `Blob`/`File`, `Uint8Array`/`Buffer`, `ArrayBuffer`, `{ data, filename }` or
  `fileFromPath()`. A bare string is never read as a path.
- `client.http` for calling endpoints the SDK does not wrap yet.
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
- Dual ESM + CommonJS build with type declarations; zero runtime dependencies; Node.js 20+.
