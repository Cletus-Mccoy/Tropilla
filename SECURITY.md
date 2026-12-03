# Security policy

## Reporting a vulnerability

Please report it **privately**, and do not open a public issue.

- **Preferred:** use this repository's private vulnerability reporting: *Security → Report a vulnerability* (a GitHub security advisory). Only the maintainers can see it, and we can work on a fix with you in a private fork.
- **By e-mail:** kasper.daems@kadanskonsult.be

Include what you found, how to reproduce it (the smallest request, payload or config that shows it), the version (Settings → About, or `GET /api/version`) and what you think an attacker gains. Please do not test against a hub you do not own, and do not read or change other people's data.

**What to expect:** an acknowledgement within 3 working days, an assessment within 10, and a fix or a dated plan for confirmed issues as quickly as we can. We will tell you when it is released and credit you in the release notes if you wish. We ask for coordinated disclosure: please give us a reasonable time (90 days at most) before you publish.

## Supported versions

Only the latest release receives fixes while the project is pre-1.0.

## Scope

In scope: the hub (`src/`), the web page (`web/`), the container image and the example compose file, and the documentation where it would lead someone to an insecure setup. Authentication and session handling, the SSRF guard, the secret store, the Markdown renderer (cross-site scripting), access to other people's chats and anything that gives code execution on the hub or on an agent's host are the interesting ones.

Out of scope: a hostile operator of the machine the hub runs on, a hub run without an access token on a network you do not control (the hub refuses to bind a non-loopback address without a token), denial of service by a client that holds a valid token, and findings in the agents themselves (report those to their projects).

## Design notes

- The hub is meant to run behind your own access control. It has one shared access token (`tokenEnv` in the config); it refuses to bind a non-loopback address without one. Use TLS (a reverse proxy) when exposing it beyond localhost.
- The runner executes commands chosen by a language model. Its container is the only boundary: the agents can read the runner's own token and can leave processes and files behind (docs/RUNNER.md).
- With no token the hub only answers `localhost`, an IP address or a host you list in `allowedOrigins`, which defeats DNS rebinding; it is meant for a loopback hub.
- Agent credentials and the management LLM key are read from environment variables named in the config, or kept AES-256-GCM encrypted in the hub's database (key from the environment or a key file); the API never returns a secret.
- Connectors call the URLs you configure. `allowedHosts` restricts which hosts connectors may reach (a guard against server-side request forgery); leave it set when the config is edited by anyone but you.
- The page renders agent output through a Markdown renderer that escapes everything first; a corpus of known payloads runs against it in CI, and reports of a way around it are welcome.
- The hub keeps an audit log (Settings → Security, `GET /api/audit`) of sign-ins, failed attempts, token and secret changes and settings changes: who, from where, what, never a value. It is kept 365 days (`TROPILLA_AUDIT_DAYS`) and is not deleted by any API call. See [docs/OPERATIONS.md](docs/OPERATIONS.md).
- Failed sign-ins back off per client, and every client has request budgets (600 API requests, 20 sign-ins, 60 work-starting requests a minute; `429` with `Retry-After`). They slow a guessing run; use a long random token. See [docs/OPERATIONS.md](docs/OPERATIONS.md).
- The example compose file runs the container read-only, with every Linux capability dropped, `no-new-privileges` and a process limit. CI scans the image, checks dependency advisories and the licence of every dependency.
- The full decision record, threat model and release checklist are in [docs/AUTH.md](docs/AUTH.md).
