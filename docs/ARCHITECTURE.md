# Architecture

```
Browser ──POST /api/runs──────────────▶ hub ──▶ connector ──▶ agent (native API)
   ▲                                     │            │
   └──GET /api/threads/:id/events (SSE)◀─┴─ SQLite event log (source of truth)
```

## Flow

1. `POST /api/runs {agentId, threadId?, message}` stores a `USER_MESSAGE` event, starts the run **detached** from the request, and returns `202 {threadId, runId}`.
   **The message queue:** a message for a chat where a reply is still running (or where messages are already waiting) is not refused: it is put at the end of the chat's queue (`queued_messages` table, so it survives a restart), stored as a `MESSAGE_QUEUED` event, and answered `202 {threadId, queued: {id, text, createdAt}}`. When the run's closing event is stored, the hub sends the next queued message, one run at a time and only when the agent itself no longer says it is working, so an agent never receives a message while it is busy and never queues one of its own. Checking for a running reply and queueing happen in one step with nothing in between, so a message sent just as a run ends is never lost or sent twice. `GET /api/threads/:id/queue` lists the queue; `PATCH /api/threads/:id/queue/:qid {text}` changes a waiting message and `DELETE /api/threads/:id/queue/:qid` takes it out (404 once it was sent). Each change, and each message leaving the queue to be sent, is stored as `QUEUE_CHANGED` with the whole queue, so the latest queue event is the queue. Stop ends the running reply; the queue then carries on with the next message (remove queued messages first if you want them gone). Queued messages are deleted with their chat. Connectors know nothing about the queue.
   **A busy agent:** a connector that cannot start a run right now (for example a runner at its limit of runs at once) throws `AgentBusyError` before it yields anything. The hub then keeps the run waiting, shows *Waiting: the agent is busy* once, and asks again with backoff (or after the agent's `retryAfterMs`) until the agent takes it or the user presses Stop. The message is stored once and never marked failed. Any other error stays a run error.
2. The connector yields hub events; the hub assigns a per-thread `seq`, persists each event, and publishes it.
3. `GET /api/threads/:id/events` streams the log as SSE (`id: <seq>`), replaying from `Last-Event-ID` / `?after=` and then tailing live. Subscribing happens before the replay and events are de-duplicated by `seq`, so there is no gap.
4. `POST /api/threads/:id/cancel` aborts the active run.
5. `DELETE /api/threads/:id` deletes a chat for good: the thread, its event log, its search index and its per-chat rows (rename and auto-move logs, sync batches, timeline entries). It answers `409` (`code: RUN_ACTIVE`) while a reply is running in the chat, so a run never writes into a deleted chat: stop it first. Usage numbers are kept (they hold no text). The agent's own session (in Agent Zero, Hermes, OpenClaw and the like) is **not** deleted; delete it in the agent if you want it gone. The deletion is recorded in the audit log by chat id, never by title.

Every URL the hub fetches for an agent, the Wrangler or the update check goes through the SSRF guard (`src/core/netguard.ts`, docs/AUTH.md): private, loopback, tailnet and link-local targets are refused unless `allowedHosts` lists them or `TROPILLA_ALLOW_PRIVATE_URLS=1` is set, and every redirect hop is checked again.

Because runs are detached and the log is replayable, a closed tab, a dropped connection or a buffering proxy degrades to slower updates instead of lost progress.

## Event model

Subset of AG-UI: `RUN_STARTED/FINISHED/ERROR`, `STEP_*`, `TEXT_MESSAGE_*`, `REASONING_CONTENT`, `TOOL_CALL_START/ARGS/END/RESULT`, `ACTIVITY`, `CUSTOM`, `RAW`. See `src/core/events.ts`. Unmapped native events are `RAW`.

## Why this shape

- One canonical vocabulary lets any frontend (the bundled page, assistant-ui, your own) render any agent.
- Connectors are tiny and testable against recorded fixtures.
- History is derived from the log, so there is no second store to keep consistent. Agents with their own session memory use `history: "none"`.

## Open questions

- Interrupts / human-in-the-loop (agent asks for approval): AG-UI models it on `RUN_FINISHED`; not implemented.
- Out-of-tree connector loading (`plugins` in config) is wired but untested.
- Auth beyond a static token (trusted proxy headers, OIDC).
