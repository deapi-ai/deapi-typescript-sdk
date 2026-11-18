# deapi-sdk-ts

Public TypeScript / Node.js SDK for the DeAPI API (v2), published to npm as `@deapi/sdk` (GitHub repo: `deapi-ai/deapi-typescript-sdk`).
It is a port of the official Python SDK; behaviour should match it unless a JS idiom says otherwise.

## PUBLIC REPOSITORY — leak check before EVERY commit

Everything here ships to npm and GitHub. Before every commit (and before `npm pack` / publish):

1. Run `npm run leak-check` (scans staged files; the local pre-commit hook runs it, and a commit-msg hook scans the message). Install both hooks in a fresh clone with `npm run hooks:install`.
2. Review `git diff --cached` by eye for anything the script cannot know about.
3. `npm run leak-check:pack` (after `npm run build`) scans the publishable files incl. source maps; `npm pack --dry-run` must list only `dist/`, `README.md`, `LICENSE`, `CHANGELOG.md`, `package.json`.

Never commit: real API keys (`sk-dp-...`, `<id>|<secret>`), tokens, `.env` files, internal or
non-production hostnames/URLs, internal ticket IDs, people's names or emails, absolute local paths,
customer data, recorded API responses with real request IDs or account data.
Only placeholders such as `sk-dp-<id>-<secret>`, `https://example.com/...`, `req-123`.

Never `git push` or `npm publish` unless the user explicitly asks.

## Conventions

- Zero runtime dependencies. Uses global `fetch`, `FormData`, `Blob`, `WebSocket` (injectable).
- Node >= 20 (Node 18 is end-of-life). Dual ESM + CJS build via tsup; tests via vitest; `npm run typecheck` must pass.
- Request parameters keep the API wire names (snake_case: `negative_prompt`, `webhook_url`), like
  the API docs. Client options, method names and helper options are camelCase
  (`apiKey`, `generatePrice`, `job.wait({ pollInterval })`).
- All durations in the TS API are **milliseconds** (Python uses seconds).
- Response objects are plain typed objects with wire (snake_case) field names.
- A bare `string` is never accepted as a file (security: no implicit local file reads).
  Use `fileFromPath()`, `Blob`/`File`, `Uint8Array`, `ArrayBuffer` or `{ data, filename, contentType }`.
- Unit tests never hit the network: inject `fetch` via the client option.
  Integration tests live in `test/integration/` and run only with `npm run test:integration`.
