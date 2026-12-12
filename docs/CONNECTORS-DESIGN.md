# Connectors: a modular design, per-user keys, and CLI agents

Status: **steps 1 to 3 of 10 built (0.11.0 to 0.11.2), plus the Claude Messages API connector (0.12.0) and the runner with the Codex, Qwen Code and OpenCode connector (0.13.0, [RUNNER.md](RUNNER.md))** (the manifest, the context, the directory loader, capability declarations for the built-ins, the conformance kit with the canary-secret check, which found and fixed three secret leaks in the built-ins; the schema-driven Settings form with write-only credentials, the secret precedence rules, per-user isolation and the CLI agents are still proposals). **Guide for writing a connector: [WRITING-A-CONNECTOR.md](WRITING-A-CONNECTOR.md).** It is the design behind two roadmap items: *Multi-user with per-user keys and connectors* and *Modular connectors* ([ROADMAP.md](ROADMAP.md)). It builds on [AUTH.md](AUTH.md) (stages 2 and 3) and on what the built-in connectors already do ([SYNC.md](SYNC.md), [STATS.md](STATS.md)).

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
| `subagents` | can read a sub-agent's own transcript on demand (`subagentTranscript`, optionally `subagents`) | the View transcript action on a spawn tool card and its modal (section 4, card 35) |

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

**Sub-agent transcripts (card 35, built).** Two optional methods, declared together as the capability `subagents` (the conformance kit checks the pair `subagents` / `subagentTranscript`):

```ts
subagents?(threadId: string, signal?: AbortSignal): Promise<SubAgent[]>;          // {id, label?, running?, startedAt?}, oldest first
subagentTranscript?(threadId: string, childId: string, signal?: AbortSignal): Promise<SubAgentTranscript>;
// SubAgentTranscript = {exists, unavailable?, running?, label?, events: (HubEventBody | {type: 'USER_MESSAGE', text})[]}
```

Both only read: they never start, stop or send anything to the agent. `subagentTranscript` is required for the capability; `subagents` is optional and serves two purposes: the page lets the user pick a child when the spawn row does not name one, and the hub checks that a requested child belongs to the thread. The hub exposes them as `GET /api/threads/:id/subagents` (`{listed, subagents}`) and `GET /api/threads/:id/subagents/:childId` (`{id, exists, running, label, events, unavailable}`); both are GET, so a read-only API token may use them. A connector without the capability answers `501` with `code: "NOT_SUPPORTED"`; a child that is not the thread's answers `404` with `code: "UNKNOWN_SUBAGENT"` (with a list, the child must be in it; without one, its id must appear, as a whole token, in a tool result stored for the thread, which is how an OpenClaw `childSessionKey` is checked); an agent error is `502`. **Nothing is stored**: the transcript is what the agent holds at that moment, so the event log, history, sync and stats are unchanged. The per-connector details are in [SUBAGENTS-RESEARCH.md](SUBAGENTS-RESEARCH.md), section "What was built".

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

**Built in 0.11.1** as `src/core/conformance.ts` (plain code, no framework) plus `npm run conformance -- <dir> <id>`; the built-ins pass it in `test/conformance.test.ts`. What was built differs from the first sketch below in two ways: the harness plants the canaries and the connector author supplies fake backends as scenarios (a failing agent that echoes the request back is the scenario that catches leaks), and `stop` idempotence, the `usage` integer check and the `readback` reconciler check are not in the kit yet (readback is exercised, a transcript that fails must not leak). The original sketch:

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

**Claude, through the Messages API (built in 0.12.0, `type: "claude"`).** Not one of the CLI connectors below: no process, no runner. It streams the Messages API with the user's API key and shows what the API itself runs (web search) as tool cards; it has no shell or file tools, because the API can only call those on the client and the hub runs none. It is the first connector that needs no runner and the one that can be tested with only an API key. The fixtures are from the documented stream until a live capture replaces them (`npm run capture:claude`).

**Codex, Qwen Code and OpenCode, through the runner (built in 0.13.0, `type: "cli"`).** Not ACP: the three agents' own headless JSON modes, which carry tool output and usage that ACP does not. A runner sidecar (not the hub) starts them; the connector reads their event streams with one parser per agent, written against real captures. Any OpenAI-compatible gateway works behind them, so they are testable without a vendor account. Details, limits and what was and was not verified: [RUNNER.md](RUNNER.md).

**Claude Code, direct.** `claude -p --output-format stream-json` (with `--input-format stream-json` for multi-turn input, `--resume <session>` to continue, `--allowedTools` and `--permission-mode` for permissions) emits a JSON event per line: a good fallback where ACP is not enough, with the CLI's own session id as the `sessions` mapping.

**Codex, direct.** `codex exec --json` emits JSONL events (`thread.started`, `turn.started`, `item.*`, `turn.completed`, `turn.failed`, `error`), `codex exec resume <thread>` continues, `--sandbox` picks the sandbox mode, and credentials come from the CLI's own login or an API key in the environment.

Each is a connector like any other: manifest, schema (command, model, permission policy; the key is a user-scope secret), the conformance kit, and the runner of section 8.

