# Security policy

## Reporting a vulnerability

Please report it privately and do not open a public issue. Use the repository's private vulnerability reporting (security advisory) feature, or write to the maintainers at the address listed in the repository's profile. TODO before the first public release: set the contact address here.

Include what you found, how to reproduce it, and the version. You will get an acknowledgement within a few days. We aim to fix confirmed issues quickly and will credit you in the release notes if you wish.

## Supported versions

Only the latest release receives fixes while the project is pre-1.0.

## Scope and design notes

- The hub is meant to run behind your own access control. It has one shared access token (`tokenEnv` in the config); it refuses to bind a non-loopback address without one. Use TLS (a reverse proxy) when exposing it beyond localhost.
- Agent credentials and the management LLM key are read from environment variables named in the config; the database stores only non-secret settings, and the API never returns a secret.
- Connectors call the URLs you configure. `allowedHosts` restricts which hosts connectors may reach (a guard against server-side request forgery); leave it set when the config is edited by anyone but you.
- The page renders agent output through a sanitising Markdown renderer; reports of a way around it are welcome.
- The hub keeps an audit log (Settings → Security, `GET /api/audit`) of sign-ins, failed attempts, token and secret changes and settings changes: who, from where, what, never a value. It is kept 365 days (`TROPILLA_AUDIT_DAYS`) and is not deleted by any API call. See [docs/OPERATIONS.md](docs/OPERATIONS.md).
- Failed sign-ins back off per client, and every client has request budgets (600 API requests, 20 sign-ins, 60 work-starting requests a minute; `429` with `Retry-After`). They slow a guessing run; use a long random token. See [docs/OPERATIONS.md](docs/OPERATIONS.md).
