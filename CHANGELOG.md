# Changelog

All notable changes, newest first. The project is pre-1.0: minor versions may change behaviour, and the roadmap in [docs/ROADMAP.md](docs/ROADMAP.md) says what is planned.

## Unreleased

- **OpenClaw: a message that waits behind an earlier run says so** (card 39). When a run started outside Tropilla is still going in the chat, the status line says *OpenClaw is still busy with an earlier run in this chat*. Text of that earlier run can no longer end up in the new reply.
- **Fixed: a waiting OpenClaw run could stay open far beyond `maxSeconds`** (card 39). Events that did not name the run counted as a sign of life. Now only its own events do.
- **Fixed: an OpenClaw run that ended while the connection was down was not noticed with a 2026.12 gateway** (card 39). That version leaves `inFlightRun` out of `chat.history` when nothing runs; the run stayed on Working until the time limit.

## 0.20.0

- **A quiet Agent Zero is no longer cut off** (card 36). While Agent Zero says its task is running, a run stays open however long it shows nothing new; `maxSeconds` now only ends a run when Agent Zero does not answer or does not say. A task that really hangs shows Working until you press Stop.
- **Fixed: a chat with Agent Zero stayed on Working and then failed with "timed out" although Agent Zero was done** (card 36). The connector read a field that Agent Zero does not send, so it never knew whether Agent Zero was idle or working. A turn that ends without a finish marker now closes within seconds instead of after 15 silent minutes. *Agent is working elsewhere*, closing a stuck run, and the message queue waiting for a busy agent now work with Agent Zero too.
- **Fixed: token counts that could not be compared** (card 45). Usage and the home cards added input and output together. Hermes reports the input of every model call of a turn, so its context was counted again and again (millions of tokens for a few replies), while OpenClaw and Agent Zero report no input at all. Both now show output tokens, which mean the same for every agent. The input is still in the details in the chat. API: `outputTokens` next to `tokens` in `GET /api/stats` and `GET /api/overview`.
- **Fixed: a Hermes agent with `session: true` lost part of its count** (card 45). The number read from the transcript, the last model call only, replaced the full report of the turn. It is now used only when there is no such report.
- **Fixed: the Wrangler lost its key when `REMUDA_MANAGER_KEY` was renamed** (card 44). A hub that had saved the old variable name read only that variable. It now reads `TROPILLA_MANAGER_KEY` as soon as the old one is gone, and Settings shows the new name. Nothing changes while the old variable is still set. A variable that is set but empty no longer counts as a key.
- **Deprecated: the `REMUDA_*` environment variables** (card 18). They still work, but the hub now logs a warning at start for each one it reads, with the `TROPILLA_*` name to use instead. A later release removes them, so rename yours now.
- **Fixed: a new chat showed the previous chat's totals** (card 50). After the first message in a new chat, the reply count and tokens in the header were still those of the chat before it, until the first reply was finished. The totals and their popover are now cleared with the page.
- **Users in Settings** (card 53): admins add people, choose their role and agents, create and revoke invite links, approve sign-ups, unlink a login and disable an account on the new *Users* tab. Whatever takes access away asks once more on the page. Members do not see the tab, and the hub refuses its calls. New for scripts: `GET /api/me` and `DELETE /api/users/:id/invite`; `GET /api/users` also gives `pending` and `invite` (its end date, never the code).
- **Sign out at the identity provider too** (card 54), opt-in with `oidc.providerSignOut` or `TROPILLA_OIDC_PROVIDER_SIGN_OUT`. *Sign out* then also ends the provider's session (OpenID Connect RP-Initiated Logout) and comes back to the hub. Register `<publicUrl>/` as a post-logout redirect URL at the provider first (docs/OPERATIONS.md, "Sign-in with OpenID Connect").
- **Fixed: dropdowns in the Settings window showed no arrow** (card 53).
- **Connector cards in Settings start as one line** (card 18): avatar, name, type and whether the agent is reachable, so many agents fit on one screen, and the Add an agent form takes one row. Click a line for the rest: the switch, Check, Settings, the details and the appearance. An open card stays open when the list is redrawn, and a new agent opens by itself. Two redraws at the same moment no longer list every agent twice.
- **How to set this up** (card 13): every connector has a help window in Settings, on an agent's card and next to *Add an agent*, with the steps at the agent's end, the settings to fill in and what to do when Check fails. A connector of your own ships its text as `SETUP.md` next to `connector.json`. The texts of docs/AGENT-SETUP.md moved to `src/connectors/setup/`, one file per connector, and were checked against the code. API: `GET /api/connector-types/:id/setup`.
- **Fixed: Check ignored settings saved on the page** (card 13). An agent added in Settings was always "no baseUrl configured", and a changed address was not the one tested. It now tests the address in use, also for managed runners and for your own connectors that have a `url`.
- **Fixed: the Projects window could keep an old name after a rename** (card 55), or miss a new or deleted project, when the page's own periodic refresh ran at that moment.
- Tests hold on a busy machine (card 55): they wait for what they need instead of for a number of milliseconds, limits are longer on CI, and a test that hangs fails by name within minutes instead of holding the run. CONTRIBUTING.md and AGENTS.md say how to write one.

## 0.19.0

