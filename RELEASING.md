# Releasing `@deapi/sdk`

Releases are published to npm by GitHub Actions ([`.github/workflows/release.yml`](.github/workflows/release.yml))
when a GitHub Release is published. Nobody runs `npm publish` by hand, except for the very first
release if npm requires it (see [One-time setup](#one-time-setup)).

This repository is public and everything in the package ships to npm: run the leak checks at every
step below and read the diff before tagging.

## Prerequisites

- The CI workflow is green on `main`.

### Nice to have (not a blocker)

- **`GET /api/v2/websocket` is live on production.** `client.realtime()` discovers its connection
  settings from that endpoint when `clientId` / `wsUrl` / `appKey` are not given. While it answers
  404, realtime still works: the SDK falls back to the
  built-in production WebSocket server and app key and needs only the Client ID (`clientId` or
  `DEAPI_CLIENT_ID`); unit tests cover that fallback. Once the endpoint ships, no setting is needed
  at all. Check it with any API key:

  ```bash
  curl -s -H "Authorization: Bearer $DEAPI_API_KEY" https://api.deapi.ai/api/v2/websocket
  # -> {"data":{"client_id":"...","channel":"private-client....","event":"request.status.updated",
  #     "auth_endpoint":"https://...","connection":{"protocol":"pusher","key":"...","host":"...","port":443,"tls":true}}}
  ```

  With `DEAPI_API_KEY` set, `npm run test:integration` checks the same thing through the SDK (free
  calls only: it reads the settings and opens and closes one connection; no job is submitted).

## One-time setup

1. **npm organisation.** The `@deapi` scope must belong to an npm organisation the release
   maintainers are members of (`npm org ls deapi`). Enable two-factor authentication for publishing.
2. **GitHub environment.** In the repository settings (*Environments*) create an environment named
   `npm`; the publish job runs in it, and it is the only place a publishing secret may live.
   - *Deployment branches and tags*: choose "Selected branches and tags" and add a **tag** rule
     `v*`, so only a release tag can deploy to it (a workflow run on any branch is refused).
   - *Required reviewers* (optional): add maintainers if a release should need a second approval.
   - Do not enable "Allow administrators to bypass configured protection rules" unless needed.
3. **npm trusted publishing (OIDC, preferred).** On npmjs.com open the package settings of
   `@deapi/sdk`, section *Trusted publishing*, and add a GitHub Actions publisher:
   - Organization or user: `deapi-ai`
   - Repository: `deapi-typescript-sdk`
   - Workflow filename: `release.yml`
   - Environment: `npm`

   With it, the workflow authenticates with a short-lived OIDC token (`id-token: write`); no npm
   token is stored anywhere, and every version gets a signed provenance statement. Then, under
   *Publishing access*, choose "Require two-factor authentication and disallow tokens".
4. **First release / fallback: `NPM_TOKEN`.** npm offers the trusted-publisher settings only for a
   package that already exists. For the first release either publish `0.1.0` once by hand from a
   clean checkout of the release tag (`npm ci && npm publish --access public`; `prepublishOnly`
   runs the full gate), or create a short-lived granular access token (read and write, limited to
   `@deapi/sdk`) and store it as an **environment secret** `NPM_TOKEN` of the `npm` environment
   (*Environments -> npm -> Environment secrets*), never as a repository or organisation secret, so
   only the tag-restricted publish job can read it. The workflow passes it as `NODE_AUTH_TOKEN`;
   npm uses OIDC first when a trusted publisher is configured and the token otherwise. After the
   first release, configure step 3, delete the `NPM_TOKEN` secret and revoke the token.

## Release checklist

Replace `X.Y.Z` with the new version. Versions follow semver; before 1.0 a minor version may
contain breaking changes.

1. **Start from an up-to-date `main`** with a clean working tree (`git status`).
2. **Bump the version** without creating a tag yet:

   ```bash
   npm version X.Y.Z --no-git-tag-version   # updates package.json and package-lock.json
   ```

   Also set `VERSION` in `src/version.ts` to the same value (it is sent in the `User-Agent`; a
   unit test fails if the two differ).
3. **Date the CHANGELOG entry.** Rename `## [X.Y.Z] - Unreleased` to `## [X.Y.Z] - YYYY-MM-DD`
   (today's date). The release workflow refuses a version without a dated entry.
4. **Run the full gate locally:**

   ```bash
   npm ci
   npm run leak-check:all
   npm run typecheck
   npm test
   npm run build
   npm run check:runtime
   npm run check:package      # publint + are-the-types-wrong
   npm run leak-check:pack
   ```

   Optionally, with `DEAPI_API_KEY` set: `npm run test:integration` (free calls only).
5. **Review what will be published:**

   ```bash
   npm pack --dry-run
   npm publish --dry-run
   ```

   The tarball must contain only `dist/` (`index.js`, `index.cjs`, the two `.d.ts` files and the
   source maps), `README.md`, `LICENSE`, `CHANGELOG.md` and `package.json`; the name must be
   `@deapi/sdk`, the version `X.Y.Z` and the access public.
6. **Commit** (`chore: release X.Y.Z`). The pre-commit hook runs the leak check; never use
   `--no-verify`. Look at `git diff --cached` once more for anything the script cannot know about.
7. **Push `main`** and wait for CI to pass.
8. **Tag and create the GitHub Release.** Create the tag `vX.Y.Z` on that commit and publish a
   GitHub Release for it, with the CHANGELOG entry as its notes:

   ```bash
   git tag -a vX.Y.Z -m "X.Y.Z"
   git push origin vX.Y.Z
   gh release create vX.Y.Z --title "X.Y.Z" --notes-file <(sed -n '/^## \[X.Y.Z\]/,/^## \[/p' CHANGELOG.md | sed '$d')
   ```

   A pre-release version (`X.Y.Z-beta.1`) is published under the npm dist-tag `next`; everything
   else under `latest`.
9. **Watch the Release workflow.** The `verify` job checks that the tag matches `package.json`, that
   the CHANGELOG entry is dated and that the version is not on npm yet, runs the gate above and packs
   the tarball (installing from the registry as locked, without a dependency cache); the `publish`
   job publishes exactly that tarball with `npm publish --provenance --access public`, using the npm
   bundled with Node.js 24 (it checks the version is at least 11.5.1 and installs nothing).
   Every action in the workflows is pinned to a commit SHA (`# vX.Y.Z` comments); Dependabot
   proposes updates weekly.
10. **Verify on npm:**

    ```bash
    npm view @deapi/sdk version dist-tags
    npm view @deapi/sdk@X.Y.Z dist.attestations   # provenance is present
    mkdir /tmp/deapi-check && cd /tmp/deapi-check && npm init -y >/dev/null
    npm install @deapi/sdk@X.Y.Z
    node -e "import('@deapi/sdk').then(m => console.log(m.VERSION))"
    node -e "console.log(require('@deapi/sdk').VERSION)"
    ```

    The package page shows the provenance badge linking to the workflow run.
11. **Switch downstream apps to the published version.** Projects that depended on a local
    checkout of this repository (a `file:` dependency on `@deapi/sdk`) change it to `"^X.Y.Z"`, run
    `npm install` and their tests.
12. **Open the next CHANGELOG section** (`## [Unreleased]`) when the next change lands.

## If something goes wrong

- **The workflow failed before publishing:** fix the problem on `main`, delete the GitHub Release
  and the tag (`git push --delete origin vX.Y.Z`), and start again from step 6.
- **A broken version was published:** do not unpublish (npm blocks reusing the version number
  anyway). Deprecate it (`npm deprecate @deapi/sdk@X.Y.Z "reason"`) and release a fixed `X.Y.Z+1`.
- **A secret was published:** revoke the secret first, then follow [SECURITY.md](SECURITY.md).