## 10. Ordered plan

| # | Step | Depends on | Effort |
| --- | --- | --- | --- |
| 1 | Manifest, `ConnectorContext` (secrets, log, state), loader for a mounted directory, `apiVersion` check; port the four built-ins onto it | none | 4 to 5 days |
| 2 | Conformance kit and the canary-secret check; the four built-ins pass (built, 0.11.1) | 1 | 2 to 3 days |
| 3 | Config schema validation on the server and the Settings form rendered from it (secret fields write-only, masked hint) (built, 0.11.2) | 1 | 3 days |
| 4 | Secret store: encryption at rest, the precedence rules, env and secrets-file sources, locked fields, rotation | AUTH stages 2 to 3 (users), 3 | 4 to 5 days |
| 5 | Per-user isolation of agents, chats, projects, stats and Wrangler usage; admin and user roles; team connectors; the audit log | AUTH stage 3 (the isolation matrix is its first step) | 5 to 7 days |
| 6 | The runner for CLI agents: container or bwrap, workspace volumes, env allowlist, limits, process-tree kill | 1 | 4 to 5 days |
| 7 | ACP connector | 1, 2, 6 | 4 to 6 days |
| 8 | Claude Code (stream-json) and Codex (exec json) connectors | 1, 2, 6 | 3 to 4 days each |
| 9 | Documentation per connector: what is exact, what is estimated, what the agent can and cannot do | each | half a day each |

Steps 1 to 3 are useful on their own (single-user, no new auth) and unblock community connectors; 4 and 5 are the multi-user work; 6 to 8 are the CLI agents. About 35 to 45 working days for everything.

## 11. Open questions for the spike (answered, as far as documentation goes, in section 12)

- Which agents really speak ACP today, over which command (a native flag or a separate adapter), and how complete their `session/update`, permission and `session/load` support is.
- Whether ACP's `session/load` or the CLIs' resume give usable read-back, and how their transcripts match the hub's reconciler.
- Whether ACP covers tool results and usage well enough, or whether the direct Claude Code and Codex connectors are needed for fidelity.
- The runner choice for a self-hosted homelab (Docker socket access has its own risk) versus a hosted deployment.
- Each vendor's current terms on non-interactive use and on shared or proxied logins.

## 12. Spike findings (2026-11-10): ACP, Claude Code headless, Codex exec

**What was done, and what was not.** A documentation spike: the vendors' own docs and adapter READMEs were read, and the npm registry was queried for versions and licences. **Nothing was installed or run, and no login file of anyone was used or copied**: any trial of a logged-in CLI is a read-only prompt run by the owner at their command, with their own account, never by the hub or by a test. So the findings are what the docs say; the "to verify" column is what a first hands-on run must settle.

### The three options side by side

| | ACP (one connector) | Claude Code headless | Codex exec |
| --- | --- | --- | --- |
| Transport | JSON-RPC 2.0 over the agent's stdio, a long-lived process per session | `claude -p` per turn, newline-delimited JSON on stdout (`--output-format stream-json --verbose --include-partial-messages`); multi-turn through `--resume <session id>` or `--input-format stream-json` | `codex exec --json` per turn, JSON Lines on stdout; `codex exec resume <id>` |
| Streaming | `session/update` notifications (message and thought chunks, tool calls and updates, plans) | `stream_event` text deltas, `assistant` and `user` messages with `tool_use` and `tool_result` blocks, a final `result` | `item.started` and `item.completed` for agent messages, reasoning, command executions, file changes, MCP tool calls, plan updates; no token-level deltas documented |
| Session and read-back | `session/new`, `session/prompt`, `session/cancel`, optional `session/load`; the Claude adapter lists, resumes with replay and closes sessions | `session_id` in the output; the transcript is a `.jsonl` file on disk, `--resume` takes an id or that path | `thread_id` in `thread.started`; sessions are rollout files unless `--ephemeral` |
| Usage | not part of the core protocol (agents may add it) | `result` carries `total_cost_usd`, usage and a per-model breakdown (client-side estimates) | `turn.completed` carries `input_tokens`, `cached_input_tokens`, `output_tokens`, `reasoning_output_tokens` |
| Permissions | `session/request_permission` from the agent: maps to an approval prompt | pre-allow with `--allowedTools`, pick `--permission-mode` (`dontAsk` denies everything not allowed), `--permission-prompts none` for unattended runs; denials come back as `permission_denied` events | `--sandbox read-only` (default), `workspace-write`, `danger-full-access`; `--full-auto` is gone, use `workspace-write` or `--approve-for-me` |
| Stop | `session/cancel` notification | SIGINT ends the turn cleanly; SIGTERM exits 143 and leaves the turn unfinished | kill the process |
| Isolation hooks | the agent process is ours to sandbox | `--bare` skips hooks, skills, MCP servers, `CLAUDE.md` and auto memory (and never reads OAuth or the keychain, so it needs `ANTHROPIC_API_KEY`); without it a `-p` run executes the working directory's hooks and MCP servers even in an untrusted folder | `--ignore-user-config`, `--ignore-rules`, `--ephemeral`, `--skip-git-repo-check` |
| Auth | per agent; the Codex adapter advertises ChatGPT login, an API key (`CODEX_API_KEY` or `OPENAI_API_KEY`) or a custom OpenAI-compatible gateway; the Claude adapter wraps the Claude Agent SDK | `ANTHROPIC_API_KEY`, or Bedrock, Vertex or Foundry credentials | saved CLI login, or `CODEX_API_KEY` for one invocation |
| Adapter or binary | `@agentclientprotocol/claude-agent-acp` 0.103.0 (Apache-2.0; standalone binaries also bundle the Claude CLI), `@agentclientprotocol/codex-acp` 2.6.0 (Apache-2.0; `npx -y @agentclientprotocol/codex-acp`), `@agentclientprotocol/sdk` 2.5.0 (Apache-2.0) | the `claude` CLI | the `codex` CLI |
| Maturity signals | very active (releases this week); the adapters serve ACP v1 and a v2 draft that may change | stable flags documented, fast-moving versions (several features need v2.1.2xx or later) | documented, `--full-auto` already removed once |

