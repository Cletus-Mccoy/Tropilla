# Writing a connector

A connector adapts one kind of agent to the hub's events. You can add one **without rebuilding the image**: put a folder with a `connector.json` and a module in a directory the hub reads at start. The design behind this, and what comes next (per-user keys, a conformance kit, CLI agents), is in [CONNECTORS-DESIGN.md](CONNECTORS-DESIGN.md).

A connector is code **you** install and trust, like a Caddy plugin: it runs inside the hub process with the hub's permissions. Only load connectors you have read.

## 1. The folder

```
connectors/            # TROPILLA_CONNECTORS_DIR=/connectors  (or "connectorsDir" in config.json)
  my-agent/
    connector.json
    index.mjs
    SETUP.md           # optional: the help behind "How to set this up"
```

In Docker, mount it read-only: `- ./connectors:/connectors:ro` and set `TROPILLA_CONNECTORS_DIR=/connectors`. Every subfolder with a `connector.json` is one connector; a folder without one is ignored (a shared helper folder, for example). A connector that cannot load is listed with the reason under **Settings → Connectors → Connectors that did not load**, and the others carry on: a broken connector is never fatal. An agent in the config that uses a type that did not load is put in an error state, shown with the reason in Settings, and the other agents keep working (since 0.16.0; before that it stopped the start).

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
| `usage` | reports exact token counts (otherwise the hub estimates): a `CUSTOM` event named `usage` with `prompt_tokens` and `completion_tokens` for the run, and optionally `context_tokens` (the prompt size of the latest model call, for the chat's context meter) and `context_window` (the model's window, when the agent says it) |
| `approvals` | asks before tool use (reserved: the hub does not render approvals yet) |
| `subagents` | the connector implements `subagentTranscript()` (and optionally `subagents()`): a sub-agent's own record can be read on demand (the View transcript action on a spawn tool card) |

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

`create(ctx)` is called once per configured agent of your type, and returns a connector (`run`, and optionally `stop`, `nudge`, `transcript`, `state`, `contextWindow`, `close`: see `src/core/connector.ts`). The context:

- **`ctx.agentId`**, **`ctx.options`**: the agent's non-secret options with the schema defaults filled in. Secret fields (and their `<name>Env`) are **not** in it.
- **`ctx.secret(name, userId)`**: a credential, resolved when you ask: from the environment variable named by `<name>Env` in the agent's options, or the value saved in the UI. `name` must be declared `x-secret` in the manifest. Do not cache it or put it in an event.
- **The model's context window** (optional, card 41): when your agent does not report `context_window` but you know an OpenAI-compatible or Anthropic endpoint and the model name, implement `contextWindow()` with `detectedWindow` and `lookupContextWindow` (or `lookupAnthropicWindow`) from `src/core/context-window.ts`. It must return at once (what is known, or undefined) and look the window up in the background; the hub asks when a run starts and uses the answer when it ends, after the agent's `contextWindow` setting and a window your usage event reports. See [STATS.md](STATS.md) "Context fill".
- **`ctx.log`**: `info` and `warn`; every value `secret()` has returned is replaced by `***` in what is printed.
- **`ctx.state`**: `get(key)` and `set(key, value)`, a small private store per agent (a device identity, a cursor), kept in `<data dir>/connector-state/<agent>.json` with mode 0600, outside the chat database.
- Read no `process.env` yourself: the context carries what you need.

`run` receives `userId` too: the user the run is for (`owner` until there are accounts). Pass it to `ctx.secret`, so per-user keys will work with no change to your connector.

### The Settings form comes from your schema

Settings → Connectors → *Settings* draws one control per field of the `config` schema, so a connector with a schema needs no UI code: `x-label` and `x-help` become the label and the help text, `enum` becomes a choice, `default` the placeholder and the value shown when nothing is set, `required` the asterisk and a refusal to save an empty value. A field with `x-secret` is a **credential** and is write-only: the form shows whether it is set and where from, never the value; the value you type goes to the encrypted store and your connector reads it with `ctx.secret(name)`. A credential can have any name (`accessKey`, `token`), as long as the schema declares it `x-secret`. Edits to the other fields are saved as an overlay on `config.json` (which the hub never rewrites) and the connector is created again with the new `ctx.options`: **throw from `create` with a plain sentence when an option combination is not supported** and the form shows it and keeps the old settings. Options your schema does not list stay in `config.json`.

### Setup help: `SETUP.md`

Put a `SETUP.md` next to `connector.json` and the page shows it behind *How to set this up*, on the agent's card and next to *Add an agent*. Write the steps from zero to a working Check: what to switch on at the agent's end, then which settings to fill in, by their `x-label`. The built-in ones are in `src/connectors/setup/`. The page's markdown is small: one line per list item or paragraph, headings up to `###`, code blocks at the left margin, `https` links. At most 40 kB. With a setting whose name ends in `url`, the hub adds its own notes on private addresses and proxies. An older hub ignores the file.

**Check** asks the address in `baseUrl` or `url` for any HTTP answer; it does not test the credentials.

### Options per chat

Some options make sense per conversation, the model above all. Declare them in the manifest as `chatConfig`, the same schema subset as `config`, without `required` and without `x-secret` (both are refused: a chat must work without any choice, and chat options are readable):

```json
"chatConfig": { "type": "object", "properties": { "model": { "type": "string", "x-label": "Model" } } }
```

The hub draws the fields under the message box, checks and stores the values with the chat, and passes them to `run` as `chatOptions`. The agent's own options stay the default.

