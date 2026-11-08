import type { HubEventBody } from './events.ts';

export type ChatTurn = { role: 'user' | 'assistant'; text: string };

export type RunInput = {
  threadId: string;
  runId: string;
  /** The new user message. */
  message: string;
  /** Prior turns, oldest first. Empty when the agent keeps its own session. */
  history: ChatTurn[];
  signal: AbortSignal;
};

/**
 * A connector adapts one agent's native API to hub events.
 * Contract: yield events until the run ends; throw to signal failure (the hub
 * turns it into RUN_ERROR). Do not yield RUN_STARTED/RUN_FINISHED; the hub does.
 * Anything you cannot map goes out as RAW so nothing is silently lost.
 */
export interface Connector {
  run(input: RunInput): AsyncIterable<HubEventBody>;
}

export type AgentConfig = {
  id: string;
  name?: string;
  /** Connector type, e.g. "openai-compat". */
  type: string;
  /** "full" resends history every turn; "none" relies on the agent's own session. */
  history?: 'full' | 'none';
  /** Connector-specific options. Secrets: use "<field>Env" to name an env var. */
  options: Record<string, unknown>;
};

export type ConnectorFactory = (agent: AgentConfig) => Connector;
