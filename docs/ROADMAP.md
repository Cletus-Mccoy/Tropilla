# Roadmap

Goal: a lightweight chat UI for AI agents that shows what the agent is doing (tool calls, steps,
reasoning), that anyone can run themselves with one container, and that also exists as one hosted web
app where people connect **their own** agents from anywhere.

Principles that stay fixed: zero runtime dependencies in the core, one container, connectors are small
files, the event log is the source of truth, and nothing in the code knows how it is deployed.

## 0. Now (0.1.x, shipped)

- Canonical event model, detached runs, SQLite event log, SSE with resume.
- Connectors: `openai-compat`, `hermes`, `agent-zero`.
- Single static page, one shared bearer token.

## 1. Usable daily (0.2) — fix what hurt in the first deploy

- [x] Login screen that remembers the token (it was only readable from `?token=`, so a plain URL gave "unauthorized" and an empty agent list).
- [x] Sidebar with all chats, switch between them, history replays from the event log, new chat with agent picker.
- [ ] Rename / delete / pin chats, search chats, group chats into **projects** (a project = a default agent, a system prompt, and a set of chats).
- [x] Render markdown and code blocks (a tiny sanitising renderer, still no build step), copy buttons.
- [x] Connectors page: what each agent streams, non-secret settings, live reachability check (credentials never leave the server).
- [x] Favicon, deep links (`#connectors`, `#t=<thread>`), live status line, collapsible thinking, tool cards.
- [x] Agent Zero: no more garbled partial-JSON text (unfinished escapes held back, revisions sent as `TEXT_MESSAGE_SNAPSHOT`).
- [ ] Mobile layout pass, keyboard shortcuts, stop/retry/edit-last-message.
- [ ] Attach files and images where the agent supports it (`openai-compat` image parts first).
- [ ] Per-run cost/usage and duration shown from the `CUSTOM usage` events.
- [ ] Reconnect banner and automatic resume after a dropped connection (server side already supports `Last-Event-ID`).

## 2. Real accounts (0.3) — before anyone else uses it

- [ ] Users and sessions: password (argon2/scrypt via `node:crypto`) with cookie sessions, optional OIDC (generic provider URL, so Authelia, Keycloak, Google and GitHub all work).
- [ ] Every thread, project and agent connection belongs to a user; admin role; no cross-user reads (tests for this first).
- [ ] API tokens per user for scripts and the CLI, revocable.
- [ ] Secrets for agent connections encrypted at rest (key from env), never returned by the API.
- [ ] Rate limits, request size limits, audit log of logins and agent connections.
- [ ] Optional single-user mode that keeps today's "one token" setup for homelabs.

## 3. Bring your own agents (0.4) — the hosted, multi-tenant shape

The hosted app cannot assume the agent is on the same network. Three ways to reach an agent, in order of effort:

1. **Direct URL**: the user pastes a public HTTPS endpoint plus key (OpenAI-compatible, Hermes, etc.). Hosted side needs SSRF protection (deny private ranges, resolve-then-connect, allowlist ports).
2. **Reverse connector**: a small agent-side process (`hub-bridge`, a single static binary or container) dials **out** to the hosted hub over WebSocket and relays runs to the local agent. No inbound ports, works behind NAT, and is the recommended way for homelabs.
3. **Tailscale / WireGuard**: the hosted instance joins the user's network. Possible, but heavy; documented, not built.

Also in this phase:
- [ ] Connector config UI (add/test/remove an agent in the browser) instead of editing `config.json`.
- [ ] Connector manifest (`connector.json`: name, option schema, capabilities) so the UI can render forms and show what each agent can stream.
- [ ] Per-user connection health checks and clear error messages ("key rejected", "unreachable").
- [ ] Quotas per user (concurrent runs, stored events, retention).

## 4. Hosted service (0.5) — run it on a VPS for others

- [ ] Postgres option beside SQLite (same store interface), migrations, backups documented.
- [ ] Horizontal-safe event fan-out (Postgres LISTEN/NOTIFY or Redis) so more than one instance can serve SSE.
- [ ] Reference deployment: Compose file with TLS reverse proxy, health checks, metrics endpoint, structured logs.
- [ ] Sign-up flow, email verification, password reset, account deletion and data export.
- [ ] Terms/privacy template, abuse handling, a status page.

## 5. Connectors to add

- [ ] OpenClaw over its websocket protocol (device pairing) for real tool visibility; chat completions only gives text today.
- [ ] OpenHands, goose, Claude Code (SDK/headless), Codex CLI, Aider, Open Interpreter.
- [ ] MCP-aware connector: show tools an agent has and let the user approve tool calls (human-in-the-loop events).
- [ ] A2A and AG-UI passthrough connectors so any compliant agent works without custom code.
- [ ] Connector test kit: record a live run, replay it as a fixture, assert the event mapping (already how the hermes and agent-zero ones are tested; make it a documented tool).

## 6. Other functionality worth having

- Multi-agent threads: ask several agents the same question side by side, or hand a thread from one agent to another.
- Shareable read-only links to a run (with redaction of tool output).
- Webhooks and a small REST/SSE API documented with OpenAPI, so other UIs can use the hub as a backend.
- Notifications when a long run finishes (web push).
- Light theming, i18n.

## 7. Making it adoptable

- [ ] Final name, logo, domain, and a project site with a 30-second demo GIF.
- [ ] Publish the image to GHCR and Docker Hub with signed, multi-arch (amd64/arm64) tags and an SBOM.
- [ ] README that gets a stranger to a working chat in under five minutes with a stub agent (no external account needed).
- [ ] CONTRIBUTING, issue/PR templates, security policy, code of conduct, semantic versioning and a changelog.
- [ ] CI on a public forge: tests, typecheck, container scan, release workflow.
- [ ] Browser tests for the UI (login, switch chats, stream a run against a fake agent).
- [ ] Public GitHub release only after the account work in phase 2, so the first public version is safe by default.

## Suggested order

0.2 (daily use) → 0.3 (accounts) → 0.4 (reverse connector + connector UI) → public release →
0.5 (hosted) → more connectors driven by what users ask for.

## Name

**Remuda** (working choice, 2026-11-08, not yet cleared). A remuda is the string of spare saddle horses a
rider swaps between on a long drive: the app lets you switch between agents in one place. Corral and
Switchyard were rejected (an AI org named Corral-AI exists; NVIDIA-NeMo/Switchyard is a 3.5k-star LLM
router). Bunkhouse is the fallback. Keep the theme light: a brand mark and a few friendly terms in docs,
no theme vocabulary in code or APIs.

Screen results: GitHub org `remuda` is taken, so use a handle such as `remuda-chat`; Docker Hub
`remuda/remuda` is free; only `remuda.chat` looked unregistered. A few small repos named remuda exist
(<=14 stars, some agent-related). Not a trademark search: do that before the first public release.

Rename status: repo contents renamed; env vars are `REMUDA_*` (the old `AGENT_HUB_*` still work and win
when set). Still to do: Docker Hub repo, homelab role/inventory/URL/tile, GitHub org/domain.
