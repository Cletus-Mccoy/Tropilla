# Roadmap

Last reviewed: 2026-12-12.

Goal: a lightweight chat UI for AI agents that shows what the agent is doing (tool calls, steps,
reasoning), that anyone can run themselves with one container, and that also exists as one hosted web
app where people connect **their own** agents from anywhere.

Principles that stay fixed: zero runtime dependencies in the core (one audited OpenID Connect client for sign-in, loaded only when configured), one container, connectors are small
files, the event log is the source of truth, and nothing in the code knows how it is deployed.

## 0. Initial foundation (0.1.x, shipped)

- Canonical event model, detached runs, SQLite event log, SSE with resume.
- Connectors: `openai-compat`, `hermes`, `agent-zero`.
- Single static page, one shared bearer token.

## 1. Usable daily (0.2) — fix what hurt in the first deploy

- [x] Login screen that remembers the token (it was only readable from `?token=`, so a plain URL gave "unauthorized" and an empty agent list).
- [x] Sidebar with all chats, switch between them, history replays from the event log, new chat with agent picker.
- [ ] Rename (0.6.8) / delete (card 25: a trash button in the chat header and on a sidebar row, a confirm step, refused while a reply runs; `DELETE /api/threads/:id`; the agent's own session is kept) / pin chats, group chats into **projects** (a project = a default agent, a system prompt, and a set of chats). Projects themselves shipped in 0.4.
- [x] **Chat search**, own chats (0.6): a search modal opened from the sidebar header, Ctrl+K or `/` (0.6.1; it was a sidebar box in 0.6.0). Chat titles match instantly; message text goes through a SQLite FTS5 index over user messages, assistant text (revisions via `TEXT_MESSAGE_SNAPSHOT` replace the earlier text, `{"heading","content"}` wrappers are indexed as plain text) and tool names/arguments. The index lives in the same SQLite file and is kept up to date as events are stored (a message is indexed when it ends or its run ends); chats stored before 0.6, or cut off by a crash mid-run, are re-indexed from the event log on start. `GET /api/search?q=&agent=&project=&after=&limit=` returns thread, title, agent, message seq and a snippet that is already HTML-escaped except for its `<mark>` tags; a hit opens the chat and scrolls to the message. Words match as prefixes (as-you-type), all words must match. Not indexed: tool results (large, noisy) and reasoning. Still to do: scope by user once accounts exist (phase 2).
- [ ] **Management LLM**: an LLM connection the hub uses for its own housekeeping, starting with grouping chats into projects; design in [MANAGEMENT-LLM.md](MANAGEMENT-LLM.md). Stage 1 is usable end to end in 0.6.2: a Settings modal (gear in the sidebar header) with enabled, base URL, model, the *name* of the key's env var (with a check whether it is set on the hub), characters sent and a Test connection button; settings are saved in the hub database and override the config file. An **Organize chats** modal runs one background job over the chats that have no project (one call at a time, at most 30 a minute), shows progress and a live list of suggestions with confidence and reason, and moves a chat only when you accept it (or use "Accept all at or above N%"); closing the window does not stop the job. Still to do: a per-chat "Suggest" hint, then auto-titles/summaries, search query rewriting and a digest.
- [ ] **Chat search, integration with the agents' own history**: let the hub list and search chats that were started elsewhere (Agent Zero contexts, OpenClaw sessions, Hermes sessions) through an optional `history()` capability on a connector, and **attach** to one so it continues in Tropilla with the same context. No connector exposes such a list yet (the existing `history` setting only says whether the hub resends the conversation), so the capability has to be added to each connector first. The same attach path fixes chats that lose their link after a nudge or a restart. Imported chats are indexed like native ones and marked with their origin.
- [x] Render markdown and code blocks (a tiny sanitising renderer, still no build step), copy buttons.
- [x] Connectors view (a tab in Settings since 0.6.4): what each agent streams, non-secret settings, live reachability check (credentials never leave the server).
- [x] Favicon, deep links (`#connectors`, `#t=<thread>`), live status line, collapsible thinking, tool cards.
- [x] Agent Zero: no more garbled partial-JSON text (unfinished escapes held back, revisions sent as `TEXT_MESSAGE_SNAPSHOT`).
- [x] Chat UX (0.6.2): the agent and project pickers in the sidebar sit in a labelled **New chat** block that says it only affects the next new chat; the open chat has a bar with its agent as a read-only chip and a labelled **Project** picker that moves it.
- [x] Projects modal (0.6.3): creating, renaming and deleting projects happens in a **Projects** modal (the sidebar's **Projects** button), consistent with search, settings and organize. Each row shows its chat count; rename is inline (Enter saves, Esc cancels), delete asks first and says its chats are kept and move to No project. The sidebar keeps only the small + to start a chat inside a project, and the browser prompt/confirm dialogs are gone. `GET /api/projects` now includes a `chats` count.
- [x] QOL pass (0.6.4): **New chat** is a floating button at the bottom right that unfolds a compact card (agent, project, Start chat) and folds on a click away or Esc; it remembers the last agent and project, the sidebar's New chat block is gone, and a project's small + still starts a chat in that project; Search (with its Ctrl+K hint) and Settings are labelled buttons at the top of the sidebar instead of small icons; Organize chats is always in the sidebar (greyed with an Enable in Settings hint while the management LLM is off, and clicking it then opens Settings on that tab); the sidebar's **+ Project** and pencil became one **Projects** button (creating happens inside the modal); Connectors moved into Settings, which is now a tabbed modal (Connectors, Management LLM) with arrow-key tab navigation, and the standalone Connectors button and page are gone; Settings no longer links to Projects or Organize chats, since both are first-class in the sidebar. The old `#connectors` link opens the Connectors tab.
- [x] Logo and icons (0.6.5): the supplied artwork is processed by `tools/make-logo.py` (Pillow and numpy, run by hand; the original is kept in `docs/assets/`) into transparent PNGs in `web/assets/`, luminance turned into alpha with a fixed line colour: `logo-on-light` / `logo-on-dark` (wordmark and tagline), `mark-on-light` / `mark-on-dark` (horses only), `favicon-32`, `favicon-192` and a solid-background `apple-touch-icon`, each under 60 KB. The page shows the mark beside the name in the sidebar header and the wordmark on the new-chat landing and sign-in screens, swapping variants with `<picture>` and `prefers-color-scheme` (the page's only theme mechanism); the hub serves `/assets/<flat-name>.png|svg` without a token (allow-listed names, GET and HEAD, ETag and no-cache so a release shows at once, nosniff, no directory traversal); the README opens with the centred wordmark.
- [x] UI polish (0.6.6): one scale for spacing, radius and focus rings in CSS variables; custom selects with a chevron; hover, active and focus states on every button and row; thin scrollbars; a sidebar with a balanced header (mark, name and tagline), clearer section labels, count pills and a soft active row; New chat card with a clear title, agent avatar and folder icons, a Start chat button with an Enter hint, a subtle open and close animation (off under `prefers-reduced-motion`), and a floating button that follows the composer height so it never covers Send or the end of the list; the search modal with a leading icon, a hairline instead of a focus ring, Recent chats when empty, agent chip and relative time on every row, a clear active row, a blurred backdrop and key hints only when there is something to move through; consistent modal headings, sizing and footers; an empty state for a fresh sidebar; a short composer hint on phones.
- [x] Favicon (0.6.6): one horse's head (the right-most horse of the artwork), cleaned, thickened for tab size and centred in a dark rounded square: `favicon-16/32/48/192`, a multi-size `favicon.ico` (served at `/favicon.ico` as `image/x-icon`), the 180 px apple-touch icon, and dark-on-light `favicon-light-16/32/48` linked with a `prefers-color-scheme: dark` media attribute. The herd mark stays in the sidebar header.
- [x] Auto-organize (0.6.7): an optional background worker (off by default, toggle and 50 to 100 percent threshold in Settings) files settled, undecided chats into **existing** projects at or above the threshold; never creates projects, never touches chats with a project or ones the user moved, ungrouped, dismissed or undid; one call at a time at a gentle pace with exponential back-off; `project_source` and `auto_dismissed` columns plus an `auto_moves` audit table; an **auto** marker on rows and in the chat header, an Auto-sorted list with Undo in the Organize modal and a toast; the Organize list is now newest-first with undecided rows above a collapsed Done group, a sticky summary and a stable scroll position. Details in docs/MANAGEMENT-LLM.md.
- [x] Auto-title (0.6.8): optional, off by default, on the same queue as auto-organize (concurrency 1, rate limit, back-off, data minimisation): chats nobody has named whose title is a placeholder get a short descriptive title in the chat's language; `title_source` (`user`, `auto`, `default`) guarantees a title set by hand is never overwritten; audit table `title_changes`, a toast and a header marker with Undo; a Suggest title button with a Rename bar for use by hand; `PATCH /api/threads/:id {title}`. The product name is now spelled in one place per side (`src/core/product.ts`, `PRODUCT_NAME` in the page) so a rename is a small change.
- [x] Rename to Tropilla (0.6.9): the owner's teal artwork replaces the old logo (`tools/make-logo.py` rebuilds the logo, mark and icons from `docs/assets/tropilla-logo-original.jpg`); teal (`#0f6b69` on light, `#5ecfc4` on dark, AA-checked) is the interface accent; the tagline is *Lightweight agent management*; the favicon is the rider and horse silhouette (0.7.3: a bold horse head for the tab sizes); `TROPILLA_*` environment variables with `REMUDA_*` (and `REMUDA_MANAGER_KEY`, now `TROPILLA_MANAGER_KEY` by default) kept as deprecated aliases and `AGENT_HUB_*` still winning; no data directory, database or browser-storage key carried the name, so nothing is migrated.
- [x] Public onboarding (0.7.0): a built-in **demo agent** (`type: "demo"`: canned streaming answers, reasoning, a tool card, a table, a code block, Stop and Nudge on a long answer) and a hub that starts with it when there is no config, so a fresh install works with nothing to set up; `.env.example`, a compose file that reads `.env` (so the management LLM key and every connector key reach the container) and `config.example.json` with an example for each connector type and three management LLM endpoints (LiteLLM gateway, OpenAI-compatible cloud, local Ollama); a README quick start that walks from three copied files to a real agent and the management LLM, run for real by `scripts/quickstart-check.ts` in CI; NOTICE, SPDX headers (enforced by a test), a third-party licence gate (`npm run licenses:check`, `docs/THIRD-PARTY.md`), CONTRIBUTING with a DCO sign-off, SECURITY, CODE_OF_CONDUCT, issue and pull request templates, CHANGELOG; deployment-specific names removed; a browser test of the main flows (`test/browser.test.ts`, headless Chrome through a small proxy that adds `test/e2e/driver.js`) and a container scan step; [AUTH.md](AUTH.md), the authentication decision record. The sorting and renaming **preferences moved from Settings into the Organize view**, where they are saved on their own; Settings is backend configuration only.
- [x] Chat scrolling (0.7.1): Go to bottom (with a dot for new messages), an Auto-scroll switch that pauses while you scroll up and resumes at the bottom, and the New chat button level with the composer; covered by the browser test at desktop and phone width.
- [x] Projects (0.7.2): one modal named Projects with two tabs, **Organize** (queue, progress, preferences; the default when something is waiting for review) and **Manage** (create, rename, delete), and one sidebar entry with an "N to review" badge. The Unsorted group has an Organize action; Settings stays backend-only.
- [x] Reliability (0.7.4): management LLM calls retry with an exponential back-off (timeouts, network errors, 429 with `Retry-After`, 5xx) and fail with a message that says what to check (key, URL, model, not an OpenAI endpoint); failures are explained in the Organize tab instead of being silent; Organize jobs are stored and resume after a restart; the Compose example has a health check that CI verifies; SQLite backup and restore are documented in [OPERATIONS.md](OPERATIONS.md).
- [x] Generation stats (0.7.5, [STATS.md](STATS.md)): one muted line under each finished reply (duration, tok/s, tokens; details on click), one totals line with a five-row popover in the chat header, one switch in Settings → Usage; a small Usage view (management LLM tokens, calls and error rate, speed per agent, filing outcomes); numbers only in `message_stats` and `manager_usage`, 90-day retention with Clear; an optional daily token cap that pauses the automatic features; `streamUsage` for exact tokens from OpenAI-compatible agents (Agent Zero is estimated). Also: obvious helper text removed from Settings, Projects and Organize.
- [x] Read-through sync (0.7.6, [SYNC.md](SYNC.md)): a chat of an agent-held session (Agent Zero) picks up what was typed or produced directly in the agent: on open, on a Refresh from agent icon and by a light poll, matched by order and content hash, never duplicated, tagged from agent with the agent's timestamps, undoable, with an explicit state when the agent session was deleted or reset (Start fresh). Hub-sent connectors (openai-compat) need nothing; Hermes and OpenClaw read-back are documented, not built.

### Project proposals

Today Organize needs existing projects, so a fresh install hits "create a project first: there is nothing to sort chats into". Plan: the management LLM looks at the ungrouped chats (titles plus the first messages, truncated as for suggest-project), clusters them and **proposes new projects**: a name, a one-line description and the member chats with a confidence, shown in the Organize modal as **Proposed projects** cards with **Create** (creates the project and moves the accepted members), **Edit name** and **Dismiss**; dismissed proposals are remembered so they do not come back. With no projects the Organize modal opens in this proposal mode instead of showing the error. Auto-organize never creates projects by itself: a proposal always needs your accept.
- [x] Stage 1 (0.7.3): proposals on demand from the Organize modal; groups need three or more chats at or above the confidence threshold; Create is undoable and logged.
- Stage 2: a nudge in the sidebar ("14 chats have no project, see proposals") once more than N chats are ungrouped, and periodic re-proposal as they pile up.
- Stage 3: merge, rename and split proposals for existing projects.
- Open questions: the minimum cluster size, how to name projects consistently across runs, and the language of the names (follow the chats, or one configured language).
- [x] Agent Zero tool results and answers that arrive as `{"heading","content"}` JSON (also while it streams) show as a heading plus readable text/code (0.6).
- [x] Stop and Nudge buttons (0.5): Stop tells Agent Zero itself to pause, Nudge uses A0's native nudge or stop plus "continue"; markdown tables render.
- [ ] Mobile layout pass, keyboard shortcuts, retry/edit-last-message.
- [ ] Attach files and images where the agent supports it (`openai-compat` image parts first).
- [ ] Per-run cost/usage and duration shown from the `CUSTOM usage` events.
- [x] Reconnect banner and automatic resume after a dropped connection (server side already supports `Last-Event-ID`).

## 2. Real accounts (0.3) — before anyone else uses it

- [ ] **Authentication beyond the single token**: decided in [AUTH.md](AUTH.md) (a vetted library, not our own protocol code). Stage 1 hardens the token mode (no `?token=`, an `HttpOnly` cookie session after a login POST, a failed-auth rate limit, CSRF and `Origin` checks, security headers, size limits); stage 2 is trusted-proxy header auth for Authelia, Authentik or oauth2-proxy (allow-listed proxy addresses only); stage 3 is an opt-in module on **Better Auth** (OIDC through its generic OAuth plugin, local accounts, sessions, API keys, roles) using the `node:sqlite` adapter on a separate `auth.db`, with multi-user isolation tests written first; stage 4 (hosted) evaluates an external identity layer. Fallback: `openid-client` plus a thin session layer on `node:crypto`. The single token stays as the self-hosted mode. The decision record also holds the threat model, the SSRF guard, secrets at rest and the pre-release security checklist.
- [ ] Every thread, project and agent connection belongs to a user; admin role; no cross-user reads (tests for this first). Card 52: threads, projects, proposals, jobs, sessions and API tokens have an owner, admin and member roles exist, every route is scoped and the isolation tests run in CI; existing data belongs to the owner. Still to do: sign-in per user, which agents a member may use, per-user gateway keys.
- [ ] API tokens per user for scripts and the CLI, revocable.
- [ ] Secrets for agent connections encrypted at rest (key from env), never returned by the API.
- [x] Rate limits and request size limits (0.10.10). [x] Audit log of logins and security-relevant changes (0.10.9).
- [ ] Optional single-user mode that keeps today's "one token" setup for self-hosters.

## 3. Configure everything from the web (0.3.x) — required for a public product

Today connectors live in a JSON file that an operator edits. That suits a setup managed as code, but most
people who try this will expect to set it up in the browser. Both must work, so config has two sources:

- **Declarative** (file/env, as now): stays supported and is the right choice for infrastructure-as-code. Entries from
  here are shown in the UI as *managed*: visible, testable, but read-only.
- **Web-managed**: stored in the hub's database, editable in the UI, per workspace/user.

What the web side needs:

- [ ] **Connectors catalogue**: every built-in connector type is listed with a description, what it streams and a form generated from its option schema. A connector type can be **enabled or disabled** by the admin; disabled types do not appear to users.
- [ ] **Add / edit / test / remove an agent** in the browser: pick a type, fill the form, press **Test** (reachability, auth, a tiny round-trip), save. No restart.
- [ ] **Secrets handled properly**: write-only fields in the UI, encrypted at rest (key from env, rotatable), never returned by the API or logged. Env-var references (`apiKeyEnv`) remain an option.
- [ ] **First-run setup**: if no admin exists, a one-time setup screen creates the admin and the first agent; no config file needed to get started.
- [ ] **Settings page**: instance name and branding, default agent, history retention, allowed hosts (SSRF guard), theme, session lifetime, which sign-in methods are on.
- [ ] **Per-agent options in the UI**: display name, avatar/colour, default project, system prompt where the connector supports one, history mode.
- [ ] **Import / export** of the whole config as JSON (secrets excluded or encrypted) so a web-built setup can become a declarative one and the reverse.
- [x] **Audit trail** of config changes (who changed what, when, without values): 0.10.9, see [OPERATIONS.md](OPERATIONS.md); the multi-user version adds the user as the actor.
- [ ] **Connector manifests** (`connector.json`: name, option schema, capabilities, docs link) so third-party connectors get a form and an on/off switch for free.
- [ ] **Roles**: admins manage connectors and settings; members only use the agents they are allowed to (ties into phase 2 accounts).

Design rule: the UI never has a setting the file cannot express, and the other way round, so one config model serves both.

## 4. Bring your own agents (0.4) — the hosted, multi-tenant shape

The hosted app cannot assume the agent is on the same network. Three ways to reach an agent, in order of effort:

1. **Direct URL**: the user pastes a public HTTPS endpoint plus key (OpenAI-compatible, Hermes, etc.). Hosted side needs SSRF protection (deny private ranges, resolve-then-connect, allowlist ports).
2. **Reverse connector**: a small agent-side process (`hub-bridge`, a single static binary or container) dials **out** to the hosted hub over WebSocket and relays runs to the local agent. No inbound ports, works behind NAT, and is the recommended way for self-hosters.
3. **Tailscale / WireGuard**: the hosted instance joins the user's network. Possible, but heavy; documented, not built.

Also in this phase:
- [x] Read-only connectors page (shipped in 0.3.0); editing is phase 3 above.
- [ ] Connector manifest (`connector.json`: name, option schema, capabilities) so the UI can render forms and show what each agent can stream.
- [ ] Per-user connection health checks and clear error messages ("key rejected", "unreachable").
- [ ] Quotas per user (concurrent runs, stored events, retention).

## 5. Hosted service (0.5) — run it on a VPS for others

- [ ] Postgres option beside SQLite (same store interface), migrations. (SQLite backup and restore are documented in [OPERATIONS.md](OPERATIONS.md).)
- [ ] Horizontal-safe event fan-out (Postgres LISTEN/NOTIFY or Redis) so more than one instance can serve SSE.
- [ ] Reference deployment: Compose file with TLS reverse proxy, health checks, metrics endpoint, structured logs.
- [ ] Sign-up flow, email verification, password reset, account deletion and data export.
- [ ] Terms/privacy template, abuse handling, a status page.

## 6. Connectors to add

- [x] OpenClaw Gateway WebSocket connector with device pairing (0.8.3; requires a `deviceModule`).
- [x] Codex CLI via the runner and `cli` connector (0.13.0).
- [x] Claude Code runner preset (0.15.0).
- [ ] OpenHands, goose, Aider, Open Interpreter.
- [ ] MCP-aware connector: show tools an agent has and let the user approve tool calls (human-in-the-loop events).
- [ ] A2A and AG-UI passthrough connectors so any compliant agent works without custom code.
- [ ] Connector test kit: record a live run, replay it as a fixture, assert the event mapping (already how the hermes and agent-zero ones are tested; make it a documented tool).

## 7. Other functionality worth having

- Multi-agent threads: ask several agents the same question side by side, or hand a thread from one agent to another.
- Shareable read-only links to a run (with redaction of tool output).
- Webhooks and a small REST/SSE API documented with OpenAPI, so other UIs can use the hub as a backend.
- Notifications when a long run finishes (web push).
- Light theming, i18n.

## 8. Making it adoptable

- [ ] Final name, logo, domain, and a project site with a 30-second demo GIF.
- [ ] Publish the image to GHCR and Docker Hub with signed, multi-arch (amd64/arm64) tags and an SBOM.
- [ ] README that gets a stranger to a working chat in under five minutes with a stub agent (no external account needed).
- [ ] CONTRIBUTING, issue/PR templates, security policy, code of conduct, semantic versioning and a changelog.
- [ ] CI on a public forge: tests, typecheck, container scan, release workflow.
- [ ] Browser tests for the UI (login, switch chats, stream a run against a fake agent).
- [ ] **Agent-side sync for Hermes and OpenClaw (0.8)**: **blocks the public announcement**, because they are the agents most people will connect. Plan and unknowns in [SYNC.md](SYNC.md#hermes-and-openclaw-plan).
  - Hermes: **built in 0.8.0** (the hub thread id is the Hermes session id, read-back of messages typed elsewhere); live capture pending.
  - OpenClaw: **built in 0.8.3** (WebSocket connector with tool visibility and read-back; device signing through a `deviceModule`); live capture pending.
  - Parity with the Agent Zero sync: no duplicates, the from-agent marker, an explicit session-deleted state, undo.
  - A connector page per agent saying what is exact (history, tokens, tools, timestamps) and what is not.
- [x] Per-agent options, first slice (0.9.4): display name and avatar colour, from the config (`agents[].color`) and per user in Settings, with Reset; a default project and a system prompt come next on the same `PUT /api/agents/:id/prefs` record.
- [ ] **Multi-user with per-user keys and connectors**: each user has their own agents and connectors and their own secrets (API keys, tokens), settable from the UI **and** from env variables or a secrets file. The precedence is fixed and documented: an admin-**locked** value (env or secrets file) wins for everyone; otherwise a user's own UI-saved value overrides the admin **default** for that user; otherwise the admin default (env or file) applies; otherwise the connector says it needs a key. Secrets are **encrypted at rest** (AES-256-GCM, the key from an env variable or file, never in SQLite in plain text), **never returned by the API** after saving (only a masked hint such as `…k3f9`), and never logged. Per-user isolation of chats, projects, stats and Wrangler usage; admin and user roles; **shared or team connectors** an admin can expose to chosen users without revealing their secrets; an audit log. It builds on [AUTH.md](AUTH.md) stages 2 and 3 (trusted proxy, accounts) and replaces the single `TROPILLA_TOKEN` **only in multi-user mode**: single-token mode stays for self-hosting. Design: [CONNECTORS-DESIGN.md](CONNECTORS-DESIGN.md), sections 5 and 10.
- [ ] **Modular connectors**: a documented connector plugin interface (a manifest with id, version, `apiVersion` and capabilities such as stream, tools, history, stop, sessions, readback; a config schema the UI renders into a form with secret fields marked); connectors loadable from a mounted directory or a package **without rebuilding the image**; a **conformance test kit** every connector must pass (including a canary-secret check); the built-ins (`openai-compat`, `hermes`, `agent-zero`, `openclaw`) ported onto it; an **ACP connector** (Agent Client Protocol, so Claude Code, Codex, Gemini CLI, goose and others work through one connector) plus direct **Claude Code** (stream-json) and **Codex** (exec json) options where ACP is not enough; connectors that spawn CLIs run in a sandboxed runner with the user's own key (never shared consumer logins). Design, security model and plan with estimates: [CONNECTORS-DESIGN.md](CONNECTORS-DESIGN.md).
- [ ] Public GitHub release only after the account work in phase 2, so the first public version is safe by default.

### Pre-release checklist (all must be done before the public announcement)

- [ ] Authentication beyond the single token (phase 2, [AUTH.md](AUTH.md) security checklist).
- [ ] Agent-side sync for Hermes and OpenClaw (0.8, above).
- [ ] Multi-user with per-user keys and connectors (above), so a hosted or team instance does not share one set of secrets.
- [ ] Final name and domain, signed multi-arch images with an SBOM, a README that reaches a working chat in five minutes.

## Public-release programme (three pillars: security, connectors, multi-user)

**Decided 2026-12-03:** the first public release (0.14.0) is single-user: one access token. Multi-user (pillar C) follows later and does not block it.

One or more small PRs per step.

- [ ] **A. Security foundation (0.10.x):** [x] 0.10.0 SSRF guard; [x] 0.10.1 encrypted secret store; [x] 0.10.2 stuck-chat fix; [x] 0.10.3 Security tab token fix; [x] 0.10.4 Usage tab redesign; [x] 0.10.5 agent cards overview with an optional board toggle; [x] 0.10.6 activity timeline (both designed in [OVERVIEW-DESIGN.md](OVERVIEW-DESIGN.md)); [x] 0.10.7 one favicon; [x] 0.10.8 overview polish (token volume on cards, Board as a tab); [x] 0.10.9 audit log and Security-tab viewer; [x] 0.10.10 rate limits and the AUTH.md checklist walk [x] 0.10.11 OpenClaw events matched by canonical session key; [x] 0.10.12 hardening from the walk (inbound `Host` allow-list for the no-token mode, a 65-payload Markdown XSS corpus in the renderer and the browser test, `read_only` and `cap_drop` in the compose example, an advisory gate in CI, SECURITY.md).
- [ ] **B. Connector plugin interface (0.11.x):** [x] 0.11.0 manifest, `ctx` (options, `secret`, `log`, `state`), loader for a mounted directory, capability model, built-ins declare capabilities, load failures shown in Settings (guide: [WRITING-A-CONNECTOR.md](WRITING-A-CONNECTOR.md)); [x] 0.11.1 conformance kit with the canary-secret check (the built-ins pass; it found and fixed three secret leaks in their error messages); [x] 0.11.2 schema-driven Settings form (secret fields write-only; edits are an overlay on config.json, validated by field).
- [x] **Claude connector (0.12.0):** Claude through the Anthropic Messages API with the user's own API key: streaming text, thinking, web search as tool cards, cancel, exact token stats, model choice, conformance kit, fixtures (from the documented stream; a live capture is `npm run capture:claude`). Codex follows as a command-line agent with the runner (step D).
- [ ] **C. Multi-user core (0.13.x, after the connectors):** isolation tests first; Better Auth and trusted-proxy; per-user data; per-user secrets, roles, user management, shared connectors.
- [ ] **D. New connectors (0.13.x):** [x] 0.13.0 runner sidecar and the `cli` connector with Codex, Qwen Code and OpenCode presets, tested against real captures and the real runner (live model quality untested; [RUNNER.md](RUNNER.md)); [ ] ACP; [ ] Claude Code direct; [ ] approvals; [ ] per-user containers.
- [ ] **E. Release hardening (0.14.x):** reconnect banner; container hardening, SBOM, CVE scan; five-minute CI job, SECURITY.md, templates; SECURITY-REVIEW.md and final checklist.
- [ ] **F. Settings polish (before release):** [ ] connector cards in Settings → Connectors start collapsed to one line (avatar, name, type, reachability badge) and open on a click, so a hub with many agents is not one long page; an opened card stays open across a redraw, as the settings panel already does; [ ] a cleaner Usage tab with the stats that matter day to day (per agent: runs, tokens, speed, failures; the management LLM in its own smaller block; which numbers stay is decided with the owner before building); [ ] the old name gone: the deprecated `REMUDA_*` environment aliases (including `REMUDA_MANAGER_KEY`) log a warning naming the `TROPILLA_*` variable for one release, then are removed with their tests, and the leftover mentions in `.env.example` and docs go; the history in this roadmap and the changelog stays.

### Overview roadmap (designed, not scheduled)

From [OVERVIEW-DESIGN.md](OVERVIEW-DESIGN.md), after cards and the timeline ship:

- [ ] **Needs-you inbox**: runs waiting on the user (approval, question, failure) in one list with a badge; depends on human-in-the-loop events.
- [ ] **Pinned chats**: pinned to the top of the sidebar and the home view.
- [ ] **Sidebar chat filters**: by agent, model, project and state.
- [ ] **External task link**: a link chip on a chat (for example a card on a Kanban board); Tropilla does not sync or own tasks.

## Suggested order

0.2 (daily use) → 0.3 (accounts + web config and enableable connectors) → 0.4 (reverse connector) → 0.8 (Hermes and OpenClaw sync) → public release →
0.5 (hosted) → more connectors driven by what users ask for.

## Name

**Tropilla** (decided 2026-11-10). A tropilla is a troop of horses that travels together behind a lead mare wearing a bell, the *madrina*: the app keeps all your agents together in one place. It succeeds the working name **Remuda** (a remuda is the string of spare saddle horses a rider swaps between), which other projects in the same space already use; Corral and Switchyard were rejected earlier for the same reason. Keep the theme light: a brand mark and a few friendly terms in docs, no theme vocabulary in code or APIs.

The tagline is *Lightweight agent management*. The artwork (teal rider on a galloping horse whose lasso turns into a small network graph) is the owner's and may be regenerated later; `tools/make-logo.py` rebuilds every asset from the original in `docs/assets/`.

Rename (0.6.9): the name is spelled in one place per side (`src/core/product.ts`, `PRODUCT_NAME` in the page). Environment variables are `TROPILLA_*`; `REMUDA_*` (including `REMUDA_MANAGER_KEY` for the management LLM key) keeps working as a deprecated alias and `AGENT_HUB_*` still wins when set. The data directory, database file and browser storage keys never carried the name, so nothing is migrated. Not a trademark search: do that before the first public release.
