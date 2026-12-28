1. **Turn on the API server.** In `~/.hermes/.env` on the Hermes machine set `API_SERVER_ENABLED=true` and `API_SERVER_KEY` to a long random value. The key is required.
2. **Let the hub reach it.** Hermes listens only on its own machine at first. If the hub runs elsewhere, also set `API_SERVER_HOST=0.0.0.0`. The key gives full access to the agent, terminal commands included, so keep the port off the internet.
3. **Restart Hermes** with `hermes gateway`.
4. **Fill in the agent's settings here.** **Base URL** (`baseUrl`) is the machine's address, port 8642 and `/v1`, such as `http://agent.example.com:8642/v1`. **Model** (`model`) is usually `hermes-agent`. Put the key in **API key** (`apiKey`).
5. **Turn on "Hermes keeps its own session"** (`session`). Hermes then keeps the history, and what you type in Hermes shows up in the chat here. Without it the hub sends the whole conversation every time and nothing is read back.
6. **Press Check.** It tests the address only; a wrong key shows up with the first message.

### Good to know

- **Several chats at once:** Hermes runs at most 10 replies at a time (`max_concurrent_runs`) and refuses more with a 429. Raise it if you need to.
- **A model per chat:** Hermes ignores a model name it does not know. Give it `model_routes` in its API server settings and the hub offers those names under the message box. Without routes there is no choice.
- **A Hermes restart during a reply** ends that reply as failed here. Send the message again.

### In config.json

```json
{"id": "hermes", "name": "Hermes", "type": "hermes", "history": "none",
  "options": {
    "baseUrl": "http://agent.example.com:8642/v1",
    "model": "hermes-agent",
    "apiKeyEnv": "HERMES_API_KEY",
    "session": true } }
```

[Hermes API server](https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server)
