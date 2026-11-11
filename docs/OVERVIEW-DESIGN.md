# Overview design: agent cards, board toggle, timeline

Status: design for 0.10.5 (cards and board toggle) and 0.10.6 (timeline). Rule for everything here:
**no clutter, only useful metrics**. If a number does not change what the user does next, it is not shown.

## Problem

The home screen is a chat list. With several agents the questions people actually ask are "which agent is
busy, which one failed, what did each do today?". Today the answer needs opening chats one by one.

## Now

### 1. Agent cards (home, 0.10.5)

The landing view becomes a grid of one card per agent, replacing the empty "new chat" page. A card shows:

- name and avatar colour (the configurable colour from 0.9.4), connector type as a small label;
- **state**: Idle, Running (with the chat title and elapsed time), or Unreachable (from the existing
  reachability check, with the reason on hover);
- **last activity**: relative time and the title of the last chat;
- one line of today's numbers: replies and token volume today (prompt plus output tokens from `message_stats`, estimated values marked `~`); tok/s lives in the Usage tab only;
- actions: a click anywhere on the card starts a **new chat** with this agent (the whole card is one button; this is the new-chat page, so there is no separate New chat button). The **last-activity line** is its own link that opens that agent's latest chat (the running one while it runs).

Nothing else: no sparklines, no per-card token totals (those live in Settings, Usage). Cards are ordered by
last activity; running agents stay first. No new tables: state comes from the run registry and
`message_stats`. `GET /api/overview` returns `[{agentId, state, runningThread?, lastThread?, lastAt?, repliesToday, tokens?, estimated?}]`.

### 2. Board toggle (optional, 0.10.5)

A **Board** tab in the home header, next to Agents and Timeline in one segmented control, changes the cards into columns: **Idle / Running / Needs attention**
(unreachable or last run failed), with the same cards inside. It is a view of the same data, the choice of tab is
remembered in the browser (Agents is the default; the 0.10.5 checkbox preference moves to this tab). It is not a task board: Tropilla does not own tasks (Ticky and similar do).

### 3. Activity timeline (0.10.6)

A second home view, one chronological list of what happened across agents: run started and finished
(duration, ok or failed), chat created, chat moved by Organize, agent became unreachable and recovered.
Grouped by day, filterable by agent, newest first, 50 entries then "Load more".

Source: a small `activity` table (`ts`, `kind`, `agent_id`, `thread_id`, `detail` short text, no message
content), written where those events already happen and pruned with the stats retention. Content stays in
the event log; the timeline only links to the chat.

## Roadmap only (not built now)

- **Needs-you inbox**: runs waiting on the user (a tool approval, a question, a failure), as one list with a
  badge. Needs the human-in-the-loop events of the MCP-aware connector first.
- **Pinned chats**: pin to the top of the sidebar and show on the home view.
- **Sidebar chat filters**: filter the chat list by agent, model, project and state (running, failed,
  unread). The search API already takes `agent` and `project`; model and state need a stored field.
- **External task link**: attach a link (for example a card on a Kanban board) to a chat and show it as a chip, without
  Tropilla syncing or owning the task.

## Out of scope

Task management, assignment, due dates, per-card editing of agent settings (stays in Settings), and charts.

## Tests

`/api/overview` shape and ordering (running first, then last activity), state derivation including
unreachable, the empty state with only the demo agent, the browser test at desktop and phone width for the
cards, the toggle and the timeline; the timeline writes contain no message text.
