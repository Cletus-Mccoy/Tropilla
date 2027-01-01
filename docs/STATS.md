# Generation stats and usage

Two kinds of numbers, both stored as numbers only (never a prompt, an answer or any chat text), both off the main chat surface unless you look.

## In a chat

- **Under each finished reply: one muted line**, for example `12 s · 38 tok/s · 438 tok`. Values that are not known are left out; an estimate carries a `~`. Click it for the details: time to first output, model, prompt and output tokens, tool calls, output size. Only successful replies get a line.
- **In the chat header** (hidden on a phone): one totals line, `3 replies · 1.3k tok`, with a popover of at most five rows (replies, time, tokens in and out, average speed, tool calls).
- **In the chat header: a context meter**, for example `48.2k / 131k · 37%` with a small bar (amber from 75 %, red from 90 %), or `48.2k tok context` when the window is not known. It says how much of the agent's context window the conversation fills, after the latest run that reported it, and shows only for agents whose connector reports it (see "Context fill" below). It is not hidden by the switch below: it is about the chat, not generation stats.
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
| `hermes` | **Exact** from the usage block at the end of the stream, which adds up every model call of the turn. With `session: true` and no such block: output tokens from the reply's `token_count` in Hermes' own transcript, without input tokens. | Agent-held session with `session: true`: see [SYNC.md](SYNC.md). |
| OpenClaw (through `openai-compat`) | Same as `openai-compat`. | |
| `agent-zero` | **Estimated.** The poll API the connector uses reports no token counts. | |
| `demo` | Estimated. | |

## Context fill

The meter's number is the **prompt size of the run's latest model call**: what the agent sent the model last, so roughly what its next turn starts from. It is not the sum of a run's prompts (a tool loop sends the growing conversation many times). The connector reports it on its usage event, the hub stores it on the run's `RUN_FINISHED` event as `context: {used, max?}` (so it is rebuilt from the event log like everything else, and `Clear stats` does not remove it), and the page shows the latest one of the chat.

The window (`max`) is taken from the first of these that knows it:

1. the agent's config, when it sets **`contextWindow`** (tokens);
2. the connector, when the agent reports it with its usage (OpenClaw, Agent Zero);
3. **detected** by the hub from the server the agent already talks to (card 41), with the key the agent already uses, read-only:
   - `GET <baseUrl>/models`: the model's entry in the list; vLLM gives `max_model_len` (some servers `context_length` or `context_window`, the Anthropic API `max_input_tokens`);
   - otherwise `GET <baseUrl>/model/info`: a LiteLLM gateway's model info (also under `/v1`), the entries whose `model_name` is the agent's model, `model_info.max_input_tokens` (the smallest when several deployments share the name). A normal virtual key may call it: the gateway lists the models that key may use. A model LiteLLM has no limit for (not in its model map and none set in the gateway's `model_info`) gives nothing;
   - for `claude`: the Anthropic Models API, `GET /v1/models/{model}` (`max_input_tokens`), then the two above for a gateway that speaks the Messages API.

   The lookup never holds up a run: it starts in the background when a run starts (so it is usually known when that run ends; at worst it shows from the next one), times out after a few seconds, fails quietly, and is kept per connector (one agent with its options in force, so one model) for 6 hours, a failure for 15 minutes. A changed model or address rebuilds the connector and so asks again. It is not made when the agent sets `contextWindow`.

Without any of them, the meter shows the used tokens without a percentage.

```json
{ "id": "local", "type": "openai-compat", "contextWindow": 131072, "options": { "baseUrl": "http://localhost:8000/v1", "model": "my-model", "streamUsage": true } }
```

`contextWindow` is a config.json key (declared agents); agents added in Settings do not have it yet. Not built (a follow-up if it is needed): a hub-level setting naming a gateway to ask by model name for agents whose own endpoint does not report a window. Today every connector that reports used tokens has an endpoint of its own to ask (or reports the window itself), so it would have no user.

| Connector | Context used | Window |
| --- | --- | --- |
| `openai-compat` | The call's prompt tokens, with `"streamUsage": true` (one model call per run, so exact for a model server such as vLLM, LiteLLM or Ollama). | `contextWindow`, else detected from `baseUrl` (vLLM model list, LiteLLM model info; Ollama's OpenAI API reports none) |
| `claude` | Input plus cache-read and cache-creation tokens of the run's last request. | `contextWindow`, else the Models API (`max_input_tokens`) at `baseUrl` |
| `cli` | Claude Code, Qwen Code: the last model call's usage; OpenCode: the last step's. Codex reports usage per turn only (summed over its model calls), so none. | `contextWindow`, else detected from `gatewayUrl` (the Models API for `claude-code`; a model alias such as `sonnet` is not an id and finds nothing). The hub must reach the gateway itself; the runner reaching it is not enough |
| `openclaw` | The session's own count (`totalTokens`) from the session snapshot the gateway attaches to agent events, and once more from `sessions.describe` when the run is over (a new session's first run carries no snapshot, so without that the meter would wait for the second reply); a snapshot taken mid-run may still show the previous turn. | The gateway's `contextTokens`, unless `contextWindow` is set |
| `hermes` | None yet: Hermes' prompt tokens add up every model call of its own tool loop, and its API reports no per-call figure. The connector is ready for the fields proposed upstream (not merged yet): once Hermes' usage block carries `context_used` (or `last_prompt_tokens`), the meter shows for Hermes. The summed prompt tokens are never used. When `hermes.tool.progress` `running` events carry the same fields (the fill after the model call that chose the tool), the meter also moves during the run. | `context_max` from the same usage block, once Hermes sends it |
| `agent-zero` | Asked once after each finished run from the connector plugin's `POST /api/plugins/_a0_connector/v1/token_status` (session login): the prompt of A0's latest model call, or, when A0 has none recorded (after a restart), its estimate from the history alone, which is far too low. So a run that ended without Agent Zero's finish marker (it was restarted in the turn, for example) does not ask, and the meter keeps the last figure. An Agent Zero without the plugin answers 404 and is not asked again until the hub restarts or the agent's settings change. `api/ctx_window_get` is not used: it returns the whole prompt text. | The chat model's context length from the same answer, unless `contextWindow` is set |

