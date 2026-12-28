1. **Let the hub reach the gateway.** It listens only on its own machine at first. On the OpenClaw machine run `openclaw config set gateway.bind lan`, then restart the gateway. The port is 18789 unless you changed it.
2. **Find the shared token.** Onboarding generated one: it is `gateway.auth.token` in `~/.openclaw/openclaw.json`. A gateway set to a password uses `gateway.auth.password` instead.
3. **Fill in the agent's settings here.** **Gateway WebSocket** (`url`) is `ws://` or `wss://`, the machine's address and the port, such as `ws://agent.example.com:18789`. Put the token in **Gateway token** (`token`), or the password in **Gateway password** (`password`).
4. **Press Check.** It tests the address only, not the token.
5. **Approve the hub, once.** Send a first message. The reply shows a command with a request id: run `openclaw devices approve <request id>` on the OpenClaw machine and send the message again. The token alone gives no rights. The hub keeps its device key in its data directory; if that file is deleted, you approve again.

### Good to know

- **OpenClaw agent** (`agentId`) picks which OpenClaw agent answers. Each chat here is its own session there, named `hub-` and the chat id.
- **No Thinking blocks?** OpenClaw only streams thoughts when the session's thinking level is on, and a default level the model does not offer counts as `off` without an error. Set **Trace file (diagnostics)** (`traceFile`) for one chat and look for `thinkingOptions` and `thinkingDefault` in it.
- **Text in one burst at the end of a reply** comes from the gateway, which holds back the tail of some replies. There is nothing to set.
- **The trace file** is written in the hub's data directory with secrets blanked, but it holds prompts and output. Clear the setting and delete the file when you are done.
- **OpenAI-compatible fallback URL** (`baseUrl`) is used only without a gateway WebSocket. It shows the final text only: no tool calls, and nothing is read back from OpenClaw.

### In config.json

```json
{"id": "openclaw", "name": "OpenClaw", "type": "openclaw", "history": "none",
  "options": {
    "url": "ws://agent.example.com:18789",
    "tokenEnv": "OPENCLAW_GATEWAY_TOKEN",
    "agentId": "main" } }
```

[OpenClaw gateway settings](https://docs.openclaw.ai/gateway/config-gateway) · [Approving devices](https://docs.openclaw.ai/cli/devices)
