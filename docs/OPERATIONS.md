# Operating Tropilla

Short notes for running a hub you care about: where the data is, how to back it up, what a restart does and how to watch it.

## Where the data is

Everything the hub stores is one SQLite file, `hub.db`, in the data directory (`TROPILLA_DATA_DIR`, `/data` in the container, the `hub-data` volume in `docker-compose.example.yml`): chats and their event log, projects, settings, the search index, the audit logs of automatic moves and renames, proposals and Organize jobs. Configuration lives in `config.json` and `.env`, which are yours and not in the database. The Wrangler key and the agent keys are never stored in the database; they come from environment variables.

**Chats contain whatever was pasted into them** (keys, documents). Treat the database file and its backups like the secrets they may hold.

## Backup

`hub.db` uses SQLite's default journal, so copying the file while the hub is writing can capture a half-written state. Use one of these:

1. **Online, consistent (recommended).** `VACUUM INTO` writes a complete, compacted copy while the hub keeps running:

   ```sh
   docker compose exec hub node -e "
     const { DatabaseSync } = require('node:sqlite');
     new DatabaseSync('/data/hub.db').exec(\"VACUUM INTO '/data/backup-$(date +%F).db'\");"
   docker compose cp hub:/data/backup-$(date +%F).db ./backups/
   ```

   (Outside Docker: the same two lines against your data directory.) The copy opens with any SQLite tool.
2. **Stop, copy, start.** `docker compose stop hub`, copy `hub.db` (or tar the volume), `docker compose start hub`. Runs that are streaming at that moment are lost, so pick a quiet time.
3. **A volume snapshot** (ZFS, LVM, your hypervisor) is as good as option 2 when taken while the hub is stopped, and crash-consistent otherwise.

To restore, stop the hub, replace `hub.db` in the data directory with the backup, start it. The hub migrates an older file in place on start.

**Export.** The file is plain SQLite: `sqlite3 backup.db "select thread_id, type, json from events order by thread_id, seq"` gives every chat event as JSON; `threads`, `projects` and `settings` are ordinary tables. There is no separate export format yet.

## What a restart does

- Detached agent runs stop with the process; the chat keeps what had been stored so far.
- A **running Organize job** is stored after every chat. After a restart it carries on from the next chat (the list shows "resumed after a restart"); if the Wrangler is no longer set up it is marked cancelled with the reason.
- Automatic sorting and renaming pick up their backlog on start when they were left on.

## Health

`GET /healthz` (alias `/api/health`) answers without a token as soon as the server is up, so monitors and the container health check can use it. The Compose example declares a health check against it; `docker compose ps` shows `healthy`, and CI's quick start fails if it does not. It says the process is serving, not that agents or the Wrangler are reachable: **Settings → Test connection** and the per-connector check cover those.

## Signing in, proxies and API tokens

**Behind a reverse proxy, name it:** set `trustedProxies` in `config.json` (addresses or IPv4 CIDRs) or `TROPILLA_TRUSTED_PROXIES` (comma separated). Only then is the proxy's `X-Forwarded-For` believed; without it every user behind the proxy counts as one client for the back-off, the rate limits and the audit log. List the proxy itself, not whole networks that other things (such as the runner) are on.

**Rotating the access token** signs every browser out and revokes all API tokens at the next start. Use a random token of 16 characters or more (`openssl rand -hex 24`).

The page asks for `TROPILLA_TOKEN` once and then keeps an `HttpOnly` session cookie ([AUTH.md](AUTH.md)). Scripts send `Authorization: Bearer <token>`, or better, their own **API token**.

**What an API token cannot do:** manage tokens, read the audit log, change settings or credentials, or run a connection test.

**API tokens, in the UI (Settings, Security):** give the token a name, choose when it expires (30, 90 or 365 days, or never) and whether it is **read-only** (it may only read: every write answers 403), and press Create. The token is shown **once**, in a highlighted box with a Copy button; afterwards the list shows only a masked hint (the last four characters), when it was created, when it was last used (recorded at most once a minute), when it expires, and a read-only badge. **Revoke** asks for a confirmation and takes effect at once; an expired token is refused and shown as expired. The list never contains a token or its hash, and token values are never logged. An API token cannot create or revoke tokens; the shared token and a signed-in browser can.

The same from a script (the UI is the first choice, this is the second):

