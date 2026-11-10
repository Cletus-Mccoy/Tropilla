// SPDX-License-Identifier: Apache-2.0
import type { ConnectorFactory, RunInput } from '../src/core/connector.ts';
import type { HubEventBody } from '../src/core/events.ts';

/** Records what the hub asked the "agent" to do, so tests can assert on it. */
export const calls: string[] = [];

// A run that works until it is aborted (or finishes quickly when the message says so).
async function* work(tag: string, input: RunInput): AsyncGenerator<HubEventBody> {
  calls.push(`${tag}:run:${input.message}`);
  if (input.message.startsWith('Please continue')) return; // the resent run finishes at once
  await new Promise<void>((resolve, reject) => {
    input.signal.addEventListener('abort', () => reject(new Error('aborted')));
    void resolve; // never resolves on its own
  });
}

export const connectors: Record<string, ConnectorFactory> = {
  // Has native stop and nudge, like Agent Zero.
  native: () => ({
    run: (input) => work('native', input),
    stop: async (threadId) => void calls.push(`native:stop:${threadId}`),
    nudge: async (threadId) => void calls.push(`native:nudge:${threadId}`),
  }),
  // Neither: the hub must fall back (abort, then "continue").
  plain: () => ({ run: (input) => work('plain', input) }),
};