## Usage (Settings → Usage)

One **Period** control (Today, 7, 30 or 90 days, remembered in the browser) and one table: a row per agent (replies, output tokens, average tok/s) and a Wrangler row (calls, output tokens, error rate when there were errors); estimated numbers carry a `~`. The table counts **output only**, because that means the same for every agent. Input does not: an agent with a tool loop sends its whole context again with every model call, and its report adds those up (one recorded Hermes turn, `fixtures/hermes-tool-progress.jsonl`, has 89,576 input tokens for 219 of output), while OpenClaw and Agent Zero report no input at all. An estimate counts the visible text only, so for an agent that thinks and calls tools it is on the low side. The input of a reply or a chat is in its details in the chat. A single muted line below says how chats were filed (automatic, accepted, declined, undone) and appears only when something was filed. The daily-cap notice shows above the table only when the cap is reached. A **Keep stats for N days** field (default 90) prunes older rows on start and every six hours; **Clear stats** removes everything (two clicks).

`GET /api/stats?range=7d` (token required, `1d` to `365d`) returns the same numbers (`outputTokens` per agent and `manager.outputTokensRange`; `tokens` and `manager.tokensRange` are input plus output); `GET /api/threads/:id/stats` the per-reply rows and totals of one chat; `DELETE /api/stats` clears; `PUT /api/stats/settings {"retentionDays": 90}` sets the retention.

### What the chart would have said, and why there is no chart

There are no sparklines, trend charts or per-purpose-per-model tables: they answer no question a person asks of a housekeeping helper. If one does come up, it gets added with the question it answers.

## Wrangler usage and the daily cap

Every Wrangler call is recorded as timestamp, purpose (`suggest-project`, `suggest-title`, `propose-projects`, `test`), model, prompt, output and total tokens, latency, ok or error, the chat id and an `estimated` flag (tokens are exact when the endpoint reports usage, otherwise estimated from characters). Retries count as one call.

**Daily token cap** (Settings → Wrangler, 0 for none): when today's tokens (since local midnight) reach it, **automatic sorting and renaming pause**, the Preferences block says so, and Usage shows it. Things you start yourself (Test connection, Propose projects, a manual Organize run, Suggest title) still work. It resumes tomorrow or when you raise the cap.

## Activity timeline

The `activity` table (0.10.6) feeds the home Timeline: `ts`, `kind` (run finished/failed/stopped, chat created, chat sorted, agent unreachable/reachable), agent, chat and a short `detail` (a duration, a project name, a redacted reachability reason). No message text. It is pruned with the retention setting and cleared with the stats.

## Claude (0.12.0)

The `claude` connector reports exact usage: prompt tokens are the request's input tokens plus the cache-read and cache-creation tokens, completion tokens are the output (for a turn the API paused and the connector continued, every request's tokens add up). No dollar cost is stored: the API reports none, and a price table would go stale. The model recorded with a run is the one in force when it started.
