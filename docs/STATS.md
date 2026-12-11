# Generation stats and usage

Two kinds of numbers, both stored as numbers only (never a prompt, an answer or any chat text), both off the main chat surface unless you look.

## In a chat

- **Under each finished reply: one muted line**, for example `12 s · 38 tok/s · 438 tok`. Values that are not known are left out; an estimate carries a `~`. Click it for the details: time to first output, model, prompt and output tokens, tool calls, output size. Only successful replies get a line.
- **In the chat header** (hidden on a phone): one totals line, `3 replies · 1.3k tok`, with a popover of at most five rows (replies, time, tokens in and out, average speed, tool calls).
- **One switch, "Show generation stats in chats"** (Settings → Usage, on by default, remembered in the browser), hides the lines and the header totals.

A "reply" here is one agent run: everything the agent produced between your message and the end of its turn, however many text blocks and tool calls that contained.

## Where each number comes from

| Number | Source |
| --- | --- |
| Duration, time to first output, tool calls, output size | Measured by the hub from the connector's event stream. Time to first output is the first text or reasoning delta; speed uses the generation phase only (duration minus time to first output). Output size counts text characters, not reasoning. |
| Model | The model the connector reports for the run (a choice made for the chat); otherwise the `model` option of the agent's config (what the hub asked for). |
| Prompt and output tokens | Exact when the agent's stream reports usage; otherwise **estimated** as output characters / 4 (prompt tokens are then left out) and shown with a `~`. |

Per connector:

| Connector | Tokens | Notes |
| --- | --- | --- |
| `openai-compat` (also LiteLLM, vLLM, OpenAI) | Exact if the server sends `usage` in the stream. Set `"streamUsage": true` in the agent's options to ask for it (`stream_options.include_usage`); it is off by default because a strict server may reject the extra field. | Hub-sent history: taking the chat over in another client is invisible and harmless. |
| `hermes` | With `session: true`: **exact output tokens** from the reply's `token_count` in Hermes' own transcript (prompt tokens are not reported). Without it: as `openai-compat`. | Agent-held session with `session: true`: see [SYNC.md](SYNC.md). |
| OpenClaw (through `openai-compat`) | Same as `openai-compat`. | |
| `agent-zero` | **Estimated.** The poll API the connector uses reports no token counts. | |
| `demo` | Estimated. | |

## Usage (Settings → Usage)

One **Period** control (Today, 7, 30 or 90 days, remembered in the browser) and one table: a row per agent (replies, tokens, average tok/s) and a Wrangler row (calls, tokens, error rate when there were errors); estimated numbers carry a `~`. A single muted line below says how chats were filed (automatic, accepted, declined, undone) and appears only when something was filed. The daily-cap notice shows above the table only when the cap is reached. A **Keep stats for N days** field (default 90) prunes older rows on start and every six hours; **Clear stats** removes everything (two clicks).

`GET /api/stats?range=7d` (token required, `1d` to `365d`) returns the same numbers (each agent row also has `tokens`); `GET /api/threads/:id/stats` the per-reply rows and totals of one chat; `DELETE /api/stats` clears; `PUT /api/stats/settings {"retentionDays": 90}` sets the retention.

### What the chart would have said, and why there is no chart

There are no sparklines, trend charts or per-purpose-per-model tables: they answer no question a person asks of a housekeeping helper. If one does come up, it gets added with the question it answers.

## Wrangler usage and the daily cap

Every Wrangler call is recorded as timestamp, purpose (`suggest-project`, `suggest-title`, `propose-projects`, `test`), model, prompt, output and total tokens, latency, ok or error, the chat id and an `estimated` flag (tokens are exact when the endpoint reports usage, otherwise estimated from characters). Retries count as one call.

**Daily token cap** (Settings → Wrangler, 0 for none): when today's tokens (since local midnight) reach it, **automatic sorting and renaming pause**, the Preferences block says so, and Usage shows it. Things you start yourself (Test connection, Propose projects, a manual Organize run, Suggest title) still work. It resumes tomorrow or when you raise the cap.

## Activity timeline

The `activity` table (0.10.6) feeds the home Timeline: `ts`, `kind` (run finished/failed/stopped, chat created, chat sorted, agent unreachable/reachable), agent, chat and a short `detail` (a duration, a project name, a redacted reachability reason). No message text. It is pruned with the retention setting and cleared with the stats.

## Claude (0.12.0)

The `claude` connector reports exact usage: prompt tokens are the request's input tokens plus the cache-read and cache-creation tokens, completion tokens are the output (for a turn the API paused and the connector continued, every request's tokens add up). No dollar cost is stored: the API reports none, and a price table would go stale. The model recorded with a run is the one in force when it started.
