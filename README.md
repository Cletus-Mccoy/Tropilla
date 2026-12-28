<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/assets/logo-on-dark.png">
    <img src="web/assets/logo-on-light.png" alt="Tropilla: lightweight agent management" width="360">
  </picture>
</p>

# Tropilla

<p align="center"><strong>One chat for all your AI agents, with live progress.</strong></p>

<p align="center">
  <a href="https://github.com/Cletus-Mccoy/Tropilla/releases/latest"><img src="https://img.shields.io/github/v/release/Cletus-Mccoy/Tropilla" alt="Latest release"></a>
  <a href="https://github.com/Cletus-Mccoy/Tropilla/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Cletus-Mccoy/Tropilla/ci.yml?branch=main&label=ci" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Cletus-Mccoy/Tropilla" alt="Licence: Apache-2.0"></a>
  <a href="https://hub.docker.com/r/cletusmccoy/tropilla"><img src="https://img.shields.io/docker/pulls/cletusmccoy/tropilla" alt="Docker pulls"></a>
</p>

Self-hosted, one container. Watch Agent Zero, Hermes, OpenClaw, Claude and command-line agents call tools, think and spawn sub-agents as it happens, not just "working... done". Each agent plugs in through a small **connector** that translates its native stream into one event model ([AG-UI](https://docs.ag-ui.com/concepts/events)-style).

<!--
  DEMO PLACEHOLDER: a short recording (docs/assets/demo.gif, under 8 MB) goes here once it has been made:
  three agents answering, with tool cards and reasoning streaming in. No image is committed yet.
-->

Pre-1.0: minor versions may change behaviour (see [CHANGELOG.md](CHANGELOG.md)).

## Why Tropilla

If you run more than one agent framework, you end up with one browser tab per agent, each with its own UI. Putting them behind a gateway and speaking A2A gives you one place to send messages, but you only see `submitted`, `working` and `completed`, followed by the final text.

Tropilla talks to each agent in its **native** protocol: Hermes' tool-progress events, Agent Zero's log, OpenClaw's gateway WebSocket, the Anthropic Messages API, a command-line agent's JSON output. It turns them into one event stream: tool calls with their arguments and output, reasoning, steps, sub-agent transcripts, token usage. Runs are detached: close the tab and the run carries on; reopen it and the chat replays from the SQLite event log.

### How is this different from Open WebUI, LibreChat or LobeChat?

Those are full **chat-with-a-model** front ends: they own the tools, RAG, plugins and users, and the model is a backend. Tropilla is a **control room for agents that already exist**. It runs no tools of its own; the agent does the work in its own runtime, and Tropilla shows what the agent did, live, next to your other agents. If you want document chat or file and image upload, use one of those. If you already run Agent Zero, Hermes or OpenClaw and want to watch and steer them from one place, that is what this is for.

| | Tropilla |
|---|---|
| Chat with plain LLM endpoints | yes (`openai-compat`, `claude`) |
| Live tool calls of external agent frameworks | yes, read from each framework's own protocol |
| Sub-agent transcripts | Agent Zero, OpenClaw, Hermes (session mode) |
| Runs survive closing the tab | yes (detached runs, replay from the event log) |
| Multi-user accounts | optional, through your own OpenID Connect provider; users and invites are managed through the API, there is no page for them yet |
| RAG, file upload | **no** |
| Runtime dependencies | one, the OpenID Connect client, loaded only when that sign-in is configured (Node runs the TypeScript directly) |

### And from LiteLLM?

Two LiteLLM projects sit close to this one (their own descriptions, read in December 2026):

- The [LiteLLM gateway](https://docs.litellm.ai/docs/simple_proxy) is one OpenAI-compatible endpoint for many model providers, MCP tools and [A2A agents](https://docs.litellm.ai/docs/a2a), with virtual keys, budgets, rate limits and logs. It sits between callers and models or agents. Tropilla is the chat page in front, and works with it: point an `openai-compat` agent at the gateway.
- The [LiteLLM Agent Platform](https://github.com/BerriAI/litellm-agent-platform) ([announced as an alpha](https://docs.litellm.ai/blog/agent-platform-alpha) in May 2026) is a platform to create and run agents on several runtimes, among them OpenCode, OpenClaw, Hermes and Claude Managed Agents, through one API, with persistent sessions, schedules and memory. It keeps its state in Postgres. Tropilla has no schedules and hosts no agent frameworks: it connects to the agents you already run (an optional runner starts command-line ones), reads each one's native stream, and is one container with a SQLite file.

## Quick start

You need Docker with Compose. No agent, account or API key is needed: it starts with a built-in **demo agent**.

```sh
git clone https://github.com/Cletus-Mccoy/Tropilla.git tropilla && cd tropilla

# 1. copy the three templates (they are yours to edit; config.json and .env are git-ignored)
cp docker-compose.example.yml docker-compose.yml
cp config.example.json config.json
cp .env.example .env

# 2. set the access token, the password for the web page
sed -i "s/^TROPILLA_TOKEN=.*/TROPILLA_TOKEN=$(openssl rand -hex 24)/" .env

# 3. start it
docker compose up -d --build
```

4. Open <http://127.0.0.1:8787> and paste the token (`grep TROPILLA_TOKEN .env`).
5. Start a chat with **Demo agent** and type `hello`, `table`, `code`, `tool` or `long` (then try **Stop** and **Nudge**). Search with `Ctrl+K`, group chats into projects, open Settings to see the connectors.

`node scripts/quickstart-check.ts` runs exactly these steps, starts the image once more without a mounted config, and chats with the demo agent. CI runs it, so this page stays true.

**Just trying it, without a clone:** the published image ships an empty config, so it starts with the demo agent, and you add agents in **Settings → Connectors → Add an agent**:

```sh
export TROPILLA_TOKEN=$(openssl rand -hex 24); echo "$TROPILLA_TOKEN"
docker run -d --name tropilla -p 127.0.0.1:8787:8787 -e TROPILLA_TOKEN -v tropilla-data:/data cletusmccoy/tropilla:v0.19.0
```

Without Docker: Node 22.18 or newer, then `TROPILLA_TOKEN=... node src/server/index.ts` (no `npm install` needed unless you use OpenID Connect sign-in: then run `npm ci --omit=dev` once for its one dependency).

### Published images

Each release publishes `cletusmccoy/tropilla` (the hub) and `cletusmccoy/tropilla-runner` (the optional runner) for amd64 and arm64, with an SBOM and build provenance, signed with [cosign](https://docs.sigstore.dev/) from the release workflow. Tags carry the `v` of the release tag (`v0.19.0`), plus `latest`. To use them with Compose, replace `build: .` with `image: cletusmccoy/tropilla:v0.19.0` (and the runner's `build:` block with its image). To check a signature:

```sh
cosign verify cletusmccoy/tropilla:v0.19.0 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github.com/Cletus-Mccoy/Tropilla/\.github/workflows/release\.yml@refs/tags/v'
```

**Scope today:** out of the box Tropilla is for one person, the owner, behind one access token; whoever has that token is the owner. For more people, connect an OpenID Connect provider ([set-up](docs/OPERATIONS.md#sign-in-with-openid-connect)): everyone signs in as their own user, chats and projects are private to their user (admins included), and a member uses only the agents an admin granted. Users and invites are managed through the API for now, and there are no local passwords.

### Switch the demo agent for a real one

Edit `config.json`: delete the demo agent from `"agents"` (or keep it) and copy one object from `"_agentExamples"` into the list. It has examples for `openai-compat` (any OpenAI-style endpoint, including a LiteLLM gateway, vLLM, Ollama or a cloud API), `hermes`, `agent-zero`, `claude`, and OpenClaw through its OpenAI-compatible endpoint (final text only). For OpenClaw with live tool calls, use the `openclaw` WebSocket connector: its example and the pairing steps are in [docs/AGENT-SETUP.md](docs/AGENT-SETUP.md). Put keys in `.env`; the config file never holds one: an option ending in `Env` (such as `"apiKeyEnv": "OPENAI_COMPAT_API_KEY"`) names the variable. Then `docker compose up -d` again. Settings, Connectors shows what each agent streams and whether it is reachable.

#### Agents on your own network (local Ollama and the private-address guard)

The hub checks every address it is asked to fetch. Loopback, private (192.168.x, 10.x, ...), tailnet (100.64.0.0/10) and link-local addresses are **refused by default**, so an agent at `http://host.docker.internal:11434/v1` or `http://ollama:11434/v1` fails until you allow it. Either list the host in `config.json`:

```json
"allowedHosts": ["host.docker.internal"]
```

or set `TROPILLA_ALLOW_PRIVATE_URLS=1` in `.env` to open all private addresses (a homelab). `allowedHosts` takes hostnames, `*.suffix` wildcards, single IPs and IPv4 CIDRs; an exact list is the stronger setting. Details: [docs/OPERATIONS.md](docs/OPERATIONS.md#outbound-urls) and [docs/AUTH.md](docs/AUTH.md) ("SSRF guard").

A local Ollama is then an `openai-compat` agent (this snippet follows the connector's options but has not been run end to end as part of the release checks):

```json
{ "id": "local", "name": "Local model", "type": "openai-compat",
  "options": { "baseUrl": "http://host.docker.internal:11434/v1", "model": "llama3.2" } }
```

On Linux, `host.docker.internal` only exists in the container with `extra_hosts: ["host.docker.internal:host-gateway"]` on the hub service, and Ollama only listens beyond the host itself with `OLLAMA_HOST=0.0.0.0`. You see streamed text and, when the server streams a reasoning field, a Thinking block. You do **not** see tool cards: the hub sends no tools to a bare model. Tool cards come from agent frameworks, which is what the other connectors are for.

### Turn on the Wrangler (optional)

The hub can use a small LLM, the Wrangler (also called the management LLM), for housekeeping: suggest which project a chat belongs in, sort chats automatically, and give chats a short title. Set `TROPILLA_MANAGER_KEY` in `.env`, then open **Settings, Wrangler**, fill in the endpoint (`config.example.json` has three examples: a LiteLLM gateway, an OpenAI-compatible cloud and a local Ollama, which needs `allowedHosts` as above), the model and the variable name, press **Test connection** and **Save**. No restart is needed. You can also put it in the `"manager"` block of `config.json`. Everything it does is off until you switch it on, and it only ever suggests (automatic sorting and renaming have their own switches, with undo).

## Connectors

What you actually see in the chat, per connector:

| `type` | Agent | Text | Reasoning | Live tool calls | Sub-agent transcripts | Reads back what was typed in the agent | Context meter |
|---|---|:-:|:-:|:-:|:-:|:-:|:-:|
| `openai-compat` | Any `/v1/chat/completions` stream: Ollama, vLLM, LiteLLM, cloud APIs | yes | if streamed | only tool calls the server returns | – | – (the hub sends the history) | with `streamUsage` |
| `hermes` | Hermes Agent API server | yes | yes | yes (`hermes.tool.progress`) | in session mode | in session mode | once Hermes reports the context fields |
| `agent-zero` | Agent Zero web API (polled, every 700 ms by default) | yes | yes | yes, with output | yes (Agent Zero v2.12+) | yes | through its connector plugin |
| `openclaw` | OpenClaw gateway WebSocket (device pairing) | yes | when a thinking level is on | yes, with results | yes | yes | yes |
| `claude` | Anthropic Messages API with **your own API key** (not a Claude subscription login) | yes | extended thinking | Anthropic web search only | – | – | yes |
| `cli` | Codex, Qwen Code, OpenCode and Claude Code, started by the optional runner sidecar ([docs/RUNNER.md](docs/RUNNER.md)) | yes | when the agent streams it | yes, with output | – | – | Claude Code, Qwen Code, OpenCode |
| `demo` | Built-in canned agent, needs no service | yes | yes | one example card | – | – | – |

Without a `url`, `openclaw` falls back to its OpenAI-compatible endpoint: final text only, no read-back. Codex through the runner is **not verified** for tool calling yet (CHANGELOG 0.13.1). The `claude` connector runs no commands and edits no files ([docs/CONNECTORS-DESIGN.md](docs/CONNECTORS-DESIGN.md)); the `claude-code` runner preset runs Claude Code read-only or without tools. Read-back details: [docs/SYNC.md](docs/SYNC.md); sub-agents: [docs/SUBAGENTS-RESEARCH.md](docs/SUBAGENTS-RESEARCH.md); the context meter: [docs/STATS.md](docs/STATS.md).

**Before the first chat with an agent**, go through what has to be switched on at its end (gateway pairing, API server, thinking level, proxy streaming): [docs/AGENT-SETUP.md](docs/AGENT-SETUP.md).

Writing your own, including out-of-tree without rebuilding the image: [docs/WRITING-A-CONNECTOR.md](docs/WRITING-A-CONNECTOR.md). Planned: ACP (goose and others), generic A2A, OpenHands ([docs/ROADMAP.md](docs/ROADMAP.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)).

## Design goals

- Runs anywhere: one container, one JSON config, secrets from env. No proxy or VPN assumed.
- Robust to reverse proxies that buffer: heartbeats, event IDs, resume with `Last-Event-ID`.
- One runtime dependency, the OpenID Connect client for sign-in, imported only when sign-in is configured.
- Runs survive browser disconnects; reload and the thread replays from the event log.

## Security

The hub holds credentials for your agents. It refuses to bind a non-loopback address without a token, and refuses private-network agent addresses unless you allow them (above). Put TLS in front of it for anything beyond localhost.

## Running it

**API tokens for scripts** are created and revoked in Settings → Security (shown once, optional expiry, optional read-only); the curl recipes are in [docs/OPERATIONS.md](docs/OPERATIONS.md#signing-in-proxies-and-api-tokens). **Privacy of the update check:** the hub asks one public URL for the latest release at most once a day, sends nothing that identifies you or the instance, never updates itself, and can be switched off with `TROPILLA_UPDATE_CHECK=off` or in Settings ([details](docs/OPERATIONS.md#updates-and-versions)). Running a hub you care about: [docs/OPERATIONS.md](docs/OPERATIONS.md) (backup, restore, restarts, health). What the stats under each reply mean: [docs/STATS.md](docs/STATS.md). Continuing a chat directly in the agent: [docs/SYNC.md](docs/SYNC.md).

## Tools

`npm run capture -- --protocol openai --url <base> --prompt "..." --out captures/x.jsonl` records what an agent really streams. Review captures before sharing them.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Third-party licences: [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md). Licensed under Apache-2.0.

## Name

**Tropilla** is the troop of horses that travels together behind a lead mare wearing a bell, the *madrina*. It succeeds the working name Remuda (which other projects in the same space use). Environment variables are `TROPILLA_*`; the previous `REMUDA_*` names are deprecated: they still work, the hub logs a warning for each one it finds, and a later release removes them. The older `AGENT_HUB_*` names still win when set. The artwork is the owner's and may be regenerated later; the name lives in one constant per side (`src/core/product.ts`, `PRODUCT_NAME` in `web/index.html`).
