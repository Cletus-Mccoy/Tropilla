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
- `web/` reference UI (single static page; replaceable, the API is the contract)
- `tools/capture.ts` records a real agent's stream to JSONL for fixtures
- `test/` `node --test`, with a mock streaming agent
- `docs/` architecture, how to write a connector

## Commands

`npm install`, `npm run typecheck`, `npm test`, `npm start config.json`, `docker build -t tropilla .`

## Workflow

Small PRs, one concern each. Run typecheck and tests before committing. Stage explicit paths; no `git add -A`. Never commit on a shared branch without the owner asking.
