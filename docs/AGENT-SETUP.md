# Setting up each agent for Tropilla

What has to be switched on **at the agent's end** so the hub can talk to it, and the settings that quietly make it work badly when they
are wrong. The same text is in the app: Settings → Connectors → *How to set this up*, on an agent's card and next to *Add an agent*.
How chats are read back is in [SYNC.md](SYNC.md).

| Agent | Type | Setup |
| --- | --- | --- |
| OpenClaw | `openclaw` | [openclaw.md](../src/connectors/setup/openclaw.md) |
| Hermes | `hermes` | [hermes.md](../src/connectors/setup/hermes.md) |
| Agent Zero | `agent-zero` | [agent-zero.md](../src/connectors/setup/agent-zero.md) |
| LiteLLM, vLLM, Ollama, others | `openai-compat` | [openai-compat.md](../src/connectors/setup/openai-compat.md) |
| Claude | `claude` | [claude.md](../src/connectors/setup/claude.md) |
| Codex, Qwen Code, OpenCode, Claude Code | `cli` | [cli.md](../src/connectors/setup/cli.md) |

A connector of your own ships its text as `SETUP.md` ([WRITING-A-CONNECTOR.md](WRITING-A-CONNECTOR.md)).

In the texts, `agent.example.com` is wherever your agent runs, and a name such as `baseUrl` after a setting is its key in `config.json`.
In `config.json` secrets go in environment variables and the config names them (`apiKeyEnv`, `tokenEnv`, `passwordEnv`).

## On the hub, for every agent

- **Private addresses are refused by default** (the SSRF guard). An agent on your own network, a tailnet or the same host needs
  `TROPILLA_ALLOW_PRIVATE_URLS=1` (or `allowPrivateUrls: true` in the config), or its host listed in `allowedHosts`. Without it the
  check in Settings → Connectors says the address is not allowed.
- **A reverse proxy in front of an agent** must pass streams through unbuffered (server-sent events for Hermes and OpenAI-compatible
  agents, WebSocket upgrades for OpenClaw) and keep idle connections open longer than the agent's longest pause; a model can think for
  more than a minute without sending anything. A per-address request rate limit counts the hub's reconnects too: give the hub's address
  room, or several chats can fail at once with "could not reach".
- Press **Check** on the agent's card after setting it up: it tests that the address answers, without sending a chat. A wrong key or login shows
  up with the first message.