```sh
curl -s -H "Authorization: Bearer $TROPILLA_TOKEN" -H 'content-type: application/json' -d '{"name":"backup script","expiresInDays":90,"readOnly":true}' https://hub.example.com/api/tokens   # shown once
curl -s -H "Authorization: Bearer $TROPILLA_TOKEN" https://hub.example.com/api/tokens                                                              # list, no secrets
curl -s -X DELETE -H "Authorization: Bearer $TROPILLA_TOKEN" https://hub.example.com/api/tokens/3                                                  # revoke
```

**No token, a public name:** with no access token the hub only answers `localhost`, an IP address or a host listed in `allowedOrigins` (or `TROPILLA_ALLOWED_ORIGINS`, comma separated), and answers `421` to anything else: that is what stops a DNS-rebinding web page from reaching a loopback hub. A hub with a token answers any `Host`. Behind a reverse proxy: keep `Host` as the browser sent it (or send `X-Forwarded-Host`), set `X-Forwarded-Proto https` so the cookie is `Secure`, and have the proxy append the client address to `X-Forwarded-For` (the failed-login limiter uses the last entry when the peer is a private address). A rewritten `Host` without `X-Forwarded-Host` makes logins answer 403 "cross-origin request refused"; `allowedOrigins` in the config lists extra public origins. Too many wrong tokens answer 429 with `Retry-After`. `maxBodyBytes` (default 1000000) and `maxStreams` (default 100) are config keys.

## The audit log

Settings → Security shows the audit log: who did what and when. It records sign-ins (successful, failed, locked out), refused credentials, API token create and revoke, secrets saved or removed, Wrangler and update-check settings, agent name and color changes, agent settings changes (the field names, never a value), Clear usage, a stuck-run reset, and a deleted chat (by id, never its title).

- **What a row holds:** a time, what happened, how the request was authenticated (`token`, `session`, `api-token`, or `open` when the hub has no token), the client address (the same one the login limiter uses: behind a proxy on a private address, the last `X-Forwarded-For` entry), and a short fact such as `d apiKey` or `ci script, read-only, 30 days`. **Never** a secret, a token, a key, a URL or message text.
- **Failures fold:** repeated failed sign-ins from one client inside a minute are one row with a count.
- **Retention:** 365 days by default, `TROPILLA_AUDIT_DAYS` (30 to 3650) to change it; pruned every six hours with the usage numbers. **Clear usage does not clear it**, and no endpoint deletes it. To empty it, stop the hub and delete the rows from `audit_log` in `hub.db` yourself.
- **API:** `GET /api/audit?group=access|tokens|secrets|changes&before=<id>&limit=<1-200>`, newest first; an API token cannot call it.
- **The user:** each row also names the account that acted (`user`, a user id; card 52). Without a provider sign-in that is always the owner (or the user an API token belongs to). User accounts created or changed (role, disabled, granted agents), sign-in invites and linked or unlinked provider logins are rows too, by id, never by name or address.

## Users and roles

Every chat, project, proposal, organize job, browser session and API token belongs to a user (card 52). A hub that ran before accounts has exactly one user, the **owner**: the first admin, created on the first start, who owns everything that existed; the access token, its sessions, older API tokens and a hub without a token all act as the owner, so a single-user install behaves as before.

- **Roles:** `admin` (settings and credentials, agents, runners, the audit log, usage across users, users) and `member`. Nobody, admins included, can read another user's chats, projects, search hits or tokens: those answer 404.
- **Agents:** a member uses only the agents an admin granted them (none by default); an admin uses every agent. Taking a grant away keeps the member's chats readable but refuses new messages to that agent (`403 AGENT_NOT_ALLOWED`).
- **In the page:** *Settings, Users* (admins only; a member does not see the tab): one line per account, a click opens name, role, agents, sign-in and disabling. New sign-ups that wait for approval stand on top. Taking an agent away, a role change, revoking an invite, unlinking and disabling ask once more before they happen.
- **API:** `GET /api/me` (who is asking), `GET /api/users`, `POST /api/users {name, role, agents}`, `PATCH /api/users/:id {name, role, disabled, agents}` (admins only). The owner cannot be demoted or disabled, and nobody can demote or disable themselves. A disabled user's sessions and API tokens stop working at once; their data stays.
- **Signing in as a user:** with an OpenID Connect provider (next section); an admin can also issue an API token for scripts. Without a provider, the access token and its sessions are the owner's.
- **Not yet:** local passwords, per-user gateway keys.

## Sign-in with OpenID Connect

