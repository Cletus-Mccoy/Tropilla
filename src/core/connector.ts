// SPDX-License-Identifier: Apache-2.0
import type { HubEventBody } from './events.ts';

export type ChatTurn = { role: 'user' | 'assistant'; text: string };

/** The agent's own record of a conversation, for read-through sync: `exists` is false when the agent has no such session any more. */
export type AgentTranscript = { exists: boolean; /** Set when the session exists but cannot be read from here (for example owned by another surface); nothing is imported and the reason is shown. */ unavailable?: string; turns: { role: 'user' | 'assistant'; text: string; /** ms since the epoch, when the agent says */ ts?: number }[] };

/** One sub-agent (a child context or session) that the agent of a thread started (docs/SUBAGENTS-RESEARCH.md). */
export type SubAgent = { /** The agent's own id for the child: what `subagentTranscript` takes. */ id: string; label?: string; running?: boolean; /** ms since the epoch */ startedAt?: number };

/** A line of a sub-agent transcript: a canonical event, or the message the child was given (its user turn). */
export type SubAgentEvent = HubEventBody | { type: 'USER_MESSAGE'; text: string };

/**
 * A sub-agent's own record, read from the agent on demand. Nothing of it is stored in the hub's event log: it shows what the agent
 * still holds right now. `exists` is false when the agent no longer has the child; `unavailable` says why it cannot be read from here.
 */
export type SubAgentTranscript = { exists: boolean; unavailable?: string; running?: boolean; label?: string; events: SubAgentEvent[] };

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
 * An agent that is too busy to start the run (for example a runner at its limit) throws AgentBusyError before
 * yielding anything: the hub then waits and tries again instead of failing the run.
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
   * The sub-agents the agent started for this conversation (capability `subagents`, optional even then): lets the page pick one when the
   * spawn row in the log does not name its child. The hub also uses it to check that a child it is asked for belongs to the thread.
   */
  subagents?(threadId: string, signal?: AbortSignal): Promise<SubAgent[]>;
  /**
   * Read one sub-agent's transcript on demand (capability `subagents`). Read-only: never starts or changes anything in the agent.
   * `childId` comes from `subagents()` or from the spawn tool call's stored result (OpenClaw's `childSessionKey`).
   */
  subagentTranscript?(threadId: string, childId: string, signal?: AbortSignal): Promise<SubAgentTranscript>;
  /**
   * The model's context window as read from the agent's model server or gateway (card 41, docs/STATS.md "Context fill"), for the chat's context
   * meter. Must not wait: return what is known now (undefined when nothing is) and look it up in the background when nothing fresh is known
   * (`detectedWindow` in src/core/context-window.ts does both). The hub asks when a run starts and again when it finishes. A window the
   * connector reports itself (`context_window` on its usage event) and the agent's `contextWindow` setting both win over this one.
   */
  contextWindow?(): number | undefined;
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
  /** The model's context window in tokens, for the context meter of a chat. Overrides what the connector reports; without either the meter shows used tokens only. */
  contextWindow?: number;
  /** Connector-specific options. Secrets: use "<field>Env" to name an env var. */
  options: Record<string, unknown>;
};

export type ConnectorFactory = (agent: AgentConfig) => Connector;

/**
 * Thrown by a connector, before it yields any event, when the agent cannot take the run right now (for example HTTP 429 from a runner
 * at its concurrency limit). The hub keeps the run waiting and retries with backoff (or after `retryAfterMs`) until it starts or the
 * user stops it; the message is never dropped or marked failed. Any other error stays a normal run error.
 */
export class AgentBusyError extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(message = 'the agent is busy', retryAfterMs?: number) {
    super(message);
    this.name = 'AgentBusyError';
    this.retryAfterMs = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : undefined;
  }
}
