# Continuing a chat in the agent itself (read-through sync)

An agent that keeps its own session (Agent Zero) can be continued directly in the agent's own UI. The hub did not see those messages. Read-through sync reads the agent's own record of the conversation back into the hub chat.

## What happens

- When you **open a chat** of such an agent, and every **20 seconds while it stays open** (only while the tab is visible and no run is going on in the hub), the hub asks the agent for the conversation (Agent Zero: `poll` with `log_from: 0` for the context that is the hub thread id).
- It walks the agent's turns **in order** against the hub's transcript and matches by **content**, ignoring whitespace (a reply stored while it was still streaming also matches its finished text). Turns that come after the last turn the hub has are **added**; nothing is ever matched by position alone, so a repeated question lands in its own place and **nothing is duplicated**.
- Added turns carry a small **from agent** tag and the agent's **own timestamps** when it reports them. The hub log stays append-only: they are stored as a batch of events marked `fromAgent`.
- A thin line under the chat header says **"Continued in the agent: N messages added from it"** with **Undo**. Undo hides that batch (the events stay in the log) and remembers the turns, so the next sync does not bring them back.
- The **Refresh from agent** icon next to the title (only for agents that support it) does the same on demand and says "Already up to date" when there is nothing to add.
- Anything the agent has not finished (a reply still being written) is picked up on a later sync.

## When the agent's session is gone

If none of the hub's turns exist in the agent's record (the context was deleted, or reset in the agent), the line says **"The agent session no longer exists or was reset. This transcript is kept here."** with **Start fresh**, which opens a new chat with the same agent (and project). The hub transcript is never changed or deleted by a sync, and the poll stops until you reopen the chat. If the agent has fewer turns than the hub (a partial reset) nothing is removed either; only turns after the last matching one are added.

Limits, on purpose: only turns **after** the last turn the hub already has are imported; a gap in the middle of the agent's record is left alone. An agent's greeting in a fresh context is not part of the conversation and is not imported. The agent's progress items, tool calls and reasoning are not imported, only the user messages and the final answers.

## Per connector

| Connector | History | Read-back |
| --- | --- | --- |
| `agent-zero` | Agent-held (`history: "none"`, the context is the hub thread id) | **Implemented** as above. |
| `openai-compat` (also LiteLLM, vLLM, OpenAI) | **Hub-sent every turn**: the hub resends its own transcript | Nothing to read back. Continuing the same conversation in another client is invisible to the hub and harmless: the hub's next turn is built from its own transcript. |
| `hermes` | Hub-sent by default. With **`session: true`** it is agent-held: the hub thread id is the Hermes session id | **Implemented (0.8.0)** with `session: true`; see "Hermes" below. |
| `openclaw` (WebSocket) | Agent-held: the session key is `hub-<thread id>` | **Implemented (0.8.3)**; see "OpenClaw" below. The older `openai-compat` route to OpenClaw stays hub-sent, final text only, with no read-back. |
| `demo` | Built in | Nothing to read back. |

`GET /api/agents` reports `canSync` per agent; `POST /api/threads/:id/sync` runs one sync (`status`: `in-sync`, `imported`, `gone`, `busy`; `imported`: the number of turns added) and `POST /api/threads/:id/sync/undo {batch}` undoes an import. A connector opts in by implementing `transcript(threadId)` (see `src/core/connector.ts`).

## Hermes (0.8.0)

Set `"session": true` in the Hermes agent's options. Then:

