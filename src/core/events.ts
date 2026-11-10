// SPDX-License-Identifier: Apache-2.0
// Canonical event model. A deliberate subset of the AG-UI vocabulary
// (https://docs.ag-ui.com/concepts/events) so connectors, stored history and the
// web UI share one language. Unknown native events go out as RAW, never dropped.

export type HubEventBody =
  | { type: 'RUN_STARTED' }
  | { type: 'RUN_FINISHED' }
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

export type AnyStoredEvent = StoredEvent | UserMessageEvent;