- **A dropped event stream reconnects by itself** (Tropilla#4). A network blip, a proxy timeout or laptop sleep used to end in a "Connection lost" line and nothing new until the chat was reopened, while the run went on. Now a small banner shows *Reconnecting*, the page retries with backoff, and each retry resumes after the last event number it rendered (`?after=`), so nothing is missed or repeated. A stream that ends cleanly counts as a drop too.
- **Long chats open at once**: replaying a chat joins the per-token deltas of one message, reasoning block or tool call into one event (`src/server/replay.ts`). A Hermes chat with about 10k reasoning tokens went from 12,181 replayed events (3.2 MB) to 806 (0.4 MB); before, the page drew them one by one and the log looked empty for a while. A joined event keeps its first `seq` (search hits and anchors are unchanged) and carries `lastSeq`, which the stream uses as its resume point, so a reconnect never repeats text. The store and the live stream are unchanged: a running reply still streams token by token.
- **The context meter moves during a run**, not only when it ends: a usage report with the context fill that arrives while the run is open updates the meter at once (the window already shown wins; RUN_FINISHED still has the last word). Hermes reports it on its tool events when its API server sends `context_used` / `context_max` there; OpenClaw's mid-run session snapshots now show live too. An agent that reports nothing mid-run behaves as before.
- **Messages wait their turn instead of being refused** (Tropilla#2, PR 2). While a reply is running you can keep typing: Send becomes *Queue*, and the message waits under the conversation until the reply ends, then goes out by itself, in the order sent. A waiting message can be edited, removed or sent at once (*Send now*: stops the running reply and sends that message instead) until it is sent. *Stop* just stops: it pauses the queue, and so does a failed reply; nothing more goes out until you press *Resume*. While the agent itself says it is still working the queue waits (no timeout); an agent switched back on, or loaded after a restart, sends its waiting messages by itself. The queue and its pause survive a hub restart. API: `POST /api/runs` on a chat with a running reply now answers `202` with `queued` instead of `409 RUN_ACTIVE`; new routes `GET /api/threads/:id/queue`, `PATCH` and `DELETE /api/threads/:id/queue/:qid`, `POST /api/threads/:id/queue/resume` and `POST /api/threads/:id/queue/send-now`; new stored events `MESSAGE_QUEUED` and `QUEUE_CHANGED` (with `paused`) (docs/ARCHITECTURE.md, Flow).
- **A busy agent no longer fails the run**: a connector can throw the new `AgentBusyError` when the agent cannot start a run right now; the hub waits and retries until it starts or you press Stop. The `cli` connector uses it for the runner's 429 (its limit of runs at once). docs/WRITING-A-CONNECTOR.md, Rules.
- **Accounts, step 1: every chat belongs to a user** (card 52, docs/AUTH.md stage 3 step 1). A `users` table with the roles `admin` and `member`, and an owner on every chat, project, project proposal, organize job, browser session and API token. Nothing changes for an existing install: on its first start the hub creates one admin, the owner, and everything that exists becomes theirs; the access token, its sessions, the old API tokens and a hub without a token all act as the owner. Every route is scoped to the caller: another user's chat, project, proposal, job, automatic move or rename is answered as unknown (404), search, the home cards and the activity list show only the caller's own chats, and the auto-organizer only files a chat into a project of the same user. The hub-wide routes (settings and credentials, adding and configuring agents, runners, the audit log, usage across users, the update switch) are for admins. The audit log records the acting user (`user` on each entry). A disabled user's sessions and API tokens stop working at once. There is no way to sign in as another user yet: that is the next step, so the isolation tests in `test/isolation.test.ts` come first, as the decision record asks.
- **Users and agent grants** (card 52): admins list, create and change users (`/api/users`: name, role, disabled, granted agents); a member uses only the agents an admin granted (none by default), and only those appear in their agent list, home cards and activity. The owner always stays a working admin and nobody can demote or disable themselves. New audit entries `user_created` and `user_changed` (by id). See docs/OPERATIONS.md, Users and roles.
- **Sign-in with OpenID Connect** (card 52, docs/AUTH.md stage 3; set up in docs/OPERATIONS.md, "Sign-in with OpenID Connect"). Optional: with an `oidc` block (or the `TROPILLA_OIDC_*` variables) the sign-in screen shows *Sign in with &lt;provider&gt;*, and people come back signed in as their own user, in the same session cookie as the token login. Any provider with discovery and the authorization code flow works (Authelia, Authentik, Keycloak, a hosted one); nothing in the code is specific to one. A login is matched on the provider's issuer and subject, never on an e-mail address. Who may sign in the first time is an admin setting: only accounts an admin invited (the default: `POST /api/users/:id/invite` returns a link that works once, for 72 hours, shows the account name before it links anything, and can be limited to a verified address; the owner's and admins' accounts can be invited only by the owner, and an account with a linked login only after an audited unlink, which also ends its sessions; only the owner changes an admin's role or unlinks the owner's or another admin's login), or a new member that stays disabled until an admin enables it (`PUT /api/auth/signup {"mode":"approval"}`, at most `maxPendingSignups`, default 20, waiting at once). Provider sign-ins have their own failed-attempt back-off, apart from the access token's. The owner links their own provider login to the existing admin account with an invite. Members still get no agents until an admin grants them. State, nonce and PKCE on every sign-in, the ID token's signature, issuer and audience are checked, a sign-in works once and always lands on `/`. The access token stays and is required alongside (the owner's way in); token mode and a hub without a token are unchanged. New audit entries `invite_created`, `identity_linked`, `identity_unlinked`; `GET /api/users` lists each user's linked logins. Built on `openid-client` 6.9.1 (MIT, two MIT dependencies, about 1.1 MB), the hub's **first and only production dependency**: it is in the image and imported only when `oidc` is configured. Running from a checkout without Docker now needs `npm ci --omit=dev` once for sign-in (nothing changes without it).

## 0.18.0

- **Options per chat**, first used for the model: a small choice under the message box, remembered with the chat. The agent's own setting stays the default, a chat without a choice behaves as before, and nothing shows when there is nothing to choose. OpenAI-compatible, Claude and command-line agents offer the names in the new option `chatModels`; Hermes offers its own model routes; Agent Zero its model presets. A choice that is no longer available never fails silently: the chat says what was used instead, or the run stops with the reason.
- The stats record the model the connector reports for a run, which can now differ from the agent's setting.
- Connector API: an optional `chatConfig` in the manifest and an optional `chatChoices` in the connector (docs/WRITING-A-CONNECTOR.md "Options per chat"). Existing connectors need no change.
- Docs: update the roadmap to reflect shipped connectors and identify the remaining work.
- Docs: contributions no longer need a DCO `Signed-off-by` line. The sign-off section is gone from CONTRIBUTING.md and the checkbox from the pull request template; Apache-2.0 section 5 already covers what you contribute.
- Docs: CONTRIBUTING.md and the pull request template say up front that GitHub is a mirror of our forge, that pull requests are merged there with the contributor's commits unchanged, and that the GitHub pull request shows as merged after the next mirror sync.
- Docs: the README now matches the code: the OpenClaw WebSocket connector and the Claude Code runner preset are described as built, the quick-start check is `scripts/quickstart-check.ts`, the clone URL is real and image tags carry the `v` prefix (`v0.17.1`). New top section with a connector table of what each agent shows, a comparison with chat front ends, and the private-address guard (`allowedHosts`, `TROPILLA_ALLOW_PRIVATE_URLS`) next to the local Ollama example. docs/ARCHITECTURE.md no longer calls `allowedHosts` unenforced, and docs/WRITING-A-CONNECTOR.md describes the 0.16.0 behaviour for an agent whose connector did not load. The package and image descriptions use the same one-line description.

## 0.17.1

- **The chat shows that OpenClaw is waiting for its sub-agent** (card 47). After `sessions_spawn` and `sessions_yield` OpenClaw ends its turn while the sub-agent works, so the chat looked finished and stalled. The status line now stays busy with *Waiting for the sub-agent to report back* and the time since, the chat reads back from the agent every 8 seconds instead of 20 while it waits, and the late answer ends it (as do a new message, a new run, switching chats, or an hour without an answer). Built from the event log, so a reopened chat shows the same state.
- **Fixed: the OpenClaw context meter showed only from the second reply** (cards 40 and 41). A new OpenClaw session sends no session snapshot during its first run; the connector now reads the session row once with `sessions.describe` when a run is over. Agent Zero is unchanged (its meter already came with the first run on 0.17.0).
- **Fixed: View transcript on an OpenClaw `sessions_spawn` card** (card 35) no longer gives up when it is clicked before the spawn receipt has arrived: it waits for the receipt and opens the child. A receipt that arrives JSON-escaped is read too, and a failed read shows the agent's error code next to the message.
- **Fixed: the sidebar trash icon covered the chat title** (card 25). The row keeps a lane for the icon, so the title (and the line under it) ends in an ellipsis before it.

## 0.17.0

- **Sub-agent transcripts** (card 35): a spawn tool card (Agent Zero subordinate, OpenClaw `sessions_spawn`, Hermes `delegate_task`) has a **View transcript** action that opens the sub-agent's own messages, thinking and tool calls in a modal, with a Refresh button while it still works. The transcript is read from the agent when the modal opens and is never stored in the chat. Built for Agent Zero v2.12+ (child contexts), OpenClaw (the child session named in the spawn receipt) and Hermes in session mode (its sub-agent sessions). Connectors declare the new capability `subagents` with `subagentTranscript()` and an optional `subagents()`; the hub serves `GET /api/threads/:id/subagents` and `GET /api/threads/:id/subagents/:childId` (read-only tokens allowed; `501 NOT_SUPPORTED` without the capability, `404 UNKNOWN_SUBAGENT` for a child that is not the chat's). Details and limits: [docs/SUBAGENTS-RESEARCH.md](docs/SUBAGENTS-RESEARCH.md).
- Chats can be deleted (card 25): a trash button in the chat header, and on a chat in the sidebar when you point at it, asks first and then removes the chat, its messages, its search entries and its per-chat logs from the hub for good. `DELETE /api/threads/:id` does the same for scripts (not with a read-only API token). While a reply is running in the chat the delete is refused (`409`, `RUN_ACTIVE`) and the page says to stop it first. Other open tabs drop the chat within a few seconds. The agent's own copy of the conversation (its session in Agent Zero, Hermes or OpenClaw) is **not** deleted. Usage numbers are kept, and the audit log records the deletion by chat id.
- A context meter in the chat header (card 40, docs/STATS.md "Context fill"): how much of the agent's context window the conversation uses, for example `48.2k / 131k · 37%`, updated after each run. It shows for agents that report it: `openai-compat` with `streamUsage`, `claude`, the Claude Code, Qwen Code and OpenCode runners, and OpenClaw (which also reports the window). The new optional agent key `contextWindow` (tokens) sets the window; without one the meter shows used tokens only. The figure is stored on the run's `RUN_FINISHED` event as `context: {used, max}`, and connectors report it with the new optional `context_tokens` and `context_window` fields of their usage event.
- The context meter finds the window by itself (card 41, docs/STATS.md "Context fill"): from the agent's own server in the background, cached for 6 hours: vLLM's model list (`max_model_len`), a LiteLLM gateway's model info (`max_input_tokens`, any virtual key) and, for `claude` and the `claude-code` CLI preset, the Anthropic Models API. Agent Zero reports used tokens and its window through its connector plugin's `token_status` route, asked once after each run. Hermes shows the meter once its usage block carries the context fields proposed upstream (`context_used`/`last_prompt_tokens`, `context_max`). Order: the agent's `contextWindow`, then a window the agent reports, then the detected one.
- **Fixed: a Hermes answer showed above the tool calls of its run** (card 37). Hermes reports its tools in the middle of one completion, and the text before a tool and the answer after it were one message, so the answer was appended above the tools. A tool call now closes the text before it and the answer is a message of its own, below the tools; thinking after a tool gets its own block too. This applies to every OpenAI-compatible agent.

## 0.16.0

- Agents can be switched on and off in Settings, without a restart (card 28, docs/AGENT-LIFECYCLE-DESIGN.md). The config may start an agent off with `"enabled": false`; the switch overrides it and Reset to config removes the override. Switching an agent off stops its running reply and keeps its chats.
- One broken agent no longer stops the hub: an unknown connector type, a module that fails to load or options a connector refuses put that agent in an error state, shown with the reason in Settings, and the other agents work. **Behaviour change:** a config with such an agent used to refuse to start.
- Built-in connectors are loaded only when an agent that is on uses them.
- Managed runners (card 27, docs/RUNNER.md "Managed runners"): with the new runner manager (`docker compose --profile managed-runners`, `"runnerManager"` in the config) each command-line agent gets a runner container of its own, started when it is switched on and removed when it is switched off. The workspace is kept until the agent is removed. The hub never gets Docker: the manager builds every container from one fixed template, starts only images pinned by digest in the release's `runner-images.json` (or the deployer's `RUNNER_MANAGER_IMAGES`), and reaches Docker through a socket proxy. Runners you start yourself keep working as before. In Settings, a managed agent's card shows its runner (state and image) instead of a runner address and token.
- Managed runners: the hub asks the manager again every 2 minutes for every managed agent that is on. A restarted manager therefore keeps their runners instead of removing them as orphans after its grace period, and a runner that disappeared is started again.
- The `cli` connector no longer requires `runnerUrl` and `runnerToken` in its schema (a managed runner gets both); it still refuses to run without them.
- Managed mode: a config without an `agents` key (or no config) lets Settings add and remove agents, stored in the database. The first start seeds the demo agent once. Removing an agent stops it and deletes its stored credentials; its chats are kept, read-only. With `agents` in the config (declared mode) the list stays the config's.
- **Fixed: chats are listed by latest activity**, not by creation date (card 7). A chat with a new message moves to the top, and the date under its title is that of its latest activity.
- **Fixed: a long Agent Zero task was cut off after 15 minutes** while Agent Zero kept working (card 21). `maxSeconds` (900) now counts silence, as it does for OpenClaw since 0.13.7: a run is ended only when Agent Zero's log shows nothing new for that long, and the error says so. A poll that fails (a dropped connection, Agent Zero restarting) is tried again until that limit instead of ending the run at once. The setting is now labelled "Longest silence".
- **Fixed: an OpenClaw gateway that is down, restarting or busy when a run starts is waited for** (card 17), with backoff, until the time limit or Stop, as a connection lost mid-run already was; the chat shows that it is waiting. A refusal (pairing, scopes) or an address never reached since the hub started still fails at once. A Stop pressed while the gateway could not be reached is sent once it is back, before the next message.
- **Fixed: on a phone, the message box moves up with the on-screen keyboard** instead of staying under it (card 23).
- **Fixed: the picked agent on the new-chat screen stays marked** after the pointer leaves it (card 24).
- A chat link pasted into an open tab now switches to that chat.
- Agent Zero log items the connector does not map (info, hints) show their text instead of raw JSON.
- Docs: the Claude Code runner preset documents API keys only; the `claude setup-token` advice from 0.15.0 is gone (card 29).

