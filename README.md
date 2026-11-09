<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/assets/logo-on-dark.png">
    <img src="web/assets/logo-on-light.png" alt="Remuda: multi-agent harness" width="360">
  </picture>
</p>

# Remuda

> One chat for all your AI agents, and you can see what each one is doing.

A lightweight web UI for chatting with several AI agents, like Claude or ChatGPT in the browser, but showing what each agent is *doing*: tool calls, steps, reasoning. Each agent plugs in through a small **connector** that translates its native stream into one event model ([AG-UI](https://docs.ag-ui.com/concepts/events)-style).

Status: early prototype. Working name.

## Quick start

```sh
cp config.example.json config.json      # edit: your agents and keys
export REMUDA_TOKEN=$(openssl rand -hex 24)
docker build -t remuda .
docker run --rm -p 127.0.0.1:8787:8787 \
  -e REMUDA_TOKEN -e HERMES_API_KEY \
  -v "$PWD/config.json:/config/config.json:ro" -v remuda-data:/data remuda
# open http://127.0.0.1:8787/?token=$REMUDA_TOKEN
```

Without Docker: Node >= 22.18, `npm install`, `npm start config.json`.

## Built-in connectors

| type | for |
|---|---|
| `openai-compat` | any OpenAI-style `/chat/completions` stream (text, reasoning, structured client-side tool calls) |
| `hermes` | Hermes Agent API server: adds live tool progress (`hermes.tool.progress`) on top of `openai-compat` |
| `agent-zero` | Agent Zero web API (login, `message_async` + `poll`): reasoning, headlines, terminal/tool calls with output, answer |

What each agent really streams (measured 2026-11-08, same "check the date with a tool" prompt):
Hermes natively: reasoning tokens, tool start/finish, answer. Agent Zero polled: reasoning, tool args and output, answer.
OpenClaw's OpenAI endpoint: final text only after the run (its tools run server-side and are not reported), so it works with `openai-compat` but shows no tool detail; richer progress needs its websocket protocol (device pairing), not built yet.
Through A2A (LiteLLM gateway) none of the three show more than submitted/working/completed plus the final text.

Planned: OpenClaw websocket, generic A2A, OpenHands, goose (ACP). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/WRITING-A-CONNECTOR.md](docs/WRITING-A-CONNECTOR.md).

## Design goals

- Runs anywhere: one container, one JSON config, secrets from env. No proxy or VPN assumed.
- Robust to reverse proxies that buffer: heartbeats, event IDs, resume with `Last-Event-ID`.
- Zero runtime dependencies.
- Runs survive browser disconnects; reload and the thread replays from the event log.

## Security

The hub holds credentials for your agents. It refuses to bind a non-loopback address without a token. Put TLS in front of it for anything beyond localhost.

## Tools

`npm run capture -- --protocol openai --url <base> --prompt "..." --out captures/x.jsonl` records what an agent really streams. Review captures before sharing them.
