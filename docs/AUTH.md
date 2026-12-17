# Authentication: decision record

**Status:** decided 2026-11-10 (the owner: use a vetted library, do not write our own). Design only: no auth code ships in 0.7.0.
**Numbers:** every figure below was fetched from the npm registry and the GitHub API on 2026-11-10; they will have moved by the time you read this, so re-check before acting on a close call.

## Today, honestly

- **One shared bearer token.** The config's `tokenEnv` names an environment variable. Every API call sends `Authorization: Bearer <token>`; the page stores the token in `localStorage` after the sign-in screen.
- **Constant-time compare** (`timingSafeEqual`), and the server **refuses to bind a non-loopback address without a token**.
- **Weaknesses we know about:**
  - The token is also accepted as `?token=` in the URL (it is how the first version was bootstrapped). A token in a URL leaks into browser history, proxy and server logs and `Referer` headers. The page removes it from the address bar after reading it, but the damage is done by then.
  - The token sits in `localStorage`, so any script injection reads it. There is no session, no expiry, no rotation and no per-client revocation, and no rate limit on failed attempts.
  - There are no users: everyone with the token is the owner of everything.
- **What it is good for:** one person, or one household, behind a VPN or a reverse proxy. That stays a supported mode (see the decision).

## Threat model

The hub holds credentials for agents, and agents can run code, browse and write files on their hosts. **An authentication bypass is therefore close to remote code execution on every host an agent runs on**, not just a data leak. The assets, in order: (1) the ability to send a message to an agent, (2) the stored chats (they contain whatever the user pasted: keys, documents), (3) the credentials for agents and the management LLM, (4) the SQLite file. The attackers to design for: a stranger who can reach the port, another logged-in user (once there are several), a malicious web page that makes the user's browser call the hub (CSRF, DNS rebinding), and a compromised or malicious agent or connector URL (SSRF toward the internal network). Out of scope for the hub itself: a hostile operator of the machine it runs on.

## Options evaluated

| | **Better Auth** | **openid-client + our own session layer** | **Trusted-proxy header auth only** |
|---|---|---|---|
| What it is | A TypeScript auth framework: sessions, cookies, OAuth and OIDC (generic OAuth plugin), API keys (`@better-auth/api-key`), organisations and roles, rate limiting | Panva's OpenID Connect relying-party client; we add sessions, cookies, CSRF, password hashing, API tokens, lockout ourselves | Authelia, Authentik or oauth2-proxy in front of the hub; the hub trusts `Remote-User`-style headers from allow-listed proxy IPs |
| Version, last release | 1.7.19, **2026-11-10**; 956 versions, **171 releases in the last 12 months** | 6.8.9, **2026-11-02**; 226 versions, 8 releases in 12 months | Authelia v4.39.28 (2026-09-17); oauth2-proxy v7.15.6 (2026-11-05); Authentik 2026.8.5 (2026-10-21) |
| Adoption | 18.7 M weekly npm downloads; 30.7 k GitHub stars | 23.5 M weekly downloads; 2.4 k stars | Authelia 29.6 k stars; oauth2-proxy 15.3 k; Authentik 26.3 k |
| Licence | MIT | MIT | Authelia Apache-2.0; oauth2-proxy MIT; Authentik MIT core with a separate enterprise licence (GitHub reports no single SPDX id) |
| **Security advisories (GitHub)** | **49 published: 4 critical, 24 high, 17 medium, 4 low. 37 of them in the last six months (4 critical, 18 high).** Mostly in the plugins (`sso` 10, `passkey` 5, `oauth-provider` 5, `stripe` 4, `scim` 4); the core package appears in most entries too | **0 published** | oauth2-proxy **15, including five critical authentication bypasses in 2026** (spoofed client-IP and `X-Forwarded-Uri` headers, skip-auth path confusion); Authelia 7 (one high, in 2021); Authentik 47 (several high, one critical in 2026) |
| Direct dependencies | 17 (`zod`, `jose`, `kysely`, `nanostores`, `better-call`, `@noble/hashes`, `@noble/ciphers`, adapters, ...); 2.1 MB unpacked; **no native module of its own** | **2** (`jose`, `oauth4webapi`, both zero-dependency); 222 KB | none in the hub (an extra service to run) |
| Native modules | None with the `node:sqlite` adapter. With `better-sqlite3` (its recommended driver): a native addon, 27 MB unpacked | None. Password hashing with `@node-rs/argon2` is native (13 platform packages, MIT, 3.1 M weekly downloads, last release 2026-10-06); `node:crypto` scrypt needs nothing | n/a |
| Works with plain `node:http`, no build step | **Yes**: a `better-auth/node` entry point adapts a Node request handler; plain ESM, no framework required | Yes (it is a library) | Yes |
| SQLite | `node:sqlite` is documented as supported (a Release Candidate in Node 24.15, Node 22.5 or newer), alongside `better-sqlite3` and `bun:sqlite`. **The hub already uses `node:sqlite`**, so no new database driver | We use our own store | none |
| Cookies, sessions, CSRF, rate limits out of the box | Yes: secure cookie defaults, origin checks, session management and a built-in rate limiter | **No**: ours to write and to get right | The proxy does it; the hub only sees headers |
| API tokens | Yes (separate `@better-auth/api-key` package, MIT) | Ours | The proxy cannot issue them |
| Organisations and roles | Yes (admin and organisation plugins) | Ours | Group headers, coarse |
| Migration from token mode | Add an auth module; assign existing chats to the first user | Same | None: it sits in front |
| Our code that must be security-critical | Little (integration, ownership checks) | **A lot** (sessions, CSRF, cookies, lockout, hashing, tokens) | Little, but header trust is exactly where oauth2-proxy's critical bugs were |