## 0.15.1

- OpenClaw: tool input deltas, context compaction markers and plan updates without text no longer show in the chat as raw JSON. A compaction shows as a status line, and so does one that did not complete.

## 0.15.0

- Runner preset `claude-code`: Claude Code, read-only or without tools, in a runner of its own (the runner refuses to mix it with other agents). Sign-in with an API key; for your own account on your own server a `claude setup-token` token works too. See docs/RUNNER.md.

## 0.14.0

First public release, **single-user**: one access token, no accounts.

- **Release workflow:** a version tag publishes the hub and runner images (amd64, arm64) with SBOM, provenance and a cosign signature, and creates the GitHub release.
- **Security contact** filled in in SECURITY.md.
- **Fixed:** a bare `docker run` of the image (no mounted config) exited; it now starts with the demo agent.
- The hub image upgrades its system packages at build time, so published fixes are in even before the base image is rebuilt.
- **Security fixes from the pre-release review.** The web page can only name the Wrangler's own key variables and a stored key stays with its server; API tokens cannot change settings or credentials; a hub without a token refuses requests from other web pages; `X-Forwarded-For` is only read from `trustedProxies`; changing the access token revokes sessions and API tokens; redirects to another server no longer carry credentials; the runner's gateway allow-list compares server and path; the database is readable by its owner only; CI permissions reduced and the scanner image pinned.

**Check when upgrading:**
- Behind a reverse proxy, set `TROPILLA_TRUSTED_PROXIES` (or `trustedProxies`) to the proxy's address.
- A Wrangler key variable with another name must be `manager.apiKeyEnv` in `config.json`.
- A changed access token revokes API tokens. Scripts that send a body without `content-type: application/json` to a hub without a token now get 415.
- An agent address that redirects to another host or from `http` to `https` is refused: configure the final address.
- Docs cleaned of details from the author's own deployment.

## 0.13.11

- **Fixed: OpenClaw thinking shows as a Thinking block.** With a thinking level set, the gateway streams each thought on an agent
  `thinking` stream (the text so far plus the new part). It was not mapped, so every update showed as a raw line holding the whole thought
  again. Each thought is now one collapsible Thinking block fed by its deltas; the marker the gateway sends once a thought is stored adds nothing.
- **Fixed: an OpenClaw answer split by tool calls was shown twice.** The final event carries every segment of the turn joined together;
  it was compared with the last segment only, so the whole answer came again as a new message at the end. Only text not shown yet is added now.

## 0.13.10

- **Changed: an agent's explanation and the tool calls it leads into are one block.** The short text an agent writes before calling tools
  ("Let me find the inventory…") and the tool cards after it are held together by a rail on the left, with the explanation in the muted
  colour, so a run reads as steps instead of loose text and cards. The answer after the last tool stays outside. Only a finished text
  segment is grouped (OpenClaw closes one before each tool); an agent that keeps one message open around its tools is shown as before.

## 0.13.9

- **Changed: OpenClaw shows its own progress steps.** The gateway's step events (preparing the workspace and context, starting the model,
  each model turn, finishing) become the status line of the run, so a long model turn reads "Model is working…" instead of looking stuck.
  Only steps the gateway sends are shown; a pause between events is never turned into a status. Traces of live runs showed why OpenClaw
  output comes in bursts: the gateway sends no reasoning (with either set of capabilities), a tool call arrives only after a silent model turn,
  and it holds back the end of each reply and sends it in one piece. That happens before the hub; these steps are what it does send.
- **Fixed: a gateway notice such as `{"reason":"seq gap","expected":3,"received":4}` showed as raw JSON.** It now reads
  "OpenClaw: seq gap (expected event 3, got 4)", and the notice itself is kept with it.

## 0.13.8

- **Added: OpenClaw diagnostics, off by default.** `traceFile` (a file name, written in the data directory) records every event the gateway
  sends during a run, with its arrival time and before any mapping, so it can be checked what the gateway really shares. Token, password,
  secret and signature fields are blanked, the shared secret is scrubbed and the handshake is not recorded; the file still holds prompts and
  output, so delete it after use. `caps` replaces the capabilities asked for in the handshake. Both are in the connector settings. Prompted by
  a live run with reasoning on: minutes of silence between bursts, and no reasoning reached the hub.

## 0.13.7

- **Fixed: a long OpenClaw run failed with "openclaw run timed out" while the agent was still working.** `maxSeconds` (900) counted
  from the start of the run, so a task that takes longer than 15 minutes (clone, PR, wait for CI, deploy) was cut off in the hub while the
  agent carried on. It now counts silence: a run is ended only when the agent sends nothing for `maxSeconds`, and the error says so.
- **Changed: the Hermes restart error is shorter:** "Hermes was restarted mid-reply; the reply is cut short".

## 0.13.6

- **Fixed: a Hermes reply cut short by a Hermes restart still passed as complete.** The live events of such a run (0.13.5) show why the
  0.13.5 check missed it: Hermes closes the interrupted turn cleanly, with `finish_reason` and `[DONE]`, but reports a usage of all zeros.
  A real model call always counts prompt tokens (a finished turn in the Hermes fixture reports 89576), so a Hermes turn whose final usage is
  zero now fails the run with "Hermes ended this turn early", wherever the restart landed (reasoning, a tool call, the answer, or before the
  first token); the partial reply stays. Hermes only: other
  OpenAI-compatible servers may report zeros for real.

## 0.13.5

- **Fixed: a Hermes reply cut short by a restart passed as complete.** An agent restarted mid-reply can close its response cleanly, which
  looked like a normal end: the run finished with half a message and no error. A finished OpenAI-compatible stream says so (a `finish_reason`,
  then `[DONE]`, as a real Hermes capture shows); one that closes without either now fails the run with "the stream ended before the agent
  finished", and the text that arrived stays. Found while testing 0.13.4 on a live hub.
- **Fixed: an OpenClaw run gave up while the gateway was still restarting.** After a dropped connection the run reconnects, but a
  gateway that is starting up answers the handshake with "gateway starting; retry shortly", and 0.13.4 took that as final. While reconnecting,
  every gateway answer is now taken as temporary except refusals that waiting does not fix (pairing, token, scope, a bad request); the run
  keeps trying within `maxSeconds`. Also found on the live hub.

## 0.13.4

- **Fixed: opening a long Hermes or OpenClaw chat crawled to the bottom.** These agents stream one event per token, and each one re-parsed the
  whole reply's markdown and rebuilt it (quadratic in the reply's length; about 0.5 s of parsing for one 9 KB reply). Streamed text, reasoning
  and tool-call previews are now collected and drawn once per frame. A demo chat of 39 replies opens about three times faster.
- **Fixed: an OpenClaw run behind a flaky proxy hung for 15 minutes and failed with "openclaw run timed out".** A dropped gateway connection
  went unnoticed until `maxSeconds`. The connector now notices a close at once, checks a silent connection with a heartbeat
  (`heartbeatSeconds`, default 20), reconnects, subscribes again and asks the gateway whether the run is still going; a run that finished in the
  meantime ends with its reply from the history. Stop works while it reconnects. Details in [docs/SYNC.md](docs/SYNC.md).
- **Changed: a cut stream says why.** An OpenAI-compatible stream (Hermes) that broke off failed with a bare `terminated`; it now says
  whether the agent sent nothing for 5 minutes (Node's fetch limit, a long step without progress) or the connection was closed mid-reply.
- **Fixed: Hermes status lines showed as escaped JSON** (`"{\"kind\": \"lifecycle\", \"text\": ...}"`). A RAW event that is a status line
  (`{kind?, text}`, also as a JSON string) shows its text; the event itself is stored unchanged.

## 0.13.3

- **Changed: Board cards are compact.** A card on the Board tab now shows the avatar, name, connector and state only (a running card still
  shows its elapsed time). The last-chat preview and the replies/tokens line are gone from the Board; they are in the card's tooltip, and the
  Agents tab cards are unchanged.
- **Changed: the Timeline's agent filter looks like the project picker** in the chat input (same field, icon and chevron) instead of a bare
  system select.

## 0.13.2

- **Fixed (for real): Qwen Code's answer appeared twice.** The 0.13.1 fix was built on a guess. The live stream (captured 2026-11-11 against a vLLM
  model) shows that Qwen Code sends an `assistant` event after **every** streamed content block, each with an id of its own, and only the first
  carries the id that `message_start` named. After a thinking block, the answer's whole message looked new and was shown a second time. A whole
  message is now matched to the blocks that were just streamed by count, never by id. Tests use that real shape and fail on the 0.13.1 parser.

## 0.13.1

