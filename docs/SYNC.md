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
| `hermes` | The hub resends its transcript (default `history: "full"`) | Not implemented. Hermes' API server documents a sessions API (`GET /api/sessions/{session_id}/messages`, behind the server key) that would allow it once the hub tracks a Hermes session id ([docs](https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server)); that needs a per-thread session mapping first, so it is left for when a Hermes chat is switched to an agent-held session. |
| OpenClaw | Today through `openai-compat` (hub-sent) | Not implemented. OpenClaw exposes `chat.history` over its WebSocket gateway ([docs](https://docs.openclaw.ai/gateway/clients)), and the hub has no WebSocket connector yet; the read-back comes with that connector. |
| `demo` | Built in | Nothing to read back. |

`GET /api/agents` reports `canSync` per agent; `POST /api/threads/:id/sync` runs one sync (`status`: `in-sync`, `imported`, `gone`, `busy`; `imported`: the number of turns added) and `POST /api/threads/:id/sync/undo {batch}` undoes an import. A connector opts in by implementing `transcript(threadId)` (see `src/core/connector.ts`).