What the numbers say:

- **Better Auth** is by far the most active (171 releases in a year, fixes shipped the day they are published), and it is the only option that covers sessions, API keys and organisations without us writing them. The price is a **high advisory volume**: 4 critical and 18 high in six months. Most of that is in plugins we would not enable. The honest reading is a large, fast-moving project that is being audited and patched openly, not a quiet one: it needs **pinned versions, automatic updates with a review, and only the plugins we use** (core, generic OAuth, API keys, admin and organisation when multi-user arrives; never `sso`, `scim`, `stripe`, `passkey` or the OAuth provider in the first releases).
- **openid-client** has an excellent record (no advisories, two tiny dependencies) but solves one problem, OIDC login. Choosing it means writing the session, cookie, CSRF, password and token code ourselves: the thing the owner decided not to do. It is the right fallback for the OIDC part only.
- **Trusted-proxy header auth** adds no dependency and is the right answer for people who already run an identity provider, but it moves the risk to header trust: the 2026 oauth2-proxy advisories (spoofed `X-Forwarded-*` headers, a health-check bypass) are the exact failure mode. It must never be the only gate when the port is reachable without the proxy.

## Decision

1. **Primary: Better Auth** for everything beyond the single token (local accounts, OIDC login through its generic OAuth plugin, sessions, API keys, later organisations and roles). Constraints:
   - an **opt-in module** (`src/auth/`, loaded only when the config selects an auth mode other than `token`), so **the core keeps zero runtime dependencies**; the image gets the dependency only when built with the auth module (a build argument), so the default image stays dependency-free;
   - the **`node:sqlite` adapter** on a **separate database file** (`auth.db`, next to `hub.db`): no native module, the same Node version rule as the hub (22.18 or newer), and the auth tables can be inspected, backed up or removed on their own;
   - **only the plugins we need**, versions pinned exactly, updates through the dependency bot with a changelog read, and a watch on the project's GitHub security advisories;
   - Apache-2.0 compatible: MIT is.
