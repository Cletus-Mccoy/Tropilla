1. **Set a login in Agent Zero.** In its web page open Settings, Authentication, and set a user name and a password. The hub signs in with these, as you do. Agent Zero's API key is not used.
2. **Let the hub reach it.** The usual Docker command publishes the page only on its own machine (`-p 127.0.0.1:5080:80`). If the hub runs elsewhere, publish it on an address the hub can reach.
3. **Fill in the agent's settings here.** **Base URL** (`baseUrl`) is the address of Agent Zero's web page without a path, such as `http://agent.example.com:5080`. Put the login in **Username** (`username`) and **Password** (`password`).
4. **Press Check.** It tests the address only; a wrong login shows up with the first message as "agent-zero login failed".

### Good to know

- Agent Zero keeps its own memory per chat, and what happens in its own page shows up in the chat here.
- **A model per chat:** with more than one model preset in Agent Zero, the hub offers them under the message box. Agent Zero must allow an override per chat; if it does not, the run stops and says so. A preset changed in Agent Zero's own page is set back to the chat's choice, with a note in the chat.

### In config.json

```json
{"id": "agent-zero", "name": "Agent Zero", "type": "agent-zero", "history": "none",
  "options": {
    "baseUrl": "http://agent.example.com:5080",
    "usernameEnv": "AGENT_ZERO_USER",
    "passwordEnv": "AGENT_ZERO_PASSWORD" } }
```

[Agent Zero installation](https://github.com/agent0ai/agent-zero/blob/main/docs/setup/installation.md)
