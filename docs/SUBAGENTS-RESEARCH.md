# Sub-agent transcripts: what the agents expose (research)

Status: **approach A built** (card 35, see [What was built](#what-was-built)); the research below is unchanged. The question: Agent Zero, Hermes and OpenClaw can start sub-agents or parallel workers. Can the hub show what those workers do, for example as a collapsed row in the parent's log with a "view transcript" action that opens the worker's own transcript in a modal?

Short answer: **all three agents give a sub-agent a clean identity and a separate, readable record, but none of them puts the sub-agent's own steps into the stream the hub reads today.** The parent's log shows the spawn as one tool call (with the result at the end); the worker's messages and tool calls live in a separate context or session. Showing them needs the connector to read that second record, which is a change to the connector interface, not only an optional field on events. Options for that are at the end.

Checked against the upstream sources (Agent Zero `v2.16` and `main`, Hermes Agent `v2026.9.24` and `main`, OpenClaw `2026.12.1` docs and `main`, all as of 2026-12-12) and against the reviewed fixtures in `fixtures/`. No live agent was asked anything.

## Per agent

### Agent Zero (`call_subordinate`, `parallel`)

What the hub reads: `POST /api/poll` for the context that is the hub thread id; every log item is mapped by `A0LogMapper` (`src/connectors/agent-zero.ts`).

- **Every log item carries `agentno`** (the agent's number in the chain: 0 is the main agent, 1 its subordinate, and so on), and the `id` of the item (see `fixtures/agent-zero-poll.jsonl`). The connector ignores both today.
- **Up to about v2.11** (`call_subordinate` before 2026-08-19 upstream) a subordinate ran **inside the parent's context**: its items were written into the same log, tagged `agentno: 1` and headed `A1: ...`. In that model sub-agent identity is in the stream, but only by number: a second `call_subordinate` with `reset: true` reuses number 1, so `agentno` alone does not tell two successive subordinates apart (the parent's `subagent` row between them does). Note: in that model a subordinate's own `response` item also gets `kvps.finished`, which the current mapper takes as the end of the **parent's** run.
- **From v2.12 (current, v2.16)** every subordinate gets **its own child context**. The parent's log shows one item of type `subagent` per call (heading "Calling Subordinate Agent", `kvps` = the call's arguments: `message`, `profile`, `name`, `reset`, `context_id`), and its `content` becomes the subordinate's answer when it is done. The connector already maps it to one tool call. Parallel workers (the `parallel` tool) each get their own `subagent` row; the wrapper has no row of its own.
- The child context id is **not** in that row: A0 returns it to the model only (`additional.context_id` in the tool result history). It can be found through the same poll response, whose `contexts` list carries, per child context, `parent_context_id` (our thread id), `parent_agent_number`, `parent_context_kind: "subordinate"`, `parent_context_label` (the `name` argument or the start of the message), `subordinate_slot`, `parallel_job_id` (for parallel calls), `running` and `created_at`.
- The child's full log (agent headlines, reasoning, tool calls, answer) is read with the same `poll` call and `context: <child id>`; the existing mapper can turn it into hub events.

Verdict: **identity clean and in reach** (one poll the connector already makes, plus one poll per child), but the steps are not in the parent's stream. Matching a `subagent` row to its child context goes by label, order and `parallel_job_id`, not by an id in the row.

### Hermes Agent (`delegate_task`)

What the hub reads: `POST /v1/chat/completions` (stream), with the named SSE event `hermes.tool.progress` (`{tool, label, toolCallId, status}`, `src/connectors/hermes.ts`).

- Inside Hermes, a child's events are relayed to the parent with full identity: `subagent_id`, `parent_id`, `depth`, `model`, `goal`, `task_index`/`task_count`, `child_session_id`, `delegation_id` (`agent/subagents/progress.py`, event types `subagent.start`, `subagent.tool`, `subagent.text`, `subagent.thinking`, `subagent.complete`).
- **The chat completions route drops all of it**: its stream wires only the structured tool start and complete callbacks, deliberately not the progress callback (both in v2026.9.24 and on `main`). The hub sees `delegate_task` as one tool call with a label, and its completion without the result. The `/v1/responses` route drops the sub-agent events too, and `/api/sessions/{id}/chat/stream` forwards only the main agent's tool events.
- `POST /v1/runs` (its own event stream) forwards `subagent.start` and `subagent.complete` with `subagent_id`, `child_session_id`, `parent_id`, `depth`, `goal`, `status`, `summary`, token counts and an `output_tail`, but by design not the child's tool calls or text.
- Child sessions are stored with `parent_session_id`: `GET /api/sessions` lists them, and `GET /api/sessions/{child}/messages` returns the child's transcript (the read the connector already does for `session: true`).

Verdict: **nothing in the stream the hub uses.** Identity is available on another route (`/v1/runs`) and the transcript through the session API, so this needs either a route change or a lineage read.

### OpenClaw (`sessions_spawn`, swarm workers)

What the hub reads: the Gateway WebSocket, `agent` and `chat` events for the session `hub-<thread>` (`src/connectors/openclaw-ws.ts`).

- Each sub-agent runs in **its own session**, `agent:<agentId>:subagent:<uuid>`, with its own runs.
- The spawn is a `sessions_spawn` tool call in the parent's stream. Its **result is a receipt with `childSessionKey` and `runId`** (and a Control UI `sessionUrl`), which the hub already stores as the tool call's result text.
- The gateway enriches chat publications of a sub-agent session with `spawnedBy` (the parent's session key), and every event carries `sessionKey` and `runId`.
- The connector keeps only events of its own session and run (`sameSession` and the run id filter), and tool events are routed per run to the connections that registered for it. So a sub-agent's events either never reach the hub's connection or are dropped by the filter; which of the two is not known without a trace (`traceFile`) of a run that spawns.
- The child's transcript is readable with the calls the connector already uses: `chat.history` with `sessionKey: <childSessionKey>`, and `sessions.messages.subscribe` for live events.

Verdict: **identity clean in the parent's stream** (the receipt), steps in a separate session that the connector can read or subscribe to.

## Summary

| | Sub-agent id in the parent's stream | Sub-agent steps in the parent's stream | Where the steps are |
| --- | --- | --- | --- |
| Agent Zero v2.16 | No (only the `subagent` row; child id via the poll's `contexts` list) | No | Child context: `poll` with its id |
| Agent Zero up to about v2.11 | `agentno` on every item | Yes, same log | Same log |
| Hermes | No (`delegate_task` is a plain tool call) | No | `/v1/runs` lifecycle; `/api/sessions/{child}/messages` |
| OpenClaw | Yes: `childSessionKey` and `runId` in the `sessions_spawn` result | No (filtered or not routed) | Child session: `chat.history`, subscribe |

## Why nothing was built at first

The card's plan (tag sub-agent events with an id, render them collapsed, open a modal) assumes the steps arrive in the parent's stream. For the current versions of all three they do not, so tagging alone would show nothing. Getting them means the connector reads a second record, and a few decisions come with that:

1. **Live or on demand.** Polling or subscribing to children during the run (more load on the agent, events interleaved in the parent's log) versus reading a child's record only when the modal opens.
2. **Stored or not.** If child events go into the event log, every consumer that builds the answer from text events (stored history, read-through sync, stats and TTFT, the auto title, the web page) has to skip them, or a sub-agent's answer counts as the parent's. If they are read on demand they are not part of the log, which bends "the event log is the source of truth" for that view.
3. **The link from the spawn row to the child.** OpenClaw has it in the tool result; Agent Zero v2.16 only through matching; Hermes not at all in the stream.

## Options

- **A. On-demand child transcript (recommended first step).** A new optional connector method, for example `children(threadId)` returning `{id, label, running, parentToolCallId?}` and `childEvents(threadId, childId)` returning canonical events mapped by the connector's own mapper (or turns, like `transcript()`), plus one endpoint, `GET /api/threads/:id/children/:childId`. The page shows a "view transcript" action on spawn tool cards and opens a modal with the child's events. Nothing is stored, so the log, history, sync and stats stay as they are. Fits Agent Zero (poll the child context) and OpenClaw (`chat.history` on `childSessionKey`) now, Hermes through `parent_session_id`. Cost: the modal shows what the agent still holds (a deleted child context is gone), and a live view needs refreshing.
- **B. Child events in the parent's run, tagged.** An optional `subAgent?: {id, label?}` on every event, the connector polls or subscribes to children during the run and yields their events tagged; the page groups them collapsed. Replayable and live, but every text consumer must skip tagged events (decision 2), and it adds load per running child.
- **C. Only the legacy Agent Zero path.** Tag items with `agentno > 0` using the field from B. Cheap and in-stream, but it helps only Agent Zero up to about v2.11 and no current version.

A and B can share the same child discovery code; B can follow A later. Either needs the owner's call on decision 2 (stored or on demand) before it is built.

Independent of the choice, two small fixes are worth a card of their own: for legacy Agent Zero, a subordinate's finished `response` (`agentno > 0`) should not end the parent's run; and the Hermes connector could say in its docs that `delegate_task` work is not visible on the chat completions route.

## What was built

The owner chose **A** (on demand, nothing stored). A connector declares the capability `subagents` and implements `subagentTranscript(threadId, childId)` (and, where it can, `subagents(threadId)`); the hub serves them as `GET /api/threads/:id/subagents` and `GET /api/threads/:id/subagents/:childId` (interface and status codes in [CONNECTORS-DESIGN.md](CONNECTORS-DESIGN.md), section 4). On a spawn tool card of such an agent (`sessions_spawn`, `delegate_task`, `call_subordinate`, Agent Zero's `subagent` row, any name with "subordinate") the page shows **View transcript**: a modal with the child's own messages, thinking and tool cards, drawn like the main log, with loading and error states and a **Refresh** button for a child that is still working. The child's events are never written to the event log.

| Agent | Children found by | Transcript read with | Link from the spawn row to the child |
| --- | --- | --- | --- |
| Agent Zero v2.12+ | the `contexts` list of a poll on the thread (`parent_context_id` = thread id), oldest first, label from `parent_context_label` or `name` | `poll` with `context: <child id>`, mapped by the run mapper (`A0LogMapper`), plus the child's user items | by order: the n-th spawn row picks the n-th child; with several children the modal shows them all to pick from |
| OpenClaw | no list (the connector has no lineage read); the child key is the `childSessionKey` in the stored `sessions_spawn` result | `chat.history` on the child key (up to five pages); `inFlightRun` says whether it still runs | exact: the receipt names the child |
| Hermes (`session: true` only) | `GET /api/sessions?include_children=true&source=subagent`, keeping rows whose `parent_session_id` is the thread id (in session mode the thread id is the Hermes session id); compression continuations and forks, which also have a parent, are left out by `source` | `GET /api/sessions/{child}/messages`, the read the chat already uses | by order, as for Agent Zero |

Why Hermes is possible after all: the chat completions stream never names the child, but in session mode the hub already chose the parent's session id (`X-Hermes-Session-Id` = thread id), and Hermes stores every `delegate_task` child as a session with `source: "subagent"` and `parent_session_id` = the parent agent's session id (`agent/subagents/child_run.py`), listed by `GET /api/sessions` when `include_children=true` (`gateway/platforms/api_server.py`). A hub-sent Hermes agent (no `session`) has no session id to match, so it has no `subagentTranscript` and shows no action.

Safety: the methods only read. Agent Zero polls a child only after finding it in the thread's `contexts` list (an older Agent Zero could create a context on a poll for an unknown id, so an unknown id is never polled). The hub reads a child only when it belongs to the thread (in the connector's list, or named in a stored tool result).

Limits, as built:

- **Synthetic fixtures.** `fixtures/subagents-*.json` are shaped after the upstream sources and docs named in each file, not live captures: no live agent was asked anything. A first live run should confirm the Agent Zero `subagent` row heading, the OpenClaw `chat.history` part names (`toolCall`, `toolResult`, `thinking`) and the Hermes session list fields.
- **Matching by order** (Agent Zero, Hermes) can pick the wrong child when a subordinate is reused (Agent Zero `reset: false` sends several calls to one child) or when children were deleted; the modal then lists every child to pick from.
- **Agent Zero up to about v2.11** has no child contexts: the list is empty and the modal says so (those sub-agent items are already in the parent's log).
- **Hermes**: a parent whose session id rotated (compression mid-chat) has children under the new id, which this does not follow.
- **What the agent still holds**: a deleted child context or session shows "The agent no longer has this sub-agent". A running child is shown as far as it got; Refresh reads it again.