2. **Fallback**, if Better Auth turns out too heavy or its advisory rate does not settle: **`openid-client` for OIDC login plus a thin session layer of our own on `node:crypto`** (scrypt for passwords, hashed random session ids on the server, `HttpOnly` `SameSite=Strict` cookies), keeping the scope to what the first hosted users need. Accept that this is more of our own security code, and put it behind the same interfaces so the choice can be reversed.
3. **Stage 2 is trusted-proxy header auth** (no library): for operators who already run Authelia, Authentik or oauth2-proxy.
4. **The single token stays**, as the homelab mode and the default. It is hardened, not removed.

## Stages and concrete steps

### Stage 1: harden the token mode (small, no dependency) — **built in 0.9.0**

What shipped, and the one deliberate difference from the plan below:

- **Login and cookie:** `POST /api/login {token}` checks the same `TROPILLA_TOKEN` and sets an opaque session in a `tropilla_session` cookie (`HttpOnly`, `SameSite=Strict`, `Path=/`, 30 days sliding, `Secure` when the request came over HTTPS or `X-Forwarded-Proto: https`). Only a SHA-256 hash of the session id is stored (table `auth_sessions` in `hub.db`; the separate `auth.db` is for the stage 3 library). `POST /api/logout` ends it on the server. `GET /api/session` says whether the caller is signed in. The page no longer keeps the token anywhere.
- **No tokens in URLs:** the API refuses `?token=` (and says so). The one exception is the page load `/?token=...`, so bookmarks made by older versions still work: it exchanges the token for the cookie, redirects to `/` and logs a warning. A token an older page left in `localStorage` is exchanged for a session once and removed.
- **Scripts:** `Authorization: Bearer <token>` is unchanged. **Revocable API tokens** (`POST /api/tokens {name}` returns a `tpk_...` token once; `GET /api/tokens` lists them without the secret; `DELETE /api/tokens/:id` revokes): stored hashed, usable as a Bearer, unable to manage tokens themselves.
- **Client address** (0.14.0): the TCP peer; `X-Forwarded-For` is read only from a peer listed in `trustedProxies`. A change of the access token revokes all sessions and API tokens. With no token, a state-changing request from another web page is refused and a body must be `application/json`.
- **Failed attempts:** per client address, five free tries, then a lockout that doubles each time it ends (1 s, 2 s, ... capped at 5 minutes) with `Retry-After`; it blocks the right token too while it lasts. The address is the TCP peer; behind a proxy on a private address it is the **last** `X-Forwarded-For` entry (the one the proxy added), never an entry a client could choose. No token is ever logged.
- **CSRF:** a state-changing request authenticated by the cookie must come from this origin: `Origin` must match `Host` (or `X-Forwarded-Host`, or an entry of `allowedOrigins` in the config), and with no `Origin` the browser's `Sec-Fetch-Site` must be `same-origin` or `none`. A Bearer header is not an ambient credential and is exempt.
- **Headers:** a Content-Security-Policy that allows the page's one inline script by its SHA-256 hash and nothing else (`script-src 'sha256-...'`, no `unsafe-inline` for scripts), `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, a restrictive `Permissions-Policy`, and `Cache-Control: no-store` on API answers. Styles still allow inline `style` attributes.
- **Limits:** JSON bodies larger than `maxBodyBytes` (default 1 MB) get 413 whether declared or streamed, broken JSON gets 400, and at most `maxStreams` (default 100) event streams are open at once (503 after that). Since 0.10.10 there are also per-client rate limits (600 API requests, 20 sign-ins and 60 work-starting requests a minute, `429` with `Retry-After`): see [OPERATIONS.md](OPERATIONS.md).
- **Not in this stage:** accounts, roles and per-user data (stages 2 and 3).

