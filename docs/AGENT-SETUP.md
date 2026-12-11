# Setting up each agent for Tropilla

What has to be switched on **at the agent's end** so the hub can talk to it, and the settings that quietly make it work badly when
they are wrong. The connector options themselves are in each connector's source header and in Settings → Connectors; how chats are
read back is in [SYNC.md](SYNC.md). This page is the checklist to go through before the first chat.

Placeholders: `agent.example.com` is wherever your agent runs. Secrets go in environment variables and the config names them
(`apiKeyEnv`, `tokenEnv`, `passwordEnv`); they are never written in `config.json`.

## On the hub, for every agent

- **Private addresses are refused by default** (the SSRF guard). An agent on your own network, a tailnet or the same host needs
  `TROPILLA_ALLOW_PRIVATE_URLS=1` (or `allowPrivateUrls: true` in the config), or its host listed in `allowedHosts`. Without it the
  check in Settings → Connectors says the address is not allowed.
- **A reverse proxy in front of an agent** must pass streams through unbuffered (server-sent events for Hermes and OpenAI-compatible
  agents, WebSocket upgrades for OpenClaw) and keep idle connections open longer than the agent's longest pause; a model can think for
  more than a minute without sending anything. A per-address request rate limit counts the hub's reconnects too: give the hub's address
  room, or several chats can fail at once with "could not reach".
- Press **Check** on the agent's card after setting it up: it tests reachability and the credentials without sending a chat.

## OpenClaw (`type: "openclaw"`)

```json
{ "id": "openclaw", "name": "OpenClaw", "type": "openclaw", "history": "none",
  "options": { "url": "ws://agent.example.com:18789", "tokenEnv": "OPENCLAW_GATEWAY_TOKEN", "agentId": "main" } }
```

1. **Gateway WebSocket on, with a shared secret.** `url` is the gateway's WebSocket (`ws://` or `wss://`), `tokenEnv` (or
   `passwordEnv`) names the variable holding the gateway's shared token or password. Without `url` the connector falls back to the
   OpenAI-compatible endpoint (`baseUrl`): final text only, no tool calls, no read-back.
2. **Approve the hub as a device, once.** The shared token alone connects but gets no rights: the gateway grants read and write to a
   paired device. The first connection creates a pairing request and the hub shows the exact command; run
   `openclaw devices approve <request id>` on the gateway. The hub keeps its device key in its data directory, so this survives
   restarts; deleting that file means approving again.
3. **`agentId`** (optional) picks the OpenClaw agent the chats go to; each hub chat is its own session (`hub-<chat id>`).
4. **Thinking: the default must be a level your model offers.** OpenClaw only thinks, and only streams the thoughts, when the session's
   thinking level is on. The levels depend on the model: some offer only `off` and one high level. A configured default the model does
   not offer is treated as `off` without an error. To check, turn on `traceFile` for one chat (below) and look for `thinkingOptions` and
   `thinkingDefault` in the session events; `thinkingDefault: "off"` means no Thinking blocks will appear.
5. **Text that arrives in one burst at the end of a reply** comes from the gateway itself: it holds back the tail of a reply in some
   cases. It is not the proxy and not the block-streaming settings (those affect chat channels, not this connection). Nothing to set.
6. **Known limitation:** Stop pressed while the gateway is unreachable does not reach it, so that run keeps going in OpenClaw and a
   later message in the same chat queues behind it. Press Stop again once the gateway is back.

Diagnostics: `"traceFile": "openclaw-trace.jsonl"` in the options writes every gateway event of the chats to that file in the data
directory (secrets blanked). It holds prompts and output: remove the option and delete the file when done.

## Hermes (`type: "hermes"`)

```json
{ "id": "hermes", "name": "Hermes", "type": "hermes", "history": "none",
  "options": { "baseUrl": "http://agent.example.com:8642/v1", "model": "hermes-agent", "apiKeyEnv": "HERMES_API_KEY", "session": true } }
```