- **First live runs of the three command-line agents (2026-11-11, through a LiteLLM gateway, Tropilla 0.13.0, runner in its own container).**
  Qwen Code and OpenCode on a local vLLM chat model (Qwen): a one-word answer, a real shell tool call whose output came back into the chat, a
  second turn that resumed the session, and Stop (the run ends as cancelled and the process group is gone). Codex reached the gateway and ran
  through the runner, but its tool calling is **not verified**: against the local vLLM model every request failed with `Unexpected message role`
  (Codex sends its instructions as a `developer` message and that model's chat template refuses the role), and against free OpenRouter models the
  free tier answered 429 most of the time. Details in [docs/RUNNER.md](docs/RUNNER.md).
- **Fixed: Qwen Code's answer appeared twice.** This Qwen Code sends no message id at `message_start`, so the whole assistant message that follows the
  stream was taken for a new message. A stream seen since the last whole message now counts, whatever the id says.
- **Fixed: blank bubbles.** A message that is only blank lines is no longer a message, and the blank lines models put in front of an answer
  are dropped (all three agents).
- Usage arrives as one `usage` event per run: these agents carry a large fixed prompt (about 12,700 and 14,300 prompt tokens for a one-word answer and a shell call).

## 0.13.0

- **Codex, Qwen Code and OpenCode as agents, through a separate runner (`type: "cli"`).** The hub still spawns nothing: a small sidecar, the **Tropilla runner** (`src/runner`, `Dockerfile.runner`, zero dependencies, behind the compose `runner` profile, so it is off unless you start it), starts the agent for a run and streams its output back over an authenticated HTTP call. The hub's new `cli` connector turns each agent's own JSON events into the chat: text, a card per tool call with its output, reasoning, exact usage. See [docs/RUNNER.md](docs/RUNNER.md).
- **Works with any OpenAI-compatible gateway, so no vendor account is needed to try it:** point the agent at your LiteLLM, vLLM or OpenRouter and name a model it serves. Codex needs the gateway to offer `/v1/responses` (it dropped the chat route); Qwen Code and OpenCode use chat completions. Sessions resume per chat (`codex exec resume`, `--resume`, `-s`).
- **The runner's guarantees, each tested:** a token for everything but `/healthz`; the caller names a preset, never a command, and arguments are built by the runner and started without a shell; a minimal environment (no runner token, nothing of the runner's own variables) with the gateway key passed for the run only and never written to disk; workspace names that cannot leave `/workspaces`; an optional allow-list of gateway addresses; a time limit, an idle limit, an output cap and a concurrency limit; **cancel and closing the connection kill the whole process group**; the key blanked from everything relayed.
- **Real captures, not guesses:** the three CLIs were run headless against a mock gateway and their streams are `fixtures/cli-*.jsonl` (Codex 0.167.1, Qwen Code 0.27.2, OpenCode 1.19.5), with dead-gateway runs. Three behaviours came out of that and are handled: Codex retries a dead gateway silently forever (the connector cancels after four notices), Qwen Code reports a connection error as an assistant message plus a failed result, and OpenCode says nothing at all (the runner's idle limit ends it).
- **The conformance kit passes** for the connector against the real runner: the three captured streams, an agent that prints the key on stdout and stderr, a dead gateway, a refused token, a stuck agent and a silent agent cancelled. It caught a real bug on the way: a run whose signal was already aborted never ended.
- **Not tested with a live model:** how well free or small models call tools through a real gateway (that depends on your gateway and model; the connector shows what the agent did). **The runner image was not built here**, only the code and the CLIs it runs.

## 0.12.2

- **A click on an agent card starts a new chat with that agent.** The home page is the new-chat page, so the separate **New chat** button on each card was redundant and is gone: the whole card is one button (keyboard focus, a tooltip, a clear outline). The **last-activity line** (for example "16m ago - Write the numbers...") is now its own link: it opens that agent's latest chat, or the running one while the agent runs, with a hover and focus underline and a tooltip. Board view and phone width behave the same; the browser test checks the button covers the card, the link sits above it, and a click picks the agent without leaving the new-chat screen.

## 0.12.1

- **Claude connector, first live run (2026-11-11, `claude-sonnet-5-5`).** A one-word answer streams its text and reports 18 prompt and 4 completion tokens, which the hub stores as exact stats; a cancel ends the run as cancelled with the text so far kept; a web search runs as one tool card with its result and a cited answer. Real streams of the first and the last are now regression fixtures (`fixtures/claude-live-ok.sse`, `fixtures/claude-live-search.sse`, recorded with `npm run capture:claude`, ids and encrypted blobs replaced, no key in them).
- **Fix: a thinking budget on a model that no longer takes one.** The API answered 400 (`thinking.type.enabled is not supported for this model`). The run now retries once with adaptive thinking and an effort derived from the budget (below 3000 low, below 8000 medium, else high) and keeps it for the rest of the run. The Settings help says so.
- **Cost note, from the live run:** a single web search put about 15,000 prompt tokens on the request, so searches cost more than a plain turn.

## 0.12.0

- **Claude connector (`type: "claude"`), with your own API key.** Claude through the Anthropic Messages API, streamed: text in order, **extended thinking** in the Thinking block (`thinkingBudget`), and **tool cards** for every tool block the API sends (`tool_use`, `server_tool_use` and the `*_tool_result` blocks), which today means **Anthropic's web search** (`webSearch: true`): the search arrives with its arguments and a result of `title - url` lines, and citations go out as `RAW` events. Cancel aborts the request. A turn the API **pauses** (`pause_turn`, long server-tool runs) is continued up to `maxContinuations` times by sending the partial content back, as the API documents. The hub resends the conversation each turn (`history-hub`); the Messages API keeps no session.
- **Exact stats.** The API reports usage, so the generation stats are exact: prompt tokens are input plus cache read plus cache creation, completion tokens the output (added up over a continued turn), with the cache split in the event. **No dollar cost is computed**: the API reports none and a price table goes stale; the Usage tab shows tokens. The model recorded with each run is the one in force (a Model edit from the form counts; the default when unset).
- **Model choice and every option from the Settings form** (0.11.2): `model`, `maxTokens`, `system`, `thinkingBudget`, `webSearch`, `webSearchMaxUses`, `baseUrl` (a gateway that speaks `/v1/messages` works). The key is a credential: set it in the form (stored encrypted), or name an environment variable with `apiKeyEnv` (`ANTHROPIC_API_KEY` is the usual one). A missing key does not stop the hub from starting: the run says how to set it.
- **Errors in words a person can act on** (refused key, unknown model, rate limit with the time the API asks for, overloaded, request too large, a dropped stream), the key blanked out of anything the API echoes back, and a request retried while nothing has been shown (429, 503, 529, `maxRetries` times, waiting as `Retry-After` says, at most 30 s).
- **Terms.** Anthropic requires an API key for products built on Claude, so a Claude **subscription login is never used or stored**; the form says so. Running Claude Code as an agent with its own tools (files, a shell) is the CLI connector of step D, which needs the runner.
- **Tests:** fixtures of the documented stream (`fixtures/claude-*.sse`: plain with cache accounting, thinking with a search and citations, a paused turn and its continuation, a token-limit cut-off, an error inside the stream), the request the connector sends (key header, version, body), every error path, retry, cancel, a run through the hub with its stats row, the Settings form for it, and the conformance kit (a failing API that echoes the request, key header included, and an in-stream error that echoes it). **The fixtures are written from the documentation, not recorded live**; `npm run capture:claude` records a real stream (with `ANTHROPIC_API_KEY` set) with the ids and signatures replaced, to swap them for real ones.

## 0.11.2

- **A settings form for every connector, drawn from its schema.** Settings → Connectors → *Settings* on a card opens one control per option: a text box, a number, an on/off box, or a choice, each with its label, help text and where the value comes from (saved here, from `config.json`, or the default). The same schema that an out-of-tree connector puts in its `connector.json` draws it; the built-in connectors' schemas are in `src/connectors/schemas.ts` and are served with the connector types (`GET /api/connector-types` now carries `config`).
- **Credentials are write-only.** A field the schema marks `x-secret` shows only whether it is set, from where (stored encrypted here, an environment variable, or the config file) and a masked hint. *Replace* opens a password field that browsers do not fill, the value goes to the encrypted store and is cleared from the page at once, and *Remove* asks twice (no browser dialog). The server never sends a value back: the form data for a credential has no value field at all. Which fields exist now comes from the schema, so a connector with a credential called `accessKey` gets it, and `PUT /api/agents/:id/secrets/:field` refuses a field the schema does not list.
- **Edits are an overlay, config.json stays yours.** `PUT /api/agents/:id/settings` with `{"options": {"field": value}}` checks each value by its field (type, choice, length, and the same outbound-address guard as a run: an address on the cloud-metadata range is refused when you save), refuses a credential (they travel on their own), refuses to leave a required field empty, and saves only the fields you changed in the settings table. `null` removes an edit (*Reset*) so the file's value or the default applies again. The connector is rebuilt with the new options at once; one that refuses them (it throws while being created) gives a 400 with its reason and everything stays as it was. The hub never rewrites `config.json`. Options the schema does not list (the `headers` object of openai-compat, for example) are named under the form and stay editable in the file only.
- **Audit:** `agent_settings_changed` records which fields changed, never a value (an address can carry credentials); the audit viewer labels it. An address with a user, password or query string is shown without them and the form says so, because saving replaces the whole address.
- **Tests:** the schemas are checked as valid connector schemas, the form data, the value checks and the refusals, the restart (the overlay survives), the rebuild and rollback, a credential field of an out-of-tree connector, and the form itself in a real browser (a refused value under its field, a save that redraws the table, Reset, a credential that never reaches the page, Remove asking twice).

## 0.11.1

- **Connector conformance kit** (`src/core/conformance.ts`, no dependency, no test framework): the checks every connector must pass, run the same way for the built-ins and for a connector someone else wrote. It checks the **events** (only known types with their fields, no `RUN_STARTED` / `RUN_FINISHED` / `RUN_ERROR`, text and tool calls opened before they continue and closed before a successful run ends), that **cancel** ends the run within a short time even when the agent is silent, that a **failing agent makes `run` throw with a message**, that the **declared capabilities match the methods** (`stop`, `nudge`, `transcript`), and the **canary-secret check**: the harness plants distinctive secret values where the connector reads them, and after every scenario none may appear, plain, URL-encoded or base64, in the events, the thrown error, the log or any file the connector wrote.
- **The kit found three real leaks in the built-ins, now fixed.** An upstream error that echoes the request back (a debug proxy, a careless API) put the API key into the error of `openai-compat` (and so `hermes` and the `openclaw` HTTP fallback); the same echo put the Agent Zero session cookie and CSRF token into its error; and OpenClaw's "could not reach the gateway" message printed a gateway address with a token in its query string. The hub already blanked known secrets in the errors it stores, so nothing reached the page, but the connector's own output must be clean too: connectors now scrub what they are about to say (`src/core/redact.ts`: the secret in its plain, URL-encoded and base64 forms, Bearer and Basic tokens, and URLs without user, password or query).
- **`npm run conformance -- <connectors dir> <id>`** runs the kit against a connector in a directory, loaded the way the hub loads it. Its scenarios come from a `conformance.mjs` in the connector's folder (a fake backend per scenario); without one only the declaration is checked and the run says so. Exit code 0 conforms, 1 does not, 2 could not run. The report never prints a canary value.
- **All five built-ins pass** (`test/conformance.test.ts`: normal run, upstream error with the request echoed, error inside the stream, silent upstream cancelled, nothing listening; Agent Zero and OpenClaw with their own fakes; Hermes in session mode with a refused transcript), and the kit is tested against connectors that leak, emit bad events, ignore cancel, fail silently or misdeclare (`test/conformance.test.ts`, `test/conformance-dir.test.ts`).

## 0.11.0

- **Connector plugin interface (apiVersion 1).** Add an agent **without rebuilding the image**: a folder with a `connector.json` (id, name, version, `apiVersion`, `entry`, declared capabilities, and a config schema with `x-secret` and `x-scope` fields) and a module in the directory named by `connectorsDir` (or `TROPILLA_CONNECTORS_DIR`). The module exports `create(ctx)` and the hub hands it a context: the agent's non-secret options (schema defaults filled in, secret fields left out), `ctx.secret(name, userId)` (the `<name>Env` variable or the value saved in the UI; only for fields declared `x-secret`), `ctx.log` (blanks out every value `secret()` returned) and `ctx.state` (a private key-value file per agent, mode 0600, outside the chat database). Guide: [docs/WRITING-A-CONNECTOR.md](docs/WRITING-A-CONNECTOR.md).
- **Safe by construction:** a broken connector (bad JSON, another API major, a module that throws or has no `create`, an id that is taken by a built-in or another connector, an entry that leaves its folder by `..` or a symlink) is one line under Settings → Connectors → *Connectors that did not load* and in the log, never fatal; the others load. An agent's options are checked against the schema at start, naming the wrong option.
- **The built-ins declare capabilities** (`stream`, `reasoning`, `tools`, `usage`, `stop`, `nudge`, `sessions`, `readback`, `history-hub` or `history-agent`), and a test checks each declaration against what the connector object really implements. `GET /api/connectors` shows them per agent, and the new `GET /api/connector-types` lists every available type and every load failure. The existing connectors and the older `plugins` route work unchanged.
- **`run()` gets `userId`** (always `owner` for now), so per-user keys will need no change to a connector.
## 0.10.12

- **Inbound Host allow-list (DNS-rebinding defence).** A hub with no access token now answers `421` to a `Host` that is not `localhost`, an IP address or listed in `allowedOrigins` (or `TROPILLA_ALLOWED_ORIGINS`, comma separated). A web page on evil.example whose name is re-pointed at your loopback hub reaches it, but its requests still say `Host: evil.example`, so it gets nothing. A hub with a token answers any `Host` (every request needs a credential the rebinding page lacks), so a proxy or tailnet name is unaffected. A refusal is a row in the audit log.
- **Markdown renderer: payload corpus, and one real bug.** 65 known XSS payloads (script and event handlers, `javascript:`, `data:` and `vbscript:` links, SVG and MathML mutation XSS, attribute breaking through links, tables, headings, quotes, lists and fences) run through the renderer with a strict allow-list check, and through the real page in the browser test. They found that a link address containing emphasis characters (`https://a.example/*b*c`) gained `<em>` markup inside its `href`; not script, but a broken link. Links are now set aside while the emphasis rules run.
- **Container hardening in the compose example:** `read_only: true`, a `/tmp` tmpfs, `cap_drop: [ALL]`, `no-new-privileges` and `pids_limit`. Checked by running the image with those flags: it starts healthy, the database and secret key are written to `/data`, a chat runs, and `/app` refuses writes.
- **Advisory gate in CI** (`npm run advisories`): fails on a high or critical advisory in a production dependency, reports development tools, and passes loudly when the registry is unreachable.
- **SECURITY.md rewritten:** private advisory instructions, what to include, what to expect (acknowledgement in 3 working days), scope, a marked placeholder for the contact address (the owner fills it before the first public release).

## 0.10.11

- **OpenClaw over WebSocket now shows the answer and the tool calls, and the run ends.** The gateway tags every event with the full session key (`agent:main:hub-<thread>`), and the connector compared it with the plain `hub-<thread>`, so it dropped all of them: a hub run to OpenClaw showed only your message, never an answer or a tool call, and stayed open until the 15 minute limit (the old tests missed it because the test gateway used the plain key). Events now match by the plain key, the canonical key the gateway returned, or a key ending in `:<key>`. Checked live: a shell-command run shows its tool call and output and the answer in 9 seconds.
- **Text between tool calls is kept.** A turn that writes some text, calls a tool and writes more now shows each stretch as its own message in order (the gateway marks the breaks with a `replace` delta); before, a break replaced the text so far.
- **Quieter and safer.** The gateway's `run_status`, `item` and `command_output` events and the partial tool output repeat what the tool and chat events say, and are dropped; a usage report of "unavailable" no longer stores a zero (the hub estimates, as for other agents). A run whose lifecycle ended but sent no final chat event is closed with its terminal reply after 8 seconds (`finalGraceMs`) instead of hanging.
- **Tests with real captures:** `fixtures/openclaw-pong.jsonl`, `openclaw-tool.jsonl` and `openclaw-multi.jsonl` (a plain answer, a shell call, two shell calls at once) are replayed through the test gateway, which can now tag events with the canonical key.

## 0.10.10

- **Rate limits.** Every client address gets a token bucket per class of request, in memory: **600 a minute** for the API (a full minute of burst, far above what the page makes), **20 a minute** for sign-ins on top of the failed-attempt back-off, and **60 a minute** for requests that start work or create credentials (starting a run, creating an API token, a Wrangler call). Over the limit the hub answers `429` with `Retry-After`; health, the page and its icons are never limited. A hit is one folded row in the audit log (`Too many requests`). Set `TROPILLA_RATE_LIMIT`, `TROPILLA_LOGIN_RATE_LIMIT` and `TROPILLA_WRITE_RATE_LIMIT` (a whole number a minute, `0` = off) or `rateLimits` in the config; the environment wins. At most 5000 clients are tracked.
- **Checklist walk.** The pre-release security checklist in [docs/AUTH.md](docs/AUTH.md) was checked item by item against the code and the tests, and each item now says what is done, what is partly done and what is still open. New tests enumerate the routes (every one but the page, health, version and the session endpoints answers 401 without credentials, for every method), check that no CORS header is ever sent, that a foreign `Origin` cannot change state through the cookie and that an oversized body is refused with 413.

## 0.10.9

- **Audit log.** The hub now records who did what and when for the security-relevant actions: sign-ins (successful, failed, locked out), refused credentials, API token create and revoke, secrets saved or removed (the agent and field name, never the value), Wrangler and update-check settings, agent name and color changes, Clear usage and its retention, and a stuck-run reset. Each row is a time, what happened, how the request was authenticated (`token`, `session`, `api-token`, or `open` when the hub has no token) and the client address, plus a short fact. Repeated failures from one client inside a minute fold into one row with a count, so a guessing run cannot flood it.
- **Viewer** in Settings → Security (shown with or without an access token): newest first, filtered by Sign-ins, API tokens, Secrets or Changes, 50 at a time. `GET /api/audit?group=&before=&limit=` returns the same; an API token cannot read it.
- **Kept 365 days** (`TROPILLA_AUDIT_DAYS`, 30 to 3650) and pruned with the usage numbers. Clear usage does not clear it and nothing in the API deletes it. Table: `audit_log`. Details in [docs/OPERATIONS.md](docs/OPERATIONS.md) and [SECURITY.md](SECURITY.md).

## 0.10.8

- **Home: Agents | Board | Timeline** is one segmented control; the loose Board checkbox is gone. The choice is remembered in the browser, and an old "Board on" preference moves to the Board tab. Board columns are equal width with their headers centred above them (the empty column keeps its header).
- **Cards show token volume** (for example `7 replies today · 12.4k tokens`, `~` when estimated) instead of tok/s; speed stays in the Usage tab. `GET /api/overview` now returns `tokens` and no `tokPerSec`.
- **OpenClaw over WebSocket no longer shows Unreachable.** The reachability check only looked at `options.baseUrl`, so a gateway configured with `options.url` always failed with "no baseUrl configured". It now checks the gateway address over plain HTTP (any answer means it is up), independent of the gateway's own model credentials.
- Long agent names truncate with an ellipsis on the card, with the full name as a tooltip.

## 0.10.7

- **One favicon.** Every icon is now the whole rider and horse. Before, the 16, 32 and 48 px tab icons (and `favicon.ico`) were a cropped horse head while the 192 px and touch icons were the full picture, so a browser showed one or the other depending on which size it picked, and after a redeploy the first reload could differ from the next. The dark-mode variants and `/favicon.svg` follow the same art; `tools/make-logo.py` builds them all from one drawing.

## 0.10.6

- **Activity timeline.** The home page has an Agents / Timeline switch. The timeline lists what happened across agents, newest first and grouped by day: runs finished, failed or stopped (with the duration), new chats, chats sorted by the Wrangler, and an agent becoming unreachable or reachable again. Filter by agent; 50 entries, then Load more. A click opens the chat. New `GET /api/activity` (`agent`, `before`); a small `activity` table holds only short facts (kind, agent, chat, a duration or project name), never message text, and is pruned with the stats retention and cleared with the stats.

## 0.10.5

- **Home: one card per agent.** Each card shows the state (Idle, Running with the chat title and elapsed time, Last run failed, or Unreachable from the connector check), the last activity (when and which chat), and one line of today's numbers (replies and tok/s, `~` when estimated). A click opens the agent's latest chat; **New chat** starts one with that agent. Running agents come first, then the most recently active. New `GET /api/overview`: numbers and titles only, no message text.
- **Optional Board view.** A Board switch on the home page groups the same cards into Idle, Running and Needs attention (failed or unreachable). Remembered in the browser, off by default. It is a view, not a task board. Design: [docs/OVERVIEW-DESIGN.md](docs/OVERVIEW-DESIGN.md).

## 0.10.4

- **Usage tab redesigned: one Period control and one table.** Today, 7, 30 or 90 days (remembered) drive a single table with a row per agent (replies, tokens, tok/s) and a Wrangler row (calls, tokens, errors). The three separate sections and the repeated "7 days" wording are gone; the filing line shows only when something was filed. `/api/stats` agent rows gain `tokens`.

## 0.10.3

- **Fix: the Security tab said API tokens needed `TROPILLA_TOKEN` on a hub that has an access token under its legacy name.** The token is now resolved one way everywhere (login, Bearer, API tokens, the Security tab): the variable named by `tokenEnv` when it is set, otherwise `AGENT_HUB_TOKEN` (wins), `TROPILLA_TOKEN` or `REMUDA_TOKEN`. A config that names an unset variable no longer leaves the hub without a token when a legacy one exists. The notice appears only when the hub really has no access token, and reads "API tokens are only available when the hub has an access token (TROPILLA_TOKEN)."
- Fix: the "New API token" and "Tokens" cards touched; all cards on the tab now share the same gap as the other tabs.

## 0.10.2

- **Fix: a chat could get stuck on "Working…" with Send hidden** while the agent was idle (found with Agent Zero after the owner wrote in Agent Zero directly). Causes and fixes:
  - A run the log showed as open, with nothing running (the hub restarted or lost it), kept the page waiting for ever, and Stop did nothing. The hub now closes such a run with an event ("interrupted") at startup, when a chat is opened or synced, on a send and on Stop.
  - The Agent Zero connector waited for a finish marker that never comes when someone else finished the turn. It now ends the run when Agent Zero reports it is idle (waiting for input) for a few polls, and fails with a clear reason when Agent Zero is idle and never logged the message (`idleSeconds`, `notTakenSeconds` options).
  - The hub asks the agent (`GET /api/threads/:id/state`) whether it is working, on opening a chat, after a sync and before a send. A hub run that is older than 15 s while the agent is idle is closed automatically, so a send is always possible when the agent is idle.
  - If the agent is working somewhere else, the chat says "Agent is working elsewhere" with a Stop button instead of blocking silently.
  - **Reset** (shown when a run has been silent for 20 s; `POST /api/threads/:id/reset`) clears the hub's run state without telling the agent to stop.
  - `TROPILLA_DEBUG=1` logs why a send, sync or state check closed or refused a run.

## 0.10.1

- **Secrets are encrypted at rest.** The Wrangler form has an API key field (and `PUT /api/agents/:id/secrets/:field` sets a connector's `apiKey`, `token`, `password` or `username`); the value is stored AES-256-GCM encrypted, the key comes from `TROPILLA_SECRET_KEY`, `TROPILLA_SECRET_KEY_FILE` or a generated `secret.key` in the data directory. The API only ever shows whether a secret is set and a masked hint. Errors and run errors are redacted. **Back up the key** with the data.
- `node src/server/secrets-cli.ts status|rotate` checks and rotates the key. A plain `apiKey` found in the saved Wrangler settings is moved into the store at startup; literal keys in the config file produce a warning (use `...Env`).
- Fix: the startup warning for blocked URLs (0.10.0) now looks in each agent's `options`, where the URLs are.

## 0.10.0

- **SSRF guard on every outbound URL:** connector URLs, the Wrangler base URL, the agent health check, the update check and the OpenClaw WebSocket. Every resolved address must be public; loopback, private, tailnet (100.64.0.0/10), link-local, metadata, unspecified, multicast and reserved ranges are refused; redirects are checked per hop. **Upgrading a homelab:** set `TROPILLA_ALLOW_PRIVATE_URLS=1` or list your hosts in `allowedHosts` (see [OPERATIONS.md](docs/OPERATIONS.md#outbound-urls)), otherwise connectors on private or tailnet addresses stop working. The hub logs each configured URL it would refuse at startup.
- `allowedHosts` now works (hostnames, `*.suffix`, IPs, IPv4 CIDRs) and `allowPrivateUrls` is new.

## 0.9.7

- **Connector cards read as one table:** the loose sentence under a card ("Agent Zero keeps its own memory per chat.", and the same kind of note on the Hermes, OpenClaw and demo cards) is gone; its explanation is now an info mark (ⓘ) with a tooltip on the **history** row it explains. **Appearance** is a labelled row in the same label column as history, baseUrl and the rest.

## 0.9.6

- **Settings restructured:** tabs are now **General**, Connectors, Wrangler, Usage and **Security**. General holds the app settings (show generation stats, auto-scroll, check for updates, how long to keep stats and Clear stats); Usage only shows numbers; the footer keeps just the version.
- **The Wrangler tab saves by itself** (on change and blur, while typing after a short pause), with a small "Saved" that fades and inline errors; invalid input (a bad URL, an empty model while enabled, a bad number) is shown and not saved; there is no Save button; Test connection saves first and tests what is in the fields.
- **Security tab, API tokens:** create (name, expiry 30, 90, 365 days or never, optional read-only), shown once with a Copy button, then only a masked hint; the list shows created, last used, expiry and a read-only badge; Revoke with a confirm step, effective at once; expired tokens are refused and marked. Read-only tokens may only read (writes answer 403). The old tokens keep working.
- One short wording for the Wrangler note on a new chat: "The Wrangler may file this chat".

## 0.9.5

- **Agent Zero heading/content JSON, every place checked** (live path replayed through the real renderer): streaming and reloaded messages, tool results and the tool-call details panel, search indexing and snippets, and what the Wrangler is shown. Gaps found and fixed: a wrapper **inside** a wrapper (both headings now read as text), `content` that is a **list or an object** (lines, or indented JSON, never an escaped line), a **stray object in a list**, an assistant message that was **cut off with no end event** (a stop, a failed run) was indexed for search as raw JSON, and the Wrangler's prompts carried the raw wrapper. Unfinished shapes wait until they can be read; a 500 KB output unwraps in well under a second. There is no chat export, so nothing to cover there.

## 0.9.4

- **Agent colours and names** (the first slice of "Per-agent options in the UI"): `agents[].color` in the config (a palette name or a hex colour, validated: the letter on it must reach 4.5:1 contrast, a bad value stops the start with a message naming the agent) and, in Settings → Connectors, an **Appearance** row per agent: a display name, eight accessible colours, a custom hex with the contrast check, and Reset. A user's choice is saved in the hub's settings and overrides the config default; the avatar, the chat list marker, the home cards, the chat header and the picker all use it (the letter turns dark on a light colour). `PUT /api/agents/:id/prefs` takes `{color, name}` (null resets); the record per agent is open-ended, so a default project and a system prompt can join it later.

## 0.9.3

- **Version and update check** ([docs/OPERATIONS.md](docs/OPERATIONS.md#updates-and-versions)): Settings and the sign-in screen show "Tropilla 0.9.3 · <build id>" quietly, `GET /api/version` answers the same (the build id comes from `BUILD_COMMIT` and `BUILD_DATE` build arguments baked into the image). The hub asks one public URL (configurable, GitHub Releases by default) for a newer release at most once a day, as a bare GET with no identifying data, caches the answer, fails silently, and never updates anything. A newer release shows one muted line in Settings with a release-notes link and a dot on the Settings button; pre-releases are ignored unless you run one. Off with `TROPILLA_UPDATE_CHECK=off`, `TROPILLA_AIRGAPPED=1`, `updateCheck: false`, or the Settings checkbox.

## 0.9.2

- **Phone drawer:** tapping the dimmed page next to the open drawer closes it (a full-screen backdrop; the tap is taken on click, so nothing underneath gets it), as do Escape (focus returns to the menu button), a swipe left, and choosing a chat, New chat, Projects or Settings. The page behind does not scroll while it is open. Closed, the drawer is inert and hidden from screen readers; open, it is a modal dialog and the menu button says it is expanded. No change on a wide screen.

## Unreleased

- Design spike (docs only): [docs/CONNECTORS-DESIGN.md](docs/CONNECTORS-DESIGN.md) section 12 compares ACP, Claude Code headless and Codex exec from the vendors' documentation (nothing installed or run, no logins used) and recommends building ACP first, then the two direct connectors, all in a sandboxed runner with the user's own API key.

- Roadmap and design (docs only): *Multi-user with per-user keys and connectors* and *Modular connectors* (including an ACP connector and direct Claude Code and Codex options) are now on the public MVP list, with [docs/CONNECTORS-DESIGN.md](docs/CONNECTORS-DESIGN.md): the connector interface and capability model, the secret precedence and how per-user keys reach a connector, the conformance kit, the security model for connectors that spawn CLIs, and an ordered plan with estimates.

## 0.9.1

- **The New chat button only shows inside a chat:** it is hidden on the new-chat screen (you are already in a new chat) and appears as soon as the first message is sent; the composer does not move when it appears. The sidebar entries and the logo home link are unchanged.
- **Project chip, polished:** inside the composer, left of the text, as quiet as the other composer controls (neutral surface, 1px border, same height and radius, teal only on hover, focus and open): just a folder icon and the project name, with the Wrangler note moved to the tooltip and the popover. It opens a proper popover (a filter above six projects, the current project checked, No project first, New project… last, arrows, Enter and Esc, upward unless there is no room, a bottom sheet on a phone). After the first message the chip is gone and the chat header shows the project and can move the chat.
- The composer placeholder is just "Message the agent" (the keys are in its tooltip).

## 0.9.0

- **Authentication stage 1** ([docs/AUTH.md](docs/AUTH.md)): the same `TROPILLA_TOKEN`, hardened and with no new dependency. The page signs in once (`POST /api/login`) and holds an `HttpOnly`, `SameSite=Strict` session cookie instead of the token; `?token=` is refused on the API (an old `/?token=` bookmark still logs in once and is cleaned from the address); failed attempts back off per client with `Retry-After`; cookie-authenticated writes must come from this origin (CSRF); security headers including a CSP held to the hash of the page's script; request body (1 MB) and open-stream (100) limits; revocable API tokens (`/api/tokens`).
- **Migration:** nothing to change: the same variable and token, scripts keep the Bearer header, and a token left in an old browser is exchanged for a session once. Behind a proxy that rewrites `Host`, send `X-Forwarded-Host` or set `allowedOrigins`.

## 0.8.7

- **OpenClaw device pairing, built from the OpenClaw sources:** the connector sends an Ed25519 device identity (key file mode 600, created on first use; the id is the SHA-256 of the raw public key; the signature covers the documented v3 payload) so the gateway can grant read scopes. A gateway accepts the shared token alone but grants no scopes, so the first connect now ends in `PAIRING_REQUIRED` with the exact command to approve it (`openclaw devices approve <requestId>`, run by the owner; the hub never approves anything). A scope refusal says the same. `options.device: false` and `options.deviceModule` are the overrides.
- The default client identity is now `cli` / `cli`, the pair a live gateway accepted.
- `tools/capture-openclaw.ts` prints the scopes the hello-ok grants and, without `operator.read`, asks for pairing with a device identity (key file `OPENCLAW_DEVICE_KEY_FILE`, default `.capture-openclaw-device.json`) and prints the approval command; it never approves.

## 0.8.6

- **OpenClaw client identity:** the gateway checks `client.id` and `client.mode` against enums; the connector now sends the documented `gateway-client` / `backend` pair by default (`options.clientId` and `options.clientMode` override it) and a rejection says what to set. `tools/capture-openclaw.ts` prints the full validation message and tries candidate pairs (about twelve, never a chat message), reporting which one is accepted.
- Docs: the Hermes read-back was confirmed for sessions of every surface (api_server, a2a, tui, cli, kanban, telegram).

## 0.8.5

- **A new chat says where it will start:** one compact chip above the composer, "New chat in **Project**" (or "No project", with ", the Wrangler may file it" when automatic sorting is on), with a native picker to change it before sending. It defaults to the last used project, or the project of the chat you start from, shares its choice with the floating New chat card, and disappears once the chat has started.

- **Preferences holds settings only:** the "Wrangler sorted N chats · renamed N" activity line is gone from the Organize tab (the list already shows what was filed, with Undo, and Usage has the numbers); the struggling and paused warnings moved to the top of the header zone.
- Capture tools: `tools/capture-hermes.ts` now also reads (GET only) one session of each other source (tui, a2a, ...) to settle the 409 question; new `tools/capture-openclaw.ts` is a read-only live check of the Gateway WebSocket (handshake, pairing demand, `sessions.list`, `chat.history` of one session, events with and without a subscribe), shapes only, never a message or a session created.

## 0.8.4

- `tools/capture-hermes.ts` reports every step (timeouts included), allows the model turn 180 s, creates an empty throwaway session without a model and probes other surfaces read-only.
- **Hermes, from the live capture:** read-back follows the API's `limit`/`offset` paging (`data` + `pagination`), the reply's `token_count` now gives exact output tokens in the generation stats, and the docs record the verified shapes. The 409 for a session owned by another surface is still unverified (the capture never wrote to a real session).

## 0.8.3

- **OpenClaw over its Gateway WebSocket** ([docs/SYNC.md](docs/SYNC.md#openclaw-083)): agent type `openclaw` with `url` and the gateway token. Live tool calls and results, usage when sent, Stop through `chat.abort`, and read-back of what was typed in OpenClaw itself (`chat.history`) with the same no-duplicates, from-agent tag, undo and session-gone behaviour as Agent Zero and Hermes. Without `url` it falls back to the OpenAI-compatible route, so existing setups are unchanged. Device pairing needs a `deviceModule` (the signing scheme is not public). Built against a fake gateway; the live capture checks the open points listed in SYNC.md.
- Connectors can release resources on shutdown (`close`), and `tools/capture-hermes.ts` is a read-only live check of the Hermes sessions API (throwaway session, shapes only).

## 0.8.2

- **Test connection with a reasoning model:** the Wrangler test used to fail with "answered without a message" when the model spent its 8 tokens thinking. It now allows 256 tokens, and a reply that is only reasoning (or cut off by the limit) counts as a working connection ("the model answered with reasoning only, which is fine for a connection test"): the test is about the key and the URL.
- **Real Wrangler calls** (sorting, titles, proposals) start with a 1024-token budget and, when the reply is empty because a reasoning model used it all thinking, retry once with 4096; `<think>` blocks are not read as answers. If it is still empty the error says why ("the Wrangler's model used its whole token budget thinking... use a model without long reasoning").

## 0.8.1

- **Organize layout fixed:** the tab is now a fixed header zone (intro, Preferences, progress) over ONE scrolling list, with an opaque background and a single divider, instead of a sticky block over scrolling rows (rows no longer showed through above or below it, and its width and shadow did not match the list). The panel has a fixed height, the footer line never overlaps the list.
- **Preferences collapse:** a header row with a chevron; collapsed by default once something is switched on (open or closed is remembered), with a one-line summary ("Auto-sort on, 90% · Auto-rename off").
- **Compact progress:** one line ("Working 34 of 36 · To review 0 · Done 34 · Failed 19 (reason)"), a slim bar and a small Cancel.
- **Retry failed:** a job with failures (for example while the gateway was restarting) shows a short reason and a **Retry failed** button that runs only those chats again inside the same job, keeping the suggestions already collected.

## 0.8.0

- **Hermes read-through sync** ([docs/SYNC.md](docs/SYNC.md#hermes-080)): with `"session": true` on a Hermes agent the hub thread id is the Hermes session (`X-Hermes-Session-Id`), only the new message is sent, and what was typed elsewhere is read back from `GET /api/sessions/{id}/messages` into the chat: no duplicates, tagged from agent with its times, undoable, append-only. A deleted session shows the "no longer exists" line with Start fresh; a session owned by another surface (409) is reported and nothing is imported. A chat that was hub-sent before gets its history sent once. Built against fixtures and a fake server; the live capture checks the open points listed in SYNC.md.

## 0.7.7

- **One centre line:** the hero, the messages and the composer now share the same centre axis. The New chat button no longer takes space in the composer row (it was shifting the composer left by half its width): on wide screens it sits out of the flow in a symmetric side gutter, centred on the composer row; on a phone it floats just above the composer on the right. A scrollbar no longer moves the messages off the axis (`scrollbar-gutter`). The browser test asserts the centres are within 2 px.

- Roadmap: agent-side sync for Hermes and OpenClaw (0.8) is now a **blocker for the public announcement**; the research note and plan are in [docs/SYNC.md](docs/SYNC.md#hermes-and-openclaw-plan). Docs only.

## 0.7.6

- **Read-through sync for Agent Zero** ([docs/SYNC.md](docs/SYNC.md)): messages typed or produced directly in the agent show up in the hub chat. On opening a chat, with a **Refresh from agent** icon next to the title and by a light 20 s poll while the chat is open, the hub reads Agent Zero's own log for that context and adds the turns it lacks, matched by order and content (whitespace-insensitive), never duplicated, tagged **from agent** with the agent's own timestamps. The log stays append-only; **Undo** hides an import and keeps it from returning.
- A thin line under the header says **Continued in the agent** when something was added; when the agent session was deleted or reset it says so, keeps the hub transcript untouched and offers **Start fresh**.
- Other connectors: `openai-compat` resends the hub's history each turn, so continuing elsewhere is invisible and harmless; Hermes and OpenClaw read-back are documented, not built (see SYNC.md).

## 0.7.5

- **Generation stats** ([docs/STATS.md](docs/STATS.md)): a finished reply gets one muted line (`12 s · 38 tok/s · 438 tok`, missing values left out, estimates marked `~`); click for first-output time, model, prompt and output tokens, tool calls and size. The chat header has one totals line with a popover of at most five rows (not on a phone). One switch, **Show generation stats in chats** (Settings → Usage, on by default).
- **Usage** (Settings → Usage): management LLM tokens today and over 7 days, calls and error rate; replies and average tok/s per agent; one line of chat-filing outcomes; **Keep stats for N days** (default 90, pruned automatically) and **Clear stats**. `GET /api/stats?range=7d`.
- **Numbers only:** `message_stats` (one row per run) and `manager_usage` (one row per management LLM call: purpose, model, tokens, latency, ok, chat id, estimated flag). No prompt or answer text is stored.
- **Daily token cap** for the management LLM (Settings → Management LLM): when reached, automatic sorting and renaming pause with a notice; things you start yourself keep working.
- `openai-compat` and Hermes: option `streamUsage: true` asks the server for token usage in the stream, which makes the tokens exact; without it they are estimated. A usage chunk that also carries a delta is no longer dropped.
- **Scroll button:** the single round chevron-down **Go to latest** button is centred just above the composer (inside its column, fades in only while scrolled up, a dot when something arrived, no layout shift) and never touches Send or New chat; the always-visible follow toggle is gone. **Auto-scroll to new messages** is a preference in Settings → Usage (on by default, remembered); following still pauses when you scroll up and resumes at the bottom or via the button.
- **The Wrangler:** the management LLM is called the Wrangler in the UI and docs (named after the madrina, the lead mare that keeps the tropilla together): the Settings tab (subtitle "management LLM"), Organize and its button ("Ask the Wrangler to sort"), the auto-sort and auto-title markers and toasts, Usage, error messages ("the Wrangler could not be reached"), README and docs. Config keys, API paths and environment names are unchanged.
- **Less text:** helper lines that only stated the obvious were removed from Settings, Projects and Organize ("Saved in this hub; overrides the config file.", "Agents this hub talks to.", the proposals blurb, "Recent automatic moves", "Pick an agent and a project", and shorter empty and intro lines).

## 0.7.4

- **Retries with back-off:** management LLM calls are retried on timeouts, network errors, 429 (honouring `Retry-After`) and 5xx, with a doubling back-off (`retries` default 2, `retryBaseMs` default 500); a wrong key or URL is not retried. The connection test never retries.
- **Clear errors:** failures say what to check ("refused the key (401)", "does not know this URL or model (404)", "did not answer within 30 s", "is the base URL an OpenAI-compatible /v1 endpoint?"). A failed Organize job shows why and offers Run again; Preferences says when automatic sorting is struggling and why. A reply that is not an OpenAI-style answer is an error, not a quiet "no suggestion".
- **Jobs survive a restart:** an Organize job is stored after each chat and carries on from the next one when the hub starts again ("resumed after a restart"); without a management LLM it is stopped with the reason.
- **Operations:** [docs/OPERATIONS.md](docs/OPERATIONS.md) covers where the data is, an online backup (`VACUUM INTO`), restore, export, what a restart does and the health endpoint. `docker-compose.example.yml` has a health check on `/healthz`, and CI's quick start checks that the container turns healthy.

## 0.7.3

- **Proposed projects:** Organize has a **Propose projects** action. The management LLM groups unsorted chats (titles and first turns only) into proposed new projects with a name, description and members. **Create** (optionally after **Edit name**) makes the project and files the members; it is logged in Auto-sorted and undoable as a whole. **Dismiss** is remembered, so the same group does not come back. Groups need three or more chats at or above your confidence threshold. With no projects, Organize opens on the proposals.
- **Favicon:** the tab icons (16, 32, 48 px and `favicon.ico`, plus the light variants for dark tabs) are now a bold horse head, redrawn from the logo with thick shapes and almost no padding, instead of the full rider that turned to mud at small sizes. The 192 px and Apple touch icons keep the rider. `tools/make-logo.py` regenerates all of them.
- **Icons are revalidated:** `/assets/*`, `/favicon.ico` and `/favicon.svg` are sent with an `ETag` and `Cache-Control: no-cache` (a 304 when unchanged) instead of a day-long max-age, so a release shows its new logo and icon at once.
- **Scroll controls:** **Go to bottom** is now a single chevron-down circle (with the new-messages dot) and the Auto-scroll switch is a double-chevron **Follow new messages** toggle (teal filled and `aria-pressed` when on, outline when off, tooltip "Follow new messages: on/off", remembered). They sit as a pair just above the composer on the right, over the New chat button, no longer in the header.
- **Suggest title** is a small sparkle icon right after the chat title (tooltip, `aria-label`), coexisting with the auto-title chip; long titles truncate with an ellipsis and the icon is never pushed off, also on a phone.
- The **logo** in the sidebar is a real link home (`href="/"`, "Tropilla home", focus ring): a click closes modals and menus, opens the start state and the phone drawer closes; the chat that was open and its run are untouched; middle and cmd/ctrl click open a new tab.
- **Image:** the npm, corepack and yarn bundled in the Node base image are removed from the runtime image (the hub never uses them); a new CVE in npm's bundled `sigstore` was failing the image scan.
- The Organize start button is now **Sort chats** (it sorts into existing projects), so it is not confused with proposing.

## 0.7.2

- **One Projects modal:** the Projects and Organize windows are now one modal with two tabs. **Organize** (queue, progress, preferences, newest first) opens by default when there are chats to review; **Manage** creates, renames and deletes projects. One sidebar entry, **Projects**, replaces both buttons and shows an "N to review" badge (hidden at 0) from the same count the Organize list uses.
- The "No project" group in the chat list has an **Organize** action that opens the modal on that tab. Organize points to Settings when no management LLM is set up; Settings never points back.

## 0.7.1

- **Chat view:** a **Go to bottom** button (with a dot when messages arrived while you were scrolled up) and an **Auto-scroll** switch in the chat header (on by default, remembered). Auto-scroll pauses when you scroll up, resumes when you reach the bottom or press Go to bottom, and never fights a manual scroll.
- The floating **New chat** button now sits in the composer row, level with the message box however tall it grows, never over Send; an icon on a phone.
- The demo agent's long answer is a column of lines, so the scroll controls can be tried.

## 0.7.0

- **Public onboarding:** a quick start from three copied files (`docker-compose.example.yml`, `config.example.json`, `.env.example`) to a running hub with a generated token; the compose file reads `.env`, so the management LLM key and every connector key reach the container; `config.example.json` shows one example per connector type (demo, OpenAI-compatible including LiteLLM, Hermes, Agent Zero, OpenClaw) and three management LLM endpoints (LiteLLM gateway, OpenAI-compatible cloud, local Ollama); `/api/health` alias for monitors; CI runs the quick start for real.
- **Preferences moved:** the automatic sorting and renaming toggles and the confidence threshold are now at the top of the Organize view and save on their own (`PUT /api/settings {auto}`); Settings is backend configuration only, and a Settings save no longer touches them.
- [docs/AUTH.md](docs/AUTH.md): the authentication decision record (Better Auth as an opt-in module, a trusted-proxy stage, the single token kept), with the threat model and a pre-release security checklist.

- A built-in **demo agent** (`type: "demo"`): canned streaming answers, reasoning, a tool card, a table, a code block, and Stop and Nudge on a long answer. With no configuration at all the hub starts with it, so a fresh install works with nothing to set up.
- A quick start that works in minutes, verified by a script that CI runs (`scripts/quickstart-check.sh`).
- Licensing and contributor files: NOTICE, SPDX headers (checked by a test), a third-party licence report and gate (`npm run licenses:check`, `docs/THIRD-PARTY.md`), CONTRIBUTING with a DCO sign-off, SECURITY, CODE_OF_CONDUCT, issue and pull request templates.
- A browser test of the main flows (login, switch chats, stream a run, search, projects) and a container scan step in CI.
- Deployment-specific names, addresses and defaults removed from the repository, docs and tests.

## 0.6.9

- Renamed to **Tropilla** (tagline *Lightweight agent management*): the owner's teal artwork, a teal interface accent with checked contrast, a rider-and-horse favicon with an `.ico` and a dark-mode variant, `TROPILLA_*` environment variables with `REMUDA_*` (including `REMUDA_MANAGER_KEY`) kept as deprecated aliases and `AGENT_HUB_*` still winning.

## 0.6.8

- Optional **auto-title** (off by default): chats with a placeholder title get a short descriptive one from the management LLM, with undo, an audit log and a **Suggest title** button. Titles set by hand are never overwritten.
- The product name is spelled in one place per side.

## 0.6.7

- Optional **auto-organize** (off by default): settled chats are filed into existing projects above a confidence threshold, with an **auto** marker, an Auto-sorted list with Undo and a toast. It never creates projects and never touches chats you moved or dismissed.
- The Organize list shows undecided suggestions first (newest first), with a Done group and a sticky summary.

## 0.6.6

- A design pass over the whole UI (spacing, radius and focus scale, custom selects, New chat card, search with Recent chats, consistent modals, empty states, phone fixes) and a horse-head favicon with an `.ico` and a dark-mode variant.

## 0.6.5

- Logo and icons, theme-aware, in the sidebar header, the landing and sign-in screens and the README; a small allow-listed `/assets` route.

## 0.6.4

- New chat is a floating button with a compact card; labelled Search and Settings buttons; Organize is always visible; Connectors live in a tabbed Settings modal.

## 0.6.3

- Projects are created, renamed and deleted in a modal.

## 0.6.2

- Settings modal for the management LLM, an Organize modal with progress, and a chat header showing the agent and a project picker.

## 0.6.1

- Search as a modal; the management LLM design and a first `suggest-project` endpoint.

## 0.6.0

- Chat search over your own chats (SQLite FTS5); Agent Zero tool results shown as headings and content instead of raw JSON.

## 0.5.0

- Markdown tables; working Stop and Nudge, with native support for Agent Zero.

## 0.4.0

- Projects, a status LED per chat, a back button and a resizable sidebar; an error reported inside a stream now fails the run.

## 0.3.0

- UI polish, a connectors page and a favicon; fix for partial escapes in Agent Zero text.

## 0.2.0

- Login screen that remembers the token, a chat sidebar with history replay and an agent picker, and the roadmap.

## 0.1.0

- Canonical event model, detached runs, a SQLite event log, SSE with resume, connectors for OpenAI-compatible endpoints, Hermes and Agent Zero, and a single static page.
