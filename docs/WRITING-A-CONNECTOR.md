# Writing a connector

A connector is a factory returning an object with one method, `run(input)`, an async iterable of hub events.

```ts
import type { ConnectorFactory } from 'agent-hub/core/connector';

export const myAgent: ConnectorFactory = (agent) => ({
  async *run({ message, history, signal }) {
    const res = await fetch(String(agent.options.url), { method: 'POST', signal, body: JSON.stringify({ message }) });
    for await (const frame of myFrames(res)) {
      if (frame.kind === 'tool') yield { type: 'TOOL_CALL_START', toolCallId: frame.id, name: frame.name };
      else if (frame.kind === 'text') yield { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: frame.text };
      else yield { type: 'RAW', source: 'my-agent', data: frame };   // never drop what you can't map
    }
  },
});
```

Rules:

- Do not emit `RUN_STARTED` / `RUN_FINISHED`; throw to fail (the hub emits `RUN_ERROR`).
- Honour `signal` (cancel).
- Secrets come from `options.<name>Env` via `secret()` in `src/core/config.ts`.
- Pair `TEXT_MESSAGE_START` / `TEXT_MESSAGE_END` and `TOOL_CALL_START` / `TOOL_CALL_END`.
- Record a real stream with `npm run capture`, review it, and keep it in `fixtures/` as a regression test.

Register it with a plugin module exporting `connectors: Record<string, ConnectorFactory>` and list the module in the config's `plugins`.
