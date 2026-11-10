# Connectors: a modular design, per-user keys, and CLI agents

Status: **proposal, nothing built.** It is the design behind two roadmap items: *Multi-user with per-user keys and connectors* and *Modular connectors* ([ROADMAP.md](ROADMAP.md)). It builds on [AUTH.md](AUTH.md) (stages 2 and 3) and on what the built-in connectors already do ([SYNC.md](SYNC.md), [STATS.md](STATS.md)).

## 1. Where we are

Four built-in connectors (`openai-compat`, `hermes`, `agent-zero`, `openclaw`, plus the `demo` agent) implement one small interface (`src/core/connector.ts`): `run()` yields canonical events, and the optional `stop`, `nudge`, `transcript` and `close` add what an agent supports. Out-of-tree connectors can already be loaded from `config.plugins` (module specifiers exporting `connectors`), but there is no manifest, no config schema, no way for the UI to render a form for one, no conformance test and no notion of whose secrets a connector uses: everything comes from one config file and the process environment.

## 2. Goals and non-goals

Goals: add an agent without rebuilding the image; let the UI show a correct form (secret fields masked) for any connector; give every connector the same tests; keep one connector per *kind of agent*, not per vendor; make per-user keys possible without any connector ever seeing a secret it should not, and without secrets reaching logs, events or the database in plain text.

Non-goals: a marketplace, sandboxing arbitrary third-party code in the hub process (a connector is code the operator installs and trusts, like a Caddy plugin; section 8 covers what runs *outside* the process), proxying consumer subscription logins (section 9).

## 3. The manifest and the capability model

A connector ships a `connector.json` next to its module:

```json
{
  "id": "acp",
  "name": "Agent Client Protocol agent",
  "version": "1.2.0",
  "apiVersion": 1,
  "entry": "./index.js",
  "capabilities": ["stream", "reasoning", "tools", "history-hub", "stop", "sessions", "readback", "usage"],
  "config": { "...": "JSON Schema subset, see section 4" }
}
```

`apiVersion` is the hub's connector interface; the loader refuses a connector whose major differs. **Capabilities** are declared, not guessed, and the hub and UI act on them:

| Capability | Meaning | What the hub does with it |
| --- | --- | --- |
| `stream` | emits text incrementally | live rendering (a non-streaming agent shows the answer at the end) |
| `reasoning` | emits reasoning deltas | the Thinking block |
| `tools` | emits tool calls and results | tool cards; without it the chat says tools are not shown |
| `history-hub` / `history-agent` | the hub resends history every turn / the agent keeps its own session | `history: full` or `none`, and whether a chat can be handed over invisibly |
| `stop` / `nudge` | can interrupt / poke a run | the Stop and Nudge buttons |
| `sessions` | the agent has addressable sessions | the thread id maps to a session id |
| `readback` | can return the agent's own transcript | read-through sync (the "Refresh from agent" action, the poll) |
| `usage` | reports exact token counts | exact stats instead of estimates |
| `approvals` | asks before tool use | an approval prompt in the chat (section 8) |

The conformance kit (section 6) checks that a connector does what its manifest says.

## 4. The interface

```ts
export interface ConnectorModule {
  /** Called once per configured agent. `ctx` carries everything environmental; the connector reads no process.env of its own. */
  create(ctx: ConnectorContext): Connector;
}
export type ConnectorContext = {
  agentId: string;
  /** The agent's non-secret options, validated against the manifest schema. */
  options: Record<string, unknown>;
  /** Resolves a secret field for the user a run is for, at the moment it is needed (section 5). Never cached by the hub, never logged. */
  secret(name: string, userId: string): Promise<string | undefined>;
  /** A logger that redacts anything that came out of `secret()`. */
  log: { info(msg: string, data?: object): void; warn(msg: string, data?: object): void };
  /** A small private key-value space per agent (for example a device identity file), outside the chat database. */
  state: { get(key: string): Promise<string | undefined>; set(key: string, value: string): Promise<void> };
};
```

`Connector` stays what it is today (`run`, `stop`, `nudge`, `transcript`, `close`), with one change: `RunInput` gains `userId` (and, later, `workspace`), so a connector asks `ctx.secret('apiKey', input.userId)` instead of holding one key for the whole hub. In single-token mode `userId` is the one built-in user and `secret()` reads the same env variable as today, so existing configs and connectors keep working unchanged.

**Config schema.** The manifest's `config` is a JSON Schema subset (string, number, boolean, enum, array of strings; `required`; `default`) plus three annotations: `x-label` and `x-help` for the form, `x-secret: true` for fields that are credentials, and `x-scope: "agent" | "user"` for who may set them (section 5). The UI renders a form from it; the server validates the same schema before saving, so a hand-written config and a form-saved one are checked identically. Secret fields are write-only: the API accepts them, stores them encrypted, and afterwards returns only `{set: true, hint: "…k3f9"}`.

