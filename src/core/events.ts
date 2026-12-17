// SPDX-License-Identifier: Apache-2.0
// Canonical event model. A deliberate subset of the AG-UI vocabulary
// (https://docs.ag-ui.com/concepts/events) so connectors, stored history and the
// web UI share one language. Unknown native events go out as RAW, never dropped.

export type HubEventBody =
  | { type: 'RUN_STARTED' }
  /** `context`: how full the agent's context window is after this run, when the connector reported it (see ContextFill). */
  | { type: 'RUN_FINISHED'; context?: ContextFill }
  | { type: 'RUN_ERROR'; message: string }
  | { type: 'STEP_STARTED'; name: string }
  | { type: 'STEP_FINISHED'; name: string }
  | { type: 'TEXT_MESSAGE_START'; messageId: string; role: 'assistant' }
  | { type: 'TEXT_MESSAGE_CONTENT'; messageId: string; delta: string }
  | { type: 'TEXT_MESSAGE_END'; messageId: string }
  /** Replaces the whole text of a message. For sources that revise earlier text (partial-JSON streams). */
  | { type: 'TEXT_MESSAGE_SNAPSHOT'; messageId: string; text: string }
  | { type: 'REASONING_CONTENT'; messageId: string; delta: string }
  | { type: 'TOOL_CALL_START'; toolCallId: string; name: string }
  | { type: 'TOOL_CALL_ARGS'; toolCallId: string; delta: string }
  | { type: 'TOOL_CALL_END'; toolCallId: string }
  | { type: 'TOOL_CALL_RESULT'; toolCallId: string; content: string }
  | { type: 'ACTIVITY'; activity: string; detail?: unknown }
  | { type: 'CUSTOM'; name: string; value: unknown }
  | { type: 'RAW'; source: string; data: unknown };

/**
 * How much of the agent's context window the conversation uses: `used` is the prompt size of the run's latest model call (the best measure
 * of what the next turn starts from), `max` the window when the agent config (`contextWindow`) or the connector says it. Tokens.
 */
export type ContextFill = { used: number; max?: number };

/** Stored by the hub, never produced by connectors. */
export type StoredEvent = HubEventBody & {
  seq: number;
  threadId: string;
  runId: string;
  ts: number;
  /** Read back from the agent's own session (it was typed or produced there), not produced through this hub. */
  fromAgent?: boolean;
};

/** Written by the hub when the user sends a message. */
export type UserMessageEvent = {
  type: 'USER_MESSAGE';
  text: string;
  seq: number;
  threadId: string;
  runId: string;
  ts: number;
  fromAgent?: boolean;
};

/** A message the user sent while a reply was still running in that chat: it waits in the chat's queue and goes out when the run ends. */
export type QueuedMessage = { id: string; text: string; createdAt: number };

/** Why a chat's queue is paused: the user pressed Stop, or the last run failed. A paused queue sends nothing until the user resumes it. */
export type QueuePause = 'stopped' | 'error';

/**
 * Written by the hub for the chat's message queue, never by connectors. `MESSAGE_QUEUED` adds one message at the end;
 * `QUEUE_CHANGED` carries the whole queue after an edit, a removal, a message leaving it to be sent, a pause or a resume, and `paused`
 * while it is paused. The latest of them is the queue.
 */
export type QueueEvent = ({ type: 'MESSAGE_QUEUED'; message: QueuedMessage } | { type: 'QUEUE_CHANGED'; queue: QueuedMessage[]; paused?: QueuePause }) & {
  seq: number;
  threadId: string;
  runId: string;
  ts: number;
  fromAgent?: boolean;
};

export type AnyStoredEvent = StoredEvent | UserMessageEvent | QueueEvent;