**Migration:** nothing to change. `TROPILLA_TOKEN` (or the config's `tokenEnv`) is the same variable, the same token logs in, and scripts keep sending it as a Bearer header. Behind a reverse proxy, pass `Host` through unchanged (Caddy and nginx's `proxy_set_header Host $host` do); if your proxy rewrites `Host`, send `X-Forwarded-Host` or list the public origin in `allowedOrigins`, otherwise the login and every cookie-authenticated write answer 403 "cross-origin request refused".

The plan as written, for reference:

- **Drop `?token=`.** Authentication by header, or by an `HttpOnly`, `Secure` (when HTTPS), `SameSite=Strict` cookie set by a login `POST`; the page stops using `localStorage` for the token. Keep a one-release grace period with a loud log line.
- **Rate-limit failed attempts** per client address (exponential delay, a short lockout), and log them without the token.
- **CSRF protection** for cookie-authenticated state changes: `SameSite=Strict` plus an `Origin`/`Host` check on every non-GET request.
- **Security headers:** a Content-Security-Policy (the page is one file with inline script, so a nonce or a hash), `X-Content-Type-Options`, `X-Frame-Options`/`frame-ancestors`, `Referrer-Policy: no-referrer`.
- **Request size limits** on JSON bodies and a cap on concurrent streams.
- **SSRF guard** (built, below).
- **Tests:** the cookie flags; a request with the token in the query string is refused; ten wrong tokens trigger the delay; a cross-origin `POST` with a valid cookie is refused; headers are present; an oversized body gets 413.

### Stage 2: trusted-proxy header auth

- Config: `auth: { mode: "proxy", trustedProxies: ["10.0.0.0/8"], userHeader: "Remote-User", groupsHeader: "Remote-Groups" }`.
- Trust the headers **only when the TCP peer is in `trustedProxies`**; otherwise strip them and fall back to token or refuse. Never use `X-Forwarded-For` for trust decisions beyond the peer address. Refuse to start in proxy mode with an empty allow-list.
- Documented recipes for Authelia, Authentik and oauth2-proxy forward-auth, each with the one setting people get wrong.
- **Tests:** a spoofed `Remote-User` from an untrusted peer is ignored; from a trusted peer it is accepted; header injection through the path or the query does not matter; the health endpoint does not bypass.

### Stage 3: accounts with Better Auth (opt-in module)

Isolation first, features second.

