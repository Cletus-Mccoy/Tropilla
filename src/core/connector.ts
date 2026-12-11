// SPDX-License-Identifier: Apache-2.0
import type { HubEventBody } from './events.ts';

export type ChatTurn = { role: 'user' | 'assistant'; text: string };

/** The agent's own record of a conversation, for read-through sync: `exists` is false when the agent has no such session any more. */
export type AgentTranscript = { exists: boolean; /** Set when the session exists but cannot be read from here (for example owned by another surface); nothing is imported and the reason is shown. */ unavailable?: string; turns: { role: 'user' | 'assistant'; text: string; /** ms since the epoch, when the agent says */ ts?: number }[] };

export type RunInput = {
  threadId: string;
  runId: string;
  /** The new user message. */
  message: string;
  /** Prior turns, oldest first. Empty when the agent keeps its own session. */
  history: ChatTurn[];
  signal: AbortSignal;
  /** The user the run is for. The hub always sets it ("owner" until there are accounts); connectors ask `ctx.secret(name, userId)` for that user's key. */
  userId?: string;
  /** The choices made for this chat (the connector's `chatConfig`), only the ones that were set. The hub stores and checks them; what they mean is up to the connector. */
  chatOptions?: Record<string, unknown>;
};

/**
 * A connector adapts one agent's native API to hub events.
 * Contract: yield events until the run ends; throw to signal failure (the hub
 * turns it into RUN_ERROR). Do not yield RUN_STARTED/RUN_FINISHED; the hub does.
 * Anything you cannot map goes out as RAW so nothing is silently lost.
 */
/** What the agent itself says about the conversation right now. `working` is undefined when the agent cannot tell. */
export type AgentState = { working?: boolean; detail?: string };

export interface Connector {
  /** Is the agent busy with this conversation (from its own API, not from the hub's bookkeeping)? Lets the hub close a run the agent already finished. */
  state?(threadId: string, signal?: AbortSignal): Promise<AgentState>;
  run(input: RunInput): AsyncIterable<HubEventBody>;
  /**
   * Tell the agent itself to stop. The hub aborts the request first, but an agent that keeps its own
   * session (Agent Zero) carries on working after a disconnect unless it is told. Best effort.
   */
  stop?(threadId: string): Promise<void>;
  /**
   * Poke an agent that looks stuck, using its native mechanism. Without it the hub falls back to
   * stopping the run and sending "continue".
   */
  nudge?(threadId: string): Promise<void>;
  /**
   * Read the conversation back from an agent that keeps its own session (history: "none"), so messages typed or produced directly
   * in the agent can be shown in the hub. Optional: connectors where the hub resends the history have nothing to read back.
   */
  transcript?(threadId: string, signal?: AbortSignal): Promise<AgentTranscript>;
  /**
   * The values a field of `chatConfig` offers when only the agent knows them (the models it serves, its presets). `undefined`: the field is
   * as the schema declares it. An empty list: nothing to choose, so the page shows no control. Throw when the agent cannot be asked.
   */
  chatChoices?(field: string, signal?: AbortSignal): Promise<(string | number)[] | undefined>;
  /** Release long-lived resources (a WebSocket) when the hub shuts down. */
  close?(): void;
}

export type AgentConfig = {
  id: string;
  name?: string;
  /** The avatar colour: a palette name or a hex colour; a user's own choice (Settings) overrides it. */
  color?: string;
  /** Whether the agent starts switched on (default true). A switch from the page overrides it (docs/AGENT-LIFECYCLE-DESIGN.md). */
  enabled?: boolean;
  /** Connector type, e.g. "openai-compat". */
  type: string;
  /** "full" resends history every turn; "none" relies on the agent's own session. */
  history?: 'full' | 'none';
  /** Connector-specific options. Secrets: use "<field>Env" to name an env var. */
  options: Record<string, unknown>;
};

export type ConnectorFactory = (agent: AgentConfig) => Connector;
