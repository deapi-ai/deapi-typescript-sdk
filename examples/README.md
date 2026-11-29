# Examples

Runnable TypeScript scripts for the deAPI SDK. They import the SDK from `../src/index.js`, so they
run against the source in this repository without a build. In your own project, import from
`@deapi/sdk` instead.

Most examples submit real jobs and **cost credits**. Check the price quotes they print first.

## Setup

```bash
npm ci
export DEAPI_API_KEY="sk-dp-<id>-<secret>"   # PowerShell: $env:DEAPI_API_KEY = "sk-dp-<id>-<secret>"
```

Run any example with [`tsx`](https://www.npmjs.com/package/tsx) (fetched by `npx` on first use):

```bash
npx tsx examples/basic_image.ts
```

Requires Node.js 20.16+. `realtime_status.ts` needs Node.js 22+ for the global `WebSocket` (or
`ws`, see the comment in the file).

## Scripts

| File | What it does | Optional inputs |
|------|--------------|-----------------|
| [`basic_image.ts`](basic_image.ts) | Price quote, text-to-image; transform, upscale and background removal of your image | `npx tsx examples/basic_image.ts photo.jpg` |
| [`async_batch.ts`](async_batch.ts) | Submits four jobs concurrently and waits for all of them with `Promise.allSettled` | |
| [`error_handling.ts`](error_handling.ts) | Telling error classes apart, price vs. balance check, manual polling | |
| [`chat.ts`](chat.ts) | Chat models with prices; a chat completion and a streamed one, with their cost | `MODEL` env var |
| [`web_search.ts`](web_search.ts) | Web search with excerpts, then the first result's text; quotes and costs | query as the first argument |
| [`transcription.ts`](transcription.ts) | JSON transcript from a URL, file upload, price quotes | `npx tsx examples/transcription.ts interview.mp3` |
| [`transcription_sync.ts`](transcription_sync.ts) | Fast transcription of a short audio clip with word timestamps; falls back to the regular transcription | `npx tsx examples/transcription_sync.ts voice-note.webm` (required) |
| [`tts_and_audio.ts`](tts_and_audio.ts) | Text-to-speech and price quotes; voice cloning; music | `voice_sample.wav` argument; `COMPOSE=1` |
| [`video_generation.ts`](video_generation.ts) | Text-to-video; image-to-video, audio-to-video and upscale of your files | `FIRST_FRAME`, `LAST_FRAME`, `AUDIO`, `VIDEO` env vars |
| [`realtime_status.ts`](realtime_status.ts) | Live progress over WebSocket; `--watch` prints every event on your channel | `DEAPI_CLIENT_ID` (needed where the API does not provide it) |
| [`webhook_server.ts`](webhook_server.ts) | `node:http` server that verifies and handles webhook deliveries | `DEAPI_WEBHOOK_SECRET`, `PORT` |

Local files are always read with `fileFromPath()`: the SDK never treats a plain string as a file
path.

## Browser (bring your own key)

[`browser/`](browser/) is a framework-free page where the user pastes **their own** API key (kept in
memory only, never stored or logged), lists text-to-image models, gets a price quote and generates
an image, with real-time progress over WebSocket (polling if the socket cannot open). It imports the built
package, so build first and serve the repository root over HTTP (module scripts do not load from
`file://`):

```bash
npm run build
python3 -m http.server 8080      # or any static file server
# open http://localhost:8080/examples/browser/
```

Requests go straight from the browser to the API, so the page's origin must be allowed by the
API's CORS policy.

## Webhook server

`webhook_server.ts` listens on `http://localhost:8080/webhooks/deapi`. deAPI only delivers to a
public `https` URL, so expose the port through a tunnel or reverse proxy while developing, then
submit jobs with:

```ts
await client.images.generate({
  prompt: 'a cat',
  model: 'Flux1schnell',
  webhook_url: 'https://example.com/webhooks/deapi',
  webhook_secret: process.env.DEAPI_WEBHOOK_SECRET, // 32-255 characters
});
```
