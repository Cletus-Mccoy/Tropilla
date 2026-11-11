# Writing a connector

A connector adapts one kind of agent to the hub's events. You can add one **without rebuilding the image**: put a folder with a `connector.json` and a module in a directory the hub reads at start. The design behind this, and what comes next (per-user keys, a conformance kit, CLI agents), is in [CONNECTORS-DESIGN.md](CONNECTORS-DESIGN.md).

A connector is code **you** install and trust, like a Caddy plugin: it runs inside the hub process with the hub's permissions. Only load connectors you have read.

## 1. The folder

```
connectors/            # TROPILLA_CONNECTORS_DIR=/connectors  (or "connectorsDir" in config.json)
  my-agent/
    connector.json
    index.mjs
```

In Docker, mount it read-only: `- ./connectors:/connectors:ro` and set `TROPILLA_CONNECTORS_DIR=/connectors`. Every subfolder with a `connector.json` is one connector; a folder without one is ignored (a shared helper folder, for example). A connector that cannot load is listed with the reason under **Settings → Connectors → Connectors that did not load**, and the others carry on: a broken connector is never fatal. An agent in the config that uses a type that did not load stops the start, naming the type, as for any unknown type.

## 2. The manifest

```json
{
  "id": "my-agent",
  "name": "My agent",
  "version": "1.0.0",
  "apiVersion": 1,
  "entry": "./index.mjs",
  "capabilities": ["stream", "tools", "history-hub"],
  "config": {
    "type": "object",
    "properties": {
      "url":    { "type": "string", "x-label": "Base URL" },
      "model":  { "type": "string", "enum": ["fast", "deep"], "default": "fast" },
      "apiKey": { "type": "string", "x-secret": true, "x-label": "API key" }
    },
    "required": ["url", "apiKey"]
  }
}
```

- **`id`**: lowercase letters, digits and dashes; it is the agent `type` in the config. It cannot be the id of a built-in or of another loaded connector.
- **`apiVersion`**: the connector API major the connector was written for. This hub speaks **1**; another number is refused with that sentence.
- **`entry`**: a `.js`, `.mjs`, `.ts` or `.mts` file **inside** the folder (a path that leaves it, by `..`, an absolute path or a symlink, is refused). The image has no package manager, so a connector that needs packages ships them in its own folder.
- **`capabilities`** are declared, not guessed; the hub and the page act on them:

| Capability | Meaning |
| --- | --- |
| `stream` | emits text incrementally (without it the answer appears at the end) |
| `reasoning` | emits reasoning deltas (the Thinking block) |
| `tools` | emits tool calls and results (tool cards) |
| `history-hub` / `history-agent` | the hub resends the history every turn / the agent keeps its own session (`history: "none"`); exclusive |
| `stop` / `nudge` | the connector implements `stop()` / `nudge()` |
| `sessions` | the agent has addressable sessions |
| `readback` | the connector implements `transcript()`: the agent's own record can be read back |
| `usage` | reports exact token counts (otherwise the hub estimates) |
| `approvals` | asks before tool use (reserved: the hub does not render approvals yet) |

- **`config`** is a JSON Schema subset: `string`, `number`, `boolean` and `array` (of strings) fields, `enum`, `default`, `required`, and the annotations `x-label`, `x-help`, `x-secret` (a credential) and `x-scope` (`agent`: the operator sets it; `user`: each user will, once there are accounts). The hub checks an agent's `options` against it when the hub starts, and says which option is wrong.

## 3. The module

```js
// index.mjs
export default {
  create(ctx) {
    return {
      async *run({ message, history, signal, userId }) {
        const key = await ctx.secret('apiKey', userId);            // the only way to get a credential
        ctx.log.info('asking', { model: ctx.options.model });      // never console.log: ctx.log blanks out secrets
        const res = await fetch(`${ctx.options.url}/chat`, { method: 'POST', signal, headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ message, history }) });
        yield { type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' };
        for await (const chunk of res.body) yield { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: Buffer.from(chunk).toString() };
        yield { type: 'TEXT_MESSAGE_END', messageId: 'm1' };
      },
    };
  },
};
```

`create(ctx)` is called once per configured agent of your type, and returns a connector (`run`, and optionally `stop`, `nudge`, `transcript`, `state`, `close`: see `src/core/connector.ts`). The context:

- **`ctx.agentId`**, **`ctx.options`**: the agent's non-secret options with the schema defaults filled in. Secret fields (and their `<name>Env`) are **not** in it.
- **`ctx.secret(name, userId)`**: a credential, resolved when you ask: from the environment variable named by `<name>Env` in the agent's options, or the value saved in the UI. `name` must be declared `x-secret` in the manifest. Do not cache it or put it in an event.
- **`ctx.log`**: `info` and `warn`; every value `secret()` has returned is replaced by `***` in what is printed.
- **`ctx.state`**: `get(key)` and `set(key, value)`, a small private store per agent (a device identity, a cursor), kept in `<data dir>/connector-state/<agent>.json` with mode 0600, outside the chat database.
- Read no `process.env` yourself: the context carries what you need.

`run` receives `userId` too: the user the run is for (`owner` until there are accounts). Pass it to `ctx.secret`, so per-user keys will work with no change to your connector.

## 4. Rules

- Do not emit `RUN_STARTED` / `RUN_FINISHED`; throw to fail (the hub emits `RUN_ERROR`).
- Honour `signal` (cancel); implement `stop()` if the agent keeps working after a disconnect.
- Pair `TEXT_MESSAGE_START` / `TEXT_MESSAGE_END` and `TOOL_CALL_START` / `TOOL_CALL_END`.
- Anything you cannot map goes out as `RAW`, so nothing is silently lost.
- Declare only the capabilities you implement: `stop`, `nudge` and `readback` mean the methods exist.
- Record a real stream with `npm run capture`, review it, and keep it in `fixtures/` as a regression test.

## 5. Without a directory: the older plugin route

A module listed in the config's `plugins` that exports `connectors: Record<string, ConnectorFactory>` still works (a factory is `(agent) => Connector`, with the options read through `secret()` in `src/core/config.ts`). Such a connector has no manifest, so it declares no capabilities and no schema; prefer the directory route.