Optional (docs/AUTH.md stage 3). People sign in at your identity provider (Authelia, Authentik, Keycloak, Zitadel, a hosted one: anything that speaks OpenID Connect discovery and the authorization code flow) and come back to the hub signed in as their own user. The access token stays: it is the owner's way in, to send the first invites and when the provider is down. Without an `oidc` block nothing changes.

**1. Register the hub at the provider** as a confidential client: the redirect URL is `<publicUrl>/api/auth/oidc/callback`, the grant is `authorization_code`, PKCE with `S256`, the scopes `openid profile email`, and the token endpoint authentication `client_secret_basic` (or `client_secret_post`, see `tokenAuthMethod`). An Authelia client block, with placeholders:

```yaml
identity_providers:
  oidc:
    clients:
      - client_id: 'tropilla'
        client_name: 'Tropilla'
        client_secret: '<the digest of the client secret: authelia crypto hash generate pbkdf2>'
        public: false
        authorization_policy: 'two_factor'
        require_pkce: true
        pkce_challenge_method: 'S256'
        redirect_uris:
          - 'https://hub.example.com/api/auth/oidc/callback'
        scopes: ['openid', 'profile', 'email']
        response_types: ['code']
        grant_types: ['authorization_code']
        token_endpoint_auth_method: 'client_secret_basic'
```

**2. Configure the hub.** In `config.json`:

```json
{
  "oidc": {
    "issuer": "https://auth.example.com",
    "clientId": "tropilla",
    "clientSecretFile": "/run/secrets/tropilla_oidc_client_secret",
    "publicUrl": "https://hub.example.com",
    "label": "Authelia"
  }
}
```

| Key | Environment variable | Meaning |
|---|---|---|
| `issuer` | `TROPILLA_OIDC_ISSUER` | The provider's issuer URL; `/.well-known/openid-configuration` under it is read, and the issuer it reports must be this one. `https://` only, unless `allowHttp` is true. |
| `clientId` | `TROPILLA_OIDC_CLIENT_ID` | The client id registered at the provider. |
| `clientSecretFile` | `TROPILLA_OIDC_CLIENT_SECRET_FILE` | A file holding the client secret (a Docker or Kubernetes secret). |
| `clientSecretEnv` | | The variable holding the client secret when there is no file; default `TROPILLA_OIDC_CLIENT_SECRET`. A secret in the config file itself is refused. |
| `publicUrl` | `TROPILLA_OIDC_PUBLIC_URL` or `TROPILLA_PUBLIC_URL` | The address people open the hub at, an origin without a path. The redirect URL is built from it, never from the request's `Host`. |
| `label` | `TROPILLA_OIDC_LABEL` | The button text, *Sign in with &lt;label&gt;*. |
| `signup` | `TROPILLA_OIDC_SIGNUP` | `invite` (default) or `approval`: the starting value of the sign-up policy below. An admin's choice in *Settings, Users* or the API wins. |
| `scopes` | | Default `["profile", "email"]`; `openid` is always sent. |
| `tokenAuthMethod` | | `client_secret_basic` (default), `client_secret_post`, or `none` for a public client (PKCE only, no secret). |
| `allowHttp` | | Allow an `http://` issuer (a provider on the same machine). Off by default. |
| `maxPendingSignups` | | In `approval` mode, how many new accounts may wait for an admin at once (default 20, 1 to 1000). |
| `providerSignOut` | `TROPILLA_OIDC_PROVIDER_SIGN_OUT` | `true`: *Sign out* also ends the session at the provider, see below. Off by default. |

An environment variable that is set wins over the file's field, so a Docker deployment can configure everything with variables. The hub refuses to start with `oidc` but no access token, or with no client secret. The provider is an outbound URL like any other: one on a private or tailnet address needs an `allowedHosts` entry (or `allowPrivateUrls`), see [Outbound URLs](#outbound-urls). The hub reads the provider's metadata once at start in the background (a failure is logged and retried at the first sign-in). **The image** includes the OpenID Connect client (`openid-client` and its two dependencies, all MIT, about 1.1 MB); it is loaded only when `oidc` is set. Running from a checkout without Docker, run `npm ci --omit=dev` once; without the package the hub refuses to start with `oidc` set and says so.

**3. Who may sign in.** A provider login is matched on its issuer and subject (`sub`), never on its e-mail address; the address and name only fill in the profile. The **sign-up policy** decides what happens to a login the hub does not know yet:

- **`invite` (default):** only accounts an admin made. The admin adds the user in *Settings, Users* (or `POST /api/users {name, role, agents}`), creates an invite link for them, and sends it. The link is shown once. The invite works **once**, for **72 hours**; a new invite for the same user replaces the old one, and *Revoke invite* (`DELETE /api/users/:id/invite`, by whoever may make one) ends it early. Opening the link shows a page that names the account ("Continue as <name>") before anything is linked, so someone who got a forwarded link can stop there; whoever presses Continue and signs in has their provider login linked to that account, so send it privately. To be stricter, limit it to an address: `{"email": "person@example.com"}` makes it complete only for a login whose provider reports that address as verified. **Who may invite whom:** the owner's account only by the owner (or the access token, which acts as the owner), another admin's account only by the owner, members by any admin. An account that already has a linked login gets no invite (`409`): unlink it first, which is audited and ends that user's browser sessions. Unlinking the owner's or another admin's login, and changing an admin's role, are for the owner only; an admin unlinks their own login or a member's. A role change or disabling an account voids its open invites, and an invite for an account that is (by then) the owner's or an admin's only completes when the owner made it. The invite code is in the link's query string, so it can appear in a proxy's access log; it works once and expires, but treat the link like a password until it is used.
- **`approval`:** a first sign-in creates a **member that stays disabled** until an admin presses *Approve* in *Settings, Users* (`PATCH /api/users/:id {disabled: false}`); the page tells the person to wait. Use it only with a provider where every account is someone you know. At most `maxPendingSignups` (default 20) new accounts wait at once; further first sign-ins are refused until an admin enables or handles some.

Either way a member gets no agents until an admin grants them, and an identity already linked to one account is never moved to another (unlink it first).

```sh
curl -s -H "Authorization: Bearer $TROPILLA_TOKEN" https://hub.example.com/api/users                                                  # users, with their linked logins
curl -s -H "Authorization: Bearer $TROPILLA_TOKEN" -H 'content-type: application/json' -d '{}' https://hub.example.com/api/users/<id>/invite   # {url, expiresAt}: shown once
curl -s -X DELETE -H "Authorization: Bearer $TROPILLA_TOKEN" https://hub.example.com/api/users/<id>/identities                          # unlink their provider logins (ends their browser sessions)
curl -s -X PUT -H "Authorization: Bearer $TROPILLA_TOKEN" -H 'content-type: application/json' -d '{"mode":"approval"}' https://hub.example.com/api/auth/signup
```

**The owner links their own login** the same way: *Create invite link* on the owner's line in *Settings, Users* (or `GET /api/users`, then an invite for the id marked `owner: true`), open the link, sign in at the provider. From then on *Sign in with &lt;label&gt;* signs in as the owner, and the access token keeps working too.

**Sessions and sign-out:** a provider sign-in opens the same session as the token login (an `HttpOnly`, `SameSite=Strict` cookie, `Secure` over HTTPS, 30 days sliding); disabling a user ends it at once. *Sign out* ends the hub's session; by default the provider's own session stays, so the next *Sign in* may go through without a password prompt. With `providerSignOut: true`, *Sign out* then sends the browser to the provider's sign-out address (OpenID Connect RP-Initiated Logout), which ends that session too and sends the browser back to the hub. Register `<publicUrl>/` (with the slash, such as `https://hub.example.com/`) as an allowed post-logout redirect URL at the provider, or it may not send people back. The provider may ask for a confirmation, and ending its session can sign the person out of other applications that use it. It works for sign-ins made after the setting is on; a login with the access token has no provider session. When the provider offers no `end_session_endpoint` (the log says so at start) or cannot be read, only the hub's session ends. Behind a proxy, set `X-Forwarded-Proto https` so the cookies are `Secure`.

**What the hub checks:** `state` (also bound to the browser by a short-lived `tropilla_oidc` cookie, so a planted callback does nothing), `nonce` and PKCE (`S256`) on every sign-in; the ID token's signature against the provider's published keys, its issuer, audience, expiry and nonce; each sign-in can be completed once. After a sign-in the browser always goes to `/` (there is no return address to abuse). Failed provider sign-ins have a back-off of their own, per client address, like wrong tokens: they never lock the access token out, and a successful provider sign-in never clears failed token attempts. Only an e-mail address the provider marks as verified is stored. The audit log records sign-ins (`oidc`), refusals with a short reason, invites created and revoked, logins linked and unlinked, by user id; never a token, a code or an address.

**Troubleshooting:** *The identity provider could not be reached*: the hub cannot read the issuer's metadata (wrong `issuer`, the SSRF guard refused a private address, TLS); the log says which. *Sign-in did not work*: the audit log has the reason (`state mismatch`: the sign-in took longer than 10 minutes or ran in another browser; `token check failed`: usually a wrong client secret, a clock that is off, or a client id that does not match). *No account for you here yet*: the login is valid but not linked; send an invite.