### Findings that change the design

- **ACP is real and broad.** The ACP site's agent list includes native or adapter-based support for Claude (through the Claude Agent SDK adapter), Codex CLI, Gemini CLI, goose, OpenCode, Cline, Kiro CLI, Qwen Code, OpenHands, Junie, Mistral Vibe, GitHub Copilot (preview), Cursor and others, **and Hermes Agent and OpenClaw themselves**. One ACP connector therefore reaches many agents, and Hermes and OpenClaw could eventually be reached through it as well (the existing connectors remain the better fit for their gateway features until ACP support there is proven).
- **The two adapters are not equal to a native client.** The Claude adapter documents tool calls with permission requests, plans, terminals, slash commands, client MCP servers and session list, resume with replay and close (draft v2 adds delete and fork); cancel leaves background commands running; steering is v1 only. The Codex adapter documents tool calls, permission requests, plans, terminal output, client MCP servers, model, reasoning, approval and sandbox selection, mid-turn steering; it does **not** document `session/load`. Whether read-back works is therefore per agent and must be tested.
- **Usage is the weak spot of ACP**: nothing in the core protocol reports tokens or cost. For exact stats the direct Claude Code (`result`: cost and usage) and Codex (`turn.completed`: tokens) connectors are better, so the "direct" options are worth building, not just a fallback.
- **Claude Code's headless mode has a safety trap**: a plain `claude -p` run executes hooks and MCP servers found in the working directory without any trust prompt. A connector must run `--bare` (with an API key) and pass its own MCP and settings explicitly, in a workspace the hub controls.
- **Vendor terms are decisive for Claude.** Anthropic's Claude Code legal and compliance page says products built on Claude's capabilities, **including those using the Agent SDK, should authenticate with an API key** (Claude Console or a supported cloud provider), and the consumer subscription limits assume ordinary individual use; third-party tools using consumer-plan OAuth tokens were blocked from January 2026 and the docs were clarified in February. Per the docs, from 2026-06-15 subscription use of `claude -p` and the Agent SDK draws from a separate monthly Agent SDK credit. Consequence: the hub never stores or proxies a Claude subscription login; each user brings an **API key** (or Bedrock, Vertex, Foundry). OpenAI's Codex docs likewise tell CI users to pass an API key per invocation and to treat `~/.codex/auth.json` as a secret, and not to use ChatGPT-managed auth on shared or public runners. These terms change; re-read them before shipping any connector.
- **Auth plumbing differs per agent but fits the secret model** of section 5: the user-scope secret is an API key injected into the child's environment for one run (`ANTHROPIC_API_KEY`, `CODEX_API_KEY`), never a login file.

### Recommendation

1. **Build ACP first** (plan step 7), on a minimal JSON-RPC client of our own over stdio (about 300 lines: initialize, session/new, prompt, update, cancel, permission, optional load), kept in the connector's directory so the core stays dependency-free; the official TypeScript SDK is an option for that connector if the hand-written client proves a burden. Target agents in order: **Claude (via the adapter) and Codex (via its adapter)**, then Gemini CLI and goose as the proof that it is one connector.
2. **Then the two direct connectors** (step 8), because they give exact usage and a second route if an adapter lags: Claude Code with `--bare -p --output-format stream-json` and `--resume`, Codex with `exec --json` and `exec resume`. Each maps its events to the canonical ones and declares `usage`.
3. **Everything runs in the runner of section 8** (step 6 comes first), with the user's own API key, a per-user workspace, an environment allowlist and `deny` by default for tools that need approval.
4. **To verify with a first hands-on run, by the owner, with their own account and a throwaway workspace:** which of `session/load` and resume really replays a transcript the reconciler can match; whether the Claude adapter honours `--bare`-like isolation or needs the CLI flags passed through; what an ACP `session/update` stream looks like for a long tool-using turn; how much startup latency a per-session process adds; and whether Hermes Agent and OpenClaw over ACP offer anything their gateway connectors do not.