`chatConfig` is newer than Tropilla **0.16.0** (it comes with the release after it) and is optional, so `apiVersion` stays 1. An older hub ignores it: the connector loads and works, but no chat can pick anything. Name that release as the oldest hub in your connector's README when the choice matters.

- **`chatChoices(field, signal)`** (optional, on the connector) returns the values a field can have right now, when only the agent knows them. `undefined`: the schema says it all; an empty array: nothing to choose, so the field is not shown; throw when you cannot find out.
- In `run`, `chatOptions.model` is the chosen value, **missing** when the chat never had one, and **`null`** when it went back to the default. Treat missing and `null` alike, unless your agent remembers the choice itself: then `null` means undo it.
- The choice may have disappeared since. Never fall back silently: say so with an `ACTIVITY` event, or throw with a plain sentence.
- When a choice changed the model, yield `{ type: 'CUSTOM', name: 'model', value: '<name>' }`, so the stats record the right one.

## 4. Rules

- Do not emit `RUN_STARTED` / `RUN_FINISHED`; throw to fail (the hub emits `RUN_ERROR`).
- **The agent is too busy to start the run** (for example HTTP 429 because it runs as many conversations as it allows): throw `AgentBusyError` from `src/core/connector.ts` (optionally with the wait in milliseconds, from `Retry-After`) **before** yielding any event. The hub keeps the run waiting and tries again; it does not fail. Without this error type a 429 stays a normal run error. The `cli` connector does this for the runner's 429.
- Honour `signal` (cancel); implement `stop()` if the agent keeps working after a disconnect.
- Pair `TEXT_MESSAGE_START` / `TEXT_MESSAGE_END` and `TOOL_CALL_START` / `TOOL_CALL_END`.
- Anything you cannot map goes out as `RAW`, so nothing is silently lost.
- Declare only the capabilities you implement: `stop`, `nudge`, `readback` and `subagents` mean the methods exist.
- Record a real stream with `npm run capture`, review it, and keep it in `fixtures/` as a regression test.
- Pass the conformance kit (section 5) before you share a connector.

## 5. Conformance: prove it behaves

The hub ships a conformance kit, the same checks the built-in connectors pass (`src/core/conformance.ts`; it has no dependencies and works with any test runner). It checks that your connector:

- yields only known events with their fields, never `RUN_STARTED` / `RUN_FINISHED` / `RUN_ERROR`, and closes every message and tool call it opens before a successful run ends;
- ends within a short time when the signal aborts, even if the agent says nothing;
- **throws, with a message,** when the agent fails (a failure that ends in a clean finish is a bug);
- declares exactly the capabilities it implements (`stop`, `nudge`, `readback`, `subagents`);
- **never leaks a secret.** The harness plants distinctive values (canaries) where your connector reads its credentials, runs failing scenarios in which the fake agent *echoes the request back* (as a debug proxy or a careless API does), and fails the connector if a canary shows up, as is, URL-encoded or base64, in an event, the error, the log or a file it wrote. Scrub what you are about to say: `scrub(text, [secrets])` and `safeUrlText(url)` are in `src/core/redact.ts`, and `ctx.log` does it for you.

Run it against a connector directory:

```
npm run conformance -- ./connectors my-agent
```

The scenarios live in `conformance.mjs` next to `connector.json`: a function that returns the canaries and a list of scenarios, each starting a fake backend of yours.

```js
// connectors/my-agent/conformance.mjs
import { createServer } from 'node:http';
const backend = (handler) => new Promise((ok) => { const s = createServer(handler); s.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } })); });
export default async function ({ canary }) {
  const key = canary('key');
  const start = (handler) => async () => { const b = await backend(handler); return { options: { baseUrl: b.url, apiKey: key }, stop: b.close }; };
  return {
    canaries: [key],
    scenarios: [
      { name: 'a normal answer', expect: 'finish', start: start((q, r) => r.end('hello')) },
      { name: 'the agent refuses and echoes the request', expect: 'fail', start: start((q, r) => { r.writeHead(401); r.end(JSON.stringify(q.headers)); }) },
      { name: 'silent agent, cancelled', expect: 'cancel', cancelAfterEvents: 0, start: start(() => undefined) },
    ],
  };
}
```

`options` may carry a secret as the field or as `<field>Env` with the value in `env`. Without a `conformance.mjs` only the declaration is checked, and the run says so. From a test of your own, call `runConformance({ type, capabilities, canaries, scenarios, logs })` and `formatReport(report)` directly. Exit code 0 means it conforms, 1 that it does not, 2 that it could not run. A report never prints a canary.

## 6. Without a directory: the older plugin route


A module listed in the config's `plugins` that exports `connectors: Record<string, ConnectorFactory>` still works (a factory is `(agent) => Connector`, with the options read through `secret()` in `src/core/config.ts`). Such a connector has no manifest, so it declares no capabilities and no schema; prefer the directory route.

## 7. A connector that needs a process

A connector that would start a program (a CLI agent) must not do it in the hub process: the hub image is read-only and has none of them, and a model-driven shell is not something to run next to your data. Use the runner sidecar instead (`src/runner`, [RUNNER.md](RUNNER.md)): the built-in `cli` connector is the example. It sends a preset name, never a command, reads the runner's NDJSON frames, parses the agent's own JSON events, and cancels by closing the connection. A new CLI agent is a new preset in `src/runner/presets.ts` and a parser in `src/connectors/cli-parsers.ts`, with a captured stream in `fixtures/` and the conformance run in `test/cli-connector.test.ts`.
