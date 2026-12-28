# The Wrangler (management LLM)

In the Tropilla UI and docs the management LLM is called the **Wrangler**, after the madrina, the lead mare that keeps the tropilla together. Config keys, API paths and environment names are unchanged (`manager`, `TROPILLA_MANAGER_KEY`, `/api/manage/...`).

An LLM connection the hub uses for its own housekeeping, separate from the agents you chat with. First use: grouping chats into projects. Later uses are listed below.

## Recommendation

- **Not a connector.** Connectors run chats and stream events. The Wrangler never runs a chat, has no tools and returns a suggestion. It has its own config block (`manager`) and its own interface in `src/core/manager.ts`, so nothing in the connector contract changes.
- **OpenAI-compatible endpoint only.** `baseUrl` (with `/v1`), `model`, `apiKeyEnv`. With an LLM gateway such as LiteLLM, give the hub a **dedicated virtual key**, so its usage is visible and revocable on its own, and pick a small, cheap model rather than the big agent model.
- **Which names the web page accepts:** `TROPILLA_MANAGER_KEY` (and the previous, deprecated `REMUDA_MANAGER_KEY`; a hub that saved that name reads `TROPILLA_MANAGER_KEY` once the old variable is gone), plus the name written as `manager.apiKeyEnv` in `config.json`. A key stored from the form is only sent to the server it was saved for.
- **Key by reference.** The config holds the *name* of an env var (`apiKeyEnv`), never the key, and nothing key-like goes into the SQLite database. Your deployment supplies that env var, the same way it supplies the agent connectors' keys.
- **Off by default.** No `manager` block, or `enabled: false`, means the routes answer 503 and the UI shows no management buttons. Nothing is sent anywhere until the owner turns it on.
- **Data minimisation.** A task gets only what it needs: the chat title and the first few turns, each cut to `maxChars` (default 400), plus project *names*. No tool output, no reasoning, no other chats, no credentials. Say so in the UI next to the switch.
- **Suggestions, not actions.** The model proposes, the user confirms with one click (which uses the existing `PATCH /api/threads/:id`), and every accepted change is undoable the same way. A made-up id from the model counts as "no suggestion". Auto-applying can come later as an opt-in per task, only above a confidence threshold.
- **Background and rate-limited.** Calls are fire-and-forget jobs run one at a time from a small queue with a per-minute cap (`manager.ratePerMin`, default 30) and a timeout, so a burst of new chats cannot flood the gateway or slow the chat path. A failed call is recorded on that chat and shown as failed, never retried in a loop. *Shipped in 0.6.2 for the organize job.*
- **No tool use, no streaming.** Plain `chat/completions`, `temperature: 0`, JSON answer parsed defensively (`parseJsonObject`).

## Where it fits in the code

`src/core/manager.ts` defines `interface Manager` with one method per task and `makeManager(cfg)` for the OpenAI-compatible implementation. A new use is a new method plus a route under `/api/manage/*`; the queue, key handling, truncation and parsing are shared. The hub creates the manager once in `createHub` from `cfg.manager`.

## In the UI (0.6.2)

- **Settings** (gear in the sidebar header): enabled, base URL, model, the *name* of the env var that holds the key (with "is set on the hub" / "is NOT set"), characters sent per message, **Test connection** (tests the form as typed, before saving). Saved settings live in the hub's SQLite `settings` table and override the config file; the key itself is never stored or returned. Names that are not valid env var names (a pasted key, for instance) are rejected.
- **Organize chats** (always in the sidebar under the project list; greyed with an "Enable in Settings" hint while the manager is off): runs a background job over chats without a project and fills a list of suggestions as they arrive, with a progress bar. Each row has Accept (moves the chat) and Dismiss; "Accept all at or above N%" accepts in bulk. Nothing is moved without an accept. Closing the window leaves the job running; reopening shows its current state; Cancel stops it.

API (all need the manager on, else 503): `GET/PUT /api/settings`, `POST /api/manage/test`, `POST /api/manage/jobs {type:'organize'}` (409 while one is running, 400 with no projects), `GET /api/manage/jobs/:id` (`latest` works too), `POST /api/manage/jobs/:id/cancel`, and the single-chat `POST /api/manage/suggest-project`. Jobs live in memory (the last five), so a hub restart forgets them; suggestions are cheap to ask for again.

## Stages

1. **Suggest a project for ungrouped chats.** *Shipped:* the endpoint (0.6.1), settings, the organize job and its modal (0.6.2). Next: a "Suggest" hint on a single chat without a project and a sidebar hint for chats that have a confident suggestion.
2. **Auto-titles and summaries.** A better title once a chat has a few turns (the first message is a poor title), and a one-line summary shown in search results and the sidebar. Stored next to the thread, regenerable.
3. **Search query rewriting.** Turn a natural-language question into an FTS5 query (synonyms, dates), run it, and show both. Also the entry point for searching imported agent history.
4. **Digest.** A daily or weekly "what did my agents do" summary over chats and runs, read-only.

## Open questions

- Which chats count as "ungrouped" when a project is deleted (they go back to "No project")? Suggest only on request at first.
- Per-user keys once accounts exist (phase 2): one management key per hub is fine for a single owner, not for a hosted service.
- Whether the digest should be allowed to read tool output. Default no.

## Auto-organize (0.6.7)

Optional, **off by default**, and only while the Wrangler itself is enabled and ready. These are **preferences, not backend configuration**: a toggle and a confidence threshold (50 to 100 percent, default 90) at the top of the **Organize** view, saved on their own (`PUT /api/settings {auto: {autoOrganize, autoTitle, autoThreshold}}`; a Settings save never touches them, and Settings does not mention them). They stay disabled until the Wrangler works.

