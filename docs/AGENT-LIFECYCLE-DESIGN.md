# Agent lifecycle: declared and managed agents, toggles, lazy connectors

Status: approved design (card 28). Built in the first PR: the enabled state with its switch, lazy loading of the built-ins and failure isolation, which is the whole of declared mode. Managed mode (adding and removing agents from the UI) follows.

## Goal

Tropilla runs only what is configured, and an agent can be switched on or off at runtime. The rule is that **the deployer declares, and the UI operates inside that**:

- **Declared mode.** The config file lists the agents. A deployer who keeps the config in version control owns the list there; the UI can switch agents on and off but cannot add or remove them.
- **Managed mode.** The config file has no `agents` key, so the UI adds and removes agents. This is for a plain `docker run` without a config file.

Both modes must work for many setups: a laptop, one container behind a proxy, or a fleet deployed from a repository.

## Today

- All built-in connector modules are imported at start (`src/connectors/index.ts`), whatever is configured.
- One connector instance is built per configured agent at start (`src/server/index.ts`, `connectors`). An unknown type stops the hub: `agent X: unknown connector type`.
- The agent list comes only from the config file (`HubConfig.agents`). Without an `agents` key the demo agent is used (`src/core/config.ts`).
- The UI edits an existing agent's options (`PUT /api/agents/:id/settings`), which rebuilds that one connector and closes the old one. There is no add, remove, enable or disable.
- Out-of-tree connectors come from `plugins` (imported at start) or `connectorsDir` (manifests read and modules imported at start; a broken one is skipped).

## Design

### Modes

The mode follows from the config file and is shown in Settings:

| Config file | Mode | Who owns the list | UI can |
|---|---|---|---|
| `agents: [...]` present | declared | the config file | toggle on and off, edit options (overlay, as today) |
| no `agents` key, or no config | managed | the database | add, remove, toggle, edit |

There is no switch between the modes at runtime: changing the mode means changing the config file and restarting. When a declared config is removed, the agents stored in managed mode (if any) come back. A config that lists agents never deletes stored ones.

In managed mode a fresh install with no stored agents gets the demo agent once, as today, and the user can remove it.

### Enabled state

- Every agent has `enabled` (default `true`). In declared mode the config entry may set `"enabled": false` as the starting value.
- A UI toggle is stored as a setting (`agent.<id>.enabled`) and wins over the config value, like the option overlay. **Reset to config** removes the stored value.
- Turning an agent **off**:
  - stops an active run on its chats (the existing stop path, after a confirmation in the UI);
  - closes its connector (`close`) and drops the instance;
  - hides it from the agent picker. Its chats stay readable, and the composer says the agent is off. Queued messages (when the queue lands) stay queued and are not sent.
- Turning an agent **on** loads its connector module if needed, builds the instance and makes it available. Queued messages are sent in order.

### Lazy connector loading

- The built-in registry becomes a map of loaders, `type -> () => Promise<ConnectorFactory>`, so a module is imported the first time an enabled agent needs it. The schemas and capability lists stay static, because Settings needs them without loading code.
- `connectorsDir` and `plugins` stay as they are: the deployer declares them, and their modules are imported at start, so a broken one is reported in Settings at once. Only the built-ins load lazily.
- Loading is cached per type. A failed import is reported per type and retried on the next enable, not on every request.

### Failure isolation

Nothing about one agent can stop the hub:

- An agent whose type is unknown, whose module fails to load, or whose factory throws on its options gets the state `error` with a short redacted message. It shows in Settings and in the picker as unavailable. The hub starts and the other agents work.
- `GET /api/agents` and `GET /api/connectors` report `state: on | off | error` and `error` (the message) per agent.
- An `error` agent can be fixed (options, secrets) and switched on again without a restart.

### Managed mode: adding and removing

- `POST /api/agents {id, name, type, options}`: `type` must be a built-in or a loaded connector. Options are checked against the connector's schema (`checkOptions`), and secret fields go through the existing encrypted secret store, never into the agent row.
- `DELETE /api/agents/:id`: stops and closes it, removes the row and its stored secrets. Its chats are kept and shown as belonging to a removed agent (read-only). Deleting chats stays a separate action.
- Stored in a table `agents (id, name, type, options_json, enabled, created_at, updated_at)`. Secrets stay in the secret store under `agent.<id>.<field>`.
- In declared mode both routes answer `409 agents are declared in the config file`.

### API summary

| Route | Declared | Managed |
|---|---|---|
| `GET /api/agents` | list with `enabled`, `state`, `error`, `source: config` | same, `source: ui` |
| `PUT /api/agents/:id/enabled {enabled}` | yes | yes |
| `DELETE /api/agents/:id/enabled` (reset to config) | yes | no (404) |
| `POST /api/agents`, `DELETE /api/agents/:id` | 409 | yes |
| `PUT /api/agents/:id/settings` | as today | as today |

All changing routes are audited by name, never by value (the existing `audit`).

### UI

- Settings, Agents: one card per agent with a switch, the state (on, off, error with its message), and, in managed mode, **Add agent** (pick a connector type, then the schema form) and **Remove**.
- In declared mode a note says the list comes from the config file.
- The picker only offers agents that are on. A chat of an agent that is off or in error shows that state above the composer.

### Runners (cards 26 and 27)

This design only reserves the seam. A connector that needs a runner (the cli presets) will declare it in its manifest. When a runner manager is configured, switching the agent on asks the manager to create that agent's runner, and switching it off removes it. Without a manager the agent keeps using a runner URL and token from its options, as today. The manager, its socket proxy and the image allow list are card 27.

## Compatibility

- A config that lists agents behaves as today, plus the switches.
- A config without `agents` behaves as today (demo agent) until the user adds an agent.
- An unknown connector type no longer stops the hub. A deployer relying on that failing loudly sees the error state in Settings and in the log at start.

## Tests

- Mode detection, and that declared mode refuses add and remove.
- Toggle off: stops an active run, closes the connector, keeps the chats. Toggle on: rebuilds, and loads the module once.
- Lazy loading: no built-in module is imported for a type no enabled agent uses (an import counter through the registry's loaders).
- Failure isolation: unknown type, throwing factory, failing import, with the hub still serving the other agents.
- Managed add and remove with secrets: the secret stays encrypted and is removed with the agent.

## Not in this card

- The runner manager and per-agent runner containers (cards 27 and 26).
- Per-chat options and the message queue (issue 2).
- Multi-user roles: the switches are for whoever is signed in, as all settings are today.

## Decisions

1. A declared config cannot lock an agent against the UI switch (no `toggle: false`), at least for now.
2. Removing an agent in managed mode keeps its chats; deleting chats stays a separate action.