## Rate limits and size limits

- **Per client address** (the one the login limiter and the audit log use), in memory, so a restart resets them. Three buckets that refill continuously: `api` (every authenticated `/api/` request) **600 a minute**, `login` **20 a minute**, `write` (starting a run, creating an API token, any Wrangler call under `/api/manage/`) **60 a minute**. The page makes a handful of requests per screen, so only a runaway script or an attack reaches them.
- **Over the limit:** `429` with `Retry-After` (seconds) and `{"error":"too many requests","retryAfter":n}`. One row in the audit log per minute and client, with a count. Health (`/healthz`), the page and the icons are never limited.
- **Tuning:** `TROPILLA_RATE_LIMIT`, `TROPILLA_LOGIN_RATE_LIMIT`, `TROPILLA_WRITE_RATE_LIMIT` (whole numbers a minute; `0` switches that class off), or `"rateLimits": {"api": 600, "login": 20, "write": 60}` in `config.json`. The environment wins. Behind a reverse proxy on a private address the client is the last `X-Forwarded-For` entry, so the proxy must append the real address; otherwise every user shares one bucket.
- **Size limits:** JSON bodies over `maxBodyBytes` (1 MB) get 413, and at most `maxStreams` (100) event streams are open at once (503 after that).
- **Not a substitute for a firewall:** the failed-attempt back-off and these buckets slow a guessing run, they do not make a short token safe. Use a long random `TROPILLA_TOKEN`.

## Updates and versions

The running version is shown quietly in Settings (and under the sign-in form) and answered by `GET /api/version` (`{name, version, commit, date}`, public, like the sign-in page). The commit and date come from `build.json`, which the image writes from build arguments: `docker build --build-arg BUILD_COMMIT=$(git rev-parse --short HEAD) --build-arg BUILD_DATE=$(date -u +%F) .`.

**Update check.** By default the hub asks one public URL whether a newer release exists: a single plain `GET` (no query string, no cookies, no token, no user or instance identifier, the same request for everybody), at most once every 24 hours, with an 8 second timeout. The answer is cached in the settings table; a failure is silent and is not retried before the next day. It never downloads or installs anything. When a newer, non-pre-release version exists (pre-releases are only considered when you run one), Settings shows one muted line, "Version X is available", with a link to the release notes, and a dot appears on the Settings button. Only the source, which sees your IP address as any web server would, learns that an instance asked.

- Off for good: `TROPILLA_UPDATE_CHECK=off` in the environment, `TROPILLA_AIRGAPPED=1` (also off), or `"updateCheck": false` in the config. The Settings checkbox then shows as locked.
- Off by choice: untick **Check for updates** in Settings (saved in the hub; on by default).
- The source: `updateCheckUrl` in the config. The default is the GitHub Releases "latest" endpoint of the project (`https://api.github.com/repos/cletus-mccoy/tropilla/releases/latest`; until that repository is public the check finds nothing and says nothing). A GitHub Releases answer (`tag_name`, `html_url`, `prerelease`) or a small JSON file you host, `{"version": "1.2.3", "url": "https://.../notes"}`, both work.

## Editing an agent from the page

Settings → Connectors → *Settings* on an agent's card edits its options from a form drawn from the connector's schema (`GET /api/connector-types` lists the schemas; `GET` and `PUT /api/agents/<id>/settings` are the API). Two kinds of field:

- **Options** (addresses, model names, limits) are saved in the database as an overlay on `config.json`, which the hub never rewrites; the connector is rebuilt at once. *Reset* on a field, or `null` through the API, removes the edit so the file's value or the default applies again. Back up the data directory and the edits come with it; to move an edit into the file, copy the value across and reset it. An address is checked the way a run checks it (the cloud-metadata range is refused when you save).
- **Credentials** (API keys, tokens, passwords) are write-only: the form shows whether one is set and where from (stored encrypted, an environment variable, the config file), never the value. Typing one stores it in the encrypted store (see *Secrets*); *Remove* falls back to the environment variable or the config file.

Options the connector's schema does not list stay in `config.json`. Every change is one audit row naming the fields.

## Secrets