- Every request carries `X-Hermes-Session-Id: <hub thread id>` (the API server never remaps an explicit id) and only the **new message** is sent; Hermes holds the history. There is no mapping table: the thread id is the session id, as the context is for Agent Zero.
- A chat that already has hub history but no Hermes session yet (it was hub-sent before) sends its history **once**, on its next turn, so nothing is lost when session mode is switched on. The check is one `GET` per chat, once.
- Read-back is `GET /api/sessions/{id}/messages` with the agent's key, through the same `reconcile`, UI and tests as Agent Zero: content-matched, no duplicates, tagged from agent with the message times when the body has them, undoable, append-only.
- **Defensive about what the docs leave open:** the body may be a bare array or wrapped (`messages`, `data`, `items`); only `user` and `assistant` messages with text are read (a part array of `text` or `output_text` parts is joined), tool results, system prompts and tool-call-only messages are skipped, consecutive assistant messages join into one turn, timestamps may be seconds, milliseconds or ISO strings.
- **404 or 410** means the session is gone (Hermes retires a deleted id): the "session no longer exists" line with Start fresh. **409** (a session owned by another surface: CLI, TUI, messaging) is reported as "Cannot read this session: ...", nothing is imported, nothing is lost, and polling stops for that chat.
- **Live capture (2026-11-10, `tools/capture-hermes.ts`, throwaway sessions deleted afterwards):**
  - `POST /api/sessions` with a client-chosen `id` answers 201 with `{object, session: {id, source, user_id, model, title, started_at, ended_at, end_reason, message_count, tool_call_count, ...}}`: the hub can create its own session under the hub thread id, so **no mapping table is needed** for chats the hub creates (the chat completions call with `X-Hermes-Session-Id` creates it implicitly, which the capture also confirmed).
  - `GET /api/sessions/{id}/messages` answers `{object, session_id, data: [...], pagination: {limit, offset, order, returned}}`; an empty session gives `data: []`. Each row has `id` (number), `session_id`, `role`, `content`, `tool_call_id`, `tool_calls`, `tool_name`, `timestamp` (number), `token_count`, `finish_reason`, `reasoning`, `reasoning_content`, `display_kind`. The connector reads it with `limit`/`offset` (200 per page, `pageSize` to change, up to 20 pages) and honours `order`.
  - `GET /api/sessions` lists sessions of several surfaces (`api_server`, `a2a`, `tui` seen), each with its `source`.
  - A deleted session answers 404 afterwards (as assumed for the "session gone" state).
- **Second capture (all surfaces):** `GET /api/sessions?limit=100` returned sessions from the sources `api_server`, `unknown`, `a2a`, `tui`, `cli`, `kanban` and `telegram`, and `GET .../messages` answered 200 with the same row shape for one session of each (long sessions page fine: 200 per page up to 20 pages). So **read-back works for a session of any surface**; a hub chat only ever points at a session id the hub chose, so this matters for attaching existing sessions later.
- **The 409 is unverified, by design:** the docs say an API call that tries to act on a session owned by another surface answers 409 `permission_denied`. The capture never wrote to a real session, and the sessions of other surfaces that were read were `api_server` ones (the `tui` and `a2a` sessions were not read), so whether a plain GET on a foreign session answers 409 is still unknown. The connector handles it as documented: reported, nothing imported, polling stops.

What is exact: the text, the order, the message times, and **the output token count**: when the stream carried no usage report, the connector reads the reply's `token_count` from Hermes' own record after the turn and reports that, so the generation stats are exact for Hermes (that record has no prompt tokens).

## OpenClaw (0.8.3)

Set the agent's `type` to `openclaw` and give it `options.url` (the Gateway WebSocket, `ws://host:port`) and the gateway's shared secret as `token` or `tokenEnv` (or `password`, `passwordEnv`); `agentId` and `sessionPrefix` (default `hub-`) are optional. Without `url` but with `baseUrl` the agent behaves exactly as the `openai-compat` route did (final text only, no read-back, no tool events), so existing setups keep working; with neither it fails at start with a message that says what to set.