1. **Turn on Hermes' API server** (port 8642 by default) and give it an API key; `apiKeyEnv` names the variable holding that key.
   See the [Hermes API server docs](https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server).
2. **`session: true`** makes each hub chat a Hermes session: Hermes keeps the history, and what is typed in Hermes itself shows up in
   the hub chat. Without it the hub resends the whole conversation every turn and nothing is read back.
3. **Concurrent runs** are capped by Hermes (`max_concurrent_runs`, 10 by default); more answer 429. Raise it if several chats run at once.
4. **A model per chat:** Hermes decides the model itself and ignores a name it does not know. Give it `model_routes` (API server
   settings); the hub reads them from `/v1/models` and offers them under the message box. Without routes there is no choice.
5. A Hermes restart during a reply ends that reply as failed in the hub (it is not passed off as complete); send the message again.

## Agent Zero (`type: "agent-zero"`)

```json
{ "id": "agent-zero", "name": "Agent Zero", "type": "agent-zero", "history": "none",
  "options": { "baseUrl": "http://agent.example.com:50080", "usernameEnv": "AGENT_ZERO_USER", "passwordEnv": "AGENT_ZERO_PASSWORD" } }
```

1. **Set a web login in Agent Zero** (user name and password). The hub signs in like the web UI does (form login, then a CSRF token)
   and fails with "agent-zero login failed" when the login is wrong.
2. `baseUrl` is the address of Agent Zero's web UI, without a path.
3. Agent Zero keeps its own memory per chat (`history: "none"`); what happens in its own UI shows up in the hub chat.
4. **A model per chat:** with more than one model preset in Agent Zero, the hub offers them under the message box and sets the chosen
   one on that chat before the message goes out. Agent Zero must allow an override per chat; if it does not, the run stops and says so.
   A preset changed in Agent Zero's own UI is set back to the chat's choice, with a note in the chat.

## OpenAI-compatible (`type: "openai-compat"`: LiteLLM, vLLM, Ollama, others)

1. `baseUrl` ends in `/v1`; `model` is a name that server serves; `apiKeyEnv` if it needs a key.
2. **`streamUsage: true`** asks the server for exact token counts in the stream. Turn it on when the server accepts it; a strict
   server may reject the extra field, so it is off by default and the stats are estimated.
3. The server must stream (`stream: true`); one that answers in one piece still works but shows nothing until the end.
4. **A model per chat:** `"chatModels": ["model-a", "model-b"]` lists the names people may pick under the message box. `model` stays
   the default and is always in the list. Give them names that say something: they are shown as they are.

## Claude (`type: "claude"`)

1. An **API key** from the Claude Console (or a supported cloud provider): `apiKeyEnv: "ANTHROPIC_API_KEY"`. A Claude subscription
   login is not an API key and is never used.
2. Thinking is off until `thinkingBudget` is set (at least 1024, below `maxTokens`); web search needs `webSearch: true` and web search
   enabled for your organisation in the Console.
3. `chatModels` offers other models per chat, as for OpenAI-compatible agents.

## Command-line agents (`type: "cli"`: Codex, Qwen Code, OpenCode)

1. **Start the runner** next to the hub; the hub never starts processes itself. Set `RUNNER_TOKEN` on both, and
   `RUNNER_ALLOWED_BASE_URLS` to the model gateways the agents may use. Details in [RUNNER.md](RUNNER.md).
2. `gatewayUrl` is the OpenAI-compatible endpoint the CLI talks to (including `/v1`), `model` a name it serves, `apiKeyEnv` its key.
3. A gateway the CLI cannot reach makes some CLIs wait silently; the runner's idle limit (`RUNNER_IDLE_SECONDS`, 180) ends the run.
4. `chatModels` offers other models per chat, as for OpenAI-compatible agents. If the gateway key is limited to certain models, the
   limit must include every name you offer.
