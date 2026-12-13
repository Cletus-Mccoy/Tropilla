# Contributing

Thanks for helping. This is a small project with a few fixed principles, so a quick read of this page saves a round trip.

## Principles

- **Zero runtime dependencies.** Node runs the TypeScript sources directly (no build step, no bundler). A pull request that adds a runtime dependency needs a very good reason.
- **One container, one static page.** The web UI is a single `web/index.html` with no framework.
- **Connectors are small files.** Adding an agent means one file in `src/connectors/` (see [docs/WRITING-A-CONNECTOR.md](docs/WRITING-A-CONNECTOR.md)).
- **Nothing in the code knows how it is deployed.** No hostnames, VPNs, proxies or personal infrastructure in code, docs, defaults or tests.
- **The event log is the source of truth.** Everything the UI shows can be rebuilt from the stored events.

## Setup

```sh
node --version        # 22.18 or newer
npm ci
npm run typecheck
npm test
node src/server/index.ts   # the built-in demo agent works with no configuration
```

Optional: `npm run licenses:check` (the dependency licence gate) and, with Chrome or Chromium installed, `CHROME_BIN=/path/to/chrome npm test` also runs the browser test.

## Pull requests

GitHub is a read-only mirror of our own forge. Open your pull request on GitHub as usual: we merge it on the forge with your commits unchanged, and your GitHub pull request shows as merged after the next mirror sync. We write the description and link the issue on our side, so a short note on what and why is enough.

- One topic per pull request, with tests. The page is tested by reading `web/index.html` as text plus a headless-browser run; server code has behaviour tests against fake endpoints.
- Keep the diff focused: no drive-by reformatting.
- New source files carry the header `// SPDX-License-Identifier: Apache-2.0` (a test checks it).
- Update `CHANGELOG.md` and, for a user-visible change, the README or `docs/`.

## Sign your work (DCO)

We use the [Developer Certificate of Origin](https://developercertificate.org/) instead of a CLA. By signing off you state that you wrote the change or have the right to submit it under the project's licence (Apache-2.0). Add a `Signed-off-by` line to every commit:

```sh
git commit -s -m "fix: describe the change"
# Signed-off-by: Your Name <you@example.com>
```

## Security issues

Please do not open a public issue for a vulnerability: see [SECURITY.md](SECURITY.md).

## Conduct

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