## 5. Per-user keys: where a secret comes from, and how it reaches a connector

A secret can come from three places, and the order is fixed and documented:

1. **Admin-locked values** (env variable or a secrets file named by the admin, for example `connectors.openclaw.token`): used for everyone; users cannot override a field the admin marked `locked`.
2. **Per-user values saved in the UI** (or the user's API): override the admin *default* for that user only.
3. **Admin defaults** (env or secrets file, not locked): used when the user has not set their own.

So: `locked admin value` > `user's own value` > `admin default` > `none` (the connector then reports "needs a key" and the UI says whose to set). The secrets file is a mounted YAML or JSON the container reads (never baked into an image); env variables work as today. Both are read at start and on a signal, never written to by the hub.

**Storage.** UI-saved secrets are encrypted at rest with AES-256-GCM (`node:crypto`), a random key per record wrapped by a master key that comes from an env variable or a file (never the database, never the logs); rotating the master key re-wraps the records; session ids and API tokens are hashed, not encrypted. The API never returns a stored secret, only the masked hint.

**Flow at run time.** The run handler resolves the user, calls the connector's `run({userId, ...})`; the connector calls `ctx.secret(name, userId)`, which decrypts for that one call and returns the plain value in memory. The value is used for the outgoing request (or injected into a child process's environment, section 8) and dropped. It is never part of an event, a stored message, a log line (the context's logger redacts it), an error message returned to the page (errors are scrubbed against the values that were used) or a stats row.

**Shared connectors.** An admin can mark an agent *team* (one set of credentials for chosen users or groups): users see it and can run it, but never see or read its secrets, and the audit log records who ran what.

## 6. The conformance kit

One test file that every connector must pass (`connector-kit`), run against the connector with a fake backend the connector author provides (a small server or a recorded fixture, as for Agent Zero and Hermes today). It checks: the manifest and schema are valid and match the exported capabilities; `run()` never yields `RUN_STARTED` or `RUN_FINISHED` (the hub does), yields only well-formed events, and ends or throws; aborting the signal ends the run within a second; `stop` is idempotent; with `readback`, `transcript()` returns turns the reconciler can match with no duplicates and reports a missing session as `exists: false`; with `tools`, every `TOOL_CALL_START` is closed; with `usage`, the numbers are integers; and a **secrets check**: the kit runs the connector with a canary secret and fails if the canary appears in any event, log line or thrown message. The four built-ins are ported onto the interface first and pass the kit, which proves it before any new connector depends on it.

## 7. Loading connectors without rebuilding the image

`connectors/` (a mounted directory) and `plugins` entries in the config can name a directory with a `connector.json` or an installed package. The loader reads manifests, checks `apiVersion`, imports the entry module and registers the id; a broken connector is reported in Settings → Connectors and skipped, never fatal. The image stays dependency-free: a connector that needs packages brings them in its own directory. An operator-installed connector runs inside the hub process with the hub's privileges: install only code you trust (the same trust as the hub image itself). Connectors that run foreign code (section 8) do it in a child process or container, not in the hub.

## 8. Connectors that spawn command-line agents: the security model

An ACP, Claude Code or Codex connector starts a program that can read files and run commands. The connector, not the agent, owns the safety:

- **A runner, not the hub process.** The CLI runs in a separate process under a runner that the operator configures: a container per user (preferred), or `bwrap`/`firejail` on a host, never a bare child of the hub. The hub talks to it over stdio.
- **Working directory.** Each user gets their own workspace directory (a volume), mounted read-write into the sandbox and nothing else of the host. A project may map to a subdirectory. No access to the hub's data directory, `config.json`, `.env` or other users' workspaces.
- **No host secrets.** The child's environment is built from an allowlist (`PATH`, `HOME` inside the sandbox, locale) plus the *user's own* key for that agent, injected for that run. The hub's `TROPILLA_TOKEN`, Wrangler key and every other connector's key are never in it.
- **Resource limits.** Wall-clock timeout per run (default 15 minutes), memory and CPU quotas (cgroups, or the container's), a cap on processes and open files, a cap on output size per run, a cap on concurrent runs per user. Cancel kills the whole process tree.
- **Network.** The agent needs its model provider; the default is outbound allowed to that host only where the runner can enforce it, otherwise documented as open. No inbound ports.
- **Tool permissions.** ACP's `session/request_permission` (and the CLIs' permission modes) map to an approval prompt in the chat. The default for a headless run is to *deny* what is not pre-allowed in the connector's config (read-only tools allowed, shell and file writes asking), never `--dangerously-skip-permissions` or `danger-full-access` unless the operator sets it for a sandbox they accept.
- **The user's own login.** The user supplies **their own API key** (or signs in inside their own sandbox, with the credentials staying in that sandbox's home). **The hub must not store, copy or proxy consumer subscription logins** (a Claude, ChatGPT or Gemini subscription): the vendors' terms for those products are for the person using the official client, and routing other people's use through a shared login is the thing most likely to be forbidden. Each vendor's current terms must be read before any such connector ships, and the safe default is API keys. The owner's logged-in CLI on a developer machine is never used or copied by the hub or by tests.
- **Audit.** Every run records who, which agent, which workspace, the exit state and the resource use (numbers only, as for stats).