- **What it looks at:** chats with no project that nobody has decided for, that were not dismissed, that have at least one assistant reply and have been quiet for a few minutes (a chat with a run in progress is skipped). It asks the same `suggestProject` call as Organize, with the same data minimisation (title and the first turns, cut to the configured length).
- **What it does:** if the answer is an **existing** project with a confidence at or above the threshold, it files the chat there. Everything below the threshold stays for the Organize modal. It **never creates a project**, never touches a chat that already has a project, and never re-sorts a chat the user moved or ungrouped by hand, dismissed in Organize, or undid.
- **Bookkeeping per chat** (SQLite, migrated in place on start): `project_source` (`user`, `auto` or null), `auto_dismissed` and `auto_checked_seq` (the state of the chat when it was last asked about, so an unchanged chat is not asked again, also across restarts). Existing chats start as undecided; chats that already have a project are never candidates. Deleting a project makes the chats the worker filed eligible again; chats the user filed stay decided.
- **Pace and safety:** one background call at a time, spaced by the manager's rate limit capped at 10 a minute, and it waits while an Organize job runs (an Organize job in turn asks for a moment while a background call is in flight). A failing endpoint is counted and backed off exponentially (30 seconds doubling to 15 minutes), not retried hot; a chat that fails three times is skipped until it changes. Switching the toggle off (or disabling the Wrangler) stops the worker and drops the call in flight. On start, the backlog is worked through at the same gentle pace.
- **Visibility and undo:** an auto-sorted chat shows an **auto** marker on its sidebar row and in the chat header. The Organize modal has an **Auto-sorted** list (newest first) with reason, confidence and **Undo**; a short toast with Undo appears when something moves. Undo puts the chat back to No project and marks it dismissed so it is not sorted again; it refuses (409) when the user has moved the chat since. Every automatic move is kept in the `auto_moves` audit table (`GET /api/auto/moves`, `POST /api/auto/moves/:id/undo`).
- **Organize modal ordering:** what still needs a decision is on top, newest processed first, so a new arrival is visible without scrolling; decided, failed and no-suggestion rows sit in a collapsed **Done (n)** group. A sticky header shows the progress bar and `To review: n · Done: m · Failed: k`; rows that arrive while you have scrolled down do not make the list jump, and a "jump to newest" hint appears instead. Dismiss in Organize is remembered by the hub (`PATCH /api/threads/:id {autoDismissed: true}`).

## Auto-title (0.6.8)

Optional, **off by default**: "Rename chats automatically" under Preferences at the top of the Organize view (saved as `autoTitle`, with the other preferences). It runs on the same queue as auto-organize: one model call at a time, the same rate limit and back-off, the same data minimisation (title and first turns, cut to the configured length), and it stops cleanly when switched off.

- **What it renames:** chats nobody has named (not the user, not this worker) that have settled with at least one assistant reply and whose title is a placeholder: empty or generic ("New chat", "hello"), longer than 60 characters or multi-line (a pasted prompt), or just the first words of the first message (cut off, or longer than six words). A short first message that is its own title is left alone, and so is any real title, with no model call at all.
- **The title:** at most 6 words and 60 characters, in the language of the chat, no quotes or markdown (`cleanTitle` enforces it; an unusable answer is dropped).
- **Never overwrites a title the user set:** `titleSource` is `user` (a rename by hand through `PATCH /api/threads/:id {title}`, or applying a suggestion), `auto` or `default` (the first words of the first message). Only `default` chats are ever renamed automatically, and a chat is not asked about again until it changes.
- **Undo and audit:** every automatic rename is logged in the `title_changes` table (`GET /api/auto/titles`). Undo (`POST /api/auto/titles/:id/undo`, from the toast or the chat header's "auto title · undo") restores the previous title and marks it as the user's, so it is not renamed again; it refuses (409) when the chat was renamed since.
- **By hand:** a **Suggest title** button in the chat header (`POST /api/manage/suggest-title`) works whether or not automatic renaming is on. It only suggests: a bar offers Rename or Dismiss, and Rename counts as the user's own rename.

## Project proposals (0.7.3)

Organize only moves chats into projects that exist, so on a fresh install it has nothing to offer. **Propose projects** (Organize tab) asks the Wrangler to group the unsorted chats into new projects.

- **Input:** up to 40 unsorted chats (no project, nobody decided for them, at least one assistant reply), each as its title and first user turns cut to the configured length, plus the existing project names and the names of dismissed proposals. Nothing else is sent.
- **Output:** proposals with a name (2 to 4 words), a one-line description and member chats with a confidence. Unknown ids, a chat in two proposals and members below the confidence threshold (Preferences) are dropped; a proposal with fewer than **three** members is not offered.
- **Nothing is created by a proposal.** **Create** makes the project and files the members that are still unsorted, in one transaction, each logged in the Auto-sorted list (so the audit log and per-chat Undo cover it); **Undo** next to the confirmation reverses the whole proposal and removes the project again if it is empty. **Edit name** changes the name first. **Dismiss** is remembered by member set and by name, and the dismissed names are passed to the model so it does not suggest them again.
- With no projects at all, Organize opens on the proposals (when there are three or more unsorted chats). Auto-organize never creates projects.
- API: `GET/POST /api/manage/proposals`, `POST /api/manage/proposals/:id/accept|dismiss|undo`. One proposal call at a time; it waits for an Organize job or automatic sorting.
- **Later:** a sidebar nudge once many chats are ungrouped, and merge, rename and split proposals for existing projects.
