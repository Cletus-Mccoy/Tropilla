# The runner: command-line agents without running them in the hub

Status: **built in 0.13.0** (Codex, Qwen Code and OpenCode as presets; **off unless you start it**). Design background: [CONNECTORS-DESIGN.md](CONNECTORS-DESIGN.md), section 8.

The hub never starts a process. A command-line coding agent reads files, writes files and runs shell commands, so it runs in a separate **runner** container, and the hub talks to that over an authenticated HTTP call. Remove the runner and the hub loses nothing but those agents.

```
browser ── hub (read-only container, no CLIs) ── HTTP + token ──> runner (own container, only /workspaces writable)
                                                                    └─ codex | qwen | opencode  ──>  your model gateway (OpenAI-compatible)
```

## What works with which model

All three agents talk to **any OpenAI-compatible gateway** (a LiteLLM proxy, vLLM, OpenRouter), so you can test and use them **without a vendor subscription**: point `gatewayUrl` at your gateway and `model` at a model it serves. Nothing in the hub or the runner calls OpenAI, Alibaba or anyone else; what you are billed for is whatever sits behind your gateway.

| Agent | Preset | What the gateway must offer | Session resume | Output the hub reads |
| --- | --- | --- | --- | --- |
| Codex CLI | `codex` | **`/v1/responses`** (Codex dropped `wire_api = "chat"`; a gateway without the Responses API does not work) | `codex exec resume <thread>` | `codex exec --json`: tool calls with output, whole messages, token usage |
| Qwen Code | `qwen-code` | `/v1/chat/completions` with streaming and tool calls | `--resume <session>` | `--output-format stream-json --include-partial-messages`: streamed text, tool calls and results, usage |
| OpenCode | `opencode` | `/v1/chat/completions` (through its bundled OpenAI-compatible provider; no network at run time) | `-s <session>` | `run --format json`: tool parts with input and output, whole text parts, tokens |

How well an agent works depends on the model: coding agents lean hard on tool calling, and small or free models often call tools badly, loop, or ignore the tool format. The connector shows exactly what the agent did, so you can see that. Try the agent you want against the model you want before relying on it.

## The flow of one run

1. The hub's `cli` connector sends `POST /v1/runs` with a **preset name**, the prompt, the model, the gateway URL and the gateway key, and who the run is for (`workspace.user`, `workspace.project`). **It never sends a command or arguments.**
2. The runner checks the token and the request, makes the working directory `/workspaces/<user>/<project>` (names are limited to letters, digits, `.`, `-`, `_`; no slashes, no leading dot), builds the argument list itself and starts the CLI **without a shell**, in its own process group.
3. It streams what the CLI prints as NDJSON frames (`out` and `err` lines, then `exit` with the reason), and the hub turns the CLI's own JSON events into the chat: text, a card per tool call with its output, usage.
4. Stop (or closing the connection) kills the CLI's **process group**. A program the agent deliberately detached into its own session (`setsid`) is not in that group and keeps running until the container restarts.

The agent keeps a session per chat where the CLI supports it: the runner keeps each CLI's home (its config and its session store) in the volume at `/workspaces/.state/<user>/<project>/<preset>`, outside the working directory, and the connector passes the session id back on the next turn. If the hub restarts it forgets the ids (they are kept in memory), and the next turn starts a fresh agent session with the earlier turns put in front of the message.

## What the runner enforces