## 9. The connectors to build

**ACP (Agent Client Protocol).** A JSON-RPC 2.0 protocol over the agent's stdio: `initialize` (capabilities), `session/new` (a working directory, MCP servers) returning a session id, `session/prompt` (a turn), the agent streaming `session/update` notifications while it works, `session/cancel`, `session/request_permission` from the agent, and optionally `session/load` to resume. Several agents speak it directly or through an adapter, so **one connector** could cover Claude Code, Codex, Gemini CLI, goose and others. Mapping: message chunks to `TEXT_MESSAGE_*`, thought chunks to `REASONING_CONTENT`, tool calls and their updates to `TOOL_CALL_*`, plan updates to `ACTIVITY`, permission requests to an approval prompt, the stop reason to the end of the run. The hub's thread id maps to an ACP session (`sessions`), `session/load` gives read-back where the agent supports it. Which agents and adapters actually work, and how well, is the spike (section 11).

**Claude Code, direct.** `claude -p --output-format stream-json` (with `--input-format stream-json` for multi-turn input, `--resume <session>` to continue, `--allowedTools` and `--permission-mode` for permissions) emits a JSON event per line: a good fallback where ACP is not enough, with the CLI's own session id as the `sessions` mapping.

**Codex, direct.** `codex exec --json` emits JSONL events (`thread.started`, `turn.started`, `item.*`, `turn.completed`, `turn.failed`, `error`), `codex exec resume <thread>` continues, `--sandbox` picks the sandbox mode, and credentials come from the CLI's own login or an API key in the environment.

Each is a connector like any other: manifest, schema (command, model, permission policy; the key is a user-scope secret), the conformance kit, and the runner of section 8.

## 10. Ordered plan

| # | Step | Depends on | Effort |
| --- | --- | --- | --- |
| 1 | Manifest, `ConnectorContext` (secrets, log, state), loader for a mounted directory, `apiVersion` check; port the four built-ins onto it | none | 4 to 5 days |
| 2 | Conformance kit and the canary-secret check; the four built-ins pass | 1 | 2 to 3 days |
| 3 | Config schema validation on the server and the Settings form rendered from it (secret fields write-only, masked hint) | 1 | 3 days |
| 4 | Secret store: encryption at rest, the precedence rules, env and secrets-file sources, locked fields, rotation | AUTH stages 2 to 3 (users), 3 | 4 to 5 days |
| 5 | Per-user isolation of agents, chats, projects, stats and Wrangler usage; admin and user roles; team connectors; the audit log | AUTH stage 3 (the isolation matrix is its first step) | 5 to 7 days |
| 6 | The runner for CLI agents: container or bwrap, workspace volumes, env allowlist, limits, process-tree kill | 1 | 4 to 5 days |
| 7 | ACP connector | 1, 2, 6 | 4 to 6 days |
| 8 | Claude Code (stream-json) and Codex (exec json) connectors | 1, 2, 6 | 3 to 4 days each |
| 9 | Documentation per connector: what is exact, what is estimated, what the agent can and cannot do | each | half a day each |

Steps 1 to 3 are useful on their own (single-user, no new auth) and unblock community connectors; 4 and 5 are the multi-user work; 6 to 8 are the CLI agents. About 35 to 45 working days for everything.

## 11. Open questions for the spike

- Which agents really speak ACP today, over which command (a native flag or a separate adapter), and how complete their `session/update`, permission and `session/load` support is.
- Whether ACP's `session/load` or the CLIs' resume give usable read-back, and how their transcripts match the hub's reconciler.
- Whether ACP covers tool results and usage well enough, or whether the direct Claude Code and Codex connectors are needed for fidelity.
- The runner choice for a self-hosted homelab (Docker socket access has its own risk) versus a hosted deployment.
- Each vendor's current terms on non-interactive use and on shared or proxied logins.
