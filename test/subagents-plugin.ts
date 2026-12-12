// SPDX-License-Identifier: Apache-2.0
import type { ConnectorFactory, RunInput } from '../src/core/connector.ts';
import type { HubEventBody } from '../src/core/events.ts';

/** What the hub asked of the fake agents, so tests can check that a child of another chat is never read. */
export const reads: string[] = [];

async function* spawn(input: RunInput): AsyncGenerator<HubEventBody> {
  yield { type: 'TOOL_CALL_START', toolCallId: `${input.runId}-t`, name: 'sessions_spawn' };
  yield { type: 'TOOL_CALL_RESULT', toolCallId: `${input.runId}-t`, content: '{"status":"accepted","childSessionKey":"agent:main:subagent:abc","runId":"r1"}' };
  yield { type: 'TOOL_CALL_END', toolCallId: `${input.runId}-t` };
}

/** Agent Zero's shape: one subagent row whose result is the child's answer and does not name the child. */
async function* subordinate(input: RunInput): AsyncGenerator<HubEventBody> {
  yield { type: 'TOOL_CALL_START', toolCallId: `${input.runId}-s`, name: 'Calling Subordinate Agent' };
  yield { type: 'TOOL_CALL_RESULT', toolCallId: `${input.runId}-s`, content: 'The release was on 2 November.' };
  yield { type: 'TOOL_CALL_END', toolCallId: `${input.runId}-s` };
  yield { type: 'TEXT_MESSAGE_START', messageId: `${input.runId}-m`, role: 'assistant' };
  yield { type: 'TEXT_MESSAGE_CONTENT', messageId: `${input.runId}-m`, delta: 'Done.' };
  yield { type: 'TEXT_MESSAGE_END', messageId: `${input.runId}-m` };
}

export const connectors: Record<string, ConnectorFactory> = {
  // Lists its children, like Agent Zero and Hermes.
  listed: () => ({
    run: subordinate,
    subagents: async () => [{ id: 'kid-1', label: 'researcher', running: false, startedAt: 1 }],
    subagentTranscript: async (threadId, childId) => {
      reads.push(`listed:${threadId}:${childId}`);
      return { exists: true, running: true, label: 'researcher', events: [{ type: 'USER_MESSAGE', text: 'find it' }, { type: 'TOOL_CALL_START', toolCallId: 'c', name: 'search' }, { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' }, { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Found **it**.' }, { type: 'TEXT_MESSAGE_END', messageId: 'm' }] };
    },
  }),
  // No list: the child id comes from the stored spawn result, like OpenClaw.
  unlisted: () => ({
    run: spawn,
    subagentTranscript: async (threadId, childId) => { reads.push(`unlisted:${threadId}:${childId}`); return { exists: true, events: [] }; },
  }),
  // Fails while reading.
  broken: () => ({ run: spawn, subagents: async () => [{ id: 'kid-1' }], subagentTranscript: async () => { throw new Error('agent unreachable'); } }),
  none: () => ({ run: spawn }),
};
