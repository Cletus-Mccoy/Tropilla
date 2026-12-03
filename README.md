<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/assets/logo-on-dark.png">
    <img src="web/assets/logo-on-light.png" alt="Tropilla: lightweight agent management" width="360">
  </picture>
</p>

# Tropilla

> Lightweight agent management: one chat for all your AI agents, and you can see what each one is doing.

A lightweight web UI for chatting with several AI agents, like Claude or ChatGPT in the browser, but showing what each agent is *doing*: tool calls, steps, reasoning. Each agent plugs in through a small **connector** that translates its native stream into one event model ([AG-UI](https://docs.ag-ui.com/concepts/events)-style).

Status: early prototype.

## Name

**Tropilla** is the troop of horses that travels together behind a lead mare wearing a bell, the *madrina*. It succeeds the working name Remuda (which other projects in the same space use). Environment variables are `TROPILLA_*`; the previous `REMUDA_*` names keep working as deprecated aliases, and the older `AGENT_HUB_*` names still win when set. The artwork is the owner's and may be regenerated later; the name lives in one constant per side (`src/core/product.ts`, `PRODUCT_NAME` in `web/index.html`).

## Quick start

You need Docker with Compose. No agent, account or API key is needed: it starts with a built-in **demo agent**.

```sh
git clone <this repository> tropilla && cd tropilla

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

**Just trying it, without Compose:** `docker build -t tropilla . && docker run --rm -p 127.0.0.1:8787:8787 -e TROPILLA_TOKEN=$(openssl rand -hex 24) tropilla` (the token is printed nowhere: use `echo` first, or set it yourself). Without Docker: Node 22.18 or newer, then `TROPILLA_TOKEN=... node src/server/index.ts` (no `npm install` needed: there are no runtime dependencies).

`scripts/quickstart-check.sh` runs exactly these steps and chats with the demo agent, and CI runs it, so this page stays true.

### Published images

Each release publishes `cletusmccoy/tropilla` (the hub) and `cletusmccoy/tropilla-runner` (the optional runner) for amd64 and arm64, with an SBOM and build provenance, signed with [cosign](https://docs.sigstore.dev/) from the release workflow. To use them with Compose, replace `build: .` with `image: cletusmccoy/tropilla:<version>` (and the runner's `build:` block with its image). To check a signature:

```sh
cosign verify cletusmccoy/tropilla:<version> \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github.com/Cletus-Mccoy/Tropilla/\.github/workflows/release\.yml@refs/tags/v'
```

**Scope today:** Tropilla is for one person (or people who trust each other completely) behind one access token. There are no user accounts and no per-user separation.

### Switch the demo agent for a real one

Edit `config.json`: delete the demo agent from `"agents"` (or keep it) and copy one object from `"_agentExamples"` into the list. There is one example for each connector type: `openai-compat` (any OpenAI-style endpoint, including a LiteLLM gateway, vLLM, Ollama or a cloud API), `hermes`, `agent-zero` and OpenClaw (through `openai-compat`). Put its key in `.env`; the config file never holds one: an option ending in `Env` (such as `"apiKeyEnv": "OPENAI_COMPAT_API_KEY"`) names the variable. Then `docker compose up -d` again. Settings, Connectors shows what each agent streams and whether it is reachable.

### Turn on the Wrangler (optional)

The hub can use a small LLM, the Wrangler (also called the management LLM), for housekeeping: suggest which project a chat belongs in, sort chats automatically, and give chats a short title. Set `TROPILLA_MANAGER_KEY` in `.env`, then open **Settings, Wrangler**, fill in the endpoint (`config.example.json` has three examples: a LiteLLM gateway, an OpenAI-compatible cloud and a local Ollama), the model and the variable name, press **Test connection** and **Save**. No restart is needed. You can also put it in the `"manager"` block of `config.json`. Everything it does is off until you switch it on, and it only ever suggests (automatic sorting and renaming have their own switches, with undo).

## Built-in connectors

| type | for |
|---|---|
| `demo` | built-in agent with canned answers (text, reasoning, a tool card, a table, code, a long answer for Stop and Nudge); needs no service |
| `openai-compat` | any OpenAI-style `/chat/completions` stream (text, reasoning, structured client-side tool calls) |
| `hermes` | Hermes Agent API server: adds live tool progress (`hermes.tool.progress`) on top of `openai-compat` |
| `agent-zero` | Agent Zero web API (login, `message_async` + `poll`): reasoning, headlines, terminal/tool calls with output, answer |
| `openclaw` | OpenClaw gateway over its WebSocket (with a `url`): live tool calls and results, usage, and what was typed in OpenClaw itself read back; without a `url` it falls back to `openai-compat` |
| `claude` | Claude through the Anthropic Messages API with **your own API key** (not a Claude subscription login): streaming text, extended thinking, Anthropic's web search as tool cards, exact token counts; the hub resends the conversation each turn. Tools that run commands or edit files are not part of it (see [docs/CONNECTORS-DESIGN.md](docs/CONNECTORS-DESIGN.md)) |
| `cli` | **Codex, Qwen Code and OpenCode** as command-line agents, started by the separate runner sidecar (the hub spawns nothing; off unless you start it), with any OpenAI-compatible gateway behind them: tool calls with their output, text, usage, per-chat sessions. See [docs/RUNNER.md](docs/RUNNER.md) |

What each agent really streams (measured 2026-11-08, same "check the date with a tool" prompt):
Hermes natively: reasoning tokens, tool start/finish, answer. Agent Zero polled: reasoning, tool args and output, answer.
OpenClaw's OpenAI endpoint: final text only after the run (its tools run server-side and are not reported), so it works with `openai-compat` but shows no tool detail; richer progress needs its websocket protocol (device pairing), not built yet.
Through A2A (LiteLLM gateway) none of the three show more than submitted/working/completed plus the final text.

**Before the first chat with an agent**, go through what has to be switched on at its end (gateway pairing, API server, thinking level, proxy streaming): [docs/AGENT-SETUP.md](docs/AGENT-SETUP.md).

Planned: Claude Code as a command-line agent, ACP (goose and others), generic A2A, OpenHands. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/WRITING-A-CONNECTOR.md](docs/WRITING-A-CONNECTOR.md).

## Design goals

- Runs anywhere: one container, one JSON config, secrets from env. No proxy or VPN assumed.
- Robust to reverse proxies that buffer: heartbeats, event IDs, resume with `Last-Event-ID`.
- Zero runtime dependencies.
- Runs survive browser disconnects; reload and the thread replays from the event log.

## Security

The hub holds credentials for your agents. It refuses to bind a non-loopback address without a token. Put TLS in front of it for anything beyond localhost.

## Tools

`npm run capture -- --protocol openai --url <base> --prompt "..." --out captures/x.jsonl` records what an agent really streams. Review captures before sharing them.

## Contributing

**API tokens for scripts** are created and revoked in Settings → Security (shown once, optional expiry, optional read-only); the curl recipes are in [docs/OPERATIONS.md](docs/OPERATIONS.md#signing-in-proxies-and-api-tokens). **Privacy of the update check:** the hub asks one public URL for the latest release at most once a day, sends nothing that identifies you or the instance, never updates itself, and can be switched off with `TROPILLA_UPDATE_CHECK=off` or in Settings ([details](docs/OPERATIONS.md#updates-and-versions)). Running a hub you care about: [docs/OPERATIONS.md](docs/OPERATIONS.md) (backup, restore, restarts, health). What the stats under each reply mean: [docs/STATS.md](docs/STATS.md). Continuing a chat directly in Agent Zero: [docs/SYNC.md](docs/SYNC.md).

See [CONTRIBUTING.md](CONTRIBUTING.md) (DCO sign-off), [SECURITY.md](SECURITY.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Third-party licences: [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md). Licensed under Apache-2.0.