- **What the container is for:** it is the only boundary. Treat everything inside it, `RUNNER_TOKEN` included, as readable and changeable by the agents. Use a `RUNNER_TOKEN` that is used nowhere else (not the hub's access token), a gateway key of its own with a spending limit, and keep the runner off networks with things the agents must not reach.
- **Token:** everything but `/healthz` needs `Authorization: Bearer <RUNNER_TOKEN>`; it refuses to start with a token shorter than 16 characters.
- **No arbitrary commands:** only the presets listed in `RUNNER_PRESETS` (default: all three), only with argument lists the runner builds.
- **Environment allow-list:** the CLI gets `PATH`, `HOME` (its state directory), `TMPDIR` (a per-run directory), `LANG`, `TERM`, `NO_COLOR`, `CI`, the preset's own settings and the gateway key for that run. **Nothing else of the runner's environment** is passed to it. That is not a secrecy boundary: the CLI runs as the same user as the runner, so an agent can read `RUNNER_TOKEN` (and likely the key of a run going on at the same time) from `/proc`. The key is never written to disk (OpenCode's config refers to it as `{env:...}`).
- **Gateway allow-list:** with `RUNNER_ALLOWED_BASE_URLS` set (comma-separated base URLs), a run may only point the agent at those endpoints: the same scheme, host and port, at or below the path. It limits what the hub can ask for, not what a command the agent runs can reach on the network.
- **Limits:** `RUNNER_MAX_SECONDS` per run (900), `RUNNER_IDLE_SECONDS` without any output (180: an agent waiting on an unreachable gateway is silent), `RUNNER_MAX_OUTPUT_BYTES` (8 MiB), a line length cap, `RUNNER_MAX_CONCURRENT` runs (2; the next gets 429). The compose file adds a process, memory and CPU limit.
- **Secrets stay out of what is relayed:** the gateway key is blanked from every line the runner passes back, and the connector blanks it again (and the runner token) from every error.
- **Cleanup:** the per-run temp directory is deleted, and anything left in the process group is killed, when the run ends. The CLI's home and the workspaces are kept, so files an agent wrote there (including CLI configuration) are seen by later runs of the same project.

What it does **not** do, so you know: the agents run shell commands as the `runner` user inside the container with network access (to reach the gateway). A runaway or hostile model can read everything in the workspace volume, use the container's network, and spend your gateway key. So: give the runner its own gateway key with a spending limit, keep it off networks that hold things you care about, and put only code you can afford to lose in the workspaces. Egress filtering to the gateway only is up to your network setup (the compose file does not do it).

## Permissions

The agent option `permissions` (`options.permissions` in the config) is one setting across agents:

| Value | Meaning |
| --- | --- |
| `readonly` | the agent may read the workspace, not change it and not run commands (Codex `read-only`, Qwen Code `plan`, OpenCode `deny` for shell and edits) |
| `workspace` (default) | it may edit files and run commands. Codex adds its own `workspace-write` sandbox; Qwen Code runs in `yolo` mode and OpenCode allows shell and edits, because **in headless mode they cannot ask**, so the container is the boundary |
| `full` | like `workspace`, with Codex's own sandbox switched off (for container setups that cannot start it) |

There are no approval prompts yet: a headless agent cannot ask, and none of the three emits an approval event in the modes used here. If a future version does, the connector declares the `approvals` capability and the chat will show the prompt.

## Setting it up

1. Start the runner next to the hub: `docker compose --profile runner up -d --build` with `RUNNER_TOKEN` (and ideally `RUNNER_ALLOWED_BASE_URLS`) in `.env` (see `docker-compose.example.yml`). It publishes no port; the hub reaches it at `http://runner:8790`. The hub refuses private addresses by default, so allow just this one with `"allowedHosts": ["runner"]` in `config.json` (not `TROPILLA_ALLOW_PRIVATE_URLS=1`, which opens everything private).
2. Add an agent in `config.json`:

```json
{
  "id": "codex", "name": "Codex", "type": "cli",
  "options": {
    "runnerUrl": "http://runner:8790", "runnerTokenEnv": "RUNNER_TOKEN",
    "preset": "codex", "model": "chat",
    "gatewayUrl": "http://litellm:4000/v1", "apiKeyEnv": "GATEWAY_KEY",
    "project": "default", "options": { "permissions": "workspace" }
  }
}
```

   The same fields are in Settings → Connectors → Settings, with the two secrets write-only.
3. Send it a message such as "create hello.txt with the word hi and show me it". The tool cards show the commands and their output.

`GET /api/connectors` shows the agent, and the check that the agent is reachable calls the runner's `/healthz`.

## Managed runners: one per agent, started for you

With Docker you can leave runners to the **runner manager** (design: docs/RUNNER-MANAGER-DESIGN.md). Each command-line agent then gets a runner container of its own, started when the agent is switched on and removed when it is switched off. An agent never shares a container, a token or a workspace with another agent, so one agent cannot read another's gateway key. With no command-line agents on, no runner runs.

The hub never gets Docker. It asks the manager for "a runner for agent X with preset P" and gets back an address and a token, which it stores encrypted. The manager builds every container itself from one fixed template, with the same hardening as the compose runner: read-only root, no capabilities, `no-new-privileges`, process, memory and CPU limits, a tmpfs `/tmp`, and one named volume (`/workspaces`) as its only writable storage. A request cannot name an image, a mount, a flag or a command. The manager reaches Docker only through a socket proxy that passes the containers, images and volumes sections and refuses the rest (exec, build, networks, swarm, system).

1. `docker compose --profile managed-runners up -d` (see `docker-compose.example.yml`), with these in `.env`:
   - `RUNNER_MANAGER_TOKEN`: 16+ random characters; the hub and the manager both read it;
   - `RUNNER_ALLOWED_BASE_URLS`: the model gateway the agents may use, passed to every runner.
2. Add `"runnerManager": { "url": "http://runner-manager:8791" }` to `config.json` (`tokenEnv` names another variable than `RUNNER_MANAGER_TOKEN` if you need to).
3. Add a `cli` agent with a preset, a model and a gateway, and no runner address. With a runner manager configured that means a managed runner. Set `"runner": "managed"` to say so explicitly, or `"runner": "manual"` to keep a runner of your own.

| Event | What happens |
|---|---|
| Agent switched on | the manager pulls the image if needed, creates and starts `tropilla-runner-<agent>`, waits for its `/healthz`; the agent is on |
| Agent switched off | its runner container is removed; its workspace volume `tropilla-ws-<agent>` is **kept** |
| Agent removed (managed mode) | its runner, its workspace volume and its stored runner token are removed |
| Preset or limits changed | the runner is recreated; a new model or gateway needs no new container |
| Hub restarts | it asks again for every agent that is on; a healthy runner is kept |
| Manager not reachable | the agent is in the error state with the reason, and the hub tries again every 30 seconds |
| Manager restarts | the hub asks again for every managed agent that is on every 2 minutes, so their runners stay; runners no hub asks for within 10 minutes (`RUNNER_MANAGER_ORPHAN_GRACE_SECONDS`) are removed; volumes stay |
| A runner is gone while its agent is on | the next heartbeat (within 2 minutes) starts a new one and the agent uses it |

**Images.** A release image of the hub carries `runner-images.json`: every preset maps to that release's runner image, pinned by digest. The manager starts nothing else. You can add or override entries with `RUNNER_MANAGER_IMAGES` in the manager's environment, for example for a third-party runner image: `{"<preset>": "<repository>@sha256:<digest>"}`. A tag without a digest is refused. A hub built from source has no list, so set `RUNNER_MANAGER_IMAGES` there. The list is the manager's own setting, never the hub's: a compromised hub cannot widen it.

**Limits.** `RUNNER_MANAGER_MAX_MEMORY` (2g), `RUNNER_MANAGER_MAX_CPUS` (2) and `RUNNER_MANAGER_MAX_PIDS` (512) set every runner's limits; a request can only lower them. `RUNNER_MAX_CONCURRENT` (2) is passed to each runner.

**Other settings:**
- `RUNNER_MANAGER_NETWORK` (`tropilla-runners`): the network the hub, the manager and the runners share. The runners need it to reach the gateway as well, so it is not an internal network. Limiting what they reach beyond the gateway is your network's job.
- `RUNNER_MANAGER_INSTANCE` (`default`): the `tropilla.manager` label on the containers it owns. Containers without its label are never touched.
- `DOCKER_HOST` (`tcp://docker-proxy:2375`).

**What the socket proxy does not do.** It filters by API section only. Within `/containers` it passes any call, and it cannot look inside a create request. A compromised manager could therefore create a container with the host's root mounted. Starting a command in an existing container (exec) and building images stay refused. Keep the manager's token as secret as the hub's.

Without Docker (Kubernetes, Podman without a Docker-compatible socket, a managed platform), skip the manager and start runners yourself as in "Setting it up".

## Verified against

The presets and parsers were written against real captures, not documentation: **Codex 0.167.1**, **Qwen Code 0.27.2** and **OpenCode 1.19.5**, each run headless against a mock OpenAI-compatible gateway that answered one shell tool call and then text (the mock speaks both `/v1/responses` and `/v1/chat/completions`). The captured streams are `fixtures/cli-*.jsonl` (paths and ids replaced), including a dead-gateway run for Codex and Qwen Code. Pinned versions are in `Dockerfile.runner`; these CLIs change fast, so a version bump means re-running a capture and the parser tests.

Things the captures taught, which the code handles:

- **Codex** with an unreachable gateway prints `Reconnecting...` errors forever; the connector counts them and cancels the run with a clear message after four. Codex also prints a harmless notice that it has no metadata for a non-OpenAI model name; it shows as activity, not as an error.
- **Qwen Code** reports a connection failure as an assistant message starting `[API Error:` plus a final result with `is_error`; the message is not shown as an answer and the result becomes the error. Its positional prompt does not survive `--`, so the prompt goes as `--prompt=...`.
- **OpenCode** with an unreachable gateway prints nothing at all and retries; the runner's idle limit is what ends it, and the connector says so.
- **Not tested with a live model:** real tool-calling quality of free or small models through a real gateway. That needs your gateway; see "What works with which model".

## Live results (2026-11-11)

Run through a LiteLLM gateway with the hub and the runner in separate containers (Tropilla 0.13.0), a local vLLM chat model (`chat`) and free OpenRouter models (`free-chat`):

| Agent | One-word answer | Shell tool call | Second turn (resume) | Stop |
| --- | --- | --- | --- | --- |
| Qwen Code 0.27.2 | works (about 32 s, 12,700 prompt tokens) | works (`run_shell_command`, output in the chat) | works | works |
| OpenCode 1.19.5 | works (about 44 s) | works (`bash`, output in the chat) | works (about 9 s) | works |
| Codex 0.167.1 | works on `free-chat` (about 3 s), when the free tier answers | not verified | not verified | not verified |

- **Codex needs a gateway model that accepts the `developer` role.** Codex sends its instructions as a `developer` message. A local model served by vLLM with the Qwen chat template answers `400 Unexpected message role`, so every run fails at once. Use a model whose provider takes the OpenAI roles, or give the model's chat template a mapping from `developer` to `system`. The connector cannot change what Codex sends.
- **Free models are limited by their provider:** the free OpenRouter tier answered `429 Too Many Requests` most of the time, which Codex retries and then gives up on ("exceeded retry limit"). That is the provider's quota, not the runner.
- **These agents carry a big fixed prompt:** about 12,700 prompt tokens for a one-word answer (Qwen Code) and 14,300 for a shell call (OpenCode). On a model with a small context or a slow prefill the first answer takes tens of seconds.
- Usage appears as one `usage` event per run (prompt and completion tokens).

## Not built yet

ACP (one connector for many agents), Claude Code as a CLI agent (Claude works today through the Messages API connector with your own key), approvals, per-user containers (every user of an agent shares that agent's runner and workspace volume, separated by directory only), egress filtering, and starting the agent in a user-chosen repository.

## Licences

The runner code is Apache-2.0 like the rest of the repository and has no dependencies. `Dockerfile.runner` installs three third-party programs into the image: **Codex CLI** (Apache-2.0), **Qwen Code** (Apache-2.0, per its LICENSE file) and **OpenCode** (MIT), plus git, ripgrep and bubblewrap from Debian (their own licences). They are not part of the hub image or of this repository's dependency report. Using Codex with your own gateway does not use OpenAI's service; check each vendor's terms for anything you point them at.

## Claude Code

Preset `claude-code`: Claude Code in its own runner. `RUNNER_PRESETS=claude-code` is required and nothing else may be listed next to it
(the runner refuses to start), because an agent with a shell in the same container could read its credential. It is not part of the
default presets. Start it with `docker compose --profile claude up -d --build`.

- **Permissions:** `readonly` (default: read and search files in the workspace) or `none` (no tools). `workspace` and `full` are refused.
- **Gateway URL:** `https://api.anthropic.com`, or a gateway that speaks the Anthropic Messages API (API keys only).
- **API key:** an Anthropic API key from the Console. This is the supported way.
- **Your own subscription:** the field also accepts the token printed by `claude setup-token`; it is passed to the unmodified Claude Code
  binary and only ever sent to `https://api.anthropic.com`. Use it only for your own account on your own server, never for other users.
  Anthropic's terms do not let a product offer subscription sign-in or route requests through other people's plans; read the current
  terms and decide for yourself.
- The credential is in the environment of the run. Reading `/proc` is denied to the file tools, but treat the container as able to see it.

Add the agent with `"runnerUrl": "http://runner-claude:8790"`, `"preset": "claude-code"`, `"model": "sonnet"`,
`"gatewayUrl": "https://api.anthropic.com"`, and allow the host `runner-claude`.