1. **Isolation tests before any feature** (built, card 52: users and owners in `hub.db`, every route scoped, `test/isolation.test.ts`; the hub's `users` table holds who someone is to the hub and their role, whatever signs them in later maps onto it): add `owner_id` to threads, projects, events access, search, auto-organize moves and title changes and settings; write a test matrix with two users proving that user B can never list, read, stream, search, patch, delete or undo anything of user A (every route, including `GET /api/search`, `/api/threads/:id/events`, `/api/auto/*`, `/api/manage/*`). These tests exist and fail before the feature is switched on.
2. **Module wiring:** Better Auth on `auth.db` through the `node:sqlite` adapter, mounted under `/api/auth/*` by the plain `node:http` server; the hub's own routes read the session from it.
3. **Sign-in methods:** OIDC through the generic OAuth plugin first (no passwords to store); local email-and-password after that, with Better Auth's hashing and its rate limiter. No email reset until the hosted stage (no outbound mail before then).
4. **Migration from token mode:** existing chats and projects have no owner. On the first start in accounts mode the first user created (or the one named in the config) becomes the owner of all existing data; the old token keeps working as a **legacy admin token** for scripts until it is switched off. A test migrates a populated database.
5. **API tokens:** per-user keys through `@better-auth/api-key`, hashed at rest, scoped (read-only or run), shown once, revocable.
6. **Roles:** `admin` (settings, connectors, management LLM) and `member`; connectors stay operator-owned until the hosted stage.
7. **Tests:** session expiry and revocation, cookie flags in accounts mode, lockout, an API key cannot exceed its scope, the legacy token cannot be used once disabled, the isolation matrix again with API keys and with cookies.

### Stage 4: hosted

Do not build sign-up, password reset, e-mail verification, MFA or abuse handling ourselves. If Better Auth's coverage is not enough, evaluate an external identity layer (Zitadel, Ory, or a hosted provider) behind the same OIDC integration from stage 3, and keep Tropilla a relying party. Per-user connectors move to the reverse connector (an agent-side process that dials out), so the hosted hub never needs inbound access to a user's network.

## SSRF guard for outbound URLs (built, 0.10.0)

Every URL the hub fetches goes through one guard (`src/core/netguard.ts`): connector URLs (OpenAI-compatible, Hermes, Agent Zero, OpenClaw), the Wrangler base URL, the agent health check and the update check.

- The host is resolved and **every** address must be public. A name with one private answer among public ones is refused.
- Refused by default: loopback, private ranges, the CGNAT range 100.64.0.0/10 (where tailnet addresses live), link-local, cloud metadata addresses (169.254.169.254, 169.254.170.2, 100.100.100.200, fd00:ec2::254), unspecified, multicast and reserved ranges. IPv4-mapped IPv6 is unwrapped first.
- Only `http`, `https` (and `ws`, `wss` for OpenClaw) are allowed, and a URL with a user name or password is refused.
- Redirects are followed by hand, at most 5, and each hop is checked again. A POST that is redirected becomes a GET without its body.
- Opt-in: `allowedHosts` (hostnames, `*.suffix`, IPs, IPv4 CIDRs) always pass; `allowPrivateUrls: true` or `TROPILLA_ALLOW_PRIVATE_URLS=1` opens private, tailnet, loopback and link-local. Metadata, unspecified, multicast and reserved addresses stay blocked unless an `allowedHosts` entry names them.
- Saving a Wrangler URL in Settings runs the same check and shows the reason inline. At startup the hub logs every configured agent URL the guard would refuse.
- Residual risk: the check resolves the name and `fetch` resolves it again, so a DNS-rebinding answer that changes between the two is not caught. Pinning the address would break TLS name checks; the mitigation is that a rebinding attacker needs control of a name you configured.

## Secrets at rest

**Built in 0.10.1** (`src/server/secrets.ts`, operator guide in [OPERATIONS.md](OPERATIONS.md#secrets)): the single-user store below, with AES-256-GCM, a versioned envelope that binds the secret's name, a key from the environment, a key file or a generated file, a rotate command, and redaction. Per-user secrets and the key-per-record wrapping described under Accounts and hosted come with stage 3.

- **Single-user:** unchanged. Keys come from environment variables named in the config (`apiKeyEnv`); the database holds no secret; no API response contains one (there are tests for that).
- **Accounts and hosted:** per-user connector credentials are stored encrypted with AES-256-GCM (`node:crypto`), a key per record wrapped by a master key from the environment or a key service; the master key never in the database or the logs; rotation is re-wrapping. Session ids are stored hashed. API tokens are stored hashed and shown once. Logs never contain a token, a cookie or a request body.

## Pre-release security review checklist

- [~] No credential in the repository, the image, the logs or any API response (grep, and a test that walks the API). Stored secrets are encrypted and never returned (0.10.1); the full API walk lands with the pre-release review.
- [x] Auth on every route except the health endpoint, the page and its static assets; a test enumerates the routes and checks each answers 401 without credentials, for every method (0.10.10, `test/limits.test.ts`). The list is explicit: add a new route to it.
- [x] Token mode: no `?token=` (except the one-time bookmark exchange that sets the cookie and redirects); cookie flags; failed-auth back-off; constant-time comparison; sign-in and API rate limits (0.10.10); the audit log records failures (0.10.9). Tests in `test/auth.test.ts`, `test/audit.test.ts`, `test/limits.test.ts`.
- [x] CSRF and `Origin` checks on state-changing requests (done, tested); no CORS header is ever sent (tested, 0.10.10). **Inbound `Host` allow-list (0.10.12):** with no access token the hub answers `421` to a `Host` that is not `localhost` (or `*.localhost`), an IP literal or listed in `allowedOrigins` (a host, or the host of an origin; `TROPILLA_ALLOWED_ORIGINS` adds to the list), so a DNS-rebinding page, whose name is re-pointed at the hub but whose requests still say `Host: evil.example`, gets nothing. A rebinding name is never an IP literal: the browser sends what was typed. With a token set every request needs a credential the rebinding page lacks (the cookie is `SameSite=Strict`, the `Origin` check applies), so any `Host` passes and a proxy or tailnet name keeps working. A refusal is a row in the audit log. Tests in `test/auth.test.ts`.
- [x] Security headers and a Content-Security-Policy that the page actually satisfies (`test/auth.test.ts` checks the header and the hash of the inline script; the browser test loads the page under it).
- [x] The Markdown renderer cannot inject script; agent output is untrusted input (0.10.12). A corpus of 65 known payloads (script and event handlers, `javascript:`, `data:` and `vbscript:` links, SVG and MathML mutation XSS, attribute breaking through links, tables, headings, quotes, lists and code fences) in `test/xss-corpus.json` runs twice: through the renderer with a strict allow-list check (after removing every tag the renderer may emit, no angle bracket may remain), and through the real page in the browser test (no script runs, no forbidden element, no `on*` attribute, every link is http or https). The corpus found one real bug, fixed in the same release: a link address containing `*b*` gained `<em>` markup inside its `href`.
- [x] SSRF guard on every outbound URL; redirects are checked per hop (0.10.0).
- [x] Request, body and stream limits; no unbounded memory per connection: body limit with 413, 100 event streams, per-client rate limits (0.10.10), at most 5000 tracked clients, bounded failed-attempt table.
- [x] Container: non-root user (`USER node`), minimal base (`node:22-alpine`), a vulnerability scan in CI (`scripts/scan.sh`), and in `docker-compose.example.yml` (0.10.12) `read_only: true` with a `/tmp` tmpfs, `cap_drop: [ALL]`, `no-new-privileges` and a process limit. Checked by running the image with exactly those flags: it starts healthy, the database and the secret key are written to `/data`, a chat runs, `/app` refuses writes. The image still has the shell tools of Alpine.
- [x] Dependencies: the licence gate runs in CI (`npm run licenses:check`); so does an advisory gate (`npm run advisories`, `tools/audit.ts`, 0.10.12): it fails on a high or critical advisory in a production dependency, only reports development tools, and passes loudly when the registry cannot be reached. There are no production dependencies today, so it holds the line for the auth module. **Still to write:** the update routine for the auth module (it arrives with Better Auth).
- [x] Isolation tests for multi-user (stage 3) pass and run in CI (`test/isolation.test.ts`, card 52): the two-user matrix over every per-user route with an API token and with a session, the admin-only routes for a member, the migration of a populated pre-accounts database. To repeat with the sign-in of stage 3 once it exists.
- [~] A written vulnerability-reporting path (`SECURITY.md`, rewritten in 0.10.12) with a first-response promise (a few days) is in place. **Open (owner): a monitored contact address** (the file has one clearly marked placeholder) and the private advisory feature switched on for the public repository.
- [ ] A short threat-model review by someone other than the author.

## Sources (fetched 2026-11-10)

npm registry (`registry.npmjs.org`) and the npm downloads API for `better-auth`, `@better-auth/api-key`, `openid-client`, `jose`, `oauth4webapi`, `@node-rs/argon2`, `better-sqlite3`; GitHub API for `better-auth/better-auth`, `panva/openid-client`, `oauth2-proxy/oauth2-proxy`, `authelia/authelia`, `goauthentik/authentik` (repository data, latest release, published security advisories); the Better Auth documentation page on the SQLite adapter (drivers and the `node:sqlite` Release Candidate note). Not verified here: any claim of OpenID certification for `openid-client`, and Better Auth's internals; check both before implementing.