- **Handshake:** wait for `connect.challenge`, then `connect` with protocol 4, role `operator`, scopes `operator.read` and `operator.write`, the capabilities `tool-events` and `chat-only-assistant-text`, and the shared secret in `auth`. A device that is not paired gets `PAIRING_REQUIRED`; the error shown says to run `openclaw devices approve <id>` on the gateway and try again.
- **Device pairing (built, 0.8.7):** a live gateway accepts the shared token alone but grants it **no scopes** (`sessions.list` answers `FORBIDDEN`, "missing scope: operator.read"); read access belongs to a paired device. The public docs do not give the signing scheme but the OpenClaw sources do (`packages/gateway-client/src/device-auth.ts`, `src/infra/device-identity.ts`, `src/infra/ed25519-signature.ts`), and the connector follows them exactly: an **Ed25519** key pair (stored as JSON, mode 600, in `<data dir>/openclaw-device-<agent id>.json`, or `options.deviceKeyFile`, created on first use); the public key is sent as its **32 raw bytes in base64url**; the device id is the **SHA-256 of those bytes, hex**; the signature is Ed25519 over the UTF-8 bytes of `v3|deviceId|clientId|clientMode|role|scopes(comma-joined)|signedAtMs|token|nonce|platform|deviceFamily` (token empty when there is none, `signedAtMs` and `nonce` taken from `connect.challenge`, platform and deviceFamily trimmed and lower-cased), base64url. The first connect makes the gateway create a **pending pairing request**; the connector fails with `PAIRING_REQUIRED` and the message says to run **`openclaw devices approve <requestId>`** on the gateway (the owner does this; the hub never approves anything), after which the same connection gets its scopes. `options.device: false` turns this off; `options.deviceModule` still replaces the built-in signing.
- **Chat:** each hub thread is the session `hub-<thread id>` (`sessions.resolve` with `allowMissing`, then `sessions.create`, then `sessions.messages.subscribe`, all best effort), `chat.send` with the run id as idempotency key. Text comes from `chat` events (`delta`: the first frame's `message` snapshot, then `deltaText`, `replace` swaps the text; `final`, `aborted`, `error`). Tool calls, results and usage come from `agent` events, mapped defensively (their payload fields are only partly documented); anything unrecognised is kept as RAW. Stop sends `chat.abort`.
- **Read-back:** `chat.history` through the same `reconcile` as the other agents, following `olderCursor` for up to five pages. A `reset` row drops what came before it; a missing session (or a `reset` answer) is the "session no longer exists" state; a connection without `operator.read` is reported as unavailable and nothing is imported.
- A hub chat that existed before the switch does **not** have its history sent to OpenClaw (there is no safe place to put it): its next message starts a fresh OpenClaw session and the hub transcript stays as it is.
- **Live capture, first run:** the connect request was refused with `INVALID_REQUEST` ("invalid connect params: at /client/id: must be equal to one of the allowed values; at /client/mode: ...") and the socket closed with 1008: the gateway validates `client.id` and `client.mode` against enums, and the id `tropilla` and the mode `operator` are not in them (the docs only show examples: id `cli` with mode `operator`, and `gateway-client` with `backend`). The connector now sends `gateway-client` / `backend` by default and takes `options.clientId` / `options.clientMode`; a rejection says to set them. `tools/capture-openclaw.ts` prints the full validation message and retries candidate pairs (one fresh socket each, never a chat message), reporting the accepted pair; the default is confirmed or changed from that output.
- **Live capture, second run:** the accepted client pair is **`cli` / `cli`** (the documented `gateway-client` / `backend` was not the first to pass), which is now the default. The connect is accepted with protocol 4, role operator, the shared token and no device, and the hello-ok carries `server` (`version`, `buildId`, `bootId`, `controlUiBuildSource`, `connId`) and `features` (522 method names, 66 event names), but no scopes. `capture-openclaw` now prints the granted scopes and, when `operator.read` is missing, connects once more with a device identity to create the pending pairing request and prints the exact approval command.
- **Live capture, third run (0.10.11): the event stream of a chat run.** Events carry the **canonical session key** `agent:<agentId>:<key>` (chat.send and sessions.resolve accept the plain key; `sessions.messages.subscribe` returns the canonical one; chat.history takes the plain key). A run is: `chat` `status` frames (`preparing_workspace`, `preparing_context`, `starting_model`) mirrored by `agent` `run_status`, `agent` `lifecycle` (`start`, `model`, `finishing`, `end` with `terminalReply` and `terminalReceipt`), `chat` `delta` frames (`deltaText`, with a `message` snapshot on the first of a segment) and one `chat` `final` with the whole text of the last segment. `replace: true` with an empty `deltaText` ends a text segment (it comes right after a tool call starts); `replace: true` with text starts the next one. Tool calls are `agent` `tool` events with `data.phase` `start` (`name`, `toolCallId`, `args`), `update` (`partialResult`) and `result` (`result.content`, `isError`), mirrored by `item` and `command_output`; two calls can run at once. `usage` reports `outputTokens: 0, usageReport: {state: "unavailable"}` on this gateway. **Approvals:** no approval event appeared; shell commands ran without asking, and a request for elevated execution was refused by the gateway's own gates and came back as an error tool result. Fixtures: `fixtures/openclaw-*.jsonl`.
- **Diagnostics (0.13.8).** `traceFile` writes every gateway event of a run (redacted: secret-looking fields blanked, the shared secret scrubbed, no handshake) as JSON lines to a file in the data directory; `caps` replaces the handshake capabilities (default `tool-events`, `chat-only-assistant-text`). Use them to see what the gateway sends, for example whether reasoning reaches clients, then turn them off and delete the file: it holds prompts and output.
- **A lost connection does not lose the run (0.13.4).** A proxy between the hub and the gateway may drop the WebSocket, or leave it open but dead. During a run the connector notices a close at once, and a connection silent for `heartbeatSeconds` (20) is asked a cheap `sessions.resolve`; no answer within `heartbeatTimeoutMs` (10000) gives it up. It then reconnects with backoff (up to `reconnectMaxMs`, 10000, between tries), subscribes again and asks `chat.history` whether the run is still in flight (`inFlightRun`; a 2026.12 gateway leaves it out when nothing runs and says `sessionInfo.hasActiveRun: false`, from its source). Still running: its events reach the new connection. Ended while away: the reply is read from the history and the run ends at once. A gateway that does not report `inFlightRun` is not guessed about: the run keeps waiting, within `maxSeconds`, which counts silence (0.13.7): a run is ended only when the agent sends nothing for that long, so a long run that keeps working is not cut off. A `chat.send` lost with the connection is sent again with the same idempotency key.
- **A message behind an earlier run (card 39).** Tropilla queues its own messages per chat, but a run started elsewhere (another client, a sub-agent's completion) may still be going. When a sent message shows no event of its own run for 5 seconds, `chat.history` is asked once: `pendingInputs` marks it as `queued`, or another run of the session is in progress. The status line then says that OpenClaw is still busy with an earlier run. Only events that name the message's own run count as a sign of life, so `maxSeconds` also ends such a wait. Field names are from the gateway's source (2026.12.1); the case has not been captured live.
- **Not verified against a live gateway yet** (fixtures and a fake gateway only): the `chat.history` row shape (assumed `role`, `content` parts, optional `timestamp`), the exact tool-event fields, whether `chat` events reach a connection without `sessions.messages.subscribe`, and the device signing scheme. These are the points for the live capture.

What is exact: text and order, tool calls when the gateway reports them, times when the rows carry them.

## Hermes and OpenClaw plan

Status: **research only, nothing built**. It is a release blocker for the public announcement (ROADMAP, pre-release checklist). Sources read-only: the [Hermes API server docs](https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server), the [OpenClaw gateway client docs](https://docs.openclaw.ai/gateway/clients) (frame shapes live in its protocol spec, not read yet), and the homelab notes below.

### Hermes (API server)

What the docs say:

- `POST /v1/chat/completions` is **stateless** (full `messages` every call): what the hub does today. `X-Hermes-Session-Id` continues an explicit session; without it the session is derived from the system prompt plus first user message.
- `GET /api/sessions` (paged, `source` filter), `GET /api/sessions/{id}/messages` (live transcript; `include_compacted`), `DELETE`, `POST /api/sessions/{id}/chat` and `/chat/stream` (SSE with `assistant.delta`, `tool.started`, `tool.completed`, `run.completed`...), and `/v1/runs/*` with an events stream. Bearer `API_SERVER_KEY`. No per-minute limit; `max_concurrent_runs` (default 10) answers 429.
- A deleted session id is **retired and never reused**: a clean signal for the "session deleted" state.
- **API sessions cannot bind to a session owned by another surface** (CLI, TUI, messaging): 409 `permission_denied`. To act on those the docs point to the gateway WebSocket (`prompt.submit`).

Proposed design:

1. Switch Hermes chats to **agent-held sessions**: the hub creates (or derives) one Hermes session per hub thread, stores the mapping (`thread_id -> hermes_session_id`, a small table), and sends turns with `/api/sessions/{id}/chat/stream` (or chat completions plus `X-Hermes-Session-Id`). `history: "none"`.
2. Implement `transcript(threadId)` with `GET /api/sessions/{id}/messages` and reuse `reconcile` unchanged (user and assistant turns, content-matched, from-agent tag, undo). `exists` is false on 404 or a retired id.
3. Existing hub chats keep working as hub-sent (`history: "full"`); the agent-held mode is per agent in config, so nothing breaks on upgrade.

Unknowns to settle first (all answerable with one live instance):

- The exact response bodies of list, messages, create and delete (not in the docs).
- Whether messages typed in the Hermes CLI or Telegram into the **same** session id appear in `/messages` (the docs say API sessions cannot bind to another surface's session, so continuing "elsewhere" may mean a different session; then read-back means listing sessions by `source` and letting the user attach one).
- Timestamps per message, and whether `include_compacted` matters for matching.
- Whether `tool.started` here is richer than today's `hermes.tool.progress` event.

### OpenClaw (Gateway WebSocket)

What the docs say:

- Clients connect over WebSocket: wait for `connect.challenge` (with `ts`), sign a device payload, send `connect` with a role (`operator`) and scopes, and receive `hello-ok` with a `deviceToken` to persist. A new device gets `PAIRING_REQUIRED` until an operator runs `openclaw devices approve <requestId>`. Protocol version 4 (3 accepted). Scopes: `operator.read` (`chat.history`, `sessions.list`, `sessions.subscribe`), `operator.write` (`chat.send`).
- `chat.history(sessionKey, ...)` returns `messages`, `hasMore`, `inFlightRun` (`runId`, `text`) and `sessionInfo`; rows carry `__openclaw` metadata (`id`, `seq`, `kind` of `compaction` or `reset`).
- Streaming arrives as `agent` events with `runId` and a per-run `seq` (a forward gap means reload `chat.history`); **tool events only reach connections that advertise the `tool-events` capability**; `sessions.changed` events announce changes (including **another client typing in the session**), a delete keeps the id with no replacement row, a reset appears as a `kind: "reset"` row.

Notes on the chat-completions route: it **streams only the final text** (no tool visibility, no reasoning), and any proxy or bridge in front of the gateway adds its own request and rate limits.

Proposed design: a **WebSocket connector** (`type: "openclaw"`), zero new dependencies (Node 22 has a WebSocket client):

1. Handshake and **device pairing as Paperclip does it** (generate a device key once, request pairing, the operator approves it on the OpenClaw side, persist the device token in the hub's data directory, never in config).
2. `run()`: `chat.send` for the mapped session key, then map `agent` events to hub events (text, reasoning, tool start, args, result, end) with the `tool-events` capability, dropping duplicates by `seq` and reloading `chat.history` on a gap. This also gives real tool visibility, which the chat-completions route cannot.
3. `transcript()`: `chat.history` (rows, `__openclaw.id` for stable matching, `kind: "reset"` and delete events as the session-gone state), reusing `reconcile`. A `sessions.subscribe` stream can later replace the 20 s poll with push.
4. A directly reachable gateway port avoids the limits of a proxy in front of it; otherwise long runs need a keep-alive or a raised timeout.

Unknowns:

- Frame shapes (`req`, `res`, `event`), the payload of tool events, `chat.send` parameters and `chat.abort`: read the Gateway protocol specification, then capture a real session as a fixture (as was done for Agent Zero and Hermes).
- The device-pairing signing scheme and key type (copy from Paperclip's implementation rather than guess).
- How to name the session key for a hub thread and whether the gateway lets the hub create one.
- Whether the gateway port may be exposed directly, or must stay behind the bridge.
- Whether history rows include timestamps and the model's `usage` (it would also make token stats exact).

### Order and effort

1. **Hermes first**: plain HTTP, documented endpoints, an existing connector to extend; reuses `reconcile`, the UI and the tests. About 2 to 3 days, most of it spent on one live capture and the session mapping table, with a fake Hermes server for tests as in `test/sync.test.ts`.
2. **OpenClaw second**: a new connector with a handshake, pairing and event mapping; about 5 to 7 days, mostly protocol reading, the pairing flow and fixtures. Tool visibility is a bonus that makes it the larger win.
3. Then a connector page per agent saying what is exact (history, tokens, tools, timestamps), about half a day.

Parity requirements for both (same tests as Agent Zero): content-matched import with no duplicates, the from-agent tag with the agent's timestamps, undo, an explicit "session no longer exists" state that never touches the hub transcript, and no change for chats that stay hub-sent.
