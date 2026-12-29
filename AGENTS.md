# AGENTS.md — tropilla

Instructions for every coding agent working here (Claude Code via `@AGENTS.md` in `CLAUDE.md`, Codex, Copilot, Cursor).

## What this is

A deployment-agnostic web UI for chatting with several AI agents, with per-agent **connectors** that normalise each agent's native stream into one event model so the UI can show live progress (tool calls, steps, reasoning), not just text. Meant to be published: anyone should be able to run it with `docker run` and write their own connector.

## Hard rules

- **No deployment assumptions in code.** Nothing here may know about a particular VPN, proxy, secret store, forge or any one person's infrastructure: no hostnames, addresses or personal defaults in code, docs or tests. Deployment specifics live in the deployer's own repository. If a change needs such a name, it belongs there.
- **Zero runtime dependencies** unless justified in the PR (the one exception so far: `openid-client` for OpenID Connect sign-in, imported only when `oidc` is configured; docs/AUTH.md). Node runs the TypeScript directly (type stripping, Node >= 22.18). `typescript` and `@types/node` are dev-only. Use erasable TS only: no enums, no parameter properties, `import type` for types, `.ts` in import paths.
- **Connectors never drop data.** Anything unmapped goes out as `RAW`. Connectors do not emit `RUN_STARTED`/`RUN_FINISHED`; the hub does.
- **Events are the source of truth.** The SQLite event log feeds replay, resume (`Last-Event-ID`) and conversation history. Do not keep state that cannot be rebuilt from it.
- **Secrets**: never log them, never store them in events or fixtures, never commit them. Connector options take `<name>Env` (env var name) for secrets.
- **Fixtures** (`fixtures/`) hold *reviewed* captures only. Raw captures go to `fixtures/raw/` or `captures/` (gitignored) and may contain private prompts and output.
- Refuse to bind a non-loopback address without a token (already enforced; keep it).

## Layout

- `src/core/` event model, connector interface, config, SSE reader (no I/O policy)
- `src/connectors/` built-in connectors + registry
- `src/server/` HTTP server, SQLite store
- `src/runner/` the optional runner sidecar that starts command-line agents (docs/RUNNER.md)
- `web/` reference UI (single static page; replaceable, the API is the contract)
- `tools/capture.ts` records a real agent's stream to JSONL for fixtures
- `test/` `node --test`, with a mock streaming agent
- `docs/` architecture, how to write a connector

## Commands

`npm ci`, `npm run typecheck`, `npm test`, `npm start config.json`, `docker build -t tropilla .`

`npm test` sets its variable in POSIX shell syntax. On Windows without a POSIX shell, set `TROPILLA_ALLOW_PRIVATE_URLS=1` and run `node --test "test/*.test.ts"` yourself. One file: `TROPILLA_ALLOW_PRIVATE_URLS=1 node --test test/hub.test.ts`.

### Time in tests

CI shares its machine, so a test must not depend on how fast it is. Take `test`, `until`, `limit` and `sleep` from `test/harness.ts`, not from `node:test`:

- wait for the thing itself with `until(() => condition, 'what it is')`, never for a number of milliseconds;
- when a test needs a time limit of the product or a budget, wrap it in `limit(ms)`, which is four times as long on CI (`TEST_TIME_FACTOR=<n>` sets it by hand);
- a test is cut off after a minute (four on CI) and fails by name; one that needs longer, such as a browser test, passes its own `timeout`.

### Browser test

`test/browser.test.ts` starts a hub with the demo agent, loads the page in headless Chrome and runs the steps in `test/e2e/driver.js`. A change to what the page does gets a step there.

- It uses `CHROME_BIN`, or a Chrome or Chromium on the `PATH`. Without one it is **skipped**, so check the output before you call the page tested. `REQUIRE_BROWSER_TEST=1` makes a missing browser a failure.
- From WSL, Windows Chrome works: `CHROME_BIN="/mnt/c/Program Files/Google/Chrome/Application/chrome.exe" npm test`.

## Workflow

Work is tracked on a Ticky board; a card has a number. Outside contributors need no card: CONTRIBUTING.md has their flow.

1. **Card.** Take one card and read it in full. Note the branch, the pull request and what is left on it as you go. Someone other than the author checks the result before the card is done.
2. **Branch** from an up-to-date `main`: `<type>/<card>-<slug>`, such as `fix/50-new-chat-totals`. Never commit on `main`.
3. **Change.** One concern per pull request, with tests. Add a line under `## Unreleased` at the top of `CHANGELOG.md` (create the heading when it is missing), and update the README or `docs/` for a user-visible change.
4. **Check.** Run the typecheck and the full tests, browser test included. Stage explicit paths; no `git add -A`. No `--no-verify`.
5. **Pull request** to `main` on the forge; GitHub is a read-only mirror. Commit messages and the title are `<type>: <what> (card N)`, with a type such as `feat`, `fix`, `docs`, `test`, `ci` or `chore`. No `Signed-off-by` is needed.
6. **CI** (`.forgejo/workflows/ci.yml`) must be green. Job `ci`: typecheck, licence gate, advisory gate, tests, quick start check, container scan. Job `image`: builds both images. Only a push to `main` publishes them, to the forge's package registry, and only when the repo variable `PUBLISH_FORGE_PACKAGE` is `true` and the repo has the secrets `FORGE_REGISTRY_USER` and `FORGE_REGISTRY_TOKEN`; a pull request run never does. The browser test and the scan skip themselves when the runner lacks a browser or Docker. CI runs pull request code, so no credentials belong in that file. The mirror runs its own CI (`.github/workflows/ci.yml`), where a missing browser, Docker or scan is a failure.
7. **Merge** is the owner's call. Our own work is squash-merged; an outside contributor's commits are merged unchanged.

## Releasing

Only when the owner asks.

1. A pull request `chore: release X.Y.Z (card N)`: the version in `package.json` and `package-lock.json` (`npm version X.Y.Z --no-git-tag-version`), and `## Unreleased` in `CHANGELOG.md` renamed to `## X.Y.Z`. Update the image tags in the README.
2. After the merge, an annotated tag `vX.Y.Z` on that commit of `main`.
3. The tag starts `.github/workflows/release.yml` on the GitHub mirror. It checks that the tag matches `package.json`, runs the tests, publishes the runner image and then the hub image for amd64 and arm64 (SBOM, provenance, cosign signature), and creates the GitHub release that the in-app update check reads.
4. Check that both images and the GitHub release exist.
