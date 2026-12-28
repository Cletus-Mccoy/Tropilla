Codex, Qwen Code, OpenCode and Claude Code run in a separate container, the runner. The hub never starts a program itself.

1. **Choose a runner token**: 16 or more random characters, used nowhere else. Put it in the hub's `.env` as `RUNNER_TOKEN`, and set `RUNNER_ALLOWED_BASE_URLS` there to the address of your model gateway.
2. **Start the runner** in the folder with the hub's compose file (`docker-compose.example.yml` has the service): `docker compose --profile runner up -d --build`.
3. **Allow its address.** Add `"allowedHosts": ["runner"]` to the hub's `config.json` and restart the hub.
4. **Fill in the agent's settings here.** **Runner URL** (`runnerUrl`) is `http://runner:8790` and **Runner token** (`runnerToken`) is the value from step 1. **Agent** (`preset`) picks the program.
5. **Point it at a model.** **Model gateway URL** (`gatewayUrl`) is an OpenAI-compatible address with `/v1`, **Model** (`model`) a name it serves and **Gateway API key** (`apiKey`) its key. Give the runner a key of its own with a spending limit: the agents run commands and can read it. Codex needs a gateway with `/v1/responses`.
6. **Press Check.** It tests that the runner answers; a wrong token or gateway shows up with the first message.

### Good to know

- **Claude Code** needs a runner to itself: set `CLAUDE_RUNNER_TOKEN` in `.env`, start it with `docker compose --profile claude up -d --build`, allow the host `runner-claude` and use `http://runner-claude:8790`. The gateway URL is `https://api.anthropic.com` and the key an Anthropic API key.
- **Managed runners:** when the hub has a runner manager, it starts a runner for each agent by itself. Leave **Runner URL** (`runnerUrl`) and **Runner token** (`runnerToken`) empty.
- **The run stops after a long silence?** The gateway cannot be reached from the runner. A run without output is ended after 180 seconds (`RUNNER_IDLE_SECONDS`).
- **A model per chat:** list the names people may pick in **Models to choose from** (`chatModels`). The gateway key must allow each of them.

### In config.json

```json
{"id": "codex", "name": "Codex", "type": "cli",
  "options": {
    "preset": "codex",
    "runnerUrl": "http://runner:8790",
    "runnerTokenEnv": "RUNNER_TOKEN",
    "gatewayUrl": "http://llm.example.com:4000/v1",
    "model": "my-model",
    "apiKeyEnv": "GATEWAY_KEY" } }
```

[The runner in full](https://github.com/Cletus-Mccoy/Tropilla/blob/main/docs/RUNNER.md)
