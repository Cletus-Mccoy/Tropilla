1. **Create an API key** in the [Claude Console](https://console.anthropic.com/settings/keys). A Claude subscription login is not an API key and does not work here. Use is billed to that key, so set a spending limit.
2. **Fill in the agent's settings here.** Put the key in **Anthropic API key** (`apiKey`). **Model** (`model`) may stay as it is.
3. **Press Check.** It tests that Anthropic can be reached; a wrong key shows up with the first message.

### Good to know

- **Thinking** is off until **Thinking budget (tokens)** (`thinkingBudget`) is set: at least 1024, and below **Longest answer (tokens)** (`maxTokens`).
- **Web search** needs **Allow web search** (`webSearch`) here, and web search enabled for your organisation in the Console. It may cost extra.
- **A model per chat:** list the names people may pick in **Models to choose from** (`chatModels`).
- **Base URL** (`baseUrl`) is only for a gateway that speaks Anthropic's Messages API.

### In config.json

```json
{"id": "claude", "name": "Claude", "type": "claude",
  "options": {
    "apiKeyEnv": "ANTHROPIC_API_KEY" } }
```
