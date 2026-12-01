# Contributing

Thanks for helping improve the deAPI TypeScript SDK. Bug reports, fixes and documentation
improvements are welcome; for larger changes, open an issue first so we can agree on the approach.

## Setup

```bash
git clone https://github.com/deapi-ai/deapi-typescript-sdk.git
cd deapi-typescript-sdk
npm ci
```

Node.js 22.18 or newer for development (vitest and tsup need it). The published package
supports Node.js 20.16+ and has zero runtime dependencies; please keep it that way.

## Before opening a pull request

```bash
npm run typecheck
npm test
npm run build
npm run check:package
npm run leak-check:all
```

- Unit tests must never hit the network: inject `fetch` through the client options.
- Integration tests (`npm run test:integration`) call the production API, cost credits and need
  `DEAPI_API_KEY`; they are not run in CI.
- Behaviour follows the official Python SDK unless a JavaScript idiom says otherwise. Request
  parameters keep the API's snake_case wire names; methods and SDK options are camelCase; SDK
  durations are milliseconds.
- Add a line to `CHANGELOG.md` under an "Unreleased" heading for user-visible changes.

## This repository is public

Never commit real API keys, tokens, `.env` files, recorded API responses with real request ids or
account data, internal hostnames, absolute local paths or anyone's personal details. Use
placeholders such as `sk-dp-<id>-<secret>` and `https://example.com/...`. `npm run leak-check`
scans staged files and CI runs the full scan.

## Security issues

Do not open a public issue for a vulnerability; see [SECURITY.md](SECURITY.md).
