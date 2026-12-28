For LiteLLM, vLLM, Ollama and any other server that speaks the OpenAI chat completions API.

1. **Find the address.** **Base URL** (`baseUrl`) ends in `/v1`, such as `http://llm.example.com:8000/v1`. The usual ports are 4000 for LiteLLM, 8000 for vLLM and 11434 for Ollama.
2. **Pick a model.** **Model** (`model`) is a name the server serves. Its `/v1/models` address lists them.
3. **Set the key**, if the server needs one, in **API key** (`apiKey`).
4. **Press Check.** It tests the address only; a wrong key or model name shows up with the first message.

### Good to know

- **Ask for exact token usage** (`streamUsage`): turn it on when the server accepts it. A strict server may reject the extra field, so it is off at first and the numbers are estimates.
- The server must support streaming replies.
- **A model per chat:** list the names people may pick in **Models to choose from** (`chatModels`). The model above stays the default. The names are shown as they are.

### In config.json

```json
{"id": "my-llm", "name": "My LLM", "type": "openai-compat",
  "options": {
    "baseUrl": "http://llm.example.com:8000/v1",
    "model": "my-model",
    "apiKeyEnv": "OPENAI_COMPAT_API_KEY" } }
```