Keys you enter in the web UI (the Wrangler key, a connector's `apiKey`, `token`, `password` or `username`) are stored in the hub database **encrypted** with AES-256-GCM. The master key is never in the database.

- **Where the key comes from**, first match wins: `TROPILLA_SECRET_KEY` (32 random bytes, base64 or 64 hex characters: `openssl rand -base64 32`), `TROPILLA_SECRET_KEY_FILE` (a file holding that), or a file `secret.key` that the hub generates in the data directory (mode 600) on first start. The generated file protects against a leaked database or backup that leaves the key behind; it does not protect against someone who can read the whole data directory, so set `TROPILLA_SECRET_KEY` from your orchestrator's secret store for a stronger separation. **Back the key up**: without it the stored secrets cannot be read and have to be entered again.
- **Never returned.** The API answers with whether a secret is set and a masked hint (the last four characters of a long value), never the value. Stored values and bearer-looking strings are removed from error messages and run errors.
- **Env vars still work** and are the better choice when your orchestrator already manages them (`apiKeyEnv`, `tokenEnv` ... in the config). A value set in the UI wins over the env var for that field. A literal key in the config file still works but the hub warns at startup; prefer `...Env`.
- **Rotating the key:** stop the hub, then `TROPILLA_SECRET_KEY=<current> node src/server/secrets-cli.ts rotate --data ./data --out new.key` (or give the new key in `TROPILLA_NEW_SECRET_KEY`). It re-seals every secret in one pass and changes nothing if any value cannot be read; the new key goes to the `--out` file, never to the terminal. Then start the hub with the new key. `secrets-cli.ts status` lists whether every stored secret reads with the current key.
- A wrong key does not stop the hub: it logs which secrets are unreadable, and those connectors run without them until you enter the values again.

## Connectors from a directory

`TROPILLA_CONNECTORS_DIR` (or `"connectorsDir"` in `config.json`) names a directory of out-of-tree connectors, each `<dir>/<name>/connector.json` plus its module. In Docker, mount it read-only (`- ./connectors:/connectors:ro`) and set the variable to `/connectors`. They load when the hub starts; restart to pick up a change. A connector runs inside the hub process with the hub's permissions, so load only code you have read. One that cannot load (bad manifest, another connector API version, a module that throws, a taken id) is listed under Settings → Connectors → *Connectors that did not load* and in the log, and the rest load. Each agent's private state is kept in `<data dir>/connector-state/` (mode 0600): it is part of the data to back up. How to write one: [WRITING-A-CONNECTOR.md](WRITING-A-CONNECTOR.md).

## Claude (the Anthropic API)

Add an agent of type `claude` (an example is in `config.example.json`) and give it **your own API key** from the Anthropic Console: set `ANTHROPIC_API_KEY` in `.env` and name it with `"apiKeyEnv": "ANTHROPIC_API_KEY"`, or open Settings → Connectors → Settings on its card and set the key there (stored encrypted). The conversation (every turn, resent each time) is sent to Anthropic, so use a key whose terms and data handling you accept. A Claude subscription login does not work here and is never stored. Pick the model, the longest answer, extended thinking and web search in the same form. Web search is run by Anthropic and may be billed separately. Set a spending limit in the Anthropic Console: the hub counts tokens (Usage tab) but computes no cost. To check it end to end: `npm run capture:claude -- check "Say hi in three words" --max-tokens 64` records one real request (a few cents) into `fixtures/`.

## Outbound URLs

The hub refuses to call loopback, private, tailnet (100.64.0.0/10), link-local and cloud-metadata addresses, so a pasted URL cannot be used to reach things behind your firewall. A homelab usually *wants* those targets. Pick one:

- `TROPILLA_ALLOW_PRIVATE_URLS=1` in the environment (or `"allowPrivateUrls": true` in the config): private, tailnet, loopback and link-local targets are allowed. Metadata addresses stay blocked.
- Or list only what you use: `"allowedHosts": ["100.64.0.0/10", "*.ts.net", "agent.lan", "192.168.1.0/24"]`.

A blocked call fails with a message that names the host, the address class and these two options. At startup the hub logs each configured agent URL that would be refused. Details: [AUTH.md](AUTH.md), "SSRF guard".

## Wrangler failures

Calls to the Wrangler time out after 30 s (`timeoutMs`) and are retried with an exponential back-off on timeouts, network errors, 429 and 5xx (`retries`, default 2, and `retryBaseMs`, default 500; the server's `Retry-After` is honoured up to 30 s). A wrong key (401/403) or URL (404) is not retried. Every failure is shown in words in the Organize tab (a failed job explains itself and the Preferences block says when automatic sorting is struggling), never as a silent "no suggestion".
